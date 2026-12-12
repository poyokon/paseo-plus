import {
  compareDeclaredAndObserved,
  formatEffortTierLabel,
  normalizeEffortTier,
  parseModelDescriptor,
  type FingerprintBaselineBucket,
  type FingerprintBaselineSummary,
  type FingerprintDynamics,
  type FingerprintEffortTier,
  type FingerprintMeasuredKind,
  type FingerprintMetricSource,
  type FingerprintStatus,
  type FingerprintTurnEvidence,
  type SessionFingerprintDetail,
  type SessionFingerprintSummary,
} from "../../shared/fingerprint";
import type { ParsedTokenCall } from "../../shared/token-stats";

const BASELINE_WINDOW_DAYS = 14;
const BASELINE_WINDOW_MS = BASELINE_WINDOW_DAYS * 24 * 60 * 60_000;
const MAX_BASELINE_SAMPLES = 2_400;
const MIN_BASELINE_SAMPLES = 5;
const MAX_SAMPLES_PER_SESSION_IN_QUANTILE = 5;
const MAX_RECENT_TURNS = 30;
const MAX_SESSION_DYNAMICS_SAMPLES = 60;
const MAX_ORPHAN_LOG_SESSIONS = 300;
const MIN_QUALIFIED_OUTPUT_TOKENS = 150;
const MIN_QUALIFIED_DECODE_MS = 500;
const MAX_PLAUSIBLE_TOK_PER_SEC = 500;
const MAX_OBSERVED_MODELS = 16;

export interface FingerprintAgentSnapshotInput {
  agentId: string;
  sessionId: string | null;
  workspaceId: string | null;
  provider: string;
  model: string | null;
  runtimeModel: string | null;
  thinkingOptionId: string | null;
  title: string | null;
  at: number;
}

export interface FingerprintLiveStepInput {
  agentId: string;
  provider: string;
  model: string | null;
  effort: string | null;
  at: number;
  outTokens: number;
  decodeMs: number;
  prefillMs: number;
  thinkingChars: number;
  estimated: boolean;
}

export interface BaselineSample {
  id: string;
  at: number;
  sessionKey: string;
  provider: string;
  baseModel: string;
  effortTier: FingerprintEffortTier;
  source: FingerprintMetricSource;
  measuredKind: FingerprintMeasuredKind;
  decodeTokPerSec: number;
  firstTextMs: number | null;
  outputTokens: number;
}

export interface PersistedFingerprint {
  version: 1;
  baselineSamples: BaselineSample[];
}

interface RawLogRecord {
  key: string;
  source: string;
  sessionId: string;
  model: string | null;
  effort: string | null;
  at: number;
  start: number | null;
  output: number;
  reasoning: number;
}

interface OrphanLogEvidence {
  source: string;
  sessionId: string;
  latestAt: number;
  records: RawLogRecord[];
}

interface SessionDynamicsSample {
  id: string;
  at: number;
  source: FingerprintMetricSource;
  measuredKind: FingerprintMeasuredKind;
  decodeTokPerSec: number | null;
  firstTextMs: number | null;
  outputTokens: number;
  reasoningTokens: number | null;
}

interface SessionState {
  agentId: string;
  sessionId: string | null;
  workspaceId: string | null;
  provider: string;
  title: string | null;
  expectedModel: string | null;
  expectedEffort: string | null;
  snapshotModel: string | null;
  runtimeModel: string | null;
  thinkingOptionId: string | null;
  logModel: string | null;
  logEffort: string | null;
  logSource: string | null;
  logObservedAt: number | null;
  observedModels: string[];
  modelSwitchCount: number;
  lastSwitchAt: number | null;
  turnCount: number;
  activeTurnId: string | null;
  recentTurns: FingerprintTurnEvidence[];
  seenLogKeys: Set<string>;
  dynamicsSamples: SessionDynamicsSample[];
  status: FingerprintStatus;
  reason: string;
  updatedAt: number;
}

function normalizedProvider(provider: string): string {
  const lower = provider.trim().toLowerCase();
  if (lower === "agy") return "antigravity";
  return lower || "unknown";
}

function logBindKey(source: string, sessionId: string): string {
  return `${normalizedProvider(source)}:${sessionId}`;
}

function bucketKeyOf(
  provider: string,
  baseModel: string,
  effortTier: FingerprintEffortTier,
  source: FingerprintMetricSource,
): string {
  return `${normalizedProvider(provider)}|${baseModel}|${effortTier}|${source}`;
}

function quantile(sorted: readonly number[], q: number): number | null {
  if (sorted.length === 0) return null;
  if (sorted.length === 1) return sorted[0]!;
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  if (lo === hi) return sorted[lo]!;
  const weight = pos - lo;
  return sorted[lo]! * (1 - weight) + sorted[hi]! * weight;
}

function round2(value: number | null): number | null {
  return value === null || !Number.isFinite(value) ? null : Math.round(value * 100) / 100;
}

