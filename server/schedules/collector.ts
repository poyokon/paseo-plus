import { randomUUID } from "node:crypto";
import { constants, watch, type FSWatcher } from "node:fs";
import { lstat, open, opendir, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import {
  ScheduleFeedPayloadSchema,
  ScheduleTaskSchema,
  type ScheduleFeedPayload,
  type ScheduleRun,
  type ScheduleRunState,
  type ScheduleStepRun,
  type ScheduleTask,
} from "../../shared/schedules";
import {
  TERMINAL_STATES,
  fromPaseoScheduleRecord,
  parseCron,
  validateScheduleSnapshot,
} from "../../shared/schedules-model";
import { formatDisplayPath } from "../data-dir";

export const DEFAULT_SOURCE_DIR_LABEL = "~/.paseo/schedules";
export const DEFAULT_POLL_INTERVAL_MS = 60_000;
export const DEFAULT_DEBOUNCE_MS = 150;
export const MAX_SCHEDULE_FILE_BYTES = 16 * 1024 * 1024;
export const MAX_SCHEDULE_TOTAL_BYTES = 48 * 1024 * 1024;
export const MAX_SCHEDULE_FILES = 500;
export const MAX_DIR_ENTRIES = 2_000;
export const MAX_EVICTED_TERMINALS_PER_TASK = 512;

const READ_CHUNK_BYTES = 64 * 1024;
const SCHEDULE_FILE_PATTERN = /^[0-9a-f]{8}\.json$/i;
const TERMINAL_STATE_SET = new Set<ScheduleRunState>(TERMINAL_STATES);
const SAFE_OPEN_FLAGS =
  constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);

export type ScheduleFeedListener = (payload: ScheduleFeedPayload) => void | Promise<void>;

export interface ReadableFileHandle {
  stat(): Promise<{ isFile(): boolean; size: number }>;
  read(
    buffer: Buffer,
    offset: number,
    length: number,
    position: number | null,
  ): Promise<{ bytesRead: number }>;
  close(): Promise<void>;
}

export type OpenFileFn = (filePath: string, flags: number) => Promise<ReadableFileHandle>;

export interface ScheduleCollectorOptions {
  schedulesDir?: string;
  trustedRootDir?: string;
  sourceDirLabel?: string;
  now?: () => number;
  pollIntervalMs?: number;
  debounceMs?: number;
  enableWatch?: boolean;
  maxFileBytes?: number;
  maxTotalBytes?: number;
  maxFiles?: number;
  maxDirEntries?: number;
  maxEvictedTerminalsPerTask?: number;
  openFile?: OpenFileFn;
}

export interface ReadNowOptions {
  resetBaseline?: boolean;
}

export interface SubscribeOptions {
  forceRefresh?: boolean;
}

interface SubscriberState {
  inFlight: boolean;
  pending: ScheduleFeedPayload | null;
  closed: boolean;
  enqueue: (payload: ScheduleFeedPayload) => void;
  dispose: () => void;
}

interface DirIdentity {
  dev: number;
  ino: number;
}

interface VerifiedDirOk {
  ok: true;
  exists: true;
  realPath: string;
  identity: DirIdentity;
}

interface VerifiedDirMissing {
  ok: true;
  exists: false;
}

interface VerifiedDirError {
  ok: false;
  error: string;
}

type VerifyDirResult = VerifiedDirOk | VerifiedDirMissing | VerifiedDirError;

interface ScanSuccess {
  ok: true;
  dirExists: boolean;
  verifiedDir?: VerifiedDirOk;
  tasks: ScheduleTask[];
  skippedFiles: number;
  incompleteOpenCount: number;
}

interface ScanFailure {
  ok: false;
  dirExists: boolean;
  verifiedDir?: VerifiedDirOk;
  error: string;
  skippedFiles: number;
  incompleteOpenCount: number;
}

type ScanOutcome = ScanSuccess | ScanFailure;

interface TerminalRunRecord {
  state: ScheduleRunState;
  scheduledAtMs: number;
  startedAtMs: number | null;
  endedAtMs: number | null;
  stepStates: Map<string, ScheduleRunState>;
}

interface ScanRequest {
  pushFreshness: boolean;
  forceBroadcast: boolean;
  resetBaseline: boolean;
}

export function resolveDefaultSchedulesDir(home = homedir()): string {
  const paseoHome = process.env.PASEO_HOME?.trim();
  return join(paseoHome || join(home, ".paseo"), "schedules");
}

function resolveSourceDirLabel(options: ScheduleCollectorOptions, schedulesDir: string): string {
  if (options.sourceDirLabel?.trim()) {
    return options.sourceDirLabel.trim().slice(0, 200);
  }
  if (!options.schedulesDir && process.env.PASEO_HOME?.trim()) {
    return formatDisplayPath(schedulesDir).slice(0, 200) || DEFAULT_SOURCE_DIR_LABEL;
  }
  return DEFAULT_SOURCE_DIR_LABEL;
}

function formatUtcIso(nowMs: number): string {
  const safeMs = Number.isFinite(nowMs) ? nowMs : Date.now();
  return new Date(safeMs).toISOString().replace(/\.000Z$/, "Z");
}

function errnoCode(error: unknown): string | undefined {
  if (typeof error === "object" && error !== null && "code" in error) {
    const code = (error as { code?: unknown }).code;
    return typeof code === "string" ? code : undefined;
  }
  return undefined;
}

function payloadContentSignature(payload: ScheduleFeedPayload): string {
  return JSON.stringify({
    datasetKind: payload.datasetKind,
    sourceDirLabel: payload.sourceDirLabel,
    error: payload.error ?? null,
    tasks: payload.tasks,
    planFirstObserved: payload.planFirstObserved ?? null,
    skippedFiles: payload.skippedFiles ?? 0,
    manualAnnotationKeys: payload.manualAnnotationKeys ?? null,
  });
}

