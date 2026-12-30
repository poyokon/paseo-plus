import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { brotliCompressSync, brotliDecompressSync } from "node:zlib";
import type { ParsedTokenCall } from "../../shared/token-stats";
import type { DirectoryAgentEntry } from "./store";

const sourceDir = new URL("../../", import.meta.url).href;
const loader = registerHooks({
  resolve(specifier, context, next) {
    if (
      context.parentURL?.startsWith(sourceDir) &&
      !context.parentURL.includes("/node_modules/") &&
      specifier.startsWith(".") &&
      !specifier.endsWith(".ts")
    ) {
      return next(specifier + ".ts", context);
    }
    return next(specifier, context);
  },
});
const { TokenStatsStore } = await import("./store");
const { TOKEN_OTHER, TOKEN_UNMATCHED, TokenStatsSnapshotSchema, tokenTotal } = await import("../../shared/token-stats");
test.after(() => loader.deregister());

const NOW = Date.parse("2026-12-06T20:00:00.000Z");
const DAY = 86_400_000;
const options = { range: "7d", now: NOW, utcOffsetMinutes: 0 } as const;

function call(key: string, at: number, fields: Partial<ParsedTokenCall> = {}): ParsedTokenCall {
  return {
    key, at, source: "codex", sessionId: "session", parentSessionId: null,
    model: "gpt-6.2-sol", cwd: "/workspace/demo", start: null,
    input: 200, cacheWrite: 30, cacheRead: 50, output: 100, reasoning: 20,
    ...fields,
  };
}

function agent(fields: Partial<DirectoryAgentEntry> = {}): DirectoryAgentEntry {
  return {
    agentId: "paseo-agent", sessionId: "session", provider: "codex",
    model: "gpt-6.2-sol", title: "Worker", workspaceId: "workspace",
    projectName: "Demo Project", projectPath: "/workspace/demo", ...fields,
  };
}

test("empty snapshots have seven, thirty or ninety contiguous natural days and 24 empty hours", () => {
  const store = new TokenStatsStore();
  for (const [range, days] of [["7d", 7], ["30d", 30], ["90d", 90]] as const) {
    const snapshot = TokenStatsSnapshotSchema.parse(store.buildSnapshot({ ...options, range }));
    assert.equal(snapshot.daily.length, days);
    assert.equal(snapshot.from, new Date(NOW - (days - 1) * DAY).toISOString().slice(0, 10));
    assert.equal(snapshot.to, "2026-12-06");
    assert.equal(snapshot.daily.at(-1)?.day, snapshot.to);
    assert.equal(new Set(snapshot.daily.map((day) => day.day)).size, days);
    assert.deepEqual(snapshot.totals, snapshot.previous);
    assert.deepEqual(snapshot.totals, snapshot.allTime);
    assert.deepEqual(snapshot.hours, Array(24).fill(0));
    assert.deepEqual(snapshot.records, { peakDay: null, fastest: null, biggest: null });
    assert.deepEqual(snapshot.speed, { p50: null, p90: null });
    assert.equal(snapshot.paseoShare, null);
    assert.equal(snapshot.coverage.backfill.status, "scanning");
  }
});

test("same-key corrections move the entire authoritative call across days and dimensions", () => {
  const store = new TokenStatsStore();
  const before = Date.parse("2026-12-06T00:00:00.500Z");
  const original = call("one", before, { start: before - 3_000 });
  assert.equal(store.ingestCalls([original, original], NOW), true);
  assert.equal(store.ingestCalls([original], NOW), false);
  const corrected = {
    ...original, at: before - 1_000, output: 300, model: "claude-sonnet",
    sessionId: "refined", cwd: "/workspace/refined",
  };
  assert.equal(store.ingestCalls([corrected], NOW), true);
  const snapshot = store.buildSnapshot(options);
  const expected = { calls: 1, input: 200, cacheWrite: 30, cacheRead: 50, output: 300, reasoning: 20, genMs: 2_000, genOutput: 300 };
  assert.deepEqual(snapshot.totals, expected);
  assert.deepEqual(snapshot.allTime, expected);
  assert.equal(snapshot.daily.at(-1)?.calls, 0);
  assert.equal(snapshot.daily.at(-2)?.calls, 1);
  assert.equal(snapshot.hours[0], 0);
  assert.equal(snapshot.hours[23], 580);
  assert.deepEqual(snapshot.models.map(({ key, vendor }) => [key, vendor]), [["claude-sonnet", "anthropic"]]);
  assert.equal(snapshot.projects[0]?.key, "refined");
  assert.equal(snapshot.sessions[0]?.sessionId, "refined");
  assert.equal(snapshot.coverage.earliestAt, corrected.at);
  assert.equal(snapshot.coverage.latestAt, corrected.at);
});

test("snapshot cache tracks time, directory, coverage and ledger changes", () => {
  const store = new TokenStatsStore();
  store.ingestCalls([call("now", NOW), call("future", NOW + 20_000, { output: 500 })], NOW);
  const before = store.buildSnapshot(options);
  const hit = store.buildSnapshot({ ...options, now: NOW + 10_000 });
  assert.strictEqual(hit.totals, before.totals);
  assert.equal(hit.generatedAt, NOW + 10_000);
  assert.ok(Object.isFrozen(hit.totals));
  for (let offset = 1; offset <= 12; offset++) store.buildSnapshot({ ...options, utcOffsetMinutes: offset });
  assert.notStrictEqual(store.buildSnapshot(options).totals, before.totals);
  assert.equal(store.buildSnapshot({ ...options, now: NOW + 20_000 }).totals.output, 600);
  assert.equal(store.buildSnapshot(options).totals.output, 100);
  assert.notStrictEqual(store.buildSnapshot({ ...options, now: NOW + 60_000 }).totals, hit.totals);
  store.updateDirectory([agent({ title: "Updated" })]);
  assert.equal(store.buildSnapshot(options).sessions[0]?.title, "Updated");
  store.setCoverage({ backfill: { files: 7 } });
  assert.equal(store.buildSnapshot(options).coverage.backfill.files, 7);
  assert.equal(store.ingestCalls([call("now", NOW, { output: 300 })], NOW), true);
  assert.equal(store.buildSnapshot(options).totals.output, 300);
  assert.equal(store.hydrate(new TokenStatsStore().serializeEnvelope(), NOW), true);
  assert.equal(store.buildSnapshot(options).totals.output, 0);
});

test("IANA and fixed half-hour projections split UTC hours at the exact local boundary", () => {
  const store = new TokenStatsStore();
  const boundary = Date.parse("2026-12-06T18:30:00Z");
  store.ingestCalls([call("before", boundary - 1), call("after", boundary), call("future", NOW + 1)], NOW);
  for (const timeZone of ["Asia/Kolkata", "invalid-zone"]) {
    const snapshot = store.buildSnapshot({ ...options, timeZone, utcOffsetMinutes: 330 });
    assert.equal(snapshot.timeZone, timeZone === "invalid-zone" ? null : timeZone);
    assert.equal(snapshot.to, "2026-12-07");
    assert.equal(snapshot.daily.at(-1)?.calls, 1);
    assert.equal(snapshot.daily.at(-2)?.calls, 1);
    assert.equal(snapshot.hours[0], 380);
    assert.equal(snapshot.hours[23], 380);
    assert.equal(snapshot.allTime.calls, 2);
  }
  const ianaWins = store.buildSnapshot({ ...options, timeZone: "Asia/Kolkata", utcOffsetMinutes: 0 });
  assert.equal(ianaWins.hours[0], 380);
});

