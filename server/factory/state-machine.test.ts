import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { registerLocalTs } from "../../test-support/local-ts.mjs";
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

const loader = registerLocalTs();

const { FACTORY_MAX_REWORK, FactoryRunSchema, isFactoryPermissionWaiting } = await import("../../shared/factory");
const {
  startEvidenceReview,
  NO_CHECK_RUNS_UNVERIFIED_NOTE,
  applyExternalPrSync,
  approvePlan,
  attachRepoWorktrees,
  attachWorktree,
  bindSlotAgent,
  cancelActiveReviewShards,
  changeConversationRequirement,
  clearPermissionWaiting,
  completeDelivery,
  createRun,
  discardRun,
  failReviewShard,
  failRun,
  finalizeParallelReview,
  initParallelReviewShards,
  invalidateStaleEvidence,
  isServiceInterruptedRun,
  markInterrupted,
  pauseRun,
  reconcileInterruptedPr,
  recordBuild,
  recordCheckRun,
  recordDiffStats,
  recordPermissionWaiting,
  recordPlan,
  recordPrOpened,
  recordPreview,
  recordProgress, recordItemProgress,
  recordReconcileHold,
  recordReview,
  recordReviewShard,
  recordStagingDeployment,
  requeueForCiFailure,
  requestChangesFromReview,
  resumeRun,
  retryRun,
  revisePlan,
  startReviewShard,
} = await import("./state-machine");
const { dispatchGuidance } = await import("./engineering-skills");
const { skillHome, deliveredSkills } = await import("../../test-support/engineering-skills");
const { FactoryStore, retainRuns } = await import("./store");
const { buildReviewShardPrompt, buildShardReminderPrompt, buildSlotPrompt } = await import("./runner-prompts");
const { latestCheckRunsByCommand, getVerificationBlockReason } = await import("../../shared/factory-evidence");
const { applyFingerprintCheckEvidenceGate } = await import("./runner-parallel-review");
const { LocalReportServer } = await import("./local-preview");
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

function makeCoverage(count = 2, extra: string[] = []) {
  return { outsideScope: [] as string[], items: Array.from({ length: count }, (_, index) => ({
    id: "M" + (index + 1), passed: true, evidence: "fixture check " + (index + 1),
    files: index ? ["src/export.test.ts"] : ["src/export.ts", ...extra],
  })) };
}

function makeReview(overrides: Partial<FactoryReviewReport> = {}): FactoryReviewReport {
  return {
    verdict: "approved",
    summary: "All requirements satisfied and verified",
    ...(overrides.verdict === "rework" ? {} : { coverage: makeCoverage() }),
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

test("supplement verification preserves code, stops at preview and cannot restart implementation", () => {
  const ready = toStage3Ready({}, { unverified: ["missing browser proof"] });
  assert.throws(() => startEvidenceReview(ready, ready.revision - 1, T6));
  const clean = toStage3Ready();
  assert.throws(() => startEvidenceReview(clean, clean.revision, T6));
  const next = assertValid(startEvidenceReview(ready, ready.revision, T6), ready.revision + 1);
  assert.deepEqual(next.build, ready.build);
  assert.deepEqual(next.checkRuns, ready.checkRuns);
  assert.equal(next.stopAt, "preview");
  assert.equal(next.autoMergePr, false);
  assert.equal(next.activeSlot, "reviewer");
  assert.equal(next.evidenceOnly, true);
  const blocked = recordReview(next, makeReview({ verdict: "rework", blockers: ["bug"] }), T6);
  assert.equal(blocked.status, "ready");
  assert.equal(blocked.activeSlot, null);
  assert.equal(blocked.reworkRound, ready.reworkRound);
  assert.equal(blocked.evidenceOnly, undefined);
});

test("Go split reruns cover only matching packages in the same repo and execution", async () => {
  const base = { repoId: "repo", executionId: "turn" };
  const fail = makeCheck({ ...base, command: "go test -race ./a ./b", exitCode: 124 });
  const a = makeCheck({ ...base, id: "a", command: "go test -race ./a", at: T4 });
  const b = makeCheck({ ...base, id: "b", command: "go test -race ./b", at: T5 });
  assert.deepEqual(latestCheckRunsByCommand([fail, a, b]), [a, b]);
  for (const patch of [{repoId:"other"}, {executionId:"other"}, {command:"go test ./b"},
    {command:"go test -race -run X ./b"}, {passed:0}, {exitCode:1}, {at:T1}]) {
    assert.equal(latestCheckRunsByCommand([fail, a, {...b, ...patch}])[0], fail);
  }
  assert.equal(latestCheckRunsByCommand([{...fail, failed:1}, a, b]).length, 3);
});

test("a reviewer reads a task index and host log while builder claims remain separate", async (t) => {
  const dir = await makeTempDir(t);
  const reports = new LocalReportServer(dir);
  t.after(() => reports.close());
  const ready = toStage3Ready({}, { unverified: ["Docker"] });
  ready.build!.proofs = [{ label: "Browser", excerpt: "31 passed" }];
  ready.preview = {
    status: "ready",
    source: "remote-docker",
    url: "http://run-1.preview.lan",
    note: "Docker Preview ready",
    updatedAt: T5,
    remoteLease: {
      marker: "11111111-1111-4111-8111-111111111111",
      composeFile: "docker-compose.preview.yml",
      binding: "a".repeat(64),
    },
  };
  const logUrl = await reports.writeTextReport(ready.id, "chk_a1.txt", "host result");
  ready.checkRuns = [makeCheck({ id: "chk_a1", logUrl })];
  const index = await reports.writeEvidenceIndex(FactoryRunSchema.parse(ready));
  assert.ok(index);
  const data = await (await fetch(index)).json() as {
    runId: string;
    builderClaims: unknown;
    gaps: string[];
    checks: { report: string }[];
    preview: { status: string; source: string; url: string | null; note: string | null; updatedAt: string; remoteLease?: unknown } | null;
  };
  assert.equal(data.runId, ready.id);
  assert.deepEqual(data.builderClaims, ready.build!.proofs);
  assert.deepEqual(data.gaps, ["Docker"]);
  assert.deepEqual(data.preview, {
    status: "ready",
    source: "remote-docker",
    url: "http://run-1.preview.lan",
    note: "Docker Preview ready",
    updatedAt: T5,
  });
  assert.equal("remoteLease" in (data.preview ?? {}), false);
  assert.equal(await (await fetch(data.checks[0].report)).text(), "host result");
  await assert.rejects(reports.writeTextReport(ready.id, "../bad.txt", "escape"));
  await reports.removeRunReports(ready.id);
  assert.equal((await fetch(index)).status, 404);
});

test("later package retries do not revive a resolved Go timeout or conceal new failures", () => {
  const run = toStage3Ready();
  const original = { executionId: "A", repoId: "api" };
  const timeout = makeCheck({ ...original, command: "go test -race ./a ./b", exitCode: 124, passed: 0 });
  const a = makeCheck({ ...original, id: "a", command: "go test -race ./a", at: T4 });
  const b = makeCheck({ ...original, id: "b", command: "go test -race ./b", at: T4 });
  const retry = { ...a, id: "retry", executionId: "B", at: T5 };
  run.checkRuns = [timeout, a, b, retry];
  assert.deepEqual(latestCheckRunsByCommand(run.checkRuns), [b, retry]);
  assert.equal(getVerificationBlockReason(run), null);
  run.checkRuns.push({ ...retry, id: "new-failure", exitCode: 1, failed: 1, at: T6 });
  const reason = getVerificationBlockReason(run);
  assert.match(reason ?? "", /go test -race \.\/a /);
  assert.doesNotMatch(reason ?? "", /124/);
  assert.equal(latestCheckRunsByCommand([timeout, b, retry])[0], timeout);
});

test("50 outstanding failures reject new commands but allow retries and release capacity", () => {
  let run = toStage3Ready();
  run.checkRuns = [];
  const failure = (i: number) => makeCheck({ id: String(i), command: "test " + i, exitCode: 1, repoId: "api" });
  for (let i = 0; i < 50; i++) run = recordCheckRun(run, failure(i), undefined, T3);
  for (let i = 50; i < 60; i++) {
    assert.throws(() => recordCheckRun(run, failure(i), undefined, T3), /50/);
  }
  assert.throws(() => recordCheckRun(run, { ...failure(0), repoId: "web" }, undefined, T3), /50/);
  run = recordCheckRun(run, { ...failure(0), id: "again", at: T4 }, undefined, T4);
  assert.equal(run.checkRuns.length, 50);
  for (let i = 0; i < 50; i++) {
    assert.ok(getVerificationBlockReason(run));
    run = recordCheckRun(run, { ...failure(i), id: "pass-" + i, at: T5, exitCode: 0 }, undefined, T5);
    assert.equal(run.checkRuns.length, 50);
  }
  assert.equal(getVerificationBlockReason(run), null);
  run = recordCheckRun(run, failure(51), undefined, T6);
  assert.equal(run.checkRuns.length, 50);
  assert.match(getVerificationBlockReason(run) ?? "", /test 51/);
});

test("history churn cannot silently remove a failing verification", () => {
  let run = recordCheckRun(makeRun(), makeCheck({ exitCode: 1 }), undefined, T2);
  for (let i=0; i<55; i++) run = recordCheckRun(run, makeCheck({ id: String(i), command: "test " + i }), undefined, T3);
  assert.equal(run.checkRuns[0].exitCode, 1);
  assert.equal(run.checkRuns.length, 50);
});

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
  assert.equal(run.requirementRevision, 1);
  assert.equal(run.originAgentId, null);
  assert.equal(run.originWorkspaceId, null);
  assert.equal(run.stopAt, null);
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
      { ...built2, remoteActivity: "automatic" },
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
  assert.equal(capReached.remoteActivity, undefined);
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
  assert.equal(
    reopened.requirementRevision,
    readyAtCap.requirementRevision + 1,
    "requestChangesFromReview must increment requirementRevision exactly once even with feedback and advisories",
  );
  assert.equal(reopened.events.at(-1)?.kind, "changes_requested");
  assert.match(reopened.events.at(-1)?.detail ?? "", /Please also fix bug 3/);
  assert.match(reopened.events.at(-1)?.detail ?? "", /P2: improve naming/);

  const advisoryOnlySource = toStage3Ready();
  const advisoryOnly = requestChangesFromReview(
    advisoryOnlySource,
    advisoryOnlySource.revision,
    "",
    ["P2: simplify helper", "P2: tighten types"],
    T6,
  );
  assert.equal(advisoryOnly.phase, "build");
  assert.equal(advisoryOnly.reworkRound, 0);
  assert.equal(
    advisoryOnly.requirementRevision,
    advisoryOnlySource.requirementRevision + 1,
    "advisory-only requestChangesFromReview must increment requirementRevision exactly once",
  );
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
    ["changeConversationRequirement stale", () => changeConversationRequirement(ready, ready.revision - 1, "update", T6)],
    ["changeConversationRequirement future", () => changeConversationRequirement(ready, ready.revision + 1, "update", T6)],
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

  const canceled = assertValid(discardRun(
    { ...reviewReady, status: "interrupted", remoteActivity: "automatic" },
    reviewReady.revision, "Out of scope", T6,
  ), reviewReady.revision + 1);
  assert.equal(canceled.remoteActivity, undefined);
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
    assert.throws(() => changeConversationRequirement(terminal, terminal.revision, "change", T6), /终态/);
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
    manyEvents = recordPreview(manyEvents, makePreview({ status: "unavailable", url: null, note: `tick ${i}` }), T4);
  }
  assert.equal(manyEvents.events.length, 50);
  assert.equal(new Set(manyEvents.events.map((event) => event.id)).size, 50);
  assert.match(manyEvents.events[0]?.detail ?? "", /tick 160/);
  assert.match(manyEvents.events.at(-1)?.detail ?? "", /tick 209/);
});

test("legacy execution records load unchanged and recovery limits survive a store round trip", async t => {
  const path = join(await makeTempDir(t), "factory-runs.json");
  const run = toBuildReadyForReview();
  const execution = {
    id: "eba879cb-77df-44f4-ab8c-20e3ccd92cd8", agentId: "reviewer-1", slot: "reviewer",
    workspaceId: run.workspaceId, requirementRevision: run.requirementRevision, reworkRound: 0, received: false,
  };
  await writeFile(path, JSON.stringify([{ ...run, slotExecution: execution }, { ...run, id: "legacy" }]));
  const store = new FactoryStore(path);
  const [loaded, legacy] = await store.load();
  assert.equal(store.storageWarning, null);
  assert.deepEqual(loaded!.slotExecution, execution);
  assert.equal(legacy!.slotExecution, undefined);
  assert.equal(loaded!.autoResume, undefined);
  assert.equal(loaded!.previewPending, undefined);
  const interrupted = markInterrupted(loaded!, "restart", T5);
  interrupted.autoResume = { requirementRevision: run.requirementRevision, reworkRound: 0, attempts: 2 };
  interrupted.slotExecution!.rescueAttempts = 1;
  await store.save([interrupted, legacy!]);
  const reloaded = await new FactoryStore(path).load();
  assert.deepEqual(reloaded.find(item => item.id === run.id), interrupted);
  assert.deepEqual(reloaded.find(item => item.id === "legacy"), legacy);
  assert.equal(FactoryRunSchema.safeParse({ ...run, slotExecution: { ...execution, rescueAttempts: -1 } }).success, false);
  assert.equal(FactoryRunSchema.safeParse({
    ...run, autoResume: { ...interrupted.autoResume, attempts: 0.5 },
  }).success, false);
});

