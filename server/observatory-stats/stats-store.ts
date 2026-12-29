import { createHash, randomUUID } from "node:crypto";
import { open, rename, unlink, mkdir, lstat, readFile } from "node:fs/promises";
import { pluginDataDir } from "../data-dir";
import { join } from "node:path";
import { z } from "zod";
import type { PaseoApi, AgentTimelineItem } from "./paseo-types";
import { addStatsMetrics, emptyStatsMetrics, statsMetricsSchema, statsToolSchema, TOOL_KINDS, type StatsMetrics,
  type StatsRange, type StatsResponse, type StatsSnapshot, type StatsTool, type ToolKind } from "../../shared/observatory-stats";
import { StatsDirectory, statsAgentMetadata } from "./stats-directory";
import { loadModelLabels } from "./model-labels";
import { buildStatsSnapshot } from "./stats-snapshot";
import { extractTurnContent } from "./turn-content";
import { STATS_HOUR_MS as HOUR, statsDayText, statsHour, statsLocalDay, statsZone,
  type StatsAgentMetadata, type StatsAgentRecord, type StatsAttribution, type StatsHour, type StatsIdentity, type StatsToolHour } from "./stats-types";
const MAX_HOURS = 92 * 24, MAX_AGENTS = 2_000;
const MAX_ATTRIBUTIONS = 30_000;
const MAX_BACKFILLS = 10, BACKFILL_CONCURRENCY = 4, ATTRIBUTION_SCAN_LIMIT = 512;
const REFRESH_MS = 500, BACKFILL_MS = 1_000, RETRY_MS = 5 * 60_000;
const MAX_HOUR_TOOLS = 60, MAX_TOOL_NAMES = 30_000;
const MAX_TURN_MS = 12 * HOUR, WRITE_DELAY = 20_000, MAX_FILE_BYTES = 64 * 1024 * 1024;
const id = z.string().min(1).max(256), time = z.number().finite().nonnegative();
const iso = z.iso.datetime();
const toolList = (maximum: number) => z.array(statsToolSchema).max(maximum);
const identitySchema = z.object({ provider: z.string().max(1024).optional(), model: z.string().max(1024).optional() });
const recordSchema = identitySchema.extend({
  agentId: id, lastKey: z.string().nullable(), maxTurnMs: time, maxTurnAt: iso.nullable(), updatedAt: time,
  activeIdentity: identitySchema.optional(), maxTurnIdentity: identitySchema.optional(),
  projectKey: z.string().max(1024).optional(), projectName: z.string().max(240).optional(), title: z.string().max(240).optional(),
});
const metadataKeys = ["provider", "model", "projectKey", "projectName", "title"] as const;
const usable = (value?: string | null) => !!value?.trim() && value !== "unknown" && value !== "未知";
const hasIdentity = (metadata: StatsAgentMetadata) => usable(metadata.model) || usable(metadata.provider);

function identityOf(source?: StatsAgentMetadata, fallback?: StatsAgentMetadata): StatsIdentity {
  const provider = usable(source?.provider) ? source?.provider : fallback?.provider;
  const compatible = !provider || !fallback?.provider || provider === fallback.provider;
  const model = usable(source?.model) ? source?.model : compatible ? fallback?.model : undefined;
  return { provider, model: model ?? undefined };
}

function attributionKey(agentId: string, { provider, model }: StatsIdentity) {
  return JSON.stringify([agentId, provider, model]);
}

const savedSchema = z.object({ version: z.literal(1), change: z.number().int().nonnegative(),
  observedSince: iso.nullable(), contentSince: iso,
  hours: z.array(statsMetricsSchema.extend({ hour: iso })).max(MAX_HOURS),
  agentHours: z.array(statsMetricsSchema.partial().extend({ ...identitySchema.shape, agentId: id, hour: iso, lastActiveAt: iso })).max(MAX_ATTRIBUTIONS).default([]),
  toolHours: z.array(z.object({ hour: iso, tools: toolList(MAX_HOUR_TOOLS), kinds: toolList(TOOL_KINDS.length) })).max(MAX_HOURS).default([]),
  records: z.array(recordSchema).max(MAX_AGENTS), running: z.array(z.tuple([id, time])).max(MAX_AGENTS),
  permissions: z.array(z.object({ agentId: id, requests: z.array(z.tuple([z.string().max(64), time])).max(32) })).max(MAX_AGENTS),
});