function roundInt(value: number | null): number | null {
  return value === null || !Number.isFinite(value) ? null : Math.round(value);
}

export class FingerprintEngine {
  private readonly sessions = new Map<string, SessionState>();
  private readonly bindToAgent = new Map<string, string>();
  private readonly orphanLogs = new Map<string, OrphanLogEvidence>();
  private readonly baselineIndex = new Map<string, BaselineSample>();
  private baselineDirty = false;

  hasPendingBaselineSave(): boolean {
    return this.baselineDirty;
  }

  hydrateFromDisk(persisted: PersistedFingerprint, now = Date.now()): void {
    if (!persisted || persisted.version !== 1 || !Array.isArray(persisted.baselineSamples)) return;
    const cutoff = now - BASELINE_WINDOW_MS;
    for (const raw of persisted.baselineSamples) {
      if (!raw || typeof raw !== "object") continue;
      if (typeof raw.id !== "string" || !raw.id) continue;
      if (typeof raw.sessionKey !== "string" || !raw.sessionKey) continue;
      if (typeof raw.provider !== "string" || !raw.provider.trim()) continue;
      if (typeof raw.baseModel !== "string" || !raw.baseModel.trim()) continue;
      if (raw.source !== "live-stream" && raw.source !== "native-log") continue;
      if (raw.measuredKind !== "estimated" && raw.measuredKind !== "measured") continue;
      if (typeof raw.at !== "number" || !Number.isFinite(raw.at) || raw.at < cutoff) continue;
      if (typeof raw.decodeTokPerSec !== "number" || !Number.isFinite(raw.decodeTokPerSec) || raw.decodeTokPerSec <= 0) {
        continue;
      }
      if (typeof raw.outputTokens !== "number" || !Number.isFinite(raw.outputTokens) || raw.outputTokens < MIN_QUALIFIED_OUTPUT_TOKENS) {
        continue;
      }
      this.baselineIndex.set(raw.id, {
        id: raw.id,
        at: Math.trunc(raw.at),
        sessionKey: raw.sessionKey,
        provider: normalizedProvider(raw.provider),
        baseModel: raw.baseModel.trim().toLowerCase(),
        effortTier: normalizeEffortTier(raw.effortTier),
        source: raw.source,
        measuredKind: raw.measuredKind,
        decodeTokPerSec: raw.decodeTokPerSec,
        firstTextMs: typeof raw.firstTextMs === "number" && Number.isFinite(raw.firstTextMs) && raw.firstTextMs >= 0
          ? Math.round(raw.firstTextMs)
          : null,
        outputTokens: Math.round(raw.outputTokens),
      });
    }
    this.pruneBaseline(now);
    this.baselineDirty = false;
  }

  exportBaseline(now = Date.now()): PersistedFingerprint {
    this.pruneBaseline(now);
    const baselineSamples = [...this.baselineIndex.values()].sort((a, b) => a.at - b.at);
    this.baselineDirty = false;
    return {
      version: 1,
      baselineSamples,
    };
  }

  resetBaseline(): void {
    this.baselineIndex.clear();
    this.baselineDirty = true;
  }

