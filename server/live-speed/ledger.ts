import {
  LIVE_RATE_WINDOW_MS,
  LIVE_RATE_SECONDARY_MS,
  liveRateFor,
  LIVE_SPEED_BUCKET_MS,
  resolveAgentDisplayRate,
  type LiveSpeedSummary,
  type LiveSpeedAgent,
  type LiveSpeedBucket,
  type LiveSpeedProviderSummary,
  type LiveSpeedSnapshot,
  type LiveSpeedSource,
  type LiveSpeedWindow,
} from "../../shared/live-speed";
import {
  MAX_VALID_CALL_MS,
  MAX_VALID_TURN_MS,
  MIN_VALID_CALL_MS,
  bucketFloor,
  portion,
  spreadIntoBuckets,
  validStart,
  type TimedCallSpan,
} from "./buckets";
import {
  CAL_MAX,
  CAL_MIN,
  DEFAULT_CHARS_PER_TOKEN,
  MAX_POINT_SPAN_TOKENS,
  MIN_STREAM_SPAN_MS,
  type AgentTurnTracker,
  type UsageSnapshot,
} from "./turn-speed-meter";
import type { NativeTurnUsage } from "./antigravity-usage";

const RETENTION_MS = 65 * 60_000;
const MAX_CALLS = 15_000;
const MAX_AGENTS = 32;
const MINI_BUCKETS = 12;
export const NATIVE_LOG_PROVIDERS = new Set(["codex", "pi", "omp"]);

export interface LedgerOutputSpan {
  start: number | null;
  at: number;
  output: number;
}

export interface LedgerUntimedOutput {
  at: number;
  output: number;
}

export interface LedgerCall {
  key: string;
  provider: string;
  source: LiveSpeedSource;
  sessionId: string;
  parentSessionId: string | null;
  agentId: string | null;
  model: string | null;
  start: number | null;
  at: number;
  input: number;
  cacheRead: number;
  cacheWrite: number;
  output: number;
  spans?: LedgerOutputSpan[];
  untimed?: LedgerUntimedOutput[];
  inFlight?: true;
  nativeStartedAt?: number;
}

export interface AgentDirectoryMeta {
  agentId: string;
  sessionId: string | null;
  workspaceId: string | null;
  provider: string;
  model: string | null;
  title: string | null;
  status: string;
}

export function usageSig(u: UsageSnapshot): string {
  return [u.output, u.input, u.cached]
    .map((v) => (v === undefined || v === null ? "" : String(v)))
    .join("|");
}

export interface PendingTurnUsage {
  timingOnly?: boolean;
  provisionalIdle?: boolean;
  unboundIdle?: boolean;
  awaitingReceipt?: boolean;
  nativeBase?: UsageSnapshot;
  previousUsageSig?: string | null;
  agentId: string;
  sessionId: string;
  turnId: string;
  model: string | null;
  startedAt: number;
  endedAt: number;
  stepCount: number;
  baseline: string | null;
  superseded: boolean;
}

export interface PersistedLiveSpeed {
  version: 1;
  calibrations: Record<string, number>;
  liveCalls: LedgerCall[];
  pendingTurns?: PendingTurnUsage[];
  provisionalTurns?: PendingTurnUsage[];
  pendingTimings?: PendingTurnUsage[];
}

function round1(value: number): number {
  return Number(value.toFixed(1));
}

function uncoveredOutput(span: TimedCallSpan, left: number, right: number, covered?: readonly TimedCallSpan[]): number {
  let output = portion(span, left, right);
  if (!output || !covered?.length) return output;
  let cursor = left;
  for (const settled of covered) {
    if (settled.start === null || settled.at <= cursor) continue;
    if (settled.start >= span.at) break;
    output -= portion(span, Math.max(cursor, settled.start), Math.min(right, settled.at));
    cursor = settled.at;
    if (cursor >= span.at) break;
  }
  return output;
}

function spanOutputInWindow(span: TimedCallSpan, left: number, right: number): number {
  if (span.output <= 0 || span.at < left || span.at > right) return 0;
  if (span.start !== null && span.start < left) {
    return portion(span, left, right);
  }
  return span.output;
}

function spansEqual(a?: readonly LedgerOutputSpan[], b?: readonly LedgerOutputSpan[]): boolean {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i]!.start !== b[i]!.start || a[i]!.at !== b[i]!.at || a[i]!.output !== b[i]!.output) return false;
  }
  return true;
}

function untimedEqual(a?: readonly LedgerUntimedOutput[], b?: readonly LedgerUntimedOutput[]): boolean {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i]!.at !== b[i]!.at || a[i]!.output !== b[i]!.output) return false;
  }
  return true;
}

function validateSpans(
  raw: unknown,
  callOutput: number,
  callAt: number,
): LedgerOutputSpan[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  if (!Number.isSafeInteger(callOutput) || callOutput < 0 || !Number.isFinite(callAt)) return undefined;
  if (raw.length === 0) return [];
  const out: LedgerOutputSpan[] = [];
  let sum = 0;
  for (const item of raw) {
    if (!item || typeof item !== "object") return undefined;
    const s = item as Record<string, unknown>;
    if (typeof s.at !== "number" || !Number.isSafeInteger(s.at) || s.at < 0 || s.at > callAt) {
      return undefined;
    }
    if (typeof s.output !== "number" || !Number.isSafeInteger(s.output) || s.output <= 0) {
      return undefined;
    }
    if (s.start !== null) {
      if (typeof s.start !== "number" || !Number.isSafeInteger(s.start) || s.start < 0 || s.start > s.at) {
        return undefined;
      }
    }
    sum += s.output;
    if (sum > callOutput) return undefined;
    out.push({ start: s.start, at: s.at, output: s.output });
  }
  return out;
}

function validateUntimed(
  raw: unknown,
  maxOutput: number,
  callAt: number,
): LedgerUntimedOutput[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  if (!Number.isSafeInteger(maxOutput) || maxOutput < 0 || !Number.isFinite(callAt)) return undefined;
  if (raw.length === 0) return [];
  const out: LedgerUntimedOutput[] = [];
  let sum = 0;
  for (const item of raw) {
    if (!item || typeof item !== "object") return undefined;
    const u = item as Record<string, unknown>;
    if (typeof u.at !== "number" || !Number.isSafeInteger(u.at) || u.at < 0 || u.at > callAt) {
      return undefined;
    }
    if (typeof u.output !== "number" || !Number.isSafeInteger(u.output) || u.output <= 0) {
      return undefined;
    }
    sum += u.output;
    if (sum > maxOutput) return undefined;
    out.push({ at: u.at, output: u.output });
  }
  return out;
}

function normalizeCallSpans(call: LedgerCall): LedgerCall {
  if (call.spans === undefined && call.untimed === undefined) return call;
  const validatedSpans =
    call.spans !== undefined ? validateSpans(call.spans, call.output, call.at) : undefined;
  const spanSum = validatedSpans ? validatedSpans.reduce((sum, s) => sum + s.output, 0) : 0;
  const validatedUntimed =
    call.untimed !== undefined
      ? validateUntimed(call.untimed, Math.max(0, call.output - spanSum), call.at)
      : undefined;
  const { spans: _s, untimed: _u, ...rest } = call;
  return {
    ...rest,
    ...(validatedSpans !== undefined ? { spans: validatedSpans } : {}),
    ...(validatedUntimed !== undefined ? { untimed: validatedUntimed } : {}),
  };
}

interface SettledBucketTotals {
  outputTokens: number;
  arrivalTokens?: number;
  nativePulse?: number;
  byProvider: Record<string, number>;
  calls: number;
  callsByProvider: Record<string, number>;
  providerWindow: Map<
    string,
    {
      source: LiveSpeedSource;
      outputWindow: number;
      callsWindow: number;
      genTokens: number;
      genMs: number;
    }
  >;
}

interface IndexedLedgerCall {
  readonly call: LedgerCall;
  readonly callMs: number;
  readonly genQualified: boolean;
  readonly untimedLivePulse: boolean;
  readonly timedSpan: TimedCallSpan;
  readonly outputSpans: readonly TimedCallSpan[] | null;
  readonly untimedOutputs: readonly LedgerUntimedOutput[] | null;
  readonly untimedBucketShares: readonly [bucketAt: number, output: number][];
  readonly lastSpanOutputAt: number | null;
  readonly endBucket: number;
  readonly bucketShares: readonly [bucketAt: number, share: number][];
}

