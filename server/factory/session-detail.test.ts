import assert from "node:assert/strict";
import { registerLocalTs } from "../../test-support/local-ts.mjs";
import { describe, test } from "node:test";
import type { FactoryRun } from "../../shared/factory";
import type { PaseoApi } from "./profiles";

const loader = registerLocalTs();

const { FACTORY_RUN_LABEL, FACTORY_SLOT_LABEL, FactoryRunSchema } = await import("../../shared/factory");
const {
  fetchRunSessionDetail,
  isDirectRunAgent,
  resolveRunSessionSlot,
} = await import("./session-detail");
loader.deregister();

function makeRun(overrides: Record<string, unknown> = {}): FactoryRun {
  return FactoryRunSchema.parse({
    id: "run-1",
    revision: 2,
    projectId: "proj-1",
    projectName: "demo-repo",
    workspaceId: "ws-shared",
    workspaceName: "demo-workspace",
    cwd: "/tmp/demo-repo",
    executionKind: "git-code",
    worktreeIsolated: false,
    title: "Session detail access check",
    requirement: "Verify session detail authorization",
    phase: "build",
    status: "running",
    createdAt: "2026-12-17T08:00:00.000Z",
    updatedAt: "2026-12-17T08:05:00.000Z",
    ...overrides,
  });
}

type FakeAgentConfig = {
  refresh?: () => Promise<unknown>;
  refetch?: (params: { direction: string; limit: number }) => Promise<unknown>;
};

function makeFakePaseo(agents: Record<string, FakeAgentConfig>): {
  paseo: PaseoApi;
  refCalls: string[];
  refreshCalls: string[];
  refetchCalls: string[];
} {
  const refCalls: string[] = [];
  const refreshCalls: string[] = [];
  const refetchCalls: string[] = [];

  const paseo = {
    agents: {
      ref(agentId: string) {
        refCalls.push(agentId);
        const entry = agents[agentId];
        return {
          async refresh() {
            refreshCalls.push(agentId);
            if (!entry?.refresh) {
              throw new Error(`agent ${agentId} not found`);
            }
            return entry.refresh();
          },
          timeline: {
            async refetch(params: { direction: string; limit: number }) {
              refetchCalls.push(agentId);
              if (entry?.refetch) {
                return entry.refetch(params);
              }
              return {
                agent: {
                  id: agentId,
                  status: "idle",
                  provider: "codex",
                  model: "gpt-5.4",
                  title: `会话 ${agentId}`,
                  updatedAt: "2026-12-17T08:05:00.000Z",
                  lastActivityAt: "2026-12-17T08:05:00.000Z",
                  requiresAttention: false,
                  attentionReason: null,
                  lastError: null,
                },
                hasOlder: false,
                error: null,
                entries: [
                  {
                    seqStart: 1,
                    timestamp: "2026-12-17T08:04:00.000Z",
                    item: { type: "assistant_message", text: `output from ${agentId}` },
                  },
                ],
              };
            },
          },
        };
      },
    },
  } as unknown as PaseoApi;

  return { paseo, refCalls, refreshCalls, refetchCalls };
}

