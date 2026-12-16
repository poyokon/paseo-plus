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
  FactoryV2PlanSchema,
  FactoryV2SnapshotSchema,
} = await import("../../shared/factory-v2");
const {
  HUMAN_DELIVERY_LABELS,
  HUMAN_PHASE_LABELS,
  buildAcceptanceProofBriefV2,
  buildAcceptanceSummary,
  buildPhaseStepper,
  buildPlanDecisionBriefV2,
  buildTriageQueue,
  detectRunStallV2,
  formatCompactTimeV2,
  formatDurationMs,
  latestProgressLabelV2,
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

  assert.equal(queue.groups[0].title, "等你处理");
  assert.equal(queue.groups[0].defaultCollapsed, false);
  assert.equal(queue.groups[1].title, "正在做");
  assert.equal(queue.groups[1].defaultCollapsed, false);
  assert.equal(queue.groups[2].title, "已完成");
  assert.equal(queue.groups[2].defaultCollapsed, true);
  assert.equal(queue.legacyGroup.title, "历史记录 (v1 只读)");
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
  assert.equal(pickWorkspaceRunV2([wsRunDone, wsRunWait], "ws-1")?.id, "r2");
  assert.equal(summarizeWorkspaceBadgeV2(wsRunDone), null);
  assert.equal(summarizeWorkspaceBadgeV2(wsRunWait)?.label, "等你拍板");
  assert.equal(runStatusBadgeV2(wsRunWait).label, "等你拍板");
  assert.equal(runStatusBadgeV2(wsRunWait).tone, "warning");
  assert.equal(runTitleV2(makeRun("r3", { title: "", requirement: "Add search bar\nDetails" })), "Add search bar");

  const profiles: FactoryV2ProfileInfo[] = [
    { id: "p-plan", name: "Claude Opus", provider: "anthropic", model: "claude-opus-4", modeId: null, thinkingOptionId: null, notes: null },
    { id: "p-build", name: "Codex", provider: "openai", model: "gpt-5-codex", modeId: null, thinkingOptionId: null, notes: null },
    { id: "p-rev", name: "Claude Sonnet", provider: "anthropic", model: "claude-sonnet-4", modeId: null, thinkingOptionId: null, notes: null },
  ];
  const dual = slotBindingSummaryV2(profiles, { planner: "p-plan", builder: "p-build", reviewer: "p-rev" });
  assert.equal(dual.isDualModel, true);
  assert.match(dual.summaryText, /不同模型分工/);

  const same = slotBindingSummaryV2(profiles, { planner: "p-plan", builder: "p-build", reviewer: "p-build" });
  assert.equal(same.isDualModel, false);
  assert.match(same.summaryText, /同一个模型/);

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
  assert.equal(mixed.accessibilityLabel, "软件工厂，正在做 1，等你处理 3，已完成 2");
});