function maxScheduledMs(runs: readonly ScheduleRun[]): number {
  let max = -Infinity;
  for (const run of runs) {
    const ts = Date.parse(run.scheduled_at);
    if (ts > max) max = ts;
  }
  return max;
}

function runAttemptKey(run: Pick<ScheduleRun, "id" | "attempt">): string {
  return `${run.id}#${run.attempt}`;
}

function checkStepMonotonicity(
  taskId: string,
  runKey: string,
  prevSteps: readonly ScheduleStepRun[] | undefined,
  nextSteps: readonly ScheduleStepRun[] | undefined,
): string | null {
  if (!prevSteps || prevSteps.length === 0) return null;
  const nextById = new Map((nextSteps ?? []).map((step) => [step.id, step]));
  for (const prevStep of prevSteps) {
    const nextStep = nextById.get(prevStep.id);
    if (!nextStep) continue;
    if (TERMINAL_STATE_SET.has(prevStep.state)) {
      if (!TERMINAL_STATE_SET.has(nextStep.state)) {
        return `检测到步骤终态退回运行态（${taskId} / ${runKey} / ${prevStep.id}），已保留上次可信快照。`;
      }
      if (nextStep.state !== prevStep.state) {
        return `检测到步骤终态异常变更（${taskId} / ${runKey} / ${prevStep.id}），已保留上次可信快照。`;
      }
    }
    if (
      prevStep.started_at &&
      (!nextStep.started_at || Date.parse(nextStep.started_at) < Date.parse(prevStep.started_at))
    ) {
      return `检测到步骤开始时间倒退（${taskId} / ${runKey} / ${prevStep.id}），已保留上次可信快照。`;
    }
    if (
      prevStep.ended_at &&
      (!nextStep.ended_at || Date.parse(nextStep.ended_at) < Date.parse(prevStep.ended_at))
    ) {
      return `检测到步骤结束时间倒退（${taskId} / ${runKey} / ${prevStep.id}），已保留上次可信快照。`;
    }
  }
  return null;
}

function checkEvictedTerminals(
  evictedTerminalsByTask: ReadonlyMap<string, ReadonlyMap<string, TerminalRunRecord>>,
  nextTasks: readonly ScheduleTask[],
): string | null {
  for (const nextTask of nextTasks) {
    const evictedMap = evictedTerminalsByTask.get(nextTask.id);
    if (!evictedMap || evictedMap.size === 0) continue;

    for (const nextRun of nextTask.runs) {
      const runKey = runAttemptKey(nextRun);
      const recorded = evictedMap.get(runKey);
      if (!recorded) continue;

      if (TERMINAL_STATE_SET.has(recorded.state)) {
        if (!TERMINAL_STATE_SET.has(nextRun.state)) {
          return `检测到运行记录终态退回运行态（${nextTask.id} / ${runKey}），已保留上次可信快照。`;
        }
        if (nextRun.state !== recorded.state) {
          return `检测到运行记录终态异常变更（${nextTask.id} / ${runKey}），已保留上次可信快照。`;
        }
      }
      if (Date.parse(nextRun.scheduled_at) < recorded.scheduledAtMs) {
        return `检测到运行计划时间倒退（${nextTask.id} / ${runKey}），已保留上次可信快照。`;
      }
      if (
        recorded.startedAtMs !== null &&
        (!nextRun.started_at || Date.parse(nextRun.started_at) < recorded.startedAtMs)
      ) {
        return `检测到运行开始时间倒退（${nextTask.id} / ${runKey}），已保留上次可信快照。`;
      }
      if (
        recorded.endedAtMs !== null &&
        (!nextRun.ended_at || Date.parse(nextRun.ended_at) < recorded.endedAtMs)
      ) {
        return `检测到运行结束时间倒退（${nextTask.id} / ${runKey}），已保留上次可信快照。`;
      }
      if (recorded.stepStates.size > 0 && nextRun.steps) {
        for (const nextStep of nextRun.steps) {
          const prevStepState = recorded.stepStates.get(nextStep.id);
          if (!prevStepState) continue;
          if (!TERMINAL_STATE_SET.has(nextStep.state)) {
            return `检测到步骤终态退回运行态（${nextTask.id} / ${runKey} / ${nextStep.id}），已保留上次可信快照。`;
          }
          if (nextStep.state !== prevStepState) {
            return `检测到步骤终态异常变更（${nextTask.id} / ${runKey} / ${nextStep.id}），已保留上次可信快照。`;
          }
        }
      }
    }
  }
  return null;
}

