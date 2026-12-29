import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import type { DiscoveredLogRoot, ParsedTokenCall, TokenCounts } from "../../shared/token-stats";
import type { DirectoryAgentEntry, LiveTimingEntry } from "../token-stats/store";
import type { LedgerCall } from "./ledger";
import type { MeterAction } from "./turn-speed-meter";

const sourceDir = new URL("../../", import.meta.url).href;
const loader = registerHooks({
  resolve(specifier, context, next) {
    if (context.parentURL?.startsWith(sourceDir) && !context.parentURL.includes("/node_modules/") &&
        specifier.startsWith(".") && !specifier.endsWith(".ts")) {
      return next(specifier + ".ts", context);
    }
    return next(specifier, context);
  },
});

const { portion, spreadIntoBuckets } = await import("./buckets");
const { AgentTurnTracker, CAL_MIN, CAL_MAX, DEFAULT_CHARS_PER_TOKEN, calibrate, initialMeterState, reduceMeter,
  summarizeTurn } = await import("./turn-speed-meter");
const { UnifiedSpeedLedger } = await import("./ledger");
const { createTokenParserState, parseCodexHistoryLine, TokenLogIngester } = await import("../token-stats/parsers");
const { TokenStatsStore } = await import("../token-stats/store");
const { LIVE_SPEED_BUCKET_MS } = await import("../../shared/live-speed");
const { TOKEN_SOURCES, TOKEN_STATS_RANGES, TokenStatsSnapshotSchema, cacheHitRate, tokenTotal } =
  await import("../../shared/token-stats");

test.after(() => loader.deregister());

const NOW = Date.parse("2026-12-06T12:00:59Z");
const DAY = 86_400_000;
const HOUR = 3_600_000;
const MINUTE = 60_000;

function random(seed: number) {
  let state = seed;
  function int(min: number, max: number): number {
    // Mulberry32, with an independent seed for every generated case.
    state = (state + 0x6d2b79f5) >>> 0;
    let bits = Math.imul(state ^ (state >>> 15), state | 1);
    bits ^= bits + Math.imul(bits ^ (bits >>> 7), bits | 61);
    const fraction = ((bits ^ (bits >>> 14)) >>> 0) / 0x1_0000_0000;
    return min + Math.floor(fraction * (max - min + 1));
  }
  return { int, pick: <T>(choices: readonly T[]): T => choices[int(0, choices.length - 1)]! };
}

async function checkProperty<T>(
  seed: number,
  iterations: number,
  generate: (rng: ReturnType<typeof random>, iteration: number) => T,
  check: (input: T) => void | Promise<void>,
): Promise<void> {
  for (let iteration = 0; iteration < iterations; iteration++) {
    const caseSeed = (seed + Math.imul(iteration, 0x9e3779b9)) >>> 0;
    const input = generate(random(caseSeed), iteration);
    try {
      await check(input);
    } catch (cause) {
      const detail = cause instanceof Error ? cause.message : String(cause);
      throw new Error(
        `seed=0x${seed.toString(16)} iteration=${iteration} caseSeed=0x${caseSeed.toString(16)}\n` +
        `input=${JSON.stringify(input)}\n${detail}`,
        { cause },
      );
    }
  }
}

async function fixture(t: TestContext): Promise<string> {
  const path = await mkdtemp(join(await realpath(tmpdir()), "token-invariants-"));
  t.after(() => rm(path, { recursive: true, force: true }));
  return path;
}

test("P1 portion is additive over adjacent half-open intervals", () =>
  checkProperty(0x1f25a97b, 200, (rng, iteration) => {
    const left = NOW + rng.int(-10_000, 10_000);
    const middle = left + rng.int(2, 30_000);
    const right = middle + rng.int(2, 30_000);
    const at = [
      middle, left, right, rng.int(left - 1_000, right + 1_000),
    ][Math.floor(iteration / 3) % 4]!;
    const start = [null, at, at - rng.int(1, 60_000)][iteration % 3]!;
    const call = { start, at, output: rng.int(1, 500_000) };
    return { left, middle, right, call };
  }, ({ left, middle, right, call }) => {
    const whole = portion(call, left, right);
    const before = portion(call, left, middle);
    const after = portion(call, middle, right);
    assert.equal(before + after, whole, "adjacent portions must add up");
    assert.ok(whole >= 0 && whole <= call.output);
    if (call.start === null || call.start === call.at) {
      // The throughput interval is open on the left and includes completions at now.
      assert.equal(before, left < call.at && call.at <= middle ? call.output : 0);
      assert.equal(after, middle < call.at && call.at <= right ? call.output : 0);
    }
  }));