test("buildPlanDecisionBriefV2 distills a 2800-char legacy verbose plan into a 3-second brief with pre-selected defaults", () => {
  const verbosePlan = FactoryV2PlanSchema.parse({
    summary:
      "方案概要：本次任务将在软件工厂 v2 的前端工作台中引入极简决策卡片与交付证据卡片，全面隐藏默认展示的技术细节、冗余步骤清单与冗长命令列表，确保人类操作者能够在 3 秒内扫完核心方向并通过单次点击完成拍板审批，同时保留按需展开完整实施步骤、验收清单、影响区域与 Diff 日志的二级抽屉能力，彻底消除旧版多标签页与超长说明带来的认知负担，并且兼容历史已经持久化的超长方案快照数据结构与字段回退展示逻辑。",
    steps: [
      "第一步：扩展 shared/factory-v2.ts 中的计划与澄清问题结构，向后兼容既有持久化运行记录并补充单元测试覆盖所有边界条件与字段组合，同时确保既有序列化数据无需手动迁移即可直接反序列化并正确呈现风险等级与推荐选项。",
      "第二步：在 server/factory-v2/tools.ts 中收紧计划提交校验规则与系统提示词，确保规划师默认保持沉默，仅在不可逆架构分叉处提出最多 2 个精简问题，并强制校验每个含选项的问题都给出明确推荐默认值以支持单次点击审批。",
      "第三步：更新 server/factory-v2/runner.ts 中的提示词组装逻辑，要求编码和复核阶段只输出简短结论和可验证证据，避免冗长解释和琐碎 P2 吹毛求疵，并在未手动覆盖澄清答案时自动回退到规划师给出的推荐选项。",
      "第四步：在 client/factory-v2/model.ts 中新增 buildPlanDecisionBriefV2 与 buildAcceptanceProofBriefV2 纯投影函数，把历史超长方案与长标题、长选项也稳定压缩到 3 秒可读的极简决策摘要与机器实跑证据条。",
      "第五步：重构 client/factory-v2/focus-cards.tsx 中的阶段一决策卡与阶段三证据验收卡，默认隐藏步骤、命令、影响区域、P2 建议和检查明细，把核心操作按钮直接置于首屏视觉焦点并支持按需一键展开完整方案与验收细节。",
      "第六步：精简 screen.tsx、panel.tsx 与 drawers.tsx，将顶部进度条压成单行横向条并将分支与工作树路径收入技术细节，同时把底部三个技术抽屉合并为单一安静折叠开关，消除多层级卡片堆叠带来的视觉干扰。",
      "第七步：全面更新 client/factory-v2/model.test.ts 与 workbench.test.ts，覆盖 2800 字符历史冗长方案投影、默认推荐预选、折叠展开切换与证据条状态校验，运行完整 typecheck 与全部单元测试确认零回归和零仓规违例。",
    ],
    acceptance: [
      "阶段一决策卡默认只展示风险标签、影响标签、单句方向摘要、预选推荐项的极简问题与主操作栏，不直接铺开步骤和命令列表，即使面对历史 2800 字符以上的超长旧方案也能保证 3 秒内扫完核心拍板信息。",
      "当存在澄清问题时，默认自动预选 AI 推荐选项或首个选项，人类无需逐项勾选即可一键点击批准开干，自定义输入框默认完全隐藏，仅在用户明确点击自定义按钮后才展开编辑。",
      "点击查看详细方案后可以完整展开原始摘要、全部实施步骤、验收清单、受影响区域、验证命令与完整问题原文，保证降噪隐藏细节的同时不丢失任何可追溯的技术上下文。",
      "阶段三验收卡默认只展示可交付或阻塞结论、机器实跑与独立复核合并证据条、预览链接入口和 P0/P1 阻断项，默认隐藏 P2 建议、未验证样板说明和逐条检查命令列表。",
      "底部变更 Diff、检查日志与事件时间线合并在单一的技术细节折叠入口中，保持主视图极度安静和低噪音，避免多个堆叠抽屉条占据主操作区高度。",
      "全仓库运行 npm run check 全部通过，包括 TypeScript 严格检查、零注释零 useEffect 仓规测试与所有前后端集成测试，且 git diff --check 零格式告警。",
    ],
    commands: [
      "npx tsc --noEmit",
      "node --test shared/factory-v2.test.ts",
      "node --test server/factory-v2/tools.test.ts",
      "node --test client/factory-v2/model.test.ts",
      "node --test client/factory-v2/workbench.test.ts",
      "npm run check",
    ],
    affectedAreas: [
      "shared/factory-v2.ts",
      "server/factory-v2/tools.ts",
      "server/factory-v2/runner.ts",
      "client/factory-v2/model.ts",
      "client/factory-v2/focus-cards.tsx",
      "client/factory-v2/drawers.tsx",
    ],
    questions: [
      {
        id: "q-detail-default",
        prompt: "请确认：在阶段一决策卡片中是否默认折叠全部技术实施细节与验证命令（仅在用户点击展开时显示完整方案）？",
        options: [
          "方案 A：默认全部折叠（推荐，3 秒扫完一键拍板）",
          "方案 B：默认展开实施步骤与验收标准清单",
        ],
      },
      {
        id: "q-delivery-mode",
        prompt: "请问最终验收交付时希望优先预设哪一种代码合并与分支处理策略以便后续一键执行？",
        options: [
          "本地合并：直接合并回当前主分支并清理工作树",
          "推送建 PR：推送远端分支并创建拉取请求供团队评审",
        ],
      },
    ],
  });

  const serializedLength = JSON.stringify(verbosePlan).length;
  assert.ok(serializedLength > 1400, `expected verbose plan payload, got ${serializedLength}`);

  const brief = buildPlanDecisionBriefV2(verbosePlan);
  assert.ok(brief.headline.length > 0 && brief.headline.length <= 48, `headline too long: ${brief.headline}`);
  assert.equal(brief.riskBadge.level, "high");
  assert.equal(brief.riskBadge.label, "高风险");
  assert.equal(brief.riskBadge.tone, "danger");
  assert.equal(brief.impactLabel, "影响 6 处模块");
  assert.equal(brief.hiddenDetailSummary, "7 步实施 · 6 条验收 · 6 条命令 · 6 处影响");

  assert.equal(brief.compactQuestions.length, 2);
  for (const question of brief.compactQuestions) {
    assert.ok(question.shortPrompt.length > 0 && question.shortPrompt.length <= 34, `shortPrompt too long: ${question.shortPrompt}`);
    for (const option of question.options) {
      assert.ok(option.shortLabel.length > 0 && option.shortLabel.length <= 16, `shortLabel too long: ${option.shortLabel}`);
    }
  }

  assert.equal(brief.compactQuestions[0].recommended, "方案 A：默认全部折叠（推荐，3 秒扫完一键拍板）");
  assert.equal(brief.compactQuestions[0].options[0].shortLabel, "默认全部折叠");
  assert.equal(brief.compactQuestions[0].options[0].isRecommended, true);
  assert.equal(brief.compactQuestions[1].recommended, "本地合并：直接合并回当前主分支并清理工作树");
  assert.equal(brief.compactQuestions[1].options[0].shortLabel, "本地合并");
  assert.deepEqual(brief.defaultAnswers, {
    "q-detail-default": "方案 A：默认全部折叠（推荐，3 秒扫完一键拍板）",
    "q-delivery-mode": "本地合并：直接合并回当前主分支并清理工作树",
  });
});

