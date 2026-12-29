import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { StatsBreakdownRow } from "../../shared/observatory-stats";
import type { AgentTimelineItem, PaseoApi } from "./paseo-types";
import { registerLocalTs } from "../../test-support/local-ts.mjs";

const loader = registerLocalTs();
const { registerObservatoryStats } = await import("./service");
const { extractTurnContent } = await import("./turn-content");
const { StatsStore } = await import("./stats-store");
const { statsResponseSchema, emptyStatsMetrics } = await import("../../shared/observatory-stats");
const { statsZone } = await import("./stats-types");
loader.deregister();

test("edits without unified diffs ignore shared lines, including distant unchanged blocks, and cap work", () => {
  const lines = (oldString: string, newString: string, unifiedDiff?: string) => {
    const { metrics } = extractTurnContent([{ type: "tool_call", name: "edit", status: "completed",
      detail: { type: "edit", oldString, newString, unifiedDiff } }] as unknown as AgentTimelineItem[]);
    return [metrics.linesAdded, metrics.linesRemoved];
  };
  const body = "unchanged\n".repeat(4586);
  assert.deepEqual(lines(body, body), [0, 0]);
  assert.deepEqual(lines("start\n" + body + "end", "replacement\n" + body + "added\n".repeat(34)), [35, 2]);
  assert.deepEqual(lines(body + "old\nend", body + "new\nextra\nend"), [2, 1]);
  assert.deepEqual(lines("a\r\nb\r\n", "a\nb\n"), [0, 0]);
  assert.deepEqual(lines("a\r\nb\r\n", "a\r\n\r\nb\r\n"), [1, 0]);
  assert.deepEqual(lines("a\n\nb", "a\nb"), [0, 1]);
  assert.deepEqual(lines("", "a\nb"), [2, 0]);
  assert.deepEqual(lines("a\nb", ""), [0, 2]);
  assert.deepEqual(lines("same", "same", "-old\n+new"), [1, 1]);
  const huge = "unchanged\n".repeat(21000);
  assert.deepEqual(lines(huge + "old\n" + huge, huge + "new\n" + huge), [1, 1]);
  assert.deepEqual(lines("old\n".repeat(12000), "new\n".repeat(12000)), [8000, 12000]);
});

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

const readWeek = { range: "7d", utcOffsetMinutes: 0 } as const;
const emptyList = async () => ({ entries: [], pageInfo: { hasMore: false } });
const withRef = (refresh: (id: string) => Promise<unknown>) => ({
  agents: { list: emptyList, ref: (id: string) => ({ refresh: () => refresh(id) }) },
}) as unknown as PaseoApi;

async function temporaryStore(t: TestContext, now = Date.now) {
  const directory = await mkdtemp(join(tmpdir(), "observatory-backfill-"));
  const store = new StatsStore({ directory, now });
  t.after(async () => {
    await store.close();
    await rm(directory, { recursive: true, force: true });
  });
  await store.ready;
  return store;
}

test("ACP aliases share labels, vendor and counts with tuples and unknown tuples use the last nonempty name", async t => {
  const directory = await mkdtemp(join(tmpdir(), "observatory-labels-"));
  await writeFile(join(directory, "acp-providers.json"), JSON.stringify({
    entries: [{ provider: { id: "custom", models: [{ id: '["gateway","custom-model"]', label: "Custom Model" }] } }],
  }));
  const now = Date.parse("2026-03-01T12:00Z");
  const store = new StatsStore({ directory, now: () => now });
  t.after(async () => { await store.close(); await rm(directory, { recursive: true, force: true }); });
  await store.ready;
  const models = ["deepseek-flash", '["deepseek-official","deepseek-flash"]', '["gateway","custom-model"]', '["openai"," qwen-next "," "]'];
  for (const [index, model] of models.entries()) {
    const agentId = String(index), metadata = { model, provider: index < 2 ? "dsh" : "custom" };
    store.record({ type: "turn_started", agentId, turnId: agentId, metadata }, now - (index === 1 ? 2000 : 1000));
    store.record({ type: "turn_ended", agentId, turnId: agentId, outcome: "completed" }, now);
  }
  const stats = statsResponseSchema.parse(await store.read(readWeek, { agents: { list: emptyList } } as unknown as PaseoApi));
  assert.equal(stats.mode, "full");
  assert.deepEqual(stats.models.map(row => [row.key, row.label, row.turns, row.vendor]), [
    ["deepseek-flash", "DeepSeek-V4.1-Flash", 2, "deepseek"],
    ["custom-model", "Custom Model", 1, "other"],
    ["qwen-next", "qwen-next", 1, "alibaba"],
  ]);
  assert.equal(stats.records.longestTurn?.model, "DeepSeek-V4.1-Flash");
});

