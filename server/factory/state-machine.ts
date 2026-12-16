import { stopState } from "./handoff";
import { isDeepStrictEqual } from "node:util";
import {
  type MergeTarget,
  canCompleteLocalDelivery, canRejectRework, defaultFactoryName, legacyLookupFailure, manualCompleteTarget,
  pullRequest, reviewPullTarget, reviewStopped, reviewTarget,
  FACTORY_STAGE_IDS,
  FACTORY_STAGE_META,
  FACTORY_TEMPLATES,
  FactorySettingsSchema,
  factoryStartRunRpc,
  type FactoryAgentPermission,
  type FactoryControlRunInput,
  type FactoryGateKind,
  type FactoryIssuePlatform,
  type FactoryPreviewEnv,
  type FactoryReleaseStatus,
  type FactoryRepoVisibility,
  type FactoryResolveGateInput,
  type FactoryRole,
  type FactoryRoleAgent,
  type FactoryRun,
  type FactoryStageId,
  type FactoryStageRecord,
  type FactoryStartRunInput,
  type FactoryTestReport,
} from "../../shared/factory";
import { STAGE_SUCCESS_DECISIONS, isAutomatic, type AutomaticStage, type StageVerdict } from "./verdict";

export { manualCompleteTarget, reviewPullTarget, reviewTarget };

export type CreateFactoryRunInput = FactoryStartRunInput &
  Pick<FactoryRun, "id" | "workspaceName" | "projectName" | "cwd"> &
  Partial<Pick<FactoryRun, "providerAgentId" | "cleanupWorktreeOnClose">>;

export type RunIssueBinding = {
  platform: FactoryIssuePlatform | null;
  number: number;
  url: string | null;
  visibility?: FactoryRepoVisibility | null;
} & ({ created: true } | { created: false; expectedUrl: string });

export type IssueConfirmRequest = {
  host: string;
  slug: string;
  platform: FactoryIssuePlatform;
  visibility: FactoryRepoVisibility;
  title: string;
  body: string;
  summary: string;
};

export type StageAgentInfo = Omit<FactoryRoleAgent, "role" | "updatedAt"> &
  Partial<Pick<FactoryRoleAgent, "role" | "updatedAt">>;

export function getStageOwnerRole(run: FactoryRun, stageId: FactoryStageId): FactoryRole {
  return stageId === "implement" || stageId === "rework"
    ? run.implementerRole
    : FACTORY_STAGE_META[stageId].defaultRole;
}

function emptyStage(id: FactoryStageId): FactoryStageRecord {
  const { title, defaultRole } = FACTORY_STAGE_META[id];
  return {
    id, title, role: defaultRole, status: "pending", attempt: 0, reworkRound: 0,
    agentId: null, profileName: null, startedAt: null, finishedAt: null,
    summary: null, findings: [], error: null,
    artifacts: { changedFiles: [], verificationCommands: [], commitSha: null, prUrl: null, reviewUrl: null },
  };
}

function stage(run: FactoryRun, id = run.currentStageId): FactoryStageRecord {
  const record = run.stages.find(item => item.id === id);
  if (!record) throw new Error("Missing factory stage: " + id);
  return record;
}

function log(run: FactoryRun, event: string, detail: string) {
  run.history.push({
    id: run.id + ":" + run.history.length,
    at: run.updatedAt,
    stageId: run.currentStageId,
    role: run.currentRole,
    event,
    detail,
    agentId: run.activeAgentId,
    ...(run.activeAgentId && run.roleAgents[run.currentRole]?.termId && { termId: run.roleAgents[run.currentRole]?.termId }),
  });
}

function draft(run: FactoryRun, nowIso: string, runId = run.id): FactoryRun {
  if (runId !== run.id) throw new Error("Run ID mismatch");
  if (run.status === "completed" || run.status === "canceled") throw new Error("Run has ended");
  return { ...structuredClone(run), revision: run.revision + 1, updatedAt: nowIso };
}

function runningStage(run: FactoryRun, id: FactoryStageId): AutomaticStage {
  if (!isAutomatic(id) || id !== run.currentStageId || run.status !== "running" ||
      run.pendingGate || stage(run).status !== "running") {
    throw new Error("Stage is not running: " + id);
  }
  return id;
}

function setRoleStatus(run: FactoryRun, role: FactoryRole, status: string) {
  const existing = run.roleAgents[role];
  if (existing) run.roleAgents[role] = { ...existing, status, updatedAt: run.updatedAt };
}

function selectStage(run: FactoryRun, id: FactoryStageId, findings: string[] = []) {
  delete run.stoppedAttempt;
  delete run.detached;
  run.currentStageId = id;
  run.currentRole = getStageOwnerRole(run, id);
  run.activeAgentId = null;
  run.pendingGate = null;
  run.pendingPermission = null;
  const index = run.stages.findIndex(item => item.id === id);
  if (index < 0) throw new Error("Missing factory stage: " + id);
  const record = emptyStage(id);
  record.role = run.currentRole;
  record.attempt = run.stages[index].attempt;
  record.reworkRound = run.reworkCount;
  record.findings = [...findings];
  run.stages[index] = record;
  return record;
}

