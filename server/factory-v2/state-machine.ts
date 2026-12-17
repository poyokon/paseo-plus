import {
  FACTORY_V2_MAX_REWORK,
  FactoryRunV2Schema,
  FactoryV2BuildReportSchema,
  FactoryV2CheckRunSchema,
  FactoryV2DeliverySchema,
  FactoryV2PlanSchema,
  FactoryV2PreviewSchema,
  FactoryV2ReviewReportSchema,
  isFactoryV2TerminalPhase,
  type FactoryRunV2,
  type FactoryV2BuildReport,
  type FactoryV2CheckRun,
  type FactoryV2Delivery,
  type FactoryV2DiffStats,
  type FactoryV2EventActor,
  type FactoryV2ExecutionKind,
  type FactoryV2Plan,
  type FactoryV2PrPlatform,
  type FactoryV2Preview,
  type FactoryV2ReviewReport,
  type FactoryV2Slot,
} from "../../shared/factory-v2";

const MAX_EVENTS = 200;
const MAX_CHECK_RUNS = 50;
export const NO_CHECK_RUNS_UNVERIFIED_NOTE = "尚未执行自动验证命令";

export type CreateRunV2Input = {
  id: string;
  projectId: string;
  projectName: string;
  workspaceId: string;
  workspaceName: string;
  cwd: string;
  branch?: string | null;
  baseSha?: string | null;
  executionKind?: FactoryV2ExecutionKind;
  worktreeIsolated?: boolean;
  autopilot?: boolean;
  autoMergePr?: boolean;
  approvedPlan?: FactoryV2Plan | null;
  previewEnvId?: string | null;
  previewEnvName?: string | null;
  stagingEnvId?: string | null;
  stagingEnvName?: string | null;
  leadAgentId?: string | null;
  confirmedConstraints?: string[];
  planNote?: string | null;
  title?: string;
  requirement: string;
  maxRework?: number;
  skipPlanConfirm?: boolean;
};

export type AttachWorktreeInput = {
  workspaceId: string;
  workspaceName: string;
  cwd: string;
  branch: string;
  baseSha?: string | null;
};

export type RecordPlanOptions = {
  isGitRepo?: boolean;
};

export type CompleteDeliveryOptions = {
  allowBlockedAccept?: boolean;
};

export type ApprovePlanOptions = {
  answers?: Record<string, string>;
  note?: string;
};

function deriveTitle(title: string | undefined, requirement: string): string {
  const explicit = title?.trim();
  if (explicit) return explicit.slice(0, 120);
  const firstLine = requirement
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0);
  return (firstLine ?? "未命名任务").slice(0, 80);
}

function assertExpectedRevision(run: FactoryRunV2, expectedRevision: number): void {
  if (run.revision !== expectedRevision) {
    throw new Error(
      `任务状态已变更（当前版本 v${run.revision}，请求版本 v${expectedRevision}），请刷新后重试`,
    );
  }
}

function assertNotTerminal(run: FactoryRunV2): void {
  if (isFactoryV2TerminalPhase(run.phase)) {
    throw new Error(`任务已处于终态（${run.phase}），无法继续变更`);
  }
}

function cloneNext(run: FactoryRunV2, nowIso: string): FactoryRunV2 {
  const next = structuredClone(run);
  next.revision = run.revision + 1;
  next.updatedAt = nowIso;
  return next;
}

function appendEvent(
  run: FactoryRunV2,
  slot: FactoryV2EventActor,
  kind: string,
  detail: string,
  nowIso: string,
): void {
  const id = `${run.id}:e${run.revision}:${run.events.length}`;
  run.events.push({
    id,
    at: nowIso,
    phase: run.phase,
    slot,
    kind,
    detail,
  });
  if (run.events.length > MAX_EVENTS) {
    run.events.splice(0, run.events.length - MAX_EVENTS);
  }
}