test("P2 spreading across 10-second buckets conserves integer output", () =>
  checkProperty(0x20b6aa91, 200, (rng, iteration) => {
    const bucketCount = rng.int(1, 40);
    const left = NOW + rng.int(-30, 30) * LIVE_SPEED_BUCKET_MS;
    const right = left + bucketCount * LIVE_SPEED_BUCKET_MS;
    const at = iteration % 4 === 0 ? left + rng.int(1, bucketCount) * LIVE_SPEED_BUCKET_MS
      : rng.int(left + 1, right);
    const start = iteration % 4 === 1 ? left : rng.int(left, at - 1);
    return { left, bucketCount, call: { start, at, output: rng.int(0, 500_000) } };
  }, ({ left, bucketCount, call }) => {
    let output = 0;
    const visited = new Set<number>();
    spreadIntoBuckets(call, left, bucketCount, (index, share) => {
      assert.ok(Number.isInteger(index) && index >= 0 && index < bucketCount && !visited.has(index));
      assert.ok(Number.isInteger(share) && share > 0);
      visited.add(index);
      output += share;
    });
    assert.equal(output, call.output);
  }));

const WAIT_EVENTS = {
  user_wait: ["user_wait_started", "user_wait_ended"],
  tool: ["tool_started", "tool_ended"],
  delegated: ["delegated_started", "delegated_ended"],
} as const;

test("P3 all three wait types count as a bounded union", () =>
  checkProperty(0x3aff618c, 150, (rng) => {
    const ticks = rng.int(30, 100);
    const intervals = (Object.keys(WAIT_EVENTS) as (keyof typeof WAIT_EVENTS)[]).flatMap((kind) => {
      const midpoint = rng.int(8, ticks - 8);
      const start1 = rng.int(2, midpoint - 4);
      const end1 = rng.int(start1 + 3, midpoint - 1);
      const start2 = rng.int(midpoint, ticks - 3);
      return [
        { kind, start: start1, end: end1 },
        { kind, start: start2, end: rng.int(start2 + 1, ticks) },
      ];
    });
    const parent = rng.pick(intervals.filter(({ end, start }) => end - start >= 3));
    const start = rng.int(parent.start + 1, parent.end - 2);
    const subset = { start, end: rng.int(start + 1, parent.end - 1) };
    return { ticks, intervals, subset };
  }, ({ ticks, intervals, subset }) => {
    const time = (tick: number) => NOW + tick * 100;
    const waits: MeterAction[] = intervals.flatMap(({ kind, start, end }) => [
      { t: WAIT_EVENTS[kind][0], at: time(start) },
      { t: WAIT_EVENTS[kind][1], at: time(end) },
    ]).sort((a, b) => a.at - b.at);
    const actions: MeterAction[] = [
      { t: "turn_started", at: NOW, turnId: "waits" },
      { t: "text", at: time(1), key: "m", text: "measure this response" },
      ...waits,
      { t: "usage", at: time(ticks), usage: { output: 10 } },
      { t: "turn_ended", at: time(ticks), kind: "completed", turnId: "waits" },
    ];
    const state = actions.reduce(reduceMeter, initialMeterState());
    const summary = summarizeTurn(state, DEFAULT_CHARS_PER_TOKEN, time(ticks));
    let elapsedWait = 0;
    for (let tick = 0; tick < ticks; tick++) {
      if (intervals.some(({ start, end }) => start <= tick && tick < end)) elapsedWait += 100;
    }
    assert.equal(summary.wallMs, ticks * 100);
    assert.ok(summary.waitMs >= 0 && summary.waitMs <= summary.wallMs);
    assert.equal(summary.waitMs, elapsedWait);
    assert.equal(state.steps.length, 1);
    assert.ok(summary.decodeMs >= 0 && summary.decodeMs <= summary.wallMs - summary.waitMs + 1);
    const extra = { start: time(subset.start), end: time(subset.end) };
    const withDuplicates = {
      ...state,
      userWaits: [...state.userWaits, extra, extra],
      toolWaits: [...state.toolWaits, extra],
      delegatedWaits: [...state.delegatedWaits, extra],
    };
    assert.equal(summarizeTurn(withDuplicates, DEFAULT_CHARS_PER_TOKEN, time(ticks)).waitMs, summary.waitMs);
  }));

test("P4 stale turn endings and duplicate starts leave the current turn intact", () =>
  checkProperty(0x4b3f2dd6, 150, (rng) => {
    const startedAt = NOW + rng.int(1, 1_000);
    const output = rng.int(1, 100);
    let at = startedAt + 4_000;
    const noise: MeterAction[] = Array.from({ length: rng.int(2, 12) }, (_, index) => {
      at += rng.int(1, 500);
      return (index === 1 || (index > 1 && rng.int(0, 1) === 0))
        ? { t: "turn_started", at, turnId: "B" }
        : { t: "turn_ended", at, turnId: rng.pick(["A", "older"]),
            kind: rng.pick(["completed", "failed", "canceled"] as const), usage: { output: rng.int(101, 1_000) } };
    });
    return { startedAt, output, tailChars: rng.int(10, 150), noise, finishedAt: at + 1_000 };
  }, ({ startedAt, output, tailChars, noise, finishedAt }) => {
    const setup: MeterAction[] = [
      { t: "turn_started", at: NOW, turnId: "A" },
      { t: "turn_started", at: startedAt, turnId: "B" },
      { t: "text", at: startedAt + 10, key: "first", text: "字".repeat(output) },
      { t: "usage", at: startedAt + 2_000, usage: { output } },
      { t: "text", at: startedAt + 3_000, key: "tail", text: "x".repeat(tailChars) },
    ];
    let state = setup.reduce(reduceMeter, initialMeterState());
    for (const action of noise) {
      state = reduceMeter(state, action);
      assert.equal(state.phase, "running");
      assert.equal(state.turnId, "B");
      assert.equal(state.startedAt, startedAt);
      assert.equal(state.liveChars, tailChars);
      assert.equal(summarizeTurn(state, DEFAULT_CHARS_PER_TOKEN, finishedAt).realOutTokens, output);
    }
    state = reduceMeter(state, {
      t: "turn_ended", at: finishedAt, kind: "completed", turnId: "B", usage: { output: output + 10 },
    });
    assert.equal(state.phase, "completed");
    assert.equal(summarizeTurn(state, DEFAULT_CHARS_PER_TOKEN, finishedAt).realOutTokens, output + 10);
  }));