function indexLedgerCall(rawCall: LedgerCall): IndexedLedgerCall {
  const call = normalizeCallSpans(rawCall);
  const maxDurationMs = call.source === "live-stream" ? MAX_VALID_TURN_MS : MAX_VALID_CALL_MS;
  const rawSpans: TimedCallSpan[] | null = call.spans !== undefined
    ? call.spans.map((s) => ({
        start: s.start !== null && s.start < s.at && s.at - s.start <= maxDurationMs ? s.start : null,
        at: s.at,
        output: s.output,
      }))
    : null;
  const reclassifiedUntimed: LedgerUntimedOutput[] = [];
  let outputSpans: TimedCallSpan[] | null = null;
  if (rawSpans !== null) {
    outputSpans = [];
    for (const span of rawSpans) {
      if (
        call.source === "live-stream" &&
        (span.start === null || span.start >= span.at) &&
        span.output > MAX_POINT_SPAN_TOKENS
      ) {
        reclassifiedUntimed.push({ at: span.at, output: span.output });
      } else {
        outputSpans.push(span);
      }
    }
  }
  const untimedOutputs: readonly LedgerUntimedOutput[] | null =
    call.untimed !== undefined || reclassifiedUntimed.length > 0
      ? [...(call.untimed ?? []), ...reclassifiedUntimed]
      : null;
  const hasExplicitAttribution = outputSpans !== null || untimedOutputs !== null;
  const shortCodex = call.source === "native-log" && call.provider === "codex" && call.start !== null &&
    call.start < call.at && call.at - call.start < MIN_VALID_CALL_MS;
  const valid = shortCodex ? call.start : validStart(call.start, call.at, maxDurationMs);
  const callMs = valid !== null ? call.at - valid : 0;
  const genQualified =
    !hasExplicitAttribution &&
    callMs >= 500 &&
    call.output > 0;
  const untimedLivePulse = !hasExplicitAttribution && call.source === "live-stream" && valid === null;
  const timedSpan: TimedCallSpan = valid !== null
    ? { start: valid, at: call.at, output: call.output }
    : { start: call.start, at: call.at, output: call.output };
  const endBucket = bucketFloor(call.at);
  const bucketShares: [number, number][] = [];
  const untimedBucketShares: [number, number][] = [];
  let lastSpanOutputAt: number | null = null;
  if (outputSpans !== null) {
    const shareMap = new Map<number, number>();
    for (const span of outputSpans) {
      if (span.output <= 0) continue;
      if (lastSpanOutputAt === null || span.at > lastSpanOutputAt) lastSpanOutputAt = span.at;
      const spanEndBucket = bucketFloor(span.at);
      if (span.start === null || span.start >= span.at) {
        shareMap.set(spanEndBucket, (shareMap.get(spanEndBucket) ?? 0) + span.output);
      } else {
        const firstBucket = bucketFloor(span.start);
        for (let b = firstBucket; b <= spanEndBucket; b += LIVE_SPEED_BUCKET_MS) {
          const share = portion(span, b, b + LIVE_SPEED_BUCKET_MS);
          if (share > 0) shareMap.set(b, (shareMap.get(b) ?? 0) + share);
        }
      }
    }
    for (const entry of shareMap) bucketShares.push(entry);
  } else if (!hasExplicitAttribution && !untimedLivePulse && call.output > 0) {
    if (timedSpan.start === null || timedSpan.start >= timedSpan.at) {
      bucketShares.push([endBucket, call.output]);
    } else {
      const firstBucket = bucketFloor(timedSpan.start);
      for (let b = firstBucket; b <= endBucket; b += LIVE_SPEED_BUCKET_MS) {
        const share = portion(timedSpan, b, b + LIVE_SPEED_BUCKET_MS);
        if (share > 0) bucketShares.push([b, share]);
      }
    }
  }
  if (untimedOutputs !== null) {
    const untimedMap = new Map<number, number>();
    for (const u of untimedOutputs) {
      if (u.output <= 0) continue;
      if (lastSpanOutputAt === null || u.at > lastSpanOutputAt) lastSpanOutputAt = u.at;
      const b = bucketFloor(u.at);
      untimedMap.set(b, (untimedMap.get(b) ?? 0) + u.output);
    }
    for (const entry of untimedMap) untimedBucketShares.push(entry);
  }
  return {
    call,
    callMs,
    genQualified,
    untimedLivePulse,
    timedSpan,
    outputSpans,
    untimedOutputs,
    untimedBucketShares,
    lastSpanOutputAt,
    endBucket,
    bucketShares,
  };
}

export class UnifiedSpeedLedger {
  private readonly calls = new Map<string, IndexedLedgerCall>();
  private readonly stepIndexes = new Map<string, Set<number>>();
  private toolEstimates = new WeakMap<AgentTurnTracker, {
    turnId: string; spans: Map<string, TimedCallSpan>;
  }>();
  private readonly pendingTurns = new Map<string, PendingTurnUsage>();
  private readonly liveSessionCounts = new Map<string, number>();
  private readonly callsByBucket = new Map<number, Set<IndexedLedgerCall>>();
  private readonly settledBuckets = new Map<number, SettledBucketTotals>();
  private readonly calibrations = new Map<string, number>();
  private readonly agentsById = new Map<string, AgentDirectoryMeta>();
  private readonly agentsBySession = new Map<string, AgentDirectoryMeta>();
  private parentLinks = new Map<string, string>();
  private activeExternalSessions = new Set<string>();
  private minCallAt = Infinity;
  private maxCallAt = -Infinity;

  constructor(_now = Date.now()) {}

  private ensureSettledBucket(bucketAt: number): SettledBucketTotals {
    let bucket = this.settledBuckets.get(bucketAt);
    if (!bucket) {
      bucket = {
        outputTokens: 0,
        byProvider: {},
        calls: 0,
        callsByProvider: {},
        providerWindow: new Map(),
      };
      this.settledBuckets.set(bucketAt, bucket);
    }
    return bucket;
  }

  private applySettledDelta(entry: IndexedLedgerCall, sign: 1 | -1): void {
    const {
      call,
      endBucket,
      bucketShares,
      untimedBucketShares,
      genQualified,
      callMs,
      outputSpans,
      untimedOutputs,
    } = entry;
    const provider = call.provider;
    const spreadOutputWindow = outputSpans !== null || untimedOutputs !== null;

    for (let i = 0; i < bucketShares.length; i++) {
      const [bucketAt, share] = bucketShares[i]!;
      const delta = sign * share;
      const b = sign === 1 ? this.ensureSettledBucket(bucketAt) : this.settledBuckets.get(bucketAt);
      if (!b) continue;
      b.outputTokens += delta;
      const nextProv = (b.byProvider[provider] ?? 0) + delta;
      if (nextProv > 0) b.byProvider[provider] = nextProv;
      else delete b.byProvider[provider];
      if (spreadOutputWindow) {
        let pw = b.providerWindow.get(provider);
        if (!pw && sign === 1) {
          pw = { source: call.source, outputWindow: 0, callsWindow: 0, genTokens: 0, genMs: 0 };
          b.providerWindow.set(provider, pw);
        }
        if (pw) {
          pw.outputWindow += delta;
          if (pw.callsWindow <= 0 && pw.outputWindow <= 0 && pw.genTokens <= 0 && pw.genMs <= 0) {
            b.providerWindow.delete(provider);
          }
        }
      }
      if (sign === -1 && b.outputTokens <= 0 && b.calls <= 0 && b.providerWindow.size === 0) {
        this.settledBuckets.delete(bucketAt);
      }
    }

    for (let i = 0; i < untimedBucketShares.length; i++) {
      const [bucketAt, share] = untimedBucketShares[i]!;
      const delta = sign * share;
      const b = sign === 1 ? this.ensureSettledBucket(bucketAt) : this.settledBuckets.get(bucketAt);
      if (!b) continue;
      b.arrivalTokens = (b.arrivalTokens ?? 0) + delta;
      let pw = b.providerWindow.get(provider);
      if (!pw && sign === 1) {
        pw = { source: call.source, outputWindow: 0, callsWindow: 0, genTokens: 0, genMs: 0 };
        b.providerWindow.set(provider, pw);
      }
      if (pw) {
        pw.outputWindow += delta;
        if (pw.callsWindow <= 0 && pw.outputWindow <= 0 && pw.genTokens <= 0 && pw.genMs <= 0) {
          b.providerWindow.delete(provider);
        }
      }
      if (sign === -1 && b.outputTokens <= 0 && b.calls <= 0 && b.providerWindow.size === 0) {
        this.settledBuckets.delete(bucketAt);
      }
    }

    const endB = sign === 1 ? this.ensureSettledBucket(endBucket) : this.settledBuckets.get(endBucket);
    if (!endB) return;
    if (!spreadOutputWindow && call.start === null) {
      endB.arrivalTokens = (endB.arrivalTokens ?? 0) + sign * call.output;
      if (call.source === "native-log") endB.nativePulse = (endB.nativePulse ?? 0) + sign * call.output;
    }
    endB.calls += sign;
    const nextCalls = (endB.callsByProvider[provider] ?? 0) + sign;
    if (nextCalls > 0) endB.callsByProvider[provider] = nextCalls;
    else delete endB.callsByProvider[provider];

    let pw = endB.providerWindow.get(provider);
    if (!pw && sign === 1) {
      pw = { source: call.source, outputWindow: 0, callsWindow: 0, genTokens: 0, genMs: 0 };
      endB.providerWindow.set(provider, pw);
    }
    if (pw) {
      if (!spreadOutputWindow) pw.outputWindow += sign * call.output;
      pw.callsWindow += sign;
      if (genQualified) {
        pw.genTokens += sign * call.output;
        pw.genMs += sign * callMs;
      }
      if (pw.callsWindow <= 0 && pw.outputWindow <= 0 && pw.genTokens <= 0 && pw.genMs <= 0) {
        endB.providerWindow.delete(provider);
      }
    }
    if (sign === -1 && endB.outputTokens <= 0 && endB.calls <= 0 && endB.providerWindow.size === 0) {
      this.settledBuckets.delete(endBucket);
    }
  }

