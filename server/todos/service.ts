import type { RpcInput } from "@getpaseo/plugin";
import type { AgentToolContext, PluginHandlerContext, PluginServerContext } from "@getpaseo/plugin/server";
import { boundBotId, type BotRecord } from "../../shared/bots";
import type { NextPromptSettingsValues } from "../../shared/next-prompt";
import { captureTodo, createTodo, deleteTodo, listTodos, updateTodo, watchTodos, type TodoSource } from "../../shared/todos";
import { isBusyBotThread } from "../bots/handoff";
import { hasOtherUnarchivedAgents } from "../bots/service";
import { withAbort } from "../next-prompt/predictor";
import { registerTodoTools } from "./tools";
import { TodoStore } from "./store";
import { checkpoint, redactTodo } from "./summarizer";

type Paseo = PluginHandlerContext["paseo"];
type Capture = RpcInput<typeof captureTodo>;
interface Options {
  settings(): Promise<NextPromptSettingsValues>;
  findBot(id: string): Promise<Pick<BotRecord, "id" | "name"> | undefined>;
  owner(agentId: string): Promise<Pick<BotRecord, "id" | "name"> | undefined>;
  closeTopic(id: string, agentId: string, paseo: Paseo): Promise<{ closed: boolean }>;
}

async function archive(paseo: Paseo, input: Capture, source: TodoSource, options: Options, updatedAt: string) {
  const { agentId, workspaceId } = input;
  const workspace = await paseo.workspaces.ref(workspaceId).refresh();
  if (!workspace || workspace.id !== workspaceId || workspace.archivingAt ||
    workspace.projectId !== source.projectId) return "工作区状态已变化，未归档。";
  if (!source.botId && await hasOtherUnarchivedAgents(paseo, workspaceId, agentId)) {
    return "工作区还有其他会话或无法核实，未归档。";
  }
  const owner = await options.owner(agentId);
  const ref = paseo.agents.ref(agentId);
  const queue = await ref.queue.list();
  if (queue.items.length) return "会话有排队中的消息，未归档。";
  const agent = (await ref.refresh())?.agent;
  if (!agent || agent.id !== agentId || agent.archivedAt || agent.workspaceId !== workspaceId ||
    (boundBotId(agent) ?? owner?.id) !== source.botId || owner?.id !== source.botId) {
    return "会话归属或状态已变化，未归档。";
  }
  if (isBusyBotThread(agent)) return "会话正在运行或等待审批，未归档。";
  if (agent.updatedAt !== updatedAt) return "提炼断点期间会话已变化，未归档。";
  if (source.botId) {
    const result = await options.closeTopic(source.botId, agentId, paseo);
    if (!result.closed) return "未能关闭 Bot 话题，请检查话题状态。";
    if (!(await ref.refresh())?.agent.archivedAt) return "Bot 话题已关闭，原会话归档未确认。";
  } else {
    const result = await paseo.workspaces.archive(workspaceId);
    if (result.error || result.workspaceId !== workspaceId || !result.archivedAt) return "工作区归档未确认。";
  }
}