function start(run: FactoryRun, id: AutomaticStage, findings?: string[]) {
  const record = selectStage(run, id, findings);
  record.status = "running";
  record.startedAt = run.updatedAt;
  run.status = "running";
  log(run, "stage_started", record.title);
  return run;
}

export function intervene(run: FactoryRun, action: "hold" | "scope" | "specialist" | "redirect" | "retest",
  detail: string, findings: string[], at: string) {
  const next = draft(run, at);
  log(next, action === "redirect" ? "supplement" : action, detail);
  next.history.at(-1)!.explicitNote = true;
  if (action === "hold") {
    if (next.pendingGate) next.pendingGate.id = next.id + ":gate:" + next.history.length;
    return next;
  }
  if (action === "specialist") {
    next.specialist = { stage: next.currentStageId, design: stage(next, "design"), gate: next.pendingGate };
    return start(next, "design");
  }
  next.deliveryReport = null;
  next.reviewUrl = null;
  if (action === "scope") next.limitedFix = findings;
  else delete next.limitedFix;
  return start(next, action === "retest" ? "test" : action === "scope" || next.currentStageId === "rework" ? "rework" : "implement", findings);
}

export function restoreStoppedSpecialist(run: FactoryRun) {
  if (run.status === "paused" && run.stoppedAttempt && run.specialist && stage(run).status === "failed") {
    return finishSpecialist(run, "failed", stage(run).error ?? "专项复核失败");
  }
  return run;
}

function finishSpecialist(run: FactoryRun, outcome: string, detail: string) {
  const { stage: original, design, gate } = run.specialist!;
  log(run, outcome, "架构专项复核 · " + detail);
  run.stages[run.stages.findIndex(item => item.id === "design")] = design;
  delete run.specialist;
  run.currentStageId = original;
  run.currentRole = getStageOwnerRole(run, original);
  run.activeAgentId = null;
  run.pendingGate = gate;
  if (gate) {
    delete run.stoppedAttempt;
    gate.id = run.id + ":gate:" + run.history.length;
  } else run.stoppedAttempt = true;
  run.status = gate ? "waiting_gate" : "paused";
  return run;
}

function waitForGate(
  run: FactoryRun,
  kind: FactoryGateKind,
  nextStageId: AutomaticStage,
  title: string,
  summary: string,
) {
  run.status = "waiting_gate";
  run.activeAgentId = null;
  run.pendingPermission = null;
  run.pendingGate = {
    id: run.id + ":gate:" + run.history.length,
    kind, stageId: run.currentStageId, nextStageId, title, summary,
    createdAt: run.updatedAt,
    allowCleanupToggle: kind === "close",
  };
  log(run, "waiting_gate", title + "：" + summary);
  return run;
}

function advance(run: FactoryRun, id: AutomaticStage, summary: string, findings?: string[]) {
  if (run.gatePolicy !== "step-by-step") return start(run, id, findings);
  const record = selectStage(run, id, findings);
  record.status = "waiting_gate";
  return waitForGate(run, "stage_approval", id, "确认进入" + record.title, summary);
}

function mandatoryGate(run: FactoryRun, id: "release_gate" | "close_gate", summary: string) {
  const record = selectStage(run, id);
  record.status = "waiting_gate";
  record.startedAt = run.updatedAt;
  record.attempt++;
  return id === "release_gate"
    ? waitForGate(run, "release", "review", record.title, summary)
    : waitForGate(run, "close", "closing", record.title, summary);
}

