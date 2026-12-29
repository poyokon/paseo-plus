import type {
  ScheduleAccess,
  ScheduleFeedPayload,
  ScheduleRun,
  ScheduleTriggerType,
} from "../../shared/schedules";
import {
  CATEGORY_LABELS,
  DEMO_SCHEDULE_OVERLAY,
  applyWriteGuardrails,
  buildScheduleViewModel,
  classifyRunKind,
  createScheduleDraftFields,
  fmtSmartTime,
  getDemoScheduleSnapshot,
  lookupLabel,
  type ScheduleDotTone,
  type ScheduleDraftFields,
  type ScheduleDraftValidationResult,
  type ScheduleEventTone,
  type ScheduleIncident,
  type ScheduleIncidentStatus,
  type ScheduleSlotEntry,
  type ScheduleSlotKind,
  type ScheduleTaskViewModel,
  type ScheduleTemplateKey,
  type ScheduleViewModel,
} from "../../shared/schedules-model";
import type { createUiTokens } from "../ui/tokens";

export type ScheduleSourceMode = "live" | "demo";
export type ScheduleNavGroup = "all" | "attention" | "incidents" | "healthy" | `source:${string}`;
export type ScheduleCenterMode = "list" | "timeline";
export type ScheduleIncidentScope = "全部" | "待核对" | "观察中" | "已恢复";

export interface ScheduleSelectionTuple {
  taskId: string;
  slotKey: string | null;
  attempt: number | null;
}

export interface ScheduleUiState {
  sourceMode: ScheduleSourceMode;
  navGroup: ScheduleNavGroup;
  centerMode: ScheduleCenterMode;
  search: string;
  incScope: ScheduleIncidentScope;
  selection: ScheduleSelectionTuple | null;
  selectedIncidentId: string | null;
  fromIncidentId: string | null;
  histOpen: boolean;
  policyOpen: boolean;
  histPage: number;
  histOnlyFail: boolean;
}

export interface ScheduleDraftUiState {
  template: ScheduleTemplateKey;
  fields: ScheduleDraftFields;
  stepsOpen: boolean;
  advOpen: boolean;
  previewOpen: boolean;
  previewTab: "json" | "runbook";
}

export interface ResolvedScheduleSelection {
  effectiveNavGroup: ScheduleNavGroup;
  visibleTasks: ScheduleTaskViewModel[];
  visibleIncidents: ScheduleIncident[];
  selectedTask: ScheduleTaskViewModel | null;
  selectedSlot: ScheduleSlotEntry | null;
  selectedRun: ScheduleRun | null;
  selectedIncident: ScheduleIncident | null;
}

export interface ScheduleHistoryEntry {
  key: string;
  slotKey: string;
  at: string;
  attempt: number | null;
  kind: ScheduleSlotKind;
  run: ScheduleRun | null;
  multi: boolean;
}

export interface TimelineCellGroup {
  representative: ScheduleSlotEntry;
  slots: ScheduleSlotEntry[];
}

const MAX_RETIRED_INSTANCES = 32;

export interface FeedSeqCursor {
  instanceId: string | undefined;
  seq: number;
  retiredInstanceIds: readonly string[];
}

export type ScheduleUiTokens = ReturnType<typeof createUiTokens>;

export function createFeedSeqCursor(): FeedSeqCursor {
  return { instanceId: undefined, seq: -1, retiredInstanceIds: [] };
}

export function shouldAcceptFeedPayload(
  cursor: FeedSeqCursor,
  next: Pick<ScheduleFeedPayload, "seq" | "instanceId">,
): boolean {
  if (next.instanceId && cursor.retiredInstanceIds.includes(next.instanceId)) {
    return false;
  }
  if (cursor.seq < 0) return true;
  if (next.instanceId !== cursor.instanceId) return true;
  return next.seq >= cursor.seq;
}

