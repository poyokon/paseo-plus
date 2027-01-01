import assert from "node:assert/strict";
import { registerLocalTs } from "../../test-support/local-ts.mjs";
import test from "node:test";
import type { PluginSubscriptionHandle, PluginWorkspaceLayout } from "@getpaseo/plugin/client";
import type {
  FactoryCheckRun,
  FactoryDiff,
  FactoryProfileInfo,
  FactoryRun,
  FactorySnapshot,
} from "../../shared/factory";
import type { FactoryStoreClient } from "./store";

const loader = registerLocalTs();

const {
  DEFAULT_FACTORY_SETTINGS,
  FACTORY_PANEL_ID,
  FACTORY_SCREEN_ID,
  FactoryPlanSchema,
  FactoryRunSchema,
  FactorySnapshotSchema,
} = await import("../../shared/factory");
const {
  HUMAN_DELIVERY_LABELS,
  HUMAN_EXECUTION_KIND_LABELS,
  HUMAN_PHASE_LABELS,
  applyLiveAgentToSession,
  batchCleanupRows,
  buildAcceptanceProofBrief,
  buildAcceptanceSummary,
  buildArtifactStats,
  buildInboxBuckets,
  buildKanbanColumns,
  buildPhaseStepper,
  buildPlanDecisionBrief,
  buildRunProgress,
  buildRunSessions,
  buildSessionTree, systemAuditEvents,
  buildTriageQueue,
  detectRunStall,
  formatCompactTime,
  formatDurationMs,
  latestProgressLabel,
  parseSessionSelectionId,
  patchFactorySettings,
  pickWorkspaceRun,
  primaryConversationAgentId,
  resolveExternalPrUiState,
  resolveSelectedRunId,
  resolveWorkbenchSelection,
  runProjectDisplayLabel,
  runStatusBadge,
  runTitle,
  safeUrl,
  sessionSelectionId,
  slotBindingSummary,
  summarizeParallelReview,
  summarizeSidebarIndicators,
  summarizeWorkspaceBadge,
  workbenchRunOverview,
} = await import("./model");
const {
  createFactoryStore,
  factoryPanelRunId,
  openFactoryPanel,
} = await import("./store");
loader.deregister();

const T1 = "2026-04-01T10:00:00Z";
const T2 = "2026-04-01T11:00:00Z";
const T3 = "2026-04-01T12:00:00Z";
const T4 = "2026-04-01T13:00:00Z";

function makeRun(id: string, overrides: Partial<FactoryRun> = {}): FactoryRun {
  return FactoryRunSchema.parse({
    id,
    revision: 1,
    projectId: "proj-1",
    projectName: "Alpha",
    workspaceId: "ws-1",
    workspaceName: "alpha-wt",
    cwd: "/tmp/alpha-wt",
    branch: "factory/alpha-task",
    baseSha: "abcdef1234567890",
    title: `Task ${id}`,
    requirement: "Implement clean minimal workbench",
    phase: "build",
    status: "running",
    plan: null,
    planAnswers: {},
    build: null,
    checkRuns: [],
    preview: null,
    review: null,
    reworkRound: 0,
    maxRework: 2,
    activeSlot: "builder",
    activeAgentId: null,
    lastError: null,
    delivery: null,
    events: [],
    createdAt: T1,
    updatedAt: T1,
    completedAt: null,
    ...overrides,
  });
}

function makeCheck(id: string, overrides: Partial<FactoryCheckRun> = {}): FactoryCheckRun {
  return {
    id,
    command: "npm test",
    kind: "test",
    exitCode: 0,
    passed: 12,
    failed: 0,
    skipped: 0,
    durationMs: 1200,
    summary: "12 passed",
    logUrl: "http://127.0.0.1:4100/logs/test.log",
    at: T2,
    source: "local-host",
    ...overrides,
  };
}

function makeSnapshot(runs: FactoryRun[], overrides: Partial<FactorySnapshot> = {}): FactorySnapshot {
  return FactorySnapshotSchema.parse({
    runs,
    profiles: [],
    slotBindings: { planner: null, builder: null, reviewer: null },
    settings: DEFAULT_FACTORY_SETTINGS,
    updatedAt: T2,
    ...overrides,
  });
}

test("buildTriageQueue groups runs into needsYou, active, and completed", () => {
  const planWait = makeRun("plan-wait", { phase: "prepare", status: "needs_input", updatedAt: T2 });
  const acceptWait = makeRun("accept-wait", { phase: "review", status: "ready", updatedAt: T4 });
  const failed = makeRun("failed", { phase: "build", status: "failed", updatedAt: T4 });
  const interrupted = makeRun("interrupted", { phase: "build", status: "interrupted", updatedAt: T3 });
  const activeNew = makeRun("active-new", { phase: "build", status: "running", updatedAt: T4 });
  const activeOld = makeRun("active-old", { phase: "prepare", status: "running", updatedAt: T2 });
  const done = makeRun("done", { phase: "done", status: "done", updatedAt: T3 });
  const canceled = makeRun("canceled", { phase: "canceled", status: "canceled", updatedAt: T4 });

  const queue = buildTriageQueue([done, activeOld, interrupted, planWait, canceled, failed, activeNew, acceptWait]);

  assert.deepEqual(
    queue.needsYou.map((run) => run.id),
    ["accept-wait", "plan-wait", "failed", "interrupted"],
  );
  assert.deepEqual(
    queue.active.map((run) => run.id),
    ["active-new", "active-old"],
  );
  assert.deepEqual(
    queue.completed.map((run) => run.id),
    ["canceled", "done"],
  );

  assert.equal(queue.groups[0].title, "等你处理");
  assert.equal(queue.groups[0].defaultCollapsed, false);
  assert.equal(queue.groups[1].title, "正在做");
  assert.equal(queue.groups[1].defaultCollapsed, false);
  assert.equal(queue.groups[2].title, "已完成");
  assert.equal(queue.groups[2].defaultCollapsed, true);

  assert.deepEqual(queue.counts, {
    total: 8,
    needsYou: 4,
    active: 2,
    completed: 2,
    matched: 8,
  });

  const onlyCompleted = buildTriageQueue([done, canceled]);
  assert.equal(onlyCompleted.groups[2].defaultCollapsed, false);
});

test("buildTriageQueue filters across title, projectName, branch, and requirement fields", () => {
  const runA = makeRun("run-a", {
    title: "Fix OAuth login",
    projectName: "Gateway",
    branch: "factory/oauth-refresh",
    requirement: "Handle expired JWT tokens gracefully",
    phase: "prepare",
    status: "needs_input",
  });
  const runB = makeRun("run-b", {
    title: "Refactor billing",
    projectName: "Payments",
    branch: "factory/stripe-sync",
    requirement: "Retry webhook delivery",
    phase: "build",
    status: "running",
  });

  const byBranchAndReq = buildTriageQueue([runA, runB], "  OAUTH   jwt  ");
  assert.deepEqual(byBranchAndReq.needsYou.map((r) => r.id), ["run-a"]);
  assert.deepEqual(byBranchAndReq.active.map((r) => r.id), []);

  const byProject = buildTriageQueue([runA, runB], "gateway");
  assert.deepEqual(byProject.needsYou.map((r) => r.id), ["run-a"]);

  const byBranch = buildTriageQueue([runA, runB], "stripe-sync");
  assert.deepEqual(byBranch.active.map((r) => r.id), ["run-b"]);
  assert.equal(byBranch.counts.total, 2);
  assert.equal(byBranch.counts.matched, 1);
});

test("resolveSelectedRunId never hijacks selection during live phase transitions or peer updates", () => {
  const runA = makeRun("run-a", { phase: "build", status: "running", updatedAt: T1 });
  const runB = makeRun("run-b", { phase: "build", status: "running", updatedAt: T2 });

  const initialQueue = buildTriageQueue([runA, runB]);
  assert.equal(resolveSelectedRunId(null, [runA, runB], initialQueue), "run-b");

  const runAUrgent = makeRun("run-a", { phase: "review", status: "ready", updatedAt: T4, revision: 5 });
  const urgentQueue = buildTriageQueue([runAUrgent, runB]);
  assert.equal(urgentQueue.needsYou[0]?.id, "run-a");
  assert.equal(resolveSelectedRunId("run-b", [runAUrgent, runB], urgentQueue), "run-b");

  const runBApproved = makeRun("run-b", { phase: "build", status: "running", updatedAt: T3, revision: 2 });
  const runBDone = makeRun("run-b", { phase: "done", status: "done", updatedAt: T4, revision: 6 });
  assert.equal(
    resolveSelectedRunId("run-b", [runAUrgent, runBApproved], buildTriageQueue([runAUrgent, runBApproved])),
    "run-b",
  );
  assert.equal(
    resolveSelectedRunId("run-b", [runAUrgent, runBDone], buildTriageQueue([runAUrgent, runBDone])),
    "run-b",
  );

  const afterDelete = [runB];
  const afterDeleteQueue = buildTriageQueue(afterDelete);
  assert.equal(resolveSelectedRunId("run-a", afterDelete, afterDeleteQueue), "run-b");
  assert.equal(resolveSelectedRunId("missing", [], buildTriageQueue([])), null);
});

test("buildPhaseStepper produces exactly 3 crisp steps across all phases, slots, rework and terminal states", () => {
  const prepareWait = buildPhaseStepper(
    makeRun("s1", { phase: "prepare", status: "needs_input", activeSlot: null }),
  );
  assert.equal(prepareWait.length, 3);
  assert.deepEqual(
    prepareWait.map((step) => [step.label, step.status, step.subLabel]),
    [
      ["定方向", "waiting", "等你拍板"],
      ["正在做", "pending", "等方向确认"],
      ["来验收", "pending", "等改动完成"],
    ],
  );

  const buildRework = buildPhaseStepper(
    makeRun("s2", {
      phase: "build",
      status: "running",
      activeSlot: "builder",
      reworkRound: 1,
      maxRework: 2,
    }),
  );
  assert.deepEqual(
    buildRework.map((step) => [step.phase, step.status, step.subLabel]),
    [
      ["prepare", "done", "方向已定"],
      ["build", "current", "正在写改动 · 修改 1/2"],
      ["review", "pending", "等改动完成"],
    ],
  );

  const buildReviewing = buildPhaseStepper(
    makeRun("s3", {
      phase: "build",
      status: "running",
      activeSlot: "reviewer",
      reworkRound: 0,
    }),
  );
  assert.equal(buildReviewing[1].status, "current");
  assert.equal(buildReviewing[1].subLabel, "正在做复核");

  const reviewReady = buildPhaseStepper(
    makeRun("s4", { phase: "review", status: "ready", activeSlot: null }),
  );
  assert.deepEqual(
    reviewReady.map((step) => [step.phase, step.status, step.subLabel]),
    [
      ["prepare", "done", "方向已定"],
      ["build", "done", "已完成"],
      ["review", "waiting", "可以验收"],
    ],
  );

  const reviewCapHit = buildPhaseStepper(
    makeRun("s5", {
      phase: "review",
      status: "ready",
      reworkRound: 2,
      maxRework: 2,
      review: {
        verdict: "rework",
        summary: "Remaining blocker",
        blockers: ["P0 null dereference"],
        advisories: [],
        unverified: [],
        commitSha: "abc1234",
        at: T3,
      },
    }),
  );
  assert.equal(reviewCapHit[1].subLabel, "修改已达上限 (2/2)");
  assert.equal(reviewCapHit[2].status, "waiting");

  const interrupted = buildPhaseStepper(
    makeRun("s6", { phase: "build", status: "interrupted", reworkRound: 1, maxRework: 2 }),
  );
  assert.equal(interrupted[1].status, "error");
  assert.match(interrupted[1].subLabel, /已暂停 · 修改 1\/2/);

  const done = buildPhaseStepper(
    makeRun("s7", {
      phase: "done",
      status: "done",
      delivery: {
        mode: "merge-local",
        targetBranch: "main",
        prUrl: null,
        commitSha: "deadbeef",
        worktreeCleaned: true,
        summary: "Merged",
        at: T4,
      },
    }),
  );
  assert.deepEqual(done.map((step) => step.status), ["done", "done", "done"]);
  assert.equal(done[2].subLabel, "直接合进主分支");

  const canceledInBuild = buildPhaseStepper(
    makeRun("s8", {
      phase: "canceled",
      status: "canceled",
      build: { summary: "WIP", changedFiles: ["a.ts"], commitSha: null, at: T2 },
    }),
  );
  assert.deepEqual(canceledInBuild.map((step) => step.status), ["done", "error", "pending"]);
});