function oldestHour(map: ReadonlyMap<string, unknown>, except: string): string | undefined {
  let oldest: string | undefined;
  for (const key of map.keys()) if (key !== except && (oldest === undefined || key < oldest)) oldest = key;
  return oldest;
}

const sparse = (bucket: StatsAttribution) => Object.fromEntries(Object.entries(bucket).filter(([, value]) => value !== 0));

function hourKey(stamp: string): string | null {
  const at = Date.parse(stamp);
  return Number.isFinite(at) ? statsHour(at) : null;
}
export type StatsObservation = (
  | { type: "turn_started"; agentId: string; turnId: string | null }
  | { type: "turn_ended"; agentId: string; turnId: string | null; outcome: "completed" | "failed" | "canceled" }
  | { type: "permission_requested" | "permission_resolved"; agentId: string; requestId: string }
) & { metadata?: StatsAgentMetadata };
export interface StatsStoreOptions {
  directory?: string; now?: () => number;
  agents?: StatsDirectory;
}

export class StatsStore {
  readonly ready: Promise<void>;
  private readonly directory: string;
  private readonly file: string;
  private readonly now: () => number;
  private readonly modelLabels: ReturnType<typeof loadModelLabels>;
  private readonly directoryCache: StatsDirectory;
  private readonly hours = new Map<string, StatsHour>();
  private readonly attributions = new Map<string, Map<string, StatsAttribution>>();
  private attributionCursor?: Iterator<StatsAttribution>;
  private attributionCount = 0;
  private readonly toolNames = new Map<string, Map<string, StatsTool>>();
  private readonly toolKinds = new Map<string, Map<ToolKind, StatsTool>>();
  private toolNameCount = 0;
  private readonly records = new Map<string, StatsAgentRecord>();
  private readonly retryAfter = new Map<string, number>();
  private readonly refreshing = new Set<string>();
  private backfillPending: Promise<void> | null = null;
  private readonly running = new Map<string, number>();
  private readonly ended = new Map<string, number>();
  private readonly permissions = new Map<string, Map<string, number>>();
  private observedSince: string | null = null;
  private contentSince: string;

  private change = 0;
  private lastAdvance: number;
  private prunedHour = "";
  private dirty = false;
  private closed = false;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private writes = Promise.resolve();
  private memo = new Map<string, { revision: string; snapshot: StatsSnapshot }>();
  private initialized = false;
  private storageReadable = true;

  constructor(options: StatsStoreOptions = {}) {
    this.directory = options.directory ?? pluginDataDir(); this.file = join(this.directory, "observatory-stats.json");
    this.modelLabels = loadModelLabels(this.directory);
    this.now = options.now ?? Date.now; this.lastAdvance = this.now();
    this.contentSince = new Date(this.lastAdvance).toISOString();
    this.directoryCache = options.agents ?? new StatsDirectory(this.now);
    this.ready = this.restore().finally(() => {
      this.observedSince ??= this.contentSince;
      this.initialized = true;
      this.prune(this.now());
      if (this.dirty) this.scheduleWrite();
    });
  }

  recordContent(agentId: string, at: number, items: readonly AgentTimelineItem[], metadata?: StatsAgentMetadata, turn?: StatsIdentity) {
    if (this.closed || this.now() - at >= (MAX_HOURS - 1) * HOUR) return;
    const record = this.records.get(agentId);
    const identity = turn ? identityOf(turn, metadata) : identityOf(metadata, this.currentIdentity(agentId));
    if (record && metadata && (!record.provider || record.provider === identity.provider)) {
      this.updateMetadata(record, { ...metadata, provider: identity.provider, model: record.model ?? identity.model }, true);
    }
    if (!items.length) return;
    const content = extractTurnContent(items);
    this.add(agentId, at, content.metrics, identity);
    this.addTools(at, content.tools);
    this.changed();
  }