test("IANA projection joins the repeated autumn hour and omits the skipped spring hour", () => {
  const store = new TokenStatsStore();
  const fall = Date.parse("2026-11-01T23:00:00Z");
  const spring = Date.parse("2026-03-08T23:00:00Z");
  store.ingestCalls([
    call("spring-before", Date.parse("2026-03-08T06:59:59Z")),
    call("spring-after", Date.parse("2026-03-08T07:00:00Z")),
    call("fall-first", Date.parse("2026-11-01T05:30:00Z")),
    call("fall-second", Date.parse("2026-11-01T06:30:00Z")),
  ], spring);
  const springSnap = store.buildSnapshot({ ...options, now: spring, timeZone: "America/New_York" });
  assert.deepEqual(springSnap.hours.slice(1, 4), [380, 0, 380]);
  const fallSnap = store.buildSnapshot({ ...options, now: fall, timeZone: "America/New_York" });
  assert.equal(fallSnap.hours[1], 760);
  assert.equal(fallSnap.daily.at(-1)?.calls, 2);
});

test("90-day comparisons respect both midnight boundaries and archive older usage into allTime", () => {
  const store = new TokenStatsStore();
  const midnight = Date.parse("2026-12-07T00:00:00Z") - 330 * 60_000;
  const earliest = midnight - 179 * DAY;
  const from = midnight - 89 * DAY;
  const old = call("archived", earliest - 20 * DAY, { output: 400 });
  const records = [
    old,
    call("before-previous", earliest - 1),
    call("first-previous", earliest),
    call("last-previous", from - 1),
    call("first-current", from),
    call("today", midnight),
  ];
  store.ingestCalls(records, NOW);
  assert.equal(store.ingestCalls(records, NOW), false);
  assert.equal(store.serialize().calls.length, 1);
  assert.equal(store.serialize().hourlyRollups.reduce((n, bucket) => n + bucket.calls, 0), 4);
  assert.equal(store.serialize().archivedCalls.length, 1);
  const snapshot = store.buildSnapshot({ ...options, range: "90d", utcOffsetMinutes: 330 });
  assert.equal(snapshot.totals.calls, 2);
  assert.equal(snapshot.previous.calls, 2);
  assert.equal(snapshot.allTime.calls, 6);
  assert.equal(snapshot.daily[0]?.calls, 1);
  assert.equal(snapshot.daily.at(-1)?.calls, 1);
  assert.equal(snapshot.coverage.earliestAt, old.at);
  const evolved = { ...old, at: midnight, output: 800 };
  assert.equal(store.ingestCalls([evolved], NOW), true);
  const corrected = store.buildSnapshot({ ...options, range: "90d", utcOffsetMinutes: 330 });
  assert.equal(corrected.totals.calls, 3);
  assert.equal(corrected.allTime.calls, 6);
  assert.equal(corrected.allTime.output, 1_300);
  assert.equal(corrected.coverage.earliestAt, earliest - 1);
});

test("advancing the clock archives native usage and retires unmatched live samples", () => {
  const store = new TokenStatsStore();
  store.ingestCalls([call("one", NOW, { start: NOW - 1_000 })], NOW);
  store.recordLiveTiming({
    source: "antigravity", model: "gemini", at: NOW, decodeMs: 3_000, output: 300,
  }, NOW);
  store.buildSnapshot({ ...options, now: NOW + 8 * DAY, range: "30d" });
  assert.equal(store.serialize().hourlyRollups.length, 1);
  assert.equal(store.serialize().hourlyRollups[0]?.minutes.length, 1);
  assert.equal(store.ingestCalls([call("one", NOW)], NOW + 8 * DAY), false);
  const later = NOW + 190 * DAY;
  const snapshot = store.buildSnapshot({ ...options, now: later, range: "90d" });
  assert.equal(snapshot.totals.calls, 0);
  assert.equal(snapshot.previous.calls, 0);
  assert.equal(snapshot.allTime.calls, 1);
  assert.equal(snapshot.allTime.output, 100);
  assert.equal(snapshot.allTime.genMs, 1_000);
  assert.equal(snapshot.allTime.genOutput, 100);
  const serialized = store.serialize();
  assert.equal(serialized.calls.length, 0);
  assert.equal(serialized.hourlyRollups.length, 0);
  assert.equal(serialized.timings.length, 0);
  assert.equal(serialized.foldedKeys.length, 0);
  assert.equal(serialized.foldedDigests.length, 0);
  assert.equal(store.ingestCalls([call("one", NOW)], later), false);
});

test("live AGY accounts for speed before transcripts and only transcripts contribute usage", () => {
  const store = new TokenStatsStore();
  const live = {
    source: "antigravity", agentId: "antigravity-agent", model: "gemini-neon",
    at: NOW - 1_000, decodeMs: 2_000, output: 300,
  } as const;
  assert.equal(store.recordLiveTiming(live, NOW), true);
  assert.equal(store.recordLiveTiming(live, NOW), false);
  const before = store.buildSnapshot(options);
  assert.equal(before.totals.calls, 0);
  assert.equal(tokenTotal(before.totals), 0);
  assert.equal(before.totals.genOutput, 0);
  assert.equal(before.allTime.genOutput, 0);
  assert.deepEqual(before.speed, { p50: 150, p90: 150 });
  for (const rows of [before.sessions, before.models, before.sources, before.providers, before.projects]) {
    assert.deepEqual(rows, []);
  }
  assert.equal(before.records.biggest, null);
  assert.equal(before.records.fastest?.tps, 150);

  store.updateDirectory([agent({
    agentId: live.agentId, sessionId: "agy-session", provider: "antigravity",
    model: live.model, projectName: null,
  })]);
  store.ingestCalls([call("agy", NOW, {
    source: "antigravity", sessionId: "agy-session", model: live.model,
    start: NOW - 15_000, input: 600, output: 400,
  })], NOW);
  const snapshot = store.buildSnapshot(options);
  assert.equal(snapshot.totals.calls, 1);
  assert.equal(snapshot.totals.output, 400);
  assert.equal(snapshot.totals.input, 600);
  assert.equal(snapshot.totals.cacheRead, 50);
  assert.equal(snapshot.totals.genMs, 2_000);
  assert.equal(snapshot.allTime.genOutput, 300);
  assert.equal(snapshot.records.biggest?.output, 400);
  assert.equal(snapshot.sources[0]?.genOutput, 300);
  assert.equal(snapshot.providers[0]?.key, "antigravity");
  assert.equal(snapshot.projects[0]?.key, "demo");
  assert.equal(snapshot.projects[0]?.genMs, 2_000);
  assert.equal(snapshot.sessions.length, 1);
  assert.equal(snapshot.sessions[0]?.sessionId, "agy-session");
  assert.equal(snapshot.sessions[0]?.genMs, 2_000);
  assert.equal(snapshot.paseoShare, 1);

  assert.equal(store.recordLiveTiming({ ...live, at: NOW, output: 500 }, NOW), true);
  const capped = TokenStatsSnapshotSchema.parse(store.buildSnapshot(options));
  for (const row of [capped.totals, capped.allTime, capped.daily.at(-1)!, capped.sessions[0]!,
    capped.models[0]!, capped.sources[0]!, capped.providers[0]!, capped.projects[0]!]) {
    assert.equal(row.genOutput, row.output);
    assert.equal(row.genMs, 2_400);
  }
  assert.equal(capped.records.fastest?.tps, 250);
});