  ingestAgentSnapshot(input: FingerprintAgentSnapshotInput): SessionFingerprintSummary | null {
    const provider = normalizedProvider(input.provider);
    let session = this.sessions.get(input.agentId);
    const isNew = !session;
    if (!session) {
      session = {
        agentId: input.agentId,
        sessionId: input.sessionId,
        workspaceId: input.workspaceId,
        provider,
        title: input.title,
        expectedModel: input.model,
        expectedEffort: input.thinkingOptionId,
        snapshotModel: input.model,
        runtimeModel: input.runtimeModel,
        thinkingOptionId: input.thinkingOptionId,
        logModel: null,
        logEffort: null,
        logSource: null,
        logObservedAt: null,
        observedModels: [],
        modelSwitchCount: 0,
        lastSwitchAt: null,
        turnCount: 0,
        activeTurnId: null,
        recentTurns: [],
        seenLogKeys: new Set(),
        dynamicsSamples: [],
        status: "insufficient",
        reason: "尚未匹配到本机原生日志记录",
        updatedAt: input.at,
      };
      this.sessions.set(input.agentId, session);
    }

    const prevSig = this.summarySignature(session);

    session.provider = provider;
    if (input.workspaceId !== null) session.workspaceId = input.workspaceId;
    if (input.title !== null) session.title = input.title;
    if (input.thinkingOptionId !== null) {
      const prevEffort = normalizeEffortTier(session.thinkingOptionId);
      const nextEffort = normalizeEffortTier(input.thinkingOptionId);
      const effortChanged = prevEffort !== "unknown" && nextEffort !== "unknown" && prevEffort !== nextEffort;
      session.thinkingOptionId = input.thinkingOptionId;
      if (session.expectedEffort === null || session.activeTurnId === null) {
        session.expectedEffort = input.thinkingOptionId;
        if (effortChanged && session.activeTurnId === null) {
          session.lastSwitchAt = input.at;
        }
      }
    }
    if (input.model !== null) {
      const prevSnapshot = parseModelDescriptor(session.snapshotModel);
      const nextSnapshot = parseModelDescriptor(input.model);
      const snapshotModelChanged =
        prevSnapshot !== null && nextSnapshot !== null && prevSnapshot.baseModel !== nextSnapshot.baseModel;
      if (session.expectedModel === null) {
        session.expectedModel = input.model;
      } else if (snapshotModelChanged && session.activeTurnId === null) {
        session.expectedModel = input.model;
        session.lastSwitchAt = input.at;
      }
      session.snapshotModel = input.model;
      this.recordObservedModel(session, input.model);
    }
    if (input.runtimeModel !== null) {
      session.runtimeModel = input.runtimeModel;
      this.recordObservedModel(session, input.runtimeModel);
    }

    if (input.sessionId && input.sessionId !== session.sessionId) {
      if (session.sessionId) {
        const oldKey = logBindKey(session.provider, session.sessionId);
        if (this.bindToAgent.get(oldKey) === session.agentId) {
          this.bindToAgent.delete(oldKey);
        }
      }
      session.sessionId = input.sessionId;
    }

    if (session.sessionId) {
      const bindKey = logBindKey(session.provider, session.sessionId);
      const existingOwner = this.bindToAgent.get(bindKey);
      if (!existingOwner || existingOwner === session.agentId) {
        this.bindToAgent.set(bindKey, session.agentId);
        const orphan = this.orphanLogs.get(bindKey);
        if (orphan) {
          this.orphanLogs.delete(bindKey);
          for (const rec of orphan.records) {
            this.applyLogRecordToSession(session, rec);
          }
        }
      }
    }

    this.recomputeSessionStatus(session);
    session.updatedAt = Math.max(session.updatedAt, input.at);

    if (isNew || this.summarySignature(session) !== prevSig) {
      return this.buildSummary(session);
    }
    return null;
  }

  recordTurnStart(input: {
    agentId: string;
    workspaceId?: string | null;
    provider?: string;
    title?: string | null;
    turnId: string | null;
    at: number;
  }): SessionFingerprintSummary | null {
    let session = this.sessions.get(input.agentId);
    if (!session) {
      if (!input.provider) return null;
      session = {
        agentId: input.agentId,
        sessionId: null,
        workspaceId: input.workspaceId ?? null,
        provider: normalizedProvider(input.provider),
        title: input.title ?? null,
        expectedModel: null,
        expectedEffort: null,
        snapshotModel: null,
        runtimeModel: null,
        thinkingOptionId: null,
        logModel: null,
        logEffort: null,
        logSource: null,
        logObservedAt: null,
        observedModels: [],
        modelSwitchCount: 0,
        lastSwitchAt: null,
        turnCount: 0,
        activeTurnId: input.turnId,
        recentTurns: [],
        seenLogKeys: new Set(),
        dynamicsSamples: [],
        status: "insufficient",
        reason: "尚未匹配到本机原生日志记录",
        updatedAt: input.at,
      };
      this.sessions.set(input.agentId, session);
    }

    if (session.snapshotModel !== null) {
      session.expectedModel = session.snapshotModel;
    }
    if (session.thinkingOptionId !== null) {
      session.expectedEffort = session.thinkingOptionId;
    }
    session.activeTurnId = input.turnId;
    session.updatedAt = Math.max(session.updatedAt, input.at);
    return null;
  }

  recordTurnFinished(input: {
    agentId: string;
    turnId: string | null;
    at: number;
  }): SessionFingerprintSummary | null {
    const session = this.sessions.get(input.agentId);
    if (!session) return null;

    const prevSig = this.summarySignature(session);
    this.recomputeSessionStatus(session);

    const turnId = input.turnId ?? session.activeTurnId;
    const isDuplicateTurn =
      turnId !== null && session.recentTurns.some((entry) => entry.turnId === turnId);

    if (!isDuplicateTurn) {
      session.turnCount += 1;
      const evidence: FingerprintTurnEvidence = {
        at: input.at,
        turnId,
        expectedModel: session.expectedModel,
        expectedEffort: session.expectedEffort,
        snapshotModel: session.snapshotModel,
        runtimeModel: session.runtimeModel,
        logModel: session.logModel,
        logEffort: session.logEffort,
        logSource: session.logSource,
        status: session.status,
        reason: session.reason,
      };
      session.recentTurns.unshift(evidence);
      if (session.recentTurns.length > MAX_RECENT_TURNS) {
        session.recentTurns.length = MAX_RECENT_TURNS;
      }
    }

    if (session.activeTurnId === turnId) {
      session.activeTurnId = null;
    }
    session.updatedAt = Math.max(session.updatedAt, input.at);

    if (this.summarySignature(session) !== prevSig || !isDuplicateTurn) {
      return this.buildSummary(session);
    }
    return null;
  }

