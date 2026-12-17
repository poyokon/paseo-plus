import { EMPTY_TEST_EVIDENCE, getCheckIssue } from "../../shared/factory-evidence";
import type { FactoryDelivery, FactoryPreview, FactoryRepoTarget, FactoryRun } from "../../shared/factory";
import {
  buildAcceptanceSummary,
  isTerminalRun,
  needsUserAttention,
  newestRunsFirst,
  safeUrl,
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

const NO_CHECK_RUNS_UNVERIFIED_NOTE = "尚未执行自动验证命令";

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

export function indexConversationRuns(runs: readonly FactoryRun[]): Map<string, FactoryRun[]> {
  const byAgent = new Map<string, FactoryRun[]>();
  for (const run of runs) {
    const agentId = readOriginAgentId(run);
    if (!agentId) continue;
    const group = byAgent.get(agentId);
    if (group) {
      group.push(run);
    } else {
      byAgent.set(agentId, [run]);
    }
  }
  return byAgent;
}

function conversationSortRank(run: Pick<FactoryRun, "phase" | "status">): number {
  if (isTerminalRun(run)) return 2;
  if (needsUserAttention(run)) return 0;
  return 1;
}

export function readyPreviewUrlFromObject(preview: FactoryPreview | null | undefined): string | null {
  if (!preview || preview.status !== "ready") return null;
  return safeUrl(preview.url);
}

function isRunCanceled(run: Pick<FactoryRun, "phase" | "status">): boolean {
  return run.phase === "canceled" || run.status === "canceled";
}

function isRunDone(run: Pick<FactoryRun, "phase" | "status">): boolean {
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

function analyzeEvidence(run: FactoryRun, summary: AcceptanceSummary) {
  const { verifiedChecks, failedChecks, blockers, advisories, unverified, reworkCapHit } = summary;
  const customUnverified = unverified.filter((item) => item !== NO_CHECK_RUNS_UNVERIFIED_NOTE);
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
    customUnverified,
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
  if (evidence.blockers.length === 0 && evidence.failedChecks.length === 0 && evidence.reviewRework) {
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

export function conversationRuns(runs: readonly FactoryRun[], agentId: string): FactoryRun[] {
  const target = agentId.trim();
  if (!target) return [];
  const matched: FactoryRun[] = [];
  for (const run of runs) {
    if (readOriginAgentId(run) === target) {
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

  if (isRunDone(run)) {
    const status = evidence.hasBlockers
      ? "已完成（含未决问题）"
      : run.delivery?.merged
        ? "已合并完成"
        : run.delivery?.mode === "complete-report"
          ? "已归档报告"
          : "已完成";
    const deliverySummary = run.delivery?.summary?.trim() || null;
    const caveat = evidence.hasBlockers
      ? joinParts(buildBlockedReasons(run, evidence))
      : evidence.verifiedChecks.length > 0
        ? `自动检查 ${evidence.verifiedChecks.length}/${evidence.totalChecks} 项通过`
        : "未运行自动检查";
    return card(status, [], deliverySummary, caveat, run.archivedAt ? "已归档" : null);
  }

  if (run.status === "running") {
    const waitingPermission = latestEvent?.kind === "permission_waiting" ? "等待权限确认" : null;
    let status = "执行中";
    let stepDetail = "正在推进任务";
    if (run.phase === "prepare") {
      status = run.plan ? "调整方案中" : "规划中";
      stepDetail = run.plan ? "正在按意见修订方案" : "正在调研并生成方案";
    } else if (run.phase === "build") {
      if (run.activeSlot === "reviewer") {
        status = "复核中";
        stepDetail =
          evidence.failedChecks.length > 0
            ? `独立复核中（${evidence.failedChecks.length} 项检查未通过）`
            : "独立复核中";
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
    return card(status, ["pause"], stepDetail, waitingPermission);
  }

  if (run.status === "interrupted") {
    const reason = run.lastError?.trim() || "已暂停，可继续推进";
    return card(run.lastError?.trim() ? "已中断" : "已暂停", ["resume"], reason);
  }

  if (run.status === "failed") {
    const errorDetail = run.lastError?.trim() || "执行失败，请查看详情或重试";
    const checkHint =
      evidence.failedChecks.length > 0
        ? `自动检查 ${evidence.failedChecks.length}/${evidence.totalChecks} 项未通过`
        : null;
    return card("执行失败", ["retry"], errorDetail, checkHint);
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
    if (evidence.hasBlockers) {
      return card("有阻塞待处理", ["change"], ...buildBlockedReasons(run, evidence));
    }

    if (!run.review || !evidence.reviewApproved) {
      const checkSummary =
        evidence.verifiedChecks.length > 0
          ? `自动检查 ${evidence.verifiedChecks.length}/${evidence.totalChecks} 项通过`
          : "尚未运行自动检查";
      return card("待独立复核", ["change"], checkSummary, "尚未完成复核把关");
    }

    if (evidence.customUnverified.length > 0) {
      const checkSummary =
        evidence.verifiedChecks.length > 0
          ? `自动检查 ${evidence.verifiedChecks.length}/${evidence.totalChecks} 项通过`
          : "未运行自动检查";
      return card("部分未验证", ["change"], checkSummary, `${evidence.customUnverified.length} 项待人工核对`);
    }

    if (evidence.verifiedChecks.length === 0) {
      if (isOpsLocal) {
        return card("待核对归档", ["accept", "change"], "报告已就绪", "未运行自动检查，请人工核对后归档");
      }
      return card("未跑自动检查", ["change"], "尚未运行自动检查，请在详情中补充验证后再验收");
    }

    return card(
      isOpsLocal ? "可以归档" : "可以验收",
      ["accept", "change"],
      `自动检查 ${evidence.verifiedChecks.length}/${evidence.totalChecks} 项通过`,
      evidence.advisories.length > 0
        ? `复核通过（附 ${evidence.advisories.length} 条建议）`
        : "复核通过",
    );
  }

  return card("待处理", [], `当前状态（${run.phase}/${run.status}）请在详情中确认`);
}

export function conversationSummary(runs: readonly FactoryRun[]): string {
  let activeCount = 0;
  let attentionCount = 0;
  for (const run of runs) {
    if (isTerminalRun(run)) continue;
    activeCount += 1;
    if (needsUserAttention(run)) {
      attentionCount += 1;
    }
  }
  if (activeCount === 0) return "";
  if (attentionCount === 0) return `${activeCount} 个活跃`;
  return `${activeCount} 个活跃，${attentionCount} 个待处理`;
}
