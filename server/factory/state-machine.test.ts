import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import type {
  FactoryBuildReport,
  FactoryCheckRun,
  FactoryDelivery,
  FactoryPlan,
  FactoryPreview,
  FactoryRepoTarget,
  FactoryReviewReport,
  FactoryRun,
} from "../../shared/factory";
import type { CreateRunInput } from "./state-machine";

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

const { FACTORY_MAX_REWORK, FactoryRunSchema } = await import("../../shared/factory");
const {
  NO_CHECK_RUNS_UNVERIFIED_NOTE,
  approvePlan,
  attachRepoWorktrees,
  attachWorktree,
  bindSlotAgent,
  completeDelivery,
  createRun,
  discardRun,
  failRun,
  markInterrupted,
  pauseRun,
  recordBuild,
  recordCheckRun,
  recordDiffStats,
  recordPlan,
  recordPrOpened,
  recordPreview,
  recordProgress,
  recordReview,
  requestChangesFromReview,
  resumeRun,
  retryRun,
  revisePlan,
} = await import("./state-machine");
const { FactoryStore, retainRuns } = await import("./store");
loader.deregister();

const T0 = "2026-04-01T00:00:00.000Z";
const T1 = "2026-04-01T00:01:00.000Z";
const T2 = "2026-04-01T00:02:00.000Z";
const T3 = "2026-04-01T00:03:00.000Z";
const T4 = "2026-04-01T00:04:00.000Z";
const T5 = "2026-04-01T00:05:00.000Z";
const T6 = "2026-04-01T00:06:00.000Z";

function makeRun(overrides: Partial<CreateRunInput> = {}): FactoryRun {
  return createRun(
    {
      id: "run-1",
      projectId: "proj-1",
      projectName: "DemoRepo",
      workspaceId: "ws-1",
      workspaceName: "DemoRepo (factory)",
      cwd: "/tmp/demo-worktree",
      branch: "factory/demo-1234",
      baseSha: "a".repeat(40),
      title: "Add export command",
      requirement: "Add CSV export command with unit tests",
      ...overrides,
    },
    T0,
  );
}

function makePlan(overrides: Partial<FactoryPlan> = {}): FactoryPlan {
  return {
    summary: "Implement CSV export CLI and unit tests",
    steps: ["Add serializer module", "Wire command handler", "Add unit tests"],
    acceptance: ["CSV escapes commas and quotes", "All tests pass"],
    commands: ["npm run check"],
    affectedAreas: ["src/export.ts", "src/export.test.ts"],
    questions: [
      { id: "q1", prompt: "Include UTF-8 BOM?", options: ["No", "Yes"] },
    ],
    ...overrides,
  };
}

function makeCheck(overrides: Partial<FactoryCheckRun> = {}): FactoryCheckRun {
  return {
    id: "chk-1",
    command: "npm run check",
    kind: "test",
    exitCode: 0,
    passed: 12,
    failed: 0,
    skipped: 0,
    durationMs: 420,
    summary: "12 passed, 0 failed",
    logUrl: "http://127.0.0.1:41234/logs/chk-1",
    at: T3,
    source: "local-host",
    ...overrides,
  };
}

function makePreview(overrides: Partial<FactoryPreview> = {}): FactoryPreview {
  return {
    status: "ready",
    source: "local-host",
    url: "http://127.0.0.1:4321",
    note: "Local preview ready",
    updatedAt: T3,
    ...overrides,
  };
}

function makeBuild(overrides: Partial<FactoryBuildReport> = {}): FactoryBuildReport {
  return {
    summary: "Implemented CSV serializer and tests",
    changedFiles: ["src/export.ts", "src/export.test.ts"],
    commitSha: "b".repeat(40),
    at: T4,
    ...overrides,
  };
}

function makeReview(overrides: Partial<FactoryReviewReport> = {}): FactoryReviewReport {
  return {
    verdict: "approved",
    summary: "All requirements satisfied and verified",
    blockers: [],
    advisories: [],
    unverified: [],
    commitSha: "b".repeat(40),
    at: T5,
    ...overrides,
  };
}

function makeDelivery(overrides: Partial<FactoryDelivery> = {}): FactoryDelivery {
  return {
    mode: "keep-branch",
    targetBranch: "factory/demo-1234",
    prUrl: null,
    commitSha: "b".repeat(40),
    worktreeCleaned: false,
    summary: "Kept branch factory/demo-1234",
    at: T6,
    ...overrides,
  };
}

function assertValid(run: FactoryRun, expectedRevision: number): FactoryRun {
  const parsed = FactoryRunSchema.parse(run);
  assert.deepEqual(parsed, run);
  assert.equal(run.revision, expectedRevision);
  const eventIds = new Set(run.events.map((event) => event.id));
  assert.equal(eventIds.size, run.events.length, "event ids must stay unique");
  return run;
}

function toBuildReadyForReview(overrides: Partial<CreateRunInput> = {}): FactoryRun {
  const created = makeRun(overrides);
  const planned = recordPlan(created, makePlan(), T1);
  const approved = approvePlan(planned, planned.revision, { answers: { q1: "No" } }, T2);
  const checked = recordCheckRun(approved, makeCheck(), undefined, T3);
  return recordBuild(checked, makeBuild(), T4);
}

function toStage3Ready(overrides: Partial<CreateRunInput> = {}, reviewOverrides: Partial<FactoryReviewReport> = {}): FactoryRun {
  const built = toBuildReadyForReview(overrides);
  return recordReview(built, makeReview(reviewOverrides), T5);
}

async function makeTempDir(t: TestContext): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "factory-sm-"));
  t.after(async () => {
    await rm(dir, { recursive: true, force: true });
  });
  return dir;
}

