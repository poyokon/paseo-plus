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

const { FACTORY_V2_PROVIDER_ID } = await import("../../shared/factory-v2");
const {
  buildSlotAgentConfig,
  isDualModelCrossReview,
  readV2Profiles,
  resolveSlotBindings,
  resolveSlotProfile,
  toV2ProfileInfo,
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

describe("readV2Profiles & toV2ProfileInfo", () => {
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
      provider: FACTORY_V2_PROVIDER_ID,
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

    const profiles = await readV2Profiles(paseo);
    assert.deepEqual(
      profiles.map((p) => p.id),
      ["codex-dev", "claude-arch"],
    );

    const info = toV2ProfileInfo(validCodex);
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
      toV2ProfileInfo(makeProfile({ id: "arch", name: "架构规划师", provider: "claude", model: "claude-opus-4-6" })),
      toV2ProfileInfo(makeProfile({ id: "dev", name: "主程开发", provider: "codex", model: "gpt-5.4" })),
      toV2ProfileInfo(makeProfile({ id: "rev-same", name: "代码评审 Codex", provider: "codex", model: "gpt-5.4" })),
      toV2ProfileInfo(makeProfile({ id: "rev-diff", name: "独立评审 QA", provider: "claude", model: "claude-sonnet-4-6" })),
    ];

    const bindings = resolveSlotBindings(profiles);
    assert.deepEqual(bindings, {
      planner: "arch",
      builder: "dev",
      reviewer: "rev-diff",
    });
    assert.equal(isDualModelCrossReview(profiles, bindings), true);
  });

  test("falls back to a distinct model for reviewer even when no profile matches reviewer keywords", () => {
    const profiles = [
      toV2ProfileInfo(makeProfile({ id: "lead", name: "Lead Engineer", provider: "codex", model: "gpt-5.4" })),
      toV2ProfileInfo(makeProfile({ id: "planner", name: "Supervisor Planner", provider: "claude", model: "claude-sonnet-4-6" })),
    ];

    const bindings = resolveSlotBindings(profiles);
    assert.deepEqual(bindings, {
      planner: "planner",
      builder: "lead",
      reviewer: "planner",
    });
    assert.equal(isDualModelCrossReview(profiles, bindings), true);
  });

  test("prefers distinct profile id for reviewer when all profiles share the same model", () => {
    const profiles = [
      toV2ProfileInfo(makeProfile({ id: "p1", name: "Engineer A", provider: "codex", model: "gpt-5.4" })),
      toV2ProfileInfo(makeProfile({ id: "p2", name: "Engineer B", provider: "codex", model: "gpt-5.4" })),
    ];

    const bindings = resolveSlotBindings(profiles);
    assert.deepEqual(bindings, {
      planner: "p1",
      builder: "p1",
      reviewer: "p2",
    });
    assert.equal(isDualModelCrossReview(profiles, bindings), false);
  });

  test("adapts auto reviewer when builder is explicitly overridden", () => {
    const profiles = [
      toV2ProfileInfo(makeProfile({ id: "claude-dev", name: "Claude Developer", provider: "claude", model: "claude-sonnet-4-6" })),
      toV2ProfileInfo(makeProfile({ id: "codex-rev", name: "Codex Reviewer", provider: "codex", model: "gpt-5.4" })),
      toV2ProfileInfo(makeProfile({ id: "claude-rev", name: "Claude Reviewer", provider: "claude", model: "claude-sonnet-4-6" })),
    ];

    const bindings = resolveSlotBindings(profiles, { builder: "codex-rev" });
    assert.equal(bindings.builder, "codex-rev");
    assert.equal(bindings.reviewer, "claude-rev");
    assert.equal(isDualModelCrossReview(profiles, bindings), true);
  });

  test("respects explicit overrides, treats null as auto, and returns null for deleted explicit overrides", () => {
    const profiles = [
      toV2ProfileInfo(makeProfile({ id: "arch", name: "Architect", provider: "claude", model: "claude-sonnet-4-6" })),
      toV2ProfileInfo(makeProfile({ id: "dev", name: "Developer", provider: "codex", model: "gpt-5.4" })),
      toV2ProfileInfo(makeProfile({ id: "qa", name: "QA Tester", provider: "gemini", model: "gemini-2.5-pro" })),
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
      toV2ProfileInfo(makeProfile({ id: "solo", name: "Generalist", provider: "codex", model: "gpt-5.4" })),
    ];
    assert.deepEqual(resolveSlotBindings(solo), {
      planner: "solo",
      builder: "solo",
      reviewer: "solo",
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
    const bindings = resolveSlotBindings(rawProfiles.map(toV2ProfileInfo));
    assert.equal(resolveSlotProfile(rawProfiles, bindings, "planner")?.id, "arch");
    assert.equal(resolveSlotProfile(rawProfiles, bindings, "builder")?.id, "dev");
    assert.equal(resolveSlotProfile(rawProfiles, { planner: "missing", builder: null, reviewer: null }, "planner"), null);
  });
});

describe("buildSlotAgentConfig provider-safe options & modeId handling", () => {
  test("forces options.plan_mode = false for codex when plan_mode is present and overrides modeId='plan' to 'auto'", () => {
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
      modeId: "auto",
      thinkingOptionId: "high",
      options: { fast: true, plan_mode: false },
      systemPrompt: "Think carefully.",
    });
    assert.equal(originalOptions.plan_mode, true);
  });

  test("forces options.plan_mode = false for codex when falling back to legacy profile.featureValues", () => {
    const profile = makeProfile({
      id: "planner-legacy",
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
      options: { sandbox: "workspace-write", plan_mode: false },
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

  test("never injects plan_mode for antigravity, claude, or pi, strips stray plan_mode, and maps modeId='plan' to 'auto'", () => {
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
      modeId: "auto",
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
      modeId: "auto",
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
