import {
  FACTORY_V2_DELIVERY_MODE_LABELS,
  FACTORY_V2_PHASE_LABELS,
  FACTORY_V2_RISK_LEVEL_LABELS,
  FACTORY_V2_SLOTS,
  FACTORY_V2_STATUS_LABELS,
  isFactoryV2ActiveStatus,
  isFactoryV2TerminalPhase,
  type FactoryLegacyRunSummary,
  type FactoryRunV2,
  type FactoryV2CheckRun,
  type FactoryV2ExecutionSource,
  type FactoryV2Plan,
  type FactoryV2ProfileInfo,
  type FactoryV2Question,
  type FactoryV2RiskLevel,
  type FactoryV2Settings,
  type FactoryV2Slot,
} from "../../shared/factory-v2";

export type FactoryV2Tone = "muted" | "info" | "success" | "warning" | "danger";

export type TriageGroupKey = "needsYou" | "active" | "completed" | "legacy";

export type TriageRunGroup = {
  key: "needsYou" | "active" | "completed";
  title: string;
  tone: FactoryV2Tone;
  defaultCollapsed: boolean;
  runs: FactoryRunV2[];
};

export type TriageLegacyGroup = {
  key: "legacy";
  title: string;
  tone: FactoryV2Tone;
  defaultCollapsed: true;
  runs: FactoryLegacyRunSummary[];
};

export type TriageQueue = {
  query: string;
  needsYou: FactoryRunV2[];
  active: FactoryRunV2[];
  completed: FactoryRunV2[];
  legacy: FactoryLegacyRunSummary[];
  groups: [TriageRunGroup, TriageRunGroup, TriageRunGroup];
  legacyGroup: TriageLegacyGroup;
  counts: {
    total: number;
    needsYou: number;
    active: number;
    completed: number;
    legacy: number;
    matched: number;
  };
};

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
  source: FactoryV2ExecutionSource | null;
  url: string | null;
  note: string;
  updatedAt: string | null;
};

export type AcceptanceSummary = {
  readinessTone: AcceptanceReadinessTone;
  readinessLabel: string;
  headline: string;
  verifiedChecks: FactoryV2CheckRun[];
  failedChecks: FactoryV2CheckRun[];
  allCheckRuns: FactoryV2CheckRun[];
  previewState: AcceptancePreviewState;
  blockers: string[];
  advisories: string[];
  unverified: string[];
  reworkCapHit: boolean;
  changedFilesCount: number;
  commitSha: string | null;
};

export type WorkspaceBadgeV2Summary = {
  label: string;
  tone: FactoryV2Tone;
  icon: string;
};

export type SlotBindingOverview = {
  slots: Record<FactoryV2Slot, FactoryV2ProfileInfo | null>;
  isDualModel: boolean;
  builderKey: string | null;
  reviewerKey: string | null;
  summaryText: string;
};

export const LEGACY_RUN_SELECTION_PREFIX = "legacy:";

export function legacySelectionId(id: string): string {
  return `${LEGACY_RUN_SELECTION_PREFIX}${id}`;
}

