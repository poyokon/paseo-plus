import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { registerLocalTs } from "../../test-support/local-ts.mjs";
import { describe, test } from "node:test";
import type {
  FactoryCheckRun,
  FactoryEvent,
  FactoryReviewReport,
  FactoryRun,
} from "../../shared/factory";
import type { ConversationNotificationEvent } from "./conversation-notifications";

const loader = registerLocalTs();

const { conversationEvent } = await import("./conversation-events");
const { getVerificationBlockReason } = await import("./conversation-policy");
const { checkEvidenceCases } = await import("../../test-support/factory-check-evidence");
loader.deregister();

const T1 = "2026-12-17T10:00:00.000Z";
const T2 = "2026-12-17T10:05:00.000Z";
const T3 = "2026-12-17T10:10:00.000Z";
const T4 = "2026-12-17T10:15:00.000Z";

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
    logUrl: null,
    at: T2,
    source: "local-host",
    repoId: null,
    repoName: null,
    ...overrides,
  };
}

function makeReview(overrides: Partial<FactoryReviewReport> = {}): FactoryReviewReport {
  return {
    verdict: "approved",
    summary: "独立复核通过",
    blockers: [],
    advisories: [],
    unverified: [],
    commitSha: "abc1234",
    at: T2,
    ...overrides,
  };
}

function makeEvent(
  kind: string,
  overrides: Partial<FactoryEvent> = {},
): FactoryEvent {
  return {
    id: `ev-${kind}`,
    at: T2,
    phase: "review",
    slot: "host",
    kind,
    detail: kind,
    ...overrides,
  };
}

function makeRun(overrides: Partial<FactoryRun> = {}): FactoryRun {
  return {
    id: "run-1",
    revision: 1,
    projectId: "proj-1",
    projectName: "paseo-plus",
    projectGroupId: null,
    projectGroupName: null,
    workspaceId: "ws-1",
    workspaceName: "factory-wt",
    cwd: "/tmp/factory-wt",
    repos: [],
    investigationWorkspaces: [],
    executionKind: "git-code",
    worktreeIsolated: true,
    autopilot: false,
    autoMergePr: true,
    stopAt: "preview",
    previewEnvId: null,
    previewEnvName: null,
    stagingEnvId: null,
    stagingEnvName: null,
    prUrl: null,
    prNumber: null,
    prPlatform: null,
    branch: "factory/demo",
    baseSha: "1111111",
    title: "会话闭环测试",
    requirement: "实现主管会话通知事件分类",
    requirementRevision: 1,
    phase: "prepare",
    status: "running",
    plan: null,
    planAnswers: {},
    planNote: null,
    confirmedConstraints: [],
    build: null,
    diffStats: null,
    checkRuns: [],
    preview: null,
    stagingDeployment: null,
    review: null,
    reworkRound: 0,
    maxRework: 2,
    activeSlot: "planner",
    activeAgentId: null,
    leadAgentId: null,
    originBotId: null,
    originAgentId: "agent-origin-1",
    originWorkspaceId: "ws-origin-1",
    conversationLaunchKey: null,
    lastError: null,
    delivery: null,
    events: [makeEvent("run_created", { phase: "prepare", slot: "user", at: T1 })],
    createdAt: T1,
    updatedAt: T1,
    completedAt: null,
    archivedAt: null,
    slotAgentIds: {},
    ...overrides,
  };
}

function withAppendedEvent(
  base: FactoryRun,
  event: FactoryEvent,
  overrides: Partial<FactoryRun> = {},
): FactoryRun {
  return {
    ...base,
    revision: base.revision + 1,
    updatedAt: event.at,
    ...overrides,
    events: [...base.events, event],
  };
}

