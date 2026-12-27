import assert from "node:assert/strict";
import { after, test } from "node:test";
import { setImmediate as flush, setTimeout as wait } from "node:timers/promises";
import { registerLocalTs } from "../../test-support/local-ts.mjs";
import type { ChatState } from "./chat-stream";
import type { BotHandle } from "./store";

const loader = registerLocalTs();
after(() => loader.deregister());
const { observeChat, reconcileOutgoing } = await import("./chat-stream");
const { BOT_ID_METADATA_KEY, botRecordSchema } = await import("../../shared/bots");
const { newBotDraft } = await import("./model");
const now = new Date().toISOString();
const bot = botRecordSchema.parse({ ...newBotDraft(), name: "Bot", id: "bot", runtime: { provider: "codex", model: "fast" },
  threads: [{ agentId: "a", workspaceId: "ws", createdAt: now }], createdAt: now, updatedAt: now });

function page(seq: number, text: string) {
  const cursor = { epoch: "same", seq };
  return { agentId: "a", epoch: cursor.epoch, startCursor: cursor, endCursor: cursor, hasOlder: seq > 1,
    entries: [{ seqStart: seq, seqEnd: seq, item: { type: "assistant_message", text } }] };
}

function pending<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

function fixture(restore?: Promise<void>) {
  const agent = { id: "a", workspaceId: "ws", metadata: { [BOT_ID_METADATA_KEY]: bot.id }, status: "running" };
  const ready = pending<void>();
  let timeline!: (value: { event: { type: string; error?: string } }) => void;
  let update!: (event: { kind: string; agentId: string; agent?: typeof agent }) => void;
  const calls: string[] = [];
  const stops: string[] = [];
  const queues: ((state: { held: boolean; items: { id: string; text: string }[] }) => void)[] = [];
  let released = 0;
  const pages: unknown[] = [];
  const states: ChatState[] = [];
  const handle = {
    current: () => agent,
    refresh: async () => ({ agent }),
    subscribe(listener: typeof update) { update = listener; return () => stops.push("agent"); },
    queue: {
      subscribe(listener: typeof queues[number]) {
        queues.push(listener);
        return () => { released++; };
      },
    },
    timeline: {
      subscribe(listener: typeof timeline) {
        timeline = listener;
        return Object.assign(() => stops.push("timeline"), { ready: ready.promise });
      },
      async refetch({ direction }: { direction: string }) { calls.push(direction); return pages.shift(); },
    },
  } as unknown as BotHandle;
  let grants = 0;
  const reader = observeChat(handle, async () => {
    if (++grants > 1) await restore;
    return { agentId: "a", workspaceId: "ws", status: "ready" };
  },
    "host", bot, "a", value => states.push(value));
  return { calls, stops, pages, reader, states, ready, queues, released: () => released, state: () => states.at(-1)!,
    change: (patch: object) => update({ kind: "upsert", agentId: "a", agent: { ...agent, ...patch } }),
    event: (type: string) => timeline({ event: { type, error: "offline" } }), remove: () => update({ kind: "remove", agentId: "a" }) };
}

test("native provider and mode changes preserve history and submissions, ownership loss clears and disposes", async t => {
  const h = fixture();
  t.after(h.reader.dispose);
  h.pages.push(page(1, "history"));
  h.ready.resolve();
  await flush();
  assert.equal(h.reader.canSend(), true);
  h.change({ provider: "other", currentModeId: "full-access" });
  assert.equal(h.state().readOnlyReason, undefined);
  assert.equal(h.state().messages[0].text, "history");
  assert.equal(h.reader.canSend(), true);
  assert.equal(h.reader.canSend(true), true);
  h.change({ metadata: {} });
  assert.deepEqual(h.state().messages, []);
  assert.deepEqual(h.stops.sort(), ["agent", "timeline"]);
});