export function createFactoryRun(input: CreateFactoryRunInput, nowIso: string): FactoryRun {
  const request = factoryStartRunRpc.input.parse(input);
  const defaults = FactorySettingsSchema.parse({});
  const templateId = request.templateId ?? defaults.defaultTemplateId;
  const template = FACTORY_TEMPLATES.find(item => item.id === templateId);
  if (!template) throw new Error("Unknown factory template");
  const title = request.title?.trim() || request.requirement.trim().split("\n")[0];
  const run: FactoryRun = {
    id: input.id,
    revision: 1,
    skippedCoreStages: [],
    workspaceId: request.workspaceId,
    workspaceName: input.workspaceName,
    projectName: input.projectName,
    cwd: input.cwd,
    factoryName: request.factoryName || defaultFactoryName({ ...input, title }),
    reviewLocalChecks: request.reviewLocalChecks ?? false,
    reviewStageActions: request.reviewLocalChecks === true && request.reviewStageActions === true &&
      (request.gatePolicy ?? defaults.defaultGatePolicy) === "strict-gates",
    title,
    requirement: request.requirement,
    templateId,
    gatePolicy: request.gatePolicy ?? defaults.defaultGatePolicy,
    status: "running",
    currentStageId: "intake",
    currentRole: "supervisor",
    activeAgentId: null,
    providerAgentId: input.providerAgentId ?? null,
    reworkCount: 0,
    maxAutoRework: request.maxAutoRework ?? defaults.maxAutoRework,
    implementerRole: "developer",
    skipDesign: template.skipDesignByDefault,
    acceptanceCriteria: [],
    designNotes: null,
    deliveryReport: null,
    prTitle: null,
    prBody: null,
    prUrl: null,
    reviewUrl: null,
    pendingGate: null,
    pendingPermission: null,
    stages: FACTORY_STAGE_IDS.map(emptyStage),
    roleAgents: {},
    history: [],
    createdAt: nowIso,
    updatedAt: nowIso,
    completedAt: null,
    cleanupWorktreeOnClose: input.cleanupWorktreeOnClose ?? defaults.cleanupWorktreeByDefault,
    issueCreationEnabled: request.createIssue ?? defaults.createIssueByDefault,
    issueTrackerMode: request.issueTrackerMode ?? defaults.issueTrackerMode,
    issuePlatform: null,
    requestedIssueNumber: request.issueNumber ?? null,
    issueNumber: request.issueNumber ?? null,
    issueUrl: null,
    issueRepoVisibility: null,
    issueDraftTitle: null,
    issueDraftBody: null,
    envTarget: request.envTarget ?? "auto",
    previewEnv: null,
    testReport: null,
    releaseStatus: null,
  };
  if (run.skipDesign) stage(run, "design").status = "skipped";
  return start(run, "intake");
}

export function canLookupIssue(run: FactoryRun, platform: FactoryIssuePlatform, expectedUrl: string) {
  if (!run.issueNumber || run.issueUrl !== null || stage(run, "close_gate").confirmedMerge ||
      (run.issuePlatform && run.issuePlatform !== platform) ||
      (run.issueTrackerMode !== "auto" && run.issueTrackerMode !== platform)) return false;
  if (run.requestedIssueNumber === undefined) {
    if (!run.history.some(entry => legacyLookupFailure(run, entry))) return false;
  } else if (run.issueNumber !== run.requestedIssueNumber) return false;
  return run.history.every(entry => {
    if (entry.event === "issue_lookup_failed") return entry.detail === expectedUrl;
    if (entry.event === "issue_bound") return legacyLookupFailure(run, entry);
    return entry.event !== "issue_created";
  });
}

export function bindRunIssue(run: FactoryRun, binding: RunIssueBinding, nowIso: string): FactoryRun {
  const next = draft(run, nowIso);
  if (!binding.created && (!binding.platform || binding.number !== run.issueNumber ||
      !canLookupIssue(run, binding.platform, binding.expectedUrl) ||
      (binding.url !== null && binding.url !== binding.expectedUrl))) {
    throw new Error("关联 Issue 与原请求不一致，请人工核对");
  }
  next.issuePlatform = binding.platform;
  if (!binding.created && !binding.url) {
    log(next, "issue_lookup_failed", binding.expectedUrl);
    return next;
  }
  next.issueNumber = binding.number;
  next.issueUrl = binding.url;
  if (binding.visibility !== undefined) next.issueRepoVisibility = binding.visibility;
  next.issueDraftTitle = null;
  next.issueDraftBody = null;
  log(
    next,
    binding.created ? "issue_created" : "issue_bound",
    `#${binding.number}${binding.url ? " · " + binding.url : ""}`,
  );
  return next;
}

function requestIssueConfirmation(run: FactoryRun, request: IssueConfirmRequest, target: "design" | "implement") {
  run.issuePlatform = request.platform;
  run.issueRepoVisibility = request.visibility;
  run.issueDraftTitle = request.title;
  run.issueDraftBody = request.body;
  waitForGate(
    run,
    "issue_confirm",
    target,
    request.visibility === "public" ? "确认在公开仓库创建 Issue" : "确认创建关联 Issue",
    request.summary,
  );
  run.pendingGate!.issueTarget = {
    host: request.host, slug: request.slug, issuePlatform: request.platform,
    repoVisibility: request.visibility, title: request.title, body: request.body,
  };
  return run;
}

export function refreshIssueConfirmation(run: FactoryRun, request: IssueConfirmRequest | null, nowIso: string) {
  const next = draft(run, nowIso);
  const target = next.skipDesign ? "implement" : "design";
  if (request) return requestIssueConfirmation(next, request, target);
  return waitForGate(next, "issue_confirm", target, "建单目标不可用", "请恢复远端后重新确认，或跳过建单。");
}

export function bindStageAgent(run: FactoryRun, stageId: FactoryStageId, info: StageAgentInfo, nowIso: string, clientMessageId?: string): FactoryRun {
  runningStage(run, stageId);
  const role = getStageOwnerRole(run, stageId);
  if (info.role && info.role !== role) throw new Error("Stage role mismatch");
  const next = draft(run, nowIso);
  next.activeAgentId = info.agentId;
  next.pendingPermission = null;
  const prior = next.roleAgents[role];
  const termId = prior?.agentId === info.agentId && prior.appointmentId === info.appointmentId && prior.termId && !run.revokedTerms?.includes(prior.termId) ? prior.termId : [run.id, role, next.revision].join(":");
  next.roleAgents[role] = { ...info, role, termId, status: "running", updatedAt: nowIso };
  const record = stage(next);
  record.termId = termId;
  record.attempt++;
  if (clientMessageId) record.clientMessageId = clientMessageId;
  record.agentId = info.agentId;
  record.profileName = info.profileName;
  log(next, "agent_bound", info.profileName);
  return next;
}

