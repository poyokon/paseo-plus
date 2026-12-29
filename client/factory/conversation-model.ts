import { EMPTY_TEST_EVIDENCE, getCheckIssue } from "../../shared/factory-evidence";
import { isFactoryPermissionWaiting, type FactoryRun } from "../../shared/factory";
import {
  buildAcceptanceSummary,
  deliveryPresentation,
  runControlActions,
  reviewReadinessLabel,
  snapshotVerificationBlockReason,
  isTerminalRun,
  isRunCanceled,
  isRunDone,
  needsUserAttention,
  newestRunsFirst,
  conversationPreviews,
  summarizeParallelReview,
  type AcceptanceSummary,
} from "./model";

export type ConversationCardAction =
  | "pause"
  | "resume"
  | "retry"
  | "approve"
  | "accept"
  | "change"
  | "preview"
  | "details";

export type ConversationCard = {
  title: string;
  status: string;
  detail: string;
  needsAttention: boolean;
  terminal: boolean;
  actions: ConversationCardAction[];
};

function normalizeInlineText(value: string): string {
  return value
    .replace(/\r?\n+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function readOriginAgentId(run: FactoryRun): string | null {
  const value = run.originAgentId;
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function matchesConversationOrigin(
  run: FactoryRun,
  agentId: string,
  workspaceId: string | null | undefined,
): boolean {
  const workspace = workspaceId?.trim();
  return Boolean(workspace && readOriginAgentId(run) === agentId.trim() &&
    run.originWorkspaceId?.trim() === workspace);
}

export function indexConversationRuns(runs: readonly FactoryRun[]): Map<string, FactoryRun[]> {
  const byAgent = new Map<string, FactoryRun[]>();
  for (const run of runs) {
    const agentId = readOriginAgentId(run);
    if (!agentId || !run.originWorkspaceId?.trim()) continue;
    const group = byAgent.get(agentId);
    if (group) {
      group.push(run);
    } else {
      byAgent.set(agentId, [run]);
    }
  }
  return byAgent;
}

function conversationSortRank(run: FactoryRun): number {
  if (isTerminalRun(run)) return 2;
  if (needsUserAttention(run)) return 0;
  return 1;
}

function analyzeEvidence(run: FactoryRun, summary: AcceptanceSummary) {
  const { verifiedChecks, failedChecks, blockers, advisories, unverified, reworkCapHit } = summary;
  const reviewRework = run.review?.verdict === "rework";
  const reviewApproved = run.review?.verdict === "approved" && blockers.length === 0;
  const hasBlockers = blockers.length > 0 || failedChecks.length > 0 || reviewRework;
  return {
    verifiedChecks,
    failedChecks,
    totalChecks: verifiedChecks.length + failedChecks.length,
    blockers,
    advisories,
    unverified,
    reviewRework,
    reviewApproved,
    hasBlockers,
    reworkCapHit,
  };
}

function deriveTitle(run: Pick<FactoryRun, "id" | "title" | "requirement" | "projectName">): string {
  const title = run.title.trim();
  if (title.length > 0) return title;
  const firstLine =
    run.requirement
      .split(/\r?\n/)
      .map((line) => line.trim())
      .find((line) => line.length > 0) ?? "";
  if (firstLine.length > 0) {
    return firstLine.length > 48 ? `${firstLine.slice(0, 48).trimEnd()}…` : firstLine;
  }
  const project = run.projectName.trim();
  return project ? `${project} · ${run.id.slice(0, 6)}` : `任务 · ${run.id.slice(0, 6)}`;
}

function executionKindLabel(run: Pick<FactoryRun, "executionKind">): string {
  return run.executionKind === "ops-local" ? "运维/调研" : "代码改动";
}

function unansweredQuestionCount(run: Pick<FactoryRun, "plan" | "planAnswers">): number {
  const questions = run.plan?.questions ?? [];
  if (questions.length === 0) return 0;
  const answers = run.planAnswers ?? {};
  let unanswered = 0;
  for (const question of questions) {
    const answer = answers[question.id];
    if (typeof answer !== "string" || answer.trim().length === 0) {
      unanswered += 1;
    }
  }
  return unanswered;
}

function buildBlockedReasons(run: FactoryRun, evidence: ReturnType<typeof analyzeEvidence>): string[] {
  const reasons: string[] = [];
  if (evidence.blockers.length > 0) {
    reasons.push(
      evidence.reworkCapHit
        ? `已达自动返工上限 (${run.reworkRound}/${run.maxRework})，仍有 ${evidence.blockers.length} 项阻断`
        : `仍有 ${evidence.blockers.length} 项阻断问题`,
    );
  }
  if (evidence.failedChecks.length > 0) {
    reasons.push(`自动检查 ${evidence.failedChecks.length}/${evidence.totalChecks} 项未通过`);
    if (evidence.failedChecks.some((check) => getCheckIssue(check) === EMPTY_TEST_EVIDENCE)) {
      reasons.push(EMPTY_TEST_EVIDENCE);
    }
  } else if (evidence.verifiedChecks.length === 0) {
    reasons.push("未运行自动检查");
  }
  if (evidence.blockers.length === 0 && evidence.reviewRework) {
    reasons.push("复核要求继续修改");
  }
  return reasons;
}

function joinParts(parts: readonly (string | null | undefined)[]): string {
  return parts
    .map((part) => (part ? normalizeInlineText(part) : ""))
    .filter((part) => part.length > 0)
    .join(" · ");
}

export function conversationRuns(runs: readonly FactoryRun[], agentId: string, workspaceId: string): FactoryRun[] {
  const target = agentId.trim();
  if (!target) return [];
  const matched: FactoryRun[] = [];
  for (const run of runs) {
    if (matchesConversationOrigin(run, target, workspaceId)) {
      matched.push(run);
    }
  }
  return matched.sort(
    (left, right) =>
      conversationSortRank(left) - conversationSortRank(right) ||
      newestRunsFirst(left, right),
  );
}

export function conversationCard(
  run: FactoryRun,
  summary = buildAcceptanceSummary(run),
  previews = conversationPreviews(run),
): ConversationCard {
  const title = deriveTitle(run);
  const terminal = isTerminalRun(run);
  const needsAttention = needsUserAttention(run);
  const hasPreview = previews.primaryUrl !== null;
  const evidence = analyzeEvidence(run, summary);
  const kindLabel = executionKindLabel(run);
  const isOpsLocal = run.executionKind === "ops-local";
  const latestEvent = run.events[run.events.length - 1] ?? null;

  function card(
    status: string,
    actions: ConversationCardAction[],
    ...details: (string | null | undefined)[]
  ): ConversationCard {
    if (hasPreview) actions.push("preview");
    actions.push("details");
    return { title, status, detail: joinParts([kindLabel, ...details]), needsAttention, terminal, actions };
  }

  if (isRunCanceled(run)) {
    const discardNote =
      latestEvent?.kind === "run_discarded" && latestEvent.detail.trim()
        ? latestEvent.detail.trim()
        : "任务已放弃";
    return card("已放弃", [], discardNote, run.archivedAt ? "已归档" : null);
  }

  const delivery = deliveryPresentation(run);
  const controls = runControlActions(run);

  if (isRunDone(run)) {
    const status = evidence.hasBlockers
      ? "已完成（含未决问题）"
      : delivery
        ? delivery.label
        : run.delivery?.mode === "complete-report"
          ? "已归档报告"
          : "已完成";
    const deliverySummary = run.delivery?.summary?.trim() || null;
    const caveat = evidence.hasBlockers
      ? joinParts(buildBlockedReasons(run, evidence))
      : evidence.verifiedChecks.length > 0
        ? `自动检查 ${evidence.verifiedChecks.length}/${evidence.totalChecks} 项通过`
        : "未运行自动检查";
    return card(status, [], deliverySummary, delivery?.detail, caveat, run.archivedAt ? "已归档" : null);
  }

  if (isFactoryPermissionWaiting(run)) return card("需要授权", controls, "正在等待权限确认");
  if (delivery) return card(delivery.label, controls, delivery.detail);

  if (run.status === "running") {
    let status = "执行中";
    let stepDetail = "正在推进任务";
    if (run.phase === "prepare") {
      status = run.plan ? "调整方案中" : "规划中";
      stepDetail = run.plan ? "正在按意见修订方案" : "正在调研并生成方案";
    } else if (run.phase === "build") {
      if (run.activeSlot === "reviewer") {
        const parallel = summarizeParallelReview(run);
        if (parallel) {
          status = `并行复核 ${parallel.completed}/${parallel.total}`;
          const runningDetail = parallel.running > 0
            ? `已完成 ${parallel.completed}/${parallel.total}，${parallel.running} 路进行中`
            : `已完成 ${parallel.completed}/${parallel.total}`;
          stepDetail =
            evidence.failedChecks.length > 0
              ? `并行独立复核中（${runningDetail}，${evidence.failedChecks.length} 项检查未通过）`
              : `并行独立复核中（${runningDetail}）`;
        } else {
          status = "复核中";
          stepDetail =
            evidence.failedChecks.length > 0
              ? `独立复核中（${evidence.failedChecks.length} 项检查未通过）`
              : "独立复核中";
        }
      } else if (run.reworkRound > 0) {
        status = `返工中 (${run.reworkRound}/${run.maxRework})`;
        stepDetail =
          evidence.blockers.length > 0
            ? `正在修复 ${evidence.blockers.length} 项阻断问题`
            : "正在按复核意见修改";
      } else {
        status = "执行中";
        stepDetail = run.activeSlot === "builder" ? "正在实施改动" : "正在运行验证";
      }
    } else if (run.phase === "review") {
      status = "交付中";
      stepDetail = isOpsLocal ? "正在归档报告" : "正在执行交付";
    }
    return card(status, controls, stepDetail);
  }

  if (run.status === "interrupted") {
    const reason = run.lastError?.trim() || "已暂停，可继续推进";
    return card(run.lastError?.trim() ? "已中断" : "已暂停", controls, reason);
  }

  if (run.status === "failed") {
    const errorDetail = run.lastError?.trim() || "执行失败，请查看详情或重试";
    const checkHint =
      evidence.failedChecks.length > 0
        ? `自动检查 ${evidence.failedChecks.length}/${evidence.totalChecks} 项未通过`
        : null;
    return card("执行失败", controls, errorDetail, checkHint);
  }

  if (run.phase === "prepare" && run.status === "needs_input") {
    if (!run.plan) {
      return card("待补充方案", ["change"], "尚未生成可执行方案，请补充需求或查看详情");
    }
    const unanswered = unansweredQuestionCount(run);
    if (unanswered > 0) {
      return card("待回答问题", ["change"], `还有 ${unanswered} 个方案问题待回答，请在详情中确认`, run.plan.summary);
    }
    return card(
      "待确认方案",
      ["approve", "change"],
      run.plan.riskLevel === "high" ? "高风险" : null,
      run.plan.summary,
    );
  }

  if (run.phase === "review" && run.status === "ready") {
    const readiness = reviewReadinessLabel(run);
    if (evidence.hasBlockers) {
      return card(readiness, ["change"], ...buildBlockedReasons(run, evidence));
    }

    if (!run.review || !evidence.reviewApproved) {
      const checkSummary =
        evidence.verifiedChecks.length > 0
          ? `自动检查 ${evidence.verifiedChecks.length}/${evidence.totalChecks} 项通过`
          : "尚未运行自动检查";
      return card(readiness, ["change"], checkSummary, "尚未完成复核把关");
    }

    if (evidence.unverified.length > 0) {
      const checkSummary =
        evidence.verifiedChecks.length > 0
          ? `自动检查 ${evidence.verifiedChecks.length}/${evidence.totalChecks} 项通过`
          : "未运行自动检查";
      return card(readiness, ["change"], checkSummary, `${evidence.unverified.length} 项待人工核对`);
    }

    if (evidence.verifiedChecks.length === 0) {
      if (isOpsLocal) {
        return card(readiness, ["accept", "change"], "报告已就绪，请人工核对后归档");
      }
      return card(readiness, ["change"], "尚未运行自动检查，请在详情中补充验证后再验收");
    }

    return card(
      readiness,
      snapshotVerificationBlockReason(run) ? ["change"] : ["accept", "change"],
      `自动检查 ${evidence.verifiedChecks.length}/${evidence.totalChecks} 项通过`,
      evidence.advisories.length > 0
        ? `复核通过（附 ${evidence.advisories.length} 条建议）`
        : "复核通过",
    );
  }

  return card("待处理", [], `当前状态（${run.phase}/${run.status}）请在详情中确认`);
}

export function conversationSummary(runs: readonly FactoryRun[]): string {
  const current = runs.filter((run) => !isTerminalRun(run));
  if (current.length === 0) {
    if (runs.length === 0) return "";
    if (runs.length === 1) return conversationCard(runs[0]).status;
    return `${runs.length} 个已结束`;
  }
  if (current.length === 1 && isFactoryPermissionWaiting(current[0])) return "需要授权";
  if (current.length === 1 && current[0].phase === "review") {
    const delivery = deliveryPresentation(current[0]);
    if (delivery) return delivery.label;
  }
  const attentionCount = current.filter(needsUserAttention).length;
  if (attentionCount === 0) return `${current.length} 个活跃`;
  return `${current.length} 个活跃，${attentionCount} 个待处理`;
}