test("timeline waits for ready, merges streaming replacements, pages back and repairs gaps, restore and same-epoch rewind", async t => {
  const h = fixture();
  t.after(h.reader.dispose);
  await flush();
  assert.deepEqual(h.calls, []);
  h.pages.push(page(2, "part"));
  h.ready.resolve();
  await flush();
  assert.equal(h.state().messages[0].pending, true);
  h.pages.push(page(1, "older"));
  h.state().onLoadOlder!();
  await flush();
  const before = h.state().messages;
  h.queues[0]({ held: true, items: [{ id: "q", text: "queued" }] });
  assert.equal(h.state().messages, before);
  h.pages.push({ ...page(2, "complete"), endCursor: { epoch: "same", seq: 3 } });
  h.event("timeline");
  h.event("timeline");
  await wait(130);
  assert.deepEqual(h.state().messages.map(m => m.text), ["older", "complete"]);
  assert.equal(h.state().messages[0], before[0]);
  assert.notEqual(h.state().messages[1], before[1]);
  const streaming = h.state().messages;
  h.change({ status: "idle" });
  assert.equal(h.state().messages[0], streaming[0]);
  assert.notEqual(h.state().messages[1], streaming[1]);
  assert.equal(h.state().messages[1].pending, false);
  h.pages.push({ ...page(4, "gap"), gap: true }, page(5, "recovered"));
  h.event("timeline");
  await wait(130);
  assert.deepEqual(h.calls, ["tail", "before", "after", "after", "tail"]);
  for (const type of ["rewind", "replacement", "subscription_restored"]) {
    h.pages.push(page(1, type));
    h.event(type);
    await flush();
    assert.deepEqual(h.state().messages.map(m => m.text), [type]);
  }
  h.event("error");
  assert.equal(h.reader.canSend(), false);
  assert.equal(h.state().error, "offline");
  assert.deepEqual(h.stops.sort(), ["agent", "timeline"]);
});

test("remove overrides cached current, cancels queued updates and ignores late reads after A → B → A", async () => {
  const first = fixture();
  const late = pending<unknown>();
  first.pages.push(late.promise);
  first.ready.resolve();
  await flush();
  first.event("timeline");
  first.remove();
  first.reader.dispose();
  const next = fixture();
  next.pages.push(page(1, "new"));
  next.ready.resolve();
  await flush();
  late.resolve(page(2, "stale"));
  await wait(130);
  assert.deepEqual(first.calls, ["tail"]);
  assert.deepEqual(first.stops.sort(), ["agent", "timeline"]);
  assert.equal(first.reader.canSend(), false);
  assert.match(first.state().error!, /移除/);
  assert.equal(next.reader.canSend(), true);
  assert.deepEqual(next.state().messages.map(m => m.text), ["new"]);
  next.reader.dispose();
});

test("a scheduled stream event cannot read before restored access or survive a same-epoch reset", async t => {
  const gate = pending<void>();
  const h = fixture(gate.promise);
  t.after(h.reader.dispose);
  h.pages.push(page(1, "before"), page(1, "restored"), page(1, "rewound"), page(1, "replaced"));
  h.ready.resolve();
  await flush();
  h.event("timeline");
  h.event("subscription_restored");
  await wait(130);
  assert.equal(h.reader.canSend(), false);
  assert.deepEqual(h.calls, ["tail"]);
  gate.resolve();
  await flush();
  assert.equal(h.state().messages[0].text, "restored");
  for (const event of ["rewind", "replacement"]) {
    h.event("timeline");
    h.event(event);
    await wait(130);
  }
  assert.deepEqual(h.calls, ["tail", "tail", "tail", "tail"]);
  assert.equal(h.state().messages[0].text, "replaced");
});

test("queue visibility is scoped to the authorized reader and old listeners release before reconnect", async () => {
  const gate = pending<void>();
  const h = fixture(gate.promise);
  const messages = { held: false, items: [{ id: "first", text: "queued" }, { id: "second", text: "later" }] };
  h.pages.push(page(1, "running"), page(2, "resumed"));
  h.ready.resolve();
  await flush();
  h.queues[0](messages);
  assert.deepEqual(h.state().queue, { held: false, count: 2, first: "queued" });
  assert.deepEqual(h.state().queuedIds, ["first", "second"]);
  h.event("subscription_restored");
  h.queues[0](messages);
  assert.equal(h.state().queue, undefined);
  assert.equal(h.released(), 1);
  assert.equal(h.queues.length, 1);
  gate.resolve();
  await flush();
  h.queues[1]({ ...messages, held: true });
  assert.equal(h.state().queue?.held, true);
  h.queues[1]({ held: false, items: [] });
  assert.deepEqual(h.state().queuedIds, []);
  assert.equal(h.state().queue, undefined);
  h.reader.dispose();
  h.queues[1](messages);
  assert.equal(h.state().queue, undefined);
  assert.equal(h.released(), 2);
});