describe("session-detail direct binding & slot resolution", () => {
  test("allows bound internal slot agents and activeAgentId while excluding leadAgentId and originAgentId", () => {
    const run = makeRun({
      activeSlot: "builder",
      activeAgentId: "ag-active-builder",
      slotAgentIds: {
        planner: "ag-plan-1",
        builder: "ag-build-1",
        reviewer: "ag-rev-1",
      },
      leadAgentId: "ag-external-lead",
      originAgentId: "ag-origin-supervisor",
    });

    assert.equal(resolveRunSessionSlot(run, "ag-plan-1"), "planner");
    assert.equal(resolveRunSessionSlot(run, "ag-build-1"), "builder");
    assert.equal(resolveRunSessionSlot(run, "ag-rev-1"), "reviewer");
    assert.equal(resolveRunSessionSlot(run, "ag-active-builder"), "builder");

    assert.equal(isDirectRunAgent(run, "ag-plan-1"), true);
    assert.equal(isDirectRunAgent(run, "ag-build-1"), true);
    assert.equal(isDirectRunAgent(run, "ag-rev-1"), true);
    assert.equal(isDirectRunAgent(run, "ag-active-builder"), true);

    assert.equal(resolveRunSessionSlot(run, "ag-external-lead"), null);
    assert.equal(isDirectRunAgent(run, "ag-external-lead"), false);

    assert.equal(resolveRunSessionSlot(run, "ag-origin-supervisor"), null);
    assert.equal(isDirectRunAgent(run, "ag-origin-supervisor"), false);

    assert.equal(resolveRunSessionSlot(run, ""), null);
    assert.equal(isDirectRunAgent(run, "   "), false);
  });

  test("keeps historical records where leadAgentId is also a bound slot agent directly accessible", () => {
    const legacyRun = makeRun({
      slotAgentIds: {
        planner: "ag-plan-1",
        builder: "ag-build-1",
      },
      leadAgentId: "ag-build-1",
      originAgentId: null,
    });

    assert.equal(resolveRunSessionSlot(legacyRun, "ag-build-1"), "builder");
    assert.equal(isDirectRunAgent(legacyRun, "ag-build-1"), true);
  });

  test("resolves historical bound slot agents from agent_bound events without substring or non-slot spoofing", () => {
    const legacyRun = makeRun({
      slotAgentIds: { builder: "ag-build-2" },
      activeSlot: null,
      activeAgentId: null,
      leadAgentId: "ag-plan-legacy",
      originAgentId: null,
      events: [
        {
          id: "e1",
          at: "2026-12-17T08:01:00.000Z",
          phase: "prepare",
          slot: "planner",
          kind: "agent_bound",
          detail: "已分配会话 ag-plan-legacy",
        },
        {
          id: "e2",
          at: "2026-12-17T08:02:00.000Z",
          phase: "build",
          slot: "builder",
          kind: "agent_bound",
          detail: "已分配会话 ag-build-10",
        },
        {
          id: "e3",
          at: "2026-12-17T08:03:00.000Z",
          phase: "prepare",
          slot: "user",
          kind: "agent_bound",
          detail: "已分配会话 ag-user-fake",
        },
      ],
    });

    assert.equal(resolveRunSessionSlot(legacyRun, "ag-plan-legacy"), "planner");
    assert.equal(isDirectRunAgent(legacyRun, "ag-plan-legacy"), true);

    assert.equal(resolveRunSessionSlot(legacyRun, "ag-build-10"), "builder");
    assert.equal(isDirectRunAgent(legacyRun, "ag-build-10"), true);

    assert.equal(resolveRunSessionSlot(legacyRun, "ag-build-1"), null);
    assert.equal(isDirectRunAgent(legacyRun, "ag-build-1"), false);

    assert.equal(resolveRunSessionSlot(legacyRun, "ag-user-fake"), null);
    assert.equal(isDirectRunAgent(legacyRun, "ag-user-fake"), false);
  });
});

