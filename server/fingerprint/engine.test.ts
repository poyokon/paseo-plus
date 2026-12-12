import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";
import type { NativeLogCall } from "../token-stats/parsers";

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

const {
  compareDeclaredAndObserved,
  normalizeEffortTier,
  parseModelDescriptor,
} = await import("../../shared/fingerprint");
const { createTokenParserState, parseCodexLine } = await import("../token-stats/parsers");
const { FingerprintEngine } = await import("./engine");
test.after(() => loader.deregister());

test("model descriptor strips provider prefix and extracts Antigravity effort suffix", () => {
  const agy = parseModelDescriptor("gemini-4-neon-high");
  assert.deepStrictEqual(agy, {
    raw: "gemini-4-neon-high",
    canonical: "gemini-4-neon-high",
    baseModel: "gemini-4-neon",
    suffixEffort: "high",
  });

  const codex = parseModelDescriptor("codex/gpt-6.2-sol");
  assert.deepStrictEqual(codex, {
    raw: "codex/gpt-6.2-sol",
    canonical: "gpt-6.2-sol",
    baseModel: "gpt-6.2-sol",
    suffixEffort: null,
  });

  const piCustom = parseModelDescriptor("qwen-llama-local/qwen4-35b-a3b-uncensored-q4km");
  assert.deepStrictEqual(piCustom, {
    raw: "qwen-llama-local/qwen4-35b-a3b-uncensored-q4km",
    canonical: "qwen4-35b-a3b-uncensored-q4km",
    baseModel: "qwen4-35b-a3b-uncensored-q4km",
    suffixEffort: null,
  });

  const nestedRoute = parseModelDescriptor("openrouter/anthropic/claude-sonnet-4");
  assert.equal(nestedRoute?.baseModel, "claude-sonnet-4");

  assert.equal(normalizeEffortTier("xhigh"), "high");
  assert.equal(normalizeEffortTier("minimal"), "low");
});

test("custom provider-prefixed snapshot model reconciles with bare native log model without false mismatch or switch", () => {
  const cmp = compareDeclaredAndObserved({
    provider: "pi",
    declaredModel: "qwen-llama-local/qwen4-35b-a3b-uncensored-q4km",
    observedModel: "qwen4-35b-a3b-uncensored-q4km",
  });
  assert.equal(cmp.comparable, true);
  assert.equal(cmp.match, true);

  const engine = new FingerprintEngine();
  const now = 1_700_002_000_000;
  engine.ingestAgentSnapshot({
    agentId: "pi-agent-1",
    sessionId: "pi-sess-1",
    workspaceId: "wks-1",
    provider: "pi",
    model: "qwen-llama-local/qwen4-35b-a3b-uncensored-q4km",
    runtimeModel: "qwen-llama-local/qwen4-35b-a3b-uncensored-q4km",
    thinkingOptionId: null,
    title: "Pi Local",
    at: now,
  });
  engine.ingestRawLogCalls(
    [
      {
        key: "pi-1",
        source: "pi",
        sessionId: "pi-sess-1",
        parentSessionId: null,
        model: "qwen4-35b-a3b-uncensored-q4km",
        effort: null,
        cwd: null,
        start: now - 2_000,
        at: now + 100,
        input: 500,
        cacheWrite: 0,
        cacheRead: 0,
        output: 260,
        reasoning: 0,
      },
    ],
    now + 200,
  );
  const summary = engine.getSummary("pi-agent-1");
  assert.ok(summary);
  assert.equal(summary.status, "consistent");
  assert.equal(summary.modelSwitchCount, 0);
  assert.deepStrictEqual(summary.observedModels, ["qwen4-35b-a3b-uncensored-q4km"]);
});

test("Antigravity snapshot + effort reconciles accurately against suffixed log model", () => {
  const ok = compareDeclaredAndObserved({
    provider: "antigravity",
    declaredModel: "gemini-4-neon",
    declaredEffort: "high",
    observedModel: "gemini-4-neon-high",
  });
  assert.equal(ok.comparable, true);
  assert.equal(ok.match, true);

  const effortMismatch = compareDeclaredAndObserved({
    provider: "antigravity",
    declaredModel: "gemini-4-neon",
    declaredEffort: "high",
    observedModel: "gemini-4-neon-low",
  });
  assert.equal(effortMismatch.comparable, true);
  assert.equal(effortMismatch.match, false);
  assert.equal(effortMismatch.mismatchKind, "effort");

  const modelMismatch = compareDeclaredAndObserved({
    provider: "codex",
    declaredModel: "gpt-6.2-sol",
    declaredEffort: "high",
    observedModel: "gpt-6-luna",
    observedEffort: "high",
  });
  assert.equal(modelMismatch.comparable, true);
  assert.equal(modelMismatch.match, false);
  assert.equal(modelMismatch.mismatchKind, "model");
});