test("P5 calibration stays within bounds and seeded usage never becomes a timing sample", () =>
  checkProperty(0x5c79e40a, 150, (rng) => {
    const tokens = rng.int(30, 200);
    return {
      tokens,
      validChars: rng.int(Math.ceil(2.4 * tokens), 8 * tokens),
      extreme: { chars: rng.pick([rng.int(0, 39), rng.int(1_000, 500_000)]), tokens: rng.int(0, 10) },
      prior: rng.pick([null, rng.int(-100, 100)]),
      observedDelay: rng.int(1_000, 40_000),
    };
  }, ({ tokens, validChars, extreme, prior, observedDelay }) => {
    const bounded = (value: number) => assert.ok(value >= CAL_MIN && value <= CAL_MAX, `calibration ${value}`);
    assert.equal(calibrate(prior ?? undefined, extreme.chars, extreme.tokens), null);
    const clamped = calibrate(prior ?? undefined, validChars, tokens);
    assert.ok(clamped !== null);
    bounded(clamped);

    let clock = NOW;
    let learned: number | undefined;
    const values: number[] = [];
    const closed: number[] = [];
    const tracker = new AgentTurnTracker(
      { agentId: "claude", provider: "claude", model: "claude-sonnet" },
      {
        now: () => clock,
        charsPerToken: () => learned ?? DEFAULT_CHARS_PER_TOKEN,
        learnedCharsPerToken: () => learned,
        onCalibration: (model, value) => {
          assert.equal(model, "claude-sonnet");
          bounded(value);
          learned = value;
          values.push(value);
        },
        onStepClosed: (step) => { closed.push(step.outTokens); },
      },
    );
    for (const turnId of ["full", "seeded"]) {
      const partial = turnId === "seeded";
      const startedAt = clock;
      tracker.dispatch({ t: "turn_started", at: clock, turnId,
        ...(partial ? { observedFrom: startedAt + observedDelay } : {}) });
      clock += partial ? observedDelay + 1 : 1;
      tracker.dispatch({ t: "text", at: clock, key: turnId, text: "a".repeat(Math.floor(validChars / 2)) });
      clock += 1_000;
      tracker.dispatch({ t: "text", at: clock, key: turnId, text: "a".repeat(validChars) });
      clock += 1_000;
      const usage = { output: partial ? 2 * tokens : tokens };
      if (observedDelay % 2 === 0) tracker.dispatch({ t: "usage", at: clock, usage });
      tracker.dispatch({ t: "turn_ended", at: clock, kind: "completed", turnId, usage });
      assert.equal(tracker.state.steps.length, partial ? 0 : 1);
      assert.equal(tracker.summary().partial, partial);
      assert.equal(tracker.summary().realOutTokens, tokens);
      assert.equal(tracker.summary().estTokens, tokens);
      if (partial) {
        assert.equal(tracker.state.calibInput, null);
        assert.equal(tracker.summary().wholeTokPerSec, null);
        assert.equal(tracker.summary().decodeTokPerSec, null);
      } else {
        assert.equal(tracker.state.steps[0]?.prefillMs, 1);
        assert.equal(tracker.state.steps[0]?.decodeMs, 2_000);
      }
      assert.deepEqual(closed, [tokens]);
      assert.equal(values.length, 1, "one calibration for the full turn and none for the seeded turn");
      clock += 1_000;
    }
  }));