async function resolveSource(paseo: Paseo, input: Capture, options: Options, caller?: AgentToolContext) {
  const { agentId, workspaceId } = input;
  if (input.hostId && (await paseo.hosts.list()).self.serverId !== input.hostId) throw new Error("请在会话所属主机转入待办。");
  const [snapshot, workspace, settings, owner] = await Promise.all([
    paseo.agents.ref(agentId).refresh(), paseo.workspaces.ref(workspaceId).refresh(),
    withAbort(options.settings(), AbortSignal.timeout(1500)).catch(() => undefined),
    options.owner(agentId),
  ]);
  const agent = snapshot?.agent;
  if (!agent || agent.id !== agentId || agent.workspaceId !== workspaceId || !workspace || workspace.id !== workspaceId) {
    throw new Error("无法确认会话所属工作区。");
  }
  const clean = (text: string) => redactTodo(text, settings?.apiKey);
  const botId = boundBotId(agent) ?? owner?.id;
  if (caller && (agent.archivedAt || agent.status === "closed" || workspace.archivingAt ||
    (boundBotId(caller.agent) ?? botId) !== botId || botId !== owner?.id)) {
    throw new Error("无法核实当前会话状态或 Bot 归属。");
  }
  const bot = botId && (owner?.id === botId ? owner : await options.findBot(botId));
  const workspaceTitle = clean(workspace.title || workspace.name || "");
  const source: TodoSource = {
    kind: botId ? "bot" : "workspace", botId, botName: bot ? clean(bot.name) : undefined,
    agentId, workspaceId, workspaceTitle, projectId: workspace.projectId,
    projectName: clean(workspace.projectCustomName || workspace.projectDisplayName || workspace.projectId),
    branch: clean(workspace.gitRuntime?.currentBranch || "") || undefined,
  };
  return { agent, source, settings, clean, workspaceTitle };
}

export async function capture(store: TodoStore, paseo: Paseo, input: Capture, options: Options, caller?: AgentToolContext) {
  const { agent, source, settings, clean, workspaceTitle } = await resolveSource(paseo, input, options, caller);
  const busy = isBusyBotThread(agent);
  const updatedAt = agent.updatedAt;
  const context = await checkpoint(paseo, agent.id, settings);
  caller?.signal.throwIfAborted();
  const todo = await store.add({
    title: clean(input.title || agent.title || workspaceTitle || "未命名会话").slice(0, 240),
    note: clean(input.note ?? "").slice(0, 4000), source, ...context,
  });
  if (input.archiveSource && busy) return { todo, archived: false, warning: "会话正在运行或等待审批，未归档。" };
  if (!context.excerpt) return { todo, archived: false, warning: "未读取到对话，仅保存待办信息，已保留原会话。" };
  if (!input.archiveSource) return { todo, archived: false };
  const warning = await archive(paseo, input, source, options, updatedAt).catch(() => "无法确认归档结果，请检查原会话。");
  return { todo, archived: !warning, warning };
}

export function registerTodos(server: PluginServerContext, options: Options, store = new TodoStore()) {
  server.handle(listTodos, () => store.list());
  server.handle(watchTodos, (_, { push, signal }) => store.subscribe(push, signal));
  server.handle(createTodo, async ({ botId, projectId, ...fields }, { paseo }) => {
    let source: TodoSource = { kind: "manual" };
    if (botId) {
      const bot = await options.findBot(botId);
      if (!bot) throw new Error("关联的 Bot 已不存在。");
      source = { kind: "bot", botId, botName: bot.name };
    } else if (projectId) {
      const project = (await paseo.projects.list()).projects.find(p => p.projectId === projectId);
      if (!project) throw new Error("关联的项目已不存在。");
      source = { kind: "workspace", projectId, projectName: project.projectCustomName || project.projectDisplayName };
    }
    return store.add({ ...fields, source, excerpt: "" });
  });
  server.handle(updateTodo, input => store.update(input));
  server.handle(deleteTodo, ({ id }) => store.remove(id));
  server.handle(captureTodo, (input, { paseo }) => capture(store, paseo, input, options));
  return registerTodoTools(server, store, async (fields, caller, withExcerpt) => {
    const { agent, paseo, signal } = caller;
    if (!agent.workspaceId) throw new Error("当前会话未关联工作区。");
    const input = { agentId: agent.id, workspaceId: agent.workspaceId, title: fields.title, note: fields.note };
    if (withExcerpt) return capture(store, paseo, input, options, caller);
    const { source, clean } = await resolveSource(paseo, input, options, caller);
    signal.throwIfAborted();
    const todo = await store.add({
      title: clean(fields.title ?? ""), note: clean(fields.note ?? ""), summary: clean(fields.summary ?? ""),
      source, excerpt: "",
    });
    return { todo };
  });
}