test("same-hour switches keep running work, late content and longest turn with the original model across restarts", async t => {
  const directory = await mkdtemp(join(tmpdir(), "observatory-switch-"));
  let now = Date.parse("2026-03-01T12:00Z");
  const create = () => new StatsStore({ directory, now: () => now });
  let store = create();
  t.after(async () => { await store.close(); await rm(directory, { recursive: true, force: true }); });
  const agentId = "switch";
  const first = { provider: "codex", model: "gpt-6.3-astra" };
  const second = { provider: "dsh", model: '["deepseek-official","deepseek-flash"]' };
  const agent = { id: agentId, ...second, status: "running", createdAt: new Date(now).toISOString() };
  const api = { agents: { list: async () => ({ entries: [{ agent }], pageInfo: { hasMore: false } }) } } as unknown as PaseoApi;
  const edit = (unifiedDiff: string) => [{ type: "tool_call", name: "edit", status: "completed",
    detail: { type: "edit", unifiedDiff } }] as unknown as AgentTimelineItem[];
  await store.record({ type: "turn_started", agentId, turnId: "one", metadata: first });
  now += 1000;
  await store.read(readWeek, api);
  await store.close();
  store = create();
  now += 2000;
  const ended = await store.record({ type: "turn_ended", agentId, turnId: "one", outcome: "completed", metadata: second });
  assert.ok(ended);
  store.record({ type: "turn_started", agentId, turnId: "two", metadata: second });
  store.recordContent(agentId, now, edit("-a\n+b\n+c"), second, ended);
  now += 1000;
  store.record({ type: "turn_ended", agentId, turnId: "two", outcome: "completed", metadata: second });
  store.recordContent(agentId, now, [...edit("-a\n-b\n+c"), ...edit("+d")], second);
  agent.status = "idle";
  const verify = async () => {
    const result = statsResponseSchema.parse(await store.read(readWeek, api));
    assert.equal(result.mode, "full");
    for (const [dimension, keys] of [
      ["models", [first.model, "deepseek-flash"]], ["providers", ["codex", "dsh"]], ["vendors", ["openai", "deepseek"]],
    ] as const) {
      assert.equal(result[dimension].length, 2);
      const rows: StatsBreakdownRow[] = keys.map(key => result[dimension].find(row => row.key === key)!);
      assert.deepEqual(rows.map(row => [row.turns, row.completed, row.runMs, row.busyMs, row.peakParallel,
        row.toolCalls, row.linesAdded, row.linesRemoved]), [[1, 1, 3000, 3000, 1, 1, 2, 1], [1, 1, 1000, 1000, 1, 2, 2, 2]]);
    }
    assert.equal(result.totals.runMs, 4000);
    assert.equal(result.totals.toolCalls, 3);
    assert.equal(result.records.longestTurn?.model, first.model);
    assert.equal(result.records.busiestSession?.turns, 2);
  };
  await verify();
  await store.close();
  const saved = JSON.parse(await readFile(join(directory, "observatory-stats.json"), "utf8"));
  assert.equal(saved.version, 1);
  assert.equal(saved.agentHours.length, 2);
  store = create();
  await verify();
});

