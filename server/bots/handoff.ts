import { assertHome, assertNewHome, boundWorkspaceId, isWorkspacePermitted, readWorkspace, verifyHomeAgent } from "./background";
import { randomUUID } from "node:crypto";
import { unlink } from "node:fs/promises";
import { isDeepStrictEqual } from "node:util";
import { join } from "node:path";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import type { RpcInput } from "@getpaseo/plugin";
import { BOT_HANDOFF_METADATA_KEY, BOT_ID_METADATA_KEY, botTopicRuntime, botProviderModel, boundBotId,
  isExcludedBotSession, normalizeProviderId, safeBotMode, type BotRecord, type handoffBotThreadRpc } from "../../shared/bots";
import type { BotStore, StoredBot } from "./store";
import { crossProviderRuntime, ensureProviderConfigured, isUnattendedBotMode, validateBotMode } from "./provider";

type Paseo = PluginHandlerContext["paseo"];
type Agent = NonNullable<Awaited<ReturnType<ReturnType<Paseo["agents"]["ref"]>["refresh"]>>>["agent"];
export type HandoffInput = RpcInput<typeof handoffBotThreadRpc>;
export interface HandoffOptions {
  summarize?(source: string): Promise<string>;
  factorySummary?(botId: string, agentId: string): Promise<string>;
}

export function isBusyBotThread(agent: Agent) {
  return agent.status === "running" || agent.status === "initializing" || agent.attentionReason === "permission" ||
    Boolean(agent.activeTurn || agent.pendingPermissions?.length);
}

export function shouldAutoHandoff(bot: BotRecord, agent: Agent) {
  const used = agent.lastUsage?.contextWindowUsedTokens;
  const max = agent.lastUsage?.contextWindowMaxTokens;
  return bot.autonomy.autoHandoffMode === "auto_when_idle" && !agent.archivedAt &&
    agent.status === "idle" && !isBusyBotThread(agent) && used != null && max != null && max > 0 &&
    used / max >= bot.autonomy.autoHandoffOnContextRatio;
}

