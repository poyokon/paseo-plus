import type { AgentToolContext, AgentToolDefinition, PluginServerContext } from "@getpaseo/plugin/server";
import type { Todo, TodoDeletion, TodoSnapshot } from "../../shared/todos";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { registerLocalTs } from "../../test-support/local-ts.mjs";

const loader = registerLocalTs();
after(() => loader.deregister());
const { mockBotHost } = await import("../../test-support/bot-host");
const { TodoStore } = await import("./store");
const { capture, registerTodos } = await import("./service");
const { checkpoint } = await import("./summarizer");
const { DEFAULT_NEXT_PROMPT_SETTINGS } = await import("../../shared/next-prompt");
const { BOT_ID_METADATA_KEY } = await import("../../shared/bots");
const input = { workspaceId: "original", agentId: "a", archiveSource: true };
const item = { title: "继续", note: "", excerpt: "", summary: "", source: { kind: "manual" } as const };
const settings = { ...DEFAULT_NEXT_PROMPT_SETTINGS, apiKey: "fakeConfiguredKey" };

async function fixture(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), "todos-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "todos.json");
  const host = mockBotHost();
  const agent = { id: "a", status: "idle", workspaceId: "original", title: "修复 token=hidden", metadata: {}, timeline: [] };
  host.agents.set("a", agent);
  host.sent.push({ agentId: "a", messageId: "m", text: "继续检查 password=private fakeConfiguredKey Bearer secret123 eyJabc.def.ghi" });
  const options: Parameters<typeof capture>[3] = {
    settings: async () => ({ ...settings, model: "" }), owner: async () => undefined, findBot: async () => undefined,
    closeTopic: async () => { throw new Error("unexpected close"); },
  };
  return { ...host, agent, options, store: new TodoStore(path), path };
}

test("serialized writes preserve independent changes and notify subscribers in order until abort", async t => {
  const { store, path } = await fixture(t);
  const controller = new AbortController();
  const sizes: number[] = [];
  store.subscribe(async ({ todos }) => { sizes.push(todos.length); }, controller.signal);
  const [first] = await Promise.all(Array.from({ length: 8 }, () => store.add(item)));
  await Promise.all([store.update({ id: first.id, changes: { pinned: true } }),
    store.update({ id: first.id, changes: { status: "done" } })]);
  controller.abort();
  const { todos } = await new TodoStore(path).list();
  assert.equal(todos.length, 8);
  assert.ok(todos.some(t => t.id === first.id && t.pinned && t.status === "done"));
  assert.equal((await stat(path)).mode & 0o777, 0o600);
  assert.deepEqual(sizes.slice(-10), [1, 2, 3, 4, 5, 6, 7, 8, 8, 8]);
  await store.update({ id: first.id, changes: { status: "open" } });
  assert.equal((await store.remove(first.id)).deleted, true);
  assert.equal((await store.remove(first.id)).deleted, false);
  assert.equal(sizes.at(-1), 8);
  assert.equal((await store.list()).todos.length, 7);
});

test("corrupt or incompatible files survive capture unchanged and block archiving", async t => {
  const f = await fixture(t);
  for (const raw of ["{", '{"version":2,"todos":[]}', '{"version":1,"todos":[{}]}']) {
    await writeFile(f.path, raw);
    await assert.rejects(capture(f.store, f.paseo, input, f.options), /格式损坏/);
    assert.equal(await readFile(f.path, "utf8"), raw);
    assert.deepEqual(f.archivedWorkspaces, []);
  }
});

test("model receives only redacted context, output is cleaned and failure falls back to the excerpt", async t => {
  const f = await fixture(t);
  let payload = "";
  const result = await checkpoint(f.paseo, "a", settings, async (_, data) => {
    payload = data;
    return ['{"progress":"已检查 token=answer","next":"复查 fakeConfiguredKey"}'];
  });
  assert.match(payload, /继续检查/);
  assert.match(result.summary, /当前进展：已检查.*\n下一步：复查/);
  assert.doesNotMatch(payload + JSON.stringify(result), /private|secret123|fakeConfiguredKey|eyJabc|answer/);
  for (const complete of [async () => ["invalid"], async () => { throw new Error(); }, async () => delay(80, ["late"])]) {
    const fallback = await checkpoint(f.paseo, "a", settings, complete, 10);
    assert.equal(fallback.summary, result.excerpt);
  }
});

