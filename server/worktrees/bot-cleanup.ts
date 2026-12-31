import { readFile } from "node:fs/promises";
import type { PluginHandlerContext, PluginServerContext } from "@getpaseo/plugin/server";
import {
  BOT_ID_METADATA_KEY, boundBotId, isExcludedBotSession, isUpstreamHelper, isUpstreamRoutine,
  UPSTREAM_BOT_LABEL, upstreamBotId, type BotRecord,
} from "../../shared/bots";
import { upstreamOwnerId, upstreamOwnerKey } from "../../shared/upstream-bots";
import type { UpstreamBots } from "../bots/upstream";
import { boundedProbe } from "./cleanup-safety";
import { TASK_BOT, taskCandidate } from "../../shared/bot-workspaces";
import { botCleanupHistory, cleanupBotTask, type CleanupEntry } from "../../shared/bot-cleanup";
import { SUPERVISOR_AGENT, WORKSPACE_SOURCE } from "../../shared/supervisor-workspaces";
import { pluginDataFile, writeJsonAtomic } from "../data-dir";
import type { createWorktreeManager } from "./service";

type Paseo = PluginHandlerContext["paseo"];
type Workspace = Awaited<ReturnType<Paseo["workspaces"]["list"]>>["entries"][number];
type Resolve = (id: string) => Promise<BotRecord | undefined>;
export type Upstream = Pick<UpstreamBots, "findOwner">;

export async function taskCaller(paseo: Paseo, caller: string, parent: string, upstream?: Upstream) {
  const actor = (await boundedProbe(AbortSignal.timeout(2000),
    () => paseo.agents.ref(caller).refresh()).catch(() => null))?.agent;
  if (!actor || actor.id !== caller || actor.internal || actor.archivedAt || actor.workspaceId !== parent ||
      isExcludedBotSession(actor) || isUpstreamHelper(actor) || isUpstreamRoutine(actor)) return;
  const botId = boundBotId(actor);
  const original = upstreamBotId(actor);
  const legacy = Object.hasOwn(actor.metadata ?? {}, BOT_ID_METADATA_KEY) || Object.hasOwn(actor.labels ?? {}, BOT_ID_METADATA_KEY);
  if (Object.hasOwn(actor.labels ?? {}, UPSTREAM_BOT_LABEL)) {
    if (!original || legacy) return;
    const id = upstreamOwnerId(original);
    if ((await upstream?.findOwner(id))?.id === id) return { botId: id };
    return;
  }
  if (legacy && !botId) return;
  return { botId };
}

export async function ownedTask(paseo: Paseo, ws: Workspace, botId: string, resolve: Resolve, upstream?: Upstream) {
  if (!ws.parentWorkspaceId || !taskCandidate(ws.metadata) || ws.background || ws.internal ||
      ws.pinnedAt || ws.archivingAt || ws.status !== "done") return false;
  const caller = ws.metadata?.[SUPERVISOR_AGENT];
  if (upstreamOwnerKey(botId)) {
    return ws.workspaceKind === "worktree" && ws.metadata?.[TASK_BOT] === botId &&
      ws.metadata[WORKSPACE_SOURCE] === "supervisor" && typeof caller === "string" &&
      (await taskCaller(paseo, caller, ws.parentWorkspaceId, upstream))?.botId === botId;
  }
  const bot = await resolve(botId);
  if (!bot || bot.id !== botId || bot.threads.some(t => t.workspaceId === ws.id) ||
      bot.scope.defaultWorkspaceId === ws.id) return false;
  const topics = bot.threads.filter(t => t.workspaceId === ws.parentWorkspaceId);
  if (ws.metadata?.[TASK_BOT] != null) {
    return ws.metadata[TASK_BOT] === botId && topics.some(t => t.agentId === caller);
  }
  const marker = ws.metadata?.[WORKSPACE_SOURCE] ?? ws.metadata?.['"paseo-plus.workspaceSource"'];
  if (marker !== "supervisor" || topics.length !== 1 || (caller && topics[0].agentId !== caller)) return false;
  const parent = await paseo.workspaces.ref(ws.parentWorkspaceId).refresh();
  return parent?.id === ws.parentWorkspaceId && parent.metadata?.[BOT_ID_METADATA_KEY] === botId;
}

export function registerBotCleanup(server: PluginServerContext, resolve: Resolve,
  clean: ReturnType<typeof createWorktreeManager>["cleanBotTask"], file = pluginDataFile("bot-task-cleanup.json"), upstream?: Upstream) {
  let entries: CleanupEntry[] = [];
  let writes = readFile(file, "utf8").then(raw => {
    entries = botCleanupHistory.output.parse(JSON.parse(raw));
  }).catch(error => {
    if (error.code !== "ENOENT") throw error;
  });
  void writes.catch(() => console.warn("[bot-tasks] cleanup history unavailable"));
  async function record(ws: Workspace, botId: string, automatic: boolean, message: string) {
    const item = { botId, id: ws.id, name: ws.title || ws.name, automatic, time: new Date().toISOString(),
      archived: !message, message: message || (ws.workspaceKind === "worktree" ? "已归档并移除工作树，分支保留" : "已归档，目录保留") };
    writes = writes.then(async () => {
      entries = [item, ...entries].slice(0, 200);
      await writeJsonAtomic(file, entries);
    });
    await writes;
    return item;
  }
  server.handle(botCleanupHistory, async ({ botId }) => {
    if (process.env.PREVIEW_MODE === "true") return [];
    await writes;
    return entries.filter(item => !botId || item.botId === botId).slice(0, 30);
  });
  server.handle(cleanupBotTask, async (input, { paseo }) => {
    if (process.env.PREVIEW_MODE === "true") throw new Error("预览模式不可清理");
    await writes;
    const ws = await paseo.workspaces.ref(input.id).refresh();
    if (!ws || ws.id !== input.id || ws.createdAt !== input.createdAt || ws.projectId !== input.projectId ||
        ws.workspaceKind !== input.kind || !await ownedTask(paseo, ws, input.botId, resolve, upstream)) {
      throw new Error("工作区状态或归属已变化，请刷新");
    }
    const message = await clean(paseo, ws, false, fresh => ownedTask(paseo, fresh, input.botId, resolve, upstream))
      .catch(() => "未确认归档结果，请刷新核对");
    return record(ws, input.botId, false, message);
  });
  return { clean, record, flush: () => writes };
}