test("orphan native log binds automatically once Paseo agent snapshot arrives", () => {
  const engine = new FingerprintEngine();
  const now = 1_700_000_000_000;

  engine.ingestRawLogCalls(
    [
      {
        key: "c1",
        source: "codex",
        sessionId: "sess-1",
        parentSessionId: null,
        model: "gpt-6.2-sol",
        effort: "high",
        cwd: "/tmp/proj",
        start: now - 4_000,
        at: now,
        input: 1_000,
        cacheWrite: 0,
        cacheRead: 500,
        output: 400,
        reasoning: 120,
      },
    ],
    now,
  );

  const summary = engine.ingestAgentSnapshot({
    agentId: "agent-1",
    sessionId: "sess-1",
    workspaceId: "wks-1",
    provider: "codex",
    model: "gpt-6.2-sol",
    runtimeModel: "gpt-6.2-sol",
    thinkingOptionId: "high",
    title: "Codex Session",
    at: now + 500,
  });

  assert.ok(summary);
  assert.equal(summary.status, "consistent");
  assert.equal(summary.logModel, "gpt-6.2-sol");
  assert.equal(summary.logEffort, "high");
});

test("idle model switch records trail without false mismatch against pre-switch log, and flags post-switch conflict", () => {
  const engine = new FingerprintEngine();
  const t0 = 1_700_000_100_000;

  engine.ingestAgentSnapshot({
    agentId: "agent-switch",
    sessionId: "sess-switch",
    workspaceId: "wks-1",
    provider: "antigravity",
    model: "gemini-4-neon",
    runtimeModel: null,
    thinkingOptionId: "high",
    title: "Switch Test",
    at: t0,
  });
  engine.ingestRawLogCalls(
    [
      {
        key: "agy-1",
        source: "antigravity",
        sessionId: "sess-switch",
        parentSessionId: null,
        model: "gemini-4-neon-high",
        cwd: null,
        start: null,
        at: t0 + 1_000,
        input: 500,
        cacheWrite: 0,
        cacheRead: 0,
        output: 300,
        reasoning: 0,
      },
    ],
    t0 + 1_000,
  );
  assert.equal(engine.getSummary("agent-switch")?.status, "consistent");

  // User switches model while idle before turn 2.
  engine.ingestAgentSnapshot({
    agentId: "agent-switch",
    sessionId: "sess-switch",
    workspaceId: "wks-1",
    provider: "antigravity",
    model: "gemini-4-hydrogen",
    runtimeModel: null,
    thinkingOptionId: "medium",
    title: "Switch Test",
    at: t0 + 10_000,
  });

  const switched = engine.getSummary("agent-switch");
  assert.ok(switched);
  assert.equal(switched.status, "switched");
  assert.deepStrictEqual(switched.observedModels, ["gemini-4-neon", "gemini-4-hydrogen"]);

  // A post-switch log that contradicts the newly selected model MUST flag mismatch.
  engine.ingestRawLogCalls(
    [
      {
        key: "agy-2",
        source: "antigravity",
        sessionId: "sess-switch",
        parentSessionId: null,
        model: "gemini-4-neon-low",
        cwd: null,
        start: null,
        at: t0 + 20_000,
        input: 500,
        cacheWrite: 0,
        cacheRead: 0,
        output: 300,
        reasoning: 0,
      },
    ],
    t0 + 20_000,
  );
  assert.equal(engine.getSummary("agent-switch")?.status, "mismatch");
});

test("nested subagent log calls do not contaminate parent session model evidence", () => {
  const engine = new FingerprintEngine();
  const now = 1_700_000_200_000;

  engine.ingestAgentSnapshot({
    agentId: "parent-agent",
    sessionId: "parent-sess",
    workspaceId: "wks-1",
    provider: "codex",
    model: "gpt-6.2-sol",
    runtimeModel: null,
    thinkingOptionId: "high",
    title: "Parent",
    at: now,
  });

  engine.ingestRawLogCalls(
    [
      {
        key: "sub-1",
        source: "codex",
        sessionId: "parent-sess",
        parentSessionId: "other-root",
        isSubagent: true,
        model: "gpt-6-luna",
        cwd: null,
        start: now - 2_000,
        at: now + 100,
        input: 200,
        cacheWrite: 0,
        cacheRead: 0,
        output: 200,
        reasoning: 0,
      },
    ],
    now + 100,
  );

  const summary = engine.getSummary("parent-agent");
  assert.ok(summary);
  assert.equal(summary.logModel, null);
  assert.equal(summary.status, "insufficient");
});