test("speed distribution excludes short and small calls while retaining their validated timings", () => {
  const store = new TokenStatsStore();
  store.ingestCalls([
    call("slower", NOW, { start: NOW - 2_000 }),
    call("faster", NOW, { start: NOW - 1_000, output: 300 }),
    call("short", NOW, { start: NOW - 500, output: 1_000 }),
    call("small", NOW, { start: NOW - 1_500, output: 99 }),
    call("invalid", NOW, { start: NOW - 20 * 60_000, output: 2_000 }),
  ], NOW);
  const snapshot = store.buildSnapshot(options);
  assert.deepEqual(snapshot.speed, { p50: 175, p90: 275 });
  assert.equal(snapshot.records.fastest?.tps, 300);
  assert.equal(snapshot.records.biggest?.output, 2_000);
  assert.deepEqual(snapshot.records.peakDay, { day: snapshot.to, total: tokenTotal(snapshot.totals) });
  assert.equal(snapshot.totals.genMs, 5_000);
  assert.equal(snapshot.totals.genOutput, 1_499);
});

test("live timings above 500 tok/s survive hydration and contribute generation without inflating transcript usage", () => {
  const store = new TokenStatsStore();
  const live = {
    source: "antigravity", sessionId: "agy", model: "gemini-fast", at: NOW - 8_000,
    output: 500, decodeMs: 1_000,
  } as const;
  const timings = [
    live,
    { ...live, at: NOW - 6_000, output: 501 },
    { ...live, at: NOW - 2_000, output: 3_031, decodeMs: 1_635 },
    { ...live, at: NOW - 1_000, output: 207, decodeMs: 317 },
  ];
  for (const timing of timings) {
    assert.equal(store.recordLiveTiming(timing, NOW), true);
    assert.equal(store.recordLiveTiming(timing, NOW), false);
  }
  for (const decodeMs of [99, 0, -1, NaN, Infinity]) {
    assert.equal(store.recordLiveTiming({ ...live, at: NOW, output: 100, decodeMs }, NOW), false);
  }
  for (const output of [0, -1, 1.5, NaN, Infinity]) {
    assert.equal(store.recordLiveTiming({ ...live, at: NOW, output }, NOW), false);
  }
  const before = store.buildSnapshot(options);
  assert.equal(before.totals.output, 0);
  assert.deepEqual(before.records.fastest, { tps: 1_853.8, model: live.model, at: NOW - 2_000, output: 3_031 });
  assert.equal(before.speed.p50, 501);
  assert.ok(Math.abs(before.speed.p90! - 1_583.24) < 1e-9);
  store.ingestCalls([call("agy-transcript", NOW, {
    source: "antigravity", sessionId: live.sessionId, output: 4_500,
  })], NOW);
  const reference = store.buildSnapshot(options);
  assert.deepEqual(reference.speed, before.speed);
  assert.deepEqual(reference.records.fastest, before.records.fastest);
  for (const row of [reference.totals, reference.allTime, reference.sessions[0]!]) {
    assert.equal(row.output, 4_500);
    assert.equal(row.genOutput, 4_239);
    assert.equal(row.genMs, 3_952);
  }

  const envelope = store.serializeEnvelope();
  const persisted = JSON.parse(brotliDecompressSync(Buffer.from(envelope.data, "base64")).toString("utf8"));
  persisted.timings.push({ ...persisted.timings[0], at: NOW, decodeMs: 99 });
  const restored = new TokenStatsStore();
  assert.equal(restored.hydrate({
    ...envelope, data: brotliCompressSync(JSON.stringify(persisted)).toString("base64"),
  }, NOW), true);
  assert.deepEqual(restored.serialize().timings, timings.map(timing => ({ ...timing, agentId: null })));
  assert.deepEqual(restored.buildSnapshot(options), reference);
});

test("hot and folded history retain fast samples, weights and fastest records across reloads", () => {
  const store = new TokenStatsStore();
  const at = NOW - 2 * DAY;
  const calls = [
    ...[400, 8_000, 8_000, 12_000].map((output, i) =>
      call(`folded-${i}`, at + i * 1_000, { start: at + (i - 1) * 1_000, output })),
    call("hot", NOW, { start: NOW - 1_000, output: 800 }),
    call("zero-time", NOW, { start: NOW, output: 9_000 }),
    call("backwards", NOW, { start: NOW + 1, output: 10_000 }),
  ];
  store.ingestCalls(calls, NOW);
  const reference = TokenStatsSnapshotSchema.parse(store.buildSnapshot(options));
  assert.equal(reference.totals.calls, 7);
  assert.equal(reference.totals.output, 48_200);
  assert.equal(reference.totals.genOutput, 29_200);
  assert.equal(reference.totals.genMs, 5_000);
  assert.deepEqual(reference.records.fastest, {
    tps: 12_000, output: 12_000, model: "gpt-6.2-sol", at: at + 3_000,
  });
  assert.deepEqual(reference.speed, { p50: 8_000, p90: 10_400 });

  const restored = new TokenStatsStore();
  assert.equal(restored.hydrate(store.serializeEnvelope(), NOW), true);
  const [rollup] = restored.serialize().hourlyRollups;
  assert.deepEqual(rollup?.speedSamples, [[400, 1], [8_000, 2], [12_000, 1]]);
  assert.deepEqual(rollup?.fastest, { tps: 12_000, output: 12_000, at: at + 3_000 });
  assert.deepEqual(rollup?.minutes[0]?.fastest, rollup?.fastest);
  assert.equal(restored.ingestCalls(calls, NOW), false);
  assert.deepEqual(restored.buildSnapshot(options), reference);

  const envelope = restored.serializeEnvelope();
  const persisted = JSON.parse(brotliDecompressSync(Buffer.from(envelope.data, "base64")).toString("utf8"));
  const summary = persisted.hourlyRollups[0][2];
  for (const [index, invalid] of [[12, [-1, 12_000, 3_000]], [13, [[-1, 1]]], [13, [[12_000, 0]]]] as const) {
    const original = summary[index];
    summary[index] = invalid;
    assert.equal(new TokenStatsStore().hydrate({
      ...envelope, data: brotliCompressSync(JSON.stringify(persisted)).toString("base64"),
    }, NOW), false);
    summary[index] = original;
  }
});

test("directory updates join parent sessions and expose exact provider, project and Paseo shares", () => {
  const store = new TokenStatsStore();
  store.ingestCalls([
    call("parent", NOW - 1),
    call("child", NOW, { sessionId: "child", parentSessionId: "session" }),
    call("other", NOW, { source: "pi", sessionId: "other", cwd: null, model: null }),
  ], NOW);
  assert.equal(store.buildSnapshot(options).paseoShare, 0);
  store.updateDirectory([agent({ provider: "paseo-codex", title: "Parent title" })]);
  const snapshot = store.buildSnapshot(options);
  const parent = snapshot.sessions.find(({ sessionId }) => sessionId === "session");
  assert.equal(parent?.calls, 2);
  assert.equal(parent?.subagentCalls, 1);
  assert.equal(parent?.project, "Demo Project");
  assert.equal(parent?.agentId, "paseo-agent");
  assert.equal(parent?.title, "Parent title");
  assert.equal(parent?.firstAt, NOW - 1);
  assert.equal(parent?.lastAt, NOW);
  assert.equal(snapshot.sessions.length, 2);
  assert.deepEqual(snapshot.providers.map((row) => [row.key, row.calls, row.sessions]), [
    ["paseo-codex", 2, 1],
    [TOKEN_UNMATCHED, 1, 1],
  ]);
  assert.equal(snapshot.projects[1]?.label, "未关联项目");
  assert.equal(snapshot.paseoShare, 2 / 3);
});

