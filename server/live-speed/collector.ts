import { backgroundPaseo } from "../background-paseo";
import { readFile } from "node:fs/promises";
import type { PluginHandlerContext, PluginServerContext } from "@getpaseo/plugin/server";
import {
  LIVE_SPEED_BUCKET_MS,
  LIVE_RATE_WINDOW_MS,
  resetLiveSpeedRpc,
  watchLiveSpeedSubscription,
  watchLiveSpeedSummary,
  type LiveSpeedSummary,
  type LiveSpeedSnapshot,
  type LiveSpeedWindow,
} from "../../shared/live-speed";
import { pluginDataFile, writeJsonAtomic } from "../data-dir";
import { extractSessionId } from "../paseo-session";
import { MAX_VALID_TURN_MS, MIN_VALID_CALL_MS, validStart } from "./buckets";
import type { LiveTimingEntry } from "../token-stats/store";
import { TOKEN_SOURCES, type TokenSource } from "../../shared/token-stats";
import {
  NATIVE_LOG_PROVIDERS,
  UnifiedSpeedLedger,
  usageSig,
  type LedgerOutputSpan,
  type LedgerUntimedOutput,
  type PendingTurnUsage,
  type PersistedLiveSpeed,
} from "./ledger";
import { NativeLogTailer } from "./native-logs";
import { nativeRunningUsage, nativeTurnUsage, nativeUsageVersion, type NativeTurnUsage } from "./antigravity-usage";
import {
  AgentTurnTracker,
  boundedStepSpans,
  MIN_STREAM_SPAN_MS,
  HIDDEN_OUTPUT_RATIO,
  MAX_POINT_SPAN_TOKENS,
  PER_TURN_USAGE_PROVIDERS,
  type LiveCharSpanSet,
  type StepRecord,
  type TurnMeterState,
  type TurnSummary,
  type UsageSnapshot,
} from "./turn-speed-meter";

const STATE_FILE_NAME = "live-speed.json";
export const ACTIVE_TICK_MS = 1_000;
export const IDLE_TICK_MS = 60_000;
export const ACTIVE_NATIVE_POLL_MS = 1_000;
export const IDLE_NATIVE_POLL_MS = 60_000;
export const ACTIVE_GRACE_MS = 20_000;
const NATIVE_RESCAN_EVERY = 9;
const PERSIST_DEBOUNCE_MS = 2_000;
const MAX_CLOCK_SKEW_MS = 5_000;
const NATIVE_RECOVERY_DELAYS_MS = [3_000, 17_000, 40_000, 120_000, 120_000, 300_000];
const SUB_AGENT_TOOL_NAME = /^sub[-_. ]?agent$/i;

type PollMode = "active" | "idle";

type PaseoApi = PluginHandlerContext["paseo"];
type AgentHandle = ReturnType<PaseoApi["agents"]["ref"]>;
type TimelineSub = ReturnType<AgentHandle["timeline"]["subscribe"]>;
type TimelineEvent = Parameters<Parameters<AgentHandle["timeline"]["subscribe"]>[0]>[0];
type AgentUpdate = Parameters<Parameters<PaseoApi["agents"]["subscribe"]>[0]>[0];
type AgentSnapshot = Extract<AgentUpdate, { kind: "upsert" }>["agent"];

interface Subscriber {
  windowMinutes: LiveSpeedWindow;
  push: (snapshot: LiveSpeedSnapshot) => void;
  stop: () => void;
  lastSignature: string | null;
}

function snapshotSignature(snapshot: LiveSpeedSnapshot): string {
  const nonEmptyBuckets: LiveSpeedSnapshot["buckets"] = [];
  for (const bucket of snapshot.buckets) {
    if (bucket.outputTokens > 0 || bucket.calls > 0) nonEmptyBuckets.push(bucket);
  }
  return JSON.stringify({
    windowMinutes: snapshot.windowMinutes,
    startAt: nonEmptyBuckets.length > 0 ? snapshot.startAt : 0,
    buckets: nonEmptyBuckets,
    now: snapshot.now,
    peak: snapshot.peak,
    providers: snapshot.providers,
    agents: snapshot.agents,
    calibrations: snapshot.calibrations,
  });
}

interface LiveObserver {
  agentId: string;
  tracker: AgentTurnTracker;
  listening: boolean;
  idleTimer: ReturnType<typeof setTimeout> | null;
  lastUsageSig: string | null;
  lastNativeCheck?: number;
  lastNativeVersion?: string;
  lastNativeRead?: number;
  settlingNative?: boolean;
  deferRunningUsage: boolean;
  unboundUsageSig: string | null;
  pendingWaits: Set<string>;
  openTools: Set<string>;
  openSubCalls: Set<string>;
  release(): void;
}

interface UsageBaseline {
  provider: string;
  usage?: UsageSnapshot;
  signature: string;
}

function parseTurnStart(value: string | null | undefined, now: number): number {
  if (!value) return now;
  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed) || parsed - now > MAX_CLOCK_SKEW_MS) return now;
  return Math.min(parsed, now);
}

function mapUsage(raw: unknown): UsageSnapshot | null {
  if (!raw || typeof raw !== "object") return null;
  const u = raw as Record<string, unknown>;
  const mapped: UsageSnapshot = {};
  if (typeof u.inputTokens === "number" && Number.isFinite(u.inputTokens)) mapped.input = u.inputTokens;
  if (typeof u.cachedInputTokens === "number" && Number.isFinite(u.cachedInputTokens)) {
    mapped.cached = u.cachedInputTokens;
  }
  if (typeof u.outputTokens === "number" && Number.isSafeInteger(u.outputTokens) && u.outputTokens >= 0) mapped.output = u.outputTokens;
  if (mapped.output == null && mapped.input == null && mapped.cached == null && mapped.cacheWrite == null) return null;
  if (typeof u.contextWindowMaxTokens === "number" && Number.isFinite(u.contextWindowMaxTokens)) {
    mapped.ctxMax = u.contextWindowMaxTokens;
  }
  if (typeof u.contextWindowUsedTokens === "number" && Number.isFinite(u.contextWindowUsedTokens)) {
    mapped.ctxUsed = u.contextWindowUsedTokens;
  }
  return mapped;
}

function coversUsage(next: UsageSnapshot, recorded: UsageSnapshot): boolean {
  if (next.output == null || recorded.output == null || next.output < recorded.output) return false;
  const growing = next.output > recorded.output;
  return (["input", "cached", "cacheWrite"] as const).every(key => {
    const value = next[key];
    const prior = recorded[key] ?? 0;
    return value == null || (growing ? value >= prior : value === prior);
  });
}

function isSubAgentCall(item: { name?: string; detail?: { type?: string } }): boolean {
  return item.detail?.type === "sub_agent" || (typeof item.name === "string" && SUB_AGENT_TOOL_NAME.test(item.name));
}

function toolInputLength(detail?: object): number {
  if (!detail) return 0;
  const d = detail as Record<string, unknown>;
  const size = (value: unknown) => typeof value === "string" ? value.length : 0;
  switch (d.type) {
    case "shell": return size(d.command);
    case "read": return size(d.filePath);
    case "edit": return size(d.oldString) + size(d.newString) || size(d.unifiedDiff);
    case "write": return size(d.content);
    case "search": return size(d.query);
    case "fetch": return size(d.url) + size(d.prompt);
    case "unknown":
      try {
        return typeof d.input === "string" ? d.input.length : d.input ? JSON.stringify(d.input).length : 0;
      } catch {
        return 0;
      }
    default: return 0;
  }
}

function reasoningBlockId(item: object): string | null {
  for (const field of ["reasoningId", "messageId", "itemId", "id"]) {
    const value = (item as Record<string, unknown>)[field];
    if (typeof value === "string" && value.length > 0) return value;
  }
  return null;
}

function sessionIdOf(agent: AgentSnapshot): string | null {
  return extractSessionId(agent.runtimeInfo?.sessionId ?? agent.persistence?.sessionId);
}

function allocateUntimedOutputs(
  spanSet: LiveCharSpanSet,
  maxOutput: number,
  callAt: number,
  hasTimedSpans: boolean,
): { untimed?: LedgerUntimedOutput[]; allocated: number; expired: number } {
  const raw = spanSet.untimed ?? [];
  const dropped = spanSet.droppedUntimedTokens ?? 0;
  if (maxOutput <= 0) return { allocated: 0, expired: 0 };
  if (raw.length === 0) {
    return dropped > 0
      ? { untimed: [], allocated: 0, expired: Math.min(maxOutput, dropped) }
      : { allocated: 0, expired: 0 };
  }
  const single = raw.length === 1 ? raw[0]! : null;
  if (
    !hasTimedSpans &&
    single !== null &&
    dropped === 0 &&
    callAt - single.at <= LIVE_SPEED_BUCKET_MS
  ) {
    return { allocated: Math.min(maxOutput, single.tokens), expired: 0 };
  }
  const inWindow = raw.reduce((sum, u) => sum + u.tokens, 0);
  const total = dropped + inWindow;
  if (total <= 0) return dropped > 0 ? { untimed: [], allocated: 0, expired: 0 } : { allocated: 0, expired: 0 };
  const target = Math.min(maxOutput, total);
  const out: LedgerUntimedOutput[] = [];
  let accWeight = dropped;
  const expired = Math.round((dropped / total) * target);
  let accTokens = expired;
  let allocated = 0;
  for (const u of raw) {
    accWeight += u.tokens;
    const nextTokens = Math.round((accWeight / total) * target);
    const tokens = Math.max(0, nextTokens - accTokens);
    accTokens = nextTokens;
    if (tokens <= 0) continue;
    allocated += tokens;
    out.push({ at: Math.min(callAt, u.at), output: tokens });
  }
  return { untimed: out, allocated, expired };
}