function checkMonotonicity(
  prevPayload: ScheduleFeedPayload | null,
  lastTrustedAsOf: string | null,
  evictedTerminalsByTask: ReadonlyMap<string, ReadonlyMap<string, TerminalRunRecord>>,
  nextAsOf: string,
  nextTasks: readonly ScheduleTask[],
): string | null {
  if (lastTrustedAsOf !== null && Date.parse(nextAsOf) < Date.parse(lastTrustedAsOf)) {
    return "检测到采集时间倒退，已保留上次可信快照。";
  }

  const evictedError = checkEvictedTerminals(evictedTerminalsByTask, nextTasks);
  if (evictedError) return evictedError;

  if (!prevPayload) return null;

  const nextTaskMap = new Map(nextTasks.map((task) => [task.id, task]));
  const missingTaskIds: string[] = [];
  for (const prevTask of prevPayload.tasks) {
    if (!nextTaskMap.has(prevTask.id)) {
      missingTaskIds.push(prevTask.id);
    }
  }
  if (missingTaskIds.length > 0) {
    const summary = missingTaskIds.slice(0, 3).join("、");
    const suffix = missingTaskIds.length > 3 ? ` 等 ${missingTaskIds.length} 项` : "";
    return `检测到已存在任务丢失（${summary}${suffix}），已保留上次可信快照。`;
  }

  for (const prevTask of prevPayload.tasks) {
    const nextTask = nextTaskMap.get(prevTask.id)!;
    if (prevTask.runs.length > 0 && nextTask.runs.length === 0) {
      return `检测到任务运行记录异常清空（${prevTask.id}），已保留上次可信快照。`;
    }
    if (prevTask.runs.length > 0 && nextTask.runs.length > 0) {
      if (maxScheduledMs(nextTask.runs) < maxScheduledMs(prevTask.runs)) {
        return `检测到任务最新计划时间倒退（${prevTask.id}），已保留上次可信快照。`;
      }
    }

    const nextRunsByKey = new Map(nextTask.runs.map((run) => [runAttemptKey(run), run]));
    for (const prevRun of prevTask.runs) {
      const runKey = runAttemptKey(prevRun);
      const nextRun = nextRunsByKey.get(runKey);
      if (!nextRun) continue;

      if (TERMINAL_STATE_SET.has(prevRun.state)) {
        if (!TERMINAL_STATE_SET.has(nextRun.state)) {
          return `检测到运行记录终态退回运行态（${prevTask.id} / ${runKey}），已保留上次可信快照。`;
        }
        if (nextRun.state !== prevRun.state) {
          return `检测到运行记录终态异常变更（${prevTask.id} / ${runKey}），已保留上次可信快照。`;
        }
      }
      if (Date.parse(nextRun.scheduled_at) < Date.parse(prevRun.scheduled_at)) {
        return `检测到运行计划时间倒退（${prevTask.id} / ${runKey}），已保留上次可信快照。`;
      }
      if (
        prevRun.started_at &&
        (!nextRun.started_at || Date.parse(nextRun.started_at) < Date.parse(prevRun.started_at))
      ) {
        return `检测到运行开始时间倒退（${prevTask.id} / ${runKey}），已保留上次可信快照。`;
      }
      if (
        prevRun.ended_at &&
        (!nextRun.ended_at || Date.parse(nextRun.ended_at) < Date.parse(prevRun.ended_at))
      ) {
        return `检测到运行结束时间倒退（${prevTask.id} / ${runKey}），已保留上次可信快照。`;
      }
      const stepError = checkStepMonotonicity(prevTask.id, runKey, prevRun.steps, nextRun.steps);
      if (stepError) return stepError;
    }
  }

  return null;
}

function collectPlanObservedKeys(tasks: readonly ScheduleTask[]): Set<string> {
  const activeKeys = new Set<string>();
  for (const task of tasks) {
    const revSuffix = `rev${task.revision ?? 0}`;
    if (task.mode === "observed" && task.trigger.type === "cron" && !parseCron(task.trigger.value)) {
      activeKeys.add(`${task.id}::plan::INVALID_CRON::${revSuffix}`);
    }
    if (task.plan === "active" && task.trigger.type !== "event" && task.trigger.type !== "manual" && !task.next_at) {
      activeKeys.add(`${task.id}::plan::MISSING_NEXT_AT::${revSuffix}`);
    }
    if (task.plan === "ended" && task.runs.length === 0) {
      activeKeys.add(`${task.id}::plan::ENDED_NO_RUNS::${revSuffix}`);
    }
  }
  return activeKeys;
}

function unrefTimer(timer: ReturnType<typeof setTimeout> | ReturnType<typeof setInterval>): void {
  const handle = timer as number | NodeJS.Timeout;
  if (typeof handle !== "number") handle.unref?.();
}

function sameDirIdentity(a: DirIdentity | null, b: DirIdentity): boolean {
  return a !== null && a.dev === b.dev && a.ino === b.ino;
}

type BoundedFileReadResult =
  | { kind: "ok"; text: string; bytesRead: number }
  | { kind: "incomplete_open" }
  | { kind: "skip"; bytesRead: number }
  | { kind: "total_limit" };

async function readRegularFileBounded(
  filePath: string,
  maxFileBytes: number,
  remainingTotalBytes: number,
  openFile: OpenFileFn,
): Promise<BoundedFileReadResult> {
  let fh;
  try {
    fh = await openFile(filePath, SAFE_OPEN_FLAGS);
  } catch (error) {
    const code = errnoCode(error);
    if (code === "EOPNOTSUPP") {
      return { kind: "skip", bytesRead: 0 };
    }
    if (code === "ELOOP" || code === "EISDIR" || code === "ENOENT" || code === "ENXIO") {
      return { kind: "incomplete_open" };
    }
    return { kind: "skip", bytesRead: 0 };
  }

  let fileBytes = 0;
  try {
    const st = await fh.stat();
    if (!st.isFile()) {
      return { kind: "incomplete_open" };
    }
    if (st.size > maxFileBytes) {
      return { kind: "skip", bytesRead: 0 };
    }
    if (st.size > remainingTotalBytes) {
      return { kind: "total_limit" };
    }

    const chunks: Buffer[] = [];

    while (true) {
      const allowedByFile = maxFileBytes - fileBytes + 1;
      const allowedByTotal = remainingTotalBytes - fileBytes + 1;
      const toRead = Math.min(READ_CHUNK_BYTES, allowedByFile, allowedByTotal);
      const buf = Buffer.allocUnsafe(toRead);
      const { bytesRead } = await fh.read(buf, 0, toRead, null);
      if (bytesRead === 0) break;

      fileBytes += bytesRead;
      if (fileBytes > maxFileBytes) {
        return { kind: "skip", bytesRead: fileBytes };
      }
      if (fileBytes > remainingTotalBytes) {
        return { kind: "total_limit" };
      }
      chunks.push(bytesRead === buf.length ? buf : buf.subarray(0, bytesRead));
    }

    return {
      kind: "ok",
      text: Buffer.concat(chunks, fileBytes).toString("utf8"),
      bytesRead: fileBytes,
    };
  } catch {
    return { kind: "skip", bytesRead: fileBytes };
  } finally {
    await fh.close().catch(() => undefined);
  }
}

