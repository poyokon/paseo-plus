import assert from "node:assert/strict";
import { registerLocalTs } from "../../test-support/local-ts.mjs";
import test from "node:test";
import type {
  FactoryCheckRun,
  FactoryPlan,
  FactoryRepoTarget,
  FactoryReviewReport,
  FactoryRun,
} from "../../shared/factory";

const loader = registerLocalTs();

const { FactoryRunSchema } = await import("../../shared/factory");
const { conversationCard, conversationRuns, conversationSummary, indexConversationRuns } = await import("./conversation-model");
const { checkEvidenceCases } = await import("../../test-support/factory-check-evidence");
loader.deregister();

const T1 = "2026-12-17T10:00:00Z";
const T2 = "2026-12-17T11:00:00Z";
const T3 = "2026-12-17T12:00:00Z";
const T4 = "2026-12-17T13:00:00Z";

const ALLOWED_ACTIONS = new Set([
  "pause",
  "resume",
  "retry",
  "approve",
  "accept",
  "change",
  "preview",
  "details",
]);

type RunWithOrigin = FactoryRun & {
  originAgentId?: string | null;
};

function makeRun(id: string, overrides: Partial<RunWithOrigin> = {}): RunWithOrigin {
  const { originAgentId, ...rest } = overrides;
  const parsed = FactoryRunSchema.parse({
    id,
    revision: 1,
    projectId: "proj-1",
    projectName: "paseo-plus",
    workspaceId: "ws-1",
    originWorkspaceId: originAgentId?.trim() ? "ws-source" : null,
    workspaceName: "factory-wt",
    cwd: "/tmp/factory-wt",
    executionKind: "git-code",
    worktreeIsolated: true,
    branch: "factory/task",
    baseSha: "abcdef1234567890",
    title: `Task ${id}`,
    requirement: "Deliver conversation loop safely",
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
    leadAgentId: null,
    lastError: null,
    delivery: null,
    events: [],
    createdAt: T1,
    updatedAt: T1,
    completedAt: null,
    archivedAt: null,
    slotAgentIds: {},
    ...rest,
  });
  return originAgentId === undefined ? parsed : { ...parsed, originAgentId };
}

function makePlan(overrides: Partial<FactoryPlan> = {}): FactoryPlan {
  return {
    summary: "实现会话级任务卡片与摘要",
    executionKind: "git-code",
    impact: "仅 client/factory",
    riskLevel: "low",
    steps: ["补充纯函数", "补充单元测试"],
    acceptance: ["隔离准确", "不虚报通过"],
    commands: ["npm test"],
    affectedAreas: ["client/factory"],
    questions: [],
    ...overrides,
  };
}

function makeCheck(id: string, overrides: Partial<FactoryCheckRun> = {}): FactoryCheckRun {
  return {
    id,
    command: "npm test",
    kind: "test",
    exitCode: 0,
    passed: 10,
    failed: 0,
    skipped: 0,
    durationMs: 850,
    summary: "10 passed",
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
    commitSha: "abcdef1234567890",
    at: T3,
    ...overrides,
  };
}

function makeRepo(projectId: string, overrides: Partial<FactoryRepoTarget> = {}): FactoryRepoTarget {
  return {
    projectId,
    projectName: projectId,
    alias: projectId,
    role: "service",
    order: 0,
    workspaceId: `ws-${projectId}`,
    workspaceName: `wt-${projectId}`,
    cwd: `/tmp/${projectId}`,
    isGitRepo: true,
    worktreeIsolated: true,
    branch: "factory/multi",
    baseSha: "abcdef1234567890",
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
  };
}

function assertValidActions(actions: readonly string[]) {
  const unique = new Set(actions);
  assert.equal(unique.size, actions.length, `Duplicate actions found: ${actions.join(", ")}`);
  for (const action of actions) {
    assert.ok(ALLOWED_ACTIONS.has(action), `Unexpected action "${action}"`);
  }
  assert.ok(actions.includes("details"), "details action should always be available");
}

