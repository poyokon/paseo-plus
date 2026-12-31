import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setImmediate } from "node:timers/promises";
import test, { type TestContext } from "node:test";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import type { LiveTimingEntry } from "../token-stats/store";
import type { PersistedLiveSpeed } from "./ledger";
import type { MeterAction, StepRecord } from "./turn-speed-meter";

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

const [bucketsMod, nativeMod, turnSpeedMod, ledgerMod, sharedMod, collectorMod] = await Promise.all([
  import("./buckets"),
  import("./native-logs"),
  import("./turn-speed-meter"),
  import("./ledger"),
  import("../../shared/live-speed"),
  import("./collector"),
]);
const { registerLiveSpeed } = collectorMod;

test.after(() => {
  loader.deregister();
});

test("buckets portion and spreadIntoBuckets conserve integer tokens (Observatory semantics)", () => {
  const start = Date.parse("2026-12-06T12:00:00.000Z");
  const call = { start, at: start + 120_000, output: 1200 };

  // Observatory regression case: 1200 tok over 120s overlapping trailing 60s by 30s -> 300 / 60 = 5 tok/s
  const now = start + 150_000;
  assert.equal(bucketsMod.portion(call, now - 60_000, now), 300);
  assert.equal(bucketsMod.portion(call, now - 120_000, now), 900);

  let sum = 0;
  bucketsMod.spreadIntoBuckets(call, start, 18, (_idx, share) => {
    sum += share;
  });
  assert.equal(sum, 1200);
  assert.equal(bucketsMod.validStart(start, start + 50), null);
  assert.equal(bucketsMod.validStart(start, start + 20 * 60_000), null);
  assert.equal(bucketsMod.validStart(start, start + 5_000), start);
});

test("native-logs parses Codex paired token_usage_record + token_count and Pi assistant calls accurately", () => {
  const codexCalls: Array<{ key: string; output: number; start: number | null; at: number; parent: string | null }> = [];
  const codexState = {
    sessionId: "s1",
    parentSessionId: null,
    cwd: "",
    model: null,
    inputAt: null,
    lastTotal: null,
    pendingRecord: false,
    open: null,
    openInputAt: null,
  };

  const lines = [
    JSON.stringify({
      timestamp: "2026-12-06T12:00:00.000Z",
      type: "session_meta",
      payload: {
        id: "child-thread-1",
        cwd: "/tmp/proj",
        source: { subagent: { thread_spawn: { parent_thread_id: "parent-thread-0" } } },
      },
    }),
    JSON.stringify({
      timestamp: "2026-12-06T12:00:00.100Z",
      type: "turn_context",
      payload: { model: "gpt-6.2-sol" },
    }),
    JSON.stringify({
      timestamp: "2026-12-06T12:00:01.000Z",
      type: "event_msg",
      payload: { type: "user_message" },
    }),
    JSON.stringify({
      timestamp: "2026-12-06T12:00:10.000Z",
      type: "token_usage_record",
      payload: {
        response_id: "resp_1",
        thread_id: "child-thread-1",
        usage: { input_tokens: 1000, cached_input_tokens: 800, output_tokens: 588, reasoning_output_tokens: 200 },
        thread_token_usage: { input_tokens: 1000, cached_input_tokens: 800, output_tokens: 588, reasoning_output_tokens: 200, total_tokens: 1588 },
      },
    }),
    // Tool result arrives before paired token_count; must become start for call #2, NOT overwrite call #1's start.
    JSON.stringify({
      timestamp: "2026-12-06T12:00:11.000Z",
      type: "response_item",
      payload: { type: "function_call_output" },
    }),
    JSON.stringify({
      timestamp: "2026-12-06T12:00:10.500Z",
      type: "event_msg",
      payload: {
        type: "token_count",
        info: {
          last_token_usage: { input_tokens: 1000, cached_input_tokens: 800, output_tokens: 588, reasoning_output_tokens: 200 },
          total_token_usage: { input_tokens: 1000, cached_input_tokens: 800, output_tokens: 588, reasoning_output_tokens: 200, total_tokens: 1588 },
        },
      },
    }),
    // Call #2: 638 output tokens (must be counted as full 638, NEVER subtracted as 638 - 588 = 50!)
    JSON.stringify({
      timestamp: "2026-12-06T12:00:25.000Z",
      type: "token_usage_record",
      payload: {
        response_id: "resp_2",
        thread_id: "child-thread-1",
        usage: { input_tokens: 1200, cached_input_tokens: 900, output_tokens: 638, reasoning_output_tokens: 150 },
        thread_token_usage: { input_tokens: 2200, cached_input_tokens: 1700, output_tokens: 1226, reasoning_output_tokens: 350, total_tokens: 3426 },
      },
    }),
  ];

  for (const line of lines) {
    nativeMod.parseCodexLine(line, codexState, (call) => {
      codexCalls.push({
        key: call.key,
        output: call.output,
        start: call.start,
        at: call.at,
        parent: call.parentSessionId,
      });
    });
  }

  // Call 1 initial, Call 1 paired refinement (same key), Call 2
  assert.equal(codexCalls.length, 3);
  assert.equal(codexCalls[0]!.key, codexCalls[1]!.key);
  assert.equal(codexCalls[1]!.at, Date.parse("2026-12-06T12:00:10.500Z"));
  assert.equal(codexCalls[1]!.start, Date.parse("2026-12-06T12:00:01.000Z"));
  assert.equal(codexCalls[2]!.output, 638);
  assert.equal(codexCalls[2]!.start, Date.parse("2026-12-06T12:00:11.000Z"));
  assert.equal(codexCalls[2]!.parent, "parent-thread-0");

  // Pi parser check
  const piCalls: Array<{ output: number; start: number | null; at: number; model: string | null }> = [];
  const piState = {
    sessionId: "pi-1",
    parentSessionId: null,
    cwd: "",
    model: null,
    inputAt: null,
    lastTotal: null,
    pendingRecord: false,
    open: null,
    openInputAt: null,
  };
  const piStart = Date.parse("2026-12-06T12:01:00.000Z");
  nativeMod.parsePiLine(
    JSON.stringify({
      type: "message",
      id: "entry-1",
      timestamp: "2026-12-06T12:01:10.000Z",
      message: {
        role: "assistant",
        timestamp: piStart,
        responseModel: "gemini-3.8-flash-high",
        responseId: "pi-resp-1",
        usage: { input: 500, cacheRead: 200, cacheWrite: 0, output: 620, reasoning: 100 },
      },
    }),
    "pi",
    piState,
    (call) => piCalls.push({ output: call.output, start: call.start, at: call.at, model: call.model }),
  );
  assert.equal(piCalls.length, 1);
  assert.equal(piCalls[0]!.output, 620);
  assert.equal(piCalls[0]!.start, piStart);
  assert.equal(piCalls[0]!.at, piStart + 10_000);
  assert.equal(piCalls[0]!.model, "gemini-3.8-flash-high");
});

test("turn-speed state machine protects turnId race, subtracts overlapping waits, and excludes tool steps from calibration", () => {
  let clock = Date.parse("2026-12-06T12:10:00.000Z");
  const calibrations: Array<{ model: string; value: number }> = [];
  const tracker = new turnSpeedMod.AgentTurnTracker(
    { agentId: "claude-1", provider: "claude", model: "claude-sonnet", title: "Claude" },
    {
      charsPerToken: () => 3.6,
      learnedCharsPerToken: () => calibrations.at(-1)?.value,
      onCalibration: (model, value) => calibrations.push({ model, value }),
      now: () => clock,
    },
  );

  // Seed idle baseline from previous turn (500 out)
  tracker.dispatch({ t: "usage", at: clock, usage: { output: 500, input: 1000 } });

  // Turn 1 starts
  clock += 1_000;
  tracker.dispatch({ t: "turn_started", at: clock, turnId: "turn-1" });
  clock += 1_000;
  tracker.dispatch({ t: "text", at: clock, key: "m1", text: "a".repeat(300), kind: "visible" });
  clock += 1_000;
  tracker.dispatch({ t: "text", at: clock, key: "m1", text: "a".repeat(600), kind: "visible" });

  // Overlapping tool wait [3s..8s] and user wait [5s..10s] -> union is 7s, NOT 5s + 5s = 10s!
  clock += 1_000; // +3s
  tracker.dispatch({ t: "tool_started", at: clock });
  clock += 2_000; // +5s
  tracker.dispatch({ t: "user_wait_started", at: clock });
  clock += 3_000; // +8s
  tracker.dispatch({ t: "tool_ended", at: clock });
  clock += 2_000; // +10s
  tracker.dispatch({ t: "user_wait_ended", at: clock });

  // Step closes at +12s with cumulative 700 (delta = 200 over net decode 4s = 50 tok/s)
  clock += 2_000; // +12s
  tracker.dispatch({ t: "usage", at: clock, usage: { output: 700, input: 1400 } });
  assert.equal(tracker.state.steps.length, 1);
  assert.equal(tracker.state.steps[0]!.outTokens, 200);
  assert.equal(tracker.state.steps[0]!.decodeMs, 4_000);
  assert.equal(calibrations.length, 0);

  // Subsequent wait/text events must NOT re-trigger calibration for the same closed step
  clock += 500;
  tracker.dispatch({ t: "tool_started", at: clock });
  assert.equal(calibrations.length, 0);

  // Turn 2 starts immediately (2ms later) while Turn 1's late turn_ended arrives afterwards
  clock += 100;
  tracker.dispatch({ t: "turn_started", at: clock, turnId: "turn-2" });
  tracker.dispatch({ t: "turn_ended", at: clock + 5, kind: "completed", turnId: "turn-1" });
  assert.equal(tracker.state.phase, "running", "stale turn-1 end must NEVER close turn-2");
  assert.equal(tracker.state.turnId, "turn-2");
});

test("a seeded turn accounts for late cumulative usage without closing a timing step", () => {
  const steps: StepRecord[] = [];
  const finished: number[] = [];
  const tracker = new turnSpeedMod.AgentTurnTracker(
    { agentId: "agy", provider: "antigravity", model: "gemini-4-neon" },
    {
      charsPerToken: () => 3.6,
      learnedCharsPerToken: () => undefined,
      onCalibration: () => assert.fail("partial turn calibrated"),
      onStepClosed: (step) => { steps.push(step); },
      onTurnFinished: (summary) => { finished.push(summary.realOutTokens); },
    },
  );
  tracker.dispatch({ t: "turn_started", at: 0, observedFrom: 20_000, turnId: "seeded" });
  tracker.dispatch({ t: "text", at: 20_100, key: "tail", text: "字".repeat(700) });
  tracker.dispatch({ t: "turn_ended", at: 21_683, kind: "completed", provisional: true });
  const usage = { output: 1_907, input: 3_400, cached: 2_000, cacheWrite: 100 };
  tracker.dispatch({ t: "turn_ended", at: 21_683, kind: "completed", turnId: "seeded", usage });
  tracker.dispatch({ t: "turn_ended", at: 21_683, kind: "completed", turnId: "seeded", usage });
  const summary = tracker.summary(21_683);
  assert.deepEqual(steps, []);
  assert.deepEqual(finished, [0, 1_907]);
  assert.equal(summary.partial, true);
  assert.equal(summary.realOutTokens, 1_907);
  assert.equal(summary.estTokens, 1_907);
  assert.equal(summary.inputTokens, 3_400);
  assert.equal(summary.cachedTokens, 2_000);
  assert.equal(tracker.state.unattributedCacheWrite, 100);
  assert.equal(summary.decodeTokPerSec, null);
  assert.equal(summary.wholeTokPerSec, null);
});

test("cumulative usage after pre-text tools keeps the full active window and skips step calibration", () => {
  const { initialMeterState, reduceMeter, summarizeTurn } = turnSpeedMod;
  const actions: MeterAction[] = [
    { t: "turn_started", at: 0 },
    { t: "tool_started", at: 2_000 },
    { t: "tool_ended", at: 10_000 },
    { t: "tool_started", at: 13_000 },
    { t: "delegated_started", at: 15_000 },
    { t: "tool_ended", at: 20_000 },
    { t: "delegated_ended", at: 25_000 },
    { t: "text", at: 27_486, key: "reply", text: "字".repeat(240) },
    { t: "turn_ended", at: 29_000, kind: "completed", usage: { output: 612 } },
  ];
  const state = actions.reduce(reduceMeter, initialMeterState());
  const step = state.steps[0]!;
  assert.equal(step.includesPreTextTime, true);
  assert.equal(step.startAt, 0);
  assert.equal(step.decodeMs, 9_000);
  assert.equal(step.prefillMs, 0);
  assert.equal(state.calibInput, null);
  assert.equal(summarizeTurn(state, 3.6, 29_000).realOutTokens, 612);
});

test("hidden output is counted once and the next streamed usage gets a fresh timing window", () => {
  const { initialMeterState, reduceMeter, summarizeTurn } = turnSpeedMod;
  const actions: MeterAction[] = [
    { t: "turn_started", at: 0 },
    { t: "text", at: 27_486, key: "reply", text: "完成。" },
    { t: "usage", at: 29_000, usage: { output: 612 } },
    { t: "text", at: 30_000, key: "next", text: "字".repeat(90) },
    { t: "turn_ended", at: 31_000, kind: "completed", usage: { output: 792 } },
  ];
  const state = actions.reduce(reduceMeter, initialMeterState());
  assert.equal(state.steps.length, 1);
  assert.equal(state.unattributedTokens, 612);
  assert.equal(state.steps[0]!.outTokens, 180);
  assert.equal(state.steps[0]!.startAt, 30_000);
  assert.equal(state.steps[0]!.decodeMs, 1_000);
  assert.equal(state.steps[0]!.waitMs, 1_000);
  const summary = summarizeTurn(state, 3.6, 31_000);
  assert.equal(summary.realOutTokens, 792);
  assert.equal(summary.estTokens, 792);
  assert.equal(summary.decodeTokPerSec, 180);
});

test("collector exports timing only for the fully observed streamed step and persists untimed usage", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "live-speed-collector-"));
  const originalDir = process.env.PASEO_PLUS_DATA_DIR;
  process.env.PASEO_PLUS_DATA_DIR = dir;
  t.after(async () => {
    if (originalDir === undefined) delete process.env.PASEO_PLUS_DATA_DIR;
    else process.env.PASEO_PLUS_DATA_DIR = originalDir;
    await rm(dir, { recursive: true, force: true });
  });
  const base = Date.parse("2026-12-06T12:00:00Z");
  let clock = base;
  t.mock.method(Date, "now", () => clock);
  t.mock.method(nativeMod.NativeLogTailer.prototype, "poll", async () => false);
  const timings: LiveTimingEntry[] = [];
  const hooks = new Map<string, (event: unknown, context: unknown) => Promise<void>>();
  const server = {
    addHook(name: string, handler: (event: unknown, context: unknown) => Promise<void>) {
      hooks.set(name, handler);
      return () => hooks.delete(name);
    },
    handle() {},
  } as unknown as PluginServerContext;
  const agent = {
    id: "agy", provider: "claude", model: "claude-sonnet", status: "running",
    activeTurn: { turnId: "seeded", startedAt: new Date(base).toISOString() },
  };
  let timeline: (event: unknown) => void = () => assert.fail("timeline listener missing");
  let update: (event: unknown) => void = () => assert.fail("snapshot listener missing");
  const paseo = {
    agents: {
      list: async () => ({ entries: [], subscription: { release: async () => {} } }),
      subscribe(listener: typeof update) { update = listener; return () => {}; },
      ref: () => ({
        refresh: async () => ({ agent }),
        timeline: { subscribe(listener: typeof timeline) {
          timeline = listener;
          return Object.assign(() => {}, { ready: Promise.resolve() });
        } },
      }),
    },
  };
  const cleanup = registerLiveSpeed(server, { onLiveTiming: (entry) => { timings.push(entry); } });
  const emit = (offset: number, event: unknown) => {
    clock = base + offset;
    timeline({ event });
  };
  const message = (messageId: string, text: string) => ({
    type: "timeline", item: { type: "assistant_message", messageId, text },
  });
  try {
    await hooks.get("agent.turn.before")!({ agent, turnId: "seeded" }, { paseo });
    await setImmediate();
    emit(20_000, { type: "subscription_restored" });
    await setImmediate();
    emit(20_100, message("tail", "字".repeat(700)));
    clock = base + 21_683;
    update({ kind: "upsert", agent: { ...agent, status: "idle" } });
    emit(21_683, { type: "turn_completed", turnId: "seeded", usage: { outputTokens: 1_907 } });

    emit(30_000, { type: "turn_started", turnId: "tools" });
    emit(32_000, { type: "timeline", item: { type: "tool_call", callId: "tool", status: "running" } });
    emit(54_000, { type: "timeline", item: { type: "tool_call", callId: "tool", status: "completed" } });
    emit(57_486, message("tool-tail", "字".repeat(240)));
    emit(59_000, { type: "turn_completed", turnId: "tools", usage: { outputTokens: 612 } });
    assert.deepEqual(timings, []);

    emit(60_000, { type: "turn_started", turnId: "stream" });
    emit(63_000, message("full", "字".repeat(90)));
    clock = base + 64_000;
    update({ kind: "upsert", agent: { ...agent, status: "idle" } });
    emit(64_000, { type: "turn_completed", turnId: "stream", usage: { outputTokens: 792 } });
    assert.deepEqual(timings.map(({ decodeMs, output }) => [decodeMs, output]), [[1_000, 180]]);
  } finally {
    await cleanup();
  }
  const saved: PersistedLiveSpeed = JSON.parse(await readFile(join(dir, "live-speed.json"), "utf8"));
  assert.deepEqual(saved.liveCalls.map(({ key, start, output }) => [key, start, output]), [
    ["live:agy:seeded:rem", null, 1_907],
    ["live:agy:tools:step:0", base + 30_000, 612],
    ["live:agy:stream:step:0", base + 63_000, 180],
  ]);
});

test("batched usage preserves pending input, cached, and cacheWrite across duplicates, steps, and cumulative turns", () => {
  const { initialMeterState, reduceMeter, summarizeTurn } = turnSpeedMod;
  const turn1 = [
    { t: "turn_started", at: 0, turnId: "t1" },
    { t: "usage", at: 200, usage: { input: 1_000, cached: 200, cacheWrite: 50, output: 0 } },
    { t: "usage", at: 250, usage: { input: 1_000, cached: 200, cacheWrite: 50, output: 0 } },
    { t: "text", at: 500, key: "t1", text: "字".repeat(200) },
    { t: "turn_ended", at: 1_500, kind: "completed", turnId: "t1", usage: { input: 1_000, cached: 200, cacheWrite: 50, output: 400 } },
  ] satisfies MeterAction[];
  const state1 = turn1.reduce(reduceMeter, initialMeterState());
  assert.equal(state1.steps.length, 1);
  assert.equal(state1.steps[0]!.inputTokens, 1_000);
  assert.equal(state1.steps[0]!.cachedTokens, 200);
  assert.equal(state1.steps[0]!.cacheWriteTokens, 50);
  assert.equal(state1.steps[0]!.outTokens, 400);
  assert.equal(state1.pendingInput, 0);
  assert.equal(state1.pendingCached, 0);
  assert.equal(state1.pendingCacheWrite, 0);

  const turn2 = [
    { t: "turn_started", at: 2_000, turnId: "t2" },
    { t: "usage", at: 2_100, usage: { input: 2_200, cached: 500, cacheWrite: 80, output: 400 } },
    { t: "usage", at: 2_150, usage: { input: 2_200, cached: 500, cacheWrite: 80, output: 400 } },
    { t: "text", at: 2_200, key: "t2", text: "字" },
    { t: "turn_ended", at: 2_250, kind: "completed", turnId: "t2", usage: { input: 2_200, cached: 500, cacheWrite: 80, output: 1_000 } },
  ] satisfies MeterAction[];
  const state2 = turn2.reduce(reduceMeter, state1);
  assert.equal(state2.steps.length, 0);
  assert.equal(state2.unattributedTokens, 600);
  assert.equal(state2.unattributedInput, 1_200);
  assert.equal(state2.unattributedCached, 300);
  assert.equal(state2.unattributedCacheWrite, 30);
  assert.equal(state2.pendingInput, 0);
  assert.equal(state2.pendingCached, 0);
  assert.equal(state2.pendingCacheWrite, 0);
  const summary2 = summarizeTurn(state2, 3.6, 2_250);
  assert.equal(summary2.realOutTokens, 600);
  assert.equal(summary2.inputTokens, 1_200);
  assert.equal(summary2.cachedTokens, 300);
});

test("collector preserves batched input/cached usage across turns and constrains late provisional snapshots", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "live-speed-batched-"));
  const originalDir = process.env.PASEO_PLUS_DATA_DIR;
  process.env.PASEO_PLUS_DATA_DIR = dir;
  t.after(async () => {
    if (originalDir === undefined) delete process.env.PASEO_PLUS_DATA_DIR;
    else process.env.PASEO_PLUS_DATA_DIR = originalDir;
    await rm(dir, { recursive: true, force: true });
  });
  const base = Date.parse("2026-12-06T12:10:00Z");
  let clock = base;
  t.mock.method(Date, "now", () => clock);
  t.mock.method(nativeMod.NativeLogTailer.prototype, "poll", async () => false);
  const timings: LiveTimingEntry[] = [];
  const hooks = new Map<string, (event: unknown, context: unknown) => Promise<void>>();
  const server = {
    addHook(name: string, handler: (event: unknown, context: unknown) => Promise<void>) {
      hooks.set(name, handler);
      return () => hooks.delete(name);
    },
    handle() {},
  } as unknown as PluginServerContext;
  const agent = {
    id: "agy", provider: "claude", model: "claude-sonnet", status: "running",
    activeTurn: { turnId: "t1", startedAt: new Date(base).toISOString() },
  };
  let timeline: (event: unknown) => void = () => assert.fail("timeline listener missing");
  let update: (event: unknown) => void = () => assert.fail("snapshot listener missing");
  const paseo = {
    agents: {
      list: async () => ({ entries: [], subscription: { release: async () => {} } }),
      subscribe(listener: typeof update) { update = listener; return () => {}; },
      ref: () => ({
        refresh: async () => ({ agent }),
        timeline: { subscribe(listener: typeof timeline) {
          timeline = listener;
          return Object.assign(() => {}, { ready: Promise.resolve() });
        } },
      }),
    },
  };
  const cleanup = registerLiveSpeed(server, { onLiveTiming: (entry) => { timings.push(entry); } });
  const emit = (offset: number, event: unknown) => {
    clock = base + offset;
    timeline({ event });
  };
  const pushSnapshot = (offset: number, status: string, lastUsage?: Record<string, number>) => {
    clock = base + offset;
    update({ kind: "upsert", agent: { ...agent, status, ...(lastUsage ? { lastUsage } : {}) } });
  };
  const message = (messageId: string, text: string) => ({
    type: "timeline", item: { type: "assistant_message", messageId, text },
  });
  try {
    await hooks.get("agent.turn.before")!({ agent, turnId: "t1" }, { paseo });
    await setImmediate();

    // Turn 1: baseline cumulative turn closing a streamed step.
    emit(0, { type: "turn_started", turnId: "t1" });
    emit(1_000, message("m1", "字".repeat(200)));
    emit(2_000, { type: "turn_completed", turnId: "t1", usage: { inputTokens: 1_000, cachedInputTokens: 200, outputTokens: 400 } });

    // Turn 2: batched input/cached snapshot arrives before output, plus duplicate snapshot, then short unattributed completion.
    emit(3_000, { type: "turn_started", turnId: "t2" });
    pushSnapshot(3_100, "running", { inputTokens: 2_200, cachedInputTokens: 500, outputTokens: 400 });
    pushSnapshot(3_150, "running", { inputTokens: 2_200, cachedInputTokens: 500, outputTokens: 400 });
    emit(3_200, message("m2", "字"));
    emit(3_250, { type: "turn_completed", turnId: "t2", usage: { inputTokens: 2_200, cachedInputTokens: 500, outputTokens: 1_000 } });

    // Turn 3: batched input/cached arrives first, then a normal streamed step consumes it and clears rem.
    emit(4_000, { type: "turn_started", turnId: "t3" });
    pushSnapshot(4_100, "running", { inputTokens: 3_000, cachedInputTokens: 700, outputTokens: 1_000 });
    emit(4_500, message("m3", "字".repeat(200)));
    emit(5_500, { type: "turn_completed", turnId: "t3", usage: { inputTokens: 3_000, cachedInputTokens: 700, outputTokens: 1_400 } });

    // Turn 4: provisional end only 50 ms after first text, then snapshot arrives 5 s late (must stay untimed).
    emit(10_000, { type: "turn_started", turnId: "t4" });
    emit(11_000, message("m4", "字".repeat(300)));
    pushSnapshot(11_050, "idle");
    pushSnapshot(16_050, "idle", { inputTokens: 3_900, cachedInputTokens: 800, outputTokens: 2_000 });

    // Turn 5: provisional end 1000 ms after first text, then snapshot arrives 5 s late (window clamped to 1000 ms, rem cleared).
    emit(20_000, { type: "turn_started", turnId: "t5" });
    emit(21_000, message("m5", "字".repeat(300)));
    pushSnapshot(22_000, "idle");
    pushSnapshot(27_000, "idle", { inputTokens: 4_500, cachedInputTokens: 950, outputTokens: 2_600 });

    // Turn 6: provisional end 50 ms after first text, then formal turn_completed arrives 5 s late (must stay untimed and keep endedAt).
    emit(30_000, { type: "turn_started", turnId: "t6" });
    emit(31_000, message("m6", "字".repeat(300)));
    pushSnapshot(31_050, "idle");
    emit(36_050, { type: "turn_completed", turnId: "t6", usage: { inputTokens: 5_000, cachedInputTokens: 1_000, outputTokens: 3_200 } });

    assert.deepEqual(
      timings.map(({ decodeMs, output, at }) => [decodeMs, output, at - base]),
      [
        [1_000, 400, 2_000],
        [1_000, 400, 5_500],
        [1_000, 600, 22_000],
      ],
    );
  } finally {
    await cleanup();
  }
  const saved: PersistedLiveSpeed = JSON.parse(await readFile(join(dir, "live-speed.json"), "utf8"));
  assert.deepEqual(
    saved.liveCalls.map(({ key, start, at, input, cacheRead, output }) => [
      key,
      start === null ? null : start - base,
      at - base,
      input,
      cacheRead,
      output,
    ]),
    [
      ["live:agy:t1:step:0", 1_000, 2_000, 1_000, 200, 400],
      ["live:agy:t2:rem", null, 3_250, 1_200, 300, 600],
      ["live:agy:t3:step:0", 4_500, 5_500, 800, 200, 400],
      ["live:agy:t4:rem", null, 11_050, 900, 100, 600],
      ["live:agy:t5:step:0", 21_000, 22_000, 600, 150, 600],
      ["live:agy:t6:rem", null, 31_050, 500, 50, 600],
    ],
  );
});

test("collector retains late input/cached usage when output settles first and preserves hydrated snapshot totals", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "live-speed-reverse-batch-"));
  const originalDir = process.env.PASEO_PLUS_DATA_DIR;
  process.env.PASEO_PLUS_DATA_DIR = dir;
  t.after(async () => {
    if (originalDir === undefined) delete process.env.PASEO_PLUS_DATA_DIR;
    else process.env.PASEO_PLUS_DATA_DIR = originalDir;
    await rm(dir, { recursive: true, force: true });
  });
  const base = Date.parse("2026-12-06T12:15:00Z");
  let clock = base;
  t.mock.method(Date, "now", () => clock);
  t.mock.method(nativeMod.NativeLogTailer.prototype, "poll", async () => false);
  const timings: LiveTimingEntry[] = [];
  const hooks = new Map<string, (event: unknown, context: unknown) => Promise<void>>();
  const server = {
    addHook(name: string, handler: (event: unknown, context: unknown) => Promise<void>) {
      hooks.set(name, handler);
      return () => hooks.delete(name);
    },
    handle() {},
  } as unknown as PluginServerContext;
  const agent = {
    id: "agy", provider: "claude", model: "claude-sonnet", status: "running",
    activeTurn: { turnId: "turn-1", startedAt: new Date(base).toISOString() },
  };
  let timeline: (event: unknown) => void = () => assert.fail("timeline listener missing");
  let update: (event: unknown) => void = () => assert.fail("snapshot listener missing");
  const paseo = {
    agents: {
      list: async () => ({ entries: [], subscription: { release: async () => {} } }),
      subscribe(listener: typeof update) { update = listener; return () => {}; },
      ref: () => ({
        refresh: async () => ({ agent }),
        timeline: { subscribe(listener: typeof timeline) {
          timeline = listener;
          return Object.assign(() => {}, { ready: Promise.resolve() });
        } },
      }),
    },
  };
  const cleanup = registerLiveSpeed(server, { onLiveTiming: (entry) => { timings.push(entry); } });
  const emit = (offset: number, event: unknown) => {
    clock = base + offset;
    timeline({ event });
  };
  const pushSnapshot = (offset: number, status: string, lastUsage?: Record<string, number>) => {
    clock = base + offset;
    update({ kind: "upsert", agent: { ...agent, status, ...(lastUsage ? { lastUsage } : {}) } });
  };
  const message = (messageId: string, text: string) => ({
    type: "timeline", item: { type: "assistant_message", messageId, text },
  });
  try {
    await hooks.get("agent.turn.before")!({ agent, turnId: "turn-1" }, { paseo });
    await setImmediate();

    // Turn 1: output settles into step:0 first, then turn_completed supplies input/cached with zero output delta.
    emit(0, { type: "turn_started", turnId: "turn-1" });
    emit(1_000, message("r1", "字".repeat(200)));
    pushSnapshot(2_000, "running", { outputTokens: 400 });
    emit(2_100, { type: "turn_completed", turnId: "turn-1", usage: { inputTokens: 1_200, cachedInputTokens: 300, outputTokens: 400 } });

    // Turn 2: output settles first, provisional end gets late input/cached merged into step:0,
    // then formal turn_completed adds unattributed output so step:0 restores to avoid double-counting.
    emit(3_000, { type: "turn_started", turnId: "turn-2" });
    emit(4_000, message("r2", "字".repeat(200)));
    pushSnapshot(5_000, "running", { inputTokens: 1_200, cachedInputTokens: 300, outputTokens: 800 });
    pushSnapshot(5_050, "idle");
    pushSnapshot(7_000, "idle", { inputTokens: 2_000, cachedInputTokens: 500, outputTokens: 800 });
    emit(8_000, { type: "turn_completed", turnId: "turn-2", usage: { inputTokens: 2_000, cachedInputTokens: 500, outputTokens: 900 } });

    // Turn 3: zero-output failed turn with only input/cached increments still persists untimed read usage.
    emit(10_000, { type: "turn_started", turnId: "turn-3" });
    emit(10_500, { type: "turn_failed", turnId: "turn-3", usage: { inputTokens: 2_400, cachedInputTokens: 600, outputTokens: 900 } });

    assert.deepEqual(
      timings.map(({ decodeMs, output, at }) => [decodeMs, output, at - base]),
      [
        [1_000, 400, 2_000],
        [1_000, 400, 5_000],
      ],
    );
  } finally {
    await cleanup();
  }
  const saved: PersistedLiveSpeed = JSON.parse(await readFile(join(dir, "live-speed.json"), "utf8"));
  assert.deepEqual(
    saved.liveCalls.map(({ key, start, at, input, cacheRead, output }) => [
      key,
      start === null ? null : start - base,
      at - base,
      input,
      cacheRead,
      output,
    ]),
    [
      ["live:agy:turn-1:step:0", 1_000, 2_000, 1_200, 300, 400],
      ["live:agy:turn-2:step:0", 4_000, 5_000, 0, 0, 400],
      ["live:agy:turn-2:rem", null, 5_050, 800, 200, 100],
      ["live:agy:turn-3:rem", null, 10_500, 400, 100, 0],
    ],
  );
  const restored = new ledgerMod.UnifiedSpeedLedger(base + 12_000);
  restored.hydrateFromDisk(saved, base + 12_000);
  const snap = restored.buildSnapshot(base + 12_000, 30, []);
  assert.equal(snap.now.inputPerMin, 3_000);
  assert.equal(snap.now.callsPerMin, 4);
  assert.equal(snap.providers.length, 1);
  assert.equal(snap.providers[0]!.inputPerMin, 3_000);
  assert.equal(snap.providers[0]!.outputWindow, 900);
});