  ingestRawLogCalls(calls: readonly ParsedTokenCall[], now = Date.now()): SessionFingerprintSummary[] {
    const updated = new Map<string, SessionFingerprintSummary>();
    const cutoff = now - BASELINE_WINDOW_MS;

    for (const call of calls) {
      if (!call.sessionId) continue;
      if (call.isSubagent && call.parentSessionId && call.parentSessionId !== call.sessionId) {
        continue;
      }

      const record: RawLogRecord = {
        key: `${call.source}:${call.key}`,
        source: call.source,
        sessionId: call.sessionId,
        model: call.model,
        effort: call.effort ?? null,
        at: call.at,
        start: call.start,
        output: call.output,
        reasoning: call.reasoning,
      };

      if (call.at >= cutoff && call.start !== null && call.at > call.start && call.model) {
        const decodeMs = call.at - call.start;
        if (call.output >= MIN_QUALIFIED_OUTPUT_TOKENS && decodeMs >= MIN_QUALIFIED_DECODE_MS) {
          const tps = (call.output / decodeMs) * 1_000;
          if (Number.isFinite(tps) && tps > 0 && tps <= MAX_PLAUSIBLE_TOK_PER_SEC) {
            const parsed = parseModelDescriptor(call.model);
            if (parsed) {
              const effortTier =
                normalizeEffortTier(call.effort) !== "unknown"
                  ? normalizeEffortTier(call.effort)
                  : parsed.suffixEffort ?? "unknown";
              this.upsertBaselineSample({
                id: `n:${call.source}:${call.key}`,
                at: call.at,
                sessionKey: logBindKey(call.source, call.sessionId),
                provider: normalizedProvider(call.source),
                baseModel: parsed.baseModel,
                effortTier,
                source: "native-log",
                measuredKind: "measured",
                decodeTokPerSec: tps,
                firstTextMs: null,
                outputTokens: call.output,
              });
            }
          }
        }
      }

      const key = logBindKey(call.source, call.sessionId);
      const agentId = this.bindToAgent.get(key);
      if (agentId) {
        const session = this.sessions.get(agentId);
        if (session) {
          const prevSig = this.summarySignature(session);
          const changed = this.applyLogRecordToSession(session, record);
          if (changed) {
            this.recomputeSessionStatus(session);
            session.updatedAt = Math.max(session.updatedAt, now);
            if (this.summarySignature(session) !== prevSig) {
              updated.set(session.agentId, this.buildSummary(session));
            }
          }
          continue;
        }
      }

      this.storeOrphanLogRecord(key, record);
    }

    this.pruneBaseline(now);
    return [...updated.values()];
  }

  ingestLiveStep(input: FingerprintLiveStepInput, now = Date.now()): SessionFingerprintSummary | null {
    const session = this.sessions.get(input.agentId);
    const provider = normalizedProvider(input.provider);
    const model = input.model ?? session?.snapshotModel ?? null;
    const effort = input.effort ?? session?.thinkingOptionId ?? null;
    const parsed = parseModelDescriptor(model);
    const effortTier =
      normalizeEffortTier(effort) !== "unknown"
        ? normalizeEffortTier(effort)
        : parsed?.suffixEffort ?? "unknown";

    const qualified = input.outTokens >= MIN_QUALIFIED_OUTPUT_TOKENS && input.decodeMs >= MIN_QUALIFIED_DECODE_MS;
    const tps = qualified ? (input.outTokens / input.decodeMs) * 1_000 : null;
    const validTps = tps !== null && Number.isFinite(tps) && tps > 0 && tps <= MAX_PLAUSIBLE_TOK_PER_SEC ? tps : null;
    const firstTextMs = Number.isFinite(input.prefillMs) && input.prefillMs >= 0 ? Math.round(input.prefillMs) : null;
    const measuredKind: FingerprintMeasuredKind = input.estimated ? "estimated" : "measured";

    if (validTps !== null && parsed) {
      const sessionKey = session?.sessionId
        ? logBindKey(provider, session.sessionId)
        : `agent:${input.agentId}`;
      this.upsertBaselineSample({
        id: `l:${input.agentId}:${input.at}:${Math.round(input.outTokens)}`,
        at: input.at,
        sessionKey,
        provider,
        baseModel: parsed.baseModel,
        effortTier,
        source: "live-stream",
        measuredKind,
        decodeTokPerSec: validTps,
        firstTextMs,
        outputTokens: Math.round(input.outTokens),
      });
      this.pruneBaseline(now);
    }

    if (!session) return null;

    if (validTps !== null || firstTextMs !== null) {
      session.dynamicsSamples.push({
        id: `live:${input.at}:${Math.round(input.outTokens)}`,
        at: input.at,
        source: "live-stream",
        measuredKind,
        decodeTokPerSec: validTps,
        firstTextMs,
        outputTokens: Math.round(input.outTokens),
        reasoningTokens: null,
      });
      if (session.dynamicsSamples.length > MAX_SESSION_DYNAMICS_SAMPLES) {
        session.dynamicsSamples.shift();
      }
      session.updatedAt = Math.max(session.updatedAt, input.at);
      return this.buildSummary(session);
    }

    return null;
  }

