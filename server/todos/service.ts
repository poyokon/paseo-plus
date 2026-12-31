import type { RpcInput } from "@getpaseo/plugin";
import type { AgentToolContext, PluginHandlerContext, PluginServerContext } from "@getpaseo/plugin/server";
import { upstreamOwnerId, upstreamOwnerKey } from "../../shared/upstream-bots";
import { upstreamBotId, isUpstreamHelper, UPSTREAM_BOT_LABEL, boundBotId, type BotRecord } from "../../shared/bots";
import type { NextPromptSettingsValues } from "../../shared/next-prompt";
import { captureTodo, createTodo, deleteTodo, listTodos, updateTodo, watchTodos, type Todo, type TodoSource } from "../../shared/todos";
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

function sourceBotId(agent: Parameters<typeof boundBotId>[0], owner?: { id: string }) {
  const key = upstreamBotId(agent);
  return boundBotId(agent) ?? owner?.id ?? (key ? upstreamOwnerId(key) : undefined);
}

async function archive(paseo: Paseo, input: Capture, source: TodoSource, options: Options, expected?: { updatedAt: string }) {
  const { agentId, workspaceId } = input;
  const workspace = await paseo.workspaces.ref(workspaceId).refresh();
  if (!workspace || workspace.id !== workspaceId || workspace.archivingAt ||
    workspace.projectId !== source.projectId) return "工作区状态已变化，未归档。";
  if (!source.botId && Object.hasOwn(workspace.metadata ?? {}, UPSTREAM_BOT_LABEL)) return "已保留原版 Bot 共享工作区。";
  if (!source.botId && await hasOtherUnarchivedAgents(paseo, workspaceId, agentId)) {
    return "工作区还有其他会话或无法核实，未归档。";
  }
  const owner = await options.owner(agentId);
  const ref = paseo.agents.ref(agentId);
  const queue = await ref.queue.list();
  if (queue.items.length) return "会话有排队中的消息，未归档。";
  const agent = (await ref.refresh())?.agent;
  if (!agent || agent.id !== agentId || agent.archivedAt || agent.workspaceId !== workspaceId ||
    isUpstreamHelper(agent) || sourceBotId(agent, owner) !== source.botId ||
    (upstreamOwnerKey(source.botId) ? !!owner : owner?.id !== source.botId) ||
    (Object.hasOwn(agent.labels ?? {}, UPSTREAM_BOT_LABEL) && !upstreamOwnerKey(source.botId))) {
    return "会话归属或状态已变化，未归档。";
  }
  if (isBusyBotThread(agent)) return "会话正在运行或等待审批，未归档。";
  if (expected && agent.updatedAt !== expected.updatedAt) return "提炼断点期间会话已变化，未归档。";
  if (upstreamOwnerKey(source.botId)) {
    await ref.archive();
    if (!(await ref.refresh())?.agent.archivedAt) return "原版 Bot 会话归档未确认。";
  } else if (source.botId) {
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
  const botId = sourceBotId(agent, owner);
  const upstream = upstreamOwnerKey(botId);
  if (isUpstreamHelper(agent) || (Object.hasOwn(agent.labels ?? {}, UPSTREAM_BOT_LABEL) && !upstreamBotId(agent))) {
    throw new Error("无法确认原版 Bot 会话。");
  }
  if (caller && input.archiveSource && !upstream) throw new Error("仅原版 Bot 会话可请求归档。");
  if (caller && (agent.archivedAt || agent.status === "closed" || workspace.archivingAt ||
    (sourceBotId(caller.agent) ?? botId) !== botId || (!upstream && botId !== owner?.id))) {
    throw new Error("无法核实当前会话状态或 Bot 归属。");
  }
  const bot = botId && (owner?.id === botId ? owner : await options.findBot(botId));
  const workspaceTitle = clean(workspace.title || workspace.name || "");
  const source: TodoSource = {
    kind: botId ? "bot" : "workspace", botId, botName: bot ? clean(bot.name) : upstream,
    agentId, workspaceId, workspaceTitle, projectId: workspace.projectId ?? undefined,
    projectName: clean(workspace.projectCustomName || workspace.projectDisplayName || workspace.projectId || ""),
    branch: clean(workspace.gitRuntime?.currentBranch || "") || undefined,
  };
  return { agent, source, settings, clean, workspaceTitle };
}

type Attributes = Pick<Capture, "assigneeBotId" | "projectId" | "status" | "pinned" | "labels" | "priority" | "dueDate">;

async function attributes(paseo: Paseo, options: Options, input: Attributes) {
  const fields: Attributes & Pick<Todo, "projectName" | "assigneeBotName"> = {};
  for (const key of ["status", "pinned", "labels", "priority", "dueDate"] as const) {
    if (input[key] !== undefined) Object.assign(fields, { [key]: input[key] });
  }
  if (input.labels) fields.labels = input.labels.map(label => redactTodo(label));
  if (input.projectId !== undefined) {
    const project = input.projectId && (await paseo.projects.list()).projects.find(p => p.projectId === input.projectId);
    if (input.projectId && !project) throw new Error("关联的项目已不存在。");
    fields.projectId = input.projectId;
    fields.projectName = project ? project.projectCustomName || project.projectDisplayName || project.projectId : null;
  }
  if (input.assigneeBotId !== undefined) {
    const bot = input.assigneeBotId && await options.findBot(input.assigneeBotId);
    if (input.assigneeBotId && !bot) throw new Error("负责 Bot 已不存在。");
    fields.assigneeBotId = input.assigneeBotId;
    fields.assigneeBotName = bot ? bot.name : null;
  }
  return fields;
}

type PendingArchive = { turnId: string; input: Capture; source: TodoSource };

export async function capture(store: TodoStore, paseo: Paseo, input: Capture, options: Options,
  caller?: AgentToolContext, pending?: Map<string, PendingArchive>) {
  const { agent, source, settings, clean, workspaceTitle } = await resolveSource(paseo, input, options, caller);
  const extra = await attributes(paseo, options, input);
  const busy = isBusyBotThread(agent);
  const updatedAt = agent.updatedAt;
  const excerpt = input.outlineExcerpt && clean(input.outlineExcerpt).slice(0, 6000);
  const context = excerpt ? { excerpt, summary: excerpt } : await checkpoint(paseo, agent.id, settings);
  caller?.signal.throwIfAborted();
  const todo = await store.add({
    title: clean(input.title || agent.title || workspaceTitle || "未命名会话").slice(0, 240),
    note: clean(input.note ?? "").slice(0, 4000), source, ...context, ...extra,
  });
  if (input.archiveSource && caller && pending && context.excerpt && upstreamOwnerKey(source.botId) &&
      agent.activeTurn?.turnId && !agent.pendingPermissions?.length && !caller.signal.aborted) {
    pending.set(agent.id, { turnId: agent.activeTurn.turnId, input, source });
    return { todo, archived: false, warning: "本轮成功结束后将核实状态，仅归档当前原版 Bot 会话。" };
  }
  if (input.archiveSource && busy) return { todo, archived: false, warning: "会话正在运行或等待审批，未归档。" };
  if (!context.excerpt) return { todo, archived: false, warning: "未读取到对话，仅保存待办信息，已保留原会话。" };
  if (!input.archiveSource) return { todo, archived: false };
  const warning = await archive(paseo, input, source, options, { updatedAt }).catch(() => "无法确认归档结果，请检查原会话。");
  return { todo, archived: !warning, warning };
}

export function registerTodos(server: PluginServerContext, options: Options, store = new TodoStore()) {
  server.handle(listTodos, () => store.list());
  server.handle(watchTodos, (_, { push, signal }) => store.subscribe(push, signal));
  server.handle(createTodo, async ({ botId, title, note, summary, ...fields }, { paseo }) => {
    const extra = await attributes(paseo, options, { ...fields, assigneeBotId: fields.assigneeBotId ?? botId });
    const source: TodoSource = botId ? { kind: "bot", botId, botName: extra.assigneeBotName ?? botId } : { kind: "manual" };
    return store.add({ title, note, summary, ...extra, source, excerpt: "" });
  });
  function update(id: string, changes: RpcInput<typeof updateTodo>["changes"], context: { paseo: Paseo; signal?: AbortSignal }) {
    return store.update({ id, changes: async () => {
      const extra = await withAbort(attributes(context.paseo, options, changes), AbortSignal.timeout(5000));
      context.signal?.throwIfAborted();
      return { ...changes, ...extra };
    } });
  }
  server.handle(updateTodo, ({ id, changes }, context) => update(id, changes, context));
  server.handle(deleteTodo, ({ id }) => store.remove(id));
  server.handle(captureTodo, (input, { paseo }) => capture(store, paseo, input, options));
  const pending = new Map<string, PendingArchive>();
  const removeHooks = [
    server.addHook("agent.turn.after", async ({ agent, outcome, turnId }, { paseo }) => {
      const request = pending.get(agent.id);
      if (!request || request.turnId !== turnId) return;
      pending.delete(agent.id);
      if (outcome.kind === "completed") {
        await archive(paseo, request.input, request.source, options).catch(() => {});
      }
    }),
    server.addHook("agent.close.after", async ({ agent }) => { pending.delete(agent.id); }),
    server.addHook("agent.archive.after", async ({ agent }) => { pending.delete(agent.id); }),
  ];
  const removeTools = registerTodoTools(server, store, async (fields, caller, withExcerpt) => {
    const { agent, paseo, signal } = caller;
    if (!agent.workspaceId) throw new Error("当前会话未关联工作区。");
    const input = { ...fields, agentId: agent.id, workspaceId: agent.workspaceId };
    if (withExcerpt) return capture(store, paseo, input, options, caller, pending);
    const { source, clean } = await resolveSource(paseo, input, options, caller);
    const extra = await attributes(paseo, options, fields);
    signal.throwIfAborted();
    const todo = await store.add({
      title: clean(fields.title ?? ""), note: clean(fields.note ?? ""), summary: clean(fields.summary ?? ""),
      ...extra, source, excerpt: "",
    });
    return { todo };
  }, update);
  return () => {
    removeTools();
    for (const remove of removeHooks) remove();
    pending.clear();
  };
}