test("dynamics baseline stratifies by bucket, excludes self, caps per-session domination, and supports cross-tier fallback", () => {
  const engine = new FingerprintEngine();
  const now = 1_700_000_500_000;

  // Seed 6 historical high-effort Codex sessions (one session has 20 calls at 200 tok/s to test anti-domination).
  const historicalCalls = [];
  for (let i = 0; i < 20; i++) {
    historicalCalls.push({
      key: `dom-${i}`,
      source: "codex" as const,
      sessionId: "dominant-sess",
      parentSessionId: null,
      model: "gpt-6.2-sol",
      effort: "high",
      cwd: null,
      start: now - 5_000 - i * 1_000,
      at: now - 3_000 - i * 1_000, // 2s -> 400 / 2 = 200 tok/s
      input: 100,
      cacheWrite: 0,
      cacheRead: 0,
      output: 400,
      reasoning: 100,
    });
  }
  for (let s = 1; s <= 5; s++) {
    historicalCalls.push({
      key: `norm-${s}`,
      source: "codex" as const,
      sessionId: `hist-sess-${s}`,
      parentSessionId: null,
      model: "gpt-6.2-sol",
      effort: "high",
      cwd: null,
      start: now - 10_000 - s * 1_000,
      at: now - 5_000 - s * 1_000, // 5s -> 250 / 5 = 50 tok/s
      input: 100,
      cacheWrite: 0,
      cacheRead: 0,
      output: 250,
      reasoning: 50,
    });
  }
  // Short call (< 150 tok) must be ignored.
  historicalCalls.push({
    key: "tiny",
    source: "codex" as const,
    sessionId: "hist-tiny",
    parentSessionId: null,
    model: "gpt-6.2-sol",
    effort: "high",
    cwd: null,
    start: now - 1_000,
    at: now,
    input: 10,
    cacheWrite: 0,
    cacheRead: 0,
    output: 40,
    reasoning: 0,
  });

  engine.ingestRawLogCalls(historicalCalls, now);

  // Target session with high effort should match exact bucket and exclude its own calls.
  engine.ingestAgentSnapshot({
    agentId: "target-high",
    sessionId: "target-high-sess",
    workspaceId: "wks-1",
    provider: "codex",
    model: "gpt-6.2-sol",
    runtimeModel: null,
    thinkingOptionId: "high",
    title: "High",
    at: now,
  });
  engine.ingestRawLogCalls(
    [
      {
        key: "self-1",
        source: "codex",
        sessionId: "target-high-sess",
        parentSessionId: null,
        model: "gpt-6.2-sol",
        effort: "high",
        cwd: null,
        start: now - 4_000,
        at: now,
        input: 100,
        cacheWrite: 0,
        cacheRead: 0,
        output: 320, // 80 tok/s
        reasoning: 80,
      },
    ],
    now,
  );

  const highDetail = engine.getDetail("target-high", now);
  assert.ok(highDetail?.dynamics);
  assert.equal(highDetail.dynamics.bucketKey, "codex|gpt-6.2-sol|high|native-log");
  assert.equal(highDetail.dynamics.decodeTokPerSec, 80);
  assert.equal(highDetail.dynamics.baseline.scope, "exact");
  // Dominant session capped at 5 samples + 5 normal sessions = 10 balanced samples (not 25!).
  assert.equal(highDetail.dynamics.baseline.sampleCount, 10);
  assert.equal(highDetail.dynamics.baseline.sessionCount, 6);

  // Low-effort session has 0 exact samples, so it should fall back to cross-tier reference with explicit note.
  engine.ingestAgentSnapshot({
    agentId: "target-low",
    sessionId: "target-low-sess",
    workspaceId: "wks-1",
    provider: "codex",
    model: "gpt-6.2-sol",
    runtimeModel: null,
    thinkingOptionId: "low",
    title: "Low",
    at: now,
  });
  const lowDetail = engine.getDetail("target-low", now);
  assert.ok(lowDetail?.dynamics);
  assert.equal(lowDetail.dynamics.baseline.scope, "cross-tier");
  assert.match(lowDetail.dynamics.baseline.note ?? "", /跨推理档参考/);

  // Persistence round-trip prunes expired (>14d) samples and retains valid ones.
  const exported = engine.exportBaseline(now);
  const restored = new FingerprintEngine();
  restored.hydrateFromDisk(exported, now);
  assert.equal(restored.exportBaseline(now).baselineSamples.length, exported.baselineSamples.length);
  const after15Days = new FingerprintEngine();
  after15Days.hydrateFromDisk(exported, now + 15 * 24 * 60 * 60_000);
  assert.equal(after15Days.exportBaseline(now + 15 * 24 * 60 * 60_000).baselineSamples.length, 0);
});