function mergeUntimedOutputs(
  entries: readonly LedgerUntimedOutput[],
  maxOutput: number,
  callAt: number,
): LedgerUntimedOutput[] | undefined {
  if (entries.length === 0 || maxOutput <= 0) return undefined;
  const sorted = entries
    .filter((u) => Number.isFinite(u.at) && u.output > 0)
    .map((u) => ({ at: Math.max(0, Math.min(callAt, Math.trunc(u.at))), output: Math.trunc(u.output) }))
    .sort((a, b) => a.at - b.at);
  if (sorted.length === 0) return undefined;
  const coalesced: LedgerUntimedOutput[] = [];
  for (const entry of sorted) {
    const prev = coalesced[coalesced.length - 1];
    if (prev && Math.floor(prev.at / LIVE_SPEED_BUCKET_MS) === Math.floor(entry.at / LIVE_SPEED_BUCKET_MS)) {
      prev.at = Math.max(prev.at, entry.at);
      prev.output += entry.output;
    } else {
      coalesced.push({ ...entry });
    }
  }
  let remaining = maxOutput;
  const bounded: LedgerUntimedOutput[] = [];
  for (const entry of coalesced) {
    if (remaining <= 0) break;
    const take = Math.min(remaining, entry.output);
    if (take > 0) {
      bounded.push({ at: entry.at, output: take });
      remaining -= take;
    }
  }
  return bounded.length > 0 ? bounded : undefined;
}

function allocateCallAttribution(options: {
  spanSet: LiveCharSpanSet;
  totalOutput: number;
  callAt: number;
  callStart: number | null;
  charsPerToken: number;
  sawUsage: boolean;
  constrainToObserved: boolean;
  unallocatedAt: number;
}): { spans?: LedgerOutputSpan[]; untimed?: LedgerUntimedOutput[] } {
  const { spanSet, totalOutput, callAt, callStart, charsPerToken, sawUsage, constrainToObserved, unallocatedAt } = options;
  const { spans, droppedChars } = spanSet;
  if (totalOutput <= 0) return {};

  const inWindowChars = spans.reduce((sum, s) => sum + s.chars, 0);
  const totalChars = droppedChars + inWindowChars;
  const estObserved = totalChars > 0 ? Math.round(totalChars / charsPerToken) : 0;
  const hasHiddenExcess = sawUsage && estObserved > 0 && totalOutput > Math.round(estObserved * HIDDEN_OUTPUT_RATIO);
  const hasUntimedHistory = (spanSet.untimed?.length ?? 0) > 0 || (spanSet.droppedUntimedTokens ?? 0) > 0;

  if (spans.length === 0) {
    const hasDroppedSpans = droppedChars > 0;
    const { untimed } = allocateUntimedOutputs(spanSet, totalOutput, callAt, hasDroppedSpans);
    if (hasDroppedSpans) {
      return { spans: [], ...(untimed !== undefined ? { untimed } : {}) };
    }
    return untimed !== undefined ? { untimed } : {};
  }

  const single = spans.length === 1 ? spans[0]! : null;
  const callDurMs = callStart !== null && callAt > callStart ? callAt - callStart : 0;
  const singleMatchesCallRange =
    single !== null &&
    droppedChars === 0 &&
    !hasUntimedHistory &&
    !constrainToObserved &&
    !hasHiddenExcess &&
    (!sawUsage || callDurMs >= MIN_VALID_CALL_MS) &&
    callAt - single.end <= LIVE_SPEED_BUCKET_MS &&
    callStart !== null &&
    Math.abs(single.start - callStart) <= LIVE_SPEED_BUCKET_MS;
  if (singleMatchesCallRange) return {};

  if (totalChars <= 0) {
    return droppedChars > 0 ? { spans: [] } : {};
  }

  const targetSpanTotal =
    constrainToObserved || hasHiddenExcess ? Math.min(totalOutput, Math.max(0, estObserved)) : totalOutput;

  const outSpans: LedgerOutputSpan[] = [];
  const extraUntimed: LedgerUntimedOutput[] = [];
  let accChars = droppedChars;
  const expiredSpanTokens = targetSpanTotal > 0 ? Math.round((droppedChars / totalChars) * targetSpanTotal) : 0;
  let accTokens = expiredSpanTokens;
  let spanAllocated = 0;
  let extraUntimedTotal = 0;

  if (targetSpanTotal > 0) {
    for (const span of spans) {
      accChars += span.chars;
      const nextTokens = Math.round((accChars / totalChars) * targetSpanTotal);
      const rawTokens = Math.max(0, nextTokens - accTokens);
      accTokens = nextTokens;
      if (rawTokens <= 0) continue;
      const end = Math.min(callAt, Math.max(span.start, span.end));
      const start = validStart(Math.min(end, span.start), end, MAX_VALID_TURN_MS);
      const keepTokens = sawUsage && start === null && rawTokens > MAX_POINT_SPAN_TOKENS ? 0 : rawTokens;
      const excess = rawTokens - keepTokens;
      if (keepTokens > 0) {
        outSpans.push({ start, at: end, output: keepTokens });
        spanAllocated += keepTokens;
      }
      if (excess > 0) {
        extraUntimed.push({ at: end, output: excess });
        extraUntimedTotal += excess;
      }
    }
  }

  const remainingForHistory = Math.max(0, totalOutput - expiredSpanTokens - spanAllocated - extraUntimedTotal);
  const existing = allocateUntimedOutputs(spanSet, remainingForHistory, callAt, true);
  const unallocated = Math.max(
    0,
    totalOutput - expiredSpanTokens - existing.expired - spanAllocated - extraUntimedTotal - existing.allocated,
  );
  if (unallocated > 0) {
    extraUntimed.push({ at: Math.min(callAt, unallocatedAt), output: unallocated });
  }
  const combinedUntimed = [...(existing.untimed ?? []), ...extraUntimed];
  const mergedUntimed =
    combinedUntimed.length > 0
      ? mergeUntimedOutputs(combinedUntimed, Math.max(0, totalOutput - spanAllocated), callAt)
      : existing.untimed;

  if (outSpans.length === 0 && mergedUntimed !== undefined && mergedUntimed.length > 0) {
    return { untimed: mergedUntimed };
  }
  return {
    spans: outSpans,
    ...(mergedUntimed !== undefined ? { untimed: mergedUntimed } : {}),
  };
}

async function readPersistedState(filePath: string): Promise<PersistedLiveSpeed | null> {
  try {
    const raw = await readFile(filePath, "utf8");
    const parsed = JSON.parse(raw) as PersistedLiveSpeed;
    return parsed && parsed.version === 1 ? parsed : null;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    console.warn("[live-speed] failed to read persisted state:", error);
    return null;
  }
}

export interface RegisterLiveSpeedOptions {
  writeState?: (path: string, data: PersistedLiveSpeed) => Promise<void>;
  onLiveTiming?: (entry: LiveTimingEntry) => void;
  onActivity?: () => void;
}

const TOKEN_SOURCE_SET = new Set<string>(TOKEN_SOURCES);