export function parseLegacySelectionId(selectionId: string | null | undefined): string | null {
  if (!selectionId || !selectionId.startsWith(LEGACY_RUN_SELECTION_PREFIX)) return null;
  const raw = selectionId.slice(LEGACY_RUN_SELECTION_PREFIX.length);
  return raw.length > 0 ? raw : null;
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

export function newestRunsFirstV2(left: FactoryRunV2, right: FactoryRunV2): number {
  return (
    parseTimestamp(right.updatedAt) - parseTimestamp(left.updatedAt) ||
    parseTimestamp(right.createdAt) - parseTimestamp(left.createdAt) ||
    left.id.localeCompare(right.id)
  );
}

export function isTerminalRunV2(run: Pick<FactoryRunV2, "phase" | "status">): boolean {
  return isFactoryV2TerminalPhase(run.phase) || !isFactoryV2ActiveStatus(run.status);
}

export function needsUserAttentionV2(run: Pick<FactoryRunV2, "phase" | "status">): boolean {
  if (isTerminalRunV2(run)) return false;
  return (
    run.status === "needs_input" ||
    run.status === "ready" ||
    run.status === "interrupted" ||
    run.status === "failed"
  );
}

export function isActiveRunV2(run: Pick<FactoryRunV2, "phase" | "status">): boolean {
  return !isTerminalRunV2(run) && !needsUserAttentionV2(run);
}

export function isDeletableRunV2(run: Pick<FactoryRunV2, "phase" | "status">): boolean {
  return isTerminalRunV2(run);
}

export function runTitleV2(run: Pick<FactoryRunV2, "id" | "title" | "requirement" | "projectName">): string {
  const title = run.title.trim();
  if (title.length > 0) return title;
  const firstLine = run.requirement.trim().split(/\r?\n/)[0]?.trim() ?? "";
  if (firstLine.length > 0) {
    return firstLine.length > 48 ? `${firstLine.slice(0, 48).trimEnd()}…` : firstLine;
  }
  const project = run.projectName.trim();
  return project ? `${project} · ${run.id.slice(0, 6)}` : `任务 · ${run.id.slice(0, 6)}`;
}

export function runStatusBadgeV2(
  run: Pick<FactoryRunV2, "phase" | "status" | "activeSlot" | "reworkRound" | "maxRework">,
): { label: string; tone: FactoryV2Tone } {
  if (run.phase === "done" || run.status === "done") {
    return { label: "已完成", tone: "success" };
  }
  if (run.phase === "canceled" || run.status === "canceled") {
    return { label: "已放弃", tone: "muted" };
  }
  if (run.status === "failed") {
    return { label: "执行失败", tone: "danger" };
  }
  if (run.status === "interrupted") {
    return { label: "已中断", tone: "warning" };
  }
  if (run.phase === "prepare" && run.status === "needs_input") {
    return { label: "待确认方案", tone: "warning" };
  }
  if (run.phase === "review" && run.status === "ready") {
    return { label: "待验收交付", tone: "warning" };
  }
  if (run.phase === "build" && run.status === "running") {
    if (run.activeSlot === "reviewer") {
      return { label: "独立复核中", tone: "info" };
    }
    if (run.reworkRound > 0) {
      return { label: `返工 ${run.reworkRound}/${run.maxRework}`, tone: "warning" };
    }
    return { label: "开发中", tone: "info" };
  }
  return {
    label: FACTORY_V2_STATUS_LABELS[run.status],
    tone: run.status === "running" ? "info" : "warning",
  };
}

function attentionSortPriority(run: Pick<FactoryRunV2, "phase" | "status">): number {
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

function runMatchesWords(run: FactoryRunV2, words: readonly string[]): boolean {
  if (words.length === 0) return true;
  const fields = [
    run.title,
    run.projectName,
    run.branch,
    run.requirement,
    run.workspaceName,
    run.id,
    FACTORY_V2_PHASE_LABELS[run.phase],
    FACTORY_V2_STATUS_LABELS[run.status],
  ].map((value) => value.toLowerCase());
  return words.every((word) => fields.some((field) => field.includes(word)));
}

function legacyMatchesWords(legacy: FactoryLegacyRunSummary, words: readonly string[]): boolean {
  if (words.length === 0) return true;
  const fields = [
    legacy.title,
    legacy.projectName,
    legacy.summary ?? "",
    legacy.id,
    legacy.status,
    legacy.currentStageId,
  ].map((value) => value.toLowerCase());
  return words.every((word) => fields.some((field) => field.includes(word)));
}

export function buildTriageQueue(
  runs: readonly FactoryRunV2[],
  legacyRuns: readonly FactoryLegacyRunSummary[] = [],
  query = "",
): TriageQueue {
  const normalizedQuery = query.trim();
  const words = tokenizeQuery(normalizedQuery);

  const needsYou: FactoryRunV2[] = [];
  const active: FactoryRunV2[] = [];
  const completed: FactoryRunV2[] = [];

  for (const run of runs) {
    if (!runMatchesWords(run, words)) continue;
    if (isTerminalRunV2(run)) {
      completed.push(run);
    } else if (needsUserAttentionV2(run)) {
      needsYou.push(run);
    } else {
      active.push(run);
    }
  }

  needsYou.sort(
    (left, right) =>
      attentionSortPriority(left) - attentionSortPriority(right) ||
      newestRunsFirstV2(left, right),
  );
  active.sort(newestRunsFirstV2);
  completed.sort(newestRunsFirstV2);

  const legacy = legacyRuns
    .filter((item) => legacyMatchesWords(item, words))
    .sort((left, right) => parseTimestamp(right.updatedAt) - parseTimestamp(left.updatedAt) || left.id.localeCompare(right.id));

  const hasOpenWork = needsYou.length > 0 || active.length > 0;
  const groups: [TriageRunGroup, TriageRunGroup, TriageRunGroup] = [
    {
      key: "needsYou",
      title: "待你确认",
      tone: "warning",
      defaultCollapsed: false,
      runs: needsYou,
    },
    {
      key: "active",
      title: "进行中",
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

  const legacyGroup: TriageLegacyGroup = {
    key: "legacy",
    title: "历史任务 (v1 只读)",
    tone: "muted",
    defaultCollapsed: true,
    runs: legacy,
  };

  return {
    query: normalizedQuery,
    needsYou,
    active,
    completed,
    legacy,
    groups,
    legacyGroup,
    counts: {
      total: runs.length,
      needsYou: needsYou.length,
      active: active.length,
      completed: completed.length,
      legacy: legacy.length,
      matched: needsYou.length + active.length + completed.length,
    },
  };
}

export function resolveSelectedRunId(
  currentId: string | null | undefined,
  runs: readonly FactoryRunV2[],
  queue: TriageQueue,
): string | null {
  if (currentId) {
    if (runs.some((run) => run.id === currentId)) {
      return currentId;
    }
    const legacyId = parseLegacySelectionId(currentId);
    if (legacyId && queue.legacy.some((item) => item.id === legacyId)) {
      return currentId;
    }
  }

  return (
    queue.needsYou[0]?.id ??
    queue.active[0]?.id ??
    queue.completed[0]?.id ??
    null
  );
}

function buildReworkSuffix(run: Pick<FactoryRunV2, "reworkRound" | "maxRework">): string {
  return run.reworkRound > 0 ? ` · 返工 ${run.reworkRound}/${run.maxRework}` : "";
}

function makeStep(
  phase: PhaseStepPhase,
  index: 1 | 2 | 3,
  status: PhaseStepStatus,
  subLabel: string,
): PhaseStepItem {
  const title = FACTORY_V2_PHASE_LABELS[phase];
  return {
    phase,
    index,
    title,
    label: `${index}. ${title}`,
    status,
    subLabel,
  };
}

export function buildPhaseStepper(run: FactoryRunV2): [PhaseStepItem, PhaseStepItem, PhaseStepItem] {
  const reworkSuffix = buildReworkSuffix(run);
  const prepareDoneSubLabel = run.skipPlanConfirm ? "已跳过确认" : "方案已确认";

  if (run.phase === "prepare") {
    let prepareStatus: PhaseStepStatus = "waiting";
    let prepareSubLabel = "等待你确认方案";
    if (run.status === "running") {
      prepareStatus = "current";
      prepareSubLabel = run.plan ? "按反馈重规划中" : "分析项目与制定方案中";
    } else if (run.status === "failed") {
      prepareStatus = "error";
      prepareSubLabel = "规划失败，可重试";
    } else if (run.status === "interrupted") {
      prepareStatus = "error";
      prepareSubLabel = "已中断，可一键续跑";
    }
    return [
      makeStep("prepare", 1, prepareStatus, prepareSubLabel),
      makeStep("build", 2, "pending", "待方案确认"),
      makeStep("review", 3, "pending", "待开发自证完成"),
    ];
  }

  if (run.phase === "build") {
    let buildStatus: PhaseStepStatus = "current";
    let buildSubLabel = `编码中${reworkSuffix}`;
    if (run.status === "running") {
      buildStatus = "current";
      if (run.activeSlot === "reviewer") {
        buildSubLabel = `独立复核中${reworkSuffix}`;
      } else if (run.activeSlot === "builder") {
        buildSubLabel = `编码中${reworkSuffix}`;
      } else {
        buildSubLabel = `宿主验证中${reworkSuffix}`;
      }
    } else if (run.status === "failed") {
      buildStatus = "error";
      buildSubLabel = `开发自证失败${reworkSuffix}`;
    } else if (run.status === "interrupted") {
      buildStatus = "error";
      buildSubLabel = `已中断${reworkSuffix}，可一键续跑`;
    } else {
      buildStatus = "waiting";
      buildSubLabel = `等待确认${reworkSuffix}`;
    }
    return [
      makeStep("prepare", 1, "done", prepareDoneSubLabel),
      makeStep("build", 2, buildStatus, buildSubLabel),
      makeStep("review", 3, "pending", "待开发自证完成"),
    ];
  }

  if (run.phase === "review") {
    const hasRemainingBlockers =
      (run.review?.blockers.length ?? 0) > 0 && run.reworkRound >= run.maxRework;
    const buildSubLabel = hasRemainingBlockers
      ? `已达返工上限 (${run.reworkRound}/${run.maxRework})`
      : run.reworkRound > 0
        ? `已通过${reworkSuffix}`
        : "自证已完成";

    let reviewStatus: PhaseStepStatus = "waiting";
    let reviewSubLabel = "等待你验收交付";
    if (run.status === "running") {
      reviewStatus = "current";
      reviewSubLabel = "执行交付中";
    } else if (run.status === "failed") {
      reviewStatus = "error";
      reviewSubLabel = "交付失败，可重试";
    } else if (run.status === "interrupted") {
      reviewStatus = "error";
      reviewSubLabel = "已中断，可一键续跑";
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
      ? FACTORY_V2_DELIVERY_MODE_LABELS[run.delivery.mode]
      : "已完成交付";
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

export function safeUrlV2(value: string | null | undefined): string | null {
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

function latestCheckRunsByCommand(checkRuns: readonly FactoryV2CheckRun[]): FactoryV2CheckRun[] {
  const latestByCommand = new Map<string, { run: FactoryV2CheckRun; timestamp: number; index: number }>();
  for (let index = 0; index < checkRuns.length; index++) {
    const checkRun = checkRuns[index];
    const key = checkRun.command.trim();
    if (!key) continue;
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

function buildPreviewState(run: Pick<FactoryRunV2, "preview">): AcceptancePreviewState {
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
    const validUrl = safeUrlV2(run.preview.url);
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
      note: run.preview.note?.trim() || "预览地址无效，请以本地构建与测试证据为准",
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

export function buildAcceptanceSummary(run: FactoryRunV2): AcceptanceSummary {
  const latestChecks = latestCheckRunsByCommand(run.checkRuns);
  const verifiedChecks = latestChecks.filter((check) => check.exitCode === 0);
  const failedChecks = latestChecks.filter((check) => check.exitCode !== 0);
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
    readinessLabel = "存在未解阻塞";
    const reasons: string[] = [];
    if (blockers.length > 0) {
      reasons.push(
        reworkCapHit
          ? `已达返工上限，仍有 ${blockers.length} 项阻塞问题`
          : `仍有 ${blockers.length} 项 P0/P1 阻塞问题`,
      );
    }
    if (failedChecks.length > 0) {
      reasons.push(`${failedChecks.length} 项宿主验证失败`);
    }
    if (reasons.length === 0) {
      reasons.push("独立复核要求继续修改");
    }
    headline = reasons.join(" · ");
  } else if (verifiedChecks.length === 0 || unverified.length > 0 || run.review === null) {
    readinessTone = "partial";
    readinessLabel = "部分通过需留意";
    const caveats: string[] = [];
    if (verifiedChecks.length === 0) {
      caveats.push("尚无通过的宿主验证记录");
    }
    if (unverified.length > 0) {
      caveats.push(`${unverified.length} 项未验证项待人工确认`);
    }
    if (run.review === null) {
      caveats.push("缺少独立复核结论");
    }
    headline = caveats.join(" · ");
  } else {
    readinessTone = "ready";
    readinessLabel = "可交付";
    headline =
      advisories.length > 0
        ? `已通过 ${verifiedChecks.length} 项宿主验证与独立复核（附 ${advisories.length} 条可选 P2 建议）`
        : `已通过 ${verifiedChecks.length} 项宿主验证与独立复核`;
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

export function pickWorkspaceRunV2(
  runs: readonly FactoryRunV2[],
  workspaceId: string,
): FactoryRunV2 | null {
  return (
    runs
      .filter((run) => run.workspaceId === workspaceId)
      .sort(
        (left, right) =>
          Number(!isTerminalRunV2(right)) - Number(!isTerminalRunV2(left)) ||
          Number(needsUserAttentionV2(right)) - Number(needsUserAttentionV2(left)) ||
          newestRunsFirstV2(left, right),
      )[0] ?? null
  );
}

export function summarizeWorkspaceBadgeV2(
  run: FactoryRunV2 | null | undefined,
): WorkspaceBadgeV2Summary | null {
  if (!run || isTerminalRunV2(run)) return null;
  if (run.status === "failed") {
    return { label: "工厂 · 失败", tone: "danger", icon: "AlertTriangle" };
  }
  if (run.status === "interrupted") {
    return { label: "工厂 · 已中断", tone: "warning", icon: "Pause" };
  }
  if (run.phase === "prepare" && run.status === "needs_input") {
    return { label: "工厂 · 待确认方案", tone: "warning", icon: "ShieldCheck" };
  }
  if (run.phase === "review" && run.status === "ready") {
    return { label: "工厂 · 待验收", tone: "warning", icon: "ShieldCheck" };
  }
  if (run.phase === "build") {
    if (run.activeSlot === "reviewer") {
      return { label: "工厂 · 独立复核中", tone: "info", icon: "GitPullRequest" };
    }
    if (run.reworkRound > 0) {
      return {
        label: `工厂 · 返工 ${run.reworkRound}/${run.maxRework}`,
        tone: "warning",
        icon: "RotateCcw",
      };
    }
    return { label: "工厂 · 开发中", tone: "info", icon: "Factory" };
  }
  return { label: `工厂 · ${FACTORY_V2_PHASE_LABELS[run.phase]}`, tone: "info", icon: "Factory" };
}

function profileModelSignature(profile: FactoryV2ProfileInfo | null): string | null {
  if (!profile) return null;
  const provider = profile.provider.trim().toLowerCase();
  const model = profile.model.trim().toLowerCase();
  if (provider || model) return `${provider}:${model}`;
  return profile.id;
}

export function slotBindingSummaryV2(
  profiles: readonly FactoryV2ProfileInfo[],
  slotBindings: Partial<Record<FactoryV2Slot, string | null>>,
): SlotBindingOverview {
  const byId = new Map(profiles.map((profile) => [profile.id, profile]));
  const slots: Record<FactoryV2Slot, FactoryV2ProfileInfo | null> = {
    planner: null,
    builder: null,
    reviewer: null,
  };
  for (const slot of FACTORY_V2_SLOTS) {
    const id = slotBindings[slot] ?? null;
    slots[slot] = id ? byId.get(id) ?? null : null;
  }
  const builderKey = profileModelSignature(slots.builder);
  const reviewerKey = profileModelSignature(slots.reviewer);
  const isDualModel = Boolean(builderKey && reviewerKey && builderKey !== reviewerKey);

  let summaryText: string;
  if (!slots.builder || !slots.reviewer) {
    summaryText = "尚未完整分配编码与独立复核模型，将按可用预设自动回退";
  } else if (isDualModel) {
    summaryText = `双模型交叉复核已启用：${slots.builder.name} 编码 / ${slots.reviewer.name} 复核`;
  } else {
    summaryText = `当前编码与复核使用同一模型（${slots.builder.name}），建议为独立复核配置不同模型`;
  }

  return {
    slots,
    isDualModel,
    builderKey,
    reviewerKey,
    summaryText,
  };
}

export function formatCompactTimeV2(iso: string | null | undefined, nowMs = Date.now()): string {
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

export function summarizeSidebarIndicatorsV2(
  runs: readonly FactoryRunV2[],
): SidebarIndicatorSummary {
  let running = 0;
  let waiting = 0;
  let completed = 0;

  for (const run of runs) {
    if (run.phase === "done") {
      completed += 1;
    } else if (run.phase === "canceled") {
      continue;
    } else if (needsUserAttentionV2(run)) {
      waiting += 1;
    } else if (isActiveRunV2(run)) {
      running += 1;
    }
  }

  const items: SidebarIndicatorItem[] = [];
  if (running > 0) {
    items.push({ key: "running", label: "进行中", count: running, tone: "info" });
  }
  if (waiting > 0) {
    items.push({ key: "waiting", label: "等待确认", count: waiting, tone: "warning" });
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

export function patchFactoryV2Settings(
  values: FactoryV2Settings,
  patch: Partial<FactoryV2Settings>,
): FactoryV2Settings {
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
  level: FactoryV2RiskLevel;
  label: string;
  tone: FactoryV2Tone;
};

export type CompactPlanOption = {
  value: string;
  shortLabel: string;
  isRecommended: boolean;
};

export type CompactPlanQuestion = {
  id: string;
  shortPrompt: string;
  fullPrompt: string;
  options: CompactPlanOption[];
  recommended: string | null;
};

export type PlanDecisionBriefV2 = {
  headline: string;
  impactLabel: string | null;
  riskBadge: PlanRiskBadge;
  defaultAnswers: Record<string, string>;
  compactQuestions: CompactPlanQuestion[];
  hiddenDetailSummary: string;
};

export type AcceptanceProofBriefV2 = {
  headline: string;
  proofLine: string;
  proofTone: AcceptanceReadinessTone;
  verdictLabel: string;
  previewUrl: string | null;
  criticalBlockerCount: number;
  hiddenDetailSummary: string;
};

const RISK_TONES: Record<FactoryV2RiskLevel, FactoryV2Tone> = {
  low: "success",
  medium: "warning",
  high: "danger",
};

function normalizeInlineText(value: string): string {
  return value
    .replace(/\r?\n+/g, " ")
    .replace(/\s+/g, " ")
    .replace(/[`*_#]+/g, "")
    .trim();
}

function trimTrailingPunctuation(value: string): string {
  return value.replace(/[，,、：:；;—\-–\s]+$/, "").trim();
}

function clampCrispText(value: string, maxChars: number): string {
  const clean = normalizeInlineText(value);
  if (clean.length <= maxChars) return clean;
  if (maxChars <= 1) return clean.slice(0, maxChars);
  let cut = clean.slice(0, maxChars - 1).replace(/[\uD800-\uDBFF]$/, "");
  if (/[A-Za-z0-9]$/.test(cut) && /^[A-Za-z0-9]/.test(clean.slice(cut.length))) {
    const lastSpace = cut.lastIndexOf(" ");
    if (lastSpace >= Math.floor(maxChars * 0.5)) {
      cut = cut.slice(0, lastSpace);
    }
  }
  const trimmed = trimTrailingPunctuation(cut);
  return `${trimmed || cut.trimEnd()}…`;
}

function extractCrispHeadline(raw: string, maxChars = 48): string {
  let clean = normalizeInlineText(raw);
  const strippedPrefix = clean.replace(
    /^(?:方案概要|方案总结|方案说明|核心方案|任务目标|方案|总结|概要|目标|Summary|Goal|Plan)\s*[：:]\s*/i,
    "",
  );
  if (strippedPrefix.length >= 6) {
    clean = strippedPrefix;
  }
  const strippedLead = clean.replace(/^(?:本次任务将|本次改动将|本方案将|本轮将|计划将|我们将)\s*/, "");
  if (strippedLead.length >= 8) {
    clean = strippedLead;
  }
  if (clean.length <= maxChars) return clean;

  const firstSentence = clean.split(/[。！？!?;；]/)[0]?.trim() ?? "";
  if (firstSentence.length >= 8 && firstSentence.length <= maxChars) {
    return trimTrailingPunctuation(firstSentence);
  }
  const clauseSource = firstSentence.length >= 8 ? firstSentence : clean;
  const firstClause = clauseSource.split(/[，,]|(?:\s+[—–-]{1,2}\s+)|[（(]/)[0]?.trim() ?? "";
  if (firstClause.length >= 10 && firstClause.length <= maxChars) {
    return trimTrailingPunctuation(firstClause);
  }
  return clampCrispText(clauseSource, maxChars);
}

function extractShortPrompt(prompt: string, maxChars = 34): string {
  let clean = normalizeInlineText(prompt);
  const withoutPrefix = clean.replace(
    /^(?:请确认|请问|需要确认|请拍板|请选择|是否需要确认|关于)\s*[：:]?\s*/,
    "",
  );
  if (withoutPrefix.length >= 6) {
    clean = withoutPrefix;
  }
  if (clean.length <= maxChars) return clean;

  const withoutParens = clean.replace(/[（(][^）)]{2,}[）)]/g, "").replace(/\s+/g, " ").trim();
  if (withoutParens.length >= 6 && withoutParens.length <= maxChars) {
    return withoutParens;
  }
  const candidate = withoutParens.length >= 6 ? withoutParens : clean;
  const firstQuestion = candidate.match(/^[^？?]+[？?]/)?.[0]?.trim() ?? "";
  if (firstQuestion.length >= 6 && firstQuestion.length <= maxChars) {
    return firstQuestion;
  }
  return clampCrispText(candidate, maxChars);
}

function extractShortOptionLabel(option: string, maxChars = 16): string {
  let clean = normalizeInlineText(option);
  const withoutIndex = clean.replace(/^(?:(?:方案|选项)\s*[A-Za-z0-9]|[A-Za-z0-9])\s*[.、)）:：]\s*/, "");
  if (withoutIndex.length >= 2) {
    clean = withoutIndex;
  }
  const withoutParens = clean.replace(/[（(][^）)]*[）)]/g, "").replace(/\s+/g, " ").trim();
  if (withoutParens.length >= 2) {
    clean = withoutParens;
  }
  if (clean.length > maxChars) {
    const beforeColon = clean.split(/[：:]|(?:\s+[—–-]\s+)/)[0]?.trim() ?? "";
    if (beforeColon.length >= 2 && beforeColon.length <= maxChars) {
      return beforeColon;
    }
  }
  return clampCrispText(clean, maxChars);
}

function resolveQuestionRecommendation(
  question: FactoryV2Question,
  options: readonly string[],
): string | null {
  const explicit = question.recommended?.trim() ?? "";
  if (explicit.length > 0) {
    if (options.length === 0 || options.includes(explicit)) {
      return explicit;
    }
    const matched = options.find((item) => item.trim() === explicit);
    if (matched) return matched;
  }
  const hinted = options.find((item) => /推荐|默认|recommended|default/i.test(item));
  if (hinted) return hinted;
  return options[0] ?? null;
}

function inferPlanRiskLevel(plan: FactoryV2Plan): FactoryV2RiskLevel {
  if (plan.riskLevel) return plan.riskLevel;
  if (plan.affectedAreas.length >= 6 || plan.steps.length >= 6) return "high";
  if (plan.affectedAreas.length >= 3 || plan.steps.length >= 4 || plan.questions.length > 0) {
    return "medium";
  }
  return "low";
}

function buildPlanImpactLabel(plan: FactoryV2Plan): string | null {
  const explicit = plan.impact ? normalizeInlineText(plan.impact) : "";
  if (explicit.length > 0) {
    return clampCrispText(explicit, 30);
  }
  const areas = dedupeStrings(plan.affectedAreas);
  if (areas.length === 0) return null;
  if (areas.length === 1 && areas[0].length <= 24) {
    return areas[0];
  }
  return `影响 ${areas.length} 处模块`;
}

export function buildPlanDecisionBriefV2(plan: FactoryV2Plan): PlanDecisionBriefV2 {
  const level = inferPlanRiskLevel(plan);
  const riskBadge: PlanRiskBadge = {
    level,
    label: FACTORY_V2_RISK_LEVEL_LABELS[level],
    tone: RISK_TONES[level],
  };

  const defaultAnswers: Record<string, string> = {};
  const compactQuestions: CompactPlanQuestion[] = plan.questions.map((question) => {
    const options = dedupeStrings(question.options);
    const recommended = resolveQuestionRecommendation(question, options);
    if (recommended !== null) {
      defaultAnswers[question.id] = recommended;
    }
    return {
      id: question.id,
      shortPrompt: extractShortPrompt(question.prompt, 34),
      fullPrompt: question.prompt.trim(),
      options: options.map((value) => ({
        value,
        shortLabel: extractShortOptionLabel(value, 16),
        isRecommended: recommended !== null && value === recommended,
      })),
      recommended,
    };
  });

  const detailParts: string[] = [];
  if (plan.steps.length > 0) detailParts.push(`${plan.steps.length} 步实施`);
  if (plan.acceptance.length > 0) detailParts.push(`${plan.acceptance.length} 条验收`);
  if (plan.commands.length > 0) detailParts.push(`${plan.commands.length} 条命令`);
  if (plan.affectedAreas.length > 0) detailParts.push(`${plan.affectedAreas.length} 处影响`);

  return {
    headline: extractCrispHeadline(plan.summary, 48),
    impactLabel: buildPlanImpactLabel(plan),
    riskBadge,
    defaultAnswers,
    compactQuestions,
    hiddenDetailSummary: detailParts.join(" · "),
  };
}

export function buildAcceptanceProofBriefV2(run: FactoryRunV2): AcceptanceProofBriefV2 {
  const summary = buildAcceptanceSummary(run);
  const totalChecks = summary.verifiedChecks.length + summary.failedChecks.length;
  const rawHeadline =
    run.build?.summary?.trim() ||
    run.review?.summary?.trim() ||
    runTitleV2(run);

  const proofSegments: string[] = [];
  if (totalChecks > 0 && summary.failedChecks.length === 0) {
    proofSegments.push(`机器实跑 ${summary.verifiedChecks.length}/${totalChecks} 通过`);
  } else if (summary.failedChecks.length > 0) {
    proofSegments.push(`机器实跑 ${summary.failedChecks.length}/${totalChecks} 失败`);
  } else {
    proofSegments.push("暂无机器实跑验证");
  }

  if (summary.blockers.length > 0) {
    proofSegments.push(
      summary.reworkCapHit
        ? `已达返工上限，仍有 ${summary.blockers.length} 项阻塞`
        : `仍有 ${summary.blockers.length} 项阻塞`,
    );
  } else if (run.review?.verdict === "approved") {
    proofSegments.push("独立复核通过");
  } else if (run.review?.verdict === "rework") {
    proofSegments.push("独立复核要求返工");
  } else {
    proofSegments.push("待独立复核");
  }

  if (summary.unverified.length > 0 && summary.readinessTone !== "blocked") {
    proofSegments.push(`${summary.unverified.length} 项待确认`);
  }

  const verdictLabel =
    summary.readinessTone === "ready"
      ? "可交付"
      : summary.readinessTone === "blocked"
        ? "有阻塞需拍板"
        : "部分通过需留意";

  const detailParts: string[] = [
    summary.changedFilesCount > 0 ? `${summary.changedFilesCount} 个变更文件` : "变更文件",
    totalChecks > 0 ? `${totalChecks} 项检查明细` : "检查明细",
  ];
  if (summary.advisories.length > 0) {
    detailParts.push(`${summary.advisories.length} 条次要建议`);
  }
  if (summary.unverified.length > 0) {
    detailParts.push(`${summary.unverified.length} 项未验证`);
  }

  return {
    headline: extractCrispHeadline(rawHeadline, 48),
    proofLine: proofSegments.join(" · "),
    proofTone: summary.readinessTone,
    verdictLabel,
    previewUrl: summary.previewState.status === "ready" ? summary.previewState.url : null,
    criticalBlockerCount: summary.blockers.length,
    hiddenDetailSummary: detailParts.join(" · "),
  };
}