test("unified ledger combines Codex native calls and agy live tracker into separated snapshot metrics", () => {
  const base = Date.parse("2026-12-06T12:20:00.000Z");
  const ledger = new ledgerMod.UnifiedSpeedLedger(base);
  ledger.updateDirectory({
    agentId: "codex-agent-1",
    sessionId: "codex-sess-1",
    workspaceId: "ws-1",
    provider: "codex",
    model: "gpt-6.2-sol",
    title: "Codex Worker",
    status: "idle",
  });

  // Insert Codex call + paired correction (must not double-count in today)
  ledger.upsertCall(
    {
      key: "native:codex:k1",
      provider: "codex",
      source: "native-log",
      sessionId: "codex-sess-1",
      parentSessionId: null,
      agentId: null,
      model: "gpt-6.2-sol",
      start: base - 20_000,
      at: base - 10_000,
      input: 400,
      cacheRead: 1600,
      cacheWrite: 0,
      output: 600,
    },
    base,
  );
  ledger.upsertCall(
    {
      key: "native:codex:k1",
      provider: "codex",
      source: "native-log",
      sessionId: "codex-sess-1",
      parentSessionId: null,
      agentId: null,
      model: "gpt-6.2-sol",
      start: base - 20_000,
      at: base - 9_500,
      input: 400,
      cacheRead: 1600,
      cacheWrite: 0,
      output: 600,
    },
    base,
  );

  // Active agy live tracker streaming at ~80 tok/s
  let clock = base - 2_000;
  const agy = new turnSpeedMod.AgentTurnTracker(
    { agentId: "agy-agent-1", provider: "antigravity", model: "gemini-4-neon", title: "Agy Main" },
    {
      charsPerToken: () => 3.6,
      learnedCharsPerToken: () => undefined,
      onCalibration: () => {},
      now: () => clock,
    },
  );
  agy.dispatch({ t: "turn_started", at: clock, turnId: "a1" });
  clock += 500;
  agy.dispatch({ t: "text", at: clock, key: "m1", text: "x".repeat(144), kind: "visible" });
  clock += 500;
  agy.dispatch({ t: "text", at: clock, key: "m1", text: "x".repeat(288), kind: "visible" });
  clock += 500;
  agy.dispatch({ t: "text", at: clock, key: "m1", text: "x".repeat(432), kind: "visible" });

  const snap = ledger.buildSnapshot(base, 30, [agy]);
  assert.equal(snap.now.inputPerMin, 2000);
  assert.equal(snap.now.callsPerMin, 1);
  assert.equal(snap.providers.length, 2);
  const codexProvider = snap.providers.find((p) => p.provider === "codex");
  assert.equal(codexProvider?.outputWindow, 600);
  assert.equal(codexProvider?.callsWindow, 1);
  assert.equal(codexProvider?.inputPerMin, 2000);
  assert.equal(codexProvider?.callsPerMin, 1);
  assert.equal(snap.now.throughput60s, 12);
  assert.equal(codexProvider?.output10s, 0);
  assert.equal(snap.now.output10s, 120);
  assert.equal(snap.now.liveTokPerSec, 12);

  const agyRow = snap.agents.find((a) => a.provider === "antigravity");
  const codexRow = snap.agents.find((a) => a.provider === "codex");
  assert.ok(agyRow && agyRow.source === "live-stream" && agyRow.status === "running");
  assert.ok(codexRow && codexRow.source === "native-log" && codexRow.agentId === "codex-agent-1");
  assert.equal(codexRow.title, "Codex Worker");
  assert.equal(codexRow.lastOutputAt, base - 10_000);
});

test("untimed live-stream partial remainders never spike 10s buckets, while 22m timed turns spread evenly", () => {
  const base = Date.parse("2026-12-06T13:30:00.000Z");
  const ledger = new ledgerMod.UnifiedSpeedLedger(base);

  // 1. Mid-turn partial remainder with start=null (e.g. after plugin reload): 138,615 output tokens
  ledger.upsertCall(
    {
      key: "live:agy-partial:t1:rem",
      provider: "antigravity",
      source: "live-stream",
      sessionId: "agy-partial",
      parentSessionId: null,
      agentId: "agy-partial",
      model: "gemini-4-neon",
      start: null,
      at: base - 20_000,
      input: 100_000,
      cacheRead: 500_000,
      cacheWrite: 0,
      output: 138_615,
    },
    base,
  );

  // 2. Complete 22-minute long agy turn (1,320s, 132,000 output -> 100 tok/s average)
  ledger.upsertCall(
    {
      key: "live:agy-long:t2:rem",
      provider: "antigravity",
      source: "live-stream",
      sessionId: "agy-long",
      parentSessionId: null,
      agentId: "agy-long",
      model: "gemini-4-neon",
      start: base - 1_330_000,
      at: base - 10_000,
      input: 80_000,
      cacheRead: 400_000,
      cacheWrite: 0,
      output: 132_000,
    },
    base,
  );

  const snap = ledger.buildSnapshot(base, 30, []);
  // Both count in window totals
  assert.equal(snap.providers[0]?.outputWindow, 138_615 + 132_000);
  // Peak 10s bucket must be ~100 tok/s (from the 22m turn), NEVER 13,861 tok/s from the untimed partial!
  assert.ok(snap.peak !== null);
  assert.ok(
    snap.peak.outputPerSec >= 95 && snap.peak.outputPerSec <= 110,
    `expected ~100 tok/s peak, got ${snap.peak.outputPerSec}`,
  );
  // 60s throughput must also exclude the untimed partial spike
  assert.ok(
    snap.now.throughput60s >= 75 && snap.now.throughput60s <= 110,
    `expected ~83 tok/s 60s throughput, got ${snap.now.throughput60s}`,
  );
  // Both calls completed within the trailing 60s so both contribute to context read & calls/min
  assert.equal(snap.now.inputPerMin, 100_000 + 500_000 + 80_000 + 400_000);
  assert.equal(snap.now.callsPerMin, 2);
  sharedMod.LiveSpeedSnapshotSchema.parse(snap);
});

test("inputPerMin counts fresh input + cacheRead + cacheWrite in trailing 60s only", () => {
  const base = Date.parse("2026-12-06T14:00:00.000Z");
  const ledger = new ledgerMod.UnifiedSpeedLedger(base);

  // Older than 60s: must not enter now.inputPerMin or now.callsPerMin
  ledger.upsertCall(
    {
      key: "old-call",
      provider: "codex",
      source: "native-log",
      sessionId: "s-old",
      parentSessionId: null,
      agentId: null,
      model: "gpt-6.2-sol",
      start: base - 75_000,
      at: base - 65_000,
      input: 1_000,
      cacheRead: 9_000,
      cacheWrite: 500,
      output: 300,
    },
    base,
  );

  // Within trailing 60s: input + cacheRead + cacheWrite = 2_600
  ledger.upsertCall(
    {
      key: "recent-call",
      provider: "codex",
      source: "native-log",
      sessionId: "s-recent",
      parentSessionId: null,
      agentId: null,
      model: "gpt-6.2-sol",
      start: base - 25_000,
      at: base - 15_000,
      input: 300,
      cacheRead: 2_000,
      cacheWrite: 300,
      output: 600,
    },
    base,
  );

  const snap = sharedMod.LiveSpeedSnapshotSchema.parse(ledger.buildSnapshot(base, 30, []));
  assert.equal(snap.now.inputPerMin, 2_600);
  assert.equal(snap.now.callsPerMin, 1);
  assert.equal(snap.providers[0]?.inputPerMin, 2_600);
  assert.equal(snap.providers[0]?.callsPerMin, 1);
});

test("liveTokPerSec clears during waits, resets post-wait, and expires after silence", () => {
  let clock = Date.parse("2026-12-09T10:00:00.000Z");
  const tracker = new turnSpeedMod.AgentTurnTracker(
    { agentId: "agy-wait", provider: "antigravity", model: "gemini-4-neon", title: "Wait Test" },
    {
      charsPerToken: () => 3.6,
      learnedCharsPerToken: () => undefined,
      onCalibration: () => {},
      now: () => clock,
    },
  );

  tracker.dispatch({ t: "turn_started", at: clock, turnId: "t1" });
  clock += 500;
  tracker.dispatch({ t: "text", at: clock, key: "m1", text: "a".repeat(180), kind: "visible" });
  clock += 500;
  tracker.dispatch({ t: "text", at: clock, key: "m1", text: "a".repeat(360), kind: "visible" });
  clock += 500;
  tracker.dispatch({ t: "text", at: clock, key: "m1", text: "a".repeat(540), kind: "visible" });

  const streamingRate = tracker.liveTokPerSec(2, clock);
  assert.ok(streamingRate !== null && streamingRate >= 90 && streamingRate <= 110, `expected ~100 tok/s, got ${streamingRate}`);

  // Entering tool wait immediately suppresses liveTokPerSec while preserving decodeTokPerSec
  clock += 200;
  tracker.dispatch({ t: "tool_started", at: clock });
  assert.equal(tracker.liveTokPerSec(2, clock), null);
  assert.ok((tracker.summary(clock).decodeTokPerSec ?? 0) > 0);

  // Exiting tool wait does not leak pre-tool speed across the pause
  clock += 3_000;
  tracker.dispatch({ t: "tool_ended", at: clock });
  assert.equal(tracker.liveTokPerSec(2, clock), null);

  // Post-tool streaming measures fresh speed cleanly
  clock += 1_000;
  tracker.dispatch({ t: "text", at: clock, key: "m2", text: "b".repeat(180), kind: "visible" });
  clock += 500;
  tracker.dispatch({ t: "text", at: clock, key: "m2", text: "b".repeat(360), kind: "visible" });
  const resumedRate = tracker.liveTokPerSec(2, clock);
  assert.ok(resumedRate !== null && resumedRate >= 90 && resumedRate <= 110, `expected ~100 tok/s after wait, got ${resumedRate}`);

  // Silence beyond 4s expires liveTokPerSec so headline/row fall back cleanly
  assert.equal(tracker.liveTokPerSec(2, clock + 4_500), null);
});

test("headline and row retain the last 10 seconds of settled output across idle transitions", () => {
  const base = Date.parse("2026-12-09T10:10:00.000Z");
  const ledger = new ledgerMod.UnifiedSpeedLedger(base);

  // Native-log Codex session: 600 tokens in 10s (decode = 60 tok/s, throughput2m = 5 tok/s)
  ledger.updateDirectory({
    agentId: "codex-1",
    sessionId: "codex-s1",
    workspaceId: "ws-1",
    provider: "codex",
    model: "gpt-6.2-sol",
    title: "Codex Session",
    status: "idle",
  });
  ledger.upsertCall(
    {
      key: "native:codex:c1",
      provider: "codex",
      source: "native-log",
      sessionId: "codex-s1",
      parentSessionId: null,
      agentId: null,
      model: "gpt-6.2-sol",
      start: base - 15_000,
      at: base - 5_000,
      input: 1000,
      cacheRead: 0,
      cacheWrite: 0,
      output: 600,
    },
    base,
  );

  // Half the settled call remains in the window.
  const snapIdle = ledger.buildSnapshot(base, 30, []);
  assert.ok(snapIdle.now.throughput60s > 0, "trailing 60s throughput is non-zero after recent call");
  assert.deepEqual(sharedMod.resolveHeadlineRate(snapIdle), { rate: 30, mode: "live" });
  assert.equal(snapIdle.agents.length, 1);
  assert.equal(snapIdle.agents[0]!.decodeTokPerSec, 60);
  assert.deepEqual(sharedMod.resolveAgentDisplayRate(snapIdle.agents[0]!), { rate: 30, mode: "live" });
  assert.equal(ledger.buildSummary(base, []).liveRate, 30);
  assert.equal(ledger.buildSummary(base + 5_000, []).liveRate, 0);

  // With an active streaming agent, headline switches to liveTokPerSec and streaming row shows live rate
  let clock = base - 1_500;
  const agy = new turnSpeedMod.AgentTurnTracker(
    { agentId: "agy-1", provider: "antigravity", model: "gemini-4-neon", title: "Agy Live" },
    {
      charsPerToken: () => 3.6,
      learnedCharsPerToken: () => undefined,
      onCalibration: () => {},
      now: () => clock,
    },
  );
  agy.dispatch({ t: "turn_started", at: clock, turnId: "live-1" });
  clock += 500;
  agy.dispatch({ t: "text", at: clock, key: "m1", text: "x".repeat(144), kind: "visible" });
  clock += 500;
  agy.dispatch({ t: "text", at: clock, key: "m1", text: "x".repeat(288), kind: "visible" });
  clock += 500;
  agy.dispatch({ t: "text", at: clock, key: "m1", text: "x".repeat(432), kind: "visible" });

  const snapLive = ledger.buildSnapshot(base, 30, [agy]);
  const headlineLive = sharedMod.resolveHeadlineRate(snapLive);
  assert.equal(headlineLive.mode, "live");
  assert.equal(headlineLive.rate, snapLive.now.liveTokPerSec);
  assert.equal(snapLive.agents[0]?.agentId, "agy-1");
  assert.deepEqual(sharedMod.resolveAgentDisplayRate(snapLive.agents[0]!), {
    rate: snapLive.agents[0]!.liveTokPerSec,
    mode: "live",
  });

  // Once the streaming turn completes, its row immediately drops to 0 (idle)
  agy.dispatch({ t: "turn_ended", at: base + 500, kind: "completed", turnId: "live-1" });
  const snapEnded = ledger.buildSnapshot(base + 500, 30, [agy]);
  const endedAgy = snapEnded.agents.find((a) => a.agentId === "agy-1")!;
  assert.equal(endedAgy.status, "idle");
  assert.equal(endedAgy.liveTokPerSec, null);
  assert.ok((endedAgy.decodeTokPerSec ?? 0) > 0);
  assert.deepEqual(sharedMod.resolveAgentDisplayRate(endedAgy, snapEnded.generatedAt), {
    rate: 0,
    mode: "idle",
  });
  assert.equal(sharedMod.resolveHeadlineRate(null).mode, "idle");
});

test("pi/codex native-log trackers expose liveTokPerSec without double-counting totals or activeAgents", () => {
  const base = Date.parse("2026-12-09T10:30:00.000Z");
  const ledger = new ledgerMod.UnifiedSpeedLedger(base);
  ledger.updateDirectory({
    agentId: "pi-agent-1",
    sessionId: "pi-sess-1",
    workspaceId: "ws-pi",
    provider: "pi",
    model: "Qwen4-35B-A3B",
    title: "Pi Worker",
    status: "running",
  });
  ledger.upsertCall(
    {
      key: "native:pi:p1",
      provider: "pi",
      source: "native-log",
      sessionId: "pi-sess-1",
      parentSessionId: null,
      agentId: null,
      model: "Qwen4-35B-A3B",
      start: base - 15_000,
      at: base - 5_000,
      input: 500,
      cacheRead: 50_000,
      cacheWrite: 0,
      output: 2_000,
    },
    base,
  );

  let clock = base - 1_500;
  const piTracker = new turnSpeedMod.AgentTurnTracker(
    { agentId: "pi-agent-1", provider: "pi", model: "Qwen4-35B-A3B", title: "Pi Worker", workspaceId: "ws-pi" },
    {
      charsPerToken: () => 3.6,
      learnedCharsPerToken: () => undefined,
      onCalibration: () => {},
      now: () => clock,
    },
  );
  piTracker.dispatch({ t: "turn_started", at: clock, turnId: "pi-t1" });
  clock += 500;
  piTracker.dispatch({ t: "text", at: clock, key: "reasoning:pi-t1", text: "r".repeat(555), kind: "reasoning" });
  clock += 500;
  piTracker.dispatch({ t: "text", at: clock, key: "reasoning:pi-t1", text: "r".repeat(1110), kind: "reasoning" });
  clock += 500;
  piTracker.dispatch({ t: "text", at: clock, key: "reasoning:pi-t1", text: "r".repeat(1665), kind: "reasoning" });

  // Idle tracker with no recent native calls should not create a ghost row
  const idlePi = new turnSpeedMod.AgentTurnTracker(
    { agentId: "pi-idle-old", provider: "pi", model: "Qwen4-35B-A3B", title: "Old Pi" },
    {
      charsPerToken: () => 3.6,
      learnedCharsPerToken: () => undefined,
      onCalibration: () => {},
      now: () => base,
    },
  );

  const snap = sharedMod.LiveSpeedSnapshotSchema.parse(ledger.buildSnapshot(base, 30, [piTracker, idlePi]));
  assert.equal(snap.agents.length, 1, "merged into the existing native-log agent row with no idle ghost row");
  assert.equal(snap.now.activeAgents, 1, "must not double-count running pi agent from directory");
  assert.equal(snap.agents[0]!.output10m, 2_000, "must not double-count in-flight tail into native-log output10m");
  assert.equal(snap.agents[0]!.source, "native-log");
  assert.equal(snap.now.liveTokPerSec, 145);

  const headline = sharedMod.resolveHeadlineRate(snap);
  assert.equal(headline.mode, "live");
  assert.equal(headline.rate, snap.now.liveTokPerSec);
  assert.deepEqual(ledger.buildSummary(base, [piTracker, idlePi]), {
    liveRate: headline.rate, runningCount: 1, waiting: false,
  });

  const rowDisplay = sharedMod.resolveAgentDisplayRate(snap.agents[0]!);
  assert.equal(rowDisplay.mode, "live");
  assert.equal(rowDisplay.rate, snap.agents[0]!.liveTokPerSec);
});

test("headline sums Pi native and Antigravity streaming output over the same wall-clock window", () => {
  const base = Date.parse("2026-12-09T10:40:00.000Z");
  const ledger = new ledgerMod.UnifiedSpeedLedger(base);

  // Running Pi session with decodeTokPerSec=200 from native log (no active 2s text burst yet)
  ledger.updateDirectory({
    agentId: "pi-running-decode",
    sessionId: "pi-decode-s1",
    workspaceId: "ws-1",
    provider: "pi",
    model: "Qwen4-35B-A3B",
    title: "Pi Decode",
    status: "running",
  });
  ledger.upsertCall(
    {
      key: "native:pi:d1",
      provider: "pi",
      source: "native-log",
      sessionId: "pi-decode-s1",
      parentSessionId: null,
      agentId: null,
      model: "Qwen4-35B-A3B",
      start: base - 12_000,
      at: base - 2_000,
      input: 400,
      cacheRead: 20_000,
      cacheWrite: 0,
      output: 2_000,
    },
    base,
  );

  // Concurrent streaming Antigravity session at ~80 tok/s
  let clock = base - 1_500;
  const agy = new turnSpeedMod.AgentTurnTracker(
    { agentId: "agy-stream-1", provider: "antigravity", model: "gemini-4-neon", title: "Agy" },
    {
      charsPerToken: () => 3.6,
      learnedCharsPerToken: () => undefined,
      onCalibration: () => {},
      now: () => clock,
    },
  );
  agy.dispatch({ t: "turn_started", at: clock, turnId: "t-stream" });
  clock += 500;
  agy.dispatch({ t: "text", at: clock, key: "m1", text: "x".repeat(144), kind: "visible" });
  clock += 500;
  agy.dispatch({ t: "text", at: clock, key: "m1", text: "x".repeat(288), kind: "visible" });
  clock += 500;
  agy.dispatch({ t: "text", at: clock, key: "m1", text: "x".repeat(432), kind: "visible" });

  // Concurrent delegated parent waiting on child: must NOT add to live sum
  const parent = new turnSpeedMod.AgentTurnTracker(
    { agentId: "agy-parent", provider: "antigravity", model: "gemini-4-neon", title: "Parent" },
    {
      charsPerToken: () => 3.6,
      learnedCharsPerToken: () => undefined,
      onCalibration: () => {},
      now: () => base - 2_000,
    },
  );
  parent.dispatch({ t: "turn_started", at: base - 5_000, turnId: "t-parent" });
  parent.dispatch({ t: "text", at: base - 4_000, key: "p1", text: "p".repeat(360), kind: "visible" });
  parent.dispatch({ t: "usage", at: base - 3_000, usage: { output: 100 } });
  parent.dispatch({ t: "delegated_started", at: base - 2_000 });

  const snap = sharedMod.LiveSpeedSnapshotSchema.parse(ledger.buildSnapshot(base, 30, [agy, parent]));
  const headline = sharedMod.resolveHeadlineRate(snap);
  assert.equal(headline.mode, "live");
  assert.equal(headline.rate, (1_600 + 120) / 10);

  const piRow = snap.agents.find((a) => a.agentId === "pi-running-decode")!;
  const parentRow = snap.agents.find((a) => a.agentId === "agy-parent")!;
  assert.equal(sharedMod.isAgentActivelyOutputting(piRow, snap.generatedAt), true);
  assert.deepEqual(sharedMod.resolveAgentDisplayRate(piRow, snap.generatedAt), { rate: 160, mode: "live" });
  assert.equal(sharedMod.isAgentActivelyOutputting(parentRow, snap.generatedAt), false);
  assert.deepEqual(sharedMod.resolveAgentDisplayRate(parentRow, snap.generatedAt), {
    rate: 0,
    mode: "idle",
  });
});

test("silent running agent waiting on background command decays display rate to 0 and anchors tail output at lastTextAt", () => {
  const start = Date.parse("2026-12-14T03:31:42.000Z");
  let clock = start;
  const ledger = new ledgerMod.UnifiedSpeedLedger(start);

  const tracker = new turnSpeedMod.AgentTurnTracker(
    { agentId: "agy-bg", provider: "antigravity", model: "gemini-4-neon", title: "Background Wait" },
    {
      charsPerToken: () => 3.6,
      learnedCharsPerToken: () => undefined,
      onCalibration: () => {},
      now: () => clock,
    },
  );

  // Agent emits ~50 tokens over ~550ms (~91 tok/s), then goes silent waiting for a background command
  tracker.dispatch({ t: "turn_started", at: clock, turnId: "t-bg" });
  clock += 100;
  tracker.dispatch({ t: "text", at: clock, key: "m1", text: "a".repeat(90), kind: "visible" });
  clock += 550;
  tracker.dispatch({ t: "text", at: clock, key: "m1", text: "a".repeat(180), kind: "visible" });
  const lastTextAt = clock;

  // 50 estimated tokens in the fixed 10s window.
  const snapFresh = sharedMod.LiveSpeedSnapshotSchema.parse(ledger.buildSnapshot(lastTextAt + 1_000, 30, [tracker]));
  const freshRow = snapFresh.agents[0]!;
  assert.equal(freshRow.lastOutputAt, lastTextAt);
  assert.equal(sharedMod.resolveAgentDisplayRate(freshRow, snapFresh.generatedAt).mode, "live");
  assert.equal(sharedMod.resolveAgentDisplayRate(freshRow, snapFresh.generatedAt).rate, 5);
  assert.equal(sharedMod.resolveHeadlineRate(snapFresh).rate, 5);
  assert.equal(freshRow.lastDecodeMs, 1_550);
  assert.equal(freshRow.decodeTokPerSec, 32.3);

  // After 10s of silence with waiting === null: live & decode bridge both expire -> 0 tok/s
  const snapSilent10s = sharedMod.LiveSpeedSnapshotSchema.parse(ledger.buildSnapshot(lastTextAt + 10_000, 30, [tracker]));
  const silentRow10s = snapSilent10s.agents[0]!;
  assert.equal(silentRow10s.status, "running");
  assert.equal(silentRow10s.waiting, null);
  assert.equal(silentRow10s.lastDecodeMs, 10_550);
  assert.equal(silentRow10s.decodeTokPerSec, 4.7);
  assert.deepEqual(sharedMod.resolveAgentDisplayRate(silentRow10s, snapSilent10s.generatedAt), {
    rate: 0,
    mode: "idle",
  });
  assert.deepEqual(sharedMod.resolveHeadlineRate(snapSilent10s), { rate: 0, mode: "idle" });
  assert.equal(sharedMod.isAgentActivelyOutputting(silentRow10s, snapSilent10s.generatedAt), false);

  // After 48 minutes of silence: rate stays 0, output10m is 0, mini-bars are flat, and current bucket has no phantom spike
  const after48m = lastTextAt + 48 * 60_000;
  const snap48m = sharedMod.LiveSpeedSnapshotSchema.parse(ledger.buildSnapshot(after48m, 30, [tracker]));
  const row48m = snap48m.agents[0]!;
  assert.deepEqual(sharedMod.resolveAgentDisplayRate(row48m, snap48m.generatedAt), { rate: 0, mode: "idle" });
  assert.deepEqual(sharedMod.resolveHeadlineRate(snap48m), { rate: 0, mode: "idle" });
  assert.equal(row48m.output10m, 0);
  assert.deepEqual(row48m.recent, Array(12).fill(0));
  assert.equal(snap48m.now.throughput60s, 0);
  assert.equal(snap48m.buckets.at(-1)!.outputTokens, 0);
  assert.equal(snap48m.providers[0]!.outputWindow, 0);

  // Non-output tool activity after long silence (e.g. polling tool starts and ends) must NOT revive stale decode rate
  clock = after48m;
  tracker.dispatch({ t: "tool_started", at: clock });
  clock += 1_000;
  tracker.dispatch({ t: "tool_ended", at: clock });
  const snapAfterTool = sharedMod.LiveSpeedSnapshotSchema.parse(ledger.buildSnapshot(clock + 500, 30, [tracker]));
  const rowAfterTool = snapAfterTool.agents[0]!;
  assert.equal(rowAfterTool.lastActiveAt, clock);
  assert.equal(rowAfterTool.lastOutputAt, lastTextAt);
  assert.deepEqual(sharedMod.resolveAgentDisplayRate(rowAfterTool, snapAfterTool.generatedAt), {
    rate: 0,
    mode: "idle",
  });
  assert.deepEqual(sharedMod.resolveHeadlineRate(snapAfterTool), { rate: 0, mode: "idle" });
});

test("active running agents sort ahead of silent running agents and stale native-log decode rates expire", () => {
  const base = Date.parse("2026-12-14T04:00:00.000Z");
  const ledger = new ledgerMod.UnifiedSpeedLedger(base);

  // Stale running Pi session whose last call finished 30s ago at 200 tok/s
  ledger.updateDirectory({
    agentId: "pi-stale",
    sessionId: "pi-stale-s1",
    workspaceId: "ws-1",
    provider: "pi",
    model: "Qwen4-35B-A3B",
    title: "Pi Stale",
    status: "running",
  });
  ledger.upsertCall(
    {
      key: "native:pi:stale",
      provider: "pi",
      source: "native-log",
      sessionId: "pi-stale-s1",
      parentSessionId: null,
      agentId: null,
      model: "Qwen4-35B-A3B",
      start: base - 40_000,
      at: base - 30_000,
      input: 400,
      cacheRead: 0,
      cacheWrite: 0,
      output: 2_000,
    },
    base,
  );

  // Fresh running Pi session whose last call finished 2s ago at 80 tok/s
  ledger.updateDirectory({
    agentId: "pi-fresh",
    sessionId: "pi-fresh-s1",
    workspaceId: "ws-1",
    provider: "pi",
    model: "Qwen4-35B-A3B",
    title: "Pi Fresh",
    status: "running",
  });
  ledger.upsertCall(
    {
      key: "native:pi:fresh",
      provider: "pi",
      source: "native-log",
      sessionId: "pi-fresh-s1",
      parentSessionId: null,
      agentId: null,
      model: "Qwen4-35B-A3B",
      start: base - 12_000,
      at: base - 2_000,
      input: 400,
      cacheRead: 0,
      cacheWrite: 0,
      output: 800,
    },
    base,
  );

  const snap = sharedMod.LiveSpeedSnapshotSchema.parse(ledger.buildSnapshot(base, 30, []));
  assert.equal(snap.agents[0]!.agentId, "pi-fresh", "actively outputting agent sorts ahead of silent running agent");
  assert.equal(snap.agents[1]!.agentId, "pi-stale");
  assert.deepEqual(sharedMod.resolveAgentDisplayRate(snap.agents[0]!, snap.generatedAt), { rate: 64, mode: "live" });
  assert.deepEqual(sharedMod.resolveAgentDisplayRate(snap.agents[1]!, snap.generatedAt), { rate: 0, mode: "idle" });
  assert.deepEqual(sharedMod.resolveHeadlineRate(snap), { rate: 64, mode: "live" });
});

test("zero-output usage update after silence does not revive expired liveTokPerSec or headline rate", () => {
  const start = Date.parse("2026-12-14T05:00:00.000Z");
  let clock = start;
  const ledger = new ledgerMod.UnifiedSpeedLedger(start);

  const tracker = new turnSpeedMod.AgentTurnTracker(
    { agentId: "agy-zero-usage", provider: "antigravity", model: "gemini-4-neon", title: "Zero Usage" },
    {
      charsPerToken: () => 3.6,
      learnedCharsPerToken: () => undefined,
      onCalibration: () => {},
      now: () => clock,
    },
  );

  tracker.dispatch({ t: "turn_started", at: clock, turnId: "t1" });
  clock += 100;
  tracker.dispatch({ t: "text", at: clock, key: "m1", text: "a".repeat(36), kind: "visible" });
  clock += 500;
  tracker.dispatch({ t: "text", at: clock, key: "m1", text: "a".repeat(126), kind: "visible" });
  const lastOutputAt = clock;

  // After 7s of silence (> 6s bridge), an input-only usage update (output delta = 0) arrives
  clock = lastOutputAt + 7_000;
  tracker.dispatch({ t: "usage", at: clock, usage: { input: 2_000, cached: 500, ctxUsed: 2_500, output: 0 } });

  assert.equal(tracker.liveTokPerSec(3, clock), null);
  assert.equal(ledger.buildSummary(clock, [tracker]).liveRate, 3.5);
  clock = lastOutputAt + 10_000;
  const snap = sharedMod.LiveSpeedSnapshotSchema.parse(ledger.buildSnapshot(clock, 30, [tracker]));
  const row = snap.agents[0]!;
  assert.equal(row.lastOutputAt, lastOutputAt);
  assert.equal(row.liveTokPerSec, null);
  assert.equal(snap.now.liveTokPerSec, 0);
  assert.deepEqual(sharedMod.resolveAgentDisplayRate(row, snap.generatedAt), { rate: 0, mode: "idle" });
  assert.deepEqual(sharedMod.resolveHeadlineRate(snap), { rate: 0, mode: "idle" });
  assert.equal(sharedMod.isAgentActivelyOutputting(row, snap.generatedAt), false);
});

test("resuming text after 48 minutes of silence does not drag old unclosed output into 10m totals or silent buckets", () => {
  const start = Date.parse("2026-12-14T05:10:00.000Z");
  let clock = start;
  const ledger = new ledgerMod.UnifiedSpeedLedger(start);

  const tracker = new turnSpeedMod.AgentTurnTracker(
    { agentId: "agy-resume", provider: "antigravity", model: "gemini-4-neon", title: "Resume After Wait" },
    {
      charsPerToken: () => 3.6,
      learnedCharsPerToken: () => undefined,
      onCalibration: () => {},
      now: () => clock,
    },
  );

  // Burst 1: 1,000 tokens (3,600 chars) over 4s
  tracker.dispatch({ t: "turn_started", at: clock, turnId: "t-long" });
  clock += 1_000;
  tracker.dispatch({ t: "text", at: clock, key: "m1", text: "a".repeat(1_800), kind: "visible" });
  clock += 4_000;
  tracker.dispatch({ t: "text", at: clock, key: "m1", text: "a".repeat(3_600), kind: "visible" });

  // 48 minutes of silence, then Burst 2: 10 tokens (36 chars)
  clock += 48 * 60_000;
  tracker.dispatch({ t: "text", at: clock, key: "m2", text: "b".repeat(36), kind: "visible" });

  // 30m window: only Burst 2 (10 tok) is inside the window and inside output10m
  const snap30 = sharedMod.LiveSpeedSnapshotSchema.parse(ledger.buildSnapshot(clock, 30, [tracker]));
  assert.equal(snap30.agents[0]!.output10m, 10);
  assert.equal(snap30.providers[0]!.outputWindow, 10);
  assert.equal(snap30.buckets.at(-1)!.outputTokens, 10);
  assert.equal(
    snap30.buckets.slice(0, -1).reduce((sum, b) => sum + b.outputTokens, 0),
    0,
    "silent 30m buckets before resumption must remain 0",
  );

  // 60m window: Burst 1 (1,000 tok) stays at t=0..5s, Burst 2 (10 tok) at t=48m, silent gap buckets are all 0
  const snap60 = sharedMod.LiveSpeedSnapshotSchema.parse(ledger.buildSnapshot(clock, 60, [tracker]));
  assert.equal(snap60.agents[0]!.output10m, 10);
  assert.equal(snap60.providers[0]!.outputWindow, 1_010);
  const nonZeroBuckets = snap60.buckets.filter((b) => b.outputTokens > 0);
  assert.equal(nonZeroBuckets.length, 2, `expected exactly 2 non-zero buckets, got ${nonZeroBuckets.length}`);
  assert.equal(nonZeroBuckets[0]!.outputTokens, 1_000);
  assert.equal(nonZeroBuckets[1]!.outputTokens, 10);
});

