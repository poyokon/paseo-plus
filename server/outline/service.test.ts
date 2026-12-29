import assert from "node:assert/strict";
import { test } from "node:test";
import { registerLocalTs } from "../../test-support/local-ts.mjs";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import type { Timeline } from "./history";
import type { Outline, Turn } from "../../shared/outline";

const loader = registerLocalTs();
const { extractClues } = await import("./clues");
const [{ Session, registerOutline }, { summarize }, { DEFAULT_NEXT_PROMPT_SETTINGS: settings }, { relayCard }, { Notes }] =
  await Promise.all([import("./service"), import("./relay"), import("../../shared/next-prompt"),
    import("../../shared/outline"), import("./notes")]).finally(() => loader.deregister());

const card = { goal: "完成大纲", blocker: "待验收", decisions: ["共用缓存"], stages: ["设计", "开发", "测试"] };

function source() {
  const requests: string[] = [];
  const entries: { seqStart: number; seqEnd: number; turnId: string; item: { type: string; text: string } }[] = [];
  const add = (type: string, text: string, turnId: string) => {
    const seq = entries.length + 1;
    entries.push({ seqStart: seq, seqEnd: seq, turnId, item: { type, text } });
  };
  const timeline = {
    refetch: async ({ direction, cursor }: { direction: string; cursor?: { seq: number } }) => {
      requests.push(direction);
      return { agentId: "agent", epoch: "epoch", agent: {}, entries: entries.slice(cursor?.seq ?? 0),
        endCursor: { seq: entries.length, epoch: "epoch" } };
    },
  } as unknown as Timeline;
  return { timeline, requests, add, round(id: string) {
    add("user_message", "问" + id, id);
    add("assistant_message", "答" + id, id);
  } };
}

test("open shares a single refresh at two complete turns and live updates never run the model", async () => {
  const { timeline, round, requests, add } = source();
  const calls: [Outline["card"], string[]][] = [];
  const session = new Session("agent", async () => settings, async (previous, turns) => {
    calls.push([previous, turns.map(t => t.question)]);
    return card;
  });
  round("1");
  add("user_message", "问2", "2");
  await session.sync(timeline, "open");
  assert.equal(calls.length, 0);
  add("assistant_message", "答2", "2");
  await session.sync(timeline, "live");
  assert.equal(calls.length, 0);
  assert.equal(session.state.pending, 2);
  await Promise.all([session.sync(timeline, "open"), session.sync(timeline, "open")]);
  assert.deepEqual(calls, [[null, ["问1", "问2"]]]);
  round("3");
  await session.sync(timeline, "open");
  await session.sync(timeline, "increment");
  await session.sync(timeline, "increment");
  round("4");
  round("5");
  await session.sync(timeline, "open");
  assert.deepEqual(calls.slice(1), [[card, ["问3"]], [card, ["问4", "问5"]]]);
  assert.equal(requests[0], "tail");
  assert.ok(requests.slice(1).every(d => d === "after"));
  await session.sync(timeline, "full");
  assert.deepEqual(calls.at(-1), [null, ["问1", "问2", "问3", "问4", "问5"]]);
  session.close();
});

test("bounded relay preserves both ends, redacts old card, input and output, validates structure", async () => {
  const turn: Turn = { seq: 1, question: "start password=private-value " + "x".repeat(12000), answer: "key-value end" };
  const result = await summarize({ ...card, blocker: "key-value" }, [turn], { ...settings, apiKey: "key-value" },
    new AbortController().signal, async (_, payload) => {
      assert.doesNotMatch(payload, /private-value|key-value/);
      assert.match(payload, /start.*中段已截断.*end/);
      assert.ok(payload.length < 8500);
      return [JSON.stringify({ ...card, blocker: "password=private-value" })];
    });
  assert.doesNotMatch(result.blocker, /private-value/);
  for (const invalid of [{ goal: "文".repeat(41) }, { decisions: Array(6).fill("x") }, { stages: ["a", "b"] },
    { stages: Array(7).fill("x") }]) assert.ok(!relayCard.safeParse({ ...card, ...invalid }).success);
});

