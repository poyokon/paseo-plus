import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";
import type { ParsedTokenCall } from "../../shared/token-stats";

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
const { FingerprintEngine } = await import("./engine");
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

test("F1 parseModelDescriptor and compareDeclaredAndObserved are deterministic and reflexive", () => {
  const rng = createRng(0xf1990001);
  const providers = ["codex", "claude", "antigravity", "pi", "opencode"];
  const prefixes = ["", "codex/", "openrouter/anthropic/", "local-vllm/"];
  const bases = ["gpt-6.2-sol", "claude-sonnet-4-5", "gemini-4-neon", "qwen4-35b-a3b", "o3-mini"];
  const suffixes = ["", "-low", "-medium", "-high"];

  for (let i = 0; i < 300; i++) {
    const provider = pick(rng, providers);
    const raw = `${pick(rng, prefixes)}${pick(rng, bases)}${pick(rng, suffixes)}`;
    const parsedA = parseModelDescriptor(raw);
    const parsedB = parseModelDescriptor(raw);
    assert.deepStrictEqual(parsedA, parsedB);
    assert.ok(parsedA && parsedA.baseModel.length > 0);

    const selfCmp = compareDeclaredAndObserved({
      provider,
      declaredModel: raw,
      observedModel: raw,
    });
    assert.equal(selfCmp.comparable, true);
    assert.equal(selfCmp.match, true, `self-comparison must match for ${provider}:${raw}`);

    const upperCmp = compareDeclaredAndObserved({
      provider,
      declaredModel: raw,
      observedModel: raw.toUpperCase(),
    });
    assert.equal(upperCmp.match, true, `case-insensitive comparison must match for ${raw}`);
  }

  for (const raw of ["minimal", "low", "medium", "high", "xhigh", "unknown", null, undefined]) {
    const tier = normalizeEffortTier(raw);
    assert.ok(
      tier === "low" || tier === "medium" || tier === "high" || tier === "unknown",
      `unexpected effort tier ${tier}`,
    );
  }
});

test("F2 FingerprintEngine maintains monotonic turn counts, valid status, and lossless baseline persistence", () => {
  const rng = createRng(0xf1990002);
  const baseNow = Date.UTC(2026, 6, 15, 12, 0, 0);
  const models = ["gpt-6.2-sol", "claude-sonnet-4-5", "gemini-4-neon-high"];
  const providers = ["codex", "claude", "antigravity"] as const;
  const sources = { codex: "codex", claude: "claude", antigravity: "antigravity" } as const;
  const validStatuses = new Set(["consistent", "switched", "mismatch", "insufficient"]);

  const engine = new FingerprintEngine();
  const prevTurnCount = new Map<string, number>();

  for (let step = 0; step < 120; step++) {
    const agentIdx = step % 6;
    const agentId = `agent-${agentIdx}`;
    const sessionId = `sess-${agentIdx}`;
    const provider = providers[agentIdx % providers.length]!;
    const now = baseNow + step * 5_000;
    const declaredModel = pick(rng, models);

    engine.ingestAgentSnapshot({
      agentId,
      workspaceId: `ws-${agentIdx}`,
      provider,
      sessionId,
      title: `Session ${agentIdx}`,
      model: declaredModel,
      runtimeModel: declaredModel,
      thinkingOptionId: pick(rng, ["low", "medium", "high"]),
      at: now,
    });

    if (step % 3 === 0) {
      const turnId = `turn-${step}`;
      engine.recordTurnStart({
        agentId,
        workspaceId: `ws-${agentIdx}`,
        provider,
        title: `Session ${agentIdx}`,
        turnId,
        at: now + 50,
      });

      const observedModel = rng() < 0.8 ? declaredModel : pick(rng, models);
      const call: ParsedTokenCall = {
        key: `fp-call-${step}`,
        source: sources[provider],
        sessionId,
        parentSessionId: null,
        model: observedModel,
        effort: pick(rng, ["low", "medium", "high"]),
        cwd: "/repo/app",
        start: now + 100,
        at: now + 2_500 + Math.floor(rng() * 2_000),
        input: 500,
        cacheWrite: 0,
        cacheRead: 1_000,
        output: 200 + Math.floor(rng() * 400),
        reasoning: 20,
      };
      engine.ingestRawLogCalls([call], now + 4_500);
      engine.recordTurnFinished({ agentId, turnId, at: now + 4_600 });
    }

    const summary = engine.getSummary(agentId);
    assert.ok(summary);
    assert.ok(validStatuses.has(summary.status), `invalid status ${summary.status}`);
    const prior = prevTurnCount.get(agentId) ?? 0;
    assert.ok(summary.turnCount >= prior, `turnCount regressed on ${agentId}`);
    prevTurnCount.set(agentId, summary.turnCount);

    const detail = engine.getDetail(agentId, now + 4_600);
    assert.ok(detail);
    assert.equal(detail.agentId, agentId);
  }

  const exportedAt = baseNow + 125 * 5_000;
  const exported = engine.exportBaseline(exportedAt);
  const restored = new FingerprintEngine();
  restored.hydrateFromDisk(exported, exportedAt);

  const bucketsA = engine.listBaselineBuckets(exportedAt);
  const bucketsB = restored.listBaselineBuckets(exportedAt);
  assert.deepStrictEqual(bucketsB, bucketsA);
});
