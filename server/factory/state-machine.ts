import { applyUserChange, checkCoverage, checkMvp, effectivePlan, findUnassignedDiffFiles, projectScope, validateShardCoverage } from "./scope";
import { EMPTY_TEST_EVIDENCE, getCheckIssue, getVerificationBlockReason, canSupplementEvidence, goWaiverEvidenceChecks, latestCheckRunsByCommand } from "../../shared/factory-evidence";
import {
  FACTORY_MAX_REWORK,
  FactoryRunSchema,
  FactoryBuildReportSchema,
  FactoryCheckRunSchema,
  FactoryDeliverySchema,
  FactoryDispatchSchema,
  FactoryInvestigationWorkspaceSchema,
  FactoryItemProgressSchema,
  FactoryPreviewSchema,
  FactoryRepoTargetSchema,
  FactoryReviewReportSchema,
  FactoryReviewShardSchema,
  getRunRepos,
  isFactoryTerminalPhase,
  isMultiRepoRun,
  type FactoryRun,
  type FactoryBuildReport,
  type FactoryCheckRun,
  type FactoryCommitEvidence,
  type FactoryDelivery,
  type FactoryDiffStats,
  type FactoryDispatch,
  type FactoryEventActor,
  type FactoryExecutionKind,
  type FactoryInvestigationWorkspace,
  type FactoryPlan,
  type FactoryPrMergedBy,
  type FactoryPrPlatform,
  type FactoryPrState,
  type FactoryPreview,
  type FactoryRepoDelivery,
  type FactoryRepoTarget,
  type FactoryReviewReport,
  type FactoryReviewScopeNotes,
  type FactoryReviewShard,
  type FactorySlot,
  type FactoryStopAt,
} from "../../shared/factory";

import { endsUserPause, interruptionSource } from "./recovery-policy";

const MAX_EVENTS = 50;
const MAX_CHECK_RUNS = 50;
export const NO_CHECK_RUNS_UNVERIFIED_NOTE = "尚未执行自动验证命令";

export type CreateRunInput = {
  id: string;
  projectId: string;
  projectName: string;
  projectGroupId?: string | null;
  projectGroupName?: string | null;
  workspaceId: string;
  workspaceName: string;
  cwd: string;
  repos?: FactoryRepoTarget[];
  investigationWorkspaces?: FactoryInvestigationWorkspace[];
  branch?: string | null;
  baseSha?: string | null;
  executionKind?: FactoryExecutionKind;
  worktreeIsolated?: boolean;
  autopilot?: boolean;
  autoMergePr?: boolean;
  stopAt?: FactoryStopAt | null;
  projectMvps?: FactoryRun["projectMvps"];
  approvedPlan?: FactoryPlan | null;
  previewEnvId?: string | null;
  previewEnvName?: string | null;
  stagingEnvId?: string | null;
  stagingEnvName?: string | null;
  leadAgentId?: string | null;
  originAgentId?: string | null;
  originBotId?: string | null;
  originWorkspaceId?: string | null;
  confirmedConstraints?: string[];
  planNote?: string | null;
  title?: string;
  prTitle?: string;
  requirement: string;
  maxRework?: number;
  skipPlanConfirm?: boolean;
};

export type AttachWorktreeInput = {
  projectId?: string;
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
  allowExternalClosure?: boolean;
};

export type ApprovePlanOptions = {
  answers?: Record<string, string>;
  note?: string;
};

export function mergeInvestigationWorkspaces(
  existing: readonly FactoryInvestigationWorkspace[] | undefined,
  additions: readonly FactoryInvestigationWorkspace[] | undefined,
  originWorkspaceId?: string | null,
): FactoryInvestigationWorkspace[] {
  const excluded = originWorkspaceId?.trim() || null;
  const byId = new Map<string, FactoryInvestigationWorkspace>();
  for (const item of [...(existing ?? []), ...(additions ?? [])]) {
    const parsed = FactoryInvestigationWorkspaceSchema.safeParse(item);
    if (!parsed.success) continue;
    if (excluded && parsed.data.workspaceId === excluded) continue;
    if (!byId.has(parsed.data.workspaceId)) {
      byId.set(parsed.data.workspaceId, parsed.data);
    }
  }
  return [...byId.values()];
}

function deriveTitle(title: string | undefined, requirement: string): string {
  const explicit = title?.trim();
  if (explicit) return explicit.slice(0, 120);
  const firstLine = requirement
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0);
  return (firstLine ?? "未命名任务").slice(0, 80);
}

function assertExpectedRevision(run: FactoryRun, expectedRevision: number): void {
  if (run.revision !== expectedRevision) {
    throw new Error(
      `任务状态已变更（当前版本 v${run.revision}，请求版本 v${expectedRevision}），请刷新后重试`,
    );
  }
}

function assertNotTerminal(run: FactoryRun): void {
  if (isFactoryTerminalPhase(run.phase)) {
    throw new Error(`任务已处于终态（${run.phase}），无法继续变更`);
  }
}

function isRunMerged(run: FactoryRun): boolean {
  return Boolean(
    run.delivery?.merged ||
      run.delivery?.repos?.some((repo) => repo.merged) ||
      run.repos.some((repo) => repo.merged),
  );
}

function assertNotMerged(run: FactoryRun): void {
  if (isRunMerged(run)) {
    throw new Error("任务已合并，无法继续变更需求");
  }
}

export function invalidateStaleEvidence(run: FactoryRun): void {
  delete run.remoteActivity;
  run.build = null;
  run.diffStats = null;
  run.checkRuns = [];
  delete run.evidenceOnly;
  run.preview = null;
  run.review = null;
  delete run.reviewShards;
  delete run.reviewBaselineFingerprints;
  delete run.permissionWaitingAgentIds;
  delete run.advisorReport;
  delete run.previewPending;
  if (run.repos.length > 0) {
    run.repos = run.repos.map((repo) => ({
      ...repo,
      diffStats: null,
      preview: null,
    }));
  }
}

function cloneNext(run: FactoryRun, nowIso: string): FactoryRun {
  const next = structuredClone(run);
  if (interruptionSource(run) === "user") next.pausedByUser = true;
  next.revision = run.revision + 1;
  next.updatedAt = nowIso;
  return next;
}