export function setPendingPermission(
  run: FactoryRun, permission: FactoryAgentPermission | null, nowIso: string, restored = false,
): FactoryRun {
  const next = draft(run, nowIso);
  next.pendingPermission = permission ? { ...permission } : null;
  if (permission) {
    setRoleStatus(next, permission.role, "permission");
    if (!restored) log(next, "permission_requested", "等待岗位权限确认");
  } else if (next.status === "running") {
    setRoleStatus(next, next.currentRole, "running");
  }
  return next;
}

function requestRework(run: FactoryRun, summary: string) {
  delete run.limitedFix;
  const record = stage(run);
  record.status = "rework";
  record.finishedAt = run.updatedAt;
  if (!record.findings.length) record.findings = [summary];
  run.reworkCount++;
  run.reviewUrl = null;
  run.deliveryReport = null;
  if (run.reworkCount > run.maxAutoRework) {
    return waitForGate(run, "rework_escalation", "rework", "返工次数超限，确认继续一次", summary);
  }
  return advance(run, "rework", summary, record.findings);
}

function finishStage(run: FactoryRun, id: AutomaticStage, summary: string, issueConfirmation?: IssueConfirmRequest) {
  if (id === "rework") delete run.limitedFix;
  switch (id) {
    case "intake": {
      if (run.skipDesign) {
        const design = stage(run, "design");
        design.status = "skipped";
        design.finishedAt = run.updatedAt;
      }
      const target = run.skipDesign ? "implement" : "design";
      return issueConfirmation
        ? requestIssueConfirmation(run, issueConfirmation, target)
        : advance(run, target, summary);
    }
    case "design":
      return advance(run, "implement", summary);
    case "implement":
    case "rework":
      return advance(run, "test", summary);
    case "test":
      return advance(run, "deliver", summary);
    case "deliver":
      return mandatoryGate(run, "release_gate", summary);
    case "review":
      return mandatoryGate(run, "close_gate", summary);
    case "closing": {
      const record = selectStage(run, "completed");
      if (run.skippedCoreStages.length) {
        record.title = "已完成（跳过关键阶段）";
        record.summary = "已跳过：" + run.skippedCoreStages.map(item => FACTORY_STAGE_META[item].title).join("、");
        record.status = "skipped";
      } else {
        record.status = "passed";
      }
      record.startedAt = record.finishedAt = run.completedAt = run.updatedAt;
      record.attempt++;
      run.status = "completed";
      log(run, "completed", record.summary ?? summary);
      return run;
    }
  }
}

function samePullRequest(bound: string, candidate: string) {
  const target = pullRequest(bound);
  return target && target === pullRequest(candidate);
}

function requireReviewEvidence(artifacts: { prUrl?: string | null; reviewUrl?: string | null }, bound: string | null) {
  const target = artifacts.prUrl && pullRequest(artifacts.prUrl);
  if (!target || !artifacts.reviewUrl || target !== pullRequest(artifacts.reviewUrl, true) ||
      (bound !== null && target !== pullRequest(bound))) {
    throw new Error("缺少本轮评审证据：需要同一仓库、同一 PR 的有效评审链接");
  }
}