export function advanceFeedCursor(
  cursor: FeedSeqCursor,
  next: Pick<ScheduleFeedPayload, "seq" | "instanceId">,
): FeedSeqCursor {
  let retired = cursor.retiredInstanceIds;
  if (cursor.instanceId && next.instanceId !== cursor.instanceId) {
    const filtered = retired.filter((id) => id !== cursor.instanceId);
    retired = [...filtered, cursor.instanceId].slice(-MAX_RETIRED_INSTANCES);
  }
  return {
    instanceId: next.instanceId,
    seq: next.seq,
    retiredInstanceIds: retired,
  };
}

export function createInitialScheduleUiState(
  sourceMode: ScheduleSourceMode = "live",
): ScheduleUiState {
  return {
    sourceMode,
    navGroup: "all",
    centerMode: "list",
    search: "",
    incScope: "全部",
    selection: null,
    selectedIncidentId: null,
    fromIncidentId: null,
    histOpen: false,
    policyOpen: false,
    histPage: 0,
    histOnlyFail: false,
  };
}

export function buildActiveScheduleViewModel(
  feed: ScheduleFeedPayload | undefined,
  sourceMode: ScheduleSourceMode,
  fallbackNowIso = "1970-01-01T00:00:00Z",
): ScheduleViewModel {
  if (sourceMode === "demo") {
    const demoSnapshot = getDemoScheduleSnapshot();
    return buildScheduleViewModel(demoSnapshot, {
      datasetKind: "demo",
      overlay: DEMO_SCHEDULE_OVERLAY,
      lastTrustedAsOf: demoSnapshot.as_of,
      sourceDirLabel: "演示场景",
    });
  }
  if (!feed) {
    return buildScheduleViewModel(
      { as_of: fallbackNowIso, tasks: [] },
      {
        datasetKind: "live",
        lastTrustedAsOf: null,
        sourceDirLabel: "~/.paseo/schedules",
      },
    );
  }
  return buildScheduleViewModel(
    { as_of: feed.asOf, tasks: feed.tasks },
    {
      datasetKind: feed.datasetKind,
      planFirstObserved: feed.planFirstObserved ?? null,
      manualAnnotationKeys: feed.manualAnnotationKeys ?? null,
      lastTrustedAsOf: feed.lastTrustedAsOf,
      sourceDirLabel: feed.sourceDirLabel,
      error: feed.error,
      skippedFiles: feed.skippedFiles,
    },
  );
}