test("collector preserves open waits across duplicate start / stale end and syncs pre-ready permission wait on seed", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "live-speed-waits-"));
  const originalDir = process.env.PASEO_PLUS_DATA_DIR;
  process.env.PASEO_PLUS_DATA_DIR = dir;
  t.after(async () => {
    if (originalDir === undefined) delete process.env.PASEO_PLUS_DATA_DIR;
    else process.env.PASEO_PLUS_DATA_DIR = originalDir;
    await rm(dir, { recursive: true, force: true });
  });

  const base = Date.parse("2026-12-14T06:00:00.000Z");
  let clock = base;
  t.mock.method(Date, "now", () => clock);
  t.mock.method(nativeMod.NativeLogTailer.prototype, "poll", async () => false);

  const hooks = new Map<string, (event: unknown, context: unknown) => Promise<void>>();
  let watchHandler:
    | ((input: { windowMinutes: 30 | 60 }, ctx: { paseo: unknown; push: (s: unknown) => Promise<void>; signal: AbortSignal }) => void)
    | null = null;
  const server = {
    addHook(name: string, handler: (event: unknown, context: unknown) => Promise<void>) {
      hooks.set(name, handler);
      return () => hooks.delete(name);
    },
    handle(contract: { name?: string }, handler: unknown) {
      if (contract?.name === "livespeed.updates") {
        watchHandler = handler as typeof watchHandler;
      }
    },
  } as unknown as PluginServerContext;

  const agent = {
    id: "agy-race",
    provider: "antigravity",
    model: "gemini-4-neon",
    title: "Wait Race",
    status: "running",
    activeTurn: { turnId: "turn-curr", startedAt: new Date(base).toISOString() },
    pendingPermissions: [{ id: "perm-1" }],
  };
  let timeline: (event: unknown) => void = () => assert.fail("timeline listener missing");
  let resolveReady!: () => void;
  const readyPromise = new Promise<void>((resolve) => {
    resolveReady = resolve;
  });

  let resolveSubscribed!: () => void;
  const subscribedPromise = new Promise<void>((resolve) => {
    resolveSubscribed = resolve;
  });
  let resolveRefreshed!: () => void;
  const refreshedPromise = new Promise<void>((resolve) => {
    resolveRefreshed = resolve;
  });

  const paseo = {
    agents: {
      list: async () => ({ entries: [{ agent }], subscription: { release: async () => {} } }),
      subscribe: () => () => {},
      ref: () => ({
        refresh: async () => {
          resolveRefreshed();
          return { agent };
        },
        subscribe: () => () => {},
        timeline: {
          subscribe(listener: typeof timeline) {
            timeline = listener;
            resolveSubscribed();
            return Object.assign(() => {}, { ready: readyPromise });
          },
        },
      }),
    },
  };

  const cleanup = registerLiveSpeed(server);
  const snapshots: Array<ReturnType<typeof sharedMod.LiveSpeedSnapshotSchema.parse>> = [];
  const abort = new AbortController();

  const subscribeOnce = async () => {
    const controller = new AbortController();
    const got = new Promise<ReturnType<typeof sharedMod.LiveSpeedSnapshotSchema.parse>>((resolve) => {
      watchHandler!(
        { windowMinutes: 30 },
        {
          paseo,
          signal: controller.signal,
          push: async (snap) => {
            const parsed = sharedMod.LiveSpeedSnapshotSchema.parse(snap);
            snapshots.push(parsed);
            controller.abort();
            resolve(parsed);
          },
        },
      );
    });
    return got;
  };

  try {
    // Start feed subscription (attaches observer while readyPromise is still pending)
    watchHandler!(
      { windowMinutes: 30 },
      { paseo, signal: abort.signal, push: async () => {} },
    );
    await subscribedPromise;

    // Events arrive BEFORE timelineSub.ready resolves (tracker is still idle)
    clock = base + 500;
    timeline({ event: { type: "permission_requested", request: { id: "perm-1" } } });
    timeline({ event: { type: "timeline", item: { type: "tool_call", callId: "tool-1", name: "run_command", status: "running" } } });
    timeline({ event: { type: "timeline", item: { type: "tool_call", callId: "sub-1", name: "sub_agent", status: "running" } } });

    // Now ready resolves -> reconcileAgentSnapshot seeds turn_started + restores permission, tool, and delegated waits
    clock = base + 1_000;
    resolveReady();
    await refreshedPromise;
    await setImmediate();

    const snapSeeded = await subscribeOnce();
    assert.equal(snapSeeded.agents[0]!.waiting, "permission", "pre-ready permission wait must be synced on seed");

    // Duplicate turn_started for same turnId and stale turn_completed for old turnId MUST NOT clear wait sets
    clock = base + 1_500;
    timeline({ event: { type: "turn_started", turnId: "turn-curr" } });
    timeline({ event: { type: "turn_completed", turnId: "turn-prev" } });
    await hooks.get("agent.turn.before")!({ agent, turnId: "turn-curr" }, { paseo });

    // Resolving permission, delegated call, and tool call must cleanly exit all waits
    clock = base + 2_000;
    timeline({ event: { type: "permission_resolved", requestId: "perm-1" } });
    const snapDelegated = await subscribeOnce();
    assert.equal(snapDelegated.agents[0]!.waiting, "delegated");

    clock = base + 2_500;
    timeline({ event: { type: "timeline", item: { type: "tool_call", callId: "sub-1", name: "sub_agent", status: "completed" } } });
    const snapTool = await subscribeOnce();
    assert.equal(snapTool.agents[0]!.waiting, "tool");

    clock = base + 3_000;
    timeline({ event: { type: "timeline", item: { type: "tool_call", callId: "tool-1", name: "run_command", status: "completed" } } });
    const snapCleared = await subscribeOnce();
    assert.equal(snapCleared.agents[0]!.waiting, null, "all waits must clear once open calls finish");

    // Subsequent text streaming must resume live speed normally (never stuck at 0)
    clock = base + 3_500;
    timeline({ event: { type: "timeline", item: { type: "assistant_message", messageId: "m1", text: "a".repeat(180) } } });
    clock = base + 4_000;
    timeline({ event: { type: "timeline", item: { type: "assistant_message", messageId: "m1", text: "a".repeat(360) } } });

    const snapLive = await subscribeOnce();
    const liveRow = snapLive.agents[0]!;
    assert.equal(liveRow.waiting, null);
    assert.equal(liveRow.liveTokPerSec, 10);
    assert.equal(sharedMod.resolveAgentDisplayRate(liveRow, snapLive.generatedAt).mode, "live");
  } finally {
    abort.abort();
    await cleanup();
  }
});

test("settled usage, turn_completed with usage, and turn_completed without usage preserve segmented burst windows", async (t) => {
  for (const mode of ["usage-mid-turn", "turn-ended-with-usage", "turn-ended-no-usage"] as const) {
    const dir = await mkdtemp(join(tmpdir(), `live-speed-settle-${mode}-`));
    const originalDir = process.env.PASEO_PLUS_DATA_DIR;
    process.env.PASEO_PLUS_DATA_DIR = dir;
    try {
      const base = Date.parse("2026-12-14T06:00:00.000Z");
      let clock = base;
      const nowMock = t.mock.method(Date, "now", () => clock);
      const pollMock = t.mock.method(nativeMod.NativeLogTailer.prototype, "poll", async () => false);

      let watchHandler:
        | ((input: { windowMinutes: 30 | 60 }, ctx: { paseo: unknown; push: (s: unknown) => Promise<void>; signal: AbortSignal }) => void)
        | null = null;
      const server = {
        addHook: () => () => {},
        handle(contract: { name?: string }, handler: unknown) {
          if (contract?.name === "livespeed.updates") watchHandler = handler as typeof watchHandler;
        },
      } as unknown as PluginServerContext;

      const agent = {
        id: `agy-${mode}`,
        provider: "antigravity",
        model: "gemini-4-neon",
        title: `Settle ${mode}`,
        status: "running",
        activeTurn: { turnId: "t1", startedAt: new Date(base).toISOString() },
      };
      let timeline: (event: unknown) => void = () => assert.fail("timeline listener missing");
      let update: (event: unknown) => void = () => assert.fail("snapshot listener missing");
      let resolveSubscribed!: () => void;
      const subscribedPromise = new Promise<void>((resolve) => {
        resolveSubscribed = resolve;
      });
      const paseo = {
        agents: {
          list: async () => ({ entries: [{ agent }], subscription: { release: async () => {} } }),
        subscribe(listener: typeof update) {
          update = listener;
          return () => {};
        },
          ref: () => ({
            refresh: async () => ({ agent }),
            timeline: {
              subscribe(listener: typeof timeline) {
                timeline = listener;
                resolveSubscribed();
                return Object.assign(() => {}, { ready: Promise.resolve() });
              },
            },
          }),
        },
      };

      const cleanup = registerLiveSpeed(server);
      const abort = new AbortController();
      const snapFor = (windowMinutes: 30 | 60) =>
        new Promise<ReturnType<typeof sharedMod.LiveSpeedSnapshotSchema.parse>>((resolve) => {
          const controller = new AbortController();
          watchHandler!(
            { windowMinutes },
            {
              paseo,
              signal: controller.signal,
              push: async (snap) => {
                controller.abort();
                resolve(sharedMod.LiveSpeedSnapshotSchema.parse(snap));
              },
            },
          );
        });

      try {
        watchHandler!({ windowMinutes: 30 }, { paseo, signal: abort.signal, push: async () => {} });
        await subscribedPromise;
        await setImmediate();

        // Full turn: Burst 1 = 1,000 tok (3,600 chars) over 4s, then 48m silence, then Burst 2 = 10 tok (36 chars)
        clock = base + 1_000;
        timeline({ event: { type: "turn_started", turnId: "t-seg" } });
        clock = base + 2_000;
        timeline({ event: { type: "timeline", item: { type: "assistant_message", messageId: "m1", text: "a".repeat(1_800) } } });
        clock = base + 6_000;
        timeline({ event: { type: "timeline", item: { type: "assistant_message", messageId: "m1", text: "a".repeat(3_600) } } });

        clock = base + 6_000 + 48 * 60_000;
        timeline({ event: { type: "timeline", item: { type: "assistant_message", messageId: "m2", text: "b".repeat(36) } } });

        // Settle via each of the 3 paths
        clock += 500;
        if (mode === "usage-mid-turn") {
          update({ kind: "upsert", agent: { ...agent, status: "running", lastUsage: { outputTokens: 1_010 } } });
        } else if (mode === "turn-ended-with-usage") {
          timeline({ event: { type: "turn_completed", turnId: "t-seg", usage: { outputTokens: 1_010 } } });
        } else {
          timeline({ event: { type: "turn_completed", turnId: "t-seg" } });
        }

        const snap30 = await snapFor(30);
        assert.equal(snap30.agents[0]!.output10m, 10, `${mode}: output10m must stay 10 after settlement`);
        assert.equal(snap30.providers[0]!.outputWindow, 10, `${mode}: 30m outputWindow must stay 10`);
        assert.equal(snap30.providers[0]!.callsWindow, 1, `${mode}: call count must remain 1`);
        assert.equal(snap30.buckets.at(-1)!.outputTokens, 10, `${mode}: latest bucket holds 10`);
        assert.equal(
          snap30.buckets.slice(0, -1).reduce((sum, b) => sum + b.outputTokens, 0),
          0,
          `${mode}: all prior 30m silent buckets must stay 0`,
        );

        const snap60 = await snapFor(60);
        assert.equal(snap60.agents[0]!.output10m, 10, `${mode}: 60m view output10m must stay 10`);
        assert.equal(snap60.providers[0]!.outputWindow, 1_010, `${mode}: 60m outputWindow conserves 1010`);
        const nonZero = snap60.buckets.filter((b) => b.outputTokens > 0);
        assert.equal(nonZero.length, 2, `${mode}: exactly 2 non-zero buckets in 60m view`);
        assert.equal(nonZero[0]!.outputTokens, 1_000, `${mode}: burst 1 stays at original bucket`);
        assert.equal(nonZero[1]!.outputTokens, 10, `${mode}: burst 2 stays at latest bucket`);
      } finally {
        abort.abort();
        await cleanup();
        nowMock.mock.restore();
        pollMock.mock.restore();
      }
    } finally {
      if (originalDir === undefined) delete process.env.PASEO_PLUS_DATA_DIR;
      else process.env.PASEO_PLUS_DATA_DIR = originalDir;
      await rm(dir, { recursive: true, force: true });
    }
  }
});

test("liveSpans compaction conserves all in-window output, preserves sliding-window accuracy, and enforces hard bound", () => {
  const start = Date.parse("2026-12-14T07:00:00.000Z");
  let clock = start;
  const ledger = new ledgerMod.UnifiedSpeedLedger(start);

  const tracker = new turnSpeedMod.AgentTurnTracker(
    { agentId: "agy-compact", provider: "antigravity", model: "gemini-4-neon", title: "Compact Spans" },
    {
      charsPerToken: () => 3.6,
      learnedCharsPerToken: () => undefined,
      onCalibration: () => {},
      now: () => clock,
    },
  );

  tracker.dispatch({ t: "turn_started", at: clock, turnId: "t-compact" });

  // First second: 1,000 tokens; then 360 more 1s-spaced 10-token spans interrupted by tools
  tracker.dispatch({ t: "text", at: start, key: "m-0", text: "x".repeat(3_600), kind: "visible" });
  tracker.dispatch({ t: "tool_started", at: start + 100 });
  tracker.dispatch({ t: "tool_ended", at: start + 200 });

  for (let i = 1; i <= 360; i++) {
    clock = start + i * 1_000;
    tracker.dispatch({ t: "text", at: clock, key: `m-${i}`, text: "x".repeat(36), kind: "visible" });
    tracker.dispatch({ t: "tool_started", at: clock + 100 });
    tracker.dispatch({ t: "tool_ended", at: clock + 200 });

    if (i === 358 || i === 359 || i === 360) {
      const expected = 1_000 + i * 10;
      const snap = sharedMod.LiveSpeedSnapshotSchema.parse(ledger.buildSnapshot(clock + 300, 30, [tracker]));
      const bucketTotal = snap.buckets.reduce((sum, b) => sum + b.outputTokens, 0);
      assert.equal(snap.agents[0]!.output10m, expected, `at ${i + 1} spans: output10m must conserve ${expected}`);
      assert.equal(snap.providers[0]!.outputWindow, expected, `at ${i + 1} spans: outputWindow must conserve ${expected}`);
      assert.equal(bucketTotal, expected, `at ${i + 1} spans: bucket sum must conserve ${expected}`);
    }
  }

  // Sliding window cut at start + 5s (inside the first 10s bucket): excludes t=0..4s (1000 + 40), leaves exactly 3560
  const min10CutNow = start + 5_000 + 600_000;
  const snapCut = sharedMod.LiveSpeedSnapshotSchema.parse(ledger.buildSnapshot(min10CutNow, 30, [tracker]));
  assert.equal(snapCut.agents[0]!.output10m, 3_560, "min10 cut inside first 10s bucket must remain exact (3560)");

  // Adversarial high-frequency bursts across 65+ minutes: stays strictly bounded <= 960 spans and conserves all in-window tokens
  const stressBase = Date.parse("2026-12-14T10:00:00.000Z");
  let stressClock = stressBase;
  const stressLedger = new ledgerMod.UnifiedSpeedLedger(stressBase);
  const stress = new turnSpeedMod.AgentTurnTracker(
    { agentId: "agy-stress", provider: "antigravity", model: "gemini-4-neon", title: "Stress" },
    {
      charsPerToken: () => 3.6,
      learnedCharsPerToken: () => undefined,
      onCalibration: () => {},
      now: () => stressClock,
    },
  );
  stress.dispatch({ t: "turn_started", at: stressBase, turnId: "t-stress" });
  // 2 bursts per second for 12 minutes = 1,440 spans (forces compaction across both 10s old and 1s recent tiers)
  for (let i = 0; i < 1_440; i++) {
    stressClock = stressBase + i * 500;
    stress.dispatch({ t: "text", at: stressClock, key: `s-${i}`, text: "y".repeat(36), kind: "visible" });
    stress.dispatch({ t: "tool_started", at: stressClock + 50 });
    stress.dispatch({ t: "tool_ended", at: stressClock + 100 });
  }
  assert.ok(stress.liveSpans().length <= 960, `expected bounded liveSpans <= 960, got ${stress.liveSpans().length}`);
  const stressSnap = sharedMod.LiveSpeedSnapshotSchema.parse(stressLedger.buildSnapshot(stressClock + 200, 30, [stress]));
  assert.equal(stressSnap.providers[0]!.outputWindow, 14_400, "compaction across 1,440 spans must conserve 100% of tokens");
  assert.equal(
    stressSnap.buckets.reduce((sum, b) => sum + b.outputTokens, 0),
    14_400,
  );
});

test("seeded text remains visible and bounded between cumulative usage updates", () => {
  const tracker = new turnSpeedMod.AgentTurnTracker(
    { agentId: "seed-limit", provider: "antigravity" },
    { charsPerToken: () => 3.6, learnedCharsPerToken: () => undefined, onCalibration: () => {} },
  );
  tracker.dispatch({ t: "turn_started", at: 0, observedFrom: 1 });
  for (let i = 1; i <= 1440; i++) {
    const at = i * 250;
    tracker.dispatch({ t: "text", at, key: String(i), text: "a".repeat(36) });
    assert.ok(tracker.liveSpans().length <= 960);
    tracker.dispatch({ t: "usage", at: at + 1, usage: { output: 1000 + i * 10 } });
    const spans = tracker.liveSpans();
    assert.ok(spans.length <= 960);
    assert.equal(spans.reduce((sum, span) => sum + span.chars, 0), i * 36);
  }
});

test("seeded turns, mixed unattributed usage, >65m expired spans, and single-span pre-text silence preserve accurate settlement windows", async (t) => {
  async function runCollectorScenario(
    name: string,
    fn: (ctx: {
      base: number;
      setClock: (v: number) => void;
      emit: (event: unknown) => void;
      pushAgent: (patch: Record<string, unknown>) => void;
      snapFor: (windowMinutes: 30 | 60) => Promise<ReturnType<typeof sharedMod.LiveSpeedSnapshotSchema.parse>>;
    }) => Promise<void>,
    initialAgentPatch: Record<string, unknown> = {},
    verifySaved?: (state: PersistedLiveSpeed, at: number) => void,
  ) {
    const dir = await mkdtemp(join(tmpdir(), `live-speed-edge-${name}-`));
    const originalDir = process.env.PASEO_PLUS_DATA_DIR;
    process.env.PASEO_PLUS_DATA_DIR = dir;
    const base = Date.parse("2026-12-14T11:00:00.000Z");
    let clock = base;
    const nowMock = t.mock.method(Date, "now", () => clock);
    const pollMock = t.mock.method(nativeMod.NativeLogTailer.prototype, "poll", async () => false);
    try {
      let watchHandler:
        | ((input: { windowMinutes: 30 | 60 }, ctx: { paseo: unknown; push: (s: unknown) => Promise<void>; signal: AbortSignal }) => void)
        | null = null;
      const server = {
        addHook: () => () => {},
        handle(contract: { name?: string }, handler: unknown) {
          if (contract?.name === "livespeed.updates") watchHandler = handler as typeof watchHandler;
        },
      } as unknown as PluginServerContext;

      const agent = {
        id: `agy-${name}`,
        provider: "antigravity",
        model: "gemini-4-neon",
        title: `Edge ${name}`,
        status: "running",
        activeTurn: { turnId: "t-seed", startedAt: new Date(base).toISOString() },
        ...initialAgentPatch,
      };
      let timeline: (event: unknown) => void = () => assert.fail("timeline listener missing");
      let update: (event: unknown) => void = () => assert.fail("snapshot listener missing");
      let resolveSubscribed!: () => void;
      const subscribedPromise = new Promise<void>((resolve) => {
        resolveSubscribed = resolve;
      });
      let resolveRefreshed!: () => void;
      const refreshedPromise = new Promise<void>((resolve) => {
        resolveRefreshed = resolve;
      });
      const paseo = {
        agents: {
          list: async () => ({ entries: [{ agent }], subscription: { release: async () => {} } }),
        subscribe(listener: typeof update) {
          update = listener;
          return () => {};
        },
          ref: () => ({
            refresh: async () => {
              resolveRefreshed();
              return { agent };
            },
            timeline: {
              subscribe(listener: typeof timeline) {
                timeline = listener;
                resolveSubscribed();
                return Object.assign(() => {}, { ready: Promise.resolve() });
              },
            },
          }),
        },
      };

      const cleanup = registerLiveSpeed(server);
      const abort = new AbortController();
      const snapFor = (windowMinutes: 30 | 60) =>
        new Promise<ReturnType<typeof sharedMod.LiveSpeedSnapshotSchema.parse>>((resolve) => {
          const controller = new AbortController();
          watchHandler!(
            { windowMinutes },
            {
              paseo,
              signal: controller.signal,
              push: async (snap) => {
                controller.abort();
                resolve(sharedMod.LiveSpeedSnapshotSchema.parse(snap));
              },
            },
          );
        });
      try {
        watchHandler!({ windowMinutes: 30 }, { paseo, signal: abort.signal, push: async () => {} });
        await subscribedPromise;
        await refreshedPromise;
        await setImmediate();
        await fn({
          base,
          setClock: (v) => {
            clock = v;
          },
          emit: (event) => timeline({ event }),
          pushAgent: (patch) => update({ kind: "upsert", agent: { ...agent, ...patch } }),
          snapFor,
        });
      } finally {
        abort.abort();
        await cleanup();
      }
      if (verifySaved) verifySaved(JSON.parse(await readFile(join(dir, "live-speed.json"), "utf8")), clock);
    } finally {
      nowMock.mock.restore();
      pollMock.mock.restore();
      if (originalDir === undefined) delete process.env.PASEO_PLUS_DATA_DIR;
      else process.env.PASEO_PLUS_DATA_DIR = originalDir;
      await rm(dir, { recursive: true, force: true });
    }
  }

  await t.test("reasoning blocks stay distinct across interleaved ids, tools and usage boundaries", async () => {
    await runCollectorScenario("reasoning", async ({ base, setClock, emit, pushAgent, snapFor }) => {
      const thought = (text: string, id?: string) => emit({ type: "timeline", item: { type: "reasoning", text, id } });
      emit({ type: "turn_started", turnId: "thought" });
      thought("a".repeat(37), "a");
      thought("b".repeat(37), "b");
      thought("a".repeat(74), "a");
      thought("a".repeat(73) + "!", "a");
      thought("c".repeat(37));
      emit({ type: "timeline", item: { type: "tool_call", callId: "x", status: "running" } });
      setClock(base + 1_000);
      emit({ type: "timeline", item: { type: "tool_call", callId: "x", status: "completed" } });
      thought("d".repeat(37));
      assert.equal((await snapFor(30)).agents[0]!.lastOutputTokens, 50);
      setClock(base + 2_000);
      pushAgent({ lastUsage: { outputTokens: 50 } });
      thought("e".repeat(37));
      assert.equal((await snapFor(30)).agents[0]!.lastOutputTokens, 60);
    });
  });

  for (const count of [1, 1440]) {
    await t.test(`seeded usage preserves visible output across settlement and disk reload (${count} bursts)`, async () => {
      const expected = count * 10;
      const total = expected + 1000;
      function check(snap: ReturnType<typeof sharedMod.LiveSpeedSnapshotSchema.parse>, settled: boolean) {
        assert.equal(snap.agents[0]!.output10m, settled ? total : expected);
        assert.equal(snap.providers[0]!.outputWindow, settled ? total : expected);
        assert.equal(snap.buckets.reduce((sum, bucket) => sum + bucket.outputTokens, 0), expected);
      }
      await runCollectorScenario(`seed-${count}`, async ({ base, setClock, emit, pushAgent, snapFor }) => {
        for (let i = 1; i <= count; i++) {
          setClock(base + 1000 + i * 250);
          emit({ type: "timeline", item: { type: "assistant_message", messageId: String(i), text: "a".repeat(36) } });
          if (count > 1) pushAgent({ lastUsage: { outputTokens: 1000 + i * 10 } });
        }
        setClock(base + 2000 + count * 250);
        check(await snapFor(30), false);
        emit({ type: "turn_completed", turnId: "t-seed", usage: { outputTokens: total } });
        check(await snapFor(30), true);
      }, {}, (saved, at) => {
        assert.equal(saved.liveCalls.length, 1);
        const call = saved.liveCalls[0]!;
        assert.equal(call.output, total);
        assert.ok(call.spans && call.spans.length <= 960);
        assert.ok(call.untimed && call.untimed.reduce((sum, u) => sum + u.output, 0) === 1000);
        const restored = new ledgerMod.UnifiedSpeedLedger(at);
        restored.hydrateFromDisk(saved, at);
        check(restored.buildSnapshot(at, 30, []), true);
      });
    });
  }

  // 1. Seeded mid-turn (partial = true): 1000 tok, 48m silence, 10 tok, ends WITH usage -> output10m stays 10
  await runCollectorScenario("seeded-usage", async ({ base, setClock, emit, snapFor }) => {
    setClock(base + 1_000);
    emit({ type: "timeline", item: { type: "assistant_message", messageId: "m1", text: "a".repeat(1_800) } });
    setClock(base + 5_000);
    emit({ type: "timeline", item: { type: "assistant_message", messageId: "m1", text: "a".repeat(3_600) } });
    setClock(base + 5_000 + 48 * 60_000);
    emit({ type: "timeline", item: { type: "assistant_message", messageId: "m2", text: "b".repeat(36) } });
    setClock(base + 5_500 + 48 * 60_000);
    emit({ type: "turn_completed", turnId: "t-seed", usage: { outputTokens: 1_010 } });

    const snap30 = await snapFor(30);
    assert.equal(snap30.agents[0]!.output10m, 10, "seeded turn with usage must keep output10m at 10");
    assert.equal(snap30.buckets.at(-1)!.outputTokens, 10);
    const snap60 = await snapFor(60);
    const nonZero = snap60.buckets.filter((b) => b.outputTokens > 0);
    assert.equal(nonZero.length, 2);
    assert.equal(nonZero[0]!.outputTokens, 1_000);
    assert.equal(nonZero[1]!.outputTokens, 10);
  });

  // 2. Mixed unattributed usage (100 hidden tok) + 1000 tok + 48m silence + 10 tok, ends WITHOUT usage
  await runCollectorScenario("mixed-unattr", async ({ base, setClock, emit, pushAgent, snapFor }) => {
    setClock(base + 1_000);
    emit({ type: "turn_started", turnId: "t-mix" });
    setClock(base + 1_500);
    emit({ type: "timeline", item: { type: "assistant_message", messageId: "h", text: "ok" } });
    setClock(base + 2_000);
    pushAgent({ status: "running", lastUsage: { outputTokens: 100 } });
    setClock(base + 3_000);
    emit({ type: "timeline", item: { type: "assistant_message", messageId: "m1", text: "a".repeat(3_600) } });
    setClock(base + 3_000 + 48 * 60_000);
    emit({ type: "timeline", item: { type: "assistant_message", messageId: "m2", text: "b".repeat(36) } });
    setClock(base + 3_500 + 48 * 60_000);
    emit({ type: "turn_completed", turnId: "t-mix" });

    const snap30 = await snapFor(30);
    assert.equal(snap30.agents[0]!.output10m, 10, "mixed unattributed + observed must keep output10m at 10");
    assert.equal(snap30.buckets.at(-1)!.outputTokens, 10);
  });

  // 3. Expired >65m span (1000 tok) dropped during compaction -> settlement must NOT reallocate it to recent spans
  await runCollectorScenario("expired-weight", async ({ base, setClock, emit, snapFor }) => {
    setClock(base + 1_000);
    emit({ type: "turn_started", turnId: "t-exp" });
    setClock(base + 2_000);
    emit({ type: "timeline", item: { type: "assistant_message", messageId: "old", text: "a".repeat(3_600) } });

    // Jump 66 minutes forward and emit 605 spans (forces compaction that drops the >65m old span into droppedLiveChars)
    const resumeAt = base + 2_000 + 66 * 60_000;
    for (let i = 0; i < 605; i++) {
      const tAt = resumeAt + i * 500;
      setClock(tAt);
      emit({ type: "timeline", item: { type: "assistant_message", messageId: `r-${i}`, text: "b".repeat(36) } });
      emit({ type: "timeline", item: { type: "tool_call", callId: `c-${i}`, name: "run_command", status: "running" } });
      setClock(tAt + 50);
      emit({ type: "timeline", item: { type: "tool_call", callId: `c-${i}`, name: "run_command", status: "completed" } });
    }
    setClock(resumeAt + 605 * 500 + 500);
    emit({ type: "turn_completed", turnId: "t-exp", usage: { outputTokens: 1_000 + 605 * 10 } });

    const snap30 = await snapFor(30);
    assert.equal(snap30.agents[0]!.output10m, 6_050, "expired >65m output must NOT be reallocated to recent 10m");
    assert.equal(snap30.providers[0]!.outputWindow, 6_050, "expired >65m output must NOT inflate 30m outputWindow");
  });

  // 4. Single-span output after 48m pre-text silence, ended WITHOUT usage 500ms later
  await runCollectorScenario("pre-text-silence", async ({ base, setClock, emit, snapFor }) => {
    setClock(base + 1_000);
    emit({ type: "turn_started", turnId: "t-pre" });
    const burstAt = base + 1_000 + 48 * 60_000;
    setClock(burstAt);
    emit({ type: "timeline", item: { type: "assistant_message", messageId: "m1", text: "a".repeat(1_800) } });
    setClock(burstAt + 500);
    emit({ type: "timeline", item: { type: "assistant_message", messageId: "m1", text: "a".repeat(3_600) } });
    setClock(burstAt + 1_000);
    emit({ type: "turn_completed", turnId: "t-pre" });

    const snap30 = await snapFor(30);
    const nonZero = snap30.buckets.filter((b) => b.outputTokens > 0);
    assert.equal(nonZero.length, 1, "single burst after 48m pre-text silence must occupy only 1 bucket");
    assert.equal(nonZero[0]!.outputTokens, 1_000);
    assert.equal(snap30.providers[0]!.outputWindow, 1_000);
  });

  // 5. Zero-text historical unattributed usage (1000 tok at t=0), 48m silence, 36 chars (10 tok) at 48m:
  // all 4 settlement paths must keep output10m === 10, 30m outputWindow === 10, 60m outputWindow === 1010
  for (const settleMode of [
    "no-usage",
    "turn-ended-with-usage",
    "usage-before-end",
    "provisional-then-late-usage",
  ] as const) {
    await runCollectorScenario(`zero-text-unattr-${settleMode}`, async ({ base, setClock, emit, pushAgent, snapFor }) => {
      setClock(base + 1_000);
      emit({ type: "turn_started", turnId: `t-zt-${settleMode}` });
      setClock(base + 2_000);
      pushAgent({ status: "running", lastUsage: { outputTokens: 1_000 } });

      const resumeAt = base + 2_000 + 48 * 60_000;
      setClock(resumeAt);
      emit({ type: "timeline", item: { type: "assistant_message", messageId: "m-last", text: "b".repeat(36) } });

      setClock(resumeAt + 500);
      if (settleMode === "no-usage") {
        emit({ type: "turn_completed", turnId: `t-zt-${settleMode}` });
      } else if (settleMode === "turn-ended-with-usage") {
        emit({ type: "turn_completed", turnId: `t-zt-${settleMode}`, usage: { outputTokens: 1_010 } });
      } else if (settleMode === "usage-before-end") {
        pushAgent({ status: "running", lastUsage: { outputTokens: 1_010 } });
        setClock(resumeAt + 700);
        emit({ type: "turn_completed", turnId: `t-zt-${settleMode}` });
      } else {
        pushAgent({ status: "idle" });
        const snapProv = await snapFor(30);
        assert.equal(snapProv.agents[0]!.output10m, 10, `${settleMode}: provisional output10m must stay 10`);
        setClock(resumeAt + 5_000);
        pushAgent({ status: "idle", lastUsage: { outputTokens: 1_010 } });
      }

      const snap30 = await snapFor(30);
      assert.equal(snap30.agents[0]!.output10m, 10, `${settleMode}: output10m must stay 10`);
      assert.equal(snap30.providers[0]!.outputWindow, 10, `${settleMode}: 30m outputWindow must stay 10`);
      assert.equal(snap30.buckets.at(-1)!.outputTokens, 10, `${settleMode}: latest bucket holds 10`);
      assert.equal(
        snap30.buckets.slice(0, -1).reduce((sum, b) => sum + b.outputTokens, 0),
        0,
        `${settleMode}: silent 30m buckets must stay 0`,
      );

      const snap60 = await snapFor(60);
      assert.equal(snap60.agents[0]!.output10m, 10, `${settleMode}: 60m view output10m must stay 10`);
      assert.equal(snap60.providers[0]!.outputWindow, 1_010, `${settleMode}: 60m outputWindow conserves 1010`);
      const nonZero = snap60.buckets.filter((b) => b.outputTokens > 0);
      assert.equal(nonZero.length, 1, `${settleMode}: untimed 1000 tok must not spike historical buckets`);
      assert.equal(nonZero[0]!.outputTokens, 10);
    });
  }
});

test("hydrateFromDisk and upsertCall strictly reject malformed persisted spans and untimed entries and safely fall back to legacy handling", () => {
  const now = Date.parse("2026-12-14T12:00:00.000Z");
  const ledger = new ledgerMod.UnifiedSpeedLedger(now);
  const baseCall = {
    key: "live:agy:bad:step:0",
    provider: "antigravity",
    source: "live-stream" as const,
    sessionId: "agy",
    parentSessionId: null,
    agentId: "agy",
    model: "gemini-4-neon",
    start: now - 5_000,
    at: now - 1_000,
    input: 100,
    cacheRead: 0,
    cacheWrite: 0,
    output: 100,
  };

  // Corrupt spans and untimed: null entry, float output, sum > call.output, and at > call.at
  const malformedPersisted = {
    version: 1 as const,
    calibrations: {},
    liveCalls: [
      { ...baseCall, key: "bad-null", spans: [null, { start: null, at: now - 1_000, output: 50 }] },
      { ...baseCall, key: "bad-float", spans: [{ start: null, at: now - 1_000, output: 12.5 }] },
      { ...baseCall, key: "bad-over", spans: [{ start: null, at: now - 1_000, output: 150 }] },
      { ...baseCall, key: "bad-future", spans: [{ start: null, at: now, output: 50 }] },
      {
        ...baseCall,
        key: "bad-untimed-over",
        spans: [{ start: null, at: now - 1_000, output: 60 }],
        untimed: [{ at: now - 2_000, output: 50 }],
      },
      {
        ...baseCall,
        key: "bad-untimed-null",
        untimed: [null],
      },
    ] as unknown as PersistedLiveSpeed["liveCalls"],
  };

  ledger.hydrateFromDisk(malformedPersisted, now);
  const snap = sharedMod.LiveSpeedSnapshotSchema.parse(ledger.buildSnapshot(now, 30, []));
  assert.equal(snap.providers[0]!.outputWindow, 560);

  // Subsequent same-key upsert must NOT throw in spansEqual / untimedEqual
  assert.doesNotThrow(() => {
    ledger.upsertCall({ ...baseCall, key: "bad-null", output: 120 }, now);
    ledger.upsertCall({ ...baseCall, key: "bad-untimed-null", output: 120 }, now);
  });
});