export function applyStageResult(
  run: FactoryRun, stageId: FactoryStageId, verdict: StageVerdict, nowIso: string, issueConfirmation?: IssueConfirmRequest,
): FactoryRun {
  const id = runningStage(run, stageId);
  const next = draft(run, nowIso);
  next.pendingPermission = null;
  setRoleStatus(next, getStageOwnerRole(next, id), "idle");
  const record = stage(next);
  const { decision, summary } = verdict;
  if (verdict.prUrl || verdict.reviewUrl || verdict.reviewState) next.remotePrObserved = true;
  if (next.specialist) return finishSpecialist(next, decision === "proceed" ? "proceed" : "blocked", verdict.designNotes || summary);
  if (id === "review" && (verdict.reviewState === "closed" || verdict.reviewState === "merged")) {
    record.status = "waiting_gate";
    record.finishedAt = nowIso;
    record.summary = summary;
    log(next, "blocked", summary);
    waitForGate(next, "manual_intervention", id, "PR 已关闭或合并，仅可打回或终止", summary);
    next.pendingGate!.reviewState = verdict.reviewState;
    return next;
  }
  if (id === "test" && decision === "pass" && !verdict.verificationCommands?.some(command => command.trim())) {
    record.status = "waiting_gate";
    record.summary = "缺少本轮验证命令，请人工核验并重试测试";
    record.finishedAt = nowIso;
    log(next, "blocked", record.summary);
    return waitForGate(next, "manual_intervention", id, "测试证据不足", record.summary);
  }
  const reported = decision === "rework" || decision === "changes_requested";
  if (reported || (id === "test" && decision === "pass" && (next.issueRounds?.length || verdict.findings?.length))) {
    const found = [...new Set((verdict.findings ?? []).map(v => v.trim()).filter(Boolean))];
    if (reported && !found.length) found.push(summary);
    const evidence = (verdict.verificationCommands ?? []).filter(v => v.trim());
    const closed = id === "test" && evidence.length ?
      (verdict.resolvedFindings ?? []).map(v => v.trim()).filter(v => !found.includes(v)) : [];
    (next.issueRounds ??= []).push({ stage: id, at: nowIso, found, closed, evidence });
  }
  log(next, decision, summary);
  record.summary = summary;
  record.finishedAt = nowIso;
  if (verdict.findings) record.findings = [...verdict.findings];
  record.artifacts = {
    changedFiles: [...(verdict.changedFiles ?? [])],
    verificationCommands: [...(verdict.verificationCommands ?? [])],
    commitSha: verdict.commitSha ?? null,
    prUrl: verdict.prUrl ?? null,
    reviewUrl: verdict.reviewUrl ?? null,
  };
  if (decision === "blocked" || decision === "escalate") {
    record.status = "waiting_gate";
    return waitForGate(next, "manual_intervention", id, "需要人工介入", summary);
  }
  if (id === "review") {
    if (verdict.prUrl && run.prUrl && !samePullRequest(run.prUrl, verdict.prUrl)) throw new Error("目标 PR 不匹配");
    if (verdict.prUrl) next.prUrl = verdict.prUrl;
    if (verdict.reviewUrl !== undefined) next.reviewUrl = verdict.reviewUrl;
  }
  if (((id === "test" || id === "deliver") && decision === "rework") ||
      (id === "review" && decision === "changes_requested")) {
    return requestRework(next, summary);
  }
  if (decision !== STAGE_SUCCESS_DECISIONS[id]) throw new Error("Invalid decision for " + id + ": " + decision);
  if (id === "review") requireReviewEvidence(record.artifacts, run.prUrl);
  record.status = "passed";
  if (id === "intake") {
    next.acceptanceCriteria = [...(verdict.acceptanceCriteria ?? [])];
    next.implementerRole = verdict.implementerRole ?? next.implementerRole;
    next.skipDesign = verdict.skipDesign ?? next.skipDesign;
    stage(next, "implement").role = stage(next, "rework").role = next.implementerRole;
  } else if (id === "design") {
    next.designNotes = verdict.designNotes ?? summary;
  } else if (id === "deliver") {
    next.deliveryReport = verdict.deliveryReport ?? summary;
    next.prTitle = verdict.prTitle ?? null;
    next.prBody = verdict.prBody ?? null;
    if (verdict.prUrl && run.prUrl && !samePullRequest(run.prUrl, verdict.prUrl)) throw new Error("目标 PR 不匹配");
    if (verdict.prUrl) next.prUrl = verdict.prUrl;
  }
  return finishStage(next, id, summary, issueConfirmation);
}

export function refreshClosingConfirmation(run: FactoryRun, target: MergeTarget, nowIso: string) {
  runningStage(run, "closing");
  if (!isDeepStrictEqual(target, reviewTarget(run))) throw new Error("收尾目标与评审证据不一致");
  const next = draft(run, nowIso);
  const closing = stage(next);
  closing.status = "pending";
  closing.startedAt = null;
  mandatoryGate(next, "close_gate", "已重新核验仓库与 PR，请再次确认收尾目标");
  next.pendingGate!.mergeTarget = structuredClone(target);
  return next;
}

export function applyStageFailure(
  run: FactoryRun, stageId: FactoryStageId, errorMessage: string, nowIso: string,
): FactoryRun {
  const id = runningStage(run, stageId);
  const next = draft(run, nowIso);
  next.pendingPermission = null;
  setRoleStatus(next, getStageOwnerRole(next, id), "failed");
  const record = stage(next);
  record.status = "failed";
  record.error = errorMessage;
  record.finishedAt = nowIso;
  log(next, "failed", errorMessage);
  if (next.specialist) {
    if (record.agentId || run.activeAgentId) return stopState(next, "pause", nowIso, true);
    return finishSpecialist(next, "failed", errorMessage);
  }
  return waitForGate(next, "manual_intervention", id, "阶段失败，请人工处理", errorMessage);
}

const MANUAL_COMPLETE_SUMMARY = "经人工核验远端 PR 已按已审提交合并，完成收尾";
const LOCAL_COMPLETE_SUMMARY = "已确认本地交付完成，跳过远端推送与 PR 评审结案";