test("conversationRuns isolates strictly by optional originAgentId without leaking lead/active/slot/prefix matches", () => {
  const runs: RunWithOrigin[] = [
    makeRun("match-1", { originAgentId: "supervisor-1", phase: "build", status: "running", updatedAt: T2 }),
    makeRun("match-trimmed", { originAgentId: " supervisor-1 ", phase: "done", status: "done", updatedAt: T3 }),
    makeRun("other-origin-workspace", { originAgentId: "supervisor-1", originWorkspaceId: "another" }),
    makeRun("missing-origin-workspace", { originAgentId: "supervisor-1", originWorkspaceId: null }),
    makeRun("blank-origin-workspace", { originAgentId: "supervisor-1", originWorkspaceId: "   " }),
    makeRun("other-origin", { originAgentId: "supervisor-2", phase: "build", status: "running", updatedAt: T4 }),
    makeRun("prefix-origin", { originAgentId: "supervisor-10", phase: "build", status: "running", updatedAt: T4 }),
    makeRun("missing-origin", {
      phase: "build",
      status: "running",
      leadAgentId: "supervisor-1",
      activeAgentId: "supervisor-1",
      slotAgentIds: { planner: "supervisor-1", builder: "supervisor-1" },
      updatedAt: T4,
    }),
    (() => {
      const legacy = {
        ...makeRun("legacy-undefined-origin", {
          phase: "build",
          status: "running",
          leadAgentId: "supervisor-1",
          updatedAt: T4,
        }),
      };
      delete (legacy as { originAgentId?: string | null }).originAgentId;
      return legacy;
    })(),
    makeRun("null-origin", { originAgentId: null, leadAgentId: "supervisor-1", updatedAt: T4 }),
    makeRun("blank-origin", { originAgentId: "   ", leadAgentId: "supervisor-1", updatedAt: T4 }),
  ];

  const snapshotIds = runs.map((run) => run.id);
  const isolated = conversationRuns(runs, "supervisor-1", "ws-source");

  assert.deepEqual(
    isolated.map((run) => run.id),
    ["match-1", "match-trimmed"],
  );
  assert.deepEqual(
    runs.map((run) => run.id),
    snapshotIds,
    "conversationRuns must not mutate input runs",
  );
  assert.deepEqual(conversationRuns(runs, "", "ws-source"), []);
  assert.deepEqual(conversationRuns(runs, "   ", "ws-source"), []);
  assert.deepEqual(conversationRuns([], "supervisor-1", "ws-source"), []);
});

test("indexed source groups preserve conversation ordering and summaries across generated snapshots", () => {
  const origins = [undefined, null, "", " \t ", "agent-a", " agent-a ", "agent-aa", "agent-b"];
  const states = [
    { phase: "prepare", status: "needs_input" },
    { phase: "build", status: "running" },
    { phase: "review", status: "ready" },
    { phase: "build", status: "failed" },
    { phase: "done", status: "done" },
    { phase: "canceled", status: "canceled" },
  ] as const;
  let seed = 91;
  function pick<T>(items: readonly T[]): T {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return items[(seed >>> 16) % items.length];
  }

  for (let size = 0; size <= 60; size += 1) {
    const runs = Array.from({ length: size }, (_, i) => makeRun(`generated-${i}`, {
      ...pick(states),
      updatedAt: pick([T1, T2, T3, T4]),
      originAgentId: pick(origins),
    }));
    const indexed = indexConversationRuns(runs);
    assert.ok([...indexed.keys()].every((id) => ["agent-a", "agent-aa", "agent-b"].includes(id)));
    for (const target of ["agent-a", " agent-aa ", "agent-b", "agent-missing", " "]) {
      const group = indexed.get(target.trim()) ?? [];
      const expected = conversationRuns(runs, target, "ws-source");
      assert.equal(group.length, expected.length);
      assert.deepEqual(conversationRuns(group, target, "ws-source"), expected);
      assert.equal(conversationSummary(group), conversationSummary(expected));
    }
  }
});

