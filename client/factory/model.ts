import { isFactoryWaitingRun, type FactoryBatchSkipReason, type FactoryRunSafety } from "../../shared/factory";
import { getVerificationBlockReason, isCheckUnsuccessful, latestCheckRunsByCommand, UNKNOWN_TEST_EVIDENCE, getCheckIssue } from "../../shared/factory-evidence";
import {
  FACTORY_PHASE_LABELS,
  FACTORY_RISK_LEVEL_LABELS,
  FACTORY_RUN_LABEL,
  FACTORY_SLOTS,
  FACTORY_SLOT_LABELS,
  FACTORY_STATUS_LABELS,
  factoryCanPreserveChanges,
  factoryControlInterruption,
  factoryRecoveryNotice,
  isFactoryActiveStatus,
  isFactoryPermissionWaiting,
  isFactoryTerminalPhase,
  isIndependentReviewerProfile,
  isMultiRepoRun,
  type FactoryCheckRun,
  type FactoryControlAction,
  type FactoryDelivery,
  type FactoryPreview,
  type FactoryRepoTarget,
  type FactoryDeliveryMode,
  type FactoryDiffFile,
  type FactoryExecutionKind,
  type FactoryExecutionSource,
  type FactoryPlan,
  type FactoryProfileInfo,
  type FactoryQuestion,
  type FactoryReviewShard,
  type FactoryRiskLevel,
  type FactoryRun,
  type FactorySettings,
  type FactorySlot,
} from "../../shared/factory";

export type ParallelReviewSummary = {
  shards: FactoryReviewShard[];
  total: number;
  running: number;
  queued: number;
  completed: number;
  approved: number;
  rework: number;
  failed: number;
  canceled: number;
  isActive: boolean;
};

export function formatShardItemScope(itemIds: readonly string[]): string {
  if (itemIds.length === 0) return "";
  if (itemIds.length <= 2) return itemIds.join(", ");
  return `${itemIds[0]}–${itemIds[itemIds.length - 1]}`;
}

export function summarizeParallelReview(
  run: Pick<FactoryRun, "reviewShards" | "status" | "activeSlot">,
): ParallelReviewSummary | null {
  const shards = run.reviewShards ?? [];
  if (shards.length <= 1) return null;
  let running = 0;
  let queued = 0;
  let approved = 0;
  let rework = 0;
  let failed = 0;
  let canceled = 0;
  for (const shard of shards) {
    if (shard.status === "running") running += 1;
    else if (shard.status === "queued") queued += 1;
    else if (shard.status === "approved") approved += 1;
    else if (shard.status === "rework") rework += 1;
    else if (shard.status === "failed") failed += 1;
    else if (shard.status === "canceled") canceled += 1;
  }
  const completed = approved + rework + failed;
  const isActive = run.status === "running" && run.activeSlot === "reviewer" && (running > 0 || queued > 0);
  return {
    shards,
    total: shards.length,
    running,
    queued,
    completed,
    approved,
    rework,
    failed,
    canceled,
    isActive,
  };
}

export { isCheckUnsuccessful };

export const FACTORY_CONTINUE_LABEL = "继续";
export const FACTORY_CONTINUE_WAITING = "正在等待主机回执…";

export function factoryControlFeedback(action: FactoryControlAction, run: FactoryRun): string | null {
  if (action === "pause") return run.status === "interrupted" ? "已暂停后台执行" : null;
  const interruption = factoryControlInterruption(action, run);
  if (interruption) throw new Error(interruption);
  if (run.status === "failed") throw new Error(run.lastError?.trim() || "任务执行失败");
  if (run.status === "needs_input") return "等待确认方案";
  return factoryRecoveryNotice(action, run);
}

export const HUMAN_PHASE_LABELS: Record<"prepare" | "build" | "review", string> = {
  prepare: "定方向",
  build: "正在做",
  review: "来验收",
};

export const HUMAN_EXECUTION_KIND_LABELS: Record<FactoryExecutionKind, string> = {
  "git-code": "代码改动",
  "ops-local": "运维与调研",
};

export const HUMAN_DELIVERY_LABELS: Record<FactoryDeliveryMode, string> = {
  "merge-local": "直接合进主分支",
  "push-pr": "发 PR 给团队看",
  "keep-branch": "先留着分支",
  "complete-report": "完成并归档报告",
};

export type RunStallInfo = {
  stalled: boolean;
  elapsedMs: number;
  latestActivityLabel: string;
  hint: string | null;
};

export type FactoryTone = "muted" | "info" | "success" | "warning" | "danger";

export type TriageGroupKey = "needsYou" | "active" | "completed";

export type TriageRunGroup = {
  key: "needsYou" | "active" | "completed";
  title: string;
  tone: FactoryTone;
  defaultCollapsed: boolean;
  runs: FactoryRun[];
};

export type TriageQueue = {
  query: string;
  needsYou: FactoryRun[];
  active: FactoryRun[];
  completed: FactoryRun[];
  groups: [TriageRunGroup, TriageRunGroup, TriageRunGroup];
  counts: {
    total: number;
    needsYou: number;
    active: number;
    completed: number;
    matched: number;
  };
};

export type InboxGroupKey = "exceptions" | "inProgress" | "completed";

export type InboxRunGroup = {
  key: "exceptions" | "inProgress" | "completed";
  title: string;
  tone: FactoryTone;
  defaultCollapsed: boolean;
  runs: FactoryRun[];
};

export type InboxBuckets = {
  query: string;
  exceptions: FactoryRun[];
  inProgress: FactoryRun[];
  completed: FactoryRun[];
  archived: FactoryRun[];
  groups: [InboxRunGroup, InboxRunGroup, InboxRunGroup];
  counts: {
    total: number;
    exceptions: number;
    inProgress: number;
    completed: number;
    archived: number;
    matched: number;
  };
};

export type SelectionQueueSource =
  | Pick<TriageQueue, "needsYou" | "active" | "completed">
  | Pick<InboxBuckets, "exceptions" | "inProgress" | "completed">;

export type PhaseStepStatus = "done" | "current" | "waiting" | "error" | "pending";

export type PhaseStepPhase = "prepare" | "build" | "review";

export type PhaseStepItem = {
  phase: PhaseStepPhase;
  index: 1 | 2 | 3;
  title: string;
  label: string;
  status: PhaseStepStatus;
  subLabel: string;
};

export type AcceptanceReadinessTone = "ready" | "partial" | "blocked";

export type AcceptancePreviewState = {
  status: "ready" | "unavailable" | "failed" | "none";
  source: FactoryExecutionSource | null;
  url: string | null;
  note: string;
  updatedAt: string | null;
};

export type AcceptanceSummary = {
  readinessTone: AcceptanceReadinessTone;
  readinessLabel: string;
  headline: string;
  verifiedChecks: FactoryCheckRun[];
  failedChecks: FactoryCheckRun[];
  allCheckRuns: FactoryCheckRun[];
  previewState: AcceptancePreviewState;
  blockers: string[];
  advisories: string[];
  unverified: string[];
  reworkCapHit: boolean;
  changedFilesCount: number;
  commitSha: string | null;
};

export type WorkspaceBadgeSummary = {
  label: string;
  tone: FactoryTone;
  icon: string;
};

export type SlotBindingOverview = {
  slots: Record<FactorySlot, FactoryProfileInfo | null>;
  isDualModel: boolean;
  builderKey: string | null;
  reviewerKey: string | null;
  summaryText: string;
};

function dedupeStrings(values: readonly (string | null | undefined)[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const value of values) {
    const trimmed = value?.trim();
    if (trimmed && !seen.has(trimmed)) {
      seen.add(trimmed);
      result.push(trimmed);
    }
  }
  return result;
}

function parseTimestamp(iso: string | null | undefined): number {
  if (!iso) return 0;
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) ? parsed : 0;
}

type RunTimestamps = Pick<FactoryRun, "id" | "createdAt" | "updatedAt">;

export function newestRunsFirst(left: RunTimestamps, right: RunTimestamps): number {
  return (
    parseTimestamp(right.updatedAt) - parseTimestamp(left.updatedAt) ||
    newestCreatedRunsFirst(left, right)
  );
}

export function newestCreatedRunsFirst(
  left: Pick<RunTimestamps, "id" | "createdAt">,
  right: Pick<RunTimestamps, "id" | "createdAt">,
): number {
  return parseTimestamp(right.createdAt) - parseTimestamp(left.createdAt) ||
    left.id.localeCompare(right.id);
}

export function isTerminalRun(run: Pick<FactoryRun, "phase" | "status">): boolean {
  return isFactoryTerminalPhase(run.phase) || !isFactoryActiveStatus(run.status);
}

type DeliveryPresentation = { label: string; detail: string; active: boolean };
type DeliveryState = Pick<FactoryRun, "phase" | "status"> &
  Partial<Pick<FactoryRun, "stopAt" | "events" | "delivery" | "repos" | "cleanupReceipts" |
    "preview" | "prUrl" | "prNumber" | "remoteActivity" | "lastError" | "legacyRemoteRecovery" | "remoteDelivery">>;

const REMOTE_DRIFT_RESET_KINDS: ReadonlySet<string> = new Set([
  "review_ready",
  "pr_ready",
  "remote_delivery_reconciled",
  "remote_head_synced",
  "run_resumed",
  "run_retried",
]);

function isCurrentRemoteDrift(run: DeliveryState): boolean {
  const events = run.events ?? [];
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]!;
    if (event.phase !== "review" || REMOTE_DRIFT_RESET_KINDS.has(event.kind)) {
      return false;
    }
    if (event.kind === "remote_head_drifted") {
      return true;
    }
  }
  return false;
}

export function canRecoverRemoteDelivery(run: DeliveryState): boolean {
  return !isTerminalRun(run) && (run.phase === "review" || run.phase === "build") &&
    run.status !== "running" && !run.remoteActivity && Boolean(run.remoteDelivery?.length) &&
    (Boolean(run.lastError?.startsWith("远端对账暂停：")) || isCurrentRemoteDrift(run));
}

export function isNonGitRun(run: Pick<FactoryRun, "executionKind" | "repos">): boolean {
  return run.executionKind === "ops-local" ||
    (Boolean(run.repos?.length) && run.repos.every((repo) => !repo.isGitRepo));
}

export function resolveExternalPrUiState(run: FactoryRun, showActions = true) {
  const intents = run.remoteDelivery ?? [];
  const deliveryByRepo = new Map(run.delivery?.repos?.map((repo) => [repo.projectId, repo]));
  const repoPrNumbers = (run.repos ?? [])
    .filter((repo) => !deliveryByRepo.get(repo.projectId)?.skipped)
    .map((repo) => deliveryByRepo.get(repo.projectId)?.prNumber ?? repo.prNumber);
  const prNumber = run.delivery?.prNumber ?? run.prNumber;
  const prNumbers = intents.length > 0
    ? intents.filter((intent) => !deliveryByRepo.get(intent.projectId)?.skipped).map((intent) => intent.prNumber)
    : isMultiRepoRun(run) ? repoPrNumbers : [prNumber];
  const hasLinkedPr = prNumbers.some((number) => typeof number === "number");
  const requiredPrNumbers = intents.length > 0 ? intents.map((intent) => intent.prNumber) : prNumbers;
  const allPrsKnown = hasLinkedPr && requiredPrNumbers.every((number) => typeof number === "number");
  const isTerminal = isTerminalRun(run);
  const showRemoteRecoveryBanner = canRecoverRemoteDelivery(run);
  const showTopDiscard = showRemoteRecoveryBanner ||
    (!isTerminal && (run.status === "interrupted" || run.status === "failed"));
  const showPrStatusBar = !isTerminal && !showRemoteRecoveryBanner && !isNonGitRun(run) &&
    !run.remoteActivity && run.phase === "review" && run.status === "ready" && hasLinkedPr;
  const merged = run.delivery?.merged === true || run.delivery?.prState === "merged";
  const closed = run.delivery?.prState === "closed" && !merged;
  const prLabel = prNumber ? `PR #${prNumber} ` : "";
  const statusSummary = merged
    ? `${prLabel}已在外部合并${showActions ? "，确认后将标记为完成并尝试清理干净的隔离工作树与已交付的本地分支" : ""}`
    : closed
      ? `${prLabel}已在外部关闭（未合并）`
      : `${prLabel}等待人工合并${showActions ? "，合并后可刷新状态或直接确认收尾" : ""}`;

  return { isTerminal, hasLinkedPr, allPrsKnown, showRemoteRecoveryBanner, showPrStatusBar, showTopDiscard, merged, closed, statusSummary };
}

export function hasPrEvidence(run: DeliveryState): boolean {
  return Boolean(run.prNumber || safeUrl(run.prUrl) || run.delivery?.prNumber ||
    safeUrl(run.delivery?.prUrl) || [...(run.repos ?? []), ...(run.delivery?.repos ?? [])]
      .some((repo) => repo.prNumber || safeUrl(repo.prUrl)));
}

export function hasResumedLegacyDelivery(run: DeliveryState): boolean {
  if (run.phase !== "review" || run.status !== "ready" || !run.legacyRemoteRecovery) return false;
  const lastTransition = run.events?.findLast((event) => event.phase === "review" && [
    "run_resumed", "run_retried", "delivery_started", "delivery_failed", "review_ready", "requirement_changed",
  ].includes(event.kind));
  return lastTransition?.kind === "run_resumed" || lastTransition?.kind === "run_retried";
}

export function hasLegacyPrReceipt(run: DeliveryState): boolean {
  return Boolean(run.delivery?.prNumber || run.delivery?.repos?.some((receipt) => receipt.prNumber));
}