test("top lists conserve counts in Other and keep the unmatched provider visible", () => {
  const store = new TokenStatsStore();
  const calls = Array.from({ length: 27 }, (_, index) => call(`call-${index}`, NOW, {
    sessionId: `s-${index}`, model: `model-${index}`, cwd: `/project/p-${index}`,
    output: 100 + index,
  }));
  store.ingestCalls(calls, NOW);
  store.ingestCalls([call("same-session", NOW, { ...calls[0], key: "same-session", model: "model-extra" })], NOW);
  store.updateDirectory(calls.slice(0, 26).map(({ sessionId }, index) => agent({
    agentId: `a-${index}`, sessionId, provider: `provider-${index}`, projectName: `project-${index}`,
  })));
  const snapshot = store.buildSnapshot(options);
  assert.equal(snapshot.models.length, 25);
  assert.equal(snapshot.projects.length, 25);
  assert.equal(snapshot.providers.length, 26);
  assert.equal(snapshot.providers.at(-1)?.key, TOKEN_UNMATCHED);
  assert.equal(snapshot.sessions.length, 20);
  assert.equal(snapshot.sessions[0]?.sessionId, "s-0");
  for (const rows of [snapshot.models, snapshot.projects, snapshot.providers]) {
    assert.ok(rows.some((row) => row.key === TOKEN_OTHER));
    assert.equal(rows.reduce((total, row) => total + tokenTotal(row), 0), tokenTotal(snapshot.totals));
  }
  const otherModels = snapshot.models.find((row) => row.key === TOKEN_OTHER);
  assert.equal(otherModels?.calls, 4);
  assert.equal(otherModels?.sessions, 3);
});

test("archived replay receipts are bounded and their eviction preserves allTime", () => {
  const store = new TokenStatsStore();
  const at = NOW - 200 * DAY;
  const calls = Array.from({ length: 33_000 }, (_, index) => call(String(index), at));
  store.ingestCalls(calls, NOW);
  assert.equal(store.serialize().calls.length, 0);
  assert.equal(store.serialize().archivedCalls.length, 32_768);
  assert.equal(store.ingestCalls(calls.slice(-1), NOW), false);
  assert.equal(store.buildSnapshot(options).allTime.calls, 33_000);
});

test("24-hour hot window remains correctable past 120,000 calls", () => {
  const store = new TokenStatsStore();
  const oldest = call("oldest", NOW - DAY, { output: 200 });
  store.ingestCalls([
    oldest,
    ...Array.from({ length: 120_000 }, (_, index) => call(String(index), NOW)),
  ], NOW);
  const snapshot = store.buildSnapshot(options);
  assert.equal(snapshot.totals.calls, 120_001);
  assert.equal(snapshot.allTime.calls, 120_001);
  assert.equal(snapshot.allTime.output, snapshot.totals.output);
  assert.equal(snapshot.coverage.earliestAt, oldest.at);
  assert.equal(store.serialize().calls.length, 120_001);
  assert.equal(store.ingestCalls([{ ...oldest, output: 350 }], NOW), true);
  assert.equal(store.buildSnapshot(options).totals.output, snapshot.totals.output + 150);
});

test("hydration compacts warm calls, preserves snapshots across time zones and ranges, and rejects unknown ledger versions", () => {
  const nyFall = Date.parse("2026-11-01T06:00:00Z");
  const lordHoweSpring = Date.parse("2026-10-03T15:30:00Z");
  const fixedMidnight = Date.parse("2026-11-20T18:23:00Z");
  const calls = [
    ...Array.from({ length: 27 }, (_, i) => call(`rank-${i}`, NOW - (i % 14) * DAY - i * 60_000, {
      source: i % 3 === 0 ? "pi" : "codex",
      sessionId: `child-${i}`, parentSessionId: `parent-${i}`, model: `model-${i}`,
      cwd: `/workspace/project-${i}`, output: 500 + i,
    })),
    ...[nyFall, lordHoweSpring, fixedMidnight].flatMap((boundary, i) => [
      call(`before-${i}`, boundary - 1, { output: 450, start: boundary - 1_001 }),
      call(`after-${i}`, boundary, { output: 450, start: boundary - 1_000 }),
      call(`short-${i}`, boundary + 250, { output: 2_000, start: boundary - 250 }),
      call(`small-${i}`, boundary + 500, { output: 99, start: boundary - 1_000 }),
    ]),
    call("comparison", NOW - 140 * DAY),
  ];
  const reference = new TokenStatsStore();
  reference.ingestCalls(calls, NOW);
  reference.recordLiveTiming({ source: "antigravity", model: "gemini", at: fixedMidnight, decodeMs: 1_200, output: 160 }, NOW);
  const cursor = { files: [{ offset: 123 }] };
  const envelope = reference.serializeEnvelope(cursor);
  assert.equal(new TokenStatsStore().hydrate({ ...envelope, version: 99 }, NOW), false);
  assert.equal(new TokenStatsStore().hydrate(reference.serialize(cursor), NOW), false);

  const compact = new TokenStatsStore();
  assert.equal(compact.hydrate(envelope, NOW), true);
  const compacted = compact.serialize();
  assert.equal(compacted.version, 2);
  assert.deepEqual(compacted.ingesterState, cursor);
  assert.equal(compacted.calls.length, 2);
  assert.equal(compacted.foldedKeys.length, calls.length - 2);
  assert.equal(compact.ingestCalls(calls, NOW), false);
  const reloaded = new TokenStatsStore();
  assert.equal(reloaded.hydrate(compact.serializeEnvelope(), NOW), true);
  assert.equal(reloaded.ingestCalls(calls, NOW), false);
  const directory = Array.from({ length: 26 }, (_, i) => agent({
    agentId: `agent-${i}`, sessionId: `parent-${i}`, provider: `provider-${i}`,
    projectName: `joined-project-${i}`,
  }));
  for (const store of [reference, compact, reloaded]) store.updateDirectory(directory);
  for (const range of ["7d", "30d", "90d"] as const) {
    for (const zone of [
      { timeZone: "America/New_York" }, { timeZone: "Australia/Lord_Howe" },
      { timeZone: "Asia/Kathmandu" }, { utcOffsetMinutes: 337 },
    ]) {
      const opts = { ...options, range, ...zone };
      const expected = reference.buildSnapshot(opts);
      assert.deepEqual(compact.buildSnapshot(opts), expected);
      assert.deepEqual(reloaded.buildSnapshot(opts), expected);
    }
  }
  const snapshot = compact.buildSnapshot({ ...options, range: "90d" });
  assert.equal(snapshot.sessions.length, 20);
  assert.equal(snapshot.previous.calls, 1);
  assert.equal(snapshot.records.fastest?.tps, 450);
  assert.equal(snapshot.records.biggest?.output, 2_000);
  assert.ok(snapshot.models.some((row) => row.key === TOKEN_OTHER));
});