test("conversationRuns orders active needs-attention first, then active running, then terminal by newest timestamp", () => {
  const doneNewest = makeRun("done-newest", {
    originAgentId: "sup-a",
    phase: "done",
    status: "done",
    updatedAt: T4,
  });
  const canceledOlder = makeRun("canceled-older", {
    originAgentId: "sup-a",
    phase: "canceled",
    status: "canceled",
    updatedAt: T2,
  });
  const runningNewer = makeRun("running-newer", {
    originAgentId: "sup-a",
    phase: "build",
    status: "running",
    updatedAt: T4,
  });
  const runningOlder = makeRun("running-older", {
    originAgentId: "sup-a",
    phase: "prepare",
    status: "running",
    updatedAt: T1,
  });
  const failedOlder = makeRun("failed-older", {
    originAgentId: "sup-a",
    phase: "build",
    status: "failed",
    updatedAt: T1,
  });
  const readyNewer = makeRun("ready-newer", {
    originAgentId: "sup-a",
    phase: "review",
    status: "ready",
    updatedAt: T3,
  });
  const needsInputMiddle = makeRun("needs-input-middle", {
    originAgentId: "sup-a",
    phase: "prepare",
    status: "needs_input",
    updatedAt: T2,
  });

  const sorted = conversationRuns(
    [doneNewest, runningOlder, canceledOlder, failedOlder, runningNewer, needsInputMiddle, readyNewer],
    "sup-a", "ws-source",
  );

  assert.deepEqual(
    sorted.map((run) => run.id),
    [
      "ready-newer",
      "needs-input-middle",
      "failed-older",
      "running-newer",
      "running-older",
      "done-newest",
      "canceled-older",
    ],
  );
});

test("conversationCard handles running, interrupted, failed, and prepare needs_input safely", () => {
  const running = conversationCard(
    makeRun("r-run", {
      title: "",
      requirement: "第一行需求标题\n第二行补充说明",
      phase: "build",
      status: "running",
      activeSlot: "builder",
      events: [{ id: "e1", at: T2, phase: "build", slot: "builder", kind: "permission_waiting", detail: "等待确认" }],
    }),
  );
  assert.equal(running.title, "第一行需求标题");
  assert.equal(running.needsAttention, true);
  assert.equal(running.status, "需要授权");
  assert.equal(running.terminal, false);
  assert.deepEqual(running.actions, ["pause", "details"]);
  assert.match(running.detail, /等待权限确认/);
  assertValidActions(running.actions);

  const interrupted = conversationCard(
    makeRun("r-int", { phase: "build", status: "interrupted", lastError: null }),
  );
  assert.equal(interrupted.needsAttention, true);
  assert.equal(interrupted.terminal, false);
  assert.deepEqual(interrupted.actions, ["resume", "details"]);
  assertValidActions(interrupted.actions);

  const failed = conversationCard(
    makeRun("r-fail", { phase: "build", status: "failed", lastError: "构建脚本异常退出" }),
  );
  assert.equal(failed.needsAttention, true);
  assert.equal(failed.terminal, false);
  assert.deepEqual(failed.actions, ["retry", "details"]);
  assert.match(failed.detail, /构建脚本异常退出/);
  assertValidActions(failed.actions);

  const noPlan = conversationCard(
    makeRun("r-no-plan", { phase: "prepare", status: "needs_input", plan: null }),
  );
  assert.equal(noPlan.needsAttention, true);
  assert.deepEqual(noPlan.actions, ["change", "details"]);
  assert.ok(!noPlan.actions.includes("approve"));

  const unansweredQuestions = conversationCard(
    makeRun("r-questions", {
      phase: "prepare",
      status: "needs_input",
      plan: makePlan({
        questions: [
          { id: "q1", prompt: "目标分支?", options: ["main", "dev"] },
          { id: "q2", prompt: "是否清理 worktree?", options: ["是", "否"] },
        ],
      }),
      planAnswers: { q1: "main" },
    }),
  );
  assert.equal(unansweredQuestions.needsAttention, true);
  assert.deepEqual(unansweredQuestions.actions, ["change", "details"]);
  assert.ok(!unansweredQuestions.actions.includes("approve"));
  assert.match(unansweredQuestions.detail, /1 个方案问题待回答/);

  const answeredQuestions = conversationCard(
    makeRun("r-answered", {
      phase: "prepare",
      status: "needs_input",
      plan: makePlan({
        questions: [{ id: "q1", prompt: "目标分支?", options: ["main", "dev"] }],
      }),
      planAnswers: { q1: "main" },
    }),
  );
  assert.equal(answeredQuestions.needsAttention, true);
  assert.deepEqual(answeredQuestions.actions, ["approve", "change", "details"]);
  assertValidActions(answeredQuestions.actions);
});