test("checkpoint extracts split assistant cards before clipping and redacts decoded text before completion", async t => {
  const { paseo } = await fixture(t);
  const reply = JSON.stringify({
    title: "筛选结果", summary: "宽屏通过 fakeConfiguredKey", ignored: "x".repeat(4500),
    sections: [{ title: "下一步", body: "检查窄屏\n密码：hidden", items: ["搜索", "对比度 token=private"] }],
  });
  const choices = JSON.stringify({ questions: [{ title: "优先级", options: [
    { label: "现在验证", description: "复查手机", value: "internal" }, { label: "稍后" },
  ] }] });
  const entries = [
    { item: { type: "user_message", text: "请检查\n```reply\n样例\n```" } },
    { item: { type: "assistant_message", text: "已处理\n```reply\n" + reply.slice(0, 32) } },
    { item: { type: "assistant_message", text: [reply.slice(32), "```", "```choices", choices, "```",
      "```factory", '{"runId":"opaque"}', "```", "结束"].join("\n") } },
  ];
  const api = { agents: { ref: () => ({ timeline: { refetch: async () => ({ entries }) } }) } } as unknown as typeof paseo;
  let payload = "";
  const result = await checkpoint(api, "a", settings, async (_, data) => { payload = data; return []; });
  assert.equal(JSON.parse(payload).conversation, result.excerpt);
  assert.equal(result.summary, result.excerpt);
  assert.match(result.excerpt, /用户：请检查\n```reply\n样例/);
  const assistant = result.excerpt.split("助手：")[1];
  assert.match(assistant, /已处理.*筛选结果.*宽屏通过.*下一步.*检查窄屏.*搜索.*对比度.*优先级.*现在验证.*复查手机.*稍后.*工厂任务.*结束/s);
  assert.doesNotMatch(assistant, /fakeConfiguredKey|hidden|private|internal|opaque|```|\{|sections|options/);
  assert.ok(result.excerpt.length <= 6000);
});

test("workspace archive observes persisted sanitized fallback and verifies host receipt", async t => {
  const f = await fixture(t);
  let persisted = false;
  f.paseo.workspaces.archive = async workspaceId => {
    persisted = (await new TodoStore(f.path).list()).todos.length === 1;
    assert.equal(workspaceId, input.workspaceId);
    return { requestId: "archive", workspaceId: input.workspaceId, archivedAt: new Date().toISOString(), error: null };
  };
  const result = await capture(f.store, f.paseo, { ...input, note: "password=hidden" }, f.options);
  assert.ok(persisted && result.archived);
  assert.equal(result.todo.source.kind, "workspace");
  assert.equal(result.todo.summary, result.todo.excerpt);
  assert.doesNotMatch(await readFile(f.path, "utf8"), /hidden|private|secret123|fakeConfiguredKey/);
});

test("recheck after save protects running, approval, shared and empty sessions", async t => {
  const f = await fixture(t);
  f.onAgentsList(async () => { f.agent.status = "running"; });
  const save = () => capture(f.store, f.paseo, input, f.options);
  assert.match((await save()).warning ?? "", /运行/);
  f.onAgentsList();
  f.agent.status = "idle";
  Object.assign(f.agent, { pendingPermissions: [{}] });
  assert.match((await save()).warning ?? "", /审批/);
  Object.assign(f.agent, { pendingPermissions: [] });
  f.agents.set("second", { ...f.agent, id: "second" });
  assert.match((await save()).warning ?? "", /其他会话/);
  f.sent.length = 0;
  assert.match((await save()).warning ?? "", /未读取/);
  assert.deepEqual(f.archivedWorkspaces, []);
  assert.equal((await f.store.list()).todos.length, 4);
});

test("capture fails closed across hosts, mid-capture changes and uncertain archive receipts", async t => {
  const f = await fixture(t);
  await assert.rejects(capture(f.store, f.paseo, { ...input, hostId: "other" }, f.options), /主机/);
  assert.equal((await f.store.list()).todos.length, 0);
  f.onAgentsList(async () => { Object.assign(f.agent, { updatedAt: "later" }); });
  const changed = await capture(f.store, f.paseo, input, f.options);
  assert.match(changed.warning ?? "", /变化/);
  assert.equal(f.archivedWorkspaces.length, 0);
  f.onAgentsList();
  f.onWorkspaceArchive(async () => { throw new Error("offline"); });
  const uncertain = await capture(f.store, f.paseo, input, f.options);
  assert.equal(uncertain.archived, false);
  assert.ok(uncertain.warning);
  assert.equal((await f.store.list()).todos.length, 2);
});

test("Bot capture closes only the bound topic after persistence, never a busy topic", async t => {
  const f = await fixture(t);
  f.agent.metadata = { [BOT_ID_METADATA_KEY]: "bot" };
  f.options.owner = async () => ({ id: "bot", name: "Helper" });
  let calls = 0;
  f.options.closeTopic = async (id, agentId) => {
    calls++;
    const { todos } = await new TodoStore(f.path).list();
    assert.equal(todos[0].source.botName, "Helper");
    assert.equal(id, "bot");
    await f.paseo.agents.ref(agentId).archive();
    return { closed: true };
  };
  f.agent.status = "running";
  assert.equal((await capture(f.store, f.paseo, input, f.options)).archived, false);
  f.agent.status = "idle";
  const result = await capture(f.store, f.paseo, input, f.options);
  assert.equal(result.todo.source.kind, "bot");
  assert.equal(result.archived, true);
  assert.equal(calls, 1);
  assert.deepEqual(f.archivedWorkspaces, []);
});

async function toolFixture(t: TestContext) {
  const f = await fixture(t);
  const bot = { ...f.agent, id: "b", workspaceId: "project-workspace", metadata: { [BOT_ID_METADATA_KEY]: "helper" } };
  f.agents.set(bot.id, bot);
  f.sent.push({ agentId: bot.id, messageId: "b1", text: "独立话题" });
  f.options.owner = async id => id === bot.id ? { id: "helper", name: "Helper" } : undefined;
  const handlers = new Map<string, (input: unknown, context?: unknown) => Promise<unknown>>();
  const hooks = new Map<string, (input: unknown, context: unknown) => Promise<unknown>>();
  let open!: (input: unknown) => Promise<{ tools: AgentToolDefinition[] } | undefined>;
  const server = {
    handle(contract: { name: string }, handler: typeof open) { handlers.set(contract.name, handler); },
    addHook(name: string, hook: typeof open) {
      hooks.set(name, hook);
      if (name === "agent.open.before") open = hook;
      return () => {};
    },
  };
  const dispose = registerTodos(server as unknown as PluginServerContext, f.options, f.store);
  const controller = new AbortController();
  t.after(() => { controller.abort(); dispose(); });
  const discover = async (agent: typeof f.agent, overrides = {}) =>
    (await open({ request: { agentId: agent.id, metadata: agent.metadata, purpose: "interactive", tools: [], ...overrides } }))?.tools ?? [];
  async function session(agent: typeof f.agent) {
    const tools = await discover(agent);
    assert.deepEqual(tools.map(tool => tool.name).sort(), [
      "todo_capture", "todo_complete", "todo_create", "todo_delete", "todo_get", "todo_list", "todo_update",
    ]);
    const context = { agent, paseo: f.paseo, signal: controller.signal } as unknown as AgentToolContext;
    return async (name: string, args: unknown, expectError = false) => {
      const result = await tools.find(tool => tool.name === name)!.execute(args, context);
      assert.equal(!!result.isError, expectError, name + " " + result.text);
      if (!expectError) assert.deepEqual(JSON.parse(result.text!), JSON.parse(JSON.stringify(result.structuredContent)));
      return (result.text && !expectError ? JSON.parse(result.text) : undefined) as { todo: Todo; todos: Todo[]; total: number; archived: boolean; pending: boolean; deleted: boolean };
    };
  }
  return { ...f, hooks, handlers, discover, regular: await session(f.agent), bot: await session(bot), signal: controller.signal };
}

test("interactive sessions share tools, honor host policy and bind create/capture to the actual caller", async t => {
  const f = await toolFixture(t);
  for (const overrides of [{ purpose: "history" }, { background: true }, { capabilities: { tools: false } }]) {
    assert.deepEqual(await f.discover(f.agent, overrides), []);
  }
  const tools = await f.discover(f.agent, { tools: [{ name: "todo_list" }], capabilities: { disabledTools: ["todo_delete"] } });
  assert.equal(tools.filter(tool => tool.name === "todo_list").length, 1);
  assert.ok(!tools.some(tool => tool.name === "todo_delete"));
  for (const call of [f.regular, f.bot]) {
    const bot = call === f.bot;
    const { todo } = await call("todo_create", { title: "来源测试", note: "note", summary: "summary" });
    assert.equal(todo.excerpt, "");
    assert.equal(todo.source.kind, bot ? "bot" : "workspace");
    assert.equal(todo.source.botName, bot ? "Helper" : undefined);
    assert.equal(todo.source.agentId, bot ? "b" : "a");
    assert.equal(todo.source.workspaceId, bot ? "project-workspace" : "original");
    const captured = await call("todo_capture", {});
    assert.equal(captured.archived, false);
    assert.deepEqual(captured.todo.source, todo.source);
    assert.match(captured.todo.excerpt, bot ? /独立话题/ : /继续检查/);
    assert.doesNotMatch(captured.todo.excerpt, bot ? /继续检查/ : /独立话题|private|fakeConfiguredKey/);
  }
  assert.deepEqual(f.archivedWorkspaces, []);
  f.options.owner = async () => undefined;
  await f.bot("todo_create", { title: "失效" }, true);
  assert.equal((await f.store.list()).todos.length, 4);
});

test("page and tools share cross-source search, edits, completion, reopen, subscriptions and persisted state", async t => {
  const f = await toolFixture(t);
  const events: TodoSnapshot[] = [];
  f.handlers.get("todos.watch")!({}, { signal: f.signal, push: async (snapshot: TodoSnapshot) => { events.push(snapshot); } });
  const manual = await f.handlers.get("todos.create")!({ title: "手动", note: "", summary: "" }, { paseo: f.paseo }) as Todo;
  const { todo: regular } = await f.regular("todo_create", { title: "普通" });
  const { todo: bot } = await f.bot("todo_create", { title: "Bot" });
  await f.bot("todo_complete", { id: manual.id });
  await f.bot("todo_update", { id: regular.id, note: "shared" });
  const changes = { title: "改名", note: "NOTE", summary: "新摘要", pinned: true };
  await Promise.all([
    f.regular("todo_update", { id: bot.id, ...changes }),
    f.regular("todo_complete", { id: bot.id }),
  ]);
  const detail = (await f.regular("todo_get", { id: bot.id })).todo;
  assert.deepEqual(detail, { ...bot, ...changes, status: "done", updatedAt: detail.updatedAt });
  for (const query of ["helper", "note", "新摘要", "改名"]) {
    const result = await f.regular("todo_list", { source: "bot", query, status: "done", pinned: true });
    assert.equal(result.total, 1);
    assert.equal(result.todos[0].source.agentId, "b");
  }
  assert.equal((await f.bot("todo_list", { source: "manual", status: "open" })).total, 0);
  assert.equal((await f.bot("todo_list", { limit: 1 })).todos[0].id, bot.id);
  assert.equal((await f.bot("todo_list", { query: "shared" })).todos[0].id, regular.id);
  await f.regular("todo_complete", { id: bot.id, done: false });
  const disk = await new TodoStore(f.path).list();
  assert.equal(disk.todos.find(todo => todo.id === bot.id)?.status, "open");
  assert.equal(disk.todos.length, 3);
  assert.deepEqual(JSON.parse(JSON.stringify(events.at(-1))), disk);
});

test("invalid input, forged source, arbitrary capture and unknown targets leave data unchanged", async t => {
  const f = await toolFixture(t);
  const { id } = await f.store.add(item);
  const before = await readFile(f.path, "utf8");
  for (const [name, args] of [
    ["todo_create", { title: "  " }], ["todo_create", { title: "A", botId: "helper" }],
    ["todo_capture", { agentId: "b" }], ["todo_capture", { archiveSource: true }],
    ["todo_list", { status: "invalid" }], ["todo_list", { limit: 0 }],
    ["todo_update", { id }], ["todo_update", { id, note: "x".repeat(4001) }],
    ["todo_update", { id, source: { kind: "manual" } }], ["todo_complete", { id, done: "false" }],
    ["todo_get", { id: " " }], ["todo_get", { id: "missing" }], ["todo_update", { id: "missing", title: "A" }],
    ["todo_complete", { id: "missing" }], ["todo_delete", { id: "missing" }],
    ["todo_delete", { id, confirmed: true }], ["todo_delete", { id, approve: true }],
  ] as const) await f.regular(name, args, true);
  assert.equal(await readFile(f.path, "utf8"), before);
});

test("only the page can confirm a single live deletion, bound to the unchanged target", async t => {
  const f = await toolFixture(t);
  const { id } = (await f.regular("todo_create", { title: "删除目标" })).todo;
  const other = await f.store.add(item);
  const decide = f.handlers.get("todos.decide-deletion")!;
  let requests: TodoDeletion[] = [];
  f.handlers.get("todos.deletions")!({}, { signal: f.signal, push: async (event: { requests: TodoDeletion[] }) => {
    requests = event.requests;
  } });
  async function request() {
    const result = await f.bot("todo_delete", { id });
    assert.equal(result.pending, true);
    assert.equal(result.deleted, false);
    assert.equal(requests.length, 1);
    assert.equal(requests[0].agentId, "b");
    assert.equal(requests[0].id, id);
    const { requestId } = requests[0];
    assert.ok(!JSON.stringify(result).includes(requestId));
    assert.ok(!JSON.stringify(await f.bot("todo_get", { id })).includes(requestId));
    return { id, requestId, approve: true };
  }
  const first = await request();
  await f.bot("todo_delete", first, true);
  await assert.rejects(decide({ ...first, id: other.id }), /无效/);
  await assert.rejects(decide({ ...first, requestId: other.id }), /无效/);
  assert.deepEqual(await decide({ ...first, approve: false }), { deleted: false });
  await assert.rejects(decide(first), /无效/);
  assert.equal((await f.store.list()).todos.length, 2);
  const stale = await request();
  const edit = f.regular("todo_update", { id, summary: "目标已修改" });
  await assert.rejects(decide(stale), /变化/);
  await edit;
  const beforeBinding = await request();
  const bind = f.regular("todo_update", { id, projectId: null });
  await assert.rejects(decide(beforeBinding), /变化/);
  await bind;
  const expired = await request();
  const now = Date.now();
  const clock = t.mock.method(Date, "now", () => now + 301000);
  await assert.rejects(decide(expired), /过期/);
  clock.mock.restore();
  assert.equal((await f.store.list()).todos.length, 2);
  const final = await request();
  const deletion = decide(final);
  await assert.rejects(decide(final), /无效/);
  assert.deepEqual(await deletion, { deleted: true });
  assert.equal(requests.length, 0);
  assert.deepEqual((await new TodoStore(f.path).list()).todos, [other]);
});

test("tools share assignment, status and calendar filters without replacing origin or launching a Bot", async t => {
  const f = await toolFixture(t);
  f.options.findBot = async id => id === "helper" ? { id, name: "Helper" } : undefined;
  const before = f.sent.length;
  const fields = { priority: "P0", labels: ["发布", "QA"], dueDate: "2028-02-29", status: "blocked", assigneeBotId: "helper" };
  const { todo } = await f.regular("todo_create", { title: "review", ...fields });
  assert.equal(todo.projectId, "allowed");
  assert.equal(todo.assigneeBotName, "Helper");
  const captured = await f.bot("todo_capture", { ...fields, projectId: null, status: "in_progress" });
  assert.equal(captured.todo.projectId, null);
  assert.equal(captured.todo.source.projectId, "allowed");
  assert.equal(captured.todo.status, "in_progress");
  const result = await f.bot("todo_list", { projectId: "allowed", label: "QA", priority: "P0",
    dueDate: fields.dueDate, assigneeBotId: "helper", status: "blocked", sort: "priority" });
  assert.equal(result.total, 1);
  assert.deepEqual(result.todos[0].labels, fields.labels);
  for (const patch of [{ projectId: "missing" }, { assigneeBotId: "missing" }, { projectName: "fake" },
    { dueDate: "2027-02-29" }, { status: "invalid" }, { priority: "P4" }, { labels: [" "] }]) {
    await f.regular("todo_update", { id: todo.id, ...patch }, true);
  }
  assert.deepEqual((await f.bot("todo_get", { id: todo.id })).todo, todo);
  const cleared = { projectId: null, assigneeBotId: null, labels: [], priority: null, dueDate: null, status: "canceled" };
  await f.bot("todo_update", { id: todo.id, ...cleared });
  const detail = (await f.regular("todo_get", { id: todo.id })).todo;
  assert.deepEqual(detail, { ...todo, ...cleared, updatedAt: detail.updatedAt, assigneeBotName: null, projectName: null });
  await f.regular("todo_complete", { id: todo.id, done: false });
  assert.equal((await f.bot("todo_list", { priority: null, projectId: null, status: "open" })).total, 1);
  assert.equal(f.sent.length, before);
});

test("v1 project fallback is read-only, survives rewrite and stays cleared after restart", async t => {
  const f = await fixture(t);
  const stamp = "2026-02-01T23:59:00.000Z";
  const old = { ...item, id: "v1", source: { kind: "workspace", projectId: "old", projectName: "Legacy",
    workspaceId: "w", agentId: "a", branch: "main" }, note: "  note\n", summary: "summary\n", excerpt: "raw",
    createdAt: stamp, updatedAt: stamp, status: "open", pinned: true };
  const done = { ...old, id: "other", source: { kind: "bot", botId: "helper", botName: "Bot" }, status: "done" };
  const raw = JSON.stringify({ version: 1, todos: [old, done] });
  await writeFile(f.path, raw);
  const linked = { ...old, projectId: "old", projectName: "Legacy" };
  assert.deepEqual((await f.store.list()).todos, [linked, done]);
  assert.equal(await readFile(f.path, "utf8"), raw);
  const patch = { priority: "P3" as const, dueDate: "2028-02-29", labels: ["UI", "QA"] };
  const updated = await f.store.update({ id: old.id, changes: patch });
  const reloaded = new TodoStore(f.path);
  assert.deepEqual((await reloaded.list()).todos, [{ ...linked, ...patch, updatedAt: updated.updatedAt }, done]);
  await reloaded.update({ id: old.id, changes: { projectId: null, projectName: null } });
  const cleared = await new TodoStore(f.path).get(old.id);
  assert.equal(cleared.projectId, null);
  assert.deepEqual(cleared.source, old.source);
});

test("upstream capture and assignment use separate identities and archive only one agent", async t => {
  const f = await toolFixture(t);
  const bot = { id: "paseo-bots:helper", name: "Upstream" };
  f.options.findBot = async id => id === bot.id ? bot : undefined;
  f.agents.set("sibling", { ...f.agent, id: "sibling" });
  Object.assign(f.agent, { labels: { "paseo-bots.bot": "helper" } });
  const { todo, archived } = await f.regular("todo_capture", { archiveSource: true, assigneeBotId: bot.id });
  assert.equal(todo.source.kind, "bot");
  assert.equal(todo.source.botId, bot.id);
  assert.equal(todo.assigneeBotName, bot.name);
  assert.ok(archived && f.agents.get("a")?.archivedAt);
  assert.ok(!f.agents.get("sibling")?.archivedAt);
  assert.deepEqual(f.archivedWorkspaces, []);
});

test("running upstream capture waits for its own completed turn and revalidates ownership", async t => {
  for (const changed of [true, false]) {
    const f = await toolFixture(t);
    Object.assign(f.agent, { labels: { "paseo-bots.bot": "helper" }, status: "running", activeTurn: { turnId: "t" } });
    const result = await f.regular("todo_capture", { archiveSource: true });
    assert.equal(result.archived, false);
    assert.equal(result.todo.source.botId, "paseo-bots:helper");
    Object.assign(f.agent, { status: "idle", activeTurn: null, ...(changed && { labels: {} }) });
    await f.hooks.get("agent.turn.after")!({ agent: f.agent, turnId: "t", outcome: { kind: "completed" } }, { paseo: f.paseo });
    assert.equal(!!f.agents.get("a")?.archivedAt, !changed);
    assert.deepEqual(f.archivedWorkspaces, []);
  }
});

test("outline captures the chosen turn locally without summarizing the latest turn or archiving", async t => {
  const f = await fixture(t);
  const { captureTodo } = await import("../../shared/todos");
  const outlineExcerpt = "用户：早先的问题\n助手：已处理 fakeConfiguredKey";
  assert.equal(captureTodo.input.safeParse({ ...input, outlineExcerpt }).success, false);
  const result = await capture(f.store, f.paseo, { ...input, archiveSource: false, outlineExcerpt }, f.options);
  assert.equal(result.archived, false);
  assert.equal(result.todo.source.agentId, "a");
  assert.match(result.todo.excerpt, /早先的问题/);
  assert.doesNotMatch(result.todo.excerpt, /fakeConfiguredKey|继续检查/);
  assert.equal(result.todo.summary, result.todo.excerpt);
});
