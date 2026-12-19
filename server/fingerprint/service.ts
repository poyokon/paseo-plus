import { readFile } from "node:fs/promises";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { z } from "zod";
import {
  DEFAULT_FINGERPRINT_SETTINGS,
  FINGERPRINT_HISTORY_LIMIT,
  fingerprintSettings,
  probeResultSchema,
  runFingerprintRpc,
  targetKey,
  watchFingerprintSubscription,
  type FingerprintOverview,
  type FingerprintSettingsValues,
  type FingerprintTarget,
  type ProbeResult,
} from "../../shared/fingerprint";
import { DEFAULT_NEXT_PROMPT_SETTINGS, type NextPromptSettingsValues } from "../../shared/next-prompt";
import { pluginDataFile, writeJsonAtomic } from "../data-dir";
import { runPlainCompletion, withAbort } from "../next-prompt/predictor";
import {
  averageVectors,
  buildBaseline,
  buildFeatureScaler,
  CONFIRM_MARGIN,
  cosineDistance,
  DRIFT_MARGIN,
  extractProbeFeatures,
  FEATURE_COUNT,
  InsufficientProbeSample,
  isValidStoredSample,
  PROBE_PROMPT,
  projectFeatures,
  type FeatureScaler,
} from "./engine";

const storedEntrySchema = z.object({
  samples: z.array(
    z.array(z.number().min(0).max(1)).length(FEATURE_COUNT).refine(isValidStoredSample),
  ).max(15).refine((samples) => samples.length !== 1),
  history: z.array(probeResultSchema).max(FINGERPRINT_HISTORY_LIMIT),
});
const storedSchema = z.object({
  entries: z.record(z.string(), storedEntrySchema),
});
type StoredEntry = z.infer<typeof storedEntrySchema>;

type Probe = (target: FingerprintTarget, signal: AbortSignal) => Promise<string>;
type Job = { controller: AbortController; done: Promise<void> };
export interface FingerprintMonitorOptions {
  roundRetries?: number;
  roundRetryDelayMs?: number;
}
const DEFAULT_ROUND_RETRIES = 1;
const DEFAULT_ROUND_RETRY_DELAY_MS = 2_000;
const freshEntry = (): StoredEntry => ({ samples: [], history: [] });

function waitDelay(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason);
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

export class FingerprintMonitor {
  private settings = DEFAULT_FINGERPRINT_SETTINGS;
  private readonly entries = new Map<string, StoredEntry>();
  private readonly jobs = new Map<string, Job>();
  private readonly backendQueues = new Map<string, Promise<void>>();
  private readonly due = new Map<string, number>();
  private readonly failures = new Map<string, number>();
  private timer?: ReturnType<typeof setTimeout>;
  private persistTimer?: ReturnType<typeof setTimeout>;
  private closed = false;
  private dirty = false;
  private saving = Promise.resolve();
  readonly ready: Promise<void>;
  private readonly file: string;
  private readonly probe: Probe;
  private readonly publish: (overview: FingerprintOverview) => void;
  private readonly now: () => number;
  private readonly roundRetries: number;
  private readonly roundRetryDelayMs: number;