test("hydration folds aged calls beyond 24 hours while keeping the newest 24 hours correctable", () => {
  const calls = [call("folded", NOW - DAY - 1), call("hot", NOW - DAY)];
  const cursor = { offset: 123 };
  const initial = new TokenStatsStore();
  initial.ingestCalls(calls, NOW - DAY);
  const envelope = initial.serializeEnvelope(cursor);
  const store = new TokenStatsStore();
  assert.equal(store.hydrate(envelope, NOW), true);
  const compacted = store.serialize();
  assert.deepEqual(compacted.calls.map(({ key }) => key), ["hot"]);
  assert.deepEqual(compacted.foldedKeys, ["folded"]);
  assert.deepEqual(compacted.ingesterState, cursor);
  assert.equal(store.ingestCalls([{ ...calls[1]!, output: 200 }], NOW), true);
  assert.equal(TokenStatsSnapshotSchema.parse(store.buildSnapshot(options)).allTime.output, 300);
});

test("100,000 calls across 90 days compact below 5 MB with weighted speed samples", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "token-stats-compression-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const now = Date.now();
  const calls = Array.from({ length: 100_000 }, (_, i) => {
    const day = i % 90;
    const at = now - day * DAY - 1_800_000 + i % 1_000;
    return call(`codex-call-${day}-thread-${i}`, at, {
      sessionId: `thread-${day}`, start: at - 1_000,
      output: 100 + Math.floor(i / 90) % 101,
    });
  });
  const cursor = { files: [{ offset: 2_200_000_000 }] };
  const store = new TokenStatsStore();
  store.ingestCalls(calls, now);
  const file = join(root, "ledger.json");
  const rawBytes = Buffer.byteLength(JSON.stringify(calls));
  await store.saveToFile(file, cursor);
  const compressedBytes = (await stat(file)).size;
  t.diagnostic(`ledger bytes ${rawBytes} → ${compressedBytes} (${(rawBytes / compressedBytes).toFixed(2)}x smaller)`);
  assert.ok(compressedBytes < 5_000_000 && compressedBytes < rawBytes / 6);
  assert.equal(JSON.parse(await readFile(file, "utf8")).version, 2);
  const reloaded = new TokenStatsStore();
  assert.deepEqual(await reloaded.loadFromFile(file), cursor);
  const serialized = reloaded.serialize();
  assert.equal(serialized.version, 2);
  assert.ok(serialized.calls.length < 2_000);
  assert.ok(serialized.hourlyRollups.every((bucket) => bucket.speedSamples.length <= 16));
  for (const range of ["7d", "30d", "90d"] as const) {
    const opts = { ...options, now, range };
    const from = Date.parse(store.buildSnapshot(opts).from);
    const rates = calls.filter(({ at }) => at >= from).map(({ output }) => output).sort((a, b) => a - b);
    const percentile = (fraction: number) => {
      const at = (rates.length - 1) * fraction;
      const lower = rates[Math.floor(at)]!;
      return lower + (rates[Math.ceil(at)]! - lower) * (at % 1);
    };
    const expectedSpeed = { p50: percentile(0.5), p90: percentile(0.9) };
    const expected = store.buildSnapshot(opts);
    assert.deepEqual(reloaded.buildSnapshot(opts), expected);
    for (const quantile of ["p50", "p90"] as const) {
      assert.ok(Math.abs(expected.speed[quantile]! - expectedSpeed[quantile]!) < 2,
        `${range} ${quantile} expected ${expectedSpeed[quantile]}, got ${expected.speed[quantile]}`);
    }
  }
});

