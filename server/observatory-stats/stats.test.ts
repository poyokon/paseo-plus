import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { AgentTimelineItem, PaseoApi } from "./paseo-types";
import { registerLocalTs } from "../../test-support/local-ts.mjs";

const loader = registerLocalTs();
const { registerObservatoryStats } = await import("./service");
const { StatsStore } = await import("./stats-store");
const { statsResponseSchema } = await import("../../shared/observatory-stats");
const { statsZone } = await import("./stats-types");
loader.deregister();

test("IANA offsets follow DST and invalid or mismatched zones use the device offset", () => {
  const now = Date.parse("2026-03-09T12:00Z");
  const before = Date.parse("2026-03-07T12:00Z");
  assert.equal(statsZone(-240, "America/New_York", now).offsetAt(before), -300 * 60000);
  assert.equal(statsZone(480, "America/New_York", now).name, null);
  assert.equal(statsZone(330, "No/SuchZone", now).offsetAt(now), 330 * 60000);
});

test("UTC ledger isolates data, deduplicates, attributes concurrent work and survives restart", async t => {
  const directory = await mkdtemp(join(tmpdir(), "observatory-"));
  let now = Date.parse("2026-03-01T15:59:30Z");
  const create = () => new StatsStore({ directory, now: () => now });
  const store = create();
  t.after(async () => {
    await store.close();
    await rm(directory, { recursive: true, force: true });
  });
  const entries = ["a", "b"].map(id => ({ agent: {
    id, model: "model-" + id, provider: "codex", cwd: "sample", status: "idle",
    createdAt: new Date(now).toISOString(), archivedAt: id === "a" ? new Date(now).toISOString() : null,
  }}));
  let walks = 0;
  const paseo = { agents: { list: async (options: { filter: { includeArchived: boolean } }) => {
    assert.equal(options.filter.includeArchived, true);
    walks++;
    return { entries, pageInfo: { hasMore: false } };
  } } } as unknown as PaseoApi;
  const input = { range: "7d", utcOffsetMinutes: 480, timeZone: "Asia/Singapore" } as const;
  const start = { type: "turn_started", agentId: "a", turnId: "one" } as const;
  store.record(start);
  await store.ready;
  store.record(start);
  store.record({ ...start, agentId: "b" });
  const request = { agentId: "a", requestId: "private-request" };
  store.record({ type: "permission_requested", ...request });
  store.record({ type: "permission_requested", ...request });
  now += 60_000;
  store.record({ type: "permission_resolved", ...request });
  const end = { type: "turn_ended", agentId: "a", turnId: "one", outcome: "completed" } as const;
  store.record(end);
  store.record(end);
  store.record({ ...end, agentId: "b", outcome: "failed" });
  store.recordContent("a", now, [
    { type: "tool_call", name: "edit", status: "completed", detail: { type: "edit", unifiedDiff: "-old\n+new\n+private-output" } },
    { type: "tool_call", name: "shell", status: "failed", detail: { type: "shell", exitCode: 1 } },
  ] as unknown as AgentTimelineItem[]);
  const [result] = await Promise.all([store.read(input, paseo), store.read(input, paseo)]);
  const stats = statsResponseSchema.parse(result);
  assert.equal(walks, 1);
  assert.equal(stats.mode, "full");
  assert.equal(stats.totals.turns, 2);
  assert.equal(stats.totals.sessions, 2);
  assert.equal(stats.live.open, 1);
  assert.equal(stats.totals.completed, 1);
  assert.equal(stats.totals.failed, 1);
  assert.equal(stats.totals.runMs, 120_000);
  assert.equal(stats.totals.busyMs, 60_000);
  assert.equal(stats.totals.peakParallel, 2);
  assert.equal(stats.totals.waitMs, 60_000);
  assert.equal(stats.totals.approvals, 1);
  assert.equal(stats.totals.linesAdded, 2);
  assert.equal(stats.totals.linesRemoved, 1);
  assert.equal(stats.tools.find(row => row.name === "shell")?.failures, 1);
  assert.equal(stats.models.length, 2);
  assert.equal(stats.daily.at(-2)?.turns, 2);
  assert.equal(stats.daily.at(-1)?.toolCalls, 2);
  assert.equal(stats.punchcard.turns[167], 2);
  assert.equal((await store.read({ ...input, revision: stats.revision }, paseo)).mode, "unchanged");
  await Promise.all([store.flush(), store.close()]);
  assert.deepEqual(await readdir(directory), ["observatory-stats.json"]);
  const data = await readFile(join(directory, "observatory-stats.json"), "utf8");
  assert.doesNotMatch(data, /private-output|private-request/);
  const restored = create();
  await restored.ready;
  restored.record(end);
  const snapshot = await restored.read({ ...input, range: "30d" }, paseo);
  assert.equal(snapshot.mode, "full");
  assert.deepEqual(snapshot.totals, stats.totals);
  now += 100 * 86_400_000;
  const aged = await restored.read({ ...input, range: "90d" }, paseo);
  assert.equal(aged.mode, "full");
  assert.equal(aged.allTime.turns, 0);
  await restored.close();
});