test("buildAcceptanceSummary honestly separates checks, preview, blockers, advisories and unverified items", () => {
  const passingApproved = makeRun("ready-run", {
    phase: "review",
    status: "ready",
    build: { summary: "Done", changedFiles: ["a.ts", "b.ts"], commitSha: "111aaaa", at: T2 },
    checkRuns: [
      makeCheck("c1", { command: "npm run typecheck", exitCode: 0, at: T2 }),
      makeCheck("c2", { command: "npm test", exitCode: 1, failed: 1, at: T2 }),
      makeCheck("c3", { command: "npm test", exitCode: 0, passed: 20, failed: 0, at: T3 }),
    ],
    preview: {
      status: "unavailable",
      source: "local-host",
      url: null,
      note: "CLI library project has no preview server",
      updatedAt: T3,
    },
    review: {
      verdict: "approved",
      summary: "Looks solid",
      blockers: [],
      advisories: ["Consider extracting helper", "Add extra docstring"],
      unverified: [],
      commitSha: "111aaaa",
      at: T3,
    },
  });

  const readySummary = buildAcceptanceSummary(passingApproved);
  assert.equal(readySummary.readinessTone, "ready");
  assert.equal(readySummary.readinessLabel, "可以验收");
  assert.equal(readySummary.verifiedChecks.length, 2);
  assert.equal(readySummary.failedChecks.length, 0);
  assert.equal(readySummary.advisories.length, 2);
  assert.equal(readySummary.previewState.status, "unavailable");
  assert.equal(readySummary.reworkCapHit, false);
  assert.equal(readySummary.changedFilesCount, 2);

  const failedPreviewStillReady = buildAcceptanceSummary(
    makeRun("preview-failed", {
      ...passingApproved,
      preview: {
        status: "failed",
        source: "remote-docker",
        url: null,
        note: "SSH host unreachable",
        updatedAt: T3,
      },
    }),
  );
  assert.equal(failedPreviewStillReady.readinessTone, "ready");
  assert.equal(failedPreviewStillReady.previewState.status, "failed");

  const emptyChecks = buildAcceptanceSummary(
    makeRun("no-checks", {
      ...passingApproved,
      checkRuns: [],
    }),
  );
  assert.equal(emptyChecks.readinessTone, "partial");
  assert.equal(emptyChecks.readinessLabel, "未跑自动检查");
  assert.equal(emptyChecks.headline, "还未运行自动检查，请人工核对或先点「跑一下检查」");

  const withUnverified = buildAcceptanceSummary(
    makeRun("unverified-gap", {
      ...passingApproved,
      review: {
        verdict: "approved",
        summary: "Mostly good",
        blockers: [],
        advisories: [],
        unverified: ["Manual Safari layout verification not run"],
        commitSha: "111aaaa",
        at: T3,
      },
    }),
  );
  assert.equal(withUnverified.readinessTone, "partial");
  assert.equal(withUnverified.unverified.length, 1);

  const failedCheck = buildAcceptanceSummary(
    makeRun("failed-check", {
      ...passingApproved,
      checkRuns: [
        makeCheck("c1", { command: "npm run typecheck", exitCode: 0, at: T2 }),
        makeCheck("c2", { command: "npm test", exitCode: 0, at: T2 }),
        makeCheck("c3", { command: "npm test", exitCode: 1, failed: 2, at: T3 }),
      ],
    }),
  );
  assert.equal(failedCheck.readinessTone, "blocked");
  assert.equal(failedCheck.readinessLabel, "有阻塞需拍板");
  assert.equal(failedCheck.verifiedChecks.length, 1);
  assert.equal(failedCheck.failedChecks.length, 1);

  const reworkCapBlocked = buildAcceptanceSummary(
    makeRun("cap-hit", {
      ...passingApproved,
      reworkRound: 2,
      maxRework: 2,
      review: {
        verdict: "rework",
        summary: "Blocker still present after 2 rework rounds",
        blockers: ["P0 race condition in queue", "P1 missing error handling"],
        advisories: ["P2 naming"],
        unverified: [],
        commitSha: "222bbbb",
        at: T4,
      },
    }),
  );
  assert.equal(reworkCapBlocked.readinessTone, "blocked");
  assert.equal(reworkCapBlocked.reworkCapHit, true);
  assert.equal(reworkCapBlocked.blockers.length, 2);
  assert.equal(reworkCapBlocked.advisories.length, 1);
  assert.match(reworkCapBlocked.headline, /修改已达上限/);

  const unsafePreviewUrl = buildAcceptanceSummary(
    makeRun("unsafe-url", {
      ...passingApproved,
      preview: {
        status: "ready",
        source: "local-host",
        url: "http://user:pass@localhost:3000",
        note: null,
        updatedAt: T3,
      },
    }),
  );
  assert.equal(unsafePreviewUrl.previewState.status, "unavailable");
  assert.equal(unsafePreviewUrl.previewState.url, null);
});

test("workspace badge, dual-model summary, URL validation and formatting helpers behave cleanly", () => {
  const wsRunDone = makeRun("r1", { workspaceId: "ws-1", phase: "done", status: "done", updatedAt: T4 });
  const wsRunWait = makeRun("r2", { workspaceId: "ws-1", phase: "prepare", status: "needs_input", updatedAt: T2 });
  assert.equal(pickWorkspaceRun([wsRunDone, wsRunWait], "ws-1")?.id, "r2");
  assert.equal(summarizeWorkspaceBadge(wsRunDone), null);
  assert.equal(summarizeWorkspaceBadge(wsRunWait)?.label, "等你拍板");
  assert.equal(runStatusBadge(wsRunWait).label, "等你拍板");
  assert.equal(runStatusBadge(wsRunWait).tone, "warning");
  assert.equal(runTitle(makeRun("r3", { title: "", requirement: "Add search bar\nDetails" })), "Add search bar");

  const profiles: FactoryProfileInfo[] = [
    { id: "p-plan", name: "Claude Opus", provider: "anthropic", model: "claude-opus-4", modeId: null, thinkingOptionId: null, notes: null },
    { id: "p-build", name: "Codex", provider: "openai", model: "gpt-5-codex", modeId: null, thinkingOptionId: null, notes: null },
    { id: "p-rev", name: "Claude Sonnet", provider: "anthropic", model: "claude-sonnet-4", modeId: null, thinkingOptionId: null, notes: null },
  ];
  const dual = slotBindingSummary(profiles, { planner: "p-plan", builder: "p-build", reviewer: "p-rev" });
  assert.equal(dual.isDualModel, true);
  assert.match(dual.summaryText, /不同模型分工/);

  const same = slotBindingSummary(profiles, { planner: "p-plan", builder: "p-build", reviewer: "p-build" });
  assert.equal(same.isDualModel, false);
  assert.match(same.summaryText, /复核不能使用编码岗位/);
  const separate = slotBindingSummary([...profiles, { ...profiles[1], id: "qa", name: "QA" }],
    { builder: "p-build", reviewer: "qa" });
  assert.equal(separate.isDualModel, false);
  assert.match(separate.summaryText, /同一个模型/);
  assert.match(slotBindingSummary(profiles, { builder: "p-build" }).summaryText, /缺少/);

  assert.equal(safeUrl("https://preview.example.com/app"), "https://preview.example.com/app");
  assert.equal(safeUrl("javascript:alert(1)"), null);
  assert.equal(safeUrl("http://user:secret@example.com"), null);

  assert.equal(formatCompactTime(T1, Date.parse(T1) + 30_000), "刚刚");
  assert.equal(formatCompactTime(T1, Date.parse(T1) + 120_000), "2m");
  assert.equal(formatDurationMs(450), "450ms");
  assert.equal(formatDurationMs(2350), "2.4s");
  assert.equal(formatDurationMs(125_000), "2m 5s");

  const patched = patchFactorySettings(DEFAULT_FACTORY_SETTINGS, {
    slotProfileIds: { reviewer: "p-rev" },
    autoOpenPanel: false,
  });
  assert.equal(patched.slotProfileIds.reviewer, "p-rev");
  assert.equal(patched.autoOpenPanel, false);
});

test("createFactoryStore manages subscription, busy states, revision merge, reconnect and dispose", async () => {
  type WatchCallback = (snapshot: FactorySnapshot) => void;
  let watchCallback: WatchCallback | null = null;
  const closedCallbacks: ((closed: { error?: Error }) => void)[] = [];
  let subscribeCalls = 0;
  let releaseCalls = 0;
  let openedScreen: unknown = null;
  const openedWorkers: unknown[] = [];

  let resolveApprove: ((value: { run: FactoryRun }) => void) | null = null;
  const runRevision1 = makeRun("run-1", { phase: "prepare", status: "needs_input", revision: 1, updatedAt: T1 });
  const runRevision2 = makeRun("run-1", { phase: "build", status: "running", revision: 2, updatedAt: T2 });
  const sampleDiff: FactoryDiff = {
    branch: "factory/alpha-task",
    baseSha: "abcdef1",
    stat: "1 file changed",
    files: [{ path: "a.ts", status: "M", insertions: 5, deletions: 1 }],
    patch: "+console.log('hi')",
  };

  const mockClient: FactoryStoreClient = {
    async rpc(contract, input) {
      const name = contract.name;
      if (name === "factory.approve-plan") {
        const result = await new Promise<{ run: FactoryRun }>((resolve) => {
          resolveApprove = resolve;
        });
        return result as never;
      }
      if (name === "factory.revise-plan") {
        throw new Error("revision mismatch");
      }
      if (name === "factory.delete-runs") {
        const ids = (input as { runIds: string[] }).runIds;
        return { deletedIds: ids, skippedIds: [] } as never;
      }
      if (name === "factory.get-diff") {
        return sampleDiff as never;
      }
      if (name === "factory.snapshot") {
        return makeSnapshot([runRevision1], { updatedAt: T1 }) as never;
      }
      return { run: runRevision2 } as never;
    },
    subscribe(_contract, _input, onEvent, options) {
      subscribeCalls += 1;
      watchCallback = onEvent as unknown as WatchCallback;
      if (options?.onClosed) closedCallbacks.push(options.onClosed);
      const handle: PluginSubscriptionHandle = Object.assign(() => {}, {
        ready: Promise.resolve(),
        async release() {
          releaseCalls += 1;
        },
      });
      return handle;
    },
    workspaceLayout(workspaceId) {
      return {
        open: (panel: unknown) => openedWorkers.push({ workspaceId, panel }),
      } as unknown as PluginWorkspaceLayout;
    },
    openScreen(input) {
      openedScreen = input;
    },
  };

  const store = createFactoryStore(mockClient, {
    firstFrameTimeoutMs: 5_000,
    baseRetryDelayMs: 15,
    maxRetryDelayMs: 50,
  });

  const unsubscribe = store.subscribe(() => {});
  assert.equal(subscribeCalls, 1);
  assert.ok(watchCallback);

  (watchCallback as WatchCallback)(makeSnapshot([runRevision1], { updatedAt: T1, hostId: "host-a" }));
  assert.equal(store.read().connectionState, "connected");
  assert.equal(store.read().snapshot?.hostId, "host-a");
  assert.equal(store.read().runs[0]?.revision, 1);

  const approvePromise = store.actions.approvePlan({ runId: "run-1", expectedRevision: 1 });
  assert.equal(store.read().isRunBusy("run-1"), true);
  assert.equal(store.read().busyRunIds.has("run-1"), true);

  resolveApprove!({ run: runRevision2 });
  const updated = await approvePromise;
  assert.equal(updated.revision, 2);
  assert.equal(store.read().isRunBusy("run-1"), false);
  assert.equal(store.read().runs[0]?.revision, 2);
  assert.equal(store.read().snapshot?.hostId, "host-a");

  (watchCallback as WatchCallback)(makeSnapshot([runRevision1], { updatedAt: T1, hostId: "host-a" }));
  assert.equal(store.read().runs[0]?.revision, 2);

  await assert.rejects(
    store.actions.revisePlan({ runId: "run-1", expectedRevision: 1, feedback: "adjust" }),
    /任务版本已变化/,
  );
  await assert.rejects(
    store.actions.revisePlan({ runId: "run-1", expectedRevision: 2, feedback: "adjust" }),
    /revision mismatch/,
  );
  assert.equal(store.read().actionError, "revision mismatch");
  store.actions.clearActionError();
  assert.equal(store.read().actionError, null);

  const diff = await store.actions.getDiff({ runId: "run-1" });
  assert.equal(diff.files[0]?.path, "a.ts");

  const waiting = makeRun("run-1", {
    phase: "build", status: "running", revision: 3, updatedAt: T3, activeAgentId: "worker", activeSlot: "builder",
    events: [{ id: "p", slot: "builder", phase: "build", kind: "permission_waiting", detail: "", at: T3 }],
  });
  (watchCallback as WatchCallback)(makeSnapshot([waiting], { updatedAt: T3, hostId: "host-a" }));
  assert.equal(store.actions.openPermission(waiting.id), true);
  assert.deepEqual(openedWorkers, [{
    workspaceId: waiting.workspaceId, panel: { panelId: "paseo/agent", params: { agentId: "worker" } },
  }]);
  (watchCallback as WatchCallback)(makeSnapshot([{ ...runRevision2, revision: 4, updatedAt: T4 }], { updatedAt: T4, hostId: "host-a" }));
  assert.equal(store.actions.openPermission(waiting.id), true);
  assert.equal(openedWorkers.length, 1);
  assert.deepEqual(openedScreen, { screenId: FACTORY_SCREEN_ID, params: { runId: "run-1" } });

  await store.actions.deleteRuns({ runIds: ["run-1"] });
  assert.equal(store.read().runs.length, 0);
  (watchCallback as WatchCallback)(makeSnapshot([runRevision1], { updatedAt: T1, hostId: "host-a" }));
  assert.equal(store.read().runs.length, 0);

  assert.equal(store.actions.openOverview("run-1"), true);
  assert.deepEqual(openedScreen, { screenId: FACTORY_SCREEN_ID, params: { runId: "run-1" } });

  closedCallbacks.at(-1)?.({ error: new Error("socket closed") });
  assert.equal(store.read().connectionState, "reconnecting");
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(subscribeCalls, 2);
  (watchCallback as WatchCallback)(makeSnapshot([runRevision1], { updatedAt: T1, hostId: "host-b" }));
  assert.equal(store.read().connectionState, "connected");
  assert.equal(store.read().snapshot?.hostId, "host-b");
  assert.equal(store.read().runs[0]?.revision, 1);

  unsubscribe();
  assert.ok(releaseCalls >= 2);
  assert.equal(store.read().connectionState, "connecting");
});