test("point-event live spans at exact startAt and min10 left boundaries stay consistent with buckets, and out-of-order text keeps lastOutputAt monotonic", () => {
  const now = Date.parse("2026-12-14T08:30:05.000Z");
  const endBucket = bucketsMod.bucketFloor(now);
  const startAt30 = endBucket - (30 * 6 - 1) * sharedMod.LIVE_SPEED_BUCKET_MS;
  const min10 = now - 600_000;

  // 1. Exact startAt left boundary (1ms span -> validStart returns null -> point event at startAt)
  for (const offset of [-1, 0, 1]) {
    const ledger = new ledgerMod.UnifiedSpeedLedger(now);
    let clock = startAt30 - 10;
    const tracker = new turnSpeedMod.AgentTurnTracker(
      { agentId: `agy-edge-${offset}`, provider: "antigravity", model: "gemini-4-neon", title: "Edge" },
      {
        charsPerToken: () => 3.6,
        learnedCharsPerToken: () => undefined,
        onCalibration: () => {},
        now: () => clock,
      },
    );
    tracker.dispatch({ t: "turn_started", at: startAt30 - 10, turnId: "edge" });
    clock = startAt30 + offset - 1;
    tracker.dispatch({ t: "text", at: clock, key: "m1", text: "a".repeat(180), kind: "visible" });
    clock = startAt30 + offset;
    tracker.dispatch({ t: "text", at: clock, key: "m1", text: "a".repeat(360), kind: "visible" });

    const snap = sharedMod.LiveSpeedSnapshotSchema.parse(ledger.buildSnapshot(now, 30, [tracker]));
    const bucketSum = snap.buckets.reduce((sum, b) => sum + b.outputTokens, 0);
    const expected = offset >= 0 ? 100 : 0;
    assert.equal(snap.providers[0]!.outputWindow, expected, `startAt offset=${offset}: outputWindow`);
    assert.equal(bucketSum, expected, `startAt offset=${offset}: bucketSum`);
  }

  // 2. Exact min10 left boundary (1ms span ending at min10 - 1, min10, min10 + 1)
  for (const offset of [-1, 0, 1]) {
    const ledger = new ledgerMod.UnifiedSpeedLedger(now);
    let clock = min10 - 10;
    const tracker = new turnSpeedMod.AgentTurnTracker(
      { agentId: `agy-m10-${offset}`, provider: "antigravity", model: "gemini-4-neon", title: "M10" },
      {
        charsPerToken: () => 3.6,
        learnedCharsPerToken: () => undefined,
        onCalibration: () => {},
        now: () => clock,
      },
    );
    tracker.dispatch({ t: "turn_started", at: min10 - 10, turnId: "m10" });
    clock = min10 + offset - 1;
    tracker.dispatch({ t: "text", at: clock, key: "m1", text: "a".repeat(180), kind: "visible" });
    clock = min10 + offset;
    tracker.dispatch({ t: "text", at: clock, key: "m1", text: "a".repeat(360), kind: "visible" });

    const snap = sharedMod.LiveSpeedSnapshotSchema.parse(ledger.buildSnapshot(now, 30, [tracker]));
    assert.equal(snap.agents[0]!.output10m, offset >= 0 ? 100 : 0, `min10 offset=${offset}: output10m`);
  }

  // 3. Out-of-order text timestamps (1s -> 11s -> 2s) keep lastOutputAt monotonic at 11s
  const base = Date.parse("2026-12-14T09:00:00.000Z");
  let clock = base;
  const ledger = new ledgerMod.UnifiedSpeedLedger(base);
  const tracker = new turnSpeedMod.AgentTurnTracker(
    { agentId: "agy-ooo", provider: "antigravity", model: "gemini-4-neon", title: "OOO" },
    {
      charsPerToken: () => 3.6,
      learnedCharsPerToken: () => undefined,
      onCalibration: () => {},
      now: () => clock,
    },
  );
  tracker.dispatch({ t: "turn_started", at: base, turnId: "ooo" });
  clock = base + 1_000;
  tracker.dispatch({ t: "text", at: base + 1_000, key: "m1", text: "a".repeat(180), kind: "visible" });
  clock = base + 11_000;
  tracker.dispatch({ t: "text", at: base + 11_000, key: "m2", text: "b".repeat(180), kind: "visible" });
  // Late out-of-order chunk timestamped at 2s arrives at wall clock 11s
  tracker.dispatch({ t: "text", at: base + 2_000, key: "m3", text: "c".repeat(180), kind: "visible" });

  assert.equal(tracker.lastOutputAt(), base + 11_000, "lastOutputAt must stay monotonic");
  const snap = sharedMod.LiveSpeedSnapshotSchema.parse(ledger.buildSnapshot(base + 11_000, 30, [tracker]));
  const row = snap.agents[0]!;
  assert.equal(row.lastOutputAt, base + 11_000);
  assert.ok(sharedMod.resolveAgentDisplayRate(row, snap.generatedAt).rate > 0, "must not falsely report idle at 11s");
  assert.equal(row.output10m, 150, "all 3 out-of-order bursts conserve 150 tokens");
});