function completeLocal(run: FactoryRun, summary: string, explicitNote: boolean) {
  setRoleStatus(run, run.currentRole, "idle");
  run.activeAgentId = null;
  run.pendingGate = null;
  run.pendingPermission = null;
  const skippedIds: FactoryStageId[] = run.currentStageId === "release_gate"
    ? ["release_gate", "review", "close_gate", "closing"]
    : ["review", "close_gate", "closing"];
  for (const id of skippedIds) {
    const item = stage(run, id);
    item.status = "skipped";
    item.error = null;
    item.finishedAt = run.updatedAt;
    if (id === run.currentStageId) item.summary = summary;
  }
  log(run, "local_complete", summary);
  if (explicitNote) run.history.at(-1)!.explicitNote = true;
  const completed = selectStage(run, "completed");
  if (run.skippedCoreStages.length) {
    completed.title = "已完成（跳过关键阶段）";
    completed.summary = "已跳过：" + run.skippedCoreStages.map(item => FACTORY_STAGE_META[item].title).join("、");
    completed.status = "skipped";
  } else {
    completed.status = "passed";
    completed.summary = summary;
  }
  completed.startedAt = completed.finishedAt = run.completedAt = run.updatedAt;
  completed.attempt++;
  run.status = "completed";
  log(run, "completed", completed.summary ?? summary);
  return run;
}

function completeVerified(run: FactoryRun, target: MergeTarget, summary: string, explicitNote: boolean) {
  setRoleStatus(run, run.currentRole, "idle");
  run.activeAgentId = null;
  run.pendingGate = null;
  run.pendingPermission = null;
  const closeGate = stage(run, "close_gate");
  const closing = stage(run, "closing");
  if (run.currentStageId === "close_gate") {
    closeGate.status = "passed";
    closeGate.confirmedMerge = structuredClone(target);
    closeGate.finishedAt = run.updatedAt;
    closeGate.summary = summary;
    closing.startedAt = closing.finishedAt = run.updatedAt;
    closing.attempt = Math.max(1, closing.attempt);
  } else {
    if (!closeGate.confirmedMerge) closeGate.confirmedMerge = structuredClone(target);
    if (!closing.startedAt) closing.startedAt = run.updatedAt;
    closing.finishedAt = run.updatedAt;
  }
  closing.status = "passed";
  closing.summary = summary;
  closing.error = null;
  closing.artifacts = {
    ...closing.artifacts,
    prUrl: run.prUrl,
    commitSha: target.sha,
  };
  log(run, "manual_complete", summary);
  if (explicitNote) run.history.at(-1)!.explicitNote = true;
  return finishStage(run, "closing", summary);
}

function cancel(run: FactoryRun, note: string) {
  delete run.detached;
  log(run, "canceled", note);
  setRoleStatus(run, run.currentRole, "idle");
  const record = stage(run);
  record.status = "canceled";
  record.finishedAt = run.updatedAt;
  run.status = "canceled";
  run.activeAgentId = null;
  run.pendingGate = null;
  run.pendingPermission = null;
  run.completedAt = run.updatedAt;
  return run;
}