describe("fetchRunSessionDetail access control", () => {
  test("authorizes exact historical dispatch ids but never the origin, even if dispatched", async () => {
    const dispatch = {
      executionId: "exec-1", agentId: "build-10", slot: "builder", requirementRevision: 1,
      reworkRound: 1, profileId: "dev", role: "开发", provider: "codex", model: "test",
      modeId: null, effort: null, observedModel: null, observedEffort: null, reason: "返工",
      complexity: "routine", quotaPct: null, startedAt: "2026-12-17T08:00:00.000Z",
    };
    const run = makeRun({
      originAgentId: "origin", slotAgentIds: { builder: "current" },
      dispatches: [
        dispatch,
        { ...dispatch, executionId: "exec-2", agentId: "advisor", advisory: true, slot: "reviewer" },
        { ...dispatch, executionId: "exec-3", agentId: "origin" },
      ],
    });
    const mock = makeFakePaseo({});
    for (const [id, slot] of [["build-10", "builder"], ["advisor", "reviewer"]]) {
      assert.equal(resolveRunSessionSlot(run, id), slot);
      assert.equal(isDirectRunAgent(run, id), true);
      assert.equal((await fetchRunSessionDetail(run, id, mock.paseo)).slot, slot);
    }
    assert.deepEqual(mock.refreshCalls, []);
    for (const id of [" origin ", "build-1"]) {
      assert.equal(resolveRunSessionSlot(run, id), null);
      assert.equal(isDirectRunAgent(run, id), false);
      await assert.rejects(fetchRunSessionDetail(run, id, mock.paseo), /不属于/);
    }
    assert.deepEqual(mock.refCalls, ["build-10", "advisor", "build-1"]);
    assert.deepEqual(mock.refetchCalls, ["build-10", "advisor"]);
  });

  test("rejects unrelated sessions in the same workspace for both shared and isolated runs", async () => {
    for (const worktreeIsolated of [false, true]) {
      const run = makeRun({
        id: `run-ws-${worktreeIsolated ? "iso" : "shared"}`,
        workspaceId: "ws-same",
        worktreeIsolated,
        slotAgentIds: { builder: "ag-build-1" },
      });

      const { paseo, refreshCalls, refetchCalls } = makeFakePaseo({
        "ag-unrelated-chat": {
          refresh: async () => ({
            agent: {
              id: "ag-unrelated-chat",
              workspaceId: "ws-same",
              labels: {},
            },
          }),
        },
        "ag-other-run-builder": {
          refresh: async () => ({
            agent: {
              id: "ag-other-run-builder",
              workspaceId: "ws-same",
              labels: {
                [FACTORY_RUN_LABEL]: "run-other",
                [FACTORY_SLOT_LABEL]: "builder",
              },
            },
          }),
        },
      });

      await assert.rejects(
        () => fetchRunSessionDetail(run, "ag-unrelated-chat", paseo),
        /不属于当前软件工厂任务/,
      );
      await assert.rejects(
        () => fetchRunSessionDetail(run, "ag-other-run-builder", paseo),
        /不属于当前软件工厂任务/,
      );

      assert.deepEqual(refreshCalls, ["ag-unrelated-chat", "ag-other-run-builder"]);
      assert.deepEqual(refetchCalls, []);
    }
  });

  test("rejects external origin supervisor and pre-Plan-A external leadAgentId even in the same workspace", async () => {
    const planARun = makeRun({
      id: "run-plan-a",
      workspaceId: "ws-user",
      originWorkspaceId: "ws-user",
      originAgentId: "ag-origin-sup",
      leadAgentId: "ag-origin-sup",
      slotAgentIds: { builder: "ag-build-1" },
    });

    const planAMock = makeFakePaseo({
      "ag-origin-sup": {
        refresh: async () => ({
          agent: {
            id: "ag-origin-sup",
            workspaceId: "ws-user",
            labels: {
              [FACTORY_RUN_LABEL]: "run-plan-a",
              [FACTORY_SLOT_LABEL]: "planner",
            },
          },
        }),
      },
    });

    await assert.rejects(
      () => fetchRunSessionDetail(planARun, "ag-origin-sup", planAMock.paseo),
      /不属于当前软件工厂任务/,
    );
    assert.deepEqual(planAMock.refCalls, []);
    assert.deepEqual(planAMock.refetchCalls, []);

    const legacyAutopilotRun = makeRun({
      id: "run-legacy-autopilot",
      workspaceId: "ws-user",
      originAgentId: null,
      leadAgentId: "lead-chat-user-1",
      slotAgentIds: { builder: "ag-build-1", reviewer: "ag-rev-1" },
    });

    const legacyMock = makeFakePaseo({
      "lead-chat-user-1": {
        refresh: async () => ({
          agent: {
            id: "lead-chat-user-1",
            workspaceId: "ws-user",
            labels: {},
          },
        }),
      },
    });

    await assert.rejects(
      () => fetchRunSessionDetail(legacyAutopilotRun, "lead-chat-user-1", legacyMock.paseo),
      /不属于当前软件工厂任务/,
    );
    assert.deepEqual(legacyMock.refreshCalls, ["lead-chat-user-1"]);
    assert.deepEqual(legacyMock.refetchCalls, []);
  });

  test("rejects agents missing a valid internal slot label, with non-slot labels, blank ids, or mismatched snapshot ids", async () => {
    const run = makeRun({
      id: "run-labels",
      workspaceId: "ws-1",
      slotAgentIds: { builder: "ag-build-1" },
    });

    const { paseo, refCalls, refetchCalls } = makeFakePaseo({
      "ag-no-slot": {
        refresh: async () => ({
          agent: {
            id: "ag-no-slot",
            workspaceId: "ws-1",
            labels: {
              [FACTORY_RUN_LABEL]: "run-labels",
            },
          },
        }),
      },
      "ag-supervisor-slot": {
        refresh: async () => ({
          agent: {
            id: "ag-supervisor-slot",
            workspaceId: "ws-1",
            labels: {
              [FACTORY_RUN_LABEL]: "run-labels",
              [FACTORY_SLOT_LABEL]: "supervisor",
            },
          },
        }),
      },
      "ag-mismatched-id": {
        refresh: async () => ({
          agent: {
            id: "ag-mismatched-id-other",
            workspaceId: "ws-1",
            labels: {
              [FACTORY_RUN_LABEL]: "run-labels",
              [FACTORY_SLOT_LABEL]: "builder",
            },
          },
        }),
      },
      "ag-conflict-current-matches": {
        refresh: async () => ({
          agent: {
            id: "ag-conflict-current-matches",
            workspaceId: "ws-1",
            labels: {
              [FACTORY_RUN_LABEL]: "run-labels",
              [FACTORY_SLOT_LABEL]: "builder",
              "paseo-plus.factory-v2-run": "run-other",
              "paseo-plus.factory-v2-slot": "builder",
            },
          },
        }),
      },
      "ag-conflict-legacy-matches": {
        refresh: async () => ({
          agent: {
            id: "ag-conflict-legacy-matches",
            workspaceId: "ws-1",
            labels: {
              [FACTORY_RUN_LABEL]: "run-other",
              [FACTORY_SLOT_LABEL]: "builder",
              "paseo-plus.factory-v2-run": "run-labels",
              "paseo-plus.factory-v2-slot": "builder",
            },
          },
        }),
      },
      "ag-conflict-slot": {
        refresh: async () => ({
          agent: {
            id: "ag-conflict-slot",
            workspaceId: "ws-1",
            labels: {
              [FACTORY_RUN_LABEL]: "run-labels",
              [FACTORY_SLOT_LABEL]: "builder",
              "paseo-plus.factory-v2-run": "run-labels",
              "paseo-plus.factory-v2-slot": "reviewer",
            },
          },
        }),
      },
    });

    await assert.rejects(() => fetchRunSessionDetail(run, "   ", paseo), /不属于当前软件工厂任务/);
    assert.deepEqual(refCalls, []);

    await assert.rejects(() => fetchRunSessionDetail(run, "ag-no-slot", paseo), /不属于当前软件工厂任务/);
    await assert.rejects(() => fetchRunSessionDetail(run, "ag-supervisor-slot", paseo), /不属于当前软件工厂任务/);
    await assert.rejects(() => fetchRunSessionDetail(run, "ag-mismatched-id", paseo), /不属于当前软件工厂任务/);
    await assert.rejects(() => fetchRunSessionDetail(run, "ag-conflict-current-matches", paseo), /不属于当前软件工厂任务/);
    await assert.rejects(() => fetchRunSessionDetail(run, "ag-conflict-legacy-matches", paseo), /不属于当前软件工厂任务/);
    await assert.rejects(() => fetchRunSessionDetail(run, "ag-conflict-slot", paseo), /不属于当前软件工厂任务/);
    await assert.rejects(() => fetchRunSessionDetail(run, "ag-missing", paseo), /不属于当前软件工厂任务/);
    assert.deepEqual(refetchCalls, []);
  });

  test("allows direct bound slot sessions and historical valid records via events, activeAgentId, current labels, and legacy v2 labels", async () => {
    const run = makeRun({
      id: "run-compat",
      workspaceId: "ws-run",
      slotAgentIds: {
        builder: "ag-build-current",
      },
      leadAgentId: "ag-build-current",
      originAgentId: "ag-origin-chat",
      events: [
        {
          id: "e1",
          at: "2026-12-17T08:01:00.000Z",
          phase: "prepare",
          slot: "planner",
          kind: "agent_bound",
          detail: "已分配会话 ag-plan-from-event",
        },
      ],
    });

    const historicalLeadOnlyRun = makeRun({
      id: "run-legacy-lead-only",
      workspaceId: "ws-legacy",
      activeSlot: null,
      activeAgentId: null,
      leadAgentId: "ag-legacy-planner",
      originAgentId: null,
      events: [],
    });
    delete (historicalLeadOnlyRun as Record<string, unknown>).slotAgentIds;
    delete (historicalLeadOnlyRun as Record<string, unknown>).originAgentId;

    const legacyActiveOnlyRun = makeRun({
      id: "run-legacy-active-only",
      workspaceId: "ws-legacy",
      activeSlot: null,
      activeAgentId: "ag-active-no-slot",
      leadAgentId: null,
      originAgentId: null,
      slotAgentIds: {},
    });

    const { paseo, refreshCalls, refetchCalls } = makeFakePaseo({
      "ag-build-current": {},
      "ag-plan-from-event": {},
      "ag-active-no-slot": {},
      "ag-legacy-planner": {
        refresh: async () => ({
          agent: {
            id: "ag-legacy-planner",
            workspaceId: "ws-legacy",
            labels: {
              [FACTORY_RUN_LABEL]: "run-legacy-lead-only",
              [FACTORY_SLOT_LABEL]: "planner",
            },
          },
        }),
      },
      "ag-build-labeled": {
        refresh: async () => ({
          agent: {
            id: "ag-build-labeled",
            background: true,
            workspaceId: "ws-other-old-worktree",
            labels: {
              [FACTORY_RUN_LABEL]: "run-compat",
              [FACTORY_SLOT_LABEL]: "builder",
            },
          },
        }),
      },
      "ag-rev-legacy-v2": {
        refresh: async () => ({
          agent: {
            id: "ag-rev-legacy-v2",
            workspaceId: "ws-v2",
            labels: {
              "paseo-plus.factory-v2-run": "run-compat",
              "paseo-plus.factory-v2-slot": "reviewer",
            },
          },
        }),
      },
    });

    const directDetail = await fetchRunSessionDetail(run, "ag-build-current", paseo, 50);
    assert.equal(directDetail.slot, "builder");
    assert.equal(directDetail.agentId, "ag-build-current");
    assert.equal(directDetail.entries.length, 1);
    assert.equal(directDetail.stats.assistantMessages, 1);

    const eventDetail = await fetchRunSessionDetail(run, "ag-plan-from-event", paseo, 50);
    assert.equal(eventDetail.slot, "planner");
    assert.equal(eventDetail.entries.length, 1);

    const labeledDetail = await fetchRunSessionDetail(run, "ag-build-labeled", paseo, 50);
    assert.equal(labeledDetail.slot, "builder");
    assert.equal(labeledDetail.entries.length, 1);

    const legacyV2Detail = await fetchRunSessionDetail(run, "ag-rev-legacy-v2", paseo, 50);
    assert.equal(legacyV2Detail.slot, "reviewer");
    assert.equal(legacyV2Detail.entries.length, 1);

    const legacyLeadDetail = await fetchRunSessionDetail(historicalLeadOnlyRun, "ag-legacy-planner", paseo, 50);
    assert.equal(legacyLeadDetail.slot, "planner");
    assert.equal(legacyLeadDetail.entries.length, 1);

    const legacyActiveDetail = await fetchRunSessionDetail(legacyActiveOnlyRun, "ag-active-no-slot", paseo, 50);
    assert.equal(legacyActiveDetail.slot, null);
    assert.equal(legacyActiveDetail.entries.length, 1);

    assert.deepEqual(refreshCalls, ["ag-build-labeled", "ag-rev-legacy-v2", "ag-legacy-planner"]);
    assert.deepEqual(refetchCalls, [
      "ag-build-current",
      "ag-plan-from-event",
      "ag-build-labeled",
      "ag-rev-legacy-v2",
      "ag-legacy-planner",
      "ag-active-no-slot",
    ]);
  });

  test("preserves slot and snapshot metadata when timeline refetch degrades after label authorization", async () => {
    const run = makeRun({
      id: "run-degrade",
      workspaceId: "ws-1",
      slotAgentIds: {},
    });

    const { paseo } = makeFakePaseo({
      "ag-old-reviewer": {
        refresh: async () => ({
          agent: {
            id: "ag-old-reviewer",
            title: "工厂｜独立复核·历史记录",
            status: "closed",
            provider: "claude",
            runtimeInfo: { model: "claude-sonnet-4-6" },
            labels: {
              [FACTORY_RUN_LABEL]: "run-degrade",
              [FACTORY_SLOT_LABEL]: "reviewer",
            },
          },
        }),
        refetch: async () => {
          throw new Error("timeline unavailable");
        },
      },
    });

    const detail = await fetchRunSessionDetail(run, "ag-old-reviewer", paseo);
    assert.equal(detail.slot, "reviewer");
    assert.equal(detail.title, "工厂｜独立复核·历史记录");
    assert.equal(detail.status, "closed");
    assert.equal(detail.provider, "claude");
    assert.equal(detail.model, "claude-sonnet-4-6");
    assert.equal(detail.entries.length, 0);
    assert.equal(detail.error, "timeline unavailable");
  });

  test("authorizes parallel review shard agents directly as reviewer sessions without widening origin or lead access", async () => {
    const run = makeRun({
      id: "run-parallel-shards",
      activeSlot: "reviewer",
      activeAgentId: "ag-shard-2",
      leadAgentId: "ag-external-lead",
      originAgentId: "ag-origin-sup",
      slotAgentIds: { builder: "ag-build-1", reviewer: "ag-shard-2" },
      reviewShards: [
        {
          id: "shard-1",
          executionId: "11111111-1111-4111-8111-111111111111",
          agentId: "ag-shard-1",
          workspaceId: "ws-shared",
          requirementRevision: 1,
          reworkRound: 0,
          itemIds: ["M1"],
          status: "approved",
          received: true,
          verdict: "approved",
          summary: "M1 passed",
        },
        {
          id: "shard-2",
          executionId: "22222222-2222-4222-8222-222222222222",
          agentId: "ag-shard-2",
          workspaceId: "ws-shared",
          requirementRevision: 1,
          reworkRound: 0,
          itemIds: ["M2"],
          status: "running",
          received: false,
        },
      ],
    });

    assert.equal(resolveRunSessionSlot(run, "ag-shard-1"), "reviewer");
    assert.equal(resolveRunSessionSlot(run, "ag-shard-2"), "reviewer");
    assert.equal(isDirectRunAgent(run, "ag-shard-1"), true);
    assert.equal(isDirectRunAgent(run, "ag-shard-2"), true);
    assert.equal(resolveRunSessionSlot(run, "ag-external-lead"), null);
    assert.equal(resolveRunSessionSlot(run, "ag-origin-sup"), null);

    const { paseo, refreshCalls, refetchCalls } = makeFakePaseo({});
    const shard1Detail = await fetchRunSessionDetail(run, "ag-shard-1", paseo, 40);
    assert.equal(shard1Detail.slot, "reviewer");
    assert.equal(shard1Detail.agentId, "ag-shard-1");
    assert.deepEqual(refreshCalls, []);
    assert.deepEqual(refetchCalls, ["ag-shard-1"]);
  });
});