export function deliveryPresentation(run: DeliveryState): DeliveryPresentation | null {
  const state = (label: string, detail = "", active = false) => ({ label, detail, active });
  if (run.phase === "canceled" || run.status === "canceled") return state("已放弃");
  const receipts = run.delivery?.repos ?? [];
  const mergedRepos = receipts.filter((repo) => !repo.skipped && repo.merged === true).length;
  const partial = mergedRepos > 0 && mergedRepos < receipts.filter((repo) => !repo.skipped).length;
  if (run.phase === "done" || run.status === "done") {
    const cleanup = new Map([
      run.delivery?.cleanup, ...receipts.map((repo) => repo.cleanup), ...(run.cleanupReceipts ?? []),
    ].flatMap((receipt) => receipt ? [[receipt.workspaceId, receipt] as const] : []));
    const labels = { completed: "清理已完成", skipped: "已跳过清理", pending: "清理待确认", failed: "清理失败" };
    const cleanupDetails = [...cleanup.values()].map((receipt) =>
      [labels[receipt.status], receipt.reason].filter(Boolean).join(" · "));
    if ((run.preview?.status === "ready" && run.delivery?.previewReleased === false) ||
        (run.repos ?? []).some((repo) => repo.preview?.status === "ready" &&
          (receipts.find((receipt) => receipt.projectId === repo.projectId)?.previewReleased ?? repo.previewReleased) === false)) {
      cleanupDetails.push("预览已保留");
    }
    const externalMerge = run.delivery?.merged &&
      (run.delivery.prMergedBy === "external" || run.delivery.summary.includes("已人工确认外部合并"));
    if (externalMerge && run.delivery) cleanupDetails.unshift(run.delivery.summary);
    const label = externalMerge ? "已确认外部合并"
      : partial ? "部分仓库已合并"
      : run.delivery?.merged ? "已合并完成"
      : run.delivery?.mode === "complete-report" ? "已归档报告"
      : run.delivery?.mode === "push-pr" && hasPrEvidence(run) ? "已交付 PR" : "已完成";
    return state(label, [...new Set(cleanupDetails)].join(" · "));
  }
  if (canRecoverRemoteDelivery(run)) return state("合并状态未确认", workbenchTechnicalIssue(run.lastError) ?? "远端 PR 漂移 / 对账暂停");
  const pr = hasPrEvidence(run);
  const events = run.events ?? [];
  const last = events.at(-1);
  if (run.status === "failed" || run.status === "interrupted") {
    const needsReconcile = run.phase === "review" && (pr || run.legacyRemoteRecovery ||
      last?.kind === "reconcile_held" || last?.kind === "remote_delivery_paused");
    const label = needsReconcile ? "合并状态未确认" : run.status === "failed" ? "执行失败"
      : run.lastError?.trim() ? "已中断" : "已暂停";
    return state(label, [partial ? "部分仓库已有合并回执" : null, workbenchTechnicalIssue(run.lastError)].filter(Boolean).join(" · "));
  }
  if (run.phase !== "review" || !["ready", "running"].includes(run.status)) return null;

  const step = events.findLast((event) => event.phase === "review" &&
    ["review_ready", "review_cap_reached", "requirement_changed", "run_failed", "run_paused",
      "run_interrupted", "run_resumed", "run_retried", "delivery_failed", "reconcile_held",
      "remote_delivery_paused", "delivery_started", "pr_opening", "pr_opened", "ci_waiting", "pr_merging", "pr_ready", "pr_reconciled", "remote_head_synced"]
      .includes(event.kind));
  if (run.remoteActivity) {
    if (step?.kind === "ci_waiting") return state("等待 CI", step.detail, true);
    if (step?.kind === "pr_merging") return state("合并中", step.detail, true);
    if (step?.kind === "pr_opening" || (step?.kind === "delivery_started" && step.detail.includes("push-pr"))) {
      return state("创建 PR 中", step.detail, true);
    }
    if (step?.kind === "pr_opened" || step?.kind === "delivery_started" || run.status === "running") {
      return state("交付中", step?.detail, true);
    }
  }
  if (hasResumedLegacyDelivery(run)) {
    return state("合并状态未确认", hasLegacyPrReceipt(run) ? "请核对原始 PR 回执后继续交付" : "缺少原始 PR 回执，请人工核对");
  }
  if (pr && run.delivery?.prState === "closed" && !run.delivery.merged) return state("PR 已关闭（未合并）", run.delivery.summary);
  if (pr && run.delivery?.prState === "merged" && !partial) return state("PR 已合并，待确认交付", run.delivery.summary);
  if (pr && (step?.kind === "pr_ready" || step?.kind === "pr_reconciled")) {
    const merged = run.delivery?.merged && !partial;
    return state(merged ? "PR 已合并，待确认交付" : partial ? "部分仓库已合并，待人工核对" : "PR 待人工合并", run.stopAt === "pr" && !merged && !partial ? "等待人工合并，可刷新 PR 状态核对进度" : step.detail);
  }
  if (pr && run.status === "ready") return state("已有 PR，待核对", partial ? "部分仓库已有合并回执" : "");
  return null;
}

export function readableWorkbenchIssue(value: string | null | undefined): string | undefined {
  const sentence = value?.trim().split(/[。！？\n]/, 1)[0]?.trim();
  if (!sentence || sentence.length > 120 || !/[\p{Script=Han}]/u.test(sentence)) return undefined;
  if (/(?:[\\/]|https?:|[\w.+-]+@[\w.-]+|[A-Za-z0-9_-]{24,}|(?:token|password|secret|api[_ -]?key|authorization|密码|密钥|令牌)\s*[:：=]|(?:Error|Exception):|Bearer\s|[<>=\x60])/iu.test(sentence)) {
    return undefined;
  }
  return sentence + "。";
}

