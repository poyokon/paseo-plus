import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { StatsBreakdownRow } from "../../shared/observatory-stats";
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
    title: "Agent " + id, background: id === "a", internal: id === "b",
    createdAt: new Date(now).toISOString(), archivedAt: id === "a" ? new Date(now).toISOString() : null,
  }, project: { projectKey: "sample-project", projectName: "Sample project" } }));
  let walks = 0;
  const paseo = { agents: { list: async (options: Parameters<PaseoApi["agents"]["list"]>[0]) => {
    assert.deepEqual(options?.filter, { includeArchived: true, includeBackground: true, includeInternal: true });
    walks++;
    return options?.page?.cursor === "internal"
      ? { entries: [entries[1]], pageInfo: { hasMore: false } }
      : { entries: [entries[0]], pageInfo: { hasMore: true, nextCursor: "internal" } };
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
  assert.equal(walks, 2);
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
  assert.deepEqual(stats.models.map(({ key, turns }) => [key, turns]), [["model-a", 1], ["model-b", 1]]);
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
  const missing = { agents: { list: async () => ({
    entries: [], pageInfo: { hasMore: true, nextCursor: null },
  }) } } as unknown as PaseoApi;
  const cached = statsResponseSchema.parse(await restored.read({ ...input, forceRefresh: true }, missing));
  assert.equal(cached.mode, "full");
  assert.equal(cached.directoryTruncated, true);
  const breakdown = (rows: StatsBreakdownRow[]) => rows.map(({ key, label, turns }) => ({ key, label, turns }));
  for (const dimension of ["models", "providers", "vendors", "projects"] as const) {
    assert.deepEqual(breakdown(cached[dimension]), breakdown(stats[dimension]));
  }
  assert.equal(cached.totals.sessions, 0);
  assert.deepEqual(cached.records.longestTurn, stats.records.longestTurn);
  assert.deepEqual(cached.records.busiestSession, { agentId: "a", title: "Agent a", turns: 1 });
  const snapshot = await restored.read({ ...input, range: "30d", forceRefresh: true }, paseo);
  assert.equal(snapshot.mode, "full");
  assert.deepEqual(snapshot.totals, stats.totals);
  now += 100 * 86_400_000;
  const aged = await restored.read({ ...input, range: "90d" }, paseo);
  assert.equal(aged.mode, "full");
  assert.equal(aged.allTime.turns, 0);
  await restored.close();
});

test("version 1 records without metadata retain their metrics and use the unknown fallback", async t => {
  const directory = await mkdtemp(join(tmpdir(), "observatory-legacy-"));
  const hour = "2026-03-01T12:00:00.000Z";
  const now = Date.parse(hour);
  await writeFile(join(directory, "observatory-stats.json"), JSON.stringify({
    version: 1, change: 0, observedSince: hour, contentSince: hour, hours: [],
    agentHours: [{ agentId: "legacy", hour, lastActiveAt: hour, turns: 2 }],
    records: [{ agentId: "legacy", lastKey: null, maxTurnMs: 1000, maxTurnAt: hour, updatedAt: now }],
    running: [], permissions: [],
  }));
  const store = new StatsStore({ directory, now: () => now });
  t.after(async () => {
    await store.close();
    await rm(directory, { recursive: true, force: true });
  });
  const paseo = { agents: { list: async () => ({ entries: [], pageInfo: { hasMore: false } }) } } as unknown as PaseoApi;
  const stats = statsResponseSchema.parse(await store.read({ range: "7d", utcOffsetMinutes: 0 }, paseo));
  assert.equal(stats.mode, "full");
  assert.equal(stats.models[0]?.label, "未知");
  assert.equal(stats.models[0]?.turns, 2);
  assert.equal(stats.records.longestTurn?.ms, 1000);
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
      return {
        agent: { ...agent, model: "claude-sonnet" },
        entries: ["old", "current"].map(turnId => ({ turnId, item: { type: "assistant_message" } })),
      };
    } } }),
  } } };
  const emit = (key: string, event: unknown) => handlers.get(key)!(event, context);
  const agent = { id: "sample", provider: "claude", cwd: "/private-workspace/sample", title: "token: private-title-token" };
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
    assert.equal(stats.models.find(row => row.key === "claude-sonnet")?.turns, 2);
    assert.equal(stats.vendors.find(row => row.key === "anthropic")?.turns, 2);
    assert.equal(fetches, 1);
  } finally {
    await close();
  }
  assert.equal(handlers.size, 0);
  const data = await readFile(join(directory, "observatory-stats.json"), "utf8");
  assert.doesNotMatch(data, /private-workspace|private-title-token/);
  const saved = JSON.parse(data);
  assert.equal(saved.version, 1);
  assert.equal(saved.records[0].provider, "claude");
  assert.equal(saved.records[0].model, "claude-sonnet");
  assert.equal(saved.records[0].projectKey, "sample");
  assert.deepEqual(saved.permissions, []);
  assert.deepEqual(saved.running, []);
});
