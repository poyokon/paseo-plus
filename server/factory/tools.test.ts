import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { describe, test } from "node:test";
import type {
  AgentToolContext,
  AgentToolDefinition,
  PluginHookContext,
  PluginSessionOpenRequest,
} from "@getpaseo/plugin/server";
import { z } from "zod";
import type {
  FactoryRunChecksInput,
  FactoryRunChecksResult,
  FactorySubmitBuildInput,
  FactorySubmitPlanInput,
  FactorySubmitReviewInput,
  FactoryToolHandlers,
} from "./tools";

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

const { FACTORY_RUN_LABEL, FACTORY_SLOT_LABEL } = await import("../../shared/factory");
const {
  createFactoryOpenHook,
  createFactoryTools,
  FACTORY_AUTOPILOT_PROMPT_MARKER,
  FACTORY_AUTOPILOT_SYSTEM_PROMPT,
  FACTORY_LIMITS,
  FACTORY_SLOT_PROMPT_MARKERS,
  FACTORY_SLOT_SYSTEM_PROMPTS,
  FACTORY_SLOT_TOOL_NAMES,
  FACTORY_TOOL_NAMES,
  validateBuildSubmission,
  validatePlanConciseness,
  validateReviewSubmission,
} = await import("./tools");
loader.deregister();

function makeToolContext(agentId = "agent-1"): AgentToolContext {
  return {
    agent: {
      id: agentId,
      workspaceId: "ws-1",
      parentAgentId: null,
      provider: "codex",
      cwd: "/tmp/worktree-1",
      title: "Worker",
      background: true,
      metadata: {},
    },
    paseo: {} as AgentToolContext["paseo"],
    signal: new AbortController().signal,
  };
}

function makeHookContext(): PluginHookContext {
  return {
    paseo: {} as PluginHookContext["paseo"],
    signal: new AbortController().signal,
  };
}

function makeOpenRequest(overrides: Partial<PluginSessionOpenRequest> = {}): PluginSessionOpenRequest {
  return {
    agentId: "agent-1",
    workspaceId: "ws-1",
    provider: "codex",
    cwd: "/tmp/worktree-1",
    reason: "create",
    purpose: "interactive",
    title: "Factory Worker",
    background: true,
    labels: {},
    metadata: {},
    tools: [],
    env: {},
    mcpServers: {},
    ...overrides,
  };
}

function makeRecordingHandlers() {
  const planCalls: Array<{ agentId: string; input: FactorySubmitPlanInput }> = [];
  const checkCalls: Array<{ agentId: string; input: FactoryRunChecksInput }> = [];
  const buildCalls: Array<{ agentId: string; input: FactorySubmitBuildInput }> = [];
  const reviewCalls: Array<{ agentId: string; input: FactorySubmitReviewInput }> = [];

  let nextCheckResult: FactoryRunChecksResult = {
    exitCode: 0,
    command: "npm test",
    passed: 12,
    failed: 0,
    skipped: 0,
    durationMs: 420,
    summary: "12 passed",
    logUrl: "http://127.0.0.1:43123/logs/run-1.txt",
    source: "local-host",
    previewUrl: "http://127.0.0.1:5173",
    previewStatus: "ready",
    previewNote: null,
  };

  const handlers: FactoryToolHandlers = {
    onSubmitPlan: async (agentId, input) => {
      planCalls.push({ agentId, input });
    },
    onRunChecks: async (agentId, input) => {
      checkCalls.push({ agentId, input });
      return nextCheckResult;
    },
    onSubmitBuild: async (agentId, input) => {
      buildCalls.push({ agentId, input });
      return { ok: true, message: "build accepted" };
    },
    onSubmitReview: async (agentId, input) => {
      reviewCalls.push({ agentId, input });
      return "review accepted";
    },
  };

  return {
    handlers,
    planCalls,
    checkCalls,
    buildCalls,
    reviewCalls,
    setNextCheckResult(result: FactoryRunChecksResult) {
      nextCheckResult = result;
    },
  };
}

function assertNoArraySchemaTypes(node: unknown, path = "$"): void {
  if (!node || typeof node !== "object") {
    return;
  }
  if (Array.isArray(node)) {
    node.forEach((item, index) => assertNoArraySchemaTypes(item, `${path}[${index}]`));
    return;
  }
  for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
    if (key === "type") {
      assert.equal(typeof value, "string", `${path}.type must be a string, not union array`);
    }
    assertNoArraySchemaTypes(value, `${path}.${key}`);
  }
}