  record(observation: StatsObservation, at = this.now()): StatsIdentity | false | Promise<StatsIdentity | false> {
    if (this.closed) return false;
    if (!this.initialized) {
      return this.ready.then(() => this.record(observation, at));
    }
    try {

      if (!observation.agentId || observation.agentId.length > 256 || !Number.isFinite(at) || at < 0) return false;
      if ("turnId" in observation && !observation.turnId) {
        const started = observation.type === "turn_started";
        if (started === this.running.has(observation.agentId)) return false;
        const state = this.agent(observation.agentId, at);
        state.lastKey = !started && state.lastKey?.startsWith("start:") ? "end:" + state.lastKey.slice(6) : null;
      } else if ("turnId" in observation && observation.turnId) {
        const state = this.agent(observation.agentId, at);
        const key = createHash("sha256").update(observation.turnId).digest("hex");
        if (state.lastKey === "end:" + key) return false;
        if (observation.type === "turn_started") {
          if (state.lastKey === "start:" + key) return false;
          state.lastKey = "start:" + key;
        } else {
          if (state.lastKey?.startsWith("start:") && state.lastKey !== "start:" + key) return false;
          state.lastKey = "end:" + key;
        }
      }

      this.advance(at);
      const agentId = observation.agentId, state = this.agent(agentId, at);
      if (observation.metadata) this.updateMetadata(state, observation.metadata, true);
      const identity = observation.type === "turn_started" ? identityOf(state) : this.currentIdentity(agentId);
      switch (observation.type) {
        case "turn_started":
          state.activeIdentity = identity;
          this.running.set(agentId, at);
          this.add(agentId, at, { turns: 1 });
          this.observePeak(at);
          break;
        case "turn_ended": {
          const start = this.running.get(agentId);
          const delta: Partial<StatsMetrics> = { [observation.outcome]: 1 };
          if (start !== undefined) {
            const ms = Math.max(0, at - start); delta.runMs = ms; delta.runSamples = 1;
            if (ms > state.maxTurnMs || state.maxTurnAt === null) {
              state.maxTurnMs = ms; state.maxTurnAt = new Date(at).toISOString(); state.maxTurnIdentity = identity;
            }
          }
          this.running.delete(agentId);
          delete state.activeIdentity;
          this.ended.delete(agentId); this.ended.set(agentId, at);
          while (this.ended.size > MAX_AGENTS) this.ended.delete(this.ended.keys().next().value!);
          this.add(agentId, at, delta, identity);
          break;
        }
        case "permission_requested": {
          const requests = this.permissions.get(agentId) ?? new Map<string, number>();
          const key = createHash("sha256").update(observation.requestId).digest("hex");
          if (!requests.has(key)) {
            requests.set(key, at);
            while (requests.size > 32) requests.delete(requests.keys().next().value!);
            this.permissions.set(agentId, requests); this.add(agentId, at, { approvals: 1 });
          }
          break;
        }
        case "permission_resolved": {
          const requests = this.permissions.get(agentId), key = createHash("sha256").update(observation.requestId).digest("hex");
          const start = requests?.get(key);
          if (start !== undefined) { this.add(agentId, at, { waitMs: Math.max(0, at - start) }); requests!.delete(key); }
          if (!requests?.size) this.permissions.delete(agentId);
          break;
        }
      }
      this.changed(); this.prune(at);
      return identity;
    } catch { return false; }
  }