test("per-agent atomic notes survive concurrent edits, automatic, incremental and full refresh and reload", async t => {
  const { mkdtemp, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = await mkdtemp(join(tmpdir(), "outline-"));
  t.after(() => rm(dir, { force: true, recursive: true }));
  const notes = new Notes(dir);
  const value = "  手写便签  ";
  assert.deepEqual(await Promise.all([notes.save("agent", "", value), notes.save("agent", "", "旧草稿")]), [value, value]);
  await assert.rejects(notes.save("agent", value, "a\nb"));
  assert.equal(await notes.read("other"), "");
  const { timeline, round } = source();
  const session = new Session("agent", async () => settings, async (_, turns) => {
    assert.ok(!JSON.stringify(turns).includes(value));
    return card;
  });
  await session.loadNote(notes);
  round("1");
  round("2");
  for (const mode of ["open", "increment", "full"] as const) {
    await session.sync(timeline, mode);
    assert.equal(session.state.note, value);
    assert.equal(session.state.card, card);
    round(mode);
  }
  session.close();
  const reopened = new Session("agent", async () => settings);
  await reopened.loadNote(new Notes(dir));
  assert.equal(reopened.state.note, value);
  reopened.close();
});

test("factory run clues consume the ID suffix and ignore status words", () => {
  const uuid = "cb7f6193-3c7a-4206-9ac9-6209b258";
  assert.deepEqual(extractClues(`工厂 Run ID: ${uuid}`), [`Run ${uuid}`]);
  for (const text of [
    "工厂 Run ID：abc-123", "factory run id: abc-123", "factory-run id=abc-123",
    "factory_run_id: abc-123", "工厂 Run abc-123", "factory run: abc-123",
  ]) assert.deepEqual(extractClues(text), ["Run abc-123"], text);
  for (const text of ["factory run failed", "工厂 Run status"]) {
    assert.deepEqual(extractClues(text), [], text);
  }
});

test("local directory ignores tools and bot automation, retains clues and latest conclusion on model failures", async () => {
  const { timeline, add, round } = source();
  add("user_message", "[paseo-plus:bot-schedule] internal", "0");
  add("assistant_message", "ignore", "0");
  add("user_message", "检查 src/app.ts 和 https://git.test/org/repo/pulls/14", "1");
  add("assistant_message", '进度 {"runId":"abc-123"}', "1");
  add("tool_call", "noise", "1");
  add("assistant_message", "已修复 src/app.ts", "1");
  round("2");
  let invoked = 0;
  let backend = { ...settings, enabled: false };
  const session = new Session("agent", async () => backend, async () => {
    invoked++;
    if (invoked === 1) throw new Error("private");
    return card;
  });
  await session.sync(timeline, "open");
  assert.equal(session.state.local, true);
  backend = { ...settings, model: "" };
  await session.sync(timeline, "open");
  assert.equal(invoked, 0);
  backend = settings;
  await session.sync(timeline, "open");
  assert.equal(invoked, 1);
  assert.equal(session.state.local, true);
  assert.equal(session.state.pending, 2);
  assert.equal(session.state.turns.length, 2);
  assert.equal(session.state.turns[0].answer, "已修复 src/app.ts");
  assert.deepEqual(session.state.clues, ["src/app.ts", "Run abc-123", "https://git.test/org/repo/pulls/14"]);
  await session.sync(timeline, "increment");
  assert.equal(session.state.pending, 0);
  assert.equal(session.state.local, false);
  session.close();
});

test("two watch RPCs share the timeline and relay, keep live arrivals pending and release on final abort", { timeout: 4000 }, async t => {
  const { mkdtemp, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = await mkdtemp(join(tmpdir(), "outline-rpc-"));
  t.after(() => rm(dir, { force: true, recursive: true }));
  const { timeline, round } = source();
  round("1");
  let starts = 0, stops = 0, calls = 0;
  let live!: (update: unknown) => void;
  let agent!: (update: unknown) => void;
  const handle = {
    timeline: { ...timeline, subscribe(listener: typeof live) {
      live = listener;
      starts++;
      return Object.assign(() => { stops++; }, { ready: Promise.resolve() });
    } },
    subscribe(listener: typeof agent) { agent = listener; return () => { stops++; }; },
  };
  const controller = new AbortController();
  const second = new AbortController();
  const state: Outline[] = [];
  let notify = () => {};
  async function until(ready: () => boolean) {
    while (!ready()) await new Promise<void>(resolve => { notify = resolve; });
  }
  const context = (signal: AbortSignal) => ({ signal, paseo: { agents: { ref: () => handle } },
    push: async (snapshot: Outline) => { state.push(snapshot); notify(); } });
  type Handler = (input: { agentId: string; note?: string; expected?: string }, ctx: ReturnType<typeof context>) => unknown;
  const handlers: Record<string, Handler> = {};
  const server = {
    registerSettings: () => ({ read: async () => ({ status: "ready", values: { enabled: true, threshold: 1 } }) }),
    handle: (contract: { name: string }, fn: Handler) => { handlers[contract.name] = fn; },
  } as unknown as PluginServerContext;
  let finish!: () => void;
  const gate = new Promise<void>(resolve => { finish = resolve; });
  const cleanup = registerOutline(server, async () => settings, new Notes(dir), async () => {
    calls++;
    await gate;
    return card;
  });
  t.after(cleanup);
  const target = { agentId: "agent" };
  const ctx = context(second.signal);
  handlers["outline.watch"](target, context(controller.signal));
  handlers["outline.watch"](target, ctx);
  await until(() => calls === 1);
  assert.equal(starts, 1);
  controller.abort();
  assert.equal(stops, 0);
  agent({ kind: "upsert", agent: { pendingPermissions: [{ name: "待审批" }] } });
  assert.deepEqual(state.at(-1)?.approvals, ["待审批"]);
  await handlers["outline.note"]({ ...target, expected: "", note: "模型运行中保存" }, ctx);
  round("2");
  live({ event: { type: "timeline" } });
  await until(() => state.at(-1)?.turns.length === 2);
  finish();
  await until(() => state.at(-1)?.card === card);
  assert.equal(state.at(-1)?.pending, 1);
  assert.equal(state.at(-1)?.note, "模型运行中保存");
  assert.equal(calls, 1);
  second.abort();
  assert.equal(stops, 2);
  cleanup();
  assert.equal(stops, 2);
});