test("createRun initializes invariants, derives title, and rejects blank requirement", () => {
  const run = assertValid(makeRun({ title: undefined, requirement: "\n  Support dark mode  \nSecond line" }), 0);
  assert.equal(run.phase, "prepare");
  assert.equal(run.status, "running");
  assert.equal(run.activeSlot, "planner");
  assert.equal(run.activeAgentId, null);
  assert.equal(run.reworkRound, 0);
  assert.equal(run.maxRework, FACTORY_MAX_REWORK);
  assert.equal(run.title, "Support dark mode");
  assert.equal(run.requirement, "Support dark mode  \nSecond line");
  assert.equal(run.completedAt, null);
  assert.equal(run.events.length, 1);
  assert.equal(run.events[0]?.kind, "run_created");

  const longTitle = makeRun({ title: "x".repeat(200) });
  assert.equal(longTitle.title.length, 120);

  const longDerived = makeRun({ title: "   ", requirement: "y".repeat(150) });
  assert.equal(longDerived.title.length, 80);

  assert.throws(() => makeRun({ requirement: "   \n\t  " }), /请提供文字需求/);
});

test("full happy path transitions cleanly from createRun to done without mutating prior snapshots", () => {
  const r0 = assertValid(makeRun(), 0);
  const r0Snap = structuredClone(r0);

  const r1 = assertValid(bindSlotAgent(r0, "planner", "agent-planner-1", T1), 1);
  assert.deepEqual(r0, r0Snap, "transitions must be immutable");
  assert.equal(r1.activeSlot, "planner");
  assert.equal(r1.activeAgentId, "agent-planner-1");
  assert.equal(r1.slotAgentIds?.planner, "agent-planner-1");

  const r2 = assertValid(recordPlan(r1, makePlan(), T1), 2);
  assert.equal(r2.phase, "prepare");
  assert.equal(r2.status, "needs_input");
  assert.equal(r2.activeSlot, null);
  assert.equal(r2.activeAgentId, null);
  assert.equal(r2.plan?.summary, "Implement CSV export CLI and unit tests");

  const r3 = assertValid(
    approvePlan(r2, r2.revision, { answers: { q1: "No" }, note: "Proceed with minimal scope" }, T2),
    3,
  );
  assert.equal(r3.phase, "build");
  assert.equal(r3.status, "running");
  assert.equal(r3.activeSlot, "builder");
  assert.equal(r3.activeAgentId, null);
  assert.deepEqual(r3.planAnswers, { q1: "No" });
  assert.match(r3.events.at(-1)?.detail ?? "", /Proceed with minimal scope/);

  const r4 = assertValid(bindSlotAgent(r3, "builder", "agent-builder-1", T2), 4);
  assert.equal(r4.slotAgentIds?.builder, "agent-builder-1");

  const r5 = assertValid(recordCheckRun(r4, makeCheck(), makePreview(), T3), 5);
  assert.equal(r5.checkRuns.length, 1);
  assert.equal(r5.checkRuns[0]?.passed, 12);
  assert.equal(r5.preview?.status, "ready");
  assert.equal(r5.preview?.url, "http://127.0.0.1:4321");

  const r6 = assertValid(recordBuild(r5, makeBuild(), T4), 6);
  assert.equal(r6.phase, "build");
  assert.equal(r6.status, "running");
  assert.equal(r6.activeSlot, "reviewer");
  assert.equal(r6.activeAgentId, null);
  assert.equal(r6.build?.commitSha, "b".repeat(40));

  const r7 = assertValid(bindSlotAgent(r6, "reviewer", "agent-reviewer-1", T4), 7);
  assert.equal(r7.slotAgentIds?.reviewer, "agent-reviewer-1");

  const r8 = assertValid(recordReview(r7, makeReview(), T5), 8);
  assert.equal(r8.phase, "review");
  assert.equal(r8.status, "ready");
  assert.equal(r8.activeSlot, null);
  assert.equal(r8.activeAgentId, null);
  assert.equal(r8.reworkRound, 0);
  assert.equal(r8.completedAt, null);

  const r9 = assertValid(completeDelivery(r8, r8.revision, makeDelivery(), T6), 9);
  assert.equal(r9.phase, "done");
  assert.equal(r9.status, "done");
  assert.equal(r9.activeSlot, null);
  assert.equal(r9.activeAgentId, null);
  assert.equal(r9.completedAt, T6);
  assert.equal(r9.delivery?.mode, "keep-branch");
});

test("double confirmation enforcement: Stage 1 needs_input unless skipPlanConfirm, revisePlan loops back, Stage 3 always pauses at ready", () => {
  const defaultRun = makeRun();
  const pausedAtPlan = recordPlan(defaultRun, makePlan(), T1);
  assert.equal(pausedAtPlan.phase, "prepare");
  assert.equal(pausedAtPlan.status, "needs_input");
  assert.equal(pausedAtPlan.activeSlot, null);

  assert.throws(() => recordBuild(pausedAtPlan, makeBuild(), T2), /不能提交开发结果/);
  assert.throws(() => completeDelivery(pausedAtPlan, pausedAtPlan.revision, makeDelivery(), T2), /无法完成交付/);

  assert.throws(() => revisePlan(pausedAtPlan, pausedAtPlan.revision, "   ", T2), /请提供方案修改意见/);
  const revised = assertValid(
    revisePlan(pausedAtPlan, pausedAtPlan.revision, "Use streaming writer instead of buffering all rows", T2),
    2,
  );
  assert.equal(revised.phase, "prepare");
  assert.equal(revised.status, "running");
  assert.equal(revised.activeSlot, "planner");
  assert.equal(revised.events.at(-1)?.kind, "plan_revised");
  assert.equal(revised.events.at(-1)?.detail, "Use streaming writer instead of buffering all rows");

  const replanned = assertValid(
    recordPlan(revised, makePlan({ summary: "Streaming CSV exporter" }), T3),
    3,
  );
  assert.equal(replanned.phase, "prepare");
  assert.equal(replanned.status, "needs_input");
  assert.equal(replanned.plan?.summary, "Streaming CSV exporter");

  const skipRun = makeRun({ skipPlanConfirm: true });
  const pausedBecauseQuestions = assertValid(recordPlan(skipRun, makePlan(), T1), 1);
  assert.equal(pausedBecauseQuestions.phase, "prepare");
  assert.equal(pausedBecauseQuestions.status, "needs_input");

  const autoEnteredBuild = assertValid(recordPlan(skipRun, makePlan({ questions: [] }), T1), 1);
  assert.equal(autoEnteredBuild.phase, "build");
  assert.equal(autoEnteredBuild.status, "running");
  assert.equal(autoEnteredBuild.activeSlot, "builder");

  const built = recordBuild(autoEnteredBuild, makeBuild(), T2);
  const reviewed = recordReview(built, makeReview(), T3);
  assert.equal(reviewed.phase, "review");
  assert.equal(reviewed.status, "ready");
  assert.equal(reviewed.completedAt, null);
  assert.equal(reviewed.delivery, null);
});

