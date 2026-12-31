import { randomUUID } from "node:crypto";
import type { PluginHandlerContext, PluginNotifications, PluginServerContext } from "@getpaseo/plugin/server";
import { backgroundPaseo, serverPaseo } from "../background-paseo";
import {
  ScheduleFeedPayloadSchema,
  deleteScriptSchedule,
  readSchedules,
  runScriptScheduleNow,
  toggleScriptSchedule,
  upsertScriptSchedule,
  watchSchedules,
  type ScheduleFeedPayload,
  type ScheduleTask,
} from "../../shared/schedules";
import {
  createScheduleCollector,
  type ScheduleCollector,
  type ScheduleCollectorOptions,
} from "./collector";
import {
  createScriptEngine,
  type ScriptEngine,
  type ScriptEngineTimers,
  type ScriptEscalationBotsBridge,
  type ScriptSnapshotSlice,
} from "./script-engine";
import type { UpstreamBots } from "../bots/upstream";
import type { ScriptRunnerFn } from "./script-runner";
import type { ScriptStore } from "./script-store";

type PaseoApi = PluginHandlerContext["paseo"];

const MAX_MERGED_TASKS = 500;

export interface RegisterSchedulesOptions extends ScheduleCollectorOptions {
  collector?: ScheduleCollector;
  engine?: ScriptEngine;
  scriptStore?: ScriptStore;
  scriptStorePath?: string;
  runner?: ScriptRunnerFn;
  upstream?: UpstreamBots;
  bots?: ScriptEscalationBotsBridge;
  notifications?: PluginNotifications;
  paseo?: PaseoApi;
  timers?: ScriptEngineTimers;
}

interface UnifiedSubscriberState {
  inFlight: boolean;
  pending: ScheduleFeedPayload | null;
  closed: boolean;
  enqueue: (payload: ScheduleFeedPayload) => void;
  dispose: () => void;
}

function formatUtcIso(nowMs: number): string {
  const safeMs = Number.isFinite(nowMs) ? nowMs : Date.now();
  return new Date(safeMs).toISOString().replace(/\.000Z$/, "Z");
}

function mergedContentSignature(payload: ScheduleFeedPayload): string {
  return JSON.stringify({
    datasetKind: payload.datasetKind,
    sourceDirLabel: payload.sourceDirLabel,
    error: payload.error ?? null,
    scriptError: payload.scriptError ?? null,
    mergedTruncatedCount: payload.mergedTruncatedCount ?? 0,
    tasks: payload.tasks,
    planFirstObserved: payload.planFirstObserved ?? null,
    skippedFiles: payload.skippedFiles ?? 0,
    manualAnnotationKeys: payload.manualAnnotationKeys ?? null,
    scriptTasks: payload.scriptTasks ?? null,
  });
}

function mergeTasks(
  collectorTasks: readonly ScheduleTask[],
  scriptTasks: readonly ScheduleTask[],
): { tasks: ScheduleTask[]; mergedTruncatedCount: number } {
  const seen = new Set<string>();
  const combined: ScheduleTask[] = [];

  for (const task of collectorTasks) {
    if (seen.has(task.id)) continue;
    seen.add(task.id);
    combined.push(task);
  }
  for (const task of scriptTasks) {
    if (seen.has(task.id)) continue;
    seen.add(task.id);
    combined.push(task);
  }

  combined.sort((a, b) => a.id.localeCompare(b.id));
  if (combined.length > MAX_MERGED_TASKS) {
    return {
      tasks: combined.slice(0, MAX_MERGED_TASKS),
      mergedTruncatedCount: combined.length - MAX_MERGED_TASKS,
    };
  }
  return {
    tasks: combined,
    mergedTruncatedCount: 0,
  };
}