test("openFactoryPanel records and clears panel run target per workspace layout", () => {
  let lastOpened: unknown = null;
  const layout = {
    open(target: unknown, options: unknown) {
      lastOpened = { target, options };
      return { tabId: "tab-42" };
    },
  } as unknown as PluginWorkspaceLayout;

  openFactoryPanel(layout, "run-99");
  assert.deepEqual(lastOpened, {
    target: { panelId: FACTORY_PANEL_ID },
    options: { placement: { type: "focused" } },
  });
  assert.equal(factoryPanelRunId(layout, "tab-42"), "run-99");
  assert.equal(factoryPanelRunId(layout, "other-tab"), null);

  openFactoryPanel(layout);
  assert.equal(factoryPanelRunId(layout, "tab-42"), null);
});

test("summarizeSidebarIndicators counts running, waiting, and completed runs and omits zeros and canceled runs", () => {
  const empty = summarizeSidebarIndicators([]);
  assert.deepEqual(empty.items, []);
  assert.equal(empty.accessibilityLabel, "软件工厂");

  const mixed = summarizeSidebarIndicators([
    makeRun("r-run", { phase: "build", status: "running", activeSlot: "builder" }),
    makeRun("r-plan", { phase: "prepare", status: "needs_input" }),
    makeRun("r-review", { phase: "review", status: "ready" }),
    makeRun("r-fail", { phase: "prepare", status: "failed", lastError: "boom" }),
    makeRun("r-done-1", { phase: "done", status: "done" }),
    makeRun("r-done-2", { phase: "done", status: "done" }),
    makeRun("r-cancel", { phase: "canceled", status: "canceled" }),
  ]);

  assert.equal(mixed.running, 1);
  assert.equal(mixed.waiting, 3);
  assert.equal(mixed.completed, 2);
  assert.deepEqual(
    mixed.items.map((item) => [item.key, item.count, item.tone]),
    [
      ["running", 1, "info"],
      ["waiting", 3, "warning"],
      ["completed", 2, "success"],
    ],
  );
  assert.equal(mixed.accessibilityLabel, "软件工厂，正在做 1，等你处理 3，已完成 2");
});

test("buildPlanDecisionBrief preserves complete semantics with zero destructive truncation and zero fake pre-selection", () => {
  const fullSummary =
    "仅修改前端展示层与状态投影逻辑，保留后端状态机与既有持久化记录兼容，避免在用户未确认前擅自提交代码或修改默认分支策略。";
  const promptWithContext =
    "在阶段一决策卡片中，是否默认折叠技术实施步骤与命令列表（保留一键展开完整方案）？";
  const optA = "方案 A：默认折叠细节（展开后可查看全部步骤与命令）";
  const optB = "方案 B：默认展开实施步骤与验收标准清单";
  const optDeliveryA = "本地合并：直接合并回当前主分支并清理工作树";
  const optDeliveryB = "推送建 PR：推送远端分支并创建拉取请求供团队评审";

  const plan = FactoryPlanSchema.parse({
    summary: fullSummary,
    executionKind: "git-code",
    impact: "影响前端工作台与状态模型（不改动历史持久化格式）",
    riskLevel: "medium",
    steps: ["更新状态模型", "重构决策卡片", "补齐单元测试"],
    acceptance: ["不截断关键语义", "零伪默认预选"],
    commands: ["npx tsc --noEmit", "npm test"],
    affectedAreas: ["client/factory/model.ts", "client/factory/artifact-bench.tsx"],
    questions: [
      {
        id: "q-detail-default",
        prompt: promptWithContext,
        options: [optA, optB],
        recommended: optA,
        tradeoff: "折叠更省心，展开则一眼看到全部技术步骤",
      },
      {
        id: "q-delivery-mode",
        prompt: "最终验收交付时希望采用哪一种合并策略？",
        options: [optDeliveryA, optDeliveryB],
      },
    ],
  });

  const initialBrief = buildPlanDecisionBrief(plan);
  assert.equal(initialBrief.summary, fullSummary);
  assert.equal(initialBrief.headline, fullSummary);
  assert.equal(initialBrief.executionKind, "git-code");
  assert.equal(initialBrief.executionKindLabel, "代码改动");
  assert.equal(initialBrief.impactLabel, "影响前端工作台与状态模型（不改动历史持久化格式）");
  assert.deepEqual(initialBrief.riskBadge, { level: "medium", label: "中风险", tone: "warning" });
  assert.equal(initialBrief.hiddenDetailSummary, "3 步实施 · 2 条验收 · 2 条命令 · 2 处影响");

  assert.deepEqual(initialBrief.defaultAnswers, {});
  assert.deepEqual(initialBrief.suggestedAnswers, { "q-detail-default": optA });
  assert.deepEqual(initialBrief.unconfirmedQuestionIds, ["q-detail-default", "q-delivery-mode"]);
  assert.equal(initialBrief.hasSuggestions, true);

  assert.equal(initialBrief.compactQuestions[0].prompt, promptWithContext);
  assert.equal(initialBrief.compactQuestions[0].shortPrompt, promptWithContext);
  assert.equal(initialBrief.compactQuestions[0].tradeoff, "折叠更省心，展开则一眼看到全部技术步骤");
  assert.equal(initialBrief.compactQuestions[0].status, "suggested");
  assert.equal(initialBrief.compactQuestions[0].recommended, optA);
  assert.equal(initialBrief.compactQuestions[0].confirmedAnswer, null);
  assert.equal(initialBrief.compactQuestions[0].options[0].label, optA);
  assert.equal(initialBrief.compactQuestions[0].options[0].shortLabel, optA);
  assert.equal(initialBrief.compactQuestions[0].options[0].isRecommended, true);
  assert.equal(initialBrief.compactQuestions[0].options[0].isConfirmed, false);

  assert.equal(initialBrief.compactQuestions[1].status, "unconfirmed");
  assert.equal(initialBrief.compactQuestions[1].recommended, null);
  assert.equal(initialBrief.compactQuestions[1].confirmedAnswer, null);
  assert.equal(initialBrief.compactQuestions[1].options[0].label, optDeliveryA);
  assert.equal(initialBrief.compactQuestions[1].options[0].isRecommended, false);

  const partiallyConfirmed = buildPlanDecisionBrief(plan, { "q-delivery-mode": optDeliveryB });
  assert.deepEqual(partiallyConfirmed.defaultAnswers, { "q-delivery-mode": optDeliveryB });
  assert.equal(partiallyConfirmed.compactQuestions[0].status, "suggested");
  assert.equal(partiallyConfirmed.compactQuestions[1].status, "confirmed");
  assert.equal(partiallyConfirmed.compactQuestions[1].confirmedAnswer, optDeliveryB);
  assert.equal(partiallyConfirmed.compactQuestions[1].options[1].isConfirmed, true);
  assert.deepEqual(partiallyConfirmed.unconfirmedQuestionIds, ["q-detail-default"]);
});

test("buildPlanDecisionBrief supports ops-local executionKind with zero questions", () => {
  const opsPlan = FactoryPlanSchema.parse({
    summary: "排查测试机 Docker 端口冲突并整理修复方案报告",
    executionKind: "ops-local",
    impact: "仅只读巡检与报告输出，不修改代码仓",
    riskLevel: "low",
    steps: ["检查容器状态", "输出诊断报告"],
    acceptance: ["给出明确根因与操作建议"],
    commands: [],
    affectedAreas: [],
    questions: [],
  });

  const brief = buildPlanDecisionBrief(opsPlan);
  assert.equal(brief.executionKind, "ops-local");
  assert.equal(brief.executionKindLabel, "运维与调研");
  assert.equal(brief.hasSuggestions, false);
  assert.deepEqual(brief.defaultAnswers, {});
  assert.deepEqual(brief.unconfirmedQuestionIds, []);
  assert.equal(brief.hiddenDetailSummary, "2 步实施 · 1 条验收");
});

test("buildAcceptanceProofBrief projects concise proof strip across ready, partial, and blocked runs", () => {
  const readyRun = makeRun("proof-ready", {
    phase: "review",
    status: "ready",
    build: {
      summary: "完成精简决策卡与证据验收卡重构，默认隐藏技术细节并保留展开入口。",
      changedFiles: ["client/factory/model.ts", "client/factory/artifact-bench.tsx"],
      commitSha: "aaa1111",
      at: T2,
    },
    checkRuns: [
      makeCheck("c1", { command: "npx tsc --noEmit", exitCode: 0, at: T2 }),
      makeCheck("c2", { command: "npm test", exitCode: 0, at: T3 }),
    ],
    preview: {
      status: "ready",
      source: "local-host",
      url: "http://127.0.0.1:4173",
      note: "本地预览已就绪",
      updatedAt: T3,
    },
    review: {
      verdict: "approved",
      summary: "结构清晰，测试完整",
      blockers: [],
      advisories: ["可进一步抽取小组件"],
      unverified: [],
      commitSha: "aaa1111",
      at: T3,
    },
  });

  const readyBrief = buildAcceptanceProofBrief(readyRun);
  assert.equal(readyBrief.headline, "完成精简决策卡与证据验收卡重构，默认隐藏技术细节并保留展开入口。");
  assert.equal(readyBrief.proofTone, "ready");
  assert.equal(readyBrief.verdictLabel, "可以验收");
  assert.equal(readyBrief.proofLine, "自动检查 2/2 项通过 · 独立把关已通过");
  assert.equal(readyBrief.previewUrl, "http://127.0.0.1:4173/");
  assert.equal(readyBrief.criticalBlockerCount, 0);
  assert.equal(readyBrief.hiddenDetailSummary, "2 个变更文件 · 2 项检查明细 · 1 条可选建议");

  const vacuousUncheckedRun = makeRun("proof-vacuous", {
    ...readyRun,
    checkRuns: [],
    preview: null,
    review: {
      verdict: "approved",
      summary: "仅完成静态审查",
      blockers: [],
      advisories: [],
      unverified: [],
      commitSha: "aaa1111",
      at: T3,
    },
  });
  const vacuousBrief = buildAcceptanceProofBrief(vacuousUncheckedRun);
  assert.equal(vacuousBrief.proofTone, "partial");
  assert.equal(vacuousBrief.verdictLabel, "未跑自动检查");
  assert.equal(vacuousBrief.proofLine, "还未运行自动检查，请人工核对或先点「跑一下检查」");
  assert.equal(vacuousBrief.previewUrl, null);
  assert.doesNotMatch(vacuousBrief.verdictLabel, /通过|可交付|可以验收/);
  assert.doesNotMatch(vacuousBrief.proofLine, /通过|可交付/);

  const partialUnverifiedRun = makeRun("proof-partial-unverified", {
    ...readyRun,
    review: {
      verdict: "approved",
      summary: "自动检查通过，需人工复核样式",
      blockers: [],
      advisories: [],
      unverified: ["未执行移动端实机测试"],
      commitSha: "aaa1111",
      at: T3,
    },
  });
  const partialBrief = buildAcceptanceProofBrief(partialUnverifiedRun);
  assert.equal(partialBrief.proofTone, "partial");
  assert.equal(partialBrief.verdictLabel, "部分未验证");
  assert.equal(partialBrief.proofLine, "自动检查 2/2 项通过 · 1 项待人工核对");
  assert.equal(partialBrief.hiddenDetailSummary, "2 个变更文件 · 2 项检查明细 · 1 项待核对");

  const blockedRun = makeRun("proof-blocked", {
    ...readyRun,
    reworkRound: 2,
    maxRework: 2,
    checkRuns: [
      makeCheck("c1", { command: "npx tsc --noEmit", exitCode: 0, at: T2 }),
      makeCheck("c2", { command: "npm test", exitCode: 1, failed: 2, at: T3 }),
    ],
    review: {
      verdict: "rework",
      summary: "存在未解并发竞态",
      blockers: ["P0 状态机竞态未修复"],
      advisories: [],
      unverified: [],
      commitSha: "bbb2222",
      at: T4,
    },
  });
  const blockedBrief = buildAcceptanceProofBrief(blockedRun);
  assert.equal(blockedBrief.proofTone, "blocked");
  assert.equal(blockedBrief.verdictLabel, "有阻塞需拍板");
  assert.equal(blockedBrief.proofLine, "自动检查 1/2 项未通过 · 修改已达上限，仍有 1 项必须处理");
  assert.equal(blockedBrief.criticalBlockerCount, 1);
});