export class ScheduleCollector {
  private readonly instanceId = randomUUID();
  private readonly schedulesDir: string;
  private readonly trustedRootDir: string;
  private readonly sourceDirLabel: string;
  private readonly now: () => number;
  private readonly pollIntervalMs: number;
  private readonly debounceMs: number;
  private readonly enableWatch: boolean;
  private readonly maxFileBytes: number;
  private readonly maxTotalBytes: number;
  private readonly maxFiles: number;
  private readonly maxDirEntries: number;
  private readonly maxEvictedTerminalsPerTask: number;
  private readonly openFile: OpenFileFn;

  private readonly subscribers = new Set<SubscriberState>();
  private readonly planFirstObserved = new Map<string, string>();
  private readonly evictedTerminalsByTask = new Map<string, Map<string, TerminalRunRecord>>();

  private nextSeq = 0;
  private lastTrustedPayload: ScheduleFeedPayload | null = null;
  private lastTrustedAsOf: string | null = null;
  private lastEmittedPayload: ScheduleFeedPayload | null = null;
  private lastEmittedSignature: string | null = null;
  private dirEverExisted = false;

  private watcher: FSWatcher | null = null;
  private watchedDirIdentity: DirIdentity | null = null;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private debounceTimer: ReturnType<typeof setTimeout> | null = null;
  private inFlight: Promise<ScheduleFeedPayload> | null = null;
  private pendingScan: ScanRequest | null = null;
  private closed = false;

  constructor(options: ScheduleCollectorOptions = {}) {
    this.schedulesDir = resolve(options.schedulesDir ?? resolveDefaultSchedulesDir());
    this.trustedRootDir = resolve(options.trustedRootDir ?? dirname(this.schedulesDir));
    this.sourceDirLabel = resolveSourceDirLabel(options, this.schedulesDir);
    this.now = options.now ?? Date.now;
    this.pollIntervalMs = Math.max(10, options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS);
    this.debounceMs = Math.max(10, options.debounceMs ?? DEFAULT_DEBOUNCE_MS);
    this.enableWatch = options.enableWatch ?? true;
    this.maxFileBytes = Math.max(1, options.maxFileBytes ?? MAX_SCHEDULE_FILE_BYTES);
    this.maxTotalBytes = Math.max(1, options.maxTotalBytes ?? MAX_SCHEDULE_TOTAL_BYTES);
    this.maxFiles = Math.max(1, options.maxFiles ?? MAX_SCHEDULE_FILES);
    this.maxDirEntries = Math.max(1, options.maxDirEntries ?? MAX_DIR_ENTRIES);
    this.maxEvictedTerminalsPerTask = Math.max(
      1,
      options.maxEvictedTerminalsPerTask ?? MAX_EVICTED_TERMINALS_PER_TASK,
    );
    this.openFile = options.openFile ?? ((filePath, flags) => open(filePath, flags));
  }

  getPlanFirstObserved(): ReadonlyMap<string, string> {
    return new Map(this.planFirstObserved);
  }

  async readNow(options: ReadNowOptions = {}): Promise<ScheduleFeedPayload> {
    if (this.closed) {
      if (this.lastEmittedPayload) return structuredClone(this.lastEmittedPayload);
      const asOf = formatUtcIso(this.now());
      return ScheduleFeedPayloadSchema.parse({
        seq: ++this.nextSeq,
        instanceId: this.instanceId,
        datasetKind: "live",
        asOf,
        lastTrustedAsOf: this.lastTrustedAsOf,
        sourceDirLabel: this.sourceDirLabel,
        tasks: structuredClone(this.lastTrustedPayload?.tasks ?? []),
        planFirstObserved: this.serializePlanFirstObserved(),
      });
    }
    const resetBaseline = options.resetBaseline === true;
    const payload = await this.runSerializedScan({
      pushFreshness: false,
      forceBroadcast: resetBaseline,
      resetBaseline,
    });
    return structuredClone(payload);
  }

  subscribe(
    listener: ScheduleFeedListener,
    signal?: AbortSignal,
    options: SubscribeOptions = {},
  ): () => void {
    if (this.closed || signal?.aborted) return () => {};

    const onAbort = () => {
      state.dispose();
    };

    const pump = () => {
      if (state.closed || this.closed || state.inFlight || state.pending === null) return;
      const next = state.pending;
      state.pending = null;
      state.inFlight = true;
      let result: void | Promise<void>;
      try {
        result = listener(structuredClone(next));
      } catch {
        state.inFlight = false;
        state.dispose();
        return;
      }
      Promise.resolve(result).then(
        () => {
          state.inFlight = false;
          if (!state.closed && !this.closed && state.pending !== null) {
            pump();
          }
        },
        () => {
          state.inFlight = false;
          state.dispose();
        },
      );
    };

    const state: SubscriberState = {
      inFlight: false,
      pending: null,
      closed: false,
      enqueue: (payload) => {
        if (state.closed || this.closed) return;
        state.pending = payload;
        pump();
      },
      dispose: () => {
        if (state.closed) return;
        state.closed = true;
        state.pending = null;
        signal?.removeEventListener("abort", onAbort);
        this.subscribers.delete(state);
        if (this.subscribers.size === 0) {
          this.stopWatching();
        }
      },
    };

    if (signal) {
      signal.addEventListener("abort", onAbort, { once: true });
    }

    const wasIdle = this.subscribers.size === 0;
    this.subscribers.add(state);
    this.ensurePolling();

    if (wasIdle || this.lastEmittedPayload === null || options.forceRefresh) {
      void this.runSerializedScan({
        pushFreshness: false,
        forceBroadcast: true,
        resetBaseline: false,
      });
    } else {
      state.enqueue(this.lastEmittedPayload);
    }

    return state.dispose;
  }

