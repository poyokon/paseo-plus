import {
  factoryCanPreserveChanges,
  getRunRepos,
  isFactoryTerminalPhase,
  isFactoryWaitingRun,
  isMultiRepoRun,
  type FactoryControlAction,
  type FactoryDeliveryMode,
  type FactoryRun,
  type FactoryRunSafety,
} from "../../shared/factory";
import { isCheckUnsuccessful, latestCheckRunsByCommand } from "../../shared/factory-evidence";
import type { FactoryPanelSpec } from "../../shared/factory-panel";
import {
  FACTORY_CONTINUE_LABEL,
  batchSkipLabel,
  canRecoverRemoteDelivery,
  deliveryPresentation,
  isTerminalRun,
  needsUserAttention,
  newestRunsFirst,
  snapshotVerificationBlockReason,
  workbenchRunOverview,
  conversationPreviews,
  runStatusBadge,
  runTitle,
  safeUrl,
  type FactoryTone,
} from "./model";

export type QuickPanelOriginBadge = {
  label: string;
  tone: FactoryTone;
};

export type QuickPanelRowModel = {
  run: FactoryRun;
  runId: string;
  title: string;
  projectName: string;
  branchShort: string | null;
  statusLabel: string;
  summary?: string;
  previewUrl: string | null;
  statusTone: FactoryTone;
  origin: QuickPanelOriginBadge;
  checksLabel: string | null;
  checksTone: FactoryTone;
  prUrl: string | null;
  verificationBlockReason: string | null;
  canAccept: boolean;
  acceptMode: FactoryDeliveryMode;
  acceptLabel: string;
  canSyncPrStatus: boolean;
  canConfirmExternalMerge: boolean;
  canConfirmExternalClose: boolean;
  canApprovePlan: boolean;
  hasPlanQuestions: boolean;
  canResume: boolean;
  resumeAction: FactoryControlAction | null;
  resumeLabel: string | null;
  canDiscard: boolean;
  canDiscardDirectly: boolean;
  canConfirmDirtyDiscard: boolean;
  canArchive: boolean;
  worktreeLabel: string | null;
  worktreeSafe: boolean;
  skipLabel: string | null;
};

export function quickPanelTitle(spec: FactoryPanelSpec): string {
  if (spec.title) return spec.title;
  if (spec.view === "waiting") return "工厂待处理快捷面板";
  if (spec.view === "review") return "工厂待验收快捷面板";
  if (spec.view === "terminal") return "工厂待归档终态任务";
  return "工厂任务快捷面板";
}

export function resolveQuickPanelRuns(
  runs: readonly FactoryRun[],
  spec: FactoryPanelSpec,
): { matched: FactoryRun[]; missingRunIds: string[] } {
  if (spec.runIds) {
    const byId = new Map(runs.map((run) => [run.id, run]));
    const matched: FactoryRun[] = [];
    const missingRunIds: string[] = [];
    for (const id of spec.runIds) {
      const found = byId.get(id);
      if (found) {
        matched.push(found);
      } else {
        missingRunIds.push(id);
      }
    }
    return { matched, missingRunIds };
  }

  if (spec.view === "waiting") {
    return { matched: runs.filter((run) => !run.archivedAt && needsUserAttention(run)).sort(newestRunsFirst), missingRunIds: [] };
  }
  if (spec.view === "review") {
    return {
      matched: runs
        .filter((run) => !run.archivedAt && run.phase === "review" && run.status === "ready")
        .sort(newestRunsFirst),
      missingRunIds: [],
    };
  }
  return {
    matched: runs
      .filter((run) => !run.archivedAt && isFactoryTerminalPhase(run.phase))
      .sort(newestRunsFirst),
    missingRunIds: [],
  };
}

export function describeQuickPanelOrigin(
  run: FactoryRun,
  currentAgentId: string,
  currentWorkspaceId: string,
): QuickPanelOriginBadge {
  if (run.originBotId) {
    return { label: "Bot 任务", tone: "info" };
  }
  const agent = currentAgentId.trim();
  const workspace = currentWorkspaceId.trim();
  if (
    agent.length > 0 &&
    workspace.length > 0 &&
    run.originAgentId?.trim() === agent &&
    run.originWorkspaceId?.trim() === workspace
  ) {
    return { label: "当前会话", tone: "muted" };
  }
  if (run.originAgentId?.trim()) {
    return { label: "其他会话", tone: "warning" };
  }
  return { label: "看板任务", tone: "muted" };
}

function summarizeRowChecks(run: FactoryRun): { label: string | null; tone: FactoryTone } {
  const latest = latestCheckRunsByCommand(run.checkRuns);
  if (latest.length === 0) {
    if (run.phase === "review") {
      return { label: "未运行检查", tone: "warning" };
    }
    return { label: null, tone: "muted" };
  }
  const failed = latest.filter(isCheckUnsuccessful).length;
  if (failed > 0) {
    return { label: `检查失败 ${failed}/${latest.length}`, tone: "danger" };
  }
  return { label: `检查 ${latest.length}/${latest.length} ✓`, tone: "success" };
}

function describeWorktreeSafety(item: FactoryRunSafety | undefined): {
  label: string | null;
  safe: boolean;
  skipLabel: string | null;
} {
  if (!item) {
    return { label: null, safe: false, skipLabel: null };
  }
  const safe = !item.skipReason && (item.worktreeStatus === "clean" || item.worktreeStatus === "missing");
  const label =
    item.worktreeStatus === "clean"
      ? "工作树干净"
      : item.worktreeStatus === "missing"
        ? "无现存隔离工作树"
        : item.worktreeStatus === "dirty"
          ? `有未提交改动（${item.dirtyFileCount ?? "未知数量"} 个文件）`
          : item.skipReason
            ? null
            : "工作树状态未知";
  return {
    label,
    safe,
    skipLabel: item.skipReason ? batchSkipLabel(item.skipReason) : null,
  };
}

