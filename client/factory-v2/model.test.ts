import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";
import type { PluginSubscriptionHandle, PluginWorkspaceLayout } from "@getpaseo/plugin/client";
import type {
  FactoryLegacyRunSummary,
  FactoryRunV2,
  FactoryV2CheckRun,
  FactoryV2Diff,
  FactoryV2ProfileInfo,
  FactoryV2Snapshot,
} from "../../shared/factory-v2";
import type { FactoryV2StoreClient } from "./store";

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
  DEFAULT_FACTORY_V2_SETTINGS,
  FACTORY_V2_PANEL_ID,
  FACTORY_V2_SCREEN_ID,
  FactoryLegacyRunSummarySchema,
  FactoryRunV2Schema,
  FactoryV2SnapshotSchema,
} = await import("../../shared/factory-v2");
const {
  buildAcceptanceSummary,
  buildPhaseStepper,
  buildTriageQueue,
  formatCompactTimeV2,
  formatDurationMs,
  legacySelectionId,
  patchFactoryV2Settings,
  pickWorkspaceRunV2,
  resolveSelectedRunId,
  runStatusBadgeV2,
  runTitleV2,
  safeUrlV2,
  slotBindingSummaryV2,
  summarizeSidebarIndicatorsV2,
  summarizeWorkspaceBadgeV2,
} = await import("./model");
const {
  createFactoryV2Store,
  factoryV2PanelRunId,
  openFactoryV2Panel,
} = await import("./store");
loader.deregister();

const T1 = "2026-04-01T10:00:00Z";
const T2 = "2026-04-01T11:00:00Z";
const T3 = "2026-04-01T12:00:00Z";
const T4 = "2026-04-01T13:00:00Z";