describe("originAgentId gating and baseline behavior", () => {
  test("returns null whenever next has no non-empty originAgentId", () => {
    const prev = makeRun({ originAgentId: null, phase: "build", status: "running" });
    const keyStates: FactoryRun[] = [
      makeRun({ originAgentId: null, phase: "prepare", status: "needs_input" }),
      makeRun({ originAgentId: "", phase: "build", status: "failed", lastError: "boom" }),
      makeRun({
        originAgentId: "   ",
        phase: "review",
        status: "ready",
        checkRuns: [makeCheck("c1")],
        review: makeReview(),
      }),
      makeRun({ originAgentId: null, phase: "done", status: "done" }),
    ];

    for (const next of keyStates) {
      assert.equal(conversationEvent(undefined, next), null);
      assert.equal(conversationEvent(prev, next), null);
    }
  });

  test("returns null for normal running transitions and initial creation", () => {
    const created = makeRun({ phase: "prepare", status: "running" });
    const building = makeRun({ phase: "build", status: "running", activeSlot: "builder", revision: 2 });
    const reviewing = makeRun({ phase: "build", status: "running", activeSlot: "reviewer", revision: 3 });
    const waitingPerm = withAppendedEvent(
      building,
      makeEvent("permission_waiting", { phase: "build", slot: "builder" }),
    );

    assert.equal(conversationEvent(undefined, created), null);
    assert.equal(conversationEvent(created, building), null);
    assert.equal(conversationEvent(building, reviewing), null);
    assert.equal(conversationEvent(building, waitingPerm), null);
  });

  test("handles mismatched run id or newly bound originAgentId without suppressing next event", () => {
    const otherRun = makeRun({
      id: "run-other",
      phase: "prepare",
      status: "needs_input",
    });
    const next = makeRun({
      id: "run-1",
      phase: "prepare",
      status: "needs_input",
    });
    assert.equal(conversationEvent(otherRun, next), "needs_decision");

    const prevWithoutOrigin = makeRun({
      id: "run-1",
      originAgentId: null,
      phase: "prepare",
      status: "needs_input",
    });
    assert.equal(conversationEvent(prevWithoutOrigin, next), "needs_decision");
  });
});

describe("needs_decision, blocked, completed, and canceled transitions", () => {
  test("emits needs_decision on plan confirmation transition and deduplicates repeated snapshots", () => {
    const running = makeRun({ phase: "prepare", status: "running" });
    const needsInput = makeRun({
      revision: 2,
      phase: "prepare",
      status: "needs_input",
      activeSlot: null,
    });
    const sameNeedsInput = makeRun({
      revision: 3,
      phase: "prepare",
      status: "needs_input",
      activeSlot: null,
      updatedAt: T2,
    });
    const revising = makeRun({
      revision: 4,
      phase: "prepare",
      status: "running",
      activeSlot: "planner",
    });
    const revisedNeedsInput = makeRun({
      revision: 5,
      phase: "prepare",
      status: "needs_input",
      activeSlot: null,
    });

    assert.equal(conversationEvent(running, needsInput), "needs_decision");
    assert.equal(conversationEvent(needsInput, sameNeedsInput), null);
    assert.equal(conversationEvent(sameNeedsInput, revising), null);
    assert.equal(conversationEvent(revising, revisedNeedsInput), "needs_decision");
  });

  test("emits blocked on failure and host interruption, ignores intentional user pause, and re-emits after retry", () => {
    const running = makeRun({ phase: "build", status: "running", activeSlot: "builder" });
    const failed = withAppendedEvent(
      running,
      makeEvent("run_failed", { phase: "build", slot: "host", detail: "slot crashed" }),
      { status: "failed", lastError: "slot crashed" },
    );
    const failedAgain = { ...failed, revision: failed.revision + 1 };
    const retried = withAppendedEvent(
      failed,
      makeEvent("run_retried", { phase: "build", slot: "user" }),
      { status: "running", lastError: null },
    );
    const hostInterrupted = withAppendedEvent(
      retried,
      makeEvent("run_interrupted", { phase: "build", slot: "host" }),
      { status: "interrupted", lastError: "服务重启中断" },
    );
    const userPaused = withAppendedEvent(
      running,
      makeEvent("run_paused", { phase: "build", slot: "user" }),
      { status: "interrupted", lastError: null },
    );
    const syntheticInterrupted = makeRun({
      revision: 2,
      phase: "build",
      status: "interrupted",
      events: [],
      lastError: null,
    });

    assert.equal(conversationEvent(running, failed), "blocked");
    assert.equal(conversationEvent(failed, failedAgain), null);
    assert.equal(conversationEvent(failed, retried), null);
    assert.equal(conversationEvent(retried, hostInterrupted), "blocked");
    assert.equal(conversationEvent(running, userPaused), null);
    const checked = withAppendedEvent(userPaused, makeEvent("check_run", { phase: "build", slot: "host" }));
    assert.equal(conversationEvent(running, checked), null);
    const restarted = withAppendedEvent(checked, makeEvent("run_interrupted", { phase: "build", slot: "host" }));
    assert.equal(conversationEvent(checked, restarted), "blocked");
    assert.equal(conversationEvent(running, syntheticInterrupted), "blocked");
    const inspecting = { ...hostInterrupted, recoveryPending: true };
    assert.equal(conversationEvent(running, inspecting), null);
    assert.equal(conversationEvent(undefined, inspecting), null);
    assert.equal(conversationEvent(inspecting, running), null);
    const held = withAppendedEvent(inspecting, makeEvent("execution_recovery_held"), { lastError: "dirty" });
    assert.equal(conversationEvent(inspecting, held), "blocked");
    assert.equal(conversationEvent(held, { ...held, revision: held.revision + 1 }), null);
  });

  test("emits completed once on done transition and returns null for canceled", () => {
    const ready = makeRun({
      phase: "review",
      status: "ready",
      checkRuns: [makeCheck("c1")],
      review: makeReview(),
    });
    const done = withAppendedEvent(
      ready,
      makeEvent("delivery_completed", { phase: "done", slot: "user" }),
      { phase: "done", status: "done", completedAt: T3 },
    );
    const archived = { ...done, revision: done.revision + 1, archivedAt: T4 };
    const canceled = withAppendedEvent(
      ready,
      makeEvent("run_discarded", { phase: "canceled", slot: "user" }),
      { phase: "canceled", status: "canceled", completedAt: T3 },
    );
    const conflictingCanceled = makeRun({
      phase: "canceled",
      status: "done",
    });

    assert.equal(conversationEvent(ready, done), "completed");
    assert.equal(conversationEvent(done, archived), null);
    assert.equal(conversationEvent(ready, canceled), null);
    assert.equal(conversationEvent(undefined, canceled), null);
    assert.equal(conversationEvent(ready, conflictingCanceled), null);
  });
});