test("rework and grading invariants: P0/P1 blockers rework up to hard cap 2, P2 advisories never block", () => {
  const built0 = toBuildReadyForReview();
  assert.equal(built0.reworkRound, 0);

  const rework1 = assertValid(
    recordReview(
      built0,
      makeReview({
        verdict: "rework",
        summary: "Missing quote escaping",
        blockers: ["P0: quotes inside CSV cells are not escaped"],
        advisories: ["P2: extract helper for readability"],
      }),
      T5,
    ),
    built0.revision + 1,
  );
  assert.equal(rework1.phase, "build");
  assert.equal(rework1.status, "running");
  assert.equal(rework1.activeSlot, "builder");
  assert.equal(rework1.reworkRound, 1);
  assert.equal(rework1.events.at(-1)?.kind, "review_rework");

  const built1 = recordBuild(rework1, makeBuild({ summary: "Fix quote escaping" }), T5);
  assert.equal(built1.activeSlot, "reviewer");

  const rework2 = assertValid(
    recordReview(
      built1,
      makeReview({
        verdict: "rework",
        summary: "CRLF newline handling broken",
        blockers: ["P1: CRLF inside quoted field splits row"],
        advisories: ["P2: consider adding fuzz test"],
      }),
      T5,
    ),
    built1.revision + 1,
  );
  assert.equal(rework2.phase, "build");
  assert.equal(rework2.status, "running");
  assert.equal(rework2.activeSlot, "builder");
  assert.equal(rework2.reworkRound, 2);

  const built2 = recordBuild(rework2, makeBuild({ summary: "Attempt CRLF fix" }), T5);
  const capReached = assertValid(
    recordReview(
      built2,
      makeReview({
        verdict: "rework",
        summary: "Edge case still failing",
        blockers: ["P1: trailing CR still dropped"],
        advisories: ["P2: add docstring"],
      }),
      T6,
    ),
    built2.revision + 1,
  );
  assert.equal(capReached.phase, "review", "must stop looping at hard cap maxRework=2");
  assert.equal(capReached.status, "ready");
  assert.equal(capReached.activeSlot, null);
  assert.equal(capReached.activeAgentId, null);
  assert.equal(capReached.reworkRound, 2);
  assert.equal(capReached.events.at(-1)?.kind, "review_cap_reached");
  assert.deepEqual(capReached.review?.blockers, ["P1: trailing CR still dropped"]);
  assert.deepEqual(capReached.review?.advisories, ["P2: add docstring"]);

  const zeroCapBuilt = toBuildReadyForReview({ maxRework: 0 });
  const zeroCapHandoff = recordReview(
    zeroCapBuilt,
    makeReview({ verdict: "rework", blockers: ["P0: crash on empty input"] }),
    T5,
  );
  assert.equal(zeroCapHandoff.phase, "review");
  assert.equal(zeroCapHandoff.status, "ready");
  assert.equal(zeroCapHandoff.reworkRound, 0);
  assert.equal(zeroCapHandoff.events.at(-1)?.kind, "review_cap_reached");

  const builtAdvisory = toBuildReadyForReview();
  const approvedWithAdvisories = recordReview(
    builtAdvisory,
    makeReview({
      verdict: "approved",
      summary: "Looks good with minor polish ideas",
      blockers: [],
      advisories: ["P2: rename tmp var", "P2: tighten regex"],
      unverified: ["Did not test 1GB file"],
    }),
    T5,
  );
  assert.equal(approvedWithAdvisories.phase, "review");
  assert.equal(approvedWithAdvisories.status, "ready");
  assert.equal(approvedWithAdvisories.reworkRound, 0);
  assert.equal(approvedWithAdvisories.events.at(-1)?.kind, "review_ready");
  assert.deepEqual(approvedWithAdvisories.review?.advisories, ["P2: rename tmp var", "P2: tighten regex"]);
  assert.deepEqual(approvedWithAdvisories.review?.unverified, ["Did not test 1GB file"]);

  const builtBad = toBuildReadyForReview();
  assert.throws(() =>
    recordReview(builtBad, { ...makeReview(), verdict: "rework", blockers: [] }, T5),
  );
  assert.throws(() =>
    recordReview(builtBad, { ...makeReview(), verdict: "approved", blockers: ["P1: bug"] }, T5),
  );
});