test("NativeLogTailer and UnifiedSpeedLedger capture Antigravity /swarm workers, support multi-hop parents, and avoid double-counting live-stream coordinators", async (t) => {
  const home = await mkdtemp(join(await realpath(tmpdir()), "live-speed-agy-swarm-"));
  const dataDir = join(home, "data");
  const agyHome = join(home, "agy");
  const brain = join(agyHome, "brain");
  const originalDataDir = process.env.PASEO_PLUS_DATA_DIR;
  const originalAgyHome = process.env.ANTIGRAVITY_HOME;
  const originalCodexHome = process.env.CODEX_HOME;
  const originalPiDir = process.env.PI_CODING_AGENT_DIR;
  const originalPiSessionDir = process.env.PI_CODING_AGENT_SESSION_DIR;
  t.after(async () => {
    if (originalDataDir === undefined) delete process.env.PASEO_PLUS_DATA_DIR;
    else process.env.PASEO_PLUS_DATA_DIR = originalDataDir;
    if (originalAgyHome === undefined) delete process.env.ANTIGRAVITY_HOME;
    else process.env.ANTIGRAVITY_HOME = originalAgyHome;
    if (originalCodexHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = originalCodexHome;
    if (originalPiDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = originalPiDir;
    if (originalPiSessionDir === undefined) delete process.env.PI_CODING_AGENT_SESSION_DIR;
    else process.env.PI_CODING_AGENT_SESSION_DIR = originalPiSessionDir;
    await rm(home, { recursive: true, force: true });
  });

  const now = Date.now();
  const coordId = "4aeab8fd-872a-4ef7-9cc4-9830baf6a415";
  const workerId = "b9b36d7e-4c97-4929-849b-be7ac880c3d0";
  const forkedHelperId = "918f77d0-2c07-4764-80ab-d08c8d0b791d";

  const writeTranscript = async (id: string, rows: unknown[]) => {
    const file = join(brain, id, ".system_generated", "logs", "transcript.jsonl");
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
  };

  // Coordinator transcript (already tracked by Paseo live-stream, must NOT be double-counted!)
  await writeTranscript(coordId, [
    { step_index: 0, type: "USER_INPUT", status: "DONE", created_at: new Date(now - 20_000).toISOString(), content: "/swarm run" },
    { step_index: 1, type: "PLANNER_RESPONSE", status: "DONE", created_at: new Date(now - 15_000).toISOString(), model: "gemini-4-neon-high", input_tokens: 10_000, cache_read_tokens: 0, output_tokens: 999 },
    { step_index: 2, type: "SYSTEM_MESSAGE", status: "DONE", created_at: new Date(now - 5_000).toISOString(), content: `sender=${workerId} done` },
  ]);

  // Swarm worker transcript: L0 sender=system, L1 sender=<coordId>
  await writeTranscript(workerId, [
    { step_index: 0, type: "SYSTEM_MESSAGE", status: "DONE", created_at: new Date(now - 12_000).toISOString(), content: "sender=system [swarm] #1" },
    { step_index: 1, type: "SYSTEM_MESSAGE", status: "DONE", created_at: new Date(now - 12_000).toISOString(), content: `sender=${coordId} assignment` },
    { step_index: 2, type: "PLANNER_RESPONSE", status: "DONE", created_at: new Date(now - 8_000).toISOString(), model: "gemini-4-neon-high", input_tokens: 4_000, cache_read_tokens: 12_000, output_tokens: 600 },
  ]);

  // Multi-hop forked helper (parent is workerId via conversation_summaries.db)
  await writeTranscript(forkedHelperId, [
    { step_index: 0, type: "USER_INPUT", status: "DONE", created_at: new Date(now - 10_000).toISOString(), content: "copied" },
    { step_index: 1, type: "PLANNER_RESPONSE", status: "DONE", created_at: new Date(now - 4_000).toISOString(), model: "gemini-4-neon-high", input_tokens: 1_500, cache_read_tokens: 3_500, output_tokens: 250 },
  ]);

  const db = new DatabaseSync(join(agyHome, "conversation_summaries.db"));
  db.exec(`CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, parent_conversation_id TEXT);`);
  db.prepare("INSERT INTO conversation_summaries VALUES (?, ?)").run(forkedHelperId, workerId);
  db.close();

  // 1. Unit test NativeLogTailer + UnifiedSpeedLedger directly
  const ledger = new ledgerMod.UnifiedSpeedLedger(now);
  ledger.updateDirectory({
    agentId: "agent-coord",
    sessionId: coordId,
    workspaceId: "ws-1",
    provider: "antigravity",
    model: "gemini-4-neon-high",
    title: "Swarm Coordinator",
    status: "idle",
  });
  const tailedCalls: Array<{ sid: string; parent: string | null; output: number }> = [];
  const tailer = new nativeMod.NativeLogTailer({
    roots: [{ source: "antigravity", path: brain }],
    now: () => now,
    onParentLinks: (links) => ledger.updateParentLinks(links),
    onCall: (call) => {
      tailedCalls.push({ sid: call.sessionId, parent: call.parentSessionId, output: call.output });
      ledger.upsertCall({
        key: `native:${call.source}:${call.key}`,
        provider: call.source,
        source: "native-log",
        sessionId: call.sessionId,
        parentSessionId: call.parentSessionId,
        agentId: null,
        model: call.model,
        start: call.start,
        at: call.at,
        input: call.input,
        cacheRead: call.cacheRead,
        cacheWrite: call.cacheWrite,
        output: call.output,
      }, now);
    },
  });
  assert.equal(await tailer.poll(true), true);
  assert.equal(tailedCalls.find((c) => c.sid === coordId)?.parent, null, "coordinator must not inherit worker as parent");
  assert.equal(tailedCalls.find((c) => c.sid === workerId)?.parent, coordId);
  assert.equal(tailedCalls.find((c) => c.sid === forkedHelperId)?.parent, workerId);

  // Evicting direct native calls for the Paseo-managed coordinator preserves all swarm worker & helper calls.
  assert.equal(ledger.removeDirectNativeCalls("antigravity", coordId), true);
  assert.equal(ledger.removeDirectNativeCalls("antigravity", coordId), false);
  const unitSnap = sharedMod.LiveSpeedSnapshotSchema.parse(ledger.buildSnapshot(now, 30, []));
  assert.equal(unitSnap.agents.length, 1);
  assert.equal(unitSnap.agents[0]?.agentId, "agent-coord");
  assert.equal(unitSnap.agents[0]?.title, "Swarm Coordinator");
  assert.equal(unitSnap.agents[0]?.output10m, 850);
  assert.equal(unitSnap.agents[0]?.calls10m, 2);
  assert.ok(unitSnap.agents[0]?.decodeTokPerSec !== null && unitSnap.agents[0]!.decodeTokPerSec! < 200);
  assert.equal(unitSnap.now.inputPerMin, 21_000);
  assert.equal(unitSnap.now.callsPerMin, 2);
  assert.equal(unitSnap.buckets.reduce((s, b) => s + b.outputTokens, 0), 850);

  // 2. End-to-end registerLiveSpeed collector test: ensureAgentFeed evicts coordinator native-log calls while keeping swarm workers.
  process.env.PASEO_PLUS_DATA_DIR = dataDir;
  process.env.ANTIGRAVITY_HOME = agyHome;
  process.env.CODEX_HOME = join(home, "empty-codex");
  process.env.PI_CODING_AGENT_DIR = join(home, "empty-pi");
  process.env.PI_CODING_AGENT_SESSION_DIR = join(home, "empty-pi-sessions");

  let watchHandler:
    | ((input: { windowMinutes: 30 | 60 }, ctx: { paseo: unknown; push: (s: unknown) => Promise<void>; signal: AbortSignal }) => void)
    | null = null;
  const server = {
    addHook: () => () => {},
    handle(contract: { name?: string }, handler: unknown) {
      if (contract?.name === "livespeed.updates") watchHandler = handler as typeof watchHandler;
    },
  } as unknown as PluginServerContext;

  const coordAgent = {
    id: "agent-coord",
    provider: "antigravity",
    model: "gemini-4-neon-high",
    title: "Swarm Coordinator",
    workspaceId: "ws-1",
    status: "idle",
    runtimeInfo: { sessionId: `plugin:${JSON.stringify({ version: 1, data: { sessionId: coordId } })}` },
  };
  const paseo = {
    agents: {
      list: async () => ({ entries: [{ agent: coordAgent }], subscription: { release: async () => {} } }),
      subscribe: () => () => {},
      ref: () => ({
        refresh: async () => ({ agent: coordAgent }),
        subscribe: () => () => {},
        timeline: { subscribe: () => Object.assign(() => {}, { ready: Promise.resolve() }) },
      }),
    },
  };

  let activityHits = 0;
  const cleanup = registerLiveSpeed(server, { onActivity: () => { activityHits++; } });
  try {
    const snap = await new Promise<ReturnType<typeof sharedMod.LiveSpeedSnapshotSchema.parse>>((resolve) => {
      const controller = new AbortController();
      watchHandler!(
        { windowMinutes: 30 },
        {
          paseo,
          signal: controller.signal,
          push: async (s) => {
            controller.abort();
            resolve(sharedMod.LiveSpeedSnapshotSchema.parse(s));
          },
        },
      );
    });
    const row = snap.agents.find((a) => a.agentId === "agent-coord");
    assert.ok(row, "coordinator row should exist with rolled-up swarm worker output");
    assert.equal(row.output10m, 850, "must include worker (600) + forked helper (250) and NOT coordinator's 999 native call");
    assert.equal(row.calls10m, 2);
    assert.ok(activityHits > 0, "swarm worker native calls must notify activity");
  } finally {
    await cleanup();
  }
});

test("Antigravity parallel GENERIC tool calls spread large step output smoothly, untimed history never spikes buckets, and running swarm children surface live tok/s on idle coordinators", async (t) => {
  const home = await mkdtemp(join(await realpath(tmpdir()), "live-speed-agy-peak-and-active-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const agyHome = join(home, "agy");
  const brain = join(agyHome, "brain");

  const now = Date.now();
  const coordId = "4aeab8fd-872a-4ef7-9cc4-9830baf6a415";
  const workerId = "5c92a640-a182-4186-95da-76a7d63f375a";
  const zombieId = "87938231-f859-4e7b-ba86-03f0174f4218";

  const writeTranscript = async (id: string, rows: unknown[]) => {
    const file = join(brain, id, ".system_generated", "logs", "transcript.jsonl");
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
  };

  // Reproduces real 21,848-token step with 5 parallel GENERIC tool calls spanning 118s (true rate ~185 tok/s, NOT 2,185 tok/s)
  // plus a mid-file untimed final reply (8,000 tokens followed by USER_INPUT) that must not spike any 10s bucket.
  const bigStart = now - 120_000;
  await writeTranscript(workerId, [
    { step_index: 0, type: "SYSTEM_MESSAGE", status: "DONE", created_at: new Date(bigStart - 10_000).toISOString(), content: "sender=system [swarm] #1" },
    { step_index: 1, type: "SYSTEM_MESSAGE", status: "DONE", created_at: new Date(bigStart - 10_000).toISOString(), content: `sender=${coordId} work` },
    { step_index: 2, type: "PLANNER_RESPONSE", status: "DONE", created_at: new Date(bigStart - 8_000).toISOString(), model: "gemini-4-neon-high", input_tokens: 1_000, output_tokens: 8_000 },
    { step_index: 3, type: "USER_INPUT", status: "DONE", created_at: new Date(bigStart - 1_000).toISOString(), content: "continue" },
    { step_index: 114, type: "PLANNER_RESPONSE", status: "DONE", created_at: new Date(bigStart).toISOString(), model: "gemini-4-neon-high", input_tokens: 10_000, cache_read_tokens: 50_000, output_tokens: 21_848 },
    { step_index: 115, type: "GENERIC", status: "DONE", created_at: new Date(bigStart + 41_000).toISOString() },
    { step_index: 116, type: "GENERIC", status: "DONE", created_at: new Date(bigStart + 53_000).toISOString() },
    { step_index: 117, type: "GENERIC", status: "DONE", created_at: new Date(bigStart + 68_000).toISOString() },
    { step_index: 118, type: "GENERIC", status: "DONE", created_at: new Date(bigStart + 87_000).toISOString() },
    { step_index: 119, type: "GENERIC", status: "DONE", created_at: new Date(bigStart + 118_000).toISOString() },
  ]);

  const dbPath = join(agyHome, "conversation_summaries.db");
  const writeDb = (workerStatus: string) => {
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE IF NOT EXISTS conversation_summaries (
        conversation_id TEXT PRIMARY KEY,
        parent_conversation_id TEXT,
        status TEXT,
        last_modified_time TEXT
      );
      DELETE FROM conversation_summaries;
    `);
    const insert = db.prepare("INSERT INTO conversation_summaries VALUES (?, ?, ?, ?)");
    insert.run(workerId, coordId, workerStatus, new Date(now - 2_000).toISOString().replace("T", " ").replace("Z", "+00:00"));
    insert.run(zombieId, coordId, "CASCADE_RUN_STATUS_RUNNING", "0001-01-01 00:00:00+00:00");
    db.close();
  };
  writeDb("CASCADE_RUN_STATUS_RUNNING");

  const ledger = new ledgerMod.UnifiedSpeedLedger(now);
  ledger.updateDirectory({
    agentId: "agent-coord",
    sessionId: coordId,
    workspaceId: "ws-1",
    provider: "antigravity",
    model: "gemini-4-neon-high",
    title: "Swarm Coordinator",
    status: "idle",
  });
  const tailer = new nativeMod.NativeLogTailer({
    roots: [{ source: "antigravity", path: brain }],
    now: () => now,
    onParentLinks: (links) => ledger.updateParentLinks(links),
    onActiveSessions: (sessions) => ledger.updateActiveExternalSessions(sessions),
    onCall: (call) => {
      const untimed =
        call.source === "antigravity" && call.start === null && call.output > 0
          ? [{ at: call.at, output: call.output }]
          : undefined;
      ledger.upsertCall({
        key: `native:${call.source}:${call.key}`,
        provider: call.source,
        source: "native-log",
        sessionId: call.sessionId,
        parentSessionId: call.parentSessionId,
        agentId: null,
        model: call.model,
        start: call.start,
        at: call.at,
        input: call.input,
        cacheRead: call.cacheRead,
        cacheWrite: call.cacheWrite,
        output: call.output,
        ...(untimed !== undefined ? { untimed } : {}),
      }, now);
    },
  });

  assert.equal(await tailer.poll(true), true);
  const activeSnap = sharedMod.LiveSpeedSnapshotSchema.parse(ledger.buildSnapshot(now, 30, []));

  // 1. Peak must reflect real ~185 tok/s spread over 118s, NEVER a 2,000+ tok/s spike, and untimed 8,000 must not enter buckets.
  assert.ok(activeSnap.peak !== null && activeSnap.peak.outputPerSec >= 170 && activeSnap.peak.outputPerSec <= 210,
    `expected smooth peak ~185 tok/s, got ${activeSnap.peak?.outputPerSec}`);
  assert.equal(activeSnap.buckets.reduce((s, b) => s + b.outputTokens, 0), 21_848);
  assert.equal(activeSnap.agents[0]?.output10m, 29_848, "output10m still conserves both timed (21,848) and untimed (8,000) calls");

  // 2. While worker is CASCADE_RUN_STATUS_RUNNING, idle coordinator surfaces live swarm tok/s in headline and row.
  assert.equal(activeSnap.agents[0]?.status, "running");
  assert.equal(activeSnap.now.activeAgents, 1);
  const headline = sharedMod.resolveHeadlineRate(activeSnap);
  assert.equal(headline.mode, "live");
  assert.equal(headline.rate, 148.1);
  assert.equal(sharedMod.resolveAgentDisplayRate(activeSnap.agents[0]!, now).rate, headline.rate);

  // The worker goes idle while its last 8s of timed output are still in the window.
  writeDb("CASCADE_RUN_STATUS_IDLE");
  await tailer.poll(false);
  const idleSnap = sharedMod.LiveSpeedSnapshotSchema.parse(ledger.buildSnapshot(now, 30, []));
  assert.equal(idleSnap.agents[0]?.status, "idle");
  assert.equal(idleSnap.now.activeAgents, 0);
  assert.deepEqual(sharedMod.resolveHeadlineRate(idleSnap), headline);
  assert.equal(ledger.buildSummary(now + 8_000, []).liveRate, 0);
});

test("Antigravity per-turn ACP usage resets baseline on turn_started across increasing/decreasing turns without losing tokens", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "live-speed-agy-per-turn-"));
  const originalDir = process.env.PASEO_PLUS_DATA_DIR;
  process.env.PASEO_PLUS_DATA_DIR = dir;
  t.after(async () => {
    if (originalDir === undefined) delete process.env.PASEO_PLUS_DATA_DIR;
    else process.env.PASEO_PLUS_DATA_DIR = originalDir;
    await rm(dir, { recursive: true, force: true });
  });

  const base = Date.parse("2026-12-17T02:50:00.000Z");
  let clock = base;
  t.mock.method(Date, "now", () => clock);
  t.mock.method(nativeMod.NativeLogTailer.prototype, "poll", async () => false);

  const timings: LiveTimingEntry[] = [];
  const hooks = new Map<string, (event: unknown, context: unknown) => Promise<void>>();
  const server = {
    addHook(name: string, handler: (event: unknown, context: unknown) => Promise<void>) {
      hooks.set(name, handler);
      return () => hooks.delete(name);
    },
    handle() {},
  } as unknown as PluginServerContext;

  const nativeSid = "7b597500-0727-4007-b33d-bb65a6d83d72";
  const agent = {
    id: "5f39e8de-3ee1-40f2-9e01-f9e35176a19f",
    provider: "antigravity",
    model: "gemini-4-neon",
    status: "idle",
    runtimeInfo: { sessionId: `plugin:${JSON.stringify({ version: 1, data: { sessionId: nativeSid } })}` },
    lastUsage: { inputTokens: 33_726, cachedInputTokens: 103_061, outputTokens: 3_075 },
  };
  let latestAgent: Record<string, unknown> = agent;
  let timeline: (event: unknown) => void = () => assert.fail("timeline listener missing");
  let update: (event: unknown) => void = () => assert.fail("snapshot listener missing");
  const paseo = {
    agents: {
      list: async () => ({ entries: [{ agent: latestAgent }], subscription: { release: async () => {} } }),
      subscribe(listener: typeof update) {
        update = listener;
        return () => {};
      },
      ref: () => ({
        refresh: async () => ({ agent: latestAgent }),
        timeline: {
          subscribe(listener: typeof timeline) {
            timeline = listener;
            return Object.assign(() => {}, { ready: Promise.resolve() });
          },
        },
      }),
    },
  };

  const cleanup = registerLiveSpeed(server, {
    onLiveTiming: (entry) => { timings.push(entry); },
  });

  const emit = (offsetMs: number, event: unknown) => {
    clock = base + offsetMs;
    timeline({ event });
  };
  const runTurn = (
    startOffset: number,
    turnId: string,
    usage: { inputTokens: number; cachedInputTokens: number; outputTokens: number },
    stalePrevUsage?: { inputTokens: number; cachedInputTokens: number; outputTokens: number; contextWindowUsedTokens?: number },
  ) => {
    emit(startOffset, { type: "turn_started", turnId });
    if (stalePrevUsage) {
      clock = base + startOffset + 100;
      latestAgent = { ...agent, status: "running", lastUsage: stalePrevUsage };
      update({ kind: "upsert", agent: latestAgent });
    }
    const chars = Math.max(1_000, Math.round(usage.outputTokens * 2));
    emit(startOffset + 1_000, { type: "timeline", item: { type: "assistant_message", messageId: `${turnId}-m`, text: "a".repeat(Math.floor(chars / 2)) } });
    emit(startOffset + 60_000, { type: "timeline", item: { type: "assistant_message", messageId: `${turnId}-m`, text: "a".repeat(chars) } });
    latestAgent = { ...agent, status: "idle", lastUsage: usage };
    emit(startOffset + 60_500, { type: "turn_completed", turnId, usage });
  };

  try {
    await hooks.get("agent.turn.before")!({ agent: latestAgent, turnId: "t1" }, { paseo });
    await setImmediate();

    // Real 4-turn sequence: 3075 -> 17369 -> 7435 -> 13268 (both increasing and decreasing)
    runTurn(0, "t1", { inputTokens: 33_726, cachedInputTokens: 103_061, outputTokens: 3_075 });
    runTurn(
      100_000,
      "t2",
      { inputTokens: 70_064, cachedInputTokens: 538_525, outputTokens: 17_369 },
      { inputTokens: 33_726, cachedInputTokens: 103_061, outputTokens: 3_075, contextWindowUsedTokens: 150_000 },
    );
    runTurn(200_000, "t3", { inputTokens: 16_821, cachedInputTokens: 435_835, outputTokens: 7_435 });
    runTurn(
      300_000,
      "t4",
      { inputTokens: 25_284, cachedInputTokens: 793_037, outputTokens: 13_268 },
      { inputTokens: 16_821, cachedInputTokens: 435_835, outputTokens: 7_435, contextWindowUsedTokens: 460_000 },
    );

    // Mid-turn incremental usage within a single Antigravity turn still diffs properly (500 + 1500 = 2000)
    emit(400_000, { type: "turn_started", turnId: "t5" });
    emit(401_000, { type: "timeline", item: { type: "assistant_message", messageId: "t5-a", text: "b".repeat(1_800) } });
    clock = base + 406_000;
    latestAgent = { ...agent, status: "running", lastUsage: { inputTokens: 1_000, cachedInputTokens: 0, outputTokens: 500 } };
    update({ kind: "upsert", agent: latestAgent });
    emit(407_000, { type: "timeline", item: { type: "assistant_message", messageId: "t5-b", text: "c".repeat(5_400) } });
    latestAgent = { ...agent, status: "idle", lastUsage: { inputTokens: 3_000, cachedInputTokens: 0, outputTokens: 2_000 } };
    emit(417_000, { type: "turn_completed", turnId: "t5", usage: { inputTokens: 3_000, cachedInputTokens: 0, outputTokens: 2_000 } });

    // Canceled Turn 6 with stale Turn 5 lastUsage on agent.turn.after must NOT replay Turn 5 tokens
    emit(500_000, { type: "turn_started", turnId: "t6" });
    clock = base + 502_000;
    await hooks.get("agent.turn.after")!({ agent: latestAgent, turnId: "t6", outcome: { kind: "canceled" } }, { paseo });

    assert.deepEqual(
      timings.map((entry) => entry.output),
      [3_075, 17_369, 7_435, 13_268, 500, 1_500],
      "onLiveTiming must receive full per-turn outputs without subtracting previous turns",
    );
  } finally {
    await cleanup();
  }

  const saved: PersistedLiveSpeed = JSON.parse(await readFile(join(dir, "live-speed.json"), "utf8"));
  assert.deepEqual(
    saved.liveCalls.map((c) => [c.key, c.sessionId, c.input, c.cacheRead, c.output]),
    [
      [`live:${agent.id}:t1:step:0`, nativeSid, 33_726, 103_061, 3_075],
      [`live:${agent.id}:t2:step:0`, nativeSid, 70_064, 538_525, 17_369],
      [`live:${agent.id}:t3:step:0`, nativeSid, 16_821, 435_835, 7_435],
      [`live:${agent.id}:t4:step:0`, nativeSid, 25_284, 793_037, 13_268],
      [`live:${agent.id}:t5:step:0`, nativeSid, 1_000, 0, 500],
      [`live:${agent.id}:t5:step:1`, nativeSid, 2_000, 0, 1_500],
    ],
  );
});

async function coldObserver(t: TestContext, sessionId?: string, provider = "antigravity") {
  const dir = await mkdtemp(join(tmpdir(), "live-speed-cold-turn-"));
  const previous = process.env.PASEO_PLUS_DATA_DIR;
  process.env.PASEO_PLUS_DATA_DIR = dir;
  t.after(async () => {
    if (previous === undefined) delete process.env.PASEO_PLUS_DATA_DIR;
    else process.env.PASEO_PLUS_DATA_DIR = previous;
    await rm(dir, { recursive: true, force: true });
  });
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.parse("2026-12-01T00:00:00Z") });
  t.mock.method(nativeMod.NativeLogTailer.prototype, "poll", async () => false);
  type Hook = (event: unknown, context: unknown) => Promise<void>;
  const hooks = new Map<string, Hook>();
  const subscriptions = new Map<unknown, Hook>();
  const server = {
    addHook(name: string, handler: Hook) {
      hooks.set(name, handler);
      return () => hooks.delete(name);
    },
    handle(method: unknown, handler: Hook) { subscriptions.set(method, handler); },
  } as unknown as PluginServerContext;
  const previousUsage = { inputTokens: 69_395, cachedInputTokens: 4_034_806, outputTokens: 9_593 };
  const actual = { inputTokens: 5_271, cachedInputTokens: 463_134, outputTokens: 1_896 };
  const agent = { id: "cold", provider, status: "running",
    ...(sessionId ? { runtimeInfo: { sessionId } } : {}) };
  let latest: Record<string, unknown> = agent;
  let update: (msg: unknown) => void = () => assert.fail("snapshot listener missing");
  let emit: (msg: unknown) => void = () => assert.fail("timeline listener missing");
  const paseo = {
    agents: {
      list: async () => ({ entries: [], subscription: { release: async () => {} } }),
      subscribe(fn: typeof update) { update = fn; return () => {}; },
      ref: () => ({
        refresh: async () => ({ agent: latest }),
        timeline: {
          subscribe(fn: typeof emit) {
            emit = fn;
            return Object.assign(() => {}, { ready: Promise.resolve() });
          },
        },
      }),
    },
  };
  const snapshot = (status: string, lastUsage: typeof actual) => {
    latest = { ...agent, status, lastUsage };
    update({ kind: "upsert", agent: latest });
  };
  const timings: LiveTimingEntry[] = [];
  const register = () => registerLiveSpeed(server, { onLiveTiming: entry => { timings.push(entry); } });
  let cleanup = register();
  const restart = async () => {
    await cleanup();
    cleanup = register();
  };
  const finish = async () => {
    await cleanup();
    return JSON.parse(await readFile(join(dir, "live-speed.json"), "utf8")) as PersistedLiveSpeed;
  };
  const begin = async (turnId: string) => {
    await hooks.get("agent.turn.before")!({ agent, turnId }, { paseo });
    await setImmediate();
  };
  const after = (turnId: string) =>
    hooks.get("agent.turn.after")!({ agent, turnId, outcome: { kind: "completed" } }, { paseo });
  const text = (turnId: string, type: string, len: number, messageId: string) => {
    emit({ event: { type: "timeline", turnId, item: { type, messageId, text: "x".repeat(len) } } });
  };
  const visible = (turnId: string) => {
    t.mock.timers.tick(1_200);
    text(turnId, "assistant_message", 360, "m");
    t.mock.timers.tick(1_000);
  };
  const end = (turnId: string, usage?: typeof actual) => emit({ event: { type: "turn_completed", turnId, usage } });
  const refresh = (lastUsage: typeof actual) => { latest = { ...agent, status: "idle", lastUsage }; };
  const watch = async () => {
    const controller = new AbortController();
    t.after(() => controller.abort());
    const snapshots: import("../../shared/live-speed").LiveSpeedSnapshot[] = [];
    const summaries: import("../../shared/live-speed").LiveSpeedSummary[] = [];
    let ready!: () => void;
    const first = new Promise<void>(resolve => { ready = resolve; });
    await subscriptions.get(sharedMod.watchLiveSpeedSubscription)!({ windowMinutes: 30 },
      { paseo, signal: controller.signal, push: (x: typeof snapshots[number]) => { snapshots.push(x); ready(); } });
    await subscriptions.get(sharedMod.watchLiveSpeedSummary)!({},
      { paseo, signal: controller.signal, push: (x: typeof summaries[number]) => summaries.push(x) });
    await first;
    await setImmediate();
    return { snapshots, summaries };
  };
  return { dir, previousUsage, actual, begin, after, text, snapshot, restart, finish, visible, end, refresh, watch, timings,
    close: () => cleanup(),
    update: (msg: unknown) => update(msg), emit: (msg: unknown) => emit(msg), agent, get latest() { return latest; } };
}

for (const withText of [true, false]) {
  test(`Antigravity P1-01 confirms the first running usage at idle (text=${withText})`, async (t) => {
    const c = await coldObserver(t);
    await c.begin("a");
    c.snapshot("running", c.actual);
    if (withText) c.visible("a");
    c.end("a");
    c.refresh(c.actual);
    await c.after("a");
    c.snapshot("idle", c.actual);
    const saved = await c.finish();
    assert.deepEqual(saved.liveCalls.map(x => [x.input, x.cacheRead, x.output]), [[5_271, 463_134, 1_896]]);
  });
}

test("Antigravity P1-02 ignores old usage first delivered after text and replaces estimates once", async (t) => {
  const c = await coldObserver(t);
  await c.begin("a");
  c.visible("a");
  c.snapshot("running", c.previousUsage);
  c.end("a", c.actual);
  c.refresh(c.actual);
  await c.after("a");
  const saved = await c.finish();
  assert.deepEqual(saved.liveCalls.map(x => [x.input, x.cacheRead, x.output]), [[5_271, 463_134, 1_896]]);
});

test("Antigravity P1-03 routes late usage to A and never seeds B with A's snapshot", async (t) => {
  const c = await coldObserver(t);
  await c.begin("a");
  c.snapshot("running", c.previousUsage);
  c.visible("a");
  const endedAt = Date.now();
  c.end("a");
  await c.begin("b");
  c.snapshot("running", c.actual);
  t.mock.timers.tick(272_000);
  c.end("a", c.actual);
  c.end("a", c.actual);
  c.visible("b");
  c.end("b", { inputTokens: 50, outputTokens: 50, cachedInputTokens: 0 });
  const saved = await c.finish();
  assert.deepEqual(saved.liveCalls.map(x => [x.key.split(":")[2], x.at, x.input, x.cacheRead, x.output]), [
    ["a", endedAt, 5_271, 463_134, 1_896], ["b", Date.now(), 50, 0, 50],
  ]);
});

for (const delivery of ["idle", "after", "restart"] as const) {
  test(`Antigravity P1-03 reconciles 297s late after observer release via ${delivery}`, async (t) => {
    const c = await coldObserver(t);
    await c.begin("a");
    c.visible("a");
    const endedAt = Date.now();
    c.end("a");
    t.mock.timers.tick(297_000);
    if (delivery === "restart") await c.restart();
    if (delivery === "idle") {
      c.snapshot("idle", c.actual);
      c.snapshot("idle", c.actual);
    } else {
      c.refresh(c.actual);
      await c.after("a");
      await c.after("a");
    }
    const saved = await c.finish();
    assert.deepEqual(saved.liveCalls.map(x => [x.at, x.input, x.cacheRead, x.output]), [[endedAt, 5_271, 463_134, 1_896]]);
    assert.equal(saved.pendingTurns, undefined);
  });
}

test("Antigravity P1-02 explicit completion overrides an idle snapshot with stale totals", async (t) => {
  const c = await coldObserver(t);
  await c.begin("a");
  c.visible("a");
  c.snapshot("idle", c.previousUsage);
  c.end("a", c.actual);
  const saved = await c.finish();
  assert.deepEqual(saved.liveCalls.map(x => [x.input, x.cacheRead, x.output]), [[5_271, 463_134, 1_896]]);
});

test("Antigravity P1-02 final turn usage wins if after refreshed stale usage first", async (t) => {
  const c = await coldObserver(t);
  await c.begin("a");
  c.visible("a");
  c.refresh(c.previousUsage);
  await c.after("a");
  c.end("a", c.actual);
  const saved = await c.finish();
  assert.deepEqual(saved.liveCalls.map(x => [x.input, x.cacheRead, x.output]), [[5_271, 463_134, 1_896]]);
});

test("Antigravity P1-02 empty completion between stale idle and correct after remains correctable", async (t) => {
  const c = await coldObserver(t);
  await c.begin("a");
  c.visible("a");
  c.snapshot("idle", c.previousUsage);
  c.end("a");
  c.refresh(c.actual);
  await c.after("a");
  const saved = await c.finish();
  assert.deepEqual(saved.liveCalls.map(x => [x.input, x.cacheRead, x.output]), [[5_271, 463_134, 1_896]]);
  assert.equal(saved.pendingTurns, undefined);
});

test("Antigravity P1-03 persists a silent turn and restores it even without an estimated call", async (t) => {
  const c = await coldObserver(t);
  await c.begin("a");
  const endedAt = Date.now();
  c.end("a");
  await c.restart();
  t.mock.timers.tick(297_000);
  c.refresh(c.actual);
  await c.after("a");
  const saved = await c.finish();
  assert.deepEqual(saved.liveCalls.map(x => [x.at, x.output]), [[endedAt, 1_896]]);
  assert.equal(saved.pendingTurns, undefined);
});

test("Antigravity P1-03 untagged snapshots cannot settle an earlier turn or leak into its successor", async (t) => {
  const c = await coldObserver(t);
  await c.begin("a");
  c.visible("a");
  c.end("a");
  await c.begin("b");
  c.snapshot("running", c.actual);
  c.visible("b");
  c.end("b");
  c.refresh(c.actual);
  await c.after("a");
  await c.after("b");
  const saved = await c.finish();
  assert.deepEqual(saved.liveCalls.map(x => [x.key, x.output]), [["live:cold:a:rem", 100], ["live:cold:b:rem", 100]]);
  assert.deepEqual(saved.pendingTurns?.map(x => x.turnId), ["a", "b"]);
});

function protoField(field: number, value: number | Buffer): Buffer {
  const number = (n: number) => {
    const bytes = [];
    while (n >= 128) {
      bytes.push((n % 128) + 128);
      n = Math.floor(n / 128);
    }
    return Buffer.from([...bytes, n]);
  };
  return typeof value === "number" ? Buffer.concat([number(field * 8), number(value)]) :
    Buffer.concat([number(field * 8 + 2), number(value.length), value]);
}

async function nativeObserver(t: TestContext) {
  const sid = "7251ee04-72fd-49b8-97d3-713ab6af642b";
  const c = await coldObserver(t, sid);
  const original = process.env.ANTIGRAVITY_HOME;
  process.env.ANTIGRAVITY_HOME = c.dir;
  t.after(() => {
    if (original === undefined) delete process.env.ANTIGRAVITY_HOME;
    else process.env.ANTIGRAVITY_HOME = original;
  });
  await mkdir(join(c.dir, "conversations"));
  const db = new DatabaseSync(join(c.dir, "conversations", sid + ".db"));
  const base = Date.now() / 1_000;
  db.exec("CREATE TABLE steps(idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, metadata BLOB)");
  const insert = db.prepare("INSERT INTO steps VALUES (?, ?, 3, ?)");
  const stamp = (field: number, offset: number) => protoField(field, protoField(1, base + offset));
  return { c, base, db, insert, stamp };
}

test("Antigravity P1-02 verifies a repeated cold snapshot against the native turn", async (t) => {
  const { c, db, insert, stamp } = await nativeObserver(t);
  try {
    insert.run(0, 14, stamp(1, 0));
    insert.run(1, 15, Buffer.concat([stamp(1, 0), stamp(7, 2), protoField(9, Buffer.concat([
      protoField(2, 5_271), protoField(5, 463_134), protoField(3, 1_896),
    ]))]));
  } finally {
    db.close();
  }
  await c.begin("a");
  c.visible("a");
  c.snapshot("running", c.previousUsage);
  c.end("a");
  c.refresh(c.previousUsage);
  await c.after("a");
  t.mock.timers.tick(5_000);
  const saved = await c.finish();
  assert.deepEqual(saved.liveCalls.map(x => [x.input, x.cacheRead, x.output]), [[5_271, 463_134, 1_896]]);
  assert.equal(saved.pendingTurns, undefined);
});

test("Antigravity P1-03 never borrows a nearby native request that ended before the new turn", async (t) => {
  const { c, db, insert, stamp } = await nativeObserver(t);
  try {
    insert.run(0, 14, stamp(1, -2));
    insert.run(1, 15, Buffer.concat([stamp(1, -2), stamp(7, -1), protoField(9, protoField(3, 9_593))]));
  } finally {
    db.close();
  }
  await c.begin("a");
  c.visible("a");
  c.end("a");
  t.mock.timers.tick(5_000);
  const saved = await c.finish();
  assert.deepEqual(saved.liveCalls.map(x => x.output), [100]);
  assert.deepEqual(saved.pendingTurns?.map(x => x.turnId), ["a"]);
});

test("Antigravity P1-03 recovers a superseded turn from its native requests without double counting", async (t) => {
  const { c, db, insert, stamp } = await nativeObserver(t);
  try {
    const step = (at: number, end: number, id: string, input: number, cached: number, output: number) =>
      Buffer.concat([stamp(1, at), stamp(7, end), protoField(9, Buffer.concat([
        protoField(2, input), protoField(3, output), protoField(5, cached), protoField(11, Buffer.from(id)),
      ]))]);
    insert.run(0, 14, stamp(1, -120));
    insert.run(1, 15, step(-120, -100, "old", 69_395, 4_034_806, 9_593));
    insert.run(2, 14, stamp(1, 0));
    insert.run(3, 15, step(0, 10, "one", 2_262, 231_093, 754));
    insert.run(4, 15, step(0, 10, "one", 2_262, 231_093, 754));
    insert.run(5, 15, step(10, 23, "two", 3_009, 232_041, 1_142));
    insert.run(6, 14, stamp(1, 24));
    insert.run(7, 15, step(24, 26, "next", 50, 0, 50));
  } finally {
    db.close();
  }
  await c.begin("a");
  c.snapshot("running", c.previousUsage);
  t.mock.timers.tick(23_000);
  c.end("a");
  t.mock.timers.tick(1_000);
  await c.begin("b");
  c.snapshot("running", c.actual);
  t.mock.timers.tick(5_000);
  c.end("b", { inputTokens: 50, cachedInputTokens: 0, outputTokens: 50 });
  const saved = await c.finish();
  assert.deepEqual(saved.liveCalls.map(x => [x.key, x.input, x.cacheRead, x.output]).sort(), [
    ["live:cold:a:rem", 5_271, 463_134, 1_896], ["live:cold:b:rem", 50, 0, 50],
  ]);
  assert.equal(saved.pendingTurns, undefined);
});

test("Antigravity P1-03 retries a late native database and rejects incomplete metadata", async (t) => {
  const { c, db, insert, stamp, base } = await nativeObserver(t);
  const confirmed = Buffer.concat([stamp(1, 0), stamp(8, 2), protoField(9, protoField(3, 4_761))]);
  try {
    insert.run(0, 14, stamp(1, 0));
    insert.run(1, 23, confirmed.subarray(0, confirmed.length - 1));
    await c.begin("a");
    c.visible("a");
    c.end("a");
    for (let i = 0; i < 99; i++) t.mock.timers.tick(3_000);
    db.prepare("UPDATE steps SET metadata = ? WHERE idx = 1").run(confirmed);
    for (let i = 0; i < 5; i++) t.mock.timers.tick(3_000);
  } finally {
    db.close();
  }
  const saved = await c.finish();
  assert.deepEqual(saved.liveCalls.map(x => [x.at, x.output]), [[base * 1_000 + 2_200, 4_761]]);
  assert.equal(saved.pendingTurns, undefined);
});

function replayAntigravityText(t: TestContext, c: Awaited<ReturnType<typeof coldObserver>>) {
  t.mock.timers.tick(16);
  c.snapshot("running", c.previousUsage);
  c.update({ kind: "upsert", agent: { ...c.agent, lastUsage: { contextWindowUsedTokens: 80_000 } } });
  c.snapshot("running", c.previousUsage);
  t.mock.timers.tick(5_800);
  c.text("one", "reasoning", 277, "r1");
  t.mock.timers.tick(10_000);
  c.text("one", "reasoning", 336, "r2");
  for (const len of [4, 38, 44, 43, 61, 52, 43, 45, 56, 68, 34, 67, 48, 59, 49, 52, 54, 54, 33]) {
    t.mock.timers.tick(300);
    c.text("one", "assistant_message", len, "m");
  }
  t.mock.timers.tick(1_000);
}

function protoTime(field: number, ms: number): Buffer {
  return protoField(field, Buffer.concat([protoField(1, Math.floor(ms / 1_000)), protoField(2, ms % 1_000 * 1_000_000)]));
}

async function nativeTimingFixture(t: TestContext, mismatch = false) {
  const { c, base, db, insert } = await nativeObserver(t);
  const origin = base * 1_000;
  const step = (id: string, start: number, first: number, end: number, input: number, cache: number,
      reasoning: number, visible: number) => Buffer.concat([
    protoTime(1, origin + start), protoTime(6, origin + first), protoTime(7, origin + end),
    protoField(9, Buffer.concat([
      protoField(2, input), protoField(3, reasoning + visible), protoField(5, cache),
      protoField(9, reasoning), protoField(10, visible), protoField(11, Buffer.from(id)),
    ])),
  ]);
  try {
    insert.run(188, 14, protoTime(1, origin + 16_911));
    const first = step("one", 16_911, 22_597, 26_191, 2_262, 231_093, 364, 390);
    insert.run(189, 15, first);
    insert.run(190, 15, first);
    insert.run(193, 15, step("two", 26_801, 32_774, 39_292, mismatch ? 3_010 : 3_009, 232_041, 677, 465));
  } finally {
    db.close();
  }
  t.mock.timers.tick(16_911);
  await c.begin("one");
  replayAntigravityText(t, c);
  return { c, origin };
}

for (const mode of ["after", "explicit", "native", "reload"] as const) {
  test(`Antigravity M2 recovers 1,707 untimed tokens in the two native decode intervals (${mode})`, async (t) => {
    const { c, origin } = await nativeTimingFixture(t);
    c.end("one", mode === "explicit" || mode === "reload" ? c.actual : undefined);
    if (mode === "after") {
      c.refresh(c.actual);
      await c.after("one");
      c.snapshot("idle", c.actual);
    }
    if (mode === "reload") {
      await c.restart();
      t.mock.timers.tick(297_000);
      await c.after("one");
    }
    t.mock.timers.tick(3_100);
    if (mode !== "reload") c.end("one", c.actual);
    const saved = await c.finish();
    assert.equal(saved.pendingTimings, undefined);
    const ledger = new ledgerMod.UnifiedSpeedLedger(Date.now());
    ledger.hydrateFromDisk(saved);
    const calls = ledger.exportState().liveCalls;
    assert.deepEqual(calls.map(x => [x.input, x.cacheRead, x.output]), [[5_271, 463_134, 1_896]]);
    assert.equal(calls[0]!.untimed?.reduce((n, u) => n + u.output, 0) ?? 0, 0);
    assert.deepEqual(calls[0]!.spans, [
      { start: origin + 22_597, at: origin + 26_191, output: 754 },
      { start: origin + 32_774, at: origin + 39_292, output: 1_142 },
    ]);
    const snap = ledger.buildSnapshot(Date.now(), 30, []);
    assert.deepEqual(snap.buckets.filter(b => b.outputTokens || b.arrivalTokens).map(b =>
      [b.at - origin, b.outputTokens, b.arrivalTokens ?? 0]), [[20_000, 754, 0], [30_000, 1_142, 0]]);
    assert.equal(snap.providers[0]!.outputWindow, 1_896);
    assert.equal(snap.agents[0]!.output10m, 1_896);
    assert.equal(snap.agents[0]!.lastOutputAt, origin + 39_292);
    assert.equal(snap.now.throughput60s, mode === "reload" ? 0 : 31.6);
    assert.equal(snap.peak?.outputPerSec, 114.2);
    assert.equal(ledger.buildSnapshot(origin + 90_000, 30, []).now.throughput60s, 19);
  });
}

for (const [delay, withText] of [[3_100, false], [3_100, true], [23_100, true]] as const) {
  test(`Antigravity ignores a replayed ACP snapshot after native recovery at ${delay} ms (text=${withText})`, async (t) => {
    const { c } = await nativeTimingFixture(t);
    c.end("one");
    t.mock.timers.tick(delay);
    await c.begin("two");
    if (withText) c.visible("two");
    c.snapshot("running", c.actual);
    c.end("two");
    const saved = await c.finish();
    assert.deepEqual(saved.liveCalls.map(call => [call.key.split(":")[2], call.input, call.cacheRead, call.output]),
      [["one", 5_271, 463_134, 1_896], ...(withText ? [["two", 0, 0, 100]] : [])]);
    assert.deepEqual(saved.pendingTurns?.map(turn => turn.turnId), ["two"]);
  });
}

for (const restart of [false, true]) {
  test(`Antigravity corrects stale first idle 297s after observer release (restart=${restart})`, async (t) => {
    const c = await coldObserver(t);
    await c.begin("a");
    c.visible("a");
    const endedAt = Date.now();
    c.snapshot("idle", c.previousUsage);
    c.end("a");
    t.mock.timers.tick(297_000);
    if (restart) await c.restart();
    c.refresh(c.previousUsage);
    await c.after("a");
    c.refresh(c.actual);
    await c.after("a");
    await c.after("a");
    const saved = await c.finish();
    assert.equal(saved.pendingTurns, undefined);
    assert.deepEqual(saved.liveCalls.map(x => [x.at, x.input, x.cacheRead, x.output]),
      [[endedAt, 5_271, 463_134, 1_896]]);
  });
}

for (const delivery of ["idle", "restart", "after"] as const) {
  test(`Antigravity corrects a first stale snapshot received after observer release via ${delivery}`, async (t) => {
    const c = await coldObserver(t);
    await c.begin("a");
    c.visible("a");
    const endedAt = Date.now();
    c.end("a");
    t.mock.timers.tick(30_000);
    if (delivery === "after") {
      c.refresh(c.previousUsage);
      await c.after("a");
    } else {
      c.snapshot("idle", c.previousUsage);
      c.snapshot("idle", c.previousUsage);
    }
    if (delivery === "restart") await c.restart();
    t.mock.timers.tick(267_000);
    c.refresh(c.actual);
    await c.after("a");
    await c.after("a");
    const saved = await c.finish();
    assert.deepEqual(saved.liveCalls.map(x => [x.key, x.at, x.input, x.cacheRead, x.output]),
      [["live:cold:a:rem", endedAt, 5_271, 463_134, 1_896]]);
    assert.equal(saved.pendingTurns, undefined);
    assert.equal(saved.provisionalTurns, undefined);
  });
}

test("Antigravity never assigns a successor's idle usage to a detached provisional turn", async (t) => {
  const c = await coldObserver(t);
  await c.begin("a");
  c.visible("a");
  c.end("a");
  t.mock.timers.tick(30_000);
  c.snapshot("idle", c.actual);
  await c.begin("b");
  const second = { inputTokens: 50, cachedInputTokens: 0, outputTokens: 50 };
  c.snapshot("idle", second);
  await c.after("a");
  c.end("b", second);
  const saved = await c.finish();
  assert.deepEqual(saved.liveCalls.map(x => [x.key, x.input, x.output]),
    [["live:cold:a:rem", 5_271, 1_896], ["live:cold:b:rem", 50, 50]]);
});

test("Antigravity M2 keeps the 189 observed tokens if the native totals disagree", async (t) => {
  const { c } = await nativeTimingFixture(t, true);
  c.end("one", c.actual);
  t.mock.timers.tick(3_100);
  const saved = await c.finish();
  assert.equal(saved.liveCalls[0]!.spans?.reduce((n, s) => n + s.output, 0), 189);
  assert.equal(saved.liveCalls[0]!.untimed?.reduce((n, s) => n + s.output, 0), 1_707);
  assert.equal(saved.liveCalls[0]!.input, 5_271);
});

test("Antigravity M2 uses request-matched generation duration when the first-token timestamp is absent", async (t) => {
  const { c, base, db, insert, stamp } = await nativeObserver(t);
  const origin = base * 1_000;
  const usage = (key: string) => Buffer.concat([
    protoField(2, 5_271), protoField(3, 1_896), protoField(5, 463_134), protoField(11, Buffer.from(key)),
  ]);
  try {
    insert.run(0, 14, stamp(1, 0));
    insert.run(1, 15, Buffer.concat([stamp(1, 0), protoTime(7, origin + 14_500), protoField(9, usage("right"))]));
    db.exec("CREATE TABLE gen_metadata(idx INTEGER PRIMARY KEY, data BLOB)");
    const add = db.prepare("INSERT INTO gen_metadata VALUES (?, ?)");
    const gen = (id: string, delay: number, duration: number) => protoField(1, Buffer.concat([
      protoField(4, usage(id)), protoTime(11, delay), protoTime(12, duration),
    ]));
    add.run(1, gen("right", 5_500, 9_000));
    add.run(2, gen("other", 500, 14_000));
  } finally {
    db.close();
  }
  await c.begin("a");
  t.mock.timers.tick(14_700);
  c.end("a", c.actual);
  t.mock.timers.tick(3_100);
  const saved = await c.finish();
  assert.deepEqual(saved.liveCalls[0]!.spans, [{ start: origin + 5_500, at: origin + 14_500, output: 1_896 }]);
  const ledger = new ledgerMod.UnifiedSpeedLedger(Date.now());
  ledger.hydrateFromDisk(saved);
  const snap = ledger.buildSnapshot(Date.now(), 30, []);
  assert.deepEqual(snap.buckets.slice(-2).map(b => b.outputTokens), [948, 948]);
  assert.equal(snap.now.throughput60s, 31.6);
});

test("Antigravity accounts completed requests during a running tool, including 22ms bursts, exactly once", async (t) => {
  const { c, db, base, insert } = await nativeObserver(t);
  const at = base * 1_000;
  const step = (n: number, ms: number, duration: number, output: number) => Buffer.concat([
    protoTime(1, at + ms - 200), protoTime(6, at + ms), protoTime(7, at + ms + duration),
    protoField(9, Buffer.concat([protoField(2, n), protoField(3, output), protoField(11, Buffer.from(String(n)))])),
  ]);
  try {
    insert.run(0, 14, protoTime(1, at));
    await c.begin("a");
    const { snapshots, summaries } = await c.watch();
    t.mock.timers.tick(250);
    c.text("a", "reasoning", 100, "r");
    t.mock.timers.tick(650);
    c.text("a", "reasoning", 200, "r");
    c.emit({ event: { type: "timeline", turnId: "a", item: { type: "tool_call", name: "shell", callId: "1", status: "running" } } });
    insert.run(1, 15, step(1, 250, 650, 1_169));
    insert.run(2, 15, step(1, 250, 650, 1_169));
    db.prepare("INSERT INTO steps VALUES (3, 15, 8, ?)").run(step(2, 1_500, 22, 151));
    t.mock.timers.tick(1_100);
    await setImmediate();
    assert.equal(snapshots.at(-1)!.now.output10s, 1_169);
    assert.equal(snapshots.at(-1)!.providers[0]!.outputWindow, 1_169);
    assert.equal(summaries.at(-1)!.liveRate, 116.9);
    db.exec("UPDATE steps SET status=3 WHERE idx=3");
    t.mock.timers.tick(1_100);
    await setImmediate();
    const latest = snapshots.at(-1)!;
    assert.equal(latest.now.output10s, 1_320);
    assert.equal(latest.now.output60s, 1_320);
    assert.equal(latest.providers[0]!.outputWindow, 1_320);
    assert.equal(latest.buckets.reduce((n, b) => n + b.outputTokens, 0), 1_320);
    assert.equal(summaries.at(-1)!.liveRate, 132);
    c.end("a", { inputTokens: 3, cachedInputTokens: 0, outputTokens: 1_320 });
    await setImmediate();
    assert.equal(snapshots.at(-1)!.now.output10s, 1_320);
    t.mock.timers.tick(11_000);
    await setImmediate();
    assert.equal(summaries.at(-1)!.liveRate, 0);
    assert.equal(snapshots.at(-1)!.now.output60s, 1_320);
    const saved = await c.finish();
    assert.deepEqual(saved.liveCalls.map(x => x.output), [1_320]);
    assert.deepEqual(saved.liveCalls[0]!.spans?.map(s => s.output), [1_169, 151]);
  } finally {
    db.close();
  }
});

test("Antigravity keeps healthy requests when an adjacent request has no timing", async (t) => {
  const { c, db, insert, stamp } = await nativeObserver(t);
  try {
    insert.run(0, 14, stamp(1, 0));
    for (const [i, output] of [1_896, 50, 2_800].entries()) {
      insert.run(i + 1, 15, Buffer.concat([stamp(1, 2 * i), i === 1 ? Buffer.alloc(0) : stamp(6, 2 * i + 1),
        stamp(7, 2 * i + 2), protoField(9, protoField(3, output))]));
    }
  } finally {
    db.close();
  }
  await c.begin("a");
  t.mock.timers.tick(6_200);
  c.end("a");
  t.mock.timers.tick(3_100);
  const saved = await c.finish();
  const ledger = new ledgerMod.UnifiedSpeedLedger(Date.now());
  ledger.hydrateFromDisk(saved);
  const snap = ledger.buildSnapshot(Date.now(), 30, []);
  assert.equal(snap.now.output10s, 4_696);
  assert.equal(snap.providers[0]?.outputWindow, 4_746);
  assert.equal(snap.buckets.reduce((sum, b) => sum + (b.arrivalTokens ?? 0), 0), 50);
});

async function runningNativeRequest(t: TestContext, output: number, elapsed = 2_200, mode?: "warm" | "text") {
  const { c, db, base, insert, stamp } = await nativeObserver(t);
  t.after(() => db.close());
  insert.run(0, 14, stamp(1, 0));
  insert.run(1, 15, Buffer.concat([stamp(1, 0), stamp(6, 1), stamp(7, 2), protoField(9, protoField(3, output))]));
  if (mode === "warm") {
    await c.begin("prev");
    c.end("prev", { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 });
  }
  await c.begin("a");
  const { snapshots } = await c.watch();
  if (mode === "text") {
    t.mock.timers.tick(1_000);
    c.text("a", "assistant_message", Math.round(output * 1.8), "m");
    t.mock.timers.tick(1_000);
    c.text("a", "assistant_message", Math.round(output * 3.6), "m");
  }
  t.mock.timers.tick(elapsed - (mode === "text" ? 2_000 : 0));
  await setImmediate();
  assert.equal(snapshots.at(-1)!.now.output10s, output);
  const origin = base * 1_000;
  return { c, snapshots, insert, stamp, origin, first: { start: origin + 1_000, at: origin + 2_000, output } };
}

for (const staleIdle of [false, true]) {
  test(`Antigravity P1-01 preserves the pre-restart native interval when the final receipt grows (stale idle=${staleIdle})`, async (t) => {
    const { c, first } = await runningNativeRequest(t, 6_000, 3_000);
    await c.restart();
    const { snapshots } = await c.watch();
    assert.equal(snapshots.at(-1)!.now.output10s, 6_000);
    await c.begin("a");
    t.mock.timers.tick(12_000);
    if (staleIdle) c.snapshot("idle", { inputTokens: 0, cachedInputTokens: 0, outputTokens: 10 });
    c.end("a", { inputTokens: 0, cachedInputTokens: 0, outputTokens: 6_150 });
    const saved = await c.finish();
    assert.deepEqual(saved.liveCalls.map(x => x.output), [6_150]);
    assert.deepEqual(saved.liveCalls[0]!.spans, [first]);
    assert.deepEqual(saved.liveCalls[0]!.untimed?.map(x => x.output), [150]);
    const ledger = new ledgerMod.UnifiedSpeedLedger(Date.now());
    ledger.hydrateFromDisk(saved);
    const snap = ledger.buildSnapshot(Date.now(), 30, []);
    assert.equal(snap.now.output60s, 6_000);
    assert.equal(snap.now.output10s, 0);
    assert.equal(snap.providers[0]!.outputWindow, 6_150);
  });
}

test("Antigravity P2-02 emits one historical timing for a confirmed native step despite duplicate receipts", async (t) => {
  const { c, first } = await runningNativeRequest(t, 100, 2_200, "text");
  const receipt = { inputTokens: 0, cachedInputTokens: 0, outputTokens: 100 };
  c.end("a", receipt);
  c.end("a", receipt);
  const saved = await c.finish();
  assert.deepEqual(c.timings.map(x => [x.source, x.agentId, x.output]), [["antigravity", "cold", 100]]);
  assert.deepEqual(saved.liveCalls.map(x => [x.output, x.spans]), [[100, [first]]]);
});

test("Antigravity retains a fast request in the live window and the historical timing store", async (t) => {
  const { TokenStatsStore } = await import("../token-stats/store");
  const { c, snapshots } = await runningNativeRequest(t, 6_000, 2_200, "text");
  const receipt = { inputTokens: 0, cachedInputTokens: 0, outputTokens: 6_000 };
  c.end("a", receipt);
  c.end("a", receipt);
  await setImmediate();
  const saved = await c.finish();
  assert.equal(snapshots.at(-1)!.now.liveTokPerSec, 600);
  assert.deepEqual(saved.liveCalls.map(call => call.output), [6_000]);
  assert.equal(c.timings.length, 1);
  const store = new TokenStatsStore();
  assert.equal(store.recordLiveTiming(c.timings[0]!), true);
  const restored = new TokenStatsStore();
  assert.equal(restored.hydrate(store.serializeEnvelope(), Date.now()), true);
  const stats = restored.buildSnapshot({ range: "7d", now: Date.now(), utcOffsetMinutes: 480 });
  assert.equal(stats.records.fastest?.tps, 5_000);
  assert.deepEqual(stats.speed, { p50: 5_000, p90: 5_000 });
  assert.equal(stats.totals.output, 0);
});

test("Antigravity preserves native timing when the receipt only reports output", async (t) => {
  const { c, first } = await runningNativeRequest(t, 100);
  c.emit({ event: { type: "turn_completed", turnId: "a", usage: { outputTokens: 100 } } });
  const saved = await c.finish();
  assert.deepEqual(saved.liveCalls.map(x => [x.output, x.spans]), [[100, [first]]]);
});

test("Antigravity ignores an older idle subtotal after recovery and accepts the later increase", async (t) => {
  const { c, snapshots, first } = await runningNativeRequest(t, 100);
  c.end("a");
  t.mock.timers.tick(3_100);
  await setImmediate();
  t.mock.timers.tick(25_000);
  await setImmediate();
  c.snapshot("idle", { inputTokens: 0, cachedInputTokens: 0, outputTokens: 10 });
  assert.equal(snapshots.at(-1)!.now.output60s, 100);
  c.snapshot("idle", { inputTokens: 10, cachedInputTokens: 0, outputTokens: 150 });
  const saved = await c.finish();
  assert.deepEqual(saved.liveCalls.map(x => [x.output, x.spans]), [[150, [first]]]);
});

test("Antigravity keeps the larger idle receipt during a delayed native timing retry", async (t) => {
  const { c, first } = await runningNativeRequest(t, 100);
  c.end("a");
  c.snapshot("idle", { inputTokens: 10, cachedInputTokens: 0, outputTokens: 150 });
  t.mock.timers.tick(3_100);
  await setImmediate();
  const saved = await c.finish();
  assert.deepEqual(saved.liveCalls.map(x => [x.output, x.spans]), [[150, [first]]]);
});

test("Antigravity accepts a tagged correction when the first native subtotal appeared only after completion", async (t) => {
  const { c, db, insert, stamp } = await nativeObserver(t);
  t.after(() => db.close());
  await c.begin("a");
  t.mock.timers.tick(2_200);
  c.end("a");
  insert.run(0, 14, stamp(1, 0));
  insert.run(1, 15, Buffer.concat([stamp(1, 0), stamp(6, 1), stamp(7, 2), protoField(9, protoField(3, 100))]));
  t.mock.timers.tick(3_100);
  await c.begin("b");
  c.end("a", { inputTokens: 10, cachedInputTokens: 0, outputTokens: 150 });
  const saved = await c.finish();
  assert.deepEqual(saved.liveCalls.map(x => [x.key, x.output, x.spans?.[0]?.output]), [["live:cold:a:rem", 150, 100]]);
});

for (const [output, delivery, timing] of [
  [25, "idle", "immediate"], [25, "after", "immediate"], [25, "idle", "tool"], [25, "after", "tool"],
  [25, "idle", "recovered"], [100, "idle", "recovered"], [175, "idle", "recovered"],
  [100, "after", "recovered"], [175, "after", "recovered"],
] as const) {
  test(`Antigravity keeps a successor's ${output} tokens with a pending native subtotal (${delivery}, ${timing})`, async (t) => {
    const { c } = await runningNativeRequest(t, 100);
    if (timing === "tool") {
      const tool = (status: string) => c.emit({ event: { type: "timeline", turnId: "a",
        item: { type: "tool_call", name: "shell", callId: "wait", status } } });
      tool("running");
      t.mock.timers.tick(12_000);
      tool("completed");
    }
    c.end("a");
    if (timing !== "immediate") t.mock.timers.tick(3_100);
    await c.begin("b");
    t.mock.timers.tick(1_000);
    const successor = { inputTokens: 3, cachedInputTokens: 0, outputTokens: output };
    if (delivery === "idle") c.snapshot("idle", successor);
    else c.refresh(successor);
    c.end("b");
    if (delivery === "after") await c.after("b");
    const receipt = { inputTokens: 10, cachedInputTokens: 0, outputTokens: 150 };
    c.end("a", receipt);
    c.end("a", receipt);
    const saved = await c.finish();
    assert.deepEqual(saved.liveCalls.map(x => [x.key, x.output]).sort(), [
      ["live:cold:a:rem", 150], ["live:cold:b:rem", output],
    ]);
    assert.deepEqual(saved.liveCalls.map(x => [x.key, x.input]).sort(), [
      ["live:cold:a:rem", 10], ["live:cold:b:rem", 3],
    ]);
  });
}

for (const restart of [false, true]) {
  test(`Antigravity ignores the previous native receipt on the successor (restart=${restart})`, async (t) => {
    const { c } = await runningNativeRequest(t, 100);
    c.end("a");
    if (restart) {
      t.mock.timers.tick(28_100);
      await c.restart();
      await c.watch();
    }
    await c.begin("b");
    c.snapshot("idle", { inputTokens: 0, cachedInputTokens: 0, outputTokens: 100 });
    c.end("b");
    const saved = await c.finish();
    assert.deepEqual(saved.liveCalls.map(x => [x.key, x.output]), [["live:cold:a:rem", 100]]);
    assert.deepEqual(saved.pendingTurns?.map(x => x.turnId), restart ? ["b"] : ["a", "b"]);
  });
}

for (const confirmation of ["none", "before", "after", "different"] as const) {
  test(`Antigravity resolves a silent successor's untagged snapshot against the earlier receipt (${confirmation})`, async (t) => {
    const { c } = await runningNativeRequest(t, 100);
    c.end("a");
    t.mock.timers.tick(3_100);
    await c.begin("b");
    t.mock.timers.tick(1_000);
    const receipt = { inputTokens: 10, cachedInputTokens: 0, outputTokens: 150 };
    c.snapshot("idle", receipt);
    c.end("b", confirmation === "before" ? receipt : undefined);
    c.end("a", receipt);
    c.end("a", receipt);
    if (confirmation === "after") c.end("b", receipt);
    if (confirmation === "different") c.snapshot("idle", { ...receipt, outputTokens: 25 });
    const saved = await c.finish();
    assert.deepEqual(saved.liveCalls.map(x => [x.key, x.output]).sort(), [
      ["live:cold:a:rem", 150],
      ...(confirmation === "none" ? [] : [["live:cold:b:rem", confirmation === "different" ? 25 : 150]]),
    ]);
  });
}

test("Antigravity keeps distinct idle receipts when another turn starts before native timing arrives", async (t) => {
  const { c } = await runningNativeRequest(t, 100);
  c.end("a");
  t.mock.timers.tick(3_100);
  await c.begin("b");
  t.mock.timers.tick(1_000);
  c.snapshot("idle", { inputTokens: 3, cachedInputTokens: 0, outputTokens: 175 });
  c.end("b");
  c.end("a", { inputTokens: 10, cachedInputTokens: 0, outputTokens: 150 });
  await c.begin("c");
  t.mock.timers.tick(1_000);
  c.snapshot("idle", { inputTokens: 4, cachedInputTokens: 0, outputTokens: 120 });
  c.end("c");
  const saved = await c.finish();
  assert.deepEqual(saved.liveCalls.map(x => [x.key, x.output]).sort(), [
    ["live:cold:a:rem", 150], ["live:cold:b:rem", 175], ["live:cold:c:rem", 120],
  ]);
});

for (const delivery of ["attached", "detached", "successor"] as const) {
  test(`Antigravity P1-02 rejects a replayed larger previous usage after native recovery (${delivery})`, async (t) => {
    const { c, snapshots, first } = await runningNativeRequest(t, 100);
    c.snapshot("running", c.previousUsage);
    c.end("a");
    t.mock.timers.tick(3_100);
    await setImmediate();
    if (delivery !== "attached") {
      t.mock.timers.tick(25_000);
      await setImmediate();
    }
    c.snapshot("idle", c.previousUsage);
    await setImmediate();
    assert.equal(snapshots.at(-1)!.providers[0]!.outputWindow, 100);
    const receipt = { inputTokens: 10, cachedInputTokens: 0, outputTokens: 150 };
    if (delivery === "successor") {
      await c.begin("b");
      c.end("a", receipt);
      c.end("a", receipt);
    } else {
      c.snapshot("idle", receipt);
    }
    const saved = await c.finish();
    assert.deepEqual(saved.liveCalls.map(x => [x.key, x.input, x.output, x.spans]), [["live:cold:a:rem", 10, 150, [first]]]);
    assert.deepEqual(saved.liveCalls[0]!.untimed?.map(x => x.output), [50]);
  });
}

for (const restart of [false, true]) {
  test(`Antigravity P1-02 corrects provisional idle totals against the original native subtotal (restart=${restart})`, async (t) => {
    const { c, first } = await runningNativeRequest(t, 100);
    c.end("a");
    t.mock.timers.tick(3_100);
    if (restart) t.mock.timers.tick(25_000);
    c.snapshot("idle", c.previousUsage);
    if (restart) {
      await c.restart();
      await c.watch();
    }
    c.snapshot("idle", { inputTokens: 0, cachedInputTokens: 0, outputTokens: 10 });
    c.snapshot("idle", { inputTokens: 10, cachedInputTokens: 0, outputTokens: 150 });
    const saved = await c.finish();
    assert.deepEqual(saved.liveCalls.map(x => [x.input, x.cacheRead, x.output, x.spans]), [[10, 0, 150, [first]]]);
    assert.deepEqual(saved.liveCalls[0]!.untimed?.map(x => x.output), [50]);
  });
}

for (const delivery of ["successor", "detached", "restart"] as const) {
  test(`Antigravity P1-02 corrects a recovered native subtotal once after ${delivery}`, async (t) => {
    const { c, snapshots, first } = await runningNativeRequest(t, 100);
    const receipt = { inputTokens: 10, cachedInputTokens: 0, outputTokens: 150 };
    c.end("a");
    t.mock.timers.tick(3_100);
    await setImmediate();
    assert.equal(snapshots.at(-1)!.now.output10s, 100);
    if (delivery === "successor") {
      await c.begin("b");
      c.end("a", receipt);
      c.end("a", receipt);
      t.mock.timers.tick(1_000);
      c.end("b", { inputTokens: 3, cachedInputTokens: 0, outputTokens: 25 });
    } else {
      t.mock.timers.tick(25_000);
      await setImmediate();
      if (delivery === "restart") {
        await c.restart();
        await c.watch();
      }
      c.snapshot("idle", receipt);
      c.snapshot("idle", receipt);
    }
    const saved = await c.finish();
    assert.deepEqual(saved.liveCalls.map(x => [x.key, x.input, x.output]).sort(), [
      ["live:cold:a:rem", 10, 150], ...(delivery === "successor" ? [["live:cold:b:rem", 3, 25]] : []),
    ]);
    const a = saved.liveCalls.find(x => x.key === "live:cold:a:rem")!;
    assert.deepEqual(a.spans, [first]);
    assert.deepEqual(a.untimed?.map(x => x.output), [50]);
  });
}

for (const lateTiming of [false, true, "idle", "warm"] as const) {
  test(`Antigravity P1-03 preserves native output before a long tool and times only the text remainder (late=${lateTiming})`, async (t) => {
    const { c, snapshots, first, origin, insert, stamp } = await runningNativeRequest(t, 100, 2_200,
      lateTiming === "warm" ? "warm" : undefined);
    const tool = (status: string) => c.emit({ event: { type: "timeline", turnId: "a",
      item: { type: "tool_call", name: "shell", callId: "tool", status } } });
    tool("running");
    t.mock.timers.tick(11_800);
    tool("completed");
    t.mock.timers.tick(1_000);
    c.text("a", "assistant_message", 270, "m");
    t.mock.timers.tick(1_000);
    c.text("a", "assistant_message", 540, "m");
    t.mock.timers.tick(100);
    const receipt = { inputTokens: 0, cachedInputTokens: 0, outputTokens: 150 };
    if (lateTiming === "warm") c.snapshot("running", receipt);
    if (lateTiming === "idle") c.snapshot("idle", receipt);
    else c.end("a", receipt);
    await setImmediate();
    assert.equal(snapshots.at(-1)!.now.output10s, 50);
    assert.equal(snapshots.at(-1)!.now.output60s, 150);
    const tail = { start: origin + 15_400, at: origin + 15_900, output: 50 };
    const replaceTiming = lateTiming === true || lateTiming === "idle";
    if (replaceTiming) {
      insert.run(2, 15, Buffer.concat([stamp(1, 14), protoTime(6, tail.start), protoTime(7, tail.at),
        protoField(9, protoField(3, 50))]));
      t.mock.timers.tick(3_100);
      await setImmediate();
      if (lateTiming === "idle") {
        c.snapshot("idle", { ...receipt, outputTokens: 120 });
        t.mock.timers.tick(25_000);
        await setImmediate();
        c.snapshot("idle", { ...receipt, outputTokens: 120 });
      }
    }
    const saved = await c.finish();
    const spans = saved.liveCalls.flatMap(x => x.spans ?? []);
    assert.equal(saved.liveCalls.reduce((n, x) => n + x.output, 0), 150);
    assert.deepEqual(spans[0], first);
    assert.equal(spans.slice(1).reduce((n, x) => n + x.output, 0), 50);
    if (replaceTiming) assert.deepEqual(spans, [first, tail]);
  });
}

for (const [skew, poll] of [[0, true], [100, true], [100, false]] as const) {
  test(`Antigravity P1-04 restores sparse steps after expiry without replaying recent output (skew=${skew}, poll=${poll})`, () => {
    const now = Date.now();
    const old = now - 66 * 60_000;
    const previous = new ledgerMod.UnifiedSpeedLedger(old);
    const spans = [{ start: old - 1_000, at: old, output: 100 }, { start: now - 2_000, at: now - 500, output: 200 }];
    for (const [i, span] of spans.entries()) {
      const at = span.at + (i === 1 ? skew : 0);
      previous.upsertCall({ key: `live:a:one:step:${i}`, agentId: "a", sessionId: "s", provider: "antigravity",
        model: null, parentSessionId: null, source: "live-stream", ...span, at,
        input: 10, cacheRead: 0, cacheWrite: 0 }, at);
    }
    const saved = previous.exportState(now);
    assert.deepEqual(saved.liveCalls.map(x => x.key), ["live:a:one:step:1"]);
    const ledger = new ledgerMod.UnifiedSpeedLedger(now);
    ledger.hydrateFromDisk(saved, now);
    const turn = { agentId: "a", sessionId: "s", model: null, turnId: "one", stepCount: 0,
      startedAt: old - 2_000, endedAt: now, baseline: null, superseded: false };
    const usage = { input: 20, output: 300, cached: 0, cacheWrite: 0, spans, lastRequestAt: now - 500 };
    const check = () => {
      const snap = ledger.buildSnapshot(now, 30, []);
      assert.equal(snap.now.output10s, 200);
      assert.equal(snap.now.output60s, 200);
      assert.equal(snap.buckets.reduce((n, b) => n + b.outputTokens, 0), 200);
    };
    check();
    if (poll) {
      for (const at of [old, now - 10_000]) {
        const stale = { ...usage, lastRequestAt: at, spans: [{ start: at - 1_000, at, output: 300 }] };
        assert.equal(ledger.updateRunningTurn(turn, stale), false);
        check();
      }
      assert.equal(ledger.updateRunningTurn(turn, usage), true);
      check();
      assert.equal(ledger.updateRunningTurn(turn, usage), false);
      check();
    }
    ledger.reconcileTurn(turn, usage);
    const before = ledger.exportState(now);
    assert.equal(ledger.applyNativeTiming(turn, { ...usage, input: 21 }), false);
    assert.deepEqual(ledger.exportState(now), before);
    assert.equal(ledger.applyNativeTiming(turn, usage), true);
    check();
    const settled = ledger.buildSnapshot(now, 30, []);
    assert.equal(settled.providers[0]!.outputWindow, 200);
    assert.equal(settled.buckets.reduce((sum, b) => sum + (b.arrivalTokens ?? 0), 0), 0);
    assert.equal(ledger.exportState(now).liveCalls.reduce((n, x) => n + x.output, 0), 300);
    assert.equal(ledger.exportState(now).liveCalls.some(x => x.inFlight), false);
  });
}

test("Antigravity retains confirmed progress through restart and finalizes a slow tool without double counting", async (t) => {
  const { c, db, insert, stamp } = await nativeObserver(t);
  try {
    insert.run(0, 14, stamp(1, 0));
    insert.run(1, 15, Buffer.concat([stamp(1, 0), stamp(6, 1), stamp(7, 2), protoField(9, protoField(3, 6_000))]));
  } finally {
    db.close();
  }
  await c.begin("a");
  await c.watch();
  t.mock.timers.tick(3_000);
  await setImmediate();
  await c.restart();
  const { snapshots } = await c.watch();
  assert.equal(snapshots.at(-1)!.now.output10s, 6_000);
  await c.begin("a");
  t.mock.timers.tick(1_000);
  await setImmediate();
  assert.equal(snapshots.at(-1)!.providers[0]!.outputWindow, 6_000);
  t.mock.timers.tick(11_000);
  c.end("a");
  await setImmediate();
  const saved = await c.finish();
  assert.deepEqual(saved.liveCalls.map(x => x.output), [6_000]);
  assert.equal(saved.liveCalls[0]?.spans?.[0]?.output, 6_000);
});

test("a final usage receipt can exceed the last running Antigravity request after an empty completion", async (t) => {
  const { c, db, insert, stamp } = await nativeObserver(t);
  try {
    insert.run(0, 14, stamp(1, 0));
    insert.run(1, 15, Buffer.concat([stamp(1, 0), stamp(6, 1), stamp(7, 2), protoField(9, protoField(3, 100))]));
  } finally {
    db.close();
  }
  await c.begin("a");
  const { snapshots } = await c.watch();
  t.mock.timers.tick(2_200);
  await setImmediate();
  assert.equal(snapshots.at(-1)!.now.output10s, 100);
  c.end("a");
  t.mock.timers.tick(3_100);
  await setImmediate();
  assert.equal(snapshots.at(-1)!.now.output10s, 100);
  c.end("a", { inputTokens: 10, outputTokens: 150, cachedInputTokens: 0 });
  const saved = await c.finish();
  assert.deepEqual(saved.liveCalls.map(x => [x.input, x.output]), [[10, 150]]);
  assert.deepEqual(saved.liveCalls[0]?.spans?.map(s => s.output), [100]);
  assert.deepEqual(saved.liveCalls[0]?.untimed?.map(s => s.output), [50]);
});

test("a restored Antigravity step is not counted twice when the new tracker starts at step zero", () => {
  const now = Date.now();
  const ledger = new ledgerMod.UnifiedSpeedLedger(now);
  const turn = { agentId: "a", sessionId: "s", model: null, turnId: "one", stepCount: 0,
    startedAt: now - 10_000, endedAt: now, baseline: null, superseded: false };
  const spans = [{ start: now - 4_000, at: now - 3_000, output: 100 }, { start: now - 2_000, at: now - 500, output: 200 }];
  const usage = { input: 20, output: 300, cached: 0, cacheWrite: 0, spans, lastRequestAt: now - 500 };
  ledger.upsertCall({ key: "live:a:one:step:0", agentId: "a", sessionId: "s", provider: "antigravity",
    model: null, parentSessionId: null, source: "live-stream", at: now - 3_000, start: now - 4_000,
    input: 10, cacheRead: 0, cacheWrite: 0, output: 100 });
  assert.equal(ledger.updateRunningTurn(turn, usage), true);
  assert.equal(ledger.updateRunningTurn(turn, usage), false);
  assert.equal(ledger.buildSnapshot(now, 30, []).now.output10s, 300);
  ledger.reconcileTurn(turn, usage);
  assert.equal(ledger.applyNativeTiming(turn, usage), true);
  assert.equal(ledger.buildSnapshot(now, 30, []).now.output10s, 300);
  assert.equal(ledger.exportState().liveCalls.some(c => c.inFlight), false);
});

for (const matches of [true, false]) {
  test(`Antigravity resolves a mid-request followup only with independent usage proof (match=${matches})`, async (t) => {
    const { c, db, insert, stamp } = await nativeObserver(t);
    const group = protoField(12, Buffer.from("group"));
    const step = (start: number, end: number, output: number) => Buffer.concat([
      group, stamp(1, start), stamp(6, start + 1), stamp(7, end),
      protoField(9, Buffer.concat([protoField(2, 1), protoField(3, output)])),
    ]);
    try {
      insert.run(0, 14, Buffer.concat([group, stamp(1, 0)]));
      insert.run(1, 15, step(0, 2, 741));
      insert.run(2, 15, step(2, 6, 1_493));
      insert.run(3, 14, Buffer.concat([group, stamp(1, 3), stamp(8, 6), protoField(33, 1)]));
      insert.run(4, 15, step(6, 8, 748));
      insert.run(5, 15, step(8, 10, 3_855));
    } finally {
      db.close();
    }
    await c.begin("a");
    t.mock.timers.tick(10_100);
    c.end("a", { inputTokens: matches ? 3 : 4, cachedInputTokens: 0, outputTokens: 6_096 });
    t.mock.timers.tick(3_200);
    const saved = await c.finish();
    assert.deepEqual(saved.liveCalls.map(x => x.output), [6_096]);
    assert.deepEqual(saved.liveCalls[0]?.spans?.map(s => s.output), matches ? [1_493, 748, 3_855] : undefined);
  });
}

for (const timing of ["corrupt", "missing"] as const) {
  test(`Antigravity M2 preserves confirmed totals and rejects a fake peak when timing is ${timing}`, async (t) => {
    const { c, db, insert, stamp } = await nativeObserver(t);
    try {
      const first = timing === "corrupt" ? protoField(6, Buffer.from([128])) : Buffer.alloc(0);
      insert.run(0, 14, stamp(1, 0));
      insert.run(1, 15, Buffer.concat([stamp(1, 0), first, stamp(7, 2), protoField(9, protoField(3, 1_896))]));
    } finally {
      db.close();
    }
    await c.begin("a");
    t.mock.timers.tick(2_200);
    c.end("a");
    t.mock.timers.tick(3_100);
    const saved = await c.finish();
    const ledger = new ledgerMod.UnifiedSpeedLedger(Date.now());
    ledger.hydrateFromDisk(saved);
    const snap = ledger.buildSnapshot(Date.now(), 30, []);
    assert.equal(snap.providers[0]?.outputWindow, 1_896);
    assert.equal(snap.buckets.at(-1)?.arrivalTokens, 1_896);
    assert.equal(snap.now.throughput60s, 0);
    assert.equal(snap.peak, null);
  });
}

test("Antigravity M2 attributes a bounded checkpoint to the original interval after delayed settlement", async (t) => {
  const { c, base, db, insert, stamp } = await nativeObserver(t);
  const origin = base * 1_000;
  try {
    insert.run(0, 14, stamp(1, 0));
    insert.run(1, 23, Buffer.concat([stamp(1, 0), protoTime(8, origin + 37_998), protoField(9, protoField(3, 4_761))]));
  } finally {
    db.close();
  }
  await c.begin("a");
  t.mock.timers.tick(38_000);
  c.end("a");
  t.mock.timers.tick(297_000);
  const saved = await c.finish();
  assert.deepEqual(saved.liveCalls[0]!.spans, [{ start: origin, at: origin + 37_998, output: 4_761 }]);
  const ledger = new ledgerMod.UnifiedSpeedLedger(Date.now());
  ledger.hydrateFromDisk(saved);
  const snap = ledger.buildSnapshot(Date.now(), 30, []);
  assert.equal(snap.buckets.reduce((n, b) => n + b.outputTokens, 0), 4_761);
  assert.equal(snap.now.throughput60s, 0);
  assert.equal(snap.agents[0]!.throughput2m, 0);
  assert.equal(snap.buckets.slice(-29).every(b => !b.arrivalTokens && !b.outputTokens), true);
});

test("Antigravity M2 updates a step and remainder atomically and does not add replayed shares", () => {
  const now = Date.now(), base = now - 29_000;
  const ledger = new ledgerMod.UnifiedSpeedLedger(now);
  const turn = { agentId: "a", sessionId: "s", model: null, turnId: "one", stepCount: 1,
    startedAt: base, endedAt: now, baseline: null, superseded: false };
  const common = { provider: "antigravity", agentId: "a", sessionId: "s", parentSessionId: null,
    source: "live-stream" as const, model: null, start: null, cacheWrite: 0 };
  ledger.upsertCall({ ...common, key: "live:a:one:step:0", at: base + 10_000, input: 2_262,
    cacheRead: 231_093, output: 754, untimed: [{ at: base + 10_000, output: 754 }] });
  ledger.upsertCall({ ...common, key: "live:a:one:rem", at: now, input: 3_009,
    cacheRead: 232_041, output: 1_142, untimed: [{ at: now, output: 1_142 }] });
  const native = { input: 5_271, cached: 463_134, cacheWrite: 0, output: 1_896, spans: [
    { start: base + 4_000, at: base + 9_000, output: 754 },
    { start: base + 18_000, at: base + 26_000, output: 1_142 },
  ] };
  const before = ledger.exportState();
  assert.equal(ledger.applyNativeTiming(turn, { ...native, output: 1_897 }), false);
  assert.deepEqual(ledger.exportState(), before);
  assert.equal(ledger.applyNativeTiming(turn, native), true);
  const first = ledger.buildSnapshot(now, 30, []);
  assert.equal(ledger.applyNativeTiming(turn, native), true);
  assert.deepEqual(ledger.buildSnapshot(now, 30, []), first);
  assert.equal(first.providers[0]!.callsWindow, 2);
  assert.equal(first.providers[0]!.outputWindow, 1_896);
  assert.equal(first.now.inputPerMin, 5_271 + 463_134);
  assert.equal(first.now.throughput60s, 31.6);
  assert.equal(first.buckets.reduce((n, b) => n + b.outputTokens, 0), 1_896);
  assert.equal(first.buckets.some(b => b.arrivalTokens), false);
});

test("Antigravity cold observer excludes previous usage and reconciles late totals once", async (t) => {
  const c = await coldObserver(t);
  const { begin, after, text, snapshot, actual, update, emit } = c;
  let saved: PersistedLiveSpeed;
  try {
    await begin("one");
    replayAntigravityText(t, c);
    emit({ event: { type: "turn_completed", turnId: "one" } });
    c.refresh(actual);
    await after("one");
    snapshot("idle", actual);

    await begin("two");
    snapshot("running", actual);
    t.mock.timers.tick(1_000);
    text("two", "assistant_message", 400, "m");
    t.mock.timers.tick(1_000);
    emit({ event: { type: "turn_completed", turnId: "two" } });
    await after("two");
    t.mock.timers.tick(1_000);
    update({ kind: "upsert", agent: { ...c.latest, activeTurn: { turnId: "two" } } });
    snapshot("idle", { inputTokens: 250, cachedInputTokens: 40, outputTokens: 100 });
    snapshot("idle", { inputTokens: 250, cachedInputTokens: 40, outputTokens: 100 });

    await begin("three");
    t.mock.timers.tick(1_000);
    text("three", "assistant_message", 360, "m");
    t.mock.timers.tick(1_000);
    emit({ event: { type: "turn_completed", turnId: "three" } });
    await after("three");
    t.mock.timers.tick(1_000);
    emit({ event: { type: "turn_started", turnId: "four" } });
    const confirmed = { inputTokens: 250, cachedInputTokens: 40, outputTokens: 100 };
    emit({ event: { type: "turn_completed", turnId: "three", usage: actual } });
    emit({ event: { type: "turn_completed", turnId: "four", usage: confirmed } });
    emit({ event: { type: "turn_completed", turnId: "four", usage: confirmed } });
  } finally {
    saved = await c.finish();
  }
  const ledger = new ledgerMod.UnifiedSpeedLedger(Date.now());
  ledger.hydrateFromDisk(saved);
  assert.deepEqual(ledger.exportState().liveCalls.map((c) => [c.key, c.input, c.cacheRead, c.output]), [
    ["live:cold:one:step:0", 5_271, 463_134, 1_896],
    ["live:cold:two:step:0", 250, 40, 100],
    ["live:cold:three:rem", 5_271, 463_134, 1_896],
    ["live:cold:four:rem", 250, 40, 100],
  ]);
});

test("archived Antigravity session persisted in live-speed.json is not double-counted by NativeLogTailer after plugin reload", async (t) => {
  const home = await mkdtemp(join(await realpath(tmpdir()), "live-speed-archived-reload-"));
  const dataDir = join(home, "data");
  const agyHome = join(home, "agy");
  const brain = join(agyHome, "brain");
  const originalHome = process.env.HOME;
  const originalDataDir = process.env.PASEO_PLUS_DATA_DIR;
  const originalAgyHome = process.env.ANTIGRAVITY_HOME;
  const originalCodexHome = process.env.CODEX_HOME;
  const originalPiDir = process.env.PI_CODING_AGENT_DIR;
  const originalPiSessionDir = process.env.PI_CODING_AGENT_SESSION_DIR;
  t.after(async () => {
    if (originalHome === undefined) delete process.env.HOME;
    else process.env.HOME = originalHome;
    if (originalDataDir === undefined) delete process.env.PASEO_PLUS_DATA_DIR;
    else process.env.PASEO_PLUS_DATA_DIR = originalDataDir;
    if (originalAgyHome === undefined) delete process.env.ANTIGRAVITY_HOME;
    else process.env.ANTIGRAVITY_HOME = originalAgyHome;
    if (originalCodexHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = originalCodexHome;
    if (originalPiDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = originalPiDir;
    if (originalPiSessionDir === undefined) delete process.env.PI_CODING_AGENT_SESSION_DIR;
    else process.env.PI_CODING_AGENT_SESSION_DIR = originalPiSessionDir;
    await rm(home, { recursive: true, force: true });
  });

  process.env.HOME = home;
  process.env.PASEO_PLUS_DATA_DIR = dataDir;
  process.env.ANTIGRAVITY_HOME = agyHome;
  process.env.CODEX_HOME = join(home, "empty-codex");
  process.env.PI_CODING_AGENT_DIR = join(home, "empty-pi");
  process.env.PI_CODING_AGENT_SESSION_DIR = join(home, "empty-pi-sessions");

  const now = Date.now();
  const agentId = "a9c4a42b-e926-425b-829b-577bac0fd4b9";
  const nativeSid = "acb49d58-9f9d-44c8-bcf2-80acb019bab4";
  const childSid = "c4b11c22-1111-4222-8333-444455556666";

  const writeTranscript = async (id: string, rows: unknown[]) => {
    const file = join(brain, id, ".system_generated", "logs", "transcript.jsonl");
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
  };

  // Native transcript for the archived agent (19,150 output tokens)
  await writeTranscript(nativeSid, [
    { step_index: 0, type: "USER_INPUT", status: "DONE", created_at: new Date(now - 240_000).toISOString(), content: "run" },
    { step_index: 1, type: "PLANNER_RESPONSE", status: "DONE", created_at: new Date(now - 230_000).toISOString(), model: "gemini-4-neon-high", input_tokens: 50_000, cache_read_tokens: 200_000, output_tokens: 19_150 },
    { step_index: 2, type: "GENERIC", status: "DONE", created_at: new Date(now - 100_000).toISOString() },
  ]);
  // Swarm child under the archived agent (must STILL be counted, never suppressed)
  await writeTranscript(childSid, [
    { step_index: 0, type: "SYSTEM_MESSAGE", status: "DONE", created_at: new Date(now - 180_000).toISOString(), content: `sender=${nativeSid} task` },
    { step_index: 1, type: "PLANNER_RESPONSE", status: "DONE", created_at: new Date(now - 150_000).toISOString(), model: "gemini-4-neon-high", input_tokens: 5_000, cache_read_tokens: 10_000, output_tokens: 1_200 },
    { step_index: 2, type: "GENERIC", status: "DONE", created_at: new Date(now - 135_000).toISOString() },
  ]);

  // Phase 1: Agent completes a turn before being archived (late sessionId binding also tested)
  let clock = now - 230_000;
  const nowMock = t.mock.method(Date, "now", () => clock);
  try {
    const hooks1 = new Map<string, (event: unknown, context: unknown) => Promise<void>>();
    const server1 = {
      addHook(name: string, handler: (event: unknown, context: unknown) => Promise<void>) {
        hooks1.set(name, handler);
        return () => hooks1.delete(name);
      },
      handle() {},
    } as unknown as PluginServerContext;
    let timeline1: (event: unknown) => void = () => assert.fail("timeline missing");
    let update1: (event: unknown) => void = () => assert.fail("update missing");
    const agentBase = {
      id: agentId,
      provider: "antigravity",
      model: "gemini-4-neon",
      status: "running",
    };
    const paseo1 = {
      agents: {
        list: async () => ({ entries: [], subscription: { release: async () => {} } }),
        subscribe(listener: typeof update1) { update1 = listener; return () => {}; },
        ref: () => ({
          refresh: async () => ({ agent: agentBase }),
          timeline: {
            subscribe(listener: typeof timeline1) {
              timeline1 = listener;
              return Object.assign(() => {}, { ready: Promise.resolve() });
            },
          },
        }),
      },
    };
    const cleanup1 = registerLiveSpeed(server1);
    try {
      await hooks1.get("agent.turn.before")!({ agent: agentBase, turnId: "init" }, { paseo: paseo1 });
      await setImmediate();
      clock = now - 229_000;
      timeline1({ event: { type: "timeline", item: { type: "assistant_message", messageId: "m1", text: "a".repeat(30_000) } } });
      clock = now - 100_000;
      timeline1({ event: { type: "timeline", item: { type: "assistant_message", messageId: "m1", text: "a".repeat(69_000) } } });
      timeline1({ event: { type: "turn_completed", turnId: "init", usage: { inputTokens: 50_000, cachedInputTokens: 200_000, outputTokens: 19_150 } } });
      // Native sessionId arrives via agent snapshot after step settlement -> bindLiveStreamSessionId updates stored call
      update1({
        kind: "upsert",
        agent: {
          ...agentBase,
          status: "idle",
          runtimeInfo: { sessionId: `plugin:${JSON.stringify({ version: 1, data: { sessionId: nativeSid } })}` },
        },
      });
    } finally {
      await cleanup1();
    }

    const saved: PersistedLiveSpeed = JSON.parse(await readFile(join(dataDir, "live-speed.json"), "utf8"));
    assert.equal(saved.liveCalls.length, 1);
    assert.equal(saved.liveCalls[0]!.sessionId, nativeSid, "persisted live call must record native sessionId");
    assert.equal(saved.liveCalls[0]!.agentId, agentId);

    // Phase 2: Plugin reloads after agent has been archived (scope: "active" returns empty)
    clock = now;
    let watchHandler2:
      | ((input: { windowMinutes: 30 | 60 }, ctx: { paseo: unknown; push: (s: unknown) => Promise<void>; signal: AbortSignal }) => void)
      | null = null;
    const server2 = {
      addHook: () => () => {},
      handle(contract: { name?: string }, handler: unknown) {
        if (contract?.name === "livespeed.updates") watchHandler2 = handler as typeof watchHandler2;
      },
    } as unknown as PluginServerContext;
    const paseo2 = {
      agents: {
        list: async () => ({ entries: [], subscription: { release: async () => {} } }),
        subscribe: () => () => {},
        ref: () => {
          throw new Error("should not attach observer for archived agent");
        },
      },
    };
    const cleanup2 = registerLiveSpeed(server2);
    try {
      const snap = await new Promise<ReturnType<typeof sharedMod.LiveSpeedSnapshotSchema.parse>>((resolve) => {
        const controller = new AbortController();
        watchHandler2!(
          { windowMinutes: 30 },
          {
            paseo: paseo2,
            signal: controller.signal,
            push: async (s) => {
              controller.abort();
              resolve(sharedMod.LiveSpeedSnapshotSchema.parse(s));
            },
          },
        );
      });
      const agyProvider = snap.providers.find((p) => p.provider === "antigravity");
      assert.ok(agyProvider);
      assert.equal(
        agyProvider.outputWindow,
        19_150 + 1_200,
        "archived live-stream session must not be double-counted with native log while preserving swarm child output",
      );
      assert.equal(agyProvider.callsWindow, 2, "1 hydrated live-stream call + 1 swarm child native call");
      assert.equal(snap.agents.length, 1, "archived coordinator and its swarm child merge cleanly onto the same session row");
      assert.equal(snap.agents[0]!.output10m, 19_150 + 1_200);
    } finally {
      await cleanup2();
    }
  } finally {
    nowMock.mock.restore();
  }
});

test("multi-step output preserves measured high rates and isolates untimed history", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "live-speed-span-cap-"));
  const originalDir = process.env.PASEO_PLUS_DATA_DIR;
  process.env.PASEO_PLUS_DATA_DIR = dir;
  t.after(async () => {
    if (originalDir === undefined) delete process.env.PASEO_PLUS_DATA_DIR;
    else process.env.PASEO_PLUS_DATA_DIR = originalDir;
    await rm(dir, { recursive: true, force: true });
  });

  const base = Date.parse("2026-12-17T02:50:50.000Z");
  let clock = base;
  t.mock.method(Date, "now", () => clock);
  t.mock.method(nativeMod.NativeLogTailer.prototype, "poll", async () => false);

  let watchHandler:
    | ((input: { windowMinutes: 30 | 60 }, ctx: { paseo: unknown; push: (s: unknown) => Promise<void>; signal: AbortSignal }) => void)
    | null = null;
  const server = {
    addHook: () => () => {},
    handle(contract: { name?: string }, handler: unknown) {
      if (contract?.name === "livespeed.updates") watchHandler = handler as typeof watchHandler;
    },
  } as unknown as PluginServerContext;

  const agent = {
    id: "agy-multistep",
    provider: "antigravity",
    model: "gemini-4-neon",
    status: "running",
    activeTurn: { turnId: "t-multi", startedAt: new Date(base).toISOString() },
  };
  let timeline: (event: unknown) => void = () => assert.fail("timeline missing");
  let resolveSub!: () => void;
  const subReady = new Promise<void>((resolve) => { resolveSub = resolve; });
  const paseo = {
    agents: {
      list: async () => ({ entries: [{ agent }], subscription: { release: async () => {} } }),
      subscribe: () => () => {},
      ref: () => ({
        refresh: async () => ({ agent }),
        subscribe: () => () => {},
        timeline: {
          subscribe(listener: typeof timeline) {
            timeline = listener;
            resolveSub();
            return Object.assign(() => {}, { ready: Promise.resolve() });
          },
        },
      }),
    },
  };

  const cleanup = registerLiveSpeed(server);
  const abort = new AbortController();
  const snap30 = () =>
    new Promise<ReturnType<typeof sharedMod.LiveSpeedSnapshotSchema.parse>>((resolve) => {
      const controller = new AbortController();
      watchHandler!(
        { windowMinutes: 30 },
        {
          paseo,
          signal: controller.signal,
          push: async (s) => {
            controller.abort();
            resolve(sharedMod.LiveSpeedSnapshotSchema.parse(s));
          },
        },
      );
    });

  try {
    watchHandler!({ windowMinutes: 30 }, { paseo, signal: abort.signal, push: async () => {} });
    await subReady;
    await setImmediate();

    clock = base;
    timeline({ event: { type: "turn_started", turnId: "t-multi" } });
    // 6 brief <100ms narration chunks separated by tool calls
    for (let i = 0; i < 6; i++) {
      const tAt = base + i * 25_000;
      clock = tAt;
      timeline({ event: { type: "timeline", item: { type: "assistant_message", messageId: `nar-${i}`, text: "x".repeat(720) } } });
      timeline({ event: { type: "timeline", item: { type: "tool_call", callId: `tc-${i}`, name: "run_command", status: "running" } } });
      clock = tAt + 15_000;
      timeline({ event: { type: "timeline", item: { type: "tool_call", callId: `tc-${i}`, name: "run_command", status: "completed" } } });
    }
    // Final visible answer streamed over 8.7s (~10,800 chars -> 3,000 estimated tokens at 3.6 chars per token)
    clock = base + 240_000;
    timeline({ event: { type: "timeline", item: { type: "assistant_message", messageId: "final", text: "y".repeat(5_400) } } });
    clock = base + 248_700;
    timeline({ event: { type: "timeline", item: { type: "assistant_message", messageId: "final", text: "y".repeat(10_800) } } });
    clock = base + 249_000;
    // Turn-end usage includes ~13,000 hidden thinking tokens (total 17,369)
    timeline({ event: { type: "turn_completed", turnId: "t-multi", usage: { inputTokens: 70_000, cachedInputTokens: 500_000, outputTokens: 17_369 } } });

    const snap = await snap30();
    assert.equal(snap.providers[0]!.outputWindow, 17_369, "outputWindow must strictly conserve all 17,369 tokens");
    assert.equal(snap.agents[0]!.output10m, 17_369, "output10m must strictly conserve all 17,369 tokens");
    assert.equal(snap.buckets.reduce((sum, b) => sum + b.outputTokens, 0), 3_000);
  } finally {
    abort.abort();
    await cleanup();
  }

  const saved: PersistedLiveSpeed = JSON.parse(await readFile(join(dir, "live-speed.json"), "utf8"));
  assert.equal(saved.liveCalls.length, 1);
  const call = saved.liveCalls[0]!;
  const spanSum = (call.spans ?? []).reduce((s, sp) => s + sp.output, 0);
  const untimedSum = (call.untimed ?? []).reduce((s, u) => s + u.output, 0);
  assert.equal(spanSum + untimedSum, 17_369, "persisted spans + untimed must exactly equal call.output");
  assert.ok(untimedSum > 10_000, "hidden thinking tokens and oversized micro-bursts must route to untimed");
  for (const sp of call.spans ?? []) {
    if (sp.start === null) {
      assert.ok(sp.output <= 100, `point span must stay <= 100 tokens, got ${sp.output}`);
    } else {
      assert.equal(sp.output, 3_000);
      assert.equal(sp.at - sp.start, 8_700);
    }
  }

  // Legacy persisted live-speed.json with oversized start:null spans is also isolated on hydration
  const legacyNow = base + 260_000;
  const legacyLedger = new ledgerMod.UnifiedSpeedLedger(legacyNow);
  legacyLedger.hydrateFromDisk(
    {
      version: 1,
      calibrations: {},
      liveCalls: [
        {
          key: "live:legacy:t1:step:0",
          provider: "antigravity",
          source: "live-stream",
          sessionId: "legacy-sid",
          parentSessionId: null,
          agentId: "legacy-agent",
          model: "gemini-4-neon",
          start: legacyNow - 40_000,
          at: legacyNow - 5_000,
          input: 1_000,
          cacheRead: 0,
          cacheWrite: 0,
          output: 2_053,
          spans: [
            { start: null, at: legacyNow - 30_000, output: 1_053 },
            { start: legacyNow - 15_000, at: legacyNow - 5_000, output: 1_000 },
          ],
        },
      ],
    },
    legacyNow,
  );
  const legacySnap = sharedMod.LiveSpeedSnapshotSchema.parse(legacyLedger.buildSnapshot(legacyNow, 30, []));
  assert.equal(legacySnap.providers[0]!.outputWindow, 2_053);
  assert.equal(legacySnap.agents[0]!.output10m, 2_053);
  assert.equal(legacySnap.buckets.reduce((s, b) => s + b.outputTokens, 0), 1_000, "oversized legacy start:null span must not enter buckets");
});

test("post-reload partial turn conserves full output in output10m and outputWindow without spiking buckets", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "live-speed-partial-conserve-"));
  const originalDir = process.env.PASEO_PLUS_DATA_DIR;
  process.env.PASEO_PLUS_DATA_DIR = dir;
  t.after(async () => {
    if (originalDir === undefined) delete process.env.PASEO_PLUS_DATA_DIR;
    else process.env.PASEO_PLUS_DATA_DIR = originalDir;
    await rm(dir, { recursive: true, force: true });
  });

  const base = Date.parse("2026-12-17T03:12:16.000Z");
  let clock = base;
  t.mock.method(Date, "now", () => clock);
  t.mock.method(nativeMod.NativeLogTailer.prototype, "poll", async () => false);

  let watchHandler:
    | ((input: { windowMinutes: 30 | 60 }, ctx: { paseo: unknown; push: (s: unknown) => Promise<void>; signal: AbortSignal }) => void)
    | null = null;
  const server = {
    addHook: () => () => {},
    handle(contract: { name?: string }, handler: unknown) {
      if (contract?.name === "livespeed.updates") watchHandler = handler as typeof watchHandler;
    },
  } as unknown as PluginServerContext;

  const agent = {
    id: "f3717928-b427-4f05-8a9a-60121ea0813a",
    provider: "antigravity",
    model: "gemini-4-neon",
    status: "running",
    activeTurn: { turnId: "post-reload", startedAt: new Date(base - 240_000).toISOString() },
  };
  let timeline: (event: unknown) => void = () => assert.fail("timeline missing");
  let resolveRefreshed!: () => void;
  const refreshedPromise = new Promise<void>((resolve) => { resolveRefreshed = resolve; });
  const paseo = {
    agents: {
      list: async () => ({ entries: [{ agent }], subscription: { release: async () => {} } }),
      subscribe: () => () => {},
      ref: () => ({
        refresh: async () => {
          resolveRefreshed();
          return { agent };
        },
        subscribe: () => () => {},
        timeline: {
          subscribe(listener: typeof timeline) {
            timeline = listener;
            return Object.assign(() => {}, { ready: Promise.resolve() });
          },
        },
      }),
    },
  };

  const cleanup = registerLiveSpeed(server);
  const abort = new AbortController();
  const snap30 = () =>
    new Promise<ReturnType<typeof sharedMod.LiveSpeedSnapshotSchema.parse>>((resolve) => {
      const controller = new AbortController();
      watchHandler!(
        { windowMinutes: 30 },
        {
          paseo,
          signal: controller.signal,
          push: async (s) => {
            controller.abort();
            resolve(sharedMod.LiveSpeedSnapshotSchema.parse(s));
          },
        },
      );
    });

  try {
    watchHandler!({ windowMinutes: 30 }, { paseo, signal: abort.signal, push: async () => {} });
    await refreshedPromise;
    await setImmediate();

    // Only 343 tokens observed in the last 22s after reload; total turn output is 23,358
    clock = base + 12_000;
    timeline({ event: { type: "timeline", item: { type: "assistant_message", messageId: "p1", text: "a".repeat(184) } } });
    clock = base + 17_000;
    timeline({ event: { type: "timeline", item: { type: "assistant_message", messageId: "p2", text: "b".repeat(525) } } });
    clock = base + 22_000;
    timeline({ event: { type: "timeline", item: { type: "assistant_message", messageId: "p2", text: "b".repeat(1_051) } } });
    clock = base + 22_500;
    timeline({ event: { type: "turn_completed", turnId: "post-reload", usage: { inputTokens: 244_953, cachedInputTokens: 4_098_874, outputTokens: 23_358 } } });

    const snap = await snap30();
    assert.equal(snap.agents[0]!.output10m, 23_358, "partial turn output10m must conserve all 23,358 tokens");
    assert.equal(snap.providers[0]!.outputWindow, 23_358, "partial turn outputWindow must conserve all 23,358 tokens");
    assert.equal(snap.agents[0]!.lastOutputTokens, 23_358);
    assert.equal(snap.buckets.reduce((s, b) => s + b.outputTokens, 0), 343, "only observed 343 tokens enter 10s buckets");
    assert.ok((snap.peak?.outputPerSec ?? 0) < 60, `no bucket spike from unallocated partial tokens, got ${snap.peak?.outputPerSec}`);
  } finally {
    abort.abort();
    await cleanup();
  }

  const saved: PersistedLiveSpeed = JSON.parse(await readFile(join(dir, "live-speed.json"), "utf8"));
  const restored = new ledgerMod.UnifiedSpeedLedger(base + 25_000);
  restored.hydrateFromDisk(saved, base + 25_000);
  const reloaded = sharedMod.LiveSpeedSnapshotSchema.parse(restored.buildSnapshot(base + 25_000, 30, []));
  assert.equal(reloaded.agents[0]!.output10m, 23_358);
  assert.equal(reloaded.providers[0]!.outputWindow, 23_358);
  assert.equal(reloaded.buckets.reduce((s, b) => s + b.outputTokens, 0), 343);
});