  removeAgent(agentId: string): boolean {
    const session = this.sessions.get(agentId);
    if (!session) return false;
    if (session.sessionId) {
      const key = logBindKey(session.provider, session.sessionId);
      if (this.bindToAgent.get(key) === agentId) {
        this.bindToAgent.delete(key);
      }
    }
    this.sessions.delete(agentId);
    return true;
  }

  listSummaries(): SessionFingerprintSummary[] {
    return [...this.sessions.values()]
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .map((session) => this.buildSummary(session));
  }

  getSummary(agentId: string): SessionFingerprintSummary | null {
    const session = this.sessions.get(agentId);
    return session ? this.buildSummary(session) : null;
  }

  getDetail(agentId: string, now = Date.now()): SessionFingerprintDetail | null {
    const session = this.sessions.get(agentId);
    if (!session) return null;
    return {
      ...this.buildSummary(session),
      recentTurns: session.recentTurns.slice(0, MAX_RECENT_TURNS),
      dynamics: this.buildDynamics(session, now),
    };
  }

  listBaselineBuckets(now = Date.now()): {
    windowDays: number;
    totalSamples: number;
    buckets: FingerprintBaselineBucket[];
  } {
    const cutoff = now - BASELINE_WINDOW_MS;
    const grouped = new Map<string, BaselineSample[]>();
    let totalSamples = 0;

    for (const sample of this.baselineIndex.values()) {
      if (sample.at < cutoff) continue;
      totalSamples += 1;
      const key = bucketKeyOf(sample.provider, sample.baseModel, sample.effortTier, sample.source);
      const list = grouped.get(key);
      if (list) {
        list.push(sample);
      } else {
        grouped.set(key, [sample]);
      }
    }

    const buckets: FingerprintBaselineBucket[] = [];
    for (const [bucketKey, samples] of grouped) {
      const first = samples[0]!;
      const bySession = new Map<string, BaselineSample[]>();
      let latestAt = 0;
      for (const sample of samples) {
        if (sample.at > latestAt) latestAt = sample.at;
        const list = bySession.get(sample.sessionKey);
        if (list) {
          list.push(sample);
        } else {
          bySession.set(sample.sessionKey, [sample]);
        }
      }
      const balanced: BaselineSample[] = [];
      for (const list of bySession.values()) {
        list.sort((a, b) => b.at - a.at);
        balanced.push(...list.slice(0, MAX_SAMPLES_PER_SESSION_IN_QUANTILE));
      }

      const rates = balanced.map((s) => s.decodeTokPerSec).sort((a, b) => a - b);
      const firstTexts = balanced
        .map((s) => s.firstTextMs)
        .filter((v): v is number => v !== null)
        .sort((a, b) => a - b);

      buckets.push({
        bucketKey,
        provider: first.provider,
        baseModel: first.baseModel,
        effortTier: first.effortTier,
        source: first.source,
        sampleCount: balanced.length,
        sessionCount: bySession.size,
        decodeP25: round2(quantile(rates, 0.25)),
        decodeP50: round2(quantile(rates, 0.5)),
        decodeP75: round2(quantile(rates, 0.75)),
        firstTextP50: roundInt(quantile(firstTexts, 0.5)),
        latestAt,
      });
    }

    buckets.sort((a, b) => b.sampleCount - a.sampleCount || b.latestAt - a.latestAt);

    return {
      windowDays: BASELINE_WINDOW_DAYS,
      totalSamples,
      buckets,
    };
  }

  private storeOrphanLogRecord(key: string, record: RawLogRecord): void {
    let entry = this.orphanLogs.get(key);
    if (!entry) {
      if (this.orphanLogs.size >= MAX_ORPHAN_LOG_SESSIONS) {
        let oldestKey: string | null = null;
        let oldestAt = Number.POSITIVE_INFINITY;
        for (const [k, v] of this.orphanLogs) {
          if (v.latestAt < oldestAt) {
            oldestAt = v.latestAt;
            oldestKey = k;
          }
        }
        if (oldestKey) this.orphanLogs.delete(oldestKey);
      }
      entry = { source: record.source, sessionId: record.sessionId, latestAt: record.at, records: [] };
      this.orphanLogs.set(key, entry);
    }

    const existingIdx = entry.records.findIndex((item) => item.key === record.key);
    if (existingIdx >= 0) {
      entry.records[existingIdx] = record;
    } else {
      entry.records.push(record);
      if (entry.records.length > 40) entry.records.shift();
    }
    entry.latestAt = Math.max(entry.latestAt, record.at);
  }