test("preview checkpoint survives serialization and clears on synchronization or a requirement change", () => {
  const ready = FactoryRunSchema.parse(toStage3Ready());
  assert.equal(ready.previewPending, true);
  assert.equal(recordPreview(ready, makePreview(), T6).previewPending, undefined);
  assert.equal(recordCheckRun(ready, makeCheck(), makePreview(), T6).previewPending, undefined);
  assert.equal(requestChangesFromReview(ready, ready.revision, "Add tests", [], T6).previewPending, undefined);
  const built = recordPreview(toBuildReadyForReview(), makePreview(), T4);
  assert.equal(recordReview(built, makeReview(), T5).previewPending, undefined);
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

  for (const [raw, ids] of [
    ['[{"id":', []],
    [JSON.stringify({ unexpected: true }), []],
    [JSON.stringify([null, activeRun]), [activeRun.id]],
    [JSON.stringify([activeRun, activeRun]), [activeRun.id]],
  ] as const) {
    await writeFile(runsPath, raw);
    assert.deepEqual((await store.load()).map(({ id }) => id), ids);
    assert.ok(store.storageWarning);
    await assert.rejects(store.save([]), /已暂停覆盖写入/);
    await assert.rejects(new FactoryStore(runsPath).save([]), /已暂停覆盖写入/);
    assert.equal(await readFile(runsPath, "utf8"), raw);
  }

  await writeFile(runsPath, JSON.stringify([activeRun]));
  assert.deepEqual((await store.load()).map(({ id }) => id), [activeRun.id]);
  assert.equal(store.storageWarning, null);
  await store.save([activeRun, terminalRuns[0]!]);

  for (const count of [99, 100, 101]) {
    const running = Array.from({ length: count }, (_, i) => makeRun({ id: `active-${i}` }));
    for (const active of [
      running,
      running.map((run, i) => i % 2 ? markInterrupted(run, "restart", T1) : run),
    ]) {
      const mixed = [...terminalRuns, ...active];
      for (const input of [mixed, [...mixed].reverse(), [...mixed.slice(80), ...mixed.slice(0, 80)]]) {
        await store.save(input);
        const loaded = await store.load();
        assert.equal(loaded.length, Math.max(100, count));
        assert.deepEqual(new Set(loaded.slice(0, count).map(({ id }) => id)), new Set(active.map(({ id }) => id)));
      }
    }
  }
});