test("conversationCard gates git-code review/ready acceptance by evidence, blockers, and review without false pass", () => {
  const fullyVerified = conversationCard(
    makeRun("r-verified", {
      executionKind: "git-code",
      phase: "review",
      status: "ready",
      checkRuns: [makeCheck("c1", { command: "npm test", exitCode: 0, at: T2 })],
      review: makeReview({ advisories: ["可补充注释"] }),
      preview: {
        status: "ready",
        source: "local-host",
        url: "https://preview.example.com/app",
        note: null,
        updatedAt: T3,
      },
    }),
  );
  assert.equal(fullyVerified.needsAttention, true);
  assert.equal(fullyVerified.terminal, false);
  assert.equal(fullyVerified.status, "可以验收");
  assert.deepEqual(fullyVerified.actions, ["accept", "change", "preview", "details"]);
  assertValidActions(fullyVerified.actions);

  const noChecks = conversationCard(
    makeRun("r-no-checks", {
      executionKind: "git-code",
      phase: "review",
      status: "ready",
      checkRuns: [],
      review: makeReview({ unverified: ["尚未执行自动验证命令"] }),
    }),
  );
  assert.equal(noChecks.status, "未跑自动检查 · 部分未验证");
  assert.ok(!noChecks.status.includes("通过"));
  assert.ok(!noChecks.detail.includes("通过"));
  assert.deepEqual(noChecks.actions, ["change", "details"]);

  const failedCheck = conversationCard(
    makeRun("r-failed-check", {
      executionKind: "git-code",
      phase: "review",
      status: "ready",
      checkRuns: [
        makeCheck("c-pass", { command: "npm test", exitCode: 0, at: T1 }),
        makeCheck("c-regress", { command: "npm test", exitCode: 1, failed: 2, at: T2 }),
      ],
      review: makeReview(),
    }),
  );
  assert.equal(failedCheck.status, "自动检查未通过");
  assert.match(failedCheck.detail, /1\/1 项未通过/);
  assert.deepEqual(failedCheck.actions, ["change", "details"]);

  const zeroExitWithFailedTests = conversationCard(
    makeRun("r-zero-exit-failed", {
      executionKind: "git-code",
      phase: "review",
      status: "ready",
      checkRuns: [makeCheck("c-lie", { command: "npm test", exitCode: 0, failed: 1, at: T2 })],
      review: makeReview(),
    }),
  );
  assert.equal(zeroExitWithFailedTests.status, "自动检查未通过");
  assert.ok(!zeroExitWithFailedTests.actions.includes("accept"));

  const recoveredCheck = conversationCard(
    makeRun("r-recovered", {
      executionKind: "git-code",
      phase: "review",
      status: "ready",
      checkRuns: [
        makeCheck("c-old-fail", { command: "npm test", exitCode: 1, failed: 1, at: T1 }),
        makeCheck("c-new-pass", { command: "npm test", exitCode: 0, failed: 0, at: T2 }),
      ],
      review: makeReview(),
    }),
  );
  assert.equal(recoveredCheck.status, "可以验收");
  assert.deepEqual(recoveredCheck.actions, ["accept", "change", "details"]);

  const multiRepoOneFailed = conversationCard(
    makeRun("r-multi-fail", {
      executionKind: "git-code",
      phase: "review",
      status: "ready",
      checkRuns: [
        makeCheck("c-repo-a", { repoId: "repo-a", command: "npm test", exitCode: 1, failed: 1, at: T1 }),
        makeCheck("c-repo-b", { repoId: "repo-b", command: "npm test", exitCode: 0, failed: 0, at: T2 }),
      ],
      review: makeReview(),
    }),
  );
  assert.equal(multiRepoOneFailed.status, "自动检查未通过");
  assert.match(multiRepoOneFailed.detail, /1\/2 项未通过/);
  assert.ok(!multiRepoOneFailed.actions.includes("accept"));

  const blockedCapHit = conversationCard(
    makeRun("r-blockers", {
      executionKind: "git-code",
      phase: "review",
      status: "ready",
      reworkRound: 2,
      maxRework: 2,
      checkRuns: [makeCheck("c1", { exitCode: 0 })],
      review: makeReview({ verdict: "rework", blockers: ["权限校验缺失"] }),
    }),
  );
  assert.equal(blockedCapHit.status, "复核发现问题");
  assert.match(blockedCapHit.detail, /已达自动返工上限/);
  assert.deepEqual(blockedCapHit.actions, ["change", "details"]);

  const missingReview = conversationCard(
    makeRun("r-no-review", {
      executionKind: "git-code",
      phase: "review",
      status: "ready",
      checkRuns: [makeCheck("c1", { exitCode: 0 })],
      review: null,
    }),
  );
  assert.equal(missingReview.status, "待独立复核");
  assert.deepEqual(missingReview.actions, ["change", "details"]);

  const partialUnverified = conversationCard(
    makeRun("r-unverified", {
      executionKind: "git-code",
      phase: "review",
      status: "ready",
      checkRuns: [makeCheck("c1", { exitCode: 0 })],
      review: makeReview({ unverified: ["需实机确认暗黑主题对比度"] }),
    }),
  );
  assert.equal(partialUnverified.status, "部分未验证");
  assert.match(partialUnverified.detail, /1 项待人工核对/);
  assert.deepEqual(partialUnverified.actions, ["change", "details"]);
});