export function applyGateDecision(run: FactoryRun, input: FactoryResolveGateInput, nowIso: string): FactoryRun {
  const next = draft(run, nowIso, input.runId);
  const gate = next.pendingGate;
  if (next.status !== "waiting_gate" || !gate || !input.gateId || input.gateId !== gate.id || gate.stageId !== next.currentStageId) {
    throw new Error("No matching pending gate");
  }
  const record = stage(next);
  if (reviewStopped(gate) && input.action !== "reject_rework" && input.action !== "cancel") {
    throw new Error("PR 已关闭或合并，仅可打回或终止");
  }
  if (input.action === "complete_local") {
    if (!canCompleteLocalDelivery(run)) {
      throw new Error("内部交付未通过或无法确认远端无 PR，不能本地结案");
    }
    return completeLocal(next, input.note?.trim() || LOCAL_COMPLETE_SUMMARY, !!input.note?.trim());
  }
  if (input.action === "complete_verified") {
    if (gate.kind !== "close" && !(gate.kind === "manual_intervention" && next.currentStageId === "closing")) {
      throw new Error("仅可在合并确认或收尾阶段人工核验完成");
    }
    const target = manualCompleteTarget(run);
    if (!target) throw new Error("缺少已审 PR 证据或收尾目标不一致，无法人工核验完成");
    if (gate.kind === "close" && input.cleanupWorktree !== undefined) {
      next.cleanupWorktreeOnClose = input.cleanupWorktree;
    }
    return completeVerified(next, target, input.note?.trim() || MANUAL_COMPLETE_SUMMARY, !!input.note?.trim());
  }
  const note = input.note?.trim() || (input.action === "approve" ? "" : input.action === "resume" ? "继续等待原岗位" : gate.summary);
  if (input.action === "cancel") return cancel(next, note);
  if (input.action === "resume") {
    if (gate.kind !== "manual_intervention" || !isAutomatic(record.id)) {
      throw new Error("仅可在人工处理门禁继续等待原岗位");
    }
    if (record.status !== "failed" || !record.error) {
      throw new Error("当前阶段已返回阻断或人工介入结论，不能继续等待原轮次，请补充说明后重办本阶或打回");
    }
    if (!record.agentId || !record.clientMessageId || record.role !== next.currentRole ||
        next.roleAgents[next.currentRole]?.agentId !== record.agentId) {
      throw new Error("缺少原岗位或轮次标识，请核对后显式重试");
    }
    next.status = "running";
    next.pendingGate = null;
    next.pendingPermission = null;
    next.activeAgentId = record.agentId;
    record.status = "running";
    record.error = null;
    record.finishedAt = null;
    setRoleStatus(next, next.currentRole, "running");
    log(next, "resume", note);
    if (input.note?.trim()) next.history.at(-1)!.explicitNote = true;
    return next;
  }
  log(next, gate.kind === "issue_confirm" ? "issue_" + input.action : input.action, note);
  if (input.action === "reject_rework" || (input.action === "approve" && note)) {
    next.history.at(-1)!.explicitNote = !!input.note?.trim();
  }
  if (gate.kind === "issue_confirm") {
    if (input.action !== "approve" && input.action !== "skip") {
      throw new Error("Only approve or skip can resolve issue confirmation");
    }
    if (input.action === "skip") log(next, "issue_skipped", note);
    next.issueDraftTitle = null;
    next.issueDraftBody = null;
    const target = next.skipDesign ? "implement" : "design";
    if (next.gatePolicy !== "step-by-step" && next.currentStageId === target && record.startedAt !== null) {
      next.pendingGate = null;
      next.status = "running";
      record.status = "running";
      return next;
    }
    return advance(next, target, stage(next, "intake").summary ?? gate.summary);
  }
  if (input.action === "reject_rework") {
    record.summary = note;
    record.findings = [note, ...record.findings];
    if (gate.kind === "rework_escalation") {
      throw new Error("返工已超限，请批准继续一次或终止流水线");
    }
    if (!canRejectRework(gate)) {
      throw new Error("需求或设计阶段不可打回返工，请确认、重试或终止流水线");
    }
    (next.issueRounds ??= []).push({
      stage: gate.stageId, at: nowIso, source: "manual", found: [note], closed: [], evidence: [],
    });
    return requestRework(next, note);
  }
  if (input.action === "skip") throw new Error("Only issue confirmation can be skipped");
  if (input.action !== "approve") throw new Error("Unknown gate action");
  switch (gate.kind) {
    case "release":
    case "close": {
      const close = gate.kind === "close";
      if (record.id !== (close ? "close_gate" : "release_gate")) throw new Error("Gate stage mismatch");
      if (close) {
        const review = stage(next, "review");
        if (review.status !== "passed") throw new Error("缺少本轮评审证据：评审尚未通过");
        requireReviewEvidence(review.artifacts, next.prUrl);
        if (gate.mergeTarget?.issue !== undefined) {
          if (!isDeepStrictEqual(gate.mergeTarget, reviewTarget(next))) throw new Error("收尾目标已变化，请人工核对");
          record.confirmedMerge = structuredClone(gate.mergeTarget);
        }
        if (next.reviewUrl !== null && next.reviewUrl !== review.artifacts.reviewUrl) {
          throw new Error("本轮评审证据与收尾记录不一致，请核对评审链接");
        }
      }
      record.status = "passed";
      record.summary = note;
      record.finishedAt = nowIso;
      if (close && input.cleanupWorktree !== undefined) next.cleanupWorktreeOnClose = input.cleanupWorktree;
      return start(next, close ? "closing" : "review");
    }
    case "rework_escalation":
      return start(next, "rework", record.findings);
    case "stage_approval":
    case "manual_intervention":
      if (!isAutomatic(record.id)) throw new Error("Cannot retry a mandatory gate");
      return start(next, record.id, record.findings);
  }
}

export function applyPreviewEnv(
  run: FactoryRun,
  previewEnv: FactoryPreviewEnv | null,
  nowIso: string,
  note?: { event: string; detail: string },
): FactoryRun {
  const next = { ...structuredClone(run), revision: run.revision + 1, updatedAt: nowIso };
  next.previewEnv = previewEnv ? structuredClone(previewEnv) : null;
  if (previewEnv?.previewUrl) {
    const testStage = stage(next, "test");
    testStage.artifacts.previewUrl = previewEnv.previewUrl;
  }
  if (note) log(next, note.event, note.detail);
  return next;
}

export function applyTestReport(
  run: FactoryRun,
  testReport: FactoryTestReport,
  nowIso: string,
  detail?: string,
): FactoryRun {
  const next = { ...structuredClone(run), revision: run.revision + 1, updatedAt: nowIso };
  next.testReport = structuredClone(testReport);
  const testStage = stage(next, "test");
  if (testReport.reportUrl) testStage.artifacts.reportUrl = testReport.reportUrl;
  if (testReport.videoUrl) testStage.artifacts.videoUrl = testReport.videoUrl;
  if (detail) log(next, "preview_verified", detail);
  return next;
}