export function registerSchedules(
  server: PluginServerContext,
  options: RegisterSchedulesOptions = {},
): () => Promise<void> {
  const instanceId = randomUUID();
  const now = options.now ?? Date.now;
  const collector = options.collector ?? createScheduleCollector(options);
  const engine =
    options.engine ??
    createScriptEngine({
      store: options.scriptStore,
      storeFilePath: options.scriptStorePath,
      runner: options.runner,
      bots: options.bots,
      upstream: options.upstream,
      notifications: options.notifications ?? server.notifications,
      paseo: options.paseo ?? serverPaseo(server),
      now,
      timers: options.timers,
    });

  void engine.start().catch(() => undefined);

  const subscribers = new Set<UnifiedSubscriberState>();
  let nextSeq = 0;
  let collectorReadEpoch = 0;
  let lastAcceptedCollectorEpoch = 0;
  let lastCollectorSeq = 0;
  let lastCollectorPayload: ScheduleFeedPayload | null = null;
  let lastMergedPayload: ScheduleFeedPayload | null = null;
  let lastMergedSignature: string | null = null;
  let collectorUnsub: (() => void) | null = null;
  let closed = false;

  const acceptCollectorSnapshot = (
    payload: ScheduleFeedPayload,
    epoch?: number,
  ): ScheduleFeedPayload => {
    const seqOk = payload.seq >= lastCollectorSeq;
    const epochOk = epoch === undefined || epoch >= lastAcceptedCollectorEpoch;
    if (lastCollectorPayload === null || (seqOk && epochOk)) {
      lastCollectorPayload = structuredClone(payload);
      lastCollectorSeq = Math.max(lastCollectorSeq, payload.seq);
      if (epoch !== undefined) {
        lastAcceptedCollectorEpoch = Math.max(lastAcceptedCollectorEpoch, epoch);
      }
    }
    return lastCollectorPayload;
  };

  const commitMergedSync = (
    collectorPayload: ScheduleFeedPayload,
    scriptSlice: ScriptSnapshotSlice,
    advanceAsOf: boolean,
    forceBroadcast: boolean,
  ): ScheduleFeedPayload => {
    const seq = ++nextSeq;
    const nowIso = formatUtcIso(now());
    const asOf =
      advanceAsOf &&
      collectorPayload.datasetKind === "live" &&
      Date.parse(nowIso) > Date.parse(collectorPayload.asOf)
        ? nowIso
        : collectorPayload.asOf;

    const hasScriptTasks = Object.keys(scriptSlice.scriptTasks).length > 0;
    const { tasks, mergedTruncatedCount } = mergeTasks(collectorPayload.tasks, scriptSlice.tasks);

    const payload = ScheduleFeedPayloadSchema.parse({
      seq,
      instanceId,
      datasetKind: collectorPayload.datasetKind,
      asOf,
      lastTrustedAsOf: collectorPayload.lastTrustedAsOf,
      sourceDirLabel: collectorPayload.sourceDirLabel,
      ...(collectorPayload.error ? { error: collectorPayload.error.slice(0, 1000) } : {}),
      ...(scriptSlice.error ? { scriptError: scriptSlice.error.slice(0, 1000) } : {}),
      ...(mergedTruncatedCount > 0 ? { mergedTruncatedCount } : {}),
      tasks,
      ...(collectorPayload.planFirstObserved !== undefined
        ? { planFirstObserved: collectorPayload.planFirstObserved }
        : {}),
      ...(collectorPayload.skippedFiles !== undefined
        ? { skippedFiles: collectorPayload.skippedFiles }
        : {}),
      ...(collectorPayload.manualAnnotationKeys !== undefined
        ? { manualAnnotationKeys: collectorPayload.manualAnnotationKeys }
        : {}),
      ...(hasScriptTasks ? { scriptTasks: scriptSlice.scriptTasks } : {}),
    });

    const nextSignature = mergedContentSignature(payload);
    const shouldBroadcast =
      forceBroadcast ||
      lastMergedPayload === null ||
      lastMergedSignature !== nextSignature ||
      lastMergedPayload.asOf !== payload.asOf;

    lastMergedPayload = structuredClone(payload);
    lastMergedSignature = nextSignature;

    if (shouldBroadcast && !closed) {
      for (const state of [...subscribers]) {
        state.enqueue(payload);
      }
    }

    return payload;
  };

  const readMerged = async (opts: {
    resetBaseline?: boolean;
    forceBroadcast?: boolean;
  } = {}): Promise<ScheduleFeedPayload> => {
    const epoch = ++collectorReadEpoch;
    const [collectorPayload] = await Promise.all([
      collector.readNow({ resetBaseline: opts.resetBaseline === true }),
      engine.ensureReadyForRead(),
    ]);
    const latestCollector = acceptCollectorSnapshot(collectorPayload, epoch);
    const latestScriptSlice = engine.getCommittedSnapshotSlice();
    const merged = commitMergedSync(
      latestCollector,
      latestScriptSlice,
      false,
      opts.forceBroadcast === true,
    );
    return structuredClone(merged);
  };

  const publishFromEngine = async (forceBroadcast: boolean): Promise<ScheduleFeedPayload> => {
    if (lastCollectorPayload === null) {
      const epoch = ++collectorReadEpoch;
      const freshCollector = await collector.readNow();
      acceptCollectorSnapshot(freshCollector, epoch);
    }
    await engine.ensureReadyForRead();
    const latestCollector = lastCollectorPayload!;
    const latestScriptSlice = engine.getCommittedSnapshotSlice();
    const merged = commitMergedSync(latestCollector, latestScriptSlice, true, forceBroadcast);
    return structuredClone(merged);
  };

  const detachCollectorSubscription = () => {
    if (collectorUnsub) {
      const stop = collectorUnsub;
      collectorUnsub = null;
      stop();
    }
  };

  const ensureCollectorSubscription = () => {
    if (closed || subscribers.size === 0 || collectorUnsub !== null) return;
    collectorUnsub = collector.subscribe(async (collectorPayload) => {
      if (closed) return;
      await engine.ensureReadyForRead();
      if (closed) return;
      const latestCollector = acceptCollectorSnapshot(collectorPayload);
      const latestScriptSlice = engine.getCommittedSnapshotSlice();
      commitMergedSync(latestCollector, latestScriptSlice, false, false);
    });
  };

  const engineUnsub = engine.subscribe(() => {
    if (closed || subscribers.size === 0) return;
    void publishFromEngine(false).catch(() => undefined);
  });

  const subscribeUnified = (
    push: (payload: ScheduleFeedPayload) => Promise<void>,
    signal: AbortSignal,
    forceRefresh: boolean,
  ): void => {
    if (closed || signal.aborted) return;

    const onAbort = () => {
      state.dispose();
    };

    const pump = () => {
      if (state.closed || closed || state.inFlight || state.pending === null) return;
      const next = state.pending;
      state.pending = null;
      state.inFlight = true;
      let result: Promise<void>;
      try {
        result = push(structuredClone(next));
      } catch {
        state.inFlight = false;
        state.dispose();
        return;
      }
      Promise.resolve(result).then(
        () => {
          state.inFlight = false;
          if (!state.closed && !closed && state.pending !== null) {
            pump();
          }
        },
        () => {
          state.inFlight = false;
          state.dispose();
        },
      );
    };

    const state: UnifiedSubscriberState = {
      inFlight: false,
      pending: null,
      closed: false,
      enqueue: (payload) => {
        if (state.closed || closed) return;
        state.pending = payload;
        pump();
      },
      dispose: () => {
        if (state.closed) return;
        state.closed = true;
        state.pending = null;
        signal.removeEventListener("abort", onAbort);
        subscribers.delete(state);
        if (subscribers.size === 0) {
          detachCollectorSubscription();
        }
      },
    };

    signal.addEventListener("abort", onAbort, { once: true });

    const wasIdle = subscribers.size === 0;
    subscribers.add(state);
    ensureCollectorSubscription();

    if (wasIdle || lastMergedPayload === null || forceRefresh) {
      void readMerged({ resetBaseline: false, forceBroadcast: true }).catch(() => undefined);
    } else {
      state.enqueue(lastMergedPayload);
    }
  };

  const observeContextPaseo = (ctx?: PluginHandlerContext): void => {
    if (options.paseo) return;
    engine.observePaseo(ctx ? backgroundPaseo(server, ctx) : serverPaseo(server));
  };

  const removeOpenHook =
    typeof server.addHook === "function"
      ? server.addHook("agent.open.before", async (_input, ctx) => {
          observeContextPaseo(ctx);
        })
      : undefined;

  server.handle(readSchedules, (input, ctx) => {
    observeContextPaseo(ctx);
    return readMerged({ resetBaseline: input.resetBaseline === true });
  });

  server.handle(watchSchedules, (input, ctx) => {
    observeContextPaseo(ctx);
    subscribeUnified(ctx.push, ctx.signal, input.generation !== undefined && input.generation > 0);
  });

  server.handle(upsertScriptSchedule, async (input, ctx) => {
    observeContextPaseo(ctx);
    const config = await engine.upsert(input);
    const feed = await publishFromEngine(true);
    return { ok: true as const, config, feed };
  });

  server.handle(toggleScriptSchedule, async ({ id, plan }, ctx) => {
    observeContextPaseo(ctx);
    const config = await engine.toggle(id, plan);
    const feed = await publishFromEngine(true);
    return { ok: true as const, config, feed };
  });

  server.handle(deleteScriptSchedule, async ({ id }, ctx) => {
    observeContextPaseo(ctx);
    const { deletedId } = await engine.delete(id);
    const feed = await publishFromEngine(true);
    return { ok: true as const, deletedId, feed };
  });

  server.handle(runScriptScheduleNow, async ({ id, suppressEscalation }, ctx) => {
    observeContextPaseo(ctx);
    const { run, meta } = await engine.runNow(id, { suppressEscalation });
    const feed = await publishFromEngine(true);
    return { ok: true as const, run, meta, feed };
  });

  return async () => {
    closed = true;
    removeOpenHook?.();
    engineUnsub();
    detachCollectorSubscription();
    for (const state of [...subscribers]) {
      state.dispose();
    }
    subscribers.clear();
    await engine.close();
    await collector.close();
  };
}