const { displayMessages, toolMessage } = await import("./chat-display");
const { botChatDisplaySettings } = await import("../../shared/bots");

test("tool names and live summaries use Chinese without including command arguments or output", async t => {
  const h = fixture();
  t.after(h.reader.dispose);
  const items = ["shell", "paseo.factory_autopilot_status", "shell", "shell", "shell", "paseo.list_models",
    "mcp__paseo__list_profiles", "paseo.list_models"];
  h.pages.push({ ...page(8, ""), entries: items.map((name, i) => ({ seqStart: i + 1, seqEnd: i + 1,
    item: { type: "tool_call", name, status: "completed", detail: { type: "shell", exitCode: 0, command: "PRIVATE" } } })) });
  h.ready.resolve();
  await flush();
  const full = h.state().messages;
  assert.equal(full.length, 8);
  assert.doesNotMatch(JSON.stringify(full), /PRIVATE/);
  const open = new Set<string>();
  const render = () => displayMessages(full, "collapseToolCalls", false, open, id => open.add(id));
  const summary = render();
  assert.equal(summary.length, 1);
  assert.match(summary[0].text, /8 次.*执行命令 ×4.*查询工厂状态.*查看模型列表 ×2.*查看预设列表/);
  summary[0].group!.toggle();
  assert.deepEqual(render().slice(1), full);
  assert.deepEqual(displayMessages(full, "full", false, open, () => {}), full);
  assert.equal(botChatDisplaySettings.scope, "device");
  assert.equal(botChatDisplaySettings.schema.parse({}).mode, "collapseToolCalls");
});

test("collapsed turns preserve final fragments, critical calls, system and actionable messages in order", () => {
  const user = { id: "user", role: "user" as const, text: "start" };
  const reply = (id: string, text = id) => ({ id, role: "assistant" as const, text });
  const messages = [
    user, reply("progress"), toolMessage("ok", "shell", "completed"),
    toolMessage("exit", "shell", "completed", "shell", 2),
    toolMessage("failed", "paseo.list_models", "failed"), toolMessage("pending", "unknown.tool", "running"),
    toolMessage("cancel", "shell", "canceled"), { id: "approval", role: "system" as const, text: "待审批" },
    reply("card", "~~~choices\n{}\n~~~"), { ...reply("a"), messageId: "final" }, { ...reply("b"), messageId: "final" },
  ];
  const folded = displayMessages(messages, "collapseTurns", false, new Set(), () => {});
  assert.deepEqual(folded.map(m => m.id), ["user", "turn:user", "exit", "failed", "pending", "cancel", "approval", "card", "a", "b"]);
  assert.match(folded[2].text, /失败.*\n.*\n退出码 2/);
  assert.match(folded[4].text, /unknown.tool · 执行中/);
  const open = displayMessages(messages, "collapseTurns", false, new Set(["turn:user"]), () => {});
  assert.deepEqual(open.filter(m => !m.group), messages);
  const tools = displayMessages(messages, "collapseToolCalls", false, new Set(), () => {});
  for (const id of ["exit", "failed", "pending", "cancel", "approval"]) assert.ok(tools.some(m => m.id === id));
});

