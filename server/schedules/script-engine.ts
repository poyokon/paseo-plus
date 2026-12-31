import { randomUUID } from "node:crypto";
import { clearTimeout, setTimeout } from "node:timers";
import type { PluginHandlerContext, PluginNotifications } from "@getpaseo/plugin/server";
import {
  SCHEDULES_SCREEN_ID,
  SCRIPT_SCHEDULE_ID_PATTERN,
  SCRIPT_SCHEDULE_SOURCE,
  type ScheduleRun,
  type ScheduleRunOrigin,
  type ScheduleStep,
  type ScheduleTask,
  type ScriptEscalationEventKind,
  type ScriptEscalationTrackerState,
  type ScriptRunMeta,
  type ScriptScheduleConfig,
  type ScriptSchedulePlan,
  type ScriptScheduleTrigger,
  type ScriptScheduleUpsertInput,
  type ScriptTaskMeta,
} from "../../shared/schedules";
import {
  buildScriptEscalationPrompt,
  commitScriptEscalationDelivery,
  computeNextTriggers,
  createInitialEscalationTrackerState,
  decideScriptEscalation,
  formatScheduleStepTitle,
  parseCron,
  parseSafeIntervalMs,
  parseScriptRunOutput,
  resolveScriptEscalationSessionMode,
  validateScriptScheduleInput,
} from "../../shared/schedules-model";
import { upstreamOwnerKey } from "../../shared/upstream-bots";
import type { UpstreamBots } from "../bots/upstream";
import { UpstreamDelivery } from "./upstream";
import type { FactoryBotsBridge } from "../bots/autonomy";
import { dispatchAuthorizedBotScheduledMessage } from "../bots/scheduler";
import { runScriptCommand, type ScriptRunnerFn } from "./script-runner";
import {
  MAX_SCRIPT_SCHEDULES,
  ScriptStore,
  normalizeStoredRecord,
  scriptRunMetaKey,
  type StoredScriptRecord,
} from "./script-store";

const MAX_TIMER_DELAY = 2_147_483_647;
const BOT_DISPATCH_TIMEOUT_MS = 15_000;
const INITIAL_STORE_BACKOFF_MS = 5_000;
const MAX_STORE_BACKOFF_MS = 60_000;
const MAX_QUEUED_WORK_PER_TASK = 32;
const MAX_CRON_BACKWARD_DAYS = 4_000;
const MAX_CRON_BACKWARD_STEPS = 50_000;
const DOW_MAP: Readonly<Record<string, number>> = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
};

type TimerHandle = number | NodeJS.Timeout;
type PaseoApi = PluginHandlerContext["paseo"];

export type ScriptEscalationBotsBridge = Pick<
  FactoryBotsBridge,
  "resolveBotById" | "resolveActiveAgentForBot" | "resolveTargetAgentForRun"
> &
  Partial<Pick<FactoryBotsBridge, "autonomy" | "createScheduledThread" | "rollbackScheduledThread">>;

export interface ScriptEngineTimers {
  setTimeout: (fn: () => void, delayMs: number) => TimerHandle;
  clearTimeout: (handle: TimerHandle) => void;
}

const defaultTimers: ScriptEngineTimers = {
  setTimeout: (fn, delayMs) => setTimeout(fn, delayMs),
  clearTimeout: (handle) => clearTimeout(handle),
};

export interface ScriptEngineOptions {
  store?: ScriptStore;
  storeFilePath?: string;
  runner?: ScriptRunnerFn;
  upstream?: UpstreamBots;
  bots?: ScriptEscalationBotsBridge;
  notifications?: PluginNotifications;
  paseo?: PaseoApi;
  now?: () => number;
  timers?: ScriptEngineTimers;
  dispatchTimeoutMs?: number;
}

export interface ScriptSnapshotSlice {
  tasks: ScheduleTask[];
  scriptTasks: Record<string, ScriptTaskMeta>;
  error: string | null;
}

export type ScriptEngineListener = () => void;

interface MisfireReviewPending {
  taskId: string;
  instanceToken: string;
  run: ScheduleRun;
  meta: ScriptRunMeta;
}

interface DueTriggerItem {
  id: string;
  dueAt: string;
}

type QueuedTaskWork =
  | { kind: "run"; instanceToken: string; scheduledAt: string }
  | { kind: "review"; instanceToken: string; scheduledAt: string; review: MisfireReviewPending };

function formatUtcIso(nowMs: number): string {
  const safeMs = Number.isFinite(nowMs) ? nowMs : Date.now();
  return new Date(safeMs).toISOString().replace(/\.000Z$/, "Z");
}

function unrefTimer(timer: TimerHandle): void {
  if (typeof timer !== "number") {
    timer.unref?.();
  }
}