test("conversationCard distinguishes ops-local task type in review/ready and still enforces blockers and honesty", () => {
  const opsNoChecks = conversationCard(
    makeRun("ops-report", {
      executionKind: "ops-local",
      phase: "review",
      status: "ready",
      checkRuns: [],
      review: makeReview(),
    }),
  );
  assert.equal(opsNoChecks.status, "待核对归档");
  assert.ok(!opsNoChecks.status.includes("通过"));
  assert.ok(!opsNoChecks.detail.includes("通过"));
  assert.match(opsNoChecks.detail, /请人工核对后归档/);
  assert.deepEqual(opsNoChecks.actions, ["accept", "change", "details"]);
  assertValidActions(opsNoChecks.actions);

  const opsVerified = conversationCard(
    makeRun("ops-verified", {
      executionKind: "ops-local",
      phase: "review",
      status: "ready",
      checkRuns: [makeCheck("c-ops", { command: "dig example.com", exitCode: 0 })],
      review: makeReview(),
    }),
  );
  assert.equal(opsVerified.status, "可以归档");
  assert.deepEqual(opsVerified.actions, ["accept", "change", "details"]);

  const opsBlocked = conversationCard(
    makeRun("ops-blocked", {
      executionKind: "ops-local",
      phase: "review",
      status: "ready",
      checkRuns: [],
      review: makeReview({ verdict: "rework", blockers: ["关键日志未核实"] }),
    }),
  );
  assert.equal(opsBlocked.status, "复核发现问题");
  assert.deepEqual(opsBlocked.actions, ["change", "details"]);

  const opsCustomUnverified = conversationCard(
    makeRun("ops-unverified", {
      executionKind: "ops-local",
      phase: "review",
      status: "ready",
      checkRuns: [],
      review: makeReview({ unverified: ["尚未执行自动验证命令", "生产防火墙规则需人工复核"] }),
    }),
  );
  assert.equal(opsCustomUnverified.status, "部分未验证");
  assert.deepEqual(opsCustomUnverified.actions, ["change", "details"]);
});