test("buildPlanDecisionBriefV2 respects explicit impact, riskLevel, and question.recommended fields", () => {
  const concisePlan = FactoryV2PlanSchema.parse({
    summary: "精简阶段一与阶段三交互卡片",
    impact: "仅改工作台前端展示",
    riskLevel: "low",
    steps: ["更新投影函数", "精简卡片默认视图"],
    acceptance: ["3 秒可扫完并一键批准"],
    commands: ["npm run check"],
    affectedAreas: ["client/factory-v2"],
    questions: [
      {
        id: "q-drawer",
        prompt: "技术细节抽屉默认状态？",
        options: ["默认展开", "默认收起"],
        recommended: "默认收起",
      },
    ],
  });

  const brief = buildPlanDecisionBriefV2(concisePlan);
  assert.equal(brief.headline, "精简阶段一与阶段三交互卡片");
  assert.equal(brief.impactLabel, "仅改工作台前端展示");
  assert.deepEqual(brief.riskBadge, { level: "low", label: "低风险", tone: "success" });
  assert.equal(brief.compactQuestions[0].recommended, "默认收起");
  assert.equal(brief.compactQuestions[0].options[0].isRecommended, false);
  assert.equal(brief.compactQuestions[0].options[1].isRecommended, true);
  assert.deepEqual(brief.defaultAnswers, { "q-drawer": "默认收起" });
  assert.equal(brief.hiddenDetailSummary, "2 步实施 · 1 条验收 · 1 条命令 · 1 处影响");
});