export function buildQuickPanelRow(
  run: FactoryRun,
  currentAgentId: string,
  currentWorkspaceId: string,
  safety?: FactoryRunSafety,
): QuickPanelRowModel {
  const overview = workbenchRunOverview(run);
  const statusBadge = runStatusBadge(run);
  const checks = summarizeRowChecks(run);
  const inReviewReady = !run.archivedAt && run.phase === "review" && run.status === "ready";
  const verificationBlockReason = inReviewReady ? snapshotVerificationBlockReason(run) : null;
  const isRemoteAuto = run.remoteActivity === "automatic";
  const canRecover = canRecoverRemoteDelivery(run);
  const receiptsByProject = new Map(run.delivery?.repos?.map((receipt) => [receipt.projectId, receipt]));
  const multiRepo = isMultiRepoRun(run);
  const prNumbers = multiRepo
    ? getRunRepos(run)
        .filter((repo) => !receiptsByProject.get(repo.projectId)?.skipped)
        .map((repo) => receiptsByProject.get(repo.projectId)?.prNumber ?? repo.prNumber)
    : [run.delivery?.prNumber ?? run.prNumber];
  const intents = (run.remoteDelivery ?? []).filter((intent) => !receiptsByProject.get(intent.projectId)?.skipped);
  const hasLinkedPr = prNumbers.some((number) => typeof number === "number") ||
    intents.some((intent) => typeof intent.prNumber === "number");
  const requiredPrNumbers = run.remoteDelivery?.length
    ? intents.map((intent) => intent.prNumber)
    : prNumbers;
  const allPrsKnown = requiredPrNumbers.length > 0 && requiredPrNumbers.every((number) => typeof number === "number");
  const canSyncPrStatus =
    !run.archivedAt && !isTerminalRun(run) && run.executionKind !== "ops-local" && !run.remoteActivity &&
    (canRecover || (inReviewReady && hasLinkedPr));
  const canConfirmExternalMerge = canSyncPrStatus && allPrsKnown;
  const canConfirmExternalClose = canConfirmExternalMerge &&
    (canRecover || (run.delivery?.prState === "closed" && !run.delivery.merged));
  const canAccept =
    inReviewReady &&
    !run.recoveryPending &&
    !run.remoteActivity &&
    verificationBlockReason === null &&
    deliveryPresentation(run) === null &&
    !canRecover &&
    !hasLinkedPr;
  const acceptMode: FactoryDeliveryMode =
    run.executionKind === "ops-local" ? "complete-report" : "keep-branch";
  const acceptLabel = run.executionKind === "ops-local" ? "保存报告并结束" : "保存到本地并结束";

  const needsPlanConfirm = !run.archivedAt && run.phase === "prepare" && run.status === "needs_input";
  const hasPlanQuestions = needsPlanConfirm && (run.plan?.questions?.length ?? 0) > 0;
  const canApprovePlan = needsPlanConfirm && Boolean(run.plan) && !run.recoveryPending && !hasPlanQuestions;

  const canResume =
    !run.archivedAt &&
    !isFactoryTerminalPhase(run.phase) &&
    (run.status === "interrupted" || run.status === "failed") &&
    !isRemoteAuto;
  const resumeAction: FactoryControlAction | null = canResume
    ? run.status === "failed"
      ? "retry"
      : "resume"
    : null;
  const resumeLabel = !canResume
    ? null
    : run.status === "failed"
      ? "重试"
      : factoryCanPreserveChanges(run)
        ? "保留改动继续"
        : FACTORY_CONTINUE_LABEL;

  const canDiscard = isFactoryWaitingRun(run) && !run.remoteActivity;
  const canDiscardDirectly = canDiscard && (canRecover || safety?.skipReason === "active_remote_step");
  const canConfirmDirtyDiscard =
    canDiscard &&
    !canDiscardDirectly &&
    (safety?.skipReason === "dirty_worktree" ||
      safety?.skipReason === "worktree_check_failed" ||
      (!safety?.skipReason &&
        (safety?.worktreeStatus === "dirty" || safety?.worktreeStatus === "unknown")));
  const canArchive = !run.archivedAt && isFactoryTerminalPhase(run.phase);
  const safetyInfo = describeWorktreeSafety(safety);

  return {
    run,
    runId: run.id,
    title: runTitle(run),
    projectName: run.projectName,
    branchShort: run.branch ? run.branch.replace(/^factory\//, "") : null,
    statusLabel: overview.status,
    statusTone: overview.tone ?? statusBadge.tone,
    summary: overview.issue ?? overview.impact ?? (canApprovePlan ? run.plan?.summary
      : canAccept || isTerminalRun(run) ? run.build?.summary?.trim() || run.review?.summary?.trim() : undefined),
    previewUrl: conversationPreviews(run).primaryUrl,
    origin: describeQuickPanelOrigin(run, currentAgentId, currentWorkspaceId),
    checksLabel: checks.label,
    checksTone: checks.tone,
    prUrl: safeUrl(run.prUrl) ?? safeUrl(run.delivery?.prUrl),
    verificationBlockReason,
    canAccept,
    acceptMode,
    acceptLabel,
    canSyncPrStatus,
    canConfirmExternalMerge,
    canConfirmExternalClose,
    canApprovePlan,
    hasPlanQuestions,
    canResume,
    resumeAction,
    resumeLabel,
    canDiscard,
    canDiscardDirectly,
    canConfirmDirtyDiscard,
    canArchive,
    worktreeLabel: safetyInfo.label,
    worktreeSafe: safetyInfo.safe,
    skipLabel: safetyInfo.skipLabel,
  };
}