  async close(): Promise<void> {
    this.closed = true;
    this.pendingScan = null;
    this.stopWatching();
    for (const state of [...this.subscribers]) {
      state.dispose();
    }
    this.subscribers.clear();
    if (this.inFlight) {
      await this.inFlight.catch(() => undefined);
    }
  }

  private ensurePolling(): void {
    if (this.closed || this.subscribers.size === 0) return;
    if (this.pollTimer === null) {
      this.pollTimer = setInterval(() => {
        if (this.closed || this.subscribers.size === 0) return;
        void this.runSerializedScan({
          pushFreshness: true,
          forceBroadcast: false,
          resetBaseline: false,
        });
      }, this.pollIntervalMs);
      unrefTimer(this.pollTimer);
    }
  }

  private syncWatcherForVerifiedDir(verified: VerifiedDirOk): void {
    if (this.closed || !this.enableWatch || this.subscribers.size === 0) return;
    if (this.watcher !== null && sameDirIdentity(this.watchedDirIdentity, verified.identity)) {
      return;
    }
    this.closeWatcher();
    try {
      const watcher = watch(verified.realPath, { persistent: false }, () => {
        this.scheduleDebouncedRefresh();
      });
      watcher.on("error", () => {
        this.closeWatcher();
        this.scheduleDebouncedRefresh();
      });
      this.watcher = watcher;
      this.watchedDirIdentity = verified.identity;
    } catch {
      this.watcher = null;
      this.watchedDirIdentity = null;
    }
  }

  private closeWatcher(): void {
    if (this.watcher === null) return;
    const current = this.watcher;
    this.watcher = null;
    this.watchedDirIdentity = null;
    try {
      current.close();
    } catch {
      return;
    }
  }

  private stopWatching(): void {
    if (this.debounceTimer !== null) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    if (this.pollTimer !== null) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    this.closeWatcher();
  }