  async read(input: { range: StatsRange; utcOffsetMinutes: number; timeZone?: string; revision?: string; forceRefresh?: boolean }, paseo: PaseoApi): Promise<StatsResponse> {
    await this.ready;
    await this.directoryCache.refresh(paseo, input.forceRefresh);
    const now = this.now();
    this.advance(now);
    this.prune(now);
    if (this.directoryCache.loaded) {
      const known = new Map(this.directoryCache.agents.map(agent => [agent.id, agent]));
      for (const record of this.records.values()) {
        const agent = known.get(record.agentId);
        if (agent) this.updateMetadata(record, agent);
      }
      for (const [agentId, start] of this.running) {
        const agent = known.get(agentId);
        if (agent && agent.status !== "running" && !agent.activeTurn && start < this.directoryCache.refreshedAt - 30_000) {
          this.running.delete(agentId); this.changed();
        }
      }
      if (typeof paseo.agents?.ref === "function") {
        this.backfillPending ??= this.backfill(paseo, known).finally(() => { this.backfillPending = null; });
        await this.backfillPending;
      }
    }
    const walkedAt = this.directoryCache.refreshedAt;
    const ended = new Set([...this.ended].filter(([agentId, at]) => at > walkedAt && !this.running.has(agentId)).map(([agentId]) => agentId));
    const zone = statsZone(input.utcOffsetMinutes, input.timeZone, now), today = statsDayText(statsLocalDay(now, zone));
    const revision = createHash("sha256").update(JSON.stringify([this.change, this.directoryCache.digest, this.modelLabels.digest,
      input.range, input.utcOffsetMinutes, zone.name, today, [...this.running.keys()].sort(), [...ended].sort()])).digest("hex").slice(0, 24);
    if (input.revision === revision) return { mode: "unchanged", unchanged: true, revision };
    const key = JSON.stringify([input.range, input.utcOffsetMinutes, zone.name]), cached = this.memo.get(key);
    let snapshot = cached?.revision === revision ? cached.snapshot : undefined;
    if (!snapshot) {
      snapshot = buildStatsSnapshot({ modelLabels: this.modelLabels, now, range: input.range, utcOffsetMinutes: input.utcOffsetMinutes, timeZone: zone.name,
        hours: [...this.hours.values()], attributions: this.attributionList(), toolHours: this.tools(),
        records: [...this.records.values()], running: this.running, directory: this.directoryCache.agents,
        observedSince: this.observedSince, contentSince: this.contentSince, directoryTruncated: this.directoryCache.truncated, ended, walkedAt });
      this.memo.delete(key); this.memo.set(key, { revision, snapshot });
      while (this.memo.size > 12) this.memo.delete(this.memo.keys().next().value!);
    }
    return { ...snapshot, generatedAt: new Date(now).toISOString(), mode: "full", unchanged: false, revision };
  }

  private *attributionEntries() {
    for (const members of this.attributions.values()) yield* members.values();
  }

  private backfillCandidates(known: ReadonlyMap<string, unknown>) {
    const now = this.now();
    const candidates = new Map<string, StatsAttribution | undefined>();
    const eligible = (id: string) => !known.has(id) && !this.refreshing.has(id) && (this.retryAfter.get(id) ?? 0) <= now;
    for (const [id, record] of this.records) {
      if (!hasIdentity(record) && eligible(id)) candidates.set(id, undefined);
      if (candidates.size === MAX_BACKFILLS) return candidates;
    }
    let available = MAX_AGENTS - this.records.size;
    this.attributionCursor ??= this.attributionEntries();
    for (let i = 0; i < ATTRIBUTION_SCAN_LIMIT && available > 0 && candidates.size < MAX_BACKFILLS; i++) {
      const next = this.attributionCursor.next();
      if (next.done) { this.attributionCursor = undefined; break; }
      const entry = next.value, id = entry.agentId;
      if (this.records.has(id) || candidates.has(id) || !eligible(id)) continue;
      if (this.attributions.get(entry.hour)?.get(attributionKey(id, entry)) !== entry) continue;
      candidates.set(id, entry);
      available--;
    }
    return candidates;
  }

  private async backfill(paseo: PaseoApi, known: ReadonlyMap<string, unknown>): Promise<void> {
    if (this.closed || this.refreshing.size >= BACKFILL_CONCURRENCY) return;
    const deadline = performance.now() + BACKFILL_MS;
    const directory = this.directoryCache.agents;
    const nowListed = (id: string) => this.directoryCache.agents !== directory && this.directoryCache.agents.some(agent => agent.id === id);
    const candidates = [...this.backfillCandidates(known)];
    const worker = async () => {
      while (!this.closed && candidates.length && this.refreshing.size < BACKFILL_CONCURRENCY) {
        const remaining = deadline - performance.now();
        if (remaining <= 0) break;
        const [agentId, entry] = candidates.shift()!;
        const record = this.records.get(agentId);
        if (nowListed(agentId) || (record ? hasIdentity(record) : !entry)) continue;
        const metadata = await this.refreshMetadata(paseo, agentId, Math.min(REFRESH_MS, remaining));
        if (this.closed || nowListed(agentId)) continue;
        const current = this.records.get(agentId);
        if (current ? hasIdentity(current) : !entry || this.attributions.get(entry.hour)?.get(attributionKey(agentId, entry)) !== entry) continue;
        this.retryAfter.delete(agentId);
        if (metadata) {
          if (current || this.records.size < MAX_AGENTS) this.updateMetadata(current ?? this.agent(agentId, this.now()), metadata);
        } else {
          this.retryAfter.set(agentId, this.now() + RETRY_MS);
          if (this.retryAfter.size > MAX_AGENTS) this.retryAfter.delete(this.retryAfter.keys().next().value!);
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(candidates.length, BACKFILL_CONCURRENCY) }, worker));
  }