  private addIndexedCall(entry: IndexedLedgerCall): void {
    this.calls.set(entry.call.key, entry);
    const step = /^(live:.+:step:)(\d+)$/.exec(entry.call.key);
    if (step) {
      const indexes = this.stepIndexes.get(step[1]!) ?? new Set<number>();
      indexes.add(Number(step[2]));
      this.stepIndexes.set(step[1]!, indexes);
    }
    this.updateLiveSessionCount(entry.call, 1);
    let bucketSet = this.callsByBucket.get(entry.endBucket);
    if (!bucketSet) {
      bucketSet = new Set();
      this.callsByBucket.set(entry.endBucket, bucketSet);
    }
    bucketSet.add(entry);
    this.applySettledDelta(entry, 1);
    if (entry.call.at < this.minCallAt) this.minCallAt = entry.call.at;
    if (entry.call.at > this.maxCallAt) this.maxCallAt = entry.call.at;
  }

  private deleteIndexedCall(entry: IndexedLedgerCall): void {
    this.calls.delete(entry.call.key);
    const step = /^(live:.+:step:)(\d+)$/.exec(entry.call.key);
    if (step) {
      const indexes = this.stepIndexes.get(step[1]!);
      indexes?.delete(Number(step[2]));
      if (!indexes?.size) this.stepIndexes.delete(step[1]!);
    }
    this.updateLiveSessionCount(entry.call, -1);
    const bucketSet = this.callsByBucket.get(entry.endBucket);
    if (bucketSet) {
      bucketSet.delete(entry);
      if (bucketSet.size === 0) this.callsByBucket.delete(entry.endBucket);
    }
    this.applySettledDelta(entry, -1);
  }

  private recomputeBounds(): void {
    let min = Infinity;
    let max = -Infinity;
    for (const entry of this.calls.values()) {
      const at = entry.call.at;
      if (at < min) min = at;
      if (at > max) max = at;
    }
    this.minCallAt = min;
    this.maxCallAt = max;
  }

  hydrateFromDisk(state: PersistedLiveSpeed, now = Date.now()): void {
    if (!state || state.version !== 1) return;
    for (const [model, value] of Object.entries(state.calibrations ?? {})) {
      if (typeof value === "number" && Number.isFinite(value) && value > CAL_MIN && !this.calibrations.has(model)) {
        this.calibrations.set(model, Math.min(CAL_MAX, value));
      }
    }
    const cutoff = now - RETENTION_MS;
    for (const [pending, timingOnly, provisionalIdle] of [
      [state.pendingTimings, true, false],
      [state.provisionalTurns, false, true],
      [state.pendingTurns, false, false],
    ] as const) {
      if (!Array.isArray(pending)) continue;
      for (const turn of pending) {
        if (!turn || typeof turn.agentId !== "string" || !turn.agentId || typeof turn.turnId !== "string" || !turn.turnId ||
          typeof turn.sessionId !== "string" || !turn.sessionId || typeof turn.superseded !== "boolean" ||
          !(turn.model === null || typeof turn.model === "string") || !(turn.baseline === null || typeof turn.baseline === "string") ||
          !Number.isSafeInteger(turn.stepCount) || turn.stepCount < 0 || turn.stepCount > MAX_CALLS ||
          !Number.isSafeInteger(turn.startedAt) || !Number.isSafeInteger(turn.endedAt) || turn.startedAt > turn.endedAt ||
          turn.endedAt < cutoff || turn.endedAt > now) continue;
        this.deferTurn({ ...turn, timingOnly, provisionalIdle });
      }
    }
    for (const rawCall of state.liveCalls ?? []) {
      if (!rawCall || typeof rawCall.key !== "string" || typeof rawCall.at !== "number") continue;
      if (rawCall.at < cutoff) continue;
      const call = normalizeCallSpans(rawCall);
      const prior = this.calls.get(call.key);
      if (prior) this.deleteIndexedCall(prior);
      this.addIndexedCall(indexLedgerCall(call));
    }
  }

  exportState(now = Date.now()): PersistedLiveSpeed {
    this.prune(now);
    const calibrations: Record<string, number> = {};
    for (const [k, v] of this.calibrations) calibrations[k] = Number(v.toFixed(4));
    const liveCalls: LedgerCall[] = [];
    for (const entry of this.calls.values()) {
      if (entry.call.source === "live-stream") liveCalls.push(entry.call);
    }
    const pendingTurns: PendingTurnUsage[] = [];
    const provisionalTurns: PendingTurnUsage[] = [];
    const pendingTimings: PendingTurnUsage[] = [];
    for (const turn of this.pendingTurns.values()) {
      if (turn.timingOnly) pendingTimings.push(turn);
      else if (turn.provisionalIdle) provisionalTurns.push(turn);
      else pendingTurns.push(turn);
    }
    return {
      version: 1,
      calibrations,
      liveCalls,
      ...(pendingTurns.length ? { pendingTurns } : {}),
      ...(provisionalTurns.length ? { provisionalTurns } : {}),
      ...(pendingTimings.length ? { pendingTimings } : {}),
    };
  }

  reset(_now = Date.now()): void {
    this.calls.clear();
    this.stepIndexes.clear();
    this.toolEstimates = new WeakMap();
    this.pendingTurns.clear();
    this.liveSessionCounts.clear();
    this.callsByBucket.clear();
    this.settledBuckets.clear();
    this.calibrations.clear();
    this.minCallAt = Infinity;
    this.maxCallAt = -Infinity;
  }

  updateDirectory(meta: AgentDirectoryMeta): void {
    const previous = this.agentsById.get(meta.agentId);
    if (previous?.sessionId && previous.sessionId !== meta.sessionId
      && this.agentsBySession.get(previous.sessionId)?.agentId === meta.agentId) {
      this.agentsBySession.delete(previous.sessionId);
    }
    this.agentsById.set(meta.agentId, meta);
    if (meta.sessionId) {
      const prior = this.agentsBySession.get(meta.sessionId);
      if (!prior || prior.agentId === meta.agentId || meta.status === "running") {
        this.agentsBySession.set(meta.sessionId, meta);
      }
    }
  }

  removeDirectory(agentId: string): void {
    const existing = this.agentsById.get(agentId);
    if (!existing) return;
    this.agentsById.delete(agentId);
    if (existing.sessionId && this.agentsBySession.get(existing.sessionId)?.agentId === agentId) {
      this.agentsBySession.delete(existing.sessionId);
    }
  }

  updateParentLinks(
    links: ReadonlyArray<{ provider: string; sessionId: string; parentSessionId: string }>,
  ): boolean {
    const next = new Map<string, string>();
    for (const link of links) {
      if (!link.provider || !link.sessionId || !link.parentSessionId || link.sessionId === link.parentSessionId) {
        continue;
      }
      next.set(`${link.provider}:${link.sessionId}`, link.parentSessionId);
    }
    if (next.size === this.parentLinks.size) {
      let same = true;
      for (const [k, v] of next) {
        if (this.parentLinks.get(k) !== v) {
          same = false;
          break;
        }
      }
      if (same) return false;
    }
    this.parentLinks = next;
    return true;
  }

  updateActiveExternalSessions(
    sessions: ReadonlyArray<{ provider: string; sessionId: string }>,
  ): boolean {
    const next = new Set<string>();
    for (const item of sessions) {
      if (!item.provider || !item.sessionId) continue;
      next.add(`${item.provider}:${item.sessionId}`);
    }
    if (next.size === this.activeExternalSessions.size) {
      let same = true;
      for (const key of next) {
        if (!this.activeExternalSessions.has(key)) {
          same = false;
          break;
        }
      }
      if (same) return false;
    }
    this.activeExternalSessions = next;
    return true;
  }

  hasActiveExternalSessions(): boolean {
    for (const key of this.activeExternalSessions) {
      if (this.parentLinks.has(key)) return true;
    }
    return false;
  }

  removeDirectNativeCalls(provider: string, sessionId: string): boolean {
    let deleted = false;
    let boundsAffected = false;
    for (const entry of [...this.calls.values()]) {
      if (
        entry.call.source === "native-log" &&
        entry.call.provider === provider &&
        entry.call.sessionId === sessionId
      ) {
        if (entry.call.at === this.minCallAt || entry.call.at === this.maxCallAt) {
          boundsAffected = true;
        }
        this.deleteIndexedCall(entry);
        deleted = true;
      }
    }
    if (boundsAffected) this.recomputeBounds();
    return deleted;
  }

