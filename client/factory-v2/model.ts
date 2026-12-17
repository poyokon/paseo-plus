import {
  FACTORY_V2_PHASE_LABELS,
  FACTORY_V2_RISK_LEVEL_LABELS,
  FACTORY_V2_RUN_LABEL,
  FACTORY_V2_SLOTS,
  FACTORY_V2_SLOT_LABELS,
  FACTORY_V2_STATUS_LABELS,
  isFactoryV2ActiveStatus,
  isFactoryV2TerminalPhase,
  type FactoryLegacyRunSummary,
  type FactoryRunV2,
  type FactoryV2CheckRun,
  type FactoryV2DeliveryMode,
  type FactoryV2DiffFile,
  type FactoryV2ExecutionKind,
  type FactoryV2ExecutionSource,
  type FactoryV2Plan,
  type FactoryV2ProfileInfo,
  type FactoryV2Question,
  type FactoryV2RiskLevel,
  type FactoryV2Settings,
  type FactoryV2Slot,
} from "../../shared/factory-v2";

export const HUMAN_PHASE_LABELS: Record<"prepare" | "build" | "review", string> = {
  prepare: "定方向",
  build: "正在做",
  review: "来验收",
};

export const HUMAN_EXECUTION_KIND_LABELS: Record<FactoryV2ExecutionKind, string> = {
  "git-code": "代码改动",
  "ops-local": "运维与调研",
};

export const HUMAN_DELIVERY_LABELS: Record<FactoryV2DeliveryMode, string> = {
  "merge-local": "直接合进主分支",
  "push-pr": "发 PR 给团队看",
  "keep-branch": "先留着分支",
  "complete-report": "完成并归档报告",
};

export type RunStallInfoV2 = {
  stalled: boolean;
  elapsedMs: number;
  latestActivityLabel: string;
  hint: string | null;
};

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

export type InboxGroupKey = "exceptions" | "inProgress" | "completed" | "legacy";

export type InboxRunGroup = {
  key: "exceptions" | "inProgress" | "completed";
  title: string;
  tone: FactoryV2Tone;
  defaultCollapsed: boolean;
  runs: FactoryRunV2[];
};

export type InboxBucketsV2 = {
  query: string;
  exceptions: FactoryRunV2[];
  inProgress: FactoryRunV2[];
  completed: FactoryRunV2[];
  archived: FactoryRunV2[];
  legacy: FactoryLegacyRunSummary[];
  groups: [InboxRunGroup, InboxRunGroup, InboxRunGroup];
  legacyGroup: TriageLegacyGroup;
  counts: {
    total: number;
    exceptions: number;
    inProgress: number;
    completed: number;
    archived: number;
    legacy: number;
    matched: number;
  };
};