test("requestChangesFromReview resets reworkRound to 0 and preserves feedback and selected advisories", () => {
  const built0 = toBuildReadyForReview();
  const rw1 = recordReview(built0, makeReview({ verdict: "rework", blockers: ["P0: bug 1"] }), T5);
  const b1 = recordBuild(rw1, makeBuild(), T5);
  const rw2 = recordReview(b1, makeReview({ verdict: "rework", blockers: ["P1: bug 2"] }), T5);
  const b2 = recordBuild(rw2, makeBuild(), T5);
  const readyAtCap = recordReview(
    b2,
    makeReview({
      verdict: "rework",
      blockers: ["P1: bug 3"],
      advisories: ["P2: improve naming", "P2: add telemetry"],
    }),
    T5,
  );
  assert.equal(readyAtCap.reworkRound, 2);
  assert.equal(readyAtCap.phase, "review");

  assert.throws(
    () => requestChangesFromReview(readyAtCap, readyAtCap.revision, "   ", ["  "], T6),
    /请填写修改意见或勾选至少一条建议/,
  );

  const reopened = assertValid(
    requestChangesFromReview(
      readyAtCap,
      readyAtCap.revision,
      "Please also fix bug 3",
      ["P2: improve naming"],
      T6,
    ),
    readyAtCap.revision + 1,
  );
  assert.equal(reopened.phase, "build");
  assert.equal(reopened.status, "running");
  assert.equal(reopened.activeSlot, "builder");
  assert.equal(reopened.reworkRound, 0, "reworkRound must reset to 0 on user-requested changes");
  assert.equal(reopened.events.at(-1)?.kind, "changes_requested");
  assert.match(reopened.events.at(-1)?.detail ?? "", /Please also fix bug 3/);
  assert.match(reopened.events.at(-1)?.detail ?? "", /P2: improve naming/);

  const advisoryOnlySource = toStage3Ready();
  const advisoryOnly = requestChangesFromReview(
    advisoryOnlySource,
    advisoryOnlySource.revision,
    "",
    ["P2: simplify helper"],
    T6,
  );
  assert.equal(advisoryOnly.phase, "build");
  assert.equal(advisoryOnly.reworkRound, 0);
  assert.match(advisoryOnly.events.at(-1)?.detail ?? "", /P2: simplify helper/);
});

test("stale and future expectedRevision are rejected across every revision-checked transition", () => {
  const created = makeRun();
  const planned = recordPlan(created, makePlan(), T1);
  const building = approvePlan(planned, planned.revision, undefined, T2);
  const paused = pauseRun(building, building.revision, "hold", T3);
  const failed = failRun(building, "boom", T3);
  const ready = toStage3Ready();

  const cases: Array<[string, () => unknown]> = [
    ["approvePlan stale", () => approvePlan(planned, planned.revision - 1, undefined, T2)],
    ["approvePlan future", () => approvePlan(planned, planned.revision + 1, undefined, T2)],
    ["revisePlan stale", () => revisePlan(planned, planned.revision - 1, "fix", T2)],
    ["pauseRun stale", () => pauseRun(building, building.revision - 1, "hold", T3)],
    ["resumeRun stale", () => resumeRun(paused, paused.revision - 1, "go", T4)],
    ["retryRun stale", () => retryRun(failed, failed.revision - 1, "again", T4)],
    ["requestChanges stale", () => requestChangesFromReview(ready, ready.revision - 1, "tweak", [], T6)],
    ["completeDelivery stale", () => completeDelivery(ready, ready.revision - 1, makeDelivery(), T6)],
    ["discardRun stale", () => discardRun(ready, ready.revision - 1, "drop", T6)],
  ];

  for (const [label, action] of cases) {
    assert.throws(action, /任务状态已变更/, `${label} must reject mismatched revision`);
  }
});

test("lifecycle controls: pauseRun, markInterrupted, resumeRun, failRun, retryRun, discardRun, and terminal immutability", () => {
  const built = toBuildReadyForReview();
  const withReviewer = bindSlotAgent(built, "reviewer", "agent-rev-1", T4);
  assert.equal(withReviewer.activeSlot, "reviewer");

  const paused = assertValid(pauseRun(withReviewer, withReviewer.revision, "Need coffee", T5), withReviewer.revision + 1);
  assert.equal(paused.status, "interrupted");
  assert.equal(paused.activeSlot, "reviewer", "pauseRun must preserve reviewer slot");
  assert.equal(paused.activeAgentId, null);
  assert.throws(() => pauseRun(paused, paused.revision, "twice", T5), /无法暂停/);

  const resumed = assertValid(resumeRun(paused, paused.revision, "Back", T5), paused.revision + 1);
  assert.equal(resumed.status, "running");
  assert.equal(resumed.activeSlot, "reviewer");
  assert.equal(resumed.lastError, null);
  assert.throws(() => resumeRun(resumed, resumed.revision, "already running", T5), /无法续跑/);

  const interrupted = assertValid(markInterrupted(resumed, "Daemon restarted", T5), resumed.revision + 1);
  assert.equal(interrupted.status, "interrupted");
  assert.equal(interrupted.activeSlot, "reviewer");
  assert.equal(interrupted.lastError, "Daemon restarted");
  assert.throws(() => markInterrupted(interrupted, "again", T5), /无需标记中断/);

  const retriedFromInterrupted = assertValid(retryRun(interrupted, interrupted.revision, undefined, T5), interrupted.revision + 1);
  assert.equal(retriedFromInterrupted.status, "running");
  assert.equal(retriedFromInterrupted.activeSlot, "reviewer");
  assert.equal(retriedFromInterrupted.lastError, null);

  const failed = assertValid(failRun(retriedFromInterrupted, "Tool timeout", T5), retriedFromInterrupted.revision + 1);
  assert.equal(failed.status, "failed");
  assert.equal(failed.activeSlot, "reviewer");
  assert.equal(failed.activeAgentId, null);
  assert.equal(failed.lastError, "Tool timeout");
  assert.throws(() => resumeRun(failed, failed.revision, undefined, T6), /无法续跑/);

  const retriedFromFailed = assertValid(retryRun(failed, failed.revision, "Retry reviewer", T6), failed.revision + 1);
  assert.equal(retriedFromFailed.status, "running");
  assert.equal(retriedFromFailed.activeSlot, "reviewer");
  assert.equal(retriedFromFailed.lastError, null);
  assert.throws(() => retryRun(retriedFromFailed, retriedFromFailed.revision, undefined, T6), /无法重试/);

  const reviewReady = toStage3Ready();
  const failedInReview = failRun(reviewReady, "merge conflict", T6);
  const retriedInReview = retryRun(failedInReview, failedInReview.revision, "try again", T6);
  assert.equal(retriedInReview.phase, "review");
  assert.equal(retriedInReview.status, "ready");
  assert.equal(retriedInReview.activeSlot, null);

  const canceled = assertValid(discardRun(reviewReady, reviewReady.revision, "Out of scope", T6), reviewReady.revision + 1);
  assert.equal(canceled.phase, "canceled");
  assert.equal(canceled.status, "canceled");
  assert.equal(canceled.completedAt, T6);
  assert.equal(canceled.activeSlot, null);
  assert.equal(canceled.activeAgentId, null);

  const done = completeDelivery(reviewReady, reviewReady.revision, makeDelivery(), T6);
  for (const terminal of [done, canceled]) {
    assert.throws(() => bindSlotAgent(terminal, "builder", "a1", T6), /终态/);
    assert.throws(() => recordPlan(terminal, makePlan(), T6), /终态/);
    assert.throws(() => approvePlan(terminal, terminal.revision, undefined, T6), /终态/);
    assert.throws(() => revisePlan(terminal, terminal.revision, "more", T6), /终态/);
    assert.throws(() => recordCheckRun(terminal, makeCheck(), undefined, T6), /终态/);
    assert.throws(() => recordPreview(terminal, makePreview(), T6), /终态/);
    assert.throws(() => recordBuild(terminal, makeBuild(), T6), /终态/);
    assert.throws(() => recordReview(terminal, makeReview(), T6), /终态/);
    assert.throws(() => requestChangesFromReview(terminal, terminal.revision, "fix", [], T6), /终态/);
    assert.throws(() => completeDelivery(terminal, terminal.revision, makeDelivery(), T6), /终态/);
    assert.throws(() => discardRun(terminal, terminal.revision, "drop", T6), /终态/);
    assert.throws(() => pauseRun(terminal, terminal.revision, "pause", T6), /终态/);
    assert.throws(() => markInterrupted(terminal, "restart", T6), /终态/);
    assert.throws(() => resumeRun(terminal, terminal.revision, "go", T6), /终态/);
    assert.throws(() => failRun(terminal, "err", T6), /终态/);
    assert.throws(() => retryRun(terminal, terminal.revision, "retry", T6), /终态/);
  }
});

