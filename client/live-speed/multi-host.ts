import type { PluginClientContext, PluginHostSummary } from "@getpaseo/plugin/client";
import {
  LIVE_SPEED_BUCKET_MS,
  LIVE_HOST_STALE_MS,
  LIVE_RATE_WINDOW_MS,
  LIVE_RATE_SECONDARY_MS,
  liveRateFor,
  resolveHeadlineRate,
  resolveAgentDisplayRate,
  type LiveSpeedAgent,
  type LiveSpeedBucket,
  type LiveSpeedProviderSummary,
  type LiveSpeedSnapshot,
  type LiveSpeedSummary,
} from "../../shared/live-speed";
import {
  TOOL_KINDS,
  addStatsMetrics,
  emptyStatsMetrics,
  statsRangeDays,
  type StatsBreakdownRow,
  type StatsDay,
  type StatsMetrics,
  type StatsSnapshot,
  type StatsTool,
} from "../../shared/observatory-stats";
import type { QuotaAccount, QuotaSnapshot } from "../../shared/quota";
import {
  TOKEN_OTHER,
  TOKEN_SOURCES,
  addTokenCounts,
  emptyTokenCounts,
  tokenTotal,
  type TokenDay,
  type TokenRootCoverage,
  type TokenRow,
  type TokenSession,
  type TokenStatsSnapshot,
} from "../../shared/token-stats";
import type { LiveSpeedHostEntry, LiveSpeedSummaryStatus } from "./host-registry";

export type HostScopeId = "all" | string;

export type HostScopeTarget = {
  readonly hostId: string;
  readonly label: string;
  readonly rpc: PluginClientContext["rpc"];
  readonly subscribe: PluginClientContext["subscribe"];
};

export type HostFailure = {
  readonly hostId: string;
  readonly hostLabel: string;
  readonly error: string;
};

export function buildHostLabels(
  hosts: readonly PluginHostSummary[],
  registry: ReadonlyMap<string, LiveSpeedHostEntry>,
  currentHost?: { id: string; label?: string },
): Record<string, string> {
  const rawNames = new Map<string, string>();
  for (const host of hosts) {
    const trimmed = host.label?.trim();
    rawNames.set(host.serverId, trimmed || registry.get(host.serverId)?.label?.trim() || host.serverId);
  }
  for (const [hostId, entry] of registry) {
    if (!rawNames.has(hostId)) {
      rawNames.set(hostId, entry.label?.trim() || hostId);
    }
  }
  if (currentHost && !rawNames.has(currentHost.id)) {
    rawNames.set(currentHost.id, currentHost.label?.trim() || currentHost.id);
  }

  const labelCounts = new Map<string, number>();
  for (const name of rawNames.values()) {
    labelCounts.set(name, (labelCounts.get(name) ?? 0) + 1);
  }

  const labels: Record<string, string> = {};
  for (const [hostId, name] of rawNames) {
    labels[hostId] = (labelCounts.get(name) ?? 0) > 1 ? `${name} (${hostId})` : name;
  }
  return labels;
}

export function resolveOpenAgentTarget(
  agentId: string,
  itemHostId: string | undefined,
  selectedHostId: HostScopeId,
  currentHostId: string,
): { agentId: string; serverId: string } {
  const normalizedItemHost = itemHostId?.trim();
  const serverId = normalizedItemHost
    || (selectedHostId !== "all" ? selectedHostId : currentHostId);
  return { agentId, serverId };
}

export function resolveTargetHosts(input: {
  selectedHostId: HostScopeId;
  hosts: readonly PluginHostSummary[];
  registry: ReadonlyMap<string, LiveSpeedHostEntry>;
  hostLabels: Readonly<Record<string, string>>;
  currentHost: {
    id: string;
    label?: string;
    rpc: PluginClientContext["rpc"];
    subscribe: PluginClientContext["subscribe"];
  };
}): {
  targets: HostScopeTarget[];
  offlineSelected: boolean;
  offlineHosts: PluginHostSummary[];
} {
  const { selectedHostId, hosts, registry, hostLabels, currentHost } = input;
  const labelFor = (hostId: string) =>
    hostLabels[hostId] || registry.get(hostId)?.label || (hostId === currentHost.id ? currentHost.label : undefined) || hostId;

  const toTarget = (hostId: string): HostScopeTarget | null => {
    const entry = registry.get(hostId);
    if (entry) {
      return { hostId, label: labelFor(hostId), rpc: entry.rpc, subscribe: entry.subscribe };
    }
    if (hostId === currentHost.id) {
      return { hostId, label: labelFor(hostId), rpc: currentHost.rpc, subscribe: currentHost.subscribe };
    }
    return null;
  };

  const offlineHosts = hosts.filter((h) => h.status !== "online");

  if (selectedHostId !== "all") {
    const hostInfo = hosts.find((h) => h.serverId === selectedHostId);
    if (hostInfo && hostInfo.status !== "online") {
      return { targets: [], offlineSelected: true, offlineHosts };
    }
    const target = toTarget(selectedHostId);
    return {
      targets: target ? [target] : [],
      offlineSelected: !target,
      offlineHosts,
    };
  }

  const targets: HostScopeTarget[] = [];
  const seen = new Set<string>();
  if (hosts.length > 0) {
    for (const host of hosts) {
      if (host.status !== "online") continue;
      const target = toTarget(host.serverId);
      if (target && !seen.has(target.hostId)) {
        seen.add(target.hostId);
        targets.push(target);
      }
    }
  } else {
    for (const entry of registry.values()) {
      seen.add(entry.hostId);
      targets.push({ hostId: entry.hostId, label: labelFor(entry.hostId), rpc: entry.rpc, subscribe: entry.subscribe });
    }
    if (!seen.has(currentHost.id)) {
      targets.push({
        hostId: currentHost.id,
        label: labelFor(currentHost.id),
        rpc: currentHost.rpc,
        subscribe: currentHost.subscribe,
      });
    }
  }

  return { targets, offlineSelected: false, offlineHosts };
}

export type SidebarHostSummaryItem = {
  hostId: string;
  label: string;
  shortTag: string;
  liveRate: number;
  runningCount: number;
  waiting: boolean;
};

export type AggregatedSidebarSummary = {
  liveRate: number;
  runningCount: number;
  waiting: boolean;
  hasLiveSource: boolean;
  allErrored: boolean;
  hostItems: SidebarHostSummaryItem[];
};

function firstChars(text: string, count: number): string {
  const chars = Array.from(text.trim());
  if (chars.length === 0) return "?";
  const slice = chars.slice(0, count).join("");
  return /^[a-zA-Z]/.test(slice) ? slice[0]!.toUpperCase() + slice.slice(1) : slice;
}