test("lifecycle hooks isolate turns, tolerate missing IDs and flush on unload", async t => {
  const directory = await mkdtemp(join(tmpdir(), "observatory-hooks-"));
  const previous = process.env.PASEO_PLUS_DATA_DIR;
  t.after(async () => {
    if (previous === undefined) delete process.env.PASEO_PLUS_DATA_DIR;
    else process.env.PASEO_PLUS_DATA_DIR = previous;
    await rm(directory, { recursive: true, force: true });
  });
  process.env.PASEO_PLUS_DATA_DIR = directory;
  type Handler = (event: unknown, context: unknown) => Promise<unknown>;
  const handlers = new Map<string, Handler>();
  const install = (name: string, handler: Handler) => {
    handlers.set(name, handler);
    return () => handlers.delete(name);
  };
  const close = registerObservatoryStats({
    handle: (_method: unknown, handler: Handler) => install("read", handler),
    addHook: install,
  } as unknown as Parameters<typeof registerObservatoryStats>[0]);
  let fetches = 0;
  const context = { paseo: { agents: {
    list: async () => ({ entries: [], pageInfo: { hasMore: false } }),
    ref: () => ({ timeline: { refetch: async () => {
      fetches++;
      return { entries: ["old", "current"].map(turnId => ({ turnId, item: { type: "assistant_message" } })) };
    } } }),
  } } };
  const emit = (key: string, event: unknown) => handlers.get(key)!(event, context);
  const agent = { id: "sample" };
  const outcome = { kind: "completed" };
  try {
    await emit("agent.turn.before", { agent, turnId: null });
    await emit("agent.turn.before", { agent, turnId: null });
    await emit("agent.permission.before", { agent, request: { id: "request" } });
    await emit("agent.permission.after", { agent, requestId: "request" });
    await emit("agent.turn.after", { agent, turnId: null, outcome });
    await emit("agent.turn.after", { agent, turnId: null, outcome });
    await emit("agent.turn.before", { agent, turnId: "current" });
    await emit("agent.turn.after", { agent, turnId: "current", outcome });
    await emit("agent.turn.after", { agent, turnId: "current", outcome });
    const input = { range: "7d", utcOffsetMinutes: 0 };
    await emit("read", input);
    await new Promise(resolve => setImmediate(resolve));
    const stats = statsResponseSchema.parse(await emit("read", input));
    assert.equal(stats.mode, "full");
    assert.equal(stats.totals.turns, 2);
    assert.equal(stats.totals.completed, 2);
    assert.equal(stats.totals.approvals, 1);
    assert.equal(stats.totals.assistantMessages, 1);
    assert.equal(fetches, 1);
  } finally {
    await close();
  }
  assert.equal(handlers.size, 0);
  const saved = JSON.parse(await readFile(join(directory, "observatory-stats.json"), "utf8"));
  assert.deepEqual(saved.permissions, []);
  assert.deepEqual(saved.running, []);
});