test("build-phase slot guards reject wrong-slot recordBuild and recordReview calls", () => {
  const created = makeRun();
  const planned = recordPlan(created, makePlan(), T1);
  const inBuilder = approvePlan(planned, planned.revision, undefined, T2);
  assert.equal(inBuilder.activeSlot, "builder");

  assert.throws(
    () => recordReview(inBuilder, makeReview(), T3),
    /复核|reviewer|岗位/,
    "recordReview must reject when activeSlot is builder",
  );

  const inReviewer = recordBuild(inBuilder, makeBuild(), T4);
  assert.equal(inReviewer.activeSlot, "reviewer");

  assert.throws(
    () => recordBuild(inReviewer, makeBuild({ summary: "stray builder submission" }), T5),
    /开发|builder|岗位/,
    "recordBuild must reject when activeSlot is reviewer",
  );
});

test("recordCheckRun and recordPreview bound history arrays while keeping unique event IDs", () => {
  let run = makeRun();
  for (let i = 0; i < 65; i += 1) {
    run = recordCheckRun(
      run,
      makeCheck({ id: `chk-${i}`, summary: `run ${i}` }),
      i === 64 ? makePreview({ status: "unavailable", url: null, note: "No web server" }) : undefined,
      T3,
    );
  }
  assert.equal(run.checkRuns.length, 50);
  assert.equal(run.checkRuns[0]?.id, "chk-15");
  assert.equal(run.checkRuns.at(-1)?.id, "chk-64");
  assert.equal(run.preview?.status, "unavailable");

  const clearedPreview = recordCheckRun(run, makeCheck({ id: "chk-clear" }), null, T4);
  assert.equal(clearedPreview.preview, null);

  let manyEvents = makeRun();
  for (let i = 0; i < 210; i += 1) {
    manyEvents = recordPreview(manyEvents, makePreview({ note: `tick ${i}` }), T4);
  }
  assert.equal(manyEvents.events.length, 200);
  assert.equal(new Set(manyEvents.events.map((event) => event.id)).size, 200);
});

test("FactoryStore persists atomically, retains active runs over terminal ones, and guards corrupt files", async (t) => {
  const dir = await makeTempDir(t);
  const runsPath = join(dir, "factory-runs.json");
  const store = new FactoryStore(runsPath);

  assert.deepEqual(await store.load(), []);
  assert.equal(store.storageWarning, null);

  const activeRun = makeRun({ id: "active-1" });
  const terminalRuns: FactoryRun[] = [];
  for (let i = 0; i < 105; i += 1) {
    const ready = toStage3Ready({ id: `done-${i}` });
    terminalRuns.push(completeDelivery(ready, ready.revision, makeDelivery(), `2026-04-02T00:${String(Math.floor(i / 60)).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}.000Z`));
  }

  const retained = retainRuns([activeRun, ...terminalRuns]);
  assert.equal(retained.length, 100);
  assert.equal(retained[0]?.id, "active-1", "active runs must outrank newer terminal runs");

  await store.save([activeRun, terminalRuns[0]!]);
  const loaded = await store.load();
  assert.equal(loaded.length, 2);
  assert.equal(loaded[0]?.id, "active-1");
  assert.equal(store.storageWarning, null);

  await writeFile(runsPath, "{not-json", "utf8");
  assert.deepEqual(await store.load(), []);
  assert.match(store.storageWarning ?? "", /损坏/);

  await writeFile(runsPath, JSON.stringify({ unexpected: true }), "utf8");
  assert.deepEqual(await store.load(), []);
  assert.match(store.storageWarning ?? "", /格式异常/);

  await writeFile(runsPath, JSON.stringify([activeRun, activeRun, { broken: true }]), "utf8");
  const partial = await store.load();
  assert.equal(partial.length, 1);
  assert.match(store.storageWarning ?? "", /忽略 2 条/);
});

