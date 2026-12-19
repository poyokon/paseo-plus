import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";
import { brotliCompressSync, brotliDecompressSync } from "node:zlib";
import type { ParsedTokenCall, TokenCounts, TokenSource, TokenStatsRange } from "../../shared/token-stats";
import type { LedgerCall } from "../live-speed/ledger";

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

const { TOKEN_SOURCES, tokenTotal } = await import("../../shared/token-stats");
const { TokenStatsStore } = await import("./store");
const { UnifiedSpeedLedger } = await import("../live-speed/ledger");
const { MAX_VALID_CALL_MS, MAX_VALID_TURN_MS, bucketFloor, portion, spreadIntoBuckets, validStart } =
  await import("../live-speed/buckets");
const { parseSuggestions, redactSecrets } = await import("../next-prompt/predictor");
test.after(() => loader.deregister());

function createRng(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

function pick<T>(rng: () => number, items: readonly T[]): T {
  return items[Math.floor(rng() * items.length)]!;
}

function sumCounts(rows: readonly TokenCounts[]): TokenCounts {
  const out: TokenCounts = {
    calls: 0,
    input: 0,
    cacheWrite: 0,
    cacheRead: 0,
    output: 0,
    reasoning: 0,
    genMs: 0,
    genOutput: 0,
  };
  for (const r of rows) {
    out.calls += r.calls;
    out.input += r.input;
    out.cacheWrite += r.cacheWrite;
    out.cacheRead += r.cacheRead;
    out.output += r.output;
    out.reasoning += r.reasoning;
    out.genMs += r.genMs;
    out.genOutput += r.genOutput;
  }
  return out;
}

function assertCountsClose(actual: TokenCounts, expected: TokenCounts, label: string) {
  assert.equal(actual.calls, expected.calls, `${label}: calls`);
  assert.equal(actual.input, expected.input, `${label}: input`);
  assert.equal(actual.cacheWrite, expected.cacheWrite, `${label}: cacheWrite`);
  assert.equal(actual.cacheRead, expected.cacheRead, `${label}: cacheRead`);
  assert.equal(actual.output, expected.output, `${label}: output`);
  assert.equal(actual.reasoning, expected.reasoning, `${label}: reasoning`);
  assert.equal(actual.genOutput, expected.genOutput, `${label}: genOutput`);
  assert.ok(Math.abs(actual.genMs - expected.genMs) <= 1e-6, `${label}: genMs`);
}

test("T1 TokenStatsStore conserves all dimensions, survives cyclic parent chains, and round-trips serialize/hydrate", () => {
  const rng = createRng(0x70ce0001);
  const DAY_MS = 86_400_000;
  const now = Date.UTC(2026, 10, 2, 12, 0, 0);
  const models = ["gpt-6.2-sol", "claude-sonnet-4-5", "gemini-4-neon", null];
  const cwds = ["/work/alpha", "/work/beta", "/work/gamma", null];
  const zones: readonly { tz: string | null; offset: number }[] = [
    { tz: "UTC", offset: 0 },
    { tz: "Asia/Shanghai", offset: 480 },
    { tz: "America/New_York", offset: -300 },
    { tz: "Asia/Kolkata", offset: 330 },
  ];
  const ranges: readonly TokenStatsRange[] = ["7d", "30d", "90d"];

  const store = new TokenStatsStore();
  const keys = Array.from({ length: 120 }, (_, i) => `k-${i}`);
  const sessions = ["s-0", "s-1", "s-2", "s-3", "s-4", "s-5"];

  for (let batch = 0; batch < 10; batch++) {
    const batchNow = now + batch * 6 * 3_600_000;
    const calls: ParsedTokenCall[] = [];
    for (let i = 0; i < 40; i++) {
      const source: TokenSource = pick(rng, TOKEN_SOURCES);
      const sessionId = pick(rng, sessions);
      const parentSessionId = rng() < 0.35 ? pick(rng, sessions) : null;
      const ageDays = rng() < 0.15 ? 190 + rng() * 30 : rng() * 95;
      const at = Math.floor(batchNow - ageDays * DAY_MS);
      const dur = 500 + Math.floor(rng() * 8_000);
      const output = 50 + Math.floor(rng() * 500);
      calls.push({
        key: pick(rng, keys),
        source,
        sessionId,
        parentSessionId,
        model: pick(rng, models),
        cwd: pick(rng, cwds),
        start: rng() < 0.8 ? at - dur : null,
        at,
        input: Math.floor(rng() * 600),
        cacheWrite: Math.floor(rng() * 300),
        cacheRead: Math.floor(rng() * 1500),
        output,
        reasoning: Math.floor(rng() * (output + 50)),
      });
    }
    store.ingestCalls(calls, batchNow);
  }

  const finalNow = now + 10 * 6 * 3_600_000;
  const serialized = store.serializeEnvelope();
  const hydrated = new TokenStatsStore();
  assert.equal(hydrated.hydrate(serialized, finalNow), true);

  for (const { tz, offset } of zones) {
    for (const range of ranges) {
      const snap = store.buildSnapshot({ range, utcOffsetMinutes: offset, timeZone: tz, now: finalNow });
      const snap2 = hydrated.buildSnapshot({ range, utcOffsetMinutes: offset, timeZone: tz, now: finalNow });

      assert.deepStrictEqual(snap2, snap, `hydrate mismatch for ${tz}/${range}`);

      assertCountsClose(sumCounts(snap.daily), snap.totals, `${tz}/${range} daily`);
      assertCountsClose(sumCounts(snap.sources), snap.totals, `${tz}/${range} sources`);
      assertCountsClose(sumCounts(snap.models), snap.totals, `${tz}/${range} models`);
      assertCountsClose(sumCounts(snap.providers), snap.totals, `${tz}/${range} providers`);
      assertCountsClose(sumCounts(snap.projects), snap.totals, `${tz}/${range} projects`);
      assert.equal(
        snap.hours.reduce((a, b) => a + b, 0),
        tokenTotal(snap.totals),
        `${tz}/${range} hours sum`,
      );
      assert.ok(snap.totals.reasoning <= snap.totals.output);
      assert.ok(snap.totals.genOutput <= snap.totals.output);
      assert.ok(snap.allTime.calls >= snap.totals.calls);
      if (snap.speed.p50 !== null && snap.speed.p90 !== null) {
        assert.ok(snap.speed.p50 <= snap.speed.p90 + 1e-9);
      }
      if (snap.paseoShare !== null) {
        assert.ok(snap.paseoShare >= 0 && snap.paseoShare <= 1);
      }
      if (snap.coverage.earliestAt !== null && snap.coverage.latestAt !== null) {
        assert.ok(snap.coverage.earliestAt <= snap.coverage.latestAt);
      }
    }
  }
});

test("T2 UnifiedSpeedLedger incremental bucket index matches brute-force oracle across random mutations", () => {
  const rng = createRng(0x70ce0002);
  const providers = ["codex", "claude", "antigravity", "pi"];
  const now = Date.UTC(2026, 6, 15, 12, 0, 0);

  for (let trial = 0; trial < 25; trial++) {
    const ledger = new UnifiedSpeedLedger(now);
    const oracleCalls = new Map<string, LedgerCall>();

    for (let i = 0; i < 80; i++) {
      const key = `c-${Math.floor(rng() * 50)}`;
      const at = now - Math.floor(rng() * 55 * 60_000);
      const start = rng() < 0.75 ? at - (200 + Math.floor(rng() * 25_000)) : null;
      const call: LedgerCall = {
        key,
        provider: pick(rng, providers),
        source: rng() < 0.5 ? "native-log" : "live-stream",
        agentId: `a-${i % 6}`,
        sessionId: `s-${i % 6}`,
        parentSessionId: null,
        model: "gpt-6.2-sol",
        start,
        at,
        input: 100 + Math.floor(rng() * 500),
        cacheRead: Math.floor(rng() * 1000),
        cacheWrite: Math.floor(rng() * 200),
        output: 50 + Math.floor(rng() * 400),
      };
      ledger.upsertCall(call, now);
      oracleCalls.set(key, call);
    }

    for (const windowMinutes of [30, 60] as const) {
      const queryNow = now + Math.floor(rng() * 25_000);
      const snap = ledger.buildSnapshot(queryNow, windowMinutes, []);

      const bucketCount = windowMinutes * 6;
      const startAt = bucketFloor(queryNow) - (bucketCount - 1) * 10_000;
      const expectedBuckets = new Array<number>(bucketCount).fill(0);
      let expected60s = 0;
      for (const call of oracleCalls.values()) {
        if (call.at > queryNow || call.at < startAt) continue;
        const maxDur = call.source === "live-stream" ? MAX_VALID_TURN_MS : MAX_VALID_CALL_MS;
        const valid = validStart(call.start, call.at, maxDur);
        if (call.source === "live-stream" && valid === null) continue;
        const span = { start: valid ?? call.start, at: call.at, output: call.output };
        spreadIntoBuckets(span, startAt, bucketCount, (idx, share) => {
          expectedBuckets[idx] += share;
        });
        expected60s += portion(span, queryNow - 60_000, queryNow);
      }

      assert.deepStrictEqual(
        snap.buckets.map((b) => b.outputTokens),
        expectedBuckets,
        `bucket mismatch trial=${trial} win=${windowMinutes}`,
      );
      assert.equal(snap.now.throughput60s, Number((expected60s / 60).toFixed(1)));
    }
  }
});

test("T3 redactSecrets removes injected credentials and parseSuggestions safely handles nested strings", () => {
  const rng = createRng(0x70ce0003);
  const hex = (len: number) =>
    Array.from({ length: len }, () => "0123456789abcdef"[Math.floor(rng() * 16)]).join("");

  for (let i = 0; i < 100; i++) {
    const bearer = `tok_${hex(20)}`;
    const openai = `sk-${hex(24)}`;
    const ghp = `ghp_${hex(20)}`;
    const pass = `pw${hex(12)}`;
    const pemBody = `MIIE${hex(32)}`;
    const pemBegin = "-----BEGIN " + "RSA PRIVATE KEY-----";
    const pemEnd = "-----END " + "RSA PRIVATE KEY-----";
    const raw = [
      `Authorization: Bearer ${bearer}`,
      `OPENAI_API_KEY=${openai}`,
      `token=${ghp}`,
      `https://admin:${pass}@internal.example/api`,
      `密码: ${pass}`,
      `${pemBegin}\n${pemBody}\n${pemEnd}`,
    ].join("\n");

    const redacted = redactSecrets(raw);
    for (const secret of [bearer, openai, ghp, pass, pemBody]) {
      assert.equal(redacted.includes(secret), false, `leaked secret ${secret}`);
    }

    const label = `Fix {x} "q" #${i % 9}`;
    const promptText = `Inspect {"nested": "value ${i}"} and verify`;
    const wrapped = `Here is the answer:\n\`\`\`json\n${JSON.stringify({
      suggestions: [{ label, prompt: promptText }],
    })}\n\`\`\`\nTrailing {noise}`;
    const parsed = parseSuggestions(wrapped, 3);
    assert.equal(parsed.length, 1);
    assert.equal(parsed[0]!.label, label);
    assert.equal(parsed[0]!.prompt, promptText);
  }
});

test("T4 adversarial counterexamples remain permanently blocked across buckets, ledger, and store hydrate", () => {
  const edgeSpans = [
    { start: Number.NaN, at: 10_000, output: 100 },
    { start: 1000, at: Number.NaN, output: 100 },
    { start: 1000, at: 10_000, output: Number.NaN },
    { start: 1000, at: 10_000, output: Number.POSITIVE_INFINITY },
  ];
  for (const span of edgeSpans) {
    const p1 = portion(span, 0, 5_000);
    const p2 = portion(span, 5_000, 10_000);
    const pAll = portion(span, 0, 10_000);
    assert.equal(Number.isFinite(p1), true);
    assert.equal(Number.isFinite(p2), true);
    assert.equal(Number.isFinite(pAll), true);
    assert.equal(p1 + p2, pAll);
    spreadIntoBuckets(span, 0, 4, (_idx, share) => {
      assert.equal(Number.isFinite(share), true);
    });
  }

  const now = Date.UTC(2026, 6, 15, 12, 0, 0);
  const ledger = new UnifiedSpeedLedger(now);
  ledger.upsertCall({
    key: "prov-change",
    provider: "codex",
    source: "native-log",
    agentId: "a1",
    sessionId: "s1",
    parentSessionId: null,
    model: "m",
    start: now - 3_000,
    at: now - 1_000,
    input: 100,
    cacheRead: 0,
    cacheWrite: 0,
    output: 200,
  }, now);
  ledger.upsertCall({
    key: "prov-change",
    provider: "claude",
    source: "native-log",
    agentId: "a1",
    sessionId: "s1",
    parentSessionId: null,
    model: "m",
    start: now - 3_000,
    at: now - 1_000,
    input: 100,
    cacheRead: 0,
    cacheWrite: 0,
    output: 200,
  }, now);
  const snap = ledger.buildSnapshot(now, 30, []);
  assert.equal(snap.providers.some((p) => p.provider === "claude"), true);
  assert.equal(snap.providers.some((p) => p.provider === "codex"), false);

  const baseEnvelope = new TokenStatsStore().serializeEnvelope();
  const basePacked = JSON.parse(brotliDecompressSync(Buffer.from(baseEnvelope.data, "base64")).toString("utf8"));
  const repack = (packed: unknown) => ({
    version: 2,
    encoding: "br+base64",
    data: brotliCompressSync(JSON.stringify(packed)).toString("base64"),
  });

  const badReasoning = structuredClone(basePacked);
  badReasoning.dimensions.push({
    source: "codex",
    sessionId: "s1",
    parentSessionId: null,
    model: "m",
    project: "p",
    subagent: false,
  });
  badReasoning.calls.push(["bad-r", now, 0, 1, 10, 0, 0, 50, 999, 1_000, 50]);
  assert.equal(new TokenStatsStore().hydrate(repack(badReasoning), now), false);

  const badOrder = structuredClone(basePacked);
  const hr = Math.floor((now - 3 * 86_400_000) / 3_600_000) * 3_600_000;
  badOrder.dimensions.push({
    source: "codex",
    sessionId: "s1",
    parentSessionId: null,
    model: "m",
    project: "p",
    subagent: false,
  });
  const badSummary = [1, 10, 0, 0, 50, 0, 0, 0, 50_000, 10_000, 50, 10_000, null, []];
  badOrder.hourlyRollups.push([0, hr, badSummary, [badSummary]]);
  assert.equal(new TokenStatsStore().hydrate(repack(badOrder), now), false);
});