function appendConfirmedConstraints(
  existing: readonly string[],
  additions: readonly string[],
): string[] {
  const result = [...existing];
  const seen = new Set(existing);
  for (const item of additions) {
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    result.push(trimmed);
  }
  return result;
}

function defaultSlotForPhase(run: FactoryRunV2): FactoryV2Slot | null {
  if (run.phase === "prepare") return "planner";
  if (run.phase === "build") return "builder";
  return null;
}

export function createRunV2(input: CreateRunV2Input, nowIso: string): FactoryRunV2 {
  const requirement = input.requirement.trim();
  if (!requirement) {
    throw new Error("请提供文字需求");
  }
  const title = deriveTitle(input.title, requirement);
  const maxRework = input.maxRework ?? FACTORY_V2_MAX_REWORK;
  const parsedApprovedPlan = input.approvedPlan ? FactoryV2PlanSchema.parse(input.approvedPlan) : null;
  const startsInBuild = Boolean(parsedApprovedPlan);
  const run = FactoryRunV2Schema.parse({
    id: input.id,
    revision: 0,
    projectId: input.projectId,
    projectName: input.projectName,
    workspaceId: input.workspaceId,
    workspaceName: input.workspaceName,
    cwd: input.cwd,
    executionKind: input.executionKind ?? parsedApprovedPlan?.executionKind ?? "git-code",
    worktreeIsolated: input.worktreeIsolated ?? false,
    autopilot: input.autopilot ?? false,
    autoMergePr: input.autoMergePr ?? true,
    previewEnvId: input.previewEnvId ?? null,
    previewEnvName: input.previewEnvName ?? null,
    stagingEnvId: input.stagingEnvId ?? null,
    stagingEnvName: input.stagingEnvName ?? null,
    prUrl: null,
    prNumber: null,
    prPlatform: null,
    branch: input.branch ?? null,
    baseSha: input.baseSha ?? null,
    title,
    requirement,
    phase: startsInBuild ? "build" : "prepare",
    status: "running",
    plan: parsedApprovedPlan,
    planAnswers: {},
    planNote: input.planNote ?? null,
    confirmedConstraints: appendConfirmedConstraints([], input.confirmedConstraints ?? []),
    build: null,
    checkRuns: [],
    preview: null,
    stagingDeployment: null,
    review: null,
    reworkRound: 0,
    maxRework,
    activeSlot: startsInBuild ? "builder" : "planner",
    activeAgentId: null,
    leadAgentId: input.leadAgentId ?? null,
    lastError: null,
    delivery: null,
    events: [
      {
        id: `${input.id}:e0:0`,
        at: nowIso,
        phase: "prepare",
        slot: "user",
        kind: "run_created",
        detail: `创建任务：${title}`,
      },
    ],
    createdAt: nowIso,
    updatedAt: nowIso,
    completedAt: null,
    ...(input.skipPlanConfirm ? { skipPlanConfirm: true } : {}),
    slotAgentIds: {},
  });
  return run;
}

export function bindSlotAgent(
  run: FactoryRunV2,
  slot: FactoryV2Slot,
  agentId: string,
  nowIso: string,
): FactoryRunV2 {
  assertNotTerminal(run);
  if (run.status !== "running") {
    throw new Error(`任务当前状态为 ${run.status}，无法绑定执行会话`);
  }
  const next = cloneNext(run, nowIso);
  next.activeSlot = slot;
  next.activeAgentId = agentId;
  next.slotAgentIds = { ...next.slotAgentIds, [slot]: agentId };
  if (slot === "planner" || !next.leadAgentId) {
    next.leadAgentId = agentId;
  }
  appendEvent(next, slot, "agent_bound", `已分配会话 ${agentId}`, nowIso);
  return next;
}

