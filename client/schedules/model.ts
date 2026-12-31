import { upstreamOwnerId } from "../../shared/upstream-bots";
import type {
  ScheduleAccess,
  ScheduleFeedPayload,
  ScheduleNotify,
  ScheduleRun,
  ScheduleTriggerType,
  ScriptEscalationKind,
  ScriptEscalationSessionMode,
  ScriptOutputMode,
  ScriptRunMeta,
  ScriptScheduleConfig,
  ScriptSchedulePlan,
  ScriptSchedulePolicy,
  ScriptScheduleUpsertInput,
  ScriptTaskMeta,
} from "../../shared/schedules";
import {
  CATEGORY_LABELS,
  DEMO_SCHEDULE_OVERLAY,
  applyWriteGuardrails,
  buildScheduleViewModel,
  classifyRunKind,
  computeNextTriggers,
  createScheduleDraftFields,
  fmtSmartTime,
  fmtSGT,
  getDemoScheduleSnapshot,
  lookupLabel,
  resolveScriptEscalationSessionMode,
  validateScriptScheduleInput,
  type NextTriggersResult,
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
export type TaskGroup = Exclude<ScheduleNavGroup, "incidents">;
export type RunFilter = "failed" | "warning" | "running" | "healthy";
export type ScheduleCenterMode = "list" | "timeline";
export type ScheduleIncidentScope = "全部" | "待核对" | "观察中" | "已恢复";
export type ScriptPresetKey = "json_check" | "http_probe" | "custom";

export interface ScheduleSelectionTuple {
  taskId: string;
  slotKey: string | null;
  attempt: number | null;
}

export interface ScheduleUiState {
  sourceMode: ScheduleSourceMode;
  navGroup: ScheduleNavGroup;
  incidentGroup: TaskGroup;
  focusedId: string | null;
  runFilter: RunFilter | null;
  centerMode: ScheduleCenterMode;
  search: string;
  incScope: ScheduleIncidentScope;
  selection: ScheduleSelectionTuple | null;
  selectedIncidentId: string | null;
  fromIncidentId: string | null;
  incidentReturn?: { focusedId: string | null; search: string; incidentGroup: TaskGroup };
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

export interface ScriptScheduleFormState {
  editingId: string | null;
  preset: ScriptPresetKey;
  title: string;
  owner: string;
  command: string;
  args: string[];
  cwd: string;
  triggerType: "cron" | "interval";
  intervalNum: string;
  intervalUnit: "S" | "M" | "H";
  cronValue: string;
  tz: string;
  outputMode: ScriptOutputMode;
  timeoutS: string;
  cooldownS: string;
  recoveryThreshold: string;
  notify: ScheduleNotify;
  escalationKind: ScriptEscalationKind;
  escalationSessionMode: ScriptEscalationSessionMode;
  botId: string;
  triagePrompt: string;
  notifyDesktop: boolean;
  plan: ScriptSchedulePlan;
  basePolicy: ScriptSchedulePolicy;
}

export interface ScriptFormValidationResult {
  ok: boolean;
  value: ScriptScheduleUpsertInput | null;
  fieldErrors: Record<string, string>;
  errors: string[];
  nextTriggers: NextTriggersResult;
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
    incidentGroup: "all",
    focusedId: null,
    runFilter: null,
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

export function extractRecoveryThresholds(
  scriptTasks: Readonly<Record<string, ScriptTaskMeta>> | undefined,
): Record<string, number> | null {
  if (!scriptTasks) return null;
  const entries = Object.entries(scriptTasks);
  if (entries.length === 0) return null;
  const map: Record<string, number> = {};
  for (const [taskId, meta] of entries) {
    map[taskId] = meta.config.recoveryThreshold;
  }
  return map;
}

export function extractSuppressedRunKeys(
  scriptTasks: Readonly<Record<string, ScriptTaskMeta>> | undefined,
): Record<string, ReadonlySet<string>> | null {
  if (!scriptTasks) return null;
  const map: Record<string, ReadonlySet<string>> = {};
  let hasAny = false;
  for (const [taskId, meta] of Object.entries(scriptTasks)) {
    const keys = new Set<string>();
    for (const [runKey, runMeta] of Object.entries(meta.runMetaByKey)) {
      if (runMeta.suppressEscalation === true) {
        keys.add(runKey);
      }
    }
    if (keys.size > 0) {
      map[taskId] = keys;
      hasAny = true;
    }
  }
  return hasAny ? map : null;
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
      scriptError: feed.scriptError,
      mergedTruncatedCount: feed.mergedTruncatedCount,
      skippedFiles: feed.skippedFiles,
      recoveryThresholdByTaskId: extractRecoveryThresholds(feed.scriptTasks),
      suppressedRunKeysByTaskId: extractSuppressedRunKeys(feed.scriptTasks),
    },
  );
}

export function resolveScriptRunMeta(
  scriptMeta: ScriptTaskMeta | undefined,
  run: ScheduleRun | null,
): ScriptRunMeta | null {
  if (!scriptMeta || !run) return null;
  const key = `${run.id}#${run.attempt}`;
  return Object.prototype.hasOwnProperty.call(scriptMeta.runMetaByKey, key)
    ? scriptMeta.runMetaByKey[key] ?? null
    : null;
}

export interface AvailableBotChoice {
  id: string;
  name: string;
}

export function scheduleBotTargets(
  plus: readonly AvailableBotChoice[],
  upstream: { bots: readonly AvailableBotChoice[]; scheduleBotIds?: readonly string[] } | undefined,
  originalFirst: boolean,
) {
  const legacy = plus.map(({ id, name }) => ({ id, name }));
  const enabled = new Set(upstream?.scheduleBotIds);
  const originals = (upstream?.bots ?? []).map(bot => ({
    id: upstreamOwnerId(bot.id), name: bot.name + " · 原版", enabled: enabled.has(bot.id),
  }));
  const available = originals.filter(bot => bot.enabled);
  return {
    choices: originalFirst ? [...available, ...legacy] : [...legacy, ...available],
    names: new Map([...legacy, ...originals].map(bot => [bot.id, bot.name])),
  };
}

export function scheduleBotLabel(id?: string | null, names?: ReadonlyMap<string, string>) {
  const name = id && names?.get(id);
  return name ? `${name} (${id})` : id ?? "";
}

export function resolveEscalatedAgentId(
  scriptMeta: ScriptTaskMeta | undefined,
  runMeta: ScriptRunMeta | null,
): string | null {
  if (!scriptMeta) return null;
  return runMeta?.escalatedAgentId ?? scriptMeta.escalationState.lastEscalatedAgentId ?? null;
}

const DEFAULT_SCRIPT_POLICY: ScriptSchedulePolicy = {
  access: "read",
  timeout_s: 60,
  grace_s: 60,
  max_attempts: 1,
  overlap: "skip",
  misfire: "skip",
  notify: "changes",
  cooldown_s: 1800,
  dedupe_by: "slot",
};

export const SCRIPT_FORM_PRESETS: Readonly<
  Record<ScriptPresetKey, { label: string; state: Omit<ScriptScheduleFormState, "editingId" | "preset"> }>
> = {
  json_check: {
    label: "本地脚本巡检 (JSON)",
    state: {
      title: "本地服务状态巡检",
      owner: "值班组",
      command: "python3",
      args: ["scripts/health_check.py", "--json"],
      cwd: ".",
      triggerType: "interval",
      intervalNum: "5",
      intervalUnit: "M",
      cronValue: "*/5 * * * *",
      tz: "Asia/Singapore",
      outputMode: "json",
      timeoutS: "60",
      cooldownS: "1800",
      recoveryThreshold: "2",
      notify: "changes",
      escalationKind: "none",
      escalationSessionMode: "new_thread_per_incident",
      botId: "",
      triagePrompt: "",
      notifyDesktop: true,
      plan: "paused",
      basePolicy: { ...DEFAULT_SCRIPT_POLICY, timeout_s: 60 },
    },
  },
  http_probe: {
    label: "HTTP 健康探测",
    state: {
      title: "接口可用性探测",
      owner: "值班组",
      command: "curl",
      args: ["-fsS", "--max-time", "10", "https://example.com/health"],
      cwd: ".",
      triggerType: "interval",
      intervalNum: "5",
      intervalUnit: "M",
      cronValue: "*/5 * * * *",
      tz: "Asia/Singapore",
      outputMode: "exit-code",
      timeoutS: "30",
      cooldownS: "1800",
      recoveryThreshold: "2",
      notify: "changes",
      escalationKind: "none",
      escalationSessionMode: "new_thread_per_incident",
      botId: "",
      triagePrompt: "",
      notifyDesktop: true,
      plan: "paused",
      basePolicy: { ...DEFAULT_SCRIPT_POLICY, timeout_s: 30 },
    },
  },
  custom: {
    label: "自定义命令",
    state: {
      title: "自定义脚本定时任务",
      owner: "值班组",
      command: "",
      args: [],
      cwd: ".",
      triggerType: "cron",
      intervalNum: "10",
      intervalUnit: "M",
      cronValue: "*/15 * * * *",
      tz: "Asia/Singapore",
      outputMode: "auto",
      timeoutS: "90",
      cooldownS: "1800",
      recoveryThreshold: "2",
      notify: "changes",
      escalationKind: "none",
      escalationSessionMode: "new_thread_per_incident",
      botId: "",
      triagePrompt: "",
      notifyDesktop: true,
      plan: "paused",
      basePolicy: { ...DEFAULT_SCRIPT_POLICY, timeout_s: 90 },
    },
  },
};

export function createScriptFormState(
  preset: ScriptPresetKey = "json_check",
): ScriptScheduleFormState {
  const base = SCRIPT_FORM_PRESETS[preset].state;
  return {
    editingId: null,
    preset,
    ...base,
    args: [...base.args],
    basePolicy: { ...base.basePolicy },
  };
}

export function scriptFormStateFromConfig(
  config: ScriptScheduleConfig,
): ScriptScheduleFormState {
  const intMatch =
    config.trigger.type === "interval"
      ? /^PT([1-9]\d*)([HMS])$/.exec(config.trigger.value)
      : null;
  return {
    editingId: config.id,
    preset: "custom",
    title: config.title,
    owner: config.owner,
    command: config.command,
    args: [...config.args],
    cwd: config.cwd,
    triggerType: config.trigger.type,
    intervalNum: intMatch ? intMatch[1]! : "5",
    intervalUnit: (intMatch ? intMatch[2]! : "M") as "S" | "M" | "H",
    cronValue: config.trigger.type === "cron" ? config.trigger.value : "*/5 * * * *",
    tz: config.trigger.tz,
    outputMode: config.outputMode,
    timeoutS: String(config.policy.timeout_s),
    cooldownS: String(config.policy.cooldown_s),
    recoveryThreshold: String(config.recoveryThreshold),
    notify: config.policy.notify,
    escalationKind: config.escalation.kind,
    escalationSessionMode:
      config.escalation.kind === "bot"
        ? resolveScriptEscalationSessionMode(config.escalation)
        : config.escalation.sessionMode ?? "new_thread_per_incident",
    botId: config.escalation.botId ?? "",
    triagePrompt: config.escalation.triagePrompt ?? "",
    notifyDesktop: config.escalation.notifyDesktop,
    plan: config.plan,
    basePolicy: { ...config.policy },
  };
}

export function addScriptFormArg(form: ScriptScheduleFormState): ScriptScheduleFormState {
  if (form.args.length >= 64) return form;
  return { ...form, args: [...form.args, ""] };
}

export function updateScriptFormArg(
  form: ScriptScheduleFormState,
  index: number,
  value: string,
): ScriptScheduleFormState {
  if (index < 0 || index >= form.args.length) return form;
  return { ...form, args: form.args.map((item, i) => (i === index ? value : item)) };
}

export function removeScriptFormArg(
  form: ScriptScheduleFormState,
  index: number,
): ScriptScheduleFormState {
  if (index < 0 || index >= form.args.length) return form;
  return { ...form, args: form.args.filter((_, i) => i !== index) };
}

function parseStrictDecimalInt(raw: string): number | null {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const num = Number(trimmed);
  return Number.isSafeInteger(num) ? num : null;
}

export function validateScriptForm(
  form: ScriptScheduleFormState,
  nowIso = new Date().toISOString().replace(/\.\d{3}Z$/, "Z"),
): ScriptFormValidationResult {
  const fieldErrors: Record<string, string> = {};
  const errors: string[] = [];
  const addErr = (field: string, msg: string) => {
    if (!Object.prototype.hasOwnProperty.call(fieldErrors, field)) {
      fieldErrors[field] = msg;
    }
    errors.push(msg);
  };

  let triggerValue = form.cronValue.trim();
  if (form.triggerType === "interval") {
    const num = parseStrictDecimalInt(form.intervalNum);
    if (num === null || num < 1 || num > 9999) {
      addErr("trigger.value", "固定间隔数值须为 1–9999 的整数");
      triggerValue = form.intervalNum.trim();
    } else {
      triggerValue = `PT${num}${form.intervalUnit}`;
    }
  }

  const timeoutS = parseStrictDecimalInt(form.timeoutS);
  if (timeoutS === null || timeoutS < 1 || timeoutS > 86400) {
    addErr("timeoutS", "超时秒数须为 1–86400 的整数");
  }

  const cooldownS = parseStrictDecimalInt(form.cooldownS);
  if (cooldownS === null || cooldownS < 0 || cooldownS > 31536000) {
    addErr("cooldownS", "冷却秒数须为非负整数");
  }

  const recoveryThreshold = parseStrictDecimalInt(form.recoveryThreshold);
  if (recoveryThreshold === null || recoveryThreshold < 1 || recoveryThreshold > 10) {
    addErr("recoveryThreshold", "连续恢复轮数须为 1–10 的整数");
  }

  const trimmedBotId = form.botId.trim();
  const trimmedPrompt = form.triagePrompt.trim();

  const candidate = {
    ...(form.editingId ? { id: form.editingId } : {}),
    title: form.title.trim(),
    owner: form.owner.trim(),
    plan: form.plan,
    trigger: {
      type: form.triggerType,
      value: triggerValue,
      tz: form.tz.trim(),
    },
    command: form.command,
    args: [...form.args],
    cwd: form.cwd,
    outputMode: form.outputMode,
    policy: {
      ...form.basePolicy,
      timeout_s: timeoutS !== null && timeoutS >= 1 && timeoutS <= 86400 ? timeoutS : 60,
      cooldown_s: cooldownS ?? 1800,
      notify: form.notify,
    },
    recoveryThreshold: recoveryThreshold ?? 2,
    escalation: {
      kind: form.escalationKind,
      ...(form.escalationKind === "bot" && trimmedBotId ? { botId: trimmedBotId } : {}),
      ...(form.escalationKind === "bot" ? { sessionMode: form.escalationSessionMode } : {}),
      ...(trimmedPrompt ? { triagePrompt: trimmedPrompt } : {}),
      notifyDesktop: form.notifyDesktop,
    },
  };

  const sharedRes = validateScriptScheduleInput(candidate);
  if (!sharedRes.ok) {
    for (const [k, msg] of Object.entries(sharedRes.fieldErrors)) {
      addErr(k, msg);
    }
  }

  const nextTriggers = computeNextTriggers(candidate.trigger, nowIso, 3);

  if (errors.length > 0 || !sharedRes.ok) {
    return {
      ok: false,
      value: null,
      fieldErrors,
      errors,
      nextTriggers,
    };
  }

  return {
    ok: true,
    value: sharedRes.value,
    fieldErrors: {},
    errors: [],
    nextTriggers,
  };
}

export function formatScriptNextTriggersSummary(
  validation: ScriptFormValidationResult,
  triggerType: "cron" | "interval",
): { text: string; isError: boolean } {
  if (!validation.ok) {
    const first = validation.errors[0] ?? "请先修正表单中的校验错误";
    return { text: `存在 ${validation.errors.length} 项校验错误（${first}）`, isError: true };
  }
  const proj = validation.nextTriggers;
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
    const anchorHint = triggerType === "interval" ? "（基于当前时刻按整周期估算）" : "";
    return {
      text: `预计触发：${firstStr}${rest ? `、${rest}` : ""}${anchorHint}`,
      isError: false,
    };
  }
  return {
    text: proj.kind === "error" ? proj.message : "无法推算未来触发时刻",
    isError: true,
  };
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
        ...task.meaningfulSlots.map((slot) => slot.code ?? ""),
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

export function runCategory(kind: ScheduleSlotKind): RunFilter | null {
  switch (kind) {
    case "fail": case "timeout": return "failed";
    case "miss": case "lost": case "warn": case "waiting": case "retrying": return "warning";
    case "running": case "queued": return "running";
    case "ok": case "succeeded_na": return "healthy";
    default: return null;
  }
}

function cardRank(task: ScheduleTaskViewModel) {
  if (task.raw.plan !== "active") return task.raw.plan === "paused" ? 4 : 5;
  const latest = task.latestSlot && runCategory(task.latestSlot.kind);
  if (latest === "running") return 0;
  if (latest === "failed") return 1;
  return latest === "warning" || task.needsAttention ? 2 : 3;
}

export function visibleCards<T extends { id: string }>(
  cards: T[], selectedId: string | null, capacity: number, expanded: boolean,
) {
  if (expanded || cards.length <= capacity) return cards;
  const shown = cards.slice(0, Math.max(1, capacity - 1));
  const selected = cards.find((task) => task.id === selectedId);
  if (selected && !shown.includes(selected)) shown[shown.length - 1] = selected;
  return shown;
}

export type FeedRow =
  | { type: "day"; key: string; date: string; count: number; failed: number }
  | { type: "round"; key: string; task: ScheduleTaskViewModel; slot: ScheduleSlotEntry; time: number };

export function buildScheduleBoard(
  vm: ScheduleViewModel,
  ui: Pick<ScheduleUiState, "navGroup" | "incidentGroup" | "focusedId" | "runFilter" | "search">,
) {
  const sources = new Map<string, number>();
  for (const { raw } of vm.tasks) sources.set(raw.source, (sources.get(raw.source) ?? 0) + 1);
  const group = ui.navGroup === "incidents" ? ui.incidentGroup : ui.navGroup;
  const taskGroup = group.startsWith("source:") && !sources.has(group.slice(7)) ? "all" : group;
  const scoped = filterScheduleTasks(vm, taskGroup, "");
  const focused = scoped.find((task) => task.id === ui.focusedId);
  const taskIds = new Set(focused ? [focused.id] : scoped.map((task) => task.id));
  const incidents = filterScheduleIncidents(vm, "全部", ui.search).filter((inc) => taskIds.has(inc.taskId));
  const cards = (ui.search.trim() ? filterScheduleTasks(vm, taskGroup, ui.search) : scoped)
    .sort((a, b) => cardRank(a) - cardRank(b));
  const tasks = focused ? cards.filter((task) => task === focused) : cards;
  const counts = { failed: 0, warning: 0, running: 0, healthy: 0 };
  const week = { total: 0, failed: 0, succeeded: 0 };
  const from = vm.asOfMs - 7 * 86_400_000;
  const rounds: Extract<FeedRow, { type: "round" }>[] = [];
  const visibleTasks: ScheduleTaskViewModel[] = [];
  for (const task of tasks) {
    const start = rounds.length;
    for (const slot of task.meaningfulSlots) {
      const category = runCategory(slot.kind);
      if (category) counts[category]++;
      const time = Date.parse(slot.at);
      if (slot.run && time >= from && time <= vm.asOfMs) {
        week.total++;
        if (category === "failed") week.failed++;
        if (slot.run.state === "succeeded") week.succeeded++;
      }
      if (!ui.runFilter || ui.runFilter === category) {
        rounds.push({ type: "round", key: task.id + ":" + slot.slotKey, task, slot, time });
      }
    }
    if (!ui.runFilter || rounds.length > start) visibleTasks.push(task);
  }
  rounds.sort((a, b) => b.time - a.time);
  const rows: FeedRow[] = [];
  let day: Extract<FeedRow, { type: "day" }> | undefined;
  for (const round of rounds) {
    const date = fmtSGT(round.slot.at, "date");
    if (day?.date !== date) {
      day = { type: "day", key: "day:" + date, date, count: 0, failed: 0 };
      rows.push(day);
    }
    day.count++;
    if (runCategory(round.slot.kind) === "failed") day.failed++;
    rows.push(round);
  }
  return { taskGroup, sources, focused, cards, counts, week, rows, visibleTasks, incidents,
    pending: incidents.filter((inc) => inc.status === "待核对").length };
}

export type ScheduleBoard = ReturnType<typeof buildScheduleBoard>;

export function resolveScheduleSelection(
  vm: ScheduleViewModel,
  ui: ScheduleUiState,
  board = buildScheduleBoard(vm, ui),
): ResolvedScheduleSelection {
  const effectiveNavGroup = ui.navGroup === "incidents" ? "incidents" : board.taskGroup;
  const { visibleTasks } = board;
  const visibleIncidents = board.incidents.filter((inc) => ui.incScope === "全部" || inc.status === ui.incScope);
  const first = board.rows.find((row) => row.type === "round");
  let selectedTask: ScheduleTaskViewModel | null = null;
  if (visibleTasks.length > 0) {
    selectedTask =
      (ui.selection ? visibleTasks.find((t) => t.id === ui.selection!.taskId) : undefined) ??
      first?.task ?? visibleTasks[0] ??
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
    if (ui.runFilter) {
      const matches = (slot: ScheduleSlotEntry) => runCategory(slot.kind) === ui.runFilter;
      selectedSlot = byKey && matches(byKey) ? byKey : selectedTask.meaningfulSlots.findLast(matches) ?? null;
    } else {
      selectedSlot = byKey ?? (!sameTask && first?.task === selectedTask ? first.slot : byDefault) ?? selectedTask.latestSlot ?? null;
    }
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
    runFilter: null,
    focusedId: taskId,
    selection: { taskId, slotKey, attempt },
    fromIncidentId: incidentId,
    incidentReturn: { focusedId: ui.focusedId, search: ui.search, incidentGroup: ui.incidentGroup },
    histPage: 0,
    histOnlyFail: false,
  };
}

export function returnToIncidents(ui: ScheduleUiState): ScheduleUiState {
  return {
    ...ui,
    ...ui.incidentReturn,
    incidentReturn: undefined,
    navGroup: "incidents",
    runFilter: null,
    selectedIncidentId: ui.fromIncidentId ?? ui.selectedIncidentId,
    fromIncidentId: null,
  };
}

export function resetScheduleFilters(ui: ScheduleUiState): ScheduleUiState {
  return {
    ...ui,
    search: "",
    incScope: "全部",
    fromIncidentId: null,
    incidentReturn: undefined,
    focusedId: null,
    incidentGroup: "all",
    runFilter: null,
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
    ui.focusedId || ui.runFilter || (ui.navGroup === "incidents" && ui.incidentGroup !== "all") ||
    ui.search.trim().length > 0 ||
      (ui.navGroup === "incidents" && ui.incScope !== "全部") ||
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