test("all 92 days of legacy v1 hours survive mixed writes without assigning models to old buckets", async t => {
  const directory = await mkdtemp(join(tmpdir(), "observatory-history-"));
  const path = join(directory, "observatory-stats.json");
  const now = Date.parse("2026-06-01T23:00Z"), count = 92 * 24;
  const hours = Array.from({ length: count }, (_, index) => ({
    ...emptyStatsMetrics(), hour: new Date(now - (count - 1 - index) * 3_600_000).toISOString(), turns: 1, toolCalls: 2,
  }));
  const agentHours = hours.map(({ hour, turns, toolCalls }) => ({ agentId: "legacy", hour, lastActiveAt: hour, turns, toolCalls }));
  const start = hours[0].hour;
  await writeFile(path, JSON.stringify({
    version: 1, change: 0, observedSince: start, contentSince: start, hours, agentHours,
    records: [{ agentId: "legacy", lastKey: null, maxTurnMs: 0, maxTurnAt: null, updatedAt: now,
      provider: "codex", model: "gpt-old" }], running: [], permissions: [],
  }));
  const create = () => new StatsStore({ directory, now: () => now });
  let store = create();
  t.after(async () => { await store.close(); await rm(directory, { recursive: true, force: true }); });
  const input = { ...readWeek, range: "90d", forceRefresh: true } as const;
  const api = (model: string | null) => ({ agents: { list: async () => ({
    entries: [{ agent: { id: "legacy", createdAt: start, status: "idle", provider: "codex", model } }],
    pageInfo: { hasMore: false },
  }) } }) as unknown as PaseoApi;
  const before = await store.read(input, api(null));
  assert.equal(before.mode, "full");
  assert.equal(before.allTime.turns, count);
  assert.equal(before.models[0].key, "gpt-old");
  assert.equal(before.models[0].turns, 90 * 24);
  for (const type of ["turn_started", "turn_ended"] as const) {
    store.record({ type, agentId: "legacy", turnId: "new", outcome: "completed", metadata: { provider: "dsh", model: "deepseek-flash" } });
  }
  await store.close();
  const saved = JSON.parse(await readFile(path, "utf8"));
  assert.equal(saved.version, 1);
  assert.equal(saved.hours.length, count);
  assert.equal(saved.agentHours.length, count + 1);
  assert.deepEqual(saved.agentHours.filter((row: { model?: string }) => !row.model), agentHours);
  store = create();
  const after = await store.read(input, api("gpt-listed"));
  assert.equal(after.mode, "full");
  assert.equal(after.observedSince, start);
  assert.equal(after.allTime.turns, count + 1);
  assert.equal(after.allTime.toolCalls, count * 2);
  assert.deepEqual(after.models.map(row => [row.key, row.turns]), [["gpt-listed", 90 * 24], ["deepseek-flash", 1]]);
});

test("version 1 records without ref fall back to unknown, then recover sanitized metadata across restarts", async t => {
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
  const paseo = { agents: { list: emptyList } } as unknown as PaseoApi;
  const stats = statsResponseSchema.parse(await store.read(readWeek, paseo));
  assert.equal(stats.mode, "full");
  assert.equal(stats.models[0]?.label, "未知");
  assert.equal(stats.models[0]?.turns, 2);
  assert.equal(stats.records.longestTurn?.ms, 1000);
  const calls: string[] = [];
  const api = withRef(async id => {
    calls.push(id);
    return {
      agent: { id, provider: "claude", model: "claude-sonnet", cwd: "/private-dir/demo", title: "token: private-title-token" },
      project: { projectKey: "/private-dir/repo", projectName: "Demo project" },
    };
  });
  const recovered = statsResponseSchema.parse(await store.read({ ...readWeek, revision: stats.revision }, api));
  assert.equal(recovered.mode, "full");
  assert.notEqual(recovered.revision, stats.revision);
  assert.equal(recovered.models[0]?.key, "claude-sonnet");
  assert.equal(recovered.models[0]?.turns, 2);
  assert.equal(recovered.records.longestTurn?.ms, 1000);
  assert.equal(recovered.projects[0]?.label, "Demo project");
  assert.match(recovered.projects[0]!.key, /^local:[a-f0-9]{64}$/);
  assert.equal((await store.read({ ...readWeek, revision: recovered.revision }, api)).mode, "unchanged");
  await store.flush();
  const data = await readFile(join(directory, "observatory-stats.json"), "utf8");
  assert.doesNotMatch(data + JSON.stringify(recovered), /private-dir|private-title-token/);
  const saved = JSON.parse(data);
  assert.equal(saved.version, 1);
  assert.equal(saved.records[0].provider, "claude");
  assert.equal(saved.records[0].model, "claude-sonnet");
  await store.close();
  const restored = new StatsStore({ directory, now: () => now });
  t.after(() => restored.close());
  const afterRestart = await restored.read(readWeek, api);
  assert.equal(afterRestart.mode, "full");
  assert.deepEqual(afterRestart.models, recovered.models);
  assert.deepEqual(calls, ["legacy"]);
});