test("information scent exposes plain human Chinese phase, execution kind, and delivery labels", () => {
  assert.deepEqual(HUMAN_PHASE_LABELS, {
    prepare: "定方向",
    build: "正在做",
    review: "来验收",
  });
  assert.deepEqual(HUMAN_EXECUTION_KIND_LABELS, {
    "git-code": "代码改动",
    "ops-local": "运维与调研",
  });
  assert.deepEqual(HUMAN_DELIVERY_LABELS, {
    "merge-local": "直接合进主分支",
    "push-pr": "发 PR 给团队看",
    "keep-branch": "先留着分支",
    "complete-report": "完成并归档报告",
  });
});

test("buildInboxBuckets and primaryConversationAgentId power hybrid inbox and stable conversation jump", () => {
  const nowMs = Date.parse(T4);
  const failed = makeRun("ex-fail", { phase: "build", status: "failed", updatedAt: T2 });
  const planWait = makeRun("ex-plan", {
    phase: "prepare",
    status: "needs_input",
    activeAgentId: null,
    leadAgentId: "agent-lead-1",
    updatedAt: T3,
  });
  const stalledRun = makeRun("ex-stall", {
    phase: "build",
    status: "running",
    activeSlot: "builder",
    activeAgentId: "agent-build-1",
    leadAgentId: "agent-lead-2",
    updatedAt: T1,
  });
  const activeRun = makeRun("prog-1", {
    phase: "build",
    status: "running",
    activeSlot: "builder",
    updatedAt: T4,
    branch: null,
    executionKind: "ops-local",
    worktreeIsolated: false,
  });
  const doneRun = makeRun("done-1", {
    phase: "done",
    status: "done",
    activeAgentId: null,
    leadAgentId: null,
    slotAgentIds: { planner: "agent-planner-fallback" },
    updatedAt: T4,
  });

  const buckets = buildInboxBuckets(
    [doneRun, activeRun, stalledRun, planWait, failed],
    "",
    nowMs,
    180_000,
  );
  assert.deepEqual(
    buckets.exceptions.map((run) => run.id),
    ["ex-fail", "ex-plan"],
  );
  assert.deepEqual(buckets.inProgress.map((run) => run.id), ["prog-1", "ex-stall"]);
  assert.ok(detectRunStall(stalledRun, nowMs).stalled);
  assert.deepEqual(buckets.completed.map((run) => run.id), ["done-1"]);
  assert.equal(buckets.groups[0].title, "需要你处理");
  assert.equal(buckets.groups[1].title, "后台推进中");
  assert.equal(buckets.groups[2].defaultCollapsed, true);

  assert.equal(resolveSelectedRunId(null, [doneRun, activeRun, stalledRun, planWait, failed], buckets), "ex-fail");
  assert.equal(resolveSelectedRunId("prog-1", [doneRun, activeRun, stalledRun, planWait, failed], buckets), "prog-1");

  const opsFilter = buildInboxBuckets([activeRun, failed], "运维与调研", nowMs);
  assert.deepEqual(opsFilter.inProgress.map((run) => run.id), ["prog-1"]);
  assert.deepEqual(opsFilter.exceptions, []);

  assert.equal(primaryConversationAgentId(stalledRun), "agent-build-1");
  assert.equal(primaryConversationAgentId(planWait), "agent-lead-1");
  assert.equal(primaryConversationAgentId(doneRun), "agent-planner-fallback");
  assert.equal(primaryConversationAgentId(null), null);
});

test("liveness helpers translate latest activity and detect stalled runs cleanly", () => {
  const baseMs = Date.parse(T2);
  const preparing = makeRun("live-prep", { phase: "prepare", status: "running", activeSlot: "planner", updatedAt: T2 });
  assert.equal(latestProgressLabel(preparing), "正在看代码…");

  const building = makeRun("live-build", { phase: "build", status: "running", activeSlot: "builder", updatedAt: T2 });
  assert.equal(latestProgressLabel(building), "正在写改动…");

  const checking = makeRun("live-check", { phase: "build", status: "running", activeSlot: null, updatedAt: T2 });
  assert.equal(latestProgressLabel(checking), "正在跑验证…");

  const reviewing = makeRun("live-rev", { phase: "build", status: "running", activeSlot: "reviewer", updatedAt: T2 });
  assert.equal(latestProgressLabel(reviewing), "正在做复核…");

  const fresh = detectRunStall(building, baseMs + 60_000, 180_000);
  assert.equal(fresh.stalled, false);
  assert.equal(fresh.hint, null);
  assert.equal(fresh.latestActivityLabel, "正在写改动…");

  const stalled = detectRunStall(building, baseMs + 240_000, 180_000);
  assert.equal(stalled.stalled, true);
  assert.equal(stalled.elapsedMs, 240_000);
  assert.ok(stalled.hint && stalled.hint.includes("4 分钟"));

  const waitingPerm = makeRun("live-perm", {
    phase: "build",
    status: "running",
    activeSlot: "builder",
    updatedAt: T2,
    events: [{ id: "e1", at: T2, phase: "build", slot: "host", kind: "permission_waiting", detail: "等待权限" }],
  });
  assert.equal(latestProgressLabel(waitingPerm), "正在等权限确认…");
  const permStall = detectRunStall(waitingPerm, baseMs + 35_000, 180_000);
  assert.equal(permStall.stalled, true);
  assert.match(permStall.hint ?? "", /权限确认/);

  const waitingHuman = makeRun("live-wait", { phase: "prepare", status: "needs_input", updatedAt: T1 });
  assert.equal(detectRunStall(waitingHuman, baseMs + 900_000, 180_000).stalled, false);
});

test("createFactoryStore waits for host confirmation, rejects duplicates and ignores stale updates", async () => {
  type WatchCallback = (snapshot: FactorySnapshot) => void;
  let watchCallback: WatchCallback | null = null;
  let resolveApprove: ((value: { run: FactoryRun }) => void) | null = null;
  let resolveContinue!: (value: { run: FactoryRun }) => void;
  const continueReceipt = new Promise<{ run: FactoryRun }>((resolve) => {
    resolveContinue = resolve;
  });
  let resumeRequests = 0;
  let resolveChanges!: (value: { run: FactoryRun }) => void;
  let rejectDiscard: ((error: Error) => void) | null = null;

  const runRev3 = makeRun("run-opt", {
    phase: "prepare",
    status: "needs_input",
    activeSlot: null,
    revision: 3,
    updatedAt: T1,
  });
  const runRev4 = makeRun("run-opt", {
    phase: "build",
    status: "running",
    activeSlot: "builder",
    revision: 4,
    updatedAt: T2,
  });
  const staleRevision2WithNewerSnapshotTs = makeRun("run-opt", {
    phase: "prepare",
    status: "needs_input",
    activeSlot: null,
    revision: 2,
    updatedAt: T4,
  });

  const mockClient: FactoryStoreClient = {
    async rpc(contract, input) {
      if (contract.name === "factory.approve-plan") {
        const result = await new Promise<{ run: FactoryRun }>((resolve) => {
          resolveApprove = resolve;
        });
        return result as never;
      }
      if (contract.name === "factory.request-changes") {
        return await new Promise<{ run: FactoryRun }>((resolve) => { resolveChanges = resolve; }) as never;
      }
      if (contract.name === "factory.discard-run") {
        return await new Promise<never>((_resolve, reject) => {
          rejectDiscard = reject;
        });
      }
      if (contract.name === "factory.control-run") {
        if ((input as { action: string }).action === "resume") {
          resumeRequests += 1;
          return await continueReceipt as never;
        }
        return {
          run: makeRun("run-opt", {
            phase: "build",
            status: "interrupted",
            activeSlot: null,
            revision: 5,
            updatedAt: T3,
          }),
        } as never;
      }
      return { run: runRev4 } as never;
    },
    subscribe(_contract, _input, onEvent) {
      watchCallback = onEvent as unknown as WatchCallback;
      const handle: PluginSubscriptionHandle = Object.assign(() => {}, {
        ready: Promise.resolve(),
        async release() {},
      });
      return handle;
    },
  };

  const store = createFactoryStore(mockClient);
  const unsub = store.subscribe(() => {});
  (watchCallback as unknown as WatchCallback)(makeSnapshot([runRev3], { updatedAt: T1 }));
  assert.equal(store.read().runs[0]?.phase, "prepare");

  const approvePromise = store.actions.approvePlan({ runId: "run-opt", expectedRevision: 3 });
  assert.equal(store.read().isRunBusy("run-opt"), true);
  assert.equal(store.read().runs[0]?.status, "needs_input");
  await assert.rejects(store.actions.approvePlan({ runId: "run-opt", expectedRevision: 3 }), /等待主机回执/);

  (watchCallback as unknown as WatchCallback)(makeSnapshot([runRev3], { updatedAt: T2 }));
  assert.equal(store.read().runs[0]?.phase, "prepare");
  assert.equal(store.read().runs[0]?.status, "needs_input");

  resolveApprove!({ run: runRev4 });
  await approvePromise;
  assert.equal(store.read().runs[0]?.revision, 4);

  (watchCallback as unknown as WatchCallback)(
    makeSnapshot([staleRevision2WithNewerSnapshotTs], { updatedAt: T4 }),
  );
  assert.equal(store.read().runs[0]?.revision, 4);
  assert.equal(store.read().runs[0]?.phase, "build");

  const discardPromise = store.actions.discardRun({ runId: "run-opt", expectedRevision: 4 });
  assert.equal(store.read().isRunBusy("run-opt"), true);
  assert.equal(store.read().runs[0]?.status, "running");

  rejectDiscard!(new Error("cannot discard while locked"));
  await assert.rejects(discardPromise, /cannot discard while locked/);
  assert.equal(store.read().runs[0]?.phase, "build");
  assert.equal(store.read().runs[0]?.status, "running");
  assert.equal(store.read().runs[0]?.revision, 4);
  assert.equal(store.read().actionError, "cannot discard while locked");

  await store.actions.controlRun({ runId: "run-opt", expectedRevision: 4, action: "pause" });
  assert.equal(store.read().runs[0]?.status, "interrupted");
  assert.equal(store.read().runs[0]?.revision, 5);

  const input = { runId: "run-opt", expectedRevision: 5, action: "resume" } as const;
  const continuing = store.actions.controlRun(input);
  assert.equal(store.read().isRunBusy("run-opt"), true);
  assert.equal(store.read().runs[0]?.status, "interrupted");
  await assert.rejects(store.actions.controlRun(input), /等待主机回执/);
  assert.equal(resumeRequests, 1);
  const held = makeRun("run-opt", {
    phase: "build", status: "interrupted", revision: 6, lastError: "工作树存在未提交改动",
  });
  resolveContinue({ run: held });
  assert.equal((await continuing).lastError, held.lastError);
  assert.equal(store.read().runs[0]?.lastError, held.lastError);
  assert.equal(store.read().isRunBusy("run-opt"), false);
  await assert.rejects(store.actions.controlRun(input), /任务版本已变化/);
  assert.equal(resumeRequests, 1);

  const changesPromise = store.actions.requestChanges({
    runId: "run-opt", expectedRevision: 6, feedback: "追加要求",
  });
  assert.equal(store.read().isRunBusy("run-opt"), true);
  assert.equal(store.read().runs[0]?.status, "interrupted");
  assert.deepEqual(store.read().runs[0]?.confirmedConstraints, []);
  await assert.rejects(store.actions.requestChanges({
    runId: "run-opt", expectedRevision: 6, feedback: "追加要求",
  }), /等待主机回执/);
  const changed = { ...runRev4, revision: 7, requirementRevision: 2, confirmedConstraints: ["追加要求"] };
  resolveChanges({ run: changed });
  await changesPromise;
  assert.equal(store.read().isRunBusy("run-opt"), false);
  assert.equal(store.read().runs[0]?.status, "running");
  assert.deepEqual(store.read().runs[0]?.confirmedConstraints, ["追加要求"]);

  unsub();
});