export function filterScheduleTasks(
  vm: ScheduleViewModel,
  navGroup: ScheduleNavGroup,
  search: string,
): ScheduleTaskViewModel[] {
  const q = search.trim().toLowerCase();
  return vm.tasks.filter((task) => {
    if (navGroup === "attention" && !task.needsAttention) return false;
    if (navGroup === "healthy" && !task.isHealthy) return false;
    if (navGroup.startsWith("source:") && task.raw.source !== navGroup.slice(7)) return false;
    if (q) {
      const hay = [
        task.raw.title,
        task.raw.id,
        task.raw.owner ?? "",
        task.sourceLabel,
        task.cadenceLabel,
        task.shortDiag,
        ...task.issues,
        ...task.taskIncidents.map((inc) => `${inc.code ?? ""} ${inc.reason}`),
      ]
        .join(" ")
        .toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });
}

export function filterScheduleIncidents(
  vm: ScheduleViewModel,
  incScope: ScheduleIncidentScope,
  search: string,
): ScheduleIncident[] {
  const q = search.trim().toLowerCase();
  return vm.incidents.filter((inc) => {
    if (incScope !== "全部" && inc.status !== incScope) return false;
    if (q) {
      const hay = [
        inc.taskTitle,
        inc.reason,
        inc.code ?? "",
        inc.status,
        lookupLabel(CATEGORY_LABELS, inc.category),
      ]
        .join(" ")
        .toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });
}

export function resolveScheduleSelection(
  vm: ScheduleViewModel,
  ui: ScheduleUiState,
): ResolvedScheduleSelection {
  const availableSources = new Set(vm.tasks.map((t) => t.raw.source));
  const effectiveNavGroup: ScheduleNavGroup =
    ui.navGroup.startsWith("source:") && !availableSources.has(ui.navGroup.slice(7))
      ? "all"
      : ui.navGroup;

  const visibleTasks = filterScheduleTasks(vm, effectiveNavGroup, ui.search);
  const visibleIncidents = filterScheduleIncidents(vm, ui.incScope, ui.search);

  let selectedTask: ScheduleTaskViewModel | null = null;
  if (visibleTasks.length > 0) {
    selectedTask =
      (ui.selection ? visibleTasks.find((t) => t.id === ui.selection!.taskId) : undefined) ??
      visibleTasks[0] ??
      null;
  }

  const sameTask = Boolean(selectedTask && ui.selection && selectedTask.id === ui.selection.taskId);

  let selectedSlot: ScheduleSlotEntry | null = null;
  if (selectedTask) {
    const byKey =
      sameTask && ui.selection?.slotKey
        ? selectedTask.slots.find((s) => s.slotKey === ui.selection!.slotKey)
        : undefined;
    const byDefault = selectedTask.defaultSlotKey
      ? selectedTask.slots.find((s) => s.slotKey === selectedTask.defaultSlotKey)
      : undefined;
    selectedSlot = byKey ?? byDefault ?? selectedTask.latestSlot ?? null;
  }

  const sameSlot = Boolean(
    sameTask &&
      selectedSlot &&
      ui.selection?.slotKey &&
      selectedSlot.slotKey === ui.selection.slotKey,
  );

  let selectedRun: ScheduleRun | null = null;
  if (selectedSlot) {
    if (selectedSlot.attempts.length > 0) {
      selectedRun =
        (sameSlot && ui.selection?.attempt !== null && ui.selection?.attempt !== undefined
          ? selectedSlot.attempts.find((a) => a.attempt === ui.selection!.attempt)
          : undefined) ??
        selectedSlot.attempts[selectedSlot.attempts.length - 1] ??
        null;
    } else {
      selectedRun = selectedSlot.run;
    }
  }

  let selectedIncident: ScheduleIncident | null = null;
  if (visibleIncidents.length > 0) {
    selectedIncident =
      (ui.selectedIncidentId
        ? visibleIncidents.find((i) => i.id === ui.selectedIncidentId)
        : undefined) ??
      visibleIncidents.find((i) => i.status === "待核对") ??
      visibleIncidents[0] ??
      null;
  }

  return {
    effectiveNavGroup,
    visibleTasks,
    visibleIncidents,
    selectedTask,
    selectedSlot,
    selectedRun,
    selectedIncident,
  };
}

export function switchSourceMode(
  ui: ScheduleUiState,
  sourceMode: ScheduleSourceMode,
): ScheduleUiState {
  if (ui.sourceMode === sourceMode) return ui;
  return {
    ...createInitialScheduleUiState(sourceMode),
    centerMode: ui.centerMode,
  };
}

export function selectTaskRow(
  ui: ScheduleUiState,
  task: ScheduleTaskViewModel,
): ScheduleUiState {
  const changing = ui.selection?.taskId !== task.id;
  return {
    ...ui,
    selection: changing
      ? { taskId: task.id, slotKey: task.defaultSlotKey, attempt: null }
      : ui.selection,
    histPage: changing ? 0 : ui.histPage,
    histOnlyFail: changing ? false : ui.histOnlyFail,
  };
}

export function selectTaskSlot(
  ui: ScheduleUiState,
  taskId: string,
  slotKey: string | null,
  attempt: number | null = null,
): ScheduleUiState {
  const changing = ui.selection?.taskId !== taskId;
  return {
    ...ui,
    selection: { taskId, slotKey, attempt },
    histPage: changing ? 0 : ui.histPage,
    histOnlyFail: changing ? false : ui.histOnlyFail,
  };
}

export function selectIncidentRow(
  ui: ScheduleUiState,
  incidentId: string,
): ScheduleUiState {
  return {
    ...ui,
    selectedIncidentId: incidentId,
  };
}

export function locateFromIncident(
  ui: ScheduleUiState,
  incidentId: string,
  taskId: string,
  slotKey: string | null,
  attempt: number | null = null,
): ScheduleUiState {
  return {
    ...ui,
    search: "",
    navGroup: "all",
    selection: { taskId, slotKey, attempt },
    fromIncidentId: incidentId,
    histPage: 0,
    histOnlyFail: false,
  };
}

export function returnToIncidents(ui: ScheduleUiState): ScheduleUiState {
  return {
    ...ui,
    navGroup: "incidents",
    selectedIncidentId: ui.fromIncidentId ?? ui.selectedIncidentId,
    fromIncidentId: null,
  };
}

export function resetScheduleFilters(ui: ScheduleUiState): ScheduleUiState {
  return {
    ...ui,
    search: "",
    incScope: "全部",
    navGroup: ui.navGroup === "incidents" ? "incidents" : "all",
  };
}

export function changeHistoryPage(
  ui: ScheduleUiState,
  delta: -1 | 1,
  totalPages: number,
): ScheduleUiState {
  const maxPage = Math.max(0, totalPages - 1);
  const clampedCurrent = Math.max(0, Math.min(maxPage, ui.histPage));
  const nextPage = Math.max(0, Math.min(maxPage, clampedCurrent + delta));
  return { ...ui, histPage: nextPage };
}

export function hasActiveScheduleFilter(
  ui: ScheduleUiState,
  effectiveNavGroup: ScheduleNavGroup,
): boolean {
  return Boolean(
    ui.search.trim().length > 0 ||
      ui.incScope !== "全部" ||
      (effectiveNavGroup !== "all" && effectiveNavGroup !== "incidents"),
  );
}

export function slotSeverityRank(kind: ScheduleSlotKind): number {
  const ranks: Readonly<Record<ScheduleSlotKind, number>> = {
    miss: 100,
    fail: 95,
    timeout: 94,
    warn: 85,
    lost: 75,
    waiting: 65,
    retrying: 64,
    running: 60,
    queued: 59,
    skipped: 50,
    canceled: 49,
    unknown: 45,
    succeeded_unknown: 40,
    succeeded_na: 32,
    ok: 30,
    none: 10,
    later: 5,
  };
  return ranks[kind] ?? 0;
}

export function groupSlotsByTimestamp(
  slots: readonly ScheduleSlotEntry[],
): Map<string, TimelineCellGroup> {
  const buckets = new Map<string, ScheduleSlotEntry[]>();
  for (const slot of slots) {
    const existing = buckets.get(slot.at);
    if (existing) existing.push(slot);
    else buckets.set(slot.at, [slot]);
  }
  const grouped = new Map<string, TimelineCellGroup>();
  for (const [at, list] of buckets.entries()) {
    const sorted = [...list].sort(
      (a, b) => slotSeverityRank(b.kind) - slotSeverityRank(a.kind),
    );
    grouped.set(at, { representative: sorted[0]!, slots: list });
  }
  return grouped;
}

export function shortSlotKindLabel(kind: ScheduleSlotKind): string {
  const labels: Readonly<Record<ScheduleSlotKind, string>> = {
    ok: "达标",
    succeeded_na: "成功·不适用",
    succeeded_unknown: "成功·未知",
    warn: "业务异常",
    fail: "失败",
    timeout: "超时",
    miss: "漏跑",
    lost: "缺采",
    running: "运行中",
    queued: "排队中",
    waiting: "等待处理",
    retrying: "重试中",
    skipped: "已跳过",
    canceled: "已取消",
    none: "不调度",
    later: "未来",
    unknown: "状态未知",
  };
  return labels[kind] ?? "状态未知";
}

export function formatTaskNextLabel(
  task: ScheduleTaskViewModel,
  asOf: string,
): { label: string; isWarn: boolean } {
  if (task.isOverdue) return { label: "已过时", isWarn: true };
  if (task.raw.plan === "paused") return { label: "已暂停", isWarn: false };
  if (task.raw.plan === "ended") return { label: "已结束", isWarn: false };
  if (task.raw.plan === "disabled") return { label: "已停用", isWarn: false };
  if (task.raw.trigger.type === "event" || task.raw.trigger.type === "manual") {
    return { label: "按需", isWarn: false };
  }
  if (task.raw.next_at) {
    return { label: fmtSmartTime(task.raw.next_at, asOf), isWarn: false };
  }
  return { label: "—", isWarn: false };
}

export function buildHistoryEntries(task: ScheduleTaskViewModel): ScheduleHistoryEntry[] {
  const entries: ScheduleHistoryEntry[] = [];
  for (const slot of [...task.meaningfulSlots].reverse()) {
    if (slot.attempts.length > 0) {
      for (const attemptRun of [...slot.attempts].reverse()) {
        entries.push({
          key: `${slot.slotKey}#${attemptRun.attempt}`,
          slotKey: slot.slotKey,
          at: attemptRun.scheduled_at,
          attempt: attemptRun.attempt,
          kind: classifyRunKind(attemptRun),
          run: attemptRun,
          multi: slot.attempts.length > 1,
        });
      }
    } else {
      entries.push({
        key: slot.slotKey,
        slotKey: slot.slotKey,
        at: slot.at,
        attempt: null,
        kind: slot.kind,
        run: null,
        multi: false,
      });
    }
  }
  return entries;
}

export function createDraftUiState(
  template: ScheduleTemplateKey = "monitor",
  previewOpen = false,
): ScheduleDraftUiState {
  return {
    template,
    fields: createScheduleDraftFields(template),
    stepsOpen: false,
    advOpen: false,
    previewOpen,
    previewTab: "json",
  };
}

export function updateDraftTriggerType(
  draft: ScheduleDraftUiState,
  triggerType: ScheduleTriggerType,
): ScheduleDraftUiState {
  let dedupeBy = draft.fields.dedupe_by;
  if (draft.fields.access !== "write") {
    if (triggerType === "event") dedupeBy = "event_id";
    else if (triggerType === "manual") dedupeBy = "run_id";
    else if (dedupeBy === "event_id" || dedupeBy === "run_id") dedupeBy = "slot";
  }
  return {
    ...draft,
    fields: {
      ...draft.fields,
      triggerType,
      dedupe_by: dedupeBy,
    },
  };
}

export function updateDraftAccess(
  draft: ScheduleDraftUiState,
  access: ScheduleAccess,
): ScheduleDraftUiState {
  if (access === "write") {
    return {
      ...draft,
      fields: applyWriteGuardrails({ ...draft.fields, access: "write" }),
    };
  }
  return {
    ...draft,
    fields: {
      ...draft.fields,
      access,
    },
  };
}

export function restoreDraftWriteGuardrails(draft: ScheduleDraftUiState): ScheduleDraftUiState {
  return {
    ...draft,
    fields: applyWriteGuardrails(draft.fields),
  };
}

export function addDraftStep(draft: ScheduleDraftUiState): ScheduleDraftUiState {
  const used = new Set(draft.fields.steps.map((s) => s.id.trim()));
  let index = draft.fields.steps.length + 1;
  while (used.has(`step_${index}`)) index += 1;
  return {
    ...draft,
    stepsOpen: true,
    fields: {
      ...draft.fields,
      steps: [...draft.fields.steps, { id: `step_${index}`, title: `步骤 ${index}` }],
    },
  };
}

export function moveDraftStep(
  draft: ScheduleDraftUiState,
  index: number,
  delta: -1 | 1,
): ScheduleDraftUiState {
  const target = index + delta;
  if (target < 0 || target >= draft.fields.steps.length) return draft;
  const next = [...draft.fields.steps];
  const current = next[index]!;
  next[index] = next[target]!;
  next[target] = current;
  return {
    ...draft,
    fields: { ...draft.fields, steps: next },
  };
}

export function removeDraftStep(
  draft: ScheduleDraftUiState,
  index: number,
): ScheduleDraftUiState {
  if (index < 0 || index >= draft.fields.steps.length) return draft;
  return {
    ...draft,
    fields: {
      ...draft.fields,
      steps: draft.fields.steps.filter((_, i) => i !== index),
    },
  };
}

export function formatNextTriggersSummary(
  validation: ScheduleDraftValidationResult,
): { text: string; isError: boolean } {
  if (!validation.schemaOk) {
    const firstMsg = validation.errors[0]?.msg ?? "草稿存在校验问题";
    return { text: `存在 ${validation.errors.length} 项校验冲突（${firstMsg}）`, isError: true };
  }
  const proj = validation.nextTriggers;
  if (proj.kind === "past_once") {
    return {
      text: `该单次时刻（${proj.item.full}）已早于当前时间（历史时刻）· 格式有效`,
      isError: false,
    };
  }
  if (proj.kind === "list" && proj.items.length > 0) {
    const first = proj.items[0]!;
    const useSec = proj.hasSeconds;
    const firstStr = useSec ? first.fullSec : first.full;
    const rest = proj.items
      .slice(1)
      .map((it) =>
        it.dateKey === first.dateKey ? (useSec ? it.hms : it.hm) : useSec ? it.mdhms : it.mdhm,
      )
      .join("、");
    const anchorHint =
      validation.draftTask.trigger.type === "interval"
        ? "（基于当前时刻按整周期估算，实际锚点由调度器决定）"
        : "";
    return {
      text: `预计触发：${firstStr}${rest ? `、${rest}` : ""}${anchorHint} · 格式有效`,
      isError: false,
    };
  }
  if (proj.kind === "synthetic") {
    return {
      text: `${proj.type === "event" ? "事件" : "手动"}按需触发（${proj.value} · next_at 为空）· 格式有效`,
      isError: false,
    };
  }
  return { text: proj.kind === "error" ? proj.message : "无法计算触发时刻", isError: true };
}

export function slotToneColor(t: ScheduleUiTokens, kind: ScheduleSlotKind): string {
  if (kind === "ok" || kind === "succeeded_na") return t.success;
  if (kind === "warn" || kind === "waiting" || kind === "retrying") return t.warning;
  if (kind === "fail" || kind === "timeout" || kind === "miss") return t.danger;
  if (kind === "running" || kind === "queued") return t.statusInfo;
  if (kind === "succeeded_unknown" || kind === "lost") return t.border;
  return t.surface2;
}

export function dotToneColor(t: ScheduleUiTokens, tone: ScheduleDotTone): string {
  if (tone === "ok") return t.success;
  if (tone === "warn") return t.warning;
  if (tone === "bad" || tone === "miss") return t.danger;
  if (tone === "run") return t.statusInfo;
  if (tone === "lost") return t.muted;
  return t.border;
}

export function eventToneColor(t: ScheduleUiTokens, tone: ScheduleEventTone): string {
  if (tone === "ok") return t.success;
  if (tone === "warn") return t.warning;
  if (tone === "bad") return t.danger;
  return t.muted;
}

export function incidentStatusTone(status: ScheduleIncidentStatus): "danger" | "warning" | "success" {
  if (status === "待核对") return "danger";
  if (status === "观察中") return "warning";
  return "success";
}