test("cumulative tool and hidden output is never attributed to the final text window alone", () =>
  checkProperty(0xdd05e7a1, 180, (rng) => ({
    output: rng.int(300, 2_000),
    beforeWait: rng.int(2_000, 8_000),
    wait: rng.pick([0, rng.int(1_000, 10_000)]),
    afterWait: rng.int(1_000, 8_000),
    textSpan: rng.int(1_100, 2_500),
    waitType: rng.pick(Object.values(WAIT_EVENTS)),
    open: rng.int(0, 1) === 1,
    precedingStep: rng.int(0, 1) === 1,
  }), ({ output, beforeWait, wait, afterWait, textSpan, waitType, open, precedingStep }) => {
    const baseline = precedingStep ? 100 : 0;
    const boundary = NOW + (precedingStep ? 4_000 : 0);
    const waitStart = boundary + beforeWait;
    const firstText = waitStart + wait + afterWait;
    const finishedAt = firstText + textSpan;
    const setup: MeterAction[] = [{ t: "turn_started", at: NOW }];
    if (precedingStep) {
      setup.push(
        { t: "text", at: NOW + 3_000, key: "first", text: "字".repeat(50) },
        { t: "usage", at: boundary, usage: { output: baseline } },
      );
    }
    const before = setup.reduce(reduceMeter, initialMeterState());
    const waiting = reduceMeter(before, { t: waitType[0], at: waitStart });
    const ready = open ? waiting : reduceMeter(waiting, { t: waitType[1], at: waitStart + wait });
    for (const enoughText of [true, false]) {
      const state = reduceMeter(reduceMeter(ready,
        { t: "text", at: firstText, key: "tail", text: "字".repeat(enoughText ? Math.ceil(output / 2) : 5) }),
      { t: "turn_ended", at: finishedAt, kind: "completed", usage: { output: baseline + output } });
      const summary = summarizeTurn(state, DEFAULT_CHARS_PER_TOKEN, finishedAt);
      assert.equal(summary.realOutTokens, output + baseline);
      assert.equal(summary.estTokens, output + baseline);
      assert.equal(state.calibInput, null);
      const step = state.steps[Number(precedingStep)];
      if (enoughText) {
        assert.ok(step?.includesPreTextTime);
        assert.equal(step.startAt, boundary);
        assert.equal(step.decodeMs, open ? beforeWait : beforeWait + afterWait + textSpan);
        assert.equal(step.prefillMs, 0);
      } else {
        assert.equal(step, undefined);
        assert.equal(state.unattributedTokens, output);
      }
    }
  }));

test("P6 an untimed live-stream remainder increases usage without spiking throughput", () =>
  checkProperty(0x65b903a8, 120, (rng) => ({
    timed: Array.from({ length: rng.int(1, 6) }, (_, index): LedgerCall => {
      const at = NOW - rng.int(1, 39_000);
      const duration = rng.int(1_000, 10_000);
      return {
        key: `timed-${index}`, provider: "antigravity", source: "live-stream",
        sessionId: "agy", parentSessionId: null, agentId: "agy", model: "gemini",
        at, start: at - duration, output: rng.int(10, Math.floor(duration / 5)),
        input: 0, cacheRead: 0, cacheWrite: 0,
      };
    }),
    at: NOW - rng.int(1, 58_000),
    output: rng.int(10_000, 500_000),
  }), ({ timed, at, output }) => {
    const ledger = new UnifiedSpeedLedger(NOW);
    for (const call of timed) assert.ok(ledger.upsertCall(call, NOW));
    const before = ledger.buildSnapshot(NOW, 30, []);
    assert.ok(before.peak && before.now.throughput60s > 0);
    assert.ok(ledger.upsertCall({ ...timed[0]!, key: "partial", at, output, start: null }, NOW));
    const after = ledger.buildSnapshot(NOW, 30, []);
    assert.deepEqual(after.peak, before.peak);
    assert.equal(after.now.throughput60s, before.now.throughput60s);
    assert.equal(after.providers[0]?.outputWindow, (before.providers[0]?.outputWindow ?? 0) + output);
  }));

function codexRow(type: string, at: number, payload: object): string {
  return JSON.stringify({ type, timestamp: new Date(at).toISOString(), payload });
}