test("persistence round-trips tokens, timings, roots and the ingester cursor in save order", async () => {
  const root = await mkdtemp(join(tmpdir(), "token-stats-store-"));
  const dir = join(root, "private");
  const file = join(dir, "ledger.json");
  try {
    const store = new TokenStatsStore();
    const restored = new TokenStatsStore();
    assert.equal(await restored.loadFromFile(file), undefined);
    store.ingestCalls([call("one", NOW), call("old", NOW - 190 * DAY)], NOW);
    store.recordLiveTiming({
      source: "antigravity", at: NOW, model: "gemini", output: 250, decodeMs: 2_000,
    }, NOW);
    store.setCoverage({
      backfill: { files: 2, bytes: 480 },
      roots: [{ source: "codex", path: "/archive/codex", archived: true, files: 2, error: null }],
    });
    const first = store.saveToFile(file, { offset: 480 });
    store.ingestCalls([call("late", NOW)], NOW);
    store.setCoverage({ backfill: { filesDone: 2, bytesDone: 480, status: "complete" } });
    await Promise.all([first, store.saveToFile(file)]);
    assert.equal((await stat(dir)).mode & 0o777, 0o700);
    assert.equal((await stat(file)).mode & 0o777, 0o600);
    assert.deepEqual(await readdir(dir), ["ledger.json"]);
    assert.deepEqual(await restored.loadFromFile(file), { offset: 480 });
    const snapshot = store.buildSnapshot(options);
    assert.deepEqual(restored.buildSnapshot(options), snapshot);
    assert.equal(restored.ingestCalls([call("one", NOW), call("old", NOW - 190 * DAY)], NOW), false);
    assert.equal(restored.hydrate({ ...store.serializeEnvelope(), data: "not-valid-brotli" }), false);
    await writeFile(file, "{broken");
    await assert.rejects(restored.loadFromFile(file), SyntaxError);
    assert.deepEqual(restored.buildSnapshot(options), snapshot);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("previousSessions and multi-hop subagents resolve to the root Paseo agent", () => {
  const store = new TokenStatsStore();
  store.ingestCalls([
    call("curr", NOW - 1_000, { source: "antigravity", sessionId: "agy-curr", input: 500, output: 100 }),
    call("prev-agy", NOW - 2_000, { source: "antigravity", sessionId: "agy-prev", input: 1_000, output: 200 }),
    call("prev-codex", NOW - 3_000, { source: "codex", sessionId: "codex-prev", input: 700, output: 150 }),
    call("child", NOW - 1_500, {
      source: "antigravity", sessionId: "agy-child", parentSessionId: "agy-prev", input: 300, output: 50,
    }),
    call("grandchild", NOW - 1_200, {
      source: "antigravity", sessionId: "agy-grandchild", parentSessionId: "agy-child", input: 200, output: 50,
    }),
  ], NOW);
  store.updateDirectory([
    agent({
      agentId: "agent-switched",
      provider: "antigravity",
      sessionId: "agy-curr",
      title: "Switched Paseo Session",
      projectName: "opyc",
      previousSessions: [
        { provider: "antigravity", sessionId: "agy-prev", model: "gemini-4-neon" },
        { provider: "codex", sessionId: "codex-prev", model: "gpt-6.2-sol" },
      ],
    }),
  ]);
  const snapshot = store.buildSnapshot(options);
  assert.equal(snapshot.paseoShare, 1);
  assert.equal(snapshot.providers.some((p) => p.key === TOKEN_UNMATCHED), false);
  assert.equal(snapshot.providers.find((p) => p.key === "antigravity")?.sessions, 2);
  assert.equal(snapshot.providers.find((p) => p.key === "codex")?.sessions, 1);
  assert.equal(snapshot.projects.length, 1);
  assert.equal(snapshot.projects[0]?.label, "opyc");
  assert.ok(snapshot.sessions.every((s) => s.agentId === "agent-switched" && s.title === "Switched Paseo Session"));
});

test("external parentLinks repair both folded and hot legacy /swarm calls, conserve totals, and survive cycles", () => {
  const store = new TokenStatsStore();
  // Folded call (>24h ago) + hot call (<24h ago) both ingested WITHOUT parentSessionId (pre-fix bug state)
  const foldedAt = NOW - 2 * DAY;
  const hotAt = NOW - 60_000;
  store.ingestCalls([
    call("coord-folded", foldedAt, { source: "antigravity", sessionId: "coord", cwd: null, input: 1_000, output: 200 }),
    call("worker-folded", foldedAt + 500, { source: "antigravity", sessionId: "worker-1", cwd: null, input: 2_000, output: 300 }),
    call("worker-hot", hotAt, { source: "antigravity", sessionId: "worker-2", cwd: null, input: 3_000, output: 400 }),
    call("helper-hot", hotAt + 100, { source: "antigravity", sessionId: "helper-1", cwd: null, input: 500, output: 100 }),
  ], NOW);

  // Reload from serialized envelope to ensure folded calls live in hourlyRollups and foldedKeys.
  const reloaded = new TokenStatsStore();
  assert.equal(reloaded.hydrate(store.serializeEnvelope(), NOW), true);
  reloaded.updateDirectory([
    agent({
      agentId: "paseo-coord",
      provider: "antigravity",
      sessionId: "coord",
      title: "Swarm Coordinator",
      projectName: "paseo-plus",
    }),
  ]);

  const before = reloaded.buildSnapshot(options);
  assert.equal(before.sessions.find((s) => s.sessionId === "coord")?.subagentCalls, 0);
  assert.ok(before.providers.some((p) => p.key === TOKEN_UNMATCHED));
  assert.ok(before.paseoShare! < 0.5);

  // Applying external parent links (including multi-hop helper-1 -> worker-2 -> coord) repairs everything.
  assert.equal(reloaded.updateParentLinks([
    { source: "antigravity", sessionId: "worker-1", parentSessionId: "coord" },
    { source: "antigravity", sessionId: "worker-2", parentSessionId: "coord" },
    { source: "antigravity", sessionId: "helper-1", parentSessionId: "worker-2" },
  ]), true);
  assert.equal(reloaded.updateParentLinks([
    { source: "antigravity", sessionId: "worker-1", parentSessionId: "coord" },
    { source: "antigravity", sessionId: "worker-2", parentSessionId: "coord" },
    { source: "antigravity", sessionId: "helper-1", parentSessionId: "worker-2" },
  ]), false, "identical parent links must not invalidate snapshot cache");

  const after = reloaded.buildSnapshot(options);
  assert.deepEqual(after.totals, before.totals, "totals must be strictly conserved");
  assert.deepEqual(after.allTime, before.allTime, "allTime must be strictly conserved");
  assert.equal(after.paseoShare, 1);
  assert.equal(after.providers.some((p) => p.key === TOKEN_UNMATCHED), false);
  assert.equal(after.projects.length, 1);
  assert.equal(after.projects[0]?.label, "paseo-plus");
  assert.equal(after.sessions.length, 1);
  assert.equal(after.sessions[0]?.sessionId, "coord");
  assert.equal(after.sessions[0]?.calls, 4);
  assert.equal(after.sessions[0]?.subagentCalls, 3);
  assert.equal(after.sessions[0]?.title, "Swarm Coordinator");

  // Cyclic external links must never hang and must still conserve totals.
  reloaded.updateParentLinks([
    { source: "antigravity", sessionId: "worker-1", parentSessionId: "worker-2" },
    { source: "antigravity", sessionId: "worker-2", parentSessionId: "worker-1" },
  ]);
  const cyclic = reloaded.buildSnapshot(options);
  assert.deepEqual(cyclic.totals, before.totals);
});

test("folded digest index prevents double-counting after foldedKeys eviction and survives round-trip", () => {
  const store = new TokenStatsStore({ maxFoldedKeys: 4, maxFoldedDigests: 100 });
  const batch = Array.from({ length: 24 }, (_, i) =>
    call(`folded-key-${i}`, NOW - (3 + (i % 6)) * DAY - i * 1_000, {
      sessionId: `s-${i % 3}`,
      output: 120 + i,
    }),
  );
  assert.equal(store.ingestCalls(batch, NOW), true);
  const serialized = store.serialize();
  assert.equal(serialized.foldedKeys.length, 4);
  assert.ok(serialized.foldedDigests.length > 0);
  const expected = store.buildSnapshot({ ...options, range: "30d" });
  assert.equal(expected.totals.calls, 24);

  // Re-ingesting evicted keys in-memory must never double-count.
  assert.equal(store.ingestCalls(batch, NOW), false);
  assert.equal(store.buildSnapshot({ ...options, range: "30d" }).totals.calls, 24);

  // Re-ingesting evicted keys after serialize/hydrate must also never double-count.
  const restored = new TokenStatsStore({ maxFoldedKeys: 4, maxFoldedDigests: 100 });
  assert.equal(restored.hydrate(store.serializeEnvelope(), NOW), true);
  assert.equal(restored.ingestCalls(batch, NOW), false);
  assert.deepEqual(restored.buildSnapshot({ ...options, range: "30d" }), expected);
});

test("prior-schema rebuild preserves fast and ordinary timings but discards expired and invalid entries", async () => {
  const root = await mkdtemp(join(tmpdir(), "token-stats-schema-migrate-"));
  const file = join(root, "token-stats.json");
  try {
    const validTiming = {
      source: "antigravity",
      sessionId: "agy-1",
      agentId: "agent-1",
      model: "gemini-4-neon",
      at: NOW - 10_000,
      decodeMs: 2_000,
      output: 300,
    };
    const fastTiming = {
      source: "antigravity",
      sessionId: null,
      agentId: "agent-1",
      model: "gemini-4-neon",
      at: NOW - 5_000,
      decodeMs: 1_635,
      output: 3_031,
    };
    const expiredTiming = {
      source: "antigravity",
      sessionId: "old",
      agentId: null,
      model: "gemini-4-neon",
      at: NOW - 200 * DAY,
      decodeMs: 2_000,
      output: 200,
    };
    const priorPayload = {
      version: 1,
      dimensions: [{ source: "codex", sessionId: "s", parentSessionId: null, model: "gpt", project: "p", subagent: false }],
      calls: [["corrupt-call", NOW - 1_000, 0, 1, 999, 0, 0, 500, 0, 0, 0]],
      hourlyRollups: [],
      foldedKeys: [],
      timings: [
        validTiming, fastTiming, expiredTiming,
        { ...fastTiming, at: NOW - 3_000, decodeMs: 99 },
        { ...fastTiming, at: NOW - 2_000, decodeMs: 0 },
        { ...fastTiming, at: NOW - 1_000, output: -1 },
      ],
      archivedCalls: [],
      archive: { counts: { calls: 0, input: 0, cacheWrite: 0, cacheRead: 0, output: 0, reasoning: 0, genMs: 0, genOutput: 0 }, earliestAt: null, latestAt: null },
      coverage: { earliestAt: null, latestAt: null, backfill: { status: "complete", files: 1, filesDone: 1, bytes: 100, bytesDone: 100 }, roots: [] },
      ingesterState: { version: 1, files: [{ offset: 100 }], claudeCalls: [] },
    };
    const priorEnvelope = {
      version: 1,
      encoding: "br+base64",
      data: brotliCompressSync(JSON.stringify(priorPayload)).toString("base64"),
    };
    await writeFile(file, JSON.stringify(priorEnvelope));

    // Strict hydrate rejects schema version 1 directly.
    assert.equal(new TokenStatsStore().hydrate(priorEnvelope, NOW), false);

    const store = new TokenStatsStore();
    const cursor = await store.loadFromFile(file, NOW);
    assert.equal(cursor, undefined);
    assert.equal(store.consumePendingRebuild(), true);
    assert.equal(store.consumePendingRebuild(), false);
    const snap = store.buildSnapshot(options);
    assert.equal(snap.totals.calls, 0);
    assert.deepEqual(snap.records.fastest, {
      tps: 1_853.8, output: fastTiming.output, at: fastTiming.at, model: fastTiming.model,
    });
    assert.equal(snap.speed.p50, 1_001.9);
    assert.ok(Math.abs(snap.speed.p90! - 1_683.42) < 1e-9);
    assert.deepEqual(store.serialize().timings, [validTiming, fastTiming]);
    const restored = new TokenStatsStore();
    assert.equal(restored.hydrate(store.serializeEnvelope(), NOW), true);
    assert.deepEqual(restored.buildSnapshot(options), snap);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("legacy v2 minute summaries collapse into four quarters with speed attribution at local midnight", () => {
  const hour = Date.parse("2026-11-30T18:00:00Z");
  const calls = Array.from({ length: 60 }, (_, minute) => {
    const at = hour + minute * 60_000;
    return call(`legacy-minute-${minute}`, at, { start: at - 1_000, output: 100 + minute });
  });
  const store = new TokenStatsStore();
  store.ingestCalls(calls, NOW);
  const envelope = store.serializeEnvelope();
  const legacy = JSON.parse(brotliDecompressSync(Buffer.from(envelope.data, "base64")).toString());
  const [dimension, epoch, summary] = legacy.hourlyRollups[0];
  legacy.hourlyRollups[0] = [dimension, epoch, summary, calls.map(({ at, output }) => {
    const offset = at - epoch;
    return [1, 200, 30, 50, output, 20, 1_000, output, offset, offset, output, offset,
      [output, output, offset], [[output, 1]]];
  })];
  const loaded = new TokenStatsStore();
  assert.ok(loaded.hydrate({
    ...envelope,
    data: brotliCompressSync(JSON.stringify(legacy)).toString("base64"),
  }, NOW));
  const [bucket] = loaded.serialize().hourlyRollups;
  assert.equal(bucket?.minutes.length, 4);
  assert.ok(bucket?.minutes.every((slice) => slice.calls === 15 && slice.speedSamples.length === 0));
  for (const [timeZone, count, median] of [
    ["Asia/Kathmandu", 45, 128.5],
    ["Asia/Kolkata", 30, 130],
  ] as const) {
    const opts = { ...options, timeZone };
    const snapshot = loaded.buildSnapshot(opts);
    assert.equal(snapshot.totals.calls, count);
    assert.equal(snapshot.previous.calls, 60 - count);
    assert.equal(snapshot.allTime.calls, 60);
    assert.equal(snapshot.sessions[0]?.calls, count);
    assert.equal(snapshot.models[0]?.calls, count);
    assert.equal(snapshot.speed.p50, median);
    assert.equal(snapshot.records.fastest?.tps, 159);
    const restored = new TokenStatsStore();
    assert.ok(restored.hydrate(loaded.serializeEnvelope(), NOW));
    assert.deepEqual(restored.buildSnapshot(opts), snapshot);
  }
});

test("expired folded keys and digests leave the active indexes and replay uses bounded retired digests", () => {
  const at = Math.floor(NOW / DAY) * DAY - 181 * DAY;
  const store = new TokenStatsStore({ maxFoldedKeys: 1 });
  const expired = [call("expired-digest", at), call("expired-key", at + 1)];
  store.ingestCalls(expired, NOW);
  assert.equal(store.serialize().foldedKeys.length, 1);
  assert.equal(store.serialize().foldedDigests.length, 1);
  const later = NOW + DAY;
  assert.equal(store.buildSnapshot({ ...options, now: later }).allTime.calls, 2);
  assert.deepEqual(store.serialize().foldedKeys, []);
  assert.deepEqual(store.serialize().foldedDigests, []);
  const restored = new TokenStatsStore();
  assert.ok(restored.hydrate(store.serializeEnvelope(), later));
  assert.equal(restored.ingestCalls(expired, later), false);
  assert.equal(restored.buildSnapshot({ ...options, now: later }).allTime.calls, 2);
});

test("cold hourlyRollups collapse into quarter slices while preserving exact sub-hour splits across time zones", () => {
  const singleQuarterHour = Date.parse("2026-12-03T18:00:00.000Z");
  const splitHour = Date.parse("2026-12-05T14:00:00.000Z");
  const store = new TokenStatsStore();
  store.ingestCalls([
    call("sq-1", singleQuarterHour + 2 * 60_000, { input: 100, cacheWrite: 10, cacheRead: 20, output: 150, reasoning: 30, start: singleQuarterHour + 2 * 60_000 - 1_000 }),
    call("sq-2", singleQuarterHour + 10 * 60_000, { input: 250, cacheWrite: 15, cacheRead: 40, output: 200, reasoning: 50, start: singleQuarterHour + 10 * 60_000 - 1_000 }),
    call("split-1", splitHour + 20 * 60_000, { output: 110 }),
    call("split-2", splitHour + 40 * 60_000, { output: 140 }),
  ], NOW);

  const envelope = store.serializeEnvelope();
  const restored = new TokenStatsStore();
  assert.equal(restored.hydrate(envelope, NOW), true);
  const restoredSingle = restored.serialize().hourlyRollups.find((b) => b.utcHourEpoch === singleQuarterHour);
  const restoredSplit = restored.serialize().hourlyRollups.find((b) => b.utcHourEpoch === splitHour);
  assert.equal(restoredSingle?.minutes.length, 1);
  assert.equal(restoredSingle?.calls, 2);
  assert.equal(restoredSingle?.output, 350);
  assert.equal(restoredSplit?.minutes.length, 2);
  for (const tz of ["UTC", "Asia/Shanghai", "America/New_York", "Asia/Kolkata", "Asia/Kathmandu"]) {
    assert.deepEqual(
      restored.buildSnapshot({ ...options, timeZone: tz }),
      store.buildSnapshot({ ...options, timeZone: tz }),
    );
  }
  const kolkata = restored.buildSnapshot({ ...options, timeZone: "Asia/Kolkata" });
  assert.equal(kolkata.hours[19], 200 + 30 + 50 + 110);
  assert.equal(kolkata.hours[20], 200 + 30 + 50 + 140);
});

test("prune removes expired foldedKeys and foldedDigestsByDay entries while preserving in-window and retired dedup", () => {
  const store = new TokenStatsStore({ maxFoldedKeys: 4, maxFoldedDigests: 100 });
  const olderBatch = Array.from({ length: 12 }, (_, i) =>
    call(`old-k-${i}`, NOW - 10 * DAY + i * 1_000, { sessionId: "s-old", output: 110 + i }),
  );
  const newerBatch = Array.from({ length: 12 }, (_, i) =>
    call(`new-k-${i}`, NOW - 2 * DAY + i * 1_000, { sessionId: "s-new", output: 210 + i }),
  );
  assert.equal(store.ingestCalls([...olderBatch, ...newerBatch], NOW), true);
  assert.equal(store.serialize().foldedKeys.length, 4);
  assert.ok(store.serialize().foldedDigests.length >= 2);
  assert.equal(store.ingestCalls([...olderBatch, ...newerBatch], NOW), false);

  // At NOW + 175d, olderBatch (185d old) is past the 181d retention cutoff while newerBatch (177d old) is still retained.
  const midFuture = NOW + 175 * DAY;
  const midCutoff = (Math.floor(midFuture / DAY) - 181) * DAY;
  assert.equal(store.ingestCalls([], midFuture), true);
  const midState = store.serialize();
  assert.ok(midState.foldedDigests.every(([day]) => day >= midCutoff));
  assert.equal(midState.foldedDigests.some(([day]) => day < midCutoff), false);
  assert.equal(store.ingestCalls(newerBatch, midFuture), false);
  assert.equal(store.ingestCalls(olderBatch, midFuture), false);
  assert.equal(store.buildSnapshot({ ...options, now: midFuture, range: "90d" }).allTime.calls, 24);

  // At NOW + 200d, all active folded keys and digests are expired and pruned, while retired dedup and allTime remain exact.
  const farFuture = NOW + 200 * DAY;
  assert.equal(store.ingestCalls([], farFuture), true);
  const farState = store.serialize();
  assert.equal(farState.foldedKeys.length, 0);
  assert.equal(farState.foldedDigests.length, 0);
  assert.equal(farState.hourlyRollups.length, 0);
  assert.equal(store.ingestCalls([...olderBatch, ...newerBatch], farFuture), false);
  assert.equal(store.buildSnapshot({ ...options, now: farFuture, range: "90d" }).allTime.calls, 24);
});

test("backward-compatible load prunes expired foldedKeys and foldedDigests from existing v2 files", () => {
  const oldHour = Date.parse("2026-11-26T10:00:00.000Z");
  const expiredDay = (Math.floor(NOW / DAY) - 200) * DAY;
  const activeDay = (Math.floor(NOW / DAY) - 10) * DAY;

  const base = new TokenStatsStore({ maxFoldedKeys: 2, maxFoldedDigests: 100 });
  base.ingestCalls([
    call("active-1", activeDay + 1_000, { output: 120 }),
    call("active-2", activeDay + 2_000, { output: 130 }),
    call("active-3", activeDay + 3_000, { output: 140 }),
    call("old-1", oldHour + 10 * 60_000, { output: 150, start: oldHour + 10 * 60_000 - 1_000 }),
    call("old-2", oldHour + 40 * 60_000, { output: 250, start: oldHour + 40 * 60_000 - 1_000 }),
  ], NOW);

  const envelope = base.serializeEnvelope();
  const payload = JSON.parse(brotliDecompressSync(Buffer.from(envelope.data, "base64")).toString("utf8")) as {
    hourlyRollups: unknown[][];
    foldedKeys: string[];
    foldedKeyDays: number[];
    foldedDigests: Array<[number, string]>;
  };
  payload.foldedKeys.unshift("expired-folded-key");
  payload.foldedKeyDays.unshift(Math.floor(expiredDay / DAY));
  const expiredBuf = Buffer.allocUnsafe(8);
  expiredBuf.writeBigUInt64LE(0xdeadbeefcafebaben, 0);
  payload.foldedDigests.unshift([expiredDay, expiredBuf.toString("base64")]);

  const legacyEnvelope = {
    ...envelope,
    data: brotliCompressSync(JSON.stringify(payload)).toString("base64"),
  };

  const loaded = new TokenStatsStore({ maxFoldedKeys: 2, maxFoldedDigests: 100 });
  assert.equal(loaded.hydrate(legacyEnvelope, NOW), true);
  const state = loaded.serialize();
  assert.equal(state.foldedKeys.includes("expired-folded-key"), false);
  assert.equal(state.foldedDigests.some(([day]) => day === expiredDay), false);
  assert.ok(state.foldedDigests.some(([day]) => day === activeDay));
  assert.equal(loaded.ingestCalls([call("active-1", activeDay + 1_000, { output: 120 })], NOW), false);
  assert.deepEqual(loaded.buildSnapshot({ ...options, range: "30d" }), base.buildSnapshot({ ...options, range: "30d" }));
});


test("equivalent nested coverage and directory entries reuse the snapshot cache", () => {
  const store = new TokenStatsStore();
  const coverage = { roots: [{ source: "codex" as const, path: "/logs", archived: false, files: 1, error: null }] };
  const entries = [agent({ previousSessions: [{ provider: "codex", sessionId: "old", model: "old-model" }] })];
  store.setCoverage(coverage);
  store.updateDirectory(entries);
  const snapshot = store.buildSnapshot(options);
  store.setCoverage(structuredClone(coverage));
  store.updateDirectory(structuredClone(entries));
  assert.equal(store.buildSnapshot(options).daily, snapshot.daily);
  store.updateDirectory([agent({ previousSessions: [{ provider: "codex", sessionId: "old", model: "new-model" }] })]);
  const directoryChanged = store.buildSnapshot(options);
  assert.notEqual(directoryChanged.daily, snapshot.daily);
  store.setCoverage({ roots: [{ ...coverage.roots[0]!, files: 2 }] });
  assert.notEqual(store.buildSnapshot(options).daily, directoryChanged.daily);
});

test("v2 fifth rollup field is ignored and removed when saving with a handed-off cursor", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "token-stats-v2-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const filePath = join(dir, "token-stats.json");
  const store = new TokenStatsStore();
  store.ingestCalls([call("old", NOW - 2 * DAY, { start: NOW - 2 * DAY - 1_333, output: 100 })], NOW);
  const cursor = { version: 1, files: [], claudeCalls: [] };
  const envelope = store.serializeEnvelope(cursor);
  const packed = JSON.parse(brotliDecompressSync(Buffer.from(envelope.data, "base64")).toString());
  packed.hourlyRollups[0].push([[0, [[75.018, 1]]]]);
  await writeFile(filePath, JSON.stringify({ ...envelope, data: brotliCompressSync(JSON.stringify(packed)).toString("base64") }));

  const loaded = new TokenStatsStore();
  assert.deepEqual(await loaded.loadFromFile(filePath, NOW), cursor);
  assert.equal(loaded.consumePendingRebuild(), false);
  assert.equal(loaded.serialize().ingesterState, undefined);
  assert.equal(loaded.buildSnapshot(options).records.fastest?.tps, 75);
  await loaded.saveToFile(filePath, cursor);
  assert.equal(loaded.serialize().ingesterState, undefined);
  const saved = JSON.parse(await readFile(filePath, "utf8"));
  const payload = JSON.parse(brotliDecompressSync(Buffer.from(saved.data, "base64")).toString());
  assert.equal(payload.hourlyRollups[0].length, 4);
  assert.deepEqual(payload.ingesterState, cursor);
});

test("fractional cold speed weights converge with one of nine calls after local midnight", () => {
  const hour = Date.parse("2026-11-30T18:00:00Z");
  const calls = Array.from({ length: 9 }, (_, index) => {
    const at = hour + (index === 8 ? 35 : index) * 60_000;
    return call(`fractional-${index}`, at, { start: at - 1_000, output: 100 + index });
  });
  const store = new TokenStatsStore();
  store.ingestCalls(calls, NOW);
  const snapshot = store.buildSnapshot({ ...options, timeZone: "Asia/Kolkata" });
  assert.equal(snapshot.totals.calls, 1);
  assert.equal(snapshot.previous.calls, 8);
  assert.deepEqual(snapshot.speed, { p50: 100, p90: 100 });
  assert.equal(snapshot.records.fastest?.tps, 108);
});