export function attachWorktree(
  run: FactoryRunV2,
  worktree: AttachWorktreeInput,
  nowIso: string,
): FactoryRunV2 {
  assertNotTerminal(run);
  const next = cloneNext(run, nowIso);
  next.workspaceId = worktree.workspaceId;
  next.workspaceName = worktree.workspaceName;
  next.cwd = worktree.cwd;
  next.branch = worktree.branch;
  next.baseSha = worktree.baseSha ?? null;
  next.worktreeIsolated = true;
  next.executionKind = "git-code";
  appendEvent(next, "host", "worktree_attached", `已创建隔离工作树并切换至分支 ${worktree.branch}`, nowIso);
  return next;
}

export function recordProgress(
  run: FactoryRunV2,
  slot: FactoryV2EventActor,
  kind: string,
  detail: string,
  nowIso: string,
): FactoryRunV2 {
  assertNotTerminal(run);
  const next = cloneNext(run, nowIso);
  appendEvent(next, slot, kind, detail.trim() || kind, nowIso);
  return next;
}

export function recordPlan(
  run: FactoryRunV2,
  plan: FactoryV2Plan,
  nowIso: string,
  options?: RecordPlanOptions,
): FactoryRunV2 {
  assertNotTerminal(run);
  if (run.phase !== "prepare" || run.status !== "running" || run.activeSlot !== "planner") {
    throw new Error(`当前阶段（${run.phase}/${run.status}/${run.activeSlot ?? "none"}）不能提交规划方案`);
  }
  const parsed = FactoryV2PlanSchema.parse(plan);
  const next = cloneNext(run, nowIso);
  next.plan = parsed;
  next.executionKind =
    options?.isGitRepo === false
      ? "ops-local"
      : (parsed.executionKind ?? run.executionKind ?? "git-code");
  next.lastError = null;
  if (run.skipPlanConfirm && parsed.questions.length === 0) {
    next.phase = "build";
    next.status = "running";
    next.activeSlot = "builder";
    next.activeAgentId = null;
    appendEvent(next, "planner", "plan_submitted", `方案已生成并自动进入执行：${parsed.summary}`, nowIso);
    return next;
  }
  next.phase = "prepare";
  next.status = "needs_input";
  next.activeSlot = null;
  next.activeAgentId = null;
  appendEvent(next, "planner", "plan_submitted", `方案待确认：${parsed.summary}`, nowIso);
  return next;
}

export function approvePlan(
  run: FactoryRunV2,
  expectedRevision: number,
  options: ApprovePlanOptions | undefined,
  nowIso: string,
): FactoryRunV2 {
  assertExpectedRevision(run, expectedRevision);
  assertNotTerminal(run);
  if (run.phase !== "prepare" || run.status !== "needs_input" || !run.plan) {
    throw new Error(`当前状态（${run.phase}/${run.status}）无法批准方案`);
  }
  const next = cloneNext(run, nowIso);
  const addedConstraints: string[] = [];
  if (options?.answers) {
    const questionPrompts = new Map(run.plan.questions.map((question) => [question.id, question.prompt]));
    for (const [key, rawValue] of Object.entries(options.answers)) {
      const value = rawValue.trim();
      if (!value) continue;
      next.planAnswers[key] = value;
      const label = questionPrompts.get(key) ?? key;
      addedConstraints.push(`${label}：${value}`);
    }
  }
  const note = options?.note?.trim();
  if (note) {
    next.planNote = note;
    addedConstraints.push(note);
  }
  next.confirmedConstraints = appendConfirmedConstraints(next.confirmedConstraints, addedConstraints);
  next.phase = "build";
  next.status = "running";
  next.activeSlot = "builder";
  next.activeAgentId = null;
  next.lastError = null;
  appendEvent(
    next,
    "user",
    "plan_approved",
    note ? `已批准方案并开始执行：${note}` : "已批准方案并开始执行",
    nowIso,
  );
  return next;
}