test("parseCodexLine captures reasoning effort from turn_context", () => {
  const state = createTokenParserState("codex", "/tmp/rollout-2026-12-08T00-00-00-019d0000-0000-7000-8000-000000000001.jsonl");
  const emitted: NativeLogCall[] = [];
  const sink = (call: NativeLogCall) => emitted.push(call);

  parseCodexLine(
    JSON.stringify({
      timestamp: "2026-12-08T10:00:00.000Z",
      type: "turn_context",
      payload: { cwd: "/tmp/proj", model: "gpt-6.2-sol", effort: "high" },
    }),
    state,
    sink,
  );
  parseCodexLine(
    JSON.stringify({
      timestamp: "2026-12-08T10:00:01.000Z",
      type: "event_msg",
      payload: { type: "user_message" },
    }),
    state,
    sink,
  );
  parseCodexLine(
    JSON.stringify({
      timestamp: "2026-12-08T10:00:05.000Z",
      type: "event_msg",
      payload: {
        type: "token_count",
        info: {
          last_token_usage: { input_tokens: 1000, cached_input_tokens: 200, output_tokens: 300, reasoning_output_tokens: 90 },
          total_token_usage: { input_tokens: 1000, cached_input_tokens: 200, output_tokens: 300, reasoning_output_tokens: 90, total_tokens: 1300 },
        },
      },
    }),
    state,
    sink,
  );

  assert.equal(emitted.length, 1);
  assert.equal(emitted[0]?.model, "gpt-6.2-sol");
  assert.equal(emitted[0]?.effort, "high");
});

test("listBaselineBuckets summarizes 14-day buckets with per-session caps and respects reset", () => {
  const engine = new FingerprintEngine();
  const now = 1_700_001_000_000;

  engine.ingestRawLogCalls(
    [
      {
        key: "b1",
        source: "codex",
        sessionId: "s1",
        parentSessionId: null,
        model: "gpt-6.2-sol",
        effort: "high",
        cwd: null,
        start: now - 4_000,
        at: now - 2_000, // 2s -> 200 tok/s
        input: 100,
        cacheWrite: 0,
        cacheRead: 0,
        output: 400,
        reasoning: 100,
      },
      {
        key: "b2",
        source: "codex",
        sessionId: "s2",
        parentSessionId: null,
        model: "gpt-6.2-sol",
        effort: "high",
        cwd: null,
        start: now - 5_000,
        at: now - 1_000, // 4s -> 100 tok/s
        input: 100,
        cacheWrite: 0,
        cacheRead: 0,
        output: 400,
        reasoning: 100,
      },
      {
        key: "expired",
        source: "codex",
        sessionId: "s-old",
        parentSessionId: null,
        model: "gpt-6.2-sol",
        effort: "low",
        cwd: null,
        start: now - 20 * 24 * 60 * 60_000 - 2_000,
        at: now - 20 * 24 * 60 * 60_000,
        input: 100,
        cacheWrite: 0,
        cacheRead: 0,
        output: 300,
        reasoning: 0,
      },
    ],
    now,
  );
  engine.ingestLiveStep(
    {
      agentId: "ag-1",
      provider: "antigravity",
      model: "gemini-3.5-pro",
      effort: "medium",
      at: now,
      outTokens: 240,
      decodeMs: 2_000, // 120 tok/s
      prefillMs: 900,
      thinkingChars: 0,
      estimated: true,
    },
    now,
  );

  const summary = engine.listBaselineBuckets(now);
  assert.equal(summary.windowDays, 14);
  assert.equal(summary.totalSamples, 3);
  assert.equal(summary.buckets.length, 2);
  assert.equal(summary.buckets[0]?.bucketKey, "codex|gpt-6.2-sol|high|native-log");
  assert.equal(summary.buckets[0]?.sampleCount, 2);
  assert.equal(summary.buckets[0]?.sessionCount, 2);
  assert.equal(summary.buckets[0]?.decodeP50, 150);
  assert.equal(summary.buckets[1]?.bucketKey, "antigravity|gemini-3.5-pro|medium|live-stream");
  assert.equal(summary.buckets[1]?.firstTextP50, 900);

  engine.resetBaseline();
  const afterReset = engine.listBaselineBuckets(now);
  assert.equal(afterReset.totalSamples, 0);
  assert.equal(afterReset.buckets.length, 0);
});