test("createFactoryStore supports workspace-attached startRun, confirmed planNote/constraints, complete-report, and blocked accept guard", async () => {
  type WatchCallback = (snapshot: FactorySnapshot) => void;
  let watchCallback: WatchCallback | null = null;
  const rpcCalls: { name: string; input: unknown }[] = [];

  const opsRun = makeRun("ops-1", {
    executionKind: "ops-local",
    worktreeIsolated: false,
    branch: null,
    baseSha: null,
    phase: "prepare",
    status: "needs_input",
    leadAgentId: "lead-ops-1",
    revision: 1,
    plan: FactoryPlanSchema.parse({
      summary: "检查并整理环境诊断报告",
      executionKind: "ops-local",
      steps: ["巡检状态"],
      acceptance: ["输出报告"],
      questions: [{ id: "q1", prompt: "排查范围？", options: ["仅本机", "含测试机"] }],
    }),
  });
  const blockedCodeRun = makeRun("code-blocked", {
    executionKind: "git-code",
    worktreeIsolated: true,
    phase: "review",
    status: "ready",
    revision: 3,
    review: {
      verdict: "rework",
      summary: "仍有阻塞",
      blockers: ["P0 内存泄漏"],
      advisories: [],
      unverified: [],
      commitSha: "abc1234",
      at: T3,
    },
  });

  const mockClient: FactoryStoreClient = {
    async rpc(contract, input) {
      rpcCalls.push({ name: contract.name, input });
      if (contract.name === "factory.start-run") {
        return { run: opsRun } as never;
      }
      if (contract.name === "factory.approve-plan") {
        return {
          run: makeRun("ops-1", {
            ...opsRun,
            phase: "build",
            status: "running",
            revision: 2,
            planNote: "不重启线上容器",
            confirmedConstraints: ["排查范围？：仅本机", "不重启线上容器"],
          }),
        } as never;
      }
      if (contract.name === "factory.accept-run") {
        const payload = input as { runId: string; mode: string; allowBlockedAccept?: boolean };
        if (payload.runId === "code-blocked" && !payload.allowBlockedAccept) {
          throw new Error("存在未解阻塞，需显式确认强制交付");
        }
        return {
          run: makeRun(payload.runId, {
            ...(payload.runId === "ops-1" ? opsRun : blockedCodeRun),
            phase: "done",
            status: "done",
            revision: 4,
            delivery: {
              mode: payload.mode as FactoryRun["delivery"] extends { mode: infer M } | null ? M : never,
              targetBranch: null,
              prUrl: null,
              commitSha: null,
              worktreeCleaned: false,
              summary: "已归档",
              at: T4,
            },
          }),
        } as never;
      }
      return { run: opsRun } as never;
    },
    subscribe(_contract, _input, onEvent) {
      watchCallback = onEvent as unknown as WatchCallback;
      const handle: PluginSubscriptionHandle = Object.assign(() => {}, {
        ready: Promise.resolve(),
        async release() {},
      });
      return handle;
    },
  };

  const store = createFactoryStore(mockClient);
  const unsub = store.subscribe(() => {});
  (watchCallback as unknown as WatchCallback)(makeSnapshot([blockedCodeRun], { updatedAt: T2 }));

  const started = await store.actions.startRun({
    workspaceId: "ws-local",
    requirement: "排查测试环境端口占用",
    executionKindHint: "ops-local",
  });
  assert.equal(started.id, "ops-1");
  assert.equal(started.executionKind, "ops-local");

  const approvePromise = store.actions.approvePlan({
    runId: "ops-1",
    expectedRevision: 1,
    answers: { q1: "仅本机" },
    note: "不重启线上容器",
  });
  assert.equal(store.read().isRunBusy("ops-1"), true);
  assert.deepEqual(store.read().runs.find((item) => item.id === "ops-1")?.confirmedConstraints, []);
  await approvePromise;
  const confirmedOps = store.read().runs.find((item) => item.id === "ops-1");
  assert.equal(confirmedOps?.planNote, "不重启线上容器");
  assert.deepEqual(confirmedOps?.confirmedConstraints, ["排查范围？：仅本机", "不重启线上容器"]);

  const opsAccept = await store.actions.acceptRun({
    runId: "ops-1",
    expectedRevision: 2,
    mode: "complete-report",
  });
  assert.equal(opsAccept.delivery?.mode, "complete-report");
  assert.equal(opsAccept.delivery?.worktreeCleaned, false);

  await assert.rejects(
    store.actions.acceptRun({
      runId: "code-blocked",
      expectedRevision: 3,
      mode: "merge-local",
    }),
    /存在未解阻塞/,
  );
  assert.equal(store.read().runs.find((item) => item.id === "code-blocked")?.phase, "review");

  const forced = await store.actions.acceptRun({
    runId: "code-blocked",
    expectedRevision: 3,
    mode: "merge-local",
    allowBlockedAccept: true,
  });
  assert.equal(forced.phase, "done");
  assert.ok(rpcCalls.some((call) => call.name === "factory.start-run"));

  unsub();
});

test("buildArtifactStats computes file metrics, Vacuously True check badge, preview URL, and team pulse", () => {
  const readyChecked = makeRun("art-ready", {
    phase: "review",
    status: "ready",
    createdAt: T1,
    updatedAt: T3,
    diffStats: {
      fileCount: 3,
      insertions: 84,
      deletions: 12,
      files: [
        { path: "client/factory/screen.tsx", status: "M", insertions: 50, deletions: 12 },
        { path: "client/factory/artifact-bench.tsx", status: "A", insertions: 34, deletions: 0 },
      ],
    },
    checkRuns: [
      {
        id: "chk-1",
        command: "npm test",
        kind: "test",
        exitCode: 0,
        passed: 431,
        failed: 0,
        skipped: 0,
        durationMs: 12000,
        summary: "431 passed",
        logUrl: "http://127.0.0.1:49999/logs/chk-1",
        at: T2,
        source: "local-host",
      },
    ],
    preview: {
      status: "ready",
      source: "local-host",
      url: "http://127.0.0.1:4321",
      note: "Local preview",
      updatedAt: T2,
    },
    review: {
      verdict: "approved",
      summary: "Clean diff",
      blockers: [],
      advisories: ["P2: optional tweak"],
      unverified: [],
      commitSha: "b".repeat(40),
      at: T3,
    },
  });

  const stats = buildArtifactStats(readyChecked, Date.parse(T4));
  assert.equal(stats.fileCount, 3);
  assert.equal(stats.insertions, 84);
  assert.equal(stats.deletions, 12);
  assert.equal(stats.checkBadgeLabel, "431 ✓");
  assert.equal(stats.checkBadgeTone, "success");
  assert.equal(stats.previewUrl, "http://127.0.0.1:4321/");
  assert.equal(stats.blockerCount, 0);
  assert.equal(stats.advisoryCount, 1);
  assert.equal(stats.teamPulse.dotTone, "success");
  assert.equal(stats.teamPulse.roleLabel, "可以验收");
  assert.equal(stats.hasTextNotes, true);

  const unchecked = makeRun("art-unchecked", {
    phase: "review",
    status: "ready",
    checkRuns: [],
    diffStats: null,
    build: {
      summary: "Changed 1 file",
      changedFiles: ["src/a.ts"],
      commitSha: "c".repeat(40),
      at: T2,
    },
  });
  const uncheckedStats = buildArtifactStats(unchecked, Date.parse(T4));
  assert.equal(uncheckedStats.fileCount, 1);
  assert.equal(uncheckedStats.checkBadgeLabel, "未检查");
  assert.equal(uncheckedStats.checkBadgeTone, "muted");
  assert.equal(uncheckedStats.teamPulse.dotTone, "warning");
  assert.equal(uncheckedStats.teamPulse.roleLabel, "待独立复核 · 未跑自动检查");

  const coding = makeRun("art-coding", {
    phase: "build",
    status: "running",
    activeSlot: "builder",
    reworkRound: 1,
    diffStats: {
      fileCount: 2,
      insertions: 10,
      deletions: 2,
      files: [{ path: "src/b.ts", status: "M", insertions: 10, deletions: 2 }],
    },
  });
  const codingStats = buildArtifactStats(coding, Date.parse(T4));
  assert.equal(codingStats.teamPulse.dotTone, "info");
  assert.equal(codingStats.teamPulse.roleLabel, "修复 #1");
  assert.equal(codingStats.teamPulse.stateLabel, "2 文件");
});

test("buildKanbanColumns organizes runs into active, attention, and done columns with search", () => {
  const nowMs = Date.parse(T4);
  const running = makeRun("kb-active", { phase: "build", status: "running", activeSlot: "builder", updatedAt: T4 });
  const ready = makeRun("kb-ready", { phase: "review", status: "ready", updatedAt: T3 });
  const done = makeRun("kb-done", { phase: "done", status: "done", updatedAt: T2 });

  const board = buildKanbanColumns([done, ready, running], "", nowMs);
  assert.deepEqual(
    board.columns.map((col) => [col.key, col.title, col.runs.map((r) => r.id)]),
    [
      ["active", "进行中", ["kb-active"]],
      ["attention", "待处理", ["kb-ready"]],
      ["done", "已结束", ["kb-done"]],
    ],
  );
  assert.equal(board.totalCount, 3);
  assert.equal(formatDurationMs(669 * 60_000 + 6_000), "11h 9m");
  assert.equal(formatDurationMs(120 * 60_000), "2h");
});

test("buildRunProgress computes accurate 4-stage pipeline progress across lifecycle states", () => {
  const planning = buildRunProgress(makeRun("p-plan", { phase: "prepare", status: "running", activeSlot: "planner" }));
  assert.equal(planning.percent, 0);
  assert.equal(planning.completedStages, 0);
  assert.equal(planning.stages[0].status, "active");

  const waitingPlan = buildRunProgress(makeRun("p-wait", {
    phase: "prepare",
    status: "needs_input",
    plan: {
      summary: "Plan",
      executionKind: "git-code",
      steps: ["s1"],
      acceptance: ["a1"],
      commands: [],
      affectedAreas: [],
      questions: [{ id: "q1", prompt: "选哪个？", options: ["A", "B"] }],
    },
  }));
  assert.equal(waitingPlan.percent, 0);
  assert.equal(waitingPlan.stages[0].status, "waiting");

  const rework = buildRunProgress(makeRun("p-rework", {
    phase: "build",
    status: "running",
    activeSlot: "builder",
    reworkRound: 1,
    maxRework: 2,
    slotAgentIds: { planner: "ag-p", builder: "ag-b", reviewer: "ag-r" },
  }));
  assert.equal(rework.percent, 25);
  assert.equal(rework.completedStages, 1);
  assert.equal(rework.stages[1].detailLabel, "返工 #1");
  assert.equal(rework.stages[1].agentId, "ag-b");

  const reviewed = makeRun("p-ready", {
    phase: "review",
    status: "ready",
    review: {
      verdict: "approved",
      summary: "通过",
      blockers: [],
      advisories: [],
      unverified: [],
      commitSha: null,
      at: T3,
    },
  });
  const missing = buildRunProgress(reviewed);
  assert.equal(missing.completedStages, 2);
  assert.equal(missing.stages[2].status, "waiting");
  assert.equal(missing.stages[3].status, "pending");
  const failed = buildRunProgress({ ...reviewed, checkRuns: [makeCheck("failed", { exitCode: 1 })] });
  assert.equal(failed.stages[2].status, "error");
  assert.equal(failed.stages[3].status, "pending");
  const ready = buildRunProgress({ ...reviewed, checkRuns: [makeCheck("passed")] });
  assert.equal(ready.percent, 75);
  assert.equal(ready.completedStages, 3);
  assert.equal(ready.stages[2].status, "done");
  assert.equal(ready.stages[3].status, "waiting");
  assert.equal(ready.stages[3].detailLabel, "待验收");

  const done = buildRunProgress(makeRun("p-done", { phase: "done", status: "done" }));
  assert.equal(done.percent, 100);
  assert.equal(done.completedStages, 4);
});