  constructor(
    file: string,
    probe: Probe,
    publish: (overview: FingerprintOverview) => void,
    now = Date.now,
    options: FingerprintMonitorOptions = {},
  ) {
    this.file = file;
    this.probe = probe;
    this.publish = publish;
    this.now = now;
    this.roundRetries = options.roundRetries ?? DEFAULT_ROUND_RETRIES;
    this.roundRetryDelayMs = options.roundRetryDelayMs ?? DEFAULT_ROUND_RETRY_DELAY_MS;
    this.ready = readFile(file, "utf8").then((text) => {
      const parsed = storedSchema.safeParse(JSON.parse(text));
      if (!parsed.success) throw new Error("Invalid probe data");
      for (const [key, value] of Object.entries(parsed.data.entries)) this.entries.set(key, value);
    }).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") console.warn("[fingerprint] Could not load probe history");
    });
  }

  private get interval() {
    return this.settings.intervalMinutes * 60_000;
  }

  private buildScaler(): FeatureScaler | null {
    const allSamples: number[][] = [];
    let calibratedTargets = 0;
    for (const target of this.settings.targets) {
      const samples = this.entries.get(targetKey(target))?.samples;
      if (samples?.length) {
        calibratedTargets++;
        allSamples.push(...samples);
      }
    }
    return buildFeatureScaler(allSamples, calibratedTargets);
  }

  snapshot(): FingerprintOverview {
    const scaler = this.buildScaler();
    return {
      items: this.settings.targets.map((target) => {
        const key = targetKey(target);
        const { history, samples } = this.entries.get(key) ?? freshEntry();
        const threshold = samples.length ? buildBaseline(samples, scaler).threshold : null;
        return {
          target, history, threshold, baselineCount: samples.length,
          status: this.jobs.has(key) ? "running" : history[0]?.status ?? "uncalibrated",
        };
      }),
    };
  }

  configure(settings: FingerprintSettingsValues) {
    if (this.closed) return;
    const resetDue = this.settings.intervalMinutes !== settings.intervalMinutes || this.settings.enabled !== settings.enabled;
    this.settings = settings;
    const keys = new Set(settings.targets.map(targetKey));
    const enabled = new Set(settings.targets.filter((target) => target.enabled).map(targetKey));
    for (const [key, job] of this.jobs) {
      if (!enabled.has(key)) job.controller.abort();
    }
    for (const key of this.entries.keys()) {
      if (!keys.has(key)) {
        this.entries.delete(key);
        this.schedulePersist();
      }
    }
    for (const key of this.failures.keys()) if (!enabled.has(key)) this.failures.delete(key);
    for (const key of this.due.keys()) if (resetDue || !enabled.has(key)) this.due.delete(key);
    for (const key of enabled) if (!this.due.has(key)) this.due.set(key, this.now() + this.interval);
    this.publish(this.snapshot());
    this.schedule();
  }

  private schedule() {
    clearTimeout(this.timer);
    this.timer = undefined;
    if (this.closed || !this.settings.enabled) return;
    const eligible = this.settings.targets.filter((target) => {
      const key = targetKey(target);
      return target.enabled && !this.jobs.has(key) && Boolean(this.entries.get(key)?.samples.length);
    });
    if (!eligible.length) return;
    const next = Math.min(...eligible.map((target) => this.due.get(targetKey(target)) ?? this.now()));
    this.timer = setTimeout(() => {
      this.timer = undefined;
      for (const target of eligible) {
        const key = targetKey(target);
        if ((this.due.get(key) ?? 0) <= this.now()) this.start(key, false);
      }
      this.schedule();
    }, Math.max(0, next - this.now()));
    (this.timer as unknown as { unref?: () => void }).unref?.();
  }

  startAll(): number {
    return this.settings.targets.filter((target) => this.start(targetKey(target), false)).length;
  }

  start(key: string, record: boolean): boolean {
    const target = this.settings.targets.find((item) => targetKey(item) === key);
    const entry = this.entries.get(key) ?? freshEntry();
    if (this.closed || !target?.enabled || this.jobs.has(key) || (!record && !entry.samples.length)) return false;
    const controller = new AbortController();
    const done = Promise.resolve()
      .then(() => this.enqueueBackend(target.backend, controller.signal, () => this.run(target, record, controller.signal)))
      .catch(() => {})
      .finally(() => {
        this.jobs.delete(key);
        if (!this.closed) {
          this.publish(this.snapshot());
          this.schedule();
        }
      });
    this.jobs.set(key, { controller, done });
    this.publish(this.snapshot());
    this.schedule();
    return true;
  }

  private async enqueueBackend<T>(backend: string, signal: AbortSignal, task: () => Promise<T>): Promise<T> {
    signal.throwIfAborted();
    const previous = this.backendQueues.get(backend) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const next = previous.then(() => gate);
    this.backendQueues.set(backend, next);
    try {
      await withAbort(previous, signal);
      signal.throwIfAborted();
      return await task();
    } finally {
      release();
      if (this.backendQueues.get(backend) === next) this.backendQueues.delete(backend);
    }
  }

  private async run(target: FingerprintTarget, record: boolean, signal: AbortSignal) {
    const key = targetKey(target);
    const entry = this.entries.get(key) ?? freshEntry();
    if (!record && !entry.samples.length) return;
    const { baselineRounds, confirmRounds } = this.settings;
    const sample = async () => {
      for (let attempt = 0; ; attempt++) {
        signal.throwIfAborted();
        try {
          return extractProbeFeatures(await this.probe(target, signal));
        } catch (error) {
          if (signal.aborted || this.closed || error instanceof InsufficientProbeSample || attempt >= this.roundRetries) {
            throw error;
          }
          await waitDelay(this.roundRetryDelayMs, signal);
        }
      }
    };
    let samples = entry.samples;
    let result: Omit<ProbeResult, "at">;
    try {
      if (record) {
        samples = [];
        for (let index = 0; index < baselineRounds; index++) samples.push(await sample());
        result = { status: "normal", distance: null, closestTarget: null, error: null };
      } else {
        const scaler = this.buildScaler();
        const baseline = buildBaseline(samples, scaler);
        const references = this.settings.targets.flatMap((candidate) => {
          const candidateKey = targetKey(candidate);
          const reference = this.entries.get(candidateKey)?.samples;
          if (!reference?.length) return [];
          const { backend, model, effort } = candidate;
          return [{
            key: candidateKey,
            target: { backend, model, effort },
            centroid: candidateKey === key ? baseline.centroid : buildBaseline(reference, scaler).centroid,
          }];
        });
        const rank = (vector: readonly number[]) => references
          .map((ref) => ({ key: ref.key, target: ref.target, distance: cosineDistance(vector, ref.centroid) }))
          .sort((a, b) => a.distance - b.distance);

        const initial = projectFeatures(await sample(), scaler);
        const initialDistance = cosineDistance(initial, baseline.centroid);
        let outliers = Number(initialDistance > baseline.threshold);
        const initialRanked = rank(initial);
        const initialBest = initialRanked[0] ?? null;
        const initialOther = initialRanked.find((item) => item.key !== key) ?? null;
        const initialClosestOther = initialBest !== null && initialBest.key !== key;
        const needsConfirm =
          initialClosestOther &&
          (outliers > 0 || (initialOther !== null && initialDistance - initialOther.distance > CONFIRM_MARGIN));
        const projected = [initial];
        if (needsConfirm) {
          for (let round = 0; round < confirmRounds; round++) {
            const next = projectFeatures(await sample(), scaler);
            projected.push(next);
            outliers += Number(cosineDistance(next, baseline.centroid) > baseline.threshold);
          }
        }
        const combined = projected.length === 1 ? initial : averageVectors(projected);
        const distance = cosineDistance(combined, baseline.centroid);
        const ranked = rank(combined);
        const best = ranked[0] ?? null;
        const bestOther = ranked.find((item) => item.key !== key) ?? null;
        const closestIsOther = best !== null && best.key !== key;
        const driftByMargin = bestOther !== null && distance - bestOther.distance > DRIFT_MARGIN;
        const isDrift = closestIsOther && (outliers >= 2 || driftByMargin);
        result = {
          status: isDrift ? "drift" : needsConfirm ? "warn" : "normal",
          distance,
          closestTarget: best ? { target: best.target, distance: best.distance } : null,
          error: null,
        };
      }
    } catch (error) {
      samples = entry.samples;
      result = { status: "error", distance: null, closestTarget: null, error: error instanceof InsufficientProbeSample ? "insufficient" : "backend" };
    }
    if (signal.aborted || this.closed) return;
    const failures = result.status === "error" ? Math.min(3, (this.failures.get(key) ?? 0) + 1) : 0;
    this.failures.set(key, failures);
    this.due.set(key, this.now() + this.interval * 2 ** failures);
    this.entries.set(key, { samples, history: [{ ...result, at: this.now() }, ...entry.history].slice(0, FINGERPRINT_HISTORY_LIMIT) });
    this.schedulePersist();
  }

  private schedulePersist() {
    this.dirty = true;
    if (this.persistTimer) return;
    this.persistTimer = setTimeout(() => {
      this.persistTimer = undefined;
      void this.flush();
    }, 500);
    (this.persistTimer as unknown as { unref?: () => void }).unref?.();
  }

  private flush() {
    if (!this.dirty) return this.saving;
    this.dirty = false;
    const payload = { entries: Object.fromEntries(this.entries) };
    this.saving = this.saving.then(() => writeJsonAtomic(this.file, payload)).catch(() => {
      this.dirty = true;
      console.warn("[fingerprint] Could not save probe history");
    });
    return this.saving;
  }

  async close() {
    this.closed = true;
    clearTimeout(this.timer);
    clearTimeout(this.persistTimer);
    for (const job of this.jobs.values()) job.controller.abort();
    await Promise.all([...this.jobs.values()].map((job) => job.done));
    await this.saving;
    await this.flush();
  }
}