export function revisePlan(
  run: FactoryRunV2,
  expectedRevision: number,
  feedback: string,
  nowIso: string,
): FactoryRunV2 {
  assertExpectedRevision(run, expectedRevision);
  assertNotTerminal(run);
  if (run.phase !== "prepare" || !["needs_input", "interrupted", "failed"].includes(run.status)) {
    throw new Error(`当前状态（${run.phase}/${run.status}）无法重新规划`);
  }
  const trimmed = feedback.trim();
  if (!trimmed) {
    throw new Error("请提供方案修改意见");
  }
  const next = cloneNext(run, nowIso);
  next.confirmedConstraints = appendConfirmedConstraints(next.confirmedConstraints, [trimmed]);
  next.phase = "prepare";
  next.status = "running";
  next.activeSlot = "planner";
  next.activeAgentId = null;
  next.lastError = null;
  appendEvent(next, "user", "plan_revised", trimmed, nowIso);
  return next;
}

export function recordPrOpened(
  run: FactoryRunV2,
  pr: { prUrl: string | null; prNumber: number | null; prPlatform: FactoryV2PrPlatform },
  nowIso: string,
): FactoryRunV2 {
  assertNotTerminal(run);
  const next = cloneNext(run, nowIso);
  next.prUrl = pr.prUrl;
  next.prNumber = pr.prNumber;
  next.prPlatform = pr.prPlatform;
  appendEvent(
    next,
    "host",
    "pr_opened",
    pr.prUrl ? `已创建 PR (${pr.prPlatform})：${pr.prUrl}` : `已推送分支并创建 PR (${pr.prPlatform})`,
    nowIso,
  );
  return next;
}

export function requeueForCiFailure(
  run: FactoryRunV2,
  failureSummary: string,
  nowIso: string,
): FactoryRunV2 {
  assertNotTerminal(run);
  if (run.reworkRound >= run.maxRework) {
    throw new Error("已达自动返工上限，无法继续自动修复 CI");
  }
  const next = cloneNext(run, nowIso);
  next.reworkRound = run.reworkRound + 1;
  next.phase = "build";
  next.status = "running";
  next.activeSlot = "builder";
  next.activeAgentId = null;
  next.review = {
    verdict: "rework",
    summary: failureSummary,
    blockers: [failureSummary],
    advisories: [],
    unverified: [],
    commitSha: run.build?.commitSha ?? null,
    at: nowIso,
  };
  appendEvent(
    next,
    "host",
    "ci_rework",
    `PR CI 失败，自动返工（第 ${next.reworkRound}/${next.maxRework} 轮）：${failureSummary}`,
    nowIso,
  );
  return next;
}

export function recordDiffStats(
  run: FactoryRunV2,
  diffStats: FactoryV2DiffStats | null,
  nowIso: string,
): FactoryRunV2 {
  assertNotTerminal(run);
  const next = cloneNext(run, nowIso);
  next.diffStats = diffStats
    ? {
      fileCount: diffStats.fileCount,
      insertions: diffStats.insertions,
      deletions: diffStats.deletions,
      files: diffStats.files.slice(0, 60),
    }
    : null;
  return next;
}

export function recordCheckRun(
  run: FactoryRunV2,
  checkRun: FactoryV2CheckRun,
  preview: FactoryV2Preview | null | undefined,
  nowIso: string,
): FactoryRunV2 {
  assertNotTerminal(run);
  const parsedCheck = FactoryV2CheckRunSchema.parse(checkRun);
  const next = cloneNext(run, nowIso);
  next.checkRuns.push(parsedCheck);
  if (next.checkRuns.length > MAX_CHECK_RUNS) {
    next.checkRuns.splice(0, next.checkRuns.length - MAX_CHECK_RUNS);
  }
  if (preview !== undefined) {
    next.preview = preview ? FactoryV2PreviewSchema.parse(preview) : null;
  }
  const verdictText = parsedCheck.exitCode === 0 ? "通过" : `失败 (exit ${parsedCheck.exitCode})`;
  appendEvent(
    next,
    "host",
    "check_run",
    `${parsedCheck.command} ${verdictText}：${parsedCheck.summary}`,
    nowIso,
  );
  return next;
}