test("conversationCard enforces preview URL safety, release state, multi-repo preview, and terminal honesty", () => {
  const unsafePreview = conversationCard(
    makeRun("p-unsafe", {
      phase: "build",
      status: "running",
      preview: {
        status: "ready",
        source: "local-host",
        url: "javascript:alert(1)",
        note: null,
        updatedAt: T2,
      },
    }),
  );
  assert.deepEqual(unsafePreview.actions, ["pause", "details"]);

  const credentialPreview = conversationCard(
    makeRun("p-cred", {
      phase: "build",
      status: "running",
      preview: {
        status: "ready",
        source: "remote-docker",
        url: "https://user:secret@preview.example.com",
        note: null,
        updatedAt: T2,
      },
    }),
  );
  assert.deepEqual(credentialPreview.actions, ["pause", "details"]);

  const failedPreview = conversationCard(
    makeRun("p-fail", {
      phase: "build",
      status: "running",
      preview: {
        status: "failed",
        source: "remote-docker",
        url: "https://preview.example.com",
        note: "container exited",
        updatedAt: T2,
      },
    }),
  );
  assert.deepEqual(failedPreview.actions, ["pause", "details"]);

  const multiRepoPreview = conversationCard(
    makeRun("p-multi", {
      phase: "build",
      status: "running",
      preview: null,
      repos: [
        makeRepo("api", {
          role: "backend",
          order: 0,
          preview: {
            status: "ready",
            source: "remote-docker",
            url: "https://api.example.com",
            note: null,
            updatedAt: T2,
          },
          previewReleased: true,
        }),
        makeRepo("web", {
          role: "frontend",
          order: 1,
          preview: {
            status: "ready",
            source: "remote-docker",
            url: "https://web.example.com",
            note: null,
            updatedAt: T2,
          },
          previewReleased: false,
        }),
      ],
    }),
  );
  assert.deepEqual(multiRepoPreview.actions, ["pause", "preview", "details"]);

  const doneWithoutReceipt = makeRun("done-unknown", {
    phase: "done",
    status: "done",
    preview: { status: "ready", source: "remote-docker", url: "https://preview.example.com", note: null, updatedAt: T2 },
    delivery: null,
  });
  assert.equal(conversationCard(doneWithoutReceipt).actions.includes("preview"), false);

  const doneReleasedPreview = conversationCard(
    makeRun("done-released", {
      phase: "done",
      status: "done",
      checkRuns: [makeCheck("c1", { exitCode: 0 })],
      preview: {
        status: "ready",
        source: "remote-docker",
        url: "https://preview.example.com",
        note: null,
        updatedAt: T2,
      },
      delivery: {
        mode: "push-pr",
        targetBranch: "main",
        prUrl: "https://github.com/org/repo/pull/1",
        commitSha: "abcdef1234567890",
        merged: true,
        previewReleased: true,
        worktreeCleaned: true,
        summary: "PR #1 已合并",
        at: T3,
      },
    }),
  );
  assert.equal(doneReleasedPreview.terminal, true);
  assert.equal(doneReleasedPreview.needsAttention, false);
  assert.equal(doneReleasedPreview.status, "已合并完成");
  assert.deepEqual(doneReleasedPreview.actions, ["details"]);

  const doneForcedWithBlockers = conversationCard(
    makeRun("done-forced", {
      phase: "done",
      status: "done",
      checkRuns: [makeCheck("c1", { exitCode: 1, failed: 1 })],
      review: makeReview({ verdict: "rework", blockers: ["强制交付遗留问题"] }),
      delivery: {
        mode: "keep-branch",
        targetBranch: "factory/task",
        prUrl: null,
        commitSha: "abcdef1234567890",
        worktreeCleaned: false,
        summary: "已保留分支",
        at: T3,
      },
    }),
  );
  assert.equal(doneForcedWithBlockers.terminal, true);
  assert.equal(doneForcedWithBlockers.status, "已完成（含未决问题）");
  assert.ok(!doneForcedWithBlockers.status.includes("通过"));
  assert.match(doneForcedWithBlockers.detail, /1 项阻断/);
  assert.deepEqual(doneForcedWithBlockers.actions, ["details"]);

  const canceledWithPreview = conversationCard(
    makeRun("canceled-1", {
      phase: "canceled",
      status: "canceled",
      preview: {
        status: "ready",
        source: "local-host",
        url: "https://preview.example.com",
        note: null,
        updatedAt: T2,
      },
    }),
  );
  assert.equal(canceledWithPreview.terminal, true);
  assert.equal(canceledWithPreview.needsAttention, false);
  assert.equal(canceledWithPreview.status, "已放弃");
  assert.deepEqual(canceledWithPreview.actions, ["details"]);
});

test("conversationCard falls back safely on unexpected non-terminal state combinations", () => {
  const odd = conversationCard(
    makeRun("odd-state", {
      phase: "build",
      status: "needs_input",
      title: "",
      requirement: "   ",
      projectName: "demo",
    }),
  );
  assert.equal(odd.title, "demo · odd-st");
  assert.equal(odd.terminal, false);
  assert.equal(odd.needsAttention, true);
  assert.deepEqual(odd.actions, ["details"]);
  assertValidActions(odd.actions);
});