test("buildRunSessions and resolveWorkbenchSelection manage multi-session tree selection stably", () => {
  const run = makeRun("run-multi", {
    phase: "review",
    status: "ready",
    leadAgentId: "ag-builder",
    slotAgentIds: {
      planner: "ag-planner",
      builder: "ag-builder",
      reviewer: "ag-reviewer",
    },
    build: {
      summary: "双 VM 手动部署完成",
      changedFiles: [],
      commitSha: null,
      at: T2,
    },
    review: {
      verdict: "approved",
      summary: "复核通过，零 Git 变更",
      blockers: [],
      advisories: ["切流前确认域名"],
      unverified: ["未重跑远程测试"],
      commitSha: null,
      at: T3,
    },
  });

  const sessions = buildRunSessions(run, [], {}, [
    { id: "ag-builder", status: "running", model: "gpt-6.3-astra", lastActivityAt: T4 },
  ]);
  assert.equal(sessions.length, 3);
  assert.deepEqual(sessions.map((s) => [s.roleLabel, s.agentId]), [
    ["规划", "ag-planner"],
    ["编码", "ag-builder"],
    ["独立复核", "ag-reviewer"],
  ]);
  assert.equal(sessions[1]!.status, "running");
  assert.equal(sessions[1]!.modelLabel, "gpt-6.3-astra");
  assert.equal(sessions[1]!.summary, "双 VM 手动部署完成");
  assert.equal(sessions[2]!.summary, "复核通过，零 Git 变更");

  const livePatched = applyLiveAgentToSession(sessions[0]!, {
    id: "ag-planner",
    requiresAttention: true,
    attentionReason: "permission",
  });
  assert.equal(livePatched.status, "waiting");
  assert.equal(livePatched.statusLabel, "待审批");

  const selId = sessionSelectionId("run-multi", "ag-builder");
  assert.deepEqual(parseSessionSelectionId(selId), { runId: "run-multi", agentId: "ag-builder" });

  const peer = makeRun("run-peer", { phase: "build", status: "running", updatedAt: T4 });
  const queue = buildTriageQueue([peer, run]);
  assert.deepEqual(resolveWorkbenchSelection(selId, [peer, run], queue), {
    kind: "session",
    runId: "run-multi",
    agentId: "ag-builder",
  });
  assert.deepEqual(resolveWorkbenchSelection(sessionSelectionId("deleted-run", "ag-x"), [peer], buildTriageQueue([peer])), {
    kind: "run",
    runId: "run-peer",
  });
});

test("archived runs are separated from completed columns, sidebar indicators, and workspace badges", () => {
  const activeRun = makeRun("run-active", {
    phase: "build",
    status: "running",
    workspaceId: "ws-1",
    updatedAt: T4,
  });
  const doneRun = makeRun("run-done", {
    phase: "done",
    status: "done",
    workspaceId: "ws-2",
    updatedAt: T3,
  });
  const archivedOld = makeRun("run-arch-1", {
    phase: "done",
    status: "done",
    workspaceId: "ws-3",
    updatedAt: T2,
    archivedAt: T3,
  });
  const archivedNew = makeRun("run-arch-2", {
    phase: "canceled",
    status: "canceled",
    workspaceId: "ws-3",
    updatedAt: T1,
    archivedAt: T4,
  });

  const board = buildKanbanColumns([activeRun, doneRun, archivedOld, archivedNew], "", Date.parse(T4));
  assert.deepEqual(board.columns[0].runs.map((r) => r.id), ["run-active"]);
  assert.deepEqual(board.columns[2].runs.map((r) => r.id), ["run-done"]);
  assert.deepEqual(board.archived.map((r) => r.id), ["run-arch-2", "run-arch-1"]);
  assert.equal(board.totalCount, 2);

  const sidebar = summarizeSidebarIndicators([activeRun, doneRun, archivedOld, archivedNew]);
  assert.equal(sidebar.running, 1);
  assert.equal(sidebar.completed, 1);
  assert.equal(pickWorkspaceRun([archivedOld, archivedNew], "ws-3"), null);
  assert.equal(pickWorkspaceRun([doneRun, archivedOld], "ws-2")?.id, "run-done");
});

test("multi-repo model helpers format project labels, search across repos/groups, and key checkRuns per repo", () => {
  const single = makeRun("single-1", { projectName: "org/songjian-api" });
  assert.equal(runProjectDisplayLabel(single), "songjian-api");

  const makeRepoTarget = (
    projectId: string,
    projectName: string,
    alias: string,
    order: number,
    branch = "factory/shared-1",
  ) => ({
    projectId,
    projectName,
    alias,
    role: "service" as const,
    order,
    workspaceId: `ws-${alias}`,
    workspaceName: `ws-${alias}`,
    cwd: `/tmp/${alias}`,
    isGitRepo: true,
    worktreeIsolated: true,
    branch,
    baseSha: "a".repeat(40),
    baseBranch: "main",
    envTemplates: {},
    diffStats: null,
    preview: null,
    stagingDeployment: null,
    prUrl: null,
    prNumber: null,
    prPlatform: null,
    merged: false,
    remoteBranchDeleted: false,
    worktreeCleaned: false,
    workspaceArchived: false,
    previewReleased: false,
  });

  const groupedRun = makeRun("multi-group", {
    projectId: "proj-be",
    projectName: "org/songjian-api",
    projectGroupId: "grp-1",
    projectGroupName: "送检系统",
    repos: [
      makeRepoTarget("proj-fe", "org/songjian-web", "frontend", 1, "factory/export-fe"),
      makeRepoTarget("proj-be", "org/songjian-api", "backend", 0, "factory/export-be"),
    ],
  });
  assert.equal(runProjectDisplayLabel(groupedRun), "送检系统 (2 仓)");

  const adhocTwo = makeRun("multi-adhoc-2", {
    projectGroupName: null,
    repos: [
      makeRepoTarget("proj-fe", "org/songjian-web", "frontend", 2),
      makeRepoTarget("proj-be", "org/songjian-api", "backend", 0),
    ],
  });
  assert.equal(runProjectDisplayLabel(adhocTwo), "songjian-api + songjian-web");

  const adhocThree = makeRun("multi-adhoc-3", {
    projectGroupName: null,
    repos: [
      makeRepoTarget("proj-docs", "org/songjian-docs", "docs", 2),
      makeRepoTarget("proj-be", "org/songjian-api", "backend", 0),
      makeRepoTarget("proj-fe", "org/songjian-web", "frontend", 1),
    ],
  });
  assert.equal(runProjectDisplayLabel(adhocThree), "songjian-api + songjian-web +1");

  // Search matches projectGroupName, companion repo projectName, alias, and branch
  assert.deepEqual(buildTriageQueue([single, groupedRun], "送检系统").active.map((r) => r.id), ["multi-group"]);
  assert.deepEqual(buildTriageQueue([single, groupedRun], "songjian-web").active.map((r) => r.id), ["multi-group"]);
  assert.deepEqual(buildTriageQueue([single, groupedRun], "frontend").active.map((r) => r.id), ["multi-group"]);
  assert.deepEqual(buildTriageQueue([single, groupedRun], "export-fe").active.map((r) => r.id), ["multi-group"]);

  // latestCheckRunsByCommand keys by repoId + command so identical commands in different repos do not clobber each other
  const multiChecked = makeRun("multi-checks", {
    phase: "review",
    status: "ready",
    repos: groupedRun.repos,
    review: {
      verdict: "approved",
      summary: "Reviewed",
      blockers: [],
      advisories: [],
      unverified: [],
      commitSha: "b".repeat(40),
      at: T3,
    },
    checkRuns: [
      makeCheck("be-fail", { command: "npm test", repoId: "proj-be", repoName: "songjian-api", exitCode: 1, failed: 1, at: T2 }),
      makeCheck("fe-pass", { command: "npm test", repoId: "proj-fe", repoName: "songjian-web", exitCode: 0, passed: 10, at: T3 }),
    ],
  });
  const missingBackendCheck = {
    ...multiChecked,
    repos: multiChecked.repos.map((repo) => ({
      ...repo, diffStats: { fileCount: 1, insertions: 1, deletions: 0, files: [] },
    })),
    checkRuns: multiChecked.checkRuns.slice(1),
  };
  assert.equal(workbenchRunOverview(missingBackendCheck).status, "还有项目没检查");
  assert.equal(buildAcceptanceSummary(missingBackendCheck).readinessTone, "partial");
  assert.match(buildAcceptanceProofBrief(missingBackendCheck).proofLine, /还有项目没检查/);
  assert.equal(buildRunProgress(missingBackendCheck).stages[3].status, "pending");
  const blockedSummary = buildAcceptanceSummary(multiChecked);
  assert.equal(blockedSummary.readinessTone, "blocked", "passing frontend npm test must not mask failing backend npm test");
  assert.equal(blockedSummary.verifiedChecks.length, 1);
  assert.equal(blockedSummary.failedChecks.length, 1);
  assert.equal(blockedSummary.failedChecks[0]?.repoId, "proj-be");
  assert.equal(blockedSummary.verifiedChecks[0]?.repoId, "proj-fe");

  const bothPassed = buildAcceptanceSummary({
    ...multiChecked,
    checkRuns: [
      ...multiChecked.checkRuns,
      makeCheck("be-pass", { command: "npm test", repoId: "proj-be", repoName: "songjian-api", exitCode: 0, passed: 15, at: T4 }),
    ],
  });
  assert.equal(bothPassed.readinessTone, "ready");
  assert.equal(bothPassed.failedChecks.length, 0);
  assert.equal(bothPassed.verifiedChecks.length, 2, "both backend and frontend npm test results must be retained");
});

test("zero-exit check runs with failed > 0 are classified as failed across summary, proof brief, and artifact stats", () => {
  const approvedReview = {
    verdict: "approved" as const,
    summary: "Reviewed",
    blockers: [] as string[],
    advisories: [] as string[],
    unverified: [] as string[],
    commitSha: "b".repeat(40),
    at: T3,
  };

  const singleZeroExitFail = makeRun("zero-exit-single", {
    phase: "review",
    status: "ready",
    review: approvedReview,
    checkRuns: [
      makeCheck("c-zero-fail", { command: "npm test", exitCode: 0, passed: 10, failed: 2, at: T2 }),
    ],
  });
  const singleSummary = buildAcceptanceSummary(singleZeroExitFail);
  assert.equal(singleSummary.readinessTone, "blocked");
  assert.equal(singleSummary.readinessLabel, "有阻塞需拍板");
  assert.equal(singleSummary.headline, "1 项自动检查未通过");
  assert.equal(singleSummary.verifiedChecks.length, 0);
  assert.equal(singleSummary.failedChecks.length, 1);

  const singleProof = buildAcceptanceProofBrief(singleZeroExitFail);
  assert.equal(singleProof.proofTone, "blocked");
  assert.equal(singleProof.verdictLabel, "有阻塞需拍板");
  assert.match(singleProof.proofLine, /自动检查 1\/1 项未通过/);

  const singleStats = buildArtifactStats(singleZeroExitFail, Date.parse(T4));
  assert.equal(singleStats.checksPassed, 0);
  assert.equal(singleStats.checksFailed, 1);
  assert.equal(singleStats.totalChecks, 1);
  assert.equal(singleStats.totalTestsFailed, 2);
  assert.equal(singleStats.checkBadgeLabel, "2 ✗");
  assert.equal(singleStats.checkBadgeTone, "danger");
  assert.equal(singleStats.teamPulse.dotTone, "danger");
  assert.equal(singleStats.teamPulse.roleLabel, "自动检查未通过");

  const mixedZeroExitFail = makeRun("zero-exit-mixed", {
    phase: "review",
    status: "ready",
    review: approvedReview,
    checkRuns: [
      makeCheck("c-tsc", { kind: "check", command: "npx tsc --noEmit", exitCode: 0, passed: undefined, failed: undefined, at: T2 }),
      makeCheck("c-test-fail", { command: "npm test", exitCode: 0, passed: 10, failed: 1, at: T2 }),
    ],
  });
  const mixedSummary = buildAcceptanceSummary(mixedZeroExitFail);
  assert.equal(mixedSummary.readinessTone, "blocked");
  assert.equal(mixedSummary.verifiedChecks.length, 1);
  assert.equal(mixedSummary.failedChecks.length, 1);

  const mixedProof = buildAcceptanceProofBrief(mixedZeroExitFail);
  assert.equal(mixedProof.proofTone, "blocked");
  assert.match(mixedProof.proofLine, /自动检查 1\/2 项未通过/);

  const mixedStats = buildArtifactStats(mixedZeroExitFail, Date.parse(T4));
  assert.equal(mixedStats.checksPassed, 1);
  assert.equal(mixedStats.checksFailed, 1);
  assert.equal(mixedStats.totalChecks, 2);
  assert.equal(mixedStats.checkBadgeLabel, "1 ✗");
  assert.equal(mixedStats.checkBadgeTone, "danger");
  assert.equal(mixedStats.teamPulse.dotTone, "danger");
  assert.equal(mixedStats.teamPulse.roleLabel, "自动检查未通过");

  const recovered = makeRun("zero-exit-recovered", {
    phase: "review",
    status: "ready",
    review: approvedReview,
    checkRuns: [
      makeCheck("c-old-zero-fail", { command: "npm test", exitCode: 0, passed: 10, failed: 1, at: T2 }),
      makeCheck("c-new-pass", { command: "npm test", exitCode: 0, passed: 12, failed: 0, at: T3 }),
    ],
  });
  const recoveredSummary = buildAcceptanceSummary(recovered);
  assert.equal(recoveredSummary.readinessTone, "ready");
  assert.equal(recoveredSummary.verifiedChecks.length, 1);
  assert.equal(recoveredSummary.failedChecks.length, 0);

  const recoveredStats = buildArtifactStats(recovered, Date.parse(T4));
  assert.equal(recoveredStats.checksPassed, 1);
  assert.equal(recoveredStats.checksFailed, 0);
  assert.equal(recoveredStats.checkBadgeTone, "success");
  assert.equal(recoveredStats.teamPulse.dotTone, "success");
  assert.equal(recoveredStats.teamPulse.roleLabel, "可以验收");
});