function raceWithAbort<T>(
  task: Promise<T>,
  signal: AbortSignal,
): Promise<{ aborted: true } | { aborted: false; value: T }> {
  if (signal.aborted) {
    void task.catch(() => undefined);
    return Promise.resolve({ aborted: true });
  }
  return new Promise((resolve, reject) => {
    let settled = false;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      resolve({ aborted: true });
    };
    signal.addEventListener("abort", onAbort, { once: true });
    task.then(
      (value) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener("abort", onAbort);
        resolve({ aborted: false, value });
      },
      (error) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}

export function computeNextScriptRunAt(trigger: ScriptScheduleTrigger, afterMs: number): string | null {
  const result = computeNextTriggers(trigger, formatUtcIso(afterMs), 1);
  if (result.kind !== "list" || result.items.length === 0) return null;
  return result.items[0]!.utc;
}

function readTzParts(formatter: Intl.DateTimeFormat, date: Date) {
  const map: Record<string, string> = {};
  for (const part of formatter.formatToParts(date)) {
    map[part.type] = part.value;
  }
  return {
    month: Number(map.month),
    day: Number(map.day),
    hour: Number(map.hour) % 24,
    minute: Number(map.minute),
    dow: DOW_MAP[map.weekday ?? "Sun"] ?? 0,
  };
}

export function computeLatestDueSlotAt(
  trigger: ScriptScheduleTrigger,
  dueMs: number,
  nowMs: number,
): string {
  if (nowMs <= dueMs) {
    return formatUtcIso(dueMs);
  }
  if (trigger.type === "interval") {
    const parsed = parseSafeIntervalMs(trigger.value);
    if (!parsed) return formatUtcIso(dueMs);
    const steps = Math.floor((nowMs - dueMs) / parsed.ms);
    return formatUtcIso(dueMs + Math.max(0, steps) * parsed.ms);
  }
  const parsed = parseCron(trigger.value);
  if (!parsed) return formatUtcIso(dueMs);

  let formatter: Intl.DateTimeFormat;
  try {
    formatter = new Intl.DateTimeFormat("en-US", {
      timeZone: trigger.tz,
      year: "numeric",
      month: "numeric",
      day: "numeric",
      hour: "numeric",
      minute: "numeric",
      weekday: "short",
      hourCycle: "h23",
    });
  } catch {
    return formatUtcIso(dueMs);
  }

  let curMs = Math.floor(nowMs / 60_000) * 60_000;
  const floorMs = Math.max(dueMs, nowMs - MAX_CRON_BACKWARD_DAYS * 86_400_000);
  let guard = 0;

  while (curMs >= floorMs && guard < MAX_CRON_BACKWARD_STEPS) {
    guard += 1;
    const p = readTzParts(formatter, new Date(curMs));
    const dayOk =
      parsed.domWild && parsed.dowWild
        ? true
        : parsed.domWild
          ? parsed.dows.has(p.dow)
          : parsed.dowWild
            ? parsed.doms.has(p.day)
            : parsed.doms.has(p.day) || parsed.dows.has(p.dow);

    if (!parsed.mons.has(p.month) || !dayOk) {
      const minsIntoDay = p.hour * 60 + p.minute + 1;
      const safeStep = minsIntoDay > 120 ? minsIntoDay - 60 : Math.max(1, minsIntoDay);
      curMs -= safeStep * 60_000;
      continue;
    }
    if (!parsed.hrs.has(p.hour)) {
      curMs -= (p.minute + 1) * 60_000;
      continue;
    }
    if (!parsed.mins.has(p.minute)) {
      curMs -= 60_000;
      continue;
    }
    return formatUtcIso(curMs);
  }

  return formatUtcIso(dueMs);
}

function generateScriptTaskId(title: string, existingIds: ReadonlySet<string>): string {
  const rawSlug = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
  const base = rawSlug ? `script.${rawSlug}` : `script.task-${randomUUID().slice(0, 8)}`;
  if (!existingIds.has(base) && SCRIPT_SCHEDULE_ID_PATTERN.test(base)) {
    return base;
  }
  for (let attempt = 0; attempt < 20; attempt += 1) {
    const candidate = `${base.slice(0, 118)}-${randomUUID().slice(0, 6)}`;
    if (!existingIds.has(candidate) && SCRIPT_SCHEDULE_ID_PATTERN.test(candidate)) {
      return candidate;
    }
  }
  return `script.${randomUUID().replace(/-/g, "").slice(0, 16)}`;
}

function deriveStepsFromRuns(runs: readonly ScheduleRun[]): ScheduleStep[] {
  const seen = new Set<string>();
  const steps: ScheduleStep[] = [];
  for (const run of runs) {
    for (const stepRun of run.steps ?? []) {
      if (seen.has(stepRun.id)) continue;
      seen.add(stepRun.id);
      steps.push({ id: stepRun.id, title: formatScheduleStepTitle(stepRun.id), needs: [] });
      if (steps.length >= 64) return steps;
    }
  }
  return steps;
}

function toScheduleTask(record: StoredScriptRecord): ScheduleTask {
  const steps = deriveStepsFromRuns(record.runs);
  return {
    id: record.config.id,
    title: record.config.title,
    mode: "declared",
    owner: record.config.owner,
    source: SCRIPT_SCHEDULE_SOURCE,
    native_id: record.config.id,
    revision: record.config.revision,
    plan: record.config.plan,
    trigger: { ...record.config.trigger },
    next_at: record.config.plan === "active" ? record.nextAt : null,
    policy: { ...record.config.policy },
    ...(steps.length > 0 ? { steps } : {}),
    runs: structuredClone(record.runs),
  };
}

function ensureUniqueSlotTimestamp(runs: readonly ScheduleRun[], desiredIso: string): string {
  const taken = new Set(
    runs
      .filter((run) => run.origin === "scheduled")
      .map((run) => Date.parse(run.scheduled_at)),
  );
  let candidateMs = Date.parse(desiredIso);
  if (!Number.isFinite(candidateMs)) candidateMs = Date.now();
  while (taken.has(candidateMs)) {
    candidateMs += 1000;
  }
  return formatUtcIso(candidateMs);
}

function taskExecutionLeaseSignature(
  config: Pick<
    ScriptScheduleConfig,
    "title" | "command" | "args" | "cwd" | "outputMode" | "escalation" | "policy"
  >,
): string {
  return JSON.stringify({
    title: config.title,
    command: config.command,
    args: config.args,
    cwd: config.cwd,
    outputMode: config.outputMode,
    escalation: config.escalation,
    notify: config.policy.notify,
  });
}

function isSameEscalationTarget(
  a: Pick<ScriptScheduleConfig, "escalation">,
  b: Pick<ScriptScheduleConfig, "escalation">,
): boolean {
  return (
    a.escalation.kind === b.escalation.kind &&
    a.escalation.botId === b.escalation.botId &&
    resolveScriptEscalationSessionMode(a.escalation) ===
      resolveScriptEscalationSessionMode(b.escalation)
  );
}

export class ScriptEngine {
  private readonly store: ScriptStore;
  private readonly runner: ScriptRunnerFn;
  private readonly upstream?: UpstreamBots;
  private readonly bots?: ScriptEscalationBotsBridge;
  private readonly notifications?: PluginNotifications;
  private readonly now: () => number;
  private readonly timers: ScriptEngineTimers;
  private readonly dispatchTimeoutMs: number;
  private readonly closeController = new AbortController();

  private readonly listeners = new Set<ScriptEngineListener>();
  private readonly runningTasks = new Set<string>();
  private readonly activeControllers = new Map<string, AbortController>();
  private readonly inFlightRuns = new Set<Promise<void>>();
  private readonly queuedWork = new Map<string, QueuedTaskWork[]>();

  private paseo?: PaseoApi;
  private records: StoredScriptRecord[] = [];
  private loadError: string | null = null;
  private storeBackoffMs = 0;
  private commitVersion = 0;
  private initialized = false;
  private recoveryInFlight: Promise<void> | null = null;
  private pendingFlushPromise: Promise<void> | null = null;
  private timer: TimerHandle | undefined;
  private closed = false;

  constructor(options: ScriptEngineOptions = {}) {
    this.store = options.store ?? new ScriptStore(options.storeFilePath);
    this.runner = options.runner ?? runScriptCommand;
    this.upstream = options.upstream;
    this.bots = options.bots;
    this.notifications = options.notifications;
    this.paseo = options.paseo;
    this.now = options.now ?? Date.now;
    this.timers = options.timers ?? defaultTimers;
    this.dispatchTimeoutMs = Math.max(50, options.dispatchTimeoutMs ?? BOT_DISPATCH_TIMEOUT_MS);
  }

  observePaseo(paseo: PaseoApi | undefined): void {
    if (!paseo || this.closed) return;
    const wasAbsent = this.paseo === undefined;
    this.paseo = paseo;
    if (wasAbsent) {
      void this.flushPendingDeliveries().catch((error) => {
        this.recordBackgroundError(error);
      });
    }
  }

  start(): Promise<void> {
    if (this.initialized && this.loadError === null) return Promise.resolve();
    if (this.recoveryInFlight) return this.recoveryInFlight;
    const task = this.recoverOnStartup().finally(() => {
      if (this.recoveryInFlight === task) {
        this.recoveryInFlight = null;
      }
    });
    this.recoveryInFlight = task;
    return task;
  }

  async ensureReadyForRead(): Promise<void> {
    await this.start();
    if (this.loadError !== null && !this.closed) {
      await this.start();
    }
  }

  subscribe(listener: ScriptEngineListener): () => void {
    if (this.closed) return () => {};
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  getCommittedSnapshotSlice(): ScriptSnapshotSlice {
    const sorted = [...this.records].sort((a, b) => a.config.id.localeCompare(b.config.id));
    const tasks: ScheduleTask[] = [];
    const scriptTasks: Record<string, ScriptTaskMeta> = {};
    for (const record of sorted) {
      tasks.push(toScheduleTask(record));
      scriptTasks[record.config.id] = {
        config: structuredClone(record.config),
        runMetaByKey: structuredClone(record.runMetaByKey),
        escalationState: structuredClone(record.escalationState),
      };
    }
    return {
      tasks,
      scriptTasks,
      error: this.loadError,
    };
  }

  async getSnapshotSlice(): Promise<ScriptSnapshotSlice> {
    await this.ensureReadyForRead();
    return this.getCommittedSnapshotSlice();
  }

  async upsert(input: ScriptScheduleUpsertInput): Promise<ScriptScheduleConfig> {
    await this.ensureReadyForRead();
    if (this.closed) throw new Error("脚本定时引擎已关闭。");

    const checked = validateScriptScheduleInput(input);
    if (!checked.ok) {
      throw new Error(checked.errors[0] ?? "脚本定时配置无效。");
    }
    const clean = checked.value;

    const committed = await this.store.transaction((records) => {
      const nowMs = this.now();
      const nowIso = formatUtcIso(nowMs);
      const existingIndex = clean.id ? records.findIndex((item) => item.config.id === clean.id) : -1;

      if (existingIndex >= 0) {
        const existing = records[existingIndex]!;
        const nextConfig: ScriptScheduleConfig = {
          id: existing.config.id,
          title: clean.title.trim(),
          owner: clean.owner.trim(),
          revision: Math.min(999999, existing.config.revision + 1),
          plan: clean.plan,
          trigger: {
            type: clean.trigger.type,
            value: clean.trigger.value.trim(),
            tz: clean.trigger.tz.trim(),
          },
          command: clean.command.trim(),
          args: [...clean.args],
          cwd: clean.cwd.trim(),
          outputMode: clean.outputMode,
          policy: { ...clean.policy },
          recoveryThreshold: clean.recoveryThreshold,
          escalation: {
            kind: clean.escalation.kind,
            notifyDesktop: clean.escalation.notifyDesktop,
            ...(clean.escalation.botId ? { botId: clean.escalation.botId.trim() } : {}),
            ...(clean.escalation.sessionMode ? { sessionMode: clean.escalation.sessionMode } : {}),
            ...(clean.escalation.triagePrompt !== undefined ? { triagePrompt: clean.escalation.triagePrompt } : {}),
          },
          createdAt: existing.config.createdAt,
          updatedAt: nowIso,
        };
        const nextAt =
          nextConfig.plan === "active" ? computeNextScriptRunAt(nextConfig.trigger, nowMs) : null;
        const prevSessionMode = resolveScriptEscalationSessionMode(existing.config.escalation);
        const nextSessionMode = resolveScriptEscalationSessionMode(nextConfig.escalation);
        const botTargetChanged =
          existing.config.escalation.kind !== nextConfig.escalation.kind ||
          existing.config.escalation.botId !== nextConfig.escalation.botId;
        const sessionModeChanged = prevSessionMode !== nextSessionMode;
        let nextEscalationState = existing.escalationState;
        if (botTargetChanged) {
          const {
            dedicatedAgentId: _dropDedicated,
            incidentAgentId: _dropIncident,
            ...restState
          } = existing.escalationState;
          nextEscalationState = {
            ...restState,
            activeIncidentCode: null,
            activeSeverity: null,
            consecutiveOkCount: 0,
            lastEscalatedAgentId: null,
            lastEscalatedBotId: null,
            pendingDelivery: null,
          };
        } else if (sessionModeChanged) {
          const { incidentAgentId: _dropIncident, ...restState } = existing.escalationState;
          nextEscalationState = {
            ...restState,
            pendingDelivery: null,
          };
        }
        records[existingIndex] = normalizeStoredRecord({
          ...existing,
          instanceToken: existing.instanceToken,
          config: nextConfig,
          escalationState: nextEscalationState,
          nextAt,
        });
        return nextConfig;
      }

      if (records.length >= MAX_SCRIPT_SCHEDULES) {
        throw new Error(`脚本定时任务数量已达 ${MAX_SCRIPT_SCHEDULES} 项上限。`);
      }

      const existingIds = new Set(records.map((item) => item.config.id));
      const newId = clean.id?.trim() || generateScriptTaskId(clean.title, existingIds);
      const nextConfig: ScriptScheduleConfig = {
        id: newId,
        title: clean.title.trim(),
        owner: clean.owner.trim(),
        revision: 1,
        plan: clean.plan,
        trigger: {
          type: clean.trigger.type,
          value: clean.trigger.value.trim(),
          tz: clean.trigger.tz.trim(),
        },
        command: clean.command.trim(),
        args: [...clean.args],
        cwd: clean.cwd.trim(),
        outputMode: clean.outputMode,
        policy: { ...clean.policy },
        recoveryThreshold: clean.recoveryThreshold,
        escalation: {
          kind: clean.escalation.kind,
          notifyDesktop: clean.escalation.notifyDesktop,
          ...(clean.escalation.botId ? { botId: clean.escalation.botId.trim() } : {}),
          ...(clean.escalation.sessionMode ? { sessionMode: clean.escalation.sessionMode } : {}),
          ...(clean.escalation.triagePrompt !== undefined ? { triagePrompt: clean.escalation.triagePrompt } : {}),
        },
        createdAt: nowIso,
        updatedAt: nowIso,
      };
      const nextAt =
        nextConfig.plan === "active" ? computeNextScriptRunAt(nextConfig.trigger, nowMs) : null;
      records.push({
        instanceToken: randomUUID(),
        config: nextConfig,
        runs: [],
        runMetaByKey: {},
        escalationState: createInitialEscalationTrackerState(),
        nextAt,
      });
      return nextConfig;
    });

    this.commitRecords(committed.records);
    this.queuedWork.delete(committed.result.id);
    this.armTimer();
    this.emitChange();
    return structuredClone(committed.result);
  }

  async toggle(id: string, plan: ScriptSchedulePlan): Promise<ScriptScheduleConfig> {
    await this.ensureReadyForRead();
    if (this.closed) throw new Error("脚本定时引擎已关闭。");

    const committed = await this.store.transaction((records) => {
      const index = records.findIndex((item) => item.config.id === id);
      if (index < 0) throw new Error("脚本定时任务不存在。");
      const nowMs = this.now();
      const nowIso = formatUtcIso(nowMs);
      const current = records[index]!;
      const nextConfig: ScriptScheduleConfig = {
        ...current.config,
        plan,
        revision: Math.min(999999, current.config.revision + 1),
        updatedAt: nowIso,
      };
      const nextAt = plan === "active" ? computeNextScriptRunAt(nextConfig.trigger, nowMs) : null;
      records[index] = normalizeStoredRecord({
        ...current,
        config: nextConfig,
        nextAt,
      });
      return nextConfig;
    });

    this.commitRecords(committed.records);
    if (plan === "paused") {
      this.queuedWork.delete(id);
    }
    this.armTimer();
    this.emitChange();
    return structuredClone(committed.result);
  }

  async delete(id: string): Promise<{ deletedId: string }> {
    await this.ensureReadyForRead();
    if (this.closed) throw new Error("脚本定时引擎已关闭。");

    this.queuedWork.delete(id);
    this.activeControllers.get(id)?.abort();

    const committed = await this.store.transaction((records) => {
      const index = records.findIndex((item) => item.config.id === id);
      if (index < 0) throw new Error("脚本定时任务不存在。");
      records.splice(index, 1);
      return id;
    });

    this.commitRecords(committed.records);
    this.armTimer();
    this.emitChange();
    return { deletedId: committed.result };
  }

  async runNow(
    id: string,
    options: { suppressEscalation?: boolean } = {},
  ): Promise<{ run: ScheduleRun; meta: ScriptRunMeta }> {
    await this.ensureReadyForRead();
    if (this.closed) throw new Error("脚本定时引擎已关闭。");

    const exists = this.records.some((item) => item.config.id === id);
    if (!exists) throw new Error("脚本定时任务不存在。");
    if (this.runningTasks.has(id)) {
      throw new Error("该脚本任务正在运行中，请等待当前轮次结束后再试。");
    }

    const scheduledAtIso = formatUtcIso(this.now());
    let runResult: { run: ScheduleRun; meta: ScriptRunMeta } | null = null;
    const tracked = this.executeRun(id, "manual", scheduledAtIso, options.suppressEscalation === true).then(
      (res) => {
        runResult = res;
      },
    );
    const guard = tracked.finally(() => {
      this.inFlightRuns.delete(guard);
    });
    this.inFlightRuns.add(guard);
    await guard;

    if (!runResult) {
      throw new Error("脚本试跑被中止或任务已删除。");
    }
    return runResult;
  }

  async close(): Promise<void> {
    this.closed = true;
    this.closeController.abort();
    this.queuedWork.clear();
    if (this.timer !== undefined) {
      this.timers.clearTimeout(this.timer);
      this.timer = undefined;
    }
    for (const controller of this.activeControllers.values()) {
      controller.abort();
    }
    this.activeControllers.clear();
    this.listeners.clear();
    if (this.inFlightRuns.size > 0) {
      await Promise.allSettled([...this.inFlightRuns]);
    }
    if (this.pendingFlushPromise) {
      await this.pendingFlushPromise.catch(() => undefined);
    }
    if (this.recoveryInFlight) {
      await this.recoveryInFlight.catch(() => undefined);
    }
  }

  private commitRecords(records: StoredScriptRecord[]): void {
    this.records = records;
    this.commitVersion += 1;
    this.initialized = true;
    this.loadError = null;
    this.storeBackoffMs = 0;
  }

  private recordBackgroundError(error: unknown): void {
    if (this.closed) return;
    this.loadError = error instanceof Error && error.message ? error.message : "脚本存储读写异常。";
    this.advanceStoreBackoff();
    this.emitChange();
    this.armTimer(this.storeBackoffMs);
  }

  private isLeaseValid(
    taskId: string,
    leaseToken: string,
    expectedLeaseSig: string,
    requireActive: boolean,
  ): boolean {
    if (this.closed) return false;
    const current = this.records.find((item) => item.config.id === taskId);
    if (!current || current.instanceToken !== leaseToken) return false;
    if (requireActive && current.config.plan !== "active") return false;
    if (taskExecutionLeaseSignature(current.config) !== expectedLeaseSig) return false;
    return true;
  }

  private enqueueTaskWork(taskId: string, item: QueuedTaskWork): void {
    const queue = this.queuedWork.get(taskId) ?? [];
    if (queue.length >= MAX_QUEUED_WORK_PER_TASK) return;
    const itemMs = Date.parse(item.scheduledAt);
    let insertIdx = queue.length;
    for (let i = 0; i < queue.length; i += 1) {
      if (itemMs < Date.parse(queue[i]!.scheduledAt)) {
        insertIdx = i;
        break;
      }
    }
    queue.splice(insertIdx, 0, item);
    this.queuedWork.set(taskId, queue);
  }

  private releaseTaskLock(taskId: string): void {
    this.runningTasks.delete(taskId);
    if (this.closed) return;

    const current = this.records.find((item) => item.config.id === taskId);
    if (!current || current.config.plan !== "active") {
      this.queuedWork.delete(taskId);
      return;
    }

    const queue = this.queuedWork.get(taskId);
    while (queue && queue.length > 0) {
      const nextItem = queue.shift()!;
      if (queue.length === 0) {
        this.queuedWork.delete(taskId);
      }
      if (nextItem.instanceToken !== current.instanceToken) continue;
      if (nextItem.kind === "review") {
        this.dispatchMisfireReviewAlert(nextItem.review);
      } else {
        this.dispatchScheduledTrigger(taskId, nextItem.scheduledAt);
      }
      return;
    }
  }

  private async recoverOnStartup(): Promise<void> {
    const startCommitVersion = this.commitVersion;
    const hadLoadError = this.loadError !== null;
    const safe = await this.store.listSafe();
    if (safe.error) {
      if (this.commitVersion === startCommitVersion) {
        this.records = [];
        this.initialized = true;
        this.loadError = safe.error;
        this.advanceStoreBackoff();
        this.armTimer(this.storeBackoffMs);
        this.emitChange();
      }
      return;
    }

    const nowMs = this.now();
    let needsPersist = false;
    for (const record of safe.items) {
      if (record.config.plan === "active") {
        const nextMs = record.nextAt ? Date.parse(record.nextAt) : Number.NaN;
        if (!Number.isFinite(nextMs) || nextMs <= nowMs) {
          needsPersist = true;
          break;
        }
      } else if (record.nextAt !== null) {
        needsPersist = true;
        break;
      }
    }

    const latestRunsToDispatch: DueTriggerItem[] = [];
    const misfireReviews: MisfireReviewPending[] = [];

    if (needsPersist && !this.closed) {
      try {
        const committed = await this.store.transaction((records) => {
          const recoveryNowMs = this.now();
          const recoveryNowIso = formatUtcIso(recoveryNowMs);
          for (let i = 0; i < records.length; i += 1) {
            const record = records[i]!;
            if (record.config.plan !== "active") {
              if (record.nextAt !== null) {
                records[i] = normalizeStoredRecord({ ...record, nextAt: null });
              }
              continue;
            }
            const dueMs = record.nextAt ? Date.parse(record.nextAt) : Number.NaN;
            if (!Number.isFinite(dueMs)) {
              records[i] = normalizeStoredRecord({
                ...record,
                nextAt: computeNextScriptRunAt(record.config.trigger, recoveryNowMs),
              });
              continue;
            }
            if (dueMs > recoveryNowMs) continue;

            const nextFuture = computeNextScriptRunAt(
              record.config.trigger,
              Math.max(recoveryNowMs, dueMs),
            );
            const lateMs = recoveryNowMs - dueMs;
            const graceMs = record.config.policy.grace_s * 1000;

            if (lateMs <= graceMs) {
              records[i] = normalizeStoredRecord({ ...record, nextAt: nextFuture });
              latestRunsToDispatch.push({ id: record.config.id, dueAt: record.nextAt! });
              continue;
            }

            if (record.config.policy.misfire === "latest") {
              const latestSlot = computeLatestDueSlotAt(record.config.trigger, dueMs, recoveryNowMs);
              records[i] = normalizeStoredRecord({ ...record, nextAt: nextFuture });
              latestRunsToDispatch.push({ id: record.config.id, dueAt: latestSlot });
              continue;
            }

            if (record.config.policy.misfire === "review") {
              const slotIso = ensureUniqueSlotTimestamp(record.runs, record.nextAt!);
              const run: ScheduleRun = {
                id: `scr-${randomUUID().slice(0, 8)}`,
                attempt: 1,
                origin: "scheduled",
                scheduled_at: slotIso,
                started_at: null,
                ended_at: recoveryNowIso,
                state: "skipped",
                health: "warning",
                code: "MISFIRE_REVIEW_REQUIRED",
              };
              const meta: ScriptRunMeta = {
                exitCode: null,
                durationMs: 0,
                summary: "计划逾期超过宽限期，按策略跳过执行并需人工核对",
              };
              records[i] = normalizeStoredRecord({
                ...record,
                nextAt: nextFuture,
                runs: [run, ...record.runs],
                runMetaByKey: {
                  ...record.runMetaByKey,
                  [scriptRunMetaKey(run)]: meta,
                },
              });
              misfireReviews.push({
                taskId: record.config.id,
                instanceToken: record.instanceToken,
                run,
                meta,
              });
              continue;
            }

            const slotIso = ensureUniqueSlotTimestamp(record.runs, record.nextAt!);
            const run: ScheduleRun = {
              id: `scr-${randomUUID().slice(0, 8)}`,
              attempt: 1,
              origin: "scheduled",
              scheduled_at: slotIso,
              started_at: null,
              ended_at: recoveryNowIso,
              state: "skipped",
              health: "na",
              code: "MISFIRE_SKIPPED",
            };
            const meta: ScriptRunMeta = {
              exitCode: null,
              durationMs: 0,
              summary: "计划逾期超过宽限期，按策略跳过补跑",
            };
            records[i] = normalizeStoredRecord({
              ...record,
              nextAt: nextFuture,
              runs: [run, ...record.runs],
              runMetaByKey: {
                ...record.runMetaByKey,
                [scriptRunMetaKey(run)]: meta,
              },
            });
          }
          return true;
        });
        this.commitRecords(committed.records);
      } catch (error) {
        if (this.commitVersion === startCommitVersion) {
          this.records = [];
          this.initialized = true;
          this.loadError = error instanceof Error ? error.message : "无法恢复脚本定时计划。";
          this.advanceStoreBackoff();
          this.armTimer(this.storeBackoffMs);
          this.emitChange();
        }
        return;
      }
    } else if (this.commitVersion === startCommitVersion) {
      this.commitRecords(structuredClone(safe.items));
    }

    this.armTimer();
    if (hadLoadError && this.loadError === null) {
      this.emitChange();
    }

    for (const review of misfireReviews) {
      if (this.closed) break;
      this.dispatchMisfireReviewAlert(review);
    }
    for (const due of latestRunsToDispatch) {
      if (this.closed) break;
      this.dispatchScheduledTrigger(due.id, due.dueAt);
    }
    if (this.paseo) {
      void this.flushPendingDeliveries().catch((error) => {
        this.recordBackgroundError(error);
      });
    }
  }

  private advanceStoreBackoff(): void {
    this.storeBackoffMs =
      this.storeBackoffMs > 0
        ? Math.min(MAX_STORE_BACKOFF_MS, this.storeBackoffMs * 2)
        : INITIAL_STORE_BACKOFF_MS;
  }

  private armTimer(minDelayMs = 0): void {
    if (this.timer !== undefined) {
      this.timers.clearTimeout(this.timer);
      this.timer = undefined;
    }
    if (this.closed) return;

    if (this.loadError !== null) {
      const retryDelay = Math.min(
        MAX_TIMER_DELAY,
        Math.max(minDelayMs, this.storeBackoffMs || INITIAL_STORE_BACKOFF_MS),
      );
      this.timer = this.timers.setTimeout(() => {
        this.timer = undefined;
        void this.start().catch((error) => {
          this.recordBackgroundError(error);
        });
      }, retryDelay);
      unrefTimer(this.timer);
      return;
    }

    let earliestMs = Infinity;
    for (const record of this.records) {
      if (record.config.plan !== "active" || !record.nextAt) continue;
      const ms = Date.parse(record.nextAt);
      if (Number.isFinite(ms) && ms < earliestMs) {
        earliestMs = ms;
      }
    }
    if (!Number.isFinite(earliestMs)) return;

    const rawDelay = Math.max(0, earliestMs - this.now());
    const delayMs = Math.min(MAX_TIMER_DELAY, Math.max(minDelayMs, rawDelay));
    this.timer = this.timers.setTimeout(() => {
      this.timer = undefined;
      void this.onTimerTick().catch((error) => {
        this.recordBackgroundError(error);
      });
    }, delayMs);
    unrefTimer(this.timer);
  }

  private async onTimerTick(): Promise<void> {
    if (this.closed) return;
    const dueTriggers: DueTriggerItem[] = [];
    const misfireReviews: MisfireReviewPending[] = [];
    let mutated = false;

    try {
      const committed = await this.store.transaction((records) => {
        if (this.closed) return false;
        const nowMs = this.now();
        const nowIso = formatUtcIso(nowMs);
        let changed = false;

        for (let i = 0; i < records.length; i += 1) {
          const record = records[i]!;
          if (record.config.plan !== "active" || !record.nextAt) continue;
          const dueMs = Date.parse(record.nextAt);
          if (!Number.isFinite(dueMs) || dueMs > nowMs) continue;

          changed = true;
          const nextFuture = computeNextScriptRunAt(record.config.trigger, Math.max(nowMs, dueMs));
          const lateMs = nowMs - dueMs;
          const graceMs = record.config.policy.grace_s * 1000;

          if (lateMs <= graceMs) {
            dueTriggers.push({ id: record.config.id, dueAt: record.nextAt });
            records[i] = normalizeStoredRecord({ ...record, nextAt: nextFuture });
            continue;
          }

          if (record.config.policy.misfire === "latest") {
            const latestSlot = computeLatestDueSlotAt(record.config.trigger, dueMs, nowMs);
            dueTriggers.push({ id: record.config.id, dueAt: latestSlot });
            records[i] = normalizeStoredRecord({ ...record, nextAt: nextFuture });
            continue;
          }

          if (record.config.policy.misfire === "review") {
            const slotIso = ensureUniqueSlotTimestamp(record.runs, record.nextAt);
            const run: ScheduleRun = {
              id: `scr-${randomUUID().slice(0, 8)}`,
              attempt: 1,
              origin: "scheduled",
              scheduled_at: slotIso,
              started_at: null,
              ended_at: nowIso,
              state: "skipped",
              health: "warning",
              code: "MISFIRE_REVIEW_REQUIRED",
            };
            const meta: ScriptRunMeta = {
              exitCode: null,
              durationMs: 0,
              summary: "计划逾期超过宽限期，按策略跳过执行并需人工核对",
            };
            records[i] = normalizeStoredRecord({
              ...record,
              nextAt: nextFuture,
              runs: [run, ...record.runs],
              runMetaByKey: {
                ...record.runMetaByKey,
                [scriptRunMetaKey(run)]: meta,
              },
            });
            misfireReviews.push({
              taskId: record.config.id,
              instanceToken: record.instanceToken,
              run,
              meta,
            });
            continue;
          }

          const slotIso = ensureUniqueSlotTimestamp(record.runs, record.nextAt);
          const run: ScheduleRun = {
            id: `scr-${randomUUID().slice(0, 8)}`,
            attempt: 1,
            origin: "scheduled",
            scheduled_at: slotIso,
            started_at: null,
            ended_at: nowIso,
            state: "skipped",
            health: "na",
            code: "MISFIRE_SKIPPED",
          };
          const meta: ScriptRunMeta = {
            exitCode: null,
            durationMs: 0,
            summary: "计划逾期超过宽限期，按策略跳过补跑",
          };
          records[i] = normalizeStoredRecord({
            ...record,
            nextAt: nextFuture,
            runs: [run, ...record.runs],
            runMetaByKey: {
              ...record.runMetaByKey,
              [scriptRunMetaKey(run)]: meta,
            },
          });
        }
        return changed;
      });

      this.commitRecords(committed.records);
      mutated = committed.result;
    } catch (error) {
      this.recordBackgroundError(error);
      return;
    }

    this.armTimer();
    if (mutated) {
      this.emitChange();
    }

    for (const review of misfireReviews) {
      if (this.closed) break;
      this.dispatchMisfireReviewAlert(review);
    }
    for (const due of dueTriggers) {
      if (this.closed) break;
      this.dispatchScheduledTrigger(due.id, due.dueAt);
    }
  }

  private dispatchMisfireReviewAlert(review: MisfireReviewPending): void {
    const taskPromise = this.handleMisfireReviewAlert(review)
      .catch((error) => {
        this.recordBackgroundError(error);
      })
      .finally(() => {
        this.inFlightRuns.delete(taskPromise);
      });
    this.inFlightRuns.add(taskPromise);
  }

  private async handleMisfireReviewAlert(review: MisfireReviewPending): Promise<void> {
    if (this.closed) return;
    if (this.runningTasks.has(review.taskId)) {
      this.enqueueTaskWork(review.taskId, {
        kind: "review",
        instanceToken: review.instanceToken,
        scheduledAt: review.run.scheduled_at,
        review,
      });
      return;
    }

    const current = this.records.find(
      (item) => item.config.id === review.taskId && item.instanceToken === review.instanceToken,
    );
    if (!current || current.config.plan !== "active") return;

    const startedConfig = structuredClone(current.config);
    const startSig = taskExecutionLeaseSignature(startedConfig);
    const runKey = scriptRunMetaKey(review.run);
    this.runningTasks.add(review.taskId);

    try {
      const nowMs = this.now();
      const decision = decideScriptEscalation({
        prev: current.escalationState,
        run: review.run,
        recoveryThreshold: startedConfig.recoveryThreshold,
        cooldownSeconds: startedConfig.policy.cooldown_s,
        nowMs,
        notifyPolicy: startedConfig.policy.notify,
      });

      const updatedMeta: ScriptRunMeta = { ...review.meta };
      let nextState = { ...decision.nextState };
      let sendCommitted = false;
      let committedMessageId: string | undefined;

      if (decision.decision === "suppressed_cooldown") {
        updatedMeta.escalationStatus = "suppressed";
      } else if (
        (decision.decision === "opened" ||
          decision.decision === "escalated" ||
          decision.decision === "recovered") &&
        decision.eventKind !== null
      ) {
        const messageId =
          current.escalationState.pendingDelivery?.messageId ?? randomUUID();
        committedMessageId = messageId;
        const deliveredResult = await this.deliverEscalation({
          config: startedConfig,
          run: review.run,
          meta: updatedMeta,
          trackerState: decision.nextState,
          eventKind: decision.eventKind,
          previousCode: current.escalationState.activeIncidentCode,
          messageId,
          alreadyDesktopNotified: false,
          verifyLease: () =>
            this.isLeaseValid(review.taskId, review.instanceToken, startSig, true),
        });
        sendCommitted = deliveredResult.sendCommitted;
        if (deliveredResult.leaseLost && !sendCommitted) return;
        nextState = commitScriptEscalationDelivery(decision.nextState, {
          eventKind: decision.eventKind,
          severity: decision.severity,
          anomalyCode: decision.anomalyCode,
          delivered: deliveredResult.delivered,
          nowIso: formatUtcIso(this.now()),
          agentId: deliveredResult.agentId,
          botId: deliveredResult.botId,
          dedicatedAgentId: deliveredResult.dedicatedAgentId,
          incidentAgentId: deliveredResult.incidentAgentId,
          runKey,
          messageId,
          desktopNotified: deliveredResult.desktopNotified,
          targetBotId: startedConfig.escalation.botId,
          sessionMode: resolveScriptEscalationSessionMode(startedConfig.escalation),
        });
      }

      if (this.closed && !sendCommitted) return;
      const committed = await this.store.transaction((records) => {
        const idx = records.findIndex(
          (item) =>
            item.config.id === review.taskId &&
            item.instanceToken === review.instanceToken,
        );
        if (idx < 0) return false;
        const rec = records[idx]!;
        const sameLease =
          rec.config.plan === "active" &&
          taskExecutionLeaseSignature(rec.config) === startSig;
        if (!sameLease && !sendCommitted) return false;
        const sameTarget = isSameEscalationTarget(rec.config, startedConfig);
        let settledState = rec.escalationState;
        if (sameLease || (sendCommitted && sameTarget)) {
          settledState = nextState;
        } else if (
          sendCommitted &&
          committedMessageId &&
          rec.escalationState.pendingDelivery?.messageId === committedMessageId
        ) {
          settledState = { ...rec.escalationState, pendingDelivery: null };
        }
        records[idx] = normalizeStoredRecord({
          ...rec,
          runMetaByKey: {
            ...rec.runMetaByKey,
            [runKey]: updatedMeta,
          },
          escalationState: settledState,
        });
        return true;
      });
      if (committed.result) {
        this.commitRecords(committed.records);
        this.emitChange();
      }
    } finally {
      this.releaseTaskLock(review.taskId);
    }
  }

  private dispatchScheduledTrigger(taskId: string, dueAt: string): void {
    const taskPromise = this.handleScheduledTrigger(taskId, dueAt)
      .catch((error) => {
        this.recordBackgroundError(error);
      })
      .finally(() => {
        this.inFlightRuns.delete(taskPromise);
      });
    this.inFlightRuns.add(taskPromise);
  }

  private async handleScheduledTrigger(taskId: string, dueAt: string): Promise<void> {
    if (this.closed) return;
    const current = this.records.find((item) => item.config.id === taskId);
    if (!current || current.config.plan !== "active") return;

    if (this.runningTasks.has(taskId)) {
      if (current.config.policy.overlap === "queue") {
        this.enqueueTaskWork(taskId, {
          kind: "run",
          instanceToken: current.instanceToken,
          scheduledAt: dueAt,
        });
        return;
      }
      await this.recordOverlapSkippedRun(taskId, current.instanceToken, dueAt);
      return;
    }

    await this.executeRun(taskId, "scheduled", dueAt, false);
  }

  private async recordOverlapSkippedRun(
    taskId: string,
    instanceToken: string,
    dueAt: string,
  ): Promise<void> {
    const nowIso = formatUtcIso(this.now());
    const runId = `scr-${randomUUID().slice(0, 8)}`;

    const committed = await this.store.transaction((records) => {
      const index = records.findIndex(
        (item) => item.config.id === taskId && item.instanceToken === instanceToken,
      );
      if (index < 0) return false;
      const current = records[index]!;
      const slotIso = ensureUniqueSlotTimestamp(current.runs, dueAt);
      const run: ScheduleRun = {
        id: runId,
        attempt: 1,
        origin: "scheduled",
        scheduled_at: slotIso,
        started_at: null,
        ended_at: nowIso,
        state: "skipped",
        health: "na",
        code: "OVERLAP_SKIPPED",
      };
      const meta: ScriptRunMeta = {
        exitCode: null,
        durationMs: 0,
        summary: "上一轮仍在运行，按防重叠策略跳过本轮",
      };
      records[index] = normalizeStoredRecord({
        ...current,
        runs: [run, ...current.runs],
        runMetaByKey: {
          ...current.runMetaByKey,
          [scriptRunMetaKey(run)]: meta,
        },
      });
      return true;
    });
    if (committed.result) {
      this.commitRecords(committed.records);
      this.emitChange();
    }
  }

  private async executeRun(
    taskId: string,
    origin: ScheduleRunOrigin,
    scheduledAtIso: string,
    suppressEscalation: boolean,
  ): Promise<{ run: ScheduleRun; meta: ScriptRunMeta } | null> {
    const snapshot = this.records.find((item) => item.config.id === taskId);
    if (!snapshot) return null;

    const config = structuredClone(snapshot.config);
    const leaseToken = snapshot.instanceToken;
    const startedLeaseSig = taskExecutionLeaseSignature(config);
    const requireActive = origin === "scheduled";
    const runId = `scr-${randomUUID().slice(0, 8)}`;
    const controller = new AbortController();

    this.runningTasks.add(taskId);
    this.activeControllers.set(taskId, controller);

    const startedAtMs = this.now();
    const startedAtIso = formatUtcIso(startedAtMs);

    try {
      const execResult = await this.runner({
        scheduleId: config.id,
        runId,
        origin,
        scheduledAt: scheduledAtIso,
        command: config.command,
        args: config.args,
        cwd: config.cwd,
        timeoutMs: config.policy.timeout_s * 1000,
        signal: controller.signal,
      });

      if (this.closed || execResult.aborted) {
        return null;
      }

      const currentAfterRun = this.records.find((item) => item.config.id === taskId);
      if (!currentAfterRun || currentAfterRun.instanceToken !== leaseToken) {
        return null;
      }

      const endedAtMs = Math.max(this.now(), startedAtMs);
      const endedAtIso = formatUtcIso(endedAtMs);
      const parsed = parseScriptRunOutput({
        stdout: execResult.stdout,
        exitCode: execResult.exitCode,
        timedOut: execResult.timedOut,
        spawnErrorCode: execResult.spawnErrorCode,
        outputMode: config.outputMode,
        stdoutTruncated: execResult.stdoutTruncated,
        lastLineTruncated: execResult.lastLineTruncated,
      });

      const finalScheduledAt =
        origin === "scheduled"
          ? ensureUniqueSlotTimestamp(currentAfterRun.runs, scheduledAtIso)
          : scheduledAtIso;

      const run: ScheduleRun = {
        id: runId,
        attempt: 1,
        origin,
        scheduled_at: finalScheduledAt,
        started_at: startedAtIso,
        ended_at: endedAtIso,
        state: parsed.state,
        health: parsed.health,
        ...(parsed.code ? { code: parsed.code } : {}),
        ...(parsed.evidence_ref ? { evidence_ref: parsed.evidence_ref } : {}),
        ...(parsed.steps ? { steps: parsed.steps } : {}),
      };
      const runKey = scriptRunMetaKey(run);

      const meta: ScriptRunMeta = {
        exitCode: execResult.exitCode,
        durationMs: Math.max(0, Math.round(execResult.durationMs)),
        ...(parsed.summary ? { summary: parsed.summary } : {}),
        ...(suppressEscalation ? { suppressEscalation: true } : {}),
      };

      let nextEscalationState: ScriptEscalationTrackerState = structuredClone(
        currentAfterRun.escalationState,
      );
      let escalationAttempted = false;
      let sendCommitted = false;
      let committedMessageId: string | undefined;

      const escalationStillValid =
        !suppressEscalation &&
        this.isLeaseValid(taskId, leaseToken, startedLeaseSig, requireActive);

      if (escalationStillValid) {
        const decision = decideScriptEscalation({
          prev: currentAfterRun.escalationState,
          run,
          recoveryThreshold: currentAfterRun.config.recoveryThreshold,
          cooldownSeconds: currentAfterRun.config.policy.cooldown_s,
          nowMs: endedAtMs,
          notifyPolicy: currentAfterRun.config.policy.notify,
        });
        nextEscalationState = { ...decision.nextState };
        escalationAttempted = true;

        if (decision.decision === "suppressed_cooldown") {
          meta.escalationStatus = "suppressed";
        } else if (
          (decision.decision === "opened" ||
            decision.decision === "escalated" ||
            decision.decision === "recovered") &&
          decision.eventKind !== null
        ) {
          const prevPending = currentAfterRun.escalationState.pendingDelivery ?? null;
          const reusePending =
            prevPending !== null &&
            prevPending.eventKind === decision.eventKind &&
            prevPending.anomalyCode === decision.anomalyCode;
          const messageId =
            reusePending && prevPending.messageId ? prevPending.messageId : randomUUID();
          committedMessageId = messageId;
          const alreadyDesktopNotified = reusePending && prevPending.desktopNotified === true;

          const deliveredResult = await this.deliverEscalation({
            config: currentAfterRun.config,
            run,
            meta,
            trackerState: decision.nextState,
            eventKind: decision.eventKind,
            previousCode: currentAfterRun.escalationState.activeIncidentCode,
            messageId,
            alreadyDesktopNotified,
            verifyLease: () =>
              this.isLeaseValid(taskId, leaseToken, startedLeaseSig, requireActive),
          });
          sendCommitted = deliveredResult.sendCommitted;
          if (deliveredResult.leaseLost && !sendCommitted) {
            escalationAttempted = false;
          } else {
            nextEscalationState = commitScriptEscalationDelivery(decision.nextState, {
              eventKind: decision.eventKind,
              severity: decision.severity,
              anomalyCode: decision.anomalyCode,
              delivered: deliveredResult.delivered,
              nowIso: formatUtcIso(this.now()),
              agentId: deliveredResult.agentId,
              botId: deliveredResult.botId,
              dedicatedAgentId: deliveredResult.dedicatedAgentId,
              incidentAgentId: deliveredResult.incidentAgentId,
              runKey,
              messageId,
              desktopNotified: deliveredResult.desktopNotified,
              targetBotId: currentAfterRun.config.escalation.botId,
              sessionMode: resolveScriptEscalationSessionMode(currentAfterRun.config.escalation),
            });
          }
        }
      }

      if (this.closed && !sendCommitted) return null;

      const committed = await this.store.transaction((records) => {
        const index = records.findIndex(
          (item) => item.config.id === taskId && item.instanceToken === leaseToken,
        );
        if (index < 0) return false;
        const current = records[index]!;
        const sameLease =
          (!requireActive || current.config.plan === "active") &&
          taskExecutionLeaseSignature(current.config) === startedLeaseSig;
        const sameTarget = isSameEscalationTarget(current.config, config);
        let settledEscalationState = current.escalationState;
        if (escalationAttempted && (sameLease || (sendCommitted && sameTarget))) {
          settledEscalationState = nextEscalationState;
        } else if (
          sendCommitted &&
          committedMessageId &&
          current.escalationState.pendingDelivery?.messageId === committedMessageId
        ) {
          settledEscalationState = { ...current.escalationState, pendingDelivery: null };
        }
        records[index] = normalizeStoredRecord({
          ...current,
          runs: [run, ...current.runs],
          runMetaByKey: {
            ...current.runMetaByKey,
            [runKey]: meta,
          },
          escalationState: settledEscalationState,
        });
        return true;
      });

      if (committed.result) {
        this.commitRecords(committed.records);
        this.emitChange();
        return { run, meta };
      }
      return null;
    } finally {
      if (this.activeControllers.get(taskId) === controller) {
        this.activeControllers.delete(taskId);
      }
      this.releaseTaskLock(taskId);
      this.armTimer();
    }
  }

  private async deliverEscalation(input: {
    config: ScriptScheduleConfig;
    run: ScheduleRun;
    meta: ScriptRunMeta;
    trackerState: ScriptEscalationTrackerState;
    eventKind: ScriptEscalationEventKind;
    previousCode: string | null;
    messageId: string;
    alreadyDesktopNotified: boolean;
    verifyLease: () => boolean;
  }): Promise<{
    delivered: boolean;
    desktopNotified: boolean;
    leaseLost: boolean;
    sendCommitted: boolean;
    agentId?: string;
    botId?: string;
    dedicatedAgentId?: string | null;
    incidentAgentId?: string | null;
  }> {
    const {
      config,
      run,
      meta,
      trackerState,
      eventKind,
      previousCode,
      messageId,
      alreadyDesktopNotified,
      verifyLease,
    } = input;

    if (!verifyLease()) {
      return {
        delivered: false,
        desktopNotified: alreadyDesktopNotified,
        leaseLost: true,
        sendCommitted: false,
      };
    }

    meta.escalationKind = eventKind;
    const prompt = buildScriptEscalationPrompt({
      config,
      run,
      meta,
      eventKind,
      previousCode,
    });

    const dispatchController = new AbortController();
    const onCloseAbort = () => dispatchController.abort();
    if (this.closeController.signal.aborted) {
      dispatchController.abort();
    } else {
      this.closeController.signal.addEventListener("abort", onCloseAbort, { once: true });
    }
    const deadlineMs = Date.now() + this.dispatchTimeoutMs;
    const deadlineTimer = setTimeout(() => {
      dispatchController.abort();
    }, this.dispatchTimeoutMs);
    unrefTimer(deadlineTimer);

    let botDelivered = false;
    let botTerminalSkip = false;
    let sendCommitted = false;
    let deliveredAgentId: string | undefined;
    let deliveredBotId: string | undefined;
    let nextDedicatedAgentId: string | null | undefined;
    let nextIncidentAgentId: string | null | undefined;
    let desktopNotified = alreadyDesktopNotified;

    type DispatchOutcome =
      | { status: "queued" | "sent" | "failed" | "lease_lost" }
      | { status: "skipped_no_agent"; reason: "thread_gone" | "unauthorized" };

    const upstreamKey = upstreamOwnerKey(config.escalation.botId);
    const upstream = upstreamKey && this.upstream && this.paseo && this.bots?.autonomy
      ? new UpstreamDelivery(this.upstream, config.escalation.botId!, this.paseo) : undefined;
    const available = upstreamKey !== undefined ? !!upstream : !!this.bots?.resolveBotById;
    const rollback = (botId: string, agentId: string, paseo: PaseoApi) =>
      upstream ? upstream.rollback(agentId) : this.bots?.rollbackScheduledThread?.(botId, agentId, paseo);

    const tryDispatchToAgent = async (
      botId: string,
      agentId: string,
    ): Promise<DispatchOutcome> => {
      if (!verifyLease() || this.closed) return { status: "lease_lost" };
      if (dispatchController.signal.aborted) return { status: "failed" };
      if (!this.paseo || !this.bots || !available) {
        return { status: "skipped_no_agent", reason: "unauthorized" };
      }
      try {
        const dispatch = dispatchAuthorizedBotScheduledMessage({
          botId,
          agentId,
          prompt,
          paseo: this.paseo,
          authorizeUpstream: upstream ? () => upstream.authorize(agentId) : undefined,
          resolveBot: () => this.bots!.resolveBotById!(botId),
          autonomy: this.bots.autonomy,
          messageId,
          signal: dispatchController.signal,
          deadlineMs,
          now: Date.now,
          verifyLease,
          requireNonUnattended: true,
          onBeforeSend: () => {
            sendCommitted = true;
          },
        });
        const raced = await raceWithAbort(dispatch, dispatchController.signal);
        if (raced.aborted) {
          if (sendCommitted) {
            if (upstream) {
              void dispatch.then(result => result.status === "failed" ? upstream.rollback(agentId) : undefined)
                .catch(() => undefined);
            }
            return { status: "sent" };
          }
          if (!verifyLease() || this.closed) return { status: "lease_lost" };
          return { status: "failed" };
        }
        if (raced.value.status === "queued") {
          return { status: "queued" };
        }
        if (raced.value.status === "aborted") {
          if (sendCommitted) return { status: "sent" };
          if (!verifyLease() || this.closed) return { status: "lease_lost" };
          return { status: "failed" };
        }
        if (raced.value.status === "skipped_no_agent") {
          return {
            status: "skipped_no_agent",
            reason: raced.value.reason ?? "unauthorized",
          };
        }
        return { status: "failed" };
      } catch {
        return { status: sendCommitted ? "sent" : "failed" };
      }
    };

    const tryCreateThread = async (
      botId: string,
      titlePrefix: string,
    ): Promise<{ kind: "created"; agentId: string } | { kind: "skipped_no_agent" | "failed" | "lease_lost" }> => {
      if (!verifyLease() || this.closed) return { kind: "lease_lost" };
      if (dispatchController.signal.aborted) return { kind: "failed" };
      const paseoApi = this.paseo;
      const botsApi = this.bots;
      const createThreadFn = botsApi?.createScheduledThread;
      if (!paseoApi || !botsApi || (!upstream && !createThreadFn)) {
        return { kind: "skipped_no_agent" };
      }
      const title = `${titlePrefix}｜${config.title}`.slice(0, 56);
      try {
        const options = {
          agentId: randomUUID(),
          signal: dispatchController.signal,
          verifyLease,
        };
        const createPromise = upstream ? upstream.create(title, options) : createThreadFn!(botId, title, paseoApi, options);
        const raced = await raceWithAbort(createPromise, dispatchController.signal);
        if (raced.aborted) {
          void createPromise
            .then((late) => {
              if (late?.agentId) {
                return rollback(botId, late.agentId, paseoApi);
              }
              return undefined;
            })
            .catch(() => undefined);
          if (!verifyLease() || this.closed) return { kind: "lease_lost" };
          return { kind: "failed" };
        }
        if (!verifyLease() || this.closed) {
          if (raced.value?.agentId) {
            await rollback(botId, raced.value.agentId, paseoApi)?.catch(() => undefined);
          }
          return { kind: "lease_lost" };
        }
        if (!raced.value?.agentId) return { kind: "skipped_no_agent" };
        return { kind: "created", agentId: raced.value.agentId };
      } catch {
        if (!verifyLease() || this.closed) return { kind: "lease_lost" };
        return { kind: "failed" };
      }
    };

    const recordAttemptOutcome = (
      botId: string,
      agentId: string,
      outcome: DispatchOutcome,
    ): boolean => {
      if (outcome.status === "queued" || outcome.status === "sent") {
        meta.escalatedAgentId = agentId;
        meta.escalatedAt = formatUtcIso(this.now());
        meta.escalationStatus = outcome.status;
        botDelivered = true;
        deliveredAgentId = agentId;
        deliveredBotId = botId;
        return true;
      }
      if (outcome.status === "skipped_no_agent" || outcome.status === "failed") {
        meta.escalationStatus = outcome.status;
      }
      return false;
    };

    try {
      if (config.escalation.kind === "bot" && config.escalation.botId) {
        const botId = config.escalation.botId;
        const sessionMode = resolveScriptEscalationSessionMode(config.escalation);
        meta.escalatedBotId = botId;

        if (!this.paseo || !this.bots || !available) {
          meta.escalationStatus = "skipped_no_agent";
        } else if (sessionMode === "reuse_active") {
          const agentId = await this.resolveBotAgentIdGuarded(botId, dispatchController.signal, upstream);
          if (!verifyLease() || this.closed) {
            return { delivered: false, desktopNotified, leaseLost: true, sendCommitted: false };
          }
          if (dispatchController.signal.aborted) {
            meta.escalationStatus = "failed";
          } else if (agentId) {
            const outcome = await tryDispatchToAgent(botId, agentId);
            if (outcome.status === "lease_lost") {
              return { delivered: false, desktopNotified, leaseLost: true, sendCommitted: false };
            }
            recordAttemptOutcome(botId, agentId, outcome);
          } else {
            meta.escalationStatus = "skipped_no_agent";
          }
        } else if (sessionMode === "dedicated_thread") {
          let targetAgentId = trackerState.dedicatedAgentId ?? null;
          let handled = false;
          if (targetAgentId) {
            const outcome = await tryDispatchToAgent(botId, targetAgentId);
            if (outcome.status === "lease_lost") {
              return { delivered: false, desktopNotified, leaseLost: true, sendCommitted: false };
            }
            if (outcome.status === "skipped_no_agent" && outcome.reason === "thread_gone") {
              nextDedicatedAgentId = null;
              targetAgentId = null;
            } else {
              recordAttemptOutcome(botId, targetAgentId, outcome);
              handled = true;
            }
          }
          if (!handled) {
            const created = await tryCreateThread(botId, "定时巡检");
            if (created.kind === "lease_lost") {
              return { delivered: false, desktopNotified, leaseLost: true, sendCommitted: false };
            }
            if (created.kind === "created") {
              nextDedicatedAgentId = created.agentId;
              const outcome = await tryDispatchToAgent(botId, created.agentId);
              if (outcome.status === "lease_lost" || (upstream && outcome.status !== "queued" && outcome.status !== "sent")) {
                await rollback(botId, created.agentId, this.paseo)?.catch(() => undefined);
                nextDedicatedAgentId = null;
              }
              if (outcome.status === "lease_lost") {
                return {
                  delivered: false,
                  desktopNotified,
                  leaseLost: true,
                  sendCommitted: false,
                };
              }
              recordAttemptOutcome(botId, created.agentId, outcome);
            } else {
              meta.escalationStatus = created.kind;
            }
          }
        } else {
          if (eventKind === "recovered") {
            const recoveryTargetId = trackerState.incidentAgentId ?? null;
            if (!recoveryTargetId) {
              meta.escalationStatus = "skipped_no_agent";
              nextIncidentAgentId = null;
              botTerminalSkip = true;
            } else {
              const outcome = await tryDispatchToAgent(botId, recoveryTargetId);
              if (outcome.status === "lease_lost") {
                return { delivered: false, desktopNotified, leaseLost: true, sendCommitted: false };
              }
              recordAttemptOutcome(botId, recoveryTargetId, outcome);
              if (outcome.status === "skipped_no_agent" && outcome.reason === "thread_gone") {
                nextIncidentAgentId = null;
                botTerminalSkip = true;
              }
            }
          } else {
            let targetAgentId = trackerState.incidentAgentId ?? null;
            let handled = false;
            if (targetAgentId) {
              const outcome = await tryDispatchToAgent(botId, targetAgentId);
              if (outcome.status === "lease_lost") {
                return { delivered: false, desktopNotified, leaseLost: true, sendCommitted: false };
              }
              if (outcome.status === "skipped_no_agent" && outcome.reason === "thread_gone") {
                nextIncidentAgentId = null;
                targetAgentId = null;
              } else {
                recordAttemptOutcome(botId, targetAgentId, outcome);
                handled = true;
              }
            }
            if (!handled) {
              const created = await tryCreateThread(botId, "定时异常");
              if (created.kind === "lease_lost") {
                return { delivered: false, desktopNotified, leaseLost: true, sendCommitted: false };
              }
              if (created.kind === "created") {
                nextIncidentAgentId = created.agentId;
                const outcome = await tryDispatchToAgent(botId, created.agentId);
                if (outcome.status === "lease_lost" || (upstream && outcome.status !== "queued" && outcome.status !== "sent")) {
                  await rollback(botId, created.agentId, this.paseo)?.catch(() => undefined);
                  nextIncidentAgentId = null;
                }
                if (outcome.status === "lease_lost") {
                  return {
                    delivered: false,
                    desktopNotified,
                    leaseLost: true,
                    sendCommitted: false,
                  };
                }
                recordAttemptOutcome(botId, created.agentId, outcome);
              } else {
                meta.escalationStatus = created.kind;
              }
            }
          }
        }
      }

      if (sendCommitted && (this.closed || !verifyLease())) {
        if (botDelivered) {
          return {
            delivered: true,
            desktopNotified,
            leaseLost: false,
            sendCommitted: true,
            agentId: deliveredAgentId,
            botId: deliveredBotId,
            dedicatedAgentId: nextDedicatedAgentId,
            incidentAgentId: nextIncidentAgentId,
          };
        }
        return {
          delivered: false,
          desktopNotified,
          leaseLost: false,
          sendCommitted: true,
          dedicatedAgentId: nextDedicatedAgentId,
          incidentAgentId: nextIncidentAgentId,
        };
      }

      if (!verifyLease() || this.closed) {
        return { delivered: false, desktopNotified, leaseLost: true, sendCommitted: false };
      }

      let desktopSentNow = false;
      if (config.escalation.notifyDesktop && this.notifications && !alreadyDesktopNotified) {
        const notifyStatus = await this.sendDesktopNotification(
          config,
          run,
          meta,
          eventKind,
          dispatchController.signal,
        );
        desktopSentNow = notifyStatus === "sent";
        if (desktopSentNow) {
          desktopNotified = true;
        }
        if (config.escalation.kind === "none") {
          if (desktopSentNow) {
            meta.escalationStatus = "notified_only";
            meta.escalatedAt = formatUtcIso(this.now());
          } else if (notifyStatus === "suppressed") {
            meta.escalationStatus = "suppressed";
          } else {
            meta.escalationStatus = "failed";
          }
        } else if (!botDelivered && meta.escalationStatus === "skipped_no_agent" && desktopSentNow) {
          meta.escalationStatus = "notified_only";
          meta.escalatedAt = formatUtcIso(this.now());
        }
      } else if (config.escalation.kind === "none" && !alreadyDesktopNotified) {
        meta.escalationStatus = "suppressed";
      }

      const delivered =
        config.escalation.kind === "bot"
          ? botDelivered || botTerminalSkip
          : config.escalation.notifyDesktop
            ? desktopNotified
            : true;

      return {
        delivered,
        desktopNotified,
        leaseLost: false,
        sendCommitted,
        agentId: deliveredAgentId,
        botId: deliveredBotId,
        dedicatedAgentId: nextDedicatedAgentId,
        incidentAgentId: nextIncidentAgentId,
      };
    } finally {
      clearTimeout(deadlineTimer);
      this.closeController.signal.removeEventListener("abort", onCloseAbort);
    }
  }

  private flushPendingDeliveries(): Promise<void> {
    if (this.closed || !this.paseo) return Promise.resolve();
    if (this.pendingFlushPromise) return this.pendingFlushPromise;
    const task = this.runPendingDeliveryFlush()
      .catch((error) => {
        this.recordBackgroundError(error);
      })
      .finally(() => {
        if (this.pendingFlushPromise === task) {
          this.pendingFlushPromise = null;
        }
      });
    this.pendingFlushPromise = task;
    return task;
  }

  private async runPendingDeliveryFlush(): Promise<void> {
    await this.start();
    if (this.closed || !this.paseo) return;

    const candidateIds = this.records
      .filter(
        (record) =>
          record.escalationState.pendingDelivery !== null &&
          record.escalationState.pendingDelivery !== undefined,
      )
      .map((record) => record.config.id);

    for (const taskId of candidateIds) {
      if (this.closed || !this.paseo) break;
      if (this.runningTasks.has(taskId)) continue;

      this.runningTasks.add(taskId);
      try {
        const candidate = this.records.find((record) => record.config.id === taskId);
        const pending = candidate?.escalationState.pendingDelivery;
        if (!candidate || !pending) continue;

        const startedConfig = structuredClone(candidate.config);
        const leaseToken = candidate.instanceToken;
        const startSig = taskExecutionLeaseSignature(startedConfig);
        const currentSessionMode = resolveScriptEscalationSessionMode(startedConfig.escalation);
        const targetRun = pending.runKey
          ? candidate.runs.find((item) => scriptRunMetaKey(item) === pending.runKey)
          : undefined;
        const targetRunMeta = targetRun
          ? candidate.runMetaByKey[scriptRunMetaKey(targetRun)]
          : undefined;
        const effectivePendingBotId = pending.targetBotId ?? targetRunMeta?.escalatedBotId;
        const targetMismatch =
          effectivePendingBotId !== startedConfig.escalation.botId ||
          (pending.sessionMode !== undefined && resolveScriptEscalationSessionMode(pending) !== currentSessionMode);
        const needsClearOnly =
          startedConfig.plan !== "active" ||
          startedConfig.policy.notify === "silent" ||
          startedConfig.escalation.kind !== "bot" ||
          !startedConfig.escalation.botId ||
          targetMismatch;

        if (needsClearOnly || !targetRun) {
          await this.clearStalePendingDelivery(
            taskId,
            leaseToken,
            pending.runKey,
            targetMismatch && Boolean(startedConfig.escalation.botId),
          );
          continue;
        }

        const runKey = scriptRunMetaKey(targetRun);
        const baseMeta: ScriptRunMeta = candidate.runMetaByKey[runKey]
          ? { ...candidate.runMetaByKey[runKey]! }
          : { exitCode: null, durationMs: 0 };
        const messageId = pending.messageId ?? randomUUID();

        const deliveredResult = await this.deliverEscalation({
          config: startedConfig,
          run: targetRun,
          meta: baseMeta,
          trackerState: candidate.escalationState,
          eventKind: pending.eventKind,
          previousCode: candidate.escalationState.activeIncidentCode,
          messageId,
          alreadyDesktopNotified: pending.desktopNotified === true,
          verifyLease: () => {
            if (!this.isLeaseValid(taskId, leaseToken, startSig, true)) return false;
            const latest = this.records.find((item) => item.config.id === taskId);
            const curPending = latest?.escalationState.pendingDelivery;
            if (!curPending || curPending.runKey !== runKey) return false;
            if (curPending.messageId !== undefined && curPending.messageId !== messageId) return false;
            return true;
          },
        });

        if (
          (this.closed && !deliveredResult.sendCommitted) ||
          (deliveredResult.leaseLost && !deliveredResult.sendCommitted)
        ) {
          continue;
        }

        const committed = await this.store.transaction((records) => {
          const idx = records.findIndex(
            (item) => item.config.id === taskId && item.instanceToken === leaseToken,
          );
          if (idx < 0) return false;
          const current = records[idx]!;
          const curPending = current.escalationState.pendingDelivery;
          if (!curPending || curPending.runKey !== runKey) return false;
          if (curPending.messageId !== undefined && curPending.messageId !== messageId) return false;

          const sameLease =
            current.config.plan === "active" &&
            taskExecutionLeaseSignature(current.config) === startSig;
          if (!sameLease && !deliveredResult.sendCommitted) return false;

          const sameTarget = isSameEscalationTarget(current.config, startedConfig);
          const nextState =
            sameLease || (deliveredResult.sendCommitted && sameTarget)
              ? commitScriptEscalationDelivery(current.escalationState, {
                  eventKind: pending.eventKind,
                  severity: pending.severity,
                  anomalyCode: pending.anomalyCode,
                  delivered: deliveredResult.delivered,
                  nowIso: formatUtcIso(this.now()),
                  agentId: deliveredResult.agentId,
                  botId: deliveredResult.botId,
                  dedicatedAgentId: deliveredResult.dedicatedAgentId,
                  incidentAgentId: deliveredResult.incidentAgentId,
                  runKey,
                  messageId,
                  desktopNotified: deliveredResult.desktopNotified,
                  targetBotId: startedConfig.escalation.botId,
                  sessionMode: currentSessionMode,
                })
              : { ...current.escalationState, pendingDelivery: null };
          records[idx] = normalizeStoredRecord({
            ...current,
            runMetaByKey: {
              ...current.runMetaByKey,
              [runKey]: baseMeta,
            },
            escalationState: nextState,
          });
          return true;
        });
        if (committed.result) {
          this.commitRecords(committed.records);
          this.emitChange();
        }
      } finally {
        this.releaseTaskLock(taskId);
      }
    }
  }

  private async clearStalePendingDelivery(
    taskId: string,
    leaseToken: string,
    expectedRunKey: string | undefined,
    resetIncidentOnMismatch = false,
  ): Promise<void> {
    if (this.closed) return;
    const committed = await this.store.transaction((records) => {
      const idx = records.findIndex(
        (item) => item.config.id === taskId && item.instanceToken === leaseToken,
      );
      if (idx < 0) return false;
      const current = records[idx]!;
      if (!current.escalationState.pendingDelivery) return false;
      if (
        expectedRunKey !== undefined &&
        current.escalationState.pendingDelivery.runKey !== expectedRunKey
      ) {
        return false;
      }
      const nextState = resetIncidentOnMismatch
        ? (() => {
            const {
              dedicatedAgentId: _dropDedicated,
              incidentAgentId: _dropIncident,
              ...restState
            } = current.escalationState;
            return {
              ...restState,
              activeIncidentCode: null,
              activeSeverity: null,
              consecutiveOkCount: 0,
              lastEscalatedAgentId: null,
              lastEscalatedBotId: null,
              pendingDelivery: null,
            };
          })()
        : {
            ...current.escalationState,
            pendingDelivery: null,
          };
      records[idx] = normalizeStoredRecord({
        ...current,
        escalationState: nextState,
      });
      return true;
    });
    if (committed.result) {
      this.commitRecords(committed.records);
      this.emitChange();
    }
  }

  private async resolveBotAgentIdGuarded(
    botId: string,
    signal: AbortSignal,
    upstream?: UpstreamDelivery,
  ): Promise<string | undefined> {
    if (!this.bots || signal.aborted) return undefined;
    try {
      const lookup = async (): Promise<string | undefined> => {
        if (upstream) return upstream.activeAgent(signal);
        if (this.bots?.resolveTargetAgentForRun) {
          const resolved = await this.bots.resolveTargetAgentForRun(botId);
          if (resolved?.agentId) return resolved.agentId;
        }
        if (this.bots?.resolveActiveAgentForBot) {
          const bot = await this.bots.resolveActiveAgentForBot(botId);
          if (bot?.activeAgentId) return bot.activeAgentId;
        }
        return undefined;
      };
      const outcome = await raceWithAbort(lookup(), signal);
      return outcome.aborted ? undefined : outcome.value;
    } catch {
      return undefined;
    }
  }

  private async sendDesktopNotification(
    config: ScriptScheduleConfig,
    run: ScheduleRun,
    meta: ScriptRunMeta,
    eventKind: ScriptEscalationEventKind,
    signal: AbortSignal,
  ): Promise<"sent" | "suppressed" | "failed"> {
    if (!this.notifications || signal.aborted) return "suppressed";
    const prefix =
      eventKind === "recovered" ? "已恢复" : eventKind === "escalated" ? "异常升级" : "新异常";
    const title = `定时脚本 · ${prefix}：${config.title}`;
    const body = meta.summary ?? (run.code ? `原因码：${run.code}` : `状态：${run.state}`);
    try {
      const outcome = await raceWithAbort(
        this.notifications.send({
          title,
          body,
          key: `script-schedule:${config.id}:${run.id}:${eventKind}`,
          open: meta.escalatedAgentId
            ? { type: "agent", agentId: meta.escalatedAgentId }
            : { type: "screen", screenId: SCHEDULES_SCREEN_ID },
        }),
        signal,
      );
      if (outcome.aborted) return "failed";
      const result = outcome.value;
      if (result && result.status && result.status !== "sent") {
        return "suppressed";
      }
      return "sent";
    } catch {
      return "failed";
    }
  }

  private emitChange(): void {
    if (this.closed) return;
    for (const listener of [...this.listeners]) {
      try {
        listener();
      } catch {
        continue;
      }
    }
  }
}

export function createScriptEngine(options?: ScriptEngineOptions): ScriptEngine {
  return new ScriptEngine(options);
}
