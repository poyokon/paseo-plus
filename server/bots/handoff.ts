import { readWorkspace, verifyHomeAgent } from "./background";
import { randomUUID } from "node:crypto";
import { unlink } from "node:fs/promises";
import { isDeepStrictEqual } from "node:util";
import { join } from "node:path";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import type { RpcInput } from "@getpaseo/plugin";
import { BOT_HANDOFF_METADATA_KEY, BOT_ID_METADATA_KEY, allowsBotProject, botProviderModel, boundBotId,
  isExcludedBotSession, type BotRecord, type handoffBotThreadRpc } from "../../shared/bots";
import type { BotStore } from "./store";
import { ensureProviderConfigured } from "./provider";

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

export type WorkspaceScopeSnapshot = { projectId?: string | null; metadata?: Readonly<Record<string, unknown>> } | null;

export function isWorkspacePermitted(bot: BotRecord, workspace: WorkspaceScopeSnapshot): boolean {
  if (bot.scope.mode === "all_projects") return true;
  if (!workspace) return false;
  return workspace.metadata?.[BOT_ID_METADATA_KEY] === bot.id ||
    allowsBotProject(bot.scope, workspace.projectId ?? null);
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
  resolveWorkspace: (bot: BotRecord, context: HandoffWorkspaceContext) => Promise<string>,
  options: HandoffOptions,
  expectedAgentId?: string,
) {
  let createdId: string | undefined;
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
    async function refreshIdle() {
      const agent = (await previous.refresh())?.agent;
      const target = bot.threads.find(item => item.agentId === targetAgentId);
      if (!agent || agent.id !== targetAgentId || agent.internal || agent.archivedAt || agent.status === "closed" ||
          (target && target.workspaceId !== agent.workspaceId) || !agent.workspaceId || boundBotId(agent) !== input.id || isExcludedBotSession(agent)) {
        throw new Error("无法确认旧线程的 Bot 归属");
      }
      if (bot.backgroundHomes?.[agent.workspaceId]) await readWorkspace(bot, agent.workspaceId, paseo);
      if (isBusyBotThread(agent)) throw new Error("旧线程正在处理消息或等待审批，请等待完成后再续命");
      if (expectedAgentId && !shouldAutoHandoff(bot, agent)) throw new Error("自动续命条件已变更");
      return agent;
    }
    const agent = await refreshIdle();
    const page = await previous.timeline.refetch({ direction: "tail", limit: 80, projection: "canonical" })
      .catch(() => null);
    const messages = (page?.entries ?? []).flatMap(({ item }) => {
      if (item.type !== "user_message" && item.type !== "assistant_message") return [];
      return [`- ${item.type === "user_message" ? "用户" : "助理"}：${redactHandoff(item.text).slice(0, 900)}`];
    }).slice(-20);
    const tasks = options.factorySummary
      ? await Promise.resolve().then(() => options.factorySummary!(bot.id, agent.id)).catch(() => "")
      : "";
    const fallback = [
      "# 线程交接摘要",
      input.note && `## 交接备注\n${redactHandoff(input.note).slice(0, 1400)}`,
      tasks && `## 进行中的工厂任务\n${redactHandoff(tasks).slice(0, 1400)}`,
      `## 最近对话（较新在前）\n${messages.reverse().join("\n") || "暂无可用对话。"}`,
    ].filter(Boolean).join("\n\n");
    let content = fallback;
    if (options.summarize) {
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
    const runtime = input.runtime ?? bot.runtime;
    await ensureProviderConfigured(paseo, runtime.provider);
    const existingThread = bot.threads.find(({ agentId }) => agentId === previousId);
    const threadTitle = existingThread?.title?.trim() || undefined;
    const nextAgentId = randomUUID();
    const workspaceId = await resolveWorkspace(bot, {
      sourceWorkspaceId: existingThread?.workspaceId ?? agent.workspaceId!,
      topicTitle: threadTitle,
      agentId: nextAgentId,
      registerCleanup: (cleanup) => { cleanupWorkspace = cleanup; },
    });
    cleanupHandoff = async () => unlink(join(await store.handoffsDir(bot.id), handoffFile));
    await store.writeHandoff(bot.id, handoffFile, redactHandoff(content).slice(0, 30_000));
    await refreshIdle();
    const { model: _model, ...config } = runtime;
    const created = await paseo.workspaces.ref(workspaceId).agents.create({
      agentId: nextAgentId,
      ...(threadTitle ? { title: `${bot.name} · ${threadTitle}` } : {}),
      metadata: { [BOT_ID_METADATA_KEY]: bot.id, [BOT_HANDOFF_METADATA_KEY]: handoffFile },
      config: { ...config, provider: botProviderModel(runtime) },
    });
    if (created.id !== nextAgentId) throw new Error("无法确认续命会话");
    await verifyHomeAgent(bot, created.id, workspaceId, paseo);
    createdId = created.id;
    await refreshIdle();
    const workspace = await readWorkspace(bot, workspaceId, paseo);
    if (!workspace || workspace.id !== workspaceId || workspace.archivingAt) {
      throw new Error("无法确认续命工作区可用");
    }
    if (!isWorkspacePermitted(bot, workspace)) {
      throw new Error("该会话所在项目不在当前 Bot 的允许范围内。");
    }
    let old = bot.threads.find(({ agentId }) => agentId === previousId);
    if (!old) {
      old = { agentId: previousId, workspaceId: agent.workspaceId!, createdAt: bot.createdAt };
      bot.threads.push(old);
    }
    old.provider ??= agent.provider;
    old.model ??= agent.model ?? undefined;
    old.endedAt = time;
    old.successorAgentId = created.id;
    if (!expectedAgentId || bot.activeAgentId === previousId) {
      bot.activeAgentId = created.id;
      bot.activeWorkspaceId = workspaceId;
    }
    bot.runtime = runtime;
    bot.updatedAt = time;
    bot.threads.push({
      agentId: created.id,
      workspaceId,
      createdAt: time,
      provider: runtime.provider,
      model: runtime.model,
      ...(old.title ? { title: old.title } : {}),
      handoffFile,
    });
    result = await store.transaction((bots) => {
      const index = bots.findIndex(({ id }) => id === input.id);
      if (!isDeepStrictEqual(bots[index], original)) {
        throw new Error("Bot 状态已变更，请刷新后重试");
      }
      bots[index] = bot;
      return { bot, agentId: created.id, workspaceId, handoffFile };
    });
  } catch (error) {
    if (createdId) {
      await paseo.agents.ref(createdId).archive?.().catch(() => {});
    }
    await cleanupHandoff?.().catch(() => {});
    if (cleanupWorkspace) {
      await cleanupWorkspace().catch(() => {});
    }
    throw error;
  }

  if (input.archivePrevious && previousId) {
    try {
      const previous = paseo.agents.ref(previousId);
      const agent = (await previous.refresh())?.agent;
      const prior = result.bot.threads.find(thread => thread.agentId === previousId);
      if (prior && result.bot.backgroundHomes?.[prior.workspaceId]) await readWorkspace(result.bot, prior.workspaceId, paseo);
      if (!agent || agent.id !== previousId || agent.internal || prior?.workspaceId !== agent.workspaceId ||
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