test("active external swarm children clear parent tool wait when producing tokens while preserving permission waits", () => {
  const now = Date.parse("2026-12-17T03:20:00.000Z");
  const ledger = new ledgerMod.UnifiedSpeedLedger(now);
  ledger.updateDirectory({
    agentId: "agent-coord",
    sessionId: "coord-sid",
    workspaceId: "ws-1",
    provider: "antigravity",
    model: "gemini-4-neon",
    title: "Swarm Coord",
    status: "running",
  });
  ledger.updateParentLinks([{ provider: "antigravity", sessionId: "worker-sid", parentSessionId: "coord-sid" }]);
  ledger.updateActiveExternalSessions([{ provider: "antigravity", sessionId: "worker-sid" }]);
  ledger.upsertCall(
    {
      key: "native:antigravity:agy:worker-sid:1",
      provider: "antigravity",
      source: "native-log",
      sessionId: "worker-sid",
      parentSessionId: "coord-sid",
      agentId: null,
      model: "gemini-4-neon-high",
      start: now - 30_000,
      at: now - 2_000,
      input: 1_000,
      cacheRead: 0,
      cacheWrite: 0,
      output: 6_000,
    },
    now,
  );

  // The parent waits while the child contributes 8 seconds of output.
  const tracker = new turnSpeedMod.AgentTurnTracker(
    { agentId: "agent-coord", provider: "antigravity", model: "gemini-4-neon", title: "Swarm Coord", workspaceId: "ws-1" },
    { charsPerToken: () => 3.6, learnedCharsPerToken: () => undefined, onCalibration: () => {}, now: () => now },
  );
  tracker.dispatch({ t: "turn_started", at: now - 40_000, turnId: "t-coord" });
  tracker.dispatch({ t: "tool_started", at: now - 35_000 });

  const toolSnap = sharedMod.LiveSpeedSnapshotSchema.parse(ledger.buildSnapshot(now, 30, [tracker]));
  const coordRow = toolSnap.agents[0]!;
  assert.equal(coordRow.waiting, null, "active external children with recent output must clear parent tool wait");
  assert.equal(coordRow.liveTokPerSec, 171.4);
  assert.deepEqual(sharedMod.resolveAgentDisplayRate(coordRow, now), { rate: 171.4, mode: "live" });
  assert.deepEqual(sharedMod.resolveHeadlineRate(toolSnap), { rate: 171.4, mode: "live" });

  // Permission wait changes activity state without erasing the recent output.
  tracker.dispatch({ t: "user_wait_started", at: now - 1_000 });
  const permSnap = sharedMod.LiveSpeedSnapshotSchema.parse(ledger.buildSnapshot(now, 30, [tracker]));
  assert.equal(permSnap.agents[0]!.waiting, "permission");
  assert.deepEqual(sharedMod.resolveAgentDisplayRate(permSnap.agents[0]!, now), { rate: 171.4, mode: "live" });
  assert.equal(sharedMod.isAgentActivelyOutputting(permSnap.agents[0]!, now), false);
  assert.equal(ledger.buildSummary(now + 10_000, [tracker]).liveRate, 0);
});