function makeRun(id: string, overrides: Partial<FactoryRunV2> = {}): FactoryRunV2 {
  return FactoryRunV2Schema.parse({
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

function makeLegacy(id: string, overrides: Partial<FactoryLegacyRunSummary> = {}): FactoryLegacyRunSummary {
  return FactoryLegacyRunSummarySchema.parse({
    id,
    title: `Legacy ${id}`,
    projectName: "OldRepo",
    status: "completed",
    currentStageId: "completed",
    updatedAt: T1,
    prUrl: null,
    summary: "Completed in v1",
    ...overrides,
  });
}

function makeCheck(id: string, overrides: Partial<FactoryV2CheckRun> = {}): FactoryV2CheckRun {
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

function makeSnapshot(runs: FactoryRunV2[], overrides: Partial<FactoryV2Snapshot> = {}): FactoryV2Snapshot {
  return FactoryV2SnapshotSchema.parse({
    runs,
    legacyRuns: [],
    profiles: [],
    slotBindings: { planner: null, builder: null, reviewer: null },
    settings: DEFAULT_FACTORY_V2_SETTINGS,
    updatedAt: T2,
    ...overrides,
  });
}

test("buildTriageQueue groups runs into needsYou, active, completed and collapsed legacy", () => {
  const planWait = makeRun("plan-wait", { phase: "prepare", status: "needs_input", updatedAt: T2 });
  const acceptWait = makeRun("accept-wait", { phase: "review", status: "ready", updatedAt: T4 });
  const failed = makeRun("failed", { phase: "build", status: "failed", updatedAt: T4 });
  const interrupted = makeRun("interrupted", { phase: "build", status: "interrupted", updatedAt: T3 });
  const activeNew = makeRun("active-new", { phase: "build", status: "running", updatedAt: T4 });
  const activeOld = makeRun("active-old", { phase: "prepare", status: "running", updatedAt: T2 });
  const done = makeRun("done", { phase: "done", status: "done", updatedAt: T3 });
  const canceled = makeRun("canceled", { phase: "canceled", status: "canceled", updatedAt: T4 });
  const legacyOld = makeLegacy("v1-old", { updatedAt: T1 });
  const legacyNew = makeLegacy("v1-new", { updatedAt: T3 });

  const queue = buildTriageQueue(
    [done, activeOld, interrupted, planWait, canceled, failed, activeNew, acceptWait],
    [legacyOld, legacyNew],
  );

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
  assert.deepEqual(
    queue.legacy.map((run) => run.id),
    ["v1-new", "v1-old"],
  );

  assert.equal(queue.groups[0].title, "待你确认");
  assert.equal(queue.groups[0].defaultCollapsed, false);
  assert.equal(queue.groups[1].title, "进行中");
  assert.equal(queue.groups[1].defaultCollapsed, false);
  assert.equal(queue.groups[2].title, "已完成");
  assert.equal(queue.groups[2].defaultCollapsed, true);
  assert.equal(queue.legacyGroup.title, "历史任务 (v1 只读)");
  assert.equal(queue.legacyGroup.defaultCollapsed, true);

  assert.deepEqual(queue.counts, {
    total: 8,
    needsYou: 4,
    active: 2,
    completed: 2,
    legacy: 2,
    matched: 8,
  });

  const onlyCompleted = buildTriageQueue([done, canceled], [legacyNew]);
  assert.equal(onlyCompleted.groups[2].defaultCollapsed, false);
  assert.equal(onlyCompleted.legacyGroup.defaultCollapsed, true);
});

test("buildTriageQueue filters across title, projectName, branch, requirement and legacy fields", () => {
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
  const legacy = makeLegacy("v1-oauth", {
    title: "Old OAuth patch",
    projectName: "Gateway",
    summary: "Handled token expiry in v1",
  });

  const byBranchAndReq = buildTriageQueue([runA, runB], [legacy], "  OAUTH   jwt  ");
  assert.deepEqual(byBranchAndReq.needsYou.map((r) => r.id), ["run-a"]);
  assert.deepEqual(byBranchAndReq.active.map((r) => r.id), []);
  assert.deepEqual(byBranchAndReq.legacy.map((r) => r.id), []);

  const byProject = buildTriageQueue([runA, runB], [legacy], "gateway");
  assert.deepEqual(byProject.needsYou.map((r) => r.id), ["run-a"]);
  assert.deepEqual(byProject.legacy.map((r) => r.id), ["v1-oauth"]);

  const byBranch = buildTriageQueue([runA, runB], [legacy], "stripe-sync");
  assert.deepEqual(byBranch.active.map((r) => r.id), ["run-b"]);
  assert.equal(byBranch.counts.total, 2);
  assert.equal(byBranch.counts.matched, 1);
});

test("resolveSelectedRunId never hijacks selection during live phase transitions or peer updates", () => {
  const runA = makeRun("run-a", { phase: "build", status: "running", updatedAt: T1 });
  const runB = makeRun("run-b", { phase: "build", status: "running", updatedAt: T2 });
  const legacy = makeLegacy("v1-1");

  const initialQueue = buildTriageQueue([runA, runB], [legacy]);
  assert.equal(resolveSelectedRunId(null, [runA, runB], initialQueue), "run-b");

  const runAUrgent = makeRun("run-a", { phase: "review", status: "ready", updatedAt: T4, revision: 5 });
  const urgentQueue = buildTriageQueue([runAUrgent, runB], [legacy]);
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

  const legacySel = legacySelectionId("v1-1");
  assert.equal(resolveSelectedRunId(legacySel, [runAUrgent, runB], urgentQueue), legacySel);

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
      ["1. 立项规划", "waiting", "等待你确认方案"],
      ["2. 开发自证", "pending", "待方案确认"],
      ["3. 验收交付", "pending", "待开发自证完成"],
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
      ["prepare", "done", "方案已确认"],
      ["build", "current", "编码中 · 返工 1/2"],
      ["review", "pending", "待开发自证完成"],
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
  assert.equal(buildReviewing[1].subLabel, "独立复核中");

  const reviewReady = buildPhaseStepper(
    makeRun("s4", { phase: "review", status: "ready", activeSlot: null }),
  );
  assert.deepEqual(
    reviewReady.map((step) => [step.phase, step.status, step.subLabel]),
    [
      ["prepare", "done", "方案已确认"],
      ["build", "done", "自证已完成"],
      ["review", "waiting", "等待你验收交付"],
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
  assert.equal(reviewCapHit[1].subLabel, "已达返工上限 (2/2)");
  assert.equal(reviewCapHit[2].status, "waiting");

  const interrupted = buildPhaseStepper(
    makeRun("s6", { phase: "build", status: "interrupted", reworkRound: 1, maxRework: 2 }),
  );
  assert.equal(interrupted[1].status, "error");
  assert.match(interrupted[1].subLabel, /已中断 · 返工 1\/2/);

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
  assert.equal(done[2].subLabel, "合并到本地分支");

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
  assert.equal(readySummary.readinessLabel, "可交付");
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
  assert.equal(emptyChecks.readinessLabel, "部分通过需留意");
  assert.match(emptyChecks.headline, /尚无通过的宿主验证记录/);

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
  assert.equal(failedCheck.readinessLabel, "存在未解阻塞");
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
  assert.match(reworkCapBlocked.headline, /已达返工上限/);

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
  assert.equal(pickWorkspaceRunV2([wsRunDone, wsRunWait], "ws-1")?.id, "r2");
  assert.equal(summarizeWorkspaceBadgeV2(wsRunDone), null);
  assert.equal(summarizeWorkspaceBadgeV2(wsRunWait)?.label, "工厂 · 待确认方案");
  assert.equal(runStatusBadgeV2(wsRunWait).tone, "warning");
  assert.equal(runTitleV2(makeRun("r3", { title: "", requirement: "Add search bar\nDetails" })), "Add search bar");

  const profiles: FactoryV2ProfileInfo[] = [
    { id: "p-plan", name: "Claude Opus", provider: "anthropic", model: "claude-opus-4", modeId: null, thinkingOptionId: null, notes: null },
    { id: "p-build", name: "Codex", provider: "openai", model: "gpt-5-codex", modeId: null, thinkingOptionId: null, notes: null },
    { id: "p-rev", name: "Claude Sonnet", provider: "anthropic", model: "claude-sonnet-4", modeId: null, thinkingOptionId: null, notes: null },
  ];
  const dual = slotBindingSummaryV2(profiles, { planner: "p-plan", builder: "p-build", reviewer: "p-rev" });
  assert.equal(dual.isDualModel, true);
  assert.match(dual.summaryText, /双模型交叉复核已启用/);

  const same = slotBindingSummaryV2(profiles, { planner: "p-plan", builder: "p-build", reviewer: "p-build" });
  assert.equal(same.isDualModel, false);
  assert.match(same.summaryText, /同一模型/);

  assert.equal(safeUrlV2("https://preview.example.com/app"), "https://preview.example.com/app");
  assert.equal(safeUrlV2("javascript:alert(1)"), null);
  assert.equal(safeUrlV2("http://user:secret@example.com"), null);

  assert.equal(formatCompactTimeV2(T1, Date.parse(T1) + 30_000), "刚刚");
  assert.equal(formatCompactTimeV2(T1, Date.parse(T1) + 120_000), "2m");
  assert.equal(formatDurationMs(450), "450ms");
  assert.equal(formatDurationMs(2350), "2.4s");
  assert.equal(formatDurationMs(125_000), "2m 5s");

  const patched = patchFactoryV2Settings(DEFAULT_FACTORY_V2_SETTINGS, {
    slotProfileIds: { reviewer: "p-rev" },
    remoteDockerEnabled: true,
  });
  assert.equal(patched.slotProfileIds.reviewer, "p-rev");
  assert.equal(patched.remoteDockerEnabled, true);
});

test("createFactoryV2Store manages subscription, busy states, revision merge, reconnect and dispose", async () => {
  type WatchCallback = (snapshot: FactoryV2Snapshot) => void;
  let watchCallback: WatchCallback | null = null;
  const closedCallbacks: ((closed: { error?: Error }) => void)[] = [];
  let subscribeCalls = 0;
  let releaseCalls = 0;
  let openedScreen: unknown = null;

  let resolveApprove: ((value: { run: FactoryRunV2 }) => void) | null = null;
  const runV1 = makeRun("run-1", { phase: "prepare", status: "needs_input", revision: 1, updatedAt: T1 });
  const runV2 = makeRun("run-1", { phase: "build", status: "running", revision: 2, updatedAt: T2 });
  const sampleDiff: FactoryV2Diff = {
    branch: "factory/alpha-task",
    baseSha: "abcdef1",
    stat: "1 file changed",
    files: [{ path: "a.ts", status: "M", insertions: 5, deletions: 1 }],
    patch: "+console.log('hi')",
  };

  const mockClient: FactoryV2StoreClient = {
    async rpc(contract, input) {
      const name = contract.name;
      if (name === "factory-v2.approve-plan") {
        const result = await new Promise<{ run: FactoryRunV2 }>((resolve) => {
          resolveApprove = resolve;
        });
        return result as never;
      }
      if (name === "factory-v2.revise-plan") {
        throw new Error("revision mismatch");
      }
      if (name === "factory-v2.delete-runs") {
        const ids = (input as { runIds: string[] }).runIds;
        return { deletedIds: ids, skippedIds: [] } as never;
      }
      if (name === "factory-v2.get-diff") {
        return sampleDiff as never;
      }
      if (name === "factory-v2.snapshot") {
        return makeSnapshot([runV1], { updatedAt: T1 }) as never;
      }
      return { run: runV2 } as never;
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
    openScreen(input) {
      openedScreen = input;
    },
  };

  const store = createFactoryV2Store(mockClient, {
    firstFrameTimeoutMs: 5_000,
    baseRetryDelayMs: 15,
    maxRetryDelayMs: 50,
  });

  const unsubscribe = store.subscribe(() => {});
  assert.equal(subscribeCalls, 1);
  assert.ok(watchCallback);

  (watchCallback as WatchCallback)(makeSnapshot([runV1], { updatedAt: T1 }));
  assert.equal(store.read().connectionState, "connected");
  assert.equal(store.read().runs[0]?.revision, 1);

  const approvePromise = store.actions.approvePlan({ runId: "run-1", expectedRevision: 1 });
  assert.equal(store.read().isRunBusy("run-1"), true);
  assert.equal(store.read().busyRunIds.has("run-1"), true);

  resolveApprove!({ run: runV2 });
  const updated = await approvePromise;
  assert.equal(updated.revision, 2);
  assert.equal(store.read().isRunBusy("run-1"), false);
  assert.equal(store.read().runs[0]?.revision, 2);

  (watchCallback as WatchCallback)(makeSnapshot([runV1], { updatedAt: T1 }));
  assert.equal(store.read().runs[0]?.revision, 2);

  await assert.rejects(
    store.actions.revisePlan({ runId: "run-1", expectedRevision: 1, feedback: "adjust" }),
    /revision mismatch/,
  );
  assert.equal(store.read().actionError, "revision mismatch");
  store.actions.clearActionError();
  assert.equal(store.read().actionError, null);

  const diff = await store.actions.getDiff({ runId: "run-1" });
  assert.equal(diff.files[0]?.path, "a.ts");

  await store.actions.deleteRuns({ runIds: ["run-1"] });
  assert.equal(store.read().runs.length, 0);
  (watchCallback as WatchCallback)(makeSnapshot([runV1], { updatedAt: T1 }));
  assert.equal(store.read().runs.length, 0);

  assert.equal(store.actions.openOverview("run-1"), true);
  assert.deepEqual(openedScreen, { screenId: FACTORY_V2_SCREEN_ID, params: { runId: "run-1" } });

  closedCallbacks.at(-1)?.({ error: new Error("socket closed") });
  assert.equal(store.read().connectionState, "reconnecting");
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(subscribeCalls, 2);

  unsubscribe();
  assert.ok(releaseCalls >= 2);
  assert.equal(store.read().connectionState, "connecting");
});

test("openFactoryV2Panel records and clears panel run target per workspace layout", () => {
  let lastOpened: unknown = null;
  const layout = {
    open(target: unknown, options: unknown) {
      lastOpened = { target, options };
      return { tabId: "tab-42" };
    },
  } as unknown as PluginWorkspaceLayout;

  openFactoryV2Panel(layout, "run-99");
  assert.deepEqual(lastOpened, {
    target: { panelId: FACTORY_V2_PANEL_ID },
    options: { placement: { type: "beside" } },
  });
  assert.equal(factoryV2PanelRunId(layout, "tab-42"), "run-99");
  assert.equal(factoryV2PanelRunId(layout, "other-tab"), null);

  openFactoryV2Panel(layout);
  assert.equal(factoryV2PanelRunId(layout, "tab-42"), null);
});

test("summarizeSidebarIndicatorsV2 counts running, waiting, and completed runs and omits zeros and canceled runs", () => {
  const empty = summarizeSidebarIndicatorsV2([]);
  assert.deepEqual(empty.items, []);
  assert.equal(empty.accessibilityLabel, "软件工厂");

  const mixed = summarizeSidebarIndicatorsV2([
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
  assert.equal(mixed.accessibilityLabel, "软件工厂，进行中 1，等待确认 3，已完成 2");
});
