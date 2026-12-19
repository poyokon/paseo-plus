import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { describe, test } from "node:test";
import type { PaseoAgentProfile, PaseoApi } from "./profiles";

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

const { FACTORY_PROVIDER_ID } = await import("../../shared/factory");
const {
  buildSlotAgentConfig,
  isDualModelCrossReview,
  readProfiles,
  resolveSlotBindings,
  resolveSlotProfile,
  toProfileInfo,
} = await import("./profiles");
loader.deregister();

function makeProfile(overrides: Partial<PaseoAgentProfile> & { id: string; name: string }): PaseoAgentProfile {
  return {
    provider: "codex",
    model: "gpt-5.4",
    modeId: "default",
    thinkingOptionId: "medium",
    notes: null as unknown as undefined,
    ...overrides,
  };
}

function mockPaseo(
  agentProfiles: PaseoAgentProfile[] | undefined,
  providers?: Record<string, { enabled?: boolean }>,
): PaseoApi {
  return {
    config: {
      get: async () => ({
        config: {
          agentProfiles,
          providers,
        },
      }),
    },
  } as unknown as PaseoApi;
}

describe("readProfiles & toProfileInfo", () => {
  test("filters invalid, factory-provider, missing-model, and disabled-provider profiles", async () => {
    const validCodex = makeProfile({
      id: "codex-dev",
      name: "主程开发",
      provider: "codex",
      model: "gpt-5.4",
      options: { plan_mode: true },
      systemPrompt: "secret-prompt",
    });
    const validClaude = makeProfile({
      id: "claude-arch",
      name: "系统架构师",
      provider: "claude",
      model: "claude-sonnet-4-6",
      notes: "Architecture focus",
    });
    const factorySelf = makeProfile({
      id: "self",
      name: "Factory",
      provider: FACTORY_PROVIDER_ID,
      model: "internal",
    });
    const blankModel = makeProfile({
      id: "no-model",
      name: "Incomplete",
      provider: "codex",
      model: "   ",
    });
    const disabledProvider = makeProfile({
      id: "disabled-gemini",
      name: "Gemini Reviewer",
      provider: "gemini",
      model: "gemini-2.5-pro",
    });
    const missingId = makeProfile({
      id: "",
      name: "No ID",
      provider: "codex",
      model: "gpt-5.4",
    });

    const paseo = mockPaseo(
      [validCodex, validClaude, factorySelf, blankModel, disabledProvider, missingId],
      {
        codex: { enabled: true },
        gemini: { enabled: false },
      },
    );

    const profiles = await readProfiles(paseo);
    assert.deepEqual(
      profiles.map((p) => p.id),
      ["codex-dev", "claude-arch"],
    );

    const info = toProfileInfo(validCodex);
    assert.deepEqual(info, {
      id: "codex-dev",
      name: "主程开发",
      provider: "codex",
      model: "gpt-5.4",
      modeId: "default",
      thinkingOptionId: "medium",
      notes: null,
    });
    assert.equal(JSON.stringify(info).includes("secret-prompt"), false);
  });
});