test("Codex P2-01 replaces growing arguments on the same running tool and yields to native output", async (t) => {
  t.mock.method(nativeMod.NativeLogTailer.prototype, "pollCodex", async () => false);
  const observe = t.mock.method(ledgerMod.UnifiedSpeedLedger.prototype, "observeCodexTool");
  const c = await coldObserver(t, "codex-live", "codex");
  const start = Date.now();
  await c.begin("one");
  const { snapshots, summaries } = await c.watch();
  const tool = (length: number) => c.emit({ event: { type: "timeline", turnId: "one", item: {
    type: "tool_call", name: "run_command", callId: "same", status: "running",
    detail: { type: "shell", command: "x".repeat(length), output: "y".repeat(50_000) },
  } } });
  const check = async (output: number) => {
    t.mock.timers.tick(1_000);
    await setImmediate();
    assert.equal(snapshots.at(-1)!.now.output10s, output);
    assert.equal(summaries.at(-1)!.liveRate, output / 10);
  };
  try {
    t.mock.timers.tick(2_000);
    tool(36);
    await check(10);
    tool(3_600);
    tool(3_600);
    await check(1_000);
    const ledger = observe.mock.calls[0]!.this as InstanceType<typeof ledgerMod.UnifiedSpeedLedger>;
    ledger.upsertCall({ key: "native:codex:one", provider: "codex", source: "native-log", agentId: null,
      model: null, parentSessionId: null, sessionId: "codex-live", start, at: start + 2_000,
      input: 20, cacheRead: 0, cacheWrite: 0, output: 1_250 });
    await check(1_250);
  } finally {
    await c.close();
  }
});

test("Codex exposes tool arguments before native settlement and never estimates results", async (t) => {
  const poll = t.mock.method(nativeMod.NativeLogTailer.prototype, "pollCodex", async () => false);
  const c = await coldObserver(t, "codex-live", "codex");
  await c.begin("one");
  const { snapshots, summaries } = await c.watch();
  t.mock.timers.tick(2_000);
  const tool = (status: string) => c.emit({ event: { type: "timeline", turnId: "one", item: {
    type: "tool_call", name: "run_command", callId: "call", status,
    detail: { type: "shell", command: "x".repeat(720), output: "y".repeat(50_000) },
  } } });
  tool("running");
  tool("running");
  t.mock.timers.tick(1_000);
  await setImmediate();
  assert.equal(poll.mock.callCount(), 1);
  assert.equal(summaries.at(-1)!.liveRate, 20);
  assert.equal(snapshots.at(-1)!.now.output10s, 200);
  assert.equal(snapshots.at(-1)!.agents[0]!.approx, true);
  tool("completed");
  t.mock.timers.tick(1_000);
  await setImmediate();
  assert.equal(summaries.at(-1)!.liveRate, 20);
  t.mock.timers.tick(9_000);
  await setImmediate();
  assert.equal(summaries.at(-1)!.liveRate, 0);
  c.end("one");
  await c.close();
  await assert.rejects(readFile(join(c.dir, "live-speed.json")), { code: "ENOENT" });
});

test("Codex native replay never moves generation across tool execution", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "codex-tool-rate-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const now = Date.now();
  const path = join(dir, "rollout-live.jsonl");
  const usage = { input_tokens: 1000, output_tokens: 2_000, total_tokens: 3_000 };
  const line = (offset: number, type: string, payload: unknown) =>
    JSON.stringify({ timestamp: new Date(now + offset).toISOString(), type, payload }) + "\n";
  const start = line(-21_000, "session_meta", { id: "codex-live" }) +
    line(-20_000, "event_msg", { type: "task_started" }) +
    line(-18_000, "token_usage_record", { thread_id: "codex-live", response_id: "r1", usage, thread_token_usage: usage });
  const end = line(-2_000, "response_item", { type: "custom_tool_call_output" }) +
    line(-1_900, "event_msg", { type: "token_count", info: { last_token_usage: usage, total_token_usage: usage } });
  await writeFile(path, start);
  const ledger = new ledgerMod.UnifiedSpeedLedger(now);
  const tailer = new nativeMod.NativeLogTailer({ roots: [{ source: "codex", path: dir }], now: () => now,
    onCall: c => { ledger.upsertCall({ ...c, agentId: null, source: "native-log", provider: "codex" }, now); } });
  await tailer.poll(true);
  const snap = ledger.buildSnapshot(now, 30, []);
  assert.equal(snap.now.output60s, 2_000);
  assert.equal(snap.now.output10s, 0);
  assert.equal(snap.providers[0]!.outputWindow, 2_000);
  await writeFile(path, start + end);
  await writeFile(join(dir, "rollout-secondary.jsonl"),
    line(-1_000, "session_meta", { id: "second" }) +
    line(-900, "event_msg", { type: "task_started" }) +
    line(-878, "token_usage_record", { thread_id: "second", response_id: "r2", usage, thread_token_usage: usage }));
  await Promise.all([tailer.pollCodex(new Set(["codex-live"])), tailer.poll(true)]);
  const replay = ledger.buildSnapshot(now, 30, []);
  assert.equal(replay.now.output60s, 4_000);
  assert.equal(replay.now.output10s, 2_000);
  assert.equal(replay.agents.find(a => a.sessionId === "second")?.lastDecodeMs, 22);
});

test("Codex preserves the first usage timestamp even when the request start is unknown", () => {
  const now = Date.now();
  const ledger = new ledgerMod.UnifiedSpeedLedger(now);
  const call = { key: "native:codex:one", agentId: null, sessionId: "s", provider: "codex",
    model: null, parentSessionId: null, source: "native-log" as const, at: now - 10_001, start: null,
    input: 10, cacheRead: 0, cacheWrite: 0, output: 329 };
  assert.equal(ledger.upsertCall(call, now), true);
  assert.equal(ledger.upsertCall({ ...call, at: now - 10_000 }, now), false);
  const snapshot = ledger.buildSnapshot(now, 30, []);
  assert.equal(snapshot.agents[0]?.lastOutputAt, now - 10_001);
  assert.equal(snapshot.providers[0]?.outputWindow, 329);
  assert.equal(snapshot.now.output10s, 0);
});

test("Codex tool estimates yield to native counts, preserve child output and skip time waiting on commands", () => {
  const now = Date.parse("2026-12-22T12:00:00Z");
  const ledger = new ledgerMod.UnifiedSpeedLedger(now);
  const tracker = new turnSpeedMod.AgentTurnTracker({ agentId: "a", provider: "codex" }, {
    nativeSettlement: true, charsPerToken: () => 3.6, learnedCharsPerToken: () => undefined, onCalibration: () => {},
  });
  ledger.updateDirectory({ agentId: "a", provider: "codex", sessionId: "s", status: "running",
    model: null, title: null, workspaceId: null });
  tracker.dispatch({ t: "turn_started", at: now, turnId: "1" });
  ledger.observeCodexTool(tracker, "first", 720, now + 2_000);
  tracker.dispatch({ t: "tool_started", at: now + 2_000 });
  ledger.observeCodexTool(tracker, "first", 720, now + 2_001);
  assert.equal(ledger.buildSummary(now + 2_000, [tracker]).liveRate, 20);
  const call = { provider: "codex", agentId: null, source: "native-log" as const, model: null, start: now,
    at: now + 1_985, input: 20, output: 1_400, cacheRead: 0, cacheWrite: 0 };
  ledger.upsertCall({ ...call, key: "child", sessionId: "s1", parentSessionId: "s", output: 100 }, now + 2_000);
  assert.equal(ledger.buildSummary(now + 2_000, [tracker]).liveRate, 30);
  ledger.upsertCall({ ...call, key: "parent", sessionId: "s", parentSessionId: null }, now + 2_000);
  assert.equal(ledger.buildSummary(now + 2_000, [tracker]).liveRate, 150);
  assert.equal(ledger.buildSnapshot(now + 2_000, 30, [tracker]).now.output60s, 1_500);
  tracker.dispatch({ t: "tool_ended", at: now + 18_000 });
  ledger.observeCodexTool(tracker, "next", 360, now + 19_000);
  assert.equal(ledger.buildSummary(now + 19_000, [tracker]).liveRate, 10);
  tracker.dispatch({ t: "turn_ended", at: now + 20_000, turnId: "1", kind: "completed" });
  tracker.dispatch({ t: "turn_started", at: now + 21_000, turnId: "2" });
  assert.equal(ledger.buildSummary(now + 21_000, [tracker]).liveRate, 0);
});

test("Codex owned child sessions replace their own tool estimates when native usage arrives", () => {
  const now = Date.now();
  const ledger = new ledgerMod.UnifiedSpeedLedger(now);
  const tracker = new turnSpeedMod.AgentTurnTracker({ agentId: "child", provider: "codex" }, {
    nativeSettlement: true, charsPerToken: () => 3.6, learnedCharsPerToken: () => undefined, onCalibration: () => {},
  });
  ledger.updateDirectory({ agentId: "child", provider: "codex", sessionId: "c", status: "running",
    model: null, title: null, workspaceId: null });
  tracker.dispatch({ t: "turn_started", at: now - 2_000, turnId: "1" });
  ledger.observeCodexTool(tracker, "first", 720, now);
  assert.equal(ledger.buildSummary(now, [tracker]).liveRate, 20);
  ledger.upsertCall({ provider: "codex", agentId: null, source: "native-log", model: null,
    key: "child", sessionId: "c", parentSessionId: "p", start: now - 2_000, at: now,
    input: 20, output: 250, cacheRead: 0, cacheWrite: 0 }, now);
  assert.equal(ledger.buildSummary(now, [tracker]).liveRate, 25);
});

test("NativeLogTailer excludes codex archived_sessions roots and directories while tailing active sessions", async (t) => {
  const defaultLive = nativeMod.liveNativeLogRoots("/fake/home", {});
  assert.ok(
    defaultLive.some((r) => r.source === "codex" && r.path.endsWith("/.codex/sessions")),
    "active codex sessions root must be included",
  );
  assert.ok(
    !defaultLive.some((r) => r.source === "codex" && r.path.includes("archived_sessions")),
    "codex archived_sessions root must be excluded from live roots",
  );

  const customLive = nativeMod.liveNativeLogRoots("/fake/home", { CODEX_HOME: "/custom/codex" });
  assert.ok(customLive.some((r) => r.source === "codex" && r.path === "/custom/codex/sessions"));
  assert.ok(!customLive.some((r) => r.source === "codex" && r.path.includes("archived_sessions")));

  const dir = await mkdtemp(join(await realpath(tmpdir()), "live-speed-codex-archived-"));
  t.after(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  const sessionsDir = join(dir, "codex", "sessions", "2026", "12", "19");
  const archivedDir = join(dir, "codex", "archived_sessions");
  await mkdir(sessionsDir, { recursive: true });
  await mkdir(archivedDir, { recursive: true });

  const makeCodexJsonl = (sessionId: string, responseId: string, output: number) =>
    [
      JSON.stringify({
        timestamp: "2026-12-19T06:00:00.000Z",
        type: "session_meta",
        payload: { id: sessionId, cwd: "/tmp/proj" },
      }),
      JSON.stringify({
        timestamp: "2026-12-19T06:00:01.000Z",
        type: "event_msg",
        payload: { type: "user_message" },
      }),
      JSON.stringify({
        timestamp: "2026-12-19T06:00:05.000Z",
        type: "token_usage_record",
        payload: {
          response_id: responseId,
          thread_id: sessionId,
          usage: { input_tokens: 500, cached_input_tokens: 100, output_tokens: output, reasoning_output_tokens: 0 },
          thread_token_usage: {
            input_tokens: 500,
            cached_input_tokens: 100,
            output_tokens: output,
            reasoning_output_tokens: 0,
            total_tokens: 500 + output,
          },
        },
      }),
    ].join("\n") + "\n";

  await writeFile(join(sessionsDir, "rollout-2026-12-19T06-00-00-active-1.jsonl"), makeCodexJsonl("active-1", "resp-active", 320));
  await writeFile(join(archivedDir, "rollout-2026-12-19T06-00-00-archived-1.jsonl"), makeCodexJsonl("archived-1", "resp-archived", 999));

  const seenExplicit: string[] = [];
  const tailerExplicit = new nativeMod.NativeLogTailer({
    roots: [
      { source: "codex", path: join(dir, "codex", "sessions") },
      { source: "codex", path: archivedDir },
    ],
    onCall: (call) => seenExplicit.push(call.sessionId),
  });
  await tailerExplicit.poll(true);
  assert.deepEqual(seenExplicit, ["active-1"]);

  const seenParent: string[] = [];
  const tailerParent = new nativeMod.NativeLogTailer({
    roots: [{ source: "codex", path: join(dir, "codex") }],
    onCall: (call) => seenParent.push(call.sessionId),
  });
  await tailerParent.poll(true);
  assert.deepEqual(seenParent, ["active-1"]);
});

test("collector backs off native polling and suppresses duplicate broadcasts when idle, polls fast while active and during post-turn grace, and wakes immediately on turn hooks", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "live-speed-idle-backoff-"));
  const originalDir = process.env.PASEO_PLUS_DATA_DIR;
  process.env.PASEO_PLUS_DATA_DIR = dir;
  t.after(async () => {
    if (originalDir === undefined) delete process.env.PASEO_PLUS_DATA_DIR;
    else process.env.PASEO_PLUS_DATA_DIR = originalDir;
    await rm(dir, { recursive: true, force: true });
  });

  const base = Date.parse("2026-12-19T06:00:00.000Z");
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: base });

  const pollCalls: Array<{ at: number; rescan: boolean }> = [];
  t.mock.method(nativeMod.NativeLogTailer.prototype, "poll", async (rescan: boolean) => {
    pollCalls.push({ at: Date.now() - base, rescan });
    return false;
  });

  const hooks = new Map<string, (event: unknown, context: unknown) => Promise<void>>();
  let watchHandler:
    | ((input: { windowMinutes: 30 | 60 }, ctx: { paseo: unknown; push: (s: unknown) => Promise<void>; signal: AbortSignal }) => void)
    | null = null;
  const server = {
    addHook(name: string, handler: (event: unknown, context: unknown) => Promise<void>) {
      hooks.set(name, handler);
      return () => hooks.delete(name);
    },
    handle(contract: { name?: string }, handler: unknown) {
      if (contract?.name === "livespeed.updates") watchHandler = handler as typeof watchHandler;
    },
  } as unknown as PluginServerContext;

  const agent = {
    id: "claude-idle-test",
    provider: "claude",
    model: "claude-sonnet",
    title: "Idle Test",
    workspaceId: "ws-1",
    status: "idle",
  };
  let agentStatus = "idle";
  const paseo = {
    agents: {
      list: async () => ({ entries: [], subscription: { release: async () => {} } }),
      subscribe: () => () => {},
      ref: () => ({
        refresh: async () => ({ agent: { ...agent, status: agentStatus } }),
        subscribe: () => () => {},
        timeline: {
          subscribe: () => Object.assign(() => {}, { ready: Promise.resolve() }),
        },
      }),
    },
  };

  const cleanup = registerLiveSpeed(server);
  const abort = new AbortController();
  const pushed: Array<ReturnType<typeof sharedMod.LiveSpeedSnapshotSchema.parse>> = [];
  let resolveInitialPush!: () => void;
  const initialPush = new Promise<void>((resolve) => {
    resolveInitialPush = resolve;
  });

  const drain = async () => {
    for (let i = 0; i < 6; i += 1) await setImmediate();
  };

  try {
    watchHandler!(
      { windowMinutes: 30 },
      {
        paseo,
        signal: abort.signal,
        push: async (snap) => {
          pushed.push(sharedMod.LiveSpeedSnapshotSchema.parse(snap));
          resolveInitialPush();
        },
      },
    );
    await initialPush;
    await drain();
    assert.equal(pushed.length, 1, "initial subscribe pushes initial snapshot once");
    pollCalls.length = 0;
    pushed.length = 0;

    // 1. Completely idle: no 1s/9s native scans and no duplicate broadcasts for 55s
    t.mock.timers.tick(55_000);
    await drain();
    assert.equal(pollCalls.length, 0, "must not poll native logs during idle backoff window");
    assert.equal(pushed.length, 0, "must not push unchanged snapshots while idle");

    // 2. Reaching 60s idle interval runs one idle rescan and still suppresses unchanged idle broadcast
    t.mock.timers.tick(5_000);
    await drain();
    assert.deepEqual(pollCalls, [{ at: 60_000, rescan: true }]);
    assert.equal(pushed.length, 0, "unchanged idle snapshot must not broadcast even at 60s tick");

    // 3. Another 50s passes while still idle (mid-way through second 60s idle wait)
    t.mock.timers.tick(50_000);
    await drain();
    assert.equal(pollCalls.length, 1);
    assert.equal(pushed.length, 0);

    // 4. Wake immediately on agent.turn.before (canceling remaining idle wait)
    pollCalls.length = 0;
    agentStatus = "running";
    await hooks.get("agent.turn.before")!({ agent, turnId: "turn-wake" }, { paseo });
    await drain();

    t.mock.timers.tick(collectorMod.ACTIVE_NATIVE_POLL_MS);
    await drain();
    assert.equal(pollCalls.length, 1, "must wake immediately to 1s polling on agent.turn.before");
    assert.equal(pollCalls[0]!.rescan, true, "first active poll after waking from idle must rescan");
    assert.ok(pushed.length >= 1, "active running turn must broadcast live updates");
    assert.equal(pushed.at(-1)!.now.activeAgents, 1);

    assert.equal(collectorMod.ACTIVE_TICK_MS, 1_000);
    assert.equal(collectorMod.ACTIVE_NATIVE_POLL_MS, 1_000);
    for (let i = 0; i < 9; i += 1) {
      t.mock.timers.tick(1_000);
      await drain();
    }
    assert.deepEqual(
      pollCalls.map((c) => c.rescan),
      [true, ...Array(8).fill(false), true],
      "active polling keeps 1s tail / 9s rescan cadence while running",
    );

    // Stay running past ACTIVE_GRACE_MS to verify fast polling continues while hasAnyRunning() is true
    const countBeforeLongRun = pollCalls.length;
    for (let i = 0; i < 12; i += 1) {
      t.mock.timers.tick(collectorMod.ACTIVE_NATIVE_POLL_MS);
      await drain();
    }
    assert.equal(pollCalls.length - countBeforeLongRun, 12, "fast polling continues as long as agent is running");

    // 5. Turn finishes: stays in fast polling during post-turn grace window, then backs off to 60s idle
    pollCalls.length = 0;
    pushed.length = 0;
    agentStatus = "idle";
    await hooks.get("agent.turn.after")!(
      { agent, turnId: "turn-wake", outcome: { kind: "completed" } },
      { paseo },
    );
    await drain();
    assert.ok(pushed.length >= 1, "turn end broadcasts transition to idle immediately");
    assert.equal(pushed.at(-1)!.now.activeAgents, 0);

    for (let i = 0; i < 19; i += 1) {
      t.mock.timers.tick(collectorMod.ACTIVE_NATIVE_POLL_MS);
      await drain();
    }
    assert.ok(pollCalls.length >= 18, `expected fast polling during grace window, got ${pollCalls.length}`);

    // Cross out of ACTIVE_GRACE_MS (20s)
    t.mock.timers.tick(collectorMod.ACTIVE_NATIVE_POLL_MS);
    await drain();
    pollCalls.length = 0;
    pushed.length = 0;

    // Next 50s must have ZERO native polls and ZERO duplicate broadcasts
    t.mock.timers.tick(50_000);
    await drain();
    assert.equal(pollCalls.length, 0, "must back off to idle interval after post-turn grace window");
    assert.equal(pushed.length, 0, "must suppress duplicate broadcasts once idle");

    // Reaching 60s after backoff runs one idle rescan
    t.mock.timers.tick(15_000);
    await drain();
    assert.equal(pollCalls.length, 1);
    assert.equal(pollCalls[0]!.rescan, true);
  } finally {
    abort.abort();
    await cleanup();
  }
});