  bindLiveStreamSessionId(provider: string, agentId: string, sessionId: string): boolean {
    if (!provider || !agentId || !sessionId || sessionId === agentId) return false;
    let updated = false;
    if (provider === "antigravity") {
      for (const turn of this.pendingTurns.values()) {
        if (turn.agentId !== agentId || turn.sessionId !== agentId) continue;
        turn.sessionId = sessionId;
        updated = true;
      }
    }
    for (const entry of [...this.calls.values()]) {
      if (
        entry.call.source === "live-stream" &&
        entry.call.provider === provider &&
        entry.call.agentId === agentId &&
        entry.call.sessionId === agentId
      ) {
        this.deleteIndexedCall(entry);
        this.addIndexedCall(indexLedgerCall({ ...entry.call, sessionId }));
        updated = true;
      }
    }
    return updated;
  }

  private updateLiveSessionCount(call: LedgerCall, delta: number): void {
    if (call.source !== "live-stream" || !call.sessionId) return;
    const key = `${call.provider}:${call.sessionId}`;
    const next = (this.liveSessionCounts.get(key) ?? 0) + delta;
    if (next > 0) this.liveSessionCounts.set(key, next);
    else this.liveSessionCounts.delete(key);
  }

  hasLiveStreamSession(provider: string, sessionId: string): boolean {
    return !NATIVE_LOG_PROVIDERS.has(provider) &&
      (this.agentsBySession.get(sessionId)?.provider === provider || this.liveSessionCounts.has(`${provider}:${sessionId}`));
  }

  learnedCalibration(model: string): number | undefined {
    return this.calibrations.get(model);
  }

  charsPerTokenFor(model: string | null): number {
    return (model ? this.calibrations.get(model) : undefined) ?? DEFAULT_CHARS_PER_TOKEN;
  }

  setCalibration(model: string, value: number): void {
    if (!model || !Number.isFinite(value)) return;
    this.calibrations.set(model, Math.min(CAL_MAX, Math.max(CAL_MIN, value)));
  }

  deferTurn(turn: PendingTurnUsage): void {
    this.pendingTurns.set(`live:${turn.agentId}:${turn.turnId}`, turn);
    if (this.pendingTurns.size > MAX_CALLS) this.pendingTurns.delete(this.pendingTurns.keys().next().value!);
  }

  pendingFor(agentId: string, turnId?: string | null): PendingTurnUsage | undefined {
    if (turnId) {
      const turn = this.pendingTurns.get(`live:${agentId}:${turnId}`);
      return turn?.timingOnly ? undefined : turn;
    }
    for (const turn of this.pendingTurns.values()) {
      if (turn.agentId === agentId && !turn.superseded && !turn.timingOnly) return turn;
    }
    return undefined;
  }

  pendingUsage(): IterableIterator<PendingTurnUsage> {
    return this.pendingTurns.values();
  }

  isPending(turn: PendingTurnUsage): boolean {
    return this.pendingTurns.get(`live:${turn.agentId}:${turn.turnId}`) === turn;
  }

  hasSupersededTurn(agentId: string, candidate?: UsageSnapshot): boolean {
    for (const turn of this.pendingTurns.values()) {
      if (turn.agentId !== agentId || !turn.superseded || turn.timingOnly) continue;
      if (candidate?.output == null || (!turn.nativeBase && !turn.awaitingReceipt && !turn.unboundIdle)) return true;
      const sig = usageSig(candidate);
      if (sig === turn.baseline || sig === turn.previousUsageSig) return true;
      const base = turn.nativeBase ?? this.turnUsage(turn);
      if (candidate.output === base.output && (candidate.input == null || candidate.input === base.input) &&
          (candidate.cached == null || candidate.cached === base.cached)) return true;
    }
    return false;
  }

  forgetTurn(agentId: string, turnId: string): boolean {
    return this.pendingTurns.delete(`live:${agentId}:${turnId}`);
  }

  private *turnEntries(turn: PendingTurnUsage): IterableIterator<IndexedLedgerCall> {
    const prefix = `live:${turn.agentId}:${turn.turnId}:`;
    const steps = prefix + "step:";
    const indexes = this.stepIndexes.get(steps);
    for (const i of indexes ? [...indexes].sort((a, b) => a - b) : []) {
      const entry = this.calls.get(steps + i);
      if (entry) yield entry;
    }
    const remainder = this.calls.get(prefix + "rem");
    if (remainder) yield remainder;
  }

  needsTiming(turn: PendingTurnUsage): boolean {
    for (const entry of this.turnEntries(turn)) {
      if (entry.call.output > 0 && (entry.untimedLivePulse || entry.untimedOutputs?.length)) return true;
    }
    return false;
  }

  turnUsage(turn: PendingTurnUsage): UsageSnapshot {
    let output = 0, input = 0, cached = 0, cacheWrite = 0;
    for (const { call } of this.turnEntries(turn)) {
      output += call.output;
      input += call.input;
      cached += call.cacheRead;
      cacheWrite += call.cacheWrite;
    }
    return { output, input, cached, cacheWrite };
  }

  runningProgress(agentId: string, turnId: string): LedgerCall | undefined {
    const key = `live:${agentId}:${turnId}`;
    const call = this.calls.get(key + ":rem")?.call;
    return call?.inFlight || this.pendingTurns.get(key)?.awaitingReceipt ? call : undefined;
  }

  private hasSparseSteps(turn: PendingTurnUsage): boolean {
    const indexes = this.stepIndexes.get(`live:${turn.agentId}:${turn.turnId}:step:`);
    if (!indexes) return false;
    for (const index of indexes) if (index >= indexes.size) return true;
    return false;
  }

  updateRunningTurn(turn: PendingTurnUsage, usage: NativeTurnUsage): boolean {
    const at = usage.lastRequestAt;
    if (!at || at > turn.endedAt || at <= turn.startedAt || at < turn.endedAt - RETENTION_MS || !usage.output) return false;
    const key = `live:${turn.agentId}:${turn.turnId}:rem`;
    const prev = this.calls.get(key)?.call;
    if (prev && (prev.at > at || prev.sessionId !== turn.sessionId)) return false;
    const requests = usage.ordered ?? usage.spans ?? [];
    let input = usage.input, cacheRead = usage.cached, cacheWrite = usage.cacheWrite, output = usage.output;
    const steps = [...this.turnEntries(turn)].map(e => e.call).filter(call => call.key !== key);
    const sparse = this.hasSparseSteps(turn);
    let index = 0;
    for (const call of steps) {
      if (call.source !== "live-stream" || call.provider !== "antigravity" || call.agentId !== turn.agentId ||
          call.sessionId !== turn.sessionId || call.at > turn.endedAt + 250) return false;
      if (call.at > at && (!sparse || (call.start ?? call.at) > at + 250)) return false;
      if (!sparse) {
        let remaining = call.output;
        while (remaining > 0) {
          const part = requests[index++];
          if (!part || part.at > call.at || part.output > remaining) return false;
          remaining -= part.output;
        }
      }
      input -= call.input;
      cacheRead -= call.cacheRead;
      cacheWrite -= call.cacheWrite;
      output -= call.output;
    }
    if (input < 0 || cacheRead < 0 || cacheWrite < 0 || output < 0 || (!sparse && !output)) return false;
    const tail = requests.slice(index);
    if (sparse) {
      if (tail.some(part => part.output <= 0 || part.at > at) ||
          tail.reduce((n, part) => n + part.output, 0) !== usage.output) return false;
      for (const step of steps) this.removeCall(step.key);
      input = usage.input;
      cacheRead = usage.cached;
      cacheWrite = usage.cacheWrite;
      output = usage.output;
    }
    const spans = tail.filter(s => s.start !== null);
    const untimed = tail.filter(s => s.start === null).map(({ at, output }) => ({ at, output }));
    return this.upsertCall({
      key, source: "live-stream", provider: "antigravity", agentId: turn.agentId,
      sessionId: turn.sessionId, parentSessionId: null, model: turn.model, at, start: null,
      input, cacheRead, cacheWrite, output, spans, inFlight: true, nativeStartedAt: turn.startedAt,
      ...(untimed.length ? { untimed } : {}),
    });
  }