export function recordPreview(
  run: FactoryRunV2,
  preview: FactoryV2Preview,
  nowIso: string,
): FactoryRunV2 {
  assertNotTerminal(run);
  const parsedPreview = FactoryV2PreviewSchema.parse(preview);
  const next = cloneNext(run, nowIso);
  next.preview = parsedPreview;
  appendEvent(
    next,
    "host",
    "preview_updated",
    parsedPreview.url
      ? `预览就绪 (${parsedPreview.source})：${parsedPreview.url}`
      : `预览状态：${parsedPreview.status}${parsedPreview.note ? `（${parsedPreview.note}）` : ""}`,
    nowIso,
  );
  return next;
}

export function recordStagingDeployment(
  run: FactoryRunV2,
  deployment: FactoryV2Preview,
  stagingEnvId: string,
  stagingEnvName: string,
  nowIso: string,
): FactoryRunV2 {
  if (run.phase === "canceled") {
    throw new Error("已放弃的任务不能发布到 Staging 环境");
  }
  if (run.phase !== "review" && run.phase !== "done") {
    throw new Error("仅验收就绪或已完成的稳定版本才能发布到 Staging 环境");
  }
  const parsed = FactoryV2PreviewSchema.parse(deployment);
  const next = cloneNext(run, nowIso);
  next.stagingEnvId = stagingEnvId;
  next.stagingEnvName = stagingEnvName;
  next.stagingDeployment = parsed;
  appendEvent(
    next,
    "host",
    "staging_deployed",
    parsed.url
      ? `Staging (${stagingEnvName}) 发布成功：${parsed.url}`
      : `Staging (${stagingEnvName}) 状态：${parsed.status}${parsed.note ? `（${parsed.note}）` : ""}`,
    nowIso,
  );
  return next;
}

export function recordBuild(
  run: FactoryRunV2,
  buildReport: FactoryV2BuildReport,
  nowIso: string,
): FactoryRunV2 {
  assertNotTerminal(run);
  if (run.phase !== "build" || run.status !== "running" || run.activeSlot !== "builder") {
    throw new Error(`当前状态（${run.phase}/${run.status}/${run.activeSlot ?? "none"}）不能提交开发结果`);
  }
  const parsed = FactoryV2BuildReportSchema.parse(buildReport);
  const next = cloneNext(run, nowIso);
  next.build = parsed;
  next.phase = "build";
  next.status = "running";
  next.activeSlot = "reviewer";
  next.activeAgentId = null;
  next.lastError = null;
  appendEvent(next, "builder", "build_submitted", `提交开发结果：${parsed.summary}`, nowIso);
  return next;
}

export function recordReview(
  run: FactoryRunV2,
  reviewReport: FactoryV2ReviewReport,
  nowIso: string,
): FactoryRunV2 {
  assertNotTerminal(run);
  if (run.phase !== "build" || run.status !== "running" || run.activeSlot !== "reviewer") {
    throw new Error(`当前状态（${run.phase}/${run.status}/${run.activeSlot ?? "none"}）不能提交复核结果`);
  }
  const parsed = FactoryV2ReviewReportSchema.parse(reviewReport);
  const next = cloneNext(run, nowIso);
  next.review = parsed;
  next.lastError = null;
  if (parsed.verdict === "rework" && parsed.blockers.length > 0 && run.reworkRound < run.maxRework) {
    next.reworkRound = run.reworkRound + 1;
    next.phase = "build";
    next.status = "running";
    next.activeSlot = "builder";
    next.activeAgentId = null;
    appendEvent(
      next,
      "reviewer",
      "review_rework",
      `发现 ${parsed.blockers.length} 项阻断问题，自动返工（第 ${next.reworkRound}/${next.maxRework} 轮）：${parsed.summary}`,
      nowIso,
    );
    return next;
  }
  next.phase = "review";
  next.status = "ready";
  next.activeSlot = null;
  next.activeAgentId = null;
  if (run.checkRuns.length === 0 && !next.review.unverified.includes(NO_CHECK_RUNS_UNVERIFIED_NOTE)) {
    next.review = {
      ...next.review,
      unverified: [...next.review.unverified, NO_CHECK_RUNS_UNVERIFIED_NOTE],
    };
  }
  const hitCap = parsed.verdict === "rework" && parsed.blockers.length > 0;
  appendEvent(
    next,
    "reviewer",
    hitCap ? "review_cap_reached" : "review_ready",
    hitCap
      ? `已达自动返工上限（${run.reworkRound}/${run.maxRework}），转交人工验收裁决：${parsed.summary}`
      : `独立复核通过，等待验收交付：${parsed.summary}`,
    nowIso,
  );
  return next;
}