export function workbenchTechnicalIssue(value: string | null | undefined): string | undefined {
  const line = value?.split(/\r?\n/).map((part) => part.trim()).find(Boolean);
  if (!line || line.length > 240 || !/[\p{L}]/u.test(line)) return undefined;
  if (/(?:^(?:at |File |Traceback)|[\p{Cc}\p{Cf}\\/@<>=`{}]|\b[A-Za-z0-9_-]{20,}\b|\b(?:bearer|basic|token|password|passphrase|secret|credentials?|authorization|(?:set[-_ ]?)?cookie|api[-_ ]?key|private[-_ ]?key|session[-_ ]?(?:id|key)|ssh[-_ ]?key|x[-_ ]?auth|access[-_ ]?key)\b|密码|口令|密钥|令牌|凭据)/iu.test(line)) {
    return undefined;
  }
  return line;
}

export function additionalWorkbenchTechnicalIssue(
  value: string | null | undefined,
  visibleIssue: string | undefined,
): string | undefined {
  const technicalIssue = workbenchTechnicalIssue(value);
  if (!technicalIssue || !visibleIssue) return technicalIssue;

  const summary = visibleIssue.trim().replace(/[。.!！?？]+$/u, "");
  if (technicalIssue.replace(/[。.!！?？]+$/u, "") === summary) return undefined;
  if (technicalIssue.startsWith(summary) && /^[。！？]/u.test(technicalIssue.slice(summary.length))) {
    return workbenchTechnicalIssue(technicalIssue.slice(summary.length + 1));
  }
  return technicalIssue;
}

function plainIssue(value: string | null | undefined): string | undefined {
  const text = readableWorkbenchIssue(value);
  if (!text || /\b(?:HEAD|PR|git|HTTP|unverified|worktree|revision)\b|[a-z]+_[a-z]+|工作树|回执|对账|原岗位/i.test(text)) return undefined;
  return text;
}

export function workbenchRunOverview(run: FactoryRun): {
  status: string;
  tone?: FactoryTone;
  impact?: string;
  issue?: string;
  next?: string;
} {
  const delivery = deliveryPresentation(run);
  const preview = Boolean(conversationPreviews(run).primaryUrl);
  if (isTerminalRun(run)) return { status: run.status === "canceled" ? "已丢弃" : "已完成" };
  if (isFactoryPermissionWaiting(run)) {
    return { status: "需要授权", tone: "warning", impact: "这一步停下来了。请查看具体请求，再决定是否允许。" };
  }
  if (canRecoverRemoteDelivery(run) || hasResumedLegacyDelivery(run)) {
    return { status: "合并状态未确认", impact: "现有合并请求的状态尚未确认，任务暂时无法收尾。" };
  }
  if (run.status === "failed" || run.status === "interrupted") {
    const step = run.phase === "prepare" ? "规划" : run.phase === "build" && run.activeSlot !== "reviewer" ? "实现" : "复核";
    const technicalIssue = workbenchTechnicalIssue(run.lastError);
    const issue = plainIssue(technicalIssue);
    const httpStatus = technicalIssue?.match(/(?:HTTP(?: status)?|status(?: code)?|(?:server|API) returned)\s*[:：]?\s*(401|403|429|502|503|504)\b/i)?.[1];
    const serviceUnavailable = httpStatus === "502" || httpStatus === "503" || httpStatus === "504";
    const accessDenied = httpStatus === "401" || httpStatus === "403";
    if (run.status === "failed") {
      const missingDateColumn = issue && /(?:CSV|导入)/iu.test(issue) &&
        /(?:缺少|缺失|没有)[^。；]{0,16}日期[^。；]{0,8}(?:列|字段)/u.test(issue);
      const impact = preview ? "仍可查看上一次生成的效果。" : run.phase === "prepare"
        ? "方案还未生成，任务未开始实施。"
        : run.phase === "build" ? "改动未完成，暂时没有可供查看的预览。"
        : "复核未完成，暂不能交付。";
      return {
        status: step + "失败",
        issue: missingDateColumn ? issue
          : serviceUnavailable ? "服务暂时连不上。"
          : accessDenied ? "当前账号没有访问权限。"
          : httpStatus === "429" ? "请求太频繁，服务暂时不接受新任务。"
          : issue ?? (technicalIssue ? "下方详情中有失败原因。" : "记录中没有可显示的具体原因。"),
        impact,
        next: missingDateColumn ? "补齐日期列后重试。"
          : serviceUnavailable || httpStatus === "429" ? "稍后可以再试一次。"
          : accessDenied ? "请检查登录状态和账号权限。"
          : undefined,
      };
    }
    return run.lastError?.trim()
      ? { status: step + "中断", issue, impact: factoryCanPreserveChanges(run)
          ? "可以保留已有改动，从这里继续。" : "任务停在当前步骤。" }
      : { status: "已暂停" };
  }
  if (run.status === "running" || delivery?.active) {
    const parallel = run.activeSlot === "reviewer" ? summarizeParallelReview(run) : null;
    const status = delivery?.label === "等待 CI" ? "正在等待合并检查"
      : delivery?.label === "合并中" ? "正在合并改动"
      : delivery?.label === "创建 PR 中" ? "正在创建合并请求"
      : run.remoteActivity ? "正在准备交付"
      : run.phase === "prepare" ? "正在整理方案"
      : parallel ? (parallel.running > 0
          ? `正在并行复核（${parallel.completed}/${parallel.total}，${parallel.running} 路进行中）`
          : `正在并行复核（${parallel.completed}/${parallel.total}）`)
      : run.activeSlot === "reviewer" || run.phase === "review" ? "正在复核结果"
      : run.events.at(-1)?.kind === "preview_started" ? "正在准备预览"
      : ["check_started", "checks_started"].includes(run.events.at(-1)?.kind ?? "") ? "正在检查"
      : run.reworkRound > 0 ? "正在修改"
      : "正在实现改动";
    return { status, tone: "info" };
  }
  if (run.phase === "prepare" && run.status === "needs_input") return { status: "等待确认方案" };
  if (run.phase === "review" && run.status === "ready") {
    if (hasPrEvidence(run)) {
      if (delivery?.label === "PR 已合并，待确认交付") {
        return { status: "已合并", impact: "改动已合并，工厂还未记录完成。" };
      }
      if (delivery?.label === "PR 已关闭（未合并）") {
        return { status: "合并请求已关闭", impact: "这次改动尚未合入目标分支。" };
      }
      if (delivery?.label === "PR 待人工合并" || run.delivery?.prState === "open") {
        return { status: "等待合并", impact: "合并请求已建好，改动还未合入目标分支。" };
      }
      return { status: "合并状态未确认", impact: "已有合并请求，工厂尚未确认合并结果。" };
    }
    const readiness = reviewReadyPresentation(run);
    const previewImpact = run.preview?.status === "failed" ? "预览未能启动，当前无法打开效果页。" : "";
    if (readiness.kind === "preview-failed") {
      return { status: readiness.label, tone: readiness.tone, impact: previewImpact };
    }
    if (readiness.kind === "blocked") {
      return {
        status: readiness.label,
        tone: readiness.tone,
        impact: ["暂不能交付。", previewImpact].filter(Boolean).join(" "),
        issue: [...(run.review?.blockers ?? []), ...(run.review?.unverified ?? [])]
          .map(workbenchTechnicalIssue).map(plainIssue).find(Boolean),
      };
    }
    if (run.executionKind === "ops-local" && !run.checkRuns.length) {
      return { status: readiness.label, tone: readiness.tone, impact: "报告已准备好，没有运行自动检查。" };
    }
    return { status: preview ? "可查看效果" : "复核完成", tone: readiness.tone };
  }
  return { status: "等待执行" };
}

export function reviewFixRequest(run: FactoryRun): string | null {
  if (run.phase !== "review" || run.status !== "ready" || run.executionKind !== "git-code" ||
      run.archivedAt || run.remoteActivity || run.recoveryPending || run.remoteDelivery?.length || hasPrEvidence(run) || deliveryPresentation(run) ||
      !snapshotVerificationBlockReason(run)) return null;
  return "请按原需求核对现有改动，修复检查或复核发现的问题，补跑缺少的检查并重新复核。保留现有授权范围，无法验证的项目如实说明。";
}

export function saveResultHint(run: FactoryRun, cleanup: boolean): string {
  const isolated = run.worktreeIsolated || run.repos.some((repo) => repo.worktreeIsolated);
  const effects = run.executionKind === "ops-local"
    ? "结束任务并保存报告。"
    : "结束任务，改动只保存在本地。" + (cleanup && isolated ? "会清理没有未保存改动的临时目录。" : "");
  return effects + (conversationPreviews(run).primaryUrl ? "当前预览会关闭。" : "");
}

export function runControlActions(run: DeliveryState): ("pause" | "resume" | "retry")[] {
  if (isTerminalRun(run)) return [];
  if (canRecoverRemoteDelivery(run)) {
    if (run.remoteDelivery?.every((intent) => typeof intent.prNumber === "number")) return [];
    if (run.status === "interrupted") return ["resume"];
    return run.status === "failed" ? ["retry"] : [];
  }
  if (run.status === "running") return run.remoteActivity ? [] : ["pause"];
  if (run.status === "interrupted") return ["resume"];
  return run.status === "failed" ? ["retry"] : [];
}

type VerificationRun = Parameters<typeof getVerificationBlockReason>[0];

export function snapshotVerificationBlockReason(run: VerificationRun): string | null {
  const changed = run.repos.filter((repo) => repo.isGitRepo && !repo.merged &&
    ((repo.diffStats?.fileCount ?? 0) > 0 || repo.diffStats?.files.length || repo.prNumber || repo.prUrl || repo.prPlatform));
  return getVerificationBlockReason(run, changed.map((repo) => repo.projectId));
}

export function reviewReadiness(run: VerificationRun): { label: string; tone: "danger" | "warning" | "success" } {
  const checks = latestCheckRunsByCommand(run.checkRuns);
  const reviewBlocked = run.review !== null &&
    (run.review.verdict !== "approved" || run.review.blockers.some((item) => item.trim()));
  const issues = checks.map(getCheckIssue);
  const unknownTests = issues.includes(UNKNOWN_TEST_EVIDENCE);
  const checksFailed = issues.some((issue) => issue !== null && issue !== UNKNOWN_TEST_EVIDENCE);
  const reasons = [
    unknownTests ? UNKNOWN_TEST_EVIDENCE : null,
    reviewBlocked ? "复核发现问题" : !run.review ? "待独立复核" : null,
    checksFailed ? "自动检查未通过" : checks.length === 0 && run.executionKind === "git-code" ? "未跑自动检查" : null,
    run.review?.unverified.some((item) => item.trim()) ? "部分未验证" : null,
  ].filter(Boolean);
  if (reasons.length > 0) {
    return { label: reasons.join(" · "), tone: reviewBlocked || checksFailed ? "danger" : "warning" };
  }
  if (snapshotVerificationBlockReason(run)) return { label: "还有项目没检查", tone: "warning" };
  if (checks.length === 0) return { label: "待核对归档", tone: "warning" };
  return { label: run.executionKind === "ops-local" ? "可以归档" : "可以验收", tone: "success" };
}

export function reviewReadyPresentation(run: VerificationRun & Partial<Pick<FactoryRun, "preview">>) {
  const readiness = reviewReadiness(run);
  if (snapshotVerificationBlockReason(run)) return { ...readiness, kind: "blocked" as const };
  if (run.preview?.status === "failed") {
    return { label: "预览失败", tone: "danger" as const, kind: "preview-failed" as const };
  }
  return { ...readiness, kind: "ready" as const };
}

export function reviewReadinessLabel(run: FactoryRun): string {
  return reviewReadiness(run).label;
}

export function needsUserAttention(run: DeliveryState): boolean {
  if (isTerminalRun(run)) return false;
  if (run.status === "running") return isFactoryPermissionWaiting(run);
  return !deliveryPresentation(run)?.active;
}

export function isActiveRun(run: DeliveryState): boolean {
  return !isTerminalRun(run) && !needsUserAttention(run);
}

export function isDeletableRun(run: Pick<FactoryRun, "phase" | "status">): boolean {
  return isTerminalRun(run);
}

function shortProjectName(name: string, fallback = "项目"): string {
  const trimmed = name.trim();
  return trimmed.split("/").at(-1) || trimmed || fallback;
}

export function runProjectDisplayLabel(
  run: Pick<FactoryRun, "projectName" | "projectGroupName" | "repos">,
): string {
  const repos = run.repos ?? [];
  if (repos.length > 1) {
    const groupName = run.projectGroupName?.trim();
    if (groupName) {
      return `${groupName} (${repos.length} 仓)`;
    }
    const orderedNames = [...repos]
      .sort((left, right) => left.order - right.order)
      .map((repo) => shortProjectName(repo.projectName, repo.alias.trim() || "项目"));
    const head = orderedNames.slice(0, 2).join(" + ");
    return orderedNames.length > 2 ? `${head} +${orderedNames.length - 2}` : head;
  }
  return shortProjectName(run.projectName);
}

export function runTitle(run: Pick<FactoryRun, "id" | "title" | "requirement" | "projectName">): string {
  const title = run.title.trim();
  if (title.length > 0) return title;
  const firstLine = run.requirement.trim().split(/\r?\n/)[0]?.trim() ?? "";
  if (firstLine.length > 0) {
    return firstLine.length > 48 ? `${firstLine.slice(0, 48).trimEnd()}…` : firstLine;
  }
  const project = run.projectName.trim();
  return project ? `${project} · ${run.id.slice(0, 6)}` : `任务 · ${run.id.slice(0, 6)}`;
}

export function runStatusBadge(
  run: FactoryRun,
): { label: string; tone: FactoryTone } {
  if (isFactoryPermissionWaiting(run)) return { label: "需要授权", tone: "warning" };
  const delivery = deliveryPresentation(run);
  if (delivery) return {
    label: delivery.label,
    tone: delivery.active ? "info" : run.phase === "done" ? "success"
      : run.phase === "canceled" ? "muted" : run.status === "failed" ? "danger" : "warning",
  };
  if (run.phase === "done" || run.status === "done") {
    return { label: "已完成", tone: "success" };
  }
  if (run.phase === "canceled" || run.status === "canceled") {
    return { label: "已放弃", tone: "muted" };
  }
  if (run.status === "failed") {
    return { label: "需要处理", tone: "danger" };
  }
  if (run.status === "interrupted") {
    return { label: "需要处理", tone: "warning" };
  }
  if (run.phase === "prepare" && run.status === "needs_input") {
    return { label: "等你拍板", tone: "warning" };
  }
  if (run.phase === "review" && run.status === "ready") {
    const { label, tone } = reviewReadyPresentation(run);
    return { label, tone };
  }
  if (run.phase === "build" && run.status === "running") {
    if (run.activeSlot === "reviewer") {
      const parallel = summarizeParallelReview(run);
      return {
        label: parallel ? `并行复核 ${parallel.completed}/${parallel.total}` : "正在复核",
        tone: "info",
      };
    }
    if (run.reworkRound > 0) {
      return { label: `修改中 ${run.reworkRound}/${run.maxRework}`, tone: "warning" };
    }
    return { label: "正在做", tone: "info" };
  }
  if (run.phase === "prepare" && run.status === "running") {
    return { label: "正在做", tone: "info" };
  }
  return {
    label: run.status === "running" ? "正在做" : "需要处理",
    tone: run.status === "running" ? "info" : "warning",
  };
}

function attentionSortPriority(run: Pick<FactoryRun, "phase" | "status">): number {
  if ((run.phase === "prepare" && run.status === "needs_input") || (run.phase === "review" && run.status === "ready")) {
    return 0;
  }
  if (run.status === "needs_input" || run.status === "ready") return 1;
  if (run.status === "failed") return 2;
  return 3;
}

function tokenizeQuery(query: string): string[] {
  const trimmed = query.trim().toLowerCase();
  return trimmed.length > 0 ? trimmed.split(/\s+/) : [];
}

function runMatchesWords(
  run: FactoryRun,
  words: readonly string[],
  extraFields: readonly string[] = [],
): boolean {
  if (words.length === 0) return true;
  const humanPhase =
    run.phase === "prepare" || run.phase === "build" || run.phase === "review"
      ? HUMAN_PHASE_LABELS[run.phase]
      : "";
  const repoFields: string[] = [];
  for (const repo of run.repos ?? []) {
    repoFields.push(repo.projectName, repo.alias, repo.branch ?? "");
  }
  const fields = [
    run.title,
    run.projectName,
    run.projectGroupName ?? "",
    run.branch ?? "",
    run.requirement,
    run.workspaceName,
    run.id,
    humanPhase,
    HUMAN_EXECUTION_KIND_LABELS[run.executionKind],
    runStatusBadge(run).label,
    workbenchRunOverview(run).status,
    FACTORY_PHASE_LABELS[run.phase],
    FACTORY_STATUS_LABELS[run.status],
    ...repoFields,
    ...extraFields,
  ].map((value) => value.toLowerCase());
  return words.every((word) => fields.some((field) => field.includes(word)));
}

export function buildTriageQueue(
  runs: readonly FactoryRun[],
  query = "",
): TriageQueue {
  const normalizedQuery = query.trim();
  const words = tokenizeQuery(normalizedQuery);

  const needsYou: FactoryRun[] = [];
  const active: FactoryRun[] = [];
  const completed: FactoryRun[] = [];

  for (const run of runs) {
    if (!runMatchesWords(run, words)) continue;
    if (isTerminalRun(run)) {
      completed.push(run);
    } else if (needsUserAttention(run)) {
      needsYou.push(run);
    } else {
      active.push(run);
    }
  }

  needsYou.sort(
    (left, right) =>
      attentionSortPriority(left) - attentionSortPriority(right) ||
      newestRunsFirst(left, right),
  );
  active.sort(newestRunsFirst);
  completed.sort(newestRunsFirst);

  const hasOpenWork = needsYou.length > 0 || active.length > 0;
  const groups: [TriageRunGroup, TriageRunGroup, TriageRunGroup] = [
    {
      key: "needsYou",
      title: "等你处理",
      tone: "warning",
      defaultCollapsed: false,
      runs: needsYou,
    },
    {
      key: "active",
      title: "正在做",
      tone: "info",
      defaultCollapsed: false,
      runs: active,
    },
    {
      key: "completed",
      title: "已完成",
      tone: "success",
      defaultCollapsed: hasOpenWork,
      runs: completed,
    },
  ];

  return {
    query: normalizedQuery,
    needsYou,
    active,
    completed,
    groups,
    counts: {
      total: runs.length,
      needsYou: needsYou.length,
      active: active.length,
      completed: completed.length,
      matched: needsYou.length + active.length + completed.length,
    },
  };
}

export function primaryConversationAgentId(
  run: Pick<FactoryRun, "activeAgentId" | "leadAgentId" | "slotAgentIds"> | null | undefined,
): string | null {
  if (!run) return null;
  const active = run.activeAgentId?.trim();
  if (active) return active;
  const lead = run.leadAgentId?.trim();
  if (lead) return lead;
  const planner = run.slotAgentIds?.planner?.trim();
  if (planner) return planner;
  return null;
}

function inboxExceptionPriority(run: FactoryRun): number {
  if (isFactoryPermissionWaiting(run)) return 0;
  if (run.status === "failed" || (run.review?.blockers.length ?? 0) > 0) return 0;
  if (
    (run.phase === "prepare" && run.status === "needs_input") ||
    (run.phase === "review" && run.status === "ready")
  ) {
    return 1;
  }
  if (run.status === "interrupted") return 2;
  return 3;
}

export function isArchivedRun(run: Pick<FactoryRun, "archivedAt">): boolean {
  return Boolean(run.archivedAt);
}

export function buildInboxBuckets(
  runs: readonly FactoryRun[],
  query = "",
  _nowMs?: number,
  _stallThresholdMs?: number,
): InboxBuckets {
  const normalizedQuery = query.trim();
  const words = tokenizeQuery(normalizedQuery);

  const exceptions: FactoryRun[] = [];
  const inProgress: FactoryRun[] = [];
  const completed: FactoryRun[] = [];
  const archived: FactoryRun[] = [];

  for (const run of runs) {
    if (!runMatchesWords(run, words)) continue;
    if (isArchivedRun(run)) {
      archived.push(run);
      continue;
    }
    if (isTerminalRun(run)) {
      completed.push(run);
      continue;
    }
    if (needsUserAttention(run)) {
      exceptions.push(run);
    } else {
      inProgress.push(run);
    }
  }

  exceptions.sort(
    (left, right) =>
      inboxExceptionPriority(left) - inboxExceptionPriority(right) ||
      newestRunsFirst(left, right),
  );
  inProgress.sort(newestRunsFirst);
  completed.sort(newestRunsFirst);
  archived.sort(
    (left, right) =>
      parseTimestamp(right.archivedAt ?? right.updatedAt) -
        parseTimestamp(left.archivedAt ?? left.updatedAt) ||
      newestRunsFirst(left, right),
  );

  const hasOpenWork = exceptions.length > 0 || inProgress.length > 0;
  const groups: [InboxRunGroup, InboxRunGroup, InboxRunGroup] = [
    {
      key: "exceptions",
      title: "需要你处理",
      tone: "warning",
      defaultCollapsed: false,
      runs: exceptions,
    },
    {
      key: "inProgress",
      title: "后台推进中",
      tone: "info",
      defaultCollapsed: false,
      runs: inProgress,
    },
    {
      key: "completed",
      title: "已完成",
      tone: "success",
      defaultCollapsed: hasOpenWork,
      runs: completed,
    },
  ];

  return {
    query: normalizedQuery,
    exceptions,
    inProgress,
    completed,
    archived,
    groups,
    counts: {
      total: runs.length,
      exceptions: exceptions.length,
      inProgress: inProgress.length,
      completed: completed.length,
      archived: archived.length,
      matched: exceptions.length + inProgress.length + completed.length,
    },
  };
}

export function resolveSelectedRunId(
  currentId: string | null | undefined,
  runs: readonly FactoryRun[],
  queue: SelectionQueueSource,
): string | null {
  if (currentId && runs.some((run) => run.id === currentId)) {
    return currentId;
  }

  const primary = "exceptions" in queue ? queue.exceptions : queue.needsYou;
  const secondary = "inProgress" in queue ? queue.inProgress : queue.active;

  return (
    primary[0]?.id ??
    secondary[0]?.id ??
    queue.completed[0]?.id ??
    null
  );
}

function buildReworkSuffix(run: Pick<FactoryRun, "reworkRound" | "maxRework">): string {
  return run.reworkRound > 0 ? ` · 修改 ${run.reworkRound}/${run.maxRework}` : "";
}

function makeStep(
  phase: PhaseStepPhase,
  index: 1 | 2 | 3,
  status: PhaseStepStatus,
  subLabel: string,
): PhaseStepItem {
  const title = HUMAN_PHASE_LABELS[phase];
  return {
    phase,
    index,
    title,
    label: title,
    status,
    subLabel,
  };
}

export function buildPhaseStepper(run: FactoryRun): [PhaseStepItem, PhaseStepItem, PhaseStepItem] {
  const reworkSuffix = buildReworkSuffix(run);
  const prepareDoneSubLabel = run.skipPlanConfirm ? "已自动开始" : "方向已定";

  if (run.phase === "prepare") {
    let prepareStatus: PhaseStepStatus = "waiting";
    let prepareSubLabel = "等你拍板";
    if (run.status === "running") {
      prepareStatus = "current";
      prepareSubLabel = run.plan ? "按意见调整方案" : "正在看代码定方案";
    } else if (run.status === "failed") {
      prepareStatus = "error";
      prepareSubLabel = "需要处理";
    } else if (run.status === "interrupted") {
      prepareStatus = "error";
      prepareSubLabel = "已暂停，可继续";
    }
    return [
      makeStep("prepare", 1, prepareStatus, prepareSubLabel),
      makeStep("build", 2, "pending", "等方向确认"),
      makeStep("review", 3, "pending", "等改动完成"),
    ];
  }

  if (run.phase === "build") {
    let buildStatus: PhaseStepStatus = "current";
    let buildSubLabel = `正在写改动${reworkSuffix}`;
    if (run.status === "running") {
      buildStatus = "current";
      if (run.activeSlot === "reviewer") {
        const parallel = summarizeParallelReview(run);
        buildSubLabel = parallel
          ? `并行复核 ${parallel.completed}/${parallel.total}${reworkSuffix}`
          : `正在做复核${reworkSuffix}`;
      } else if (run.activeSlot === "builder") {
        buildSubLabel = `正在写改动${reworkSuffix}`;
      } else {
        buildSubLabel = `正在跑验证${reworkSuffix}`;
      }
    } else if (run.status === "failed") {
      buildStatus = "error";
      buildSubLabel = `需要处理${reworkSuffix}`;
    } else if (run.status === "interrupted") {
      buildStatus = "error";
      buildSubLabel = `已暂停${reworkSuffix}`;
    } else {
      buildStatus = "waiting";
      buildSubLabel = `等你确认${reworkSuffix}`;
    }
    return [
      makeStep("prepare", 1, "done", prepareDoneSubLabel),
      makeStep("build", 2, buildStatus, buildSubLabel),
      makeStep("review", 3, "pending", "等改动完成"),
    ];
  }

  if (run.phase === "review") {
    const hasRemainingBlockers =
      (run.review?.blockers.length ?? 0) > 0 && run.reworkRound >= run.maxRework;
    const buildSubLabel = hasRemainingBlockers
      ? `修改已达上限 (${run.reworkRound}/${run.maxRework})`
      : run.reworkRound > 0
        ? `已完成${reworkSuffix}`
        : "已完成";

    let reviewStatus: PhaseStepStatus = "waiting";
    let reviewSubLabel = "可以验收";
    if (run.status === "running") {
      reviewStatus = "current";
      reviewSubLabel = "正在交付";
    } else if (run.status === "failed") {
      reviewStatus = "error";
      reviewSubLabel = "交付遇到问题";
    } else if (run.status === "interrupted") {
      reviewStatus = "error";
      reviewSubLabel = "已暂停，可继续";
    }
    return [
      makeStep("prepare", 1, "done", prepareDoneSubLabel),
      makeStep("build", 2, "done", buildSubLabel),
      makeStep("review", 3, reviewStatus, reviewSubLabel),
    ];
  }

  if (run.phase === "done") {
    const buildSubLabel = run.reworkRound > 0 ? `已完成${reworkSuffix}` : "已完成";
    const reviewSubLabel = run.delivery
      ? HUMAN_DELIVERY_LABELS[run.delivery.mode]
      : "已完成";
    return [
      makeStep("prepare", 1, "done", prepareDoneSubLabel),
      makeStep("build", 2, "done", buildSubLabel),
      makeStep("review", 3, "done", reviewSubLabel),
    ];
  }

  const reachedReview =
    run.review !== null || run.events.some((event) => event.phase === "review");
  const reachedBuild =
    reachedReview ||
    run.build !== null ||
    run.events.some((event) => event.phase === "build");

  if (reachedReview) {
    return [
      makeStep("prepare", 1, "done", prepareDoneSubLabel),
      makeStep("build", 2, "done", run.reworkRound > 0 ? `已完成${reworkSuffix}` : "已完成"),
      makeStep("review", 3, "error", "已放弃"),
    ];
  }
  if (reachedBuild) {
    return [
      makeStep("prepare", 1, "done", prepareDoneSubLabel),
      makeStep("build", 2, "error", `已放弃${reworkSuffix}`),
      makeStep("review", 3, "pending", "未开始"),
    ];
  }
  return [
    makeStep("prepare", 1, "error", "已放弃"),
    makeStep("build", 2, "pending", "未开始"),
    makeStep("review", 3, "pending", "未开始"),
  ];
}

export function safeUrl(value: string | null | undefined): string | null {
  if (!value) return null;
  if (!/^https?:\/\/[^/?#]/i.test(value) || /[\s<>\\\u0000-\u001f\u007f]/.test(value)) {
    return null;
  }
  try {
    const parsed = new URL(value);
    return parsed.hostname && !parsed.username && !parsed.password ? parsed.href : null;
  } catch {
    return null;
  }
}

export function readyPreviewUrlFromObject(preview: FactoryPreview | null | undefined): string | null {
  if (!preview || preview.status !== "ready") return null;
  return safeUrl(preview.url);
}

export function isRunCanceled(run: Pick<FactoryRun, "phase" | "status">): boolean {
  return run.phase === "canceled" || run.status === "canceled";
}

export function isRunDone(run: Pick<FactoryRun, "phase" | "status">): boolean {
  return run.phase === "done" || run.status === "done";
}

function resolveRepoPreviewReleased(
  run: FactoryRun,
  repo: FactoryRepoTarget,
): boolean | null {
  if (repo.previewReleased === true || run.delivery?.previewReleased === true) {
    return true;
  }
  const deliveredRepo = run.delivery?.repos?.find(
    (item) => item.projectId === repo.projectId,
  );
  if (typeof deliveredRepo?.previewReleased === "boolean") {
    return deliveredRepo.previewReleased;
  }
  if (typeof run.delivery?.previewReleased === "boolean") {
    return run.delivery.previewReleased;
  }
  return null;
}

function canShowPreviewWithReleaseState(
  done: boolean,
  released: boolean | null,
): boolean {
  if (released === true) return false;
  if (done) return released === false;
  return true;
}

function collectVisibleRepoPreviews(
  run: FactoryRun,
  orderedRepos: readonly FactoryRepoTarget[],
): { id: string; name: string; role: FactoryRepoTarget["role"]; url: string }[] {
  if (isRunCanceled(run)) return [];
  const done = isRunDone(run);
  const items: { id: string; name: string; role: FactoryRepoTarget["role"]; url: string }[] = [];
  for (const repo of orderedRepos) {
    const released = resolveRepoPreviewReleased(run, repo);
    if (!canShowPreviewWithReleaseState(done, released)) continue;
    const url = readyPreviewUrlFromObject(repo.preview);
    if (url) {
      items.push({ id: repo.projectId, name: repo.projectName, role: repo.role, url });
    }
  }
  return items;
}

function resolveVisiblePrimaryPreviewUrl(
  run: FactoryRun,
  visibleRepoPreviews: readonly { role: FactoryRepoTarget["role"]; url: string }[],
): string | null {
  if (isRunCanceled(run)) return null;
  const done = isRunDone(run);
  const runReleased = resolvePreviewReleased(run.delivery);
  if (canShowPreviewWithReleaseState(done, runReleased)) {
    const direct = readyPreviewUrlFromObject(run.preview);
    if (direct) return direct;
  }
  const frontend = visibleRepoPreviews.find((item) => item.role === "frontend");
  if (frontend) return frontend.url;
  return visibleRepoPreviews[0]?.url ?? null;
}

export function describeLocalBranchCleanup(delivery: FactoryDelivery | null | undefined): string[] {
  if (!delivery) return [];
  const format = (label: string, item: Pick<FactoryDelivery, "localBranchDeleted" | "localBranchCleanupReason">) =>
    item.localBranchDeleted ? [`${label}已删除`]
      : item.localBranchCleanupReason ? [`${label}保留或跳过：${item.localBranchCleanupReason}`] : [];
  return delivery.repos?.length
    ? delivery.repos.flatMap((repo) => format(`${repo.alias} 本地分支`, repo))
    : format("本地分支", delivery);
}

export function resolvePreviewReleased(delivery: FactoryDelivery | null | undefined): boolean | null {
  if (!delivery) return null;
  if (typeof delivery.previewReleased === "boolean") {
    return delivery.previewReleased;
  }
  if (
    delivery.repos &&
    delivery.repos.length > 0 &&
    delivery.repos.every((repo) => typeof repo.previewReleased === "boolean")
  ) {
    return delivery.repos.every((repo) => repo.previewReleased === true);
  }
  return null;
}

export function conversationPreviews(run: FactoryRun) {
  const ordered = [...(run.repos ?? [])].sort((left, right) => left.order - right.order);
  const repos = collectVisibleRepoPreviews(run, ordered);
  return { repos, primaryUrl: resolveVisiblePrimaryPreviewUrl(run, repos) };
}

function buildPreviewState(run: FactoryRun): AcceptancePreviewState {
  if (!run.preview) {
    return {
      status: "none",
      source: null,
      url: null,
      note: "本项目未配置预览服务，已使用本地构建与测试证据",
      updatedAt: null,
    };
  }
  if (run.preview.status === "ready") {
    const validUrl = conversationPreviews(run).primaryUrl;
    if (validUrl) {
      return {
        status: "ready",
        source: run.preview.source,
        url: validUrl,
        note: run.preview.note?.trim() || "预览服务已就绪",
        updatedAt: run.preview.updatedAt,
      };
    }
    return {
      status: "unavailable",
      source: run.preview.source,
      url: null,
      note: resolvePreviewReleased(run.delivery) === true ? "预览已释放" : "暂无可用预览地址",
      updatedAt: run.preview.updatedAt,
    };
  }
  if (run.preview.status === "failed") {
    return {
      status: "failed",
      source: run.preview.source,
      url: null,
      note: run.preview.note?.trim() || "预览启动失败（不阻塞验收交付）",
      updatedAt: run.preview.updatedAt,
    };
  }
  return {
    status: "unavailable",
    source: run.preview.source,
    url: null,
    note: run.preview.note?.trim() || "本项目未配置预览服务，已使用本地构建与测试证据",
    updatedAt: run.preview.updatedAt,
  };
}

export function buildAcceptanceSummary(run: FactoryRun): AcceptanceSummary {
  const latestChecks = latestCheckRunsByCommand(run.checkRuns);
  const verifiedChecks = latestChecks.filter((check) => !isCheckUnsuccessful(check));
  const failedChecks = latestChecks.filter(isCheckUnsuccessful);
  const previewState = buildPreviewState(run);
  const blockers = dedupeStrings(run.review?.blockers ?? []);
  const advisories = dedupeStrings(run.review?.advisories ?? []);
  const unverified = dedupeStrings(run.review?.unverified ?? []);
  const reworkCapHit = blockers.length > 0 && run.reworkRound >= run.maxRework;
  const changedFilesCount = dedupeStrings(run.build?.changedFiles ?? []).length;
  const commitSha = run.review?.commitSha ?? run.build?.commitSha ?? null;

  let readinessTone: AcceptanceReadinessTone;
  let readinessLabel: string;
  let headline: string;

  if (blockers.length > 0 || failedChecks.length > 0 || run.review?.verdict === "rework") {
    readinessTone = "blocked";
    readinessLabel = "有阻塞需拍板";
    const reasons: string[] = [];
    if (blockers.length > 0) {
      reasons.push(
        reworkCapHit
          ? `修改已达上限，仍有 ${blockers.length} 项必须处理`
          : `仍有 ${blockers.length} 项必须处理的问题`,
      );
    }
    if (failedChecks.length > 0) {
      reasons.push(`${failedChecks.length} 项自动检查未通过`);
    }
    if (reasons.length === 0) {
      reasons.push("复核建议继续修改");
    }
    headline = reasons.join(" · ");
  } else if (verifiedChecks.length === 0) {
    readinessTone = "partial";
    readinessLabel = "未跑自动检查";
    headline = "还未运行自动检查，请人工核对或先点「跑一下检查」";
  } else if (unverified.length > 0 || run.review === null) {
    readinessTone = "partial";
    readinessLabel = "部分未验证";
    const caveats: string[] = [];
    if (unverified.length > 0) {
      caveats.push(`${unverified.length} 项需要人工核对`);
    }
    if (run.review === null) {
      caveats.push("尚未完成复核把关");
    }
    headline = caveats.join(" · ");
  } else if (run.phase === "review" && run.status === "ready" && snapshotVerificationBlockReason(run)) {
    readinessTone = "partial";
    readinessLabel = reviewReadinessLabel(run);
    headline = "还有改动没有检查，暂不能交付。";
  } else {
    readinessTone = "ready";
    readinessLabel = "可以验收";
    headline =
      advisories.length > 0
        ? `自动检查 ${verifiedChecks.length} 项通过，把关已通过（附 ${advisories.length} 条可选建议）`
        : `自动检查 ${verifiedChecks.length} 项通过，把关已通过`;
  }

  return {
    readinessTone,
    readinessLabel,
    headline,
    verifiedChecks,
    failedChecks,
    allCheckRuns: [...run.checkRuns],
    previewState,
    blockers,
    advisories,
    unverified,
    reworkCapHit,
    changedFilesCount,
    commitSha,
  };
}

export function pickWorkspaceRun(
  runs: readonly FactoryRun[],
  workspaceId: string,
): FactoryRun | null {
  return (
    runs
      .filter((run) => run.workspaceId === workspaceId && !isArchivedRun(run))
      .sort(
        (left, right) =>
          Number(!isTerminalRun(right)) - Number(!isTerminalRun(left)) ||
          Number(needsUserAttention(right)) - Number(needsUserAttention(left)) ||
          newestRunsFirst(left, right),
      )[0] ?? null
  );
}

export function summarizeWorkspaceBadge(
  run: FactoryRun | null | undefined,
): WorkspaceBadgeSummary | null {
  if (!run || isTerminalRun(run)) return null;
  if (isFactoryPermissionWaiting(run)) return { label: "需要授权", tone: "warning", icon: "ShieldCheck" };
  if (run.status === "failed") {
    return { label: "需要处理", tone: "danger", icon: "AlertTriangle" };
  }
  if (run.status === "interrupted") {
    return { label: "已暂停", tone: "warning", icon: "Pause" };
  }
  if (run.phase === "prepare" && run.status === "needs_input") {
    return { label: "等你拍板", tone: "warning", icon: "ShieldCheck" };
  }
  if (run.phase === "review" && run.status === "ready") {
    return { ...runStatusBadge(run), icon: "ShieldCheck" };
  }
  if (run.phase === "build") {
    if (run.activeSlot === "reviewer") {
      const parallel = summarizeParallelReview(run);
      return {
        label: parallel ? `并行复核 ${parallel.completed}/${parallel.total}` : "正在复核",
        tone: "info",
        icon: "GitPullRequest",
      };
    }
    if (run.reworkRound > 0) {
      return {
        label: `修改中 ${run.reworkRound}/${run.maxRework}`,
        tone: "warning",
        icon: "RotateCcw",
      };
    }
    return { label: "正在做", tone: "info", icon: "Factory" };
  }
  return { label: "正在做", tone: "info", icon: "Factory" };
}

function profileModelSignature(profile: FactoryProfileInfo | null): string | null {
  if (!profile) return null;
  const provider = profile.provider.trim().toLowerCase();
  const model = profile.model.trim().toLowerCase();
  if (provider || model) return `${provider}:${model}`;
  return profile.id;
}

export function slotBindingSummary(
  profiles: readonly FactoryProfileInfo[],
  slotBindings: Partial<Record<FactorySlot, string | null>>,
): SlotBindingOverview {
  const byId = new Map(profiles.map((profile) => [profile.id, profile]));
  const slots: Record<FactorySlot, FactoryProfileInfo | null> = {
    planner: null,
    builder: null,
    reviewer: null,
  };
  for (const slot of FACTORY_SLOTS) {
    const id = slotBindings[slot] ?? null;
    slots[slot] = id ? byId.get(id) ?? null : null;
  }
  const builderKey = profileModelSignature(slots.builder);
  const reviewerKey = profileModelSignature(slots.reviewer);
  const independent = slots.reviewer && isIndependentReviewerProfile(slots.reviewer, slots.builder?.id);
  const isDualModel = Boolean(independent && builderKey && reviewerKey && builderKey !== reviewerKey);

  let summaryText: string;
  if (!slots.builder || !slots.reviewer) {
    summaryText = "缺少编码或独立复核预设，请检查岗位分配。";
  } else if (!independent) {
    summaryText = "复核不能使用编码岗位、主管或顾问的预设，请另选独立复核岗位。";
  } else if (isDualModel) {
    summaryText = `已用不同模型分工：${slots.builder.name} 写代码，${slots.reviewer.name} 把关`;
  } else {
    summaryText = `写代码和把关目前是同一个模型（${slots.builder.name}），建议给把关换一个模型`;
  }

  return {
    slots,
    isDualModel,
    builderKey,
    reviewerKey,
    summaryText,
  };
}

export function formatCompactTime(iso: string | null | undefined, nowMs = Date.now()): string {
  if (!iso) return "";
  const parsed = Date.parse(iso);
  if (!Number.isFinite(parsed) || !Number.isFinite(nowMs)) return "";
  const diffSeconds = Math.max(0, Math.floor((nowMs - parsed) / 1000));
  if (diffSeconds < 60) return "刚刚";
  const minutes = Math.floor(diffSeconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h`;
  return `${Math.floor(hours / 24)}d`;
}

export function formatDurationMs(durationMs: number): string {
  if (!Number.isFinite(durationMs) || durationMs < 0) return "—";
  if (durationMs < 1000) return `${Math.round(durationMs)}ms`;
  const seconds = durationMs / 1000;
  if (seconds < 60) return `${seconds.toFixed(1)}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes >= 60) {
    const hours = Math.floor(minutes / 60);
    const remMinutes = minutes % 60;
    return remMinutes > 0 ? `${hours}h ${remMinutes}m` : `${hours}h`;
  }
  const remSeconds = Math.round(seconds % 60);
  return `${minutes}m ${remSeconds}s`;
}

export type SidebarIndicatorKey = "running" | "waiting" | "completed";

export type SidebarIndicatorItem = {
  key: SidebarIndicatorKey;
  label: string;
  count: number;
  tone: "info" | "warning" | "success";
};

export type SidebarIndicatorSummary = {
  running: number;
  waiting: number;
  completed: number;
  items: SidebarIndicatorItem[];
  accessibilityLabel: string;
};

export function summarizeSidebarIndicators(
  runs: readonly FactoryRun[],
): SidebarIndicatorSummary {
  let running = 0;
  let waiting = 0;
  let completed = 0;

  for (const run of runs) {
    if (isArchivedRun(run)) {
      continue;
    }
    if (run.phase === "done") {
      completed += 1;
    } else if (run.phase === "canceled") {
      continue;
    } else if (needsUserAttention(run)) {
      waiting += 1;
    } else if (isActiveRun(run)) {
      running += 1;
    }
  }

  const items: SidebarIndicatorItem[] = [];
  if (running > 0) {
    items.push({ key: "running", label: "正在做", count: running, tone: "info" });
  }
  if (waiting > 0) {
    items.push({ key: "waiting", label: "等你处理", count: waiting, tone: "warning" });
  }
  if (completed > 0) {
    items.push({ key: "completed", label: "已完成", count: completed, tone: "success" });
  }

  const accessibilityLabel =
    items.length > 0
      ? `软件工厂，${items.map((item) => `${item.label} ${item.count}`).join("，")}`
      : "软件工厂";

  return { running, waiting, completed, items, accessibilityLabel };
}

export function patchFactorySettings(
  values: FactorySettings,
  patch: Partial<FactorySettings>,
): FactorySettings {
  return {
    ...values,
    ...patch,
    slotProfileIds: {
      ...values.slotProfileIds,
      ...patch.slotProfileIds,
    },
  };
}

export type PlanRiskBadge = {
  level: FactoryRiskLevel;
  label: string;
  tone: FactoryTone;
};

export type PlanQuestionDecisionStatus = "confirmed" | "suggested" | "unconfirmed";

export type CompactPlanOption = {
  value: string;
  label: string;
  shortLabel: string;
  isRecommended: boolean;
  isConfirmed: boolean;
};

export type CompactPlanQuestion = {
  id: string;
  prompt: string;
  shortPrompt: string;
  fullPrompt: string;
  tradeoff: string | null;
  options: CompactPlanOption[];
  recommended: string | null;
  confirmedAnswer: string | null;
  status: PlanQuestionDecisionStatus;
};

export type PlanDecisionBrief = {
  summary: string;
  headline: string;
  executionKind: FactoryExecutionKind | null;
  executionKindLabel: string | null;
  impactLabel: string | null;
  riskBadge: PlanRiskBadge;
  suggestedAnswers: Record<string, string>;
  defaultAnswers: Record<string, string>;
  unconfirmedQuestionIds: string[];
  hasSuggestions: boolean;
  compactQuestions: CompactPlanQuestion[];
  hiddenDetailSummary: string;
};

export type AcceptanceProofBrief = {
  headline: string;
  proofLine: string;
  proofTone: AcceptanceReadinessTone;
  verdictLabel: string;
  previewUrl: string | null;
  criticalBlockerCount: number;
  hiddenDetailSummary: string;
};

const RISK_TONES: Record<FactoryRiskLevel, FactoryTone> = {
  low: "success",
  medium: "warning",
  high: "danger",
};

function normalizeInlineText(value: string): string {
  return value
    .replace(/\r?\n+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function resolveExplicitRecommendation(
  question: FactoryQuestion,
  options: readonly string[],
): string | null {
  const explicit = question.recommended?.trim() ?? "";
  if (explicit.length === 0) return null;
  if (options.length === 0 || options.includes(explicit)) {
    return explicit;
  }
  const matched = options.find((item) => item.trim() === explicit);
  return matched ?? null;
}

function inferPlanRiskLevel(plan: FactoryPlan): FactoryRiskLevel {
  if (plan.riskLevel) return plan.riskLevel;
  if (plan.affectedAreas.length >= 6 || plan.steps.length >= 6) return "high";
  if (plan.affectedAreas.length >= 3 || plan.steps.length >= 4 || plan.questions.length > 0) {
    return "medium";
  }
  return "low";
}

function buildPlanImpactLabel(plan: FactoryPlan): string | null {
  const explicit = plan.impact ? normalizeInlineText(plan.impact) : "";
  if (explicit.length > 0) {
    return explicit;
  }
  const areas = dedupeStrings(plan.affectedAreas);
  if (areas.length === 0) return null;
  if (areas.length === 1) {
    return areas[0];
  }
  return `影响 ${areas.length} 处模块`;
}

export function buildPlanDecisionBrief(
  plan: FactoryPlan,
  existingAnswers?: Readonly<Record<string, string>>,
): PlanDecisionBrief {
  const level = inferPlanRiskLevel(plan);
  const riskBadge: PlanRiskBadge = {
    level,
    label: FACTORY_RISK_LEVEL_LABELS[level],
    tone: RISK_TONES[level],
  };

  const defaultAnswers: Record<string, string> = {};
  const suggestedAnswers: Record<string, string> = {};
  const unconfirmedQuestionIds: string[] = [];

  const compactQuestions: CompactPlanQuestion[] = plan.questions.map((question) => {
    const options = dedupeStrings(question.options);
    const recommended = resolveExplicitRecommendation(question, options);
    const confirmedRaw = existingAnswers?.[question.id]?.trim() ?? "";
    const confirmedAnswer = confirmedRaw.length > 0 ? confirmedRaw : null;

    if (confirmedAnswer !== null) {
      defaultAnswers[question.id] = confirmedAnswer;
    } else {
      unconfirmedQuestionIds.push(question.id);
    }

    if (recommended !== null) {
      suggestedAnswers[question.id] = recommended;
    }

    const status: PlanQuestionDecisionStatus =
      confirmedAnswer !== null
        ? "confirmed"
        : recommended !== null
          ? "suggested"
          : "unconfirmed";

    const fullPrompt = normalizeInlineText(question.prompt);
    const tradeoff = question.tradeoff ? normalizeInlineText(question.tradeoff) || null : null;

    return {
      id: question.id,
      prompt: fullPrompt,
      shortPrompt: fullPrompt,
      fullPrompt,
      tradeoff,
      options: options.map((value) => ({
        value,
        label: value,
        shortLabel: value,
        isRecommended: recommended !== null && value === recommended,
        isConfirmed: confirmedAnswer !== null && value === confirmedAnswer,
      })),
      recommended,
      confirmedAnswer,
      status,
    };
  });

  const detailParts: string[] = [];
  if (plan.steps.length > 0) detailParts.push(`${plan.steps.length} 步实施`);
  if (plan.acceptance.length > 0) detailParts.push(`${plan.acceptance.length} 条验收`);
  if (plan.commands.length > 0) detailParts.push(`${plan.commands.length} 条命令`);
  if (plan.affectedAreas.length > 0) detailParts.push(`${plan.affectedAreas.length} 处影响`);

  const completeSummary = normalizeInlineText(plan.summary);
  const executionKind = plan.executionKind ?? null;

  return {
    summary: completeSummary,
    headline: completeSummary,
    executionKind,
    executionKindLabel: executionKind ? HUMAN_EXECUTION_KIND_LABELS[executionKind] : null,
    impactLabel: buildPlanImpactLabel(plan),
    riskBadge,
    suggestedAnswers,
    defaultAnswers,
    unconfirmedQuestionIds,
    hasSuggestions: Object.keys(suggestedAnswers).length > 0,
    compactQuestions,
    hiddenDetailSummary: detailParts.join(" · "),
  };
}

export function latestProgressLabel(run: FactoryRun): string {
  const delivery = deliveryPresentation(run);
  if (delivery) return delivery.detail || delivery.label;
  if (run.status === "interrupted") return workbenchRunOverview(run).status;
  if (run.phase === "prepare" && run.status === "needs_input") return "方案已整理好，等你拍板";
  if (run.phase === "review" && run.status === "ready") return reviewReadyPresentation(run).label;
  if (run.phase === "done") return "已完成交付";
  if (run.phase === "canceled") return "已放弃";

  const latestEvent = run.events[run.events.length - 1] ?? null;
  if (latestEvent) {
    if (latestEvent.kind === "permission_waiting") {
      return "正在等权限确认…";
    }
    if (latestEvent.kind === "check_started" || latestEvent.kind === "checks_started") {
      return "正在跑验证…";
    }
    if (latestEvent.kind === "preview_started") {
      return "正在启动预览…";
    }
    const detail = normalizeInlineText(latestEvent.detail);
    if (detail.startsWith("正在") && detail.length <= 28) {
      return detail.endsWith("…") ? detail : `${detail}…`;
    }
  }

  if (run.phase === "prepare") {
    return run.plan ? "正在按你的意见调整方案…" : "正在看代码…";
  }
  if (run.phase === "build") {
    if (run.activeSlot === "reviewer") {
      const parallel = summarizeParallelReview(run);
      if (parallel) {
        return parallel.running > 0
          ? `正在并行复核（已完成 ${parallel.completed}/${parallel.total}，${parallel.running} 路运行中）…`
          : `正在并行复核（已完成 ${parallel.completed}/${parallel.total}）…`;
      }
      return "正在做复核…";
    }
    if (run.activeSlot === "builder") {
      return run.reworkRound > 0 ? "正在按复核意见修改…" : "正在写改动…";
    }
    return "正在跑验证…";
  }
  return "正在完成交付…";
}

export function detectRunStall(
  run: FactoryRun,
  nowMs = Date.now(),
  thresholdMs = 180_000,
): RunStallInfo {
  const latestActivityLabel = latestProgressLabel(run);
  const timestamps = [parseTimestamp(run.updatedAt), parseTimestamp(run.createdAt)];
  const latestEvent = run.events[run.events.length - 1] ?? null;
  if (latestEvent) {
    timestamps.push(parseTimestamp(latestEvent.at));
  }
  const latestCheck = run.checkRuns[run.checkRuns.length - 1] ?? null;
  if (latestCheck) {
    timestamps.push(parseTimestamp(latestCheck.at));
  }
  const lastActivityMs = Math.max(...timestamps);
  const elapsedMs =
    lastActivityMs > 0 && Number.isFinite(nowMs) ? Math.max(0, nowMs - lastActivityMs) : 0;

  if (isTerminalRun(run) || run.status !== "running") {
    return {
      stalled: false,
      elapsedMs,
      latestActivityLabel,
      hint: null,
    };
  }

  const waitingPermission = isFactoryPermissionWaiting(run);
  const stalled = waitingPermission ? elapsedMs >= Math.min(thresholdMs, 30_000) : elapsedMs >= thresholdMs;
  if (!stalled) {
    return {
      stalled: false,
      elapsedMs,
      latestActivityLabel,
      hint: null,
    };
  }

  const waitedMinutes = Math.max(1, Math.floor(elapsedMs / 60_000));
  const hint = waitingPermission
    ? "正在等待权限确认。"
    : `${waitedMinutes} 分钟前收到上次进度，暂时不用操作。`;

  return {
    stalled: true,
    elapsedMs,
    latestActivityLabel,
    hint,
  };
}

export function buildAcceptanceProofBrief(
  run: FactoryRun,
  summary = buildAcceptanceSummary(run),
): AcceptanceProofBrief {
  const totalChecks = summary.verifiedChecks.length + summary.failedChecks.length;
  const rawHeadline =
    run.build?.summary?.trim() ||
    run.review?.summary?.trim() ||
    runTitle(run);

  let proofLine: string;
  let verdictLabel: string;

  if (summary.readinessTone === "blocked") {
    verdictLabel = "有阻塞需拍板";
    const blockedSegments: string[] = [];
    if (summary.failedChecks.length > 0) {
      blockedSegments.push(`自动检查 ${summary.failedChecks.length}/${totalChecks} 项未通过`);
    } else if (summary.verifiedChecks.length > 0) {
      blockedSegments.push(`自动检查 ${summary.verifiedChecks.length}/${totalChecks} 项通过`);
    } else {
      blockedSegments.push("还未运行自动检查");
    }
    if (summary.blockers.length > 0) {
      blockedSegments.push(
        summary.reworkCapHit
          ? `修改已达上限，仍有 ${summary.blockers.length} 项必须处理`
          : `仍有 ${summary.blockers.length} 项必须处理`,
      );
    } else {
      blockedSegments.push("复核建议继续修改");
    }
    proofLine = blockedSegments.join(" · ");
  } else if (summary.verifiedChecks.length === 0) {
    verdictLabel = "未跑自动检查";
    proofLine = "还未运行自动检查，请人工核对或先点「跑一下检查」";
  } else if (summary.readinessTone === "partial") {
    verdictLabel = "部分未验证";
    const partialSegments = [`自动检查 ${summary.verifiedChecks.length}/${totalChecks} 项通过`];
    if (summary.unverified.length > 0) {
      partialSegments.push(`${summary.unverified.length} 项待人工核对`);
    }
    if (run.review === null) {
      partialSegments.push("尚未完成把关");
    }
    if (!summary.unverified.length && run.review) partialSegments.push(summary.readinessLabel);
    proofLine = partialSegments.join(" · ");
  } else {
    verdictLabel = "可以验收";
    proofLine = `自动检查 ${summary.verifiedChecks.length}/${totalChecks} 项通过 · 独立把关已通过`;
  }

  const detailParts: string[] = [
    summary.changedFilesCount > 0 ? `${summary.changedFilesCount} 个变更文件` : "变更文件",
    totalChecks > 0 ? `${totalChecks} 项检查明细` : "检查明细",
  ];
  if (summary.advisories.length > 0) {
    detailParts.push(`${summary.advisories.length} 条可选建议`);
  }
  if (summary.unverified.length > 0) {
    detailParts.push(`${summary.unverified.length} 项待核对`);
  }

  return {
    headline: normalizeInlineText(rawHeadline),
    proofLine,
    proofTone: summary.readinessTone,
    verdictLabel,
    previewUrl: summary.previewState.status === "ready" ? summary.previewState.url : null,
    criticalBlockerCount: summary.blockers.length,
    hiddenDetailSummary: detailParts.join(" · "),
  };
}

export type TeamPulse = {
  dotTone: FactoryTone;
  roleLabel: string;
  stateLabel: string;
  elapsedLabel: string;
};

export type ArtifactStats = {
  fileCount: number;
  insertions: number;
  deletions: number;
  files: FactoryDiffFile[];
  checksPassed: number;
  checksFailed: number;
  totalChecks: number;
  totalTestsPassed: number | null;
  totalTestsFailed: number;
  checkBadgeLabel: string;
  checkBadgeTone: FactoryTone;
  previewUrl: string | null;
  questionCount: number;
  blockerCount: number;
  advisoryCount: number;
  teamPulse: TeamPulse;
  hasTextNotes: boolean;
};

export type KanbanColumnKey = "active" | "attention" | "done";

export type KanbanColumn = {
  key: KanbanColumnKey;
  title: string;
  tone: FactoryTone;
  runs: FactoryRun[];
};

export type KanbanBoard = {
  columns: [KanbanColumn, KanbanColumn, KanbanColumn];
  archived: FactoryRun[];
  totalCount: number;
};

function mergedDeliveryLabel(delivery: FactoryRun["delivery"] | null | undefined): string | null {
  if (!delivery?.merged) return null;
  if (delivery.prMergedBy === "external") return "外部已合并";
  if (delivery.prMergedBy === "unknown") return "已合并";
  return "已自动合并";
}

function findLatestPrReadyAt(run: FactoryRun): number | null {
  const events = run.events ?? [];
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]!;
    if (event.kind === "pr_ready" || event.kind === "pr_ready_for_merge" || event.kind === "pr_awaiting_merge") {
      const parsed = Date.parse(event.at);
      return Number.isFinite(parsed) ? parsed : null;
    }
    if (event.phase !== "review") break;
  }
  return null;
}

export function buildArtifactStats(
  run: FactoryRun,
  nowMs = Date.now(),
  acceptance = buildAcceptanceSummary(run),
): ArtifactStats {
  const files: FactoryDiffFile[] =
    run.diffStats && run.diffStats.files.length > 0
      ? run.diffStats.files
      : (run.build?.changedFiles ?? []).map((path) => ({
          path,
          status: "M",
          insertions: 0,
          deletions: 0,
        }));
  const fileCount = run.diffStats ? run.diffStats.fileCount : files.length;
  const insertions = run.diffStats?.insertions ?? 0;
  const deletions = run.diffStats?.deletions ?? 0;

  const checksPassed = acceptance.verifiedChecks.length;
  const checksFailed = acceptance.failedChecks.length;
  const totalChecks = checksPassed + checksFailed;

  let testsPassedSum = 0;
  let hasTestCounts = false;
  let testsFailedSum = 0;
  for (const check of [...acceptance.verifiedChecks, ...acceptance.failedChecks]) {
    if (typeof check.passed === "number") {
      testsPassedSum += check.passed;
      hasTestCounts = true;
    }
    if (typeof check.failed === "number") {
      testsFailedSum += check.failed;
      hasTestCounts = true;
    }
  }

  let checkBadgeLabel = "未检查";
  let checkBadgeTone: FactoryTone = "muted";
  if (checksFailed > 0 || testsFailedSum > 0) {
    checkBadgeLabel = testsFailedSum > 0 ? `${testsFailedSum} ✗` : `${checksFailed} ✗`;
    checkBadgeTone = "danger";
  } else if (checksPassed > 0) {
    checkBadgeLabel = hasTestCounts && testsPassedSum > 0 ? `${testsPassedSum} ✓` : `${checksPassed}/${totalChecks} ✓`;
    checkBadgeTone = "success";
  }

  const questionCount = run.phase === "prepare" && run.status === "needs_input" ? (run.plan?.questions.length ?? 0) : 0;
  const blockerCount = acceptance.blockers.length;
  const advisoryCount = acceptance.advisories.length;
  const previewUrl = acceptance.previewState.status === "ready" ? acceptance.previewState.url : null;

  const startMs = Date.parse(run.createdAt);
  const prReadyAtMs =
    run.phase === "review" && run.status === "ready" && !run.remoteActivity &&
    Boolean(run.delivery?.prNumber ?? run.prNumber ?? run.delivery?.prUrl ?? run.prUrl)
      ? findLatestPrReadyAt(run)
      : null;
  const endMs = run.completedAt ? Date.parse(run.completedAt) : (prReadyAtMs ?? nowMs);
  const elapsedMs = Number.isFinite(startMs) && Number.isFinite(endMs) ? Math.max(0, endMs - startMs) : 0;
  const elapsedLabel = elapsedMs > 0 ? formatDurationMs(elapsedMs) : "";

  let dotTone: FactoryTone = "muted";
  let roleLabel = "待命";
  let stateLabel = "";

  if (run.phase === "done") {
    dotTone = "success";
    roleLabel = "已完成";
    stateLabel = run.delivery ? HUMAN_DELIVERY_LABELS[run.delivery.mode] : "";
  } else if (run.phase === "canceled") {
    dotTone = "muted";
    roleLabel = "已丢弃";
  } else if (run.status === "failed" || run.status === "interrupted") {
    dotTone = "danger";
    roleLabel = run.status === "failed" ? "出错" : "已暂停";
  } else if (run.phase === "prepare" && run.status === "needs_input") {
    dotTone = "warning";
    roleLabel = questionCount > 0 ? `待回复 · ${questionCount} 问` : "待启动";
  } else if (run.phase === "review" && run.status === "ready") {
    const isExternallyMerged = Boolean(run.delivery?.merged || run.delivery?.prState === "merged");
    const isExternallyClosed = run.delivery?.prState === "closed" && !run.delivery?.merged;
    const isAwaitingPrMerge = run.stopAt === "pr" && prReadyAtMs !== null && !isExternallyMerged && !isExternallyClosed;
    dotTone =
      blockerCount > 0 || checksFailed > 0
        ? "danger"
        : isExternallyMerged
          ? "success"
          : isExternallyClosed
            ? "warning"
            : isAwaitingPrMerge
              ? "info"
              : reviewReadiness(run).tone;
    roleLabel = reviewReadinessLabel(run);
  } else if (run.status === "running") {
    dotTone = "info";
    if (run.activeSlot === "planner") {
      roleLabel = "调研中";
      stateLabel = fileCount > 0 ? `${fileCount} 文件` : "";
    } else if (run.activeSlot === "reviewer") {
      const parallel = summarizeParallelReview(run);
      if (parallel) {
        roleLabel = `并行复核 ${parallel.completed}/${parallel.total}`;
        stateLabel = parallel.running > 0 ? `${parallel.running} 路运行中` : fileCount > 0 ? `${fileCount} 文件` : "";
      } else {
        roleLabel = "复核中";
        stateLabel = fileCount > 0 ? `${fileCount} 文件` : "";
      }
    } else {
      roleLabel = run.reworkRound > 0 ? `修复 #${run.reworkRound}` : "编码中";
      stateLabel = fileCount > 0 ? `${fileCount} 文件` : "";
    }
  }

  const deliveryProgress = deliveryPresentation(run);
  if (isFactoryPermissionWaiting(run)) {
    roleLabel = "需要授权";
    dotTone = "warning";
    stateLabel = "";
  } else if (deliveryProgress) {
    roleLabel = deliveryProgress.label;
    if (deliveryProgress.active) dotTone = "info";
  }

  const hasTextNotes = Boolean(
    run.plan?.summary ||
    (run.plan?.steps.length ?? 0) > 0 ||
    run.build?.summary ||
    run.review?.summary ||
    run.confirmedConstraints.length > 0 ||
    run.events.length > 0,
  );

  return {
    fileCount,
    insertions,
    deletions,
    files,
    checksPassed,
    checksFailed,
    totalChecks,
    totalTestsPassed: hasTestCounts ? testsPassedSum : null,
    totalTestsFailed: testsFailedSum,
    checkBadgeLabel,
    checkBadgeTone,
    previewUrl,
    questionCount,
    blockerCount,
    advisoryCount,
    teamPulse: {
      dotTone,
      roleLabel,
      stateLabel,
      elapsedLabel,
    },
    hasTextNotes,
  };
}

const BATCH_SKIP_LABELS: Record<FactoryBatchSkipReason, string> = {
  not_found: "任务已不存在",
  already_terminal: "任务已结束",
  running: "任务正在运行",
  active_remote_step: "存在远端交付活动",
  active_preview_sync: "Preview 正在同步",
  dirty_worktree: "工作树有未提交改动",
  worktree_check_failed: "工作树检查失败",
};

export function batchSkipLabel(reason?: FactoryBatchSkipReason): string {
  return reason ? BATCH_SKIP_LABELS[reason] : "任务状态已变化，请重新检查";
}

export function batchCleanupRows(runs: readonly FactoryRun[], safety: readonly FactoryRunSafety[]) {
  const byId = new Map(safety.map((item) => [item.runId, item]));
  return runs.filter(isFactoryWaitingRun).map((run) => {
    const item = byId.get(run.id);
    const safe = !item?.skipReason && (item?.worktreeStatus === "clean" || item?.worktreeStatus === "missing");
    const worktreeLabel = item?.worktreeStatus === "clean" ? "工作树干净"
      : item?.worktreeStatus === "missing" ? "无现存隔离工作树"
      : item?.worktreeStatus === "dirty" ? `有未提交改动（${item.dirtyFileCount ?? "未知数量"} 个文件）`
      : "工作树状态未知";
    return {
      runId: run.id,
      title: runTitle(run),
      status: runStatusBadge(run).label,
      prUrl: safeUrl(run.prUrl) ?? safeUrl(run.delivery?.prUrl),
      worktreeLabel,
      skipLabel: item?.skipReason ? batchSkipLabel(item.skipReason) : null,
      safe,
    };
  });
}

export function buildKanbanColumns(
  runs: readonly FactoryRun[],
  query = "",
  nowMs = Date.now(),
): KanbanBoard {
  const inbox = buildInboxBuckets(runs, query, nowMs);
  return {
    columns: [
      { key: "active", title: "进行中", tone: "info", runs: inbox.inProgress },
      { key: "attention", title: "待处理", tone: "warning", runs: inbox.exceptions },
      { key: "done", title: "已结束", tone: "success", runs: inbox.completed },
    ],
    archived: inbox.archived,
    totalCount: inbox.counts.matched,
  };
}

export type RunProgressStageKey = "plan" | "build" | "review" | "deliver";
export type RunProgressStageStatus = "done" | "active" | "waiting" | "error" | "pending" | "canceled";

export type RunProgressStage = {
  key: RunProgressStageKey;
  index: 1 | 2 | 3 | 4;
  label: string;
  status: RunProgressStageStatus;
  tone: FactoryTone;
  detailLabel: string;
  slot: FactorySlot | null;
  agentId: string | null;
};

export type RunProgress = {
  percent: number;
  completedStages: number;
  totalStages: 4;
  label: string;
  tone: FactoryTone;
  stages: [RunProgressStage, RunProgressStage, RunProgressStage, RunProgressStage];
};

function stageToneForStatus(status: RunProgressStageStatus): FactoryTone {
  if (status === "done") return "success";
  if (status === "active") return "info";
  if (status === "waiting") return "warning";
  if (status === "error") return "danger";
  return "muted";
}

export function buildRunProgress(run: FactoryRun): RunProgress {
  const phase = run.phase === "review" && run.status === "running" && run.activeSlot === "reviewer"
    ? "build"
    : run.phase;
  function stageAgent(slot: FactorySlot) {
    const id = (run.activeSlot === slot ? run.activeAgentId : null) || run.slotAgentIds?.[slot] ||
      run.dispatches?.findLast(item => item.slot === slot && !item.advisory)?.agentId;
    return id && id !== run.originAgentId ? id : null;
  }
  const planAgentId = stageAgent("planner");
  const buildAgentId = stageAgent("builder");
  const shardReviewAgentId =
    run.reviewShards?.find((shard) => shard.status === "running" && shard.agentId?.trim())?.agentId?.trim() ??
    run.reviewShards?.find((shard) => shard.agentId?.trim())?.agentId?.trim() ??
    null;
  const reviewAgentId =
    shardReviewAgentId ??
    stageAgent("reviewer");
  const parallelReview = summarizeParallelReview(run);

  let planStatus: RunProgressStageStatus = "pending";
  let planDetail = "待开始";
  let buildStatus: RunProgressStageStatus = "pending";
  let buildDetail = "待开始";
  let reviewStatus: RunProgressStageStatus = "pending";
  let reviewDetail = "待开始";
  let deliverStatus: RunProgressStageStatus = "pending";
  let deliverDetail = "待开始";
  const currentDelivery = phase === run.phase ? deliveryPresentation(run) : null;

  const hasPlan = Boolean(run.plan);
  const hasBuild = Boolean(run.build);
  const hasReview = Boolean(run.review);
  const reviewBlocked = run.review?.verdict === "rework" || run.review?.blockers.some((item) => item.trim());
  const reworkSuffix = run.reworkRound > 0 ? ` · 返工 ${run.reworkRound}/${run.maxRework}` : "";

  if (phase === "done") {
    planStatus = "done";
    planDetail = "已完成";
    buildStatus = "done";
    buildDetail = run.reworkRound > 0 ? `已完成${reworkSuffix}` : "已完成";
    reviewStatus = "done";
    reviewDetail = hasReview ? "已通过" : "已跳过";
    deliverStatus = "done";
    deliverDetail = currentDelivery?.label ?? "已交付";
  } else if (phase === "canceled") {
    planStatus = hasPlan ? "done" : "canceled";
    planDetail = hasPlan ? "已完成" : "已放弃";
    buildStatus = hasBuild ? "done" : hasPlan ? "canceled" : "pending";
    buildDetail = hasBuild ? "已完成" : hasPlan ? "已放弃" : "未开始";
    reviewStatus = hasReview ? "done" : "pending";
    reviewDetail = hasReview ? "已复核" : "未开始";
    deliverStatus = "canceled";
    deliverDetail = "已丢弃";
  } else if (phase === "prepare") {
    if (run.status === "needs_input") {
      planStatus = "waiting";
      planDetail = (run.plan?.questions.length ?? 0) > 0 ? `待回复 ${run.plan?.questions.length} 题` : "待启动";
    } else if (run.status === "failed") {
      planStatus = "error";
      planDetail = "出错";
    } else if (run.status === "interrupted") {
      planStatus = "waiting";
      planDetail = "已暂停";
    } else {
      planStatus = "active";
      planDetail = "调研中";
    }
  } else if (phase === "build") {
    planStatus = "done";
    planDetail = "已完成";
    const inReviewSlot = run.activeSlot === "reviewer";
    if (inReviewSlot) {
      buildStatus = "done";
      buildDetail = run.reworkRound > 0 ? `已提交${reworkSuffix}` : "已提交";
      if (run.status === "failed") {
        reviewStatus = "error";
        reviewDetail = "出错";
      } else if (run.status === "interrupted") {
        reviewStatus = "waiting";
        reviewDetail = "已暂停";
      } else {
        reviewStatus = "active";
        reviewDetail = parallelReview
          ? (parallelReview.running > 0
              ? `并行 ${parallelReview.completed}/${parallelReview.total} · ${parallelReview.running} 路中`
              : `并行复核 ${parallelReview.completed}/${parallelReview.total}`)
          : run.evidenceOnly ? "补证复核中" : "复核中";
      }
    } else {
      if (run.status === "failed") {
        buildStatus = "error";
        buildDetail = "出错";
      } else if (run.status === "interrupted") {
        buildStatus = "waiting";
        buildDetail = "已暂停";
      } else {
        buildStatus = "active";
        buildDetail = run.reworkRound > 0 ? `返工 #${run.reworkRound}` : "编码中";
      }
      if (run.reworkRound > 0) {
        reviewStatus = "waiting";
        reviewDetail = "待复验";
      }
    }
  } else if (phase === "review") {
    planStatus = "done";
    planDetail = "已完成";
    buildStatus = "done";
    buildDetail = run.reworkRound > 0 ? `已完成${reworkSuffix}` : "已完成";
    if (run.status === "ready" && !reviewBlocked && snapshotVerificationBlockReason(run)) {
      const readiness = reviewReadiness(run);
      reviewStatus = readiness.tone === "danger" ? "error" : "waiting";
      reviewDetail = readiness.label;
    } else if (reviewBlocked) {
      reviewStatus = "error";
      reviewDetail = "复核发现问题";
    } else {
      reviewStatus = run.review?.verdict === "approved" ? "done" : "waiting";
      reviewDetail = run.review?.verdict === "approved" ? "已通过" : "待独立复核";
    }
    const needsReconciliation = currentDelivery?.label === "合并状态未确认";
    if (run.status === "failed") {
      deliverStatus = "error";
      deliverDetail = needsReconciliation ? currentDelivery.label : "交付失败";
    } else if (currentDelivery?.active || run.status === "running") {
      deliverStatus = "active";
      deliverDetail = currentDelivery?.label ?? "交付中";
    } else if (needsReconciliation || (run.status === "ready" && (currentDelivery || !snapshotVerificationBlockReason(run)))) {
      deliverStatus = "waiting";
      deliverDetail = currentDelivery?.label ?? (run.executionKind === "ops-local" ? reviewReadinessLabel(run) : "待验收");
    }
  }

  const stages: [RunProgressStage, RunProgressStage, RunProgressStage, RunProgressStage] = [
    {
      key: "plan",
      index: 1,
      label: "规划",
      status: planStatus,
      tone: stageToneForStatus(planStatus),
      detailLabel: planDetail,
      slot: "planner",
      agentId: planAgentId ?? null,
    },
    {
      key: "build",
      index: 2,
      label: "编码",
      status: buildStatus,
      tone: stageToneForStatus(buildStatus),
      detailLabel: buildDetail,
      slot: "builder",
      agentId: buildAgentId ?? null,
    },
    {
      key: "review",
      index: 3,
      label: "复核",
      status: reviewStatus,
      tone: stageToneForStatus(reviewStatus),
      detailLabel: reviewDetail,
      slot: "reviewer",
      agentId: reviewAgentId ?? null,
    },
    {
      key: "deliver",
      index: 4,
      label: "交付",
      status: deliverStatus,
      tone: stageToneForStatus(deliverStatus),
      detailLabel: deliverDetail,
      slot: null,
      agentId: null,
    },
  ];

  const completedStages = stages.filter((stage) => stage.status === "done").length;

  const percent = Math.round((completedStages / stages.length) * 100);

  let tone: FactoryTone = "info";
  let statusSummary = "执行中";
  if (phase === "done") {
    tone = "success";
    statusSummary = currentDelivery?.label ?? "已完成";
  } else if (phase === "canceled") {
    tone = "muted";
    statusSummary = "已丢弃";
  } else if (run.status === "failed") {
    tone = "danger";
    statusSummary = "执行出错";
  } else if (run.status === "interrupted") {
    tone = "warning";
    statusSummary = "已暂停";
  } else if (phase === "prepare" && run.status === "needs_input") {
    tone = "warning";
    statusSummary = planDetail;
  } else if (phase === "review" && run.status === "ready") {
    const isPrMerged = Boolean(run.delivery?.merged || run.delivery?.prState === "merged");
    const isPrClosed = run.delivery?.prState === "closed" && !run.delivery?.merged;
    const isAwaitingPr =
      run.stopAt === "pr" &&
      Boolean(run.delivery?.prNumber ?? run.prNumber ?? run.delivery?.prUrl ?? run.prUrl) &&
      (run.events ?? []).some((event) => event.kind === "pr_ready" || event.kind === "pr_ready_for_merge");
    if (isPrMerged) {
      tone = "success";
      statusSummary = "PR 已合并（待清理）";
    } else if (isPrClosed) {
      tone = "warning";
      statusSummary = "PR 已关闭（未合并）";
    } else if (isAwaitingPr || run.delivery?.prState === "open") {
      tone = "info";
      statusSummary = "待合 PR";
    } else if (currentDelivery) {
      tone = "warning";
      statusSummary = currentDelivery.label;
    } else {
      const readiness = reviewReadyPresentation(run);
      tone = readiness.tone;
      statusSummary = readiness.label;
    }
  } else if (run.activeSlot === "planner") {
    tone = "info";
    statusSummary = "规划调研中";
  } else if (run.activeSlot === "reviewer") {
    tone = "info";
    statusSummary = parallelReview
      ? (parallelReview.running > 0
          ? `并行复核中 (${parallelReview.completed}/${parallelReview.total} · ${parallelReview.running} 路)`
          : `并行复核中 (${parallelReview.completed}/${parallelReview.total})`)
      : "独立复核中";
  } else {
    tone = "info";
    statusSummary = run.reworkRound > 0 ? `返工中 (${run.reworkRound}/${run.maxRework})` : "编码中";
  }

  if (phase === "review" && (deliverStatus === "error" || deliverStatus === "active")) {
    statusSummary = deliverDetail;
  } else if (currentDelivery) {
    statusSummary = currentDelivery.label;
    if (currentDelivery.active) tone = "info";
  }

  if (isFactoryPermissionWaiting(run)) {
    statusSummary = "需要授权";
    tone = "warning";
  }

  return {
    percent,
    completedStages,
    totalStages: 4,
    label: `${completedStages}/4 · ${statusSummary}`,
    tone,
    stages,
  };
}

export type LiveAgentHint = {
  id: string;
  workspaceId?: string | null;
  status?: "initializing" | "idle" | "running" | "error" | "closed" | string | null;
  title?: string | null;
  provider?: string | null;
  model?: string | null;
  updatedAt?: string | null;
  lastActivityAt?: string | null;
  requiresAttention?: boolean;
  attentionReason?: string | null;
  labels?: Readonly<Record<string, string>>;
};

export type RunSessionItem = {
  agentId: string;
  slot: FactorySlot | null;
  roleLabel: string;
  title: string;
  status: "running" | "waiting" | "done" | "error" | "idle";
  statusLabel: string;
  tone: FactoryTone;
  isActive: boolean;
  modelLabel: string | null;
  summary: string | null;
  updatedAt: string | null;
  eventCount: number;
  shard?: FactoryReviewShard | null;
};

function latestSlotEvent(run: FactoryRun, slot: FactorySlot): { detail: string; at: string } | null {
  for (let index = run.events.length - 1; index >= 0; index -= 1) {
    const ev = run.events[index];
    if (ev && ev.slot === slot) {
      return { detail: ev.detail, at: ev.at };
    }
  }
  return null;
}

function resolveProfileModelLabel(
  slot: FactorySlot | null,
  profiles: readonly FactoryProfileInfo[],
  slotBindings: Partial<Record<FactorySlot, string | null>>,
): string | null {
  if (!slot) return null;
  const profileId = slotBindings[slot];
  if (!profileId) return null;
  const profile = profiles.find((item) => item.id === profileId);
  if (!profile) return null;
  return profile.model || profile.name || null;
}

export function dispatchLabel(item: NonNullable<FactoryRun["dispatches"]>[number]): string {
  const model = item.observedModel || item.model + "（请求）";
  const effort = item.observedEffort || (item.effort ? item.effort + "（请求）" : "档位未知");
  const changed = item.observedEffort && item.effort && item.observedEffort !== item.effort;
  return model + " · " + effort + (changed ? "（请求 " + item.effort + "）" : "");
}

export function buildRunSessions(
  run: FactoryRun,
  profiles: readonly FactoryProfileInfo[] = [],
  slotBindings: Partial<Record<FactorySlot, string | null>> = {},
  liveAgents: readonly LiveAgentHint[] = [],
): RunSessionItem[] {
  const liveById = new Map<string, LiveAgentHint>();
  for (const agent of liveAgents) {
    if (agent?.id) liveById.set(agent.id, agent);
  }

  const seen = new Set<string>();
  const orderedEntries: Array<{
    agentId: string;
    slot: FactorySlot | null;
    fallbackRole: string;
    shard?: FactoryReviewShard | null;
  }> = [];

  for (const slot of FACTORY_SLOTS) {
    if (slot === "reviewer") {
      const shards = run.reviewShards ?? [];
      for (const shard of shards) {
        const shardAgentId = shard.agentId?.trim() || "";
        if (!shardAgentId || seen.has(shardAgentId)) continue;
        seen.add(shardAgentId);
        const scope = formatShardItemScope(shard.itemIds);
        orderedEntries.push({
          agentId: shardAgentId,
          slot: "reviewer",
          fallbackRole: scope ? `${FACTORY_SLOT_LABELS.reviewer} · ${scope}` : FACTORY_SLOT_LABELS.reviewer,
          shard,
        });
      }
    }
    const slotId =
      run.slotAgentIds?.[slot]?.trim() ||
      (run.activeSlot === slot ? run.activeAgentId?.trim() : "") ||
      "";
    if (slotId && !seen.has(slotId)) {
      seen.add(slotId);
      orderedEntries.push({
        agentId: slotId,
        slot,
        fallbackRole: FACTORY_SLOT_LABELS[slot],
      });
    }
  }

  const leadId = run.leadAgentId?.trim() || "";
  if (leadId && !seen.has(leadId)) {
    seen.add(leadId);
    orderedEntries.push({
      agentId: leadId,
      slot: null,
      fallbackRole: "主会话",
    });
  }

  const activeId = run.activeAgentId?.trim() || "";
  if (activeId && !seen.has(activeId)) {
    seen.add(activeId);
    orderedEntries.push({
      agentId: activeId,
      slot: run.activeSlot ?? null,
      fallbackRole: run.activeSlot ? FACTORY_SLOT_LABELS[run.activeSlot] : "活跃会话",
    });
  }

  for (const agent of liveAgents) {
    if (!agent?.id || seen.has(agent.id)) continue;
    const matchesRunLabel = agent.labels?.[FACTORY_RUN_LABEL] === run.id;
    const matchesIsolatedWorkspace = Boolean(run.worktreeIsolated && agent.workspaceId === run.workspaceId);
    if (!matchesRunLabel && !matchesIsolatedWorkspace) continue;
    seen.add(agent.id);
    orderedEntries.push({
      agentId: agent.id,
      slot: null,
      fallbackRole: "关联会话",
    });
  }

  return orderedEntries.map(({ agentId, slot, fallbackRole, shard = null }) => {
    const live = liveById.get(agentId) ?? null;
    const isRunActive =
      (run.status === "running" && shard?.status === "running") ||
      (run.activeAgentId === agentId && run.status === "running");
    const liveRunning = live?.status === "running" || live?.status === "initializing";
    const liveError = live?.status === "error" || live?.attentionReason === "error";
    const liveNeedsPermission = Boolean(live?.requiresAttention && live?.attentionReason === "permission");

    let status: RunSessionItem["status"] = "idle";
    let statusLabel = "已结束";
    let tone: FactoryTone = "muted";

    if (liveNeedsPermission) {
      status = "waiting";
      statusLabel = "待审批";
      tone = "warning";
    } else if (isRunActive || liveRunning) {
      status = "running";
      statusLabel = shard ? "复核中" : "运行中";
      tone = "info";
    } else if (liveError || (run.status === "failed" && run.activeAgentId === agentId)) {
      status = "error";
      statusLabel = "出错";
      tone = "danger";
    } else if (shard) {
      if (shard.status === "approved") {
        status = "done";
        statusLabel = "已通过";
        tone = "success";
      } else if (shard.status === "rework") {
        status = "error";
        statusLabel = `${shard.blockers.length || 1} 项阻塞`;
        tone = "danger";
      } else if (shard.status === "failed") {
        status = "error";
        statusLabel = "出错";
        tone = "danger";
      } else if (shard.status === "canceled") {
        status = "idle";
        statusLabel = "已取消";
        tone = "muted";
      } else if (run.status === "interrupted" && run.phase === "build") {
        status = "waiting";
        statusLabel = "已暂停";
        tone = "warning";
      } else if (shard.status === "queued") {
        status = "waiting";
        statusLabel = "排队中";
        tone = "muted";
      }
    } else if (slot === "planner") {
      if (run.phase === "prepare" && run.status === "needs_input") {
        status = "waiting";
        statusLabel = "待确认";
        tone = "warning";
      } else if (run.plan) {
        status = "done";
        statusLabel = "已完成";
        tone = "success";
      } else if (run.status === "interrupted" && run.phase === "prepare") {
        status = "waiting";
        statusLabel = "已暂停";
        tone = "warning";
      }
    } else if (slot === "builder") {
      if (run.build) {
        status = "done";
        statusLabel = run.reworkRound > 0 ? `已提交 #${run.reworkRound}` : "已提交";
        tone = "success";
      } else if (run.status === "interrupted" && run.phase === "build") {
        status = "waiting";
        statusLabel = "已暂停";
        tone = "warning";
      }
    } else if (slot === "reviewer") {
      if (run.review) {
        if (run.review.verdict === "rework" || run.review.blockers.length > 0) {
          status = "error";
          statusLabel = `${run.review.blockers.length || 1} 项阻塞`;
          tone = "danger";
        } else {
          status = "done";
          statusLabel = "已通过";
          tone = "success";
        }
      } else if (run.status === "interrupted" && run.phase === "build") {
        status = "waiting";
        statusLabel = "已暂停";
        tone = "warning";
      }
    } else if (live?.status === "closed") {
      status = "done";
      statusLabel = "已完成";
      tone = "success";
    }

    const slotEvent = slot ? latestSlotEvent(run, slot) : null;
    let summary: string | null = null;
    if (shard) {
      summary = shard.summary?.trim() || shard.error?.trim() || slotEvent?.detail || null;
    } else if (slot === "planner") {
      summary = run.plan?.summary?.trim() || slotEvent?.detail || null;
    } else if (slot === "builder") {
      summary = run.build?.summary?.trim() || slotEvent?.detail || null;
    } else if (slot === "reviewer") {
      summary = run.review?.summary?.trim() || slotEvent?.detail || null;
    } else {
      summary = live?.title?.trim() || null;
    }

    const dispatch = run.dispatches?.findLast(item => item.agentId === agentId);
    const modelLabel =
      live?.model?.trim() ||
      dispatch?.observedModel || dispatch?.model ||
      resolveProfileModelLabel(slot, profiles, slotBindings) ||
      live?.provider?.trim() ||
      null;

    const updatedAt =
      live?.lastActivityAt ||
      live?.updatedAt ||
      (shard ? shard.finishedAt ?? shard.startedAt ?? null : null) ||
      (slot === "builder" ? run.build?.at ?? null : null) ||
      (slot === "reviewer" ? run.review?.at ?? null : null) ||
      slotEvent?.at ||
      run.updatedAt;

    const eventCount = slot ? run.events.filter((ev) => ev.slot === slot).length : 0;

    return {
      agentId,
      slot,
      roleLabel: fallbackRole,
      title: live?.title?.trim() || `${fallbackRole}会话`,
      status,
      statusLabel,
      tone,
      isActive: status === "running",
      modelLabel,
      summary,
      updatedAt,
      eventCount,
      shard,
    };
  });
}

export function applyLiveAgentToSession(
  session: RunSessionItem,
  live: LiveAgentHint | null | undefined,
): RunSessionItem {
  if (!live) return session;
  const liveRunning = live.status === "running" || live.status === "initializing";
  const liveError = live.status === "error" || live.attentionReason === "error";
  const liveNeedsPermission = Boolean(live.requiresAttention && live.attentionReason === "permission");

  let status = session.status;
  let statusLabel = session.statusLabel;
  let tone = session.tone;

  if (liveNeedsPermission) {
    status = "waiting";
    statusLabel = "待审批";
    tone = "warning";
  } else if (liveRunning) {
    status = "running";
    statusLabel = "运行中";
    tone = "info";
  } else if (liveError) {
    status = "error";
    statusLabel = "出错";
    tone = "danger";
  }

  return {
    ...session,
    title: live.title?.trim() || session.title,
    status,
    statusLabel,
    tone,
    isActive: status === "running",
    modelLabel: live.model?.trim() || session.modelLabel || live.provider?.trim() || null,
    updatedAt: live.lastActivityAt || live.updatedAt || session.updatedAt,
  };
}

const SESSION_SELECTION_PREFIX = "session:";

export function sessionSelectionId(runId: string, agentId: string): string {
  return `${SESSION_SELECTION_PREFIX}${encodeURIComponent(runId)}:${encodeURIComponent(agentId)}`;
}

export function parseSessionSelectionId(
  selectionId: string | null | undefined,
): { runId: string; agentId: string } | null {
  if (!selectionId || !selectionId.startsWith(SESSION_SELECTION_PREFIX)) return null;
  const rest = selectionId.slice(SESSION_SELECTION_PREFIX.length);
  const sepIndex = rest.indexOf(":");
  if (sepIndex <= 0 || sepIndex >= rest.length - 1) return null;
  try {
    const runId = decodeURIComponent(rest.slice(0, sepIndex));
    const agentId = decodeURIComponent(rest.slice(sepIndex + 1));
    if (!runId || !agentId) return null;
    return { runId, agentId };
  } catch {
    return null;
  }
}

export function resolveWorkbenchSelection(
  selectedId: string | null,
  runs: readonly FactoryRun[],
  queue: SelectionQueueSource,
): { kind: "run"; runId: string } | { kind: "session"; runId: string; agentId: string } | null {
  const parsedSession = parseSessionSelectionId(selectedId);
  if (parsedSession) {
    const matchingRun = runs.find((run) => run.id === parsedSession.runId);
    if (matchingRun) {
      return { kind: "session", runId: matchingRun.id, agentId: parsedSession.agentId };
    }
  }
  const resolved = resolveSelectedRunId(selectedId, runs, queue);
  if (!resolved) return null;
  return { kind: "run", runId: resolved };
}

export type ScopedFactoryRun<Extra = {}> = {
  key: string;
  hostId: string;
  hostLabel: string;
  run: FactoryRun;
} & Extra;

export function scopedFactoryRunKey(hostId: string, runId: string): string {
  return `${hostId}:${runId}`;
}

export type ScopedKanbanColumn<T extends ScopedFactoryRun> = {
  key: KanbanColumnKey;
  title: string;
  tone: FactoryTone;
  entries: T[];
};

export type ScopedKanbanBoard<T extends ScopedFactoryRun> = {
  columns: [ScopedKanbanColumn<T>, ScopedKanbanColumn<T>, ScopedKanbanColumn<T>];
  archived: T[];
  totalCount: number;
};

export function buildScopedKanbanColumns<T extends ScopedFactoryRun>(
  entries: readonly T[],
  query = "",
): ScopedKanbanBoard<T> {
  const words = tokenizeQuery(query);
  const exceptions: T[] = [];
  const inProgress: T[] = [];
  const completed: T[] = [];
  const archived: T[] = [];

  for (const entry of entries) {
    const extraFields = entry.hostLabel ? [entry.hostLabel, entry.hostId] : [entry.hostId];
    if (!runMatchesWords(entry.run, words, extraFields)) continue;
    if (isArchivedRun(entry.run)) {
      archived.push(entry);
      continue;
    }
    if (isTerminalRun(entry.run)) {
      completed.push(entry);
      continue;
    }
    if (needsUserAttention(entry.run)) {
      exceptions.push(entry);
    } else {
      inProgress.push(entry);
    }
  }

  exceptions.sort(
    (left, right) =>
      inboxExceptionPriority(left.run) - inboxExceptionPriority(right.run) ||
      newestRunsFirst(left.run, right.run),
  );
  inProgress.sort((left, right) => newestRunsFirst(left.run, right.run));
  completed.sort((left, right) => newestRunsFirst(left.run, right.run));
  archived.sort(
    (left, right) =>
      parseTimestamp(right.run.archivedAt ?? right.run.updatedAt) -
        parseTimestamp(left.run.archivedAt ?? left.run.updatedAt) ||
      newestRunsFirst(left.run, right.run),
  );

  return {
    columns: [
      { key: "active", title: "进行中", tone: "info", entries: inProgress },
      { key: "attention", title: "待处理", tone: "warning", entries: exceptions },
      { key: "done", title: "已结束", tone: "success", entries: completed },
    ],
    archived,
    totalCount: inProgress.length + exceptions.length + completed.length,
  };
}

export function resolveScopedWorkbenchSelection<T extends ScopedFactoryRun>(
  selectedId: string | null,
  selectedHostId: string | null,
  entries: readonly T[],
  queue: {
    needsYou: readonly T[];
    active: readonly T[];
    completed: readonly T[];
  },
): { kind: "run"; entry: T } | { kind: "session"; entry: T; agentId: string } | null {
  function findByRunId(runId: string): T | undefined {
    if (selectedHostId) {
      return entries.find((item) => item.hostId === selectedHostId && item.run.id === runId);
    }
    return entries.find((item) => item.run.id === runId);
  }

  const parsedSession = parseSessionSelectionId(selectedId);
  if (parsedSession) {
    const matching = findByRunId(parsedSession.runId);
    if (matching) {
      return { kind: "session", entry: matching, agentId: parsedSession.agentId };
    }
  }
  if (selectedId && !parsedSession) {
    const matching = findByRunId(selectedId);
    if (matching) {
      return { kind: "run", entry: matching };
    }
  }
  const fallback = queue.needsYou[0] ?? queue.active[0] ?? queue.completed[0] ?? null;
  return fallback ? { kind: "run", entry: fallback } : null;
}

export function isExceptionalEvent(event: FactoryRun["events"][number]): boolean {
  return /fail|error|interrupt|timeout|blocked|drift|paused|held|permission_waiting|rework|reject/.test(event.kind)
    || /失败|异常|超时|中断|漂移/.test(event.detail);
}

type Dispatch = NonNullable<FactoryRun["dispatches"]>[number];
const sessionGroups = ["源会话", "规划", "编码与返工", "独立复核与顾问", "系统审计"] as const;
type SessionGroup = typeof sessionGroups[number];

export type SessionTreeNode = {
  key: string;
  label: string;
  group: SessionGroup;
  sourceId?: string;
  session?: RunSessionItem;
  shard?: FactoryReviewShard;
  dispatch?: Dispatch;
  historical?: boolean;
  marker?: string;
  nextDispatchAt?: string;
};

export function systemAuditEvents(run: FactoryRun) {
  return run.events.filter(event =>
    /recover|resum|retry|retried|interrupt|fail|permission|escalat|effort|upgrade|reconcil|remote_head|remote_delivery|^pr_/.test(event.kind)
    || (event.slot === "host" && /升档|提档|恢复|对账|漂移/.test(event.detail)));
}

function dispatchChange(previous: Dispatch | undefined, item: Dispatch) {
  if (!previous) return /(?:推理缺陷返工|按复杂度) \w+ → \w+/.test(item.reason) ? "推理升档" : "";
  const levels = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
  const from = levels.indexOf((previous.observedEffort || previous.effort || "").toLowerCase());
  const to = levels.indexOf((item.observedEffort || item.effort || "").toLowerCase());
  return [
    (previous.observedModel || previous.model) !== (item.observedModel || item.model) ? "模型切换" : "",
    from >= 0 && to > from ? "推理升档" : "",
  ].filter(Boolean).join(" · ");
}

export function buildSessionTree(run: FactoryRun, sessions: readonly RunSessionItem[] = buildRunSessions(run),
  live: ReadonlyMap<string, LiveAgentHint> = new Map()) {
  const origin = run.originAgentId?.trim();
  const lead = run.leadAgentId?.trim();
  const dispatches = run.dispatches ?? [];
  const nodes: SessionTreeNode[] = [];
  const known = new Map(sessions.map(item => [item.agentId, item]));
  const shards = new Map(run.reviewShards?.map(shard => [shard.executionId, shard]));
  const last = new Map<string, Dispatch>();
  const latestSlot = new Map<FactorySlot, Dispatch>();
  for (const item of dispatches) {
    last.set(item.agentId.trim(), item);
    if (!item.advisory) latestSlot.set(item.slot, item);
  }
  const sourceId = origin || lead;
  if (sourceId) nodes.push({ key: "source", label: "打开原对话 ↗", group: "源会话", sourceId });

  function add(base: RunSessionItem, item?: Dispatch, marker?: string) {
    const id = base.agentId;
    if (!id || id === origin || (!base.slot && id === lead)) return;
    const shard = base.shard ?? undefined;
    const slot = item?.slot ?? base.slot;
    const group = item?.advisory || slot === "reviewer" ? "独立复核与顾问" : slot === "planner" ? "规划" : "编码与返工";
    const role = item?.advisory ? "顾问 · " + item.role : base.roleLabel;
    const version = item ?? shard;
    const round = version ? " · v" + version.requirementRevision + " · 返工 " + version.reworkRound : "";
    const historical = Boolean(item && !shard && (
      item.advisory || latestSlot.get(item.slot) !== item ||
      (run.slotAgentIds?.[item.slot] && run.slotAgentIds[item.slot] !== id) ||
      item.requirementRevision !== run.requirementRevision ||
      (item.slot !== "planner" && item.reworkRound !== run.reworkRound)
    ));
    let session = { ...base, roleLabel: role };
    if (item && historical) {
      session = { ...session, summary: null, modelLabel: dispatchLabel(item), updatedAt: item.finishedAt || item.startedAt,
        status: "idle", statusLabel: item.finishedAt ? "已结束" : "历史", isActive: false, tone: "muted" };
    }
    if (!item || last.get(id) === item) {
      const latestExecution = item ? item === dispatches.at(-1)
        : slot === (run.activeSlot ?? (run.phase === "prepare" ? "planner" : "builder"));
      const current = run.activeAgentId ? run.activeAgentId === id : latestExecution && !shard;
      if (!historical || (current && !item?.finishedAt)) {
        if (current && run.status === "running") {
          session = { ...session, status: "running", statusLabel: "运行中", tone: "info", isActive: true };
        }
        session = applyLiveAgentToSession(session, live.get(id));
        if (current && run.status === "failed") {
          session = { ...session, status: "error", statusLabel: "出错", tone: "danger", isActive: false };
        } else if (isFactoryPermissionWaiting(run) && (run.permissionWaitingAgentIds?.includes(id) ?? current)
          && session.status !== "waiting") {
          session = { ...session, status: "waiting", statusLabel: "待授权", tone: "warning", isActive: false };
        }
      }
    }
    nodes.push({ key: item ? "dispatch:" + item.executionId : "agent:" + id,
      group, label: role + round, session, dispatch: item, historical, marker, shard });
  }

  const previous = new Map<FactorySlot, Dispatch>();
  for (const item of dispatches) {
    const id = item.agentId.trim();
    const shard = shards.get(item.executionId);
    const current = known.get(id);
    const scope = item.itemIds?.length ? " · " + item.itemIds.join(", ") : "";
    const roleLabel = FACTORY_SLOT_LABELS[item.slot] + scope;
    const base: RunSessionItem = current?.slot === item.slot && current.shard?.executionId === shard?.executionId
      ? current : { agentId: id, slot: item.slot, title: item.role, roleLabel, status: "idle", tone: "muted",
        statusLabel: item.finishedAt ? "已结束" : "待命", isActive: false, modelLabel: dispatchLabel(item),
        summary: null, updatedAt: item.finishedAt ?? item.startedAt, eventCount: 0, shard };
    add(base, item, item.advisory ? "" : dispatchChange(previous.get(item.slot), item));
    if (!item.advisory) previous.set(item.slot, item);
  }
  for (const session of sessions) {
    if (!last.has(session.agentId) && (session.slot || session.agentId === run.activeAgentId)) add(session);
  }
  for (const shard of shards.values()) {
    if (!shard.agentId) nodes.push({ key: "shard:" + shard.id, label: "独立复核 · " + shard.itemIds.join(", "),
      group: "独立复核与顾问", shard });
  }
  nodes.push({ key: "audit", label: "系统审计", group: "系统审计" });
  const nextStart = new Map<string, string>();
  for (let i = nodes.length - 1; i >= 0; i--) {
    const node = nodes[i];
    if (!node.dispatch || !node.session) continue;
    node.nextDispatchAt = nextStart.get(node.session.agentId);
    nextStart.set(node.session.agentId, node.dispatch.startedAt);
  }
  const workers = nodes.filter(node => node.session && !node.dispatch?.advisory);
  const latest = workers.findLast(node => node.session?.slot === "reviewer" || node.session?.slot === "builder");
  const liveEligible = (node: SessionTreeNode) =>
    !node.historical || (Boolean(run.activeAgentId) && node.session?.agentId === run.activeAgentId && !node.dispatch?.finishedAt);
  const active = !isTerminalRun(run) ? nodes.findLast(node => node.session && liveEligible(node) && run.permissionWaitingAgentIds?.includes(node.session.agentId))
    ?? nodes.findLast(node => node.session?.agentId === run.activeAgentId && liveEligible(node) &&
      ["running", "waiting", "error"].includes(node.session.status))
    ?? nodes.findLast(node => liveEligible(node) && (node.session?.status === "running" || node.session?.status === "waiting"))
    ?? nodes.findLast(node => liveEligible(node) && node.session?.status === "error") : undefined;
  const groups = sessionGroups.map(label => ({ label, nodes: nodes.filter(node => node.group === label) }))
    .filter(group => group.nodes.length);
  return { nodes, groups, defaultNode: active ?? latest ?? workers.at(-1) ?? nodes.findLast(n => n.session) ?? nodes.at(-1)! };
}
