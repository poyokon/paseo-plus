import { readFile } from "node:fs/promises";
import type { PluginHandlerContext, PluginServerContext } from "@getpaseo/plugin/server";
import { BOT_ID_METADATA_KEY, type BotRecord } from "../../shared/bots";
import { TASK_BOT, taskCandidate } from "../../shared/bot-workspaces";
import { botCleanupHistory, cleanupBotTask, type CleanupEntry } from "../../shared/bot-cleanup";
import { SUPERVISOR_AGENT, WORKSPACE_SOURCE } from "../../shared/supervisor-workspaces";
import { pluginDataFile, writeJsonAtomic } from "../data-dir";
import type { createWorktreeManager } from "./service";

type Paseo = PluginHandlerContext["paseo"];
type Workspace = Awaited<ReturnType<Paseo["workspaces"]["list"]>>["entries"][number];
type Resolve = (id: string) => Promise<BotRecord | undefined>;

export async function ownedTask(paseo: Paseo, ws: Workspace, botId: string, resolve: Resolve) {
  if (!ws.parentWorkspaceId || !taskCandidate(ws.metadata) || ws.background || ws.internal ||
      ws.pinnedAt || ws.archivingAt || ws.status !== "done") return false;
  const bot = await resolve(botId);
  if (!bot || bot.id !== botId || bot.threads.some(t => t.workspaceId === ws.id) ||
      bot.scope.defaultWorkspaceId === ws.id) return false;
  const topics = bot.threads.filter(t => t.workspaceId === ws.parentWorkspaceId);
  const caller = ws.metadata?.[SUPERVISOR_AGENT];
  if (ws.metadata?.[TASK_BOT] != null) {
    return ws.metadata[TASK_BOT] === botId && topics.some(t => t.agentId === caller);
  }
  const marker = ws.metadata?.[WORKSPACE_SOURCE] ?? ws.metadata?.['"paseo-plus.workspaceSource"'];
  if (marker !== "supervisor" || topics.length !== 1 || (caller && topics[0].agentId !== caller)) return false;
  const parent = await paseo.workspaces.ref(ws.parentWorkspaceId).refresh();
  return parent?.id === ws.parentWorkspaceId && parent.metadata?.[BOT_ID_METADATA_KEY] === botId;
}

export function registerBotCleanup(server: PluginServerContext, resolve: Resolve,
  clean: ReturnType<typeof createWorktreeManager>["cleanBotTask"], file = pluginDataFile("bot-task-cleanup.json")) {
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
        ws.workspaceKind !== input.kind || !await ownedTask(paseo, ws, input.botId, resolve)) {
      throw new Error("工作区状态或归属已变化，请刷新");
    }
    const message = await clean(paseo, ws, false, fresh => ownedTask(paseo, fresh, input.botId, resolve))
      .catch(() => "未确认归档结果，请刷新核对");
    return record(ws, input.botId, false, message);
  });
  return { clean, record, flush: () => writes };
}