export function requestChangesFromReview(
  run: FactoryRunV2,
  expectedRevision: number,
  feedback: string,
  selectedAdvisories: readonly string[],
  nowIso: string,
): FactoryRunV2 {
  assertExpectedRevision(run, expectedRevision);
  assertNotTerminal(run);
  if (run.phase !== "review" || !["ready", "interrupted", "failed"].includes(run.status)) {
    throw new Error(`当前状态（${run.phase}/${run.status}）无法发起修改`);
  }
  const trimmedFeedback = feedback.trim();
  const advisories = selectedAdvisories.map((item) => item.trim()).filter((item) => item.length > 0);
  if (!trimmedFeedback && advisories.length === 0) {
    throw new Error("请填写修改意见或勾选至少一条建议");
  }
  const next = cloneNext(run, nowIso);
  next.confirmedConstraints = appendConfirmedConstraints(next.confirmedConstraints, [
    ...(trimmedFeedback ? [trimmedFeedback] : []),
    ...advisories,
  ]);
  next.phase = "build";
  next.status = "running";
  next.reworkRound = 0;
  next.activeSlot = "builder";
  next.activeAgentId = null;
  next.lastError = null;
  const parts: string[] = [];
  if (trimmedFeedback) parts.push(trimmedFeedback);
  if (advisories.length > 0) parts.push(`采纳建议：${advisories.join("；")}`);
  appendEvent(next, "user", "changes_requested", parts.join("\n"), nowIso);
  return next;
}

export function completeDelivery(
  run: FactoryRunV2,
  expectedRevision: number,
  delivery: FactoryV2Delivery,
  nowIso: string,
  options?: CompleteDeliveryOptions,
): FactoryRunV2 {
  assertExpectedRevision(run, expectedRevision);
  assertNotTerminal(run);
  if (run.phase !== "review" || !["ready", "interrupted", "failed"].includes(run.status)) {
    throw new Error(`当前状态（${run.phase}/${run.status}）无法完成交付`);
  }
  const parsed = FactoryV2DeliverySchema.parse(delivery);
  const blockerCount = run.review?.blockers.length ?? 0;
  if (
    blockerCount > 0 &&
    (parsed.mode === "merge-local" || parsed.mode === "push-pr") &&
    !options?.allowBlockedAccept
  ) {
    throw new Error(
      `存在 ${blockerCount} 项未解决阻断问题，无法直接合并或推送 PR。请先修复阻断项，或显式确认忽略阻塞强制交付。`,
    );
  }
  const next = cloneNext(run, nowIso);
  next.delivery = parsed;
  next.phase = "done";
  next.status = "done";
  next.activeSlot = null;
  next.activeAgentId = null;
  next.lastError = null;
  next.completedAt = nowIso;
  appendEvent(next, "user", "delivery_completed", parsed.summary, nowIso);
  return next;
}

export function discardRun(
  run: FactoryRunV2,
  expectedRevision: number,
  reason: string | undefined,
  nowIso: string,
): FactoryRunV2 {
  assertExpectedRevision(run, expectedRevision);
  assertNotTerminal(run);
  const next = cloneNext(run, nowIso);
  next.phase = "canceled";
  next.status = "canceled";
  next.activeSlot = null;
  next.activeAgentId = null;
  next.completedAt = nowIso;
  const trimmed = reason?.trim();
  appendEvent(next, "user", "run_discarded", trimmed ? `已放弃任务：${trimmed}` : "已放弃任务", nowIso);
  return next;
}

