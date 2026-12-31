import { backgroundPaseo } from "../background-paseo";
import { upstreamOwnerId } from "../../shared/upstream-bots";
import { UpstreamBots } from "./upstream";
import { messageIds } from "../../shared/bot-messages";
import { assertHome, assertNewHome, backgroundWorkspace, boundWorkspaceId, canRegisterHome, checkFactoryHome, isWorkspacePermitted, readWorkspace, verifyBoundHome, verifyHomeAgent } from "./background";
import { AvatarGenerator, AvatarKeyStore } from "./avatar";
import { avatarKeyStatusRpc, saveAvatarKeyRpc, generateAvatarRpc, previewAvatarRpc, applyAvatarRpc, readAvatarRpc } from "../../shared/bots";
import { isDeepStrictEqual } from "node:util";
import { createHash, randomUUID } from "node:crypto";
import { resolve } from "node:path";
import type { PluginHandlerContext, PluginServerContext } from "@getpaseo/plugin/server";
import type { RpcInput } from "@getpaseo/plugin";
import {
  DEFAULT_BOTS_SETTINGS, type BotsSettingsValues, BOT_ID_METADATA_KEY, BOT_MAX_OPEN_THREADS,
  BOT_BACKGROUND_METADATA_KEY, BOT_TOPIC_WORKSPACE_METADATA_KEY,
  adoptBotAgentRpc, allowsBotProject, botBindingIssue, botChatRpc, botProviderModel, botRecordSchema, boundBotId,
  closeBotThreadRpc, commitBotDraftRpc, createBotRpc, createBotThreadRpc, deleteBotRpc, ensureBotAgentRpc,
  findBotAgentRpc, getOpenBotThreads, isActiveBotAgent, isExcludedBotSession, listBotsRpc, normalizeProviderId, upstreamBotId, isUpstreamRoutine,
  pinBotThreadRpc, renameBotThreadRpc, selectBotThreadRpc,
  upsertBotScheduleRpc, deleteBotScheduleRpc, toggleBotScheduleRpc, runBotScheduleRpc,
  handoffBotThreadRpc, readBotHandoffRpc, updateBotRpc, watchBotsSubscription,
  botChatSubmission, botDraftSubmission, type BotDraft, type BotImage, type BotRecord, type BotThreadRef,
} from "../../shared/bots";
import { createBotAutonomy, type CreateScheduledThreadOptions, type FactoryBotsBridge } from "./autonomy";
import {
  handoffBotThread, isBusyBotThread, shouldAutoHandoff,
  type HandoffInput, type HandoffOptions, type HandoffWorkspaceContext, type WorkspaceScopeSnapshot,
} from "./handoff";
import { registerBotPrompt } from "./prompt";
import {
  crossProviderRuntime,
  ensureProviderConfigured,
  isSafeScheduledAgentMode,
  isSafeScheduledRuntime,
  isUnattendedBotMode,
  validateBotMode,
  type ScheduledModeDescriptor,
} from "./provider";
import { BotStore, type DraftReceipt, type StoredBot } from "./store";
import { BotMemory, registerBotMemory } from "./memory";
import { BOT_SCHEDULE_MARKER, BotScheduler } from "./scheduler";
import { classifyOperation } from "../auto-review/policy";
import {
  registerPermissionBeforeHook, type PermissionBeforeDecision, type PermissionBeforeEvent,
} from "../permission-hook";

type Paseo = PluginHandlerContext["paseo"];
const MAX_THREAD_ATTEMPTS = 32;
const now = () => new Date().toISOString();

function newBot(draft: BotDraft): BotRecord {
  const time = now();
  return botRecordSchema.parse({ ...draft, id: randomUUID(), createdAt: time, updatedAt: time });
}

function findBot(bots: StoredBot[], id: string): StoredBot {
  const bot = bots.find((entry) => entry.id === id);
  if (!bot) throw new Error("Bot 已不存在");
  return bot;
}

function recordThread(bot: BotRecord, agentId: string, workspaceId: string) {
  bot.activeAgentId = agentId;
  bot.activeWorkspaceId = workspaceId;
  bot.updatedAt = now();
  if (!bot.threads.some((thread) => thread.agentId === agentId)) {
    bot.threads.push({ agentId, workspaceId, createdAt: bot.updatedAt });
  }
  return { agentId, workspaceId };
}