  applyNativeTiming(turn: PendingTurnUsage, usage: NativeTurnUsage): boolean {
    if (!usage.spans?.length) return false;
    const requests = usage.ordered ?? usage.spans;
    const replacements: LedgerCall[] = [];
    const calls: LedgerCall[] = [];
    let input = 0, cached = 0, written = 0, output = 0, index = 0;
    for (const { call } of this.turnEntries(turn)) {
      if (call.source !== "live-stream" || call.provider !== "antigravity" || call.agentId !== turn.agentId ||
          call.sessionId !== turn.sessionId || call.at > turn.endedAt + 250) return false;
      input += call.input;
      cached += call.cacheRead;
      written += call.cacheWrite;
      output += call.output;
      calls.push(call);
    }
    if (!calls.length || input !== usage.input || cached !== usage.cached || written !== usage.cacheWrite ||
        output !== usage.output) return false;
    const sparse = this.hasSparseSteps(turn);
    const key = `live:${turn.agentId}:${turn.turnId}:rem`;
    const targets = sparse ? [{
      ...calls[0]!, key, at: turn.endedAt, start: null, input, cacheRead: cached, cacheWrite: written, output,
    }] : calls;
    for (const call of targets) {
      if (!call.output) continue;
      const spans: LedgerOutputSpan[] = [];
      const untimed: LedgerUntimedOutput[] = [];
      let remaining = call.output;
      while (remaining > 0) {
        const span = requests[index++];
        if (!span || span.at > call.at || span.at > turn.endedAt || span.output > remaining || span.output <= 0) return false;
        if (span.start === null) untimed.push({ at: span.at, output: span.output });
        else spans.push(span);
        remaining -= span.output;
      }
      const { untimed: _untimed, inFlight: _inFlight, nativeStartedAt: _nativeStartedAt, ...rest } = call;
      replacements.push({ ...rest, spans, ...(untimed.length ? { untimed } : {}) });
    }
    if (index !== requests.length) return false;
    if (sparse) {
      for (const call of calls) if (call.key !== key) this.removeCall(call.key);
    }
    for (const call of replacements) this.upsertCall(call);
    if (!usage.ordered) this.forgetTurn(turn.agentId, turn.turnId);
    return true;
  }

  reconcileTurn(turn: PendingTurnUsage, usage: UsageSnapshot, tail: readonly LedgerOutputSpan[] = []): void {
    if (usage.output == null || usage.output < 0 || !Number.isSafeInteger(usage.output)) return;
    this.forgetTurn(turn.agentId, turn.turnId);
    const prefix = `live:${turn.agentId}:${turn.turnId}:`;
    const key = prefix + "rem";
    const prior = this.calls.get(key)?.call;
    const steps: LedgerCall[] = [];
    let output = 0, input = 0, cached = 0, written = 0;
    for (const { call: step } of this.turnEntries(turn)) {
      if (step.key === key) continue;
      steps.push(step);
      output += step.output;
      input += step.input;
      cached += step.cacheRead;
      written += step.cacheWrite;
    }
    const totalIn = usage.input ?? input + (prior?.input ?? 0);
    const totalRead = usage.cached ?? cached + (prior?.cacheRead ?? 0);
    const totalWrite = usage.cacheWrite ?? written + (prior?.cacheWrite ?? 0);
    if (output > usage.output || input > totalIn || cached > totalRead || written > totalWrite) {
      for (const step of steps) this.removeCall(step.key);
      output = input = cached = written = 0;
    }
    const remainder = usage.output - output;
    if (remainder === 0 && input === totalIn && cached === totalRead && written === totalWrite) {
      this.removeCall(key);
      return;
    }
    if (prior && !prior.inFlight && prior.output === remainder && prior.input === totalIn - input &&
        prior.cacheRead === totalRead - cached && prior.cacheWrite === totalWrite - written) return;
    const spans = [...(prior?.spans ?? []), ...tail];
    const observed = spans.reduce((n, s) => n + s.output, 0);
    const untimed = observed > remainder ? remainder : remainder - observed;
    this.upsertCall({
      key, source: "live-stream", provider: "antigravity", agentId: turn.agentId,
      sessionId: turn.sessionId, parentSessionId: null, model: turn.model,
      at: turn.endedAt, start: null, input: totalIn - input,
      cacheRead: totalRead - cached, cacheWrite: totalWrite - written, output: remainder,
      ...(observed > 0 && observed <= remainder ? { spans } : {}),
      ...(untimed > 0 ? { untimed: [{ at: turn.endedAt, output: untimed }] } : {}),
    });
  }

  upsertCall(rawCall: LedgerCall, now = Date.now()): boolean {
    const call = normalizeCallSpans(rawCall);
    const existingEntry = this.calls.get(call.key);
    const existing = existingEntry?.call;

    if (existing && existingEntry) {
      const codexReplay = call.source === "native-log" && call.provider === "codex" && existing.at < call.at;
      if (
        existing.inFlight === call.inFlight &&
        existing.nativeStartedAt === call.nativeStartedAt &&
        (codexReplay || (existing.at === call.at && existing.start === call.start)) &&
        existing.output === call.output &&
        existing.input === call.input &&
        existing.cacheRead === call.cacheRead &&
        existing.cacheWrite === call.cacheWrite &&
        existing.provider === call.provider &&
        existing.source === call.source &&
        existing.model === call.model &&
        existing.agentId === call.agentId &&
        existing.sessionId === call.sessionId &&
        spansEqual(existing.spans, call.spans) &&
        untimedEqual(existing.untimed, call.untimed)
      ) {
        return false;
      }
      const boundsAffected = existing.at === this.minCallAt || existing.at === this.maxCallAt;
      this.deleteIndexedCall(existingEntry);
      if (call.at >= now - RETENTION_MS) {
        this.addIndexedCall(indexLedgerCall(call));
      }
      if (boundsAffected) this.recomputeBounds();
      this.prune(now);
      return true;
    }

    if (call.at >= now - RETENTION_MS) {
      this.addIndexedCall(indexLedgerCall(call));
    }
    this.prune(now);
    return true;
  }

  removeCall(key: string): boolean {
    const entry = this.calls.get(key);
    if (!entry) return false;
    this.deleteIndexedCall(entry);
    if (entry.call.at === this.minCallAt || entry.call.at === this.maxCallAt) this.recomputeBounds();
    return true;
  }

  private prune(now: number): void {
    const cutoff = now - RETENTION_MS;
    for (const [key, turn] of this.pendingTurns) {
      if (turn.endedAt < cutoff) this.pendingTurns.delete(key);
    }
    if (this.minCallAt >= cutoff && this.calls.size <= MAX_CALLS) return;
    let deleted = false;
    if (this.minCallAt < cutoff) {
      for (const entry of this.calls.values()) {
        if (entry.call.at < cutoff) {
          this.deleteIndexedCall(entry);
          deleted = true;
        }
      }
    }
    if (this.calls.size > MAX_CALLS) {
      const sorted = Array.from(this.calls.values()).sort((a, b) => a.call.at - b.call.at);
      const excess = this.calls.size - MAX_CALLS;
      for (let i = 0; i < excess; i++) {
        this.deleteIndexedCall(sorted[i]!);
      }
      deleted = true;
    }
    if (deleted) this.recomputeBounds();
  }

  private resolveRootSession(provider: string, sessionId: string, directParent: string | null): string {
    let current = directParent ?? sessionId;
    for (let hop = 0; hop < 8; hop++) {
      const next = this.parentLinks.get(`${provider}:${current}`);
      if (!next || next === current) break;
      current = next;
    }
    return current;
  }

  private resolveDirectory(call: LedgerCall): AgentDirectoryMeta | undefined {
    if (call.agentId) {
      const byId = this.agentsById.get(call.agentId);
      if (byId) return byId;
    }
    if (call.sessionId) {
      const bySession = this.agentsBySession.get(call.sessionId);
      if (bySession) return bySession;
    }
    let current = call.parentSessionId ?? this.parentLinks.get(`${call.provider}:${call.sessionId}`) ?? null;
    for (let hop = 0; hop < 8 && current; hop++) {
      const byParent = this.agentsBySession.get(current);
      if (byParent) return byParent;
      const next = this.parentLinks.get(`${call.provider}:${current}`) ?? null;
      if (!next || next === current) break;
      current = next;
    }
    return undefined;
  }

  sessionIdForAgent(agentId: string): string | null {
    return this.agentsById.get(agentId)?.sessionId ?? null;
  }

  hasRunningNativeAgent(): boolean {
    for (const meta of this.agentsById.values()) {
      if (meta.status === "running" && NATIVE_LOG_PROVIDERS.has(meta.provider)) return true;
    }
    return false;
  }

  observeCodexTool(tracker: AgentTurnTracker, callId: string, chars: number, at: number): void {
    const state = tracker.state;
    if (tracker.provider !== "codex" || state.phase !== "running" || !state.turnId ||
        state.startedAt === null || state.pausedAt !== null || state.delegatedAt !== null ||
        !Number.isSafeInteger(chars) || chars <= 0) return;
    const start = Math.max(state.startedAt, state.seededFrom ?? 0, state.lastTextAt ?? 0,
      state.toolWaits.at(-1)?.end ?? 0, state.userWaits.at(-1)?.end ?? 0, state.delegatedWaits.at(-1)?.end ?? 0);
    const end = state.toolAt ?? at;
    if (validStart(start, end) === null || end > at) return;
    let pending = this.toolEstimates.get(tracker);
    if (pending?.turnId !== state.turnId) {
      pending = { turnId: state.turnId, spans: new Map() };
      this.toolEstimates.set(tracker, pending);
    }
    for (const [id, span] of pending.spans) {
      if (span.at <= at - LIVE_RATE_SECONDARY_MS) pending.spans.delete(id);
    }
    const output = Math.round(chars / this.charsPerTokenFor(tracker.model));
    const previous = pending.spans.get(callId);
    if (previous) previous.output = Math.max(previous.output, output);
    else if (output > 0) pending.spans.set(callId, { start, at: end, output });
  }

