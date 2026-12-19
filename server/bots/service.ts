import { isDeepStrictEqual } from "node:util";
import { createHash, randomUUID } from "node:crypto";
import { resolve } from "node:path";
import type { PluginHandlerContext, PluginServerContext } from "@getpaseo/plugin/server";
import type { RpcInput } from "@getpaseo/plugin";
import {
  DEFAULT_BOTS_SETTINGS, type BotsSettingsValues, BOTS_PREVIEW_SERVER_ID, BOT_ID_METADATA_KEY, BOT_MAX_OPEN_THREADS,
  BOT_TOPIC_WORKSPACE_METADATA_KEY,
  adoptBotAgentRpc, allowsBotProject, botProviderModel, botRecordSchema, boundBotId,
  closeBotThreadRpc, createBotRpc, createBotThreadRpc, deleteBotRpc, ensureBotAgentRpc,
  getOpenBotThreads, isActiveBotAgent, isExcludedBotSession, listBotsRpc,
  renameBotThreadRpc, selectBotThreadRpc,
  upsertBotScheduleRpc, deleteBotScheduleRpc, toggleBotScheduleRpc, runBotScheduleRpc,
  handoffBotThreadRpc, readBotHandoffRpc, updateBotRpc, watchBotsSubscription,
  type BotDraft, type BotRecord, type BotThreadRef,
} from "../../shared/bots";
import { createBotAutonomy, type FactoryBotsBridge } from "./autonomy";
import {
  handoffBotThread, isBusyBotThread,
  type HandoffInput, type HandoffOptions, type HandoffWorkspaceContext,
} from "./handoff";
import { registerBotPrompt } from "./prompt";
import { ensureProviderConfigured } from "./provider";
import { BotStore } from "./store";
import { BotMemory, registerBotMemory } from "./memory";
import { BOT_SCHEDULE_MARKER, BotScheduler } from "./scheduler";
import { classifyOperation, onceActions } from "../auto-review/policy";

type Paseo = PluginHandlerContext["paseo"];
const MAX_THREAD_ATTEMPTS = 32;
const now = () => new Date().toISOString();

function newBot(draft: BotDraft): BotRecord {
  const time = now();
  return botRecordSchema.parse({ ...draft, id: randomUUID(), createdAt: time, updatedAt: time });
}