describe("ready_for_acceptance deduplication and verification honesty", () => {
  test("emits ready_for_acceptance once on stopAt=preview with passing checks and deduplicates preview/check/staging updates", () => {
    const building = makeRun({ phase: "build", status: "running", activeSlot: "reviewer" });
    const ready = withAppendedEvent(
      building,
      makeEvent("review_ready", { phase: "review", slot: "reviewer" }),
      {
        phase: "review",
        status: "ready",
        activeSlot: null,
        checkRuns: [makeCheck("c1")],
        review: makeReview(),
      },
    );
    const previewReady = withAppendedEvent(
      ready,
      makeEvent("preview_updated", { phase: "review", slot: "host", at: T3 }),
      {
        preview: {
          status: "ready",
          source: "local-host",
          url: "http://127.0.0.1:4173",
          note: null,
          updatedAt: T3,
        },
      },
    );
    const extraCheck = withAppendedEvent(
      previewReady,
      makeEvent("check_run", { phase: "review", slot: "host", at: T4 }),
      {
        checkRuns: [makeCheck("c1"), makeCheck("c2", { command: "npm run typecheck", at: T4 })],
      },
    );
    const stagingUpdated = withAppendedEvent(
      extraCheck,
      makeEvent("staging_deployed", { phase: "review", slot: "host", at: T4 }),
    );

    assert.equal(conversationEvent(undefined, ready), "ready_for_acceptance");
    assert.equal(conversationEvent(building, ready), "ready_for_acceptance");
    assert.equal(conversationEvent(ready, previewReady), null);
    assert.equal(conversationEvent(previewReady, extraCheck), null);
    assert.equal(conversationEvent(extraCheck, stagingUpdated), null);
  });

  test("does not falsely report ready_for_acceptance when checks are missing, unverified, or review is absent", () => {
    const building = makeRun({ phase: "build", status: "running", activeSlot: "reviewer" });

    const missingChecks = withAppendedEvent(
      building,
      makeEvent("review_ready", { phase: "review", slot: "reviewer" }),
      {
        phase: "review",
        status: "ready",
        checkRuns: [],
        review: makeReview({ unverified: ["尚未执行自动验证命令"] }),
      },
    );
    assert.equal(conversationEvent(building, missingChecks), "needs_decision");

    const previewAfterMissing = withAppendedEvent(
      missingChecks,
      makeEvent("preview_updated", { phase: "review", slot: "host", at: T3 }),
    );
    assert.equal(conversationEvent(missingChecks, previewAfterMissing), null);

    const supplementedCheck = withAppendedEvent(
      previewAfterMissing,
      makeEvent("check_run", { phase: "review", slot: "host", at: T4 }),
      {
        checkRuns: [makeCheck("c-after", { at: T4 })],
      },
    );
    assert.equal(conversationEvent(previewAfterMissing, supplementedCheck), "ready_for_acceptance");

    const missingChecksWithoutNote = makeRun({
      phase: "review",
      status: "ready",
      checkRuns: [],
      review: makeReview({ unverified: [] }),
    });
    assert.equal(conversationEvent(building, missingChecksWithoutNote), "needs_decision");

    const customUnverified = makeRun({
      phase: "review",
      status: "ready",
      checkRuns: [makeCheck("c1")],
      review: makeReview({ unverified: ["需实机核对深色主题"] }),
    });
    assert.equal(conversationEvent(building, customUnverified), "needs_decision");

    const missingReview = makeRun({
      phase: "review",
      status: "ready",
      checkRuns: [makeCheck("c1")],
      review: null,
    });
    assert.equal(conversationEvent(building, missingReview), "needs_decision");

    const opsMissingChecks = makeRun({
      executionKind: "ops-local",
      stopAt: "merge",
      autopilot: true,
      phase: "review",
      status: "ready",
      checkRuns: [],
      review: makeReview({ unverified: ["尚未执行自动验证命令"] }),
    });
    assert.equal(conversationEvent(building, opsMissingChecks), "needs_decision");

    assert.equal(conversationEvent(building, { ...opsMissingChecks, review: makeReview() }), "ready_for_acceptance");
    assert.equal(conversationEvent(building, { ...opsMissingChecks, review: makeReview({ unverified: ["未核对标题"] }) }), "needs_decision");

    const opsVerified = makeRun({
      executionKind: "ops-local",
      stopAt: "merge",
      autopilot: true,
      phase: "review",
      status: "ready",
      checkRuns: [makeCheck("c-ops", { command: "dig example.com" })],
      review: makeReview(),
    });
    assert.equal(conversationEvent(building, opsVerified), "ready_for_acceptance");
  });

  test("classifies review blockers, failed latest checks, and zero-exit failed test counts as blocked", () => {
    const building = makeRun({ phase: "build", status: "running", activeSlot: "reviewer" });

    const capReached = withAppendedEvent(
      building,
      makeEvent("review_cap_reached", { phase: "review", slot: "reviewer" }),
      {
        phase: "review",
        status: "ready",
        reworkRound: 2,
        maxRework: 2,
        checkRuns: [makeCheck("c1")],
        review: makeReview({ verdict: "rework", blockers: ["P0: 权限边界未校验"] }),
      },
    );
    assert.equal(conversationEvent(building, capReached), "blocked");

    const failedCheck = makeRun({
      phase: "review",
      status: "ready",
      checkRuns: [
        makeCheck("c-old-pass", { command: "npm test", exitCode: 0, at: T1 }),
        makeCheck("c-new-fail", { command: "npm test", exitCode: 1, failed: 2, at: T2 }),
      ],
      review: makeReview(),
    });
    assert.equal(conversationEvent(building, failedCheck), "blocked");

    const zeroExitFailedCount = makeRun({
      phase: "review",
      status: "ready",
      checkRuns: [makeCheck("c-zero-fail", { command: "npm test", exitCode: 0, failed: 1, at: T2 })],
      review: makeReview(),
    });
    assert.equal(conversationEvent(building, zeroExitFailedCount), "blocked");

    const multiRepoPartialFail = makeRun({
      phase: "review",
      status: "ready",
      checkRuns: [
        makeCheck("c-a", { repoId: "repo-a", command: "npm test", exitCode: 1, failed: 1, at: T1 }),
        makeCheck("c-b", { repoId: "repo-b", command: "npm test", exitCode: 0, failed: 0, at: T2 }),
      ],
      review: makeReview(),
    });
    assert.equal(conversationEvent(building, multiRepoPartialFail), "blocked");

    const recovered = withAppendedEvent(
      failedCheck,
      makeEvent("check_run", { phase: "review", slot: "host", at: T3 }),
      {
        checkRuns: [
          ...failedCheck.checkRuns,
          makeCheck("c-recovered", { command: "npm test", exitCode: 0, failed: 0, at: T3 }),
        ],
      },
    );
    assert.equal(conversationEvent(failedCheck, recovered), "ready_for_acceptance");

    const regressed = withAppendedEvent(
      recovered,
      makeEvent("check_run", { phase: "review", slot: "host", at: T4 }),
      {
        checkRuns: [
          ...recovered.checkRuns,
          makeCheck("c-regressed", { command: "npm run typecheck", exitCode: 1, failed: 1, at: T4 }),
        ],
      },
    );
    assert.equal(conversationEvent(recovered, regressed), "blocked");
  });

  test("stopAt=preview with autopilot=true stops at preview rather than suppressing ready_for_acceptance", () => {
    const building = makeRun({
      autopilot: true,
      stopAt: "preview",
      phase: "build",
      status: "running",
    });
    const ready = withAppendedEvent(
      building,
      makeEvent("review_ready", { phase: "review", slot: "reviewer" }),
      {
        phase: "review",
        status: "ready",
        checkRuns: [makeCheck("c1")],
        review: makeReview(),
      },
    );
    assert.equal(conversationEvent(undefined, ready), "ready_for_acceptance");
    assert.equal(conversationEvent(building, ready), "ready_for_acceptance");
  });
});

