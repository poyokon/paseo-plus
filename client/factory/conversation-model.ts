import type { FactoryCheckRun, FactoryPreview, FactoryRun } from "../../shared/factory";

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
  actions: string[];
};

type OriginScopedRun = FactoryRun & {
  originAgentId?: string | null;
};

type RunEvidence = {
  verifiedChecks: FactoryCheckRun[];
  failedChecks: FactoryCheckRun[];
  totalChecks: number;
  blockers: string[];
  advisories: string[];
  unverified: string[];
  customUnverified: string[];
  reviewRework: boolean;
  reviewApproved: boolean;
  hasBlockers: boolean;
  reworkCapHit: boolean;
};

const NO_CHECK_RUNS_UNVERIFIED_NOTE = "尚未执行自动验证命令";

function normalizeInlineText(value: string): string {
  return value
    .replace(/\r?\n+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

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

function compareNewestFirst(left: FactoryRun, right: FactoryRun): number {
  return (
    parseTimestamp(right.updatedAt) - parseTimestamp(left.updatedAt) ||
    parseTimestamp(right.createdAt) - parseTimestamp(left.createdAt) ||
    left.id.localeCompare(right.id)
  );
}

function readOriginAgentId(run: OriginScopedRun): string | null {
  const value = run.originAgentId;
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function isTerminal(run: Pick<FactoryRun, "phase" | "status">): boolean {
  return (
    run.phase === "done" ||
    run.phase === "canceled" ||
    run.status === "done" ||
    run.status === "canceled"
  );
}

function isNeedsAttention(run: Pick<FactoryRun, "phase" | "status">): boolean {
  if (isTerminal(run)) return false;
  return (
    run.status === "needs_input" ||
    run.status === "ready" ||
    run.status === "interrupted" ||
    run.status === "failed"
  );
}

function conversationSortRank(run: Pick<FactoryRun, "phase" | "status">): number {
  if (isTerminal(run)) return 2;
  if (isNeedsAttention(run)) return 0;
  return 1;
}

function safeUrl(value: string | null | undefined): string | null {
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

function readyPreviewUrlFromObject(preview: FactoryPreview | null | undefined): string | null {
  if (!preview || preview.status !== "ready") return null;
  return safeUrl(preview.url);
}

function readyPreviewUrl(run: FactoryRun): string | null {
  if (run.phase === "canceled" || run.status === "canceled") return null;
  if (run.delivery?.previewReleased === true) return null;

  const direct = readyPreviewUrlFromObject(run.preview);
  if (direct) return direct;

  const repos = run.repos ?? [];
  if (repos.length === 0) return null;

  const ordered = [...repos].sort((left, right) => left.order - right.order);
  for (const repo of ordered) {
    if (repo.role !== "frontend" || repo.previewReleased) continue;
    const url = readyPreviewUrlFromObject(repo.preview);
    if (url) return url;
  }
  for (const repo of ordered) {
    if (repo.previewReleased) continue;
    const url = readyPreviewUrlFromObject(repo.preview);
    if (url) return url;
  }
  return null;
}

function latestCheckRunsByCommand(checkRuns: readonly FactoryCheckRun[]): FactoryCheckRun[] {
  const latestByCommand = new Map<string, { run: FactoryCheckRun; timestamp: number; index: number }>();
  for (let index = 0; index < checkRuns.length; index += 1) {
    const checkRun = checkRuns[index];
    const command = checkRun.command.trim();
    if (!command) continue;
    const key = `${checkRun.repoId ?? ""}::${command}`;
    const timestamp = parseTimestamp(checkRun.at);
    const previous = latestByCommand.get(key);
    if (
      !previous ||
      timestamp > previous.timestamp ||
      (timestamp === previous.timestamp && index > previous.index)
    ) {
      latestByCommand.set(key, { run: checkRun, timestamp, index });
    }
  }
  return [...latestByCommand.values()]
    .sort((left, right) => left.index - right.index)
    .map((entry) => entry.run);
}

function isCheckFailed(check: FactoryCheckRun): boolean {
  return check.exitCode !== 0 || (typeof check.failed === "number" && check.failed > 0);
}

function analyzeEvidence(run: FactoryRun): RunEvidence {
  const latestChecks = latestCheckRunsByCommand(run.checkRuns ?? []);
  const failedChecks = latestChecks.filter(isCheckFailed);
  const verifiedChecks = latestChecks.filter((check) => !isCheckFailed(check));
  const blockers = dedupeStrings(run.review?.blockers ?? []);
  const advisories = dedupeStrings(run.review?.advisories ?? []);
  const unverified = dedupeStrings(run.review?.unverified ?? []);
  const customUnverified = unverified.filter((item) => item !== NO_CHECK_RUNS_UNVERIFIED_NOTE);
  const reviewRework = run.review?.verdict === "rework";
  const reviewApproved = run.review?.verdict === "approved" && blockers.length === 0;
  const hasBlockers = blockers.length > 0 || failedChecks.length > 0 || reviewRework;
  const reworkCapHit = blockers.length > 0 && run.reworkRound >= run.maxRework;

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

function finalizeActions(
  primary: readonly ConversationCardAction[],
  hasPreview: boolean,
): string[] {
  const actions: ConversationCardAction[] = [];
  const pushUnique = (action: ConversationCardAction) => {
    if (!actions.includes(action)) {
      actions.push(action);
    }
  };
  for (const action of primary) {
    pushUnique(action);
  }
  if (hasPreview) {
    pushUnique("preview");
  }
  pushUnique("details");
  return actions;
}

function buildBlockedReasons(run: FactoryRun, evidence: RunEvidence): string[] {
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
      compareNewestFirst(left, right),
  );
}

export function conversationCard(run: FactoryRun): {
  title: string;
  status: string;
  detail: string;
  needsAttention: boolean;
  terminal: boolean;
  actions: string[];
} {
  const title = deriveTitle(run);
  const terminal = isTerminal(run);
  const needsAttention = isNeedsAttention(run);
  const hasPreview = readyPreviewUrl(run) !== null;
  const evidence = analyzeEvidence(run);
  const kindLabel = executionKindLabel(run);
  const isOpsLocal = run.executionKind === "ops-local";
  const latestEvent = run.events[run.events.length - 1] ?? null;

  if (run.phase === "canceled" || run.status === "canceled") {
    const discardNote =
      latestEvent?.kind === "run_discarded" && latestEvent.detail.trim()
        ? latestEvent.detail.trim()
        : "任务已放弃";
    return {
      title,
      status: "已放弃",
      detail: joinParts([kindLabel, discardNote, run.archivedAt ? "已归档" : null]),
      needsAttention: false,
      terminal: true,
      actions: finalizeActions([], false),
    };
  }

  if (run.phase === "done" || run.status === "done") {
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
    return {
      title,
      status,
      detail: joinParts([kindLabel, deliverySummary, caveat, run.archivedAt ? "已归档" : null]),
      needsAttention: false,
      terminal: true,
      actions: finalizeActions([], hasPreview),
    };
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
    return {
      title,
      status,
      detail: joinParts([kindLabel, stepDetail, waitingPermission]),
      needsAttention: false,
      terminal: false,
      actions: finalizeActions(["pause"], hasPreview),
    };
  }

  if (run.status === "interrupted") {
    const reason = run.lastError?.trim() || "已暂停，可继续推进";
    return {
      title,
      status: run.lastError?.trim() ? "已中断" : "已暂停",
      detail: joinParts([kindLabel, reason]),
      needsAttention: true,
      terminal: false,
      actions: finalizeActions(["resume"], hasPreview),
    };
  }

  if (run.status === "failed") {
    const errorDetail = run.lastError?.trim() || "执行失败，请查看详情或重试";
    const checkHint =
      evidence.failedChecks.length > 0
        ? `自动检查 ${evidence.failedChecks.length}/${evidence.totalChecks} 项未通过`
        : null;
    return {
      title,
      status: "执行失败",
      detail: joinParts([kindLabel, errorDetail, checkHint]),
      needsAttention: true,
      terminal: false,
      actions: finalizeActions(["retry"], hasPreview),
    };
  }

  if (run.phase === "prepare" && run.status === "needs_input") {
    if (!run.plan) {
      return {
        title,
        status: "待补充方案",
        detail: joinParts([kindLabel, "尚未生成可执行方案，请补充需求或查看详情"]),
        needsAttention: true,
        terminal: false,
        actions: finalizeActions(["change"], hasPreview),
      };
    }
    const unanswered = unansweredQuestionCount(run);
    if (unanswered > 0) {
      return {
        title,
        status: "待回答问题",
        detail: joinParts([
          kindLabel,
          `还有 ${unanswered} 个方案问题待回答，请在详情中确认`,
          run.plan.summary,
        ]),
        needsAttention: true,
        terminal: false,
        actions: finalizeActions(["change"], hasPreview),
      };
    }
    return {
      title,
      status: "待确认方案",
      detail: joinParts([
        kindLabel,
        run.plan.riskLevel === "high" ? "高风险" : null,
        run.plan.summary,
      ]),
      needsAttention: true,
      terminal: false,
      actions: finalizeActions(["approve", "change"], hasPreview),
    };
  }

  if (run.phase === "review" && run.status === "ready") {
    if (evidence.hasBlockers) {
      return {
        title,
        status: "有阻塞待处理",
        detail: joinParts([kindLabel, ...buildBlockedReasons(run, evidence)]),
        needsAttention: true,
        terminal: false,
        actions: finalizeActions(["change"], hasPreview),
      };
    }

    if (!run.review || !evidence.reviewApproved) {
      const checkSummary =
        evidence.verifiedChecks.length > 0
          ? `自动检查 ${evidence.verifiedChecks.length}/${evidence.totalChecks} 项通过`
          : "尚未运行自动检查";
      return {
        title,
        status: "待独立复核",
        detail: joinParts([kindLabel, checkSummary, "尚未完成复核把关"]),
        needsAttention: true,
        terminal: false,
        actions: finalizeActions(["change"], hasPreview),
      };
    }

    if (evidence.customUnverified.length > 0) {
      const checkSummary =
        evidence.verifiedChecks.length > 0
          ? `自动检查 ${evidence.verifiedChecks.length}/${evidence.totalChecks} 项通过`
          : "未运行自动检查";
      return {
        title,
        status: "部分未验证",
        detail: joinParts([
          kindLabel,
          checkSummary,
          `${evidence.customUnverified.length} 项待人工核对`,
        ]),
        needsAttention: true,
        terminal: false,
        actions: finalizeActions(["change"], hasPreview),
      };
    }

    if (evidence.verifiedChecks.length === 0) {
      if (isOpsLocal) {
        return {
          title,
          status: "待核对归档",
          detail: joinParts([kindLabel, "报告已就绪", "未运行自动检查，请人工核对后归档"]),
          needsAttention: true,
          terminal: false,
          actions: finalizeActions(["accept", "change"], hasPreview),
        };
      }
      return {
        title,
        status: "未跑自动检查",
        detail: joinParts([kindLabel, "尚未运行自动检查，请在详情中补充验证后再验收"]),
        needsAttention: true,
        terminal: false,
        actions: finalizeActions(["change"], hasPreview),
      };
    }

    return {
      title,
      status: isOpsLocal ? "可以归档" : "可以验收",
      detail: joinParts([
        kindLabel,
        `自动检查 ${evidence.verifiedChecks.length}/${evidence.totalChecks} 项通过`,
        evidence.advisories.length > 0
          ? `复核通过（附 ${evidence.advisories.length} 条建议）`
          : "复核通过",
      ]),
      needsAttention: true,
      terminal: false,
      actions: finalizeActions(["accept", "change"], hasPreview),
    };
  }

  return {
    title,
    status: "待处理",
    detail: joinParts([kindLabel, `当前状态（${run.phase}/${run.status}）请在详情中确认`]),
    needsAttention,
    terminal,
    actions: finalizeActions([], hasPreview),
  };
}

export function conversationSummary(runs: readonly FactoryRun[]): string {
  let activeCount = 0;
  let attentionCount = 0;
  for (const run of runs) {
    if (isTerminal(run)) continue;
    activeCount += 1;
    if (isNeedsAttention(run)) {
      attentionCount += 1;
    }
  }
  if (activeCount === 0) return "";
  if (attentionCount === 0) return `${activeCount} 个活跃`;
  return `${activeCount} 个活跃，${attentionCount} 个待处理`;
}