test("P7 Codex pairing preserves output and tool boundaries across arbitrary UTF-8 byte cuts", async (t) => {
  const root = await fixture(t);
  const path = join(root, "rollout-invariants.jsonl");
  await checkProperty(0x700df91e, 100, (rng, iteration) => {
    const cwd = `/项目/界🙂é-${rng.int(1, 9999)}`;
    const sessionId = `会话-${rng.int(1, 9999)}`;
    const model = "gpt-校验";
    const rows = [codexRow("session_meta", NOW, { id: sessionId, cwd }),
      codexRow("turn_context", NOW, { model })];
    const expected: Array<{ start: number; at: number; output: number }> = [];
    const stepCount = rng.int(2, 4);
    let boundary = NOW + rng.int(1, 20);
    let totalInput = 0;
    let totalOutput = 0;
    let firstRecordLine = 0;
    let expectedReplacements = 0;
    const duplicateRows: number[] = [];
    rows.push(codexRow("event_msg", boundary, { type: "user_message", message: "输入🙂" }));
    for (let step = 0; step < stepCount; step++) {
      const start = boundary;
      const input = rng.int(1, 500);
      const output = rng.int(1, 300);
      totalInput += input;
      totalOutput += output;
      const usage = { input_tokens: input, output_tokens: output, total_tokens: input + output };
      const total = { input_tokens: totalInput, output_tokens: totalOutput, total_tokens: totalInput + totalOutput };
      const recordAt = start + rng.int(150, 600);
      const countAt = recordAt + rng.int(150, 450);
      const paired = step === 0 || rng.int(0, 1) === 0;
      const tool = step === 0 || rng.int(0, 1) === 0;
      boundary = paired ? rng.int(recordAt + 1, countAt - 1) : countAt + rng.int(10, 50);
      const nextBoundary = tool
        ? codexRow("response_item", boundary, { type: "function_call_output", output: "返回🙂" })
        : codexRow("event_msg", boundary, { type: "user_message", message: "继续🙂" });
      if (paired) {
        expectedReplacements++;
        rows.push(codexRow("token_usage_record", recordAt, {
          usage, thread_token_usage: total, response_id: `response-${step}`,
        }));
        if (step === 0) firstRecordLine = rows.length;
        rows.push(nextBoundary);
      }
      const count = codexRow("event_msg", countAt, {
        type: "token_count", info: { last_token_usage: usage, total_token_usage: total },
      });
      rows.push(count);
      const duplicates = rng.int(1, 2);
      for (let copy = 0; copy < duplicates; copy++) {
        duplicateRows.push(rows.length);
        rows.push(count);
      }
      if (!paired) rows.push(nextBoundary);
      expected.push({ start, at: countAt, output });
    }
    const bytes = Buffer.from(rows.join("\n") + "\n");
    const splitCharacter = bytes.indexOf(Buffer.from(iteration % 2 === 0 ? "界" : "🙂"));
    const cuts = new Set([splitCharacter + rng.int(1, 2), bytes.length]);
    if (iteration % 2 === 0) cuts.add(Buffer.byteLength(rows.slice(0, firstRecordLine).join("\n") + "\n"));
    for (let index = 0; index < 4; index++) cuts.add(rng.int(1, bytes.length - 1));
    return { rows, expected, expectedReplacements, duplicateRows, cwd, sessionId, model,
      cuts: [...cuts].sort((a, b) => a - b) };
  }, async ({ rows, expected, expectedReplacements, duplicateRows, cwd, sessionId, model, cuts }) => {
    const full = new Map<string, ParsedTokenCall>();
    let state = createTokenParserState("codex", path);
    let replacements = 0;
    for (const [index, row] of rows.entries()) {
      const result = parseCodexHistoryLine(row, state);
      state = result.state;
      if (duplicateRows.includes(index)) assert.equal(result.call, undefined, "duplicate token_count emitted a call");
      if (result.previous) {
        replacements++;
        assert.equal(result.call?.key, result.previous.key, "paired usage must refine the existing call");
      }
      if (result.call) full.set(result.call.key, result.call);
    }
    assert.equal(replacements, expectedReplacements);
    const byTime = (calls: Map<string, ParsedTokenCall>) => [...calls.values()].sort((a, b) => a.at - b.at);
    const calls = byTime(full);
    assert.deepEqual(calls.map(({ start, at, output }) => ({ start, at, output })), expected);
    assert.equal(calls.reduce((sum, call) => sum + call.output, 0), expected.reduce((sum, call) => sum + call.output, 0));
    for (const call of calls) {
      assert.equal(call.cwd, cwd);
      assert.equal(call.sessionId, sessionId);
      assert.equal(call.model, model);
    }

    await writeFile(path, rows.join("\n") + "\n");
    const ingester = new TokenLogIngester({ roots: [{ source: "codex", path: root, archived: false }] });
    const streamed = new Map<string, ParsedTokenCall>();
    let bytesRead = 0;
    for (const cut of cuts) {
      const scan = await ingester.scanStep({ maxBytesPerBatch: cut - bytesRead });
      assert.equal(scan.backfill.bytesDone, cut);
      assert.equal(scan.backfill.status, cut === cuts.at(-1) ? "complete" : "scanning");
      for (const call of scan.calls) streamed.set(call.key, call);
      for (const { prevKey, next } of scan.replacedKeys) {
        assert.ok(streamed.delete(prevKey), "replacement must refer to an emitted call");
        streamed.set(next.key, next);
      }
      bytesRead = cut;
    }
    assert.deepEqual(byTime(streamed), calls);
  });
});

function tokenCall(key: string, at: number, fields: Partial<ParsedTokenCall> = {}): ParsedTokenCall {
  return {
    key, at, source: "codex", sessionId: "session", parentSessionId: null, model: "gpt",
    cwd: "/projects/demo", start: null, input: 50, cacheRead: 20, cacheWrite: 10, output: 100, reasoning: 10,
    ...fields,
  };
}

function agent(sessionId: string, provider: string, model: string | null, project: string | null): DirectoryAgentEntry {
  return {
    agentId: `agent-${sessionId}`, sessionId, provider, model, title: null, workspaceId: null,
    projectName: project, projectPath: null,
  };
}

function sumCounts(rows: readonly TokenCounts[]): TokenCounts {
  const sum = { calls: 0, input: 0, cacheRead: 0, cacheWrite: 0, output: 0, reasoning: 0, genMs: 0, genOutput: 0 };
  for (const row of rows) {
    for (const field of Object.keys(sum) as (keyof TokenCounts)[]) sum[field] += row[field];
  }
  return sum;
}