describe("auto-delivery PR/merge suppression and CI timeout/error/awaiting-merge transitions", () => {
  test("suppresses premature ready_for_acceptance during stopAt=merge full pipeline and only emits completed", () => {
    const states: FactoryRun[] = [];
    const building = makeRun({
      autopilot: true,
      autoMergePr: true,
      stopAt: "merge",
      phase: "build",
      status: "running",
      activeSlot: "reviewer",
      checkRuns: [makeCheck("c1")],
    });
    states.push(building);

    const reviewReady = withAppendedEvent(
      building,
      makeEvent("review_ready", { phase: "review", slot: "reviewer", at: T2 }),
      { phase: "review", status: "ready", activeSlot: null, review: makeReview() },
    );
    const previewUpdated = withAppendedEvent(
      reviewReady,
      makeEvent("preview_updated", { phase: "review", slot: "host", at: T2 }),
    );
    const prOpening = withAppendedEvent(
      previewUpdated,
      makeEvent("pr_opening", { phase: "review", slot: "host", at: T2 }),
    );
    const prOpened = withAppendedEvent(
      prOpening,
      makeEvent("pr_opened", { phase: "review", slot: "host", at: T2 }),
      { prUrl: "https://github.com/org/repo/pull/42", prNumber: 42, prPlatform: "github" },
    );
    const ciWaiting = withAppendedEvent(
      prOpened,
      makeEvent("ci_waiting", { phase: "review", slot: "host", at: T2 }),
    );
    const ciPassed = withAppendedEvent(
      ciWaiting,
      makeEvent("ci_passed", { phase: "review", slot: "host", at: T3 }),
    );
    const prMerging = withAppendedEvent(
      ciPassed,
      makeEvent("pr_merging", { phase: "review", slot: "host", at: T3 }),
    );
    const done = withAppendedEvent(
      prMerging,
      makeEvent("delivery_completed", { phase: "done", slot: "user", at: T4 }),
      { phase: "done", status: "done", completedAt: T4 },
    );

    assert.equal(conversationEvent(undefined, reviewReady), null);

    const sequence = [reviewReady, previewUpdated, prOpening, prOpened, ciWaiting, ciPassed, prMerging, done];
    const emitted: (ConversationNotificationEvent | null)[] = [];
    let prev = building;
    for (const next of sequence) {
      emitted.push(conversationEvent(prev, next));
      prev = next;
    }

    assert.deepEqual(emitted, [null, null, null, null, null, null, null, "completed"]);
  });

  test("handles CI timeout, CI failure at cap, CI error, and autopilot_paused as blocked without duplicates", () => {
    const ciWaiting = makeRun({
      autopilot: true,
      autoMergePr: true,
      stopAt: "merge",
      phase: "review",
      status: "ready",
      checkRuns: [makeCheck("c1")],
      review: makeReview(),
      prUrl: "https://github.com/org/repo/pull/9",
      events: [
        makeEvent("review_ready", { phase: "review", slot: "reviewer", at: T1 }),
        makeEvent("pr_opening", { phase: "review", slot: "host", at: T1 }),
        makeEvent("pr_opened", { phase: "review", slot: "host", at: T1 }),
        makeEvent("ci_waiting", { phase: "review", slot: "host", at: T2 }),
      ],
    });

    for (const kind of ["ci_timeout", "ci_failed", "ci_error", "autopilot_paused", "pr_failed", "merge_failed"]) {
      const blocked = withAppendedEvent(ciWaiting, makeEvent(kind, { phase: "review", slot: "host", at: T3 }));
      assert.equal(conversationEvent(ciWaiting, blocked), "blocked", `expected blocked for ${kind}`);

      const trailingPreview = withAppendedEvent(
        blocked,
        makeEvent("preview_updated", { phase: "review", slot: "host", at: T4 }),
      );
      assert.equal(conversationEvent(blocked, trailingPreview), null, `expected dedup after ${kind}`);
    }
  });

  test("emits ready_for_acceptance when stopAt=pr or auto-merge disabled stops awaiting merge, and respects missing checks", () => {
    const basePrWaiting = makeRun({
      autopilot: false,
      autoMergePr: true,
      stopAt: "pr",
      phase: "review",
      status: "ready",
      checkRuns: [makeCheck("c1")],
      review: makeReview(),
      prUrl: "https://github.com/org/repo/pull/10",
      events: [
        makeEvent("review_ready", { phase: "review", slot: "reviewer", at: T1 }),
        makeEvent("pr_opening", { phase: "review", slot: "host", at: T1 }),
        makeEvent("pr_opened", { phase: "review", slot: "host", at: T1 }),
        makeEvent("ci_waiting", { phase: "review", slot: "host", at: T2 }),
      ],
    });

    const prReady = withAppendedEvent(
      basePrWaiting,
      makeEvent("pr_ready", { phase: "review", slot: "host", at: T3 }),
    );
    assert.equal(conversationEvent(basePrWaiting, prReady), "ready_for_acceptance");

    const previewAfterPrReady = withAppendedEvent(
      prReady,
      makeEvent("preview_updated", { phase: "review", slot: "host", at: T4 }),
    );
    assert.equal(conversationEvent(prReady, previewAfterPrReady), null);

    const ciPassedOnStopPr = withAppendedEvent(
      basePrWaiting,
      makeEvent("ci_passed", { phase: "review", slot: "host", at: T3 }),
    );
    assert.equal(conversationEvent(basePrWaiting, ciPassedOnStopPr), "ready_for_acceptance");

    const mergeSettingsOff = withAppendedEvent(
      { ...basePrWaiting, stopAt: "merge", autopilot: true, autoMergePr: true },
      makeEvent("pr_ready", { phase: "review", slot: "host", at: T3 }),
    );
    assert.equal(
      conversationEvent({ ...basePrWaiting, stopAt: "merge", autopilot: true, autoMergePr: true }, mergeSettingsOff),
      "ready_for_acceptance",
    );

    const mergeOptOutCiPassed = withAppendedEvent(
      { ...basePrWaiting, stopAt: "merge", autopilot: true, autoMergePr: false },
      makeEvent("ci_passed", { phase: "review", slot: "host", at: T3 }),
    );
    assert.equal(
      conversationEvent({ ...basePrWaiting, stopAt: "merge", autopilot: true, autoMergePr: false }, mergeOptOutCiPassed),
      "ready_for_acceptance",
    );

    const prReadyMissingChecks = withAppendedEvent(
      {
        ...basePrWaiting,
        checkRuns: [],
        review: makeReview({ unverified: ["尚未执行自动验证命令"] }),
      },
      makeEvent("pr_ready", { phase: "review", slot: "host", at: T3 }),
    );
    assert.equal(
      conversationEvent(
        {
          ...basePrWaiting,
          checkRuns: [],
          review: makeReview({ unverified: ["尚未执行自动验证命令"] }),
        },
        prReadyMissingChecks,
      ),
      "needs_decision",
    );
  });

  test("classifies remote_head_drifted as needs_decision and recovers awaiting_merge on reconciliation or newer pr_ready", () => {
    const prReady = makeRun({
      revision: 4,
      stopAt: "pr",
      autopilot: true,
      phase: "review",
      status: "ready",
      checkRuns: [makeCheck("c1")],
      review: makeReview(),
      prUrl: "https://github.com/org/repo/pull/99",
      events: [
        makeEvent("review_ready", { phase: "review", slot: "reviewer", at: T1 }),
        makeEvent("pr_ready", { phase: "review", slot: "host", at: T2 }),
      ],
    });
    assert.equal(conversationEvent(undefined, prReady), "ready_for_acceptance");

    const drifted = withAppendedEvent(
      prReady,
      makeEvent("remote_head_drifted", { phase: "review", slot: "host", at: T3, detail: "drift" }),
    );
    assert.equal(conversationEvent(prReady, drifted), "needs_decision");
    assert.equal(conversationEvent(drifted, { ...drifted, revision: drifted.revision + 1 }), null);

    const reconciled = withAppendedEvent(
      drifted,
      makeEvent("remote_delivery_reconciled", { phase: "review", slot: "host", at: T4 }),
    );
    assert.equal(conversationEvent(drifted, reconciled), "ready_for_acceptance");

    const driftedAgain = withAppendedEvent(
      reconciled,
      makeEvent("remote_head_drifted", { phase: "review", slot: "host", at: T4, detail: "drift-2" }),
    );
    assert.equal(conversationEvent(reconciled, driftedAgain), "needs_decision");

    const refreshedPrReady = withAppendedEvent(
      driftedAgain,
      makeEvent("pr_ready", { phase: "review", slot: "host", at: T4 }),
    );
    assert.equal(conversationEvent(driftedAgain, refreshedPrReady), "ready_for_acceptance");

    const driftedThird = withAppendedEvent(
      refreshedPrReady,
      makeEvent("remote_head_drifted", { phase: "review", slot: "host", at: T4, detail: "drift-3" }),
    );
    const synced = withAppendedEvent(
      driftedThird,
      makeEvent("remote_head_synced", { phase: "review", slot: "user", at: T4 }),
    );
    assert.equal(conversationEvent(driftedThird, synced), "ready_for_acceptance");
  });

  test("treats a conversation with missing stopAt as preview and fails closed on invalid stopAt", () => {
    const legacyBuilding = makeRun({
      stopAt: null,
      autopilot: true,
      autoMergePr: true,
      phase: "build",
      status: "running",
    });
    const legacyReviewReady = withAppendedEvent(
      legacyBuilding,
      makeEvent("review_ready", { phase: "review", slot: "reviewer", at: T2 }),
      { phase: "review", status: "ready", checkRuns: [makeCheck("c1")], review: makeReview() },
    );
    assert.equal(conversationEvent(legacyBuilding, legacyReviewReady), "ready_for_acceptance");

    const invalidStopAt = makeRun({
      stopAt: "invalid" as unknown as FactoryRun["stopAt"],
      autopilot: true,
      phase: "review",
      status: "ready",
      checkRuns: [makeCheck("c1")],
      review: makeReview(),
    });
    assert.equal(conversationEvent(legacyBuilding, invalidStopAt), "ready_for_acceptance");
  });

  test("does not suppress blocked review blockers under stopAt=pr/merge and resets stale delivery events across cycles", () => {
    const building = makeRun({
      stopAt: "merge",
      autopilot: true,
      phase: "build",
      status: "running",
    });
    const blockedReview = withAppendedEvent(
      building,
      makeEvent("review_cap_reached", { phase: "review", slot: "reviewer", at: T2 }),
      {
        phase: "review",
        status: "ready",
        reworkRound: 2,
        maxRework: 2,
        checkRuns: [makeCheck("c1")],
        review: makeReview({ verdict: "rework", blockers: ["阻断项未修复"] }),
      },
    );
    assert.equal(conversationEvent(building, blockedReview), "blocked");

    const cycle1TimedOut = makeRun({
      stopAt: "merge",
      autopilot: true,
      phase: "review",
      status: "ready",
      checkRuns: [makeCheck("c1")],
      review: makeReview(),
      events: [
        makeEvent("review_ready", { phase: "review", slot: "reviewer", at: T1 }),
        makeEvent("pr_opening", { phase: "review", slot: "host", at: T1 }),
        makeEvent("ci_waiting", { phase: "review", slot: "host", at: T1 }),
        makeEvent("ci_timeout", { phase: "review", slot: "host", at: T2 }),
      ],
    });
    const cycle2Building = withAppendedEvent(
      cycle1TimedOut,
      makeEvent("changes_requested", { phase: "build", slot: "user", at: T3 }),
      { phase: "build", status: "running", activeSlot: "builder" },
    );
    const cycle2ReviewReady = withAppendedEvent(
      cycle2Building,
      makeEvent("review_ready", { phase: "review", slot: "reviewer", at: T4 }),
      { phase: "review", status: "ready", activeSlot: null, checkRuns: [makeCheck("c2", { at: T4 })], review: makeReview() },
    );
    assert.equal(conversationEvent(cycle1TimedOut, cycle2Building), null);
    assert.equal(conversationEvent(cycle2Building, cycle2ReviewReady), null);

    const retriedInReview = withAppendedEvent(
      cycle1TimedOut,
      makeEvent("run_retried", { phase: "review", slot: "user", at: T3 }),
    );
    assert.equal(conversationEvent(cycle1TimedOut, retriedInReview), null);
    const retriedTimedOutAgain = withAppendedEvent(
      retriedInReview,
      makeEvent("ci_timeout", { phase: "review", slot: "host", at: T4 }),
    );
    assert.equal(conversationEvent(retriedInReview, retriedTimedOutAgain), "blocked");
  });
});