describe("createFactoryTools definitions & JSON schema export", () => {
  test("creates 4 valid agent tools with slot mappings and cross-provider MCP JSON Schema compatibility", () => {
    const { handlers } = makeRecordingHandlers();
    const tools = createFactoryTools(handlers);

    assert.deepEqual(
      tools.all.map((tool) => tool.name),
      [
        FACTORY_TOOL_NAMES.submitPlan,
        FACTORY_TOOL_NAMES.runChecks,
        FACTORY_TOOL_NAMES.submitBuild,
        FACTORY_TOOL_NAMES.submitReview,
      ],
    );
    assert.deepEqual(
      tools.forSlot("planner").map((tool) => tool.name),
      [...FACTORY_SLOT_TOOL_NAMES.planner],
    );
    assert.deepEqual(
      tools.forSlot("builder").map((tool) => tool.name),
      [...FACTORY_SLOT_TOOL_NAMES.builder],
    );
    assert.deepEqual(
      tools.forSlot("reviewer").map((tool) => tool.name),
      [...FACTORY_SLOT_TOOL_NAMES.reviewer],
    );

    for (const tool of tools.all) {
      const jsonSchema = z.toJSONSchema(tool.input);
      assert.equal(jsonSchema.type, "object");
      assert.ok(jsonSchema.properties);
      assertNoArraySchemaTypes(jsonSchema, tool.name);
    }

    const planSchema = z.toJSONSchema(tools.submitPlan.input) as {
      required?: string[];
      properties?: Record<string, { items?: { required?: string[]; properties?: Record<string, unknown> } }>;
    };
    assert.deepEqual(planSchema.required, ["summary", "steps", "acceptance"]);
    assert.ok(planSchema.properties?.executionKind);
    assert.ok(planSchema.properties?.impact);
    assert.ok(planSchema.properties?.riskLevel);
    assert.deepEqual(planSchema.properties?.questions?.items?.required, ["id", "prompt"]);
    assert.ok(planSchema.properties?.questions?.items?.properties?.recommended);
    assert.ok(planSchema.properties?.questions?.items?.properties?.tradeoff);

    const buildSchema = z.toJSONSchema(tools.submitBuild.input);
    assert.deepEqual(buildSchema.required, ["summary"]);
    const reviewSchema = z.toJSONSchema(tools.submitReview.input);
    assert.deepEqual(reviewSchema.required, ["verdict", "summary"]);
    const checksSchema = z.toJSONSchema(tools.runChecks.input);
    assert.equal(checksSchema.required, undefined);
  });

  test("slot system prompts encode read-only investigation, executionKind, tradeoff/recommended distinction, and silence-by-default rules", () => {
    assert.match(FACTORY_SLOT_SYSTEM_PROMPTS.planner, /read-only/i);
    assert.match(FACTORY_SLOT_SYSTEM_PROMPTS.planner, /ops-local/);
    assert.match(FACTORY_SLOT_SYSTEM_PROMPTS.planner, /git-code/);
    assert.match(FACTORY_SLOT_SYSTEM_PROMPTS.planner, /tradeoff/);
    assert.match(FACTORY_SLOT_SYSTEM_PROMPTS.planner, /recommended/);
    assert.match(FACTORY_SLOT_SYSTEM_PROMPTS.planner, /Never fabricate user facts/i);
    assert.match(FACTORY_SLOT_SYSTEM_PROMPTS.planner, /prefer 0/i);
    assert.match(FACTORY_SLOT_SYSTEM_PROMPTS.builder, /max 60 chars/);
    assert.match(FACTORY_SLOT_SYSTEM_PROMPTS.reviewer, /prefer 0/);
    assert.match(FACTORY_SLOT_SYSTEM_PROMPTS.reviewer, /max 3/);

    for (const prompt of [FACTORY_AUTOPILOT_SYSTEM_PROMPT, ...Object.values(FACTORY_SLOT_SYSTEM_PROMPTS)]) {
      assert.doesNotMatch(prompt, /\bgenui\b|```ui/i);
      assert.doesNotMatch(prompt, /\b(?:Callout|KeyValue|Findings)\b|Changes\(\)/);
    }
  });
});

describe("factory_submit_plan", () => {
  test("validates schema bounds, supports executionKind/impact/riskLevel/recommended/tradeoff, and invokes onSubmitPlan", async () => {
    const { handlers, planCalls } = makeRecordingHandlers();
    const tools = createFactoryTools(handlers);

    const parsed = tools.submitPlan.input.parse({
      summary: "  Implement factory tool layer with on-demand worktree support  ",
      executionKind: "git-code",
      impact: "  仅改插件服务端工具层  ",
      riskLevel: "low",
      steps: ["  Create profiles.ts  ", "Create tools.ts", "Wire tests", "Verify check"],
      acceptance: ["plan_mode safe per provider", "Review invariants enforced", "MCP schema clean", "Tests pass"],
      commands: ["npm test"],
      affectedAreas: ["server/factory"],
      questions: [
        {
          id: "q1",
          prompt: "Keep branch after local merge?",
          options: ["Yes, keep branch", "No, clean up branch"],
          recommended: " Yes, keep branch ",
          tradeoff: "  Keeping branch preserves easy rollback  ",
        },
        {
          id: "q2",
          prompt: "Which target staging environment should be used?",
          options: ["staging-a", "staging-b"],
          tradeoff: "Only user knows target cluster",
        },
      ],
    });
    const result = await tools.submitPlan.execute(parsed, makeToolContext("planner-1"));

    assert.equal(result.isError, undefined);
    assert.equal(planCalls.length, 1);
    assert.deepEqual(planCalls[0], {
      agentId: "planner-1",
      input: {
        summary: "Implement factory tool layer with on-demand worktree support",
        executionKind: "git-code",
        impact: "仅改插件服务端工具层",
        riskLevel: "low",
        steps: ["Create profiles.ts", "Create tools.ts", "Wire tests", "Verify check"],
        acceptance: ["plan_mode safe per provider", "Review invariants enforced", "MCP schema clean", "Tests pass"],
        commands: ["npm test"],
        affectedAreas: ["server/factory"],
        questions: [
          {
            id: "q1",
            prompt: "Keep branch after local merge?",
            options: ["Yes, keep branch", "No, clean up branch"],
            recommended: "Yes, keep branch",
            tradeoff: "Keeping branch preserves easy rollback",
          },
          {
            id: "q2",
            prompt: "Which target staging environment should be used?",
            options: ["staging-a", "staging-b"],
            tradeoff: "Only user knows target cluster",
          },
        ],
      },
    });
  });

  test("supports ops-local executionKind cleanly for non-Git research/ops tasks", async () => {
    const { handlers, planCalls } = makeRecordingHandlers();
    const { submitPlan } = createFactoryTools(handlers);

    const parsed = submitPlan.input.parse({
      summary: "盘点本机服务端口占用并输出排查报告",
      executionKind: "ops-local",
      steps: ["检查监听端口", "汇总冲突进程与建议"],
      acceptance: ["给出可复核的端口占用清单"],
    });
    const result = await submitPlan.execute(parsed, makeToolContext("planner-ops"));
    assert.equal(result.isError, undefined);
    assert.equal(planCalls[0]?.input.executionKind, "ops-local");
  });

  test("rejects schema boundary violations (0 steps, >4 steps, >4 acceptance, >2 questions, >6 commands, >12 areas)", () => {
    const { handlers } = makeRecordingHandlers();
    const { submitPlan } = createFactoryTools(handlers);

    assert.equal(
      submitPlan.input.safeParse({ summary: "x", steps: [], acceptance: ["ok"] }).success,
      false,
    );
    assert.equal(
      submitPlan.input.safeParse({
        summary: "x",
        steps: ["s1", "s2", "s3", "s4", "s5"],
        acceptance: ["ok"],
      }).success,
      false,
    );
    assert.equal(
      submitPlan.input.safeParse({
        summary: "x",
        steps: ["s1"],
        acceptance: ["a1", "a2", "a3", "a4", "a5"],
      }).success,
      false,
    );
    assert.equal(
      submitPlan.input.safeParse({
        summary: "x",
        steps: ["s1"],
        acceptance: ["a1"],
        commands: Array.from({ length: 7 }, (_, i) => `c${i}`),
      }).success,
      false,
    );
    assert.equal(
      submitPlan.input.safeParse({
        summary: "x",
        steps: ["s1"],
        acceptance: ["a1"],
        affectedAreas: Array.from({ length: 13 }, (_, i) => `f${i}`),
      }).success,
      false,
    );
    assert.equal(
      submitPlan.input.safeParse({
        summary: "x",
        steps: ["s1"],
        acceptance: ["a1"],
        questions: Array.from({ length: 3 }, (_, i) => ({ id: `q${i}`, prompt: `p${i}` })),
      }).success,
      false,
    );
  });

  test("accepts minimal plan omitting optional fields and defaults arrays to []", async () => {
    const { handlers, planCalls } = makeRecordingHandlers();
    const { submitPlan } = createFactoryTools(handlers);

    const parsed = submitPlan.input.parse({
      summary: "Minimal plan",
      steps: ["Do work"],
      acceptance: ["Tests pass"],
    });
    const result = await submitPlan.execute(parsed, makeToolContext("planner-min"));
    assert.equal(result.isError, undefined);
    assert.deepEqual(planCalls[0]?.input, {
      summary: "Minimal plan",
      steps: ["Do work"],
      acceptance: ["Tests pass"],
      commands: [],
      affectedAreas: [],
      questions: [],
    });
  });

  test("enforces conciseness caps, tradeoff length, and recommended option consistency without forcing fabricated guesses", async () => {
    const { handlers, planCalls } = makeRecordingHandlers();
    const { submitPlan } = createFactoryTools(handlers);
    const ctx = makeToolContext("planner-strict");

    const basePlan: FactorySubmitPlanInput = {
      summary: "精简且完整的一句方案结论",
      executionKind: "git-code",
      impact: "仅影响工厂面板",
      riskLevel: "low",
      steps: ["改卡片布局"],
      acceptance: ["完整展示决策与权衡"],
      commands: [],
      affectedAreas: [],
      questions: [],
    };
    assert.equal(validatePlanConciseness(basePlan), null);

    const longSummary = await submitPlan.execute(
      { ...basePlan, summary: "a".repeat(FACTORY_LIMITS.planSummaryMax + 1) },
      ctx,
    );
    assert.equal(longSummary.isError, true);
    assert.match(longSummary.text ?? "", /summary is too long/i);

    const longImpact = await submitPlan.execute(
      { ...basePlan, impact: "a".repeat(FACTORY_LIMITS.planImpactMax + 1) },
      ctx,
    );
    assert.equal(longImpact.isError, true);
    assert.match(longImpact.text ?? "", /impact tag is too long/i);

    const longStep = await submitPlan.execute(
      { ...basePlan, steps: ["s".repeat(FACTORY_LIMITS.planStepMaxChars + 1)] },
      ctx,
    );
    assert.equal(longStep.isError, true);
    assert.match(longStep.text ?? "", /step 1 is too long/i);

    const longAcceptance = await submitPlan.execute(
      { ...basePlan, acceptance: ["a".repeat(FACTORY_LIMITS.planAcceptanceMaxChars + 1)] },
      ctx,
    );
    assert.equal(longAcceptance.isError, true);
    assert.match(longAcceptance.text ?? "", /acceptance item 1 is too long/i);

    const longPrompt = await submitPlan.execute(
      {
        ...basePlan,
        questions: [{ id: "q1", prompt: "p".repeat(FACTORY_LIMITS.questionPromptMax + 1), options: [] }],
      },
      ctx,
    );
    assert.equal(longPrompt.isError, true);
    assert.match(longPrompt.text ?? "", /prompt is too long/i);

    const longOption = await submitPlan.execute(
      {
        ...basePlan,
        questions: [
          {
            id: "q1",
            prompt: "存储方案？",
            options: ["o".repeat(FACTORY_LIMITS.questionOptionMax + 1)],
            recommended: "o".repeat(FACTORY_LIMITS.questionOptionMax + 1),
          },
        ],
      },
      ctx,
    );
    assert.equal(longOption.isError, true);
    assert.match(longOption.text ?? "", /option .* is too long/i);

    const longTradeoff = await submitPlan.execute(
      {
        ...basePlan,
        questions: [
          {
            id: "q1",
            prompt: "默认交付方式？",
            options: ["本地合并", "仅保留分支"],
            tradeoff: "t".repeat(FACTORY_LIMITS.questionTradeoffMax + 1),
          },
        ],
      },
      ctx,
    );
    assert.equal(longTradeoff.isError, true);
    assert.match(longTradeoff.text ?? "", /tradeoff is too long/i);

    const mismatchedRecommended = await submitPlan.execute(
      {
        ...basePlan,
        questions: [
          { id: "q1", prompt: "默认交付方式？", options: ["本地合并", "仅保留分支"], recommended: "推送PR" },
        ],
      },
      ctx,
    );
    assert.equal(mismatchedRecommended.isError, true);
    assert.match(mismatchedRecommended.text ?? "", /recommended value must match/i);

    const orphanRecommended = await submitPlan.execute(
      {
        ...basePlan,
        questions: [
          { id: "q1", prompt: "目标主机名？", options: [], recommended: "prod-1" },
        ],
      },
      ctx,
    );
    assert.equal(orphanRecommended.isError, true);
    assert.match(orphanRecommended.text ?? "", /recommended value must match/i);

    assert.equal(planCalls.length, 0);
  });

  test("returns error without calling handler when whitespace-only plan fields are submitted", async () => {
    const { handlers, planCalls } = makeRecordingHandlers();
    const { submitPlan } = createFactoryTools(handlers);

    const parsed = submitPlan.input.parse({
      summary: "   ",
      steps: ["Step 1"],
      acceptance: ["Check 1"],
    });
    const result = await submitPlan.execute(parsed, makeToolContext("planner-2"));
    assert.equal(result.isError, true);
    assert.equal(planCalls.length, 0);
  });
});

describe("factory_run_checks", () => {
  test("executes onRunChecks and returns structured JSON summary including previewUrl", async () => {
    const { handlers, checkCalls } = makeRecordingHandlers();
    const { runChecks } = createFactoryTools(handlers);

    const parsed = runChecks.input.parse({ command: "  npm run check  ", withPreview: true });
    const result = await runChecks.execute(parsed, makeToolContext("builder-1"));

    assert.equal(result.isError, undefined);
    assert.deepEqual(checkCalls, [
      { agentId: "builder-1", input: { command: "npm run check", withPreview: true } },
    ]);
    assert.ok(result.text);
    const decoded = JSON.parse(result.text) as Record<string, unknown>;
    assert.equal(decoded.exitCode, 0);
    assert.equal(decoded.passed, 12);
    assert.equal(decoded.failed, 0);
    assert.equal(decoded.summary, "12 passed");
    assert.equal(decoded.previewUrl, "http://127.0.0.1:5173");
    assert.deepEqual(result.structuredContent, decoded);
  });

  test("returns structured non-zero check failure calmly so agent can inspect and fix", async () => {
    const rec = makeRecordingHandlers();
    rec.setNextCheckResult({
      exitCode: 1,
      command: "npm test",
      passed: 10,
      failed: 2,
      summary: "2 tests failed",
      logUrl: "http://127.0.0.1:43123/logs/fail.txt",
      previewUrl: null,
    });
    const { runChecks } = createFactoryTools(rec.handlers);

    const parsed = runChecks.input.parse({});
    const result = await runChecks.execute(parsed, makeToolContext("builder-1"));
    assert.equal(result.isError, undefined);
    const decoded = JSON.parse(result.text ?? "{}") as Record<string, unknown>;
    assert.equal(decoded.exitCode, 1);
    assert.equal(decoded.failed, 2);
    assert.equal(decoded.previewUrl, null);
  });

  test("catches handler rejection and returns isError: true", async () => {
    const { handlers } = makeRecordingHandlers();
    handlers.onRunChecks = async () => {
      throw new Error("Disallowed command: rm -rf /");
    };
    const { runChecks } = createFactoryTools(handlers);

    const result = await runChecks.execute({ command: "rm -rf /" }, makeToolContext("builder-1"));
    assert.equal(result.isError, true);
    assert.match(result.text ?? "", /Disallowed command/);
  });
});

describe("factory_submit_build", () => {
  test("normalizes changedFiles and optional commitSha and invokes onSubmitBuild", async () => {
    const { handlers, buildCalls } = makeRecordingHandlers();
    const { submitBuild } = createFactoryTools(handlers);

    const parsed = submitBuild.input.parse({
      summary: "  Added profiles and tools  ",
      changedFiles: [" server/factory/tools.ts ", "  ", "server/factory/profiles.ts"],
      commitSha: "   ",
    });
    const result = await submitBuild.execute(parsed, makeToolContext("builder-9"));

    assert.equal(result.isError, undefined);
    assert.deepEqual(buildCalls, [
      {
        agentId: "builder-9",
        input: {
          summary: "Added profiles and tools",
          changedFiles: ["server/factory/tools.ts", "server/factory/profiles.ts"],
          commitSha: null,
        },
      },
    ]);
  });

  test("rejects overly verbose build summary (>60 chars)", async () => {
    const { handlers, buildCalls } = makeRecordingHandlers();
    const { submitBuild } = createFactoryTools(handlers);

    const tooLong = "x".repeat(FACTORY_LIMITS.buildSummaryMax + 1);
    const result = await submitBuild.execute({ summary: tooLong }, makeToolContext("builder-long"));
    assert.equal(result.isError, true);
    assert.match(result.text ?? "", /summary is too long/i);
    assert.equal(buildCalls.length, 0);
    assert.equal(validateBuildSubmission({ summary: "Short summary" }), null);
  });
});

describe("factory_submit_review verdict/blocker invariant & conciseness enforcement", () => {
  test("rejects verdict='rework' when blockers is empty or whitespace-only", async () => {
    const { handlers, reviewCalls } = makeRecordingHandlers();
    const { submitReview } = createFactoryTools(handlers);

    const emptyBlockers = submitReview.input.parse({
      verdict: "rework",
      summary: "Needs changes",
      blockers: [],
      advisories: ["Minor naming suggestion"],
    });
    const r1 = await submitReview.execute(emptyBlockers, makeToolContext("reviewer-1"));
    assert.equal(r1.isError, true);
    assert.match(r1.text ?? "", /rework/i);
    assert.match(r1.text ?? "", /blockers/i);

    const whitespaceBlockers = submitReview.input.parse({
      verdict: "rework",
      summary: "Needs changes",
      blockers: ["   ", "\t"],
    });
    const r2 = await submitReview.execute(whitespaceBlockers, makeToolContext("reviewer-1"));
    assert.equal(r2.isError, true);
    assert.equal(reviewCalls.length, 0);
  });

  test("rejects verdict='approved' when blockers is non-empty", async () => {
    const { handlers, reviewCalls } = makeRecordingHandlers();
    const { submitReview } = createFactoryTools(handlers);

    const badApproved = submitReview.input.parse({
      verdict: "approved",
      summary: "Looks mostly good",
      blockers: ["P1: null dereference in parser"],
      advisories: [],
    });
    const result = await submitReview.execute(badApproved, makeToolContext("reviewer-1"));
    assert.equal(result.isError, true);
    assert.match(result.text ?? "", /approved/i);
    assert.match(result.text ?? "", /advisories/i);
    assert.equal(reviewCalls.length, 0);
  });

  test("rejects verbose review summary (>60 chars) and more than 3 advisories", async () => {
    const { handlers, reviewCalls } = makeRecordingHandlers();
    const { submitReview } = createFactoryTools(handlers);

    assert.equal(
      submitReview.input.safeParse({
        verdict: "approved",
        summary: "Looks good",
        advisories: ["a1", "a2", "a3", "a4"],
      }).success,
      false,
    );

    const tooManyAdvisories = await submitReview.execute(
      {
        verdict: "approved",
        summary: "Looks good",
        advisories: ["a1", "a2", "a3", "a4"],
      },
      makeToolContext("reviewer-noisy"),
    );
    assert.equal(tooManyAdvisories.isError, true);
    assert.match(tooManyAdvisories.text ?? "", /Too many advisories/i);

    const longSummary = await submitReview.execute(
      {
        verdict: "approved",
        summary: "r".repeat(FACTORY_LIMITS.reviewSummaryMax + 1),
      },
      makeToolContext("reviewer-verbose"),
    );
    assert.equal(longSummary.isError, true);
    assert.match(longSummary.text ?? "", /summary is too long/i);
    assert.equal(reviewCalls.length, 0);
  });

  test("accepts valid approved review (silent or concise advisories) and valid rework review", async () => {
    const { handlers, reviewCalls } = makeRecordingHandlers();
    const { submitReview } = createFactoryTools(handlers);

    const approvedInput = submitReview.input.parse({
      verdict: "approved",
      summary: "All tests pass and logic is sound",
      blockers: [],
      advisories: ["Consider extracting helper"],
      unverified: ["Live UI check"],
      commitSha: "abc1234",
    });
    const r1 = await submitReview.execute(approvedInput, makeToolContext("reviewer-1"));
    assert.equal(r1.isError, undefined);

    const reworkInput = submitReview.input.parse({
      verdict: "rework",
      summary: "Found a race condition",
      blockers: ["P1: missing lock on state write"],
    });
    const r2 = await submitReview.execute(reworkInput, makeToolContext("reviewer-2"));
    assert.equal(r2.isError, undefined);

    assert.deepEqual(reviewCalls, [
      {
        agentId: "reviewer-1",
        input: {
          verdict: "approved",
          summary: "All tests pass and logic is sound",
          blockers: [],
          advisories: ["Consider extracting helper"],
          unverified: ["Live UI check"],
          commitSha: "abc1234",
        },
      },
      {
        agentId: "reviewer-2",
        input: {
          verdict: "rework",
          summary: "Found a race condition",
          blockers: ["P1: missing lock on state write"],
          advisories: [],
          unverified: [],
          commitSha: null,
        },
      },
    ]);
    assert.equal(validateReviewSubmission({ verdict: "approved", blockers: [] }), null);
    assert.equal(validateReviewSubmission({ verdict: "rework", blockers: ["P0"] }), null);
  });
});

describe("createFactoryOpenHook slot-scoped tool injection", () => {
  test("ignores non-factory agents, history opens, and missing/unknown slot labels", async () => {
    const { handlers } = makeRecordingHandlers();
    const hook = createFactoryOpenHook(handlers);
    const ctx = makeHookContext();

    assert.equal(await hook({ request: makeOpenRequest({ labels: {} }) }, ctx), undefined);
    assert.equal(
      await hook(
        {
          request: makeOpenRequest({
            purpose: "history",
            labels: { [FACTORY_RUN_LABEL]: "run-1", [FACTORY_SLOT_LABEL]: "planner" },
          }),
        },
        ctx,
      ),
      undefined,
    );
    assert.equal(
      await hook(
        {
          request: makeOpenRequest({
            labels: { [FACTORY_RUN_LABEL]: "run-1" },
          }),
        },
        ctx,
      ),
      undefined,
    );
    assert.equal(
      await hook(
        {
          request: makeOpenRequest({
            labels: { [FACTORY_RUN_LABEL]: "run-1", [FACTORY_SLOT_LABEL]: "supervisor" },
          }),
        },
        ctx,
      ),
      undefined,
    );
  });

  test("injects strictly slot-scoped tools and system prompt for planner, builder, and reviewer", async () => {
    const { handlers } = makeRecordingHandlers();
    const hook = createFactoryOpenHook(handlers);
    const ctx = makeHookContext();

    const plannerRes = await hook(
      {
        request: makeOpenRequest({
          labels: { [FACTORY_RUN_LABEL]: "run-1", [FACTORY_SLOT_LABEL]: "planner" },
        }),
      },
      ctx,
    );
    assert.ok(plannerRes);
    assert.deepEqual(
      plannerRes.tools.map((t) => t.name),
      ["factory_submit_plan"],
    );
    assert.ok(
      plannerRes.appendSystemPrompt?.some((chunk) => chunk.includes(FACTORY_SLOT_PROMPT_MARKERS.planner)),
    );

    const builderRes = await hook(
      {
        request: makeOpenRequest({
          labels: { [FACTORY_RUN_LABEL]: "run-1", [FACTORY_SLOT_LABEL]: "builder" },
          appendSystemPrompt: ["Existing instruction"],
        }),
      },
      ctx,
    );
    assert.ok(builderRes);
    assert.deepEqual(
      builderRes.tools.map((t) => t.name),
      ["factory_run_checks", "factory_submit_build"],
    );
    assert.equal(builderRes.appendSystemPrompt?.length, 2);
    assert.equal(builderRes.appendSystemPrompt?.[0], "Existing instruction");
    assert.ok(builderRes.appendSystemPrompt?.[1]?.includes(FACTORY_SLOT_PROMPT_MARKERS.builder));

    const reviewerRes = await hook(
      {
        request: makeOpenRequest({
          labels: { [FACTORY_RUN_LABEL]: "run-1", [FACTORY_SLOT_LABEL]: "reviewer" },
        }),
      },
      ctx,
    );
    assert.ok(reviewerRes);
    assert.deepEqual(
      reviewerRes.tools.map((t) => t.name),
      ["factory_run_checks", "factory_submit_review"],
    );
    assert.ok(
      reviewerRes.appendSystemPrompt?.some((chunk) => chunk.includes(FACTORY_SLOT_PROMPT_MARKERS.reviewer)),
    );
  });

  test("is idempotent on repeated open and does not duplicate pre-existing tools", async () => {
    const { handlers } = makeRecordingHandlers();
    const hook = createFactoryOpenHook(handlers);
    const ctx = makeHookContext();

    const existingTool: AgentToolDefinition = {
      name: FACTORY_TOOL_NAMES.runChecks,
      description: "pre-existing",
      input: z.object({}),
      execute: () => ({ text: "ok" }),
    };

    const first = await hook(
      {
        request: makeOpenRequest({
          labels: { [FACTORY_RUN_LABEL]: "run-1", [FACTORY_SLOT_LABEL]: "builder" },
          tools: [existingTool],
        }),
      },
      ctx,
    );
    assert.ok(first);
    assert.deepEqual(
      first.tools.map((t) => t.name),
      ["factory_run_checks", "factory_submit_build"],
    );
    assert.equal(first.tools[0], existingTool);

    const second = await hook(
      {
        request: makeOpenRequest({
          labels: { [FACTORY_RUN_LABEL]: "run-1", [FACTORY_SLOT_LABEL]: "builder" },
          tools: first.tools,
          appendSystemPrompt: first.appendSystemPrompt,
        }),
      },
      ctx,
    );
    assert.equal(second, undefined);
  });

  test("injects 4 chat-level Autopilot tools into normal user sessions while skipping background and history opens", async () => {
    const launchCalls: unknown[] = [];
    const statusCalls: Array<string | undefined> = [];
    const stagingCalls: Array<{ runId: string; stagingEnvId?: string }> = [];
    const { handlers } = makeRecordingHandlers();
    handlers.autopilot = {
      onLaunchAutopilot: async (params) => {
        launchCalls.push(params);
        return {
          id: "run-ap-1",
          title: params.title,
          phase: "build",
          status: "running",
          branch: "factory/autopilot-1",
          autopilot: true,
          autoMergePr: params.autoMergePr ?? true,
          previewEnvName: "zy-preview",
          stagingEnvName: "zy-staging",
        } as never;
      },
      onGetStatus: async (runId) => {
        statusCalls.push(runId);
        return [];
      },
      onDeployStaging: async (runId, stagingEnvId) => {
        stagingCalls.push({ runId, stagingEnvId });
        return {
          run: { id: runId } as never,
          deployment: {
            status: "ready",
            source: "remote-docker",
            url: "https://staging.example.com",
            note: "ready",
            updatedAt: "2026-12-17T05:00:00.000Z",
          },
        };
      },
      onListDockerEnvs: async () => [],
    };

    const tools = createFactoryTools(handlers);
    assert.deepEqual(
      tools.autopilotTools.map((t) => t.name),
      [
        FACTORY_TOOL_NAMES.launchAutopilot,
        FACTORY_TOOL_NAMES.autopilotStatus,
        FACTORY_TOOL_NAMES.deployStaging,
        FACTORY_TOOL_NAMES.listDockerEnvs,
      ],
    );
    for (const tool of tools.autopilotTools) {
      const schema = z.toJSONSchema(tool.input);
      assert.equal(schema.type, "object");
      assertNoArraySchemaTypes(schema, tool.name);
    }

    const hook = createFactoryOpenHook(handlers);
    const ctx = makeHookContext();

    assert.equal(
      await hook({ request: makeOpenRequest({ background: true, labels: {} }) }, ctx),
      undefined,
      "Background helper agents must not receive chat-level Autopilot tools",
    );
    assert.equal(
      await hook({ request: makeOpenRequest({ background: false, purpose: "history", labels: {} }) }, ctx),
      undefined,
      "History opens must not receive chat-level Autopilot tools",
    );

    const injected = await hook(
      { request: makeOpenRequest({ background: false, purpose: "interactive", labels: {} }) },
      ctx,
    );
    assert.ok(injected);
    assert.deepEqual(
      injected.tools.map((t) => t.name),
      [
        "factory_launch_autopilot",
        "factory_autopilot_status",
        "factory_deploy_staging",
        "factory_list_docker_envs",
      ],
    );
    assert.ok(injected.appendSystemPrompt?.some((chunk) => chunk.includes(FACTORY_AUTOPILOT_PROMPT_MARKER)));

    const secondPass = await hook(
      {
        request: makeOpenRequest({
          background: false,
          purpose: "interactive",
          labels: {},
          tools: injected.tools,
          appendSystemPrompt: injected.appendSystemPrompt,
        }),
      },
      ctx,
    );
    assert.equal(secondPass, undefined);

    const launchTool = injected.tools[0]!;
    const launchRes = await launchTool.execute(
      {
        title: "Add health endpoint",
        requirement: "Expose /healthz and tests",
        planSummary: "Add /healthz route with unit tests",
        steps: ["Add route", "Add tests"],
        acceptance: ["GET /healthz returns 200"],
        commands: ["npm test"],
        autoMergePr: true,
      },
      makeToolContext("lead-chat-99"),
    );
    assert.equal(launchRes.isError, undefined);
    assert.equal(launchCalls.length, 1);
    assert.equal((launchCalls[0] as { sourceAgentId: string }).sourceAgentId, "lead-chat-99");
    assert.equal((launchCalls[0] as { workspaceId: string }).workspaceId, "ws-1");

    const statusTool = injected.tools[1]!;
    const statusRes = await statusTool.execute({ runId: "run-ap-1" }, makeToolContext("lead-chat-99"));
    assert.equal(statusRes.isError, undefined);
    assert.deepEqual(statusCalls, ["run-ap-1"]);

    const stagingTool = injected.tools[2]!;
    const stagingRes = await stagingTool.execute({ runId: "run-ap-1", stagingEnvId: "zy-staging" }, makeToolContext("lead-chat-99"));
    assert.equal(stagingRes.isError, undefined);
    assert.deepEqual(stagingCalls, [{ runId: "run-ap-1", stagingEnvId: "zy-staging" }]);
  });
});