function callCounts(call: ParsedTokenCall): TokenCounts {
  const genMs = call.start === null || call.source === "antigravity" ? 0 : call.at - call.start;
  return {
    calls: 1, input: call.input, cacheRead: call.cacheRead, cacheWrite: call.cacheWrite, output: call.output,
    reasoning: Math.min(call.reasoning, call.output), genMs, genOutput: genMs === 0 ? 0 : call.output,
  };
}

const ZONES = [
  { name: "Asia/Singapore", offset: 480 },
  { name: "America/New_York", offset: -300 },
  { name: "Asia/Kolkata", offset: 330 },
].map(({ name, offset }) => ({
  name, offset,
  date: new Intl.DateTimeFormat("en-CA", { timeZone: name, year: "numeric", month: "numeric", day: "numeric" }),
  hour: new Intl.DateTimeFormat("en-GB", { timeZone: name, hour: "2-digit", hourCycle: "h23" }),
}));

function localDayEpoch(format: Intl.DateTimeFormat, at: number): number {
  const parts = format.formatToParts(at);
  const value = (kind: Intl.DateTimeFormatPartTypes) => Number(parts.find(({ type }) => type === kind)?.value);
  return Date.UTC(value("year"), value("month") - 1, value("day"));
}

test("P8 all token dimensions conserve counts across three zones, DST and three ranges", () =>
  checkProperty(0x815c0bac, 100, (rng, iteration) => {
    const transition = Date.parse(iteration % 2 === 0 ? "2026-03-08T07:00:00Z" : "2026-11-01T06:00:00Z");
    const now = transition + 19 * HOUR + rng.int(0, 30 * MINUTE);
    const halfHour = Math.floor(transition / DAY) * DAY + 18 * HOUR + 30 * MINUTE;
    const times = [
      transition - rng.int(1, 20) * MINUTE,
      transition + rng.int(1, 20) * MINUTE,
      transition + 7 * MINUTE - 8 * DAY,
      halfHour - DAY - rng.int(1, 59_000), halfHour - DAY + rng.int(1, 59_000),
      halfHour - 8 * DAY - rng.int(1, 59_000), halfHour - 8 * DAY + rng.int(1, 59_000),
      now - rng.int(175, 180) * DAY,
      ...Array.from({ length: rng.int(24, 38) }, (_, index) => now -
        rng.int(index % 3 === 0 ? 0 : 8 * DAY, index % 3 === 0 ? 6 * DAY : 180 * DAY)),
    ];
    const calls = times.map((at, index) => {
      // Keep both sides of Kolkata midnight (both <=48h and >48h) in the same dimension and UTC hour.
      const session = index === 4 ? 3 : index === 6 ? 5 : index < TOKEN_SOURCES.length ? index : rng.int(0, 7);
      const source = TOKEN_SOURCES[session % TOKEN_SOURCES.length]!;
      const output = rng.int(1, 2_000);
      return tokenCall(`call-${index}`, at, {
        source, sessionId: `s-${session}`, model: `model-${session % 4}`, cwd: `/projects/p-${session % 3}`,
        start: rng.pick([null, at - rng.int(100, 50_000)]),
        input: rng.int(1, 3_000), cacheRead: rng.int(0, 5_000), cacheWrite: rng.int(0, 2_000),
        output, reasoning: rng.int(0, output + 100),
      });
    });
    const directory = Array.from({ length: 7 }, (_, index) =>
      agent(`s-${index}`, `provider-${index % 3}`, null, `project-${index % 4}`));
    return { now, calls, directory };
  }, ({ now, calls, directory }) => {
    const store = new TokenStatsStore();
    store.updateDirectory(directory);
    assert.ok(store.ingestCalls(calls, now));
    const allTime = sumCounts(calls.map(callCounts));
    for (const zone of ZONES) {
      const today = localDayEpoch(zone.date, now);
      const projected = calls.map((call) => ({
        day: localDayEpoch(zone.date, call.at), hour: Number(zone.hour.format(call.at)), counts: callCounts(call),
      }));
      for (const range of TOKEN_STATS_RANGES) {
        const scope = `${zone.name} ${range}`;
        const days = Number.parseInt(range, 10);
        const from = today - (days - 1) * DAY;
        const current = projected.filter(({ day }) => day >= from && day <= today);
        const previous = projected.filter(({ day }) => day >= from - days * DAY && day < from);
        const snap = TokenStatsSnapshotSchema.parse(
          store.buildSnapshot({ range, now, utcOffsetMinutes: zone.offset, timeZone: zone.name }),
        );
        assert.equal(snap.timeZone, zone.name, scope);
        assert.equal(snap.daily.length, days, scope);
        assert.deepEqual(snap.totals, sumCounts(current.map(({ counts }) => counts)), scope);
        assert.deepEqual(snap.previous, sumCounts(previous.map(({ counts }) => counts)), scope);
        assert.deepEqual(snap.allTime, allTime, scope);
        for (const [dimension, rows] of Object.entries({
          daily: snap.daily, models: snap.models, sources: snap.sources, providers: snap.providers, projects: snap.projects,
        })) {
          assert.deepEqual(sumCounts(rows), snap.totals, `${scope} ${dimension}`);
        }
        const hours = Array<number>(24).fill(0);
        for (const { hour, counts } of current) hours[hour]! += tokenTotal(counts);
        assert.deepEqual(snap.hours, hours, scope);
        assert.equal(snap.hours.reduce((sum, hour) => sum + hour, 0), tokenTotal(snap.totals), scope);
        for (const [index, row] of snap.daily.entries()) {
          const day = from + index * DAY;
          assert.equal(row.day, new Date(day).toISOString().slice(0, 10), scope);
          assert.deepEqual(sumCounts([row]), sumCounts(current.filter((call) => call.day === day)
            .map(({ counts }) => counts)), `${scope} ${row.day}`);
        }
        const hitRate = cacheHitRate(snap.totals);
        assert.ok(hitRate !== null && hitRate >= 0 && hitRate <= 1, scope);
        assert.ok(snap.totals.reasoning <= snap.totals.output, scope);
        assert.ok(snap.allTime.output >= snap.totals.output + snap.previous.output, scope);
      }
    }
  }));