test("Bot evidence notification waits for reviewer idle and fires once", () => {
  const pending = makeRun({
    phase: "review", status: "ready", activeSlot: null, originBotId: "bot", autoMergePr: false,
    review: makeReview(), checkRuns: [makeCheck("test", { exitCode: 1 })],
    slotExecution: { id: "execution", workspaceId: "ws-1", agentId: "worker", slot: "reviewer",
      requirementRevision: 1, reworkRound: 0, received: true },
  });
  const idle = { ...pending, slotExecution: null };
  assert.equal(conversationEvent(undefined, pending), null);
  assert.equal(conversationEvent(pending, idle), "blocked");
  assert.equal(conversationEvent(idle, { ...idle, revision: 2 }), null);
  assert.equal(conversationEvent(undefined, { ...pending, originBotId: null }), "blocked");
});

describe("purity and module constraints", () => {
  test("does not mutate previous or next inputs", () => {
    const prev = makeRun({ phase: "build", status: "running" });
    const next = makeRun({
      revision: 2,
      phase: "review",
      status: "ready",
      checkRuns: [makeCheck("c1")],
      review: makeReview(),
    });
    const prevBefore = structuredClone(prev);
    const nextBefore = structuredClone(next);

    assert.equal(conversationEvent(prev, next), "ready_for_acceptance");
    assert.deepEqual(prev, prevBefore);
    assert.deepEqual(next, nextBefore);
  });

  test("conversation-events.ts only depends on pure evidence and policy modules at runtime", async () => {
    const source = await readFile(new URL("./conversation-events.ts", import.meta.url), "utf8");
    const importLines = source.split("\n").filter((line) => /^\s*import\b/.test(line));
    const runtime = importLines.filter((line) => !/^\s*import\s+type\s+/.test(line));
    assert.deepEqual(runtime.map((line) => line.match(/from "([^"]+)"/)?.[1]).sort(), [
      "../../shared/factory-evidence",
      "./conversation-policy",
    ]);
    assert.doesNotMatch(source, /\/\/|\/\*/);
  });
});

test("delivery policy and notifications use the latest check evidence per repository and command", () => {
  for (const { checks, valid, label } of checkEvidenceCases()) {
    const run = makeRun({
      phase: "review", status: "ready", stopAt: "preview", review: makeReview(),
      checkRuns: checks.map((check, index) => makeCheck(`check-${index}`, check)),
    });
    assert.equal(getVerificationBlockReason(run) === null, valid, label);
    assert.equal(conversationEvent(undefined, run), valid ? "ready_for_acceptance" : "blocked", label);
  }
});
