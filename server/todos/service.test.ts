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
const { capture } = await import("./service");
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