export function registerFingerprint(
  server: PluginServerContext,
  readBackendSettings: () => Promise<NextPromptSettingsValues>,
) {
  const settings = server.registerSettings(fingerprintSettings);
  const subscribers = new Set<(overview: FingerprintOverview) => void>();
  let disposed = false;
  let settingsGeneration = 0;
  const monitor = new FingerprintMonitor(pluginDataFile("fingerprint-probes.json"), async (target, signal) => {
    const connection = target.backend === "openai-compatible" ? await withAbort(readBackendSettings(), signal) : DEFAULT_NEXT_PROMPT_SETTINGS;
    return runPlainCompletion(PROBE_PROMPT, { ...connection, backend: target.backend, model: target.model }, target.effort, signal);
  }, (overview) => {
    for (const push of subscribers) push(overview);
  });

  const stopSettings = settings.subscribe((state) => {
    const generation = ++settingsGeneration;
    if (state.status === "ready") {
      void monitor.ready.then(() => {
        if (!disposed && generation === settingsGeneration) monitor.configure(state.values);
      });
    }
  });
  const initialGeneration = settingsGeneration;
  const ready = Promise.all([monitor.ready, settings.read()]).then(([, state]) => {
    if (!disposed && initialGeneration === settingsGeneration && state.status === "ready") monitor.configure(state.values);
  }).catch(() => {});

  server.handle(runFingerprintRpc, async (input) => {
    await ready;
    return { started: input.action === "all" ? monitor.startAll() : Number(monitor.start(input.key, input.action === "record")) };
  });
  server.handle(watchFingerprintSubscription, (_input, { push, signal }) => {
    if (disposed || signal.aborted) return;
    let queue = Promise.resolve();
    const stop = () => {
      subscribers.delete(send);
      signal.removeEventListener("abort", stop);
    };
    const send = (overview: FingerprintOverview) => {
      queue = queue.then(async () => {
        if (subscribers.has(send) && !disposed && !signal.aborted) await push(overview);
      }).catch(stop);
    };
    signal.addEventListener("abort", stop, { once: true });
    void ready.then(() => {
      if (disposed || signal.aborted) {
        stop();
        return;
      }
      subscribers.add(send);
      send(monitor.snapshot());
    }).catch(stop);
  });

  return { async close() {
    disposed = true;
    stopSettings();
    subscribers.clear();
    await monitor.close();
  } };
}