test("recordReview enforces Vacuously True guard when checkRuns is empty and recordProgress records live events", () => {
  const created = makeRun({ skipPlanConfirm: true });
  const planned = recordPlan(created, makePlan({ questions: [] }), T1);
  const builtNoChecks = recordBuild(planned, makeBuild(), T2);
  assert.equal(builtNoChecks.checkRuns.length, 0);

  const reworkNoChecks = recordReview(
    builtNoChecks,
    makeReview({ verdict: "rework", blockers: ["P1: needs fix"], unverified: [] }),
    T3,
  );
  assert.equal(reworkNoChecks.phase, "build");
  assert.deepEqual(reworkNoChecks.review?.unverified, [], "rework staying in build must not add review-ready note");

  const rebuiltNoChecks = recordBuild(reworkNoChecks, makeBuild({ summary: "Fixed" }), T4);
  const approvedNoChecks = assertValid(
    recordReview(rebuiltNoChecks, makeReview({ verdict: "approved", unverified: [] }), T5),
    rebuiltNoChecks.revision + 1,
  );
  assert.equal(approvedNoChecks.phase, "review");
  assert.equal(approvedNoChecks.status, "ready");
  assert.deepEqual(approvedNoChecks.review?.unverified, [NO_CHECK_RUNS_UNVERIFIED_NOTE]);

  const builtAlreadyNoted = recordBuild(recordPlan(makeRun({ skipPlanConfirm: true }), makePlan({ questions: [] }), T1), makeBuild(), T2);
  const approvedDeduped = recordReview(
    builtAlreadyNoted,
    makeReview({ verdict: "approved", unverified: [NO_CHECK_RUNS_UNVERIFIED_NOTE] }),
    T3,
  );
  assert.deepEqual(
    approvedDeduped.review?.unverified,
    [NO_CHECK_RUNS_UNVERIFIED_NOTE],
    "unverified note must be deduplicated",
  );

  const builtZeroCap = recordBuild(
    recordPlan(makeRun({ skipPlanConfirm: true, maxRework: 0 }), makePlan({ questions: [] }), T1),
    makeBuild(),
    T2,
  );
  const capHandoffNoChecks = recordReview(
    builtZeroCap,
    makeReview({ verdict: "rework", blockers: ["P0: blocker"], unverified: ["Manual E2E pending"] }),
    T3,
  );
  assert.equal(capHandoffNoChecks.phase, "review");
  assert.deepEqual(capHandoffNoChecks.review?.unverified, ["Manual E2E pending", NO_CHECK_RUNS_UNVERIFIED_NOTE]);

  const readyWithChecks = toStage3Ready();
  assert.deepEqual(readyWithChecks.review?.unverified, [], "checked runs must not receive empty-check warning");

  const withProgress = assertValid(recordProgress(created, "planner", "slot_started", "正在了解项目", T1), 1);
  assert.equal(withProgress.events.at(-1)?.kind, "slot_started");
  assert.equal(withProgress.events.at(-1)?.detail, "正在了解项目");
  const blankDetailProgress = assertValid(recordProgress(withProgress, "host", "heartbeat", "   ", T2), 2);
  assert.equal(blankDetailProgress.events.at(-1)?.detail, "heartbeat");

  const done = completeDelivery(readyWithChecks, readyWithChecks.revision, makeDelivery(), T6);
  assert.throws(() => recordProgress(done, "host", "slot_started", "late", T6), /终态/);
});

test("persists planNote and confirmedConstraints, preserves leadAgentId across gates, supports attachWorktree and blocked-accept guard", () => {
  const created = assertValid(
    makeRun({ branch: null, baseSha: null, worktreeIsolated: false }),
    0,
  );
  assert.equal(created.worktreeIsolated, false);
  assert.equal(created.leadAgentId, null);
  assert.deepEqual(created.confirmedConstraints, []);
  assert.equal(created.planNote, null);

  const boundPlanner = assertValid(bindSlotAgent(created, "planner", "lead-agent-1", T1), 1);
  assert.equal(boundPlanner.leadAgentId, "lead-agent-1");

  const planned = assertValid(recordPlan(boundPlanner, makePlan({ executionKind: "git-code" }), T1), 2);
  assert.equal(planned.phase, "prepare");
  assert.equal(planned.status, "needs_input");
  assert.equal(planned.activeAgentId, null);
  assert.equal(planned.leadAgentId, "lead-agent-1", "leadAgentId must stay set at Stage 1 gate");

  const revised = assertValid(revisePlan(planned, planned.revision, "Keep backward compatibility", T2), 3);
  assert.deepEqual(revised.confirmedConstraints, ["Keep backward compatibility"]);

  const replanned = assertValid(recordPlan(revised, makePlan({ executionKind: "git-code" }), T2), 4);
  const approved = assertValid(
    approvePlan(
      replanned,
      replanned.revision,
      { answers: { q1: "No" }, note: "Do not change CLI flags" },
      T3,
    ),
    5,
  );
  assert.equal(approved.planNote, "Do not change CLI flags");
  assert.deepEqual(approved.planAnswers, { q1: "No" });
  assert.deepEqual(approved.confirmedConstraints, [
    "Keep backward compatibility",
    "Include UTF-8 BOM?：No",
    "Do not change CLI flags",
  ]);

  const attached = assertValid(
    attachWorktree(
      approved,
      {
        workspaceId: "ws-isolated-1",
        workspaceName: "DemoRepo (isolated)",
        cwd: "/tmp/demo-isolated",
        branch: "factory/isolated-1",
        baseSha: "a".repeat(40),
      },
      T3,
    ),
    6,
  );
  assert.equal(attached.worktreeIsolated, true);
  assert.equal(attached.workspaceId, "ws-isolated-1");
  assert.equal(attached.branch, "factory/isolated-1");

  const built = recordBuild(attached, makeBuild(), T4);
  const readyWithBlocker = recordReview(
    { ...built, reworkRound: built.maxRework },
    makeReview({ verdict: "rework", blockers: ["P0: crash on empty input"] }),
    T5,
  );
  assert.equal(readyWithBlocker.phase, "review");
  assert.equal(readyWithBlocker.status, "ready");
  assert.equal(readyWithBlocker.leadAgentId, "lead-agent-1", "leadAgentId must stay set at Stage 3 gate");

  assert.throws(
    () =>
      completeDelivery(
        readyWithBlocker,
        readyWithBlocker.revision,
        makeDelivery({ mode: "merge-local" }),
        T6,
      ),
    /未解决阻断问题/,
  );
  assert.throws(
    () =>
      completeDelivery(
        readyWithBlocker,
        readyWithBlocker.revision,
        makeDelivery({ mode: "push-pr", prUrl: "https://example.com/pr/1" }),
        T6,
      ),
    /未解决阻断问题/,
  );

  const forcedDone = assertValid(
    completeDelivery(
      readyWithBlocker,
      readyWithBlocker.revision,
      makeDelivery({ mode: "merge-local" }),
      T6,
      { allowBlockedAccept: true },
    ),
    readyWithBlocker.revision + 1,
  );
  assert.equal(forcedDone.phase, "done");

  const opsRun = makeRun({ branch: null, baseSha: null, worktreeIsolated: false, executionKind: "git-code" });
  const opsPlanned = recordPlan(opsRun, makePlan({ executionKind: "git-code" }), T1, { isGitRepo: false });
  assert.equal(opsPlanned.executionKind, "ops-local", "non-Git repos must force ops-local executionKind");
});