export function buildHostShortTags(
  hosts: readonly PluginHostSummary[],
  registry: ReadonlyMap<string, LiveSpeedHostEntry>,
): Record<string, string> {
  const labels = buildHostLabels(hosts, registry);
  const entries = hosts.map((host) => {
    const raw = host.label?.trim() || registry.get(host.serverId)?.label?.trim() || host.serverId;
    const words = raw.split(/[\s._-]+/).filter(Boolean);
    return { hostId: host.serverId, raw, display: labels[host.serverId] || raw, words };
  });

  let sharedPrefixWords = 0;
  if (entries.length > 1) {
    const minLen = Math.min(...entries.map((item) => item.words.length));
    while (sharedPrefixWords + 1 < minLen) {
      const candidate = entries[0]!.words[sharedPrefixWords]!.toLowerCase();
      if (entries.every((item) => item.words[sharedPrefixWords]!.toLowerCase() === candidate)) {
        sharedPrefixWords++;
      } else {
        break;
      }
    }
  }

  const baseTokens = entries.map((item) => ({
    hostId: item.hostId,
    token: item.words[sharedPrefixWords] ?? item.raw,
  }));

  const initialTags = new Map<string, string>();
  const initialCounts = new Map<string, number>();
  for (const item of baseTokens) {
    const tag = firstChars(item.token, 1);
    initialTags.set(item.hostId, tag);
    initialCounts.set(tag, (initialCounts.get(tag) ?? 0) + 1);
  }

  const expandedTags = new Map<string, string>();
  const expandedCounts = new Map<string, number>();
  for (const item of baseTokens) {
    const initial = initialTags.get(item.hostId)!;
    const tag = (initialCounts.get(initial) ?? 0) > 1 ? firstChars(item.token, 2) : initial;
    expandedTags.set(item.hostId, tag);
    expandedCounts.set(tag, (expandedCounts.get(tag) ?? 0) + 1);
  }

  const seenCollisionIndex = new Map<string, number>();
  const result: Record<string, string> = {};
  for (const item of baseTokens) {
    const candidate = expandedTags.get(item.hostId)!;
    if ((expandedCounts.get(candidate) ?? 0) > 1) {
      const index = (seenCollisionIndex.get(candidate) ?? 0) + 1;
      seenCollisionIndex.set(candidate, index);
      result[item.hostId] = `${firstChars(item.token, 1)}${index}`;
    } else {
      result[item.hostId] = candidate;
    }
  }
  return result;
}

function isStale(receivedAt: number | undefined, now: number): boolean {
  return receivedAt !== undefined && now - receivedAt > LIVE_HOST_STALE_MS;
}

export function aggregateSidebarSummary(input: {
  hosts: readonly PluginHostSummary[];
  registry: ReadonlyMap<string, LiveSpeedHostEntry>;
  currentHostId: string;
  fallbackSummary?: LiveSpeedSummary | null;
  fallbackStatus?: LiveSpeedSummaryStatus;
  fallbackReceivedAt?: number;
  now?: number;
}): AggregatedSidebarSummary {
  const { registry, currentHostId, fallbackStatus = "connecting", now = Date.now() } = input;
  const hosts = [...new Map(input.hosts.map(host => [host.serverId, host])).values()];
  const fallbackSummary = fallbackStatus === "closed" || isStale(input.fallbackReceivedAt, now)
    ? null : input.fallbackSummary;

  if (hosts.length <= 1) {
    const entry = registry.get(currentHostId);
    const singleHost = hosts[0];
    const singleLabel = singleHost?.label?.trim() || entry?.label?.trim() || currentHostId;
    const singleTag = firstChars(singleLabel, 1);
    const online = !singleHost || singleHost.status === "online";
    if (online && entry && entry.summaryStatus === "live" && entry.summary && !isStale(entry.summaryReceivedAt, now)) {
      const liveRate = Number(entry.summary.liveRate.toFixed(1));
      return {
        liveRate,
        runningCount: entry.summary.runningCount,
        waiting: entry.summary.waiting,
        hasLiveSource: true,
        allErrored: false,
        hostItems: [{
          hostId: currentHostId,
          label: singleLabel,
          shortTag: singleTag,
          liveRate,
          runningCount: entry.summary.runningCount,
          waiting: entry.summary.waiting,
        }],
      };
    }
    if (online && !entry && fallbackSummary && fallbackStatus !== "error") {
      const liveRate = Number(fallbackSummary.liveRate.toFixed(1));
      return {
        liveRate,
        runningCount: fallbackSummary.runningCount,
        waiting: fallbackSummary.waiting,
        hasLiveSource: fallbackStatus === "live" || fallbackSummary.liveRate > 0 || fallbackSummary.runningCount > 0,
        allErrored: false,
        hostItems: [{
          hostId: currentHostId,
          label: singleLabel,
          shortTag: singleTag,
          liveRate,
          runningCount: fallbackSummary.runningCount,
          waiting: fallbackSummary.waiting,
        }],
      };
    }
    const isErr = entry ? entry.summaryStatus === "error" : fallbackStatus === "error";
    return {
      liveRate: 0,
      runningCount: 0,
      waiting: false,
      hasLiveSource: false,
      allErrored: isErr,
      hostItems: [],
    };
  }

  let liveRate = 0;
  let runningCount = 0;
  let waiting = false;
  let hasLiveSource = false;
  let errorCount = 0;
  let onlineCount = 0;
  const hostItems: SidebarHostSummaryItem[] = [];
  const onlineHosts = hosts.filter((host) => host.status === "online");
  const labels = buildHostLabels(onlineHosts, registry);
  const shortTags = buildHostShortTags(onlineHosts, registry);

  for (const host of onlineHosts) {
    onlineCount++;
    const label = labels[host.serverId] || host.label?.trim() || host.serverId;
    const shortTag = shortTags[host.serverId] || firstChars(label, 1);
    const entry = registry.get(host.serverId);
    if (entry) {
      if (entry.summaryStatus === "live" && entry.summary && !isStale(entry.summaryReceivedAt, now)) {
        const hostRate = Number(entry.summary.liveRate.toFixed(1));
        liveRate += entry.summary.liveRate;
        runningCount += entry.summary.runningCount;
        waiting = waiting || entry.summary.waiting;
        hasLiveSource = true;
        hostItems.push({
          hostId: host.serverId,
          label,
          shortTag,
          liveRate: hostRate,
          runningCount: entry.summary.runningCount,
          waiting: entry.summary.waiting,
        });
      } else if (entry.summaryStatus === "error") {
        errorCount++;
      }
      continue;
    }
    if (host.serverId === currentHostId) {
      if (fallbackStatus === "error") {
        errorCount++;
      } else if (fallbackSummary && (fallbackStatus === "live" || fallbackSummary.liveRate > 0 || fallbackSummary.runningCount > 0)) {
        const hostRate = Number(fallbackSummary.liveRate.toFixed(1));
        liveRate += fallbackSummary.liveRate;
        runningCount += fallbackSummary.runningCount;
        waiting = waiting || fallbackSummary.waiting;
        hasLiveSource = true;
        hostItems.push({
          hostId: host.serverId,
          label,
          shortTag,
          liveRate: hostRate,
          runningCount: fallbackSummary.runningCount,
          waiting: fallbackSummary.waiting,
        });
      }
    }
  }

  return {
    liveRate: Number(liveRate.toFixed(1)),
    runningCount,
    waiting,
    hasLiveSource,
    allErrored: !hasLiveSource && onlineCount > 0 && errorCount === onlineCount,
    hostItems,
  };
}

export type HostObservatoryStats = {
  readonly hostId: string;
  readonly hostLabel?: string;
  readonly snapshot: StatsSnapshot;
};

export type MergedStatsScope = StatsSnapshot["scopes"][number] & {
  hostId?: string;
  hostLabel?: string;
};

export type MergedStatsRecords = Omit<
  StatsSnapshot["records"],
  "longestTurn" | "busiestSession" | "peakParallel"