const SEVEN_DAYS = { range: "7d", now: NOW, utcOffsetMinutes: 0 } as const;

test("P9 re-entering an archived key counts the newest call exactly once", () =>
  checkProperty(0x9f31fb4c, 120, (rng, iteration) => {
    const oldAt = NOW - rng.int(190, 280) * DAY + rng.int(0, HOUR);
    const old = tokenCall("archived", oldAt, { output: rng.int(10, 900), start: oldAt - rng.int(100, 4_000) });
    const corrected = { ...old, at: oldAt + rng.int(1, 5_000), output: old.output + rng.int(1, 100) };
    const nextAt = NOW - rng.int(1, HOUR);
    const next = { ...old, at: nextAt, output: corrected.output + rng.int(1, 800), start: nextAt - rng.int(100, 4_000) };
    const other = tokenCall("other", NOW - rng.int(1, HOUR), { output: rng.int(10, 900) });
    return { old, corrected, next, other, startHot: iteration % 2 === 0, restore: iteration % 3 === 0 };
  }, ({ old, corrected, next, other, startHot, restore }) => {
    let store = new TokenStatsStore();
    assert.ok(store.ingestCalls([old], startHot ? old.at : NOW));
    const archived = store.buildSnapshot(SEVEN_DAYS);
    assert.deepEqual(archived.allTime, callCounts(old));
    assert.equal(archived.totals.calls, 0);
    assert.equal(store.serialize().archivedCalls[0]?.key, old.key);
    assert.ok(store.ingestCalls([corrected], NOW));
    assert.deepEqual(store.buildSnapshot(SEVEN_DAYS).allTime, callCounts(corrected));

    if (restore) {
      const persisted = store.serializeEnvelope();
      store = new TokenStatsStore();
      assert.ok(store.hydrate(persisted, NOW));
      assert.deepEqual(store.buildSnapshot(SEVEN_DAYS).allTime, callCounts(corrected));
    }

    assert.ok(store.ingestCalls([other, next, next], NOW));
    const expected = sumCounts([callCounts(other), callCounts(next)]);
    const snapshot = store.buildSnapshot(SEVEN_DAYS);
    assert.deepEqual(snapshot.allTime, expected, "the archived contribution must be replaced");
    assert.deepEqual(snapshot.totals, expected);
    store.ingestCalls([next], NOW);
    assert.deepEqual(store.buildSnapshot(SEVEN_DAYS).allTime, expected, "replaying the correction is idempotent");
  }));

test("P10 AGY live timing never creates empty or overcounted session rows", () =>
  checkProperty(0xa1db8c07, 120, (rng, iteration) => {
    const sessionId = `agy-${rng.int(1, 900)}`;
    const directory = agent(sessionId, "antigravity", "gemini", "agy-project");
    const at = NOW - rng.int(2, 2_000);
    const output = rng.int(20, 400);
    const transcript = tokenCall("transcript", at + 1, {
      source: "antigravity", model: directory.model, sessionId, output,
    });
    const timing: LiveTimingEntry = {
      source: "antigravity", agentId: directory.agentId, model: directory.model, at,
      ...(iteration % 2 === 0 ? { sessionId } : {}),
      output: rng.int(1, output * 2), decodeMs: rng.int(1_000, 9_000),
    };
    return { directory, transcript, timing, linkBeforeTiming: iteration % 3 !== 0 };
  }, ({ directory, transcript, timing, linkBeforeTiming }) => {
    const store = new TokenStatsStore();
    store.ingestCalls([tokenCall("existing", NOW - 1)], NOW);
    if (linkBeforeTiming) store.updateDirectory([directory]);
    assert.ok(store.recordLiveTiming(timing, NOW));
    const before = store.buildSnapshot(SEVEN_DAYS);
    assert.equal(before.sessions.length, 1);
    assert.equal(before.sessions[0]?.sessionId, "session");

    store.updateDirectory([directory]);
    assert.ok(store.ingestCalls([transcript], NOW));
    const after = store.buildSnapshot(SEVEN_DAYS);
    assert.equal(after.sessions.length, 2);
    for (const snapshot of [before, after]) {
      for (const session of snapshot.sessions) {
        assert.ok(session.calls > 0 && session.genOutput <= session.output, JSON.stringify(session));
      }
    }
    const session = after.sessions.find(({ sessionId }) => sessionId === transcript.sessionId);
    assert.equal(session?.calls, 1);
    assert.equal(session?.output, transcript.output);
  }));