  private async refreshMetadata(paseo: PaseoApi, agentId: string, timeout: number): Promise<StatsAgentMetadata | null> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const request = Promise.resolve(paseo.agents.ref(agentId).refresh());
      this.refreshing.add(agentId);
      const snapshot = await Promise.race([
        request.finally(() => this.refreshing.delete(agentId)),
        new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), timeout); }),
      ]);
      if (!snapshot?.agent || snapshot.agent.id !== agentId) return null;
      const metadata = statsAgentMetadata(snapshot.agent, snapshot.project ?? undefined);
      return hasIdentity(metadata) ? metadata : null;
    } catch {
      return null;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private updateMetadata(record: StatsAgentRecord, metadata: StatsAgentMetadata, keepProject = false): void {
    let updated = false;
    if (usable(metadata.provider) && record.provider && metadata.provider !== record.provider) record.model = undefined;
    const hasProject = keepProject && !!record.projectKey;
    for (const key of metadataKeys) {
      const value = metadata[key];
      if (!value || !usable(value) || record[key] === value) continue;
      if (hasProject && (key === "projectKey" || key === "projectName")) continue;
      record[key] = value;
      updated = true;
    }
    if (updated) this.changed();
  }

  private agent(agentId: string, at: number): StatsAgentRecord {
    const state = this.records.get(agentId) ?? { agentId, lastKey: null, maxTurnMs: 0, maxTurnAt: null, updatedAt: at };
    state.updatedAt = at; this.records.delete(agentId); this.records.set(agentId, state);
    while (this.records.size > MAX_AGENTS) {
      const old = this.records.keys().next().value!;
      this.records.delete(old);
      this.running.delete(old);
      this.permissions.delete(old);
    }
    return state;
  }

  private addHour(at: number, metrics: Partial<StatsMetrics>): void {
    const hour = statsHour(at), bucket = this.hours.get(hour) ?? { hour, ...emptyStatsMetrics() };
    addStatsMetrics(bucket, metrics); this.hours.set(hour, bucket);
  }
  private currentIdentity(agentId: string): StatsIdentity {
    const state = this.records.get(agentId);
    return identityOf(this.running.has(agentId) ? state?.activeIdentity : undefined, state);
  }
  private addAttribution(agentId: string, at: number, metrics: Partial<StatsMetrics>, identity = this.currentIdentity(agentId)): void {
    const hour = statsHour(at), members = this.membersOf(hour);
    const key = attributionKey(agentId, identity);
    let bucket = members.get(key);
    if (!bucket) {
      bucket = { agentId, hour, ...identity, lastActiveAt: new Date(at).toISOString(), ...emptyStatsMetrics() };
      members.set(key, bucket); this.attributionCount++;
    }
    else if (at > Date.parse(bucket.lastActiveAt)) bucket.lastActiveAt = new Date(at).toISOString();
    addStatsMetrics(bucket, metrics);
    this.evictAttributions(hour);
  }
  private membersOf(hour: string): Map<string, StatsAttribution> {
    let members = this.attributions.get(hour);
    if (!members) { members = new Map(); this.attributions.set(hour, members); }
    return members;
  }
  private mergeAttribution(bucket: StatsAttribution): void {
    const key = attributionKey(bucket.agentId, bucket);
    const members = this.membersOf(bucket.hour), current = members.get(key);
    if (!current) { members.set(key, bucket); this.attributionCount++; return; }
    addStatsMetrics(current, bucket);
    if (Date.parse(bucket.lastActiveAt) > Date.parse(current.lastActiveAt)) current.lastActiveAt = bucket.lastActiveAt;
  }
  private evictAttributions(keep: string): void {
    while (this.attributionCount > MAX_ATTRIBUTIONS) {
      const oldest = oldestHour(this.attributions, keep);
      if (oldest !== undefined) { this.attributionCount -= this.attributions.get(oldest)!.size; this.attributions.delete(oldest); continue; }
      const first = this.attributions.get(keep)?.keys().next();
      if (!first || first.done) return;
      this.attributions.get(keep)!.delete(first.value); this.attributionCount--;
    }
  }
  private attributionList(): StatsAttribution[] { return [...this.attributions.values()].flatMap(members => [...members.values()]); }
  private add(agentId: string, at: number, metrics: Partial<StatsMetrics>, identity?: StatsIdentity): void {
    this.addHour(at, metrics);
    this.addAttribution(agentId, at, metrics, identity);
  }

  private observePeak(at: number): void {
    const peakParallel = this.running.size;
    if (!peakParallel) return;
    this.addHour(at, { peakParallel });
    for (const agentId of this.running.keys()) this.addAttribution(agentId, at, { peakParallel });
  }

  private advance(at: number): void {
    if (at < this.lastAdvance) return;
    let cursor = this.lastAdvance;
    while (cursor < at && this.running.size) {
      for (const [agentId, started] of this.running) if (started + MAX_TURN_MS <= cursor) { this.running.delete(agentId); this.changed(); }
      if (!this.running.size) break;
      const end = Math.min(at, Math.floor(cursor / HOUR) * HOUR + HOUR, ...[...this.running.values()].map(start => start + MAX_TURN_MS));
      const busyMs = end - cursor, peakParallel = this.running.size;
      this.addHour(cursor, { busyMs, peakParallel });
      for (const agentId of this.running.keys()) this.addAttribution(agentId, cursor, { busyMs: busyMs / peakParallel, peakParallel });
      cursor = end; this.changed();
    }
    for (const [agentId, started] of this.running) if (started + MAX_TURN_MS <= at) { this.running.delete(agentId); this.changed(); }
    this.lastAdvance = at;
    this.observePeak(at);
  }

  private addTools(at: number, tools: readonly StatsTool[]): void {
    if (!tools.length) return;
    const hour = statsHour(at);
    this.mergeTools(hour, tools, tools); this.evictToolNames(hour);
  }
  private mergeTools(hour: string, tools: readonly StatsTool[], kinds: readonly StatsTool[]): void {
    const names = this.toolNames.get(hour) ?? new Map<string, StatsTool>(), totals = this.toolKinds.get(hour) ?? new Map<ToolKind, StatsTool>();
    for (const tool of kinds) {
      const total = totals.get(tool.kind) ?? { name: tool.kind, kind: tool.kind, calls: 0, failures: 0 };
      total.calls += tool.calls; total.failures += tool.failures; totals.set(tool.kind, total);
    }
    for (const tool of tools) {
      const key = JSON.stringify([tool.name, tool.kind]), current = names.get(key);
      if (current) { current.calls += tool.calls; current.failures += tool.failures; }
      else if (names.size < MAX_HOUR_TOOLS) { names.set(key, { ...tool }); this.toolNameCount++; }
    }
    if (names.size) this.toolNames.set(hour, names);
    this.toolKinds.set(hour, totals);
  }
  private evictToolNames(keep: string): void {
    while (this.toolNameCount > MAX_TOOL_NAMES) {
      const oldest = oldestHour(this.toolNames, keep);
      if (oldest === undefined) return;
      this.toolNameCount -= this.toolNames.get(oldest)!.size; this.toolNames.delete(oldest);
    }
  }
  private tools(): StatsToolHour[] {
    return [...this.toolKinds].map(([hour, kinds]) => ({ hour, tools: [...(this.toolNames.get(hour)?.values() ?? [])], kinds: [...kinds.values()] }));
  }

  private prune(at: number): void {
    const hour = statsHour(at);
    if (hour === this.prunedHour) return;
    this.prunedHour = hour;
    const minimum = Date.parse(hour) - (MAX_HOURS - 1) * HOUR, expired = (key: string) => Date.parse(key) < minimum;
    for (const [id, state] of this.records) if (state.updatedAt < minimum) { this.records.delete(id); this.permissions.delete(id); this.changed(); }
    for (const key of this.hours.keys()) if (expired(key)) { this.hours.delete(key); this.changed(); }
    for (const [key, members] of this.attributions) if (expired(key)) { this.attributions.delete(key); this.attributionCount -= members.size; this.changed(); }
    for (const key of this.toolKinds.keys()) if (expired(key)) { this.toolKinds.delete(key); this.changed(); }
    for (const [key, names] of this.toolNames) if (expired(key)) { this.toolNames.delete(key); this.toolNameCount -= names.size; this.changed(); }
  }
  private changed(): void { this.change++; this.dirty = true; if (this.initialized) this.scheduleWrite(); }
  private scheduleWrite(): void {
    if (this.closed || this.timer || !this.storageReadable) return;
    this.timer = setTimeout(() => { this.timer = null; void this.flush(); }, WRITE_DELAY);
    (this.timer as unknown as { unref?: () => void }).unref?.();
  }

  private async restore(): Promise<void> {
    let content: string;
    try {
      const details = await lstat(this.file);
      if (!details.isFile() || details.size > MAX_FILE_BYTES) { this.storageReadable = false; return; }
      content = await readFile(this.file, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      this.storageReadable = false;
      console.warn("统计历史暂时无法读取；继续内存采集并保留原文件。");
      return;
    }
    try {
      const saved = savedSchema.parse(JSON.parse(content));
      this.observedSince = saved.observedSince; this.contentSince = saved.contentSince;
      this.change = saved.change;
      for (const bucket of saved.hours) this.hours.set(bucket.hour, bucket);
      for (const { hour, ...entry } of saved.agentHours) {
        const key = hourKey(hour);
        if (key) this.mergeAttribution({ ...emptyStatsMetrics(), ...entry, hour: key });
      }
      for (const entry of saved.toolHours) { const key = hourKey(entry.hour); if (key) this.mergeTools(key, entry.tools, entry.kinds); }
      this.evictAttributions(""); this.evictToolNames("");
      for (const record of saved.records.sort((a, b) => a.updatedAt - b.updatedAt)) this.records.set(record.agentId, record);
      for (const [agentId, start] of saved.running) if (start + MAX_TURN_MS > this.lastAdvance) this.running.set(agentId, start);
      for (const entry of saved.permissions) this.permissions.set(entry.agentId, new Map(entry.requests));
    } catch { this.storageReadable = false; console.warn("统计账本格式无效，保留原文件并仅在内存中采集。"); }
  }

  flush(durable = false): Promise<void> {
    if (this.timer) { clearTimeout(this.timer); this.timer = null; }
    this.writes = this.writes.then(async () => {
      await this.ready;
      if (!this.storageReadable) return;
      if (!this.dirty) {
        if (durable) { const handle = await open(this.file, "r").catch(() => null); if (handle) { try { await handle.sync(); } finally { await handle.close(); } } }
        return;
      }
      const change = this.change;
      const payload = JSON.stringify({ version: 1, change,  observedSince: this.observedSince, contentSince: this.contentSince,
        hours: [...this.hours.values()], agentHours: this.attributionList().map(sparse), toolHours: this.tools(),
        records: [...this.records.values()], running: [...this.running], permissions: [...this.permissions].map(([agentId, requests]) => ({ agentId, requests: [...requests] })) });
      if (Buffer.byteLength(payload) > MAX_FILE_BYTES) {
        console.warn("统计账本超出容量，保留上次可读文件。");
        return;
      }
      const temporary = `${this.file}.${process.pid}.${randomUUID()}.tmp`;
      try {
        await mkdir(this.directory, { recursive: true, mode: 0o700 });
        if (!(await lstat(this.directory)).isDirectory()) throw new Error("Invalid statistics directory");
        const handle = await open(temporary, "wx", 0o600);
        try { await handle.writeFile(payload, "utf8"); if (durable) await handle.sync(); } finally { await handle.close(); }
        await rename(temporary, this.file);
        this.dirty = this.change !== change;
      } finally { await unlink(temporary).catch(() => {}); }
    }).catch(() => { this.dirty = true; }).finally(() => { if (this.dirty) this.scheduleWrite(); });
    return this.writes;
  }
  async close(): Promise<void> {
    if (this.closed) { await this.writes; return; }
    await this.ready; this.closed = true; this.advance(this.now()); this.prune(this.now()); await this.flush(true);
  }
}