describe("resolveSlotBindings & dual-model cross-review", () => {
  test("matches Chinese and English role keywords and prefers dual-model reviewer", () => {
    const profiles = [
      toProfileInfo(makeProfile({ id: "arch", name: "架构规划师", provider: "claude", model: "claude-opus-4-6" })),
      toProfileInfo(makeProfile({ id: "dev", name: "主程开发", provider: "codex", model: "gpt-5.4" })),
      toProfileInfo(makeProfile({ id: "rev-same", name: "代码评审 Codex", provider: "codex", model: "gpt-5.4" })),
      toProfileInfo(makeProfile({ id: "rev-diff", name: "独立评审 QA", provider: "claude", model: "claude-sonnet-4-6" })),
    ];

    const bindings = resolveSlotBindings(profiles);
    assert.deepEqual(bindings, {
      planner: "arch",
      builder: "dev",
      reviewer: "rev-diff",
    });
    assert.equal(isDualModelCrossReview(profiles, bindings), true);
  });

  test("does not use a supervisor as reviewer even when it has a different model", () => {
    const profiles = [
      toProfileInfo(makeProfile({ id: "lead", name: "Lead Engineer", provider: "codex", model: "gpt-5.4" })),
      toProfileInfo(makeProfile({ id: "planner", name: "Supervisor Planner", provider: "claude", model: "claude-sonnet-4-6" })),
    ];

    const bindings = resolveSlotBindings(profiles);
    assert.deepEqual(bindings, {
      planner: "planner",
      builder: "lead",
      reviewer: null,
    });
    assert.equal(isDualModelCrossReview(profiles, bindings), false);
    assert.equal(resolveSlotBindings(profiles, { reviewer: "planner" }).reviewer, null);
    assert.equal(resolveSlotBindings(profiles, { reviewer: "lead" }).reviewer, null);
  });

  test("allows an explicitly assigned distinct reviewer when all profiles share the same model", () => {
    const profiles = [
      toProfileInfo(makeProfile({ id: "p1", name: "Engineer A", provider: "codex", model: "gpt-5.4" })),
      toProfileInfo(makeProfile({ id: "p2", name: "Engineer B", provider: "codex", model: "gpt-5.4" })),
    ];

    assert.equal(resolveSlotBindings(profiles).reviewer, null);
    const bindings = resolveSlotBindings(profiles, { reviewer: "p2" });
    assert.deepEqual(bindings, {
      planner: "p1",
      builder: "p1",
      reviewer: "p2",
    });
    assert.equal(isDualModelCrossReview(profiles, bindings), false);
  });

  test("adapts auto reviewer when builder is explicitly overridden", () => {
    const profiles = [
      toProfileInfo(makeProfile({ id: "claude-dev", name: "Claude Developer", provider: "claude", model: "claude-sonnet-4-6" })),
      toProfileInfo(makeProfile({ id: "codex-rev", name: "Codex Reviewer", provider: "codex", model: "gpt-5.4" })),
      toProfileInfo(makeProfile({ id: "claude-rev", name: "Claude Reviewer", provider: "claude", model: "claude-sonnet-4-6" })),
    ];

    const bindings = resolveSlotBindings(profiles, { builder: "codex-rev" });
    assert.equal(bindings.builder, "codex-rev");
    assert.equal(bindings.reviewer, "claude-rev");
    assert.equal(isDualModelCrossReview(profiles, bindings), true);
  });

  test("respects explicit overrides, treats null as auto, and returns null for deleted explicit overrides", () => {
    const profiles = [
      toProfileInfo(makeProfile({ id: "arch", name: "Architect", provider: "claude", model: "claude-sonnet-4-6" })),
      toProfileInfo(makeProfile({ id: "dev", name: "Developer", provider: "codex", model: "gpt-5.4" })),
      toProfileInfo(makeProfile({ id: "qa", name: "QA Tester", provider: "gemini", model: "gemini-2.5-pro" })),
    ];

    const bindings = resolveSlotBindings(profiles, {
      planner: null,
      builder: "deleted-id",
      reviewer: "arch",
    });
    assert.deepEqual(bindings, {
      planner: "arch",
      builder: null,
      reviewer: "arch",
    });
    assert.equal(isDualModelCrossReview(profiles, bindings), false);
  });

  test("gracefully handles single-profile and empty-profile rosters", () => {
    const solo = [
      toProfileInfo(makeProfile({ id: "solo", name: "Generalist", provider: "codex", model: "gpt-5.4" })),
    ];
    assert.deepEqual(resolveSlotBindings(solo), {
      planner: "solo",
      builder: "solo",
      reviewer: null,
    });
    assert.equal(isDualModelCrossReview(solo, resolveSlotBindings(solo)), false);

    assert.deepEqual(resolveSlotBindings([]), {
      planner: null,
      builder: null,
      reviewer: null,
    });
  });

  test("resolveSlotProfile returns full PaseoAgentProfile or null", () => {
    const rawProfiles = [
      makeProfile({ id: "arch", name: "Architect", provider: "claude", model: "claude-opus-4-6" }),
      makeProfile({ id: "dev", name: "Developer", provider: "codex", model: "gpt-5.4" }),
    ];
    const bindings = resolveSlotBindings(rawProfiles.map(toProfileInfo));
    assert.equal(resolveSlotProfile(rawProfiles, bindings, "planner")?.id, "arch");
    assert.equal(resolveSlotProfile(rawProfiles, bindings, "builder")?.id, "dev");
    assert.equal(resolveSlotProfile(rawProfiles, { planner: "missing", builder: null, reviewer: null }, "planner"), null);
  });
});