  private applyLogRecordToSession(session: SessionState, record: RawLogRecord): boolean {
    let changed = false;
    if (record.model) {
      const prevModel = session.logModel;
      const prevEffort = session.logEffort;
      if (session.logObservedAt === null || record.at >= session.logObservedAt) {
        session.logModel = record.model;
        session.logEffort = record.effort;
        session.logSource = record.source;
        session.logObservedAt = record.at;
      }
      this.recordObservedModel(session, record.model);
      if (prevModel !== session.logModel || prevEffort !== session.logEffort) {
        changed = true;
      }
    }

    const isNewKey = !session.seenLogKeys.has(record.key);
    if (isNewKey) {
      session.seenLogKeys.add(record.key);
      changed = true;
    }

    if (record.start !== null && record.at > record.start) {
      const decodeMs = record.at - record.start;
      if (record.output >= MIN_QUALIFIED_OUTPUT_TOKENS && decodeMs >= MIN_QUALIFIED_DECODE_MS) {
        const tps = (record.output / decodeMs) * 1_000;
        if (Number.isFinite(tps) && tps > 0 && tps <= MAX_PLAUSIBLE_TOK_PER_SEC) {
          const sample: SessionDynamicsSample = {
            id: record.key,
            at: record.at,
            source: "native-log",
            measuredKind: "measured",
            decodeTokPerSec: tps,
            firstTextMs: null,
            outputTokens: record.output,
            reasoningTokens: record.reasoning > 0 ? record.reasoning : null,
          };
          const idx = session.dynamicsSamples.findIndex((s) => s.id === record.key);
          if (idx >= 0) {
            session.dynamicsSamples[idx] = sample;
          } else {
            session.dynamicsSamples.push(sample);
            if (session.dynamicsSamples.length > MAX_SESSION_DYNAMICS_SAMPLES) {
              session.dynamicsSamples.shift();
            }
          }
          changed = true;
        }
      }
    }

    const latestTurn = session.recentTurns[0];
    if (latestTurn && !latestTurn.logModel && session.logModel && Math.abs(record.at - latestTurn.at) <= 60_000) {
      latestTurn.logModel = session.logModel;
      latestTurn.logEffort = session.logEffort;
      latestTurn.logSource = session.logSource;
      this.recomputeSessionStatus(session);
      latestTurn.status = session.status;
      latestTurn.reason = session.reason;
      changed = true;
    }

    return changed;
  }

  private recordObservedModel(session: SessionState, rawModel: string): void {
    const parsed = parseModelDescriptor(rawModel);
    if (!parsed) return;
    const base = parsed.baseModel;
    const last = session.observedModels[session.observedModels.length - 1];
    if (last === base) return;
    if (session.observedModels.length > 0) {
      session.modelSwitchCount += 1;
    }
    if (!session.observedModels.includes(base)) {
      session.observedModels.push(base);
      if (session.observedModels.length > MAX_OBSERVED_MODELS) {
        session.observedModels.shift();
      }
    } else {
      session.observedModels = [...session.observedModels.filter((m) => m !== base), base];
    }
  }

  private recomputeSessionStatus(session: SessionState): void {
    const logIsStaleAfterSwitch =
      session.lastSwitchAt !== null &&
      session.logObservedAt !== null &&
      session.logObservedAt < session.lastSwitchAt;

    const comparisons = [
      compareDeclaredAndObserved({
        provider: session.provider,
        declaredModel: session.expectedModel,
        declaredEffort: session.expectedEffort,
        observedModel: session.snapshotModel,
        observedEffort: session.thinkingOptionId,
        declaredLabel: "本轮预期",
        observedLabel: "Paseo 快照",
      }),
      compareDeclaredAndObserved({
        provider: session.provider,
        declaredModel: session.snapshotModel,
        declaredEffort: session.thinkingOptionId,
        observedModel: session.runtimeModel,
        declaredLabel: "Paseo 快照",
        observedLabel: "运行时",
      }),
      logIsStaleAfterSwitch
        ? {
            comparable: false,
            match: true,
            mismatchKind: null,
            reason: "已切换模型，等待新回合原生日志确认",
          }
        : compareDeclaredAndObserved({
            provider: session.provider,
            declaredModel: session.snapshotModel ?? session.expectedModel,
            declaredEffort: session.thinkingOptionId ?? session.expectedEffort,
            observedModel: session.logModel,
            observedEffort: session.logEffort,
            declaredLabel: "Paseo 快照",
            observedLabel: "原生日志",
          }),
    ];

    const mismatch = comparisons.find((item) => item.comparable && !item.match);
    if (mismatch) {
      session.status = "mismatch";
      session.reason = mismatch.reason;
      return;
    }

    const logComparison = comparisons[2]!;
    const runtimeComparison = comparisons[1]!;

    if (session.observedModels.length > 1 || session.modelSwitchCount > 0) {
      session.status = "switched";
      session.reason = logIsStaleAfterSwitch
        ? `会话已切换模型（${session.observedModels.join(" → ")}），等待新回合日志确认`
        : `会话中途切换过模型：${session.observedModels.join(" → ")}`;
      return;
    }

    if (logComparison.comparable && logComparison.match) {
      session.status = "consistent";
      session.reason = "预期、Paseo 快照与原生日志模型记录一致";
      return;
    }

    if (runtimeComparison.comparable && runtimeComparison.match) {
      session.status = "insufficient";
      session.reason = "Paseo 与运行时模型一致，尚未匹配到原生日志实录";
      return;
    }

    session.status = "insufficient";
    session.reason = session.logModel
      ? "已有原生日志实录，但缺少 Paseo 模型快照"
      : "尚未匹配到本机原生日志记录";
  }