  private scheduleDebouncedRefresh(): void {
    if (this.closed || this.subscribers.size === 0) return;
    if (this.debounceTimer !== null) {
      clearTimeout(this.debounceTimer);
    }
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null;
      if (this.closed || this.subscribers.size === 0) return;
      void this.runSerializedScan({
        pushFreshness: false,
        forceBroadcast: false,
        resetBaseline: false,
      });
    }, this.debounceMs);
    unrefTimer(this.debounceTimer);
  }

  private runSerializedScan(request: ScanRequest): Promise<ScheduleFeedPayload> {
    if (this.inFlight) {
      if (this.pendingScan === null) {
        this.pendingScan = { ...request };
      } else {
        this.pendingScan.pushFreshness = this.pendingScan.pushFreshness || request.pushFreshness;
        this.pendingScan.forceBroadcast = this.pendingScan.forceBroadcast || request.forceBroadcast;
        this.pendingScan.resetBaseline = this.pendingScan.resetBaseline || request.resetBaseline;
      }
      return this.inFlight;
    }
    const task = this.executeScanLoop(request).finally(() => {
      if (this.inFlight === task) {
        this.inFlight = null;
      }
    });
    this.inFlight = task;
    return task;
  }

  private async executeScanLoop(initialRequest: ScanRequest): Promise<ScheduleFeedPayload> {
    let currentRequest: ScanRequest | null = initialRequest;
    let latestPayload!: ScheduleFeedPayload;
    while (currentRequest !== null && !this.closed) {
      latestPayload = await this.performSingleScan(currentRequest);
      currentRequest = this.pendingScan;
      this.pendingScan = null;
    }
    return latestPayload;
  }

  private async performSingleScan(request: ScanRequest): Promise<ScheduleFeedPayload> {
    const asOf = formatUtcIso(this.now());
    const outcome = await this.scanDirectory(asOf);

    if (!outcome.dirExists || !outcome.verifiedDir) {
      this.closeWatcher();
    } else if (!this.closed && this.subscribers.size > 0) {
      this.syncWatcherForVerifiedDir(outcome.verifiedDir);
    }

    const seq = ++this.nextSeq;
    let nextPayload: ScheduleFeedPayload;

    if (!outcome.ok) {
      nextPayload = this.buildStalePayload(seq, asOf, outcome.error, outcome.skippedFiles);
    } else if (!outcome.dirExists && !this.dirEverExisted && !request.resetBaseline) {
      const clockError = checkMonotonicity(null, this.lastTrustedAsOf, this.evictedTerminalsByTask, asOf, []);
      if (clockError) {
        nextPayload = this.buildStalePayload(seq, asOf, clockError, outcome.skippedFiles);
      } else {
        this.lastTrustedAsOf = asOf;
        nextPayload = this.buildLivePayload(seq, asOf, [], outcome.skippedFiles);
      }
    } else if (request.resetBaseline) {
      if (outcome.skippedFiles > 0 || outcome.incompleteOpenCount > 0) {
        const reason =
          outcome.skippedFiles > 0 && outcome.incompleteOpenCount > 0
            ? `存在损坏或超限文件（已跳过 ${outcome.skippedFiles} 份）且有 ${outcome.incompleteOpenCount} 份候选文件扫描中途无法打开，禁止重建基线，已保留上次可信快照。`
            : outcome.skippedFiles > 0
              ? `存在损坏或超限文件（已跳过 ${outcome.skippedFiles} 份），禁止重建基线，已保留上次可信快照。`
              : `扫描期间存在 ${outcome.incompleteOpenCount} 份候选文件打开失败或中途消失，禁止重建基线，已保留上次可信快照。`;
        nextPayload = this.buildStalePayload(seq, asOf, reason, outcome.skippedFiles);
      } else {
        const clockError =
          this.lastTrustedAsOf !== null && Date.parse(asOf) < Date.parse(this.lastTrustedAsOf)
            ? "检测到采集时间倒退，已保留上次可信快照。"
            : null;
        if (clockError) {
          nextPayload = this.buildStalePayload(seq, asOf, clockError, 0);
        } else {
          this.dirEverExisted = outcome.dirExists;
          this.evictedTerminalsByTask.clear();
          this.planFirstObserved.clear();
          this.syncPlanFirstObserved(outcome.tasks, asOf);
          nextPayload = this.buildLivePayload(seq, asOf, outcome.tasks, 0);
          this.lastTrustedPayload = structuredClone(nextPayload);
          this.lastTrustedAsOf = asOf;
        }
      }
    } else {
      const monotonicityError = checkMonotonicity(
        this.lastTrustedPayload,
        this.lastTrustedAsOf,
        this.evictedTerminalsByTask,
        asOf,
        outcome.tasks,
      );
      if (monotonicityError) {
        nextPayload = this.buildStalePayload(seq, asOf, monotonicityError, outcome.skippedFiles);
      } else {
        this.dirEverExisted = true;
        this.recordEvictedTerminals(this.lastTrustedPayload?.tasks ?? [], outcome.tasks);
        this.syncPlanFirstObserved(outcome.tasks, asOf);
        nextPayload = this.buildLivePayload(seq, asOf, outcome.tasks, outcome.skippedFiles);
        this.lastTrustedPayload = structuredClone(nextPayload);
        this.lastTrustedAsOf = asOf;
      }
    }

    const nextSignature = payloadContentSignature(nextPayload);
    const shouldBroadcast =
      request.forceBroadcast ||
      this.lastEmittedPayload === null ||
      this.lastEmittedSignature !== nextSignature ||
      (request.pushFreshness && this.lastEmittedPayload.asOf !== nextPayload.asOf);

    this.lastEmittedPayload = structuredClone(nextPayload);
    this.lastEmittedSignature = nextSignature;

    if (shouldBroadcast && !this.closed) {
      for (const state of [...this.subscribers]) {
        state.enqueue(nextPayload);
      }
    }

    return nextPayload;
  }

  private buildLivePayload(
    seq: number,
    asOf: string,
    tasks: ScheduleTask[],
    skippedFiles: number,
  ): ScheduleFeedPayload {
    return ScheduleFeedPayloadSchema.parse({
      seq,
      instanceId: this.instanceId,
      datasetKind: "live",
      asOf,
      lastTrustedAsOf: asOf,
      sourceDirLabel: this.sourceDirLabel,
      tasks,
      planFirstObserved: this.serializePlanFirstObserved(),
      ...(skippedFiles > 0 ? { skippedFiles } : {}),
    });
  }

  private buildStalePayload(
    seq: number,
    asOf: string,
    error: string,
    skippedFiles: number,
  ): ScheduleFeedPayload {
    return ScheduleFeedPayloadSchema.parse({
      seq,
      instanceId: this.instanceId,
      datasetKind: "stale",
      asOf,
      lastTrustedAsOf: this.lastTrustedAsOf,
      sourceDirLabel: this.sourceDirLabel,
      error: error.slice(0, 1000),
      tasks: structuredClone(this.lastTrustedPayload?.tasks ?? []),
      planFirstObserved: this.serializePlanFirstObserved(),
      ...(skippedFiles > 0 ? { skippedFiles } : {}),
    });
  }

  private serializePlanFirstObserved(): Record<string, string> {
    const out: Record<string, string> = {};
    const keys = [...this.planFirstObserved.keys()].sort((a, b) => a.localeCompare(b));
    for (const key of keys) {
      out[key] = this.planFirstObserved.get(key)!;
    }
    return out;
  }

  private upsertEvictedTerminal(taskId: string, runKey: string, record: TerminalRunRecord): void {
    let taskMap = this.evictedTerminalsByTask.get(taskId);
    if (!taskMap) {
      taskMap = new Map<string, TerminalRunRecord>();
      this.evictedTerminalsByTask.set(taskId, taskMap);
    }
    const existing = taskMap.get(runKey);
    if (existing) {
      if (!TERMINAL_STATE_SET.has(existing.state) && TERMINAL_STATE_SET.has(record.state)) {
        existing.state = record.state;
      }
      existing.scheduledAtMs = Math.max(existing.scheduledAtMs, record.scheduledAtMs);
      if (record.startedAtMs !== null) {
        existing.startedAtMs =
          existing.startedAtMs === null ? record.startedAtMs : Math.max(existing.startedAtMs, record.startedAtMs);
      }
      if (record.endedAtMs !== null) {
        existing.endedAtMs =
          existing.endedAtMs === null ? record.endedAtMs : Math.max(existing.endedAtMs, record.endedAtMs);
      }
      for (const [stepId, stepState] of record.stepStates) {
        if (!existing.stepStates.has(stepId)) {
          existing.stepStates.set(stepId, stepState);
        }
      }
      return;
    }

    while (taskMap.size >= this.maxEvictedTerminalsPerTask) {
      const oldestKey = taskMap.keys().next().value;
      if (oldestKey === undefined) break;
      taskMap.delete(oldestKey);
    }
    taskMap.set(runKey, record);
  }

  private recordEvictedTerminals(
    prevTasks: readonly ScheduleTask[],
    nextTasks: readonly ScheduleTask[],
  ): void {
    const nextTaskMap = new Map(nextTasks.map((task) => [task.id, task]));
    for (const prevTask of prevTasks) {
      const nextTask = nextTaskMap.get(prevTask.id);
      if (!nextTask) continue;
      const nextRunsByKey = new Map(nextTask.runs.map((run) => [runAttemptKey(run), run]));

      for (const prevRun of prevTask.runs) {
        const runKey = runAttemptKey(prevRun);
        const nextRun = nextRunsByKey.get(runKey);
        const prevTerminalSteps = new Map<string, ScheduleRunState>();
        for (const step of prevRun.steps ?? []) {
          if (TERMINAL_STATE_SET.has(step.state)) {
            prevTerminalSteps.set(step.id, step.state);
          }
        }

        if (!nextRun) {
          if (!TERMINAL_STATE_SET.has(prevRun.state) && prevTerminalSteps.size === 0) continue;
          this.upsertEvictedTerminal(prevTask.id, runKey, {
            state: prevRun.state,
            scheduledAtMs: Date.parse(prevRun.scheduled_at),
            startedAtMs: prevRun.started_at ? Date.parse(prevRun.started_at) : null,
            endedAtMs: prevRun.ended_at ? Date.parse(prevRun.ended_at) : null,
            stepStates: prevTerminalSteps,
          });
          continue;
        }

        if (prevTerminalSteps.size > 0) {
          const nextStepIds = new Set((nextRun.steps ?? []).map((step) => step.id));
          const missingTerminalSteps = new Map<string, ScheduleRunState>();
          for (const [stepId, stepState] of prevTerminalSteps) {
            if (!nextStepIds.has(stepId)) {
              missingTerminalSteps.set(stepId, stepState);
            }
          }
          if (missingTerminalSteps.size > 0) {
            this.upsertEvictedTerminal(prevTask.id, runKey, {
              state: prevRun.state,
              scheduledAtMs: Date.parse(prevRun.scheduled_at),
              startedAtMs: prevRun.started_at ? Date.parse(prevRun.started_at) : null,
              endedAtMs: prevRun.ended_at ? Date.parse(prevRun.ended_at) : null,
              stepStates: missingTerminalSteps,
            });
          }
        }
      }
    }
  }

  private syncPlanFirstObserved(tasks: readonly ScheduleTask[], asOf: string): void {
    const activeKeys = collectPlanObservedKeys(tasks);
    for (const key of activeKeys) {
      if (!this.planFirstObserved.has(key)) {
        this.planFirstObserved.set(key, asOf);
      }
    }
    for (const existingKey of [...this.planFirstObserved.keys()]) {
      if (!activeKeys.has(existingKey)) {
        this.planFirstObserved.delete(existingKey);
      }
    }
  }

  private async verifyDirectory(): Promise<VerifyDirResult> {
    let dirStat;
    try {
      dirStat = await lstat(this.schedulesDir);
    } catch (error) {
      if (errnoCode(error) === "ENOENT") {
        return { ok: true, exists: false };
      }
      return {
        ok: false,
        error: "无法读取定时任务目录，请检查目录权限，已保留上次可信快照。",
      };
    }

    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
      return {
        ok: false,
        error: "定时任务目录路径无效（不允许符号链接或非目录），已保留上次可信快照。",
      };
    }

    const parentDir = dirname(this.schedulesDir);
    const targetName = basename(this.schedulesDir);
    let realParent: string;
    let realDir: string;
    let realTrustedRoot: string;
    try {
      [realParent, realDir, realTrustedRoot] = await Promise.all([
        realpath(parentDir),
        realpath(this.schedulesDir),
        realpath(this.trustedRootDir),
      ]);
    } catch {
      return {
        ok: false,
        error: "无法解析定时任务目录真实路径，已保留上次可信快照。",
      };
    }

    const expectedRealDir = join(realParent, targetName);
    const rootPrefix = realTrustedRoot.endsWith(sep) ? realTrustedRoot : `${realTrustedRoot}${sep}`;
    const withinTrustedRoot = realDir === realTrustedRoot || realDir.startsWith(rootPrefix);
    if (realDir !== expectedRealDir || !withinTrustedRoot) {
      return {
        ok: false,
        error: "定时任务目录路径越界或指向符号链接目标，已保留上次可信快照。",
      };
    }

    return {
      ok: true,
      exists: true,
      realPath: realDir,
      identity: { dev: dirStat.dev, ino: dirStat.ino },
    };
  }

  private async verifyDirUnchanged(initial: VerifiedDirOk): Promise<boolean> {
    const post = await this.verifyDirectory();
    return (
      post.ok &&
      post.exists &&
      post.realPath === initial.realPath &&
      sameDirIdentity(initial.identity, post.identity)
    );
  }

  private async scanDirectory(asOf: string): Promise<ScanOutcome> {
    const verified = await this.verifyDirectory();
    if (!verified.ok) {
      return {
        ok: false,
        dirExists: false,
        error: verified.error,
        skippedFiles: 0,
        incompleteOpenCount: 0,
      };
    }

    if (!verified.exists) {
      if (!this.dirEverExisted) {
        return { ok: true, dirExists: false, tasks: [], skippedFiles: 0, incompleteOpenCount: 0 };
      }
      return {
        ok: false,
        dirExists: false,
        error: "定时任务目录已消失或无法访问，已保留上次可信快照。",
        skippedFiles: 0,
        incompleteOpenCount: 0,
      };
    }

    const candidateNames: string[] = [];
    let scannedEntries = 0;

    let dirHandle;
    try {
      dirHandle = await opendir(verified.realPath);
    } catch {
      return {
        ok: false,
        dirExists: true,
        verifiedDir: verified,
        error: "读取定时任务目录列表失败，已保留上次可信快照。",
        skippedFiles: 0,
        incompleteOpenCount: 0,
      };
    }

    try {
      while (true) {
        const entry = await dirHandle.read();
        if (entry === null) break;
        scannedEntries += 1;
        if (scannedEntries > this.maxDirEntries) {
          return {
            ok: false,
            dirExists: true,
            verifiedDir: verified,
            error: `定时任务目录条目数超过 ${this.maxDirEntries} 项安全上限，已保留上次可信快照。`,
            skippedFiles: 0,
            incompleteOpenCount: 0,
          };
        }
        if (
          !SCHEDULE_FILE_PATTERN.test(entry.name) ||
          entry.isSymbolicLink() ||
          entry.isDirectory() ||
          entry.isFIFO() ||
          entry.isSocket() ||
          entry.isBlockDevice() ||
          entry.isCharacterDevice()
        ) {
          continue;
        }
        candidateNames.push(entry.name);
        if (candidateNames.length > this.maxFiles) {
          return {
            ok: false,
            dirExists: true,
            verifiedDir: verified,
            error: `定时任务文件数量超过 ${this.maxFiles} 份安全上限，已保留上次可信快照。`,
            skippedFiles: 0,
            incompleteOpenCount: 0,
          };
        }
      }
    } catch {
      return {
        ok: false,
        dirExists: true,
        verifiedDir: verified,
        error: "遍历定时任务目录失败，已保留上次可信快照。",
        skippedFiles: 0,
        incompleteOpenCount: 0,
      };
    } finally {
      await dirHandle.close().catch(() => undefined);
    }

    candidateNames.sort((a, b) => a.localeCompare(b));

    const collectedTasks: ScheduleTask[] = [];
    let totalBytes = 0;
    let skippedFiles = 0;
    let incompleteOpenCount = 0;

    for (const fileName of candidateNames) {
      const fullPath = join(verified.realPath, fileName);
      const remainingTotal = this.maxTotalBytes - totalBytes;
      if (remainingTotal <= 0) {
        return {
          ok: false,
          dirExists: true,
          verifiedDir: verified,
          error: "定时任务文件总大小超过 48 MB 安全上限，已保留上次可信快照。",
          skippedFiles,
          incompleteOpenCount,
        };
      }

      const readResult = await readRegularFileBounded(
        fullPath,
        this.maxFileBytes,
        remainingTotal,
        this.openFile,
      );
      if (readResult.kind === "incomplete_open") {
        incompleteOpenCount += 1;
        continue;
      }
      if (readResult.kind === "total_limit") {
        return {
          ok: false,
          dirExists: true,
          verifiedDir: verified,
          error: "定时任务文件总大小超过 48 MB 安全上限，已保留上次可信快照。",
          skippedFiles,
          incompleteOpenCount,
        };
      }
      if (readResult.kind === "skip") {
        totalBytes += readResult.bytesRead;
        if (totalBytes > this.maxTotalBytes) {
          return {
            ok: false,
            dirExists: true,
            verifiedDir: verified,
            error: "定时任务文件总大小超过 48 MB 安全上限，已保留上次可信快照。",
            skippedFiles,
            incompleteOpenCount,
          };
        }
        skippedFiles += 1;
        continue;
      }

      totalBytes += readResult.bytesRead;

      try {
        const parsedJson: unknown = JSON.parse(readResult.text);
        const mapped = fromPaseoScheduleRecord(parsedJson);
        const schemaChecked = ScheduleTaskSchema.parse(mapped);
        const validatedSingle = validateScheduleSnapshot({
          version: 1,
          as_of: asOf,
          tasks: [schemaChecked],
        });
        collectedTasks.push(validatedSingle.tasks[0]!);
      } catch {
        skippedFiles += 1;
      }
    }

    if (!(await this.verifyDirUnchanged(verified))) {
      return {
        ok: false,
        dirExists: false,
        error: "扫描期间定时任务目录发生变更或被替换，已保留上次可信快照。",
        skippedFiles,
        incompleteOpenCount,
      };
    }

    if (collectedTasks.length === 0) {
      if (skippedFiles > 0) {
        return {
          ok: false,
          dirExists: true,
          verifiedDir: verified,
          error: `定时任务目录中 ${skippedFiles} 份文件解析或校验失败，已保留上次可信快照。`,
          skippedFiles,
          incompleteOpenCount,
        };
      }
      return {
        ok: true,
        dirExists: true,
        verifiedDir: verified,
        tasks: [],
        skippedFiles: 0,
        incompleteOpenCount,
      };
    }

    try {
      const validated = validateScheduleSnapshot({
        version: 1,
        as_of: asOf,
        tasks: collectedTasks,
      });
      validated.tasks.sort((a, b) => a.id.localeCompare(b.id));
      return {
        ok: true,
        dirExists: true,
        verifiedDir: verified,
        tasks: validated.tasks,
        skippedFiles,
        incompleteOpenCount,
      };
    } catch {
      return {
        ok: false,
        dirExists: true,
        verifiedDir: verified,
        error: "定时任务快照整体校验失败（可能存在重复 ID 或非法字段），已保留上次可信快照。",
        skippedFiles,
        incompleteOpenCount,
      };
    }
  }
}

export function createScheduleCollector(options?: ScheduleCollectorOptions): ScheduleCollector {
  return new ScheduleCollector(options);
}