describe("buildSlotAgentConfig provider-safe options & modeId handling", () => {
  test("keeps read-only plan mode and Codex options", () => {
    const originalOptions = { plan_mode: true, fast: true };
    const profile = makeProfile({
      id: "arch",
      name: "Codex Architect",
      provider: "codex",
      model: "gpt-5.4",
      modeId: "plan",
      thinkingOptionId: "high",
      options: originalOptions,
      systemPrompt: "Think carefully.",
    });

    const config = buildSlotAgentConfig(profile, "planner");
    assert.deepEqual(config, {
      provider: "codex/gpt-5.4",
      modeId: "plan",
      thinkingOptionId: "high",
      options: { fast: true, plan_mode: true },
      systemPrompt: "Think carefully.",
    });
    assert.equal(originalOptions.plan_mode, true);
  });

  test("preserves plan_mode for codex when falling back to profile.featureValues", () => {
    const profile = makeProfile({
      id: "planner-fallback",
      name: "Planner",
      provider: "codex",
      model: "gpt-5.4",
      options: undefined,
      featureValues: { plan_mode: true, sandbox: "workspace-write" },
      modeId: undefined,
      thinkingOptionId: undefined,
    });

    const config = buildSlotAgentConfig(profile, "builder");
    assert.deepEqual(config, {
      provider: "codex/gpt-5.4",
      options: { sandbox: "workspace-write", plan_mode: true },
    });
  });

  test("omits options for codex when no options are configured and does not inject absent plan_mode", () => {
    const bareCodex = makeProfile({
      id: "codex-bare",
      name: "Codex Dev",
      provider: "codex",
      model: "gpt-5.4",
      options: undefined,
      featureValues: undefined,
      modeId: undefined,
      thinkingOptionId: undefined,
    });
    const bareConfig = buildSlotAgentConfig(bareCodex, "builder");
    assert.deepEqual(bareConfig, { provider: "codex/gpt-5.4" });
    assert.equal("options" in bareConfig, false);

    const fastOnlyCodex = makeProfile({
      id: "codex-fast",
      name: "Codex Fast",
      provider: "codex",
      model: "gpt-5.4",
      options: { fast: true },
      modeId: undefined,
      thinkingOptionId: undefined,
    });
    assert.deepEqual(buildSlotAgentConfig(fastOnlyCodex, "builder"), {
      provider: "codex/gpt-5.4",
      options: { fast: true },
    });
  });

  test("never injects plan_mode for antigravity, claude, or pi, strips stray plan_mode, and preserves modeId='plan'", () => {
    const antigravity = makeProfile({
      id: "ag-planner",
      name: "主管",
      provider: "antigravity",
      model: "gemini-4-neon",
      modeId: "plan",
      options: undefined,
      featureValues: undefined,
      thinkingOptionId: undefined,
    });
    const agConfig = buildSlotAgentConfig(antigravity, "planner");
    assert.deepEqual(agConfig, {
      provider: "antigravity/gemini-4-neon",
      modeId: "plan",
    });
    assert.equal("options" in agConfig, false);

    const antigravityWithStrayPlanMode = makeProfile({
      id: "ag-stray",
      name: "Antigravity Stray",
      provider: "antigravity",
      model: "gemini-4-neon",
      modeId: "Plan",
      options: { plan_mode: true },
      thinkingOptionId: undefined,
    });
    const agStrayConfig = buildSlotAgentConfig(antigravityWithStrayPlanMode, "planner");
    assert.deepEqual(agStrayConfig, {
      provider: "antigravity/gemini-4-neon",
      modeId: "plan",
    });
    assert.equal("options" in agStrayConfig, false);

    const claude = makeProfile({
      id: "claude-rev",
      name: "Reviewer",
      provider: "claude",
      model: "claude-sonnet-4-6",
      options: { plan_mode: true, verbose: "summary" },
      featureValues: undefined,
      modeId: "default",
      thinkingOptionId: undefined,
    });
    assert.deepEqual(buildSlotAgentConfig(claude, "reviewer"), {
      provider: "claude/claude-sonnet-4-6",
      modeId: "default",
      options: { verbose: "summary" },
    });

    const pi = makeProfile({
      id: "pi-dev",
      name: "Pi Dev",
      provider: "pi",
      model: "pi-1",
      options: {},
      modeId: undefined,
      thinkingOptionId: undefined,
    });
    const piConfig = buildSlotAgentConfig(pi, "builder");
    assert.deepEqual(piConfig, { provider: "pi/pi-1" });
    assert.equal("options" in piConfig, false);
  });

  test("throws a clear error when profile model is missing or blank", () => {
    const broken = makeProfile({
      id: "broken",
      name: "No Model",
      provider: "codex",
      model: "  ",
    });

    assert.throws(() => buildSlotAgentConfig(broken, "planner"), /缺少模型/);
  });
});

test("automatic bindings exclude Pi and 黑客 while explicit bindings still resolve", () => {
  for (const profile of [
    makeProfile({ id: "pi", name: "开发", provider: "pi" }),
    makeProfile({ id: "special", name: "黑客" }),
  ]) {
    const only = [toProfileInfo(profile)];
    assert.deepEqual(resolveSlotBindings(only), { planner: null, builder: null, reviewer: null });
    assert.deepEqual(resolveSlotBindings(only, { builder: profile.id }),
      { planner: null, builder: profile.id, reviewer: null });
  }
});