  private buildDynamics(session: SessionState, now: number): FingerprintDynamics | null {
    const modelRaw = session.logModel ?? session.snapshotModel ?? session.expectedModel;
    const parsed = parseModelDescriptor(modelRaw);
    if (!parsed) return null;

    const latestSample = session.dynamicsSamples[session.dynamicsSamples.length - 1] ?? null;
    const preferredSource: FingerprintMetricSource =
      latestSample?.source ??
      (session.provider === "codex" || session.provider === "pi" || session.provider === "omp"
        ? "native-log"
        : "live-stream");

    const sourceSamples = session.dynamicsSamples.filter((s) => s.source === preferredSource);
    const decodeRates = sourceSamples
      .map((s) => s.decodeTokPerSec)
      .filter((v): v is number => v !== null && Number.isFinite(v) && v > 0)
      .sort((a, b) => a - b);
    const firstTexts = sourceSamples
      .map((s) => s.firstTextMs)
      .filter((v): v is number => v !== null && Number.isFinite(v) && v >= 0)
      .sort((a, b) => a - b);

    const outputTokens = sourceSamples.reduce((sum, s) => sum + s.outputTokens, 0);
    const reasoningSamples = sourceSamples.filter((s) => s.reasoningTokens !== null && s.outputTokens > 0);
    const reasoningShare =
      reasoningSamples.length > 0
        ? Math.min(
            1,
            Math.max(
              0,
              reasoningSamples.reduce((sum, s) => sum + (s.reasoningTokens ?? 0), 0) /
                Math.max(1, reasoningSamples.reduce((sum, s) => sum + s.outputTokens, 0)),
            ),
          )
        : null;

    const effortTier =
      normalizeEffortTier(session.logEffort ?? session.thinkingOptionId ?? session.expectedEffort) !== "unknown"
        ? normalizeEffortTier(session.logEffort ?? session.thinkingOptionId ?? session.expectedEffort)
        : parsed.suffixEffort ?? "unknown";

    const measuredKind: FingerprintMeasuredKind =
      sourceSamples.length > 0 && sourceSamples.every((s) => s.measuredKind === "measured")
        ? "measured"
        : preferredSource === "native-log"
          ? "measured"
          : "estimated";

    const currentSessionKeys = new Set<string>([`agent:${session.agentId}`]);
    if (session.sessionId) {
      currentSessionKeys.add(logBindKey(session.provider, session.sessionId));
    }

    const baseline = this.computeBaseline({
      provider: session.provider,
      baseModel: parsed.baseModel,
      effortTier,
      source: preferredSource,
      excludeSessionKeys: currentSessionKeys,
      now,
    });

    if (sourceSamples.length === 0 && baseline.scope === "none") {
      return null;
    }

    return {
      decodeTokPerSec: round2(quantile(decodeRates, 0.5)),
      firstTextMs: roundInt(quantile(firstTexts, 0.5)),
      reasoningShare: reasoningShare !== null ? Math.round(reasoningShare * 1000) / 1000 : null,
      outputTokens,
      sampleCount: sourceSamples.length,
      measuredKind,
      source: preferredSource,
      effortTier,
      bucketKey: bucketKeyOf(session.provider, parsed.baseModel, effortTier, preferredSource),
      baseline,
    };
  }