export type SelectionQueueSource =
  | Pick<TriageQueue, "needsYou" | "active" | "completed" | "legacy">
  | Pick<InboxBucketsV2, "exceptions" | "inProgress" | "completed" | "legacy">;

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
    return { label: "需要处理", tone: "danger" };
  }
  if (run.status === "interrupted") {
    return { label: "需要处理", tone: "warning" };
  }
  if (run.phase === "prepare" && run.status === "needs_input") {
    return { label: "等你拍板", tone: "warning" };
  }
  if (run.phase === "review" && run.status === "ready") {
    return { label: "可以验收", tone: "warning" };
  }
  if (run.phase === "build" && run.status === "running") {
    if (run.activeSlot === "reviewer") {
      return { label: "正在复核", tone: "info" };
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
  const humanPhase =
    run.phase === "prepare" || run.phase === "build" || run.phase === "review"
      ? HUMAN_PHASE_LABELS[run.phase]
      : "";
  const fields = [
    run.title,
    run.projectName,
    run.branch ?? "",
    run.requirement,
    run.workspaceName,
    run.id,
    humanPhase,
    HUMAN_EXECUTION_KIND_LABELS[run.executionKind],
    runStatusBadgeV2(run).label,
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

  const legacyGroup: TriageLegacyGroup = {
    key: "legacy",
    title: "历史记录 (v1 只读)",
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

export function primaryConversationAgentId(
  run: Pick<FactoryRunV2, "activeAgentId" | "leadAgentId" | "slotAgentIds"> | null | undefined,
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

function inboxExceptionPriority(
  run: FactoryRunV2,
  stalled: boolean,
): number {
  if (run.status === "failed" || (run.review?.blockers.length ?? 0) > 0) return 0;
  if (
    (run.phase === "prepare" && run.status === "needs_input") ||
    (run.phase === "review" && run.status === "ready")
  ) {
    return 1;
  }
  if (run.status === "interrupted" || stalled) return 2;
  return 3;
}

export function isArchivedRunV2(run: Pick<FactoryRunV2, "archivedAt">): boolean {
  return Boolean(run.archivedAt);
}

export function buildInboxBucketsV2(
  runs: readonly FactoryRunV2[],
  legacyRuns: readonly FactoryLegacyRunSummary[] = [],
  query = "",
  nowMs = Date.now(),
  stallThresholdMs = 180_000,
): InboxBucketsV2 {
  const normalizedQuery = query.trim();
  const words = tokenizeQuery(normalizedQuery);

  const exceptions: FactoryRunV2[] = [];
  const inProgress: FactoryRunV2[] = [];
  const completed: FactoryRunV2[] = [];
  const archived: FactoryRunV2[] = [];
  const stalledIds = new Set<string>();

  for (const run of runs) {
    if (!runMatchesWords(run, words)) continue;
    if (isArchivedRunV2(run)) {
      archived.push(run);
      continue;
    }
    if (isTerminalRunV2(run)) {
      completed.push(run);
      continue;
    }
    const stalled = detectRunStallV2(run, nowMs, stallThresholdMs).stalled;
    if (stalled) {
      stalledIds.add(run.id);
    }
    const hasBlockers = (run.review?.blockers.length ?? 0) > 0;
    if (needsUserAttentionV2(run) || hasBlockers || stalled) {
      exceptions.push(run);
    } else {
      inProgress.push(run);
    }
  }

  exceptions.sort(
    (left, right) =>
      inboxExceptionPriority(left, stalledIds.has(left.id)) -
        inboxExceptionPriority(right, stalledIds.has(right.id)) ||
      newestRunsFirstV2(left, right),
  );
  inProgress.sort(newestRunsFirstV2);
  completed.sort(newestRunsFirstV2);
  archived.sort(
    (left, right) =>
      parseTimestamp(right.archivedAt ?? right.updatedAt) -
        parseTimestamp(left.archivedAt ?? left.updatedAt) ||
      newestRunsFirstV2(left, right),
  );

  const legacy = legacyRuns
    .filter((item) => legacyMatchesWords(item, words))
    .sort(
      (left, right) =>
        parseTimestamp(right.updatedAt) - parseTimestamp(left.updatedAt) ||
        left.id.localeCompare(right.id),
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

  const legacyGroup: TriageLegacyGroup = {
    key: "legacy",
    title: "历史记录 (v1 只读)",
    tone: "muted",
    defaultCollapsed: true,
    runs: legacy,
  };

  return {
    query: normalizedQuery,
    exceptions,
    inProgress,
    completed,
    archived,
    legacy,
    groups,
    legacyGroup,
    counts: {
      total: runs.length,
      exceptions: exceptions.length,
      inProgress: inProgress.length,
      completed: completed.length,
      archived: archived.length,
      legacy: legacy.length,
      matched: exceptions.length + inProgress.length + completed.length,
    },
  };
}

export function resolveSelectedRunId(
  currentId: string | null | undefined,
  runs: readonly FactoryRunV2[],
  queue: SelectionQueueSource,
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

  const primary = "exceptions" in queue ? queue.exceptions : queue.needsYou;
  const secondary = "inProgress" in queue ? queue.inProgress : queue.active;

  return (
    primary[0]?.id ??
    secondary[0]?.id ??
    queue.completed[0]?.id ??
    null
  );
}

function buildReworkSuffix(run: Pick<FactoryRunV2, "reworkRound" | "maxRework">): string {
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

export function buildPhaseStepper(run: FactoryRunV2): [PhaseStepItem, PhaseStepItem, PhaseStepItem] {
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
        buildSubLabel = `正在做复核${reworkSuffix}`;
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

export function pickWorkspaceRunV2(
  runs: readonly FactoryRunV2[],
  workspaceId: string,
): FactoryRunV2 | null {
  return (
    runs
      .filter((run) => run.workspaceId === workspaceId && !isArchivedRunV2(run))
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
    return { label: "需要处理", tone: "danger", icon: "AlertTriangle" };
  }
  if (run.status === "interrupted") {
    return { label: "已暂停", tone: "warning", icon: "Pause" };
  }
  if (run.phase === "prepare" && run.status === "needs_input") {
    return { label: "等你拍板", tone: "warning", icon: "ShieldCheck" };
  }
  if (run.phase === "review" && run.status === "ready") {
    return { label: "可以验收", tone: "warning", icon: "ShieldCheck" };
  }
  if (run.phase === "build") {
    if (run.activeSlot === "reviewer") {
      return { label: "正在复核", tone: "info", icon: "GitPullRequest" };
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
    summaryText = "还没选齐写代码和把关的模型，将自动匹配可用模型";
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

export function summarizeSidebarIndicatorsV2(
  runs: readonly FactoryRunV2[],
): SidebarIndicatorSummary {
  let running = 0;
  let waiting = 0;
  let completed = 0;

  for (const run of runs) {
    if (isArchivedRunV2(run)) {
      continue;
    }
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

export type PlanDecisionBriefV2 = {
  summary: string;
  headline: string;
  executionKind: FactoryV2ExecutionKind | null;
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
    .trim();
}

function resolveExplicitRecommendation(
  question: FactoryV2Question,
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
    return explicit;
  }
  const areas = dedupeStrings(plan.affectedAreas);
  if (areas.length === 0) return null;
  if (areas.length === 1) {
    return areas[0];
  }
  return `影响 ${areas.length} 处模块`;
}

export function buildPlanDecisionBriefV2(
  plan: FactoryV2Plan,
  existingAnswers?: Readonly<Record<string, string>>,
): PlanDecisionBriefV2 {
  const level = inferPlanRiskLevel(plan);
  const riskBadge: PlanRiskBadge = {
    level,
    label: FACTORY_V2_RISK_LEVEL_LABELS[level],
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

export function latestProgressLabelV2(run: FactoryRunV2): string {
  if (run.status === "failed") return "遇到问题，需要你处理";
  if (run.status === "interrupted") return "已暂停，随时可以继续";
  if (run.phase === "prepare" && run.status === "needs_input") return "方案已整理好，等你拍板";
  if (run.phase === "review" && run.status === "ready") return "改动已完成，可以验收";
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
    if (run.activeSlot === "reviewer") return "正在做复核…";
    if (run.activeSlot === "builder") {
      return run.reworkRound > 0 ? "正在按复核意见修改…" : "正在写改动…";
    }
    return "正在跑验证…";
  }
  return "正在完成交付…";
}

export function detectRunStallV2(
  run: FactoryRunV2,
  nowMs = Date.now(),
  thresholdMs = 180_000,
): RunStallInfoV2 {
  const latestActivityLabel = latestProgressLabelV2(run);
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

  if (isTerminalRunV2(run) || run.status !== "running") {
    return {
      stalled: false,
      elapsedMs,
      latestActivityLabel,
      hint: null,
    };
  }

  const waitingPermission = latestEvent?.kind === "permission_waiting";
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
    ? "正在等待权限确认，点「查看会话」处理，或先暂停/重试这一步"
    : `这一步已等待 ${waitedMinutes} 分钟，可以点「查看会话」看看进展，或重试/暂停`;

  return {
    stalled: true,
    elapsedMs,
    latestActivityLabel,
    hint,
  };
}

export function buildAcceptanceProofBriefV2(run: FactoryRunV2): AcceptanceProofBriefV2 {
  const summary = buildAcceptanceSummary(run);
  const totalChecks = summary.verifiedChecks.length + summary.failedChecks.length;
  const rawHeadline =
    run.build?.summary?.trim() ||
    run.review?.summary?.trim() ||
    runTitleV2(run);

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

export type TeamPulseV2 = {
  dotTone: FactoryV2Tone;
  roleLabel: string;
  stateLabel: string;
  elapsedLabel: string;
};

export type ArtifactStatsV2 = {
  fileCount: number;
  insertions: number;
  deletions: number;
  files: FactoryV2DiffFile[];
  checksPassed: number;
  checksFailed: number;
  totalChecks: number;
  totalTestsPassed: number | null;
  totalTestsFailed: number;
  checkBadgeLabel: string;
  checkBadgeTone: FactoryV2Tone;
  previewUrl: string | null;
  questionCount: number;
  blockerCount: number;
  advisoryCount: number;
  teamPulse: TeamPulseV2;
  hasTextNotes: boolean;
};

export type KanbanColumnKeyV2 = "active" | "attention" | "done";

export type KanbanColumnV2 = {
  key: KanbanColumnKeyV2;
  title: string;
  tone: FactoryV2Tone;
  runs: FactoryRunV2[];
};

export type KanbanBoardV2 = {
  columns: [KanbanColumnV2, KanbanColumnV2, KanbanColumnV2];
  archived: FactoryRunV2[];
  legacy: FactoryLegacyRunSummary[];
  totalCount: number;
};

export function buildArtifactStatsV2(run: FactoryRunV2, nowMs = Date.now()): ArtifactStatsV2 {
  const acceptance = buildAcceptanceSummary(run);
  const files: FactoryV2DiffFile[] =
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
  let checkBadgeTone: FactoryV2Tone = "muted";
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
  const endMs = run.completedAt ? Date.parse(run.completedAt) : nowMs;
  const elapsedMs = Number.isFinite(startMs) && Number.isFinite(endMs) ? Math.max(0, endMs - startMs) : 0;
  const elapsedLabel = elapsedMs > 0 ? formatDurationMs(elapsedMs) : "";

  let dotTone: FactoryV2Tone = "muted";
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
    dotTone = blockerCount > 0 ? "danger" : checksPassed > 0 ? "success" : "warning";
    roleLabel = blockerCount > 0 ? `${blockerCount} 阻塞` : checksPassed > 0 ? "可验收" : "未检查";
  } else if (run.status === "running") {
    dotTone = "info";
    if (run.activeSlot === "planner") {
      roleLabel = "调研中";
    } else if (run.activeSlot === "reviewer") {
      roleLabel = "复核中";
    } else {
      roleLabel = run.reworkRound > 0 ? `修复 #${run.reworkRound}` : "编码中";
    }
    stateLabel = fileCount > 0 ? `${fileCount} 文件` : "";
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

export function buildKanbanColumnsV2(
  runs: readonly FactoryRunV2[],
  legacyRuns: readonly FactoryLegacyRunSummary[] = [],
  query = "",
  nowMs = Date.now(),
): KanbanBoardV2 {
  const inbox = buildInboxBucketsV2(runs, legacyRuns, query, nowMs);
  return {
    columns: [
      { key: "active", title: "进行中", tone: "info", runs: inbox.inProgress },
      { key: "attention", title: "待处理 / 验收", tone: "warning", runs: inbox.exceptions },
      { key: "done", title: "已完成", tone: "success", runs: inbox.completed },
    ],
    archived: inbox.archived,
    legacy: inbox.legacy,
    totalCount: inbox.counts.matched,
  };
}

export type RunProgressStageKeyV2 = "plan" | "build" | "review" | "deliver";
export type RunProgressStageStatusV2 = "done" | "active" | "waiting" | "error" | "pending" | "canceled";

export type RunProgressStageV2 = {
  key: RunProgressStageKeyV2;
  index: 1 | 2 | 3 | 4;
  label: string;
  status: RunProgressStageStatusV2;
  tone: FactoryV2Tone;
  detailLabel: string;
  slot: FactoryV2Slot | null;
  agentId: string | null;
};

export type RunProgressV2 = {
  percent: number;
  completedStages: number;
  totalStages: 4;
  label: string;
  tone: FactoryV2Tone;
  stages: [RunProgressStageV2, RunProgressStageV2, RunProgressStageV2, RunProgressStageV2];
};

function stageToneForStatus(status: RunProgressStageStatusV2): FactoryV2Tone {
  if (status === "done") return "success";
  if (status === "active") return "info";
  if (status === "waiting") return "warning";
  if (status === "error") return "danger";
  return "muted";
}

export function buildRunProgressV2(run: FactoryRunV2): RunProgressV2 {
  const planAgentId = run.slotAgentIds?.planner ?? (run.activeSlot === "planner" ? run.activeAgentId : null);
  const buildAgentId = run.slotAgentIds?.builder ?? (run.activeSlot === "builder" ? run.activeAgentId : null);
  const reviewAgentId = run.slotAgentIds?.reviewer ?? (run.activeSlot === "reviewer" ? run.activeAgentId : null);

  let planStatus: RunProgressStageStatusV2 = "pending";
  let planDetail = "待开始";
  let buildStatus: RunProgressStageStatusV2 = "pending";
  let buildDetail = "待开始";
  let reviewStatus: RunProgressStageStatusV2 = "pending";
  let reviewDetail = "待开始";
  let deliverStatus: RunProgressStageStatusV2 = "pending";
  let deliverDetail = "待验收";

  const hasPlan = Boolean(run.plan);
  const hasBuild = Boolean(run.build);
  const hasReview = Boolean(run.review);
  const hasBlockers = (run.review?.blockers.length ?? 0) > 0;
  const reworkSuffix = run.reworkRound > 0 ? ` · 返工 ${run.reworkRound}/${run.maxRework}` : "";

  if (run.phase === "done") {
    planStatus = "done";
    planDetail = "已完成";
    buildStatus = "done";
    buildDetail = run.reworkRound > 0 ? `已完成${reworkSuffix}` : "已完成";
    reviewStatus = "done";
    reviewDetail = hasReview ? "已通过" : "已跳过";
    deliverStatus = "done";
    deliverDetail = run.delivery?.merged ? "已自动合并" : "已交付";
  } else if (run.phase === "canceled") {
    planStatus = hasPlan ? "done" : "canceled";
    planDetail = hasPlan ? "已完成" : "已放弃";
    buildStatus = hasBuild ? "done" : hasPlan ? "canceled" : "pending";
    buildDetail = hasBuild ? "已完成" : hasPlan ? "已放弃" : "未开始";
    reviewStatus = hasReview ? "done" : "pending";
    reviewDetail = hasReview ? "已复核" : "未开始";
    deliverStatus = "canceled";
    deliverDetail = "已丢弃";
  } else if (run.phase === "prepare") {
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
  } else if (run.phase === "build") {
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
        reviewDetail = "复核中";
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
  } else if (run.phase === "review") {
    planStatus = "done";
    planDetail = "已完成";
    buildStatus = "done";
    buildDetail = run.reworkRound > 0 ? `已完成${reworkSuffix}` : "已完成";
    if (hasBlockers) {
      reviewStatus = "error";
      reviewDetail = `${run.review?.blockers.length ?? 0} 项阻塞`;
    } else {
      reviewStatus = "done";
      reviewDetail = "已通过";
    }
    if (run.status === "failed") {
      deliverStatus = "error";
      deliverDetail = "交付失败";
    } else if (run.status === "running") {
      deliverStatus = "active";
      deliverDetail = "自动交付中";
    } else {
      deliverStatus = "waiting";
      deliverDetail = hasBlockers ? "需处理阻塞" : "待验收";
    }
  }

  const stages: [RunProgressStageV2, RunProgressStageV2, RunProgressStageV2, RunProgressStageV2] = [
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

  let percent = 0;
  if (run.phase === "done") {
    percent = 100;
  } else if (run.phase === "canceled") {
    percent = Math.min(85, completedStages * 25);
  } else if (run.phase === "prepare") {
    percent = run.status === "needs_input" ? 25 : 12;
  } else if (run.phase === "build") {
    if (run.activeSlot === "reviewer") {
      percent = 75;
    } else {
      percent = run.reworkRound > 0 ? 58 : 48;
    }
  } else if (run.phase === "review") {
    percent = run.status === "running" ? 95 : 88;
  }

  let tone: FactoryV2Tone = "info";
  let statusSummary = "执行中";
  if (run.phase === "done") {
    tone = "success";
    statusSummary = run.delivery?.merged ? "已自动合并" : "已完成";
  } else if (run.phase === "canceled") {
    tone = "muted";
    statusSummary = "已丢弃";
  } else if (run.status === "failed") {
    tone = "danger";
    statusSummary = "执行出错";
  } else if (run.status === "interrupted") {
    tone = "warning";
    statusSummary = "已暂停";
  } else if (run.phase === "prepare" && run.status === "needs_input") {
    tone = "warning";
    statusSummary = planDetail;
  } else if (run.phase === "review" && run.status === "ready") {
    tone = hasBlockers ? "danger" : "success";
    statusSummary = hasBlockers ? `${run.review?.blockers.length ?? 0} 项阻塞` : "待验收";
  } else if (run.activeSlot === "planner") {
    tone = "info";
    statusSummary = "规划调研中";
  } else if (run.activeSlot === "reviewer") {
    tone = "info";
    statusSummary = "独立复核中";
  } else {
    tone = "info";
    statusSummary = run.reworkRound > 0 ? `返工中 (${run.reworkRound}/${run.maxRework})` : "编码中";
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

export type LiveAgentHintV2 = {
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

export type RunSessionItemV2 = {
  agentId: string;
  slot: FactoryV2Slot | null;
  roleLabel: string;
  title: string;
  status: "running" | "waiting" | "done" | "error" | "idle";
  statusLabel: string;
  tone: FactoryV2Tone;
  isActive: boolean;
  modelLabel: string | null;
  summary: string | null;
  updatedAt: string | null;
  eventCount: number;
};

function latestSlotEvent(run: FactoryRunV2, slot: FactoryV2Slot): { detail: string; at: string } | null {
  for (let index = run.events.length - 1; index >= 0; index -= 1) {
    const ev = run.events[index];
    if (ev && ev.slot === slot) {
      return { detail: ev.detail, at: ev.at };
    }
  }
  return null;
}

function resolveProfileModelLabel(
  slot: FactoryV2Slot | null,
  profiles: readonly FactoryV2ProfileInfo[],
  slotBindings: Partial<Record<FactoryV2Slot, string | null>>,
): string | null {
  if (!slot) return null;
  const profileId = slotBindings[slot];
  if (!profileId) return null;
  const profile = profiles.find((item) => item.id === profileId);
  if (!profile) return null;
  return profile.model || profile.name || null;
}

export function buildRunSessionsV2(
  run: FactoryRunV2,
  profiles: readonly FactoryV2ProfileInfo[] = [],
  slotBindings: Partial<Record<FactoryV2Slot, string | null>> = {},
  liveAgents: readonly LiveAgentHintV2[] = [],
): RunSessionItemV2[] {
  const liveById = new Map<string, LiveAgentHintV2>();
  for (const agent of liveAgents) {
    if (agent?.id) liveById.set(agent.id, agent);
  }

  const seen = new Set<string>();
  const orderedEntries: Array<{ agentId: string; slot: FactoryV2Slot | null; fallbackRole: string }> = [];

  for (const slot of FACTORY_V2_SLOTS) {
    const slotId =
      run.slotAgentIds?.[slot]?.trim() ||
      (run.activeSlot === slot ? run.activeAgentId?.trim() : "") ||
      "";
    if (slotId && !seen.has(slotId)) {
      seen.add(slotId);
      orderedEntries.push({
        agentId: slotId,
        slot,
        fallbackRole: FACTORY_V2_SLOT_LABELS[slot],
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
      fallbackRole: run.activeSlot ? FACTORY_V2_SLOT_LABELS[run.activeSlot] : "活跃会话",
    });
  }

  for (const agent of liveAgents) {
    if (!agent?.id || seen.has(agent.id)) continue;
    const matchesRunLabel = agent.labels?.[FACTORY_V2_RUN_LABEL] === run.id;
    const matchesIsolatedWorkspace = Boolean(run.worktreeIsolated && agent.workspaceId === run.workspaceId);
    if (!matchesRunLabel && !matchesIsolatedWorkspace) continue;
    seen.add(agent.id);
    orderedEntries.push({
      agentId: agent.id,
      slot: null,
      fallbackRole: "关联会话",
    });
  }

  return orderedEntries.map(({ agentId, slot, fallbackRole }) => {
    const live = liveById.get(agentId) ?? null;
    const isRunActive = run.activeAgentId === agentId && run.status === "running";
    const liveRunning = live?.status === "running" || live?.status === "initializing";
    const liveError = live?.status === "error" || live?.attentionReason === "error";
    const liveNeedsPermission = Boolean(live?.requiresAttention && live?.attentionReason === "permission");

    let status: RunSessionItemV2["status"] = "idle";
    let statusLabel = "已结束";
    let tone: FactoryV2Tone = "muted";

    if (liveNeedsPermission) {
      status = "waiting";
      statusLabel = "待审批";
      tone = "warning";
    } else if (isRunActive || liveRunning) {
      status = "running";
      statusLabel = "运行中";
      tone = "info";
    } else if (liveError || (run.status === "failed" && run.activeAgentId === agentId)) {
      status = "error";
      statusLabel = "出错";
      tone = "danger";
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
    if (slot === "planner") {
      summary = run.plan?.summary?.trim() || slotEvent?.detail || null;
    } else if (slot === "builder") {
      summary = run.build?.summary?.trim() || slotEvent?.detail || null;
    } else if (slot === "reviewer") {
      summary = run.review?.summary?.trim() || slotEvent?.detail || null;
    } else {
      summary = live?.title?.trim() || null;
    }

    const modelLabel =
      live?.model?.trim() ||
      resolveProfileModelLabel(slot, profiles, slotBindings) ||
      live?.provider?.trim() ||
      null;

    const updatedAt =
      live?.lastActivityAt ||
      live?.updatedAt ||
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
    };
  });
}

export function applyLiveAgentToSessionV2(
  session: RunSessionItemV2,
  live: LiveAgentHintV2 | null | undefined,
): RunSessionItemV2 {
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

export function resolveWorkbenchSelectionV2(
  selectedId: string | null,
  runs: readonly FactoryRunV2[],
  queue: SelectionQueueSource,
): { kind: "run"; runId: string } | { kind: "session"; runId: string; agentId: string } | { kind: "legacy"; legacyId: string } | null {
  const parsedSession = parseSessionSelectionId(selectedId);
  if (parsedSession) {
    const matchingRun = runs.find((run) => run.id === parsedSession.runId);
    if (matchingRun) {
      return { kind: "session", runId: matchingRun.id, agentId: parsedSession.agentId };
    }
  }
  const resolved = resolveSelectedRunId(selectedId, runs, queue);
  if (!resolved) return null;
  const legacy = parseLegacySelectionId(resolved);
  if (legacy) return { kind: "legacy", legacyId: legacy };
  return { kind: "run", runId: resolved };
}