function appendEvent(
  run: FactoryRun,
  slot: FactoryEventActor,
  kind: string,
  detail: string,
  nowIso: string,
): void {
  const id = `${run.id}:e${run.revision}:${run.events.length}`;
  if (kind === "run_paused" && slot === "user") run.pausedByUser = true;
  else if (run.status !== "interrupted" || endsUserPause(kind)) delete run.pausedByUser;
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

function defaultSlotForPhase(run: FactoryRun): FactorySlot | null {
  if (run.phase === "prepare") return "planner";
  if (run.phase === "build") return "builder";
  return null;
}

export function createRun(input: CreateRunInput, nowIso: string): FactoryRun {
  const requirement = input.requirement.trim();
  if (!requirement) {
    throw new Error("请提供文字需求");
  }
  const title = deriveTitle(input.title, requirement);
  const maxRework = input.maxRework ?? FACTORY_MAX_REWORK;
  const projectMvps = projectScope(input.projectMvps, [input.projectId, ...(input.repos ?? []).map(r => r.projectId)]);
  checkMvp(projectMvps, [requirement]);
  const parsedApprovedPlan = input.approvedPlan ? effectivePlan(input.approvedPlan, projectMvps) : null;
  const startsInBuild = Boolean(parsedApprovedPlan);
  const parsedRepos = (input.repos ?? [])
    .map((repo) => FactoryRepoTargetSchema.parse(repo))
    .sort((a, b) => a.order - b.order);
  const run = FactoryRunSchema.parse({
    id: input.id,
    revision: 0,
    projectId: input.projectId,
    projectName: input.projectName,
    projectGroupId: input.projectGroupId ?? null,
    projectGroupName: input.projectGroupName ?? null,
    workspaceId: input.workspaceId,
    workspaceName: input.workspaceName,
    cwd: input.cwd,
    repos: parsedRepos,
    investigationWorkspaces: mergeInvestigationWorkspaces(
      undefined,
      input.investigationWorkspaces,
      input.originWorkspaceId,
    ),
    executionKind: input.executionKind ?? parsedApprovedPlan?.executionKind ?? "git-code",
    worktreeIsolated: input.worktreeIsolated ?? false,
    autopilot: input.autopilot ?? false,
    autoMergePr: input.autoMergePr ?? true,
    stopAt: input.stopAt ?? null,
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
    ...(input.prTitle === undefined ? {} : { prTitle: input.prTitle }),
    requirement,
    requirementRevision: 1,
    phase: startsInBuild ? "build" : "prepare",
    status: "running",
    ...(projectMvps.length ? { projectMvps } : {}),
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
    originAgentId: input.originAgentId?.trim() || null,
    originBotId: input.originBotId?.trim() || null,
    originWorkspaceId: input.originWorkspaceId?.trim() || null,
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
  run: FactoryRun,
  slot: FactorySlot,
  agentId: string,
  nowIso: string,
): FactoryRun {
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
  run: FactoryRun,
  worktree: AttachWorktreeInput,
  nowIso: string,
): FactoryRun {
  assertNotTerminal(run);
  const next = cloneNext(run, nowIso);
  const targetProjectId = worktree.projectId ?? next.projectId;
  if (next.repos.length > 0) {
    next.repos = next.repos.map((repo) =>
      repo.projectId === targetProjectId
        ? {
            ...repo,
            workspaceId: worktree.workspaceId,
            workspaceName: worktree.workspaceName,
            cwd: worktree.cwd,
            branch: worktree.branch,
            baseSha: worktree.baseSha ?? null,
            isGitRepo: true,
            worktreeIsolated: true,
          }
        : repo,
    );
  }
  if (targetProjectId === next.projectId || next.repos.length <= 1) {
    next.workspaceId = worktree.workspaceId;
    next.workspaceName = worktree.workspaceName;
    next.cwd = worktree.cwd;
    next.branch = worktree.branch;
    next.baseSha = worktree.baseSha ?? null;
    next.worktreeIsolated = true;
  }
  next.executionKind = "git-code";
  appendEvent(next, "host", "worktree_attached", `已创建隔离工作树并切换至分支 ${worktree.branch}`, nowIso);
  return next;
}

export function attachRepoWorktrees(
  run: FactoryRun,
  attachments: readonly (AttachWorktreeInput & { projectId: string })[],
  nowIso: string,
): FactoryRun {
  assertNotTerminal(run);
  const next = cloneNext(run, nowIso);
  const byProjectId = new Map(attachments.map((item) => [item.projectId, item]));
  if (next.repos.length > 0) {
    next.repos = next.repos.map((repo) => {
      const attached = byProjectId.get(repo.projectId);
      if (!attached) return repo;
      return {
        ...repo,
        workspaceId: attached.workspaceId,
        workspaceName: attached.workspaceName,
        cwd: attached.cwd,
        branch: attached.branch,
        baseSha: attached.baseSha ?? null,
        isGitRepo: true,
        worktreeIsolated: true,
      };
    });
  }
  const primary = byProjectId.get(next.projectId) ?? attachments[0];
  if (primary) {
    next.workspaceId = primary.workspaceId;
    next.workspaceName = primary.workspaceName;
    next.cwd = primary.cwd;
    next.branch = primary.branch;
    next.baseSha = primary.baseSha ?? null;
    next.worktreeIsolated = true;
  }
  next.executionKind = "git-code";
  const branches = [...new Set(attachments.map((item) => item.branch))];
  const detail =
    attachments.length > 1
      ? `已为 ${attachments.length} 个关联项目创建隔离工作树（分支 ${branches.join(", ")}）`
      : `已创建隔离工作树并切换至分支 ${primary?.branch ?? ""}`;
  appendEvent(next, "host", "worktree_attached", detail, nowIso);
  return next;
}

export function recordProgress(
  run: FactoryRun,
  slot: FactoryEventActor,
  kind: string,
  detail: string,
  nowIso: string,
): FactoryRun {
  assertNotTerminal(run);
  const next = cloneNext(run, nowIso);
  appendEvent(next, slot, kind, detail.trim() || kind, nowIso);
  return next;
}

function removePermissionWaitingAgent(run: FactoryRun, agentId: string | null | undefined): void {
  if (!agentId || !run.permissionWaitingAgentIds?.length) return;
  const remaining = run.permissionWaitingAgentIds.filter((id) => id !== agentId);
  if (remaining.length > 0) {
    run.permissionWaitingAgentIds = remaining;
  } else {
    delete run.permissionWaitingAgentIds;
  }
}

export function recordPermissionWaiting(
  run: FactoryRun,
  slot: FactoryEventActor,
  agentId: string,
  detail: string,
  nowIso: string,
): FactoryRun {
  assertNotTerminal(run);
  const next = cloneNext(run, nowIso);
  const trimmedAgentId = agentId.trim();
  if (trimmedAgentId) {
    const existing = next.permissionWaitingAgentIds ?? [];
    if (!existing.includes(trimmedAgentId)) {
      next.permissionWaitingAgentIds = [...existing, trimmedAgentId];
    }
    next.activeAgentId = next.permissionWaitingAgentIds![0]!;
  }
  appendEvent(next, slot, "permission_waiting", detail.trim() || "正在等待权限确认", nowIso);
  return next;
}

export function clearPermissionWaiting(
  run: FactoryRun,
  slot: FactoryEventActor,
  agentId: string,
  detail: string,
  nowIso: string,
): FactoryRun {
  assertNotTerminal(run);
  const next = cloneNext(run, nowIso);
  const trimmedAgentId = agentId.trim();
  removePermissionWaitingAgent(next, trimmedAgentId);
  if (next.permissionWaitingAgentIds && next.permissionWaitingAgentIds.length > 0) {
    next.activeAgentId = next.permissionWaitingAgentIds[0]!;
  } else if (trimmedAgentId && next.activeAgentId === trimmedAgentId && next.reviewShards?.length) {
    const stillRunning = next.reviewShards.some(
      (shard) => shard.status === "running" && shard.agentId === trimmedAgentId,
    );
    if (!stillRunning) {
      next.activeAgentId = nextRunningShardAgentId(next.reviewShards);
    }
  }
  appendEvent(next, slot, "permission_cleared", detail.trim() || "授权等待已结束", nowIso);
  return next;
}

export function recordPlan(
  run: FactoryRun,
  plan: FactoryPlan,
  nowIso: string,
  options?: RecordPlanOptions,
): FactoryRun {
  assertNotTerminal(run);
  if (run.phase !== "prepare" || run.status !== "running" || run.activeSlot !== "planner") {
    throw new Error(`当前阶段（${run.phase}/${run.status}/${run.activeSlot ?? "none"}）不能提交规划方案`);
  }
  const parsed = effectivePlan(plan, run.projectMvps, run.plan);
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
  run: FactoryRun,
  expectedRevision: number,
  options: ApprovePlanOptions | undefined,
  nowIso: string,
): FactoryRun {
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
  checkMvp(run.projectMvps, addedConstraints, false);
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
  run: FactoryRun,
  expectedRevision: number,
  feedback: string,
  nowIso: string,
): FactoryRun {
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
  applyUserChange(next, trimmed);
  next.phase = "prepare";
  next.status = "running";
  next.activeSlot = "planner";
  next.activeAgentId = null;
  next.lastError = null;
  appendEvent(next, "user", "plan_revised", trimmed, nowIso);
  return next;
}

function selectPrimaryPreview(
  repos: readonly FactoryRepoTarget[],
  field: "preview" | "stagingDeployment",
  fallback: FactoryPreview | null,
): FactoryPreview | null {
  if (repos.length === 0) return fallback;
  const frontendReady = repos.find((repo) => repo.role === "frontend" && repo[field]?.status === "ready");
  if (frontendReady?.[field]) return frontendReady[field];
  const anyReady = [...repos].reverse().find((repo) => repo[field]?.status === "ready");
  if (anyReady?.[field]) return anyReady[field];
  const anyPresent = [...repos].reverse().find((repo) => repo[field] !== null);
  return anyPresent?.[field] ?? fallback;
}

export function recordPrOpened(
  run: FactoryRun,
  pr: { prUrl: string | null; prNumber: number | null; prPlatform: FactoryPrPlatform; repoId?: string | null },
  nowIso: string,
): FactoryRun {
  assertNotTerminal(run);
  const next = cloneNext(run, nowIso);
  const targetRepo = pr.repoId
    ? next.repos.find((repo) => repo.projectId === pr.repoId || repo.alias === pr.repoId)
    : next.repos.find((repo) => repo.projectId === next.projectId) ?? next.repos[0];
  if (targetRepo) {
    targetRepo.prUrl = pr.prUrl;
    targetRepo.prNumber = pr.prNumber;
    targetRepo.prPlatform = pr.prPlatform;
  }
  if (!pr.repoId || targetRepo?.projectId === next.projectId || !next.prUrl) {
    next.prUrl = pr.prUrl;
    next.prNumber = pr.prNumber;
    next.prPlatform = pr.prPlatform;
  }
  const repoPrefix = targetRepo && next.repos.length > 1 ? `[${targetRepo.projectName}] ` : "";
  appendEvent(
    next,
    "host",
    "pr_opened",
    pr.prUrl
      ? `${repoPrefix}已创建 PR (${pr.prPlatform})：${pr.prUrl}`
      : `${repoPrefix}已推送分支并创建 PR (${pr.prPlatform})`,
    nowIso,
  );
  return next;
}

export function requeueForCiFailure(
  run: FactoryRun,
  failureSummary: string,
  nowIso: string,
): FactoryRun {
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
  delete next.reviewShards;
  delete next.reviewBaselineFingerprints;
  delete next.permissionWaitingAgentIds;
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
  run: FactoryRun,
  diffStats: FactoryDiffStats | null,
  nowIso: string,
  repoDiffStats?: Readonly<Record<string, FactoryDiffStats | null>>,
): FactoryRun {
  assertNotTerminal(run);
  const next = cloneNext(run, nowIso);
  if (repoDiffStats && next.repos.length > 0) {
    next.repos = next.repos.map((repo) => {
      if (!(repo.projectId in repoDiffStats)) return repo;
      const stats = repoDiffStats[repo.projectId];
      return {
        ...repo,
        diffStats: stats
          ? {
              fileCount: stats.fileCount,
              insertions: stats.insertions,
              deletions: stats.deletions,
              files: stats.files.slice(0, 60),
            }
          : null,
      };
    });
  }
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

export function assertCheckCapacity(run: FactoryRun, command: string, repoId?: string | null): void {
  if (run.checkRuns.length < MAX_CHECK_RUNS) return;
  const failures = latestCheckRunsByCommand(run.checkRuns).filter(check => getCheckIssue(check));
  if (failures.length < MAX_CHECK_RUNS) return;
  if (failures.some(check => (check.repoId ?? "") === (repoId ?? "") && check.command.trim() === command.trim())) return;
  throw new Error("已有 " + MAX_CHECK_RUNS + " 条未解决的失败检查，请先在原仓库重试失败命令，再添加新检查");
}

export function recordCheckRun(
  run: FactoryRun,
  checkRun: FactoryCheckRun,
  preview: FactoryPreview | null | undefined,
  nowIso: string,
  repoPreviews?: Readonly<Record<string, FactoryPreview>>,
): FactoryRun {
  assertNotTerminal(run);
  const parsedCheck = FactoryCheckRunSchema.parse(checkRun);
  assertCheckCapacity(run, parsedCheck.command, parsedCheck.repoId);
  const next = cloneNext(run, nowIso);
  if (run.slotExecution) parsedCheck.executionId = run.slotExecution.id;
  next.checkRuns.push(parsedCheck);
  while (next.checkRuns.length > MAX_CHECK_RUNS) {
    const latest = new Set(latestCheckRunsByCommand(next.checkRuns));
    const waiverEvidence = goWaiverEvidenceChecks(next.checkRuns);
    const latestFailures = new Map<string, FactoryCheckRun>();
    for (const check of next.checkRuns) {
      if (!getCheckIssue(check)) continue;
      const key = JSON.stringify([check.repoId?.trim() ?? "", check.command.trim() || check.id]);
      const previous = latestFailures.get(key);
      const currTs = Number.isFinite(Date.parse(check.at)) ? Date.parse(check.at) : 0;
      const prevTs = previous && Number.isFinite(Date.parse(previous.at)) ? Date.parse(previous.at) : 0;
      if (!previous || currTs >= prevTs) latestFailures.set(key, check);
    }
    const protectedFailures = new Set(latestFailures.values());
    const protectedFailureKeys = new Set(latestFailures.keys());
    const obsoletePass = next.checkRuns.findIndex(
      check => !latest.has(check) && !waiverEvidence.has(check) && !getCheckIssue(check),
    );
    if (obsoletePass >= 0) {
      next.checkRuns.splice(obsoletePass, 1);
      continue;
    }
    const obsoleteDupFail = next.checkRuns.findIndex(
      check => !latest.has(check) && Boolean(getCheckIssue(check)) && !protectedFailures.has(check),
    );
    if (obsoleteDupFail >= 0) {
      next.checkRuns.splice(obsoleteDupFail, 1);
      continue;
    }
    const earlierPass = next.checkRuns.findIndex((check) => {
      if (getCheckIssue(check) || waiverEvidence.has(check)) return false;
      const key = JSON.stringify([check.repoId?.trim() ?? "", check.command.trim() || check.id]);
      return !protectedFailureKeys.has(key);
    });
    if (earlierPass >= 0 && earlierPass < next.checkRuns.length - 1) {
      next.checkRuns.splice(earlierPass, 1);
      continue;
    }
    const supersededFail = next.checkRuns.findIndex(
      check => !latest.has(check) && Boolean(getCheckIssue(check)),
    );
    if (supersededFail >= 0) {
      next.checkRuns.splice(supersededFail, 1);
      continue;
    }
    const fallbackPass = next.checkRuns.findIndex(check => !getCheckIssue(check));
    if (fallbackPass >= 0 && fallbackPass < next.checkRuns.length - 1) {
      next.checkRuns.splice(fallbackPass, 1);
      continue;
    }
    break;
  }
  if (repoPreviews && next.repos.length > 0) {
    next.repos = next.repos.map((repo) => {
      const repoPreview = repoPreviews[repo.projectId];
      return repoPreview ? { ...repo, preview: FactoryPreviewSchema.parse(repoPreview) } : repo;
    });
    next.preview = selectPrimaryPreview(next.repos, "preview", next.preview);
  } else if (preview !== undefined) {
    const parsedPreview = preview ? FactoryPreviewSchema.parse(preview) : null;
    next.preview = parsedPreview;
    if (parsedCheck.repoId && next.repos.length > 0) {
      next.repos = next.repos.map((repo) =>
        repo.projectId === parsedCheck.repoId ? { ...repo, preview: parsedPreview } : repo,
      );
      next.preview = selectPrimaryPreview(next.repos, "preview", parsedPreview);
    }
  }
  if (next.preview) delete next.previewPending;
  const issue = getCheckIssue(parsedCheck);
  const verdictText = issue === EMPTY_TEST_EVIDENCE ? issue : issue ? `失败 (${issue})` : "通过";
  const repoPrefix = parsedCheck.repoName ? `[${parsedCheck.repoName}] ` : "";
  appendEvent(
    next,
    "host",
    "check_run",
    `${repoPrefix}${parsedCheck.command} ${verdictText}：${parsedCheck.summary}`,
    nowIso,
  );
  return next;
}

export function recordPreview(
  run: FactoryRun,
  preview: FactoryPreview,
  nowIso: string,
  repoPreviews?: Readonly<Record<string, FactoryPreview>>,
): FactoryRun {
  assertNotTerminal(run);
  const parsedPreview = FactoryPreviewSchema.parse(preview);
  const next = cloneNext(run, nowIso);
  delete next.previewPending;
  if (repoPreviews && next.repos.length > 0) {
    next.repos = next.repos.map((repo) => {
      const rp = repoPreviews[repo.projectId];
      return rp ? { ...repo, preview: FactoryPreviewSchema.parse(rp) } : repo;
    });
    next.preview = selectPrimaryPreview(next.repos, "preview", parsedPreview);
  } else {
    next.preview = parsedPreview;
    if (next.repos.length === 1) {
      next.repos[0] = { ...next.repos[0]!, preview: parsedPreview };
    }
  }
  appendEvent(
    next,
    "host",
    "preview_updated",
    next.preview?.url
      ? `预览就绪 (${next.preview.source})：${next.preview.url}`
      : `预览状态：${parsedPreview.status}${parsedPreview.note ? `（${parsedPreview.note}）` : ""}`,
    nowIso,
  );
  return next;
}

export function recordStagingDeployment(
  run: FactoryRun,
  deployment: FactoryPreview,
  stagingEnvId: string,
  stagingEnvName: string,
  nowIso: string,
  repoDeployments?: Readonly<Record<string, FactoryPreview>>,
): FactoryRun {
  if (run.phase === "canceled") {
    throw new Error("已放弃的任务不能发布到 Staging 环境");
  }
  if (run.phase !== "review" && run.phase !== "done") {
    throw new Error("仅验收就绪或已完成的稳定版本才能发布到 Staging 环境");
  }
  const parsed = FactoryPreviewSchema.parse(deployment);
  const next = cloneNext(run, nowIso);
  next.stagingEnvId = stagingEnvId;
  next.stagingEnvName = stagingEnvName;
  if (repoDeployments && next.repos.length > 0) {
    next.repos = next.repos.map((repo) => {
      const rd = repoDeployments[repo.projectId];
      return rd ? { ...repo, stagingDeployment: FactoryPreviewSchema.parse(rd) } : repo;
    });
    next.stagingDeployment = selectPrimaryPreview(next.repos, "stagingDeployment", parsed);
  } else {
    next.stagingDeployment = parsed;
    if (next.repos.length === 1) {
      next.repos[0] = { ...next.repos[0]!, stagingDeployment: parsed };
    }
  }
  appendEvent(
    next,
    "host",
    "staging_deployed",
    next.stagingDeployment?.url
      ? `Staging (${stagingEnvName}) 发布成功：${next.stagingDeployment.url}`
      : `Staging (${stagingEnvName}) 状态：${parsed.status}${parsed.note ? `（${parsed.note}）` : ""}`,
    nowIso,
  );
  return next;
}

export function recordItemProgress(run: FactoryRun, input: unknown, nowIso: string): FactoryRun {
  const progress = FactoryItemProgressSchema.parse(input);
  const next = cloneNext(run, nowIso);
  const item = next.plan?.items?.find(entry => entry.state === "pending");
  if (run.phase !== "build" || run.status !== "running" || run.activeSlot !== "builder" || !item || item.id !== progress.id)
    throw new Error("只能报告当前必做项进度，禁止增项或跳项");
  item.detail = progress.detail;
  if (progress.ready) item.state = "ready";
  appendEvent(next, "builder", "item_progress", item.id + " " + progress.detail, nowIso);
  return next;
}

export function recordBuild(
  run: FactoryRun,
  buildReport: FactoryBuildReport,
  nowIso: string,
): FactoryRun {
  assertNotTerminal(run);
  if (run.phase !== "build" || run.status !== "running" || run.activeSlot !== "builder") {
    throw new Error(`当前状态（${run.phase}/${run.status}/${run.activeSlot ?? "none"}）不能提交开发结果`);
  }
  const parsed = FactoryBuildReportSchema.parse(buildReport);
  const next = cloneNext(run, nowIso);
  next.build = parsed;
  for (const item of next.plan?.items ?? []) item.state = "ready";
  delete next.reviewShards;
  delete next.reviewBaselineFingerprints;
  delete next.permissionWaitingAgentIds;
  delete next.advisorReport;
  next.phase = "build";
  next.status = "running";
  next.activeSlot = "reviewer";
  next.activeAgentId = null;
  next.lastError = null;
  appendEvent(next, "builder", "build_submitted", `提交开发结果：${parsed.summary}`, nowIso);
  return next;
}

export function startEvidenceReview(run: FactoryRun, revision: number, nowIso: string, actor: "user" | "host" = "user"): FactoryRun {
  assertExpectedRevision(run, revision);
  if (!canSupplementEvidence(run)) throw new Error("仅允许对无代码阻断、验证不足的空闲任务补证");
  const next = cloneNext(run, nowIso);
  next.phase = "build";
  next.status = "running";
  next.activeSlot = "reviewer";
  next.activeAgentId = null;
  next.evidenceOnly = true;
  if (next.botEvidence) {
    delete next.botEvidence.fingerprints;
    delete next.botEvidence.owner;
  }
  delete next.reviewShards;
  delete next.reviewBaselineFingerprints;
  delete next.permissionWaitingAgentIds;
  for (const item of next.plan?.items ?? []) {
    if (item.state === "reviewing") item.state = "ready";
  }
  next.stopAt = "preview";
  next.autoMergePr = false;
  next.lastError = null;
  appendEvent(next, actor, "evidence_requested", "仅补证复核，保留实现和检查记录，停在预览", nowIso);
  return next;
}

export function recordReview(
  run: FactoryRun,
  reviewReport: FactoryReviewReport,
  nowIso: string,
  observedFiles = run.diffStats?.files.map(file => file.path) ?? [],
): FactoryRun {
  assertNotTerminal(run);
  if (run.phase !== "build" || run.status !== "running" || run.activeSlot !== "reviewer") {
    throw new Error(`当前状态（${run.phase}/${run.status}/${run.activeSlot ?? "none"}）不能提交复核结果`);
  }
  const parsed = FactoryReviewReportSchema.parse(reviewReport);
  const next = cloneNext(run, nowIso);
  delete next.remoteActivity;
  delete next.permissionWaitingAgentIds;
  const dispatch = run.dispatches?.findLast(item => item.executionId === run.slotExecution?.id);
  if (dispatch?.advisory) {
    next.advisorReport = parsed;
    next.activeAgentId = null;
    appendEvent(next, "reviewer", "advisor_reviewed", `顾问复核：${parsed.summary}，继续独立复核`, nowIso);
    return next;
  }
  delete next.evidenceOnly;
  if (next.botEvidence) delete next.botEvidence.fingerprints;
  delete next.reviewBaselineFingerprints;
  next.review = parsed;
  if (run.advisorReport) {
    next.review.blockers = [...new Set([...run.advisorReport.blockers, ...parsed.blockers])];
    if (next.review.blockers.length && next.review.verdict === "approved") {
      next.review.verdict = "rework";
      next.review.summary = "顾问阻断项尚未关闭：" + run.advisorReport.summary;
      delete next.review.failureKind;
    }
    next.review.unverified = [...new Set([...run.advisorReport.unverified, ...parsed.unverified])];
    next.review.advisories = [...new Set([...run.advisorReport.advisories, ...parsed.advisories])];
  }
  next.lastError = null;
  const result = next.review;
  checkCoverage(next, result, observedFiles);
  if (result.verdict === "rework" && result.blockers.length > 0 && !run.evidenceOnly && run.reworkRound < run.maxRework) {
    next.reworkRound = run.reworkRound + 1;
    next.phase = "build";
    next.status = "running";
    next.activeSlot = "builder";
    next.activeAgentId = null;
    appendEvent(
      next,
      "reviewer",
      "review_rework",
      `发现 ${result.blockers.length} 项阻断问题，自动返工（第 ${next.reworkRound}/${next.maxRework} 轮）：${result.summary}`,
      nowIso,
    );
    return next;
  }
  next.phase = "review";
  next.status = "ready";
  next.activeSlot = null;
  next.activeAgentId = null;
  if (!next.preview && !next.remoteDelivery?.length) next.previewPending = true;
  if (
    run.executionKind === "git-code" &&
    run.checkRuns.length === 0 &&
    !next.review.unverified.includes(NO_CHECK_RUNS_UNVERIFIED_NOTE)
  ) {
    next.review = {
      ...next.review,
      unverified: [...next.review.unverified, NO_CHECK_RUNS_UNVERIFIED_NOTE],
    };
  }
  const gap = getVerificationBlockReason(next);
  if (gap) for (const item of next.plan?.items ?? []) if (item.state === "verified") item.state = "ready";
  const hitCap = result.verdict === "rework" && result.blockers.length > 0;
  appendEvent(
    next,
    "reviewer",
    hitCap ? "review_cap_reached" : "review_ready",
    hitCap && run.evidenceOnly ? "补证发现代码阻断，等待人工处理" : hitCap
      ? `已达自动返工上限（${run.reworkRound}/${run.maxRework}），转交人工验收裁决：${result.summary}`
      : gap ? `复核已结束，验证未通过：${gap}`.slice(0, 450)
      : `独立复核通过，等待验收交付：${result.summary}`,
    nowIso,
  );
  return next;
}

export type ReviewShardSpec = {
  id: string;
  executionId: string;
  itemIds: readonly string[];
};

function cancelInFlightShardsInPlace(run: FactoryRun, nowIso: string, reason?: string): boolean {
  let changed = false;
  if (run.reviewShards) {
    const trimmed = reason?.trim() || null;
    for (const shard of run.reviewShards) {
      if (shard.status === "queued" || shard.status === "running") {
        shard.status = "canceled";
        shard.finishedAt = nowIso;
        if (trimmed) shard.error = trimmed;
        changed = true;
      }
    }
  }
  for (const item of run.plan?.items ?? []) {
    if (item.state === "reviewing") {
      item.state = "ready";
      changed = true;
    }
  }
  return changed;
}

function nextRunningShardAgentId(shards: readonly FactoryReviewShard[] | undefined): string | null {
  return shards?.find((shard) => shard.status === "running" && shard.agentId)?.agentId ?? null;
}

function prefixShardBlocker(itemIds: readonly string[], blocker: string): string {
  const trimmed = blocker.trim();
  if (!trimmed) return "";
  if (itemIds.some((id) => trimmed.includes(id))) return trimmed;
  return `[${itemIds.join(",")}] ${trimmed}`;
}

function clampScopeText(value: string | null | undefined, fallback: string): string {
  const trimmed = value?.trim();
  const text = trimmed && trimmed.length > 0 ? trimmed : fallback;
  return text.slice(0, 4000);
}

export function initParallelReviewShards(
  run: FactoryRun,
  shards: readonly ReviewShardSpec[],
  nowIso: string,
  options?: { reuseCompleted?: boolean },
): FactoryRun {
  assertNotTerminal(run);
  if (run.phase !== "build" || run.status !== "running" || run.activeSlot !== "reviewer") {
    throw new Error(`当前状态（${run.phase}/${run.status}/${run.activeSlot ?? "none"}）无法初始化并行复核分片`);
  }
  const planItems = run.plan?.items ?? [];
  if (planItems.length === 0 || shards.length === 0) {
    throw new Error("并行复核分片不能为空");
  }
  const planItemIds = new Set(planItems.map((item) => item.id));
  const next = cloneNext(run, nowIso);
  const preserved: FactoryReviewShard[] = options?.reuseCompleted
    ? (next.reviewShards ?? []).filter(
        (shard) =>
          shard.requirementRevision === next.requirementRevision &&
          shard.reworkRound === next.reworkRound &&
          shard.received &&
          (shard.status === "approved" || shard.status === "rework"),
      )
    : [];
  const coveredIds = new Set(preserved.flatMap((shard) => shard.itemIds));
  const usedShardIds = new Set(preserved.map((shard) => shard.id));
  const created: FactoryReviewShard[] = [];
  for (const spec of shards) {
    const remainingIds = spec.itemIds.filter((id) => !coveredIds.has(id));
    if (remainingIds.length === 0) continue;
    for (const id of remainingIds) {
      if (!planItemIds.has(id)) {
        throw new Error(`分片包含未知必做项编号：${id}`);
      }
      coveredIds.add(id);
    }
    let shardId = spec.id.trim();
    if (!shardId || usedShardIds.has(shardId)) {
      let suffix = usedShardIds.size + 1;
      while (usedShardIds.has(`shard-${suffix}`)) suffix += 1;
      shardId = `shard-${suffix}`;
    }
    usedShardIds.add(shardId);
    created.push(
      FactoryReviewShardSchema.parse({
        id: shardId,
        executionId: spec.executionId,
        agentId: null,
        workspaceId: null,
        requirementRevision: next.requirementRevision,
        reworkRound: next.reworkRound,
        itemIds: remainingIds,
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
      }),
    );
  }
  const itemOrder = new Map(planItems.map((item, index) => [item.id, index]));
  const combined = [...preserved, ...created].sort(
    (a, b) => (itemOrder.get(a.itemIds[0]!) ?? 0) - (itemOrder.get(b.itemIds[0]!) ?? 0),
  );
  if (combined.length === 0) {
    throw new Error("未生成有效的并行复核分片");
  }
  const missingPlanItems = planItems.filter((item) => !coveredIds.has(item.id)).map((item) => item.id);
  if (missingPlanItems.length > 0) {
    throw new Error(`并行复核分片缺少必做项：${missingPlanItems.join("、")}`);
  }
  const queuedItemIds = new Set(created.flatMap((shard) => shard.itemIds));
  for (const item of next.plan?.items ?? []) {
    if (queuedItemIds.has(item.id)) {
      item.state = "ready";
    }
  }
  next.reviewShards = combined;
  next.activeAgentId = nextRunningShardAgentId(combined);
  appendEvent(
    next,
    "reviewer",
    "review_shards_initialized",
    preserved.length > 0
      ? `续跑并行复核：沿用已完成 ${preserved.length} 项，待复核 ${created.length} 个分片`
      : `已拆分为 ${combined.length} 个并行复核分片`,
    nowIso,
  );
  return next;
}

export function startReviewShard(
  run: FactoryRun,
  input: { shardId: string; executionId: string; agentId: string; dispatch?: FactoryDispatch },
  nowIso: string,
): FactoryRun {
  assertNotTerminal(run);
  if (run.phase !== "build" || run.status !== "running" || run.activeSlot !== "reviewer") {
    throw new Error(`当前状态（${run.phase}/${run.status}/${run.activeSlot ?? "none"}）无法启动复核分片`);
  }
  const next = cloneNext(run, nowIso);
  const shard = next.reviewShards?.find(
    (entry) => entry.id === input.shardId && entry.executionId === input.executionId,
  );
  if (!shard || shard.status !== "queued") {
    throw new Error(`未找到待启动的复核分片：${input.shardId}`);
  }
  shard.status = "running";
  shard.agentId = input.agentId;
  shard.workspaceId = next.workspaceId;
  shard.startedAt = nowIso;
  shard.finishedAt = null;
  shard.error = null;
  for (const item of next.plan?.items ?? []) {
    if (shard.itemIds.includes(item.id)) {
      item.state = "reviewing";
    }
  }
  next.slotAgentIds = { ...next.slotAgentIds, reviewer: input.agentId };
  if (next.permissionWaitingAgentIds && next.permissionWaitingAgentIds.length > 0) {
    next.activeAgentId = next.permissionWaitingAgentIds[0]!;
  } else if (!next.activeAgentId || !next.reviewShards?.some((entry) => entry.status === "running" && entry.agentId === next.activeAgentId)) {
    next.activeAgentId = input.agentId;
  }
  if (!next.leadAgentId) {
    next.leadAgentId = input.agentId;
  }
  if (input.dispatch) {
    const parsedDispatch = FactoryDispatchSchema.parse(input.dispatch);
    next.dispatches = [...(next.dispatches ?? []), parsedDispatch].slice(-60);
  }
  appendEvent(next, "reviewer", "agent_bound", `已分配会话 ${input.agentId}`, nowIso);
  return next;
}

export function recordReviewShard(
  run: FactoryRun,
  shardId: string,
  reviewReport: FactoryReviewReport,
  nowIso: string,
): FactoryRun {
  assertNotTerminal(run);
  if (run.phase !== "build" || run.status !== "running" || run.activeSlot !== "reviewer") {
    throw new Error(`当前状态（${run.phase}/${run.status}/${run.activeSlot ?? "none"}）不能提交分片复核结果`);
  }
  const parsed = FactoryReviewReportSchema.parse(reviewReport);
  const next = cloneNext(run, nowIso);
  const shard = next.reviewShards?.find((entry) => entry.id === shardId);
  if (!shard || shard.status !== "running" || shard.received) {
    throw new Error(`分片 ${shardId} 未处于运行中或已提交回执`);
  }
  validateShardCoverage(shard.itemIds, parsed);
  shard.received = true;
  shard.status = parsed.verdict;
  shard.verdict = parsed.verdict;
  shard.summary = parsed.summary;
  shard.blockers = parsed.blockers;
  shard.advisories = parsed.advisories;
  shard.unverified = parsed.unverified;
  if (parsed.scopeNotes !== undefined) shard.scopeNotes = parsed.scopeNotes;
  else delete shard.scopeNotes;
  if (parsed.failureKind !== undefined) shard.failureKind = parsed.failureKind;
  else delete shard.failureKind;
  if (parsed.coverage !== undefined) shard.coverage = parsed.coverage;
  else delete shard.coverage;
  shard.commitSha = parsed.commitSha;
  shard.finishedAt = nowIso;
  shard.error = null;
  const firstBlocker = parsed.blockers.find((entry) => entry.trim().length > 0);
  for (const item of next.plan?.items ?? []) {
    if (!shard.itemIds.includes(item.id)) continue;
    const evidence = parsed.coverage?.items.find((entry) => entry.id === item.id);
    if (parsed.verdict === "approved" && (evidence ? evidence.passed : true)) {
      item.state = parsed.unverified.length === 0 ? "verified" : "ready";
      if (evidence) item.detail = clampScopeText(evidence.evidence, "已核验");
    } else {
      item.state = "failed";
      item.detail = clampScopeText(evidence?.evidence ?? firstBlocker ?? parsed.summary, "分片复核未通过");
    }
  }
  removePermissionWaitingAgent(next, shard.agentId);
  if (next.permissionWaitingAgentIds && next.permissionWaitingAgentIds.length > 0) {
    next.activeAgentId = next.permissionWaitingAgentIds[0]!;
  } else if (next.activeAgentId === shard.agentId) {
    next.activeAgentId = nextRunningShardAgentId(next.reviewShards);
  }
  appendEvent(
    next,
    "reviewer",
    "review_shard_completed",
    `分片 ${shard.id}（${shard.itemIds.join("、")}）${parsed.verdict === "approved" ? "通过" : "需返工"}：${parsed.summary}`,
    nowIso,
  );
  return next;
}

export function failReviewShard(
  run: FactoryRun,
  shardId: string,
  error: string,
  nowIso: string,
): FactoryRun {
  assertNotTerminal(run);
  const existing = run.reviewShards?.find((entry) => entry.id === shardId);
  if (!existing || !["queued", "running"].includes(existing.status)) {
    return run;
  }
  const next = cloneNext(run, nowIso);
  const shard = next.reviewShards?.find((entry) => entry.id === shardId);
  if (!shard) return run;
  const detail = error.trim() || "分片复核失败";
  shard.status = "failed";
  shard.error = detail;
  shard.finishedAt = nowIso;
  for (const item of next.plan?.items ?? []) {
    if (shard.itemIds.includes(item.id) && item.state === "reviewing") {
      item.state = "failed";
      item.detail = clampScopeText(detail, "分片复核失败");
    }
  }
  removePermissionWaitingAgent(next, shard.agentId);
  if (next.permissionWaitingAgentIds && next.permissionWaitingAgentIds.length > 0) {
    next.activeAgentId = next.permissionWaitingAgentIds[0]!;
  } else if (next.activeAgentId === shard.agentId) {
    next.activeAgentId = nextRunningShardAgentId(next.reviewShards);
  }
  appendEvent(
    next,
    "reviewer",
    "review_shard_failed",
    `分片 ${shard.id}（${shard.itemIds.join("、")}）失败：${detail}`,
    nowIso,
  );
  return next;
}

export function cancelActiveReviewShards(
  run: FactoryRun,
  reason: string | undefined,
  nowIso: string,
): FactoryRun {
  assertNotTerminal(run);
  const hasActive = Boolean(
    run.reviewShards?.some((shard) => shard.status === "queued" || shard.status === "running") ||
      run.plan?.items?.some((item) => item.state === "reviewing") ||
      run.permissionWaitingAgentIds?.length,
  );
  if (!hasActive) return run;
  const next = cloneNext(run, nowIso);
  cancelInFlightShardsInPlace(next, nowIso, reason);
  delete next.permissionWaitingAgentIds;
  next.activeAgentId = null;
  const trimmed = reason?.trim();
  appendEvent(
    next,
    "host",
    "review_shards_canceled",
    trimmed ? `已中止并行复核分片：${trimmed}` : "已中止并行复核分片",
    nowIso,
  );
  return next;
}

export function finalizeParallelReview(
  run: FactoryRun,
  nowIso: string,
  observedFiles: readonly string[] = run.diffStats?.files.map((file) => file.path) ?? [],
  commitEvidence?: FactoryCommitEvidence,
): FactoryRun {
  assertNotTerminal(run);
  if (run.phase !== "build" || run.status !== "running" || run.activeSlot !== "reviewer") {
    throw new Error(`当前状态（${run.phase}/${run.status}/${run.activeSlot ?? "none"}）无法汇总并行复核结果`);
  }
  const rawShards = run.reviewShards ?? [];
  if (rawShards.length === 0) {
    throw new Error("缺少并行复核分片记录");
  }
  const incomplete = rawShards.filter(
    (shard) => !shard.received || (shard.status !== "approved" && shard.status !== "rework"),
  );
  if (incomplete.length > 0) {
    throw new Error(`仍有 ${incomplete.length} 个复核分片未完成`);
  }
  const planItems = run.plan?.items ?? [];
  const itemOrder = new Map(planItems.map((item, index) => [item.id, index]));
  const shards = [...rawShards].sort(
    (a, b) => (itemOrder.get(a.itemIds[0]!) ?? 0) - (itemOrder.get(b.itemIds[0]!) ?? 0),
  );
  const coverageById = new Map<string, NonNullable<FactoryReviewReport["coverage"]>["items"][number]>();
  const outsideScope: string[] = [];
  const blockers: string[] = [];
  const unverified: string[] = [];
  const advisories: string[] = [];
  const scopeNotes: FactoryReviewScopeNotes = [];
  const seenScopeNotes = new Set<string>();
  let failureKind: FactoryReviewReport["failureKind"];
  let commitSha: string | null = null;
  const failedItemIds: string[] = [];
  let firstApprovedSummary: string | null = null;
  let firstReworkSummary: string | null = null;

  for (const shard of shards) {
    if (!commitSha && shard.commitSha) commitSha = shard.commitSha;
    if (shard.verdict === "approved" && shard.summary && !firstApprovedSummary) {
      firstApprovedSummary = shard.summary;
    }
    if (shard.verdict === "rework") {
      for (const id of shard.itemIds) {
        if (!failedItemIds.includes(id)) failedItemIds.push(id);
      }
      if (shard.summary && !firstReworkSummary) firstReworkSummary = shard.summary;
      if (shard.failureKind === "reasoning") {
        failureKind = "reasoning";
      } else if (!failureKind && shard.failureKind) {
        failureKind = shard.failureKind;
      }
    }
    for (const entry of shard.coverage?.items ?? []) {
      if (!coverageById.has(entry.id)) {
        coverageById.set(entry.id, entry);
      }
      if (!entry.passed && !failedItemIds.includes(entry.id)) {
        failedItemIds.push(entry.id);
      }
    }
    if (shard.verdict === "rework") {
      const reworkEvidence = clampScopeText(
        shard.blockers.find((entry) => entry.trim().length > 0) ?? shard.summary,
        "分片复核要求返工",
      );
      for (const id of shard.itemIds) {
        const existing = coverageById.get(id);
        if (!existing) {
          coverageById.set(id, { id, evidence: reworkEvidence, files: [], passed: false });
        } else if (existing.passed && (shard.coverage?.outsideScope.length ?? 0) === 0) {
          coverageById.set(id, { ...existing, passed: false });
        }
      }
    }
    for (const item of shard.coverage?.outsideScope ?? []) {
      const trimmed = item.trim().slice(0, 4000);
      if (trimmed && !outsideScope.includes(trimmed)) outsideScope.push(trimmed);
    }
    for (const blocker of shard.blockers) {
      const formatted = prefixShardBlocker(shard.itemIds, blocker);
      if (formatted && !blockers.includes(formatted)) blockers.push(formatted);
    }
    for (const gap of shard.unverified) {
      const trimmed = gap.trim();
      if (trimmed && !unverified.includes(trimmed)) unverified.push(trimmed);
    }
    for (const note of shard.advisories) {
      const trimmed = note.trim();
      if (trimmed && !advisories.includes(trimmed)) advisories.push(trimmed);
    }
    for (const note of shard.scopeNotes ?? []) {
      const key = `${note.kind}\0${note.detail}`;
      if (!seenScopeNotes.has(key) && scopeNotes.length < 4) {
        seenScopeNotes.add(key);
        scopeNotes.push(note);
      }
    }
  }

  const orderedCoverageItems = [...coverageById.values()].sort(
    (a, b) => (itemOrder.get(a.id) ?? 0) - (itemOrder.get(b.id) ?? 0),
  );
  const coverage = orderedCoverageItems.length > 0 || outsideScope.length > 0
    ? { items: orderedCoverageItems, outsideScope }
    : undefined;

  if (outsideScope.length > 0) {
    const scopeBlocker = `存在越界改动：${outsideScope.join("；")}`;
    if (!blockers.includes(scopeBlocker)) blockers.push(scopeBlocker);
  }
  const missingFiles = findUnassignedDiffFiles(run, coverage, observedFiles);
  if (missingFiles.length > 0) {
    for (const file of missingFiles) {
      const clamped = file.trim().slice(0, 4000);
      if (clamped && !outsideScope.includes(clamped)) outsideScope.push(clamped);
    }
    const missingBlocker = `存在未归属任何必做项的改动文件：${missingFiles.join("、")}`;
    if (!blockers.includes(missingBlocker)) blockers.push(missingBlocker);
    if (!failureKind) failureKind = "implementation";
  }

  const aggregatedCoverage = coverage
    ? { items: orderedCoverageItems, outsideScope }
    : outsideScope.length > 0
      ? { items: [], outsideScope }
      : undefined;

  const hasReworkShard = shards.some((shard) => shard.verdict === "rework");
  if (hasReworkShard && blockers.length === 0) {
    blockers.push(firstReworkSummary ?? "分片复核要求返工");
  }
  const verdict = blockers.length > 0 || hasReworkShard ? "rework" : "approved";
  const summary = verdict === "approved"
    ? `并行复核通过（${shards.length}/${shards.length} 项）${firstApprovedSummary ? `：${firstApprovedSummary}` : ""}`.slice(0, 120)
    : `并行复核发现 ${blockers.length} 项阻断${failedItemIds.length > 0 ? `（${failedItemIds.join("、")}）` : ""}${firstReworkSummary ? `：${firstReworkSummary}` : ""}`.slice(0, 120);

  const next = cloneNext(run, nowIso);
  delete next.remoteActivity;
  delete next.evidenceOnly;
  delete next.permissionWaitingAgentIds;
  delete next.reviewBaselineFingerprints;
  let mergedReport = FactoryReviewReportSchema.parse({
    verdict,
    summary,
    blockers,
    advisories,
    unverified,
    ...(scopeNotes.length > 0 ? { scopeNotes } : {}),
    ...(verdict === "rework" && failureKind ? { failureKind } : {}),
    ...(aggregatedCoverage ? { coverage: aggregatedCoverage } : {}),
    ...(commitEvidence && Object.keys(commitEvidence).length > 0 ? { commitEvidence } : {}),
    commitSha: commitSha ?? run.build?.commitSha ?? null,
    at: nowIso,
  });

  if (run.advisorReport) {
    const mergedBlockers = [...new Set([...run.advisorReport.blockers, ...mergedReport.blockers])];
    const mergedUnverified = [...new Set([...run.advisorReport.unverified, ...mergedReport.unverified])];
    const mergedAdvisories = [...new Set([...run.advisorReport.advisories, ...mergedReport.advisories])];
    const forcedRework = mergedBlockers.length > 0 && mergedReport.verdict === "approved";
    mergedReport = FactoryReviewReportSchema.parse({
      ...mergedReport,
      verdict: forcedRework ? "rework" : mergedReport.verdict,
      summary: forcedRework ? `顾问阻断项尚未关闭：${run.advisorReport.summary}` : mergedReport.summary,
      blockers: mergedBlockers,
      unverified: mergedUnverified,
      advisories: mergedAdvisories,
      ...(forcedRework ? { failureKind: undefined } : {}),
    });
  }

  next.review = mergedReport;
  next.lastError = null;
  const willRework =
    mergedReport.verdict === "rework" &&
    mergedReport.blockers.length > 0 &&
    !run.evidenceOnly &&
    run.reworkRound < run.maxRework;
  checkCoverage(next, mergedReport, [...observedFiles], {
    keepFailedState: !willRework && mergedReport.verdict === "rework",
  });

  if (willRework) {
    next.reworkRound = run.reworkRound + 1;
    next.phase = "build";
    next.status = "running";
    next.activeSlot = "builder";
    next.activeAgentId = null;
    appendEvent(
      next,
      "reviewer",
      "review_rework",
      `发现 ${mergedReport.blockers.length} 项阻断问题，自动返工（第 ${next.reworkRound}/${next.maxRework} 轮）：${mergedReport.summary}`,
      nowIso,
    );
    return next;
  }

  next.phase = "review";
  next.status = "ready";
  next.activeSlot = null;
  next.activeAgentId = null;
  if (!next.preview && !next.remoteDelivery?.length) next.previewPending = true;
  if (
    run.executionKind === "git-code" &&
    run.checkRuns.length === 0 &&
    !next.review.unverified.includes(NO_CHECK_RUNS_UNVERIFIED_NOTE)
  ) {
    next.review = {
      ...next.review,
      unverified: [...next.review.unverified, NO_CHECK_RUNS_UNVERIFIED_NOTE],
    };
  }
  const gap = getVerificationBlockReason(next);
  if (gap) {
    for (const item of next.plan?.items ?? []) {
      if (item.state === "verified") item.state = "ready";
    }
  }
  const hitCap = mergedReport.verdict === "rework" && mergedReport.blockers.length > 0;
  appendEvent(
    next,
    "reviewer",
    hitCap ? "review_cap_reached" : "review_ready",
    hitCap
      ? `已达自动返工上限（${run.reworkRound}/${run.maxRework}），转交人工验收裁决：${mergedReport.summary}`
      : gap
        ? `复核已结束，验证未通过：${gap}`.slice(0, 450)
        : `并行独立复核通过，等待验收交付：${mergedReport.summary}`,
    nowIso,
  );
  return next;
}

export function requestChangesFromReview(
  run: FactoryRun,
  expectedRevision: number,
  feedback: string,
  selectedAdvisories: readonly string[],
  nowIso: string,
): FactoryRun {
  assertExpectedRevision(run, expectedRevision);
  assertNotTerminal(run);
  assertNotMerged(run);
  if (run.phase !== "review" || !["ready", "interrupted", "failed"].includes(run.status)) {
    throw new Error(`当前状态（${run.phase}/${run.status}）无法发起修改`);
  }
  const trimmedFeedback = feedback.trim();
  const advisories = selectedAdvisories.map((item) => item.trim()).filter((item) => item.length > 0);
  if (!trimmedFeedback && advisories.length === 0) {
    throw new Error("请填写修改意见或勾选至少一条建议");
  }
  const next = cloneNext(run, nowIso);
  next.requirementRevision = (run.requirementRevision ?? 1) + 1;
  applyUserChange(next, trimmedFeedback, advisories);
  invalidateStaleEvidence(next);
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

export function changeConversationRequirement(
  run: FactoryRun,
  expectedRevision: number,
  feedback: string,
  nowIso: string,
): FactoryRun {
  assertExpectedRevision(run, expectedRevision);
  assertNotTerminal(run);
  assertNotMerged(run);
  const allowedInBuild =
    run.phase === "build" && ["running", "interrupted", "failed"].includes(run.status);
  const allowedInReview =
    run.phase === "review" && ["ready", "interrupted", "failed"].includes(run.status);
  if (!allowedInBuild && !allowedInReview) {
    throw new Error(`当前状态（${run.phase}/${run.status}）无法发起需求变更`);
  }
  const trimmed = feedback.trim();
  if (!trimmed) {
    throw new Error("请提供需求变更说明");
  }
  const next = cloneNext(run, nowIso);
  next.requirementRevision = (run.requirementRevision ?? 1) + 1;
  applyUserChange(next, trimmed);
  invalidateStaleEvidence(next);
  next.phase = "build";
  next.status = "running";
  next.reworkRound = 0;
  next.activeSlot = "builder";
  next.activeAgentId = null;
  next.lastError = null;
  appendEvent(
    next,
    "user",
    "requirement_changed",
    `需求变更（v${next.requirementRevision}）：${trimmed}`,
    nowIso,
  );
  return next;
}

export function completeDelivery(
  run: FactoryRun,
  expectedRevision: number,
  delivery: FactoryDelivery,
  nowIso: string,
  options?: CompleteDeliveryOptions,
): FactoryRun {
  assertExpectedRevision(run, expectedRevision);
  assertNotTerminal(run);
  if (
    (!options?.allowExternalClosure && run.phase !== "review") ||
    (options?.allowExternalClosure
      ? run.status === "running"
      : !["ready", "interrupted", "failed"].includes(run.status))
  ) {
    throw new Error(`当前状态（${run.phase}/${run.status}）无法完成交付`);
  }
  const parsed = FactoryDeliverySchema.parse(delivery);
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
  next.remoteActivity = undefined;
  if (parsed.repos && parsed.repos.length > 0 && next.repos.length > 0) {
    const byProject = new Map(parsed.repos.map((item) => [item.projectId, item]));
    next.repos = next.repos.map((repo) => {
      const delivered = byProject.get(repo.projectId);
      if (!delivered) return repo;
      return {
        ...repo,
        prUrl: delivered.prUrl ?? repo.prUrl,
        prNumber: delivered.prNumber ?? repo.prNumber,
        prPlatform: delivered.prPlatform ?? repo.prPlatform,
        merged: delivered.merged ?? repo.merged,
        remoteBranchDeleted: delivered.remoteBranchDeleted ?? repo.remoteBranchDeleted,
        worktreeCleaned: delivered.worktreeCleaned || repo.worktreeCleaned,
        workspaceArchived: delivered.workspaceArchived ?? repo.workspaceArchived,
        previewReleased: delivered.previewReleased ?? repo.previewReleased,
      };
    });
  }
  next.phase = "done";
  next.status = "done";
  next.activeSlot = null;
  next.activeAgentId = null;
  next.lastError = null;
  delete next.permissionWaitingAgentIds;
  delete next.reviewBaselineFingerprints;
  next.completedAt = nowIso;
  cancelInFlightShardsInPlace(next, nowIso);
  appendEvent(next, "user", "delivery_completed", parsed.summary, nowIso);
  return next;
}

export function discardRun(
  run: FactoryRun,
  expectedRevision: number,
  reason: string | undefined,
  nowIso: string,
): FactoryRun {
  assertExpectedRevision(run, expectedRevision);
  assertNotTerminal(run);
  const next = cloneNext(run, nowIso);
  next.phase = "canceled";
  next.status = "canceled";
  delete next.remoteActivity;
  delete next.permissionWaitingAgentIds;
  delete next.reviewBaselineFingerprints;
  next.activeSlot = null;
  next.activeAgentId = null;
  next.completedAt = nowIso;
  const trimmed = reason?.trim();
  cancelInFlightShardsInPlace(next, nowIso, trimmed);
  appendEvent(next, "user", "run_discarded", trimmed ? `已放弃任务：${trimmed}` : "已放弃任务", nowIso);
  return next;
}

export function pauseRun(
  run: FactoryRun,
  expectedRevision: number,
  note: string | undefined,
  nowIso: string,
): FactoryRun {
  assertExpectedRevision(run, expectedRevision);
  assertNotTerminal(run);
  if (run.status !== "running") {
    throw new Error(`当前状态（${run.status}）无法暂停`);
  }
  const next = cloneNext(run, nowIso);
  next.status = "interrupted";
  next.activeSlot = run.activeSlot ?? defaultSlotForPhase(run);
  next.activeAgentId = null;
  delete next.permissionWaitingAgentIds;
  const trimmed = note?.trim();
  cancelInFlightShardsInPlace(next, nowIso, trimmed ? `已暂停：${trimmed}` : "用户暂停执行");
  appendEvent(next, "user", "run_paused", trimmed ? `已暂停：${trimmed}` : "用户暂停执行", nowIso);
  return next;
}

export function markInterrupted(
  run: FactoryRun,
  reason: string,
  nowIso: string,
): FactoryRun {
  assertNotTerminal(run);
  if (run.status !== "running") {
    throw new Error(`当前状态（${run.status}）无需标记中断`);
  }
  const next = cloneNext(run, nowIso);
  next.status = "interrupted";
  next.activeSlot = run.activeSlot ?? defaultSlotForPhase(run);
  next.activeAgentId = null;
  delete next.permissionWaitingAgentIds;
  next.lastError = reason.trim() || "服务重启导致任务中断，可一键续跑";
  appendEvent(next, "host", "run_interrupted", next.lastError, nowIso);
  return next;
}

export type ReconciledPrEvidence = {
  platform: FactoryPrPlatform;
  prNumber: number;
  prUrl: string;
  branch: string;
  targetBranch: string;
  baseSha: string;
  headSha: string;
  commitCount: number;
  changedFiles: readonly string[];
  mergeStateStatus: string | null;
  ciState: "passed" | "pending" | "failed" | "unknown";
  ciSummary: string;
  reviewDecision: string | null;
  gaps: readonly string[];
};

export function isServiceInterruptedRun(run: FactoryRun): boolean {
  if (run.status !== "interrupted") return false;
  if (isFactoryTerminalPhase(run.phase)) return false;
  const source = interruptionSource(run);
  return source ? source === "host" : Boolean(run.lastError?.trim());
}

export function reconcileInterruptedPr(
  run: FactoryRun,
  evidence: ReconciledPrEvidence,
  nowIso: string,
): FactoryRun {
  assertNotTerminal(run);
  assertNotMerged(run);
  if (run.phase === "review" && run.status === "ready") {
    const samePr =
      run.prNumber === evidence.prNumber &&
      run.prUrl === evidence.prUrl &&
      run.prPlatform === evidence.platform;
    const sameCommit = run.build?.commitSha?.toLowerCase() === evidence.headSha.toLowerCase();
    const alreadyReconciled = run.events.some((event) => event.kind === "pr_reconciled");
    if (samePr && sameCommit && alreadyReconciled && run.autopilot === false && run.autoMergePr === false) {
      return run;
    }
  }
  if (run.status !== "interrupted") {
    throw new Error(`当前状态（${run.phase}/${run.status}）无法执行中断 PR 对账`);
  }
  const next = cloneNext(run, nowIso);
  next.phase = "review";
  next.status = "ready";
  next.activeSlot = null;
  next.activeAgentId = null;
  next.lastError = null;
  next.review = null;
  cancelInFlightShardsInPlace(next, nowIso);
  delete next.reviewShards;
  delete next.reviewBaselineFingerprints;
  delete next.permissionWaitingAgentIds;
  next.delivery = null;
  next.autopilot = false;
  next.autoMergePr = false;
  if (next.stopAt === "merge") {
    next.stopAt = "pr";
  }
  next.prPlatform = evidence.platform;
  next.prNumber = evidence.prNumber;
  next.prUrl = evidence.prUrl;
  next.branch = evidence.branch;
  if (next.repos.length === 1) {
    next.repos = [
      {
        ...next.repos[0]!,
        branch: evidence.branch,
        prPlatform: evidence.platform,
        prNumber: evidence.prNumber,
        prUrl: evidence.prUrl,
        merged: false,
      },
    ];
  }
  const shortHead = evidence.headSha.slice(0, 7);
  const shortBase = evidence.baseSha.slice(0, 7);
  if (!run.build || run.build.commitSha?.toLowerCase() !== evidence.headSha.toLowerCase()) {
    next.build = FactoryBuildReportSchema.parse({
      summary: `已通过中断只读对账关联既有 PR #${evidence.prNumber}（${shortHead}），缺失原始 submitBuild 回执`,
      changedFiles: evidence.changedFiles
        .map((item) => item.trim())
        .filter((item) => item.length > 0)
        .slice(0, 200),
      commitSha: evidence.headSha,
      at: nowIso,
    });
  }
  const reviewLabel =
    evidence.reviewDecision && evidence.reviewDecision.trim().length > 0
      ? evidence.reviewDecision.trim()
      : "无正式评审";
  const mergeStateLabel =
    evidence.mergeStateStatus && evidence.mergeStateStatus.trim().length > 0
      ? evidence.mergeStateStatus.trim()
      : "UNKNOWN";
  const gapsText = evidence.gaps.length > 0 ? `；缺项：${evidence.gaps.join("；")}` : "";
  appendEvent(
    next,
    "host",
    "pr_reconciled",
    `中断只读对账命中 ${evidence.platform} PR #${evidence.prNumber}（${evidence.prUrl}）：分支 ${evidence.branch} -> ${evidence.targetBranch}，基线 ${shortBase} -> HEAD ${shortHead}（${evidence.commitCount} 个新提交），状态 OPEN/${mergeStateLabel}，CI：${evidence.ciSummary}，评审：${reviewLabel}${gapsText}`,
    nowIso,
  );
  appendEvent(
    next,
    "host",
    "pr_ready",
    `已关联既有 PR #${evidence.prNumber} 并停在人工复核安全状态（未自动推送或合并，未虚构独立复核或已合并）`,
    nowIso,
  );
  return FactoryRunSchema.parse(next);
}

export function recordReconcileHold(
  run: FactoryRun,
  reason: string,
  summary: string,
  nowIso: string,
): FactoryRun {
  assertNotTerminal(run);
  if (run.status !== "interrupted") {
    return run;
  }
  const trimmedReason = reason.trim() || "unknown";
  const trimmedSummary = summary.trim() || "中断对账未通过校验，已保留现场请人工核对";
  const message = `中断对账保留（${trimmedReason}）：${trimmedSummary}`;
  const latestEvent = run.events[run.events.length - 1];
  if (
    run.lastError === message ||
    (latestEvent?.kind === "reconcile_held" && latestEvent.detail === message)
  ) {
    return run;
  }
  const next = cloneNext(run, nowIso);
  next.lastError = message;
  appendEvent(next, "host", "reconcile_held", message, nowIso);
  return FactoryRunSchema.parse(next);
}

export function resumeRun(
  run: FactoryRun,
  expectedRevision: number,
  note: string | undefined,
  nowIso: string,
): FactoryRun {
  assertExpectedRevision(run, expectedRevision);
  assertNotTerminal(run);
  if (run.status !== "interrupted") {
    throw new Error(`当前状态（${run.status}）无法续跑`);
  }
  if (run.recoveryPending) {
    throw new Error("任务仍在等待恢复核对，无法直接续跑");
  }
  const next = cloneNext(run, nowIso);
  next.lastError = null;
  next.activeAgentId = null;
  delete next.permissionWaitingAgentIds;
  if (run.phase === "review") {
    next.status = "ready";
    next.activeSlot = null;
  } else {
    next.status = "running";
    next.activeSlot = run.activeSlot ?? defaultSlotForPhase(run);
    if (next.activeSlot === "reviewer") {
      cancelInFlightShardsInPlace(next, nowIso);
    }
  }
  const trimmed = note?.trim();
  if (trimmed) next.recoveryLimits = appendConfirmedConstraints(next.recoveryLimits ?? [], [trimmed]);
  appendEvent(next, "user", "run_resumed", trimmed ? `续跑任务：${trimmed}` : "一键续跑任务", nowIso);
  return next;
}

export function failRun(
  run: FactoryRun,
  error: string,
  nowIso: string,
): FactoryRun {
  assertNotTerminal(run);
  const next = cloneNext(run, nowIso);
  next.status = "failed";
  next.activeSlot = run.activeSlot ?? defaultSlotForPhase(run);
  next.activeAgentId = null;
  next.lastError = error.trim() || "执行失败";
  delete next.permissionWaitingAgentIds;
  if (next.recoveryPending) {
    next.recoveryPending = false;
  }
  cancelInFlightShardsInPlace(next, nowIso, next.lastError);
  appendEvent(next, "host", "run_failed", next.lastError, nowIso);
  return next;
}

export type ExternalPrSyncUpdate = {
  projectId: string;
  prUrl: string;
  prNumber: number;
  platform: FactoryPrPlatform;
  branch?: string | null;
  targetBranch?: string | null;
  state: Exclude<FactoryPrState, "unknown">;
  merged: boolean;
  headSha?: string | null;
  mergeCommitSha?: string | null;
  headShaMismatch?: boolean;
};

export function applyExternalPrSync(
  run: FactoryRun,
  updates: readonly ExternalPrSyncUpdate[],
  nowIso: string,
): FactoryRun {
  if (isFactoryTerminalPhase(run.phase) || updates.length === 0) return run;
  const multiRepo = isMultiRepoRun(run);
  const repoTargets = getRunRepos(run);
  const byProject = new Map(updates.map((item) => [item.projectId, item]));
  const events: Array<{ kind: string; detail: string }> = [];
  let changed = false;

  const resolveMergedBy = (prev: { merged?: boolean; prMergedBy?: FactoryPrMergedBy } | null | undefined, merged: boolean): FactoryPrMergedBy | undefined => {
    if (!merged) return undefined;
    return prev?.prMergedBy ?? (prev?.merged ? "auto" : "external");
  };

  if (multiRepo) {
    const existingRepos = new Map((run.delivery?.repos ?? []).map((item) => [item.projectId, item]));
    const nextRepos: FactoryRepoDelivery[] = repoTargets.map((target) => {
      const prev = existingRepos.get(target.projectId);
      const upd = byProject.get(target.projectId);
      if (!upd) {
        return prev ?? {
          projectId: target.projectId,
          projectName: target.projectName,
          alias: target.alias,
          branch: target.branch,
          targetBranch: target.baseBranch ?? null,
          prUrl: target.prUrl,
          prPlatform: target.prPlatform ?? null,
          prNumber: target.prNumber ?? null,
          commitSha: null,
          merged: target.merged ?? false,
          worktreeCleaned: target.worktreeCleaned ?? false,
          summary: target.prNumber ? `PR #${target.prNumber}` : "待交付",
        };
      }
      const prevMerged = Boolean(prev?.merged ?? target.merged);
      const prevState: FactoryPrState | undefined = prev?.prState ?? (prevMerged ? "merged" : undefined);
      const nextMerged = prevMerged || upd.merged;
      const nextState: FactoryPrState = nextMerged ? "merged" : upd.state;
      const nextMergeSha = upd.mergeCommitSha ?? prev?.mergeCommitSha;
      const nextMergedBy = resolveMergedBy(prev ?? { merged: prevMerged }, nextMerged);
      const itemChanged =
        prevState !== nextState ||
        prevMerged !== nextMerged ||
        (prev?.prUrl ?? target.prUrl) !== upd.prUrl ||
        (prev?.prNumber ?? target.prNumber) !== upd.prNumber ||
        prev?.mergeCommitSha !== nextMergeSha ||
        prev?.prMergedBy !== nextMergedBy;
      if (itemChanged) {
        changed = true;
        if (!prevMerged && nextMerged) {
          events.push({
            kind: "pr_merged_externally",
            detail: `${target.alias}：检测到 PR #${upd.prNumber} 已在外部合并${upd.headShaMismatch ? "（远端 HEAD 与本地记录不一致，请核对后确认）" : ""}`,
          });
        } else if (prevState !== "closed" && nextState === "closed") {
          events.push({ kind: "pr_closed_externally", detail: `${target.alias}：检测到 PR #${upd.prNumber} 已在外部关闭（未合并）` });
        } else if (prevState === "closed" && (nextState === "open" || nextState === "draft")) {
          events.push({ kind: "pr_reopened", detail: `${target.alias}：检测到 PR #${upd.prNumber} 已重新打开` });
        }
      }
      return {
        projectId: target.projectId,
        projectName: prev?.projectName ?? target.projectName,
        alias: prev?.alias ?? target.alias,
        branch: prev?.branch ?? upd.branch ?? target.branch,
        targetBranch: prev?.targetBranch ?? upd.targetBranch ?? target.baseBranch ?? null,
        prUrl: upd.prUrl,
        prPlatform: upd.platform,
        prNumber: upd.prNumber,
        prState: nextState,
        ...(nextMergedBy ? { prMergedBy: nextMergedBy } : {}),
        prCheckedAt: nowIso,
        commitSha: prev?.commitSha ?? upd.headSha ?? null,
        ...(nextMergeSha ? { mergeCommitSha: nextMergeSha } : {}),
        skipped: prev?.skipped,
        merged: nextMerged,
        remoteBranchDeleted: prev?.remoteBranchDeleted ?? false,
        cleanup: prev?.cleanup,
        worktreeCleaned: prev?.worktreeCleaned ?? target.worktreeCleaned ?? false,
        workspaceArchived: prev?.workspaceArchived ?? target.workspaceArchived,
        previewReleased: prev?.previewReleased,
        summary: nextMerged
          ? `PR #${upd.prNumber} 已在外部合并（待确认收尾）`
          : nextState === "closed"
            ? `PR #${upd.prNumber} 已关闭（未合并）`
            : prev?.summary ?? `PR #${upd.prNumber}`,
      };
    });
    if (!changed) return run;
    const activeRepos = nextRepos.filter((item) => !item.skipped);
    const allMerged = activeRepos.length > 0 && activeRepos.every((item) => item.merged === true);
    const anyClosed = activeRepos.some((item) => item.prState === "closed" && !item.merged);
    const topState: FactoryPrState = allMerged ? "merged" : anyClosed ? "closed" : activeRepos.some((item) => item.prState === "draft") ? "draft" : "open";
    const mergedCount = activeRepos.filter((item) => item.merged === true).length;
    const next = cloneNext(run, nowIso);
    next.repos = next.repos.map((repo) => {
      const updated = nextRepos.find((item) => item.projectId === repo.projectId);
      return updated ? { ...repo, prUrl: updated.prUrl, prNumber: updated.prNumber ?? repo.prNumber, prPlatform: updated.prPlatform ?? repo.prPlatform, merged: updated.merged || repo.merged } : repo;
    });
    next.delivery = {
      mode: run.delivery?.mode ?? "push-pr",
      targetBranch: run.delivery?.targetBranch ?? null,
      prUrl: run.delivery?.prUrl ?? null,
      prPlatform: run.delivery?.prPlatform ?? null,
      prNumber: run.delivery?.prNumber ?? null,
      prState: topState,
      ...(allMerged ? { prMergedBy: resolveMergedBy(run.delivery, true) } : {}),
      prCheckedAt: nowIso,
      commitSha: run.delivery?.commitSha ?? null,
      merged: allMerged,
      remoteBranchDeleted: run.delivery?.remoteBranchDeleted ?? false,
      worktreeCleaned: run.delivery?.worktreeCleaned ?? false,
      repos: nextRepos,
      summary: allMerged
        ? `全部 ${mergedCount} 个仓库 PR 已合并（待确认收尾）`
        : anyClosed
          ? `存在已关闭未合并的 PR（已合并 ${mergedCount}/${activeRepos.length}）`
          : `已同步 PR 状态（已合并 ${mergedCount}/${activeRepos.length}）`,
      at: run.delivery?.at ?? nowIso,
    };
    for (const event of events) {
      appendEvent(next, "host", event.kind, event.detail, nowIso);
    }
    return next;
  }

  const upd = byProject.get(run.projectId) ?? updates[0]!;
  const prev = run.delivery;
  const prevMerged = Boolean(prev?.merged);
  const prevState: FactoryPrState | undefined = prev?.prState ?? (prevMerged ? "merged" : undefined);
  const nextMerged = prevMerged || upd.merged;
  const nextState: FactoryPrState = nextMerged ? "merged" : upd.state;
  const nextMergeSha = upd.mergeCommitSha ?? prev?.mergeCommitSha;
  const nextMergedBy = resolveMergedBy(prev, nextMerged);
  if (
    prevState === nextState &&
    prevMerged === nextMerged &&
    (prev?.prUrl ?? run.prUrl) === upd.prUrl &&
    (prev?.prNumber ?? run.prNumber) === upd.prNumber &&
    prev?.mergeCommitSha === nextMergeSha &&
    prev?.prMergedBy === nextMergedBy &&
    prev !== null
  ) {
    return run;
  }
  const next = cloneNext(run, nowIso);
  next.prUrl = upd.prUrl;
  next.prNumber = upd.prNumber;
  next.prPlatform = upd.platform;
  next.delivery = {
    mode: prev?.mode ?? "push-pr",
    targetBranch: prev?.targetBranch ?? upd.targetBranch ?? run.baseBranch ?? null,
    prUrl: upd.prUrl,
    prPlatform: upd.platform,
    prNumber: upd.prNumber,
    prState: nextState,
    ...(nextMergedBy ? { prMergedBy: nextMergedBy } : {}),
    prCheckedAt: nowIso,
    commitSha: prev?.commitSha ?? upd.headSha ?? run.build?.commitSha ?? null,
    ...(nextMergeSha ? { mergeCommitSha: nextMergeSha } : {}),
    merged: nextMerged,
    remoteBranchDeleted: prev?.remoteBranchDeleted ?? false,
    cleanup: prev?.cleanup,
    worktreeCleaned: prev?.worktreeCleaned ?? false,
    workspaceArchived: prev?.workspaceArchived,
    previewReleased: prev?.previewReleased,
    summary: nextMerged
      ? `PR #${upd.prNumber} 已在外部合并（待确认收尾）${upd.headShaMismatch ? "；远端 HEAD 与本地记录不一致" : ""}`
      : nextState === "closed"
        ? `PR #${upd.prNumber} 已在外部关闭（未合并）`
        : prev?.summary ?? `PR #${upd.prNumber}`,
    at: prev?.at ?? nowIso,
  };
  if (!prevMerged && nextMerged) {
    appendEvent(
      next,
      "host",
      "pr_merged_externally",
      `检测到 PR #${upd.prNumber} 已在外部合并${upd.headShaMismatch ? "（远端 HEAD 与本地记录不一致，请核对后确认）" : ""}`,
      nowIso,
    );
  } else if (prevState !== "closed" && nextState === "closed") {
    appendEvent(next, "host", "pr_closed_externally", `检测到 PR #${upd.prNumber} 已在外部关闭（未合并）`, nowIso);
  } else if (prevState === "closed" && (nextState === "open" || nextState === "draft")) {
    appendEvent(next, "host", "pr_reopened", `检测到 PR #${upd.prNumber} 已重新打开`, nowIso);
  }
  return next;
}

export function retryRun(
  run: FactoryRun,
  expectedRevision: number,
  note: string | undefined,
  nowIso: string,
  actor: "user" | "host" = "user",
): FactoryRun {
  assertExpectedRevision(run, expectedRevision);
  assertNotTerminal(run);
  if (run.status !== "failed" && run.status !== "interrupted") {
    throw new Error(`当前状态（${run.status}）无法重试`);
  }
  if (run.status === "interrupted" && run.recoveryPending) {
    throw new Error("任务仍在等待恢复核对，无法直接重试");
  }
  const next = cloneNext(run, nowIso);
  next.lastError = null;
  next.activeAgentId = null;
  delete next.permissionWaitingAgentIds;
  delete next.reviewBaselineFingerprints;
  if (next.recoveryPending) {
    next.recoveryPending = false;
  }
  if (run.phase === "review") {
    next.status = "ready";
    next.activeSlot = null;
  } else {
    next.status = "running";
    next.activeSlot = run.activeSlot ?? defaultSlotForPhase(run);
    if (next.activeSlot === "reviewer") {
      delete next.reviewShards;
      for (const item of next.plan?.items ?? []) {
        if (item.state === "reviewing" || item.state === "failed" || item.state === "verified") {
          item.state = "ready";
        }
      }
    } else if (next.activeSlot === "builder") {
      for (const item of next.plan?.items ?? []) {
        if (item.state === "reviewing" || item.state === "failed") item.state = "pending";
      }
    }
  }
  const trimmed = note?.trim();
  if (trimmed && actor === "user") next.recoveryLimits = appendConfirmedConstraints(next.recoveryLimits ?? [], [trimmed]);
  appendEvent(next, actor, "run_retried", trimmed ? `重试当前阶段：${trimmed}` : "重试当前阶段", nowIso);
  return next;
}