test("acceptance keeps distinct repository and command pairs and respects same-time retries", () => {
  const run = makeRun("compound-checks", {
    checkRuns: [
      makeCheck("failed", { repoId: "a", command: "b::test", failed: 1 }),
      makeCheck("other", { repoId: "a::b", command: "test" }),
      makeCheck("first", { repoId: "a", command: "lint", failed: 1 }),
      makeCheck("retry", { repoId: "a", command: "lint" }),
      makeCheck("late", { repoId: "a", command: "lint", failed: 1, at: T1 }),
    ],
  });
  const summary = buildAcceptanceSummary(run);
  assert.deepEqual(summary.failedChecks.map((check) => check.id), ["failed"]);
  assert.deepEqual(summary.verifiedChecks.map((check) => check.id), ["other", "retry"]);
});

test("batch cleanup choices protect unknown, dirty and remote worktrees", () => {
  const runs = ["clean", "dirty", "unknown", "remote", "running", "archived"].map((id) => makeRun(id, {
    status: id === "running" ? "running" : "ready",
    archivedAt: id === "archived" ? T4 : null,
  }));
  const rows = batchCleanupRows(runs, [
    { runId: "clean", worktreeStatus: "clean" },
    { runId: "dirty", worktreeStatus: "dirty", dirtyFileCount: 3 },
    { runId: "remote", worktreeStatus: "missing", skipReason: "active_remote_step" },
  ]);
  assert.deepEqual(rows.map(({ runId, safe }) => [runId, safe]),
    [["clean", true], ["dirty", false], ["unknown", false], ["remote", false]]);
  assert.match(rows[1]!.worktreeLabel, /3 个文件/);
});

test("外部 PR 判定覆盖单仓、非 Git 和终态", () => {
  const run = makeRun("external-pr", { phase: "review", status: "ready", prNumber: 42 });
  const state = resolveExternalPrUiState(run);
  assert.equal(state.hasLinkedPr, true);
  assert.equal(state.allPrsKnown, true);
  assert.equal(state.showPrStatusBar, true);
  assert.equal(state.showTopDiscard, false);
  assert.equal(resolveExternalPrUiState({ ...run, prNumber: null }).showPrStatusBar, false);
  assert.equal(resolveExternalPrUiState({ ...run, executionKind: "ops-local" }).showPrStatusBar, false);

  for (const phase of ["done", "canceled"] as const) {
    const terminal = resolveExternalPrUiState({ ...run, phase, status: phase });
    assert.equal(terminal.isTerminal, true);
    assert.equal(terminal.showPrStatusBar, false);
    assert.equal(terminal.showRemoteRecoveryBanner, false);
    assert.equal(terminal.showTopDiscard, false);
  }
});

test("多仓 PR 判定要求所有参与仓库可对账，排除 skipped 回执", () => {
  const run = FactoryRunSchema.parse({
    ...makeRun("multi-pr", { phase: "review", status: "ready" }),
    repos: [
      { projectId: "a", projectName: "A", alias: "A", workspaceId: "a", workspaceName: "A", cwd: "/a", prNumber: 42 },
      { projectId: "b", projectName: "B", alias: "B", workspaceId: "b", workspaceName: "B", cwd: "/b" },
    ],
    delivery: {
      mode: "push-pr", targetBranch: "main", prUrl: null, commitSha: null, worktreeCleaned: false,
      summary: "", at: T1,
      repos: [{ projectId: "b", projectName: "B", alias: "B", summary: "" }],
    },
  });
  const partial = resolveExternalPrUiState(run);
  assert.equal(partial.showPrStatusBar, true);
  assert.equal(partial.allPrsKnown, false);
  run.delivery!.repos![0]!.skipped = true;
  assert.equal(resolveExternalPrUiState(run).allPrsKnown, true);
  run.delivery!.repos![0]!.prNumber = 43;
  run.repos[0]!.prNumber = null;
  const skippedOnly = resolveExternalPrUiState(run);
  assert.equal(skippedOnly.hasLinkedPr, false);
  assert.equal(skippedOnly.allPrsKnown, false);
  assert.equal(skippedOnly.showPrStatusBar, false);
});

test("远端漂移优先显示恢复条，部分 PR 已知可刷新但不能同步 HEAD", () => {
  const run = makeRun("remote-drift", {
    phase: "review", status: "ready",
    events: [{ id: "drift", at: T1, phase: "review", slot: "host", kind: "remote_head_drifted", detail: "HEAD changed" }],
    remoteDelivery: [{
      projectId: "proj-1", workspaceId: "ws-1", cwd: "/tmp/alpha-wt", projectCwd: "/alpha",
      branch: "factory/alpha-task", baseSha: null, targetBranch: "main", host: "github.com", slug: "org/repo",
      platform: "github", headSha: "a".repeat(40), step: "create", prNumber: 42,
    }],
  });
  const recovery = resolveExternalPrUiState(run);
  assert.equal(recovery.hasLinkedPr, true);
  assert.equal(recovery.allPrsKnown, true);
  assert.equal(recovery.showRemoteRecoveryBanner, true);
  assert.equal(recovery.showTopDiscard, true);
  assert.equal(recovery.showPrStatusBar, false);
  const partial = resolveExternalPrUiState({
    ...run,
    remoteDelivery: [...run.remoteDelivery!, { ...run.remoteDelivery![0]!, projectId: "b", prNumber: undefined }],
  });
  assert.equal(partial.hasLinkedPr, true);
  assert.equal(partial.allPrsKnown, false);
  assert.equal(resolveExternalPrUiState({ ...run, events: [] }).showRemoteRecoveryBanner, false);
  assert.equal(resolveExternalPrUiState({ ...run, phase: "done", status: "done" }).showRemoteRecoveryBanner, false);
});

test("delivery remains pending until review and checks allow acceptance", () => {
  const ready = makeRun("deliverable", {
    phase: "review", status: "ready",
    review: { verdict: "approved", summary: "已复核", blockers: [], advisories: [], unverified: [], commitSha: null, at: T3 },
    checkRuns: [makeCheck("delivery-check", { command: "npm test", exitCode: 0, passed: 1, failed: 0 })],
  });
  assert.equal(buildRunProgress(ready).stages[3].detailLabel, "待验收");

  for (const overrides of [
    { phase: "prepare", status: "running" },
    { phase: "build", status: "failed" },
    { phase: "build", status: "interrupted" },
    { phase: "review", status: "ready" },
    { ...ready, review: { ...ready.review!, verdict: "rework", blockers: ["需修改"] } },
    { ...ready, review: { ...ready.review!, unverified: ["仍需验证"] } },
    { ...ready, checkRuns: [makeCheck("failed-check", { exitCode: 1, failed: 1 })] },
  ] satisfies Partial<FactoryRun>[]) {
    const stage = buildRunProgress(makeRun("undeliverable", overrides)).stages[3];
    assert.equal(stage.status, "pending");
    assert.equal(stage.detailLabel, "待开始");
  }
});

test("review readiness agrees across the overview, badge and pipeline", () => {
  const approved: NonNullable<FactoryRun["review"]> = {
    verdict: "approved", summary: "已复核", blockers: [], advisories: [], unverified: [], commitSha: null, at: T3,
  };
  const pass = makeCheck("pass", { command: "npm test", exitCode: 0, passed: 2, failed: 0, at: T3 });
  const fail = makeCheck("fail", { command: pass.command, exitCode: 1, failed: 1, at: T2 });
  const cases = [
    ["复核发现问题", "danger", { review: { ...approved, verdict: "rework", blockers: ["需复查权限"] } }],
    ["复核发现问题 · 自动检查未通过", "danger", { review: { ...approved, verdict: "rework", blockers: ["需复查权限"] }, checkRuns: [fail] }],
    ["待独立复核", "warning", { review: null }],
    ["未跑自动检查", "warning", { checkRuns: [] }],
    ["未能确认测试数量", "warning", { checkRuns: [{ ...pass, passed: undefined, failed: undefined }] }],
    ["部分未验证", "warning", { review: { ...approved, unverified: ["实机"] } }],
    ["自动检查未通过", "danger", { checkRuns: [fail] }],
    ["可以验收", "success", { checkRuns: [pass, fail] }],
    ["可以验收", "success", {}],
  ] satisfies [string, string, Partial<FactoryRun>][];
  for (const [label, tone, overrides] of cases) {
    const run = makeRun("ready", { phase: "review", status: "ready", review: approved, checkRuns: [pass], ...overrides });
    const overview = workbenchRunOverview(run);
    assert.equal(overview.status, tone === "success" ? "复核完成" : label);
    assert.equal(overview.tone, tone);
    assert.deepEqual(runStatusBadge(run), { label, tone });
    const progress = buildRunProgress(run);
    assert.equal(progress.label.split(" · ").slice(1).join(" · "), label);
    assert.equal(progress.tone, tone);
    assert.equal(progress.stages[3].detailLabel, tone === "success" ? "待验收" : "待开始");

    const previewFailed = { ...run, preview: {
      status: "failed", url: null, note: null, source: "remote-docker", updatedAt: T3,
    } } satisfies FactoryRun;
    const primary = tone === "success" ? "预览失败" : label;
    const primaryTone = tone === "success" ? "danger" : tone;
    const combinedOverview = workbenchRunOverview(previewFailed);
    assert.equal(combinedOverview.status, primary);
    assert.equal(combinedOverview.tone, primaryTone);
    assert.match(combinedOverview.impact ?? "", /预览未能启动/);
    if (run.review?.blockers.length) assert.match(combinedOverview.issue ?? "", /需复查权限/);
    assert.deepEqual(runStatusBadge(previewFailed), { label: primary, tone: primaryTone });
    const combinedProgress = buildRunProgress(previewFailed);
    assert.equal(combinedProgress.label.split(" · ").slice(1).join(" · "), primary);
    assert.equal(combinedProgress.tone, primaryTone);
    assert.equal(buildTriageQueue([previewFailed], primary.split(" · ")[0]).counts.matched, 1);
    assert.equal(buildTriageQueue([previewFailed], "预览失败").counts.matched, tone === "success" ? 1 : 0);
  }
});

test("review-ready progress preserves preview and PR outcomes over verification success", () => {
  const at = T3;
  const ready = makeRun("verified", {
    phase: "review", status: "ready",
    review: { verdict: "approved", summary: "已复核", blockers: [], advisories: [], unverified: [], commitSha: null, at },
    checkRuns: [makeCheck("passed", { exitCode: 0, passed: 1, failed: 0 })],
  });
  const previewFailed = makeRun("preview-failed", { ...ready,
    preview: { status: "failed", url: null, note: null, source: "remote-docker", updatedAt: at },
  });
  assert.equal(buildRunProgress(previewFailed).tone, "danger");
  assert.match(buildRunProgress(previewFailed).label, /预览失败/);

  const delivery = { mode: "push-pr", targetBranch: "main", prUrl: "https://example.test/pull/42", prNumber: 42, prState: "open", summary: "示例", at,
    commitSha: null, worktreeCleaned: false } as const;
  const prEvent = { id: "pr", at, phase: "review", slot: "host", detail: "示例" } as const;
  for (const overrides of [
    { stopAt: "pr", events: [] },
    { stopAt: "preview", events: [{ ...prEvent, kind: "pr_ready" }] },
    { stopAt: "pr", events: [{ ...prEvent, kind: "pr_reconciled" }] },
  ] satisfies Partial<FactoryRun>[]) {
    const pr = makeRun("open-pr", { ...ready, delivery, ...overrides });
    assert.equal(buildRunProgress(pr).tone, "info");
    assert.match(buildRunProgress(pr).label, /已有 PR，待核对|PR 待人工合并/);
  }
  const legacyPr = buildRunProgress(makeRun("legacy-pr", { ...ready, prNumber: 42 }));
  assert.equal(legacyPr.tone, "warning");
  assert.match(legacyPr.label, /已有 PR，待核对/);
  for (const [prState, tone] of [["merged", "success"], ["closed", "warning"]] as const) {
    assert.equal(buildRunProgress(makeRun(prState, { ...ready, delivery: { ...delivery, prState } })).tone, tone);
  }
});