function findBot(bots: BotRecord[], id: string): BotRecord {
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

function stableId(...parts: string[]): string {
  const hash = createHash("sha256").update(JSON.stringify(parts)).digest("hex");
  return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-4${hash.slice(13, 16)}-8${hash.slice(17, 20)}-${hash.slice(20, 32)}`;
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

const MAX_OPEN_THREADS_ERROR = "此 Bot 已达到 12 个同时进行的话题上限，请先结束部分话题。";

type WorkspaceScopeSnapshot = { projectId?: string | null; metadata?: Readonly<Record<string, unknown>> } | null;

function assertOpenThreadCapacity(bot: BotRecord, incomingAgentId: string, excludingAgentId?: string) {
  const existing = bot.threads.find((entry) => entry.agentId === incomingAgentId);
  if (existing && !existing.endedAt) return;
  const openCount = getOpenBotThreads(bot).filter((entry) => entry.agentId !== excludingAgentId).length;
  if (openCount >= BOT_MAX_OPEN_THREADS) throw new Error(MAX_OPEN_THREADS_ERROR);
}

function assertWorkspacePermitted(bot: BotRecord, workspace: WorkspaceScopeSnapshot) {
  if (bot.scope.mode === "all_projects") return;
  if (!workspace) throw new Error("无法确认该会话所属工作区，请稍后重试。");
  if (workspace.metadata?.[BOT_ID_METADATA_KEY] !== bot.id &&
      !allowsBotProject(bot.scope, workspace.projectId ?? null)) {
    throw new Error("该会话所在项目不在当前 Bot 的允许范围内。");
  }
}

function isWorkspacePermitted(bot: BotRecord, workspace: WorkspaceScopeSnapshot): boolean {
  if (bot.scope.mode === "all_projects") return true;
  if (!workspace) return false;
  return workspace.metadata?.[BOT_ID_METADATA_KEY] === bot.id ||
    allowsBotProject(bot.scope, workspace.projectId ?? null);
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
  bot: BotRecord,
  workspaceId: string,
  paseo: Paseo,
): Promise<{ ok: boolean; missing: boolean; workspace: WorkspaceScopeSnapshot }> {
  if (bot.scope.mode === "all_projects") return { ok: true, missing: false, workspace: null };
  const workspace = await paseo.workspaces.ref(workspaceId).refresh();
  if (!workspace) return { ok: false, missing: true, workspace: null };
  return { ok: isWorkspacePermitted(bot, workspace), missing: false, workspace };
}

function usable(agent: { archivedAt?: string | null; status: string } | undefined | null) {
  return Boolean(agent && !agent.archivedAt && agent.status !== "closed");
}

async function resolveDefaultWorkspace(bot: BotRecord, paseo: Paseo) {
  if (!bot.scope.defaultWorkspaceId || bot.scope.mode === "home_only") return null;
  const workspace = await paseo.workspaces.ref(bot.scope.defaultWorkspaceId).refresh();
  if (workspace && !workspace.archivingAt && !workspace.background &&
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
  bots: readonly BotRecord[],
  botId: string,
  workspaceId: string,
): boolean {
  if (workspaceId === stableWorkspaceId("bot-home", botId)) return false;
  for (const entry of bots) {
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

async function hasOtherUnarchivedAgents(paseo: Paseo, workspaceId: string): Promise<boolean> {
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
        if (agent.workspaceId === workspaceId && !agent.archivedAt) return true;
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
  if (!workspace || workspace.archivingAt || !isDedicatedTopicWorkspace(workspace.metadata, botId, expectedToken)) {
    return;
  }
  if (await hasOtherUnarchivedAgents(paseo, workspaceId)) return;
  const latestBots = await store.read().catch(() => null);
  if (!latestBots || !isWorkspaceSafeToArchiveInStore(latestBots, botId, workspaceId)) return;
  await paseo.workspaces.archive?.(workspaceId).catch(() => {});
}

export { ensureProviderConfigured };

interface BotServiceOptions extends HandoffOptions {
  readSettings?(): Promise<BotsSettingsValues>;
  claimFactoryRuns?(agentId: string, botId: string): Promise<void>;
  clearAutomatedTurn?(agentId: string): void;
}

export class BotService {
  private readonly handoffs = new Set<string>();
  private readonly automaticAttempts = new Map<string, string>();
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
      return { bots: await this.store.read(), error: null };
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
      const original = await this.store.transaction((bots) => input.id ? findBot(bots, botId) : null);
      const agent = (await handle.refresh())?.agent;
      if (!agent || !usable(agent) || !agent.workspaceId || isExcludedBotSession(agent)) {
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
        target.scope.mode !== "all_projects" ? paseo.workspaces.ref(workspaceId).refresh() : null,
      ]);
      if (active?.agent && !active.agent.archivedAt && boundBotId(active.agent) === botId) {
        throw new Error("此 Bot 已有活跃会话");
      }
      await this.store.transaction(validate);
      assertWorkspacePermitted(target, workspace);

      let metadataChanged = false;
      try {
        if (previousBotId !== botId) {
          await handle.setMetadata({ [BOT_ID_METADATA_KEY]: botId });
          metadataChanged = true;
        }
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
            if (snapshot?.agent && boundBotId(snapshot.agent) === botId) {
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
        if (!agent || !usable(agent) || boundBotId(agent) !== bot.id) reload = "failed";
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
    if (this.handoffs.has(input.id)) throw new Error("此 Bot 正在续命，请稍候");
    this.handoffs.add(input.id);
    try {
      return await this.withBotLock(input.id, () => handoffBotThread(
        this.store, input, paseo, (bot, context) => this.resolveHandoffWorkspace(bot, context, paseo),
        this.options, expectedAgentId,
      ));
    } finally {
      this.handoffs.delete(input.id);
    }
  }

  async autoHandoff(agentId: string, paseo: Paseo) {
    const bot = (await this.store.read()).find((entry) => entry.activeAgentId === agentId);
    if (!bot || bot.autonomy.autoHandoffMode !== "auto_when_idle" || this.handoffs.has(bot.id) ||
        this.automaticAttempts.get(bot.id) === agentId) return;
    const agent = (await paseo.agents.ref(agentId).refresh())?.agent;
    const used = agent?.lastUsage?.contextWindowUsedTokens;
    const max = agent?.lastUsage?.contextWindowMaxTokens;
    if (!agent || agent.status !== "idle" || isBusyBotThread(agent) || used == null || !max ||
        used / max < bot.autonomy.autoHandoffOnContextRatio ||
        this.handoffs.has(bot.id) || this.automaticAttempts.get(bot.id) === agentId) return;
    this.automaticAttempts.set(bot.id, agentId);
    await this.handoff({ id: bot.id }, paseo, agentId);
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
  ) {
    const { botDir } = await this.store.workspaceDir(bot.id, settings.workspaceRoot);
    const normalizedBotDir = normalizeDirPath(botDir);
    const targetProjectId = await this.resolveDedicatedBotProjectId(bot, botDir, paseo);
    const workspaceId = stableWorkspaceId("bot-topic", bot.id, agentId);
    const topicToken = `${agentId}:${randomUUID()}`;
    registerCleanup(() => archiveTopicWorkspaceIfUnused(this.store, paseo, bot.id, workspaceId, topicToken));
    const source = targetProjectId
      ? { kind: "directory" as const, path: botDir, projectId: targetProjectId }
      : { kind: "directory" as const, path: botDir };
    const workspace = await paseo.workspaces.create({
      workspaceId,
      idempotencyKey: `bot-topic:${bot.id}:${workspaceId}`,
      title: topicTitle,
      source,
      metadata: {
        [BOT_ID_METADATA_KEY]: bot.id,
        [BOT_TOPIC_WORKSPACE_METADATA_KEY]: topicToken,
      },
    });
    if (workspace.id !== workspaceId || !isDedicatedTopicWorkspace(workspace.metadata, bot.id, topicToken)) {
      throw new Error("无法确认 Bot 专属工作区");
    }
    if (targetProjectId && workspace.projectId !== targetProjectId) {
      throw new Error("无法确认 Bot 专属项目");
    }
    const refreshed = await refreshWorkspaceWithRetry(paseo, workspaceId);
    if (!refreshed || refreshed.id !== workspaceId || !refreshed.projectId ||
        normalizeDirPath(refreshed.projectRootPath) !== normalizedBotDir) {
      throw new Error("无法确认 Bot 专属项目");
    }
    if (targetProjectId && refreshed.projectId !== targetProjectId) {
      throw new Error("无法确认 Bot 专属项目");
    }
    if (workspace.projectId && refreshed.projectId !== workspace.projectId) {
      throw new Error("无法确认 Bot 专属项目");
    }
    return refreshed;
  }

  private async resolveHandoffWorkspace(
    bot: BotRecord,
    context: HandoffWorkspaceContext,
    paseo: Paseo,
  ): Promise<string> {
    if (context.sourceWorkspaceId) {
      const sourceWorkspace = await paseo.workspaces.ref(context.sourceWorkspaceId).refresh();
      if (sourceWorkspace && !sourceWorkspace.archivingAt && !sourceWorkspace.background &&
          isWorkspacePermitted(bot, sourceWorkspace)) {
        return sourceWorkspace.id;
      }
    }
    const defaultWorkspace = await resolveDefaultWorkspace(bot, paseo);
    if (defaultWorkspace) return defaultWorkspace.id;
    const settings = await this.options.readSettings?.() ?? DEFAULT_BOTS_SETTINGS;
    if (settings.projectMode === "per_bot") {
      const topicTitle = context.topicTitle?.trim() || `话题 ${getOpenBotThreads(bot).length + 1}`;
      return (await this.createTopicWorkspace(bot, topicTitle, context.agentId, settings, paseo, context.registerCleanup)).id;
    }
    return (await this.resolveWorkspace(bot, paseo, null, settings)).id;
  }

  private async resolveWorkspace(
    bot: BotRecord,
    paseo: Paseo,
    defaultWorkspace?: Awaited<ReturnType<typeof resolveDefaultWorkspace>>,
    knownSettings?: BotsSettingsValues,
  ): Promise<{ id: string; snapshot?: WorkspaceScopeSnapshot }> {
    defaultWorkspace = defaultWorkspace === undefined ? await resolveDefaultWorkspace(bot, paseo) : defaultWorkspace;
    if (defaultWorkspace) return { id: defaultWorkspace.id, snapshot: defaultWorkspace };

    const legacyHomeId = stableWorkspaceId("bot-home", bot.id);
    const candidates = bot.activeWorkspaceId && bot.activeWorkspaceId !== legacyHomeId
      ? [bot.activeWorkspaceId, legacyHomeId] : [legacyHomeId];
    for (const candidateId of candidates) {
      const existing = await paseo.workspaces.ref(candidateId).refresh();
      if (!existing) continue;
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
          if (existing.archivingAt) throw new Error("Bot 专属工作区正在归档");
          if (existing.metadata?.[BOT_ID_METADATA_KEY] !== bot.id) throw new Error("无法确认 Bot 专属工作区");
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

  createThread({ id, title }: RpcInput<typeof createBotThreadRpc>, paseo: Paseo) {
    return this.withBotLock(id, async () => {
      const normalizedTitle = title?.trim() || undefined;
      const bot = await this.store.transaction((bots) => {
        const found = findBot(bots, id);
        if (getOpenBotThreads(found).length >= BOT_MAX_OPEN_THREADS) {
          throw new Error(MAX_OPEN_THREADS_ERROR);
        }
        return found;
      });
      const [, preflight] = await Promise.all([
        ensureProviderConfigured(paseo, bot.runtime.provider),
        resolveDefaultWorkspace(bot, paseo).then(async (workspace) => workspace
          ? { workspace }
          : { settings: await this.options.readSettings?.() ?? DEFAULT_BOTS_SETTINGS }),
      ]);
      const agentId = randomUUID();
      let createdAgentId: string | undefined;
      let cleanupWorkspace: (() => Promise<void>) | undefined;
      try {
        let placement: { id: string; snapshot?: WorkspaceScopeSnapshot };
        if (preflight.workspace) {
          placement = { id: preflight.workspace.id, snapshot: preflight.workspace };
        } else {
          const { settings } = preflight;
          if (settings.projectMode === "per_bot") {
            const topicTitle = normalizedTitle || `话题 ${getOpenBotThreads(bot).length + 1}`;
            const snapshot = await this.createTopicWorkspace(
              bot, topicTitle, agentId, settings, paseo, (cleanup) => { cleanupWorkspace = cleanup; },
            );
            placement = { id: snapshot.id, snapshot };
          } else {
            placement = await this.resolveWorkspace(bot, paseo, null, settings);
          }
        }
        const workspaceId = placement.id;
        const { model: _model, ...runtime } = bot.runtime;
        const created = await paseo.workspaces.ref(workspaceId).agents.create({
          agentId,
          idempotencyKey: `bot-thread:${agentId}`,
          ...(normalizedTitle ? { title: `${bot.name} · ${normalizedTitle}` } : {}),
          metadata: { [BOT_ID_METADATA_KEY]: bot.id },
          config: { ...runtime, provider: botProviderModel(bot.runtime) },
        });
        createdAgentId = created.id;
        const workspaceSnapshot = placement.snapshot ?? await paseo.workspaces.ref(workspaceId).refresh();
        return await this.store.transaction((bots) => {
          const current = bots.find((entry) => entry.id === id);
          if (!current) throw new Error("Bot 已不存在");
          assertWorkspacePermitted(current, workspaceSnapshot);
          assertOpenThreadCapacity(current, created.id);
          const time = now();
          const thread: BotThreadRef = {
            agentId: created.id,
            workspaceId,
            provider: bot.runtime.provider,
            model: bot.runtime.model,
            ...(normalizedTitle ? { title: normalizedTitle } : {}),
            createdAt: time,
            endedAt: null,
          };
          current.threads.push(thread);
          current.activeAgentId = created.id;
          current.activeWorkspaceId = workspaceId;
          current.updatedAt = time;
          return { agentId: created.id, workspaceId, thread };
        });
      } catch (error) {
        if (createdAgentId) {
          await paseo.agents.ref(createdAgentId).archive?.().catch(() => {});
        }
        if (cleanupWorkspace) {
          await cleanupWorkspace().catch(() => {});
        }
        throw error;
      }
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
        throw new Error("该话题已归档或关闭");
      }
      const workspaceSnapshot = await paseo.workspaces.ref(agent.workspaceId ?? thread.workspaceId).refresh();
      assertWorkspacePermitted(bot, workspaceSnapshot);
      return await this.store.transaction((bots) => {
        const found = findBot(bots, id);
        const target = found.threads.find((entry) => entry.agentId === agentId && !entry.endedAt);
        if (!target) throw new Error("话题不存在或已结束");
        assertWorkspacePermitted(found, workspaceSnapshot);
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
          open: Boolean(thread && !thread.endedAt),
          activeAgentId: bot.activeAgentId,
          activeWorkspaceId: bot.activeWorkspaceId,
        };
      });
      if (!existing.open) {
        return { closed: false, activeAgentId: existing.activeAgentId, activeWorkspaceId: existing.activeWorkspaceId };
      }
      const agent = (await paseo.agents.ref(agentId).refresh())?.agent;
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
          if (agent && !agent.archivedAt) {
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

  ensure(id: string, paseo: Paseo) {
    return this.withBotLock(id, async () => {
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
          } else if (agent.workspaceId && !isExcludedBotSession(agent) && boundBotId(agent) === bot.id) {
            const scope = await fetchWorkspaceScope(bot, agent.workspaceId, paseo);
            if (scope.ok) {
              return { agentId: agent.id, workspaceId: agent.workspaceId };
            }
            if (isBusyBotThread(agent)) {
              throw new Error("当前会话正在运行或等待审批，请完成后再切换工作区。");
            }
            replacingAgentId = agent.id;
          }
        }
      }

      if (!bot.activeAgentId || endedAgentIds.has(bot.activeAgentId)) {
        const openThreads = [...getOpenBotThreads(bot)].reverse();
        for (const candidate of openThreads) {
          if (endedAgentIds.has(candidate.agentId)) continue;
          const agent = (await paseo.agents.ref(candidate.agentId).refresh())?.agent;
          if (!agent || agent.archivedAt) {
            endedAgentIds.add(candidate.agentId);
            continue;
          }
          if (!agent.workspaceId || isExcludedBotSession(agent) || boundBotId(agent) !== bot.id) continue;
          const workspaceSnapshot = await paseo.workspaces.ref(agent.workspaceId).refresh();
          if (!isWorkspacePermitted(bot, workspaceSnapshot)) continue;
          const fallbackAgentId = agent.id;
          const fallbackWorkspaceId = agent.workspaceId;
          const promoted = await this.store.transaction((bots) => {
            const current = findBot(bots, id);
            const time = now();
            for (const deadId of endedAgentIds) markThreadEnded(current, deadId, time);
            const target = current.threads.find((entry) => entry.agentId === fallbackAgentId);
            if (!target || target.endedAt || !isWorkspacePermitted(current, workspaceSnapshot)) return null;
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
            if (boundBotId(snapshot) !== bot.id || snapshot.workspaceId !== workspaceId || isExcludedBotSession(snapshot)) {
              throw new Error("无法恢复 Bot 会话");
            }
            if (snapshot.archivedAt) continue;
            await assertReplacingIdle();
            const workspaceSnapshot = await paseo.workspaces.ref(workspaceId).refresh();
            const bound = await this.store.transaction((bots) => {
              const current = findBot(bots, id);
              assertWorkspacePermitted(current, workspaceSnapshot);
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
          try {
            await assertReplacingIdle();
          } catch (error) {
            await paseo.agents.ref(created.id).archive?.().catch(() => {});
            throw error;
          }
          const workspaceSnapshot = await paseo.workspaces.ref(workspaceId).refresh();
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
  const layoutPreview = process.env.PREVIEW_MODE === "true";
  const requireBotAccess = layoutPreview ? async (_context: PluginHandlerContext) => {
    throw new Error("Bots 隔离预览不提供真实数据接口");
  } : undefined;
  const autonomy = createBotAutonomy();
  const service = new BotService(store, {
    ...options,
    clearAutomatedTurn: (agentId) => autonomy.clearAutomatedTurn(agentId),
  });
  const removePrompt = registerBotPrompt(server, () => store.read(), (id, file) => store.readHandoff(id, file),
    (id) => store.readMemory(id));
  const bridge: FactoryBotsBridge = {
    resolveBotById: async (botId) => (await store.read()).find((bot) => bot.id === botId),
    resolveBotForAgent: async (agentId) => (await store.read()).find((bot) => isActiveBotAgent(bot, agentId)),
    resolveActiveAgentForBot: async (botId) => (await store.read()).find(
      (bot) => bot.id === botId && (bot.activeAgentId || getOpenBotThreads(bot).length > 0),
    ),
    resolveTargetAgentForRun: async (botId, originAgentId) => {
      const bot = (await store.read()).find((entry) => entry.id === botId);
      if (!bot) return;
      if (originAgentId && isActiveBotAgent(bot, originAgentId)) return { bot, agentId: originAgentId };
      if (bot.activeAgentId) return { bot, agentId: bot.activeAgentId };
      const open = getOpenBotThreads(bot);
      const latest = open[open.length - 1];
      return latest ? { bot, agentId: latest.agentId } : undefined;
    },
    autonomy,
  };
  const scheduler = new BotScheduler(store, bridge.autonomy, server.notifications);
  const isInspection = (agentId: string) => bridge.autonomy.getAutomatedTurn(agentId)?.kind === "schedule";
  const removeMemory = registerBotMemory(server, store, new BotMemory(store), isInspection, requireBotAccess);
  const removeObserve = server.addHook("agent.open.before", async (_input, { paseo }) => {
    scheduler.observe(paseo);
  });

  async function turnMessage(agentId: string, turnId: string, paseo: Paseo, limit = 1) {
    const page = await paseo.agents.ref(agentId).timeline.refetch({ direction: "tail", limit, wholeTurns: true });
    const user = page.entries.find(({ turnId: id, item }) => id === turnId && item.type === "user_message")?.item;
    if (user?.type === "user_message") return user;
  }
  const removeBefore = server.addHook("agent.turn.before", async ({ agent, turnId }, { paseo }) => {
    const recovery = scheduler.observe(paseo);
    const botId = isExcludedBotSession(agent) ? null : boundBotId(agent);
    if (!turnId || (!botId && !bridge.autonomy.hasAutomatedTurn(agent.id))) return;
    bridge.autonomy.beginTurn(agent.id, turnId);
    await recovery;
    let shouldInspect = bridge.autonomy.hasAutomatedTurn(agent.id);
    if (!shouldInspect && botId) {
      const bots = await store.read().catch(() => null);
      shouldInspect = bots === null || bots.some(
        (entry) => entry.id === botId && entry.schedules.some((rule) => rule.enabled || Boolean(rule.pendingRun)),
      );
    }
    if (!shouldInspect) return;
    const user = await turnMessage(agent.id, turnId, paseo).catch(() => undefined);
    if (!user?.messageId) return;
    const inspection = botId && user.text.startsWith(BOT_SCHEDULE_MARKER + "\n")
      ? { botId, kind: "schedule" as const } : undefined;
    bridge.autonomy.identifyTurn(agent.id, turnId, user.messageId, inspection);
  });
  const removePermission = server.addHook("agent.permission.before", async ({ agent, request }, { paseo }) => {
    if (!isInspection(agent.id)) return;
    const classified = classifyOperation(request, agent.cwd);
    if ("operation" in classified && classified.operation.kind === "inspect" && !classified.operation.outsideSandbox) return;
    const denyId = onceActions(request)?.deny ?? request.actions?.find((action) => action.behavior === "deny")?.id;
    await paseo.agents.ref(agent.id).respondToPermission({
      requestId: request.id,
      response: { behavior: "deny", selectedActionId: denyId, message: "定时巡检仅允许只读检查。" },
    }).catch(() => {});
  });
  const removeAfter = server.addHook("agent.turn.after", async ({ agent, turnId, outcome }, { paseo }) => {
    const mark = turnId ? bridge.autonomy.finishTurn(agent.id, turnId) : undefined;
    await scheduler.observe(paseo);
    const botId = isExcludedBotSession(agent) ? null : boundBotId(agent);
    const user = turnId && !mark && bridge.autonomy.hasAutomatedTurn(agent.id)
      ? await turnMessage(agent.id, turnId, paseo, 4).catch(() => undefined) : undefined;
    const messageId = mark?.kind === "schedule" ? mark.messageId : (!mark ? user?.messageId : undefined);
    if (messageId) await scheduler.finish(agent.id, messageId, outcome).catch(() => {
      console.warn("[bots] 无法记录巡检结果");
    });
    if (!botId || mark?.kind === "schedule" || user?.text.startsWith(BOT_SCHEDULE_MARKER + "\n")) return;
    void service.autoHandoff(agent.id, paseo).catch(() => console.warn("[bots] 自动续命失败"));
  });
  const removeTurnCleanup = [
    server.addHook("agent.close.after", async ({ agent }) => bridge.autonomy.clearAutomatedTurn(agent.id)),
    server.addHook("agent.archive.after", async ({ agent }) => {
      bridge.autonomy.clearAutomatedTurn(agent.id);
      const botId = boundBotId(agent);
      if (!botId) return;
      await store.transaction((bots) => {
        const bot = bots.find((entry) => entry.id === botId);
        if (bot) markThreadEnded(bot, agent.id);
      }).catch(() => {});
    }),
  ];
  const subscriptions = new Set<() => void>();

  server.handle(listBotsRpc, async (_input, context) => {
    await requireBotAccess?.(context);
    const { paseo } = context;
    scheduler.observe(paseo);
    return { ...await service.list(), hostId: await hostIdFor(paseo) };
  });
  server.handle(createBotRpc, async (draft, context) => {
    await requireBotAccess?.(context);
    return service.create(draft);
  });
  server.handle(updateBotRpc, async (input, context) => {
    await requireBotAccess?.(context);
    return service.update(input);
  });
  server.handle(deleteBotRpc, async ({ id }, context) => {
    await requireBotAccess?.(context);
    return service.delete(id);
  });
  server.handle(adoptBotAgentRpc, async (input, context) => {
    await requireBotAccess?.(context);
    return service.adopt(input, context.paseo);
  });
  server.handle(ensureBotAgentRpc, async ({ id }, context) => {
    await requireBotAccess?.(context);
    return service.ensure(id, context.paseo);
  });
  server.handle(createBotThreadRpc, async (input, context) => {
    await requireBotAccess?.(context);
    return service.createThread(input, context.paseo);
  });
  server.handle(selectBotThreadRpc, async (input, context) => {
    await requireBotAccess?.(context);
    return service.selectThread(input, context.paseo);
  });
  server.handle(closeBotThreadRpc, async (input, context) => {
    await requireBotAccess?.(context);
    return service.closeThread(input, context.paseo);
  });
  server.handle(renameBotThreadRpc, async (input, context) => {
    await requireBotAccess?.(context);
    return service.renameThread(input);
  });
  server.handle(handoffBotThreadRpc, async (input, context) => {
    await requireBotAccess?.(context);
    return service.handoff(input, context.paseo);
  });
  server.handle(readBotHandoffRpc, async ({ id, file }, context) => {
    await requireBotAccess?.(context);
    return { content: await store.readHandoff(id, file) };
  });
  server.handle(upsertBotScheduleRpc, async ({ id, schedule }, context) => {
    await requireBotAccess?.(context);
    scheduler.observe(context.paseo);
    return scheduler.upsert(id, schedule);
  });
  server.handle(deleteBotScheduleRpc, async ({ id, scheduleId }, context) => {
    await requireBotAccess?.(context);
    return scheduler.delete(id, scheduleId);
  });
  server.handle(toggleBotScheduleRpc, async ({ id, scheduleId, enabled }, context) => {
    await requireBotAccess?.(context);
    scheduler.observe(context.paseo);
    return scheduler.toggle(id, scheduleId, enabled);
  });
  server.handle(runBotScheduleRpc, async ({ id, scheduleId }, context) => {
    await requireBotAccess?.(context);
    return scheduler.runNow(id, scheduleId, context.paseo);
  });
  let disposed = false;
  server.handle(watchBotsSubscription, (_input, { paseo, push, signal }): void => {
    if (signal.aborted || disposed) return;

    function subscribeToStore() {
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
    }

    if (!layoutPreview) {
      subscribeToStore();
      return;
    }
    void hostIdFor(paseo).then((hostId) => {
      if (signal.aborted || disposed) return;
      if (hostId !== BOTS_PREVIEW_SERVER_ID) {
        return push({ bots: [], hostId: null, error: "无法确认 Bots 预览主机" });
      }
      return push({ bots: [], hostId: null, error: null, layoutPreview: true });
    }).catch(() => {});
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
  return Object.assign(cleanup, { bridge, isInspection, subscribe: store.subscribe.bind(store) });
}