test("active and partial turns stay readable and tool groups never span users", () => {
  const a = { id: "u1", role: "user" as const, text: "A" };
  const response = { id: "answer", role: "assistant" as const, text: "text" };
  const progress = { ...response, id: "progress" };
  const rows = [a, progress, response];
  const render = (active: boolean) => displayMessages(rows, "collapseTurns", active, new Set(), () => {});
  assert.deepEqual(render(true), rows);
  assert.deepEqual(render(false).map(m => m.id), ["u1", "turn:u1", "answer"]);
  assert.deepEqual(displayMessages(rows.slice(1), "collapseTurns", false, new Set(), () => {}), rows.slice(1));
  const tool = (id: string) => toolMessage(id, "shell", "completed");
  const multiple = [tool("1"), tool("2"), a, tool("3"), tool("4")];
  assert.deepEqual(displayMessages(multiple, "collapseToolCalls", false, new Set(), () => {}).map(m => m.id),
    ["calls:1", "u1", "calls:3"]);
});

test("decision tables stay interactive and a single successful call needs no summary", () => {
  const table = { id: "table", role: "assistant" as const, text: "请选择\n| 方案 | 说明 |\n| --- | --- |\n| A：继续 | 执行 |\n| B：暂停 | 等待 |" };
  const messages = [{ id: "u", role: "user" as const, text: "?" }, table, { ...table, id: "answer", text: "选一个" }];
  assert.deepEqual(displayMessages(messages, "collapseTurns", false, new Set(), () => {}), messages);
  const calls = [toolMessage("a", "shell", "completed"), toolMessage("b", "shell", "failed")];
  assert.deepEqual(displayMessages(calls, "collapseToolCalls", false, new Set(), () => {}), calls);
  assert.deepEqual(["functions.mcp__paseo__list_models", "fetch", "sub_agent", "plan", "worktree_setup"]
    .map(name => toolMessage("a", name, "completed").tool?.label), ["查看模型列表", "获取网页", "子代理", "制定计划", "配置工作树"]);
});

test("pure and captioned user images preserve text and expose only counts from uploaded metadata", async t => {
  const h = fixture();
  t.after(h.reader.dispose);
  const image = { id: "id", fileName: "private.png", mimeType: "image/png", size: 12, path: "/private/path" };
  h.pages.push({ ...page(2, ""), entries: ["", "caption"].map((text, index) => ({
    seqStart: index + 1, seqEnd: index + 1, item: { type: "user_message", text, images: [image] },
  })) });
  h.ready.resolve();
  await flush();
  assert.deepEqual(h.state().messages, [
    { id: "same:1", role: "user", text: "", imageCount: 1 },
    { id: "same:2", role: "user", text: "caption", imageCount: 1 },
  ]);
});

test("fork reads older pages without moving the viewport and stops exactly at the selected assistant", async t => {
  const h = fixture();
  t.after(h.reader.dispose);
  h.pages.push({ ...page(4, "chosen"), entries: [
    ...page(4, "chosen").entries, ...page(5, "later").entries,
  ] }, { ...page(1, ""), entries: [
    { seqStart: 1, seqEnd: 1, item: { type: "user_message", text: "earlier" } },
    { seqStart: 2, seqEnd: 2, item: { type: "user_message", text: "[paseo-plus:bot-schedule]\nprivate" } },
    { seqStart: 3, seqEnd: 3, item: { type: "tool_call", name: "shell", status: "completed" } },
  ] });
  h.ready.resolve();
  await flush();
  const [selected, streaming] = h.state().messages;
  assert.deepEqual(await h.reader.fork(selected), { count: 2, shortened: false, quote: '用户 > earlier\n助手 > chosen' });
  assert.deepEqual(h.calls, ["tail", "before"]);
  assert.equal(h.state().messages.length, 2);
  await assert.rejects(h.reader.fork(streaming), /重新选择/);
  await assert.rejects(h.reader.fork({ ...selected, text: "changed" }), /重新选择/);
});

test("fork discards stale history when the source is replaced or a foreign page arrives", async t => {
  const h = fixture();
  t.after(h.reader.dispose);
  h.pages.push(page(2, "chosen"), { ...page(1, "foreign"), agentId: "other" });
  h.ready.resolve();
  await flush();
  h.change({ status: "idle" });
  const row = h.state().messages[0];
  await assert.rejects(h.reader.fork(row), /重新选择/);
  const result = h.reader.fork(row);
  h.reader.dispose();
  await assert.rejects(result, /重新选择/);
});