export function registerLiveSpeed(
  server: PluginServerContext,
  options: RegisterLiveSpeedOptions = {},
): () => Promise<void> {
  const stateFile = pluginDataFile(STATE_FILE_NAME);
  const ledger = new UnifiedSpeedLedger(Date.now());
  const observers = new Map<string, LiveObserver>();
  const usageBaselines = new Map<string, UsageBaseline>();
  const subscribers = new Set<Subscriber>();
  const summarySubscribers = new Set<{ push(summary: LiveSpeedSummary): void; stop(): void }>();
  const previousLiveStreamSessions = new Map<string, number>();
  let lastSummary: LiveSpeedSummary | null = null;
  let lastSummaryAt = -Infinity;
  let hasWindowOutput = false;

  function liveCallSessionId(agentId: string): string {
    return ledger.sessionIdForAgent(agentId) ?? agentId;
  }

  let disposed = false;
  let dirty = false;
  let pendingWrite = Promise.resolve();
  let persistTimer: ReturnType<typeof setTimeout> | null = null;
  let broadcastTimer: ReturnType<typeof setTimeout> | null = null;
  let broadcastMode: PollMode | null = null;
  let nativePollTimer: ReturnType<typeof setTimeout> | null = null;
  let toolPollTimer: ReturnType<typeof setTimeout> | null = null;
  const toolSessions = new Set<string>();
  let recoveryTimer: ReturnType<typeof setTimeout> | null = null;
  const recoveryQueue = new Map<PendingTurnUsage, { at: number; attempt: number }>();
  let nextRecoveryAt = Infinity;
  let nativePollMode: PollMode | null = null;
  let nativePollInFlight = false;
  let nativePollCount = NATIVE_RESCAN_EVERY - 1;
  let lastActivityAt: number | null = null;
  let agentFeedRelease: (() => Promise<void>) | null = null;
  let agentFeedStarting: Promise<void> | null = null;
  let globalAgentUnsub: (() => void) | null = null;

  function rememberLiveStreamSession(provider: string, sessionId: string | null): void {
    if (!sessionId || NATIVE_LOG_PROVIDERS.has(provider)) return;
    const key = `${provider}:${sessionId}`;
    const known = previousLiveStreamSessions.delete(key);
    previousLiveStreamSessions.set(key, Date.now());
    if (previousLiveStreamSessions.size > 15_000) previousLiveStreamSessions.delete(previousLiveStreamSessions.keys().next().value!);
    if (known) return;
    if (ledger.removeDirectNativeCalls(provider, sessionId)) {
      scheduleBroadcast();
    }
  }

  function registerAgentSessionDirectory(agent: AgentSnapshot): void {
    const sid = sessionIdOf(agent);
    const previous = ledger.sessionIdForAgent(agent.id);
    if (previous !== sid) {
      rememberLiveStreamSession(agent.provider, previous);
      if (sid && ledger.bindLiveStreamSessionId(agent.provider, agent.id, sid)) {
        schedulePersist();
        for (const turn of ledger.pendingUsage()) {
          if (turn.agentId === agent.id && turn.sessionId === sid) scheduleRecovery(turn);
        }
      }
      if (sid && !NATIVE_LOG_PROVIDERS.has(agent.provider) && ledger.removeDirectNativeCalls(agent.provider, sid)) {
        scheduleBroadcast();
      }
    }
    const prev = (agent as unknown as { previousSessions?: unknown }).previousSessions;
    if (Array.isArray(prev)) {
      for (const item of prev) {
        if (!item || typeof item !== "object") continue;
        const rec = item as { provider?: unknown; sessionId?: unknown };
        const prevProvider = typeof rec.provider === "string" && rec.provider.trim() ? rec.provider.trim() : agent.provider;
        const prevSid = extractSessionId(rec.sessionId);
        rememberLiveStreamSession(prevProvider, prevSid);
      }
    }
    if (agent.archivedAt || agent.status === "closed") return;
    ledger.updateDirectory({
      agentId: agent.id,
      sessionId: sid,
      workspaceId: agent.workspaceId ?? null,
      provider: agent.provider,
      model: agent.model ?? null,
      title: agent.title ?? null,
      status: agent.status,
    });
  }

  const nativeTailer = new NativeLogTailer({
    onParentLinks(links) {
      if (ledger.updateParentLinks(links)) {
        scheduleBroadcast();
      }
    },
    onActiveSessions(sessions) {
      const now = Date.now();
      const hadActive = ledger.hasActiveExternalSessions();
      const changed = ledger.updateActiveExternalSessions(sessions);
      if (ledger.hasActiveExternalSessions() || hadActive) {
        noteActivity(now);
      }
      if (changed) {
        broadcastNow();
        scheduleBroadcast(now);
      }
    },
    onCall(call) {
      const ownershipAt = previousLiveStreamSessions.get(`${call.source}:${call.sessionId}`);
      if (!call.parentSessionId && (ledger.hasLiveStreamSession(call.source, call.sessionId)
        || (ownershipAt !== undefined && Date.now() - ownershipAt < 65 * 60_000))) {
        return;
      }
      const untimed =
        call.source === "antigravity" && call.start === null && call.output > 0
          ? [{ at: call.at, output: call.output }]
          : undefined;
      const now = Date.now();
      const changed = ledger.upsertCall(
        {
          key: `native:${call.source}:${call.key}`,
          provider: call.source,
          source: "native-log",
          sessionId: call.sessionId,
          parentSessionId: call.parentSessionId,
          agentId: null,
          model: call.model,
          start: call.start,
          at: call.at,
          input: call.input,
          cacheRead: call.cacheRead,
          cacheWrite: call.cacheWrite,
          output: call.output,
          ...(untimed !== undefined ? { untimed } : {}),
        },
        now,
      );
      if (changed) {
        schedulePersist();
        if (now - call.at <= IDLE_NATIVE_POLL_MS) {
          noteActivity(now);
        } else {
          scheduleBroadcast(now);
        }
        options.onActivity?.();
      }
    },
  });

  const loadReady = readPersistedState(stateFile).then((persisted) => {
    if (!disposed && persisted) {
      ledger.hydrateFromDisk(persisted, Date.now());
      for (const turn of ledger.pendingUsage()) scheduleRecovery(turn);
    }
  });

  function schedulePersist(): void {
    dirty = true;
    if (disposed || persistTimer !== null) return;
    persistTimer = setTimeout(() => {
      persistTimer = null;
      void flushPersist();
    }, PERSIST_DEBOUNCE_MS);
  }

  function flushPersist(): Promise<void> {
    pendingWrite = pendingWrite.then(async () => {
      if (!dirty) return;
      dirty = false;
      try {
        await (options.writeState ?? writeJsonAtomic)(stateFile, ledger.exportState(Date.now()));
      } catch (error) {
        dirty = true;
        console.warn("[live-speed] failed to persist state:", error);
      }
    });
    return pendingWrite;
  }

  function hasAnyRunning(): boolean {
    for (const obs of observers.values()) {
      if (obs.tracker.state.phase === "running") return true;
    }
    return ledger.hasActiveExternalSessions() || ledger.hasRunningNativeAgent();
  }

  function isPollingActive(now: number): boolean {
    return hasAnyRunning() || (lastActivityAt !== null && now - lastActivityAt < ACTIVE_GRACE_MS);
  }

  function noteActivity(now = Date.now()): void {
    if (disposed) return;
    if (lastActivityAt === null || now > lastActivityAt) {
      lastActivityAt = now;
    }
    if (subscribers.size === 0 && nativePollTimer === null && !nativePollInFlight) {
      nativePollCount = 0;
      runNativePoll(true);
    } else {
      syncNativePolling(now);
    }
    scheduleBroadcast(now);
  }

  function liveTrackers(): AgentTurnTracker[] {
    const list: AgentTurnTracker[] = [];
    for (const obs of observers.values()) list.push(obs.tracker);
    return list;
  }

  function pushIfChanged(
    sub: Subscriber,
    snapshot: LiveSpeedSnapshot,
    signature: string,
    force: boolean,
  ): void {
    if (!force && sub.lastSignature === signature) return;
    sub.lastSignature = signature;
    sub.push(snapshot);
  }

  function refreshRunningUsage(now: number): void {
    for (const obs of observers.values()) {
      const { state, provider } = obs.tracker;
      if (provider !== "antigravity" || state.phase !== "running" ||
          (obs.lastNativeCheck !== undefined && now - obs.lastNativeCheck < ACTIVE_NATIVE_POLL_MS)) continue;
      const turn = turnRecord(obs, now);
      if (!turn || turn.sessionId === turn.agentId) continue;
      obs.lastNativeCheck = now;
      const version = nativeUsageVersion(turn.sessionId);
      if (!version || (version === obs.lastNativeVersion && now - (obs.lastNativeRead ?? 0) < LIVE_RATE_WINDOW_MS)) continue;
      const usage = nativeRunningUsage(turn, now);
      if (!usage) continue;
      obs.lastNativeVersion = version;
      obs.lastNativeRead = now;
      if (!ledger.updateRunningTurn(turn, usage)) continue;
      schedulePersist();
      options.onActivity?.();
    }
  }

  function broadcastNow(force = false): void {
    if (disposed || (subscribers.size === 0 && summarySubscribers.size === 0)) return;
    const now = Date.now();
    refreshRunningUsage(now);
    const trackers = liveTrackers();
    if (summarySubscribers.size > 0) {
      const summary = ledger.buildSummary(now, trackers);
      const heartbeat = (summary.runningCount > 0 || summary.liveRate > 0) && now - lastSummaryAt >= LIVE_RATE_WINDOW_MS;
      if (!lastSummary || heartbeat || lastSummary.liveRate !== summary.liveRate ||
          lastSummary.runningCount !== summary.runningCount || lastSummary.waiting !== summary.waiting) {
        lastSummary = summary;
        lastSummaryAt = now;
        for (const sub of summarySubscribers) sub.push(summary);
      }
    }
    const running = hasAnyRunning();
    const cache = new Map<LiveSpeedWindow, { snapshot: LiveSpeedSnapshot; signature: string }>();
    for (const sub of subscribers) {
      let entry = cache.get(sub.windowMinutes);
      if (!entry) {
        const snapshot = ledger.buildSnapshot(now, sub.windowMinutes, trackers);
        entry = { snapshot, signature: snapshotSignature(snapshot) };
        cache.set(sub.windowMinutes, entry);
      }
      hasWindowOutput = (entry.snapshot.now.output60s ?? 0) > 0;
      const alwaysPush = force || running || entry.snapshot.now.activeAgents > 0 || hasWindowOutput;
      pushIfChanged(sub, entry.snapshot, entry.signature, alwaysPush);
    }
  }

  function scheduleBroadcast(now = Date.now()): void {
    const active = isPollingActive(now) || (subscribers.size > 0 && hasWindowOutput) ||
      (summarySubscribers.size > 0 && !!lastSummary?.liveRate);
    if (disposed || (subscribers.size === 0 && (summarySubscribers.size === 0 || !active))) return;
    const nextMode: PollMode = active ? "active" : "idle";
    if (broadcastTimer !== null) {
      if (broadcastMode === nextMode) return;
      if (broadcastMode === "active" && nextMode === "idle") return;
      clearTimeout(broadcastTimer);
      broadcastTimer = null;
      broadcastMode = null;
    }
    const interval = nextMode === "active" ? ACTIVE_TICK_MS : IDLE_TICK_MS;
    broadcastMode = nextMode;
    broadcastTimer = setTimeout(() => {
      broadcastTimer = null;
      broadcastMode = null;
      broadcastNow();
      scheduleBroadcast();
    }, interval);
  }

  function pollToolUsage(agentId: string): void {
    const session = ledger.sessionIdForAgent(agentId);
    if (session) toolSessions.add(session);
    if (toolPollTimer !== null || disposed) return;
    toolPollTimer = setTimeout(() => {
      toolPollTimer = null;
      if (disposed) return;
      const sessions = new Set(toolSessions);
      toolSessions.clear();
      void nativeTailer.pollCodex(sessions).then(changed => {
        if (changed && !disposed) broadcastNow();
      }).catch(() => {});
    }, 50);
  }

  function runNativePoll(rescan: boolean): void {
    nativePollInFlight = true;
    void loadReady.then(() => {
      if (!disposed) {
        refreshRunningUsage(Date.now());
        return nativeTailer.poll(rescan);
      }
    }).catch(() => {}).finally(() => {
      nativePollInFlight = false;
      syncNativePolling();
    });
  }

  function syncNativePolling(now = Date.now()): void {
    if (disposed || nativePollInFlight) return;
    const active = isPollingActive(now);
    if (!active && subscribers.size === 0) {
      nativePollCount = NATIVE_RESCAN_EVERY - 1;
      stopNativePolling();
      for (const [key, seenAt] of previousLiveStreamSessions) {
        if (now - seenAt < 65 * 60_000) break;
        previousLiveStreamSessions.delete(key);
      }
      return;
    }
    const nextMode: PollMode = active ? "active" : "idle";
    if (nativePollTimer !== null) {
      if (nativePollMode === nextMode) return;
      if (nativePollMode === "active" && nextMode === "idle") return;
      clearTimeout(nativePollTimer);
      nativePollTimer = null;
      nativePollMode = null;
      nativePollCount = NATIVE_RESCAN_EVERY - 1;
    }
    const scheduledMode = nextMode;
    const interval = scheduledMode === "active" ? ACTIVE_NATIVE_POLL_MS : IDLE_NATIVE_POLL_MS;
    nativePollMode = scheduledMode;
    nativePollTimer = setTimeout(() => {
      nativePollTimer = null;
      nativePollMode = null;
      if (disposed) return;
      const tickNow = Date.now();
      const active = isPollingActive(tickNow);
      if (scheduledMode === "active" && !active) {
        nativePollCount = NATIVE_RESCAN_EVERY - 1;
        syncNativePolling(tickNow);
        return;
      }
      if (!active && subscribers.size === 0) return;
      if (active) {
        nativePollCount += 1;
      } else {
        nativePollCount = 0;
      }
      const rescan = !active || nativePollCount % NATIVE_RESCAN_EVERY === 0;
      runNativePoll(rescan);
    }, interval);
  }

  function stopNativePolling(): void {
    if (nativePollTimer !== null) {
      clearTimeout(nativePollTimer);
      nativePollTimer = null;
    }
    nativePollMode = null;
  }

  function upsertStepLedgerCall(
    tracker: AgentTurnTracker,
    step: StepRecord,
    state: TurnMeterState,
    extraInput = 0,
    extraCached = 0,
    extraCacheWrite = 0,
  ): boolean {
    const turnTag = state.turnId ?? String(state.startedAt ?? step.endAt);
    const output = Math.round(step.outTokens);
    const start = validStart(step.startAt, step.endAt);
    const spanSet = tracker.stepSpans(step.index);
    const single = spanSet.spans.length === 1 && !spanSet.droppedChars ? spanSet.spans[0] : undefined;
    const bounded = single && (single.end - single.start < MIN_STREAM_SPAN_MS || step.decodeMs < step.endAt - step.startAt)
      && step.decodeMs <= single.end - single.start + LIVE_RATE_WINDOW_MS ? boundedStepSpans(state, step) : undefined;
    const { spans, untimed } = bounded ? { spans: bounded } : allocateCallAttribution({
      spanSet,
      totalOutput: output,
      callAt: step.endAt,
      callStart: start,
      charsPerToken: ledger.charsPerTokenFor(tracker.model),
      sawUsage: true,
      constrainToObserved: step.includesPreTextTime || step.decodeMs < step.endAt - step.startAt,
      unallocatedAt: step.endAt,
    });
    return ledger.upsertCall(
      {
        key: `live:${tracker.agentId}:${turnTag}:step:${step.index}`,
        provider: tracker.provider,
        source: "live-stream",
        sessionId: liveCallSessionId(tracker.agentId),
        parentSessionId: null,
        agentId: tracker.agentId,
        model: tracker.model,
        start,
        at: step.endAt,
        input: step.inputTokens + extraInput,
        cacheRead: step.cachedTokens + extraCached,
        cacheWrite: step.cacheWriteTokens + extraCacheWrite,
        output,
        ...(spans !== undefined ? { spans } : {}),
        ...(untimed !== undefined ? { untimed } : {}),
      },
      Date.now(),
    );
  }

  function recordStepCall(tracker: AgentTurnTracker, step: StepRecord, state: TurnMeterState): void {
    if (
      options.onLiveTiming &&
      TOKEN_SOURCE_SET.has(tracker.provider) &&
      !step.includesPreTextTime &&
      step.decodeMs >= 250 &&
      step.outTokens > 0
    ) {
      options.onLiveTiming({
        source: tracker.provider as TokenSource,
        agentId: tracker.agentId,
        model: tracker.model,
        at: step.endAt,
        decodeMs: step.decodeMs,
        output: Math.round(step.outTokens),
      });
    }
    if (tracker.provider === "antigravity" && state.turnId) {
      const obs = observers.get(tracker.agentId);
      if (obs?.settlingNative) return;
      ledger.removeCall(`live:${tracker.agentId}:${state.turnId}:rem`);
      if (obs) obs.lastNativeVersion = undefined;
    }
    const prevStep = step.index > 0 ? state.steps[step.index - 1] : undefined;
    if (prevStep) {
      upsertStepLedgerCall(tracker, prevStep, state);
    }
    upsertStepLedgerCall(tracker, step, state);
    schedulePersist();
    options.onActivity?.();
  }

  function recordTurnRemainder(
    tracker: AgentTurnTracker,
    summary: TurnSummary,
    state: TurnMeterState,
    remainderSpans: LiveCharSpanSet = { spans: [], droppedChars: 0 },
  ): void {
    const endedAt = state.endedAt ?? Date.now();
    const turnTag = state.turnId ?? String(state.startedAt ?? endedAt);
    if (state.turnId && tracker.provider === "antigravity") {
      if (observers.get(tracker.agentId)?.settlingNative ||
          (!state.sawUsage && ledger.runningProgress(tracker.agentId, state.turnId))) return;
    }
    const key = `live:${tracker.agentId}:${turnTag}:rem`;
    const stepSum = state.steps.reduce((sum, s) => sum + s.outTokens, 0);
    const remainder = Math.max(0, Math.round(summary.estTokens - stepSum));
    const remInput = state.unattributedInput + state.pendingInput;
    const remCached = state.unattributedCached + state.pendingCached;
    const remCacheWrite = state.unattributedCacheWrite + state.pendingCacheWrite;
    const hasUnattributedRead = remInput > 0 || remCached > 0 || remCacheWrite > 0;
    const lastStep = state.steps[state.steps.length - 1];

    if (remainder <= 0) {
      let changed = false;
      if (lastStep) {
        if (ledger.removeCall(key)) changed = true;
        if (upsertStepLedgerCall(tracker, lastStep, state, remInput, remCached, remCacheWrite)) {
          changed = true;
        }
      } else if (hasUnattributedRead) {
        if (
          ledger.upsertCall(
            {
              key,
              provider: tracker.provider,
              source: "live-stream",
              sessionId: liveCallSessionId(tracker.agentId),
              parentSessionId: null,
              agentId: tracker.agentId,
              model: tracker.model,
              start: null,
              at: endedAt,
              input: remInput,
              cacheRead: remCached,
              cacheWrite: remCacheWrite,
              output: 0,
            },
            Date.now(),
          )
        ) {
          changed = true;
        }
      } else if (ledger.removeCall(key)) {
        changed = true;
      }
      if (changed) {
        schedulePersist();
        options.onActivity?.();
      }
      return;
    }

    if (lastStep) {
      upsertStepLedgerCall(tracker, lastStep, state);
    }

    const activeMs = Math.max(0, summary.wallMs - summary.waitMs);
    const hasUnattributedUsage = state.unattributedTokens > 0;
    const single = remainderSpans.spans.length === 1 ? remainderSpans.spans[0] : undefined;
    const unconfirmedBlock = !hasUnattributedUsage && !remainderSpans.droppedChars && single &&
      single.end - single.start < MIN_STREAM_SPAN_MS;
    const start =
      !summary.partial && !hasUnattributedUsage && activeMs >= 250
        ? validStart(endedAt - activeMs, endedAt, MAX_VALID_TURN_MS)
        : null;
    const { spans, untimed } = unconfirmedBlock ? {
      untimed: [{ at: single.end, output: remainder }],
    } : allocateCallAttribution({
      spanSet: remainderSpans,
      totalOutput: remainder,
      callAt: endedAt,
      callStart: start,
      charsPerToken: ledger.charsPerTokenFor(tracker.model),
      sawUsage: state.sawUsage,
      constrainToObserved: summary.partial || hasUnattributedUsage || summary.waitMs > 0,
      unallocatedAt: state.seededFrom !== null ? Math.min(endedAt, state.seededFrom) : endedAt,
    });

    ledger.upsertCall(
      {
        key,
        provider: tracker.provider,
        source: "live-stream",
        sessionId: liveCallSessionId(tracker.agentId),
        parentSessionId: null,
        agentId: tracker.agentId,
        model: tracker.model,
        start,
        at: endedAt,
        input: remInput,
        cacheRead: remCached,
        cacheWrite: remCacheWrite,
        output: remainder,
        ...(spans !== undefined ? { spans } : {}),
        ...(untimed !== undefined ? { untimed } : {}),
      },
      Date.now(),
    );
    schedulePersist();
    options.onActivity?.();
  }

  function observeUsage(obs: LiveObserver, rawUsage: unknown, at: number): void {
    const mapped = mapUsage(rawUsage);
    if (!mapped) return;
    const sig = usageSig(mapped);
    if (sig === obs.lastUsageSig) return;
    obs.lastUsageSig = sig;
    if (obs.tracker.dispatch({ t: "usage", at, usage: mapped })) {
      if (obs.tracker.state.phase === "running" || obs.tracker.state.provisional) {
        noteActivity(at);
      } else {
        scheduleBroadcast(at);
      }
    }
  }

  function scheduleRecovery(turn: PendingTurnUsage, attempt = 0): void {
    const delay = NATIVE_RECOVERY_DELAYS_MS[attempt];
    if (delay === undefined || disposed || turn.sessionId === turn.agentId || recoveryQueue.has(turn)) return;
    const at = Date.now() + (turn.timingOnly && attempt === 0 ? 50 : delay);
    recoveryQueue.set(turn, { at, attempt });
    armRecovery(at);
  }

  function armRecovery(at: number): void {
    if (at >= nextRecoveryAt || disposed) return;
    if (recoveryTimer !== null) clearTimeout(recoveryTimer);
    nextRecoveryAt = at;
    recoveryTimer = setTimeout(recoverNativeTurn, Math.max(50, at - Date.now()));
    (recoveryTimer as unknown as { unref?: () => void }).unref?.();
  }

  function recoverNativeTurn(): void {
    nextRecoveryAt = Infinity;
    recoveryTimer = null;
    if (disposed) return;
    const now = Date.now();
    let next = Infinity;
    let checked = false;
    for (const [turn, job] of recoveryQueue) {
      if (!ledger.isPending(turn)) {
        recoveryQueue.delete(turn);
        continue;
      }
      if (checked || job.at > now) {
        next = Math.min(next, job.at);
        continue;
      }
      recoveryQueue.delete(turn);
      checked = true;
      const inFlight = !!ledger.runningProgress(turn.agentId, turn.turnId);
      const timingOnly = turn.timingOnly || turn.awaitingReceipt;
      const usage = nativeTurnUsage(turn, inFlight && !timingOnly ? undefined : ledger.turnUsage(turn));
      if (!usage || (timingOnly && !ledger.applyNativeTiming(turn, usage))) {
        scheduleRecovery(turn, job.attempt + 1);
        continue;
      }
      if (timingOnly) {
        if (turn.awaitingReceipt) {
          turn.nativeBase = ledger.turnUsage(turn);
          ledger.deferTurn(turn);
        }
        if (usage.ordered) scheduleRecovery(turn, job.attempt + 1);
        schedulePersist();
        broadcastNow();
        continue;
      }
      const obs = observers.get(turn.agentId);
      const awaitingReceipt = inFlight || !turn.provisionalIdle;
      if (obs?.tracker.state.turnId === turn.turnId && obs.tracker.state.provisional) {
        finishObservedTurn(obs, turn.endedAt, turn.turnId, "completed", usage, awaitingReceipt);
      } else {
        settleLateTurn(turn, usage, false, awaitingReceipt);
      }
    }
    armRecovery(next);
  }

  function startObservedTurn(obs: LiveObserver, at: number, turnId: string | null, observedFrom?: number): boolean {
    const { tracker, agentId } = obs;
    const opening = tracker.state.phase === "idle";
    if (!tracker.dispatch({ t: "turn_started", at, turnId, observedFrom })) return false;
    if (PER_TURN_USAGE_PROVIDERS.has(tracker.provider)) {
      obs.lastNativeCheck = undefined;
      obs.lastNativeVersion = undefined;
      const previous = ledger.pendingFor(agentId);
      if (previous && previous.turnId !== turnId) {
        previous.superseded = true;
        schedulePersist();
      }
      obs.deferRunningUsage = opening || ledger.hasSupersededTurn(agentId);
      obs.unboundUsageSig = null;
    }
    return true;
  }

  function turnRecord(obs: LiveObserver, runningAt?: number): PendingTurnUsage | null {
    const { state, provider, model } = obs.tracker;
    const end = state.phase === "completed" ? state.endedAt : runningAt;
    if (!PER_TURN_USAGE_PROVIDERS.has(provider) || !state.turnId || state.startedAt === null || end == null) return null;
    const sessionId = liveCallSessionId(obs.agentId);
    const prior = ledger.runningProgress(obs.agentId, state.turnId);
    const originalStart = prior?.sessionId === sessionId ? prior.nativeStartedAt : undefined;
    const pending = ledger.pendingFor(obs.agentId, state.turnId);
    return {
      agentId: obs.agentId, sessionId, turnId: state.turnId,
      startedAt: originalStart ?? state.startedAt, endedAt: end, model, stepCount: state.steps.length,
      baseline: obs.lastUsageSig, superseded: false,
      previousUsageSig: pending ? pending.previousUsageSig : obs.lastUsageSig ?? obs.unboundUsageSig,
      nativeBase: pending?.nativeBase,
    };
  }

  function reconcileUsage(
    turn: PendingTurnUsage, usage: UsageSnapshot | NativeTurnUsage,
    { provisionalIdle = false, awaitingReceipt = false, tail }: {
      provisionalIdle?: boolean; awaitingReceipt?: boolean; tail?: LedgerOutputSpan[];
    } = {},
  ): void {
    ledger.reconcileTurn(turn, usage, tail);
    const timed = "spans" in usage && ledger.applyNativeTiming(turn, usage) && !usage.ordered;
    const provisional = provisionalIdle || awaitingReceipt;
    const needsTiming = !timed && (!!tail?.length || ledger.needsTiming(turn));
    if (provisional || needsTiming) {
      const pending = {
        ...turn, provisionalIdle: provisional, awaitingReceipt, timingOnly: !provisional,
        baseline: provisional ? usageSig(usage) : turn.baseline,
        nativeBase: awaitingReceipt && "lastRequestAt" in usage ? ledger.turnUsage(turn) : turn.nativeBase,
      };
      ledger.deferTurn(pending);
      if (!awaitingReceipt || needsTiming) scheduleRecovery(pending);
    }
  }

  function settleLateTurn(
    turn: PendingTurnUsage, usage: UsageSnapshot | NativeTurnUsage, provisionalIdle = false, awaitingReceipt = false,
  ): void {
    if (usage.output == null || ledger.pendingFor(turn.agentId, turn.turnId) !== turn) return;
    if (turn.superseded && !awaitingReceipt && !provisionalIdle) {
      const sig = usageSig(usage);
      for (const next of ledger.pendingUsage()) {
        if (next === turn || !next.unboundIdle || next.nativeBase || next.timingOnly ||
            next.agentId !== turn.agentId || next.sessionId !== turn.sessionId ||
            next.startedAt < turn.endedAt || next.baseline !== sig) continue;
        ledger.removeCall(`live:${next.agentId}:${next.turnId}:rem`);
        const pending = { ...next, unboundIdle: false, provisionalIdle: false };
        ledger.deferTurn(pending);
        scheduleRecovery(pending);
      }
    }
    reconcileUsage(turn, usage, { provisionalIdle, awaitingReceipt });
    const current = observers.get(turn.agentId);
    if (current?.deferRunningUsage && current.tracker.state.phase === "running") current.lastUsageSig = usageSig(usage);
    schedulePersist();
    options.onActivity?.();
    broadcastNow();
  }

  function settleIdleTurn(snapshot: AgentSnapshot, turnId?: string | null): void {
    if (!PER_TURN_USAGE_PROVIDERS.has(snapshot.provider) || snapshot.status !== "idle") return;
    const turn = ledger.pendingFor(snapshot.id, turnId);
    if (!turn || turn.superseded) return;
    const sid = sessionIdOf(snapshot);
    if (sid && turn.sessionId !== snapshot.id && sid !== turn.sessionId) return;
    const mapped = mapUsage(snapshot.lastUsage);
    if (!mapped || ledger.hasSupersededTurn(snapshot.id, mapped)) return;
    const baseline = turn.baseline?.split("|", 3).join("|");
    const sig = usageSig(mapped);
    if (sig === baseline) return;
    if (!turn.nativeBase && ledger.runningProgress(turn.agentId, turn.turnId)) turn.nativeBase = ledger.turnUsage(turn);
    if (turn.nativeBase && (sig === turn.previousUsageSig || !coversUsage(mapped, turn.nativeBase))) return;
    settleLateTurn(turn, mapped, turn.baseline === null, !!turn.nativeBase);
  }

  function finishObservedTurn(
    obs: LiveObserver, at: number, turnId: string | null, kind: "completed" | "canceled" | "failed",
    usage?: UsageSnapshot | NativeTurnUsage, provisional?: boolean,
  ): void {
    const { tracker } = obs;
    if (turnId && tracker.state.turnId !== turnId && PER_TURN_USAGE_PROVIDERS.has(tracker.provider)) {
      const pending = ledger.pendingFor(obs.agentId, turnId);
      if (pending && kind === "completed" && usage) settleLateTurn(pending, usage);
      if (tracker.state.turnId || pending) return;
    }
    const perTurnCompletion = PER_TURN_USAGE_PROVIDERS.has(tracker.provider) && kind === "completed";
    const alreadyObserved = tracker.state.provisional && tracker.state.sawUsage && !tracker.state.liveChars;
    const current = perTurnCompletion ? turnRecord(obs, at) : null;
    const progress = current && ledger.runningProgress(obs.agentId, current.turnId);
    const recorded = current && progress?.sessionId === current.sessionId ? ledger.turnUsage(current) : null;
    const nativeBase = current?.nativeBase ?? recorded;
    const matches = !!nativeBase && !!usage && coversUsage(usage, nativeBase);
    if (provisional && nativeBase && usage && !("lastRequestAt" in usage) &&
        (!matches || usageSig(usage) === current?.previousUsageSig)) {
      if (tracker.state.provisional) return;
      usage = undefined;
    }
    const unboundIdle = provisional && current && usage && !("lastRequestAt" in usage) && !nativeBase &&
      !tracker.state.sawUsage && !tracker.state.liveChars && ledger.hasSupersededTurn(obs.agentId);
    const extra = (usage?.output ?? 0) - (recorded?.output ?? 0);
    const tail = matches && extra > 0 && progress ? allocateCallAttribution({
      spanSet: { spans: tracker.liveSpans().filter(s => s.start >= progress.at && s.end > s.start), droppedChars: 0 },
      totalOutput: extra, callAt: at, callStart: null, charsPerToken: ledger.charsPerTokenFor(tracker.model),
      sawUsage: true, constrainToObserved: true, unallocatedAt: at,
    }).spans : undefined;
    obs.settlingNative = !!recorded && (usage?.output == null || matches);
    try {
      if (!tracker.dispatch({
        t: "turn_ended", at, kind, turnId, usage,
        provisional: provisional ?? (perTurnCompletion && usage?.output == null),
      })) return;
    } finally {
      obs.settlingNative = false;
    }
    const turn = turnRecord(obs);
    if (turn) {
      if (nativeBase) turn.nativeBase = nativeBase;
      if (usage?.output != null) {
        const firstIdle = obs.deferRunningUsage && turn.baseline === null && obs.unboundUsageSig === null;
        const repeated = turn.sessionId !== turn.agentId && obs.unboundUsageSig === usageSig(usage);
        if (unboundIdle) turn.unboundIdle = true;
        reconcileUsage(turn, usage, {
          provisionalIdle: tracker.state.provisional && (firstIdle || repeated || !!unboundIdle),
          awaitingReceipt: tracker.state.provisional && (matches || "lastRequestAt" in usage),
          tail,
        });
      } else if (tracker.state.provisional && !alreadyObserved) {
        ledger.deferTurn(turn);
        scheduleRecovery(turn);
      }
      schedulePersist();
    }
    if (usage) obs.lastUsageSig = usageSig(usage);
    if (tracker.state.phase !== "running") {
      obs.openTools.clear();
      obs.openSubCalls.clear();
      obs.pendingWaits.clear();
    }
    settleObserver(obs);
    noteActivity(Date.now());
    broadcastNow();
  }

  function syncWaitsFromSnapshot(obs: LiveObserver, snapshot: AgentSnapshot, at: number): void {
    if (obs.tracker.state.phase !== "running") return;
    const pending = snapshot.pendingPermissions;
    if (!Array.isArray(pending)) return;
    const nextIds = new Set(
      pending
        .map((p) => (p && typeof p.id === "string" ? p.id : null))
        .filter((id): id is string => id !== null),
    );
    obs.pendingWaits.clear();
    for (const id of nextIds) obs.pendingWaits.add(id);
    if (obs.pendingWaits.size > 0) {
      if (obs.tracker.state.pausedAt === null && obs.tracker.dispatch({ t: "user_wait_started", at })) {
        scheduleBroadcast();
      }
    } else if (obs.tracker.state.pausedAt !== null) {
      if (obs.tracker.dispatch({ t: "user_wait_ended", at })) {
        scheduleBroadcast();
      }
    }
  }

  function reconcileAgentSnapshot(obs: LiveObserver, snapshot: AgentSnapshot, allowSeed: boolean): void {
    const now = Date.now();
    obs.tracker.setIdentity({
      provider: snapshot.provider,
      model: snapshot.model ?? null,
      title: snapshot.title ?? null,
      workspaceId: snapshot.workspaceId ?? null,
    });
    const { state, provider } = obs.tracker;
    const perTurn = PER_TURN_USAGE_PROVIDERS.has(provider);
    if (perTurn && snapshot.status === "running" && state.phase === "completed" &&
        (!snapshot.activeTurn?.turnId || state.turnId === snapshot.activeTurn.turnId)) return;
    if (perTurn && snapshot.status === "idle" && (state.phase === "running" || state.provisional)) {
      const mapped = mapUsage(snapshot.lastUsage);
      const usage = mapped && mapped.output != null && usageSig(mapped) !== obs.lastUsageSig &&
        !ledger.hasSupersededTurn(obs.agentId, mapped) ? mapped : undefined;
      if (state.phase === "running" || usage) finishObservedTurn(obs, now, state.turnId, "completed", usage, true);
      return;
    }
    if (!perTurn || (snapshot.status === "running" && state.phase === "running" && !obs.deferRunningUsage &&
        !(state.turnId && ledger.runningProgress(obs.agentId, state.turnId)))) {
      observeUsage(obs, snapshot.lastUsage, now);
    }

    if (snapshot.status === "running") {
      cancelObserverIdleTimer(obs);
      if (allowSeed && obs.tracker.state.phase !== "running") {
        const startedAt = parseTurnStart(snapshot.activeTurn?.startedAt, now);
        startObservedTurn(obs, startedAt, snapshot.activeTurn?.turnId ?? null, now);
        if (obs.openTools.size > 0) obs.tracker.dispatch({ t: "tool_started", at: now });
        if (obs.openSubCalls.size > 0) obs.tracker.dispatch({ t: "delegated_started", at: now });
        if (obs.pendingWaits.size > 0) obs.tracker.dispatch({ t: "user_wait_started", at: now });
      }
      if (perTurn && obs.deferRunningUsage) {
        const usage = mapUsage(snapshot.lastUsage);
        if (usage?.output != null) obs.unboundUsageSig = usageSig(usage);
      }
      noteActivity(now);
      syncWaitsFromSnapshot(obs, snapshot, now);
    } else if (obs.tracker.state.phase === "running") {
      const kind = snapshot.status === "error" ? "failed" : "completed";
      if (
        obs.tracker.dispatch({
          t: "turn_ended",
          at: now,
          kind,
          turnId: obs.tracker.state.turnId,
          provisional: true,
        })
      ) {
        if (obs.tracker.state.phase !== "running") {
          obs.openTools.clear();
          obs.openSubCalls.clear();
          obs.pendingWaits.clear();
        }
        noteActivity(now);
        broadcastNow();
      }
    }
  }

  function rememberIdleUsage(agent: AgentSnapshot): void {
    const previous = usageBaselines.get(agent.id);
    if (previous?.provider !== agent.provider) usageBaselines.delete(agent.id);
    if (NATIVE_LOG_PROVIDERS.has(agent.provider)) return;
    const next = mapUsage(agent.lastUsage);
    if (!next) return;
    const prior = previous?.provider === agent.provider ? previous.usage : undefined;
    const usage = PER_TURN_USAGE_PROVIDERS.has(agent.provider) ? undefined : {
      input: next.input ?? prior?.input,
      cached: next.cached ?? prior?.cached,
      cacheWrite: next.cacheWrite ?? prior?.cacheWrite,
      output: next.output ?? prior?.output,
    };
    usageBaselines.set(agent.id, { provider: agent.provider, usage, signature: usageSig(next) });
  }

  function cancelObserverIdleTimer(obs: LiveObserver): void {
    if (obs.idleTimer !== null) clearTimeout(obs.idleTimer);
    obs.idleTimer = null;
  }

  function settleObserver(obs: LiveObserver): void {
    if (obs.tracker.state.phase === "running" || obs.idleTimer !== null) return;
    obs.idleTimer = setTimeout(() => {
      obs.idleTimer = null;
      if (obs.tracker.state.phase === "running") return;
      const { provider, state } = obs.tracker;
      if (!NATIVE_LOG_PROVIDERS.has(provider) && obs.lastUsageSig !== null) {
        usageBaselines.set(obs.agentId, {
          provider,
          usage: PER_TURN_USAGE_PROVIDERS.has(provider) ? undefined : {
            input: state.prevUsageIn,
            cached: state.prevUsageCached,
            cacheWrite: state.prevUsageCacheWrite,
            output: state.prevUsageOut,
          },
          signature: obs.lastUsageSig,
        });
      }
      detachObserver(obs.agentId);
    }, ACTIVE_GRACE_MS);
    (obs.idleTimer as unknown as { unref?: () => void }).unref?.();
  }

  function detachObserver(agentId: string): void {
    const obs = observers.get(agentId);
    if (!obs) return;
    observers.delete(agentId);
    cancelObserverIdleTimer(obs);
    obs.tracker.dispatch({ t: "reset" });
    try {
      obs.release();
    } catch {
      // Ignore cleanup errors.
    }
  }

  function removeAgent(agentId: string): void {
    usageBaselines.delete(agentId);
    ledger.removeDirectory(agentId);
    detachObserver(agentId);
  }

  function attachLiveObserver(
    identity: {
      agentId: string;
      provider: string;
      model?: string | null;
      title?: string | null;
      workspaceId?: string | null;
      initialUsage?: unknown;
    },
    paseo: PaseoApi,
  ): LiveObserver | null {
    if (disposed) return null;
    const isNativeLogProvider = NATIVE_LOG_PROVIDERS.has(identity.provider);
    const existing = observers.get(identity.agentId);
    if (existing) {
      existing.tracker.setIdentity({
        provider: identity.provider,
        model: identity.model ?? null,
        title: identity.title ?? null,
        workspaceId: identity.workspaceId ?? null,
      });
      if (identity.initialUsage) observeUsage(existing, identity.initialUsage, Date.now());
      return existing;
    }

    const tracker = new AgentTurnTracker(
      {
        agentId: identity.agentId,
        provider: identity.provider,
        model: identity.model ?? null,
        title: identity.title ?? null,
        workspaceId: identity.workspaceId ?? null,
      },
      {
        charsPerToken: (model) => ledger.charsPerTokenFor(model),
        nativeSettlement: isNativeLogProvider,
        learnedCharsPerToken: (model) => ledger.learnedCalibration(model),
        onCalibration: (model, nextValue) => {
          ledger.setCalibration(model, nextValue);
          schedulePersist();
        },
        onStepClosed: isNativeLogProvider
          ? undefined
          : (step, state) => recordStepCall(tracker, step, state),
        onTurnFinished: isNativeLogProvider
          ? () => {
              void nativeTailer.poll(true).catch(() => {});
              scheduleBroadcast();
            }
          : (summary, state, spans) => {
              recordTurnRemainder(tracker, summary, state, spans);
              options.onActivity?.();
            },
      },
    );

    const savedUsage = usageBaselines.get(identity.agentId);
    const baseline = savedUsage?.provider === identity.provider ? savedUsage : undefined;
    if (baseline?.usage) tracker.dispatch({ t: "usage", at: Date.now(), usage: baseline.usage });
    usageBaselines.delete(identity.agentId);

    const handle = paseo.agents.ref(identity.agentId);
    const pendingWaits = new Set<string>();
    const openTools = new Set<string>();
    const openSubCalls = new Set<string>();
    let reasoningSegment = 0;

    let released = false;
    let obs!: LiveObserver;

    const handleTimeline = (msg: TimelineEvent) => {
      if (disposed || released) return;
      const now = Date.now();
      const ev = msg.event;
      if (!ev || typeof ev !== "object") return;
      const evTs = "timestamp" in msg && typeof msg.timestamp === "string" ? msg.timestamp : null;

      switch (ev.type) {
        case "turn_started": {
          const at = parseTurnStart(evTs, now);
          const turnId = "turnId" in ev && typeof ev.turnId === "string" ? ev.turnId : null;
          if (startObservedTurn(obs, at, turnId)) {
            cancelObserverIdleTimer(obs);
            openTools.clear();
            openSubCalls.clear();
            pendingWaits.clear();
            noteActivity(now);
          }
          break;
        }
        case "turn_completed":
        case "turn_failed":
        case "turn_canceled": {
          const turnId = "turnId" in ev && typeof ev.turnId === "string" ? ev.turnId : null;
          const kind = ev.type === "turn_completed" ? "completed" : ev.type === "turn_failed" ? "failed" : "canceled";
          const usage = "usage" in ev ? mapUsage(ev.usage) ?? undefined : undefined;
          finishObservedTurn(obs, now, turnId, kind, usage);
          break;
        }
        case "permission_requested": {
          const reqId = "request" in ev && ev.request && typeof ev.request.id === "string" ? ev.request.id : null;
          if (reqId) {
            pendingWaits.add(reqId);
            if (tracker.state.pausedAt === null && tracker.dispatch({ t: "user_wait_started", at: now })) {
              noteActivity(now);
            }
          }
          break;
        }
        case "permission_resolved": {
          const reqId = "requestId" in ev && typeof ev.requestId === "string" ? ev.requestId : null;
          if (reqId && pendingWaits.delete(reqId) && pendingWaits.size === 0) {
            if (tracker.dispatch({ t: "user_wait_ended", at: now })) noteActivity(now);
          }
          break;
        }
        case "timeline": {
          const item = ev.item;
          if (ev.turnId && tracker.state.turnId && ev.turnId !== tracker.state.turnId) break;
          if (item.type === "assistant_message" || item.type === "tool_call") reasoningSegment++;
          if (item.type === "assistant_message") {
            if (
              tracker.dispatch({
                t: "text",
                at: now,
                key: `assistant:${item.messageId ?? ""}`,
                text: item.text,
                kind: "visible",
              })
            ) {
              noteActivity(now);
            }
          } else if (item.type === "reasoning") {
            const blockId = reasoningBlockId(item);
            const { steps, unattributedTokens } = tracker.state;
            const key = blockId === null
              ? `reasoning:segment:${steps.length}:${unattributedTokens}:${reasoningSegment}`
              : `reasoning:id:${blockId}`;
            if (
              tracker.dispatch({
                t: "text",
                at: now,
                key,
                text: item.text,
                kind: "reasoning",
              })
            ) {
              noteActivity(now);
            }
          } else if (item.type === "tool_call" && item.callId) {
            if (tracker.provider === "codex" && item.status === "running") {
              ledger.observeCodexTool(tracker, item.callId, toolInputLength(item.detail), now);
              if (!openTools.has(item.callId) && !openSubCalls.has(item.callId)) pollToolUsage(obs.agentId);
            }
            if (isSubAgentCall(item)) {
              if (item.status === "running") {
                openSubCalls.add(item.callId);
                if (tracker.state.delegatedAt === null && tracker.dispatch({ t: "delegated_started", at: now })) {
                  noteActivity(now);
                }
              } else if (openSubCalls.delete(item.callId) && openSubCalls.size === 0) {
                if (tracker.dispatch({ t: "delegated_ended", at: now })) noteActivity(now);
              }
            } else {
              if (item.status === "running") {
                openTools.add(item.callId);
                if (tracker.state.toolAt === null && tracker.dispatch({ t: "tool_started", at: now })) {
                  noteActivity(now);
                }
              } else if (openTools.delete(item.callId) && openTools.size === 0) {
                if (tracker.dispatch({ t: "tool_ended", at: now })) noteActivity(now);
              }
            }
          }
          break;
        }
        case "replacement":
        case "subscription_restored": {
          pendingWaits.clear();
          openTools.clear();
          openSubCalls.clear();
          tracker.dispatch({ t: "reset" });
          void handle
            .refresh()
            .then((refreshed) => {
              if (!disposed && !released && refreshed?.agent) {
                ingestAgentSnapshot(refreshed.agent, paseo);
              }
            })
            .catch(() => {});
          break;
        }
        default:
          break;
      }
    };


    obs = {
      agentId: identity.agentId,
      tracker,
      listening: false,
      idleTimer: null,
      lastUsageSig: baseline?.signature ?? null,
      deferRunningUsage: false,
      unboundUsageSig: null,
      pendingWaits,
      openTools,
      openSubCalls,
      release() {
        if (released) return;
        released = true;
        timelineSub();
      },
    };

    const timelineSub: TimelineSub = handle.timeline.subscribe(handleTimeline);
    observers.set(identity.agentId, obs);
    if (identity.initialUsage && !PER_TURN_USAGE_PROVIDERS.has(identity.provider)) {
      observeUsage(obs, identity.initialUsage, Date.now());
    }

    const onReady = () => {
      if (disposed || released) return;
      obs.listening = true;
      void handle
        .refresh()
        .then((refreshed) => {
          if (!disposed && !released && refreshed?.agent) {
            ingestAgentSnapshot(refreshed.agent, paseo);
          }
        })
        .catch(() => {});
    };

    void Promise.resolve(timelineSub.ready).then(onReady, () => {
      if (!released) detachObserver(identity.agentId);
    });

    return obs;
  }

  function ingestAgentSnapshot(agent: AgentSnapshot, paseo: PaseoApi): void {
    if (disposed) return;
    if (agent.archivedAt || agent.status === "closed") {
      rememberLiveStreamSession(agent.provider, sessionIdOf(agent));
      removeAgent(agent.id);
      return;
    }
    registerAgentSessionDirectory(agent);
    const obs = observers.get(agent.id) ?? (agent.status === "running"
      ? attachLiveObserver({
        agentId: agent.id,
        provider: agent.provider,
        model: agent.model,
        title: agent.title,
        workspaceId: agent.workspaceId,
        initialUsage: agent.lastUsage,
      }, paseo)
      : null);
    if (obs) {
      reconcileAgentSnapshot(obs, agent, obs.listening);
      if (agent.status !== "running") settleObserver(obs);
    } else {
      settleIdleTurn(agent);
      rememberIdleUsage(agent);
    }
    if (agent.status === "running") noteActivity();
  }

  function ensureAgentFeed(paseo: PaseoApi): Promise<void> {
    if (disposed || agentFeedRelease !== null) return Promise.resolve();
    if (agentFeedStarting !== null) return agentFeedStarting;
    agentFeedStarting = (async () => {
      try {
        const list = await paseo.agents.list({
          scope: "active",
          subscribe: {},
          page: { limit: 200 },
        });
        if (disposed) {
          await list.subscription.release().catch(() => {});
          return;
        }
        agentFeedRelease = () => list.subscription.release().catch(() => {});
        let staged: Map<string, AgentSnapshot | null> | null = new Map();
        for (const entry of list.entries ?? []) {
          if (entry.agent) staged.set(entry.agent.id, entry.agent);
        }
        globalAgentUnsub = paseo.agents.subscribe((update) => {
          if (disposed) return;
          if (update.kind === "upsert") {
            if (staged) staged.set(update.agent.id, update.agent);
            else ingestAgentSnapshot(update.agent, paseo);
          } else if (update.kind === "remove") {
            if (staged) staged.set(update.agentId, null);
            else removeAgent(update.agentId);
          }
        });
        await loadReady;
        if (disposed) return;
        const initial = staged;
        staged = null;
        for (const [id, agent] of initial) {
          if (agent) ingestAgentSnapshot(agent, paseo);
          else removeAgent(id);
        }
      } catch {
        // Hooks still discover active agents if list subscription is unavailable.
      } finally {
        agentFeedStarting = null;
      }
    })();
    return agentFeedStarting;
  }

  const removeHooks = [
    server.addHook("agent.turn.before", async ({ agent, turnId }, context) => {
      await loadReady;
      if (disposed) return;
      const now = Date.now();
      if (!NATIVE_LOG_PROVIDERS.has(agent.provider) && !observers.has(agent.id) &&
          usageBaselines.get(agent.id)?.provider !== agent.provider) {
        const current = await context.paseo.agents.ref(agent.id).refresh().catch(() => null);
        if (disposed) return;
        if (current?.agent && current.agent.provider === agent.provider &&
            !observers.has(agent.id) && usageBaselines.get(agent.id)?.provider !== agent.provider) {
          if (!PER_TURN_USAGE_PROVIDERS.has(agent.provider) || current.agent.status !== "running") {
            settleIdleTurn(current.agent);
            rememberIdleUsage(current.agent);
          }
        }
      }
      const paseo = backgroundPaseo(server, context);
      void ensureAgentFeed(paseo);
      if (NATIVE_LOG_PROVIDERS.has(agent.provider)) {
        ledger.updateDirectory({
          agentId: agent.id,
          sessionId: ledger.sessionIdForAgent(agent.id),
          workspaceId: agent.workspaceId,
          provider: agent.provider,
          model: null,
          title: agent.title,
          status: "running",
        });
      }
      const obs = attachLiveObserver(
        {
          agentId: agent.id,
          provider: agent.provider,
          title: agent.title,
          workspaceId: agent.workspaceId,
        },
        paseo,
      );
      if (obs) {
        if (startObservedTurn(obs, now, turnId)) {
          cancelObserverIdleTimer(obs);
          obs.openTools.clear();
          obs.openSubCalls.clear();
          obs.pendingWaits.clear();
        }
      }
      noteActivity(now);
    }),
    server.addHook("agent.turn.after", async ({ agent, turnId, outcome }, context) => {
      await loadReady;
      if (disposed) return;
      const endedAt = Date.now();
      noteActivity(endedAt);
      const isNativeLog = NATIVE_LOG_PROVIDERS.has(agent.provider);
      if (isNativeLog) {
        void nativeTailer.poll(true).catch(() => {});
      }
      const obs = observers.get(agent.id);
      if (!obs) {
        if (PER_TURN_USAGE_PROVIDERS.has(agent.provider) && turnId && outcome.kind === "completed" &&
            ledger.pendingFor(agent.id, turnId)) {
          const refreshed = await context.paseo.agents.ref(agent.id).refresh().catch(() => null);
          if (!disposed && !observers.has(agent.id) && refreshed?.agent?.id === agent.id) {
            settleIdleTurn(refreshed.agent, turnId);
            rememberIdleUsage(refreshed.agent);
          }
        }
        if (isNativeLog) {
          const paseo = backgroundPaseo(server, context);
          void paseo.agents
            .ref(agent.id)
            .refresh()
            .then((r) => {
              if (!disposed && r?.agent) ingestAgentSnapshot(r.agent, paseo);
            })
            .catch(() => {});
          scheduleBroadcast(endedAt);
        }
        return;
      }
      const perTurn = PER_TURN_USAGE_PROVIDERS.has(agent.provider);
      if (perTurn && turnId && obs.tracker.state.turnId && turnId !== obs.tracker.state.turnId) return;
      let usage: UsageSnapshot | undefined;
      try {
        const refreshed = await context.paseo.agents.ref(agent.id).refresh();
        if (disposed || observers.get(agent.id) !== obs) return;
        if (perTurn && turnId && obs.tracker.state.turnId && turnId !== obs.tracker.state.turnId) return;
        if (refreshed?.agent) {
          registerAgentSessionDirectory(refreshed.agent);
          obs.tracker.setIdentity({
            model: refreshed.agent.model ?? null,
            title: refreshed.agent.title ?? null,
            workspaceId: refreshed.agent.workspaceId ?? null,
          });
          const currentActiveId = refreshed.agent.activeTurn?.turnId ?? null;
          const sameTurn = currentActiveId === null || turnId === null || currentActiveId === turnId;
          if (sameTurn && (!perTurn || (refreshed.agent.status === "idle" && outcome.kind === "completed"))) {
            const mapped = mapUsage(refreshed.agent.lastUsage);
            if (mapped && (!perTurn || !ledger.hasSupersededTurn(agent.id, mapped))) {
              const sig = usageSig(mapped);
              if (sig !== obs.lastUsageSig) {
                usage = mapped;
              }
            }
          }
        }
      } catch {
        // Proceed with already-observed usage/streamed characters.
      }
      finishObservedTurn(obs, endedAt, turnId, outcome.kind, usage, perTurn && outcome.kind === "completed" ? true : undefined);
    }),
    server.addHook("agent.permission.before", async ({ agent, request }) => {
      if (disposed) return;
      const now = Date.now();
      const obs = observers.get(agent.id);
      if (!obs) return;
      obs.pendingWaits.add(request.id);
      if (obs.tracker.state.pausedAt === null && obs.tracker.dispatch({ t: "user_wait_started", at: now })) {
        noteActivity(now);
      }
    }),
    server.addHook("agent.permission.after", async ({ agent, requestId }) => {
      if (disposed) return;
      const now = Date.now();
      const obs = observers.get(agent.id);
      if (!obs) return;
      if (obs.pendingWaits.delete(requestId) && obs.pendingWaits.size === 0) {
        if (obs.tracker.dispatch({ t: "user_wait_ended", at: now })) noteActivity(now);
      }
    }),
    server.addHook("agent.close.after", async ({ agent }) => {
      removeAgent(agent.id);
      scheduleBroadcast();
    }),
    server.addHook("agent.archive.after", async ({ agent }) => {
      removeAgent(agent.id);
      scheduleBroadcast();
    }),
  ];

  server.handle(resetLiveSpeedRpc, async () => {
    await loadReady;
    ledger.reset(Date.now());
    recoveryQueue.clear();
    schedulePersist();
    broadcastNow(true);
    return { ok: true };
  });

  server.handle(watchLiveSpeedSubscription, ({ windowMinutes }, context) => {
    const { push, signal } = context;
    const paseo = backgroundPaseo(server, context);
    if (disposed || signal.aborted) return;
    let stopped = false;
    let queue = Promise.resolve();
    const send = (snapshot: LiveSpeedSnapshot) => {
      queue = queue
        .then(async () => {
          if (!stopped && !signal.aborted && !disposed) await push(snapshot);
        })
        .catch(stop);
    };
    const sub: Subscriber = { windowMinutes, push: send, stop, lastSignature: null };
    function stop() {
      if (stopped) return;
      stopped = true;
      subscribers.delete(sub);
      signal.removeEventListener("abort", stop);
      if (subscribers.size === 0 && summarySubscribers.size === 0) {
        if (broadcastTimer !== null) {
          clearTimeout(broadcastTimer);
          broadcastTimer = null;
        }
        broadcastMode = null;
      }
      syncNativePolling();
    }
    signal.addEventListener("abort", stop, { once: true });

    const feedReady = ensureAgentFeed(paseo);
    void Promise.all([loadReady, feedReady])
      .then(() => {
        if (!stopped && !disposed) return nativeTailer.poll(true).catch(() => {});
      })
      .then(() => {
        if (stopped || signal.aborted || disposed) return;
        subscribers.add(sub);
        const now = Date.now();
        refreshRunningUsage(now);
        const initial = ledger.buildSnapshot(now, windowMinutes, liveTrackers());
        hasWindowOutput = (initial.now.output60s ?? 0) > 0;
        pushIfChanged(sub, initial, snapshotSignature(initial), true);
        syncNativePolling(now);
        scheduleBroadcast(now);
      })
      .catch(() => {});
  });

  server.handle(watchLiveSpeedSummary, (_, context) => {
    const { push, signal } = context;
    const paseo = backgroundPaseo(server, context);
    if (disposed || signal.aborted) return;
    let stopped = false;
    let queue = Promise.resolve();
    const sub = {
      push(summary: LiveSpeedSummary) {
        queue = queue.then(async () => {
          if (!stopped && !disposed && !signal.aborted) await push(summary);
        }).catch(sub.stop);
      },
      stop() {
        if (stopped) return;
        stopped = true;
        summarySubscribers.delete(sub);
        signal.removeEventListener("abort", sub.stop);
        if (summarySubscribers.size === 0) lastSummary = null;
      },
    };
    signal.addEventListener("abort", sub.stop, { once: true });
    void Promise.all([loadReady, ensureAgentFeed(paseo)]).then(() => {
      if (stopped || disposed) return;
      const hadSummary = lastSummary !== null;
      if (lastSummary) sub.push(lastSummary);
      summarySubscribers.add(sub);
      if (!hadSummary) broadcastNow();
      scheduleBroadcast();
    }).catch(sub.stop);
  });

  return async () => {
    disposed = true;
    if (toolPollTimer !== null) clearTimeout(toolPollTimer);
    if (recoveryTimer !== null) clearTimeout(recoveryTimer);
    recoveryQueue.clear();
    if (broadcastTimer !== null) {
      clearTimeout(broadcastTimer);
      broadcastTimer = null;
    }
    broadcastMode = null;
    if (persistTimer !== null) {
      clearTimeout(persistTimer);
      persistTimer = null;
    }
    stopNativePolling();
    for (const remove of removeHooks) remove();
    for (const sub of [...subscribers]) sub.stop();
    subscribers.clear();
    for (const sub of summarySubscribers) sub.stop();
    previousLiveStreamSessions.clear();
    usageBaselines.clear();
    for (const agentId of [...observers.keys()]) detachObserver(agentId);
    if (globalAgentUnsub) {
      try {
        globalAgentUnsub();
      } catch {
        // Ignore cleanup errors.
      }
      globalAgentUnsub = null;
    }
    if (agentFeedRelease) {
      const release = agentFeedRelease;
      agentFeedRelease = null;
      await release();
    }
    await flushPersist();
  };
}