export function redactHandoff(text: string) {
  return text
    .replace(/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g, "[已脱敏私钥]")
    .replace(/\bBearer\s+[^\s"'\x60,;]+/gi, "Bearer [已脱敏]")
    .replace(/\b((?:[\w-]*token|[\w-]*api[_ -]?key|[\w-]*secret|authorization)["']?\s*[:=]\s*["']?)[^\s"'\x60,;]+/gi, "$1[已脱敏]")
    .replace(/\b(?:sk-[\w-]{12,}|gh[pousr]_[\w-]{12,}|github_pat_[\w-]{12,}|eyJ[\w-]+\.[\w-]+\.[\w-]+)\b/g, "[已脱敏]");
}

export type WorkspaceScopeSnapshot = Awaited<ReturnType<typeof readWorkspace>>;

function checkPlacement(bot: StoredBot, workspace: WorkspaceScopeSnapshot) {
  if (!workspace || workspace.archivingAt) throw new Error("无法确认续命工作区可用");
  assertHome(bot, workspace);
  assertNewHome(bot, workspace.id);
  if ((bot.chatWorkspace === "background") !== !!workspace.background) throw new Error("续命工作区模式已变更");
  if (!isWorkspacePermitted(bot, workspace)) throw new Error("该会话所在项目不在当前 Bot 的允许范围内。");
}

export interface HandoffWorkspaceContext {
  sourceWorkspaceId: string;
  topicTitle?: string;
  agentId: string;
  registerCleanup: (cleanup: () => Promise<void>) => void;
}

export async function handoffBotThread(
  store: BotStore,
  input: HandoffInput,
  paseo: Paseo,
  resolveWorkspace: (bot: StoredBot, context: HandoffWorkspaceContext) => Promise<string>,
  options: HandoffOptions,
  expectedAgentId?: string,
) {
  let cleanupCreated: (() => Promise<void>) | undefined;
  let previousId: string | undefined;
  let cleanupWorkspace: (() => Promise<void>) | undefined;
  let cleanupHandoff: (() => Promise<void>) | undefined;
  let result;
  try {
    const { bot: original, targetAgentId } = await store.transaction((bots) => {
      const bot = bots.find(({ id }) => id === input.id);
      const targetAgentId = input.agentId ?? bot?.activeAgentId;
      if (!bot || !targetAgentId || (expectedAgentId && targetAgentId !== expectedAgentId)) {
        throw new Error("Bot 的活跃线程已变更，请刷新后重试");
      }
      if (input.agentId) {
        const targetThread = bot.threads.find(({ agentId }) => agentId === input.agentId);
        if (targetThread ? Boolean(targetThread.endedAt) : bot.activeAgentId !== input.agentId) {
          throw new Error("话题不存在或已结束");
        }
      }
      return { bot, targetAgentId };
    });
    const bot = structuredClone(original);
    previousId = targetAgentId;
    const previous = paseo.agents.ref(previousId);
    const existingThread = bot.threads.find(({ agentId }) => agentId === targetAgentId);
    let sourceRuntime: BotRecord["runtime"] | undefined;
    function checkLatest(latest: StoredBot | undefined) {
      if (!latest || latest.chatWorkspace !== original.chatWorkspace ||
          !isDeepStrictEqual(latest.scope, original.scope) || !isDeepStrictEqual(latest.runtime, original.runtime) ||
          !isDeepStrictEqual(latest.threads, original.threads) || latest.activeAgentId !== original.activeAgentId ||
          latest.activeWorkspaceId !== original.activeWorkspaceId || !isDeepStrictEqual(latest.autonomy, original.autonomy)) {
        throw new Error("Bot 状态已变更，请刷新后重试");
      }
      return latest;
    }
    const currentBot = () => store.transaction(bots => checkLatest(bots.find(item => item.id === input.id)));
    async function refreshIdle() {
      const agent = (await previous.refresh())?.agent;
      const latest = await currentBot();
      const expected = boundWorkspaceId(latest, targetAgentId);
      if (!agent || agent.id !== targetAgentId || agent.internal || agent.archivedAt || agent.status === "closed" ||
          !expected || expected !== agent.workspaceId || boundBotId(agent) !== input.id || isExcludedBotSession(agent)) {
        throw new Error("无法确认旧线程的 Bot 归属");
      }
      if (!agent.provider) throw new Error("无法确认旧线程的服务商");
      if (isBusyBotThread(agent)) throw new Error("旧线程正在处理消息或等待审批，请等待完成后再续命");
      const live = botTopicRuntime(latest, existingThread, agent);
      if (sourceRuntime && !isDeepStrictEqual(sourceRuntime, live)) throw new Error("旧线程设置已变更，请重新续命");
      sourceRuntime = live;
      if (expectedAgentId && !shouldAutoHandoff(latest, agent)) throw new Error("自动续命条件已变更");
      const source = await readWorkspace(latest, expected, paseo);
      if (!source) throw new Error("无法确认续命工作区可用");
      const current = await currentBot();
      assertHome(current, source);
      assertNewHome(current, expected);
      return { agent, readable: isWorkspacePermitted(current, source) };
    }
    const { agent, readable } = await refreshIdle();
    const page = readable ? await previous.timeline.refetch({ direction: "tail", limit: 80, projection: "canonical" })
      .catch(() => null) : null;
    if (readable && !(await refreshIdle()).readable) throw new Error("无法确认续命工作区可用");
    const messages = (page?.entries ?? []).flatMap(({ item }) => {
      if (item.type !== "user_message" && item.type !== "assistant_message") return [];
      return [`- ${item.type === "user_message" ? "用户" : "助理"}：${redactHandoff(item.text).slice(0, 900)}`];
    }).slice(-20);
    const tasks = readable && options.factorySummary
      ? await Promise.resolve().then(() => options.factorySummary!(bot.id, agent.id)).catch(() => "")
      : "";
    const fallback = [
      "# 线程交接摘要",
      input.note && `## 交接备注\n${redactHandoff(input.note).slice(0, 1400)}`,
      tasks && `## 进行中的工厂任务\n${redactHandoff(tasks).slice(0, 1400)}`,
      `## 最近对话（较新在前）\n${messages.reverse().join("\n") || "暂无可用对话。"}`,
    ].filter(Boolean).join("\n\n");
    let content = fallback;
    if (readable && options.summarize) {
      if (!(await refreshIdle()).readable) throw new Error("无法确认续命工作区可用");
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        content = (await Promise.race([
          options.summarize(fallback),
          new Promise<string>((resolve) => { timer = setTimeout(() => resolve(""), 5_000); }),
        ])).trim() || fallback;
      } catch {
        content = fallback;
      } finally {
        clearTimeout(timer);
      }
    }

    const time = new Date().toISOString();
    const handoffFile = `${time.replace(/[.:]/g, "-")}-${randomUUID()}.md`;
    const live = botTopicRuntime(bot, existingThread, agent);
    const { provider } = live;
    const authorized = provider === normalizeProviderId(bot.runtime.provider) && agent.currentModeId === bot.runtime.modeId;
    let modeId = agent.currentModeId?.trim() || undefined;
    let sourceModes = agent.availableModes ?? [];
    if (!input.runtime) {
      if (!modeId) {
        modeId = safeBotMode(sourceModes);
      } else if (!authorized) {
        const isSafeMode = (modes: readonly { id: string; isUnattended?: boolean }[]) =>
          modes.some(mode => mode.id === modeId && mode.isUnattended === false) ||
          (modeId !== "full-access" && safeBotMode([{ id: modeId! }]) === modeId &&
            !modes.some(mode => mode.id === modeId && mode.isUnattended === true));
        if (!isUnattendedBotMode(agent) && !sourceModes.length && safeBotMode([{ id: modeId }]) !== modeId) {
          const listed = await paseo.providers?.listModes?.(provider).catch(() => undefined);
          sourceModes = listed && !listed.error && listed.modes?.length
            ? listed.modes
            : (await ensureProviderConfigured(paseo, provider))?.modes ?? [];
        }
        if (isUnattendedBotMode({ currentModeId: modeId, availableModes: sourceModes }) || !isSafeMode(sourceModes)) {
          modeId = safeBotMode(sourceModes);
        }
      }
    }
    const selected = input.runtime ?? { ...live, modeId };
    if (!selected.model) throw new Error("无法确认续命会话的模型");
    const cross = normalizeProviderId(selected.provider) !== provider;
    if (!cross && selected.modeId && selected.modeId !== agent.currentModeId) {
      await validateBotMode(paseo, provider, selected.modeId, sourceModes.length ? sourceModes : agent.availableModes);
    }
    if (cross && (!readable || !page || page.error)) {
      throw new Error("无法读取当前对话生成摘要，请稍后重试");
    }
    const runtime = cross ? await crossProviderRuntime(paseo, selected) : selected;
    if (!cross) await ensureProviderConfigured(paseo, runtime.provider);
    const threadTitle = existingThread?.title?.trim() || undefined;
    const nextAgentId = randomUUID();
    const workspaceId = await resolveWorkspace(await currentBot(), {
      sourceWorkspaceId: existingThread?.workspaceId ?? agent.workspaceId!,
      topicTitle: threadTitle,
      agentId: nextAgentId,
      registerCleanup: (cleanup) => { cleanupWorkspace = cleanup; },
    });
    cleanupHandoff = async () => unlink(join(await store.handoffsDir(bot.id), handoffFile));
    await store.writeHandoff(bot.id, handoffFile, redactHandoff(content).slice(0, 30_000));
    await refreshIdle();
    const before = await readWorkspace(await currentBot(), workspaceId, paseo);
    const owner = await currentBot();
    checkPlacement(owner, before);
    const { model: _model, ...config } = runtime;
    const created = await paseo.workspaces.ref(workspaceId).agents.create({
      agentId: nextAgentId,
      ...(threadTitle ? { title: `${bot.name} · ${threadTitle}` } : {}),
      metadata: { [BOT_ID_METADATA_KEY]: bot.id, [BOT_HANDOFF_METADATA_KEY]: handoffFile },
      config: { ...config, provider: botProviderModel(runtime) },
    });
    if (created.id !== nextAgentId) throw new Error("无法确认续命会话");
    cleanupCreated = async () => {
      const orphan = await verifyHomeAgent(owner, created.id, workspaceId, paseo);
      if (orphan.metadata?.[BOT_HANDOFF_METADATA_KEY] === handoffFile && !isBusyBotThread(orphan)) {
        await paseo.agents.ref(created.id).archive?.();
      }
    };
    await refreshIdle();
    const workspace = await readWorkspace(await currentBot(), workspaceId, paseo);
    const successor = await verifyHomeAgent(owner, created.id, workspaceId, paseo);
    if (!successor.provider || successor.metadata?.[BOT_HANDOFF_METADATA_KEY] !== handoffFile) throw new Error("无法确认续命会话");
    if (normalizeProviderId(successor.provider) !== normalizeProviderId(runtime.provider) ||
        (runtime.modeId && successor.currentModeId !== runtime.modeId)) {
      throw new Error("后继会话的服务商或权限与本次交接选择不一致");
    }
    if ((!runtime.modeId || (!input.runtime && !authorized)) && isUnattendedBotMode(successor)) {
      throw new Error("后继会话启用了未选择的无人值守权限");
    }
    await refreshIdle();
    let old = existingThread;
    if (!old) {
      old = { agentId: previousId, workspaceId: agent.workspaceId!, createdAt: bot.createdAt };
      bot.threads.push(old);
    }
    old.provider = provider;
    if (live.model) old.model = live.model;
    old.modeId = agent.currentModeId ?? null;
    old.endedAt = time;
    old.successorAgentId = created.id;
    if (!expectedAgentId || bot.activeAgentId === previousId) {
      bot.activeAgentId = created.id;
      bot.activeWorkspaceId = workspaceId;
    }
    bot.updatedAt = time;
    bot.threads.push({
      agentId: created.id,
      workspaceId,
      createdAt: time,
      provider: runtime.provider,
      model: runtime.model,
      modeId: runtime.modeId ?? null,
      ...(old.title ? { title: old.title } : {}),
      handoffFile,
    });
    result = await store.transaction((bots) => {
      const index = bots.findIndex(({ id }) => id === input.id);
      const current = checkLatest(bots[index]);
      checkPlacement(current, workspace);
      if (!isDeepStrictEqual(current.backgroundHomes?.[workspaceId], owner.backgroundHomes?.[workspaceId]) ||
          !isDeepStrictEqual({ ...current, backgroundHomes: undefined }, { ...original, backgroundHomes: undefined })) {
        throw new Error("Bot 状态已变更，请刷新后重试");
      }
      bot.backgroundHomes = current.backgroundHomes;
      bots[index] = bot;
      return { bot, agentId: created.id, workspaceId, handoffFile };
    });
  } catch (error) {
    await cleanupCreated?.().catch(() => {});
    await cleanupHandoff?.().catch(() => {});
    if (cleanupWorkspace) {
      await cleanupWorkspace().catch(() => {});
    }
    throw error;
  }

  if (input.archivePrevious && previousId) {
    try {
      const previous = paseo.agents.ref(previousId);
      const prior = result.bot.threads.find(thread => thread.agentId === previousId);
      if (!prior) return result;
      const workspace = await readWorkspace(result.bot, prior.workspaceId, paseo);
      const agent = (await previous.refresh())?.agent;
      const latest = (await store.read()).find(item => item.id === input.id);
      const ended = latest?.threads.find(thread => thread.agentId === previousId);
      if (!latest || !ended?.endedAt || ended.successorAgentId !== result.agentId ||
          ended.workspaceId !== prior.workspaceId || !isWorkspacePermitted(latest, workspace)) return result;
      assertHome(latest, workspace);
      if (!agent || agent.id !== previousId || agent.internal || prior.workspaceId !== agent.workspaceId ||
          isExcludedBotSession(agent) || boundBotId(agent) !== input.id || isBusyBotThread(agent)) {
        console.warn("[bots] 续命已完成，旧线程当前无法归档");
      } else if (!agent.archivedAt) {
        await previous.archive();
      }
    } catch {
      console.warn("[bots] 续命已完成，旧线程归档失败");
    }
  }
  return result;
}