test("conversationSummary distinguishes active, waiting, and completed runs", () => {
  assert.equal(conversationSummary([]), "");
  assert.equal(
    conversationSummary([
      makeRun("d1", { phase: "done", status: "done" }),
      makeRun("c1", { phase: "canceled", status: "canceled" }),
    ]),
    "2 个已结束",
  );
  assert.equal(
    conversationSummary([
      makeRun("r1", { phase: "prepare", status: "running" }),
      makeRun("r2", { phase: "build", status: "running" }),
      makeRun("d1", { phase: "done", status: "done" }),
    ]),
    "2 个活跃",
  );
  assert.equal(
    conversationSummary([
      makeRun("r1", { phase: "build", status: "running" }),
      makeRun("w1", { phase: "prepare", status: "needs_input" }),
      makeRun("w2", { phase: "review", status: "ready" }),
      makeRun("w3", { phase: "build", status: "failed" }),
      makeRun("d1", { phase: "done", status: "done" }),
    ]),
    "4 个活跃，3 个待处理",
  );
  assert.equal(
    conversationSummary([makeRun("w1", { phase: "build", status: "interrupted" })]),
    "1 个活跃，1 个待处理",
  );
});

test("acceptance actions use the latest check evidence per repository and command", () => {
  for (const { checks, valid, label } of checkEvidenceCases()) {
    const run = makeRun("evidence", {
      phase: "review", status: "ready", stopAt: "preview", review: makeReview(),
      checkRuns: checks.map((check, index) => makeCheck(`check-${index}`, check)),
    });
    assert.equal(conversationCard(run).actions.includes("accept"), valid, label);
  }
});

test("a PR waiting for CI is active and cannot be accepted again", () => {
  const run = makeRun("ci-run", {
    phase: "review", status: "ready", stopAt: "merge", remoteActivity: "automatic",
    events: [{ id: "ci", phase: "review", slot: "host", at: "2026-12-18T00:00:00Z", kind: "ci_waiting", detail: "等待 CI" }],
  });
  const card = conversationCard(run);
  assert.equal(card.status, "等待 CI");
  assert.equal(card.needsAttention, false);
  assert.equal(card.actions.includes("accept"), false);
});

test("persisted PR evidence respects the current attempt and cleanup receipts", () => {
  const priorCi = { id: "ci", phase: "review", slot: "host", at: T2, kind: "ci_waiting", detail: "等待 CI" } as const;
  const priorReady = { ...priorCi, kind: "pr_ready", detail: "等待人工合并" };
  const run = makeRun("pr-history", {
    phase: "review", status: "ready", stopAt: "pr", prNumber: 99,
    originAgentId: "supervisor", originWorkspaceId: "source", events: [priorReady],
  });
  assert.equal(conversationCard(run).status, "PR 待人工合并");
  const reloaded = FactoryRunSchema.parse(JSON.parse(JSON.stringify({
    ...run, status: "interrupted", lastError: "远端对账暂停：HEAD 不一致",
  })));
  const held = conversationCard(reloaded);
  assert.equal(held.status, "合并状态未确认");
  assert.match(held.detail, /HEAD 不一致/);
  assert.ok(!held.actions.includes("accept"));
  assert.deepEqual(conversationRuns([reloaded], "supervisor", "source").map((entry) => entry.id), [run.id]);
  assert.deepEqual(conversationRuns([reloaded], "supervisor", run.workspaceId), []);

  const newRound = makeRun("next-round", {
    phase: "review", status: "ready", review: makeReview(),
    events: [priorCi, { ...priorCi, id: "review", kind: "review_ready", at: T3 }],
  });
  assert.equal(conversationCard(newRound).status, "未跑自动检查");
  const done = conversationCard(makeRun("external", {
    phase: "done", status: "done", events: [priorCi],
    delivery: { mode: "push-pr", targetBranch: "main", prUrl: null, commitSha: null,
      merged: true, previewReleased: false, worktreeCleaned: false,
      summary: "已人工确认外部合并（远端 HEAD 与工厂记录不一致）", at: T3 },
    cleanupReceipts: [{ workspaceId: "execution", status: "skipped", reason: "工作树已变化" }],
  }));
  assert.equal(done.status, "已确认外部合并");
  assert.match(done.detail, /远端 HEAD 与工厂记录不一致.*已跳过清理.*工作树已变化/);
  assert.doesNotMatch(done.detail, /自动合并|清理已完成/);
});