> & {
  longestTurn: (NonNullable<StatsSnapshot["records"]["longestTurn"]> & { hostId?: string; hostLabel?: string }) | null;
  busiestSession: (NonNullable<StatsSnapshot["records"]["busiestSession"]> & { hostId?: string; hostLabel?: string }) | null;
  peakParallel: (NonNullable<StatsSnapshot["records"]["peakParallel"]> & { hostId?: string; hostLabel?: string }) | null;
};

export type MergedStatsSnapshot = Omit<StatsSnapshot, "scopes" | "records"> & {
  scopes: MergedStatsScope[];
  records: MergedStatsRecords;
};

const DAY_MS = 86_400_000;
const STATS_METRIC_KEYS = Object.keys(emptyStatsMetrics()) as (keyof StatsMetrics)[];

function addMetricsOnly(target: StatsMetrics, delta: Partial<StatsMetrics>): void {
  for (const key of STATS_METRIC_KEYS) {
    const value = delta[key];
    if (typeof value !== "number" || !Number.isFinite(value)) continue;
    target[key] = key === "peakParallel" ? Math.max(target[key], value) : target[key] + value;
  }
}

function parseDayUtc(day: string): number {
  return Date.parse(`${day}T00:00:00.000Z`);
}

function formatDayUtc(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

function earliestIso(values: readonly (string | null)[]): string | null {
  let best: string | null = null;
  let bestAt = Infinity;
  for (const value of values) {
    if (!value) continue;
    const at = Date.parse(value);
    if (Number.isFinite(at) && at < bestAt) {
      bestAt = at;
      best = value;
    }
  }
  return best;
}

function latestIso(values: readonly (string | null)[]): string | null {
  let best: string | null = null;
  let bestAt = -Infinity;
  for (const value of values) {
    if (!value) continue;
    const at = Date.parse(value);
    if (Number.isFinite(at) && at > bestAt) {
      bestAt = at;
      best = value;
    }
  }
  return best;
}

function mergeBreakdownRows(
  rowsList: readonly (readonly StatsBreakdownRow[])[],
  limit: number,
  maxActiveDays: number,
  isProjects: boolean,
): StatsBreakdownRow[] {
  const byKey = new Map<string, StatsBreakdownRow>();
  for (const rows of rowsList) {
    for (const row of rows) {
      const existing = byKey.get(row.key);
      if (!existing) {
        byKey.set(row.key, { ...row });
        continue;
      }
      addMetricsOnly(existing, row);
      existing.running += row.running;
      existing.open += row.open;
      existing.activeDays = Math.min(maxActiveDays, Math.max(existing.activeDays, row.activeDays));
      existing.lastActiveAt = latestIso([existing.lastActiveAt, row.lastActiveAt]);
      if (row.contextUsed !== null) {
        existing.contextUsed = (existing.contextUsed ?? 0) + row.contextUsed;
      }
      if (row.contextMax !== null) {
        existing.contextMax = (existing.contextMax ?? 0) + row.contextMax;
      }
      if (!existing.label && row.label) existing.label = row.label;
      if (!existing.vendor && row.vendor) existing.vendor = row.vendor;
    }
  }

  const other = byKey.get("__other__");
  byKey.delete("__other__");

  const sorted = [...byKey.values()].sort(
    (a, b) => b.turns - a.turns || b.sessions - a.sessions || a.label.localeCompare(b.label) || a.key.localeCompare(b.key),
  );

  if (sorted.length + (other ? 1 : 0) <= limit) {
    return other ? [...sorted, other] : sorted;
  }

  const visible = sorted.slice(0, limit - 1);
  const overflow: StatsBreakdownRow = other
    ? { ...other }
    : {
        ...emptyStatsMetrics(),
        key: "__other__",
        label: "其他",
        vendor: isProjects ? null : "other",
        activeDays: 0,
        lastActiveAt: null,
        running: 0,
        open: 0,
        contextUsed: null,
        contextMax: null,
      };

  for (const row of sorted.slice(limit - 1)) {
    addMetricsOnly(overflow, row);
    overflow.running += row.running;
    overflow.open += row.open;
    overflow.activeDays = Math.min(maxActiveDays, Math.max(overflow.activeDays, row.activeDays));
    overflow.lastActiveAt = latestIso([overflow.lastActiveAt, row.lastActiveAt]);
    if (row.contextUsed !== null) {
      overflow.contextUsed = (overflow.contextUsed ?? 0) + row.contextUsed;
    }
    if (row.contextMax !== null) {
      overflow.contextMax = (overflow.contextMax ?? 0) + row.contextMax;
    }
  }
  visible.push(overflow);
  return visible;
}

export function mergeObservatoryStats(
  inputs: readonly HostObservatoryStats[],
): MergedStatsSnapshot | null {
  if (inputs.length === 0) return null;

  const first = inputs[0]!.snapshot;
  const maxRangeDays = statsRangeDays[first.range];

  const totals = emptyStatsMetrics();
  const previous = emptyStatsMetrics();
  const allTime = emptyStatsMetrics();
  const dailyByDay = new Map<string, StatsMetrics>();
  const calendarByDay = new Map<string, { sessions: number; turns: number }>();
  const punchcardSessions = Array<number>(168).fill(0);
  const punchcardTurns = Array<number>(168).fill(0);

  let from = first.from;
  let to = first.to;
  let calendarEndMs = -Infinity;
  let calendarStartMs = Infinity;

  const live = { open: 0, running: 0, approvals: 0, unread: 0, idle: 0 };
  const subagents = { parents: 0, children: 0, maxFanout: 0, maxDepth: 0 };

  let longestTurn: MergedStatsRecords["longestTurn"] = null;
  let busiestSession: MergedStatsRecords["busiestSession"] = null;
  let peakParallel: MergedStatsRecords["peakParallel"] = null;
  let fallbackBusiestDay: StatsSnapshot["records"]["busiestDay"] = null;

  const scopesByKind: Record<MergedStatsScope["scope"], MergedStatsScope[][]> = {
    running: [],
    approval: [],
    unread: [],
    idle: [],
  };

  const toolsByName = new Map<string, { row: StatsTool; kinds: Map<StatsTool["kind"], number> }>();
  const toolKindsByKind = new Map(
    TOOL_KINDS.map((kind) => [kind, { name: kind, kind, calls: 0, failures: 0 } satisfies StatsTool]),
  );

  for (const { hostId, hostLabel, snapshot } of inputs) {
    if (snapshot.from < from) from = snapshot.from;
    if (snapshot.to > to) to = snapshot.to;

    addStatsMetrics(totals, snapshot.totals);
    addStatsMetrics(previous, snapshot.previous);
    addStatsMetrics(allTime, snapshot.allTime);

    for (const day of snapshot.daily) {
      let bucket = dailyByDay.get(day.day);
      if (!bucket) {
        bucket = emptyStatsMetrics();
        dailyByDay.set(day.day, bucket);
      }
      addStatsMetrics(bucket, day);
    }

    const calStart = parseDayUtc(snapshot.calendar.start);
    const calLen = Math.max(snapshot.calendar.sessions.length, snapshot.calendar.turns.length);
    if (Number.isFinite(calStart) && calLen > 0) {
      if (calStart < calendarStartMs) calendarStartMs = calStart;
      const end = calStart + (calLen - 1) * DAY_MS;
      if (end > calendarEndMs) calendarEndMs = end;
      for (let i = 0; i < calLen; i++) {
        const dayStr = formatDayUtc(calStart + i * DAY_MS);
        const existing = calendarByDay.get(dayStr) ?? { sessions: 0, turns: 0 };
        existing.sessions += snapshot.calendar.sessions[i] ?? 0;
        existing.turns += snapshot.calendar.turns[i] ?? 0;
        calendarByDay.set(dayStr, existing);
      }
    }

    for (let i = 0; i < 168; i++) {
      punchcardSessions[i] += snapshot.punchcard.sessions[i] ?? 0;
      punchcardTurns[i] += snapshot.punchcard.turns[i] ?? 0;
    }

    live.open += snapshot.live.open;
    live.running += snapshot.live.running;
    live.approvals += snapshot.live.approvals;
    live.unread += snapshot.live.unread;
    live.idle += snapshot.live.idle;

    subagents.parents += snapshot.subagents.parents;
    subagents.children += snapshot.subagents.children;
    subagents.maxFanout = Math.max(subagents.maxFanout, snapshot.subagents.maxFanout);
    subagents.maxDepth = Math.max(subagents.maxDepth, snapshot.subagents.maxDepth);

    const rec = snapshot.records;
    if (rec.longestTurn) {
      if (
        !longestTurn ||
        rec.longestTurn.ms > longestTurn.ms ||
        (rec.longestTurn.ms === longestTurn.ms && rec.longestTurn.at < longestTurn.at)
      ) {
        longestTurn = { ...rec.longestTurn, hostId, hostLabel };
      }
    }
    if (rec.busiestSession) {
      if (
        !busiestSession ||
        rec.busiestSession.turns > busiestSession.turns ||
        (rec.busiestSession.turns === busiestSession.turns && rec.busiestSession.agentId < busiestSession.agentId)
      ) {
        busiestSession = { ...rec.busiestSession, hostId, hostLabel };
      }
    }
    if (rec.peakParallel) {
      if (
        !peakParallel ||
        rec.peakParallel.count > peakParallel.count ||
        (rec.peakParallel.count === peakParallel.count && rec.peakParallel.at < peakParallel.at)
      ) {
        peakParallel = { ...rec.peakParallel, hostId, hostLabel };
      }
    }
    if (rec.busiestDay) {
      if (
        !fallbackBusiestDay ||
        rec.busiestDay.sessions + rec.busiestDay.turns > fallbackBusiestDay.sessions + fallbackBusiestDay.turns
      ) {
        fallbackBusiestDay = { ...rec.busiestDay };
      }
    }

    const hostScopes: Record<MergedStatsScope["scope"], MergedStatsScope[]> = {
      running: [],
      approval: [],
      unread: [],
      idle: [],
    };
    for (const entry of snapshot.scopes) {
      hostScopes[entry.scope].push({ ...entry, hostId, hostLabel });
    }
    for (const kind of ["running", "approval", "unread", "idle"] as const) {
      if (hostScopes[kind].length > 0) scopesByKind[kind].push(hostScopes[kind]);
    }

    for (const tool of snapshot.tools) {
      let existing = toolsByName.get(tool.name);
      if (!existing) {
        existing = { row: { name: tool.name, kind: tool.kind, calls: 0, failures: 0 }, kinds: new Map() };
        toolsByName.set(tool.name, existing);
      }
      existing.row.calls += tool.calls;
      existing.row.failures += tool.failures;
      existing.kinds.set(tool.kind, (existing.kinds.get(tool.kind) ?? 0) + tool.calls);
    }

    for (const kindRow of snapshot.toolKinds) {
      const target = toolKindsByKind.get(kindRow.kind);
      if (target) {
        target.calls += kindRow.calls;
        target.failures += kindRow.failures;
      }
    }
  }

  const daily: StatsDay[] = [...dailyByDay.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .slice(-maxRangeDays)
    .map(([day, metrics]) => ({ ...metrics, day }));

  let calendar: StatsSnapshot["calendar"];
  if (Number.isFinite(calendarStartMs) && Number.isFinite(calendarEndMs) && calendarEndMs >= calendarStartMs) {
    const totalDays = Math.round((calendarEndMs - calendarStartMs) / DAY_MS) + 1;
    const clampedStartMs = totalDays > 371 ? calendarEndMs - 370 * DAY_MS : calendarStartMs;
    const length = Math.min(371, totalDays);
    const sessions: number[] = [];
    const turns: number[] = [];
    for (let i = 0; i < length; i++) {
      const dayStr = formatDayUtc(clampedStartMs + i * DAY_MS);
      const cell = calendarByDay.get(dayStr);
      sessions.push(cell?.sessions ?? 0);
      turns.push(cell?.turns ?? 0);
    }
    calendar = { start: formatDayUtc(clampedStartMs), sessions, turns };
  } else {
    calendar = { ...first.calendar, sessions: [...first.calendar.sessions], turns: [...first.calendar.turns] };
  }

  const mergedActiveDays = new Map<string, { sessions: number; turns: number }>();
  for (const [day, cell] of calendarByDay) {
    if (cell.sessions > 0 || cell.turns > 0) mergedActiveDays.set(day, cell);
  }
  for (const day of daily) {
    if (day.sessions > 0 || day.turns > 0) {
      const prev = mergedActiveDays.get(day.day);
      if (!prev || day.sessions + day.turns > prev.sessions + prev.turns) {
        mergedActiveDays.set(day.day, { sessions: day.sessions, turns: day.turns });
      }
    }
  }

  let busiestDay: StatsSnapshot["records"]["busiestDay"] = fallbackBusiestDay;
  for (const [day, cell] of mergedActiveDays) {
    if (!busiestDay || cell.sessions + cell.turns > busiestDay.sessions + busiestDay.turns) {
      busiestDay = { day, sessions: cell.sessions, turns: cell.turns };
    }
  }

  const sortedActiveDayNums = [...mergedActiveDays.keys()]
    .map((day) => Math.round(parseDayUtc(day) / DAY_MS))
    .filter((n) => Number.isFinite(n))
    .sort((a, b) => a - b);

  let longest = 0;
  let longestEnd: string | null = null;
  let runLen = 0;
  let prevNum: number | null = null;
  for (const num of sortedActiveDayNums) {
    runLen = prevNum === num - 1 ? runLen + 1 : 1;
    if (runLen > longest) {
      longest = runLen;
      longestEnd = formatDayUtc(num * DAY_MS);
    }
    prevNum = num;
  }
  for (const { snapshot } of inputs) {
    if (snapshot.streak.longest > longest) {
      longest = snapshot.streak.longest;
      longestEnd = snapshot.streak.longestEnd;
    }
  }

  const activeSet = new Set(sortedActiveDayNums);
  const todayNum = Math.round(parseDayUtc(to) / DAY_MS);
  let current = 0;
  if (Number.isFinite(todayNum)) {
    let cursor = activeSet.has(todayNum) ? todayNum : todayNum - 1;
    while (activeSet.has(cursor)) {
      current++;
      cursor--;
    }
  }
  const activeDaysInRange = daily.filter((day) => day.sessions > 0 || day.turns > 0).length;
  const maxHostAllTimeDays = inputs.reduce((best, item) => Math.max(best, item.snapshot.streak.activeDaysAllTime), 0);

  const scopes: MergedStatsScope[] = [];
  for (const kind of ["running", "approval", "unread", "idle"] as const) {
    const lists = scopesByKind[kind];
    let added = 0;
    let index = 0;
    while (added < 40) {
      let progressed = false;
      for (const list of lists) {
        if (index < list.length && added < 40) {
          scopes.push(list[index]!);
          added++;
          progressed = true;
        }
      }
      if (!progressed) break;
      index++;
    }
  }

  const rankedTools = [...toolsByName.values()]
    .filter((item) => item.row.calls > 0)
    .map((item) => {
      const topKind = [...item.kinds].sort(
        ([a, ac], [b, bc]) => bc - ac || TOOL_KINDS.indexOf(a) - TOOL_KINDS.indexOf(b),
      )[0];
      if (topKind) item.row.kind = topKind[0];
      return item.row;
    })
    .sort((a, b) => b.calls - a.calls || a.name.localeCompare(b.name))
    .slice(0, 24);

  const rankedToolKinds = [...toolKindsByKind.values()].filter((row) => row.calls > 0);

  return {
    generatedAt: latestIso(inputs.map((i) => i.snapshot.generatedAt)) ?? first.generatedAt,
    range: first.range,
    utcOffsetMinutes: first.utcOffsetMinutes,
    timeZone: first.timeZone,
    from: daily[0]?.day ?? from,
    to: daily.at(-1)?.day ?? to,
    observedSince: earliestIso(inputs.map((i) => i.snapshot.observedSince)),
    contentSince: earliestIso(inputs.map((i) => i.snapshot.contentSince)),
    directoryTruncated: inputs.some((i) => i.snapshot.directoryTruncated),
    totals,
    previous,
    allTime,
    daily,
    calendar,
    punchcard: { sessions: punchcardSessions, turns: punchcardTurns },
    streak: {
      current,
      longest,
      longestEnd,
      activeDays: activeDaysInRange,
      activeDaysAllTime: Math.max(mergedActiveDays.size, maxHostAllTimeDays),
    },
    records: {
      busiestDay,
      longestTurn,
      peakParallel,
      busiestSession,
    },
    scopes,
    live,
    subagents,
    models: mergeBreakdownRows(inputs.map((i) => i.snapshot.models), 24, maxRangeDays, false),
    providers: mergeBreakdownRows(inputs.map((i) => i.snapshot.providers), 24, maxRangeDays, false),
    vendors: mergeBreakdownRows(inputs.map((i) => i.snapshot.vendors), 12, maxRangeDays, false),
    projects: mergeBreakdownRows(inputs.map((i) => i.snapshot.projects), 24, maxRangeDays, true),
    tools: rankedTools,
    toolKinds: rankedToolKinds,
  };
}

export type HostTokenStats = {
  readonly hostId: string;
  readonly hostLabel?: string;
  readonly snapshot: TokenStatsSnapshot;
};

export type MergedTokenSession = TokenSession & {
  hostId?: string;
  hostLabel?: string;
};

export type MergedTokenRootCoverage = TokenRootCoverage & {
  hostId?: string;
  hostLabel?: string;
};

export type MergedTokenStatsSnapshot = Omit<TokenStatsSnapshot, "sessions" | "coverage"> & {
  sessions: MergedTokenSession[];
  coverage: Omit<TokenStatsSnapshot["coverage"], "roots"> & {
    roots: MergedTokenRootCoverage[];
  };
};

function mergeTokenRows(rowsList: readonly (readonly TokenRow[])[], limit: number): TokenRow[] {
  const byKey = new Map<string, TokenRow>();
  for (const rows of rowsList) {
    for (const row of rows) {
      const existing = byKey.get(row.key);
      if (!existing) {
        byKey.set(row.key, { ...row });
        continue;
      }
      addTokenCounts(existing, row);
      existing.sessions += row.sessions;
      if (row.lastAt !== null) {
        existing.lastAt = existing.lastAt === null ? row.lastAt : Math.max(existing.lastAt, row.lastAt);
      }
      if (!existing.label && row.label) existing.label = row.label;
      if (!existing.vendor && row.vendor) existing.vendor = row.vendor;
    }
  }

  const other = byKey.get(TOKEN_OTHER);
  byKey.delete(TOKEN_OTHER);

  const sorted = [...byKey.values()].sort(
    (a, b) => tokenTotal(b) - tokenTotal(a) || a.key.localeCompare(b.key),
  );

  if (sorted.length + (other ? 1 : 0) <= limit) {
    return other ? [...sorted, other] : sorted;
  }

  const visible = sorted.slice(0, limit - 1);
  const overflow: TokenRow = other
    ? { ...other }
    : {
        ...emptyTokenCounts(),
        key: TOKEN_OTHER,
        label: "其他",
        vendor: null,
        sessions: 0,
        lastAt: null,
      };
  for (const row of sorted.slice(limit - 1)) {
    addTokenCounts(overflow, row);
    overflow.sessions += row.sessions;
    if (row.lastAt !== null) {
      overflow.lastAt = overflow.lastAt === null ? row.lastAt : Math.max(overflow.lastAt, row.lastAt);
    }
  }
  visible.push(overflow);
  return visible;
}

export function mergeTokenStats(inputs: readonly HostTokenStats[]): MergedTokenStatsSnapshot | null {
  if (inputs.length === 0) return null;

  const first = inputs[0]!.snapshot;
  const totals = emptyTokenCounts();
  const previous = emptyTokenCounts();
  const allTime = emptyTokenCounts();
  const dailyByDay = new Map<string, TokenDay>();
  const recentByDay = new Map<string, TokenDay>();
  let hasRecent = false;
  const hours = Array<number>(24).fill(0);

  let from = first.from;
  let to = first.to;
  let generatedAt = first.generatedAt;

  const sessions: MergedTokenSession[] = [];
  const roots: MergedTokenRootCoverage[] = [];

  let fastest: TokenStatsSnapshot["records"]["fastest"] = null;
  let biggest: TokenStatsSnapshot["records"]["biggest"] = null;
  let fallbackPeakDay: TokenStatsSnapshot["records"]["peakDay"] = null;

  let p50Weighted = 0;
  let p50Weight = 0;
  let p90Weighted = 0;
  let p90Weight = 0;
  let shareWeighted = 0;
  let shareWeight = 0;

  let earliestAt: number | null = null;
  let latestAt: number | null = null;
  let backfillFiles = 0;
  let backfillFilesDone = 0;
  let backfillBytes = 0;
  let backfillBytesDone = 0;
  let anyScanning = false;
  let anyComplete = false;

  for (const { hostId, hostLabel, snapshot } of inputs) {
    generatedAt = Math.max(generatedAt, snapshot.generatedAt);
    if (snapshot.from < from) from = snapshot.from;
    if (snapshot.to > to) to = snapshot.to;

    addTokenCounts(totals, snapshot.totals);
    addTokenCounts(previous, snapshot.previous);
    addTokenCounts(allTime, snapshot.allTime);

    for (const day of snapshot.daily) {
      let existing = dailyByDay.get(day.day);
      if (!existing) {
        existing = { ...emptyTokenCounts(), day: day.day };
        dailyByDay.set(day.day, existing);
      }
      addTokenCounts(existing, day);
    }

    if (snapshot.recent && snapshot.recent.length > 0) {
      hasRecent = true;
      for (const day of snapshot.recent) {
        let existing = recentByDay.get(day.day);
        if (!existing) {
          existing = { ...emptyTokenCounts(), day: day.day };
          recentByDay.set(day.day, existing);
        }
        addTokenCounts(existing, day);
      }
    }

    for (let i = 0; i < 24; i++) {
      hours[i] += snapshot.hours[i] ?? 0;
    }

    for (const session of snapshot.sessions) {
      sessions.push({ ...session, hostId, hostLabel });
    }

    if (snapshot.records.fastest) {
      if (!fastest || snapshot.records.fastest.tps > fastest.tps) {
        fastest = { ...snapshot.records.fastest };
      }
    }
    if (snapshot.records.biggest) {
      if (!biggest || snapshot.records.biggest.output > biggest.output) {
        biggest = { ...snapshot.records.biggest };
      }
    }
    if (snapshot.records.peakDay) {
      if (!fallbackPeakDay || snapshot.records.peakDay.total > fallbackPeakDay.total) {
        fallbackPeakDay = { ...snapshot.records.peakDay };
      }
    }

    const speedWeight = snapshot.totals.genOutput > 0 ? snapshot.totals.genOutput : Math.max(1, snapshot.totals.calls);
    if (snapshot.speed.p50 !== null) {
      p50Weighted += snapshot.speed.p50 * speedWeight;
      p50Weight += speedWeight;
    }
    if (snapshot.speed.p90 !== null) {
      p90Weighted += snapshot.speed.p90 * speedWeight;
      p90Weight += speedWeight;
    }

    if (snapshot.paseoShare !== null) {
      const totalTokens = tokenTotal(snapshot.totals);
      const w = totalTokens > 0 ? totalTokens : Math.max(1, snapshot.totals.calls);
      shareWeighted += snapshot.paseoShare * w;
      shareWeight += w;
    }

    if (snapshot.coverage.earliestAt !== null) {
      earliestAt = earliestAt === null ? snapshot.coverage.earliestAt : Math.min(earliestAt, snapshot.coverage.earliestAt);
    }
    if (snapshot.coverage.latestAt !== null) {
      latestAt = latestAt === null ? snapshot.coverage.latestAt : Math.max(latestAt, snapshot.coverage.latestAt);
    }
    backfillFiles += snapshot.coverage.backfill.files;
    backfillFilesDone += snapshot.coverage.backfill.filesDone;
    backfillBytes += snapshot.coverage.backfill.bytes;
    backfillBytesDone += snapshot.coverage.backfill.bytesDone;
    if (snapshot.coverage.backfill.status === "scanning") anyScanning = true;
    if (snapshot.coverage.backfill.status === "complete") anyComplete = true;

    for (const root of snapshot.coverage.roots) {
      roots.push({ ...root, hostId, hostLabel });
    }
  }

  const daily = [...dailyByDay.values()].sort((a, b) => a.day.localeCompare(b.day));
  let peakDay: TokenStatsSnapshot["records"]["peakDay"] = null;
  for (const day of daily) {
    const total = tokenTotal(day);
    if (total > 0 && (!peakDay || total > peakDay.total)) {
      peakDay = { day: day.day, total };
    }
  }
  if (!peakDay) peakDay = fallbackPeakDay;

  let recent: TokenDay[] | undefined;
  if (hasRecent) {
    const toMs = parseDayUtc(to);
    if (Number.isFinite(toMs)) {
      recent = Array.from({ length: 14 }, (_, index) => {
        const dayStr = formatDayUtc(toMs - (13 - index) * DAY_MS);
        return recentByDay.get(dayStr) ?? { ...emptyTokenCounts(), day: dayStr };
      });
    }
  }

  const topSessions = sessions
    .sort((a, b) => tokenTotal(b) - tokenTotal(a) || b.lastAt - a.lastAt)
    .slice(0, 20);

  return {
    generatedAt,
    range: first.range,
    utcOffsetMinutes: first.utcOffsetMinutes,
    timeZone: first.timeZone,
    from,
    to,
    totals,
    previous,
    allTime,
    ...(recent ? { recent } : {}),
    daily,
    hours,
    models: mergeTokenRows(inputs.map((i) => i.snapshot.models), 25),
    sources: mergeTokenRows(inputs.map((i) => i.snapshot.sources), TOKEN_SOURCES.length),
    providers: mergeTokenRows(inputs.map((i) => i.snapshot.providers), 26),
    projects: mergeTokenRows(inputs.map((i) => i.snapshot.projects), 25),
    sessions: topSessions,
    records: {
      peakDay,
      fastest,
      biggest,
    },
    speed: {
      p50: p50Weight > 0 ? Number((p50Weighted / p50Weight).toFixed(1)) : null,
      p90: p90Weight > 0 ? Number((p90Weighted / p90Weight).toFixed(1)) : null,
    },
    paseoShare: shareWeight > 0 ? Math.min(1, Math.max(0, shareWeighted / shareWeight)) : null,
    coverage: {
      earliestAt,
      latestAt,
      backfill: {
        status: anyScanning ? "scanning" : anyComplete ? "complete" : "empty",
        files: backfillFiles,
        filesDone: backfillFilesDone,
        bytes: backfillBytes,
        bytesDone: backfillBytesDone,
      },
      roots,
    },
  };
}

export type HostLiveSpeedSnapshot = {
  readonly hostId: string;
  readonly receivedAt?: number;
  readonly hostLabel?: string;
  readonly snapshot: LiveSpeedSnapshot;
};

export type MergedLiveSpeedAgent = LiveSpeedAgent & {
  hostId?: string;
  hostLabel?: string;
};

export type MergedLiveSpeedSnapshot = Omit<LiveSpeedSnapshot, "agents"> & {
  agents: MergedLiveSpeedAgent[];
};

function alignBucketAt(at: number, bucketMs: number): number {
  return Math.floor(at / bucketMs) * bucketMs;
}

function expireLiveRates(snapshot: LiveSpeedSnapshot): LiveSpeedSnapshot {
  const zero = { output10s: 0, output60s: 0, liveTokPerSec: 0, throughput60s: 0, activeAgents: 0,
    inputPerMin: 0, callsPerMin: 0 };
  return {
    ...snapshot,
    now: { ...zero, waitingAgents: 0 },
    providers: snapshot.providers.map(provider => ({ ...provider, ...zero })),
    agents: snapshot.agents.map(agent => ({ ...agent, output10s: 0, output60s: 0, liveTokPerSec: null,
      status: "idle", waiting: null })),
  };
}

export function mergeLiveSpeedSnapshots(
  events: readonly HostLiveSpeedSnapshot[],
  options: { multiHost?: boolean; now?: number } = {},
): MergedLiveSpeedSnapshot | null {
  const clock = options.now ?? Date.now();
  const latest = new Map<string, HostLiveSpeedSnapshot>();
  for (const event of events) {
    const previous = latest.get(event.hostId);
    if (!previous || (event.receivedAt ?? clock) >= (previous.receivedAt ?? clock)) latest.set(event.hostId, event);
  }
  const inputs = Array.from(latest.values(), event => isStale(event.receivedAt, clock)
    ? { ...event, snapshot: expireLiveRates(event.snapshot) } : event);
  if (inputs.length === 0) return null;

  const rolling = inputs.some(({ snapshot }) => snapshot.now.output10s !== undefined);
  const seconds = LIVE_RATE_WINDOW_MS / 1_000;
  const minute = LIVE_RATE_SECONDARY_MS / 1_000;
  let output10s = 0;
  let output60s = 0;
  const first = inputs[0]!.snapshot;
  const bucketMs = LIVE_SPEED_BUCKET_MS;
  const windowMinutes = first.windowMinutes;
  const multiHost = options.multiHost ?? inputs.length > 1;

  let generatedAt = 0;
  for (const { snapshot } of inputs) {
    if (snapshot.generatedAt > generatedAt) generatedAt = snapshot.generatedAt;
  }
  let maxBucketAt = -Infinity;
  let minStartAt = Infinity;

  const bucketsByAt = new Map<number, LiveSpeedBucket>();

  const now = {
    throughput60s: 0,
    liveTokPerSec: 0,
    inputPerMin: 0,
    activeAgents: 0,
    waitingAgents: 0,
    callsPerMin: 0,
  };

  let fallbackPeak: LiveSpeedSnapshot["peak"] = null;
  const providersByName = new Map<
    string,
    { summary: LiveSpeedProviderSummary; decodeWeighted: number; decodeWeight: number }
  >();
  const agents: MergedLiveSpeedAgent[] = [];
  const calibrations: Record<string, number> = {};

  for (const { hostId, hostLabel, snapshot } of inputs) {
    minStartAt = Math.min(minStartAt, snapshot.startAt);

    now.throughput60s += snapshot.now.throughput60s;
    now.liveTokPerSec += snapshot.now.liveTokPerSec;
    if (rolling) {
      output10s += snapshot.now.output10s ?? Math.round(resolveHeadlineRate(snapshot).rate * seconds);
      output60s += snapshot.now.output60s ?? Math.round(snapshot.now.throughput60s * minute);
    }
    now.inputPerMin += snapshot.now.inputPerMin;
    now.activeAgents += snapshot.now.activeAgents;
    now.waitingAgents += snapshot.now.waitingAgents;
    now.callsPerMin += snapshot.now.callsPerMin;

    if (snapshot.peak && (!fallbackPeak || snapshot.peak.outputPerSec > fallbackPeak.outputPerSec)) {
      fallbackPeak = { ...snapshot.peak };
    }

    for (const bucket of snapshot.buckets) {
      const slotAt = alignBucketAt(bucket.at, bucketMs);
      if (slotAt > maxBucketAt) maxBucketAt = slotAt;
      let merged = bucketsByAt.get(slotAt);
      if (!merged) {
        merged = {
          at: slotAt,
          outputTokens: 0,
          measuredTokens: 0,
          arrivalTokens: 0,
          byProvider: {},
          calls: 0,
          callsByProvider: {},
        };
        bucketsByAt.set(slotAt, merged);
      }
      merged.outputTokens += bucket.outputTokens;
      merged.measuredTokens = (merged.measuredTokens ?? 0) + (bucket.measuredTokens ?? bucket.outputTokens);
      merged.arrivalTokens = (merged.arrivalTokens ?? 0) + (bucket.arrivalTokens ?? 0);
      merged.calls += bucket.calls;
      for (const [provider, tokens] of Object.entries(bucket.byProvider)) {
        merged.byProvider[provider] = (merged.byProvider[provider] ?? 0) + tokens;
      }
      for (const [provider, calls] of Object.entries(bucket.callsByProvider)) {
        merged.callsByProvider[provider] = (merged.callsByProvider[provider] ?? 0) + calls;
      }
    }

    for (const provider of snapshot.providers) {
      let existing = providersByName.get(provider.provider);
      if (!existing) {
        existing = {
          summary: {
            provider: provider.provider,
            source: provider.source,
            throughput60s: 0,
            liveTokPerSec: 0,
            inputPerMin: 0,
            callsPerMin: 0,
            outputWindow: 0,
            callsWindow: 0,
            activeAgents: 0,
            avgDecodeTokPerSec: null,
          },
          decodeWeighted: 0,
          decodeWeight: 0,
        };
        providersByName.set(provider.provider, existing);
      }
      if (provider.source === "live-stream") existing.summary.source = "live-stream";
      existing.summary.throughput60s += provider.throughput60s;
      existing.summary.liveTokPerSec += provider.liveTokPerSec;
      if (rolling) {
        existing.summary.output10s = (existing.summary.output10s ?? 0) +
          (provider.output10s ?? Math.round(provider.liveTokPerSec * seconds));
        existing.summary.output60s = (existing.summary.output60s ?? 0) +
          (provider.output60s ?? Math.round(provider.throughput60s * minute));
      }
      existing.summary.inputPerMin += provider.inputPerMin;
      existing.summary.callsPerMin += provider.callsPerMin;
      existing.summary.outputWindow += provider.outputWindow;
      existing.summary.callsWindow += provider.callsWindow;
      existing.summary.activeAgents += provider.activeAgents;
      if (provider.avgDecodeTokPerSec !== null) {
        const weight = provider.outputWindow > 0 ? provider.outputWindow : Math.max(1, provider.callsWindow);
        existing.decodeWeighted += provider.avgDecodeTokPerSec * weight;
        existing.decodeWeight += weight;
      }
    }

    const clockOffset = generatedAt - snapshot.generatedAt;
    for (const agent of snapshot.agents) {
      const lastActiveAt = Math.max(0, agent.lastActiveAt + clockOffset);
      const lastOutputAt =
        typeof agent.lastOutputAt === "number"
          ? Math.max(0, agent.lastOutputAt + clockOffset)
          : agent.lastOutputAt;
      agents.push({
        ...agent,
        key: multiHost ? `${hostId}:${agent.key}` : agent.key,
        hostId,
        hostLabel: multiHost ? hostLabel ?? hostId : hostLabel,
        lastActiveAt,
        ...(lastOutputAt !== undefined ? { lastOutputAt } : {}),
      });
    }

    for (const [model, ratio] of Object.entries(snapshot.calibrations)) {
      const key = multiHost && hostLabel ? `${hostLabel} · ${model}` : model;
      calibrations[key] = ratio;
    }
  }

  const expectedCount = (windowMinutes * 60_000) / bucketMs;
  let buckets: LiveSpeedBucket[] = [];
  let startAt = Number.isFinite(minStartAt) ? minStartAt : first.startAt;

  if (Number.isFinite(maxBucketAt) && bucketsByAt.size > 0) {
    startAt = maxBucketAt - (expectedCount - 1) * bucketMs;
    buckets = Array.from({ length: expectedCount }, (_, index) => {
      const at = startAt + index * bucketMs;
      return (
        bucketsByAt.get(at) ?? {
          at,
          outputTokens: 0,
          measuredTokens: 0,
          arrivalTokens: 0,
          byProvider: {},
          calls: 0,
          callsByProvider: {},
        }
      );
    });
  }

  let peak: LiveSpeedSnapshot["peak"] = null;
  const secPerBucket = bucketMs / 1_000;
  for (const bucket of buckets) {
    const measured = bucket.measuredTokens ?? bucket.outputTokens;
    const perSec = measured / secPerBucket;
    if (perSec > 0 && (!peak || perSec > peak.outputPerSec)) {
      peak = { outputPerSec: Number(perSec.toFixed(1)), at: bucket.at };
    }
  }
  if (!peak) peak = fallbackPeak;

  const providers: LiveSpeedProviderSummary[] = [...providersByName.values()]
    .map(({ summary, decodeWeighted, decodeWeight }) => ({
      ...summary,
      throughput60s: Number((summary.output60s === undefined ? summary.throughput60s : summary.output60s / minute).toFixed(1)),
      liveTokPerSec: summary.output10s === undefined ? Number(summary.liveTokPerSec.toFixed(1)) : liveRateFor(summary.output10s),
      avgDecodeTokPerSec: decodeWeight > 0 ? Number((decodeWeighted / decodeWeight).toFixed(1)) : null,
    }))
    .sort((a, b) => b.liveTokPerSec - a.liveTokPerSec || b.throughput60s - a.throughput60s || b.outputWindow - a.outputWindow);

  agents.sort((a, b) => {
    const rateA = resolveAgentDisplayRate(a, generatedAt).rate;
    const rateB = resolveAgentDisplayRate(b, generatedAt).rate;
    if (rateB !== rateA) return rateB - rateA;
    const runDiff = Number(b.status === "running") - Number(a.status === "running");
    if (runDiff !== 0) return runDiff;
    return b.lastActiveAt - a.lastActiveAt;
  });

  return {
    generatedAt,
    bucketMs,
    windowMinutes,
    startAt,
    buckets,
    now: {
      ...(rolling ? { output10s, output60s } : {}),
      throughput60s: Number((rolling ? output60s / minute : now.throughput60s).toFixed(1)),
      liveTokPerSec: rolling ? liveRateFor(output10s) : Number(now.liveTokPerSec.toFixed(1)),
      inputPerMin: now.inputPerMin,
      activeAgents: now.activeAgents,
      waitingAgents: now.waitingAgents,
      callsPerMin: now.callsPerMin,
    },
    peak,
    providers,
    agents,
    calibrations,
  };
}

export type HostQuotaSnapshot = {
  readonly hostId: string;
  readonly hostLabel?: string;
  readonly snapshot: QuotaSnapshot;
};

export type MergedQuotaAccount = QuotaAccount & {
  hostId?: string;
  hostLabel?: string;
  hostLabels?: string[];
};

export type MergedQuotaSnapshot = Omit<QuotaSnapshot, "accounts"> & {
  accounts: MergedQuotaAccount[];
  hostErrors?: HostFailure[];
};

type QuotaHostAccount = MergedQuotaAccount & { hostId: string };

const RESET_TOLERANCE_MS = 120_000;

function sameAnonymousQuotaAccount(a: QuotaHostAccount, b: QuotaHostAccount): boolean {
  if (a.hostId === b.hostId || (a.plan || null) !== (b.plan || null)) return false;
  const resets = new Map(a.windows.map(quotaWindow => [quotaWindow.id, quotaWindow.resetsAt]));
  let comparable = false;
  for (const quotaWindow of b.windows) {
    const reset = resets.get(quotaWindow.id);
    if (reset == null || quotaWindow.resetsAt === null) continue;
    if (Math.abs(reset - quotaWindow.resetsAt) > RESET_TOLERANCE_MS) return false;
    comparable = true;
  }
  return comparable;
}

function quotaReadingAt(account: QuotaAccount): number {
  return Math.max(account.fetchedAt ?? -1, ...account.windows.map(quotaWindow => quotaWindow.readingAt));
}

function quotaAccountPriority(account: QuotaAccount): number {
  if (account.status === "available") return 2;
  return Number(account.windows.length > 0);
}

function mergeQuotaAccountGroup(group: QuotaHostAccount[]): MergedQuotaAccount {
  if (group.length === 1) return group[0]!;

  const ordered = [...group].sort((a, b) =>
    quotaAccountPriority(b) - quotaAccountPriority(a)
    || quotaReadingAt(b) - quotaReadingAt(a)
    || a.hostId.localeCompare(b.hostId),
  );
  const primary = ordered[0]!;
  const windows = new Map(primary.windows.map(quotaWindow => [quotaWindow.id, quotaWindow]));
  for (const account of ordered.slice(1)) {
    if (account.status !== "available") continue;
    for (const quotaWindow of account.windows) {
      if (!windows.has(quotaWindow.id)) windows.set(quotaWindow.id, quotaWindow);
    }
  }
  const labels = new Map(group.flatMap(account =>
    account.hostLabel === undefined ? [] : [[account.hostId, account.hostLabel] as const],
  ));
  return {
    ...primary,
    key: group[0]!.key,
    windows: [...windows.values()],
    ...(labels.size > 0 ? { hostLabels: [...labels.values()] } : {}),
  };
}

export function mergeQuotaSnapshots(
  inputs: readonly HostQuotaSnapshot[],
  options: { showHostLabel?: boolean } = {},
): MergedQuotaSnapshot | null {
  if (inputs.length === 0) return null;

  const showHostLabel = options.showHostLabel ?? inputs.length > 1;
  let generatedAt = 0;
  let refreshing = false;
  const groups: QuotaHostAccount[][] = [];
  const identifiedGroups = new Map<string, QuotaHostAccount[]>();
  const anonymousGroups = new Map<string, QuotaHostAccount[][]>();
  const hostErrors: HostFailure[] = [];

  const orderedInputs = [...inputs].sort((a, b) => a.hostId.localeCompare(b.hostId));
  for (const { hostId, hostLabel, snapshot } of orderedInputs) {
    generatedAt = Math.max(generatedAt, snapshot.generatedAt);
    refreshing = refreshing || snapshot.refreshing;
    const label = hostLabel ?? hostId;
    const hostFailed = snapshot.error !== null;
    if (snapshot.error !== null) {
      hostErrors.push({ hostId, hostLabel: label, error: snapshot.error });
    }
    for (const account of snapshot.accounts) {
      const anonymous = account.maskedAccount === null;
      const entry: QuotaHostAccount = {
        ...account,
        key: anonymous && (showHostLabel || inputs.length > 1)
          ? JSON.stringify([hostId, account.key])
          : account.key,
        status: hostFailed ? "error" : account.status,
        hostId,
        hostLabel: showHostLabel ? label : undefined,
        ...(showHostLabel ? { hostLabels: [label] } : {}),
      };
      if (anonymous) {
        const candidates = anonymousGroups.get(account.key) ?? [];
        const match = candidates.find(group => group.every(other => sameAnonymousQuotaAccount(entry, other)));
        if (match) {
          match.push(entry);
        } else {
          const group = [entry];
          candidates.push(group);
          anonymousGroups.set(account.key, candidates);
          groups.push(group);
        }
        continue;
      }
      let group = identifiedGroups.get(account.key);
      if (!group) {
        group = [];
        identifiedGroups.set(account.key, group);
        groups.push(group);
      }
      group.push(entry);
    }
  }

  const topLevelError =
    inputs.length === 1
      ? inputs[0]!.snapshot.error
      : hostErrors.length === inputs.length
        ? hostErrors.map((item) => `${item.hostLabel}：${item.error}`).join("；")
        : null;

  return {
    generatedAt,
    refreshing,
    error: topLevelError,
    accounts: groups.map(mergeQuotaAccountGroup),
    ...(hostErrors.length > 0 && inputs.length > 1 ? { hostErrors } : {}),
  };
}
