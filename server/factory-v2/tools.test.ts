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
  FactoryV2RunChecksInput,
  FactoryV2RunChecksResult,
  FactoryV2SubmitBuildInput,
  FactoryV2SubmitPlanInput,
  FactoryV2SubmitReviewInput,
  FactoryV2ToolHandlers,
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

const { FACTORY_V2_RUN_LABEL, FACTORY_V2_SLOT_LABEL } = await import("../../shared/factory-v2");
const {
  createFactoryV2OpenHook,
  createFactoryV2Tools,
  FACTORY_V2_SLOT_PROMPT_MARKERS,
  FACTORY_V2_SLOT_TOOL_NAMES,
  FACTORY_V2_TOOL_NAMES,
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
  const planCalls: Array<{ agentId: string; input: FactoryV2SubmitPlanInput }> = [];
  const checkCalls: Array<{ agentId: string; input: FactoryV2RunChecksInput }> = [];
  const buildCalls: Array<{ agentId: string; input: FactoryV2SubmitBuildInput }> = [];
  const reviewCalls: Array<{ agentId: string; input: FactoryV2SubmitReviewInput }> = [];

  let nextCheckResult: FactoryV2RunChecksResult = {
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

  const handlers: FactoryV2ToolHandlers = {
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
    setNextCheckResult(result: FactoryV2RunChecksResult) {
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

describe("createFactoryV2Tools definitions & JSON schema export", () => {
  test("creates 4 valid agent tools with slot mappings and cross-provider MCP JSON Schema compatibility", () => {
    const { handlers } = makeRecordingHandlers();
    const tools = createFactoryV2Tools(handlers);

    assert.deepEqual(
      tools.all.map((tool) => tool.name),
      [
        FACTORY_V2_TOOL_NAMES.submitPlan,
        FACTORY_V2_TOOL_NAMES.runChecks,
        FACTORY_V2_TOOL_NAMES.submitBuild,
        FACTORY_V2_TOOL_NAMES.submitReview,
      ],
    );
    assert.deepEqual(
      tools.forSlot("planner").map((tool) => tool.name),
      [...FACTORY_V2_SLOT_TOOL_NAMES.planner],
    );
    assert.deepEqual(
      tools.forSlot("builder").map((tool) => tool.name),
      [...FACTORY_V2_SLOT_TOOL_NAMES.builder],
    );
    assert.deepEqual(
      tools.forSlot("reviewer").map((tool) => tool.name),
      [...FACTORY_V2_SLOT_TOOL_NAMES.reviewer],
    );

    for (const tool of tools.all) {
      const jsonSchema = z.toJSONSchema(tool.input);
      assert.equal(jsonSchema.type, "object");
      assert.ok(jsonSchema.properties);
      assertNoArraySchemaTypes(jsonSchema, tool.name);
    }

    const planSchema = z.toJSONSchema(tools.submitPlan.input);
    assert.deepEqual(planSchema.required, ["summary", "steps", "acceptance"]);
    const buildSchema = z.toJSONSchema(tools.submitBuild.input);
    assert.deepEqual(buildSchema.required, ["summary"]);
    const reviewSchema = z.toJSONSchema(tools.submitReview.input);
    assert.deepEqual(reviewSchema.required, ["verdict", "summary"]);
    const checksSchema = z.toJSONSchema(tools.runChecks.input);
    assert.equal(checksSchema.required, undefined);
  });
});

describe("factory_submit_plan", () => {
  test("validates schema bounds, normalizes strings, and invokes onSubmitPlan", async () => {
    const { handlers, planCalls } = makeRecordingHandlers();
    const tools = createFactoryV2Tools(handlers);

    const parsed = tools.submitPlan.input.parse({
      summary: "  Implement v2 tool layer  ",
      steps: ["  Create profiles.ts  ", "Create tools.ts"],
      acceptance: ["plan_mode is forced false", "Review invariants enforced"],
      commands: ["npm test"],
      affectedAreas: ["server/factory-v2"],
      questions: [{ id: "q1", prompt: "Keep branch?", options: ["Yes", "No"] }],
    });
    const result = await tools.submitPlan.execute(parsed, makeToolContext("planner-1"));

    assert.equal(result.isError, undefined);
    assert.equal(planCalls.length, 1);
    assert.deepEqual(planCalls[0], {
      agentId: "planner-1",
      input: {
        summary: "Implement v2 tool layer",
        steps: ["Create profiles.ts", "Create tools.ts"],
        acceptance: ["plan_mode is forced false", "Review invariants enforced"],
        commands: ["npm test"],
        affectedAreas: ["server/factory-v2"],
        questions: [{ id: "q1", prompt: "Keep branch?", options: ["Yes", "No"] }],
      },
    });
  });

  test("rejects schema boundary violations (0 steps, >8 steps, >3 questions, >6 commands, >12 areas)", () => {
    const { handlers } = makeRecordingHandlers();
    const { submitPlan } = createFactoryV2Tools(handlers);

    assert.equal(
      submitPlan.input.safeParse({ summary: "x", steps: [], acceptance: ["ok"] }).success,
      false,
    );
    assert.equal(
      submitPlan.input.safeParse({
        summary: "x",
        steps: Array.from({ length: 9 }, (_, i) => `s${i}`),
        acceptance: ["ok"],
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
        questions: Array.from({ length: 4 }, (_, i) => ({ id: `q${i}`, prompt: `p${i}` })),
      }).success,
      false,
    );
  });

  test("accepts minimal plan omitting optional arrays and defaults them to []", async () => {
    const { handlers, planCalls } = makeRecordingHandlers();
    const { submitPlan } = createFactoryV2Tools(handlers);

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

  test("rejects verbose essay-length plans so planner compresses to brief direction", async () => {
    const { handlers, planCalls } = makeRecordingHandlers();
    const { submitPlan } = createFactoryV2Tools(handlers);
    const parsed = submitPlan.input.parse({
      summary: "长".repeat(120),
      steps: ["s1", "s2", "s3", "s4", "s5", "s6"],
      acceptance: ["a1"],
      questions: [
        { id: "q1", prompt: "问".repeat(80), options: ["选".repeat(40)] },
      ],
    });
    const result = await submitPlan.execute(parsed, makeToolContext("planner-1"));
    assert.equal(result.isError, true);
    assert.match(result.text ?? "", /过于冗长/);
    assert.match(result.text ?? "", /summary/);
    assert.match(result.text ?? "", /steps/);
    assert.equal(planCalls.length, 0);
  });

  test("returns error without calling handler when whitespace-only plan fields are submitted", async () => {
    const { handlers, planCalls } = makeRecordingHandlers();
    const { submitPlan } = createFactoryV2Tools(handlers);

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
    const { runChecks } = createFactoryV2Tools(handlers);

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
    const { runChecks } = createFactoryV2Tools(rec.handlers);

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
    const { runChecks } = createFactoryV2Tools(handlers);

    const result = await runChecks.execute({ command: "rm -rf /" }, makeToolContext("builder-1"));
    assert.equal(result.isError, true);
    assert.match(result.text ?? "", /Disallowed command/);
  });
});

describe("factory_submit_build", () => {
  test("normalizes changedFiles and optional commitSha and invokes onSubmitBuild", async () => {
    const { handlers, buildCalls } = makeRecordingHandlers();
    const { submitBuild } = createFactoryV2Tools(handlers);

    const parsed = submitBuild.input.parse({
      summary: "  Added profiles and tools  ",
      changedFiles: [" server/factory-v2/tools.ts ", "  ", "server/factory-v2/profiles.ts"],
      commitSha: "   ",
    });
    const result = await submitBuild.execute(parsed, makeToolContext("builder-9"));

    assert.equal(result.isError, undefined);
    assert.deepEqual(buildCalls, [
      {
        agentId: "builder-9",
        input: {
          summary: "Added profiles and tools",
          changedFiles: ["server/factory-v2/tools.ts", "server/factory-v2/profiles.ts"],
          commitSha: null,
        },
      },
    ]);
  });
});

describe("factory_submit_review verdict/blocker invariant enforcement", () => {
  test("rejects verdict='rework' when blockers is empty or whitespace-only", async () => {
    const { handlers, reviewCalls } = makeRecordingHandlers();
    const { submitReview } = createFactoryV2Tools(handlers);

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
    const { submitReview } = createFactoryV2Tools(handlers);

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

  test("accepts valid approved review (with P2 advisories) and valid rework review (with P0/P1 blockers)", async () => {
    const { handlers, reviewCalls } = makeRecordingHandlers();
    const { submitReview } = createFactoryV2Tools(handlers);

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

describe("createFactoryV2OpenHook slot-scoped tool injection", () => {
  test("ignores non-factory agents, history opens, and missing/unknown slot labels", async () => {
    const { handlers } = makeRecordingHandlers();
    const hook = createFactoryV2OpenHook(handlers);
    const ctx = makeHookContext();

    assert.equal(await hook({ request: makeOpenRequest({ labels: {} }) }, ctx), undefined);
    assert.equal(
      await hook(
        {
          request: makeOpenRequest({
            purpose: "history",
            labels: { [FACTORY_V2_RUN_LABEL]: "run-1", [FACTORY_V2_SLOT_LABEL]: "planner" },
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
            labels: { [FACTORY_V2_RUN_LABEL]: "run-1" },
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
            labels: { [FACTORY_V2_RUN_LABEL]: "run-1", [FACTORY_V2_SLOT_LABEL]: "supervisor" },
          }),
        },
        ctx,
      ),
      undefined,
    );
  });

  test("injects strictly slot-scoped tools and system prompt for planner, builder, and reviewer", async () => {
    const { handlers } = makeRecordingHandlers();
    const hook = createFactoryV2OpenHook(handlers);
    const ctx = makeHookContext();

    const plannerRes = await hook(
      {
        request: makeOpenRequest({
          labels: { [FACTORY_V2_RUN_LABEL]: "run-1", [FACTORY_V2_SLOT_LABEL]: "planner" },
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
      plannerRes.appendSystemPrompt?.some((chunk) => chunk.includes(FACTORY_V2_SLOT_PROMPT_MARKERS.planner)),
    );

    const builderRes = await hook(
      {
        request: makeOpenRequest({
          labels: { [FACTORY_V2_RUN_LABEL]: "run-1", [FACTORY_V2_SLOT_LABEL]: "builder" },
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
    assert.ok(builderRes.appendSystemPrompt?.[1]?.includes(FACTORY_V2_SLOT_PROMPT_MARKERS.builder));

    const reviewerRes = await hook(
      {
        request: makeOpenRequest({
          labels: { [FACTORY_V2_RUN_LABEL]: "run-1", [FACTORY_V2_SLOT_LABEL]: "reviewer" },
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
      reviewerRes.appendSystemPrompt?.some((chunk) => chunk.includes(FACTORY_V2_SLOT_PROMPT_MARKERS.reviewer)),
    );
  });

  test("is idempotent on repeated open and does not duplicate pre-existing tools", async () => {
    const { handlers } = makeRecordingHandlers();
    const hook = createFactoryV2OpenHook(handlers);
    const ctx = makeHookContext();

    const existingTool: AgentToolDefinition = {
      name: FACTORY_V2_TOOL_NAMES.runChecks,
      description: "pre-existing",
      input: z.object({}),
      execute: () => ({ text: "ok" }),
    };

    const first = await hook(
      {
        request: makeOpenRequest({
          labels: { [FACTORY_V2_RUN_LABEL]: "run-1", [FACTORY_V2_SLOT_LABEL]: "builder" },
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
          labels: { [FACTORY_V2_RUN_LABEL]: "run-1", [FACTORY_V2_SLOT_LABEL]: "builder" },
          tools: first.tools,
          appendSystemPrompt: first.appendSystemPrompt,
        }),
      },
      ctx,
    );
    assert.equal(second, undefined);
  });
});