  private computeBaseline(input: {
    provider: string;
    baseModel: string;
    effortTier: FingerprintEffortTier;
    source: FingerprintMetricSource;
    excludeSessionKeys: ReadonlySet<string>;
    now: number;
  }): FingerprintBaselineSummary {
    const cutoff = input.now - BASELINE_WINDOW_MS;
    const provider = normalizedProvider(input.provider);

    const exact: BaselineSample[] = [];
    const crossTier: BaselineSample[] = [];

    for (const sample of this.baselineIndex.values()) {
      if (sample.at < cutoff) continue;
      if (input.excludeSessionKeys.has(sample.sessionKey)) continue;
      if (sample.provider !== provider || sample.baseModel !== input.baseModel || sample.source !== input.source) {
        continue;
      }
      crossTier.push(sample);
      if (sample.effortTier === input.effortTier) {
        exact.push(sample);
      }
    }

    const summarize = (
      samples: BaselineSample[],
      scope: "exact" | "cross-tier",
      note: string | null,
    ): FingerprintBaselineSummary => {
      const bySession = new Map<string, BaselineSample[]>();
      for (const sample of samples) {
        const list = bySession.get(sample.sessionKey) ?? [];
        list.push(sample);
        bySession.set(sample.sessionKey, list);
      }
      const balanced: BaselineSample[] = [];
      for (const list of bySession.values()) {
        list.sort((a, b) => b.at - a.at);
        balanced.push(...list.slice(0, MAX_SAMPLES_PER_SESSION_IN_QUANTILE));
      }

      const rates = balanced.map((s) => s.decodeTokPerSec).sort((a, b) => a - b);
      const firstTexts = balanced
        .map((s) => s.firstTextMs)
        .filter((v): v is number => v !== null)
        .sort((a, b) => a - b);

      return {
        scope,
        sampleCount: balanced.length,
        sessionCount: bySession.size,
        windowDays: BASELINE_WINDOW_DAYS,
        decodeP25: round2(quantile(rates, 0.25)),
        decodeP50: round2(quantile(rates, 0.5)),
        decodeP75: round2(quantile(rates, 0.75)),
        firstTextP50: roundInt(quantile(firstTexts, 0.5)),
        note,
      };
    };

    if (exact.length >= MIN_BASELINE_SAMPLES) {
      return summarize(exact, "exact", null);
    }

    if (crossTier.length >= MIN_BASELINE_SAMPLES) {
      const tiers = [...new Set(crossTier.map((s) => formatEffortTierLabel(s.effortTier)))].join("/");
      return summarize(
        crossTier,
        "cross-tier",
        `精确桶样本不足（${exact.length}/${MIN_BASELINE_SAMPLES}），当前为跨推理档参考（含${tiers}档）`,
      );
    }

    return {
      scope: "none",
      sampleCount: exact.length,
      sessionCount: new Set(exact.map((s) => s.sessionKey)).size,
      windowDays: BASELINE_WINDOW_DAYS,
      decodeP25: null,
      decodeP50: null,
      decodeP75: null,
      firstTextP50: null,
      note: `近 ${BASELINE_WINDOW_DAYS} 天可比样本不足（${exact.length}/${MIN_BASELINE_SAMPLES}），继续积累中`,
    };
  }

  private upsertBaselineSample(sample: BaselineSample): void {
    const existing = this.baselineIndex.get(sample.id);
    if (
      existing &&
      existing.decodeTokPerSec === sample.decodeTokPerSec &&
      existing.firstTextMs === sample.firstTextMs &&
      existing.outputTokens === sample.outputTokens
    ) {
      return;
    }
    this.baselineIndex.set(sample.id, sample);
    this.baselineDirty = true;
  }

  private pruneBaseline(now: number): void {
    const cutoff = now - BASELINE_WINDOW_MS;
    for (const [id, sample] of this.baselineIndex) {
      if (sample.at < cutoff) {
        this.baselineIndex.delete(id);
        this.baselineDirty = true;
      }
    }
    if (this.baselineIndex.size <= MAX_BASELINE_SAMPLES) return;
    const sorted = [...this.baselineIndex.values()].sort((a, b) => a.at - b.at);
    const excess = sorted.length - MAX_BASELINE_SAMPLES;
    for (let i = 0; i < excess; i++) {
      this.baselineIndex.delete(sorted[i]!.id);
    }
    this.baselineDirty = true;
  }

  private buildSummary(session: SessionState): SessionFingerprintSummary {
    return {
      agentId: session.agentId,
      sessionId: session.sessionId,
      workspaceId: session.workspaceId,
      provider: session.provider,
      title: session.title,
      status: session.status,
      reason: session.reason,
      expectedModel: session.expectedModel,
      expectedEffort: session.expectedEffort,
      snapshotModel: session.snapshotModel,
      runtimeModel: session.runtimeModel,
      logModel: session.logModel,
      logEffort: session.logEffort,
      logSource: session.logSource,
      logObservedAt: session.logObservedAt,
      observedModels: [...session.observedModels],
      modelSwitchCount: session.modelSwitchCount,
      turnCount: session.turnCount,
      updatedAt: session.updatedAt,
    };
  }

  private summarySignature(session: SessionState): string {
    return JSON.stringify([
      session.workspaceId,
      session.sessionId,
      session.provider,
      session.title,
      session.status,
      session.reason,
      session.expectedModel,
      session.expectedEffort,
      session.snapshotModel,
      session.runtimeModel,
      session.logModel,
      session.logEffort,
      session.logSource,
      session.logObservedAt,
      session.observedModels,
      session.modelSwitchCount,
      session.turnCount,
      session.dynamicsSamples.length,
    ]);
  }
}