test("buildAcceptanceProofBriefV2 projects concise proof strip across ready, partial, and blocked runs", () => {
  const readyRun = makeRun("proof-ready", {
    phase: "review",
    status: "ready",
    build: {
      summary: "完成精简决策卡与证据验收卡重构，默认隐藏技术细节并保留展开入口。",
      changedFiles: ["client/factory-v2/model.ts", "client/factory-v2/focus-cards.tsx"],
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

  const readyBrief = buildAcceptanceProofBriefV2(readyRun);
  assert.ok(readyBrief.headline.length > 0 && readyBrief.headline.length <= 48);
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
  const vacuousBrief = buildAcceptanceProofBriefV2(vacuousUncheckedRun);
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
  const partialBrief = buildAcceptanceProofBriefV2(partialUnverifiedRun);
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
  const blockedBrief = buildAcceptanceProofBriefV2(blockedRun);
  assert.equal(blockedBrief.proofTone, "blocked");
  assert.equal(blockedBrief.verdictLabel, "有阻塞需拍板");
  assert.equal(blockedBrief.proofLine, "自动检查 1/2 项未通过 · 修改已达上限，仍有 1 项必须处理");
  assert.equal(blockedBrief.criticalBlockerCount, 1);
});

test("information scent exposes plain human Chinese phase and delivery labels", () => {
  assert.deepEqual(HUMAN_PHASE_LABELS, {
    prepare: "定方向",
    build: "正在做",
    review: "来验收",
  });
  assert.deepEqual(HUMAN_DELIVERY_LABELS, {
    "merge-local": "直接合进主分支",
    "push-pr": "发 PR 给团队看",
    "keep-branch": "先留着分支",
  });
});

test("liveness helpers translate latest activity and detect stalled runs cleanly", () => {
  const baseMs = Date.parse(T2);
  const preparing = makeRun("live-prep", { phase: "prepare", status: "running", activeSlot: "planner", updatedAt: T2 });
  assert.equal(latestProgressLabelV2(preparing), "正在看代码…");

  const building = makeRun("live-build", { phase: "build", status: "running", activeSlot: "builder", updatedAt: T2 });
  assert.equal(latestProgressLabelV2(building), "正在写改动…");

  const checking = makeRun("live-check", { phase: "build", status: "running", activeSlot: null, updatedAt: T2 });
  assert.equal(latestProgressLabelV2(checking), "正在跑验证…");

  const reviewing = makeRun("live-rev", { phase: "build", status: "running", activeSlot: "reviewer", updatedAt: T2 });
  assert.equal(latestProgressLabelV2(reviewing), "正在做复核…");

  const fresh = detectRunStallV2(building, baseMs + 60_000, 180_000);
  assert.equal(fresh.stalled, false);
  assert.equal(fresh.hint, null);
  assert.equal(fresh.latestActivityLabel, "正在写改动…");

  const stalled = detectRunStallV2(building, baseMs + 240_000, 180_000);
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
  assert.equal(latestProgressLabelV2(waitingPerm), "正在等权限确认…");
  const permStall = detectRunStallV2(waitingPerm, baseMs + 35_000, 180_000);
  assert.equal(permStall.stalled, true);
  assert.match(permStall.hint ?? "", /权限确认/);

  const waitingHuman = makeRun("live-wait", { phase: "prepare", status: "needs_input", updatedAt: T1 });
  assert.equal(detectRunStallV2(waitingHuman, baseMs + 900_000, 180_000).stalled, false);
});

test("createFactoryV2Store applies optimistic UI, rolls back on RPC failure, and enforces monotonic linearizability", async () => {
  type WatchCallback = (snapshot: FactoryV2Snapshot) => void;
  let watchCallback: WatchCallback | null = null;
  let resolveApprove: ((value: { run: FactoryRunV2 }) => void) | null = null;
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
  const staleRev2WithNewerSnapshotTs = makeRun("run-opt", {
    phase: "prepare",
    status: "needs_input",
    activeSlot: null,
    revision: 2,
    updatedAt: T4,
  });

  const mockClient: FactoryV2StoreClient = {
    async rpc(contract) {
      if (contract.name === "factory-v2.approve-plan") {
        const result = await new Promise<{ run: FactoryRunV2 }>((resolve) => {
          resolveApprove = resolve;
        });
        return result as never;
      }
      if (contract.name === "factory-v2.discard-run") {
        return await new Promise<never>((_resolve, reject) => {
          rejectDiscard = reject;
        });
      }
      if (contract.name === "factory-v2.control-run") {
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

  const store = createFactoryV2Store(mockClient);
  const unsub = store.subscribe(() => {});
  (watchCallback as unknown as WatchCallback)(makeSnapshot([runRev3], { updatedAt: T1 }));
  assert.equal(store.read().runs[0]?.phase, "prepare");

  const approvePromise = store.actions.approvePlan({ runId: "run-opt", expectedRevision: 3 });
  assert.equal(store.read().runs[0]?.phase, "build");
  assert.equal(store.read().runs[0]?.status, "running");

  (watchCallback as unknown as WatchCallback)(makeSnapshot([runRev3], { updatedAt: T2 }));
  assert.equal(store.read().runs[0]?.phase, "build");
  assert.equal(store.read().runs[0]?.status, "running");

  resolveApprove!({ run: runRev4 });
  await approvePromise;
  assert.equal(store.read().runs[0]?.revision, 4);

  (watchCallback as unknown as WatchCallback)(
    makeSnapshot([staleRev2WithNewerSnapshotTs], { updatedAt: T4 }),
  );
  assert.equal(store.read().runs[0]?.revision, 4);
  assert.equal(store.read().runs[0]?.phase, "build");

  const discardPromise = store.actions.discardRun({ runId: "run-opt", expectedRevision: 4 });
  assert.equal(store.read().runs[0]?.phase, "canceled");
  assert.equal(store.read().runs[0]?.status, "canceled");

  rejectDiscard!(new Error("cannot discard while locked"));
  await assert.rejects(discardPromise, /cannot discard while locked/);
  assert.equal(store.read().runs[0]?.phase, "build");
  assert.equal(store.read().runs[0]?.status, "running");
  assert.equal(store.read().runs[0]?.revision, 4);
  assert.equal(store.read().actionError, "cannot discard while locked");

  await store.actions.controlRun({ runId: "run-opt", expectedRevision: 4, action: "pause" });
  assert.equal(store.read().runs[0]?.status, "interrupted");
  assert.equal(store.read().runs[0]?.revision, 5);

  unsub();
});