test("attribution-only hours share one record and immediately populate all four dimensions", async t => {
  const now = Date.parse("2026-03-01T12:00Z");
  const store = await temporaryStore(t, () => now);
  for (const at of [now - 3_600_000, now]) {
    store.recordContent("orphan", at, [{ type: "assistant_message" }] as AgentTimelineItem[]);
  }
  const calls: string[] = [];
  const api = withRef(async id => {
    calls.push(id);
    return { agent: { id, provider: "claude", model: "claude-sonnet", cwd: "/private-dir/demo" }, project: null };
  });
  const result = await store.read(readWeek, api);
  assert.equal(result.mode, "full");
  for (const [dimension, key] of [
    ["models", "claude-sonnet"], ["vendors", "anthropic"], ["providers", "claude"], ["projects", "demo"],
  ] as const) {
    assert.deepEqual(result[dimension].map(row => [row.key, row.assistantMessages]), [[key, 2]]);
  }
  await store.read(readWeek, api);
  assert.deepEqual(calls, ["orphan"]);
});

test("backfill skips listed and cached agents and cools down errors, empty and unusable results", async t => {
  let now = Date.parse("2026-03-01T12:00Z");
  const store = await temporaryStore(t, () => now);
  for (const id of ["listed", "cached", "error", "missing", "unsafe", "wrong"]) {
    store.record({ type: "turn_ended", agentId: id, turnId: id, outcome: "completed",
      metadata: id === "cached" ? { provider: "codex" } : undefined });
  }
  const calls: string[] = [];
  const api = { agents: {
    list: async () => ({ entries: [{ agent: { id: "listed", provider: "codex", status: "idle", createdAt: new Date(now).toISOString() } }],
      pageInfo: { hasMore: false } }),
    ref: (id: string) => ({ refresh: async () => {
      calls.push(id);
      if (id === "error") throw new Error("unavailable");
      if (id === "missing") return null;
      if (id === "wrong") return { agent: { id: "other", model: "wrong" } };
      return { agent: { id, model: "/private-dir/model", provider: "unknown" } };
    } }),
  } } as unknown as PaseoApi;
  const first = await store.read(readWeek, api);
  const repeat = await store.read({ ...readWeek, forceRefresh: true, revision: first.revision }, api);
  assert.equal(repeat.mode, "unchanged");
  const failures = ["error", "missing", "unsafe", "wrong"];
  assert.deepEqual(calls, failures);
  now += 5 * 60_000;
  await store.read(readWeek, api);
  assert.deepEqual(calls, [...failures, ...failures]);
});

test("overlapping directory refreshes share a bounded batch and preserve cooldowns for missing IDs", async t => {
  const store = await temporaryStore(t);
  for (let i = 0; i < 15; i++) {
    store.record({ type: "turn_ended", agentId: String(i), turnId: "turn", outcome: "completed" });
  }
  const calls: string[] = [];
  let active = 0, peak = 0;
  const api = withRef(async id => {
    calls.push(id);
    peak = Math.max(peak, ++active);
    await new Promise(resolve => setImmediate(resolve));
    active--;
    return null;
  });
  const pending = store.read(readWeek, api);
  await new Promise(resolve => setImmediate(resolve));
  await Promise.all([pending, store.read({ ...readWeek, forceRefresh: true }, api)]);
  assert.equal(calls.length, 10);
  assert.equal(peak, 4);
  await store.read(readWeek, api);
  assert.equal(calls.length, 15);
  assert.equal(new Set(calls).size, 15);
});

test("timed out refreshes keep their slots and cannot write late metadata", { timeout: 5000 }, async t => {
  const store = await temporaryStore(t);
  for (let i = 0; i < 6; i++) {
    store.record({ type: "turn_ended", agentId: String(i), turnId: "turn", outcome: "completed" });
  }
  const finish: (() => void)[] = [];
  const api = withRef(id => new Promise(resolve => {
    finish.push(() => resolve({ agent: { id, model: "late" } }));
  }));
  const first = await store.read(readWeek, api);
  await store.read(readWeek, api);
  assert.equal(finish.length, 4);
  for (const resolve of finish) resolve();
  await new Promise(resolve => setImmediate(resolve));
  const calls: string[] = [];
  const next = await store.read({ ...readWeek, revision: first.revision }, withRef(async id => { calls.push(id); return null; }));
  assert.equal(next.mode, "unchanged");
  assert.deepEqual(calls, ["4", "5"]);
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