test("P11 empty root sets finish with empty backfill coverage", async (t) => {
  const home = await fixture(t);
  const rootPaths = await Promise.all(TOKEN_SOURCES.map(async (source) => {
    const path = join(home, source);
    await mkdir(path);
    return path;
  }));
  await checkProperty(0xbeca98aa, 100, (rng, iteration) => {
    const start = rng.int(0, rootPaths.length - 1);
    const rootCount = iteration % (rootPaths.length + 1);
    return {
      roots: Array.from({ length: rootCount }, (_, index): DiscoveredLogRoot => ({
        path: rootPaths[(start + index) % rootPaths.length]!,
        source: rng.pick(TOKEN_SOURCES),
        archived: rng.int(0, 1) === 1,
      })),
      maxBytesPerBatch: rng.int(1, 4_096),
      maxFilesPerBatch: rng.int(1, 5),
    };
  }, async ({ roots, maxBytesPerBatch, maxFilesPerBatch }) => {
    const ingester = new TokenLogIngester({ roots });
    const result = await ingester.scanStep({ maxBytesPerBatch, maxFilesPerBatch });
    assert.equal(result.roots.length, roots.length);
    assert.ok(result.roots.every(({ files, error }) => files === 0 && error === null));
    assert.equal(result.backfill.files, 0);
    assert.equal(result.backfill.status, "empty");
    assert.equal(result.calls.length, 0);
    const repeated = await ingester.scanStep();
    assert.deepEqual(repeated.backfill, result.backfill);
    assert.equal(repeated.changed, false);
  });
});

test("short bursts never gain stream evidence from silence or overlapping waits", () =>
  checkProperty(0xcae4f119, 200, (rng) => ({
    span: rng.int(100, 300), frames: rng.int(2, 12), length: rng.int(1, 2_000),
    silence: rng.int(0, 5_000), wait: rng.int(0, 4_000),
  }), ({ span, frames, length, silence, wait }) => {
    const tracker = new AgentTurnTracker({ agentId: "pulse", provider: "antigravity" }, {
      charsPerToken: () => CAL_MIN, learnedCharsPerToken: () => undefined, onCalibration: () => assert.fail(),
    });
    tracker.dispatch({ t: "turn_started", at: NOW });
    for (let i = 0; i < frames; i++) {
      tracker.dispatch({ t: "text", key: "m", text: "x".repeat(length * (i + 1)),
        at: NOW + Math.floor(span * i / (frames - 1)) });
    }
    const end = NOW + span;
    assert.equal(tracker.liveTokPerSec(3, 2_000, end), null);
    assert.equal(tracker.summary(end + silence).decodeTokPerSec, null);
    tracker.dispatch({ t: "tool_started", at: end + silence });
    tracker.dispatch({ t: "user_wait_started", at: end + silence + Math.floor(wait / 2) });
    const summary = tracker.summary(end + silence + wait);
    assert.equal(summary.decodeMs, span + silence);
    assert.equal(summary.decodeTokPerSec, null);
  }));

test("same-key revisions count only high-water growth and hidden output cannot train calibration", () =>
  checkProperty(0x7a0c3fee, 180, (rng) => ({
    lengths: Array.from({ length: 15 }, () => rng.int(10, 500)),
    tokens: rng.int(50, 200), ratio: rng.int(150, 239) / 100,
  }), ({ lengths, tokens, ratio }) => {
    let state = reduceMeter(initialMeterState(), { t: "turn_started", at: NOW });
    for (const [i, length] of lengths.entries()) {
      const text = (i % 2 === 0 ? "x" : "y").repeat(length - 2) + (i % 3 === 0 ? "  " : "\n*");
      state = reduceMeter(state, { t: "text", at: NOW + i * 100, key: "m", text });
      assert.equal(state.totalChars, Math.max(...lengths.slice(0, i + 1)));
    }
    const chars = Math.floor(ratio * tokens);
    assert.equal(calibrate(DEFAULT_CHARS_PER_TOKEN, chars, tokens), null);
    const actions: MeterAction[] = [
      { t: "turn_started", at: NOW },
      { t: "text", at: NOW, key: "m", text: "x".repeat(40) },
      { t: "text", at: NOW + 1_000, key: "m", text: "x".repeat(chars) },
      { t: "usage", at: NOW + 2_000, usage: { output: tokens } },
    ];
    const settled = actions.reduce(reduceMeter, initialMeterState());
    assert.equal(settled.calibInput, null);
    assert.equal(settled.steps[0]!.outTokens, tokens);
  }));
