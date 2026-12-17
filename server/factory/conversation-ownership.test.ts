import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { after, describe, test } from "node:test";
import type { AgentToolContext, AgentToolDefinition } from "@getpaseo/plugin/server";
import type { FactoryPreview, FactoryRun, FactoryStopAt } from "../../shared/factory";
import type {
  ConversationAction,
  FactoryAutopilotToolHandlers,
  FactoryLaunchAutopilotParams,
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
after(() => {
  loader.deregister();
});

const { FactoryRunSchema } = await import("../../shared/factory");
const {
  createFactoryTools,
  FACTORY_CONVERSATION_ACTIONS,
  FACTORY_TOOL_NAMES,
  FactoryControlInputSchema,
} = await import("./tools");

function makeToolContext(
  agentId = "lead-main",
  workspaceId: string | null = "ws-main",
): AgentToolContext {
  return {
    agent: {
      id: agentId,
      workspaceId,
      parentAgentId: null,
      provider: "codex",
      cwd: "/tmp/factory-ownership-test",
      title: "Supervisor",
      background: false,
      metadata: {},
    },
    paseo: {} as AgentToolContext["paseo"],
    signal: new AbortController().signal,
  };
}

function makeSchemaRun(overrides: Record<string, unknown> = {}): FactoryRun {
  return FactoryRunSchema.parse({
    id: "run-default",
    projectId: "proj-1",
    projectName: "demo-app",
    workspaceId: "ws-main",
    workspaceName: "Demo Main",
    cwd: "/tmp/factory-ownership-test/demo-app",
    title: "Ownership test task",
    requirement: "Verify conversation ownership isolation",
    phase: "build",
    status: "running",
    createdAt: "2026-12-17T08:00:00.000Z",
    updatedAt: "2026-12-17T08:05:00.000Z",
    ...overrides,
  });
}

type ToolMap = {
  launch: AgentToolDefinition;
  status: AgentToolDefinition;
  staging: AgentToolDefinition;
  control: AgentToolDefinition;
};

function createOwnershipHarness(options: {
  runs: FactoryRun[];
  getStatusImpl?: (runId?: string) => Promise<FactoryRun[]>;
  stagingDeployment?: FactoryPreview;
  enforceControlOwnership?: boolean;
}) {
  const runs = options.runs.map((run) => ({ ...run }));
  const launchCalls: FactoryLaunchAutopilotParams[] = [];
  const statusCalls: Array<string | undefined> = [];
  const stagingCalls: Array<{ runId: string; stagingEnvId?: string; repoId?: string }> = [];
  const controlCalls: Array<{ input: ConversationAction; paseo: unknown }> = [];

  const autopilot: FactoryAutopilotToolHandlers = {
    onLaunchAutopilot: async (params) => {
      launchCalls.push(params);
      const created = makeSchemaRun({
        id: `run-launched-${launchCalls.length}`,
        revision: 1,
        title: params.title,
        requirement: params.requirement,
        workspaceId: params.workspaceId,
        leadAgentId: params.sourceAgentId,
        originAgentId: params.sourceAgentId,
        originWorkspaceId: params.workspaceId,
        autopilot: true,
        stopAt: params.stopAt ?? "preview",
        autoMergePr: params.autoMergePr ?? false,
      });
      runs.unshift(created);
      return created;
    },
    onGetStatus: async (runId) => {
      statusCalls.push(runId);
      if (options.getStatusImpl) {
        return options.getStatusImpl(runId);
      }
      if (runId) {
        return runs.filter((run) => run.id === runId);
      }
      return [...runs];
    },
    onDeployStaging: async (runId, stagingEnvId, repoId) => {
      stagingCalls.push({ runId, stagingEnvId, repoId });
      const index = runs.findIndex((run) => run.id === runId);
      const deployment: FactoryPreview = options.stagingDeployment ?? {
        status: "ready",
        source: "remote-docker",
        url: `https://staging.example.test/${runId}`,
        note: "deployed",
        updatedAt: "2026-12-17T08:30:00.000Z",
      };
      const base = index >= 0 ? runs[index]! : makeSchemaRun({ id: runId });
      const updated: FactoryRun = {
        ...base,
        revision: (base.revision ?? 0) + 1,
        stagingEnvName: stagingEnvId ?? base.stagingEnvName ?? "staging-default",
        stagingDeployment: deployment,
        updatedAt: "2026-12-17T08:30:00.000Z",
      };
      if (index >= 0) {
        runs[index] = updated;
      }
      return { run: updated, deployment };
    },
    onListDockerEnvs: async () => [],
    onConversationAction: async (input, paseo) => {
      controlCalls.push({ input, paseo });
      const index = runs.findIndex((run) => run.id === input.runId);
      if (index < 0) {
        throw new Error(`未找到工厂任务：${input.runId}`);
      }
      const target = runs[index]!;
      if (options.enforceControlOwnership !== false) {
        const originAgent = target.originAgentId?.trim();
        const originWorkspace = target.originWorkspaceId?.trim();
        if (
          !originAgent ||
          !originWorkspace ||
          originAgent !== input.originAgentId ||
          originWorkspace !== input.originWorkspaceId
        ) {
          throw new Error("拒绝跨会话控制：任务缺少归属上下文或不属于当前会话与工作区");
        }
      }
      if (target.revision !== input.expectedRevision) {
        throw new Error(
          `任务状态已变更（当前版本 v${target.revision}，请求版本 v${input.expectedRevision}）`,
        );
      }
      const nextStatus =
        input.action === "pause"
          ? "interrupted"
          : input.action === "stop"
            ? "canceled"
            : input.action === "accept"
              ? "done"
              : "running";
      const nextPhase =
        input.action === "stop" ? "canceled" : input.action === "accept" ? "done" : target.phase;
      const updated: FactoryRun = {
        ...target,
        revision: target.revision + 1,
        phase: nextPhase,
        status: nextStatus,
        updatedAt: "2026-12-17T08:20:00.000Z",
      };
      runs[index] = updated;
      return updated;
    },
  };

  const handlers: FactoryToolHandlers = {
    onSubmitPlan: async () => undefined,
    onRunChecks: async () => ({ exitCode: 0, summary: "ok" }),
    onSubmitBuild: async () => undefined,
    onSubmitReview: async () => undefined,
    autopilot,
  };

  const toolSet = createFactoryTools(handlers);
  const byName = new Map(toolSet.autopilotTools.map((tool) => [tool.name, tool]));
  const tools: ToolMap = {
    launch: byName.get(FACTORY_TOOL_NAMES.launchAutopilot)!,
    status: byName.get(FACTORY_TOOL_NAMES.autopilotStatus)!,
    staging: byName.get(FACTORY_TOOL_NAMES.deployStaging)!,
    control: byName.get(FACTORY_TOOL_NAMES.control)!,
  };

  return {
    tools,
    runs,
    launchCalls,
    statusCalls,
    stagingCalls,
    controlCalls,
  };
}

function decodeJson(text: string | undefined): Record<string, unknown> {
  assert.ok(text, "tool result should include JSON text");
  return JSON.parse(text) as Record<string, unknown>;
}

describe("conversation ownership: matching source agent ID with wrong workspace", () => {
  test("rejects status, queue listing, staging, and cross-workspace control even when execution workspaceId matches", async () => {
    const wrongOriginWorkspaceRun = makeSchemaRun({
      id: "run-same-agent-wrong-origin-ws",
      revision: 4,
      workspaceId: "ws-main",
      leadAgentId: "lead-main",
      originAgentId: "lead-main",
      originWorkspaceId: "ws-other",
    });
    const blankOriginWorkspaceRun = makeSchemaRun({
      id: "run-same-agent-blank-origin-ws",
      revision: 2,
      workspaceId: "ws-main",
      leadAgentId: "lead-main",
      originAgentId: "lead-main",
      originWorkspaceId: "   ",
    });

    const harness = createOwnershipHarness({
      runs: [wrongOriginWorkspaceRun, blankOriginWorkspaceRun],
    });
    const callerCtx = makeToolContext("lead-main", "ws-main");

    const listRes = await harness.tools.status.execute({}, callerCtx);
    assert.equal(listRes.isError, undefined);
    assert.deepEqual(decodeJson(listRes.text), {
      ok: true,
      count: 0,
      total: 0,
      hasMore: false,
      nextOffset: null,
      runs: [],
    });

    const pagedListRes = await harness.tools.status.execute({ offset: 1 }, callerCtx);
    assert.equal(pagedListRes.isError, undefined);
    assert.deepEqual(decodeJson(pagedListRes.text), {
      ok: true,
      count: 0,
      total: 0,
      hasMore: false,
      nextOffset: null,
      runs: [],
    });

    for (const runId of [wrongOriginWorkspaceRun.id, blankOriginWorkspaceRun.id]) {
      const statusRes = await harness.tools.status.execute({ runId }, callerCtx);
      assert.equal(statusRes.isError, true);
      assert.deepEqual(statusRes.structuredContent, {
        ok: false,
        error: statusRes.text,
      });
      assert.match(statusRes.text ?? "", /归属上下文|当前会话与工作区/);

      const stagingRes = await harness.tools.staging.execute({ runId }, callerCtx);
      assert.equal(stagingRes.isError, true);
      assert.match(stagingRes.text ?? "", /Staging/);
    }
    assert.equal(harness.stagingCalls.length, 0);

    const controlRes = await harness.tools.control.execute(
      {
        runId: wrongOriginWorkspaceRun.id,
        expectedRevision: 4,
        action: "pause",
      },
      callerCtx,
    );
    assert.equal(controlRes.isError, true);
    assert.equal(harness.controlCalls.length, 1);
    assert.equal(harness.controlCalls[0]?.input.originAgentId, "lead-main");
    assert.equal(harness.controlCalls[0]?.input.originWorkspaceId, "ws-main");
    assert.equal(harness.runs[0]?.revision, 4);
    assert.equal(harness.runs[0]?.status, "running");
  });

  test("matches ownership consistently after trimming surrounding whitespace on caller context and run origin", async () => {
    const paddedOriginRun = makeSchemaRun({
      id: "run-padded-origin",
      revision: 3,
      originAgentId: "  lead-trim  ",
      originWorkspaceId: "  ws-trim  ",
      stopAt: "pr",
    });

    const harness = createOwnershipHarness({ runs: [paddedOriginRun] });
    const paddedCallerCtx = makeToolContext(" lead-trim ", " ws-trim ");

    const statusRes = await harness.tools.status.execute({ runId: "  run-padded-origin  " }, paddedCallerCtx);
    assert.equal(statusRes.isError, undefined);
    const decoded = decodeJson(statusRes.text) as {
      count: number;
      total: number;
      hasMore: boolean;
      nextOffset: number | null;
      runs: Array<{ id: string; revision: number; stopAt: FactoryStopAt | null }>;
    };
    assert.equal(decoded.count, 1);
    assert.equal(decoded.total, 1);
    assert.equal(decoded.hasMore, false);
    assert.equal(decoded.nextOffset, null);
    assert.equal(decoded.runs[0]?.id, "run-padded-origin");
    assert.equal(decoded.runs[0]?.revision, 3);
    assert.equal(decoded.runs[0]?.stopAt, "pr");
  });
});

describe("conversation ownership: historical runs without origin metadata", () => {
  test("defaults origin fields to null in FactoryRunSchema and denies status/staging/control access without falling back to leadAgentId or workspaceId", async () => {
    const legacyNoLead = makeSchemaRun({
      id: "run-legacy-plain",
      workspaceId: "ws-main",
    });
    const legacyMatchingLeadAndWorkspace = makeSchemaRun({
      id: "run-legacy-matching-lead-ws",
      workspaceId: "ws-main",
      leadAgentId: "lead-main",
      phase: "review",
      status: "ready",
    });
    const partialAgentOnly = makeSchemaRun({
      id: "run-partial-agent-only",
      workspaceId: "ws-main",
      originAgentId: "lead-main",
      originWorkspaceId: null,
    });
    const partialWorkspaceOnly = makeSchemaRun({
      id: "run-partial-workspace-only",
      workspaceId: "ws-main",
      originAgentId: null,
      originWorkspaceId: "ws-main",
    });
    const whitespaceOnlyOrigin = makeSchemaRun({
      id: "run-whitespace-origin",
      workspaceId: "ws-main",
      leadAgentId: "lead-main",
      originAgentId: "  ",
      originWorkspaceId: "\t",
    });

    assert.equal(legacyNoLead.originAgentId, null);
    assert.equal(legacyNoLead.originWorkspaceId, null);
    assert.equal(legacyNoLead.revision, 0);
    assert.equal(legacyNoLead.stopAt, null);
    assert.equal(legacyMatchingLeadAndWorkspace.leadAgentId, "lead-main");
    assert.equal(legacyMatchingLeadAndWorkspace.originAgentId, null);
    assert.equal(legacyMatchingLeadAndWorkspace.originWorkspaceId, null);

    const legacyRuns = [
      legacyNoLead,
      legacyMatchingLeadAndWorkspace,
      partialAgentOnly,
      partialWorkspaceOnly,
      whitespaceOnlyOrigin,
    ];
    const harness = createOwnershipHarness({ runs: legacyRuns });
    const callerCtx = makeToolContext("lead-main", "ws-main");

    const listRes = await harness.tools.status.execute({}, callerCtx);
    assert.equal(listRes.isError, undefined);
    assert.deepEqual(decodeJson(listRes.text), {
      ok: true,
      count: 0,
      total: 0,
      hasMore: false,
      nextOffset: null,
      runs: [],
    });

    const pagedLegacyRes = await harness.tools.status.execute({ offset: 2 }, callerCtx);
    assert.equal(pagedLegacyRes.isError, undefined);
    assert.deepEqual(decodeJson(pagedLegacyRes.text), {
      ok: true,
      count: 0,
      total: 0,
      hasMore: false,
      nextOffset: null,
      runs: [],
    });

    for (const run of legacyRuns) {
      const targetedStatus = await harness.tools.status.execute({ runId: run.id }, callerCtx);
      assert.equal(targetedStatus.isError, true, `${run.id} must be rejected on targeted status`);

      const stagingRes = await harness.tools.staging.execute({ runId: run.id }, callerCtx);
      assert.equal(stagingRes.isError, true, `${run.id} must be rejected on staging`);

      const controlRes = await harness.tools.control.execute(
        { runId: run.id, expectedRevision: run.revision, action: "stop" },
        callerCtx,
      );
      assert.equal(controlRes.isError, true, `${run.id} must be rejected on control`);
    }

    assert.equal(harness.stagingCalls.length, 0);
    assert.deepEqual(
      harness.runs.map((run) => ({ id: run.id, revision: run.revision, status: run.status })),
      legacyRuns.map((run) => ({ id: run.id, revision: run.revision, status: run.status })),
    );
  });
});

describe("conversation ownership: cross-conversation forged control and launch inputs", () => {
  test("strips forged identity fields at FactoryControlInputSchema level and rejects invalid revisions or blank runId with zero handler calls", async () => {
    const parsed = FactoryControlInputSchema.parse({
      runId: "  run-owned-a  ",
      expectedRevision: 5,
      action: "approve",
      feedback: "  ship it  ",
      answers: { q1: "yes" },
      originAgentId: "lead-A",
      originWorkspaceId: "ws-A",
      sourceAgentId: "lead-A",
      workspaceId: "ws-A",
      leadAgentId: "lead-A",
    } as Record<string, unknown>);

    assert.deepEqual(parsed, {
      runId: "run-owned-a",
      expectedRevision: 5,
      action: "approve",
      feedback: "ship it",
      answers: { q1: "yes" },
    });
    assert.equal("originAgentId" in parsed, false);
    assert.equal("originWorkspaceId" in parsed, false);
    assert.equal("sourceAgentId" in parsed, false);
    assert.equal("workspaceId" in parsed, false);
    assert.equal("leadAgentId" in parsed, false);

    assert.equal(
      FactoryControlInputSchema.safeParse({ runId: "run-1", expectedRevision: 1.5, action: "pause" }).success,
      false,
    );
    assert.equal(
      FactoryControlInputSchema.safeParse({ runId: "   ", expectedRevision: 0, action: "pause" }).success,
      false,
    );

    const harness = createOwnershipHarness({
      runs: [makeSchemaRun({ id: "run-owned-a", revision: 5, originAgentId: "lead-A", originWorkspaceId: "ws-A" })],
    });
    const callerCtx = makeToolContext("lead-A", "ws-A");

    const invalidInputs = [
      { runId: "   ", expectedRevision: 5, action: "pause" },
      { runId: "run-owned-a", expectedRevision: 1.5, action: "pause" },
      { runId: "run-owned-a", expectedRevision: Number.NaN, action: "pause" },
      { runId: "run-owned-a", expectedRevision: Number.POSITIVE_INFINITY, action: "pause" },
    ];
    for (const invalid of invalidInputs) {
      const res = await harness.tools.control.execute(invalid as never, callerCtx);
      assert.equal(res.isError, true);
    }
    assert.equal(harness.controlCalls.length, 0);
  });

  test("binds every factory_control action strictly to caller context so cross-conversation forged parameters cannot mutate Session A's run", async () => {
    const runOwnedByA = makeSchemaRun({
      id: "run-session-a",
      revision: 6,
      phase: "review",
      status: "ready",
      originAgentId: "lead-A",
      originWorkspaceId: "ws-A",
      leadAgentId: "lead-A",
      workspaceId: "ws-A",
    });

    const harness = createOwnershipHarness({ runs: [runOwnedByA] });
    const sessionBCtx = makeToolContext("lead-B", "ws-B");

    for (const action of FACTORY_CONVERSATION_ACTIONS) {
      const res = await harness.tools.control.execute(
        {
          runId: "run-session-a",
          expectedRevision: 6,
          action,
          feedback: "   ",
          answers: { "  ": "ignored", q1: "   " },
          originAgentId: "lead-A",
          originWorkspaceId: "ws-A",
          sourceAgentId: "lead-A",
          workspaceId: "ws-A",
          leadAgentId: "lead-A",
        } as never,
        sessionBCtx,
      );
      assert.equal(res.isError, true, `cross-conversation forged action "${action}" must fail`);
      const lastCall = harness.controlCalls[harness.controlCalls.length - 1];
      assert.ok(lastCall);
      assert.deepEqual(lastCall.input, {
        runId: "run-session-a",
        expectedRevision: 6,
        originAgentId: "lead-B",
        originWorkspaceId: "ws-B",
        action,
      });
      assert.equal(lastCall.paseo, sessionBCtx.paseo);
    }

    assert.equal(harness.controlCalls.length, FACTORY_CONVERSATION_ACTIONS.length);
    assert.equal(harness.runs[0]?.revision, 6);
    assert.equal(harness.runs[0]?.phase, "review");
    assert.equal(harness.runs[0]?.status, "ready");
  });

  test("ignores forged origin/workspace fields in factory_launch_autopilot and binds run origin from caller context", async () => {
    const harness = createOwnershipHarness({ runs: [] });
    const sessionBCtx = makeToolContext("lead-B", "ws-B");

    const launchRes = await harness.tools.launch.execute(
      {
        title: "Isolated launch",
        requirement: "Launch under caller B",
        planSummary: "Plan under caller B",
        steps: ["Step 1"],
        acceptance: ["Check 1"],
        workspaceId: "ws-A",
        sourceAgentId: "lead-A",
        originAgentId: "lead-A",
        originWorkspaceId: "ws-A",
      } as never,
      sessionBCtx,
    );

    assert.equal(launchRes.isError, undefined);
    assert.equal(harness.launchCalls.length, 1);
    assert.equal(harness.launchCalls[0]?.sourceAgentId, "lead-B");
    assert.equal(harness.launchCalls[0]?.workspaceId, "ws-B");
    assert.equal(harness.runs[0]?.originAgentId, "lead-B");
    assert.equal(harness.runs[0]?.originWorkspaceId, "ws-B");
  });
});

describe("conversation ownership: staging rejection guarantees zero onDeployStaging calls", () => {
  test("never invokes onDeployStaging across every rejection path and short-circuits before onGetStatus on invalid identity or blank runId", async () => {
    const ownedRun = makeSchemaRun({
      id: "run-owned-ready",
      revision: 8,
      phase: "review",
      status: "ready",
      originAgentId: "lead-main",
      originWorkspaceId: "ws-main",
    });
    const wrongWorkspaceRun = makeSchemaRun({
      id: "run-wrong-ws",
      revision: 3,
      originAgentId: "lead-main",
      originWorkspaceId: "ws-other",
    });
    const wrongAgentRun = makeSchemaRun({
      id: "run-wrong-agent",
      revision: 3,
      originAgentId: "lead-other",
      originWorkspaceId: "ws-main",
    });
    const legacyRun = makeSchemaRun({
      id: "run-legacy",
      revision: 3,
      leadAgentId: "lead-main",
      workspaceId: "ws-main",
    });
    const partialOriginRun = makeSchemaRun({
      id: "run-partial-origin",
      revision: 3,
      originAgentId: "lead-main",
      originWorkspaceId: null,
    });

    let failStatusLookup = false;
    let returnMismatchedRun = false;
    const allRuns = [ownedRun, wrongWorkspaceRun, wrongAgentRun, legacyRun, partialOriginRun];

    const harness = createOwnershipHarness({
      runs: allRuns,
      getStatusImpl: async (runId) => {
        if (failStatusLookup) {
          throw new Error("Status backend unavailable");
        }
        if (returnMismatchedRun) {
          return [ownedRun];
        }
        return allRuns.filter((run) => run.id === runId);
      },
    });
    const callerCtx = makeToolContext("lead-main", "ws-main");

    const preLookupRejections = [
      await harness.tools.staging.execute({ runId: ownedRun.id }, makeToolContext("   ", "ws-main")),
      await harness.tools.staging.execute({ runId: ownedRun.id }, makeToolContext("lead-main", null)),
      await harness.tools.staging.execute({ runId: ownedRun.id }, makeToolContext("lead-main", "   ")),
      await harness.tools.staging.execute({ runId: "   " }, callerCtx),
    ];
    for (const res of preLookupRejections) {
      assert.equal(res.isError, true);
    }
    assert.equal(harness.statusCalls.length, 0);
    assert.equal(harness.stagingCalls.length, 0);

    const ownershipRejections = [
      await harness.tools.staging.execute({ runId: "run-nonexistent" }, callerCtx),
      await harness.tools.staging.execute({ runId: wrongWorkspaceRun.id }, callerCtx),
      await harness.tools.staging.execute({ runId: wrongAgentRun.id }, callerCtx),
      await harness.tools.staging.execute({ runId: legacyRun.id }, callerCtx),
      await harness.tools.staging.execute({ runId: partialOriginRun.id }, callerCtx),
    ];
    for (const res of ownershipRejections) {
      assert.equal(res.isError, true);
      assert.deepEqual(res.structuredContent, { ok: false, error: res.text });
    }

    returnMismatchedRun = true;
    const mismatchedIdRes = await harness.tools.staging.execute(
      { runId: "run-different-id" },
      callerCtx,
    );
    assert.equal(mismatchedIdRes.isError, true);
    assert.match(mismatchedIdRes.text ?? "", /未找到工厂任务/);
    returnMismatchedRun = false;

    failStatusLookup = true;
    const statusThrowRes = await harness.tools.staging.execute({ runId: ownedRun.id }, callerCtx);
    assert.equal(statusThrowRes.isError, true);
    assert.match(statusThrowRes.text ?? "", /Status backend unavailable/);
    failStatusLookup = false;

    assert.equal(harness.stagingCalls.length, 0);
  });

  test("trims optional staging arguments and reflects non-ready deployment status with updated revision", async () => {
    const ownedRun = makeSchemaRun({
      id: "run-stage-trim",
      revision: 9,
      phase: "review",
      status: "ready",
      originAgentId: "lead-main",
      originWorkspaceId: "ws-main",
    });

    const harness = createOwnershipHarness({
      runs: [ownedRun],
      stagingDeployment: {
        status: "failed",
        source: "remote-docker",
        url: null,
        note: "container healthcheck failed",
        updatedAt: "2026-12-17T08:40:00.000Z",
      },
    });

    const res = await harness.tools.staging.execute(
      {
        runId: "  run-stage-trim  ",
        stagingEnvId: "  staging-eu  ",
        repoId: "   ",
      },
      makeToolContext("lead-main", "ws-main"),
    );

    assert.equal(res.isError, undefined);
    assert.deepEqual(harness.stagingCalls, [
      { runId: "run-stage-trim", stagingEnvId: "staging-eu", repoId: undefined },
    ]);
    const decoded = decodeJson(res.text);
    assert.equal(decoded.ok, false);
    assert.equal(decoded.runId, "run-stage-trim");
    assert.equal(decoded.revision, 10);
    assert.equal(decoded.stagingEnvName, "staging-eu");
    assert.deepEqual(res.structuredContent, decoded);
  });
});

describe("conversation ownership: mixed queue full filtering, pagination isolation, and revision tracking", () => {
  test("filters interleaved foreign/wrong-workspace/legacy runs BEFORE applying pagination and preserves exact revisions", async () => {
    const ownedRuns: FactoryRun[] = Array.from({ length: 12 }, (_, idx) => {
      const stopAtCycle: Array<FactoryStopAt | null> = ["preview", "pr", "merge", null];
      return makeSchemaRun({
        id: `run-owned-${idx + 1}`,
        revision: idx === 0 ? 0 : idx * 3 + 1,
        title: `Owned task ${idx + 1}`,
        phase: idx % 2 === 0 ? "build" : "review",
        status: idx % 2 === 0 ? "running" : "ready",
        stopAt: stopAtCycle[idx % stopAtCycle.length],
        originAgentId: "lead-main",
        originWorkspaceId: "ws-main",
        ...(idx === 2
          ? {
              projectGroupName: "core-suite",
              repos: [
                {
                  projectId: "proj-api",
                  projectName: "api",
                  alias: "api",
                  role: "backend",
                  order: 0,
                  workspaceId: "ws-api",
                  workspaceName: "api-wt",
                  cwd: "/tmp/factory-ownership-test/api",
                  branch: "factory/api-3",
                },
                {
                  projectId: "proj-web",
                  projectName: "web",
                  alias: "web",
                  role: "frontend",
                  order: 1,
                  workspaceId: "ws-web",
                  workspaceName: "web-wt",
                  cwd: "/tmp/factory-ownership-test/web",
                  branch: "factory/web-3",
                },
              ],
            }
          : {}),
      });
    });

    const rawRunWithoutRevision = {
      ...ownedRuns[0]!,
      id: "run-owned-missing-rev",
      revision: undefined,
      stopAt: "unexpected-mode",
    } as unknown as FactoryRun;

    const noiseRuns: FactoryRun[] = [
      makeSchemaRun({
        id: "noise-wrong-ws",
        revision: 41,
        originAgentId: "lead-main",
        originWorkspaceId: "ws-foreign",
      }),
      makeSchemaRun({
        id: "noise-wrong-agent",
        revision: 42,
        originAgentId: "lead-foreign",
        originWorkspaceId: "ws-main",
      }),
      makeSchemaRun({
        id: "noise-both-foreign",
        revision: 43,
        originAgentId: "lead-other",
        originWorkspaceId: "ws-other",
      }),
      makeSchemaRun({
        id: "noise-legacy",
        revision: 44,
        leadAgentId: "lead-main",
        workspaceId: "ws-main",
      }),
      makeSchemaRun({
        id: "noise-partial-agent",
        revision: 45,
        originAgentId: "lead-main",
        originWorkspaceId: null,
      }),
      makeSchemaRun({
        id: "noise-partial-ws",
        revision: 46,
        originAgentId: null,
        originWorkspaceId: "ws-main",
      }),
    ];

    const mixedQueue: FactoryRun[] = [
      noiseRuns[0]!,
      noiseRuns[1]!,
      rawRunWithoutRevision,
      noiseRuns[2]!,
      ownedRuns[0]!,
      ownedRuns[1]!,
      noiseRuns[3]!,
      ownedRuns[2]!,
      ownedRuns[3]!,
      ownedRuns[4]!,
      noiseRuns[4]!,
      ownedRuns[5]!,
      ownedRuns[6]!,
      ownedRuns[7]!,
      noiseRuns[5]!,
      ownedRuns[8]!,
      ownedRuns[9]!,
      ownedRuns[10]!,
      ownedRuns[11]!,
    ];

    const harness = createOwnershipHarness({ runs: mixedQueue });
    const callerCtx = makeToolContext("lead-main", "ws-main");

    const res = await harness.tools.status.execute({}, callerCtx);
    assert.equal(res.isError, undefined);
    const decoded = decodeJson(res.text) as {
      ok: boolean;
      count: number;
      total: number;
      hasMore: boolean;
      nextOffset: number | null;
      runs: Array<{
        id: string;
        revision: number;
        stopAt: FactoryStopAt | null;
        projectGroupName?: string;
        repos?: Array<{ alias: string; branch: string | null }>;
      }>;
    };

    assert.deepEqual(res.structuredContent, decoded);
    assert.equal(decoded.ok, true);
    assert.equal(decoded.count, 10);
    assert.equal(decoded.total, 13);
    assert.equal(decoded.hasMore, true);
    assert.equal(decoded.nextOffset, 10);
    assert.equal(decoded.runs.length, 10);

    assert.deepEqual(
      decoded.runs.map((item) => ({
        id: item.id,
        revision: item.revision,
        stopAt: item.stopAt,
      })),
      [
        { id: "run-owned-missing-rev", revision: 0, stopAt: null },
        { id: "run-owned-1", revision: 0, stopAt: "preview" },
        { id: "run-owned-2", revision: 4, stopAt: "pr" },
        { id: "run-owned-3", revision: 7, stopAt: "merge" },
        { id: "run-owned-4", revision: 10, stopAt: null },
        { id: "run-owned-5", revision: 13, stopAt: "preview" },
        { id: "run-owned-6", revision: 16, stopAt: "pr" },
        { id: "run-owned-7", revision: 19, stopAt: "merge" },
        { id: "run-owned-8", revision: 22, stopAt: null },
        { id: "run-owned-9", revision: 25, stopAt: "preview" },
      ],
    );

    const multiRepoItem = decoded.runs.find((item) => item.id === "run-owned-3");
    assert.equal(multiRepoItem?.projectGroupName, "core-suite");
    assert.deepEqual(
      multiRepoItem?.repos?.map((repo) => ({ alias: repo.alias, branch: repo.branch })),
      [
        { alias: "api", branch: "factory/api-3" },
        { alias: "web", branch: "factory/web-3" },
      ],
    );

    const foreignCtx = makeToolContext("lead-foreign", "ws-main");
    const foreignRes = await harness.tools.status.execute({}, foreignCtx);
    assert.equal(foreignRes.isError, undefined);
    const foreignDecoded = decodeJson(foreignRes.text) as {
      count: number;
      total: number;
      hasMore: boolean;
      nextOffset: number | null;
      runs: Array<{ id: string; revision: number }>;
    };
    assert.equal(foreignDecoded.count, 1);
    assert.equal(foreignDecoded.total, 1);
    assert.equal(foreignDecoded.hasMore, false);
    assert.equal(foreignDecoded.nextOffset, null);
    assert.deepEqual(
      foreignDecoded.runs.map((item) => ({ id: item.id, revision: item.revision })),
      [{ id: "noise-wrong-agent", revision: 42 }],
    );

    const page2Res = await harness.tools.status.execute({ offset: decoded.nextOffset ?? 0 }, callerCtx);
    assert.equal(page2Res.isError, undefined);
    const page2 = decodeJson(page2Res.text) as typeof decoded;
    assert.deepEqual(page2Res.structuredContent, page2);
    assert.equal(page2.ok, true);
    assert.equal(page2.count, 3);
    assert.equal(page2.total, 13);
    assert.equal(page2.hasMore, false);
    assert.equal(page2.nextOffset, null);
    assert.deepEqual(
      page2.runs.map((item) => ({
        id: item.id,
        revision: item.revision,
        stopAt: item.stopAt,
      })),
      [
        { id: "run-owned-10", revision: 28, stopAt: "pr" },
        { id: "run-owned-11", revision: 31, stopAt: "merge" },
        { id: "run-owned-12", revision: 34, stopAt: null },
      ],
    );

    const allCollectedIds = [...decoded.runs, ...page2.runs].map((item) => item.id);
    assert.equal(allCollectedIds.length, 13);
    for (const noise of noiseRuns) {
      assert.equal(
        allCollectedIds.includes(noise.id),
        false,
        `paginated listing must never leak non-owned run ${noise.id}`,
      );
    }

    for (const pastOffset of [13, 25]) {
      const beyondRes = await harness.tools.status.execute({ offset: pastOffset }, callerCtx);
      assert.equal(beyondRes.isError, undefined);
      assert.deepEqual(decodeJson(beyondRes.text), {
        ok: true,
        count: 0,
        total: 13,
        hasMore: false,
        nextOffset: null,
        runs: [],
      });
    }

    const foreignPage2Res = await harness.tools.status.execute({ offset: 1 }, foreignCtx);
    assert.equal(foreignPage2Res.isError, undefined);
    assert.deepEqual(decodeJson(foreignPage2Res.text), {
      ok: true,
      count: 0,
      total: 1,
      hasMore: false,
      nextOffset: null,
      runs: [],
    });

    const wrongWsCtx = makeToolContext("lead-main", "ws-foreign");
    const wrongWsPageRes = await harness.tools.status.execute({ offset: 0 }, wrongWsCtx);
    assert.equal(wrongWsPageRes.isError, undefined);
    const wrongWsDecoded = decodeJson(wrongWsPageRes.text) as {
      count: number;
      total: number;
      hasMore: boolean;
      nextOffset: number | null;
      runs: Array<{ id: string; revision: number }>;
    };
    assert.equal(wrongWsDecoded.count, 1);
    assert.equal(wrongWsDecoded.total, 1);
    assert.equal(wrongWsDecoded.hasMore, false);
    assert.equal(wrongWsDecoded.nextOffset, null);
    assert.deepEqual(
      wrongWsDecoded.runs.map((item) => ({ id: item.id, revision: item.revision })),
      [{ id: "noise-wrong-ws", revision: 41 }],
    );

    for (const forbiddenRunId of ["noise-wrong-ws", "noise-wrong-agent", "noise-legacy", "noise-partial-agent"]) {
      const forbiddenWithOffset = await harness.tools.status.execute(
        { runId: forbiddenRunId, offset: 10 },
        callerCtx,
      );
      assert.equal(
        forbiddenWithOffset.isError,
        true,
        `offset must not bypass ownership rejection for ${forbiddenRunId}`,
      );
    }

    const statusCallsBeforeInvalidOffsets = harness.statusCalls.length;
    for (const badOffset of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      const badRes = await harness.tools.status.execute({ offset: badOffset }, callerCtx);
      assert.equal(badRes.isError, true);
      assert.match(badRes.text ?? "", /offset/);
    }
    assert.equal(harness.statusCalls.length, statusCallsBeforeInvalidOffsets);
  });

  test("tracks monotonic revision across launch, status, control, stale-revision rejection, and staging within the same conversation", async () => {
    const harness = createOwnershipHarness({ runs: [] });
    const callerCtx = makeToolContext("lead-flow", "ws-flow");

    const launchRes = await harness.tools.launch.execute(
      {
        title: "End-to-end revision check",
        requirement: "Verify revision propagation",
        planSummary: "Track revision across tools",
        steps: ["Launch", "Control", "Stage"],
        acceptance: ["Revision increments monotonically"],
        stopAt: "pr",
      },
      callerCtx,
    );
    assert.equal(launchRes.isError, undefined);
    const launched = decodeJson(launchRes.text);
    const runId = launched.runId as string;
    assert.equal(launched.revision, 1);
    assert.equal(launched.stopAt, "pr");

    const pauseRes = await harness.tools.control.execute(
      { runId, expectedRevision: 1, action: "pause" },
      callerCtx,
    );
    assert.equal(pauseRes.isError, undefined);
    assert.equal(decodeJson(pauseRes.text).revision, 2);

    const staleControlRes = await harness.tools.control.execute(
      { runId, expectedRevision: 1, action: "resume" },
      callerCtx,
    );
    assert.equal(staleControlRes.isError, true);
    assert.match(staleControlRes.text ?? "", /v2/);

    const statusAfterPause = await harness.tools.status.execute({ runId }, callerCtx);
    assert.equal(statusAfterPause.isError, undefined);
    const statusDecoded = decodeJson(statusAfterPause.text) as {
      count: number;
      total: number;
      hasMore: boolean;
      nextOffset: number | null;
      runs: Array<{ id: string; revision: number; status: string }>;
    };
    assert.equal(statusDecoded.count, 1);
    assert.equal(statusDecoded.total, 1);
    assert.equal(statusDecoded.hasMore, false);
    assert.equal(statusDecoded.nextOffset, null);
    assert.equal(statusDecoded.runs[0]?.revision, 2);
    assert.equal(statusDecoded.runs[0]?.status, "interrupted");

    const stagingRes = await harness.tools.staging.execute({ runId }, callerCtx);
    assert.equal(stagingRes.isError, undefined);
    assert.equal(decodeJson(stagingRes.text).revision, 3);

    const finalStatus = await harness.tools.status.execute({}, callerCtx);
    assert.equal(finalStatus.isError, undefined);
    const finalDecoded = decodeJson(finalStatus.text) as {
      count: number;
      total: number;
      hasMore: boolean;
      nextOffset: number | null;
      runs: Array<{ id: string; revision: number; stagingUrl: string | null }>;
    };
    assert.equal(finalDecoded.count, 1);
    assert.equal(finalDecoded.total, 1);
    assert.equal(finalDecoded.hasMore, false);
    assert.equal(finalDecoded.nextOffset, null);
    assert.equal(finalDecoded.runs[0]?.id, runId);
    assert.equal(finalDecoded.runs[0]?.revision, 3);
    assert.equal(finalDecoded.runs[0]?.stagingUrl, `https://staging.example.test/${runId}`);
  });
});