export function applyReleaseStatus(
  run: FactoryRun,
  releaseStatus: FactoryReleaseStatus,
  nowIso: string,
  note?: { event: string; detail: string },
): FactoryRun {
  const next = { ...structuredClone(run), revision: run.revision + 1, updatedAt: nowIso };
  next.releaseStatus = structuredClone(releaseStatus);
  if (note) log(next, note.event, note.detail);
  return next;
}

export function recordCompletionNote(
  run: FactoryRun,
  event:
    | "workspace_archived"
    | "workspace_archive_skipped"
    | "workspace_archive_failed"
    | "preview_released"
    | "demo_deployed"
    | "demo_deploy_failed",
  detail: string,
  nowIso: string,
): FactoryRun {
  if (run.status !== "completed") throw new Error("Run is not completed");
  const next = { ...structuredClone(run), revision: run.revision + 1, updatedAt: nowIso };
  log(next, event, detail);
  return next;
}

export function applyControlAction(run: FactoryRun, input: FactoryControlRunInput, nowIso: string): FactoryRun {
  if ((input.expectedStageId !== undefined && input.expectedStageId !== run.currentStageId) ||
      (input.expectedRevision !== undefined && input.expectedRevision !== run.revision)) {
    throw new Error(`阶段已更新，当前 ${run.currentStageId} / ${run.status}，版本 ${run.revision}，请刷新后重试`);
  }
  if (run.status === "stopping" || run.status === "stop_unconfirmed") throw new Error("停止未确认，请先重新检查");
  const next = draft(run, nowIso, input.runId);
  if (input.action === "finish_handoff" || input.action === "abandon_handoff") {
    const pending = run.pendingHandoff;
    if (!pending || run.status !== "paused" || !run.stoppedAttempt || run.stopIntent || run.detached ||
        input.expectedRevision !== run.revision || input.expectedStageId !== run.currentStageId ||
        run.currentRole !== pending.role || run.roleAgents[pending.role]?.termId !== pending.termId) {
      throw new Error("交接状态已变化或原岗位停止未确认");
    }
    delete next.pendingHandoff;
    log(next, input.action, input.action === "finish_handoff" ? "交接已完成，等待人工重试" : "已撤销待办交接，保持暂停");
    return next;
  }
  if (run.pendingHandoff) throw new Error("请先完成或撤销待办交接");
  const note = input.note?.trim() || input.action;
  if (input.action === "cancel") return cancel(next, note);
  const id = next.currentStageId;
  if (!isAutomatic(id)) throw new Error("Cannot bypass a mandatory gate");
  if (next.pendingGate && reviewStopped(next.pendingGate)) throw new Error("PR 已关闭或合并，仅可打回或终止");
  if (next.pendingGate && !((input.action === "retry_stage" || input.action === "complete_verified") && next.pendingGate.kind === "manual_intervention")) {
    throw new Error("Resolve the pending gate first");
  }
  if (input.action === "complete_verified") {
    if (id !== "closing") throw new Error("仅可在收尾阶段人工核验完成");
    const target = manualCompleteTarget(run);
    if (!target) throw new Error("缺少已审 PR 证据或收尾目标不一致，无法人工核验完成");
    return completeVerified(next, target, input.note?.trim() || MANUAL_COMPLETE_SUMMARY, !!input.note?.trim());
  }
  log(next, input.action, note);
  switch (input.action) {
    case "pause":
      if (next.status !== "running" && !(next.status === "paused" && next.detached)) throw new Error("Only a running stage can be paused");
      delete next.detached;
      next.status = "paused";
      next.activeAgentId = null;
      next.pendingPermission = null;
      setRoleStatus(next, next.currentRole, "idle");
      return next;
    case "resume":
      if (next.status !== "paused") throw new Error("Run is not paused");
      delete next.detached;
      if (run.stoppedAttempt) throw new Error("原岗位任期已撤销，请先核对成果、排队任务及远端结果，再显式重试");
      next.status = "running";
      next.activeAgentId = stage(next).agentId;
      if (next.activeAgentId) setRoleStatus(next, next.currentRole, "running");
      return next;
    case "retry_stage":
      setRoleStatus(next, next.currentRole, "idle");
      return start(next, id, stage(next).findings);
    case "skip_stage": {
      if (run.specialist) throw new Error("专项复核不可跳过");
      if (input.stageId !== id || input.version !== run.history.length) throw new Error("阶段已更新，请刷新后重试");
      if (id === "closing") throw new Error("必须完成合并收尾，禁止跳过");
      if ((id === "implement" || id === "test") && !next.skippedCoreStages.includes(id)) {
        next.skippedCoreStages.push(id);
      }
      if (id === "review") throw new Error("合并前必须完成评审");
      next.pendingPermission = null;
      setRoleStatus(next, next.currentRole, "idle");
      const record = stage(next);
      record.status = "skipped";
      record.finishedAt = nowIso;
      record.summary = note;
      if (id === "design") next.skipDesign = true;
      return finishStage(next, id, note);
    }
  }
}