test("collector wakes immediately from sidebar only, detaches idle observers and stops native polling", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "live-speed-status-wake-"));
  const originalDir = process.env.PASEO_PLUS_DATA_DIR;
  process.env.PASEO_PLUS_DATA_DIR = dir;
  t.after(async () => {
    if (originalDir === undefined) delete process.env.PASEO_PLUS_DATA_DIR;
    else process.env.PASEO_PLUS_DATA_DIR = originalDir;
    await rm(dir, { recursive: true, force: true });
  });

  const base = Date.parse("2026-12-19T06:30:00.000Z");
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: base });

  const buildSnapshot = t.mock.method(ledgerMod.UnifiedSpeedLedger.prototype, "buildSnapshot");
  const pollCalls: Array<{ at: number; rescan: boolean }> = [];
  t.mock.method(nativeMod.NativeLogTailer.prototype, "poll", async (rescan: boolean) => {
    pollCalls.push({ at: Date.now() - base, rescan });
    return false;
  });

  let watchHandler:
    | ((input: Record<string, never>, ctx: { paseo: unknown; push: (s: unknown) => Promise<void>; signal: AbortSignal }) => void)
    | null = null;
  const server = {
    addHook: () => () => {},
    handle(contract: { name?: string }, handler: unknown) {
      if (contract?.name === "livespeed.summary") watchHandler = handler as typeof watchHandler;
    },
  } as unknown as PluginServerContext;

  const baseAgent = {
    id: "agy-status-wake",
    provider: "antigravity",
    model: "gemini-4-neon",
    title: "Status Wake",
    workspaceId: "ws-1",
    status: "idle",
  };
  let agentUpdate: (update: unknown) => void = () => assert.fail("snapshot listener missing");
  let attaches = 0;
  let detaches = 0;
  let status = "idle";
  const paseo = {
    agents: {
      list: async () => ({ entries: [{ agent: baseAgent }], subscription: { release: async () => {} } }),
      subscribe(listener: (update: unknown) => void) {
        agentUpdate = listener;
        return () => {};
      },
      ref: () => ({
        refresh: async () => ({ agent: { ...baseAgent, status } }),
        subscribe: () => assert.fail("per-agent subscription"),
        timeline: {
          subscribe() {
            attaches++;
            return Object.assign(() => { detaches++; }, { ready: Promise.resolve() });
          },
        },
      }),
    },
  };

  const cleanup = registerLiveSpeed(server);
  const abort = new AbortController();
  const pushed: Array<ReturnType<typeof sharedMod.LiveSpeedSummarySchema.parse>> = [];
  let resolveInitialPush!: () => void;
  const initialPush = new Promise<void>((resolve) => {
    resolveInitialPush = resolve;
  });

  const drain = async () => {
    for (let i = 0; i < 6; i += 1) await setImmediate();
  };

  try {
    watchHandler!(
      {},
      {
        paseo,
        signal: abort.signal,
        push: async (snap) => {
          pushed.push(sharedMod.LiveSpeedSummarySchema.parse(snap));
          resolveInitialPush();
        },
      },
    );
    await initialPush;
    await drain();
    assert.equal(attaches, 0);
    assert.equal(pollCalls.length, 0);
    assert.equal(pushed.length, 1);
    pollCalls.length = 0;
    pushed.length = 0;

    // Idle for 30s -> zero polls, zero broadcasts
    t.mock.timers.tick(30_000);
    await drain();
    assert.equal(pollCalls.length, 0);
    assert.equal(pushed.length, 0);

    // Agent status flips to running via snapshot update -> wakes immediately
    status = "running";
    agentUpdate({
      kind: "upsert",
      agent: {
        ...baseAgent,
        status: "running",
        activeTurn: { turnId: "t-status-1", startedAt: new Date(Date.now()).toISOString() },
      },
    });
    await drain();

    assert.equal(pollCalls.length, 1);
    assert.equal(pollCalls[0]!.rescan, true);
    t.mock.timers.tick(collectorMod.ACTIVE_NATIVE_POLL_MS);
    await drain();
    assert.equal(pollCalls[1]!.rescan, false);
    assert.equal(pushed.length, 1);
    assert.equal(pushed[0]!.runningCount, 1);
    assert.equal(attaches, 1);
    t.mock.timers.tick(collectorMod.ACTIVE_NATIVE_POLL_MS);
    await drain();
    assert.equal(pushed.length, 1, "unchanged running summary is suppressed");
    for (let i = 0; i < 9; i += 1) {
      t.mock.timers.tick(1_000);
      await drain();
    }
    assert.equal(pushed.length, 2, "active subscriptions emit a heartbeat within the stale-host deadline");

    // Agent status flips back to idle -> backs off after grace window
    status = "idle";
    agentUpdate({ kind: "upsert", agent: { ...baseAgent, status } });
    await drain();
    assert.equal(pushed.at(-1)!.runningCount, 0);

    for (let i = 0; i < 21; i += 1) {
      t.mock.timers.tick(collectorMod.ACTIVE_NATIVE_POLL_MS);
      await drain();
    }
    pollCalls.length = 0;
    pushed.length = 0;

    assert.equal(detaches, 1);
    assert.equal(buildSnapshot.mock.callCount(), 0);
    t.mock.timers.tick(120_000);
    await drain();
    assert.equal(pollCalls.length, 0);
    assert.equal(pushed.length, 0);
  } finally {
    abort.abort();
    await cleanup();
  }
});

async function assertUsageAcrossDetach(
  t: TestContext,
  provider: "claude" | "antigravity",
  initialUsage: [input: number, cached: number, output: number],
  turns: Array<[input: number, cached: number, output: number] | null>,
  expected: number[][],
) {
  const dir = await mkdtemp(join(tmpdir(), "live-speed-usage-baseline-"));
  const originalDir = process.env.PASEO_PLUS_DATA_DIR;
  process.env.PASEO_PLUS_DATA_DIR = dir;
  t.after(async () => {
    if (originalDir === undefined) delete process.env.PASEO_PLUS_DATA_DIR;
    else process.env.PASEO_PLUS_DATA_DIR = originalDir;
    await rm(dir, { recursive: true, force: true });
  });
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.parse("2026-12-19T06:00:00Z") });
  t.mock.method(nativeMod.NativeLogTailer.prototype, "poll", async () => false);
  type Hook = (event: unknown, context: unknown) => Promise<void>;
  const hooks = new Map<string, Hook>();
  let watchSummary!: Hook;
  const server = {
    addHook(name: string, handler: Hook) {
      hooks.set(name, handler);
      return () => hooks.delete(name);
    },
    handle(contract: { name?: string }, handler: Hook) {
      if (contract.name === "livespeed.summary") watchSummary = handler;
    },
  } as unknown as PluginServerContext;

  let agent = {
    id: "usage-baseline",
    provider,
    status: "idle",
    lastUsage: { inputTokens: initialUsage[0], cachedInputTokens: initialUsage[1], outputTokens: initialUsage[2] },
  };
  let detaches = 0;
  let attaches = 0;
  const paseo = {
    agents: {
      list: async () => ({ entries: [{ agent }], subscription: { release: async () => {} } }),
      subscribe: () => () => {},
      ref: () => ({
        refresh: async () => ({ agent }),
        timeline: {
          subscribe() {
            attaches++;
            const ready = turns[attaches - 1] === null ? new Promise<void>(() => {}) : Promise.resolve();
            return Object.assign(() => { detaches++; }, { ready });
          },
        },
      }),
    },
  };
  const cleanup = registerLiveSpeed(server);
  const abort = new AbortController();
  async function turn(turnId: string, usage: (typeof turns)[number]) {
    agent = { ...agent, status: "running" };
    await hooks.get("agent.turn.before")!({ agent, turnId }, { paseo });
    await setImmediate();
    t.mock.timers.tick(1_000);
    agent = { ...agent, status: "idle" };
    if (usage) {
      const [inputTokens, cachedInputTokens, outputTokens] = usage;
      agent.lastUsage = { inputTokens, cachedInputTokens, outputTokens };
    }
    const outcome = usage ? { kind: "completed" } : { kind: "canceled", reason: "test" };
    await hooks.get("agent.turn.after")!({ agent, turnId, outcome }, { paseo });
  }
  try {
    const initial = new Promise<void>((resolve) => {
      void watchSummary({}, { paseo, signal: abort.signal, push: resolve });
    });
    await initial;
    assert.equal(attaches, 0);
    for (const [index, usage] of turns.entries()) {
      await turn(`turn-${index}`, usage);
      assert.equal(attaches, index + 1);
      if (index + 1 < turns.length) {
        t.mock.timers.tick(collectorMod.ACTIVE_GRACE_MS + 1);
        assert.equal(detaches, index + 1);
      }
    }
  } finally {
    abort.abort();
    await cleanup();
  }
  const persisted = JSON.parse(await readFile(join(dir, "live-speed.json"), "utf8")) as PersistedLiveSpeed;
  assert.deepEqual(persisted.liveCalls.map(({ input, cacheRead, output }) => [input, cacheRead, output]), expected);
}

test("cumulative usage survives idle discovery and observer detach across turn hooks", (t) => {
  return assertUsageAcrossDetach(t, "claude", [200, 20, 1_000], [[250, 25, 1_200], [260, 30, 1_300]], [
    [50, 5, 200], [10, 5, 100],
  ]);
});

test("Antigravity ignores stale usage after idle discovery and observer detach, including cancellation before timeline readiness", (t) => {
  return assertUsageAcrossDetach(t, "antigravity", [3_000, 30, 2_000], [[1_000, 10, 500], null, [900, 9, 400]], [
    [1_000, 10, 500], [900, 9, 400],
  ]);
});

for (const changed of [false, true]) {
  test(`serial persistence waits for pending writes at shutdown (new data: ${changed})`, async t => {
    const dir = await mkdtemp(join(tmpdir(), "live-speed-flush-"));
    const previous = process.env.PASEO_PLUS_DATA_DIR;
    process.env.PASEO_PLUS_DATA_DIR = dir;
    t.after(async () => {
      if (previous === undefined) delete process.env.PASEO_PLUS_DATA_DIR;
      else process.env.PASEO_PLUS_DATA_DIR = previous;
      await rm(dir, { recursive: true, force: true });
    });
    t.mock.timers.enable({ apis: ["setTimeout"] });
    let reset!: () => Promise<void>;
    const server = {
      addHook() { return () => {}; },
      handle(contract: { name: string }, handler: () => Promise<void>) {
        if (contract.name === "livespeed.reset") reset = handler;
      },
    } as unknown as PluginServerContext;
    let release!: () => void;
    const barrier = new Promise<void>(resolve => { release = resolve; });
    const events: string[] = [];
    let writes = 0;
    const cleanup = registerLiveSpeed(server, {
      async writeState() {
        const index = ++writes;
        events.push("begin " + index);
        if (index === 1) await barrier;
        events.push("end " + index);
      },
    });
    await reset();
    t.mock.timers.tick(2_000);
    await setImmediate();
    if (changed) await reset();
    const close = cleanup().then(() => { events.push("closed"); });
    await setImmediate();
    const pending = events.slice();
    release();
    await close;
    assert.deepEqual(pending, ["begin 1"]);
    assert.deepEqual(events, ["begin 1", "end 1", ...(changed ? ["begin 2", "end 2"] : []), "closed"]);
  });
}

test("native arrivals preserve accounting but cannot inflate chart scale or peak", () => {
  const now = Date.parse("2026-12-01T12:00Z");
  const ledger = new ledgerMod.UnifiedSpeedLedger(now);
  const call = { key: "untimed", agentId: null, provider: "codex", source: "native-log" as const,
    sessionId: "sample", parentSessionId: null, model: "sample", start: null, at: now - 2000,
    input: 100, cacheRead: 0, cacheWrite: 0, output: 25000 };
  ledger.upsertCall(call, now);
  ledger.upsertCall({ ...call, key: "timed", start: now - 7000, output: 100 }, now);
  const check = () => {
    const snapshot = ledger.buildSnapshot(now, 30, []);
    const bucket = snapshot.buckets.find(item => item.arrivalTokens);
    assert.equal(bucket?.outputTokens, 25100);
    assert.equal(bucket?.measuredTokens, 100);
    assert.equal(bucket?.arrivalTokens, 25000);
    assert.equal(snapshot.peak?.outputPerSec, 10);
  };
  check();
  ledger.upsertCall({ ...call, key: "later", at: now + 5000 }, now + 5000);
  check();
  ledger.upsertCall({ ...call, start: now - 6000, output: 60 }, now);
  assert.equal(ledger.buildSnapshot(now, 30, []).peak?.outputPerSec, 16);
});

test("concurrent unconfirmed blocks and expired history cannot revive the rate", () => {
  const base = Date.parse("2026-12-09T10:00:00Z");
  const ledger = new ledgerMod.UnifiedSpeedLedger(base);
  const trackers = [0, 100, 249, 250, 300].map((span) => {
    const agentId = "burst-" + span;
    ledger.updateDirectory({ agentId, sessionId: agentId, provider: "antigravity", model: "neon",
      workspaceId: null, title: null, status: "running" });
    ledger.upsertCall({
      key: agentId, provider: "antigravity", agentId, source: "live-stream", sessionId: agentId,
      parentSessionId: null, model: "neon", start: base - 20_000, at: base - 11_000,
      input: 0, cacheRead: 0, cacheWrite: 0, output: 3_600,
    }, base);
    const tracker = new turnSpeedMod.AgentTurnTracker({ agentId, provider: "antigravity", model: "neon" }, {
      charsPerToken: () => 2, learnedCharsPerToken: () => 2,
      onCalibration: () => assert.fail("block calibrated"),
    });
    tracker.dispatch({ t: "turn_started", at: base });
    tracker.dispatch({ t: "text", at: base, key: "m", text: "x".repeat(200) });
    if (span) tracker.dispatch({ t: "text", at: base + span, key: "m", text: "x".repeat(700) });
    return tracker;
  });
  const check = (offset: number) => {
    const now = base + offset;
    const snap = ledger.buildSnapshot(now, 30, trackers);
    assert.equal(snap.agents.length, trackers.length);
    assert.equal(snap.now.liveTokPerSec, 0);
    assert.equal(sharedMod.resolveHeadlineRate(snap).rate, 0);
    assert.equal(ledger.buildSummary(now, trackers).liveRate, 0);
    for (const row of snap.agents) {
      assert.equal(row.liveTokPerSec, null);
      assert.equal(row.decodeTokPerSec, null);
    }
  };
  check(300);
  check(1_000);
  for (const tracker of trackers) tracker.dispatch({ t: "tool_started", at: base + 1_100 });
  check(4_900);
  for (const tracker of trackers) {
    tracker.dispatch({ t: "usage", at: base + 5_000, usage: { output: 300 } });
    assert.equal(tracker.summary(base + 5_000).realOutTokens, 300);
  }
  check(5_100);
});

test("M3 native parent and external workers share a running row with independent token spans", () => {
  const now = Date.parse("2026-12-22T12:00Z");
  const ledger = new ledgerMod.UnifiedSpeedLedger(now);
  const provider = "codex";
  ledger.updateDirectory({ agentId: "a", sessionId: "parent", workspaceId: null, provider,
    model: null, title: null, status: "running" });
  const children = ["child1", "child2"].map(sessionId => ({ provider, sessionId, parentSessionId: "parent" }));
  ledger.updateParentLinks(children);
  ledger.updateActiveExternalSessions(children);
  for (const info of [...children, { sessionId: "parent", parentSessionId: null, provider }]) {
    ledger.upsertCall({ ...info, key: info.sessionId, agentId: null, model: null, source: "native-log",
      start: now - 10_000, at: now, output: 600, input: 0, cacheRead: 0, cacheWrite: 0 }, now);
  }
  const snap = ledger.buildSnapshot(now, 30, []);
  assert.equal(snap.agents.length, 1);
  assert.equal(snap.now.activeAgents, 1);
  assert.equal(snap.providers[0]!.activeAgents, 1);
  assert.equal(snap.agents[0]!.output10s, 1_800);
  assert.deepEqual(ledger.buildSummary(now, []), { liveRate: 180, runningCount: 1, waiting: false });
});

test("M3 unconfirmed frames stay out of measured output and peak during streaming", () => {
  const now = Date.parse("2026-12-22T12:00:05Z");
  const ledger = new ledgerMod.UnifiedSpeedLedger(now);
  const tracker = new turnSpeedMod.AgentTurnTracker({ agentId: "a", provider: "antigravity" }, {
    charsPerToken: () => 3.6, learnedCharsPerToken: () => undefined, onCalibration: () => {},
  });
  tracker.dispatch({ t: "turn_started", at: now });
  tracker.dispatch({ t: "text", at: now, key: "m", text: "x".repeat(1_080) });
  const snap = ledger.buildSnapshot(now, 30, [tracker]);
  assert.equal(snap.providers[0]!.outputWindow, 300);
  assert.equal(snap.now.output10s, 0);
  assert.equal(snap.now.output60s, 0);
  assert.equal(snap.buckets.at(-1)!.measuredTokens, 0);
  assert.equal(snap.peak, null);

  const native = { key: "pulse", provider: "codex", sessionId: "c", agentId: null, parentSessionId: null,
    source: "native-log" as const, model: null, start: null, at: now, output: 500, input: 0, cacheRead: 0, cacheWrite: 0 };
  ledger.upsertCall(native, now);
  ledger.upsertCall({ ...native, key: "timed", start: now - 1_000, output: 100 }, now);
  const mixed = ledger.buildSnapshot(now, 30, [tracker]);
  assert.equal(mixed.buckets.at(-1)!.outputTokens, 900);
  assert.equal(mixed.buckets.at(-1)!.measuredTokens, 100);
  assert.equal(mixed.peak?.outputPerSec, 10);

  tracker.dispatch({ t: "text", at: now + 1_000, key: "m", text: "x".repeat(1_440) });
  const resumed = ledger.buildSnapshot(now + 1_000, 30, [tracker]);
  assert.equal(resumed.buckets.at(-1)!.measuredTokens, 500);
  assert.equal(resumed.peak?.outputPerSec, 50);
  assert.equal(resumed.now.liveTokPerSec, 50);
});

test("M3 a lone unconfirmed block stays out of both rate windows after turn end", async (t) => {
  const c = await coldObserver(t);
  await c.begin("burst");
  const start = Date.now();
  c.text("burst", "assistant_message", 1_080, "m");
  t.mock.timers.tick(5_000);
  c.end("burst");
  const saved = await c.finish();
  const ledger = new ledgerMod.UnifiedSpeedLedger(start);
  ledger.hydrateFromDisk(saved, Date.now());
  const snap = ledger.buildSnapshot(Date.now(), 30, []);
  assert.equal(snap.providers[0]!.outputWindow, 300);
  assert.equal(snap.now.output10s, 0);
  assert.equal(snap.now.output60s, 0);
  assert.equal(snap.peak, null);
});

test("M3 overlapping waits are subtracted once and a late settlement cannot move output into the current window", () => {
  const base = Date.parse("2026-12-22T12:00Z");
  const tracker = new turnSpeedMod.AgentTurnTracker({ agentId: "a", provider: "antigravity" }, {
    charsPerToken: () => 4, learnedCharsPerToken: () => 4, onCalibration: () => {},
  });
  tracker.dispatch({ t: "turn_started", at: base });
  tracker.dispatch({ t: "text", key: "block", text: "x".repeat(800), at: base });
  tracker.dispatch({ t: "tool_started", at: base + 1_000 });
  tracker.dispatch({ t: "user_wait_started", at: base + 2_000 });
  tracker.dispatch({ t: "tool_ended", at: base + 3_000 });
  tracker.dispatch({ t: "delegated_started", at: base + 4_000 });
  tracker.dispatch({ t: "user_wait_ended", at: base + 5_000 });
  tracker.dispatch({ t: "delegated_ended", at: base + 6_000 });
  tracker.dispatch({ t: "usage", usage: { output: 201 }, at: base + 8_000 });
  const spans = turnSpeedMod.boundedStepSpans(tracker.state, tracker.state.steps[0]!);
  assert.deepEqual(spans, [{ start: base, at: base + 1_000, output: 67 },
    { start: base + 6_000, at: base + 8_000, output: 134 }]);
  const now = base + 30_000;
  const ledger = new ledgerMod.UnifiedSpeedLedger(now);
  const call = { key: "late", agentId: "a", sessionId: "a", provider: "antigravity", source: "live-stream" as const,
    model: null, parentSessionId: null, start: null, at: now, output: 201, input: 0, cacheRead: 0, cacheWrite: 0 };
  ledger.upsertCall(call, now);
  assert.equal(ledger.buildSnapshot(now, 30, []).now.output60s, 0);
  ledger.upsertCall({ ...call, spans }, now);
  assert.equal(ledger.upsertCall({ ...call, spans }, now), false);
  const snap = ledger.buildSnapshot(now, 30, []);
  assert.equal(snap.now.output10s, 0);
  assert.equal(snap.now.output60s, 201);
  assert.equal(ledger.buildSummary(now, []).liveRate, 0);
  assert.equal(ledger.buildSnapshot(base + 61_000, 30, []).now.output60s, 134);
});

test("M3 five confirmed block deliveries use 1.1s of output before tool wait, never the arrival time", async (t) => {
  const c = await coldObserver(t);
  await c.begin("block");
  const start = Date.now();
  c.text("block", "assistant_message", 1_080, "block");
  t.mock.timers.tick(1_100);
  c.emit({ event: { type: "timeline", turnId: "block",
    item: { type: "tool_call", callId: "tool", name: "run_command", status: "running" } } });
  t.mock.timers.tick(3_900);
  c.end("block", { ...c.actual, outputTokens: 300 });
  const saved = await c.finish();
  assert.equal(saved.liveCalls.length, 1);
  const block = saved.liveCalls[0]!;
  assert.deepEqual(block.spans, [{ start, at: start + 1_100, output: 300 }]);
  const ledger = new ledgerMod.UnifiedSpeedLedger(start);
  for (let i = 0; i < 5; i++) {
    const agentId = "agent-" + i;
    ledger.upsertCall({ ...block, agentId, sessionId: agentId, key: agentId }, Date.now());
  }
  for (const [ms, rate] of [[5_000, 150], [10_000, 150], [10_550, 75], [11_100, 0]] as const) {
    const snap = ledger.buildSnapshot(start + ms, 30, []);
    assert.equal(snap.now.liveTokPerSec, rate);
    assert.equal(ledger.buildSummary(start + ms, []).liveRate, rate);
    assert.equal(snap.now.throughput60s, 25);
    assert.equal(snap.peak?.outputPerSec, 150);
  }
});

for (const count of [12, 40]) {
  test(`M3 ${count} concurrent sessions add before the 32-row display limit and expire on wall time`, () => {
    const now = Date.parse("2026-12-22T12:00Z");
    const ledger = new ledgerMod.UnifiedSpeedLedger(now);
    const trackers = [];
    for (let i = 0; i < count; i++) {
      const agentId = "agent-" + i;
      const provider = i % 4 === 3 ? "codex" : "antigravity";
      ledger.updateDirectory({ agentId, sessionId: agentId, provider, status: "running", model: null,
        title: null, workspaceId: null });
      if (provider === "antigravity") {
        const tracker = new turnSpeedMod.AgentTurnTracker({ agentId, provider }, {
          charsPerToken: () => 3.6, learnedCharsPerToken: () => undefined, onCalibration: () => {},
        });
        tracker.dispatch({ t: "turn_started", at: now - 10_000 });
        tracker.dispatch({ t: "text", at: now - 10_000, key: "m", text: "x".repeat(180) });
        tracker.dispatch({ t: "text", at: now, key: "m", text: "x".repeat(3_600) });
        trackers.push(tracker);
        continue;
      }
      ledger.upsertCall({ key: agentId, agentId, provider, source: "native-log",
        sessionId: agentId, parentSessionId: null, model: null, start: now - 10_000, at: now,
        input: 0, cacheRead: 0, cacheWrite: 0, output: 1_000 }, now);
    }
    for (const [delay, perAgent, minute] of [[0, 100, 1_000], [5_000, 50, 1_000], [10_000, 0, 1_000],
      [55_000, 0, 500], [60_000, 0, 0]] as const) {
      const at = now + delay;
      const snap = sharedMod.LiveSpeedSnapshotSchema.parse(ledger.buildSnapshot(at, 30, trackers));
      assert.equal(snap.agents.length, Math.min(count, 32));
      assert.equal(snap.now.activeAgents, count);
      assert.equal(snap.now.output60s, count * minute);
      assert.equal(snap.now.throughput60s, Math.round(count * minute / 6) / 10);
      assert.equal(snap.now.liveTokPerSec, count * perAgent);
      assert.equal(sharedMod.resolveHeadlineRate(snap).rate, count * perAgent);
      assert.deepEqual(ledger.buildSummary(at, trackers), { liveRate: count * perAgent, runningCount: count, waiting: false });
      assert.equal(snap.providers.find(p => p.provider === "antigravity")!.liveTokPerSec, count * 3 / 4 * perAgent);
      assert.equal(snap.providers.find(p => p.provider === "codex")!.liveTokPerSec, count / 4 * perAgent);
      assert.ok(snap.agents.every(row => sharedMod.resolveAgentDisplayRate(row, at).rate === perAgent));
    }
  });
}

test("M3 variable stream uses recent deltas and native confirmation replaces only the covered estimate", () => {
  const base = Date.parse("2026-12-22T12:00Z");
  const ledger = new ledgerMod.UnifiedSpeedLedger(base);
  const tracker = new turnSpeedMod.AgentTurnTracker({ agentId: "c", provider: "codex" }, {
    nativeSettlement: true,
    charsPerToken: () => 4, learnedCharsPerToken: () => 4, onCalibration: () => {},
  });
  tracker.dispatch({ t: "turn_started", at: base });
  let tokens = 0;
  for (let i = 0; i <= 20; i++) {
    tokens += i <= 10 ? 10 : 100;
    tracker.dispatch({ t: "text", at: base + i * 1_000, key: "stream", text: "x".repeat(tokens * 4) });
  }
  const now = base + 20_000;
  assert.equal(ledger.buildSnapshot(now, 30, [tracker]).now.output60s, 1_110);
  assert.equal(ledger.buildSummary(now, [tracker]).liveRate, 100);
  tracker.dispatch({ t: "usage", at: now, usage: { output: 1_600 } });
  assert.equal(ledger.buildSummary(now, [tracker]).liveRate, 100, "native usage must not punch a hole before the next poll");
  const call = { key: "native", agentId: "c", provider: "codex", sessionId: "c", parentSessionId: null,
    source: "native-log" as const, model: null, start: base, at: now - 5_000, output: 600,
    input: 0, cacheRead: 0, cacheWrite: 0 };
  ledger.upsertCall({ ...call, start: now - 7_000, output: 80 }, now);
  assert.equal(ledger.buildSummary(now, [tracker]).liveRate, 88, "preserve estimates on both sides of a late interval");
  ledger.upsertCall(call, now);
  const partial = ledger.buildSnapshot(now, 30, [tracker]);
  assert.equal(partial.now.output10s, 200 + 500);
  assert.equal(partial.now.output60s, 600 + 500);
  assert.equal(ledger.buildSummary(now, [tracker]).liveRate, 70);
  ledger.upsertCall({ ...call, at: now, output: 1_600 }, now);
  const final = ledger.buildSnapshot(now, 30, [tracker]);
  assert.equal(final.agents.length, 1);
  assert.equal(final.now.output10s, 800);
  assert.equal(final.now.output60s, 1_600);
  assert.equal(final.now.liveTokPerSec, 80);
  assert.equal(ledger.buildSummary(now + 10_000, [tracker]).liveRate, 0);
});

test("large initial seeded content is never reclassified as a new high-speed stream", () => {
  const tracker = new turnSpeedMod.AgentTurnTracker({ agentId: "s", provider: "acp" }, {
    charsPerToken: () => 4, learnedCharsPerToken: () => undefined, onCalibration: () => {},
  });
  tracker.dispatch({ t: "turn_started", at: 0, observedFrom: 500 });
  tracker.dispatch({ t: "text", at: 500, key: "m", text: "x".repeat(100_000) });
  tracker.dispatch({ t: "text", at: 1_000, key: "m", text: "x".repeat(100_004) });
  assert.equal(tracker.summary(1_000).estTokens, 25_001);
  assert.deepEqual(tracker.estimatedRateSpans(), [{ start: 500, at: 1_000, output: 1 }]);
  assert.equal(tracker.liveTokPerSec(3, 1_000), 2);
  assert.equal(tracker.summary(1_000).decodeTokPerSec, null);
});

test("sustained streaming has no per-session speed ceiling", () => {
  const rates = [500, 501, 1_399, 5_000].map(rate => {
    const tracker = new turnSpeedMod.AgentTurnTracker({ agentId: String(rate), provider: "acp" }, {
      charsPerToken: () => 4, learnedCharsPerToken: () => undefined, onCalibration: () => {},
    });
    tracker.dispatch({ t: "turn_started", at: 0 });
    for (let i = 0; i <= 20; i++) {
      tracker.dispatch({ t: "text", at: i * 50, key: "x", text: "a".repeat(4 + Math.round(i * rate / 5)) });
    }
    assert.ok((tracker.summary(1_000).decodeTokPerSec ?? 0) >= rate);
    return tracker.liveTokPerSec(3, 1_000);
  });
  assert.deepEqual(rates, [500, 501, 1_399, 5_000]);
});

test("fast small frames retain rate accuracy, bursts reset samples and clean frames recover", () => {
  const tracker = new turnSpeedMod.AgentTurnTracker({ agentId: "stream", provider: "acp" }, {
    charsPerToken: () => 4, learnedCharsPerToken: () => undefined, onCalibration: () => {},
  });
  tracker.dispatch({ t: "turn_started", at: 0 });
  const send = (at: number, length: number) => tracker.dispatch({ t: "text", at, key: "m", text: "x".repeat(length) });
  for (let i = 0; i <= 25; i++) send(i * 40, 16 * (i + 1));
  assert.equal(tracker.liveTokPerSec(3, 1_000), 100);
  send(1_150, 1_216);
  assert.equal(tracker.liveTokPerSec(3, 1_150), null);
  assert.equal(tracker.summary(3_000).decodeTokPerSec, null);
  send(1_650, 1_416);
  assert.equal(tracker.liveTokPerSec(3, 1_650), 100);
  tracker.dispatch({ t: "tool_started", at: 1_800 });
  tracker.dispatch({ t: "delegated_started", at: 2_000 });
  tracker.dispatch({ t: "tool_ended", at: 2_500 });
  assert.equal(tracker.summary(3_000).decodeMs, 1_800);
  tracker.dispatch({ t: "delegated_ended", at: 3_000 });
  assert.equal(tracker.summary(3_200).decodeMs, 2_000);
});

test("legacy floor falls back to the default and only clean visible streaming steps update it", () => {
  const ledger = new ledgerMod.UnifiedSpeedLedger(0);
  const model = "gemini-4-neon";
  ledger.hydrateFromDisk({ version: 1, liveCalls: [], calibrations: { [model]: 2, other: 4.2 } }, 0);
  assert.equal(ledger.charsPerTokenFor(model), 3.6);
  assert.equal(ledger.charsPerTokenFor("other"), 4.2);
  const values: number[] = [];
  const tracker = new turnSpeedMod.AgentTurnTracker({ agentId: "a", provider: "antigravity", model }, {
    charsPerToken: () => ledger.charsPerTokenFor(model),
    learnedCharsPerToken: () => ledger.learnedCalibration(model),
    onCalibration: (key, value) => { values.push(value); ledger.setCalibration(key, value); },
  });
  for (const turnId of ["single", "hidden", "mixed", "clean"]) {
    tracker.dispatch({ t: "turn_started", at: 0, turnId });
    tracker.dispatch({ t: "text", at: 100, key: "m", text: "x".repeat(200) });
    if (turnId === "mixed") tracker.dispatch({ t: "text", at: 300, key: "r", kind: "reasoning", text: "r".repeat(150) });
    if (turnId !== "single") tracker.dispatch({ t: "text", at: 900, key: "m", text: "x".repeat(400) });
    const usage = { output: turnId === "hidden" ? 220 : turnId === "single" ? 50 : 100 };
    tracker.dispatch({ t: "usage", at: 1_500, usage });
    tracker.dispatch({ t: "turn_ended", kind: "completed", at: 1_600, usage });
    assert.equal(tracker.summary().realOutTokens, usage.output);
    assert.equal(values.length, turnId === "clean" ? 1 : 0);
  }
  assert.ok(Math.abs(values[0]! - 3.72) < 1e-10);
});