test("FactoryStore skips redundant disk reads across consecutive saves while detecting external changes", async (t) => {
  const dir = await makeTempDir(t);
  const runsPath = join(dir, "factory-runs.json");
  let readCount = 0;
  const countingReadFile = ((...args: Parameters<typeof readFile>) => {
    readCount += 1;
    return readFile(...args);
  }) as typeof readFile;

  const store = new FactoryStore(runsPath, { readFile: countingReadFile });
  const run1 = makeRun({ id: "cache-1" });
  const run2 = recordProgress(run1, "host", "tick", "step 1", T1);
  const run3 = recordProgress(run2, "host", "tick", "step 2", T2);

  assert.deepEqual(await store.load(), []);
  assert.equal(readCount, 0);

  await store.save([run1]);
  await store.assertWritable();
  await store.save([run2]);
  await store.assertWritable();
  await store.save([run3]);
  assert.equal(readCount, 0, "consecutive saves from the same store must not re-read from disk");

  const loaded1 = await store.load();
  assert.equal(readCount, 1);
  assert.equal(loaded1[0]?.revision, run3.revision);

  loaded1[0]!.title = "mutated-by-caller";
  const loaded2 = await store.load();
  assert.equal(readCount, 1, "repeated load on unchanged file should use cache");
  assert.equal(loaded2[0]?.title, run3.title, "cached runs must be cloned on return");

  await store.assertWritable();
  await store.save([run3]);
  assert.equal(readCount, 1, "save after cached load must not re-read from disk");

  const externalStore = new FactoryStore(runsPath);
  const run4 = recordProgress(run3, "host", "external", "written externally", T3);
  await externalStore.save([run4]);

  const loadedAfterExternal = await store.load();
  assert.equal(readCount, 2, "external atomic write must invalidate cache");
  assert.equal(loadedAfterExternal[0]?.revision, run4.revision);

  const corrupt = '[{"id":';
  await writeFile(runsPath, corrupt);
  await assert.rejects(store.save([run4]), /已暂停覆盖写入/);
  assert.equal(readCount, 3, "external corruption must trigger re-read and block overwrite");
  assert.equal(await readFile(runsPath, "utf8"), corrupt);

  await rm(runsPath);
  assert.deepEqual(await store.load(), []);
  assert.equal(store.storageWarning, null);
  assert.equal(readCount, 3, "deleted file detected via stat without readFile");
  await store.save([run4]);
  assert.equal(readCount, 3);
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
  assert.match(approvedNoChecks.events.at(-1)!.detail, /验证未通过/);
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
  const reviewed = recordReview(built, makeReview({ coverage: makeCoverage(2, ["backend/src/export.ts", "frontend/src/ExportBtn.tsx", "frontend/src/App.tsx"]) }), T5);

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

test("createRun initializes optional originAgentId, originWorkspaceId, stopAt, and requirementRevision=1", () => {
  const withOrigin = assertValid(
    makeRun({
      originAgentId: "  agent-sup-1  ",
      originWorkspaceId: "  ws-sup-1  ",
      stopAt: "preview",
      approvedPlan: makePlan({ questions: [] }),
    }),
    0,
  );
  assert.equal(withOrigin.originAgentId, "agent-sup-1");
  assert.equal(withOrigin.originWorkspaceId, "ws-sup-1");
  assert.equal(withOrigin.stopAt, "preview");
  assert.equal(withOrigin.requirementRevision, 1);
  assert.equal(withOrigin.phase, "build");
  assert.equal(withOrigin.activeSlot, "builder");

  const blankOrigin = assertValid(
    makeRun({
      originAgentId: "   ",
      originWorkspaceId: "",
      stopAt: null,
    }),
    0,
  );
  assert.equal(blankOrigin.originAgentId, null);
  assert.equal(blankOrigin.originWorkspaceId, null);
  assert.equal(blankOrigin.stopAt, null);
  assert.equal(blankOrigin.requirementRevision, 1);

  const bound = assertValid(bindSlotAgent(withOrigin, "builder", "agent-builder-1", T1), 1);
  assert.equal(bound.originAgentId, "agent-sup-1", "originAgentId must remain untouched across slot binds");
  assert.equal(bound.originWorkspaceId, "ws-sup-1", "originWorkspaceId must remain untouched across slot binds");
  assert.equal(bound.stopAt, "preview");
});

test("changeConversationRequirement transitions from build (builder/reviewer/interrupted/failed) and review to builder, invalidates stale evidence, and increments requirementRevision", () => {
  const makeMultiRepoTarget = (
    projectId: string,
    alias: string,
    role: "backend" | "frontend",
    order: number,
  ): FactoryRepoTarget => ({
    projectId,
    projectName: alias,
    alias,
    role,
    order,
    workspaceId: `ws-${alias}`,
    workspaceName: `${alias}-wt`,
    cwd: `/tmp/wt/${alias}`,
    isGitRepo: true,
    worktreeIsolated: true,
    branch: "factory/multi",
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

  // 1. In build/builder with existing checkRuns, preview, reworkRound > 0, and bound agent
  const created = makeRun({
    originAgentId: "agent-sup-1",
    originWorkspaceId: "ws-sup-1",
    stopAt: "pr",
    approvedPlan: makePlan({ questions: [] }),
    repos: [
      makeMultiRepoTarget("proj-be", "backend", "backend", 0),
      makeMultiRepoTarget("proj-fe", "frontend", "frontend", 1),
    ],
  });
  const boundBuilder = bindSlotAgent(created, "builder", "agent-builder-1", T1);
  const checked = recordCheckRun(boundBuilder, makeCheck(), undefined, T2);
  const bePreview = makePreview({ url: "http://be.preview.local", source: "remote-docker" });
  const fePreview = makePreview({ url: "http://fe.preview.local", source: "remote-docker" });
  const withPreviews = recordPreview(checked, bePreview, T2, {
    "proj-be": bePreview,
    "proj-fe": fePreview,
  });
  const built = recordBuild(withPreviews, makeBuild(), T3);
  const reworked = recordReview(
    built,
    makeReview({ verdict: "rework", blockers: ["P1: old blocker"] }),
    T3,
  );
  assert.equal(reworked.phase, "build");
  assert.equal(reworked.activeSlot, "builder");
  assert.equal(reworked.reworkRound, 1);
  assert.equal(reworked.checkRuns.length, 1);
  assert.ok(reworked.preview);
  assert.ok(reworked.review);
  assert.ok(reworked.build);

  const reworkedSnap = structuredClone(reworked);
  const changedInBuild = assertValid(
    changeConversationRequirement(reworked, reworked.revision, "  新增：JSON 导出格式支持  ", T4),
    reworked.revision + 1,
  );
  assert.deepEqual(reworked, reworkedSnap, "changeConversationRequirement must not mutate input run");
  assert.equal(changedInBuild.phase, "build");
  assert.equal(changedInBuild.status, "running");
  assert.equal(changedInBuild.activeSlot, "builder");
  assert.equal(changedInBuild.activeAgentId, null);
  assert.equal(changedInBuild.reworkRound, 0);
  assert.equal(changedInBuild.lastError, null);
  assert.equal(changedInBuild.requirementRevision, 2);
  assert.equal(changedInBuild.plan?.items?.at(-1)?.criterion, "JSON 导出格式支持");
  assert.equal(changedInBuild.build, null);
  assert.deepEqual(changedInBuild.checkRuns, []);
  assert.equal(changedInBuild.preview, null);
  assert.equal(changedInBuild.review, null);
  assert.equal(changedInBuild.repos[0]?.preview, null);
  assert.equal(changedInBuild.repos[1]?.preview, null);
  assert.equal(changedInBuild.originAgentId, "agent-sup-1");
  assert.equal(changedInBuild.originWorkspaceId, "ws-sup-1");
  assert.equal(changedInBuild.stopAt, "pr");
  assert.equal(changedInBuild.events.at(-1)?.kind, "requirement_changed");
  assert.equal(changedInBuild.events.at(-1)?.slot, "user");
  assert.match(changedInBuild.events.at(-1)?.detail ?? "", /v2/);
  assert.match(changedInBuild.events.at(-1)?.detail ?? "", /新增：JSON 导出格式支持/);

  // 2. From build/reviewer (in review slot)
  const rebuilt = recordBuild(
    recordPreview(recordCheckRun(changedInBuild, makeCheck({ id: "chk-2" }), undefined, T4), fePreview, T4),
    makeBuild({ summary: "Added JSON export" }),
    T4,
  );
  const boundReviewer = bindSlotAgent(rebuilt, "reviewer", "agent-reviewer-2", T4);
  assert.equal(boundReviewer.activeSlot, "reviewer");
  const changedInReviewer = assertValid(
    changeConversationRequirement(boundReviewer, boundReviewer.revision, "导出字段需按创建时间倒序", T5),
    boundReviewer.revision + 1,
  );
  assert.equal(changedInReviewer.phase, "build");
  assert.equal(changedInReviewer.status, "running");
  assert.equal(changedInReviewer.activeSlot, "builder");
  assert.equal(changedInReviewer.activeAgentId, null);
  assert.equal(changedInReviewer.requirementRevision, 3);
  assert.deepEqual(changedInReviewer.confirmedConstraints, [
    "导出字段需按创建时间倒序",
  ]);
  assert.equal(changedInReviewer.build, null);
  assert.deepEqual(changedInReviewer.checkRuns, []);
  assert.equal(changedInReviewer.preview, null);
  assert.equal(changedInReviewer.review, null);

  // 3. From build/interrupted and build/failed
  const pausedBuild = pauseRun(changedInReviewer, changedInReviewer.revision, "pause", T5);
  const changedFromPaused = assertValid(
    changeConversationRequirement(pausedBuild, pausedBuild.revision, "补充空数据提示", T5),
    pausedBuild.revision + 1,
  );
  assert.equal(changedFromPaused.phase, "build");
  assert.equal(changedFromPaused.status, "running");
  assert.equal(changedFromPaused.requirementRevision, 4);

  const failedBuild = failRun(changedFromPaused, "build failed", T5);
  const changedFromFailed = assertValid(
    changeConversationRequirement(failedBuild, failedBuild.revision, "改用流式写入", T5),
    failedBuild.revision + 1,
  );
  assert.equal(changedFromFailed.phase, "build");
  assert.equal(changedFromFailed.status, "running");
  assert.equal(changedFromFailed.lastError, null);
  assert.equal(changedFromFailed.requirementRevision, 5);

  // 4. From review/ready with open PR (not merged) -> keeps PR metadata, invalidates evidence
  const readyRun = recordReview(
    recordBuild(
      recordPreview(
        recordCheckRun(changedFromFailed, makeCheck({ id: "chk-5" }), undefined, T5),
        fePreview,
        T5,
        { "proj-be": bePreview, "proj-fe": fePreview },
      ),
      makeBuild({ summary: "Streaming export ready" }),
      T5,
    ),
    makeReview({ coverage: makeCoverage(3) }),
    T5,
  );
  const withOpenPr = recordPrOpened(
    readyRun,
    {
      repoId: "proj-be",
      prUrl: "https://github.com/org/backend/pull/42",
      prNumber: 42,
      prPlatform: "github",
    },
    T5,
  );
  assert.equal(withOpenPr.phase, "review");
  assert.equal(withOpenPr.status, "ready");
  assert.equal(withOpenPr.prNumber, 42);

  const changedInReview = assertValid(
    changeConversationRequirement(withOpenPr, withOpenPr.revision, "表头改为中文列名", T6),
    withOpenPr.revision + 1,
  );
  assert.equal(changedInReview.phase, "build");
  assert.equal(changedInReview.status, "running");
  assert.equal(changedInReview.activeSlot, "builder");
  assert.equal(changedInReview.requirementRevision, 6);
  assert.equal(changedInReview.build, null);
  assert.deepEqual(changedInReview.checkRuns, []);
  assert.equal(changedInReview.preview, null);
  assert.equal(changedInReview.repos[0]?.preview, null);
  assert.equal(changedInReview.repos[1]?.preview, null);
  assert.equal(changedInReview.review, null);
  assert.equal(changedInReview.prUrl, "https://github.com/org/backend/pull/42", "open PR reference must be kept");
  assert.equal(changedInReview.prNumber, 42);

  // After invalidating checkRuns, reviewing without new checks must record NO_CHECK_RUNS_UNVERIFIED_NOTE
  const rebuiltNoChecks = recordBuild(changedInReview, makeBuild({ summary: "Chinese headers" }), T6);
  const reviewedNoChecks = recordReview(rebuiltNoChecks, makeReview({ coverage: makeCoverage(3), unverified: [] }), T6);
  assert.deepEqual(reviewedNoChecks.review?.unverified, [NO_CHECK_RUNS_UNVERIFIED_NOTE]);

  // Also works from review/failed
  const failedReview = failRun(reviewedNoChecks, "preview unreachable", T6);
  const changedFromFailedReview = assertValid(
    changeConversationRequirement(failedReview, failedReview.revision, "修复预览端口配置", T6),
    failedReview.revision + 1,
  );
  assert.equal(changedFromFailedReview.phase, "build");
  assert.equal(changedFromFailedReview.status, "running");
  assert.equal(changedFromFailedReview.lastError, null);
  assert.equal(changedFromFailedReview.requirementRevision, 7);
});

test("changeConversationRequirement rejects prepare phase, blank feedback, terminal phases, and merged runs", () => {
  // Prepare phase (plan not yet confirmed)
  const prepareRunning = makeRun();
  assert.throws(
    () => changeConversationRequirement(prepareRunning, prepareRunning.revision, "改需求", T1),
    /无法发起需求变更/,
  );

  const prepareNeedsInput = recordPlan(prepareRunning, makePlan(), T1);
  assert.equal(prepareNeedsInput.phase, "prepare");
  assert.equal(prepareNeedsInput.status, "needs_input");
  assert.throws(
    () => changeConversationRequirement(prepareNeedsInput, prepareNeedsInput.revision, "改需求", T2),
    /无法发起需求变更/,
  );

  const prepareFailed = failRun(prepareRunning, "planner error", T1);
  assert.throws(
    () => changeConversationRequirement(prepareFailed, prepareFailed.revision, "改需求", T2),
    /无法发起需求变更/,
  );

  // Blank feedback rejected in valid build/review states
  const ready = toStage3Ready();
  assert.throws(
    () => changeConversationRequirement(ready, ready.revision, "   \n\t  ", T6),
    /请提供需求变更说明/,
  );

  // Merged runs rejected even before terminal phase
  const mergedViaDelivery: FactoryRun = {
    ...ready,
    delivery: makeDelivery({ merged: true }),
  };
  assert.throws(
    () => changeConversationRequirement(mergedViaDelivery, mergedViaDelivery.revision, "合并后追加需求", T6),
    /已合并/,
  );

  const mergedViaDeliveryRepo: FactoryRun = {
    ...ready,
    delivery: makeDelivery({
      merged: false,
      repos: [
        {
          projectId: "proj-1",
          projectName: "DemoRepo",
          alias: "demorepo",
          branch: "factory/demo-1234",
          targetBranch: "main",
          prUrl: "https://github.com/org/repo/pull/1",
          commitSha: "b".repeat(40),
          merged: true,
          worktreeCleaned: false,
          summary: "merged",
        },
      ],
    }),
  };
  assert.throws(
    () => changeConversationRequirement(mergedViaDeliveryRepo, mergedViaDeliveryRepo.revision, "部分合并后追加需求", T6),
    /已合并/,
  );

  const mergedViaRepoTarget: FactoryRun = {
    ...ready,
    repos: [
      {
        projectId: "proj-1",
        projectName: "DemoRepo",
        alias: "demorepo",
        role: "service",
        order: 0,
        workspaceId: "ws-1",
        workspaceName: "DemoRepo",
        cwd: "/tmp/demo",
        isGitRepo: true,
        worktreeIsolated: true,
        branch: "factory/demo-1234",
        baseSha: "a".repeat(40),
        baseBranch: "main",
        envTemplates: {},
        diffStats: null,
        preview: null,
        stagingDeployment: null,
        prUrl: null,
        prNumber: null,
        prPlatform: null,
        merged: true,
        remoteBranchDeleted: false,
        worktreeCleaned: false,
        workspaceArchived: false,
        previewReleased: false,
      },
    ],
  };
  assert.throws(
    () => changeConversationRequirement(mergedViaRepoTarget, mergedViaRepoTarget.revision, "子仓已合并后追加需求", T6),
    /已合并/,
  );
  assert.throws(
    () => requestChangesFromReview(mergedViaRepoTarget, mergedViaRepoTarget.revision, "子仓已合并后退回修改", [], T6),
    /已合并/,
  );
});

test("requestChangesFromReview invalidates stale build, checkRuns, preview (including repos), and review evidence", () => {
  const created = makeRun({
    approvedPlan: makePlan({ questions: [] }),
    repos: [
      {
        projectId: "proj-be",
        projectName: "backend",
        alias: "backend",
        role: "backend",
        order: 0,
        workspaceId: "ws-be",
        workspaceName: "backend",
        cwd: "/tmp/be",
        isGitRepo: true,
        worktreeIsolated: true,
        branch: "factory/demo",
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
      },
    ],
  });
  const checked = recordCheckRun(created, makeCheck(), undefined, T2);
  const preview = makePreview({ url: "http://be.preview.local", source: "remote-docker" });
  const withPreview = recordPreview(checked, preview, T2, { "proj-be": preview });
  const withDiff = recordDiffStats(
    withPreview,
    {
      fileCount: 1,
      insertions: 20,
      deletions: 2,
      files: [{ path: "src/export.ts", status: "M", insertions: 20, deletions: 2 }],
    },
    T2,
    {
      "proj-be": {
        fileCount: 1,
        insertions: 20,
        deletions: 2,
        files: [{ path: "src/export.ts", status: "M", insertions: 20, deletions: 2 }],
      },
    },
  );
  const built = recordBuild(withDiff, makeBuild(), T3);
  const reviewed = recordReview(built, makeReview({ advisories: ["P2: add boundary test"] }), T4);
  const staging = makePreview({ url: "http://be.staging.local", source: "remote-docker", note: "Staging live" });
  const withStaging = recordStagingDeployment(reviewed, staging, "env-stage", "staging-vm", T4, {
    "proj-be": staging,
  });
  const withPr = recordPrOpened(
    withStaging,
    { repoId: "proj-be", prUrl: "https://github.com/org/backend/pull/9", prNumber: 9, prPlatform: "github" },
    T4,
  );

  assert.equal(withPr.checkRuns.length, 1);
  assert.ok(withPr.preview);
  assert.ok(withPr.repos[0]?.preview);
  assert.ok(withPr.diffStats);
  assert.ok(withPr.repos[0]?.diffStats);
  assert.equal(withPr.stagingDeployment?.url, staging.url);
  assert.equal(withPr.repos[0]?.stagingDeployment?.url, staging.url);
  assert.ok(withPr.build);
  assert.ok(withPr.review);

  const reopened = assertValid(
    requestChangesFromReview(
      { ...withPr, status: "interrupted", remoteActivity: "manual" },
      withPr.revision, "修正导出列顺序", ["P2: add boundary test"], T5,
    ),
    withPr.revision + 1,
  );
  assert.equal(reopened.phase, "build");
  assert.equal(reopened.status, "running");
  assert.equal(reopened.activeSlot, "builder");
  assert.equal(reopened.remoteActivity, undefined);
  assert.equal(reopened.reworkRound, 0);
  assert.equal(reopened.requirementRevision, 2);
  assert.equal(reopened.build, null);
  assert.equal(reopened.diffStats, null);
  assert.equal(reopened.repos[0]?.diffStats, null);
  assert.deepEqual(reopened.checkRuns, []);
  assert.equal(reopened.preview, null);
  assert.equal(reopened.repos[0]?.preview, null);
  assert.equal(reopened.review, null);
  assert.equal(reopened.stagingDeployment?.url, staging.url, "stagingDeployment must be preserved");
  assert.equal(reopened.repos[0]?.stagingDeployment?.url, staging.url, "repo stagingDeployment must be preserved");
  assert.equal(reopened.prNumber, 9, "open PR reference must remain after requestChangesFromReview");

  // Re-record diffStats, then verify changeConversationRequirement also clears run & repo diffStats while preserving stagingDeployment
  const withNewDiff = recordDiffStats(
    reopened,
    {
      fileCount: 2,
      insertions: 10,
      deletions: 1,
      files: [{ path: "src/order.ts", status: "M", insertions: 10, deletions: 1 }],
    },
    T5,
    {
      "proj-be": {
        fileCount: 2,
        insertions: 10,
        deletions: 1,
        files: [{ path: "src/order.ts", status: "M", insertions: 10, deletions: 1 }],
      },
    },
  );
  assert.ok(withNewDiff.diffStats);
  assert.ok(withNewDiff.repos[0]?.diffStats);

  // Subsequent changeConversationRequirement continues monotonically (+1 per change)
  const changedAgain = assertValid(
    changeConversationRequirement(
      { ...withNewDiff, remoteActivity: "automatic" },
      withNewDiff.revision, "导出文件名附带日期", T5,
    ),
    withNewDiff.revision + 1,
  );
  assert.equal(changedAgain.requirementRevision, 3);
  assert.equal(changedAgain.remoteActivity, undefined);
  assert.equal(changedAgain.diffStats, null);
  assert.equal(changedAgain.repos[0]?.diffStats, null);
  assert.equal(changedAgain.stagingDeployment?.url, staging.url, "stagingDeployment must remain after requirement change");
  assert.equal(changedAgain.repos[0]?.stagingDeployment?.url, staging.url);

  // Re-submitting without new check runs must trigger Vacuously True unverified warning
  const rebuiltNoChecks = recordBuild(changedAgain, makeBuild({ summary: "Fixed column order" }), T6);
  const reviewedNoChecks = recordReview(rebuiltNoChecks, makeReview({ coverage: makeCoverage(3), unverified: [] }), T6);
  assert.deepEqual(reviewedNoChecks.review?.unverified, [NO_CHECK_RUNS_UNVERIFIED_NOTE]);
  assert.equal(reviewedNoChecks.requirementRevision, 3);
});

test("recordReview adds NO_CHECK_RUNS_UNVERIFIED_NOTE only for git-code and preserves reviewer unverified/blockers for both git-code and ops-local", () => {
  // 1. git-code without checks: auto-adds NO_CHECK_RUNS_UNVERIFIED_NOTE and keeps reviewer unverified/blockers
  const gitBuilt = recordBuild(
    makeRun({
      executionKind: "git-code",
      approvedPlan: makePlan({ executionKind: "git-code", questions: [] }),
      maxRework: 0,
    }),
    makeBuild(),
    T1,
  );
  assert.equal(gitBuilt.executionKind, "git-code");
  assert.equal(gitBuilt.checkRuns.length, 0);

  const gitReviewed = assertValid(
    recordReview(
      gitBuilt,
      makeReview({
        verdict: "rework",
        blockers: ["P1: missing edge case"],
        unverified: ["未在真实浏览器复测"],
      }),
      T2,
    ),
    gitBuilt.revision + 1,
  );
  assert.equal(gitReviewed.phase, "review");
  assert.equal(gitReviewed.status, "ready");
  assert.deepEqual(gitReviewed.review?.blockers, ["P1: missing edge case"]);
  assert.deepEqual(gitReviewed.review?.unverified, [
    "未在真实浏览器复测",
    NO_CHECK_RUNS_UNVERIFIED_NOTE,
  ]);

  // 2. ops-local without checks: never auto-adds NO_CHECK_RUNS_UNVERIFIED_NOTE
  const opsBuiltClean = recordBuild(
    makeRun({
      executionKind: "ops-local",
      worktreeIsolated: false,
      branch: null,
      baseSha: null,
      approvedPlan: makePlan({ executionKind: "ops-local", commands: [], questions: [] }),
    }),
    makeBuild({ summary: "完成只读巡检报告", changedFiles: [], commitSha: null }),
    T1,
  );
  assert.equal(opsBuiltClean.executionKind, "ops-local");
  assert.equal(opsBuiltClean.checkRuns.length, 0);

  const opsApproved = assertValid(
    recordReview(
      opsBuiltClean,
      makeReview({ verdict: "approved", blockers: [], unverified: [], commitSha: null }),
      T2,
    ),
    opsBuiltClean.revision + 1,
  );
  assert.equal(opsApproved.phase, "review");
  assert.equal(opsApproved.status, "ready");
  assert.deepEqual(opsApproved.review?.unverified, []);
  assert.deepEqual(opsApproved.review?.blockers, []);

  // 3. ops-local with explicit reviewer unverified & blockers: preserves both without adding NO_CHECK_RUNS_UNVERIFIED_NOTE
  const opsBuiltBlocked = recordBuild(
    makeRun({
      executionKind: "ops-local",
      worktreeIsolated: false,
      branch: null,
      baseSha: null,
      maxRework: 0,
      approvedPlan: makePlan({ executionKind: "ops-local", commands: [], questions: [] }),
    }),
    makeBuild({ summary: "完成部分排查", changedFiles: [], commitSha: null }),
    T1,
  );
  const opsReviewedWithFindings = assertValid(
    recordReview(
      opsBuiltBlocked,
      makeReview({
        verdict: "rework",
        blockers: ["P0: 缺少关键错误日志片段"],
        unverified: ["备机节点未在线，无法核验"],
        commitSha: null,
      }),
      T2,
    ),
    opsBuiltBlocked.revision + 1,
  );
  assert.equal(opsReviewedWithFindings.phase, "review");
  assert.equal(opsReviewedWithFindings.status, "ready");
  assert.deepEqual(opsReviewedWithFindings.review?.blockers, ["P0: 缺少关键错误日志片段"]);
  assert.deepEqual(opsReviewedWithFindings.review?.unverified, ["备机节点未在线，无法核验"]);
});

test("reconcileInterruptedPr and recordReconcileHold preserve safety, disable legacy autopilot merge, avoid fabricating review, and are idempotent", () => {
  const base = createRun(
    {
      id: "run-reconcile-1",
      projectId: "proj-1",
      projectName: "Demo",
      workspaceId: "ws-wt-1",
      workspaceName: "Demo-wt",
      cwd: "/tmp/demo-wt",
      branch: "factory/fix-58",
      baseSha: "6768ad0b8850ba2e700304d748b4602adfd54d0f",
      worktreeIsolated: true,
      autopilot: true,
      autoMergePr: true,
      stopAt: "merge",
      requirement: "Recover PR #58 safely",
    },
    T0,
  );
  const planned = recordPlan(base, makePlan({ questions: [] }), T1);
  const building = approvePlan(planned, planned.revision, undefined, T2);

  // User pause is NOT service-interrupted
  const userPaused = pauseRun(building, building.revision, "manual pause", T3);
  assert.equal(isServiceInterruptedRun(userPaused), false);
  let legacy = { ...userPaused, lastError: "check failed" } as FactoryRun;
  delete legacy.pausedByUser;
  for (let i = 0; i < 55; i++) legacy = recordProgress(legacy, "host", "check_run", "checked", T4);
  assert.equal(legacy.events.some(event => event.kind === "run_paused"), false);
  assert.equal(legacy.pausedByUser, true);
  assert.equal(isServiceInterruptedRun(legacy), false);
  assert.equal(resumeRun(legacy, legacy.revision, undefined, T5).pausedByUser, undefined);
  for (const kind of ["run_resumed", "run_retried", "execution_resumed", "execution_preserved"]) {
    const resumed = recordProgress(userPaused, "host", kind, "continued", T4);
    const legacyHold = recordProgress(resumed, "host", "execution_recovery_held", "send failed", T5);
    assert.equal(isServiceInterruptedRun({ ...legacyHold, lastError: "send failed" }), true, kind);
    const pausedAgain = recordProgress(legacyHold, "user", "run_paused", "pause", T6);
    assert.equal(isServiceInterruptedRun({ ...pausedAgain, lastError: "manual" }), false, kind);
  }

  // Service interruption IS eligible
  const interrupted = markInterrupted(building, "服务重启导致任务中断", T3);
  assert.equal(isServiceInterruptedRun(interrupted), true);

  // Hold is idempotent on identical consecutive calls
  const held1 = assertValid(
    recordReconcileHold(interrupted, "dirty_worktree", "工作树存在未提交改动", T4),
    interrupted.revision + 1,
  );
  assert.equal(held1.phase, "build");
  assert.equal(held1.status, "interrupted");
  assert.equal(isServiceInterruptedRun(held1), true);
  assert.equal(held1.events.at(-1)?.kind, "reconcile_held");
  const held2 = recordReconcileHold(held1, "dirty_worktree", "工作树存在未提交改动", T5);
  assert.equal(held2, held1, "identical consecutive hold must be idempotent");

  // Reconcile matched OPEN PR safely without fabricating review or delivery
  const evidence = {
    platform: "github" as const,
    prNumber: 58,
    prUrl: "https://github.com/poyokon/paseo-plus/pull/58",
    branch: "factory/fix-58",
    targetBranch: "main",
    baseSha: "6768ad0b8850ba2e700304d748b4602adfd54d0f",
    headSha: "742e113000000000000000000000000000000001",
    commitCount: 1,
    changedFiles: ["server/factory/runner.ts"],
    mergeStateStatus: "BEHIND",
    ciState: "passed" as const,
    ciSummary: "CI 全部通过（2 项）",
    reviewDecision: null,
    gaps: ["缺失 builder 结构化 submitBuild 回执", "缺失独立 reviewer 复核结论（未虚构通过）", "PR 暂无正式评审批准"],
  };
  const reconciled = assertValid(reconcileInterruptedPr(interrupted, evidence, T4), interrupted.revision + 1);
  assert.equal(reconciled.phase, "review");
  assert.equal(reconciled.status, "ready");
  assert.equal(reconciled.activeSlot, null);
  assert.equal(reconciled.review, null, "must NEVER fabricate independent review");
  assert.equal(reconciled.delivery, null, "must NEVER fabricate delivery or merged state");
  assert.equal(reconciled.autopilot, false, "must disable autopilot on reconciled run");
  assert.equal(reconciled.autoMergePr, false, "must disable autoMergePr on reconciled run");
  assert.equal(reconciled.stopAt, "pr", "must downgrade stopAt=merge to pr");
  assert.equal(reconciled.prNumber, 58);
  assert.equal(reconciled.prUrl, evidence.prUrl);
  assert.equal(reconciled.build?.commitSha, evidence.headSha);
  assert.ok(reconciled.events.some((e) => e.kind === "pr_reconciled" && e.detail.includes("BEHIND")));
  assert.equal(reconciled.events.at(-1)?.kind, "pr_ready");

  // Repeated reconcile of same PR & commit is idempotent
  const reconciledAgain = reconcileInterruptedPr(reconciled, evidence, T5);
  assert.equal(reconciledAgain, reconciled, "repeated reconcileInterruptedPr must be idempotent");
});

test("applyExternalPrSync updates single/multi-repo PR states idempotently without leaving review/ready", () => {
  const base = createRun({
    id: "sync-1",
    projectId: "proj-1",
    projectName: "repo",
    workspaceId: "ws-1",
    workspaceName: "ws",
    cwd: "/tmp/ws-1",
    requirement: "Sync PR",
    stopAt: "pr",
  }, T1);
  const ready = FactoryRunSchema.parse({
    ...base,
    phase: "review",
    status: "ready",
    activeSlot: null,
    prNumber: 79,
    prUrl: "https://github.com/org/repo/pull/79",
    prPlatform: "github",
    branch: "factory/1-4",
    delivery: null,
  });

  const open = applyExternalPrSync(ready, [{
    projectId: "proj-1",
    prUrl: "https://github.com/org/repo/pull/79",
    prNumber: 79,
    platform: "github",
    state: "open",
    merged: false,
  }], T2);
  assert.equal(open.delivery?.prState, "open");
  assert.equal(open.phase, "review");
  assert.equal(open.status, "ready");
  assert.equal(applyExternalPrSync(open, [{
    projectId: "proj-1",
    prUrl: "https://github.com/org/repo/pull/79",
    prNumber: 79,
    platform: "github",
    state: "open",
    merged: false,
  }], T3), open, "unchanged sync must return same reference without bumping revision");

  const closed = applyExternalPrSync(open, [{
    projectId: "proj-1",
    prUrl: "https://github.com/org/repo/pull/79",
    prNumber: 79,
    platform: "github",
    state: "closed",
    merged: false,
  }], T3);
  assert.equal(closed.delivery?.prState, "closed");
  assert.equal(closed.phase, "review");
  assert.equal(closed.events.at(-1)?.kind, "pr_closed_externally");

  const reopened = applyExternalPrSync(closed, [{
    projectId: "proj-1",
    prUrl: "https://github.com/org/repo/pull/79",
    prNumber: 79,
    platform: "github",
    state: "open",
    merged: false,
  }], T4);
  assert.equal(reopened.events.at(-1)?.kind, "pr_reopened");

  const merged = applyExternalPrSync(reopened, [{
    projectId: "proj-1",
    prUrl: "https://github.com/org/repo/pull/79",
    prNumber: 79,
    platform: "github",
    state: "merged",
    merged: true,
    mergeCommitSha: "a".repeat(40),
    headShaMismatch: true,
  }], T5);
  assert.equal(merged.phase, "review");
  assert.equal(merged.status, "ready");
  assert.equal(merged.delivery?.merged, true);
  assert.equal(merged.delivery?.prState, "merged");
  assert.equal(merged.delivery?.prMergedBy, "external");
  assert.equal(merged.delivery?.worktreeCleaned, false);
  assert.equal(merged.events.at(-1)?.kind, "pr_merged_externally");
  assert.ok(merged.events.at(-1)?.detail.includes("不一致"));
});

test("advisor rework must hand over to independent review even at zero or exhausted rework budget", () => {
  for (const [maxRework, reworkRound] of [[2, 0], [0, 0], [2, 2]]) {
    const run = toBuildReadyForReview({ maxRework });
    run.reworkRound = reworkRound;
    const id = "1d6bb866-1367-465d-ac44-aa0631e2072c";
    run.slotExecution = {
      id, agentId: "advisor", slot: "reviewer", workspaceId: run.workspaceId,
      requirementRevision: 1, reworkRound, received: false,
    };
    run.dispatches = [{
      executionId: id, agentId: "advisor", slot: "reviewer", advisory: true, requirementRevision: 1,
      reworkRound, profileId: "a", role: "顾问", provider: "antigravity", model: "opus",
      modeId: "plan", effort: "high", observedModel: "opus", observedEffort: "high",
      reason: "critical", complexity: "critical", quotaPct: null, startedAt: T4,
    }];
    const advice = makeReview({
      verdict: "rework", blockers: ["P1: stale state"], failureKind: "reasoning",
      unverified: ["trace"], advisories: ["simplify"], summary: "stale state",
    });
    const waiting = FactoryRunSchema.parse(recordReview(run, advice, T5));
    assert.equal(waiting.activeSlot, "reviewer");
    assert.equal(waiting.status, "running");
    assert.equal(waiting.reworkRound, reworkRound);
    assert.deepEqual(waiting.advisorReport, advice);
    assert.equal(waiting.review, null);
    waiting.slotExecution = null;
    const final = FactoryRunSchema.parse(recordReview(waiting, makeReview(), T6));
    assert.equal(final.review?.verdict, "rework");
    assert.deepEqual(final.review?.blockers, advice.blockers);
    assert.deepEqual(final.review?.unverified, advice.unverified);
    assert.deepEqual(final.review?.advisories, advice.advisories);
    assert.equal(final.review?.failureKind, undefined);
    assert.equal(final.reworkRound, Math.min(maxRework, reworkRound + 1));
    assert.equal(final.status, reworkRound === maxRework ? "ready" : "running");
    assert.equal(final.activeSlot, reworkRound === maxRework ? null : "builder");
    const both = recordReview(waiting, makeReview({ verdict: "rework", blockers: ["P1: another issue"],
      failureKind: "implementation" }), T6);
    assert.deepEqual(both.review?.blockers, ["P1: stale state", "P1: another issue"]);
    assert.equal(both.review?.failureKind, "implementation");
  }
});

test("MVP isolation, both launch paths and host-owned numbering", () => {
  const projectMvps = [
    { projectId: "proj-1", loop: "CSV export", milestones: ["serializer"], deferred: ["dashboard"], budget: "2 hours" },
    { projectId: "other", loop: "other-project", milestones: [], deferred: ["CSV"] },
  ];
  const plan = makePlan({ questions: [], items: [{ id: "M9", criterion: "extra", state: "verified" }] });
  const direct = makeRun({ projectMvps, approvedPlan: plan });
  const planned = recordPlan(makeRun({ projectMvps, skipPlanConfirm: true }), plan, T1);
  assert.deepEqual(planned.plan, direct.plan);
  assert.equal(direct.projectMvps?.length, 1);
  assert.deepEqual(direct.plan?.items?.map(item => item.id), ["M1", "M2"]);
  assert.deepEqual(direct.plan?.nonGoals, ["dashboard"]);
  const prompt = buildSlotPrompt(planned, "builder", [], null, null);
  assert.match(prompt, /2 hours/);
  assert.doesNotMatch(prompt, /other-project/);
  assert.throws(() => makeRun({ projectMvps, requirement: "CSV export Dashboard" }), /推迟/);
  assert.throws(() => makeRun({ projectMvps, requirement: "new design" }), /闭环/);
  assert.throws(() => recordPlan(makeRun({ projectMvps }), makePlan({ steps: ["add dashboard"] }), T1), /推迟/);
  assert.throws(() => changeConversationRequirement(direct, 0, "新增：CSV export dashboard", T1), /推迟/);
  assert.equal(makeRun({ requirement: "new design" }).projectMvps, undefined);
});

test("MVP changes validate the goal independently from criteria, constraints and selected advisories", () => {
  const goal = "读者能完成借阅";
  const requirement = "借阅闭环，支持按书名查找";
  const plan = makePlan({ goal, summary: "借阅登记", acceptance: ["库存减少", "记录可查"], questions: [] });
  const input = {
    projectMvps: [{ projectId: "proj-1", loop: "借阅", milestones: ["检索"], deferred: ["预约"] }],
    requirement, confirmedConstraints: ["旧限制", "保留限制"], skipPlanConfirm: true,
  };
  for (const start of [makeRun({ ...input, approvedPlan: plan }), recordPlan(makeRun(input), plan, T1)]) {
    const changed = changeConversationRequirement(start, start.revision,
      "新增：空值显示提示\n替代 M1 库存只减一次\n替代 C1 新限制", T2);
    const canceled = changeConversationRequirement(changed, changed.revision, "取消 M2\n取消 C1", T3);
    assert.deepEqual(canceled.confirmedConstraints, ["保留限制"]);
    assert.deepEqual(canceled.plan?.acceptance, ["库存只减一次", "空值显示提示"]);
    assert.deepEqual(canceled.plan?.items?.map(item => item.id), ["M1", "M3"]);
    const review = recordReview(recordBuild(recordCheckRun(start, makeCheck(), undefined, T2), makeBuild(), T3),
      makeReview({ advisories: ["检查重复提交", "允许预约"] }), T4);
    const selected = requestChangesFromReview(review, review.revision, "", ["检查重复提交"], T5);
    assert.equal(selected.plan?.items?.at(-1)?.criterion, "检查重复提交");
    for (const run of [changed, canceled, selected]) {
      assert.equal(run.requirement, requirement);
      assert.equal(run.plan?.goal, goal);
      assert.match(buildSlotPrompt(run, "builder", [], null, null), /读者能完成借阅/);
    }
    for (const feedback of ["新增：开放预约", "替代 M1 新增预约", "替代 C1 允许预约"]) {
      assert.throws(() => changeConversationRequirement(start, start.revision, feedback, T2), /推迟/);
    }
    assert.throws(() => requestChangesFromReview(review, review.revision, "", ["允许预约"], T5), /推迟/);
    assert.throws(() => changeConversationRequirement(start, start.revision, "替代 目标 统计分析", T2), /闭环/);
    const replaced = changeConversationRequirement(canceled, canceled.revision, "替代 目标 读者能检索图书", T6);
    assert.equal(replaced.plan?.goal, "读者能检索图书");
    assert.equal(replaced.requirement, replaced.plan?.goal);
    assert.ok(replaced.plan?.history?.at(-1)?.previous.includes(goal));
    assert.doesNotMatch(buildSlotPrompt(replaced, "reviewer", [], null, null), /读者能完成借阅|旧限制|记录可查/);
  }
});

test("scope changes retire instructions, retain IDs, progress and recovery limits across retries", () => {
  const started = makeRun({ requirement: "legacy-format", approvedPlan: makePlan({ summary: "legacy-format" }) });
  started.confirmedConstraints = ["old-rule", "keep-this"];
  started.planNote = "old-rule";
  assert.throws(() => recordItemProgress(started, { id: "M3", ready: true, detail: "extra" }, T1), /当前/);
  const progress = recordItemProgress(started, { id: "M1", ready: true, detail: "serializer repair" }, T1);
  const changed = changeConversationRequirement(progress, progress.revision,
    "替代 目标 导出新格式\n替代 M2 验证转义\n替代 C1 最新限制\n新增：校验换行符", T2);
  const canceled = changeConversationRequirement(changed, changed.revision, "取消 M3\n新增：空值检查", T3);
  assert.deepEqual(canceled.plan?.items?.map(item => item.id), ["M1", "M2", "M4"]);
  assert.equal(canceled.plan?.items?.[0]?.state, "ready");
  assert.match(JSON.stringify(canceled.plan?.history), /legacy-format/);
  const paused = pauseRun(canceled, canceled.revision, "wait", T3);
  const resumed = resumeRun(paused, paused.revision, "不要联网", T4);
  const failed = failRun(resumed, "timeout", T5);
  const retry = retryRun(failed, failed.revision, "保留改动", T6);
  for (const slot of ["builder", "reviewer"] as const) {
    const prompt = buildSlotPrompt(FactoryRunSchema.parse(retry), slot, [], null, null);
    assert.doesNotMatch(prompt, /legacy-format|old-rule|All tests pass|校验换行符/);
    for (const text of ["最新限制", "keep-this", "不要联网", "保留改动", "空值检查", "当前：M2"]) assert.ok(prompt.includes(text));
  }
});

test("review rejects missing items, unknown work and unassigned diff, then closes the checklist", () => {
  const built = toBuildReadyForReview();
  assert.throws(() => recordReview(built, makeReview({ coverage: undefined }), T5), /逐项/);
  assert.throws(() => recordReview(built, makeReview({ coverage: makeCoverage(1) }), T5), /逐项/);
  assert.throws(() => recordReview(built, makeReview({ coverage: makeCoverage(3) }), T5), /编号/);
  assert.throws(() => recordReview(built, makeReview(), T5, ["extra.ts"]), /归属/);
  const outside = { ...makeCoverage(), outsideScope: ["optional feature"] };
  assert.throws(() => recordReview(built, makeReview({ coverage: outside }), T5), /越界/);
  const partial = makeCoverage();
  partial.items[1]!.passed = false;
  const rework = recordReview(built, makeReview({ verdict: "rework", blockers: ["M2 failure"], coverage: partial }), T5);
  assert.deepEqual(rework.plan?.items?.map(i => i.state), ["ready", "pending"]);
  const approved = recordReview(recordBuild(rework, makeBuild(), T5), makeReview(), T6);
  assert.ok(approved.plan?.items?.every(i => i.state === "verified"));
  assert.equal(approved.activeSlot, null);
  const legacy = FactoryRunSchema.parse({ ...built, plan: makePlan() });
  assert.equal(recordReview(legacy, makeReview({ coverage: undefined }), T6).status, "ready");
});

test("plain feedback stays unstructured and partial edits preserve approved checks", () => {
  const start = makeRun({ approvedPlan: makePlan() });
  start.confirmedConstraints = ["keep"];
  start.planNote = "unrelated";
  for (const feedback of ["取消 弹窗自动关闭", "替代 浅色背景", "新增 提示"]) {
    const next = changeConversationRequirement(start, start.revision, feedback, T2);
    assert.deepEqual(next.plan?.acceptance, start.plan?.acceptance);
    assert.ok(next.confirmedConstraints.includes(feedback));
  }
  const next = changeConversationRequirement(start, start.revision, "取消 C1\n替代 M1 新条件", T2);
  assert.deepEqual(next.plan?.commands, ["npm run check"]);
  assert.deepEqual(next.plan?.steps, start.plan?.steps);
  assert.deepEqual(next.plan?.affectedAreas, start.plan?.affectedAreas);
  assert.equal(next.planNote, "unrelated");
});

test("parallel review shard lifecycle updates item states live, aggregates coverage/scopeNotes, and enforces file ownership", () => {
  const built = toBuildReadyForReview();
  const exec1 = "11111111-1111-4111-8111-111111111111";
  const exec2 = "22222222-2222-4222-8222-222222222222";

  const initialized = assertValid(
    initParallelReviewShards(
      built,
      [
        { id: "shard-1", executionId: exec1, itemIds: ["M1"] },
        { id: "shard-2", executionId: exec2, itemIds: ["M2"] },
      ],
      T5,
    ),
    built.revision + 1,
  );
  assert.equal(initialized.reviewShards?.length, 2);
  assert.deepEqual(initialized.plan?.items?.map((item) => item.state), ["ready", "ready"]);

  const started1 = assertValid(
    startReviewShard(
      initialized,
      {
        shardId: "shard-1",
        executionId: exec1,
        agentId: "ag-shard-1",
        dispatch: {
          executionId: exec1,
          agentId: "ag-shard-1",
          slot: "reviewer",
          shardId: "shard-1",
          itemIds: ["M1"],
          requirementRevision: 1,
          reworkRound: 0,
          profileId: "prof-rev",
          role: "评审",
          provider: "claude",
          model: "claude-opus-4",
          modeId: "plan",
          effort: "high",
          observedModel: "claude-opus-4",
          observedEffort: "high",
          reason: "独立复核",
          complexity: "routine",
          quotaPct: 90,
          startedAt: T5,
        },
      },
      T5,
    ),
    initialized.revision + 1,
  );
  assert.deepEqual(started1.plan?.items?.map((item) => item.state), ["reviewing", "ready"]);
  assert.equal(started1.activeAgentId, "ag-shard-1");
  assert.equal(started1.dispatches?.at(-1)?.shardId, "shard-1");

  const started2 = assertValid(
    startReviewShard(started1, { shardId: "shard-2", executionId: exec2, agentId: "ag-shard-2" }, T5),
    started1.revision + 1,
  );
  assert.deepEqual(started2.plan?.items?.map((item) => item.state), ["reviewing", "reviewing"]);
  assert.equal(started2.activeAgentId, "ag-shard-1");

  const startedWithPreview = FactoryRunSchema.parse({
    ...started2,
    preview: {
      status: "ready",
      source: "remote-docker",
      url: "http://run-1.preview.lan",
      note: "Docker Preview ready",
      updatedAt: T5,
    },
  });
  const prompt = buildReviewShardPrompt(startedWithPreview, { id: "shard-1", itemIds: ["M1"] }, ["npm run check"], null, null, {
    observedFiles: ["src/export.ts", "src/export.test.ts"],
    evidenceIndex: "http://127.0.0.1:1234/reports/run-1/evidence.json",
  });
  assert.match(prompt, /本分片（shard-1）专属复核必做项/);
  assert.match(prompt, /其他并行分片负责的必做项/);
  assert.match(prompt, /src\/export\.ts/);
  assert.match(prompt, /evidence\.json/);
  assert.match(prompt, /宿主已记录的隔离预览状态.*status=ready.*URL=http:\/\/run-1\.preview\.lan/);
  assert.match(
    buildSlotPrompt(startedWithPreview, "reviewer", ["npm run check"], null, null),
    /宿主已记录的隔离预览状态.*status=ready.*URL=http:\/\/run-1\.preview\.lan/,
  );
  assert.doesNotMatch(
    buildReviewShardPrompt(started2, { id: "shard-1", itemIds: ["M1"] }, ["npm run check"], null, null),
    /宿主已记录的隔离预览状态/,
  );
  assert.match(buildShardReminderPrompt({ id: "shard-1", itemIds: ["M1"] }), /factory_submit_review/);

  assert.throws(
    () =>
      recordReviewShard(
        started2,
        "shard-1",
        makeReview({
          coverage: {
            outsideScope: [],
            items: [{ id: "M2", passed: true, evidence: "wrong shard item", files: ["src/export.test.ts"] }],
          },
        }),
        T5,
      ),
    /不属于本分片/,
  );

  const afterShard1 = assertValid(
    recordReviewShard(
      started2,
      "shard-1",
      makeReview({
        summary: "M1 序列化转义通过",
        advisories: ["建议补充边界用例"],
        scopeNotes: [
          { kind: "later-stage", detail: "PR 创建后执行远端 CI" },
          { kind: "out-of-scope", detail: "不含流式导入" },
          { kind: "out-of-scope", detail: "不含多语言表头" },
        ],
        coverage: {
          outsideScope: [],
          items: [{ id: "M1", passed: true, evidence: "CSV 转义单测通过", files: ["src/export.ts"] }],
        },
      }),
      T5,
    ),
    started2.revision + 1,
  );
  assert.deepEqual(afterShard1.plan?.items?.map((item) => item.state), ["verified", "reviewing"]);
  assert.equal(afterShard1.activeAgentId, "ag-shard-2");

  const afterShard2 = assertValid(
    recordReviewShard(
      afterShard1,
      "shard-2",
      makeReview({
        summary: "M2 全量单测通过",
        scopeNotes: [
          { kind: "later-stage", detail: "PR 创建后执行远端 CI" },
          { kind: "later-stage", detail: "合并前人工核对变更日志" },
          { kind: "out-of-scope", detail: "超出的第五条说明会被裁剪" },
        ],
        coverage: {
          outsideScope: [],
          items: [{ id: "M2", passed: true, evidence: "12 passed", files: ["src/export.test.ts"] }],
        },
      }),
      T5,
    ),
    afterShard1.revision + 1,
  );
  assert.deepEqual(afterShard2.plan?.items?.map((item) => item.state), ["verified", "verified"]);
  assert.equal(afterShard2.activeAgentId, null);

  const finalized = assertValid(
    finalizeParallelReview(afterShard2, T6, ["src/export.ts", "src/export.test.ts"]),
    afterShard2.revision + 1,
  );
  assert.equal(finalized.phase, "review");
  assert.equal(finalized.status, "ready");
  assert.equal(finalized.activeSlot, null);
  assert.equal(finalized.review?.verdict, "approved");
  assert.equal(finalized.review?.scopeNotes?.length, 4);
  assert.deepEqual(finalized.plan?.items?.map((item) => item.state), ["verified", "verified"]);
  assert.equal(finalized.reviewShards?.length, 2);

  const missingFileRework = assertValid(
    finalizeParallelReview(afterShard2, T6, ["src/export.ts", "src/export.test.ts", "src/unclaimed.ts"]),
    afterShard2.revision + 1,
  );
  assert.equal(missingFileRework.phase, "build");
  assert.equal(missingFileRework.activeSlot, "builder");
  assert.equal(missingFileRework.reworkRound, 1);
  assert.equal(missingFileRework.review?.verdict, "rework");
  assert.ok(missingFileRework.review?.blockers.some((item) => item.includes("src/unclaimed.ts")));
  assert.ok(missingFileRework.review?.coverage?.outsideScope.includes("src/unclaimed.ts"));
});

test("parallel review rework, maxRework cap, pause/resume shard reuse, retry reset, and advisor merge", () => {
  const built = toBuildReadyForReview({ maxRework: 1 });
  const exec1 = "33333333-3333-4333-8333-333333333333";
  const exec2 = "44444444-4444-4444-8444-444444444444";
  const initialized = initParallelReviewShards(
    built,
    [
      { id: "shard-1", executionId: exec1, itemIds: ["M1"] },
      { id: "shard-2", executionId: exec2, itemIds: ["M2"] },
    ],
    T5,
  );
  const running = startReviewShard(
    startReviewShard(initialized, { shardId: "shard-1", executionId: exec1, agentId: "ag-1" }, T5),
    { shardId: "shard-2", executionId: exec2, agentId: "ag-2" },
    T5,
  );
  const shard1Passed = recordReviewShard(
    running,
    "shard-1",
    makeReview({
      summary: "M1 ok",
      coverage: { outsideScope: [], items: [{ id: "M1", passed: true, evidence: "ok", files: ["src/export.ts"] }] },
    }),
    T5,
  );

  const paused = assertValid(pauseRun(shard1Passed, shard1Passed.revision, "暂停核对", T5), shard1Passed.revision + 1);
  assert.equal(paused.reviewShards?.[0]?.status, "approved");
  assert.equal(paused.reviewShards?.[1]?.status, "canceled");
  assert.deepEqual(paused.plan?.items?.map((item) => item.state), ["verified", "ready"]);

  const resumed = assertValid(resumeRun(paused, paused.revision, undefined, T5), paused.revision + 1);
  const exec2b = "55555555-5555-4555-8555-555555555555";
  const reused = assertValid(
    initParallelReviewShards(
      resumed,
      [
        { id: "shard-1", executionId: exec1, itemIds: ["M1"] },
        { id: "shard-2", executionId: exec2b, itemIds: ["M2"] },
      ],
      T5,
      { reuseCompleted: true },
    ),
    resumed.revision + 1,
  );
  assert.equal(reused.reviewShards?.length, 2);
  assert.equal(reused.reviewShards?.[0]?.status, "approved");
  assert.equal(reused.reviewShards?.[1]?.status, "queued");
  assert.equal(reused.reviewShards?.[1]?.executionId, exec2b);

  const running2 = startReviewShard(reused, { shardId: "shard-2", executionId: exec2b, agentId: "ag-2b" }, T5);
  const shard2Rework = assertValid(
    recordReviewShard(
      running2,
      "shard-2",
      makeReview({
        verdict: "rework",
        summary: "边界逻辑缺陷",
        blockers: ["缺少引号转义"],
        failureKind: "reasoning",
        coverage: {
          outsideScope: [],
          items: [{ id: "M2", passed: false, evidence: "单测缺失引号场景", files: ["src/export.test.ts"] }],
        },
      }),
      T5,
    ),
    running2.revision + 1,
  );
  assert.deepEqual(shard2Rework.plan?.items?.map((item) => item.state), ["verified", "failed"]);

  const rework = assertValid(
    finalizeParallelReview(shard2Rework, T6, ["src/export.ts", "src/export.test.ts"]),
    shard2Rework.revision + 1,
  );
  assert.equal(rework.phase, "build");
  assert.equal(rework.activeSlot, "builder");
  assert.equal(rework.reworkRound, 1);
  assert.equal(rework.review?.failureKind, "reasoning");
  assert.deepEqual(rework.review?.blockers, ["[M2] 缺少引号转义"]);
  assert.deepEqual(rework.plan?.items?.map((item) => item.state), ["ready", "pending"]);

  const progressed = assertValid(
    recordItemProgress(rework, { id: "M2", detail: "已补引号转义单测", ready: true }, T6),
    rework.revision + 1,
  );
  assert.equal(progressed.plan?.items?.[1]?.state, "ready");

  const capRun = { ...shard2Rework, reworkRound: 1, maxRework: 1 };
  const hitCap = assertValid(
    finalizeParallelReview(capRun, T6, ["src/export.ts", "src/export.test.ts"]),
    capRun.revision + 1,
  );
  assert.equal(hitCap.phase, "review");
  assert.equal(hitCap.status, "ready");
  assert.deepEqual(hitCap.plan?.items?.map((item) => item.state), ["ready", "failed"]);

  const changedAfterCap = assertValid(
    changeConversationRequirement(hitCap, hitCap.revision, "补充说明", T6),
    hitCap.revision + 1,
  );
  assert.equal(changedAfterCap.reviewShards, undefined);
  assert.deepEqual(changedAfterCap.plan?.items?.map((item) => item.state), ["pending", "pending"]);

  const failedShard = assertValid(failReviewShard(running, "shard-2", "分片超时", T5), running.revision + 1);
  assert.equal(failedShard.reviewShards?.[1]?.status, "failed");
  assert.equal(failedShard.plan?.items?.[1]?.state, "failed");
  const canceled = assertValid(cancelActiveReviewShards(failedShard, "中止", T5), failedShard.revision + 1);
  assert.equal(canceled.reviewShards?.[0]?.status, "canceled");
  assert.equal(canceled.plan?.items?.[0]?.state, "ready");

  const retried = assertValid(
    retryRun(failRun(running, "boom", T5), running.revision + 1, undefined, T6),
    running.revision + 2,
  );
  assert.equal(retried.reviewShards, undefined);
  assert.deepEqual(retried.plan?.items?.map((item) => item.state), ["ready", "ready"]);
});

test("parallel review edge cases: rework shard without coverage preserves passing sibling, failRun/completeDelivery/reconcile cancel shards, detail clamping, and partition completeness", () => {
  const built = toBuildReadyForReview({ maxRework: 1 });
  const exec1 = "66666666-6666-4666-8666-666666666666";
  const exec2 = "77777777-7777-4777-8777-777777777777";

  assert.throws(
    () => initParallelReviewShards(built, [{ id: "shard-1", executionId: exec1, itemIds: ["M1"] }], T5),
    /缺少必做项：M2/,
  );

  const initialized = initParallelReviewShards(
    built,
    [
      { id: "shard-1", executionId: exec1, itemIds: ["M1"] },
      { id: "shard-2", executionId: exec2, itemIds: ["M2"] },
    ],
    T5,
  );
  const running = startReviewShard(
    startReviewShard(initialized, { shardId: "shard-1", executionId: exec1, agentId: "ag-1" }, T5),
    { shardId: "shard-2", executionId: exec2, agentId: "ag-2" },
    T5,
  );

  const longError = "E".repeat(4500);
  const failedShard = assertValid(failReviewShard(running, "shard-1", longError, T5), running.revision + 1);
  assert.equal(failedShard.plan?.items?.[0]?.detail?.length, 4000);

  const failedRun = assertValid(failRun(running, "runner crashed", T5), running.revision + 1);
  assert.deepEqual(failedRun.reviewShards?.map((shard) => shard.status), ["canceled", "canceled"]);
  assert.deepEqual(failedRun.plan?.items?.map((item) => item.state), ["ready", "ready"]);

  const externalDone = assertValid(
    completeDelivery(failedRun, failedRun.revision, makeDelivery(), T6, { allowExternalClosure: true }),
    failedRun.revision + 1,
  );
  assert.equal(externalDone.phase, "done");

  const interrupted = markInterrupted(running, "service restart", T5);
  assert.deepEqual(interrupted.reviewShards?.map((shard) => shard.status), ["running", "running"]);
  const reconciled = assertValid(
    reconcileInterruptedPr(
      interrupted,
      {
        platform: "github",
        prNumber: 99,
        prUrl: "https://github.com/org/repo/pull/99",
        branch: "factory/demo-1234",
        targetBranch: "main",
        baseSha: "a".repeat(40),
        headSha: "b".repeat(40),
        commitCount: 1,
        changedFiles: ["src/export.ts"],
        mergeStateStatus: "CLEAN",
        ciState: "passed",
        ciSummary: "ok",
        reviewDecision: null,
        gaps: [],
      },
      T6,
    ),
    interrupted.revision + 1,
  );
  assert.equal(reconciled.reviewShards, undefined);
  assert.deepEqual(reconciled.plan?.items?.map((item) => item.state), ["ready", "ready"]);

  const shard1BlankBlocker = assertValid(
    recordReviewShard(
      running,
      "shard-1",
      makeReview({
        verdict: "rework",
        summary: "M1 逻辑错误",
        blockers: ["   ", "B".repeat(4500)],
        coverage: undefined,
      }),
      T5,
    ),
    running.revision + 1,
  );
  assert.equal(shard1BlankBlocker.plan?.items?.[0]?.state, "failed");
  assert.equal(shard1BlankBlocker.plan?.items?.[0]?.detail?.length, 4000);

  const shard2Approved = assertValid(
    recordReviewShard(
      shard1BlankBlocker,
      "shard-2",
      makeReview({
        summary: "M2 passed",
        coverage: {
          outsideScope: [],
          items: [{ id: "M2", passed: true, evidence: "M2 tests green", files: ["src/export.test.ts"] }],
        },
      }),
      T5,
    ),
    shard1BlankBlocker.revision + 1,
  );

  const rework = assertValid(
    finalizeParallelReview(shard2Approved, T6, ["src/export.ts", "src/export.test.ts"]),
    shard2Approved.revision + 1,
  );
  assert.equal(rework.phase, "build");
  assert.equal(rework.activeSlot, "builder");
  assert.deepEqual(rework.plan?.items?.map((item) => item.state), ["pending", "ready"]);

  const atCap = { ...shard2Approved, reworkRound: 1, maxRework: 1 };
  const capReady = assertValid(
    finalizeParallelReview(atCap, T6, ["src/export.ts", "src/export.test.ts"]),
    atCap.revision + 1,
  );
  assert.equal(capReady.phase, "review");
  assert.equal(capReady.status, "ready");
  assert.deepEqual(capReady.plan?.items?.map((item) => item.state), ["failed", "ready"]);

  const failedBuilderRun = failRun({ ...rework, plan: { ...rework.plan!, items: [
    { id: "M1", criterion: "c1", state: "failed" },
    { id: "M2", criterion: "c2", state: "ready" },
  ] } }, "build fail", T6);
  const retriedBuilder = assertValid(retryRun(failedBuilderRun, failedBuilderRun.revision, undefined, T6), failedBuilderRun.revision + 1);
  assert.deepEqual(retriedBuilder.plan?.items?.map((item) => item.state), ["pending", "ready"]);
});

test("evidence review attributes only current host paths and preserves repo identity", () => {
  const run = toBuildReadyForReview();
  run.evidenceOnly = true;
  run.build!.changedFiles = ["src/a.ts", "reverted.ts"];
  const coverage = makeCoverage();
  coverage.items[0]!.files = ["./backend/src/a.ts"];
  coverage.items[1]!.files = ["frontend/src/a.ts"];
  const files = ["backend/src/a.ts", "./frontend/src/a.ts"];
  assert.equal(recordReview(run, makeReview({ coverage }), T5, files).status, "ready");
  coverage.items[1]!.files = ["src/a.ts"];
  assert.throws(() => recordReview(run, makeReview({ coverage }), T5, files), /归属/);
});

test("multi-shard permissionWaitingAgentIds focus and clearing across state-machine transitions", () => {
  const built = toBuildReadyForReview();
  const exec1 = "11111111-1111-4111-8111-111111111111";
  const exec2 = "22222222-2222-4222-8222-222222222222";
  const initialized = initParallelReviewShards(
    built,
    [
      { id: "shard-1", executionId: exec1, itemIds: ["M1"] },
      { id: "shard-2", executionId: exec2, itemIds: ["M2"] },
    ],
    T5,
  );
  const s1Started = startReviewShard(initialized, { shardId: "shard-1", executionId: exec1, agentId: "ag-1" }, T5);
  const s1Waiting = assertValid(
    recordPermissionWaiting(s1Started, "reviewer", "ag-1", "等待 shard-1 授权", T5),
    s1Started.revision + 1,
  );
  assert.deepEqual(s1Waiting.permissionWaitingAgentIds, ["ag-1"]);
  assert.equal(s1Waiting.activeAgentId, "ag-1");
  assert.equal(isFactoryPermissionWaiting(s1Waiting), true);

  // Starting sibling shard keeps activeAgentId focused on waiting shard-1
  const s2Started = assertValid(
    startReviewShard(s1Waiting, { shardId: "shard-2", executionId: exec2, agentId: "ag-2" }, T5),
    s1Waiting.revision + 1,
  );
  assert.deepEqual(s2Started.permissionWaitingAgentIds, ["ag-1"]);
  assert.equal(s2Started.activeAgentId, "ag-1");
  assert.equal(isFactoryPermissionWaiting(s2Started), true);

  // Both shards waiting; clearing shard-1 shifts focus to shard-2
  const bothWaiting = assertValid(
    recordPermissionWaiting(s2Started, "reviewer", "ag-2", "等待 shard-2 授权", T5),
    s2Started.revision + 1,
  );
  assert.deepEqual(bothWaiting.permissionWaitingAgentIds, ["ag-1", "ag-2"]);
  assert.equal(bothWaiting.activeAgentId, "ag-1");

  const afterClear1 = assertValid(
    clearPermissionWaiting(bothWaiting, "reviewer", "ag-1", "shard-1 授权结束", T5),
    bothWaiting.revision + 1,
  );
  assert.deepEqual(afterClear1.permissionWaitingAgentIds, ["ag-2"]);
  assert.equal(afterClear1.activeAgentId, "ag-2");
  assert.equal(isFactoryPermissionWaiting(afterClear1), true);

  // Completing shard-1 while shard-2 waits keeps activeAgentId on ag-2 and permission waiting true
  const s1DoneWhileS2Waits = assertValid(
    recordReviewShard(
      afterClear1,
      "shard-1",
      makeReview({
        summary: "M1 ok",
        coverage: { outsideScope: [], items: [{ id: "M1", passed: true, evidence: "ok", files: ["src/export.ts"] }] },
      }),
      T5,
    ),
    afterClear1.revision + 1,
  );
  assert.deepEqual(s1DoneWhileS2Waits.permissionWaitingAgentIds, ["ag-2"]);
  assert.equal(s1DoneWhileS2Waits.activeAgentId, "ag-2");
  assert.equal(isFactoryPermissionWaiting(s1DoneWhileS2Waits), true);

  // Failing shard-2 removes ag-2 from permissionWaitingAgentIds
  const s2Failed = assertValid(failReviewShard(s1DoneWhileS2Waits, "shard-2", "timeout", T5), s1DoneWhileS2Waits.revision + 1);
  assert.equal(s2Failed.permissionWaitingAgentIds, undefined);
  assert.equal(s2Failed.activeAgentId, null);
  assert.equal(isFactoryPermissionWaiting(s2Failed), false);

  // Completing shard-1 while both shards wait removes ag-1 and focuses ag-2
  const s1DoneBothWaiting = assertValid(
    recordReviewShard(
      bothWaiting,
      "shard-1",
      makeReview({
        summary: "M1 ok",
        coverage: { outsideScope: [], items: [{ id: "M1", passed: true, evidence: "ok", files: ["src/export.ts"] }] },
      }),
      T5,
    ),
    bothWaiting.revision + 1,
  );
  assert.deepEqual(s1DoneBothWaiting.permissionWaitingAgentIds, ["ag-2"]);
  assert.equal(s1DoneBothWaiting.activeAgentId, "ag-2");

  // Completing shard-2 clears permissionWaitingAgentIds; finalizeParallelReview clears it as well
  const s2Done = assertValid(
    recordReviewShard(
      s1DoneBothWaiting,
      "shard-2",
      makeReview({
        summary: "M2 ok",
        coverage: { outsideScope: [], items: [{ id: "M2", passed: true, evidence: "ok", files: ["src/export.test.ts"] }] },
      }),
      T5,
    ),
    s1DoneBothWaiting.revision + 1,
  );
  assert.equal(s2Done.permissionWaitingAgentIds, undefined);
  assert.equal(s2Done.activeAgentId, null);

  // Clearing transitions: pauseRun, markInterrupted, discardRun, failRun, cancelActiveReviewShards, resumeRun, retryRun, recordReview, recordBuild, startEvidenceReview, completeDelivery, reconcileInterruptedPr, requeueForCiFailure, invalidateStaleEvidence
  const paused = pauseRun(bothWaiting, bothWaiting.revision, "暂停", T5);
  assert.equal(paused.permissionWaitingAgentIds, undefined);
  assert.equal(markInterrupted(bothWaiting, "restart", T5).permissionWaitingAgentIds, undefined);
  assert.equal(discardRun(bothWaiting, bothWaiting.revision, "drop", T5).permissionWaitingAgentIds, undefined);
  assert.equal(failRun(bothWaiting, "err", T5).permissionWaitingAgentIds, undefined);
  assert.equal(cancelActiveReviewShards(bothWaiting, "cancel", T5).permissionWaitingAgentIds, undefined);
  assert.equal(resumeRun({ ...paused, permissionWaitingAgentIds: ["ag-stale"] }, paused.revision, undefined, T5).permissionWaitingAgentIds, undefined);
  assert.equal(retryRun({ ...paused, permissionWaitingAgentIds: ["ag-stale"] }, paused.revision, undefined, T5).permissionWaitingAgentIds, undefined);
  assert.equal(recordReview({ ...built, permissionWaitingAgentIds: ["ag-rev"] }, makeReview(), T5).permissionWaitingAgentIds, undefined);

  const builderWaiting: FactoryRun = { ...toBuildReadyForReview(), activeSlot: "builder", permissionWaitingAgentIds: ["ag-b"] };
  assert.equal(recordBuild(builderWaiting, makeBuild(), T5).permissionWaitingAgentIds, undefined);

  const finalizedReady = finalizeParallelReview({ ...s2Done, permissionWaitingAgentIds: ["ag-stale"] }, T6, ["src/export.ts", "src/export.test.ts"]);
  assert.equal(finalizedReady.permissionWaitingAgentIds, undefined);
  assert.equal(completeDelivery({ ...finalizedReady, permissionWaitingAgentIds: ["ag-stale"] }, finalizedReady.revision, makeDelivery(), T6).permissionWaitingAgentIds, undefined);

  const unverifiedReady = recordReview(
    { ...built, checkRuns: [], permissionWaitingAgentIds: ["ag-stale"] },
    makeReview({ unverified: ["缺少证据"] }),
    T5,
  );
  assert.equal(
    startEvidenceReview({ ...unverifiedReady, permissionWaitingAgentIds: ["ag-stale"] }, unverifiedReady.revision, T6).permissionWaitingAgentIds,
    undefined,
  );

  const ciRequeued = requeueForCiFailure({ ...finalizedReady, permissionWaitingAgentIds: ["ag-stale"] }, "CI failed", T6);
  assert.equal(ciRequeued.permissionWaitingAgentIds, undefined);

  const reconciled = reconcileInterruptedPr(
    { ...paused, permissionWaitingAgentIds: ["ag-stale"] },
    {
      platform: "github",
      prNumber: 77,
      prUrl: "https://github.com/org/repo/pull/77",
      branch: "factory/demo-1234",
      targetBranch: "main",
      baseSha: "a".repeat(40),
      headSha: "b".repeat(40),
      commitCount: 1,
      changedFiles: ["src/export.ts"],
      mergeStateStatus: "CLEAN",
      ciState: "passed",
      ciSummary: "ok",
      reviewDecision: null,
      gaps: [],
    },
    T6,
  );
  assert.equal(reconciled.permissionWaitingAgentIds, undefined);

  const staleCopy = structuredClone(bothWaiting);
  invalidateStaleEvidence(staleCopy);
  assert.equal(staleCopy.permissionWaitingAgentIds, undefined);
});

test("reviewBaselineFingerprints preserves across pause/interrupt/resume and clears on reset/invalidation transitions", () => {
  const baseline = { "proj-1": "a".repeat(64) };
  const built: FactoryRun = { ...toBuildReadyForReview(), reviewBaselineFingerprints: baseline };
  const exec1 = "11111111-1111-4111-8111-111111111111";
  const exec2 = "22222222-2222-4222-8222-222222222222";
  const initialized = initParallelReviewShards(
    built,
    [
      { id: "shard-1", executionId: exec1, itemIds: ["M1"] },
      { id: "shard-2", executionId: exec2, itemIds: ["M2"] },
    ],
    T5,
  );
  const running = startReviewShard(
    startReviewShard(initialized, { shardId: "shard-1", executionId: exec1, agentId: "ag-1" }, T5),
    { shardId: "shard-2", executionId: exec2, agentId: "ag-2" },
    T5,
  );

  // Preserved across pauseRun, markInterrupted, resumeRun
  const paused = pauseRun(running, running.revision, "暂停", T5);
  assert.deepEqual(paused.reviewBaselineFingerprints, baseline);
  const resumed = resumeRun(paused, paused.revision, undefined, T5);
  assert.deepEqual(resumed.reviewBaselineFingerprints, baseline);
  const interrupted = markInterrupted(running, "service restart", T5);
  assert.deepEqual(interrupted.reviewBaselineFingerprints, baseline);
  const resumedAfterInterrupt = resumeRun(interrupted, interrupted.revision, undefined, T5);
  assert.deepEqual(resumedAfterInterrupt.reviewBaselineFingerprints, baseline);

  // Cleared on retryRun (full reset)
  const retried = retryRun(paused, paused.revision, undefined, T6);
  assert.equal(retried.reviewBaselineFingerprints, undefined);

  // Cleared on finalizeParallelReview
  const s1 = recordReviewShard(
    running,
    "shard-1",
    makeReview({
      summary: "M1 ok",
      coverage: { outsideScope: [], items: [{ id: "M1", passed: true, evidence: "ok", files: ["src/export.ts"] }] },
    }),
    T5,
  );
  const s2 = recordReviewShard(
    s1,
    "shard-2",
    makeReview({
      summary: "M2 ok",
      coverage: { outsideScope: [], items: [{ id: "M2", passed: true, evidence: "ok", files: ["src/export.test.ts"] }] },
    }),
    T5,
  );
  assert.deepEqual(s2.reviewBaselineFingerprints, baseline);
  const finalized = finalizeParallelReview(s2, T6, ["src/export.ts", "src/export.test.ts"]);
  assert.equal(finalized.reviewBaselineFingerprints, undefined);

  // Cleared on invalidateStaleEvidence, recordBuild, startEvidenceReview, reconcileInterruptedPr, requeueForCiFailure
  const staleCopy = structuredClone(running);
  invalidateStaleEvidence(staleCopy);
  assert.equal(staleCopy.reviewBaselineFingerprints, undefined);

  const rebuilt = recordBuild({ ...built, activeSlot: "builder" }, makeBuild(), T5);
  assert.equal(rebuilt.reviewBaselineFingerprints, undefined);

  const unverifiedReady = recordReview({ ...built, checkRuns: [] }, makeReview({ unverified: ["缺少证据"] }), T5);
  assert.equal(
    startEvidenceReview({ ...unverifiedReady, reviewBaselineFingerprints: baseline }, unverifiedReady.revision, T6)
      .reviewBaselineFingerprints,
    undefined,
  );

  const reconciled = reconcileInterruptedPr(
    interrupted,
    {
      platform: "github",
      prNumber: 88,
      prUrl: "https://github.com/org/repo/pull/88",
      branch: "factory/demo-1234",
      targetBranch: "main",
      baseSha: "a".repeat(40),
      headSha: "b".repeat(40),
      commitCount: 1,
      changedFiles: ["src/export.ts"],
      mergeStateStatus: "CLEAN",
      ciState: "passed",
      ciSummary: "ok",
      reviewDecision: null,
      gaps: [],
    },
    T6,
  );
  assert.equal(reconciled.reviewBaselineFingerprints, undefined);

  const ciRequeued = requeueForCiFailure({ ...finalized, reviewBaselineFingerprints: baseline }, "CI failed", T6);
  assert.equal(ciRequeued.reviewBaselineFingerprints, undefined);
});

test("failRun prevents failed + recoveryPending deadlock and retryRun/resumeRun guard interrupted recoveryPending", () => {
  const running = toBuildReadyForReview();
  const normalFailed = assertValid(failRun(running, "boom", T5), running.revision + 1);
  assert.equal(normalFailed.status, "failed");
  assert.equal(normalFailed.recoveryPending, undefined);

  // failRun clears recoveryPending to false so failed + recoveryPending=true cannot occur
  const withPending: FactoryRun = { ...running, recoveryPending: true };
  const failedFromPending = assertValid(failRun(withPending, "routing error", T5), withPending.revision + 1);
  assert.equal(failedFromPending.status, "failed");
  assert.equal(failedFromPending.recoveryPending, false);
  const retriedAfterFail = assertValid(
    retryRun(failedFromPending, failedFromPending.revision, undefined, T6),
    failedFromPending.revision + 1,
  );
  assert.equal(retriedAfterFail.status, "running");

  // interrupted + recoveryPending=true must go through recovery, not blind resumeRun/retryRun
  const interruptedPending: FactoryRun = { ...markInterrupted(running, "restart", T5), recoveryPending: true };
  assert.throws(() => resumeRun(interruptedPending, interruptedPending.revision, undefined, T6), /恢复核对/);
  assert.throws(() => retryRun(interruptedPending, interruptedPending.revision, undefined, T6), /恢复核对/);

  // Legacy broken persisted failed + recoveryPending=true remains retryable and clears recoveryPending
  const legacyDeadlocked: FactoryRun = { ...normalFailed, recoveryPending: true };
  const unlocked = assertValid(
    retryRun(legacyDeadlocked, legacyDeadlocked.revision, undefined, T6),
    legacyDeadlocked.revision + 1,
  );
  assert.equal(unlocked.status, "running");
  assert.equal(unlocked.recoveryPending, false);

  // pauseRun cleanly cancels all in-flight reviewShards even when recoveryPending is true
  const exec1 = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const exec2 = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
  const initialized = initParallelReviewShards(
    { ...running, reviewBaselineFingerprints: { "proj-1": "f".repeat(64) } },
    [
      { id: "shard-1", executionId: exec1, itemIds: ["M1"] },
      { id: "shard-2", executionId: exec2, itemIds: ["M2"] },
    ],
    T5,
  );
  const shardRunning: FactoryRun = {
    ...startReviewShard(initialized, { shardId: "shard-1", executionId: exec1, agentId: "ag-1" }, T5),
    recoveryPending: true,
    permissionWaitingAgentIds: ["ag-1"],
  };
  const pausedDuringRecovery = assertValid(
    pauseRun(shardRunning, shardRunning.revision, "暂停恢复", T6),
    shardRunning.revision + 1,
  );
  assert.equal(pausedDuringRecovery.status, "interrupted");
  assert.deepEqual(pausedDuringRecovery.reviewShards?.map((s) => s.status), ["canceled", "canceled"]);
  assert.deepEqual(pausedDuringRecovery.plan?.items?.map((i) => i.state), ["ready", "ready"]);
  assert.equal(pausedDuringRecovery.permissionWaitingAgentIds, undefined);
  assert.deepEqual(pausedDuringRecovery.reviewBaselineFingerprints, { "proj-1": "f".repeat(64) });
});

test("Go sub-package timeout waiver requires matching worktreeFingerprint even across 50/51-item checkRuns pruning", () => {
  const approvedShard = {
    id: "shard-1",
    executionId: "11111111-1111-4111-8111-111111111111",
    agentId: null,
    workspaceId: null,
    requirementRevision: 1,
    reworkRound: 0,
    itemIds: ["M1"],
    status: "approved" as const,
    received: true,
    verdict: "approved" as const,
    summary: "ok",
    blockers: [],
    advisories: [],
    unverified: [],
    commitSha: null,
    startedAt: null,
    finishedAt: null,
    error: null,
  };
  const currentFingerprints = { "proj-1": "fp-B" };

  const buildAt50 = (
    timeoutFp: string | null,
    pkgAFp: string | null,
    fillerCount = 48,
    extraBeforeTimeout?: FactoryCheckRun,
  ): FactoryRun => {
    let run = toStage3Ready();
    run.checkRuns = [];
    run.reviewShards = [approvedShard];
    for (let i = 0; i < fillerCount; i += 1) {
      run = recordCheckRun(
        run,
        makeCheck({
          id: `filler-${i}`,
          repoId: "proj-1",
          executionId: "turn-1",
          command: `npm run check-${i}`,
          at: T2,
          worktreeFingerprint: "fp-B",
        }),
        undefined,
        T2,
      );
    }
    if (extraBeforeTimeout) {
      run = recordCheckRun(run, extraBeforeTimeout, undefined, T2);
    }
    run = recordCheckRun(
      run,
      makeCheck({
        id: "go-agg-timeout",
        repoId: "proj-1",
        executionId: "turn-1",
        command: "go test -race ./a ./b",
        exitCode: 124,
        passed: 0,
        at: T3,
        worktreeFingerprint: timeoutFp,
      }),
      undefined,
      T3,
    );
    run = recordCheckRun(
      run,
      makeCheck({
        id: "go-pkg-a",
        repoId: "proj-1",
        executionId: "turn-1",
        command: "go test -race ./a",
        exitCode: 0,
        passed: 3,
        at: T4,
        worktreeFingerprint: pkgAFp,
      }),
      undefined,
      T4,
    );
    assert.equal(run.checkRuns.length, 50);
    return run;
  };

  const runCombo = (
    label: string,
    timeoutFp: string | null,
    pkgAFp: string | null,
    pkgBFp: string | null,
    expectPass: boolean,
  ) => {
    const at50 = buildAt50(timeoutFp, pkgAFp);
    assert.match(
      getVerificationBlockReason(applyFingerprintCheckEvidenceGate(at50, currentFingerprints)) ?? "",
      /go test -race \.\/a \.\/b \(exit 124\)/,
      `${label}: at 50 items timeout must block`,
    );
    const at51 = recordCheckRun(
      at50,
      makeCheck({
        id: "go-pkg-b",
        repoId: "proj-1",
        executionId: "turn-1",
        command: "go test -race ./b",
        exitCode: 0,
        passed: 2,
        at: T5,
        worktreeFingerprint: pkgBFp,
      }),
      undefined,
      T5,
    );
    assert.equal(at51.checkRuns.length, 50);
    const gated = applyFingerprintCheckEvidenceGate(at51, currentFingerprints);
    if (expectPass) {
      assert.equal(getVerificationBlockReason(at51), null, `${label}: raw checkRuns should pass`);
      assert.equal(getVerificationBlockReason(gated), null, `${label}: gated checkRuns should pass`);
    } else {
      assert.equal(
        at51.checkRuns.some((item) => item.id === "go-agg-timeout"),
        true,
        `${label}: timeout must be preserved in checkRuns after 51st check`,
      );
      assert.match(getVerificationBlockReason(at51) ?? "", /go test -race \.\/a \.\/b \(exit 124\)/, `${label}: raw blocks`);
      assert.match(getVerificationBlockReason(gated) ?? "", /go test -race \.\/a \.\/b \(exit 124\)/, `${label}: gated blocks`);
    }
  };

  // 1. timeout(fp B) + ./a(fp B) + ./b(null | fp A) -> 50 & 51 both block
  runCombo("timeout(B)+a(B)+b(null)", "fp-B", "fp-B", null, false);
  runCombo("timeout(B)+a(B)+b(A)", "fp-B", "fp-B", "fp-A", false);

  // 2. timeout(fp B) + ./a(fp B) + ./b(fp B) -> 50 & 51 waive & pass
  runCombo("timeout(B)+a(B)+b(B)", "fp-B", "fp-B", "fp-B", true);

  // 3. timeout(null) + ./a(fp B) + ./b(null | fp A) -> symmetric equality prevents waiver, 50 & 51 both block
  runCombo("timeout(null)+a(B)+b(null)", null, "fp-B", null, false);
  runCombo("timeout(null)+a(B)+b(A)", null, "fp-B", "fp-A", false);

  // 4. timeout(null) + ./a(null) + ./b(null) alongside passing npm test(fp B) -> 51 preserves timeout(null) and gate blocks delivery
  const at50AllNull = buildAt50(
    null,
    null,
    47,
    makeCheck({
      id: "npm-test-fp-b",
      repoId: "proj-1",
      executionId: "turn-1",
      command: "npm test",
      exitCode: 0,
      passed: 5,
      at: T2,
      worktreeFingerprint: "fp-B",
    }),
  );
  const at51AllNull = recordCheckRun(
    at50AllNull,
    makeCheck({
      id: "go-pkg-b-null",
      repoId: "proj-1",
      executionId: "turn-1",
      command: "go test -race ./b",
      exitCode: 0,
      passed: 2,
      at: T5,
      worktreeFingerprint: null,
    }),
    undefined,
    T5,
  );
  assert.equal(at51AllNull.checkRuns.length, 50);
  assert.equal(
    at51AllNull.checkRuns.some((item) => item.id === "go-agg-timeout"),
    true,
    "unfingerprinted aggregate timeout must not be evicted as obsolete at 51st check",
  );
  const gatedAllNull = applyFingerprintCheckEvidenceGate(at51AllNull, currentFingerprints);
  assert.equal(gatedAllNull.checkRuns.some((item) => item.id === "go-agg-timeout"), true);
  assert.match(getVerificationBlockReason(gatedAllNull) ?? "", /go test -race \.\/a \.\/b \(exit 124\)/);

  // 5. timeout(null) + same-command retry pass(null) alongside npm test(fp B) -> both 50 & 51 preserve timeout and block
  const buildSameCmdRetry = (fillerCount: number): FactoryRun => {
    let run = toStage3Ready();
    run.checkRuns = [];
    run.reviewShards = [approvedShard];
    for (let i = 0; i < fillerCount; i += 1) {
      run = recordCheckRun(
        run,
        makeCheck({
          id: `retry-filler-${i}`,
          repoId: "proj-1",
          executionId: "turn-1",
          command: `npm run check-${i}`,
          at: T2,
          worktreeFingerprint: "fp-B",
        }),
        undefined,
        T2,
      );
    }
    run = recordCheckRun(
      run,
      makeCheck({
        id: "npm-test-b",
        repoId: "proj-1",
        executionId: "turn-1",
        command: "npm test",
        exitCode: 0,
        passed: 5,
        at: T2,
        worktreeFingerprint: "fp-B",
      }),
      undefined,
      T2,
    );
    run = recordCheckRun(
      run,
      makeCheck({
        id: "go-agg-timeout-null",
        repoId: "proj-1",
        executionId: "turn-1",
        command: "go test -race ./a ./b",
        exitCode: 124,
        passed: 0,
        at: T3,
        worktreeFingerprint: null,
      }),
      undefined,
      T3,
    );
    return recordCheckRun(
      run,
      makeCheck({
        id: "go-agg-retry-pass-null",
        repoId: "proj-1",
        executionId: "turn-1",
        command: "go test -race ./a ./b",
        exitCode: 0,
        passed: 5,
        at: T4,
        worktreeFingerprint: null,
      }),
      undefined,
      T4,
    );
  };
  for (const [label, fillerCount] of [["50 entries", 47], ["51 entries", 48]] as const) {
    const run = buildSameCmdRetry(fillerCount);
    assert.equal(run.checkRuns.length, 50);
    assert.equal(
      run.checkRuns.some((item) => item.id === "go-agg-timeout-null"),
      true,
      `same-command retry (${label}) must preserve unfingerprinted timeout`,
    );
    const gated = applyFingerprintCheckEvidenceGate(run, currentFingerprints);
    assert.equal(gated.checkRuns.some((item) => item.id === "go-agg-timeout-null"), true);
    assert.match(getVerificationBlockReason(gated) ?? "", /go test -race \.\/a \.\/b \(exit 124\)/);
  }

  // 6. timeout(fp A) + ./a(fp A) + ./b(fp A) alongside npm test(fp B) -> both 50 & 51 preserve timeout and block
  const buildStaleFpA = (fillerCount: number): FactoryRun => {
    let run = toStage3Ready();
    run.checkRuns = [];
    run.reviewShards = [approvedShard];
    for (let i = 0; i < fillerCount; i += 1) {
      run = recordCheckRun(
        run,
        makeCheck({
          id: `stale-a-filler-${i}`,
          repoId: "proj-1",
          executionId: "turn-1",
          command: `npm run check-${i}`,
          at: T2,
          worktreeFingerprint: "fp-B",
        }),
        undefined,
        T2,
      );
    }
    run = recordCheckRun(
      run,
      makeCheck({
        id: "npm-test-b-stale-a",
        repoId: "proj-1",
        executionId: "turn-1",
        command: "npm test",
        exitCode: 0,
        passed: 5,
        at: T2,
        worktreeFingerprint: "fp-B",
      }),
      undefined,
      T2,
    );
    run = recordCheckRun(
      run,
      makeCheck({
        id: "go-agg-timeout-a",
        repoId: "proj-1",
        executionId: "turn-1",
        command: "go test -race ./a ./b",
        exitCode: 124,
        passed: 0,
        at: T3,
        worktreeFingerprint: "fp-A",
      }),
      undefined,
      T3,
    );
    run = recordCheckRun(
      run,
      makeCheck({
        id: "go-pkg-a-stale",
        repoId: "proj-1",
        executionId: "turn-1",
        command: "go test -race ./a",
        exitCode: 0,
        passed: 3,
        at: T4,
        worktreeFingerprint: "fp-A",
      }),
      undefined,
      T4,
    );
    return recordCheckRun(
      run,
      makeCheck({
        id: "go-pkg-b-stale",
        repoId: "proj-1",
        executionId: "turn-1",
        command: "go test -race ./b",
        exitCode: 0,
        passed: 2,
        at: T5,
        worktreeFingerprint: "fp-A",
      }),
      undefined,
      T5,
    );
  };
  for (const [label, fillerCount] of [["50 entries", 46], ["51 entries", 47]] as const) {
    const run = buildStaleFpA(fillerCount);
    assert.equal(run.checkRuns.length, 50);
    assert.equal(
      run.checkRuns.some((item) => item.id === "go-agg-timeout-a"),
      true,
      `stale fp-A waived timeout (${label}) must preserve timeout`,
    );
    const gated = applyFingerprintCheckEvidenceGate(run, currentFingerprints);
    assert.equal(gated.checkRuns.some((item) => item.id === "go-agg-timeout-a"), true);
    assert.match(getVerificationBlockReason(gated) ?? "", /go test -race \.\/a \.\/b \(exit 124\)/);
  }

  // 7. 1 Go timeout + 60 unrelated `go test ./p1..p60` passes strictly respects 50-item cap
  let cappedRun = toStage3Ready();
  cappedRun.checkRuns = [];
  cappedRun = recordCheckRun(
    cappedRun,
    makeCheck({
      id: "go-cap-timeout",
      repoId: "proj-1",
      executionId: "turn-1",
      command: "go test -race ./a ./b",
      exitCode: 124,
      passed: 0,
      at: T2,
      worktreeFingerprint: "fp-B",
    }),
    undefined,
    T2,
  );
  for (let i = 1; i <= 60; i += 1) {
    cappedRun = recordCheckRun(
      cappedRun,
      makeCheck({
        id: `go-unrelated-${i}`,
        repoId: "proj-1",
        executionId: "turn-1",
        command: `go test -race ./p${i}`,
        exitCode: 0,
        passed: 1,
        at: T3,
        worktreeFingerprint: "fp-B",
      }),
      undefined,
      T3,
    );
    assert.ok(cappedRun.checkRuns.length <= 50, `checkRuns length must stay <= 50 at step ${i}`);
  }
  assert.equal(cappedRun.checkRuns.length, 50);
  assert.equal(cappedRun.checkRuns.some((item) => item.id === "go-cap-timeout"), true);

  // 8. 48 unrelated `go test ./pN (fp-B)` + timeout(null)+retry pass(null) and timeout(fp-A)+./a(fp-A)+./b(fp-A) + 51st npm test(fp-B) preserve timeout and block
  {
    let run = toStage3Ready();
    run.checkRuns = [];
    run.reviewShards = [approvedShard];
    for (let i = 1; i <= 48; i += 1) {
      run = recordCheckRun(
        run,
        makeCheck({
          id: `go-p-${i}`,
          repoId: "proj-1",
          executionId: "turn-1",
          command: `go test -race ./p${i}`,
          exitCode: 0,
          passed: 1,
          at: T2,
          worktreeFingerprint: "fp-B",
        }),
        undefined,
        T2,
      );
    }
    run = recordCheckRun(
      run,
      makeCheck({
        id: "go-timeout-null-vs-go",
        repoId: "proj-1",
        executionId: "turn-1",
        command: "go test -race ./a ./b",
        exitCode: 124,
        passed: 0,
        at: T3,
        worktreeFingerprint: null,
      }),
      undefined,
      T3,
    );
    run = recordCheckRun(
      run,
      makeCheck({
        id: "go-retry-pass-null-vs-go",
        repoId: "proj-1",
        executionId: "turn-1",
        command: "go test -race ./a ./b",
        exitCode: 0,
        passed: 4,
        at: T4,
        worktreeFingerprint: null,
      }),
      undefined,
      T4,
    );
    assert.equal(run.checkRuns.length, 50);
    const after51 = recordCheckRun(
      run,
      makeCheck({
        id: "npm-test-51-a",
        repoId: "proj-1",
        executionId: "turn-1",
        command: "npm test",
        exitCode: 0,
        passed: 5,
        at: T5,
        worktreeFingerprint: "fp-B",
      }),
      undefined,
      T5,
    );
    assert.equal(after51.checkRuns.length, 50);
    assert.equal(after51.checkRuns.some((item) => item.id === "go-timeout-null-vs-go"), true);
    const gated = applyFingerprintCheckEvidenceGate(after51, currentFingerprints);
    assert.match(getVerificationBlockReason(gated) ?? "", /go test -race \.\/a \.\/b \(exit 124\)/);
  }
  {
    let run = toStage3Ready();
    run.checkRuns = [];
    run.reviewShards = [approvedShard];
    for (let i = 1; i <= 47; i += 1) {
      run = recordCheckRun(
        run,
        makeCheck({
          id: `go-p-stale-${i}`,
          repoId: "proj-1",
          executionId: "turn-1",
          command: `go test -race ./p${i}`,
          exitCode: 0,
          passed: 1,
          at: T2,
          worktreeFingerprint: "fp-B",
        }),
        undefined,
        T2,
      );
    }
    run = recordCheckRun(
      run,
      makeCheck({
        id: "go-timeout-a-vs-go",
        repoId: "proj-1",
        executionId: "turn-1",
        command: "go test -race ./a ./b",
        exitCode: 124,
        passed: 0,
        at: T3,
        worktreeFingerprint: "fp-A",
      }),
      undefined,
      T3,
    );
    run = recordCheckRun(
      run,
      makeCheck({
        id: "go-a-stale-vs-go",
        repoId: "proj-1",
        executionId: "turn-1",
        command: "go test -race ./a",
        exitCode: 0,
        passed: 2,
        at: T4,
        worktreeFingerprint: "fp-A",
      }),
      undefined,
      T4,
    );
    run = recordCheckRun(
      run,
      makeCheck({
        id: "go-b-stale-vs-go",
        repoId: "proj-1",
        executionId: "turn-1",
        command: "go test -race ./b",
        exitCode: 0,
        passed: 2,
        at: T4,
        worktreeFingerprint: "fp-A",
      }),
      undefined,
      T4,
    );
    assert.equal(run.checkRuns.length, 50);
    const after51 = recordCheckRun(
      run,
      makeCheck({
        id: "npm-test-51-b",
        repoId: "proj-1",
        executionId: "turn-1",
        command: "npm test",
        exitCode: 0,
        passed: 5,
        at: T5,
        worktreeFingerprint: "fp-B",
      }),
      undefined,
      T5,
    );
    assert.equal(after51.checkRuns.length, 50);
    assert.equal(after51.checkRuns.some((item) => item.id === "go-timeout-a-vs-go"), true);
    const gated = applyFingerprintCheckEvidenceGate(after51, currentFingerprints);
    assert.match(getVerificationBlockReason(gated) ?? "", /go test -race \.\/a \.\/b \(exit 124\)/);
  }

  // 9. Cross-execution waiver protection: 47 passes + timeout(B)+./a(B)+./b(B) (exec-1) + 51st ./a(B) (exec-2) preserves exec-1 waiver evidence and stays waived
  {
    let run = toStage3Ready();
    run.checkRuns = [];
    run.reviewShards = [approvedShard];
    for (let i = 1; i <= 47; i += 1) {
      run = recordCheckRun(
        run,
        makeCheck({
          id: `cross-exec-filler-${i}`,
          repoId: "proj-1",
          executionId: "exec-1",
          command: `npm run check-${i}`,
          exitCode: 0,
          passed: 1,
          at: T2,
          worktreeFingerprint: "fp-B",
        }),
        undefined,
        T2,
      );
    }
    run = recordCheckRun(
      run,
      makeCheck({
        id: "go-cross-timeout",
        repoId: "proj-1",
        executionId: "exec-1",
        command: "go test -race ./a ./b",
        exitCode: 124,
        passed: 0,
        at: T3,
        worktreeFingerprint: "fp-B",
      }),
      undefined,
      T3,
    );
    run = recordCheckRun(
      run,
      makeCheck({
        id: "go-cross-a-exec1",
        repoId: "proj-1",
        executionId: "exec-1",
        command: "go test -race ./a",
        exitCode: 0,
        passed: 3,
        at: T4,
        worktreeFingerprint: "fp-B",
      }),
      undefined,
      T4,
    );
    run = recordCheckRun(
      run,
      makeCheck({
        id: "go-cross-b-exec1",
        repoId: "proj-1",
        executionId: "exec-1",
        command: "go test -race ./b",
        exitCode: 0,
        passed: 2,
        at: T4,
        worktreeFingerprint: "fp-B",
      }),
      undefined,
      T4,
    );
    assert.equal(run.checkRuns.length, 50);
    const after51 = recordCheckRun(
      run,
      makeCheck({
        id: "go-cross-a-exec2",
        repoId: "proj-1",
        executionId: "exec-2",
        command: "go test -race ./a",
        exitCode: 0,
        passed: 3,
        at: T5,
        worktreeFingerprint: "fp-B",
      }),
      undefined,
      T5,
    );
    assert.equal(after51.checkRuns.length, 50);
    assert.equal(after51.checkRuns.some((item) => item.id === "go-cross-a-exec1"), true);
    assert.equal(getVerificationBlockReason(after51), null);
    const gated = applyFingerprintCheckEvidenceGate(after51, currentFingerprints);
    assert.equal(getVerificationBlockReason(gated), null);
  }
});

for (const source of ["requirement", "steps", "taskKind"]) {
  test(`engineering guidance retains ${source} through incremental changes until goal replacement`, async t => {
    await skillHome(t, ["design-principles"]);
    const requirement = source === "requirement" ? "跨模块迁移" : "修改订单模块";
    const plan = makePlan({
      summary: "修改订单模块", steps: [source === "steps" ? "统一并发状态" : "修改订单"],
      taskKind: source === "taskKind" ? "architecture" : undefined,
    });
    const selected = async (run: FactoryRun, planner = false) => {
      const decision = planner ? { slot: "planner", role: "架构" } as const : { slot: "builder", role: "主程" } as const;
      return deliveredSkills(await dispatchGuidance(FactoryRunSchema.parse(run), decision)).includes("design-principles");
    };
    const prepared = recordPlan(makeRun({ requirement }), plan, T1);
    const revised = revisePlan(prepared, prepared.revision, "补充单元测试", T2);
    let run = makeRun({ requirement, approvedPlan: plan });
    const results = [await selected(run)];
    for (const change of ["补充单元测试", "替代 目标 修改订单按钮错字", "补充文档", "替代：目标：处理并发写入"]) {
      const ready = recordReview(recordBuild(recordCheckRun(run, makeCheck(), undefined, T3), makeBuild(), T4), makeReview(), T5);
      run = requestChangesFromReview(ready, ready.revision, change, [], T6);
      results.push(await selected(run));
    }
    assert.deepEqual(results, [true, true, false, false, true]);
    assert.equal(await selected(revised, true), true);
  });
}