test("active reviewers keep the review stage active across canonical and legacy phases", () => {
  for (const phase of ["build", "review"] as const) {
    const progress = buildRunProgress(makeRun("reviewing", { phase, status: "running", activeSlot: "reviewer" }));
    assert.equal(progress.label, "2/4 · 独立复核中");
    assert.equal(progress.percent, 50);
    assert.equal(progress.stages[2].status, "active");
    assert.equal(progress.stages[2].detailLabel, "复核中");
    assert.equal(progress.stages[3].status, "pending");
    assert.equal(progress.stages[3].detailLabel, "待开始");
  }
});

test("delivery failure and pre-delivery interruption have distinct progress states", () => {
  const progress = (status: FactoryRun["status"], prNumber: number | null = null) =>
    buildRunProgress(makeRun("delivery-progress", { phase: "review", status, prNumber }));
  const stageState = ({ stages }: ReturnType<typeof buildRunProgress>) => [stages[3].status, stages[3].detailLabel];

  assert.deepEqual(stageState(progress("running")), ["active", "交付中"]);
  assert.deepEqual(stageState(progress("failed")), ["error", "交付失败"]);
  assert.match(progress("failed").label, /交付失败$/);
  assert.deepEqual(stageState(progress("interrupted")), ["pending", "待开始"]);
  assert.match(progress("interrupted").label, /已暂停$/);
  assert.deepEqual(stageState(progress("ready", 42)), ["waiting", "已有 PR，待核对"]);
  assert.deepEqual(stageState(progress("failed", 42)), ["error", "合并状态未确认"]);
  assert.deepEqual(stageState(progress("interrupted", 42)), ["waiting", "合并状态未确认"]);
});

test("only live permission requests interrupt work, including while a previous review is being fixed", () => {
  const event = { id: "p", phase: "build", slot: "builder", at: T1, kind: "permission_waiting", detail: "internal" } as const;
  const run = makeRun("permission", {
    phase: "build", status: "running", activeSlot: "builder", activeAgentId: "agent", events: [event],
    review: { verdict: "rework", summary: "fix", blockers: ["old"], advisories: [], unverified: [], commitSha: null, at: T1 },
    reworkRound: 1, updatedAt: T1,
  });
  const resumed = { ...run, events: [event, { ...event, id: "c", kind: "permission_cleared" }] };
  assert.equal(buildKanbanColumns([run], "", Date.parse(T1)).columns[1].runs.length, 1);
  assert.equal(summarizeSidebarIndicators([run]).waiting, 1);
  assert.equal(summarizeWorkspaceBadge(run)?.label, "需要授权");
  assert.equal(workbenchRunOverview(run).status, "需要授权");
  assert.equal(runStatusBadge(run).tone, "warning");
  assert.equal(buildInboxBuckets([resumed], "", Date.parse(T4)).exceptions.length, 0);
  assert.equal(summarizeSidebarIndicators([resumed]).running, 1);
  assert.equal(workbenchRunOverview(resumed).status, "正在修改");
  assert.equal(summarizeWorkspaceBadge({ ...run, status: "done", phase: "done" }), null);
});

test("parallel review shards drive live status, progress, and multi-reviewer session switching", () => {
  const legacy = makeRun("legacy-review", {
    phase: "build",
    status: "running",
    activeSlot: "reviewer",
    activeAgentId: "rev-single",
    slotAgentIds: { planner: "plan-1", builder: "build-1", reviewer: "rev-single" },
  });
  assert.equal(summarizeParallelReview(legacy), null);
  assert.equal(runStatusBadge(legacy).label, "正在复核");
  assert.equal(buildRunProgress(legacy).label, "2/4 · 独立复核中");
  assert.deepEqual(
    buildRunSessions(legacy).map((s) => [s.agentId, s.roleLabel, s.isActive]),
    [
      ["plan-1", "规划", false],
      ["build-1", "编码", false],
      ["rev-single", "独立复核", true],
    ],
  );

  const parallelRun = makeRun("parallel-review", {
    phase: "build",
    status: "running",
    activeSlot: "reviewer",
    activeAgentId: "rev-m2",
    slotAgentIds: { planner: "plan-1", builder: "build-1" },
    reviewShards: [
      {
        id: "shard-1",
        executionId: "11111111-1111-4111-8111-111111111111",
        agentId: "rev-m1",
        workspaceId: "ws-1",
        requirementRevision: 1,
        reworkRound: 0,
        itemIds: ["M1"],
        status: "approved",
        received: true,
        verdict: "approved",
        summary: "M1 已核验通过",
        blockers: [],
        advisories: [],
        unverified: [],
        commitSha: "abc1234",
        startedAt: T1,
        finishedAt: T2,
        error: null,
      },
      {
        id: "shard-2",
        executionId: "22222222-2222-4222-8222-222222222222",
        agentId: "rev-m2",
        workspaceId: "ws-1",
        requirementRevision: 1,
        reworkRound: 0,
        itemIds: ["M2"],
        status: "running",
        received: false,
        verdict: null,
        summary: null,
        blockers: [],
        advisories: [],
        unverified: [],
        commitSha: null,
        startedAt: T2,
        finishedAt: null,
        error: null,
      },
      {
        id: "shard-3",
        executionId: "33333333-3333-4333-8333-333333333333",
        agentId: "rev-m3",
        workspaceId: "ws-1",
        requirementRevision: 1,
        reworkRound: 0,
        itemIds: ["M3"],
        status: "running",
        received: false,
        verdict: null,
        summary: null,
        blockers: [],
        advisories: [],
        unverified: [],
        commitSha: null,
        startedAt: T2,
        finishedAt: null,
        error: null,
      },
      {
        id: "shard-4",
        executionId: "44444444-4444-4444-8444-444444444444",
        agentId: null,
        workspaceId: null,
        requirementRevision: 1,
        reworkRound: 0,
        itemIds: ["M4"],
        status: "queued",
        received: false,
        verdict: null,
        summary: null,
        blockers: [],
        advisories: [],
        unverified: [],
        commitSha: null,
        startedAt: null,
        finishedAt: null,
        error: null,
      },
    ],
  });

  const summary = summarizeParallelReview(parallelRun);
  assert.ok(summary);
  assert.equal(summary.total, 4);
  assert.equal(summary.completed, 1);
  assert.equal(summary.running, 2);
  assert.equal(summary.queued, 1);
  assert.equal(summary.approved, 1);
  assert.equal(summary.isActive, true);

  assert.equal(workbenchRunOverview(parallelRun).status, "正在并行复核（1/4，2 路进行中）");
  assert.equal(runStatusBadge(parallelRun).label, "并行复核 1/4");
  assert.equal(summarizeWorkspaceBadge(parallelRun)?.label, "并行复核 1/4");
  assert.equal(latestProgressLabel(parallelRun), "正在并行复核（已完成 1/4，2 路运行中）…");
  assert.equal(buildPhaseStepper(parallelRun)[1].subLabel, "并行复核 1/4");
  assert.equal(buildArtifactStats(parallelRun).teamPulse.roleLabel, "并行复核 1/4");
  assert.equal(buildArtifactStats(parallelRun).teamPulse.stateLabel, "2 路运行中");

  const progress = buildRunProgress(parallelRun);
  assert.equal(progress.label, "2/4 · 并行复核中 (1/4 · 2 路)");
  assert.equal(progress.stages[2].detailLabel, "并行 1/4 · 2 路中");
  assert.equal(progress.stages[2].agentId, "rev-m2");

  const sessions = buildRunSessions(parallelRun);
  assert.deepEqual(
    sessions.map((s) => [s.agentId, s.roleLabel, s.status, s.statusLabel, s.isActive]),
    [
      ["plan-1", "规划", "idle", "已结束", false],
      ["build-1", "编码", "idle", "已结束", false],
      ["rev-m1", "独立复核 · M1", "done", "已通过", false],
      ["rev-m2", "独立复核 · M2", "running", "复核中", true],
      ["rev-m3", "独立复核 · M3", "running", "复核中", true],
    ],
  );
  assert.equal(sessions[2]?.summary, "M1 已核验通过");
  assert.equal(sessions[3]?.shard?.id, "shard-2");
});

test("岗位树保留每轮派发，合并实时状态和分片，排除源会话时间线", () => {
  const dispatch = {
    slot: "builder" as const, requirementRevision: 1, reworkRound: 0, profileId: "dev", role: "开发",
    provider: "codex", model: "m1", modeId: null, effort: "medium", observedModel: null, observedEffort: null,
    reason: "实现", complexity: "routine" as const, quotaPct: 45, startedAt: "2026-12-17T08:00:00.000Z",
  };
  const shardId = "11111111-1111-4111-8111-111111111111";
  const run = makeRun("history", {
    phase: "build", status: "running", activeAgentId: "reviewer", activeSlot: "reviewer",
    reworkRound: 1, originAgentId: "source", leadAgentId: "source", slotAgentIds: { builder: "new" },
    dispatches: [
      { ...dispatch, agentId: "source", executionId: "invalid", slot: "planner" },
      { ...dispatch, agentId: "plan", executionId: "p", slot: "planner" },
      { ...dispatch, agentId: "old", executionId: "b1" },
      { ...dispatch, agentId: "new", executionId: "b2", reworkRound: 1, effort: "high", model: "m2" },
      { ...dispatch, agentId: "reviewer", executionId: shardId, slot: "reviewer" },
      { ...dispatch, agentId: "advisor", executionId: "a", advisory: true },
    ],
    reviewShards: [{ id: "s1", executionId: shardId, agentId: "reviewer", itemIds: ["M1"],
      status: "running", requirementRevision: 1, reworkRound: 1, received: false,
      blockers: [], unverified: [], advisories: [], workspaceId: null, verdict: null, summary: null,
      commitSha: null, startedAt: null, finishedAt: null, error: null }],
    events: ["permission_waiting", "remote_head_drifted", "run_resumed", "effort_upgraded", "slot_started"].map(kind =>
      ({ kind, id: kind, phase: "build", slot: "host", detail: kind, at: dispatch.startedAt })),
  });
  const tree = buildSessionTree(run);
  assert.deepEqual(tree.groups.map(group => group.label), ["源会话", "规划", "编码与返工", "独立复核与顾问", "系统审计"]);
  assert.deepEqual(tree.groups[2].nodes.map(n => n.session?.agentId), ["old", "new"]);
  assert.equal(tree.groups[2].nodes[0].historical, true);
  assert.match(tree.groups[2].nodes[1].marker!, /模型切换.*推理升档/);
  assert.equal(tree.groups[3].nodes.length, 2);
  assert.equal(tree.groups[3].nodes[1].marker, "");
  assert.equal(tree.defaultNode.shard?.id, "s1");
  assert.equal(tree.nodes.some(n => n.session?.agentId === "source"), false);
  assert.equal(buildRunProgress(run).stages[0].agentId, "plan");
  assert.equal(systemAuditEvents(run).length, 4);
  const done = { ...run, phase: "done" as const, status: "done" as const };
  assert.equal(buildSessionTree(done).defaultNode.session?.agentId, "reviewer");
  const idle = { ...run, phase: "review" as const, activeAgentId: null, status: "ready" as const };
  assert.equal(buildSessionTree(idle, undefined, new Map([["new", { id: "new", status: "error" }]])).defaultNode.session?.agentId, "new");
  const staleLive = new Map([
    ["old", { id: "old", status: "error", model: "live-override", updatedAt: "2026-12-17T09:59:00.000Z" }],
  ]);
  const idleWithStale = buildSessionTree({
    ...idle,
    reviewShards: [{ ...run.reviewShards![0], status: "approved" }],
  }, undefined, staleLive);
  const oldNode = idleWithStale.groups[2].nodes[0];
  assert.equal(oldNode.session?.status, "idle");
  assert.equal(oldNode.session?.isActive, false);
  assert.equal(oldNode.session?.modelLabel, "m1（请求） · medium（请求）");
  assert.equal(oldNode.session?.updatedAt, dispatch.startedAt);
  assert.equal(idleWithStale.defaultNode.session?.agentId, "reviewer");
  const runningAdvisor = buildSessionTree({
    ...run,
    activeAgentId: "advisor",
    status: "running",
    reviewShards: [{ ...run.reviewShards![0], status: "approved" }],
  }, undefined, new Map([["advisor", { id: "advisor", status: "running", model: "live-advisor" }]]));
  assert.equal(runningAdvisor.defaultNode.session?.agentId, "advisor");
  assert.equal(runningAdvisor.defaultNode.session?.isActive, true);
  assert.deepEqual(buildSessionTree(makeRun("empty", { leadAgentId: null, activeAgentId: null, slotAgentIds: {} }))
    .groups.map(group => group.label), ["系统审计"]);
});