test("recordDiffStats persists file counts and line totals cleanly across revisions", () => {
  const created = makeRun({ skipPlanConfirm: true });
  assert.equal(created.diffStats, null);
  const withStats = assertValid(
    recordDiffStats(
      created,
      {
        fileCount: 2,
        insertions: 48,
        deletions: 9,
        files: [
          { path: "client/factory/screen.tsx", status: "M", insertions: 30, deletions: 9 },
          { path: "client/factory/artifact-bench.tsx", status: "A", insertions: 18, deletions: 0 },
        ],
      },
      T1,
    ),
    1,
  );
  assert.equal(withStats.diffStats?.fileCount, 2);
  assert.equal(withStats.diffStats?.insertions, 48);
  assert.equal(withStats.diffStats?.deletions, 9);
  assert.equal(withStats.diffStats?.files.length, 2);

  const cleared = assertValid(recordDiffStats(withStats, null, T2), 2);
  assert.equal(cleared.diffStats, null);
});

test("multi-repo state transitions: createRun, attachRepoWorktrees, recordDiffStats, recordPreview, recordPrOpened, and completeDelivery", () => {
  const makeRepo = (overrides: Partial<FactoryRepoTarget> & Pick<FactoryRepoTarget, "projectId" | "projectName" | "alias" | "workspaceId" | "workspaceName" | "cwd">): FactoryRepoTarget => ({
    role: "service",
    order: 0,
    isGitRepo: true,
    worktreeIsolated: false,
    branch: "main",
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
    ...overrides,
  });

  // Intentionally pass repos out of order to verify createRun sorts them by order
  const created = assertValid(
    createRun(
      {
        id: "run-multi-1",
        projectId: "proj-be",
        projectName: "songjian-api",
        projectGroupId: "grp-songjian",
        projectGroupName: "送检系统",
        workspaceId: "ws-inv-be",
        workspaceName: "songjian-api (inv)",
        cwd: "/tmp/inv/be",
        repos: [
          makeRepo({
            projectId: "proj-fe",
            projectName: "songjian-web",
            alias: "frontend",
            role: "frontend",
            order: 2,
            workspaceId: "ws-inv-fe",
            workspaceName: "songjian-web (inv)",
            cwd: "/tmp/inv/fe",
            envTemplates: { VITE_API_BASE_URL: "{{backend.previewUrl}}" },
          }),
          makeRepo({
            projectId: "proj-be",
            projectName: "songjian-api",
            alias: "backend",
            role: "backend",
            order: 0,
            workspaceId: "ws-inv-be",
            workspaceName: "songjian-api (inv)",
            cwd: "/tmp/inv/be",
          }),
        ],
        title: "前后端联动导出",
        requirement: "后端加导出接口，前端加下载按钮",
        skipPlanConfirm: true,
      },
      T0,
    ),
    0,
  );
  assert.equal(created.projectGroupId, "grp-songjian");
  assert.equal(created.projectGroupName, "送检系统");
  assert.deepEqual(
    created.repos.map((r) => r.alias),
    ["backend", "frontend"],
  );

  const planned = assertValid(recordPlan(created, makePlan({ questions: [] }), T1), 1);
  assert.equal(planned.phase, "build");

  const attached = assertValid(
    attachRepoWorktrees(
      planned,
      [
        {
          projectId: "proj-be",
          workspaceId: "ws-wt-be",
          workspaceName: "songjian-api-wt",
          cwd: "/tmp/wt/be",
          branch: "factory/export-shared",
          baseSha: "1".repeat(40),
        },
        {
          projectId: "proj-fe",
          workspaceId: "ws-wt-fe",
          workspaceName: "songjian-web-wt",
          cwd: "/tmp/wt/fe",
          branch: "factory/export-shared",
          baseSha: "2".repeat(40),
        },
      ],
      T2,
    ),
    2,
  );
  assert.equal(attached.worktreeIsolated, true);
  assert.equal(attached.workspaceId, "ws-wt-be");
  assert.equal(attached.cwd, "/tmp/wt/be");
  assert.equal(attached.branch, "factory/export-shared");
  assert.equal(attached.repos[0]?.worktreeIsolated, true);
  assert.equal(attached.repos[0]?.cwd, "/tmp/wt/be");
  assert.equal(attached.repos[0]?.branch, "factory/export-shared");
  assert.equal(attached.repos[1]?.worktreeIsolated, true);
  assert.equal(attached.repos[1]?.cwd, "/tmp/wt/fe");
  assert.equal(attached.repos[1]?.branch, "factory/export-shared");
  assert.match(attached.events.at(-1)?.detail ?? "", /2 个关联项目/);

  const withStats = assertValid(
    recordDiffStats(
      attached,
      {
        fileCount: 3,
        insertions: 60,
        deletions: 5,
        files: [
          { path: "backend/src/export.ts", status: "A", insertions: 40, deletions: 0 },
          { path: "frontend/src/ExportBtn.tsx", status: "A", insertions: 15, deletions: 0 },
          { path: "frontend/src/App.tsx", status: "M", insertions: 5, deletions: 5 },
        ],
      },
      T2,
      {
        "proj-be": {
          fileCount: 1,
          insertions: 40,
          deletions: 0,
          files: [{ path: "src/export.ts", status: "A", insertions: 40, deletions: 0 }],
        },
        "proj-fe": {
          fileCount: 2,
          insertions: 20,
          deletions: 5,
          files: [
            { path: "src/ExportBtn.tsx", status: "A", insertions: 15, deletions: 0 },
            { path: "src/App.tsx", status: "M", insertions: 5, deletions: 5 },
          ],
        },
      },
    ),
    3,
  );
  assert.equal(withStats.diffStats?.fileCount, 3);
  assert.equal(withStats.repos[0]?.diffStats?.fileCount, 1);
  assert.equal(withStats.repos[0]?.diffStats?.insertions, 40);
  assert.equal(withStats.repos[1]?.diffStats?.fileCount, 2);
  assert.equal(withStats.repos[1]?.diffStats?.deletions, 5);

  const backendPreview = makePreview({
    source: "remote-docker",
    url: "http://run-multi-1-backend.preview.example.local",
    note: "Backend ready",
  });
  const frontendPreview = makePreview({
    source: "remote-docker",
    url: "http://run-multi-1-frontend.preview.example.local",
    note: "Frontend ready",
  });
  const withPreviews = assertValid(
    recordPreview(
      withStats,
      backendPreview,
      T3,
      {
        "proj-be": backendPreview,
        "proj-fe": frontendPreview,
      },
    ),
    4,
  );
  assert.equal(
    withPreviews.preview?.url,
    frontendPreview.url,
    "top-level run.preview must prefer frontend ready preview over backend",
  );
  assert.equal(withPreviews.repos[0]?.preview?.url, backendPreview.url);
  assert.equal(withPreviews.repos[1]?.preview?.url, frontendPreview.url);

  const checked = recordCheckRun(
    withPreviews,
    makeCheck({ id: "chk-be", repoId: "proj-be", repoName: "songjian-api" }),
    undefined,
    T3,
  );
  const built = recordBuild(checked, makeBuild(), T4);
  const reviewed = recordReview(built, makeReview(), T5);

  const prBeOpened = assertValid(
    recordPrOpened(
      reviewed,
      {
        repoId: "proj-be",
        prUrl: "https://github.com/org/songjian-api/pull/101",
        prNumber: 101,
        prPlatform: "github",
      },
      T5,
    ),
    reviewed.revision + 1,
  );
  assert.equal(prBeOpened.prUrl, "https://github.com/org/songjian-api/pull/101");
  assert.equal(prBeOpened.prNumber, 101);
  assert.equal(prBeOpened.repos[0]?.prNumber, 101);
  assert.equal(prBeOpened.repos[1]?.prNumber, null);

  const prFeOpened = assertValid(
    recordPrOpened(
      prBeOpened,
      {
        repoId: "proj-fe",
        prUrl: "https://github.com/org/songjian-web/pull/202",
        prNumber: 202,
        prPlatform: "github",
      },
      T5,
    ),
    prBeOpened.revision + 1,
  );
  assert.equal(
    prFeOpened.prUrl,
    "https://github.com/org/songjian-api/pull/101",
    "companion PR must not overwrite primary run.prUrl",
  );
  assert.equal(prFeOpened.repos[0]?.prNumber, 101);
  assert.equal(prFeOpened.repos[1]?.prNumber, 202);
  assert.equal(prFeOpened.repos[1]?.prUrl, "https://github.com/org/songjian-web/pull/202");

  const delivered = assertValid(
    completeDelivery(
      prFeOpened,
      prFeOpened.revision,
      makeDelivery({
        mode: "push-pr",
        prUrl: "https://github.com/org/songjian-api/pull/101",
        prPlatform: "github",
        prNumber: 101,
        merged: true,
        remoteBranchDeleted: true,
        worktreeCleaned: true,
        workspaceArchived: true,
        previewReleased: true,
        repos: [
          {
            projectId: "proj-be",
            projectName: "songjian-api",
            alias: "backend",
            branch: "factory/export-shared",
            targetBranch: "main",
            prUrl: "https://github.com/org/songjian-api/pull/101",
            prPlatform: "github",
            prNumber: 101,
            commitSha: "b".repeat(40),
            merged: true,
            remoteBranchDeleted: true,
            worktreeCleaned: true,
            workspaceArchived: true,
            previewReleased: true,
            summary: "已合并 PR #101",
          },
          {
            projectId: "proj-fe",
            projectName: "songjian-web",
            alias: "frontend",
            branch: "factory/export-shared",
            targetBranch: "main",
            prUrl: "https://github.com/org/songjian-web/pull/202",
            prPlatform: "github",
            prNumber: 202,
            commitSha: "c".repeat(40),
            merged: true,
            remoteBranchDeleted: true,
            worktreeCleaned: true,
            workspaceArchived: true,
            previewReleased: true,
            summary: "已合并 PR #202",
          },
        ],
        summary: "多仓已按序自动合并并清理",
      }),
      T6,
    ),
    prFeOpened.revision + 1,
  );
  assert.equal(delivered.phase, "done");
  assert.equal(delivered.status, "done");
  assert.equal(delivered.delivery?.repos?.length, 2);
  for (const repo of delivered.repos) {
    assert.equal(repo.merged, true);
    assert.equal(repo.remoteBranchDeleted, true);
    assert.equal(repo.worktreeCleaned, true);
    assert.equal(repo.workspaceArchived, true);
    assert.equal(repo.previewReleased, true);
  }
});