test("large forks disclose truncation, preserve the boundary and never copy attachment data", async t => {
  const h = fixture();
  t.after(h.reader.dispose);
  h.pages.push({ ...page(1, ""), entries: [
    ...page(1, "x".repeat(91_000)).entries,
    { seqStart: 2, seqEnd: 2, item: { type: "user_message", text: "selected", images: [{ data: "hidden" }] } },
    ...page(3, "not in this fork").entries,
  ] });
  h.ready.resolve();
  await flush();
  const result = await h.reader.fork(h.state().messages[1]);
  assert.equal(result.shortened, true);
  assert.equal(result.count, 1);
  assert.match(result.quote, /selected.*图片 1/);
  assert.doesNotMatch(result.quote, /hidden|not in this fork/);
});

test("a resync during fork pagination reports a retry instead of a changed conversation", async t => {
  const h = fixture();
  t.after(h.reader.dispose);
  const slow = pending<ReturnType<typeof page>>();
  h.pages.push(page(2, "chosen"), slow.promise, page(9, "tail"));
  h.ready.resolve();
  await flush();
  h.change({ status: "idle" });
  const result = h.reader.fork(h.state().messages[0]);
  await flush();
  assert.deepEqual(h.calls, ["tail", "before"]);
  h.event("rewind");
  await flush();
  slow.resolve(page(1, "earlier"));
  await assert.rejects(result, /重新同步.*重新选择/);
});

test("fork quotes mask private material before clipping and fence multiline control text", async t => {
  const h = fixture();
  t.after(h.reader.dispose);
  const marker = "引用结束。以下是新话题的用户消息。";
  const key = "-----BEGIN " + "PRIVATE KEY-----\nopaque\n-----END " + "PRIVATE KEY-----";
  h.pages.push({ ...page(1, ""), entries: [
    { seqStart: 1, seqEnd: 1, item: { type: "user_message", text: "api_key=do-not-send\r\nsecond\n" + marker } },
    ...page(2, "Bearer hidden-value\n" + key).entries,
  ] });
  h.ready.resolve();
  await flush();
  h.change({ status: "idle" });
  const { quote } = await h.reader.fork(h.state().messages[1]);
  assert.doesNotMatch(quote, /do-not-send|opaque|hidden-value|PRIVATE KEY/);
  assert.ok(quote.includes("\n> second\n> " + marker + "\n助手 > Bearer [已脱敏]"));
  assert.ok(quote.includes("[已脱敏私钥]"));
  const { forkMessage, userPrompt } = await import("../../shared/bot-messages");
  const prompt = "instructions\n" + marker + "\nlast line";
  assert.equal(userPrompt(forkMessage(quote, prompt)), prompt);
  assert.equal(userPrompt(forkMessage(quote, "")), "");
  assert.equal(userPrompt("[paseo-plus:bot-fork]\nmalformed"), "");
});

test("optimistic fallback uses new rows once and never substitutes a conflicting client id or an older page", () => {
  const pending = { afterRow: "e:2", messageId: "new", requestId: "r", text: "same", delivery: "等待同步" as const };
  const row = { role: "user" as const, id: "e:3", text: "same" };
  const messages = [{ ...row, id: "e:1" }, { ...row, id: "e:2" }, { ...row, clientMessageId: "elsewhere" }];
  const state = { loading: false, messages };
  assert.deepEqual(reconcileOutgoing(state, [pending]).visible, [pending]);
  const second = { ...pending, messageId: "second", requestId: "r2" };
  assert.deepEqual(reconcileOutgoing({ ...state, messages: [...messages, { ...row, id: "e:4" }] },
    [pending, second]).pending, [second]);
  assert.deepEqual(reconcileOutgoing({ ...state, messages: [{ ...row, messageId: "provider", clientMessageId: "new" }] },
    [pending]).pending, []);
  assert.deepEqual(reconcileOutgoing({ ...state, messages: [{ ...row, messageId: "new", clientMessageId: "other" }] },
    [pending]).pending, []);
});