function messageDigest({ text, images }: { text: string; images?: BotImage[] }, draftId?: string) {
  const parts = draftId ? [draftId, text] : [text];
  if (images?.length) parts.push(...images.flatMap(image => [image.mimeType, image.data]));
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

function stableId(...parts: string[]): string {
  const hash = createHash("sha256").update(JSON.stringify(parts)).digest("hex");
  return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-4${hash.slice(13, 16)}-8${hash.slice(17, 20)}-${hash.slice(20, 32)}`;
}

function assertUnusedDraft(bot: StoredBot, draftId: string, agentId: string) {
  if (bot.draftReceipts?.[draftId] || bot.activeAgentId === agentId ||
      bot.threads.some(thread => thread.agentId === agentId || thread.closedDraftId === draftId)) {
    throw new Error("此草稿已提交，话题已结束或无法确认其 Bot 归属");
  }
}

function stableWorkspaceId(...parts: string[]): string {
  const hash = createHash("sha256").update(JSON.stringify(parts)).digest("hex");
  return `wks_${hash.slice(0, 16)}`;
}

function isWorkspaceKeyConflict(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const code = "code" in error ? error.code : undefined;
  const message = "message" in error ? error.message : undefined;
  return code === "workspace_request_key_conflict" ||
    (typeof message === "string" && message.includes("workspace_request_key_conflict"));
}

class DraftPreflightError extends Error {}
class ChatPreflightError extends Error {}
class EndedChatError extends ChatPreflightError {}
class ScheduledThreadAbortError extends Error {}

const MAX_OPEN_THREADS_ERROR = "此 Bot 已达到 12 个同时进行的话题上限，请先结束部分话题。";

function assertOpenThreadCapacity(bot: BotRecord, incomingAgentId: string, excludingAgentId?: string) {
  const existing = bot.threads.find((entry) => entry.agentId === incomingAgentId);
  if (existing && !existing.endedAt) return;
  const openCount = getOpenBotThreads(bot).filter((entry) => entry.agentId !== excludingAgentId).length;
  if (openCount >= BOT_MAX_OPEN_THREADS) throw new Error(MAX_OPEN_THREADS_ERROR);
}

function assertWorkspacePermitted(bot: StoredBot, workspace: WorkspaceScopeSnapshot) {
  assertHome(bot, workspace);
  if (!isWorkspacePermitted(bot, workspace)) {
    throw new Error("该会话所在项目不在当前 Bot 的允许范围内。");
  }
}

function promoteNextOpenThread(bot: BotRecord) {
  let latest: BotThreadRef | undefined;
  for (const thread of getOpenBotThreads(bot)) {
    if (!latest || Date.parse(thread.createdAt) >= Date.parse(latest.createdAt)) {
      latest = thread;
    }
  }
  bot.activeAgentId = latest?.agentId ?? null;
  bot.activeWorkspaceId = latest?.workspaceId ?? null;
}

function markThreadEnded(bot: BotRecord, agentId: string, time = now()): boolean {
  let changed = false;
  const thread = bot.threads.find((entry) => entry.agentId === agentId);
  if (thread && !thread.endedAt) {
    thread.endedAt = time;
    changed = true;
  }
  if (bot.activeAgentId === agentId) {
    promoteNextOpenThread(bot);
    changed = true;
  }
  if (changed) bot.updatedAt = time;
  return changed;
}

async function fetchWorkspaceScope(
  bot: StoredBot,
  workspaceId: string,
  paseo: Paseo,
): Promise<{ ok: boolean; missing: boolean; workspace: WorkspaceScopeSnapshot }> {
  const workspace = await readWorkspace(bot, workspaceId, paseo);
  if (!workspace) return { ok: false, missing: true, workspace: null };
  return { ok: isWorkspacePermitted(bot, workspace), missing: false, workspace };
}

function usable(agent: { archivedAt?: string | null } | undefined | null) {
  return Boolean(agent && !agent.archivedAt);
}

async function resolveDefaultWorkspace(bot: BotRecord, paseo: Paseo) {
  if (!bot.scope.defaultWorkspaceId || bot.scope.mode === "home_only") return null;
  const workspace = await paseo.workspaces.ref(bot.scope.defaultWorkspaceId).refresh();
  if (workspace && workspace.id === bot.scope.defaultWorkspaceId && !workspace.archivingAt && !workspace.background && workspace.metadata?.[BOT_BACKGROUND_METADATA_KEY] == null &&
      (!workspace.metadata?.[BOT_ID_METADATA_KEY] || workspace.metadata[BOT_ID_METADATA_KEY] === bot.id) &&
      allowsBotProject(bot.scope, workspace.projectId ?? null)) {
    return workspace;
  }
  return null;
}

function normalizeDirPath(dir: string | null | undefined): string | null {
  const trimmed = dir?.trim();
  if (!trimmed) return null;
  return resolve(trimmed);
}

function isDedicatedTopicWorkspace(
  metadata: Readonly<Record<string, unknown>> | undefined | null,
  botId: string,
  expectedToken?: string,
): boolean {
  if (metadata?.[BOT_ID_METADATA_KEY] !== botId) return false;
  const marker = metadata[BOT_TOPIC_WORKSPACE_METADATA_KEY];
  if (typeof marker !== "string" || marker.length === 0) return false;
  return expectedToken === undefined || marker === expectedToken;
}

function isWorkspaceSafeToArchiveInStore(
  bots: readonly StoredBot[],
  botId: string,
  workspaceId: string,
): boolean {
  if (workspaceId === stableWorkspaceId("bot-home", botId)) return false;
  for (const entry of bots) {
    if (entry.backgroundHomes?.[workspaceId]) return false;
    if (workspaceId === stableWorkspaceId("bot-home", entry.id)) return false;
    if (entry.scope.defaultWorkspaceId === workspaceId) return false;
    if (getOpenBotThreads(entry).some((thread) => thread.workspaceId === workspaceId)) return false;
  }
  return true;
}

async function refreshWorkspaceWithRetry(paseo: Paseo, workspaceId: string) {
  const first = await paseo.workspaces.ref(workspaceId).refresh().catch(() => null);
  if (first) return first;
  return paseo.workspaces.ref(workspaceId).refresh().catch(() => null);
}

export async function hasOtherUnarchivedAgents(paseo: Paseo, workspaceId: string, exceptId?: string): Promise<boolean> {
  if (typeof paseo.agents.list !== "function") return true;
  const cursors = new Set<string>();
  let cursor: string | undefined;
  try {
    for (;;) {
      const page = await paseo.agents.list({
        filter: { includeArchived: false, includeInternal: true, includeBackground: true },
        page: { limit: 100, cursor },
      });
      for (const { agent } of page.entries) {
        if (agent.id !== exceptId && agent.workspaceId === workspaceId && !agent.archivedAt) return true;
      }
      if (!page.pageInfo.hasMore) return false;
      const next = page.pageInfo.nextCursor;
      if (!next || cursors.has(next)) return true;
      cursors.add(next);
      cursor = next;
    }
  } catch {
    return true;
  }
}

async function archiveTopicWorkspaceIfUnused(
  store: BotStore,
  paseo: Paseo,
  botId: string,
  workspaceId: string,
  expectedToken?: string,
): Promise<void> {
  const workspace = await paseo.workspaces.ref(workspaceId).refresh().catch(() => null);
  if (!workspace || workspace.id !== workspaceId || workspace.background || workspace.metadata?.[BOT_BACKGROUND_METADATA_KEY] != null ||
      workspace.archivingAt || !isDedicatedTopicWorkspace(workspace.metadata, botId, expectedToken)) {
    return;
  }
  if (await hasOtherUnarchivedAgents(paseo, workspaceId)) return;
  const latestBots = await store.read().catch(() => null);
  if (!latestBots || !isWorkspaceSafeToArchiveInStore(latestBots, botId, workspaceId)) return;
  await paseo.workspaces.archive?.(workspaceId).catch(() => {});
}

export { ensureProviderConfigured };

interface BotServiceOptions extends HandoffOptions {
  upstream?: UpstreamBots;
  readSettings?(): Promise<BotsSettingsValues>;
  claimFactoryRuns?(agentId: string, botId: string): Promise<void>;
  clearAutomatedTurn?(agentId: string): void;
  deferApprovalNotification?: boolean;
}

export class BotService {
  private readonly handoffs = new Map<string, number>();
  private readonly automaticAttempts = new Set<string>();
  private readonly botLocks = new Map<string, Promise<void>>();
  private projectCreateTail: Promise<void> = Promise.resolve();

  private readonly store: BotStore;
  private readonly options: BotServiceOptions;

  constructor(store: BotStore, options: BotServiceOptions = {}) {
    this.store = store;
    this.options = options;
  }

  private async withBotLock<T>(botId: string, task: () => Promise<T>): Promise<T> {
    const previous = this.botLocks.get(botId) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => { release = resolve; });
    const tail = previous.then(() => current, () => current);
    this.botLocks.set(botId, tail);
    await previous.catch(() => {});
    try {
      return await task();
    } finally {
      release();
      if (this.botLocks.get(botId) === tail) {
        this.botLocks.delete(botId);
      }
    }
  }

  private async withProjectCreateLock<T>(task: () => Promise<T>): Promise<T> {
    const previous = this.projectCreateTail;
    let release!: () => void;
    this.projectCreateTail = new Promise<void>((resolve) => { release = resolve; });
    await previous;
    try {
      return await task();
    } finally {
      release();
    }
  }

  async list() {
    try {
      return { bots: (await this.store.read()).map(bot => botRecordSchema.parse(bot)), error: null };
    } catch (error) {
      return { bots: [], error: error instanceof Error ? error.message : "无法读取 Bot 数据" };
    }
  }

  create(draft: BotDraft) {
    return this.store.transaction((bots) => {
      const bot = newBot(draft);
      bots.push(bot);
      return bot;
    });
  }

  update({ id, patch }: RpcInput<typeof updateBotRpc>) {
    return this.store.transaction((bots) => {
      const bot = findBot(bots, id);
      Object.assign(bot, patch, { updatedAt: now() });
      return bot;
    });
  }

  delete(id: string) {
    return this.store.transaction((bots) => {
      const index = bots.findIndex((bot) => bot.id === id);
      if (index < 0) return { deleted: false };
      bots.splice(index, 1);
      return { deleted: true };
    });
  }

  async adopt(input: Omit<RpcInput<typeof adoptBotAgentRpc>, "claimFactoryRuns"> & { claimFactoryRuns?: boolean }, paseo: Paseo) {
    const handle = paseo.agents.ref(input.agentId);
    const initial = input.id ? null : newBot(input.draft!);
    const botId = input.id ?? initial!.id;
    const bot = await this.withBotLock(`adopt-agent:${input.agentId}`, () => this.withBotLock(botId, async () => {
      if (input.id) await this.reconcileDraftThreads(botId, paseo);
      const original = await this.store.transaction((bots) => input.id ? findBot(bots, botId) : null);
      const agent = (await handle.refresh())?.agent;
      if (!agent || agent.id !== input.agentId || agent.internal || !usable(agent) || agent.status === "closed" || !agent.workspaceId || isExcludedBotSession(agent)) {
        throw new Error("此会话不可收编");
      }
      const workspaceId = agent.workspaceId;
      const previousBotId = agent.metadata?.[BOT_ID_METADATA_KEY] ?? null;
      const metadataId = boundBotId(agent);
      const target = original ?? initial!;
      const validate = (bots: BotRecord[]) => {
        const current = bots.find((entry) => entry.id === botId) ?? null;
        if (!isDeepStrictEqual(current, original)) throw new Error("Bot 状态已变更，请刷新后重试");
        const ownedElsewhere = bots.some((entry) => entry.id !== botId &&
          (entry.id === metadataId || entry.activeAgentId === agent.id ||
            entry.threads.some((thread) => thread.agentId === agent.id)));
        if (ownedElsewhere) throw new Error("此会话已归属其他 Bot");
        if (target.threads.some((thread) => thread.agentId === agent.id && Boolean(thread.endedAt))) {
          throw new Error("该话题已结束，无法重新收编。");
        }
        assertOpenThreadCapacity(target, agent.id);
      };
      const [active, workspace] = await Promise.all([
        original?.activeAgentId && original.activeAgentId !== agent.id
          ? paseo.agents.ref(original.activeAgentId).refresh() : null,
        readWorkspace(target, workspaceId, paseo),
      ]);
      if (active?.agent && !active.agent.archivedAt && boundBotId(active.agent) === botId) {
        throw new Error("此 Bot 已有活跃会话");
      }
      await this.store.transaction(validate);
      if (workspace?.background || workspace?.metadata?.[BOT_BACKGROUND_METADATA_KEY] != null) throw new Error("不能收编后台工作区会话");
      assertWorkspacePermitted(target, workspace);

      let metadataChanged = false;
      try {
        if (previousBotId !== botId) {
          await handle.setMetadata({ [BOT_ID_METADATA_KEY]: botId });
          metadataChanged = true;
        }
        await verifyHomeAgent(target, agent.id, workspaceId, paseo);
        const verified = await readWorkspace(target, workspaceId, paseo);
        if (verified?.background) throw new Error("不能收编后台工作区会话");
        assertWorkspacePermitted(target, verified);
        return await this.store.transaction((bots) => {
          validate(bots);
          const next = bots.find((entry) => entry.id === botId) ?? target;
          if (!original) bots.push(next);
          recordThread(next, agent.id, workspaceId);
          return next;
        });
      } catch (error) {
        if (metadataChanged) {
          await handle.refresh().then(async (snapshot) => {
            if (snapshot?.agent?.id === input.agentId && boundBotId(snapshot.agent) === botId) {
              await handle.setMetadata({ [BOT_ID_METADATA_KEY]: previousBotId });
            }
          }).catch(() => {});
        }
        throw error;
      }
    }));

    if (input.claimFactoryRuns !== false) {
      try {
        await this.options.claimFactoryRuns?.(input.agentId, bot.id);
      } catch (error) {
        throw new Error("会话已收编，但未完成的工厂任务认领失败", { cause: error });
      }
    }

    let reload: "omitted" | "done" | "busy" | "failed" = "omitted";
    if (input.reloadNow) {
      try {
        const agent = (await handle.refresh())?.agent;
        if (!agent || !usable(agent) || agent.status === "closed" || boundBotId(agent) !== bot.id) reload = "failed";
        else if (agent.status === "running" || agent.status === "initializing" ||
            agent.activeTurn || agent.pendingPermissions?.length) reload = "busy";
        else reload = await handle.reload() ? "done" : "failed";
      } catch {
        reload = "failed";
      }
    }
    return { bot, reload };
  }

  async handoff(input: HandoffInput, paseo: Paseo, expectedAgentId?: string) {
    if (!expectedAgentId && this.handoffs.has(input.id)) throw new Error("此 Bot 正在续命，请稍候");
    this.handoffs.set(input.id, (this.handoffs.get(input.id) ?? 0) + 1);
    try {
      return await this.withBotLock(input.id, () => handoffBotThread(
        this.store, input, paseo, (bot, context) => this.resolveHandoffWorkspace(bot, context, paseo),
        this.options, expectedAgentId,
      ));
    } finally {
      const remaining = this.handoffs.get(input.id)! - 1;
      if (remaining) this.handoffs.set(input.id, remaining);
      else this.handoffs.delete(input.id);
    }
  }

  async autoHandoff(agentId: string, paseo: Paseo) {
    if (this.automaticAttempts.has(agentId)) return;
    this.automaticAttempts.add(agentId);
    try {
      const bot = (await this.store.read()).find((entry) => isActiveBotAgent(entry, agentId));
      if (!bot || bot.autonomy.autoHandoffMode !== "auto_when_idle") return;
      const agent = (await paseo.agents.ref(agentId).refresh())?.agent;
      if (!agent || !shouldAutoHandoff(bot, agent)) return;
      await this.handoff({ id: bot.id, agentId }, paseo, agentId);
    } finally {
      this.automaticAttempts.delete(agentId);
    }
  }

  private async resolveDedicatedBotProjectId(
    bot: BotRecord,
    botDir: string,
    paseo: Paseo,
  ): Promise<string | undefined> {
    const normalizedBotDir = normalizeDirPath(botDir);
    if (!normalizedBotDir) return undefined;
    const { projects } = await paseo.projects.list();
    const matched = projects.find(({ projectRootPath }) => normalizeDirPath(projectRootPath) === normalizedBotDir);
    if (matched?.projectId) return matched.projectId;
    if (!bot.activeWorkspaceId) return undefined;
    const activeWorkspace = await paseo.workspaces.ref(bot.activeWorkspaceId).refresh();
    if (
      activeWorkspace &&
      !activeWorkspace.archivingAt &&
      activeWorkspace.projectId &&
      activeWorkspace.metadata?.[BOT_ID_METADATA_KEY] === bot.id &&
      normalizeDirPath(activeWorkspace.projectRootPath) === normalizedBotDir &&
      normalizeDirPath(activeWorkspace.workspaceDirectory ?? activeWorkspace.projectRootPath) === normalizedBotDir
    ) {
      const knownProject = projects.find(({ projectId }) => projectId === activeWorkspace.projectId);
      if (!knownProject || normalizeDirPath(knownProject.projectRootPath) === normalizedBotDir) {
        return activeWorkspace.projectId;
      }
    }
    return undefined;
  }

  private async createTopicWorkspace(
    bot: BotRecord,
    topicTitle: string,
    agentId: string,
    settings: BotsSettingsValues,
    paseo: Paseo,
    registerCleanup: (cleanup: () => Promise<void>) => void,
    stableToken?: string,
  ) {
    const { root, botDir } = await this.store.workspaceDir(bot.id, settings.workspaceRoot);
    const workspaceId = stableWorkspaceId("bot-topic", bot.id, agentId);
    const topicToken = stableToken ?? `${agentId}:${randomUUID()}`;
    registerCleanup(() => archiveTopicWorkspaceIfUnused(this.store, paseo, bot.id, workspaceId, topicToken));
    const existing = stableToken ? await paseo.workspaces.ref(workspaceId).refresh() : null;

    const createAndVerify = async (
      source: { kind: "directory"; path: string; projectId?: string },
      expectedProjectRoot: string | null,
      requireRootMatchWithProjectId = false,
    ) => {
      const targetProjectId = source.projectId;
      const workspace = existing ?? await paseo.workspaces.create({
        workspaceId,
        idempotencyKey: `bot-topic:${bot.id}:${workspaceId}`,
        title: topicTitle,
        source,
        metadata: {
          [BOT_ID_METADATA_KEY]: bot.id,
          [BOT_TOPIC_WORKSPACE_METADATA_KEY]: topicToken,
        },
      });
      if (workspace.id !== workspaceId || workspace.metadata?.[BOT_BACKGROUND_METADATA_KEY] != null || !isDedicatedTopicWorkspace(workspace.metadata, bot.id, topicToken)) {
        throw new Error("无法确认 Bot 专属工作区");
      }
      if (targetProjectId && workspace.projectId !== targetProjectId) {
        throw new Error("无法确认 Bot 专属项目");
      }
      const refreshed = await refreshWorkspaceWithRetry(paseo, workspaceId);
      if (!refreshed || refreshed.background || refreshed.archivingAt || refreshed.id !== workspaceId || !refreshed.projectId) {
        throw new Error("无法确认 Bot 专属项目");
      }
      if (targetProjectId && refreshed.projectId !== targetProjectId) {
        throw new Error("无法确认 Bot 专属项目");
      }
      if (
        expectedProjectRoot &&
        (requireRootMatchWithProjectId || !targetProjectId) &&
        normalizeDirPath(refreshed.projectRootPath) !== expectedProjectRoot
      ) {
        throw new Error("无法确认 Bot 专属项目");
      }
      if (workspace.projectId && refreshed.projectId !== workspace.projectId) {
        throw new Error("无法确认 Bot 专属项目");
      }
      return refreshed;
    };

    if (settings.projectMode === "per_bot") {
      const normalizedBotDir = normalizeDirPath(botDir);
      const targetProjectId = await this.resolveDedicatedBotProjectId(bot, botDir, paseo);
      const source = targetProjectId
        ? { kind: "directory" as const, path: botDir, projectId: targetProjectId }
        : { kind: "directory" as const, path: botDir };
      return createAndVerify(source, normalizedBotDir, true);
    }

    const normalizedRoot = normalizeDirPath(root);
    const findSharedTarget = (projects: Awaited<ReturnType<Paseo["projects"]["list"]>>["projects"]) =>
      projects.find(({ projectId }) => projectId === settings.projectId)
      ?? projects.find(({ projectRootPath }) => normalizeDirPath(projectRootPath) === normalizedRoot);
    const { projects } = await paseo.projects.list();
    const target = findSharedTarget(projects);
    if (target) {
      return createAndVerify({ kind: "directory", path: botDir, projectId: target.projectId }, null);
    }
    if (existing) {
      return createAndVerify({ kind: "directory", path: root }, normalizedRoot);
    }
    return this.withProjectCreateLock(async () => {
      const { projects: latestProjects } = await paseo.projects.list();
      const latestTarget = findSharedTarget(latestProjects);
      if (latestTarget) {
        return createAndVerify({ kind: "directory", path: botDir, projectId: latestTarget.projectId }, null);
      }
      return createAndVerify({ kind: "directory", path: root }, normalizedRoot);
    });
  }

  private async resolveHandoffWorkspace(
    bot: StoredBot,
    context: HandoffWorkspaceContext,
    paseo: Paseo,
  ): Promise<string> {
    if (context.sourceWorkspaceId) {
      const sourceWorkspace = await readWorkspace(bot, context.sourceWorkspaceId, paseo);
      if (!sourceWorkspace) throw new Error("无法确认续命工作区可用");
      assertNewHome(bot, sourceWorkspace.id);
      if (isWorkspacePermitted(bot, sourceWorkspace) && (sourceWorkspace.background || bot.chatWorkspace !== "background")) {
        return sourceWorkspace.id;
      }
    }
    if (bot.chatWorkspace === "background") {
      const settings = await this.options.readSettings?.() ?? DEFAULT_BOTS_SETTINGS;
      return (await this.withProjectCreateLock(() => backgroundWorkspace(this.store, bot, settings, paseo))).id;
    }
    const defaultWorkspace = await resolveDefaultWorkspace(bot, paseo);
    if (defaultWorkspace) return defaultWorkspace.id;
    const settings = await this.options.readSettings?.() ?? DEFAULT_BOTS_SETTINGS;
    const topicTitle = context.topicTitle?.trim() || `话题 ${getOpenBotThreads(bot).length + 1}`;
    return (await this.createTopicWorkspace(bot, topicTitle, context.agentId, settings, paseo, context.registerCleanup)).id;
  }

  private async resolveWorkspace(
    bot: BotRecord,
    paseo: Paseo,
    defaultWorkspace?: Awaited<ReturnType<typeof resolveDefaultWorkspace>>,
    knownSettings?: BotsSettingsValues,
  ): Promise<{ id: string; snapshot?: WorkspaceScopeSnapshot }> {
    if (bot.chatWorkspace === "background") {
      const settings = knownSettings ?? await this.options.readSettings?.() ?? DEFAULT_BOTS_SETTINGS;
      const snapshot = await this.withProjectCreateLock(() => backgroundWorkspace(this.store, bot, settings, paseo));
      return { id: snapshot.id, snapshot };
    }
    defaultWorkspace = defaultWorkspace === undefined ? await resolveDefaultWorkspace(bot, paseo) : defaultWorkspace;
    if (defaultWorkspace) return { id: defaultWorkspace.id, snapshot: defaultWorkspace };

    const legacyHomeId = stableWorkspaceId("bot-home", bot.id);
    const candidates = bot.activeWorkspaceId && bot.activeWorkspaceId !== legacyHomeId
      ? [bot.activeWorkspaceId, legacyHomeId] : [legacyHomeId];
    for (const candidateId of candidates) {
      const existing = await paseo.workspaces.ref(candidateId).refresh();
      if (!existing) continue;
      if (existing.id !== candidateId) throw new Error("无法确认 Bot 专属工作区");
      if (existing.background || existing.metadata?.[BOT_BACKGROUND_METADATA_KEY] != null) continue;
      if (existing.metadata?.[BOT_ID_METADATA_KEY] !== bot.id) {
        if (candidateId === legacyHomeId) throw new Error("无法确认 Bot 专属工作区");
        continue;
      }
      if (existing.archivingAt) throw new Error("Bot 专属工作区正在归档");
      return { id: existing.id, snapshot: existing };
    }

    const settings = knownSettings ?? await this.options.readSettings?.() ?? DEFAULT_BOTS_SETTINGS;
    const { root, botDir } = await this.store.workspaceDir(bot.id, settings.workspaceRoot);

    const ensureHomeInSource = async (
      source: { kind: "directory"; path: string; projectId?: string },
      expectedProjectRoot?: string,
    ) => {
      for (let attempt = 0; attempt < MAX_THREAD_ATTEMPTS; attempt++) {
        const parts = ["bot-home-placement", bot.id, source.projectId ?? "", source.path];
        if (attempt > 0) parts.push(String(attempt));
        const homeId = stableWorkspaceId(...parts);
        const existing = await paseo.workspaces.ref(homeId).refresh();
        if (existing) {
          if (existing.background || existing.metadata?.[BOT_BACKGROUND_METADATA_KEY] != null) throw new Error("后台工作区不能用作可见工作区");
          if (existing.archivingAt) throw new Error("Bot 专属工作区正在归档");
          if (existing.id !== homeId || existing.metadata?.[BOT_ID_METADATA_KEY] !== bot.id) throw new Error("无法确认 Bot 专属工作区");
          if (source.projectId && existing.projectId !== source.projectId) {
            throw new Error("无法确认 Bot 专属项目");
          }
          if (
            expectedProjectRoot &&
            !source.projectId &&
            (!existing.projectId || normalizeDirPath(existing.projectRootPath) !== normalizeDirPath(expectedProjectRoot))
          ) {
            throw new Error("无法确认 Bot 专属项目");
          }
          return { id: existing.id, snapshot: existing };
        }
        let workspace;
        try {
          workspace = await paseo.workspaces.create({
            workspaceId: homeId,
            idempotencyKey: `bot-home:${bot.id}:${homeId}`,
            title: bot.name,
            source,
            metadata: { [BOT_ID_METADATA_KEY]: bot.id },
          });
        } catch (error) {
          if (isWorkspaceKeyConflict(error)) continue;
          throw error;
        }
        if (workspace.id !== homeId || workspace.metadata?.[BOT_ID_METADATA_KEY] !== bot.id) {
          throw new Error("无法确认 Bot 专属工作区");
        }
        if (source.projectId && workspace.projectId !== source.projectId) {
          throw new Error("无法确认 Bot 专属项目");
        }
        if (expectedProjectRoot && !source.projectId) {
          const normalizedExpected = normalizeDirPath(expectedProjectRoot);
          const refreshed = await refreshWorkspaceWithRetry(paseo, homeId);
          if (
            !refreshed ||
            refreshed.id !== homeId ||
            !refreshed.projectId ||
            normalizeDirPath(refreshed.projectRootPath) !== normalizedExpected ||
            (workspace.projectId && refreshed.projectId !== workspace.projectId)
          ) {
            throw new Error("无法确认 Bot 专属项目");
          }
          return { id: workspace.id, snapshot: refreshed };
        }
        return { id: workspace.id };
      }
      throw new Error("无法创建 Bot 专属工作区，请稍后重试");
    };

    if (settings.projectMode === "per_bot") {
      const targetProjectId = await this.resolveDedicatedBotProjectId(bot, botDir, paseo);
      const source = targetProjectId
        ? { kind: "directory" as const, path: botDir, projectId: targetProjectId }
        : { kind: "directory" as const, path: botDir };
      return ensureHomeInSource(source, botDir);
    }

    const normalizedRoot = normalizeDirPath(root);
    const findTarget = (projects: Awaited<ReturnType<Paseo["projects"]["list"]>>["projects"]) =>
      projects.find(({ projectId }) => projectId === settings.projectId)
      ?? projects.find(({ projectRootPath }) => normalizeDirPath(projectRootPath) === normalizedRoot);
    const { projects } = await paseo.projects.list();
    const target = findTarget(projects);
    if (target) {
      return ensureHomeInSource({ kind: "directory", path: botDir, projectId: target.projectId });
    }
    return this.withProjectCreateLock(async () => {
      const { projects: latestProjects } = await paseo.projects.list();
      const latestTarget = findTarget(latestProjects);
      const source = latestTarget
        ? { kind: "directory" as const, path: botDir, projectId: latestTarget.projectId }
        : { kind: "directory" as const, path: root };
      return ensureHomeInSource(source);
    });
  }

  createThread(input: RpcInput<typeof createBotThreadRpc>, paseo: Paseo) {
    return this.withBotLock(input.id, async () => {
      await this.reconcileDraftThreads(input.id, paseo);
      return this.createThreadLocked(input, paseo);
    });
  }

  createScheduledThread(
    id: string,
    title: string,
    paseo: Paseo,
    options?: CreateScheduledThreadOptions,
  ) {
    return this.withBotLock(id, async () => {
      const checkAborted = () =>
        Boolean(options?.signal?.aborted) ||
        (options?.verifyLease !== undefined && !options.verifyLease());
      if (checkAborted()) return undefined;
      const bot = (await this.store.read()).find((entry) => entry.id === id);
      if (!bot) return undefined;
      const runtimeCheck = await isSafeScheduledRuntime(paseo, bot.runtime);
      if (!runtimeCheck.safe || checkAborted()) return undefined;
      try {
        await this.reconcileDraftThreads(id, paseo, undefined, false);
      } catch (error) {
        if (error instanceof Error && error.message === "Bot 已不存在") return undefined;
        throw error;
      }
      if (checkAborted()) return undefined;
      const afterReconcile = (await this.store.read()).find((entry) => entry.id === id);
      if (!afterReconcile) return undefined;
      if (
        afterReconcile.runtime.provider !== bot.runtime.provider ||
        afterReconcile.runtime.modeId !== bot.runtime.modeId
      ) {
        return undefined;
      }
      try {
        const created = await this.createThreadLocked(
          { id, title },
          paseo,
          undefined,
          false,
          {
            agentId: options?.agentId,
            signal: options?.signal,
            verifyLease: options?.verifyLease,
            expectedRuntime: bot.runtime,
            providerModes: runtimeCheck.modes,
          },
        );
        if (checkAborted()) {
          await this.rollbackScheduledThreadLocked(id, created.agentId, paseo);
          return undefined;
        }
        return { bot: created.bot, agentId: created.agentId, workspaceId: created.workspaceId };
      } catch (error) {
        if (
          error instanceof ScheduledThreadAbortError ||
          (error instanceof Error && error.message === "Bot 已不存在")
        ) {
          return undefined;
        }
        throw error;
      }
    });
  }

  rollbackScheduledThread(id: string, agentId: string, paseo: Paseo): Promise<void> {
    return this.withBotLock(id, () => this.rollbackScheduledThreadLocked(id, agentId, paseo));
  }

  private async rollbackScheduledThreadLocked(
    id: string,
    agentId: string,
    paseo: Paseo,
  ): Promise<void> {
    const bot = (await this.store.read()).find((entry) => entry.id === id);
    if (!bot || bot.activeAgentId === agentId) return;
    const thread = bot.threads.find((entry) => entry.agentId === agentId && !entry.endedAt);
    if (!thread) return;
    const handle = paseo.agents.ref(agentId);
    const agent = (await handle.refresh().catch(() => null))?.agent;
    if (
      !agent ||
      agent.id !== agentId ||
      agent.workspaceId !== thread.workspaceId ||
      boundBotId(agent) !== id ||
      agent.internal ||
      isExcludedBotSession(agent) ||
      isBusyBotThread(agent)
    ) {
      return;
    }
    if (typeof handle.timeline?.refetch !== "function") return;
    let timelineEntries: readonly unknown[];
    try {
      const timeline = await handle.timeline.refetch();
      if (!timeline || !Array.isArray(timeline.entries)) return;
      timelineEntries = timeline.entries;
    } catch {
      return;
    }
    if (timelineEntries.length > 0) return;

    if (typeof handle.queue?.list !== "function") return;
    let queueItems: readonly unknown[];
    try {
      const queue = await handle.queue.list();
      if (!queue || !Array.isArray(queue.items)) return;
      queueItems = queue.items;
    } catch {
      return;
    }
    if (queueItems.length > 0) return;

    if (!agent.archivedAt) {
      if (typeof handle.archive !== "function") return;
      try {
        await handle.archive();
      } catch {
        return;
      }
    }
    await this.store.transaction((bots) => {
      const current = bots.find((entry) => entry.id === id);
      if (!current || current.activeAgentId === agentId) return;
      const idx = current.threads.findIndex((entry) => entry.agentId === agentId && !entry.endedAt);
      if (idx < 0) return;
      current.threads.splice(idx, 1);
      current.updatedAt = now();
    });
  }

  private async reconcileDraftThreads(
    id: string,
    paseo: Paseo,
    activeDraftId?: string,
    allowActivate = true,
  ) {
    const bot = findBot(await this.store.read(), id);
    for (const [draftId, receipt] of Object.entries(bot.draftReceipts ?? {})) {
      const { agentId, workspaceId } = receipt;
      if (receipt.state !== "creating" || !workspaceId) continue;
      const agent = (await paseo.agents.ref(agentId).refresh().catch(() => null))?.agent;
      if (!agent || agent.id !== agentId || !usable(agent) || agent.internal || agent.workspaceId !== workspaceId ||
          boundBotId(agent) !== id || isExcludedBotSession(agent)) continue;
      const workspace = await readWorkspace(bot, workspaceId, paseo).catch(() => null);
      if (!workspace || workspace.archivingAt) continue;
      await this.store.transaction(bots => {
        const current = findBot(bots, id);
        assertHome(current, workspace);
        if (!canRegisterHome(current, workspaceId) || !isWorkspacePermitted(current, workspace)) return;
        const existing = current.threads.find(thread => thread.agentId === agentId);
        if (existing?.endedAt || (existing && existing.workspaceId !== workspaceId)) return;
        if (!existing && getOpenBotThreads(current).length >= BOT_MAX_OPEN_THREADS) return;
        this.registerDraftThread(
          current,
          draftId,
          workspaceId,
          allowActivate && (activeDraftId === draftId || !current.activeAgentId),
        );
      });
    }
  }

  private registerDraftThread(bot: StoredBot, draftId: string, workspaceId: string, activate: boolean) {
    const receipt = bot.draftReceipts![draftId]!;
    const { agentId, runtime } = receipt;
    const existing = bot.threads.find(thread => thread.agentId === agentId);
    const thread: BotThreadRef = existing ?? {
      agentId, workspaceId, provider: runtime.provider, model: runtime.model, modeId: runtime.modeId ?? null,
      ...(receipt.forkedFromAgentId ? { forkedFromAgentId: receipt.forkedFromAgentId } : {}),
      createdAt: now(), endedAt: null,
    };
    if (!existing) bot.threads.push(thread);
    receipt.state = "ready";
    if (activate) {
      bot.activeAgentId = agentId;
      bot.activeWorkspaceId = workspaceId;
    }
    bot.updatedAt = now();
    return { agentId, workspaceId, thread };
  }

  private async createThreadLocked(
    { id, title }: RpcInput<typeof createBotThreadRpc>,
    paseo: Paseo,
    draft?: { id: string; receipt: DraftReceipt },
    activate = true,
    scheduled?: CreateScheduledThreadOptions & {
      expectedRuntime: BotRecord["runtime"];
      providerModes?: readonly ScheduledModeDescriptor[];
    },
  ) {
    const assertScheduledValid = () => {
      if (!scheduled) return;
      if (scheduled.signal?.aborted || (scheduled.verifyLease && !scheduled.verifyLease())) {
        throw new ScheduledThreadAbortError();
      }
    };
    assertScheduledValid();
    const normalizedTitle = title?.trim() || undefined;
    const agentId = scheduled?.agentId ?? draft?.receipt.agentId ?? randomUUID();
    const bot = await this.store.transaction((bots) => {
      const found = findBot(bots, id);
      if (
        scheduled &&
        (found.runtime.provider !== scheduled.expectedRuntime.provider ||
          found.runtime.modeId !== scheduled.expectedRuntime.modeId)
      ) {
        throw new ScheduledThreadAbortError();
      }
      assertOpenThreadCapacity(found, agentId);
      return found;
    });
    const selectedRuntime = draft?.receipt.runtime ?? bot.runtime;
    const settings = () => this.options.readSettings?.() ?? Promise.resolve(DEFAULT_BOTS_SETTINGS);
    const [, preflight] = await Promise.all([
      !draft || draft.receipt.workspaceId ? ensureProviderConfigured(paseo, selectedRuntime.provider, normalizeProviderId(selectedRuntime.provider) !== normalizeProviderId(bot.runtime.provider)) : undefined,
      draft?.receipt.workspaceId ? { id: draft.receipt.workspaceId, snapshot: undefined } :
        bot.chatWorkspace === "background" ? settings().then(settings => ({ settings })) :
        resolveDefaultWorkspace(bot, paseo).then(async workspace => workspace
          ? { id: workspace.id, snapshot: workspace }
          : { settings: await settings() }),
    ]);
    assertScheduledValid();
    let createdThread: { agentId: string; workspaceId: string } | undefined;
    let cleanupWorkspace: (() => Promise<void>) | undefined;
    try {
      let placement: { id: string; snapshot?: WorkspaceScopeSnapshot };
      if ("settings" in preflight && preflight.settings) {
        const { settings } = preflight;
        const topicTitle = normalizedTitle || (draft ? "Bot 话题" : `话题 ${getOpenBotThreads(bot).length + 1}`);
        const snapshot = bot.chatWorkspace === "background"
          ? await this.withProjectCreateLock(() => backgroundWorkspace(this.store, bot, settings, paseo, draft?.receipt.hostId))
          : await this.createTopicWorkspace(
            bot, topicTitle, agentId, settings, paseo, cleanup => { cleanupWorkspace = cleanup; },
            draft ? agentId : undefined,
          );
        placement = { id: snapshot.id, snapshot };
      } else {
        placement = preflight;
      }
      const workspaceId = placement.id;
      assertScheduledValid();
      if (draft) {
        const workspace = placement.snapshot ?? await readWorkspace(bot, workspaceId, paseo);
        await this.store.transaction((bots) => {
          const current = findBot(bots, id);
          assertWorkspacePermitted(current, workspace);
          assertNewHome(current, workspaceId);
          assertOpenThreadCapacity(current, agentId);
          current.draftReceipts![draft.id]!.workspaceId = workspaceId;
        });
      }
      const { model, ...runtime } = selectedRuntime;
      const existing = draft ? (await paseo.agents.ref(agentId).refresh())?.agent : undefined;
      if (existing && (existing.archivedAt || existing.workspaceId !== workspaceId ||
          boundBotId(existing) !== id || isExcludedBotSession(existing))) {
        throw new Error("无法恢复 Bot 草稿会话");
      }
      if (scheduled) {
        createdThread = { agentId, workspaceId };
      }
      const created = existing ?? await paseo.workspaces.ref(workspaceId).agents.create({
        agentId,
        idempotencyKey: `bot-thread:${agentId}`,
        ...(normalizedTitle ? { title: `${bot.name} · ${normalizedTitle}` } : {}),
        metadata: { [BOT_ID_METADATA_KEY]: bot.id },
        config: { ...runtime, provider: botProviderModel(selectedRuntime) },
      });
      if (created.id !== agentId) throw new Error("无法确认 Bot 草稿会话");
      createdThread = { agentId, workspaceId };
      assertScheduledValid();
      const latest = findBot(await this.store.read(), id);
      if (scheduled) {
        if (
          latest.runtime.provider !== scheduled.expectedRuntime.provider ||
          latest.runtime.modeId !== scheduled.expectedRuntime.modeId
        ) {
          throw new ScheduledThreadAbortError();
        }
        const liveAgent = (await paseo.agents.ref(agentId).refresh())?.agent;
        if (!liveAgent || !isSafeScheduledAgentMode(latest, liveAgent, scheduled.providerModes)) {
          throw new ScheduledThreadAbortError();
        }
      }
      await verifyHomeAgent(latest, agentId, workspaceId, paseo);
      const workspaceSnapshot = await readWorkspace(latest, workspaceId, paseo);
      assertScheduledValid();
      return await this.store.transaction((bots) => {
        assertScheduledValid();
        const current = findBot(bots, id);
        if (
          scheduled &&
          (current.runtime.provider !== scheduled.expectedRuntime.provider ||
            current.runtime.modeId !== scheduled.expectedRuntime.modeId)
        ) {
          throw new ScheduledThreadAbortError();
        }
        assertWorkspacePermitted(current, workspaceSnapshot);
        assertOpenThreadCapacity(current, created.id);
        assertNewHome(current, workspaceId);
        if (draft) {
          const registered = this.registerDraftThread(current, draft.id, workspaceId, true);
          return { ...registered, bot: structuredClone(current) };
        }
        const time = now();
        const thread: BotThreadRef = {
          agentId: created.id, workspaceId, provider: runtime.provider, model, modeId: runtime.modeId,
          ...(normalizedTitle ? { title: normalizedTitle } : {}),
          createdAt: time, endedAt: null,
        };
        current.threads.push(thread);
        if (activate) {
          current.activeAgentId = created.id;
          current.activeWorkspaceId = workspaceId;
        }
        current.updatedAt = time;
        return { agentId: created.id, workspaceId, thread, bot: structuredClone(current) };
      });
    } catch (error) {
      if (!draft && createdThread) {
        const handle = paseo.agents.ref(createdThread.agentId);
        const agent = (await handle.refresh().catch(() => null))?.agent;
        if (agent && agent.id === createdThread.agentId && agent.workspaceId === createdThread.workspaceId &&
            boundBotId(agent) === id && !agent.internal && !isExcludedBotSession(agent) && !agent.archivedAt &&
            !isBusyBotThread(agent)) await handle.archive?.().catch(() => {});
      }
      if (!draft && cleanupWorkspace) await cleanupWorkspace().catch(() => {});
      throw error;
    }
  }

  commitDraft({ id, hostId, draftId, forkedFromAgentId, provider, model, thinkingOptionId, modeId, options, checkOnly, submission: input }: RpcInput<typeof commitBotDraftRpc>, paseo: Paseo) {
    return this.withBotLock(id, async () => {
      const submission = botDraftSubmission.parse(input);
      const identity = submission.kind === "attachment" ? submission.kind : messageDigest(submission, draftId);
      const before = findBot(await this.store.read(), id).draftReceipts?.[draftId];
      const requested = { thinking: thinkingOptionId !== undefined, mode: modeId, options: options !== undefined };
      if (before && (before.hostId !== hostId || before.forkedFromAgentId !== forkedFromAgentId || before.submission !== identity || before.runtime.model !== model ||
          normalizeProviderId(before.runtime.provider) !== normalizeProviderId(provider) ||
          (before.requested ? before.requested.thinking !== requested.thinking ||
            before.requested.mode !== modeId || before.requested.options !== requested.options :
            modeId !== undefined && (before.runtime.modeId ?? null) !== modeId) ||
          (options !== undefined && !isDeepStrictEqual(before.runtime.options ?? null, options)) ||
          (thinkingOptionId !== undefined && (before.runtime.thinkingOptionId ?? null) !== thinkingOptionId))) {
        throw new Error("此草稿已提交，请使用原文字、模型和操作重试");
      }
      await this.reconcileDraftThreads(id, paseo, checkOnly ? undefined : draftId);
      const bot = findBot(await this.store.read(), id);
      const previous = bot.draftReceipts?.[draftId];
      const draftAgentId = stableId("bot-draft", hostId, id, draftId);
      if (!previous) assertUnusedDraft(bot, draftId, draftAgentId);
      if (checkOnly && (!previous || previous.state === "creating")) {
        return { agentId: previous?.agentId ?? draftAgentId, status: "pending" as const };
      }
      const receipt = previous ?? await this.reserveDraft(bot, draftAgentId, { hostId, draftId, forkedFromAgentId, provider, model, thinkingOptionId, modeId, options }, requested, identity, paseo);
      const { agentId } = receipt;
      if (receipt.state === "creating") {
        if (previous && !receipt.workspaceId) await ensureProviderConfigured(paseo, receipt.runtime.provider, normalizeProviderId(receipt.runtime.provider) !== normalizeProviderId(bot.runtime.provider));
        await this.createThreadLocked({ id }, paseo, { id: draftId, receipt });
      }
      const handle = paseo.agents.ref(agentId);
      const current = findBot(await this.store.read(), id);
      const thread = current.threads.find(entry => entry.agentId === agentId && !entry.endedAt);
      if (!thread) throw new Error("话题已结束或无法确认其 Bot 归属");
      const workspace = await readWorkspace(current, thread.workspaceId, paseo);
      const agent = (await handle.refresh())?.agent;
      const state = await this.store.transaction(bots => {
        const current = findBot(bots, id);
        if (!agent || agent.id !== agentId || !usable(agent) || agent.internal || agent.workspaceId !== thread.workspaceId ||
            boundBotId(agent) !== id || isExcludedBotSession(agent)) {
          throw new Error("话题已结束或无法确认其 Bot 归属");
        }
        assertWorkspacePermitted(current, workspace);
        if (!current.threads.some(entry => entry.agentId === agentId && !entry.endedAt && entry.workspaceId === thread.workspaceId)) {
          throw new Error("话题已结束");
        }
        const entry = current.draftReceipts?.[draftId];
        if (!entry || entry.agentId !== agentId || entry.workspaceId !== thread.workspaceId || entry.hostId !== hostId) {
          throw new Error("草稿与话题绑定已变更");
        }
        const before = entry.state;
        if (before === "ready") {
          const issue = botBindingIssue(current, agent);
          if (issue) throw new Error(issue);
          if (entry.runtime.modeId && agent.currentModeId !== entry.runtime.modeId) {
            throw new Error("会话权限与草稿选择不一致");
          }
          if (!entry.runtime.modeId && isUnattendedBotMode(agent)) {
            throw new Error("会话默认启用了无人值守权限，请明确选择模式");
          }
          const baseMode = entry.baseProvider ? entry.baseModeId : entry.runtime.modeId;
          if (!agent.provider || normalizeProviderId(entry.runtime.provider) !== normalizeProviderId(agent.provider) ||
              entry.runtime.modeId !== (thread.modeId === undefined ? current.runtime.modeId : thread.modeId ?? undefined) ||
              normalizeProviderId(entry.baseProvider ?? entry.runtime.provider) !== normalizeProviderId(current.runtime.provider) ||
              baseMode !== current.runtime.modeId) throw new Error("Bot 服务商或权限已更改，请新建话题");
        }
        if (before === "ready" && !checkOnly) {
          if (agent.pendingPermissions?.length ||
              agent.attentionReason === "permission") throw new Error("话题已关闭或等待审批，请在原生会话中核对");
          if (current.activeAgentId !== agentId) recordThread(current, agentId, thread.workspaceId);
          if (submission.kind === "text") entry.state = "sending";
        }
        return before;
      });
      if (submission.kind === "attachment" || (checkOnly && state === "ready")) return { agentId, status: "ready" as const };
      if (state === "sent") return { agentId, status: "sent" as const };
      const messageId = stableId("bot-draft-message", agentId);
      const delivered = state === "ready"
        ? await handle.send(submission.text, { activeTurnBehavior: "queue", messageId, images: submission.images }).then(() => true, () => false)
        : await this.hasDraftMessage(handle, messageId);
      if (!delivered) return { agentId, status: "uncertain" as const };
      await this.store.transaction(bots => {
        findBot(bots, id).draftReceipts![draftId]!.state = "sent";
      });
      return { agentId, status: "sent" as const };
    });
  }

  private async reserveDraft(bot: StoredBot, agentId: string,
    { hostId, draftId, forkedFromAgentId, provider, model, thinkingOptionId, modeId, options }: Omit<RpcInput<typeof commitBotDraftRpc>, "id" | "submission">,
    requested: DraftReceipt["requested"], submission: string, paseo: Paseo) {
    const cross = normalizeProviderId(bot.runtime.provider) !== normalizeProviderId(provider);
    let runtime: BotDraft["runtime"];
    try {
      assertOpenThreadCapacity(bot, agentId);
      if (forkedFromAgentId) {
        const source = await this.verifyChat(bot.id, forkedFromAgentId, paseo);
        if (source.issue || forkedFromAgentId === agentId) throw new Error("无法确认原话题归属");
      }
      if (cross || forkedFromAgentId) {
        runtime = await crossProviderRuntime(paseo, { provider, model, thinkingOptionId: thinkingOptionId ?? undefined,
          modeId: modeId ?? undefined, options: options ?? undefined });
      } else {
        await ensureProviderConfigured(paseo, provider);
        if (modeId && modeId !== bot.runtime.modeId) await validateBotMode(paseo, provider, modeId);
        runtime = { ...bot.runtime, model };
        if (modeId !== undefined) runtime.modeId = modeId ?? undefined;
        if (options !== undefined) runtime.options = options ?? undefined;
        if (thinkingOptionId !== undefined) runtime.thinkingOptionId = thinkingOptionId ?? undefined;
      }
    } catch (error) {
      if (error instanceof Error) throw new DraftPreflightError(error.message);
      throw error;
    }
    return this.store.transaction(bots => {
      const current = findBot(bots, bot.id);
      if (!isDeepStrictEqual(current.runtime, bot.runtime)) {
        throw new DraftPreflightError("Bot 的模型服务商已更改，请重新选择或确认新模型。");
      }
      try {
        assertOpenThreadCapacity(current, agentId);
      } catch (error) {
        if (error instanceof Error) throw new DraftPreflightError(error.message);
        throw error;
      }
      if (forkedFromAgentId && !current.threads.some(t => t.agentId === forkedFromAgentId && !t.endedAt)) {
        throw new DraftPreflightError("原话题已结束，移除引用后可另开话题");
      }
      assertUnusedDraft(current, draftId, agentId);
      const receipt: DraftReceipt = { hostId, agentId, runtime, requested, submission, state: "creating",
        ...(forkedFromAgentId ? { forkedFromAgentId } : {}),
        baseProvider: current.runtime.provider, baseModeId: current.runtime.modeId };
      (current.draftReceipts ??= {})[draftId] = receipt;
      return receipt;
    });
  }

  private async hasDraftMessage(handle: ReturnType<Paseo["agents"]["ref"]>, messageId: string) {
    try {
      const queue = await handle.queue.list();
      if (queue.items.some(item => item.id === messageId)) return true;
      const timeline = await handle.timeline.refetch({ direction: "tail", limit: 60, projection: "canonical" });
      return timeline.entries.some(({ item }) => item.type === "user_message" && messageIds(item).includes(messageId));
    } catch {
      return false;
    }
  }

  private readonly chatReceipts = new Map<string, { digest: string; sent: boolean }>();

  private async verifyChat(id: string, agentId: string, paseo: Paseo) {
    const initial = findBot(await this.store.read(), id);
    if (initial.threads.some(thread => thread.agentId === agentId && thread.endedAt)) throw new EndedChatError("话题已结束");
    if (!isActiveBotAgent(initial, agentId)) throw new Error("话题不存在或已结束");
    const handle = paseo.agents.ref(agentId);
    const agent = (await handle.refresh())?.agent;
    if (!agent) throw new EndedChatError("话题已失效");
    if (agent.internal || agent.id !== agentId || !agent.workspaceId ||
        boundBotId(agent) !== id || isExcludedBotSession(agent)) throw new Error("无法确认会话归属或话题已结束");
    if (!usable(agent)) throw new EndedChatError("话题已归档");
    const workspaceId = agent.workspaceId;
    const workspace = await readWorkspace(initial, workspaceId, paseo);
    if (!workspace || workspace.archivingAt) throw new Error("话题工作区不可用");
    const issue = await this.store.transaction(bots => {
      const bot = findBot(bots, id);
      if (boundWorkspaceId(bot, agentId) !== workspaceId) throw new Error("话题不存在或工作区不匹配");
      assertWorkspacePermitted(bot, workspace);
      return botBindingIssue(bot, agent);
    });
    return { agent, handle, workspaceId, issue };
  }

  chat({ id, agentId, submission: input }: RpcInput<typeof botChatRpc>, paseo: Paseo) {
    return this.withBotLock(id, async () => {
      const { agent, handle, workspaceId, issue } = await this.verifyChat(id, agentId, paseo).catch(error => {
        if (error instanceof EndedChatError) throw error;
        throw new ChatPreflightError(error instanceof Error ? error.message : "无法核验会话");
      });
      const target = { agentId, workspaceId };
      if (issue) {
        if (input) throw new ChatPreflightError(issue);
        return { ...target, status: "readonly" as const, reason: issue };
      }
      if (!input) return { ...target, status: "ready" as const };
      const submission = botChatSubmission.parse(input);
      const messageId = stableId("bot-chat", id, agentId, submission.requestId);
      const digest = messageDigest(submission);
      const prior = this.chatReceipts.get(messageId);
      if (prior && prior.digest !== digest) throw new Error("消息请求已使用，请确认原文");
      if (prior || submission.checkOnly) {
        const sent = prior?.sent || await this.hasDraftMessage(handle, messageId);
        if (prior) prior.sent = sent;
        return { ...target, messageId, status: sent ? "sent" as const : "uncertain" as const };
      }
      if (agent.pendingPermissions?.length || agent.attentionReason === "permission") {
        throw new ChatPreflightError("请在原生会话中处理审批后再发送");
      }
      const receipt = { digest, sent: false };
      this.chatReceipts.set(messageId, receipt);
      if (this.chatReceipts.size > 2048) this.chatReceipts.delete(this.chatReceipts.keys().next().value!);
      receipt.sent = await handle.send(submission.text, { messageId, activeTurnBehavior: "queue", images: submission.images }).then(() => true, () => false);
      return { ...target, messageId, status: receipt.sent ? "sent" as const : "uncertain" as const };
    });
  }

  selectThread({ id, agentId }: RpcInput<typeof selectBotThreadRpc>, paseo: Paseo) {
    return this.withBotLock(id, async () => {
      const { bot, thread } = await this.store.transaction((bots) => {
        const found = findBot(bots, id);
        const target = found.threads.find((entry) => entry.agentId === agentId && !entry.endedAt);
        if (!target) throw new Error("话题不存在或已结束");
        return { bot: found, thread: target };
      });
      const agent = (await paseo.agents.ref(agentId).refresh())?.agent;
      if (!agent || !usable(agent)) {
        await this.store.transaction((bots) => {
          const found = bots.find((entry) => entry.id === id);
          if (found) markThreadEnded(found, agentId);
        });
        throw new Error("该话题已归档或不存在");
      }
      if (agent.id !== agentId || agent.internal || agent.workspaceId !== thread.workspaceId || boundBotId(agent) !== bot.id || isExcludedBotSession(agent)) {
        throw new Error("话题归属或工作区已变化，无法切换");
      }
      const workspaceSnapshot = await readWorkspace(bot, thread.workspaceId, paseo);
      assertWorkspacePermitted(bot, workspaceSnapshot);
      return await this.store.transaction((bots) => {
        const found = findBot(bots, id);
        const target = found.threads.find((entry) => entry.agentId === agentId && !entry.endedAt);
        if (!target) throw new Error("话题不存在或已结束");
        assertWorkspacePermitted(found, workspaceSnapshot);
        if (target.workspaceId !== thread.workspaceId) throw new Error("话题工作区已变化，无法切换");
        found.activeAgentId = agentId;
        found.activeWorkspaceId = target.workspaceId;
        found.updatedAt = now();
        return { agentId, workspaceId: target.workspaceId };
      });
    });
  }

  closeThread({ id, agentId, archive }: RpcInput<typeof closeBotThreadRpc>, paseo: Paseo) {
    return this.withBotLock(id, async () => {
      const existing = await this.store.transaction((bots) => {
        const bot = findBot(bots, id);
        const thread = bot.threads.find((entry) => entry.agentId === agentId);
        return {
          workspaceId: thread?.workspaceId,
          open: Boolean(thread && !thread.endedAt),
          activeAgentId: bot.activeAgentId,
          activeWorkspaceId: bot.activeWorkspaceId,
        };
      });
      if (!existing.open) {
        return { closed: false, activeAgentId: existing.activeAgentId, activeWorkspaceId: existing.activeWorkspaceId };
      }
      const agent = (await paseo.agents.ref(agentId).refresh())?.agent;
      if (agent && (agent.internal || agent.id !== agentId || agent.workspaceId !== existing.workspaceId ||
          boundBotId(agent) !== id || isExcludedBotSession(agent))) throw new Error("话题归属已变化，无法结束");
      const workspace = archive && existing.workspaceId
        ? await readWorkspace(findBot(await this.store.read(), id), existing.workspaceId, paseo) : null;
      if (agent && isBusyBotThread(agent)) {
        throw new Error("当前话题正在运行或等待审批，请完成后再结束。");
      }
      let candidateWorkspaceId: string | undefined;
      const result = await this.store.transaction((bots) => {
        const bot = findBot(bots, id);
        const thread = bot.threads.find((entry) => entry.agentId === agentId);
        if (!thread || thread.endedAt) {
          return { closed: false, activeAgentId: bot.activeAgentId, activeWorkspaceId: bot.activeWorkspaceId };
        }
        if (thread.workspaceId !== existing.workspaceId) throw new Error("话题工作区已变化，无法结束");
        if (archive) assertWorkspacePermitted(bot, workspace);
        const closedWorkspaceId = thread.workspaceId;
        markThreadEnded(bot, agentId);
        if (archive && isWorkspaceSafeToArchiveInStore(bots, bot.id, closedWorkspaceId)) {
          candidateWorkspaceId = closedWorkspaceId;
        }
        return { closed: true, activeAgentId: bot.activeAgentId, activeWorkspaceId: bot.activeWorkspaceId };
      });
      if (result.closed) {
        this.options.clearAutomatedTurn?.(agentId);
        if (archive) {
          if (agent && !agent.archivedAt && existing.workspaceId) {
            const owner = findBot(await this.store.read(), id);
            const live = await readWorkspace(owner, existing.workspaceId, paseo).catch(() => null);
            if (!isWorkspacePermitted(owner, live)) return result;
            const target = await verifyHomeAgent(owner, agentId, existing.workspaceId, paseo).catch(() => null);
            if (!target || isBusyBotThread(target)) return result;
            await paseo.agents.ref(agentId).archive?.().catch(() => {});
          }
          if (candidateWorkspaceId) {
            await archiveTopicWorkspaceIfUnused(this.store, paseo, id, candidateWorkspaceId);
          }
        }
      }
      return result;
    });
  }

  pinThread({ id, agentId, pinned }: RpcInput<typeof pinBotThreadRpc>) {
    return this.store.transaction((bots) => {
      const bot = findBot(bots, id);
      const thread = bot.threads.find((entry) => entry.agentId === agentId && !entry.endedAt);
      if (!thread) throw new Error("话题不存在或已结束");
      thread.pinned = pinned;
      bot.updatedAt = now();
      return thread;
    });
  }

  renameThread({ id, agentId, title }: RpcInput<typeof renameBotThreadRpc>) {
    return this.store.transaction((bots) => {
      const bot = findBot(bots, id);
      const thread = bot.threads.find((entry) => entry.agentId === agentId);
      if (!thread) throw new Error("话题不存在或已结束");
      if (thread.endedAt) throw new Error("已结束的话题无法重命名");
      const trimmed = title.trim();
      if (trimmed) thread.title = trimmed;
      else delete thread.title;
      bot.updatedAt = now();
      return thread;
    });
  }

  ensure(id: string, paseo: Paseo): Promise<{ agentId: string; workspaceId: string }>;
  ensure(id: string, paseo: Paseo, existingOnly: true): Promise<{ agentId: string; workspaceId: string } | null>;
  ensure(id: string, paseo: Paseo, existingOnly = false) {
    return this.withBotLock(id, async () => {
      await this.reconcileDraftThreads(id, paseo);
      const bot = await this.store.transaction((bots) => findBot(bots, id));
      const previousActiveAgentId = bot.activeAgentId;
      const endedAgentIds = new Set<string>();
      let replacingAgentId: string | undefined;

      if (bot.activeAgentId) {
        if (!isActiveBotAgent(bot, bot.activeAgentId)) {
          endedAgentIds.add(bot.activeAgentId);
        } else {
          const agent = (await paseo.agents.ref(bot.activeAgentId).refresh())?.agent;
          if (!agent || agent.archivedAt) {
            endedAgentIds.add(bot.activeAgentId);
          } else if (agent.id !== bot.activeAgentId || agent.internal) {
            throw new Error("无法确认 Bot 会话可用");
          } else if (agent.workspaceId && !isExcludedBotSession(agent) && boundBotId(agent) === bot.id) {
            const expected = boundWorkspaceId(bot, agent.id);
            if (!expected || agent.workspaceId !== expected) throw new Error("话题工作区已变化，无法复用");
            const scope = await fetchWorkspaceScope(bot, agent.workspaceId, paseo);
            if (scope.ok) {
              const current = findBot(await this.store.read(), id);
              if (current.activeAgentId !== agent.id || boundWorkspaceId(current, agent.id) !== agent.workspaceId) throw new Error("活跃话题已变更");
              assertWorkspacePermitted(current, scope.workspace);
              const issue = botBindingIssue(current, agent);
              if (issue) throw new Error(issue);
              return { agentId: agent.id, workspaceId: agent.workspaceId };
            }
            if (isBusyBotThread(agent)) {
              throw new Error("当前会话正在运行或等待审批，请完成后再切换工作区。");
            }
            if (scope.missing) throw new Error("无法确认该会话所属工作区，请稍后重试。");
            replacingAgentId = agent.id;
          } else throw new Error("无法确认当前话题归属");
        }
      }

      if (!bot.activeAgentId || endedAgentIds.has(bot.activeAgentId)) {
        const openThreads = [...getOpenBotThreads(bot)].reverse();
        for (const candidate of openThreads) {
          if (endedAgentIds.has(candidate.agentId)) continue;
          const snapshot = await paseo.agents.ref(candidate.agentId).refresh().catch(() => undefined);
          if (snapshot === undefined) continue;
          const agent = snapshot?.agent;
          if (!agent || agent.archivedAt) {
            endedAgentIds.add(candidate.agentId);
            continue;
          }
          if (agent.id !== candidate.agentId || agent.internal ||
              agent.workspaceId !== candidate.workspaceId || isExcludedBotSession(agent) || boundBotId(agent) !== bot.id) continue;
          const workspaceSnapshot = await readWorkspace(bot, agent.workspaceId, paseo).catch(() => null);
          if (!workspaceSnapshot || !isWorkspacePermitted(bot, workspaceSnapshot) || botBindingIssue(bot, agent)) continue;
          const fallbackAgentId = agent.id;
          const fallbackWorkspaceId = agent.workspaceId;
          const promoted = await this.store.transaction((bots) => {
            const current = findBot(bots, id);
            if (current.activeAgentId !== previousActiveAgentId) throw new Error("活跃话题已变更");
            if (boundWorkspaceId(current, fallbackAgentId) !== fallbackWorkspaceId || botBindingIssue(current, agent) ||
                !isWorkspacePermitted(current, workspaceSnapshot)) return null;
            try { assertHome(current, workspaceSnapshot); } catch { return null; }
            const time = now();
            for (const deadId of endedAgentIds) markThreadEnded(current, deadId, time);
            return recordThread(current, fallbackAgentId, fallbackWorkspaceId);
          });
          if (promoted) return promoted;
        }
      }

      const persistEnded = async () => {
        if (endedAgentIds.size === 0) return;
        await this.store.transaction((bots) => {
          const current = bots.find((entry) => entry.id === id);
          if (!current) return;
          const time = now();
          for (const deadId of endedAgentIds) {
            const thread = current.threads.find((entry) => entry.agentId === deadId);
            if (thread && !thread.endedAt) {
              thread.endedAt = time;
              current.updatedAt = time;
            }
            if (current.activeAgentId === deadId) {
              current.activeAgentId = null;
              current.updatedAt = time;
            }
          }
        });
      };

      if (existingOnly) {
        await persistEnded();
        return null;
      }
      try {
        const openCount = getOpenBotThreads(bot).filter(
          (entry) => !endedAgentIds.has(entry.agentId) && entry.agentId !== replacingAgentId,
        ).length;
        if (openCount >= BOT_MAX_OPEN_THREADS) throw new Error(MAX_OPEN_THREADS_ERROR);
        await ensureProviderConfigured(paseo, bot.runtime.provider);
        const { id: workspaceId } = await this.resolveWorkspace(bot, paseo);

        const assertReplacingIdle = async () => {
          if (!replacingAgentId) return;
          const latest = (await paseo.agents.ref(replacingAgentId).refresh())?.agent;
          if (latest && isBusyBotThread(latest)) {
            throw new Error("当前会话正在运行或等待审批，请完成后再切换工作区。");
          }
        };

        const threadSeed = ["bot-thread", bot.id, previousActiveAgentId ?? "", workspaceId, String(bot.threads.length)];
        const { model: _model, ...runtime } = bot.runtime;
        for (let attempt = 0; attempt < MAX_THREAD_ATTEMPTS; attempt++) {
          const agentId = attempt === 0 ? stableId(...threadSeed) : stableId(...threadSeed, String(attempt));
          if (bot.threads.some((entry) => entry.agentId === agentId && Boolean(entry.endedAt)) ||
              endedAgentIds.has(agentId)) {
            continue;
          }
          const snapshot = (await paseo.agents.ref(agentId).refresh())?.agent;
          if (snapshot) {
            if (snapshot.id !== agentId || snapshot.internal ||
                boundBotId(snapshot) !== bot.id || snapshot.workspaceId !== workspaceId || isExcludedBotSession(snapshot)) {
              throw new Error("无法恢复 Bot 会话");
            }
            if (snapshot.archivedAt) continue;
            await assertReplacingIdle();
            const workspaceSnapshot = await readWorkspace(findBot(await this.store.read(), id), workspaceId, paseo);
            const bound = await this.store.transaction((bots) => {
              const current = findBot(bots, id);
              assertWorkspacePermitted(current, workspaceSnapshot);
              assertNewHome(current, workspaceId);
              const time = now();
              for (const deadId of endedAgentIds) markThreadEnded(current, deadId, time);
              if (current.threads.some((entry) => entry.agentId === agentId && Boolean(entry.endedAt))) {
                return null;
              }
              if (replacingAgentId && replacingAgentId !== agentId) markThreadEnded(current, replacingAgentId, time);
              assertOpenThreadCapacity(current, agentId, replacingAgentId);
              return recordThread(current, agentId, workspaceId);
            });
            if (!bound) continue;
            return bound;
          }
          await assertReplacingIdle();
          const created = await paseo.workspaces.ref(workspaceId).agents.create({
            agentId,
            idempotencyKey: `bot-thread:${agentId}`,
            metadata: { [BOT_ID_METADATA_KEY]: bot.id },
            config: { ...runtime, provider: botProviderModel(bot.runtime) },
          });
          if (created.id !== agentId) throw new Error("无法确认 Bot 会话");
          const owner = findBot(await this.store.read(), id);
          await verifyHomeAgent(owner, agentId, workspaceId, paseo);
          try {
            await assertReplacingIdle();
          } catch (error) {
            await paseo.agents.ref(created.id).archive?.().catch(() => {});
            throw error;
          }
          const workspaceSnapshot = await readWorkspace(owner, workspaceId, paseo);
          let shouldArchiveCreated = false;
          try {
            return await this.store.transaction((bots) => {
              const current = bots.find((entry) => entry.id === id);
              if (!current) {
                shouldArchiveCreated = true;
                throw new Error("Bot 已不存在");
              }
              try {
                assertWorkspacePermitted(current, workspaceSnapshot);
                assertNewHome(current, workspaceId);
              } catch (error) {
                shouldArchiveCreated = true;
                throw error;
              }
              const time = now();
              for (const deadId of endedAgentIds) markThreadEnded(current, deadId, time);
              if (replacingAgentId && replacingAgentId !== created.id) markThreadEnded(current, replacingAgentId, time);
              try {
                assertOpenThreadCapacity(current, created.id, replacingAgentId);
              } catch (error) {
                shouldArchiveCreated = true;
                throw error;
              }
              return recordThread(current, created.id, workspaceId);
            });
          } catch (error) {
            if (shouldArchiveCreated) await paseo.agents.ref(created.id).archive?.().catch(() => {});
            throw error;
          }
        }
        throw new Error("Bot 会话恢复已达到尝试上限");
      } catch (error) {
        await persistEnded().catch(() => {});
        throw error;
      }
    });
  }
}

export function registerBots(server: PluginServerContext, store = new BotStore(), options: BotServiceOptions = {}) {
  const hostIdFor = (paseo: Paseo) => paseo.hosts.list().then(({ self }) => self.serverId, () => null);
  const upstream = options.upstream ?? new UpstreamBots();
  upstream.register(server);
  const autonomy = createBotAutonomy();
  const service = new BotService(store, {
    ...options,
    clearAutomatedTurn: (agentId) => autonomy.clearAutomatedTurn(agentId),
  });
  const removePrompt = registerBotPrompt(server, () => store.read(), (id, file) => store.readHandoff(id, file),
    (id) => store.readMemory(id), id => upstream.policy(id), id => Boolean(autonomy.getAutomatedTurn(id)));
  const bridge: FactoryBotsBridge = {
    resolveUpstream: id => upstream.policy(id),
    checkWorkspace: (bot, agentId, workspaceId, paseo) => checkFactoryHome(store, bot, agentId, workspaceId, paseo),
    resolveBotById: async (botId) => (await store.read()).find((bot) => bot.id === botId),
    resolveBotForAgent: async (agentId) => (await store.read()).find((bot) => isActiveBotAgent(bot, agentId)),
    isKnownBotAgent: async (agentId) =>
      (await store.read()).some(
        (bot) => bot.activeAgentId === agentId || Boolean(bot.threads?.some((thread) => thread.agentId === agentId)),
      ),
    resolveActiveAgentForBot: async (botId) => (await store.read()).find(
      (bot) => bot.id === botId && (bot.activeAgentId || getOpenBotThreads(bot).length > 0),
    ),
    resolveTargetAgentForRun: async (botId, originAgentId) => {
      const bot = (await store.read()).find((entry) => entry.id === botId);
      if (!bot) return;
      if (originAgentId && isActiveBotAgent(bot, originAgentId)) return { bot, agentId: originAgentId };
      if (originAgentId) {
        const threads = new Map(bot.threads.map(thread => [thread.agentId, thread]));
        let thread = threads.get(originAgentId);
        while (thread?.successorAgentId && threads.delete(thread.agentId)) {
          thread = threads.get(thread.successorAgentId);
          if (thread && !thread.endedAt) return { bot, agentId: thread.agentId };
        }
      }
      if (bot.activeAgentId) return { bot, agentId: bot.activeAgentId };
      const open = getOpenBotThreads(bot);
      const latest = open[open.length - 1];
      return latest ? { bot, agentId: latest.agentId } : undefined;
    },
    createScheduledThread: (botId, title, paseo, options) =>
      service.createScheduledThread(botId, title, paseo, options),
    rollbackScheduledThread: (botId, agentId, paseo) =>
      service.rollbackScheduledThread(botId, agentId, paseo),
    autonomy,
  };
  const scheduler = new BotScheduler(store, bridge.autonomy, server.notifications);
  const isInspection = (agentId: string) => bridge.autonomy.getAutomatedTurn(agentId)?.kind === "schedule";
  const removeMemory = registerBotMemory(server, store, new BotMemory(store), isInspection);
  const removeObserve = server.addHook("agent.open.before", async (_input, context) => {
    scheduler.observe(backgroundPaseo(server, context));
  });

  async function turnMessage(agentId: string, turnId: string, paseo: Paseo, limit = 1) {
    const page = await paseo.agents.ref(agentId).timeline.refetch({ direction: "tail", limit, wholeTurns: true });
    const user = page.entries.find(({ turnId: id, item }) => id === turnId && item.type === "user_message")?.item;
    if (user?.type === "user_message") return user;
  }
  const removeBefore = server.addHook("agent.turn.before", async ({ agent, turnId }, { paseo }) => {
    const recovery = scheduler.observe(backgroundPaseo(server, { paseo }));
    const botId = isExcludedBotSession(agent) ? null : boundBotId(agent);
    const original = !botId && !isExcludedBotSession(agent) && !isUpstreamRoutine(agent) && upstreamBotId(agent);
    if (!turnId || (!botId && !original && !bridge.autonomy.hasAutomatedTurn(agent.id))) return;
    bridge.autonomy.beginTurn(agent.id, turnId);
    await recovery;
    let shouldInspect = !!original || bridge.autonomy.hasAutomatedTurn(agent.id);
    if (!shouldInspect && botId) {
      const bots = await store.read().catch(() => null);
      shouldInspect = bots === null || bots.some(
        (entry) => entry.id === botId && entry.schedules.some((rule) => rule.enabled || Boolean(rule.pendingRun)),
      );
    }
    if (!shouldInspect) return;
    const user = await turnMessage(agent.id, turnId, paseo).catch(() => undefined);
    if (!user?.messageId) return;
    const owner = original ? upstreamOwnerId(original) : botId;
    const inspection = owner && (user.text.startsWith(BOT_SCHEDULE_MARKER + "\n") ||
      user.text.startsWith(BOT_SCHEDULE_MARKER + " 【定时脚本 · "))
      ? { botId: owner, kind: "schedule" as const } : undefined;
    bridge.autonomy.identifyTurn(agent.id, turnId, user.messageId, inspection);
  });
  async function notifyBackground(agentId: string, botId: string, key: string, body: string, paseo: Paseo) {
    if (!server.notifications) return;
    const bot = findBot(await store.read(), botId);
    const thread = bot.threads.find(item => item.agentId === agentId && !item.endedAt);
    const home = thread && bot.backgroundHomes?.[thread.workspaceId];
    if (!home?.confirmed || !thread) return;
    const { latest } = await verifyBoundHome(store, bot, agentId, thread.workspaceId, paseo);
    await server.notifications.send({ title: latest.name, body, key: `bots:${agentId}:${key}`,
      open: { type: "screen", screenId: "bots", params: { hostId: home.hostId, botId, chatId: agentId } } });
  }
  async function notifyApproval(
    agent: PermissionBeforeEvent["agent"],
    requestId: string,
    paseo: Paseo,
  ): Promise<void> {
    if (isInspection(agent.id)) return;
    const botId = boundBotId(agent);
    if (botId) {
      await notifyBackground(agent.id, botId, "approval:" + requestId, "有待处理的审批", paseo).catch(() => {});
    }
  }
  const removePermission = registerPermissionBeforeHook(server, async ({ agent, request }, { paseo }): Promise<PermissionBeforeDecision> => {
    if (!isInspection(agent.id)) {
      if (!options.deferApprovalNotification) {
        await notifyApproval(agent, request.id, paseo);
      }
      return { type: "passthrough" };
    }
    const classified = classifyOperation(request, agent.cwd);
    if ("operation" in classified && classified.operation.kind === "inspect" && !classified.operation.outsideSandbox) {
      return { type: "passthrough" };
    }
    return { type: "deny", message: "定时巡检仅允许只读检查。" };
  });
  const removeAfter = server.addHook("agent.turn.after", async ({ agent, turnId, outcome }, { paseo }) => {
    const mark = turnId ? bridge.autonomy.finishTurn(agent.id, turnId) : undefined;
    const background = backgroundPaseo(server, { paseo });
    await scheduler.observe(background);
    const botId = isExcludedBotSession(agent) ? null : boundBotId(agent);
    const user = turnId && !mark && bridge.autonomy.hasAutomatedTurn(agent.id)
      ? await turnMessage(agent.id, turnId, paseo, 4).catch(() => undefined) : undefined;
    const messageId = mark?.kind === "schedule" ? mark.messageId : (!mark ? user?.messageId : undefined);
    if (messageId) await scheduler.finish(agent.id, messageId, outcome).catch(() => {
      console.warn("[bots] 无法记录巡检结果");
    });
    if (!botId || mark?.kind === "schedule" || user?.text.startsWith(BOT_SCHEDULE_MARKER + "\n")) return;
    if (turnId && outcome.kind !== "canceled") {
      await notifyBackground(agent.id, botId, "turn:" + turnId,
        outcome.kind === "completed" ? "有新回复" : "会话执行失败", paseo).catch(() => {});
    }
    void service.autoHandoff(agent.id, background).catch(() => console.warn("[bots] 自动续命失败"));
  });
  const removeTurnCleanup = [
    server.addHook("agent.close.after", async ({ agent }) => bridge.autonomy.clearAutomatedTurn(agent.id)),
    server.addHook("agent.archive.after", async ({ agent }, { paseo }) => {
      bridge.autonomy.clearAutomatedTurn(agent.id);
      const botId = boundBotId(agent);
      if (!botId) return;
      const candidate = await store.transaction((bots) => {
        const bot = bots.find((entry) => entry.id === botId);
        if (!bot) return;
        const workspaceId = bot.threads.find(thread => thread.agentId === agent.id && !thread.endedAt)?.workspaceId;
        markThreadEnded(bot, agent.id);
        if (workspaceId && isWorkspaceSafeToArchiveInStore(bots, botId, workspaceId)) return workspaceId;
      }).catch(() => undefined);
      if (candidate) {
        await archiveTopicWorkspaceIfUnused(store, paseo, botId, candidate).catch(() => {});
      }
    }),
  ];
  const subscriptions = new Set<() => void>();

  server.handle(listBotsRpc, async (_input, context) => {
    const { paseo } = context;
    scheduler.observe(backgroundPaseo(server, context));
    return { ...await service.list(), hostId: await hostIdFor(paseo) };
  });
  const avatarKeys = new AvatarKeyStore();
  server.handle(avatarKeyStatusRpc, async () => {
    return avatarKeys.status();
  });
  server.handle(saveAvatarKeyRpc, async ({ key }) => {
    return avatarKeys.save(key);
  });
  const avatars = new AvatarGenerator();
  server.handle(generateAvatarRpc, async (input) => {
    return avatars.start(input, await avatarKeys.resolve());
  });
  server.handle(previewAvatarRpc, async (input) => {
    return avatars.preview(input.id);
  });
  server.handle(applyAvatarRpc, async (input) => {
    return avatars.apply(input.id);
  });
  server.handle(readAvatarRpc, async (input) => {
    return avatars.read(input.id);
  });
  server.handle(createBotRpc, async (draft) => {
    return service.create(draft);
  });
  server.handle(updateBotRpc, async (input) => {
    return botRecordSchema.parse(await service.update(input));
  });
  server.handle(deleteBotRpc, async ({ id }) => {
    return service.delete(id);
  });
  server.handle(adoptBotAgentRpc, async (input, context) => {
    const result = await service.adopt(input, context.paseo);
    return { ...result, bot: botRecordSchema.parse(result.bot) };
  });
  server.handle(commitBotDraftRpc, async (input, context) => {
    const { paseo } = context;
    if (input.hostId !== await hostIdFor(paseo)) throw new Error("Bot 草稿与当前宿主不匹配");
    try {
      return await service.commitDraft(input, paseo);
    } catch (error) {
      if (error instanceof DraftPreflightError) return { status: "unstarted" as const, error: error.message };
      throw error;
    }
  });
  server.handle(findBotAgentRpc, async ({ id }, context) => {
    return service.ensure(id, context.paseo, true);
  });
  server.handle(ensureBotAgentRpc, async ({ id }, context) => {
    return service.ensure(id, context.paseo);
  });
  server.handle(createBotThreadRpc, async (input, context) => {
    return service.createThread(input, context.paseo);
  });
  server.handle(botChatRpc, async (input, context) => {
    if (input.hostId !== await hostIdFor(context.paseo)) throw new Error("话题与当前宿主不匹配");
    try {
      return await service.chat(input, context.paseo);
    } catch (error) {
      if (!input.submission?.checkOnly && error instanceof EndedChatError) return { agentId: input.agentId, status: "ended" as const };
      if (input.submission && !input.submission.checkOnly && error instanceof ChatPreflightError) {
        return { agentId: input.agentId, status: "unstarted" as const, error: error.message };
      }
      throw error;
    }
  });
  server.handle(selectBotThreadRpc, async (input, context) => {
    return service.selectThread(input, context.paseo);
  });
  server.handle(closeBotThreadRpc, async (input, context) => {
    return service.closeThread(input, context.paseo);
  });
  server.handle(pinBotThreadRpc, async (input) => {
    return service.pinThread(input);
  });
  server.handle(renameBotThreadRpc, async (input) => {
    return service.renameThread(input);
  });
  server.handle(handoffBotThreadRpc, async (input, context) => {
    const result = await service.handoff(input, context.paseo);
    return { ...result, bot: botRecordSchema.parse(result.bot) };
  });
  server.handle(readBotHandoffRpc, async ({ id, file }) => {
    return { content: await store.readHandoff(id, file) };
  });
  server.handle(upsertBotScheduleRpc, async ({ id, schedule }, context) => {
    scheduler.observe(backgroundPaseo(server, context));
    return scheduler.upsert(id, schedule);
  });
  server.handle(deleteBotScheduleRpc, async ({ id, scheduleId }) => {
    return scheduler.delete(id, scheduleId);
  });
  server.handle(toggleBotScheduleRpc, async ({ id, scheduleId, enabled }, context) => {
    scheduler.observe(backgroundPaseo(server, context));
    return scheduler.toggle(id, scheduleId, enabled);
  });
  server.handle(runBotScheduleRpc, async ({ id, scheduleId }, context) => {
    return scheduler.runNow(id, scheduleId, context.paseo, backgroundPaseo(server, context));
  });
  let disposed = false;
  server.handle(watchBotsSubscription, (_input, context): void => {
    const { push, signal } = context;
    const paseo = backgroundPaseo(server, context);
    if (signal.aborted || disposed) return;

    scheduler.observe(paseo);
    let changed = false;
    let host: ReturnType<typeof hostIdFor> | undefined;
    const getHost = () => host ??= hostIdFor(paseo).then((hostId) => {
      if (!hostId) host = undefined;
      return hostId;
    });
    const initialHost = getHost();
    const unsubscribe = store.subscribe((bots) => {
      changed = true;
      void getHost().then((hostId) => {
        if (subscriptions.has(stop)) return push({ bots, hostId, error: hostId ? null : "无法获取 Bot 所属主机" });
      }).catch(stop);
    });
    const stop = () => {
      unsubscribe();
      signal.removeEventListener("abort", stop);
      subscriptions.delete(stop);
    };
    subscriptions.add(stop);
    signal.addEventListener("abort", stop, { once: true });
    void Promise.all([service.list(), initialHost]).then(([snapshot, hostId]) => {
      if (subscriptions.has(stop) && !changed) {
        return push({ ...snapshot, hostId, error: snapshot.error ?? (hostId ? null : "无法获取 Bot 所属主机") });
      }
    }).catch(stop);
  });

  const cleanup = async () => {
    disposed = true;
    scheduler.close();
    removeObserve();
    removePermission();
    removeMemory();
    removePrompt();
    removeBefore();
    removeAfter();
    for (const remove of removeTurnCleanup) remove();
    for (const stop of subscriptions) stop();
    await store.close();
  };
  return Object.assign(cleanup, { bridge, isInspection, notifyApproval, subscribe: store.subscribe.bind(store),
    closeTopic: async (id: string, agentId: string, paseo: Paseo) => {
      return service.closeThread({ id, agentId, archive: true }, paseo);
    },
  });
}