  buildSummary(now: number, trackers: readonly AgentTurnTracker[]): LiveSpeedSummary {
    return this.project(now, 30, trackers, true);
  }

  buildSnapshot(
    now: number,
    windowMinutes: LiveSpeedWindow,
    liveTrackers: Iterable<AgentTurnTracker>,
  ): LiveSpeedSnapshot {
    return this.project(now, windowMinutes, liveTrackers, false);
  }

  private project(now: number, windowMinutes: LiveSpeedWindow, liveTrackers: Iterable<AgentTurnTracker>,
    summaryOnly: true): LiveSpeedSummary;
  private project(now: number, windowMinutes: LiveSpeedWindow, liveTrackers: Iterable<AgentTurnTracker>,
    summaryOnly: false): LiveSpeedSnapshot;
  private project(now: number, windowMinutes: LiveSpeedWindow, liveTrackers: Iterable<AgentTurnTracker>,
    summaryOnly: boolean): LiveSpeedSnapshot | LiveSpeedSummary {
    this.prune(now);

    const trackers = Array.from(liveTrackers);
    const trackerIds = new Set(trackers.map((tracker) => tracker.agentId));
    const bucketCount = windowMinutes * 6;
    const endBucket = bucketFloor(now);
    const startAt = endBucket - (bucketCount - 1) * LIVE_SPEED_BUCKET_MS;
    const miniStart = endBucket - (MINI_BUCKETS - 1) * LIVE_SPEED_BUCKET_MS;
    const liveStart = now - LIVE_RATE_WINDOW_MS;
    const min60 = now - LIVE_RATE_SECONDARY_MS;
    const min120 = now - 120_000;
    const min10 = now - 600_000;

    const providerAgg = new Map<
      string,
      {
        source: LiveSpeedSource;
        output60s: number;
        input60s: number;
        callsPerMin: number;
        output10s: number;
        outputWindow: number;
        callsWindow: number;
        activeAgents: number;
        genTokens: number;
        genMs: number;
      }
    >();
    const ensureProvider = (provider: string, source: LiveSpeedSource) => {
      let row = providerAgg.get(provider);
      if (!row) {
        row = {
          source,
          output60s: 0,
          input60s: 0,
          callsPerMin: 0,
          output10s: 0,
          outputWindow: 0,
          callsWindow: 0,
          activeAgents: 0,
          genTokens: 0,
          genMs: 0,
        };
        providerAgg.set(provider, row);
      }
      return row;
    };

    interface AgentAccum {
      row: LiveSpeedAgent;
      hasCurrentOutput: boolean;
      output120s: number;
      childOutput10s: number;
      nativeSpans: TimedCallSpan[];
      output10s: number;
      output60s: number;
      genTokens: number;
      genMs: number;
    }
    const agentMap = new Map<string, AgentAccum>();
    const ensureAgent = (
      key: string,
      init: {
        agentId: string | null;
        sessionId: string | null;
        workspaceId: string | null;
        provider: string;
        source: LiveSpeedSource;
        model: string | null;
        title: string | null;
        at: number;
      },
    ): AgentAccum => {
      let acc = agentMap.get(key);
      if (!acc) {
        acc = {
          hasCurrentOutput: false,
          row: {
            key,
            agentId: init.agentId,
            sessionId: init.sessionId,
            workspaceId: init.workspaceId,
            provider: init.provider,
            source: init.source,
            model: init.model,
            title: init.title,
            status: "idle",
            waiting: null,
            partial: false,
            approx: false,
            liveTokPerSec: null,
            decodeTokPerSec: null,
            wholeTokPerSec: null,
            throughput2m: 0,
            output10m: 0,
            calls10m: 0,
            lastOutputTokens: 0,
            lastInputTokens: 0,
            lastCachedTokens: 0,
            lastDecodeMs: 0,
            lastWaitMs: 0,
            recent: Array<number>(MINI_BUCKETS).fill(0),
            lastActiveAt: init.at,
            lastOutputAt: null,
          },
          output120s: 0,
          childOutput10s: 0,
          nativeSpans: [],
          output10s: 0,
          output60s: 0,
          genTokens: 0,
          genMs: 0,
        };
        agentMap.set(key, acc);
      }
      return acc;
    };

    let output10sTotal = 0;
    let output60sTotal = 0;
    function addRateSpan(acc: AgentAccum, provider: string, source: LiveSpeedSource,
      span: TimedCallSpan, covered?: readonly TimedCallSpan[]): number {
      if (span.at <= min60 || span.at > now || span.output <= 0 || span.start === null ||
          span.start >= span.at) return 0;
      const recent = uncoveredOutput(span, liveStart, now, covered);
      const minute = summaryOnly ? 0 : uncoveredOutput(span, min60, now, covered);
      const p = ensureProvider(provider, source);
      acc.output10s += recent;
      acc.output60s += minute;
      p.output10s += recent;
      p.output60s += minute;
      output10sTotal += recent;
      output60sTotal += minute;
      return recent;
    }
    let input60sTotal = 0;
    let callsPerMin = 0;

    const buckets: LiveSpeedBucket[] = [];
    const pendingPulses = new Map<number, number>();
    if (!summaryOnly && now >= this.maxCallAt) {
      for (let i = 0; i < bucketCount; i++) {
        const bucketAt = startAt + i * LIVE_SPEED_BUCKET_MS;
        const settled = this.settledBuckets.get(bucketAt);
        if (!settled) {
          buckets[i] = {
            at: bucketAt,
            outputTokens: 0,
            byProvider: {},
            calls: 0,
            callsByProvider: {},
          };
          continue;
        }
        if (settled.nativePulse) pendingPulses.set(bucketAt, settled.nativePulse);
        buckets[i] = {
          at: bucketAt,
          outputTokens: settled.outputTokens,
          ...(settled.arrivalTokens ? { arrivalTokens: settled.arrivalTokens } : {}),
          byProvider: { ...settled.byProvider },
          calls: settled.calls,
          callsByProvider: { ...settled.callsByProvider },
        };
        for (const [provider, pw] of settled.providerWindow) {
          const pRow = ensureProvider(provider, pw.source);
          pRow.outputWindow += pw.outputWindow;
          pRow.callsWindow += pw.callsWindow;
          pRow.genTokens += pw.genTokens;
          pRow.genMs += pw.genMs;
        }
      }
    } else if (!summaryOnly) {
      for (let i = 0; i < bucketCount; i++) {
        buckets[i] = {
          at: startAt + i * LIVE_SPEED_BUCKET_MS,
          outputTokens: 0,
          byProvider: {},
          calls: 0,
          callsByProvider: {},
        };
      }
      for (const entry of this.calls.values()) {
        const { call, callMs, genQualified, untimedLivePulse, timedSpan, outputSpans, untimedOutputs } = entry;
        if (call.at > now || call.at < startAt) continue;

        const pRow = ensureProvider(call.provider, call.source);
        pRow.callsWindow += 1;
        if (outputSpans !== null || untimedOutputs !== null) {
          if (outputSpans !== null) {
            for (const span of outputSpans) {
              pRow.outputWindow += spanOutputInWindow(span, startAt, now);
              spreadIntoBuckets(span, startAt, bucketCount, (idx, share) => {
                const bucket = buckets[idx]!;
                bucket.outputTokens += share;
                bucket.byProvider[call.provider] = (bucket.byProvider[call.provider] ?? 0) + share;
              });
            }
          }
          if (untimedOutputs !== null) {
            for (const u of untimedOutputs) {
              if (u.at >= startAt && u.at <= now) {
                pRow.outputWindow += u.output;
                const bucket = buckets[Math.floor((u.at - startAt) / LIVE_SPEED_BUCKET_MS)];
                if (bucket && u.output) bucket.arrivalTokens = (bucket.arrivalTokens ?? 0) + u.output;
              }
            }
          }
        } else {
          pRow.outputWindow += call.output;
          if (genQualified) {
            pRow.genTokens += call.output;
            pRow.genMs += callMs;
          }
          if (!untimedLivePulse) {
            spreadIntoBuckets(timedSpan, startAt, bucketCount, (idx, share) => {
              const bucket = buckets[idx]!;
              bucket.outputTokens += share;
              bucket.byProvider[call.provider] = (bucket.byProvider[call.provider] ?? 0) + share;
            });
          }
        }
        const endIdx = Math.floor((call.at - startAt) / LIVE_SPEED_BUCKET_MS);
        if (endIdx >= 0 && endIdx < bucketCount) {
          const bucket = buckets[endIdx]!;
          if (!outputSpans && !untimedOutputs && call.start === null && call.output) {
            bucket.arrivalTokens = (bucket.arrivalTokens ?? 0) + call.output;
            if (call.source === "native-log") pendingPulses.set(bucket.at, (pendingPulses.get(bucket.at) ?? 0) + call.output);
          }
          bucket.calls += 1;
          bucket.callsByProvider[call.provider] = (bucket.callsByProvider[call.provider] ?? 0) + 1;
        }
      }
    }

    const recentFloor = Math.max(startAt, bucketFloor(summaryOnly ? liveStart : min10));
    for (let b = recentFloor; b <= endBucket; b += LIVE_SPEED_BUCKET_MS) {
      const bucketCalls = this.callsByBucket.get(b);
      if (!bucketCalls) continue;
      for (const entry of bucketCalls) {
        const {
          call,
          callMs,
          genQualified,
          untimedLivePulse,
          timedSpan,
          outputSpans,
          untimedOutputs,
          lastSpanOutputAt,
        } = entry;
        if (call.at > now || call.at < startAt) continue;

        const hasExplicitAttribution = outputSpans !== null || untimedOutputs !== null;
        if (!summaryOnly && call.at >= min60) {
          const pRow = ensureProvider(call.provider, call.source);
          const readTokens = call.input + call.cacheRead + call.cacheWrite;
          input60sTotal += readTokens;
          pRow.input60s += readTokens;
          callsPerMin += 1;
          pRow.callsPerMin += 1;
        }

        if (call.at >= min10) {
          const dir = this.resolveDirectory(call);
          const rootSession = this.resolveRootSession(call.provider, call.sessionId, call.parentSessionId);
          const owner = dir?.agentId ?? (call.agentId && trackerIds.has(call.agentId) ? call.agentId : null);
          const rowKey = owner ? `agent:${owner}` : `session:${call.provider}:${rootSession}`;
          const acc = ensureAgent(rowKey, {
            agentId: dir?.agentId ?? call.agentId,
            sessionId: rootSession,
            workspaceId: dir?.workspaceId ?? null,
            provider: dir?.provider ?? call.provider,
            source: call.source,
            model: call.model ?? dir?.model ?? null,
            title: dir?.title ?? null,
            at: call.at,
          });

          const child = dir?.sessionId !== call.sessionId &&
            (call.parentSessionId !== null || rootSession !== call.sessionId);
          if (call.at > min60 && call.output > 0) {
            const timed = outputSpans ?? (hasExplicitAttribution ? [] : [timedSpan]);
            for (const span of timed) {
              const recent = addRateSpan(acc, call.provider, call.source, span);
              if (child) acc.childOutput10s += recent;
              else if (call.source === "native-log" && span.start !== null) acc.nativeSpans.push(span);
            }
          }
          if (summaryOnly) continue;
          acc.row.calls10m += 1;
          if (hasExplicitAttribution) {
            if (outputSpans !== null) {
              for (const span of outputSpans) {
                acc.row.output10m += spanOutputInWindow(span, min10, now);
                acc.output120s += portion(span, min120, now);
                spreadIntoBuckets(span, miniStart, MINI_BUCKETS, (idx, share) => {
                  acc.row.recent[idx] = (acc.row.recent[idx] ?? 0) + share;
                });
              }
            }
            if (untimedOutputs !== null) {
              for (const u of untimedOutputs) {
                if (u.at >= min10 && u.at <= now) acc.row.output10m += u.output;
              }
            }
          } else {
            acc.row.output10m += call.output;
            if (!untimedLivePulse) {
              acc.output120s += portion(timedSpan, min120, now);
            }
            if (genQualified) {
              acc.genTokens += call.output;
              acc.genMs += callMs;
            }
            if (!untimedLivePulse) {
              spreadIntoBuckets(timedSpan, miniStart, MINI_BUCKETS, (idx, share) => {
                acc.row.recent[idx] = (acc.row.recent[idx] ?? 0) + share;
              });
            }
          }

          const outputTimestamp = hasExplicitAttribution ? lastSpanOutputAt : call.output > 0 ? call.at : null;
          if (outputTimestamp !== null && (acc.row.lastOutputAt == null || outputTimestamp > acc.row.lastOutputAt)) {
            acc.row.lastOutputAt = outputTimestamp;
          }
          if (call.at >= acc.row.lastActiveAt) {
            acc.row.lastActiveAt = call.at;
            acc.row.model = call.model ?? acc.row.model;
            if (dir?.title) acc.row.title = dir.title;
            if (dir?.status === "running") acc.row.status = "running";
            acc.row.lastOutputTokens = call.output;
            acc.row.lastInputTokens = call.input + call.cacheRead + call.cacheWrite;
            acc.row.lastCachedTokens = call.cacheRead;
            acc.row.lastDecodeMs = Math.round(callMs);
          }
        }
      }
    }

    let activeAgents = 0;
    let waitingAgents = 0;
    const countedRunningAgents = new Set<string>();

    for (const tracker of trackers) {
      const summary = tracker.summary(now);
      const isRunning = summary.phase === "running";
      const isNativeLog = NATIVE_LOG_PROVIDERS.has(tracker.provider);
      const isRecent = tracker.lastActivityAt >= min10;
      if (!isRunning && (summaryOnly || !isRecent)) continue;

      const rowKey = `agent:${tracker.agentId}`;
      if (isNativeLog && !isRunning && !agentMap.has(rowKey)) continue;

      const trackerOutputAt = tracker.lastOutputAt();
      const trackerSource: LiveSpeedSource = isNativeLog ? "native-log" : "live-stream";
      const pRow = ensureProvider(tracker.provider, trackerSource);

      if (isRunning) {
        countedRunningAgents.add(tracker.agentId);
        activeAgents += 1;
        pRow.activeAgents += 1;
        if (summary.waiting !== null) waitingAgents += 1;
      }

      const acc = ensureAgent(rowKey, {
        agentId: tracker.agentId,
        sessionId: null,
        workspaceId: tracker.workspaceId,
        provider: tracker.provider,
        source: trackerSource,
        model: tracker.model,
        title: tracker.title,
        at: tracker.lastActivityAt > 0 ? tracker.lastActivityAt : now,
      });

      acc.row.model = tracker.model ?? acc.row.model;
      acc.row.title = tracker.title ?? acc.row.title;
      acc.row.workspaceId = tracker.workspaceId ?? acc.row.workspaceId;
      acc.row.status = isRunning ? "running" : "idle";
      acc.hasCurrentOutput = isRunning && trackerOutputAt !== null;
      acc.row.waiting = summary.waiting;
      acc.row.partial = summary.partial;
      acc.row.approx = summary.approx;
      const confirmedThrough = isRunning && tracker.provider === "antigravity" && tracker.state.turnId
        ? this.calls.get(`live:${tracker.agentId}:${tracker.state.turnId}:rem`)?.call.at : undefined;
      if (isRunning) {
        if (confirmedThrough !== undefined) {
          acc.nativeSpans.push({ start: tracker.state.startedAt, at: confirmedThrough, output: 0 });
        }
        acc.nativeSpans.sort((a, b) => a.start! - b.start!);
        const pending = this.toolEstimates.get(tracker);
        if (pending && pending.turnId === tracker.state.turnId) {
          for (const span of pending.spans.values()) {
            if (span.at <= min60 || acc.nativeSpans.some(s => s.at > span.start! && s.start! < span.at)) continue;
            if (addRateSpan(acc, tracker.provider, trackerSource, span) > 0) acc.row.approx = true;
          }
        }
        for (const span of tracker.estimatedRateSpans()) {
          addRateSpan(acc, tracker.provider, trackerSource, span, acc.nativeSpans);
        }
      }
      if (tracker.lastActivityAt > acc.row.lastActiveAt) {
        acc.row.lastActiveAt = tracker.lastActivityAt;
      }
      if (trackerOutputAt !== null && (acc.row.lastOutputAt == null || trackerOutputAt > acc.row.lastOutputAt)) {
        acc.row.lastOutputAt = trackerOutputAt;
      }
      if (summary.decodeTokPerSec !== null && (!isNativeLog || isRunning || acc.genMs < 500)) {
        acc.row.decodeTokPerSec = round1(summary.decodeTokPerSec);
      }
      if (summary.wholeTokPerSec !== null) acc.row.wholeTokPerSec = round1(summary.wholeTokPerSec);
      if ((!isNativeLog || acc.row.calls10m === 0) && summary.estTokens > 0) {
        acc.row.lastOutputTokens = Math.round(summary.estTokens);
        acc.row.lastDecodeMs = summary.decodeMs;
        acc.row.lastWaitMs = summary.waitMs;
      }
      if ((!isNativeLog || acc.row.calls10m === 0) && (summary.inputTokens > 0 || summary.cachedTokens > 0)) {
        acc.row.lastInputTokens = summary.inputTokens + summary.cachedTokens;
        acc.row.lastCachedTokens = summary.cachedTokens;
      }

      if (!summaryOnly && !isNativeLog && isRunning) {
        const cpt = this.charsPerTokenFor(tracker.model);
        const spans = tracker.liveSpans();
        let accChars = 0;
        let accTokens = 0;
        for (const span of spans) {
          accChars += span.chars;
          const nextTokens = Math.round(accChars / cpt);
          let spanTokens = Math.max(0, nextTokens - accTokens);
          accTokens = nextTokens;
          const spanEnd = Math.min(now, Math.max(span.start, span.end));
          if (spanTokens <= 0 || spanEnd < startAt) continue;
          let spanStart = Math.min(spanEnd, span.start);
          if (confirmedThrough !== undefined && spanStart <= confirmedThrough) {
            if (spanEnd <= confirmedThrough) continue;
            spanTokens = portion({ start: spanStart, at: spanEnd, output: spanTokens }, confirmedThrough, spanEnd);
            spanStart = confirmedThrough;
          }
          const spanWithinTurnLimit = spanEnd - spanStart <= MAX_VALID_TURN_MS;
          const tailSpan = spanWithinTurnLimit
            ? {
                start: validStart(spanStart, spanEnd, MAX_VALID_TURN_MS),
                at: spanEnd,
                output: spanTokens,
              }
            : null;
          pRow.outputWindow += tailSpan ? spanOutputInWindow(tailSpan, startAt, now) : spanTokens;
          if (spanEnd >= min10) {
            acc.row.output10m += tailSpan ? spanOutputInWindow(tailSpan, min10, now) : spanTokens;
          }
          if (tailSpan) {
            acc.output120s += portion(tailSpan, min120, now);
            const duration = spanEnd - spanStart;
            const measured = duration >= MIN_STREAM_SPAN_MS;
            spreadIntoBuckets(tailSpan, startAt, bucketCount, (idx, share) => {
              const bucket = buckets[idx]!;
              bucket.outputTokens += share;
              if (!measured) pendingPulses.set(bucket.at, (pendingPulses.get(bucket.at) ?? 0) + share);
              bucket.byProvider[tracker.provider] = (bucket.byProvider[tracker.provider] ?? 0) + share;
            });
            spreadIntoBuckets(tailSpan, miniStart, MINI_BUCKETS, (idx, share) => {
              acc.row.recent[idx] = (acc.row.recent[idx] ?? 0) + share;
            });
          }
        }
      }
    }

    for (const meta of this.agentsById.values()) {
      if (meta.status !== "running") continue;
      if (!NATIVE_LOG_PROVIDERS.has(meta.provider)) continue;
      if (countedRunningAgents.has(meta.agentId)) continue;
      countedRunningAgents.add(meta.agentId);
      activeAgents += 1;
      const pRow = ensureProvider(meta.provider, "native-log");
      pRow.activeAgents += 1;
      const existing = agentMap.get(`agent:${meta.agentId}`);
      if (existing) existing.row.status = "running";
    }

    const activeExternalRows = new Map<
      string,
      { provider: string; rootSession: string; dir: AgentDirectoryMeta | undefined }
    >();
    for (const key of this.activeExternalSessions) {
      const parent = this.parentLinks.get(key);
      if (!parent) continue;
      const sep = key.indexOf(":");
      if (sep <= 0) continue;
      const provider = key.slice(0, sep);
      const sid = key.slice(sep + 1);
      const rootSession = this.resolveRootSession(provider, sid, parent);
      const dir = this.agentsBySession.get(rootSession) ?? this.agentsBySession.get(parent);
      const rowKey = dir ? `agent:${dir.agentId}` : `session:${provider}:${rootSession}`;
      if (!activeExternalRows.has(rowKey)) {
        activeExternalRows.set(rowKey, { provider: dir?.provider ?? provider, rootSession, dir });
      }
    }
    for (const [rowKey, info] of activeExternalRows) {
      let acc = agentMap.get(rowKey);
      if (!acc) {
        acc = ensureAgent(rowKey, {
          agentId: info.dir?.agentId ?? null,
          sessionId: info.rootSession,
          workspaceId: info.dir?.workspaceId ?? null,
          provider: info.provider,
          source: "native-log",
          model: info.dir?.model ?? null,
          title: info.dir?.title ?? null,
          at: now,
        });
      }
      const pRow = ensureProvider(info.provider, acc.row.source);
      const countKey = info.dir?.agentId ?? rowKey;
      if (!countedRunningAgents.has(countKey)) {
        countedRunningAgents.add(countKey);
        activeAgents += 1;
        pRow.activeAgents += 1;
      }
      acc.row.status = "running";
      if (acc.row.waiting === "delegated" || (acc.row.waiting === "tool" && acc.childOutput10s > 0)) {
        if (acc.row.waiting !== null) waitingAgents = Math.max(0, waitingAgents - 1);
        acc.row.waiting = null;
      }
    }

    if (summaryOnly) {
      return { liveRate: liveRateFor(output10sTotal), runningCount: activeAgents, waiting: waitingAgents > 0 };
    }

    let peak: LiveSpeedSnapshot["peak"] = null;
    for (const bucket of buckets) {
      bucket.outputTokens = round1(bucket.outputTokens);
      for (const k of Object.keys(bucket.byProvider)) {
        bucket.byProvider[k] = round1(bucket.byProvider[k]!);
      }
      const pulse = pendingPulses.get(bucket.at);
      if (pulse) {
        bucket.measuredTokens = Math.max(0, bucket.outputTokens - pulse);
      }
      const rate = (bucket.measuredTokens ?? bucket.outputTokens) / (LIVE_SPEED_BUCKET_MS / 1000);
      if (rate > 0 && (!peak || rate > peak.outputPerSec)) {
        peak = { outputPerSec: round1(rate), at: bucket.at };
      }
    }

    const agents: LiveSpeedAgent[] = Array.from(agentMap.values())
      .map((acc) => {
        const decode =
          acc.row.decodeTokPerSec !== null
            ? acc.row.decodeTokPerSec
            : !acc.hasCurrentOutput && acc.genMs >= 500 && acc.genTokens > 0
              ? round1(acc.genTokens / (acc.genMs / 1000))
              : null;
        return {
          ...acc.row,
          output10s: acc.output10s,
          output60s: acc.output60s,
          liveTokPerSec: acc.output10s ? liveRateFor(acc.output10s) : null,
          decodeTokPerSec: decode,
          throughput2m: round1(acc.output120s / 120),
          recent: acc.row.recent.map((v) => round1(v)),
        };
      })
      .sort((a, b) => {
        if (a.status !== b.status) return a.status === "running" ? -1 : 1;
        if (a.status === "running") {
          const aDisplay = resolveAgentDisplayRate(a, now);
          const bDisplay = resolveAgentDisplayRate(b, now);
          const aLive = aDisplay.mode === "live";
          const bLive = bDisplay.mode === "live";
          if (aLive !== bLive) return aLive ? -1 : 1;
          if (aDisplay.rate !== bDisplay.rate) return bDisplay.rate - aDisplay.rate;
        }
        return b.lastActiveAt - a.lastActiveAt || a.key.localeCompare(b.key);
      })
      .slice(0, MAX_AGENTS);

    const providers: LiveSpeedProviderSummary[] = Array.from(providerAgg.entries())
      .map(([provider, agg]) => ({
        provider,
        source: agg.source,
        throughput60s: round1(agg.output60s / 60),
        output10s: agg.output10s,
        output60s: agg.output60s,
        liveTokPerSec: liveRateFor(agg.output10s),
        inputPerMin: Math.round(agg.input60s),
        callsPerMin: agg.callsPerMin,
        outputWindow: Math.round(agg.outputWindow),
        callsWindow: agg.callsWindow,
        activeAgents: agg.activeAgents,
        avgDecodeTokPerSec:
          agg.genMs >= 500 && agg.genTokens > 0 ? round1(agg.genTokens / (agg.genMs / 1000)) : null,
      }))
      .sort(
        (a, b) =>
          b.throughput60s - a.throughput60s ||
          b.outputWindow - a.outputWindow ||
          a.provider.localeCompare(b.provider),
      );

    const calibrations: Record<string, number> = {};
    for (const [k, v] of this.calibrations) calibrations[k] = Number(v.toFixed(2));

    return {
      generatedAt: now,
      bucketMs: LIVE_SPEED_BUCKET_MS,
      windowMinutes,
      startAt,
      buckets,
      now: {
        throughput60s: round1(output60sTotal / 60),
        output10s: output10sTotal,
        output60s: output60sTotal,
        liveTokPerSec: liveRateFor(output10sTotal),
        inputPerMin: Math.round(input60sTotal),
        activeAgents,
        waitingAgents,
        callsPerMin,
      },
      peak,
      providers,
      agents,
      calibrations,
    };
  }
}