export function pauseRun(
  run: FactoryRunV2,
  expectedRevision: number,
  note: string | undefined,
  nowIso: string,
): FactoryRunV2 {
  assertExpectedRevision(run, expectedRevision);
  assertNotTerminal(run);
  if (run.status !== "running") {
    throw new Error(`当前状态（${run.status}）无法暂停`);
  }
  const next = cloneNext(run, nowIso);
  next.status = "interrupted";
  next.activeSlot = run.activeSlot ?? defaultSlotForPhase(run);
  next.activeAgentId = null;
  const trimmed = note?.trim();
  appendEvent(next, "user", "run_paused", trimmed ? `已暂停：${trimmed}` : "用户暂停执行", nowIso);
  return next;
}

export function markInterrupted(
  run: FactoryRunV2,
  reason: string,
  nowIso: string,
): FactoryRunV2 {
  assertNotTerminal(run);
  if (run.status !== "running") {
    throw new Error(`当前状态（${run.status}）无需标记中断`);
  }
  const next = cloneNext(run, nowIso);
  next.status = "interrupted";
  next.activeSlot = run.activeSlot ?? defaultSlotForPhase(run);
  next.activeAgentId = null;
  next.lastError = reason.trim() || "服务重启导致任务中断，可一键续跑";
  appendEvent(next, "host", "run_interrupted", next.lastError, nowIso);
  return next;
}

export function resumeRun(
  run: FactoryRunV2,
  expectedRevision: number,
  note: string | undefined,
  nowIso: string,
): FactoryRunV2 {
  assertExpectedRevision(run, expectedRevision);
  assertNotTerminal(run);
  if (run.status !== "interrupted") {
    throw new Error(`当前状态（${run.status}）无法续跑`);
  }
  const next = cloneNext(run, nowIso);
  next.lastError = null;
  next.activeAgentId = null;
  if (run.phase === "review") {
    next.status = "ready";
    next.activeSlot = null;
  } else {
    next.status = "running";
    next.activeSlot = run.activeSlot ?? defaultSlotForPhase(run);
  }
  const trimmed = note?.trim();
  appendEvent(next, "user", "run_resumed", trimmed ? `续跑任务：${trimmed}` : "一键续跑任务", nowIso);
  return next;
}

export function failRun(
  run: FactoryRunV2,
  error: string,
  nowIso: string,
): FactoryRunV2 {
  assertNotTerminal(run);
  const next = cloneNext(run, nowIso);
  next.status = "failed";
  next.activeSlot = run.activeSlot ?? defaultSlotForPhase(run);
  next.activeAgentId = null;
  next.lastError = error.trim() || "执行失败";
  appendEvent(next, "host", "run_failed", next.lastError, nowIso);
  return next;
}

export function retryRun(
  run: FactoryRunV2,
  expectedRevision: number,
  note: string | undefined,
  nowIso: string,
): FactoryRunV2 {
  assertExpectedRevision(run, expectedRevision);
  assertNotTerminal(run);
  if (run.status !== "failed" && run.status !== "interrupted") {
    throw new Error(`当前状态（${run.status}）无法重试`);
  }
  const next = cloneNext(run, nowIso);
  next.lastError = null;
  next.activeAgentId = null;
  if (run.phase === "review") {
    next.status = "ready";
    next.activeSlot = null;
  } else {
    next.status = "running";
    next.activeSlot = run.activeSlot ?? defaultSlotForPhase(run);
  }
  const trimmed = note?.trim();
  appendEvent(next, "user", "run_retried", trimmed ? `重试当前阶段：${trimmed}` : "重试当前阶段", nowIso);
  return next;
}
