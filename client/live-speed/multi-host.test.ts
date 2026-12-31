import assert from "node:assert/strict";
import { after, test } from "node:test";
import type { PluginClientContext, PluginHostSummary } from "@getpaseo/plugin/client";
import type { PluginTheme } from "@getpaseo/plugin";
import { registerLocalTs } from "../../test-support/local-ts.mjs";

const loader = registerLocalTs();
after(() => loader.deregister());

const { compileTsx, createRenderer, collectText, findAll, findPressables } = await import(
  "../../test-support/tsx-renderer"
);
const liveSpeedShared = await import("../../shared/live-speed");
const observatoryShared = await import("../../shared/observatory-stats");
const statsViewShared = await import("../../shared/stats-view");
const statsTextShared = await import("../../shared/stats-text");
const tokenShared = await import("../../shared/token-stats");
const quotaShared = await import("../../shared/quota");
const insightsShared = await import("../../shared/insights");
const uiTokens = await import("../ui/tokens");
const formatMod = await import("./format");
const paletteMod = await import("./palette");
const layoutMod = await import("./layout");
const localTimeMod = await import("../observatory/local-time");
const previewMod = await import("../observatory/preview");
const insightsPreviewMod = await import("../insights/preview");
const hostRegistry = await import("./host-registry");
const multiHost = await import("./multi-host");

const {
  LIVE_SPEED_HOSTS_SYMBOL,
  liveSpeedHosts,
  createLiveSpeedHostRegistry,
  connectLiveSpeedHost,
  createMultiHostLiveSpeedFeed,
} = hostRegistry;

const {
  aggregateSidebarSummary,
  buildHostLabels,
  mergeLiveSpeedSnapshots,
  mergeObservatoryStats,
  mergeQuotaSnapshots,
  mergeTokenStats,
  resolveOpenAgentTarget,
  resolveTargetHosts,
} = multiHost;

const lightTheme: PluginTheme = {
  colors: {
    surface0: "#FFFFFF",
    surface1: "#F8FAFC",
    surface2: "#E2E8F0",
    border: "#CBD5E1",
    foreground: "#172033",
    foregroundMuted: "#475569",
    accent: "#166534",
    accentForeground: "#FFFFFF",
    statusWarning: "#92400E",
    statusSuccess: "#166534",
    statusDanger: "#991B1B",
  },
};

function makeFakeHostClient(options: {
  serverId: string;
  label?: string;
  failIdentityTimes?: number;
  rpcHandler?: (contract: unknown, input: unknown) => Promise<unknown>;
}) {
  let identityAttempts = 0;
  let failRemaining = options.failIdentityTimes ?? 0;
  const streams: Array<{
    contract: unknown;
    input: unknown;
    push: (event: unknown) => void;
    close: (error?: Error) => void;
    rejectReady: (error: Error) => void;
    releases: number;
  }> = [];

  const client: Parameters<typeof connectLiveSpeedHost>[0] = {
    rpc: (async (contract: unknown, input: unknown) => {
      if (options.rpcHandler) return options.rpcHandler(contract, input);
      throw new Error("unexpected rpc");
    }) as PluginClientContext["rpc"],
    subscribe: ((contract: unknown, input: unknown, onEvent: (event: unknown) => void, opts?: { onClosed?: (info: { error?: Error }) => void }) => {
      let rejectReady!: (error: Error) => void;
      const ready = new Promise<void>((_resolve, reject) => {
        rejectReady = reject;
      });
      const stream = {
        contract,
        input,
        push: onEvent,
        close: (error?: Error) => opts?.onClosed?.({ error }),
        rejectReady,
        releases: 0,
      };
      streams.push(stream);
      return Object.assign(() => {}, {
        ready,
        release: async () => {
          stream.releases++;
        },
      });
    }) as PluginClientContext["subscribe"],
    paseo: {
      hosts: {
        async list() {
          identityAttempts++;
          if (failRemaining > 0) {
            failRemaining--;
            throw new Error("daemon connecting");
          }
          return { self: { serverId: options.serverId, label: options.label } };
        },
      },
    },
  };

  return { client, streams, getIdentityAttempts: () => identityAttempts };
}

function makeStatsSnapshot(overrides: Partial<import("../../shared/observatory-stats").StatsSnapshot> = {}): import("../../shared/observatory-stats").StatsSnapshot {
  const empty = observatoryShared.emptyStatsMetrics();
  return {
    generatedAt: "2026-05-15T12:00:00.000Z",
    range: "7d",
    utcOffsetMinutes: 0,
    timeZone: "UTC",
    from: "2026-05-09",
    to: "2026-05-15",
    observedSince: "2026-05-01T00:00:00.000Z",
    contentSince: "2026-05-02T00:00:00.000Z",
    directoryTruncated: false,
    totals: { ...empty },
    previous: { ...empty },
    allTime: { ...empty },
    daily: [],
    calendar: { start: "2026-05-11", sessions: [0, 0, 0, 0, 0], turns: [0, 0, 0, 0, 0] },
    punchcard: { sessions: Array(168).fill(0), turns: Array(168).fill(0) },
    streak: { current: 0, longest: 0, longestEnd: null, activeDays: 0, activeDaysAllTime: 0 },
    records: { busiestDay: null, longestTurn: null, peakParallel: null, busiestSession: null },
    scopes: [],
    live: { open: 0, running: 0, approvals: 0, unread: 0, idle: 0 },
    subagents: { parents: 0, children: 0, maxFanout: 0, maxDepth: 0 },
    models: [],
    providers: [],
    vendors: [],
    projects: [],
    tools: [],
    toolKinds: [],
    ...overrides,
  };
}

function makeTokenSnapshot(overrides: Partial<import("../../shared/token-stats").TokenStatsSnapshot> = {}): import("../../shared/token-stats").TokenStatsSnapshot {
  const empty = tokenShared.emptyTokenCounts();
  return {
    generatedAt: 1_750_000_000_000,
    range: "7d",
    utcOffsetMinutes: 0,
    timeZone: "UTC",
    from: "2026-05-09",
    to: "2026-05-15",
    totals: { ...empty },
    previous: { ...empty },
    allTime: { ...empty },
    daily: [],
    hours: Array(24).fill(0),
    models: [],
    sources: [],
    providers: [],
    projects: [],
    sessions: [],
    records: { peakDay: null, fastest: null, biggest: null },
    speed: { p50: null, p90: null },
    paseoShare: null,
    coverage: {
      earliestAt: null,
      latestAt: null,
      backfill: { status: "empty", files: 0, filesDone: 0, bytes: 0, bytesDone: 0 },
      roots: [],
    },
    ...overrides,
  };
}

function makeLiveSpeedSnapshot(overrides: Partial<import("../../shared/live-speed").LiveSpeedSnapshot> = {}): import("../../shared/live-speed").LiveSpeedSnapshot {
  return {
    generatedAt: 1_750_000_180_000,
    bucketMs: 10_000,
    windowMinutes: 30,
    startAt: 1_750_000_000_000,
    buckets: [],
    now: {
      throughput60s: 0,
      liveTokPerSec: 0,
      inputPerMin: 0,
      activeAgents: 0,
      waitingAgents: 0,
      callsPerMin: 0,
    },
    peak: null,
    providers: [],
    agents: [],
    calibrations: {},
    ...overrides,
  };
}

function makeLiveAgent(overrides: Partial<import("../../shared/live-speed").LiveSpeedAgent> = {}): import("../../shared/live-speed").LiveSpeedAgent {
  return {
    key: "agent-1",
    agentId: "agent-1",
    sessionId: "sess-1",
    workspaceId: "ws-1",
    provider: "codex",
    source: "live-stream",
    model: "gpt-5",
    title: "Agent One",
    status: "running",
    waiting: null,
    partial: false,
    approx: false,
    liveTokPerSec: 25,
    decodeTokPerSec: 25,
    wholeTokPerSec: 25,
    throughput2m: 20,
    output10m: 1200,
    calls10m: 3,
    lastOutputTokens: 400,
    lastInputTokens: 2000,
    lastCachedTokens: 1000,
    lastDecodeMs: 5000,
    lastWaitMs: 0,
    recent: Array(12).fill(10),
    lastActiveAt: 1_750_000_179_000,
    lastOutputAt: 1_750_000_179_000,
    ...overrides,
  };
}

function makeQuotaWindow(overrides: Partial<import("../../shared/quota").QuotaWindow> = {}): import("../../shared/quota").QuotaWindow {
  const now = 1_750_000_000_000;
  return {
    id: "five_hour",
    label: "5 小时",
    summary: true,
    usedPct: 40,
    remainingPct: 60,
    resetsAt: now + 3_600_000,
    pacePctPerHour: 10,
    projectedDepleteAt: null,
    span: [now - 3_600_000, now + 3_600_000],
    durationMs: 7_200_000,
    pace: 0.5,
    ahead: false,
    tone: "ok",
    alarm: false,
    projectedPct: 60,
    readingAt: now,
    history: [{ at: now, pct: 40 }],
    ...overrides,
  };
}

// ============================================================================
// 1. Cross-Host Registry Tests
// ============================================================================

test("global liveSpeedHosts uses Symbol.for('paseo-plus.live-speed-hosts.v1')", () => {
  const globalObj = globalThis as Record<symbol, unknown>;
  assert.equal(LIVE_SPEED_HOSTS_SYMBOL, Symbol.for("paseo-plus.live-speed-hosts.v1"));
  assert.equal(globalObj[LIVE_SPEED_HOSTS_SYMBOL], liveSpeedHosts);
});

test("connectLiveSpeedHost isolates multiple hosts, degrades on single-host error, and cleans up on dispose/reconnect", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const registry = createLiveSpeedHostRegistry();
  const hostA = makeFakeHostClient({ serverId: "host-a", label: "Mac Studio", failIdentityTimes: 1 });
  const hostB = makeFakeHostClient({ serverId: "host-b", label: "Linux Box" });

  let notifications = 0;
  const unsub = registry.subscribe(() => {
    notifications++;
  });

  const disposeA = connectLiveSpeedHost(hostA.client, { registry, retryBaseMs: 100 });
  const disposeB = connectLiveSpeedHost(hostB.client, { registry, retryBaseMs: 100 });

  // Wait for initial microtasks: hostB resolves immediately; hostA failed once and scheduled retry.
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(registry.read().has("host-b"), true);
  assert.equal(registry.read().has("host-a"), false);
  assert.equal(hostA.getIdentityAttempts(), 1);

  // Advance timer for hostA identity retry.
  t.mock.timers.tick(100);
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(registry.read().has("host-a"), true);
  assert.equal(registry.read().get("host-a")?.label, "Mac Studio");

  // Push summaries independently.
  hostA.streams[0]!.push({ liveRate: 42.5, runningCount: 2, waiting: false });
  hostB.streams[0]!.push({ liveRate: 18.2, runningCount: 1, waiting: true });
  assert.deepEqual(registry.read().get("host-a")?.summary, { liveRate: 42.5, runningCount: 2, waiting: false });
  assert.deepEqual(registry.read().get("host-b")?.summary, { liveRate: 18.2, runningCount: 1, waiting: true });

  // Host A subscription errors -> clears Host A summary (no stale rate) without affecting Host B.
  hostA.streams[0]!.close(new Error("socket dropped"));
  assert.equal(registry.read().get("host-a")?.summary, null);
  assert.equal(registry.read().get("host-a")?.summaryStatus, "error");
  assert.deepEqual(registry.read().get("host-b")?.summary, { liveRate: 18.2, runningCount: 1, waiting: true });
  assert.equal(hostA.streams[0]!.releases, 1);

  // Reconnect overlap: new hostA2 registers BEFORE old hostA1 disposes.
  const hostA2 = makeFakeHostClient({ serverId: "host-a", label: "Mac Studio v2" });
  const disposeA2 = connectLiveSpeedHost(hostA2.client, { registry, hostId: "host-a", label: "Mac Studio v2" });
  hostA2.streams[0]!.push({ liveRate: 55, runningCount: 1, waiting: false });
  assert.equal(registry.read().get("host-a")?.summary?.liveRate, 55);

  // Disposing old hostA1 must NOT remove hostA2 or hostB!
  disposeA();
  assert.equal(registry.read().get("host-a")?.label, "Mac Studio v2");
  assert.equal(registry.read().get("host-a")?.summary?.liveRate, 55);
  assert.equal(registry.read().get("host-b")?.summary?.liveRate, 18.2);

  // Disposing hostA2 removes only hostA; hostB remains intact.
  disposeA2();
  assert.equal(registry.read().has("host-a"), false);
  assert.equal(hostA2.streams[0]!.releases, 1);
  assert.equal(registry.read().has("host-b"), true);

  // Stale events on disposed hostA2 are ignored.
  hostA2.streams[0]!.push({ liveRate: 999, runningCount: 9, waiting: true });
  assert.equal(registry.read().has("host-a"), false);

  // Dispose hostB -> registry empty, subscription released.
  disposeB();
  assert.equal(registry.read().size, 0);
  assert.equal(hostB.streams[0]!.releases, 1);
  assert.ok(notifications > 0);
  unsub();
});

test("createMultiHostLiveSpeedFeed streams snapshots across hosts, isolates errors, and releases all handles on unsubscribe", () => {
  const hostA = makeFakeHostClient({ serverId: "host-a", label: "Alpha" });
  const hostB = makeFakeHostClient({ serverId: "host-b", label: "Beta" });
  const feed = createMultiHostLiveSpeedFeed(
    [
      { hostId: "host-a", subscribe: hostA.client.subscribe },
      { hostId: "host-b", subscribe: hostB.client.subscribe },
    ],
    30,
  );

  let ticks = 0;
  const unsub = feed.subscribe(() => {
    ticks++;
  });
  assert.equal(hostA.streams.length, 1);
  assert.equal(hostB.streams.length, 1);

  const snapA = makeLiveSpeedSnapshot({ now: { throughput60s: 10, liveTokPerSec: 20, inputPerMin: 100, activeAgents: 1, waitingAgents: 0, callsPerMin: 1 } });
  const snapB = makeLiveSpeedSnapshot({ now: { throughput60s: 15, liveTokPerSec: 30, inputPerMin: 200, activeAgents: 1, waitingAgents: 0, callsPerMin: 2 } });
  hostA.streams[0]!.push(snapA);
  hostB.streams[0]!.push(snapB);
  assert.equal(feed.read().receivedAt.size, 2);
  assert.equal(feed.read().snapshots.get("host-a"), snapA);
  assert.equal(feed.read().snapshots.get("host-b"), snapB);
  assert.equal(feed.read().errors.size, 0);

  hostB.streams[0]!.close(new Error("host-b disconnected"));
  assert.equal(feed.read().receivedAt.has("host-b"), false);
  assert.equal(feed.read().snapshots.get("host-a"), snapA);
  assert.equal(feed.read().snapshots.has("host-b"), false);
  assert.equal(feed.read().errors.get("host-b"), "host-b disconnected");
  assert.ok(ticks >= 3);

  unsub();
  assert.equal(hostA.streams[0]!.releases, 1);
  assert.equal(hostB.streams[0]!.releases, 1);
  assert.equal(feed.read().snapshots.size, 0);
  assert.equal(feed.read().errors.size, 0);
});

test("connectLiveSpeedHost scheduleSummaryRetry guards against double-trigger from ready.catch and onClosed", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const registry = createLiveSpeedHostRegistry();
  const streams: Array<{
    push: (event: unknown) => void;
    close: (error?: Error) => void;
    rejectReady: (error: Error) => void;
    releases: number;
  }> = [];

  const client: Parameters<typeof connectLiveSpeedHost>[0] = {
    rpc: (async () => {
      throw new Error("unexpected rpc");
    }) as PluginClientContext["rpc"],
    subscribe: ((_contract: unknown, _input: unknown, onEvent: (event: unknown) => void, opts?: { onClosed?: (info: { error?: Error }) => void }) => {
      let rejectReady!: (error: Error) => void;
      const ready = new Promise<void>((_resolve, reject) => {
        rejectReady = reject;
      });
      const stream = {
        push: onEvent,
        close: (error?: Error) => opts?.onClosed?.({ error }),
        rejectReady,
        releases: 0,
      };
      streams.push(stream);
      return Object.assign(() => {}, {
        ready,
        release: async () => {
          stream.releases++;
          opts?.onClosed?.({});
        },
      });
    }) as PluginClientContext["subscribe"],
  };

  const dispose = connectLiveSpeedHost(client, {
    registry,
    hostId: "host-dup",
    label: "DupHost",
    retryBaseMs: 100,
    retryMaxMs: 1_000,
  });

  assert.equal(streams.length, 1);
  streams[0]!.rejectReady(new Error("handshake failed"));
  await Promise.resolve();
  await Promise.resolve();
  streams[0]!.close();

  // Status and error must reflect the initial error and NOT be overwritten by onClosed({}).
  assert.equal(registry.read().get("host-dup")?.summaryStatus, "error");
  assert.equal(registry.read().get("host-dup")?.summaryError, "handshake failed");
  assert.equal(streams[0]!.releases, 1);

  // Backoff must only have incremented once (100ms, not 200ms).
  t.mock.timers.tick(99);
  assert.equal(streams.length, 1);
  t.mock.timers.tick(1);
  assert.equal(streams.length, 2);

  streams[1]!.push({ liveRate: 19.5, runningCount: 1, waiting: false });
  assert.equal(registry.read().get("host-dup")?.summaryStatus, "live");
  assert.equal(registry.read().get("host-dup")?.summaryError, null);
  assert.equal(registry.read().get("host-dup")?.summary?.liveRate, 19.5);

  dispose();
});

test("createMultiHostLiveSpeedFeed reconnects failed remote host with exponential backoff without affecting healthy hosts and cleans timers on unsubscribe", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const hostA = makeFakeHostClient({ serverId: "host-a", label: "Alpha" });
  const hostB = makeFakeHostClient({ serverId: "host-b", label: "Beta" });

  let hostCAttempts = 0;
  const hostC = makeFakeHostClient({ serverId: "host-c", label: "Gamma" });
  const hostCSubscribe = ((...args: Parameters<PluginClientContext["subscribe"]>) => {
    hostCAttempts++;
    if (hostCAttempts === 1) throw new Error("sync init failure");
    return hostC.client.subscribe(...args);
  }) as PluginClientContext["subscribe"];

  const feed = createMultiHostLiveSpeedFeed(
    [
      { hostId: "host-a", subscribe: hostA.client.subscribe },
      { hostId: "host-b", subscribe: hostB.client.subscribe },
      { hostId: "host-c", subscribe: hostCSubscribe },
    ],
    30,
    { retryBaseMs: 500, retryMaxMs: 15_000 },
  );

  const unsub = feed.subscribe(() => {});
  assert.equal(hostA.streams.length, 1);
  assert.equal(hostB.streams.length, 1);
  assert.equal(hostCAttempts, 1);
  assert.equal(feed.read().errors.get("host-c"), "sync init failure");

  const snapA = makeLiveSpeedSnapshot({ now: { throughput60s: 10, liveTokPerSec: 20, inputPerMin: 100, activeAgents: 1, waitingAgents: 0, callsPerMin: 1 } });
  const snapB1 = makeLiveSpeedSnapshot({ now: { throughput60s: 15, liveTokPerSec: 30, inputPerMin: 200, activeAgents: 1, waitingAgents: 0, callsPerMin: 2 } });
  const snapB2 = makeLiveSpeedSnapshot({ now: { throughput60s: 25, liveTokPerSec: 45, inputPerMin: 300, activeAgents: 1, waitingAgents: 0, callsPerMin: 3 } });
  const snapC = makeLiveSpeedSnapshot({ now: { throughput60s: 5, liveTokPerSec: 12, inputPerMin: 50, activeAgents: 1, waitingAgents: 0, callsPerMin: 1 } });

  hostA.streams[0]!.push(snapA);
  hostB.streams[0]!.push(snapB1);
  assert.equal(feed.read().snapshots.get("host-a"), snapA);
  assert.equal(feed.read().snapshots.get("host-b"), snapB1);

  // Host B disconnects -> old handle released, snapshot cleared, Host A stays intact.
  hostB.streams[0]!.close(new Error("reset"));
  assert.equal(hostB.streams[0]!.releases, 1);
  assert.equal(feed.read().snapshots.get("host-a"), snapA);
  assert.equal(feed.read().snapshots.has("host-b"), false);
  assert.equal(feed.read().errors.get("host-b"), "reset");

  // At 499ms neither host-b nor host-c has reconnected yet.
  t.mock.timers.tick(499);
  assert.equal(hostB.streams.length, 1);
  assert.equal(hostCAttempts, 1);

  // At 500ms both host-b and host-c reconnect independently; host-a is never disturbed.
  t.mock.timers.tick(1);
  assert.equal(hostA.streams.length, 1);
  assert.equal(hostB.streams.length, 2);
  assert.equal(hostCAttempts, 2);

  hostC.streams[0]!.push(snapC);
  assert.equal(feed.read().snapshots.get("host-c"), snapC);
  assert.equal(feed.read().errors.has("host-c"), false);

  // Second failure on host-b triggers ready.catch + onClosed({}) simultaneously -> single backoff step (1000ms) and error preserved.
  hostB.streams[1]!.rejectReady(new Error("handshake rejected"));
  await Promise.resolve();
  await Promise.resolve();
  hostB.streams[1]!.close();
  assert.equal(hostB.streams[1]!.releases, 1);
  assert.equal(feed.read().errors.get("host-b"), "handshake rejected");

  t.mock.timers.tick(999);
  assert.equal(hostB.streams.length, 2);
  t.mock.timers.tick(1);
  assert.equal(hostB.streams.length, 3);

  // Host B recovers on 3rd attempt -> snapshot restored, error cleared, backoff reset.
  hostB.streams[2]!.push(snapB2);
  assert.equal(feed.read().snapshots.get("host-b"), snapB2);
  assert.equal(feed.read().errors.has("host-b"), false);

  // Disconnect host-b again (backoff reset to 500ms) and unsubscribe before timer fires -> timer must be cleared.
  hostB.streams[2]!.close(new Error("closing before unsub"));
  assert.equal(hostB.streams[2]!.releases, 1);
  unsub();
  assert.equal(hostA.streams[0]!.releases, 1);
  assert.equal(hostC.streams[0]!.releases, 1);
  assert.equal(feed.read().snapshots.size, 0);
  assert.equal(feed.read().errors.size, 0);

  t.mock.timers.tick(30_000);
  assert.equal(hostB.streams.length, 3);
  assert.equal(hostA.streams.length, 1);
});

// ============================================================================
// 2. Sidebar Summary Aggregation Tests
// ============================================================================

test("aggregateSidebarSummary sums multi-host rates, isolates errors/offline hosts, and preserves single-host behavior", () => {
  const registry = createLiveSpeedHostRegistry();
  const a = makeFakeHostClient({ serverId: "h1", label: "Alpha" });
  const b = makeFakeHostClient({ serverId: "h2", label: "Beta" });
  const c = makeFakeHostClient({ serverId: "h3", label: "Gamma" });

  const stopA = connectLiveSpeedHost(a.client, { registry, hostId: "h1", label: "Alpha" });
  const stopB = connectLiveSpeedHost(b.client, { registry, hostId: "h2", label: "Beta" });
  const stopC = connectLiveSpeedHost(c.client, { registry, hostId: "h3", label: "Gamma" });

  a.streams[0]!.push({ liveRate: 24.4, runningCount: 2, waiting: false });
  b.streams[0]!.push({ liveRate: 13.1, runningCount: 1, waiting: true });
  c.streams[0]!.push({ liveRate: 99.0, runningCount: 5, waiting: false });

  const hosts: PluginHostSummary[] = [
    { serverId: "h1", label: "Alpha", status: "online" },
    { serverId: "h2", label: "Beta", status: "online" },
    { serverId: "h3", label: "Gamma", status: "offline" },
  ];

  // Offline host h3 is excluded; h1 + h2 are summed.
  const multi = aggregateSidebarSummary({
    hosts,
    registry: registry.read(),
    currentHostId: "h1",
  });
  assert.deepEqual(multi, {
    liveRate: 37.5,
    runningCount: 3,
    waiting: true,
    hasLiveSource: true,
    allErrored: false,
    hostItems: [
      { hostId: "h1", label: "Alpha", shortTag: "A", liveRate: 24.4, runningCount: 2, waiting: false },
      { hostId: "h2", label: "Beta", shortTag: "B", liveRate: 13.1, runningCount: 1, waiting: true },
    ],
  });

  // If h2 errors, h1 still reports cleanly!
  b.streams[0]!.close(new Error("boom"));
  const degraded = aggregateSidebarSummary({
    hosts,
    registry: registry.read(),
    currentHostId: "h1",
  });
  assert.deepEqual(degraded, {
    liveRate: 24.4,
    runningCount: 2,
    waiting: false,
    hasLiveSource: true,
    allErrored: false,
    hostItems: [
      { hostId: "h1", label: "Alpha", shortTag: "A", liveRate: 24.4, runningCount: 2, waiting: false },
    ],
  });

  // If all online hosts error, allErrored is true.
  a.streams[0]!.close(new Error("boom2"));
  const allErr = aggregateSidebarSummary({
    hosts,
    registry: registry.read(),
    currentHostId: "h1",
  });
  assert.equal(allErr.allErrored, true);
  assert.equal(allErr.liveRate, 0);
  assert.deepEqual(allErr.hostItems, []);

  // Single-host mode falls back cleanly when registry does not contain the host yet.
  const singleFallback = aggregateSidebarSummary({
    hosts: [{ serverId: "solo", label: "Solo", status: "online" }],
    registry: registry.read(),
    currentHostId: "solo",
    fallbackSummary: { liveRate: 12.3, runningCount: 1, waiting: true },
    fallbackStatus: "live",
  });
  assert.deepEqual(singleFallback, {
    liveRate: 12.3,
    runningCount: 1,
    waiting: true,
    hasLiveSource: true,
    allErrored: false,
    hostItems: [
      { hostId: "solo", label: "Solo", shortTag: "S", liveRate: 12.3, runningCount: 1, waiting: true },
    ],
  });

  stopA();
  stopB();
  stopC();
});

// ============================================================================
// 3. Pure Merge Math Tests
// ============================================================================

test("mergeObservatoryStats merges metrics, calendar, punchcard, streaks, breakdowns, tools, and preserves hostId on scopes/records", () => {
  const empty = observatoryShared.emptyStatsMetrics();
  const snapA = makeStatsSnapshot({
    generatedAt: "2026-05-15T12:00:00.000Z",
    observedSince: "2026-05-03T00:00:00.000Z",
    contentSince: "2026-05-04T00:00:00.000Z",
    directoryTruncated: false,
    totals: { ...empty, sessions: 5, turns: 20, completed: 18, failed: 2, runMs: 60_000, runSamples: 20, busyMs: 40_000, peakParallel: 2, toolCalls: 30, linesAdded: 100 },
    previous: { ...empty, sessions: 3, turns: 10 },
    allTime: { ...empty, sessions: 50, turns: 200 },
    daily: [
      { ...empty, day: "2026-05-14", sessions: 2, turns: 8 },
      { ...empty, day: "2026-05-15", sessions: 3, turns: 12 },
    ],
    calendar: { start: "2026-05-12", sessions: [1, 0, 2, 3], turns: [2, 0, 8, 12] },
    punchcard: {
      sessions: Object.assign(Array(168).fill(0), { 10: 2 }),
      turns: Object.assign(Array(168).fill(0), { 10: 7 }),
    },
    streak: { current: 2, longest: 4, longestEnd: "2026-05-10", activeDays: 2, activeDaysAllTime: 10 },
    records: {
      busiestDay: { day: "2026-05-15", sessions: 3, turns: 12 },
      longestTurn: { ms: 90_000, agentId: "ag-a1", title: "Alpha Long", model: "gpt-5", at: "2026-05-15T10:00:00.000Z" },
      peakParallel: { count: 2, at: "2026-05-15T10:00:00.000Z" },
      busiestSession: { agentId: "ag-a2", title: "Alpha Chatty", turns: 15 },
    },
    scopes: [
      { id: "ag-a1", title: "Running A", scope: "running" },
      { id: "ag-a2", title: "Approval A", scope: "approval" },
    ],
    live: { open: 4, running: 1, approvals: 1, unread: 1, idle: 1 },
    subagents: { parents: 2, children: 5, maxFanout: 3, maxDepth: 2 },
    models: [
      { ...empty, key: "gpt-5", label: "gpt-5", vendor: "openai", turns: 20, sessions: 5, activeDays: 2, lastActiveAt: "2026-05-15T11:00:00.000Z", running: 1, open: 2, contextUsed: 1000, contextMax: 10000 },
    ],
    tools: [{ name: "bash", kind: "shell", calls: 20, failures: 1 }],
    toolKinds: [{ name: "shell", kind: "shell", calls: 20, failures: 1 }],
  });

  const snapB = makeStatsSnapshot({
    generatedAt: "2026-05-15T12:05:00.000Z",
    observedSince: "2026-05-01T00:00:00.000Z",
    contentSince: "2026-05-05T00:00:00.000Z",
    directoryTruncated: true,
    totals: { ...empty, sessions: 7, turns: 30, completed: 29, failed: 1, runMs: 90_000, runSamples: 30, busyMs: 50_000, peakParallel: 4, toolCalls: 45, linesAdded: 250 },
    previous: { ...empty, sessions: 4, turns: 15 },
    allTime: { ...empty, sessions: 80, turns: 300 },
    daily: [
      { ...empty, day: "2026-05-13", sessions: 4, turns: 10 },
      { ...empty, day: "2026-05-15", sessions: 3, turns: 20 },
    ],
    // Note: active on 2026-05-13 fills the gap in Host A's calendar -> streak becomes 4 consecutive days (May 12..15)!
    calendar: { start: "2026-05-12", sessions: [0, 4, 0, 3], turns: [0, 10, 0, 20] },
    punchcard: {
      sessions: Object.assign(Array(168).fill(0), { 10: 3, 25: 1 }),
      turns: Object.assign(Array(168).fill(0), { 10: 8, 25: 5 }),
    },
    streak: { current: 1, longest: 2, longestEnd: "2026-05-13", activeDays: 2, activeDaysAllTime: 8 },
    records: {
      busiestDay: { day: "2026-05-15", sessions: 3, turns: 20 },
      longestTurn: { ms: 120_000, agentId: "ag-b1", title: "Beta Longer", model: "claude-opus", at: "2026-05-15T11:00:00.000Z" },
      peakParallel: { count: 4, at: "2026-05-15T11:30:00.000Z" },
      busiestSession: { agentId: "ag-b2", title: "Beta Small", turns: 10 },
    },
    scopes: [{ id: "ag-b1", title: "Running B", scope: "running" }],
    live: { open: 6, running: 2, approvals: 0, unread: 2, idle: 2 },
    subagents: { parents: 3, children: 8, maxFanout: 5, maxDepth: 1 },
    models: [
      { ...empty, key: "gpt-5", label: "gpt-5", vendor: "openai", turns: 10, sessions: 2, activeDays: 3, lastActiveAt: "2026-05-15T12:00:00.000Z", running: 1, open: 3, contextUsed: 2000, contextMax: 10000 },
      { ...empty, key: "claude-opus", label: "claude-opus", vendor: "anthropic", turns: 20, sessions: 5, activeDays: 2, lastActiveAt: "2026-05-15T11:00:00.000Z", running: 0, open: 1, contextUsed: null, contextMax: null },
    ],
    tools: [
      { name: "bash", kind: "shell", calls: 15, failures: 2 },
      { name: "edit_file", kind: "edit", calls: 30, failures: 0 },
    ],
    toolKinds: [
      { name: "shell", kind: "shell", calls: 15, failures: 2 },
      { name: "edit", kind: "edit", calls: 30, failures: 0 },
    ],
  });

  const merged = mergeObservatoryStats([
    { hostId: "host-a", hostLabel: "Alpha", snapshot: snapA },
    { hostId: "host-b", hostLabel: "Beta", snapshot: snapB },
  ])!;

  assert.equal(merged.generatedAt, "2026-05-15T12:05:00.000Z");
  assert.equal(merged.observedSince, "2026-05-01T00:00:00.000Z");
  assert.equal(merged.contentSince, "2026-05-04T00:00:00.000Z");
  assert.equal(merged.directoryTruncated, true);

  assert.equal(merged.totals.sessions, 12);
  assert.equal(merged.totals.turns, 50);
  assert.equal(merged.totals.peakParallel, 4);
  assert.equal(merged.previous.turns, 25);
  assert.equal(merged.allTime.sessions, 130);

  // Daily merged on May 15
  assert.equal(merged.daily.find((d) => d.day === "2026-05-15")?.turns, 32);
  // Calendar merged: May 12..15 all active -> current streak = 4!
  assert.deepEqual(merged.calendar.sessions, [1, 4, 2, 6]);
  assert.deepEqual(merged.calendar.turns, [2, 10, 8, 32]);
  assert.equal(merged.streak.current, 4);
  assert.equal(merged.streak.longest, 4);

  // Punchcard summed
  assert.equal(merged.punchcard.sessions[10], 5);
  assert.equal(merged.punchcard.turns[10], 15);
  assert.equal(merged.punchcard.turns[25], 5);

  // Live & subagents
  assert.deepEqual(merged.live, { open: 10, running: 3, approvals: 1, unread: 3, idle: 3 });
  assert.deepEqual(merged.subagents, { parents: 5, children: 13, maxFanout: 5, maxDepth: 2 });

  // Records preserve host provenance & recompute busiestDay
  assert.deepEqual(merged.records.busiestDay, { day: "2026-05-15", sessions: 6, turns: 32 });
  assert.equal(merged.records.longestTurn?.agentId, "ag-b1");
  assert.equal(merged.records.longestTurn?.hostId, "host-b");
  assert.equal(merged.records.longestTurn?.hostLabel, "Beta");
  assert.equal(merged.records.busiestSession?.agentId, "ag-a2");
  assert.equal(merged.records.busiestSession?.hostId, "host-a");
  assert.equal(merged.records.peakParallel?.count, 4);
  assert.equal(merged.records.peakParallel?.hostId, "host-b");

  // Scopes preserve host provenance
  assert.deepEqual(
    merged.scopes.map((s) => [s.scope, s.id, s.hostId, s.hostLabel]),
    [
      ["running", "ag-a1", "host-a", "Alpha"],
      ["running", "ag-b1", "host-b", "Beta"],
      ["approval", "ag-a2", "host-a", "Alpha"],
    ],
  );

  // Breakdowns & tools merged
  const gpt5 = merged.models.find((m) => m.key === "gpt-5")!;
  assert.equal(gpt5.turns, 30);
  assert.equal(gpt5.running, 2);
  assert.equal(gpt5.open, 5);
  assert.equal(gpt5.activeDays, 3);
  assert.equal(gpt5.contextUsed, 3000);
  assert.equal(gpt5.contextMax, 20000);
  assert.equal(merged.tools[0]?.name, "bash");
  assert.equal(merged.tools[0]?.calls, 35);
  assert.equal(merged.tools[0]?.failures, 3);
  assert.equal(merged.toolKinds.find((k) => k.kind === "shell")?.calls, 35);
  assert.equal(merged.toolKinds.find((k) => k.kind === "edit")?.calls, 30);
});

test("mergeTokenStats merges counts, daily, hourly, breakdowns, top sessions with hostId, speed, and coverage", () => {
  const empty = tokenShared.emptyTokenCounts();
  const snapA = makeTokenSnapshot({
    generatedAt: 1000,
    totals: { ...empty, calls: 10, input: 1000, cacheRead: 2000, output: 500, reasoning: 100, genMs: 10_000, genOutput: 400 },
    previous: { ...empty, calls: 5, output: 200 },
    allTime: { ...empty, calls: 100, output: 5000 },
    daily: [{ ...empty, day: "2026-05-15", input: 1000, output: 500, calls: 10 }],
    hours: Object.assign(Array(24).fill(0), { 9: 1500 }),
    models: [{ ...empty, key: "gpt-5", label: "gpt-5", vendor: "openai", input: 1000, output: 500, sessions: 2, lastAt: 900 }],
    sessions: [
      { ...empty, sessionId: "s-1", source: "codex", model: "gpt-5", project: "repo-a", agentId: "ag-a", title: "Session A", input: 1000, output: 500, firstAt: 100, lastAt: 900, subagentCalls: 1 },
    ],
    records: {
      peakDay: { day: "2026-05-15", total: 1500 },
      fastest: { tps: 50, model: "gpt-5", at: 800, output: 200 },
      biggest: { output: 400, model: "gpt-5", at: 850 },
    },
    speed: { p50: 40, p90: 80 },
    paseoShare: 1.0,
    coverage: {
      earliestAt: 500,
      latestAt: 900,
      backfill: { status: "complete", files: 10, filesDone: 10, bytes: 1000, bytesDone: 1000 },
      roots: [{ source: "codex", path: "/a", archived: false, files: 10, error: null }],
    },
  });

  const snapB = makeTokenSnapshot({
    generatedAt: 2000,
    totals: { ...empty, calls: 20, input: 3000, cacheRead: 1000, output: 1500, reasoning: 300, genMs: 15_000, genOutput: 1200 },
    previous: { ...empty, calls: 15, output: 600 },
    allTime: { ...empty, calls: 200, output: 9000 },
    daily: [{ ...empty, day: "2026-05-15", input: 3000, output: 1500, calls: 20 }],
    hours: Object.assign(Array(24).fill(0), { 9: 2500, 14: 2000 }),
    models: [{ ...empty, key: "gpt-5", label: "gpt-5", vendor: "openai", input: 3000, output: 1500, sessions: 4, lastAt: 1900 }],
    sessions: [
      { ...empty, sessionId: "s-1", source: "codex", model: "gpt-5", project: "repo-b", agentId: "ag-b", title: "Session B", input: 3000, output: 1500, firstAt: 200, lastAt: 1900, subagentCalls: 2 },
    ],
    records: {
      peakDay: { day: "2026-05-15", total: 4500 },
      fastest: { tps: 90, model: "claude-opus", at: 1800, output: 300 },
      biggest: { output: 900, model: "claude-opus", at: 1850 },
    },
    speed: { p50: 80, p90: 120 },
    paseoShare: 0.5,
    coverage: {
      earliestAt: 300,
      latestAt: 1900,
      backfill: { status: "scanning", files: 20, filesDone: 10, bytes: 2000, bytesDone: 1000 },
      roots: [{ source: "claude", path: "/b", archived: false, files: 20, error: null }],
    },
  });

  const merged = mergeTokenStats([
    { hostId: "host-a", hostLabel: "Alpha", snapshot: snapA },
    { hostId: "host-b", hostLabel: "Beta", snapshot: snapB },
  ])!;

  assert.equal(merged.totals.calls, 30);
  assert.equal(merged.totals.output, 2000);
  assert.equal(merged.totals.reasoning, 400);
  assert.equal(merged.previous.output, 800);
  assert.equal(merged.allTime.output, 14000);
  assert.equal(merged.hours[9], 4000);
  assert.equal(merged.hours[14], 2000);

  // Peak day recomputed from summed daily (1500 + 4500 = 6000)
  assert.deepEqual(merged.records.peakDay, { day: "2026-05-15", total: 6000 });
  assert.equal(merged.records.fastest?.tps, 90);
  assert.equal(merged.records.biggest?.output, 900);

  // Top sessions sorted descending by total and preserve hostId even when sessionId collides
  assert.equal(merged.sessions.length, 2);
  assert.equal(merged.sessions[0]?.agentId, "ag-b");
  assert.equal(merged.sessions[0]?.hostId, "host-b");
  assert.equal(merged.sessions[1]?.agentId, "ag-a");
  assert.equal(merged.sessions[1]?.hostId, "host-a");

  // Weighted speed: (40*400 + 80*1200) / 1600 = 70
  assert.equal(merged.speed.p50, 70);
  assert.equal(merged.coverage.backfill.status, "scanning");
  assert.equal(merged.coverage.backfill.files, 30);
  assert.equal(merged.coverage.earliestAt, 300);
  assert.equal(merged.coverage.latestAt, 1900);
  assert.equal(merged.coverage.roots.length, 2);
});

test("mergeLiveSpeedSnapshots aligns buckets, sums simultaneous peak, tags agents with hostId, and avoids key collisions", () => {
  const t0 = 1_750_000_000_000;
  const snapA = makeLiveSpeedSnapshot({
    generatedAt: t0 + 20_000,
    startAt: t0,
    buckets: [
      { at: t0, outputTokens: 300, measuredTokens: 300, arrivalTokens: 0, byProvider: { codex: 300 }, calls: 2, callsByProvider: { codex: 2 } },
      { at: t0 + 10_000, outputTokens: 100, measuredTokens: 100, arrivalTokens: 50, byProvider: { codex: 100 }, calls: 1, callsByProvider: { codex: 1 } },
    ],
    now: { throughput60s: 20, liveTokPerSec: 30, inputPerMin: 5000, activeAgents: 1, waitingAgents: 0, callsPerMin: 3 },
    peak: { outputPerSec: 30, at: t0 },
    providers: [{ provider: "codex", source: "live-stream", throughput60s: 20, liveTokPerSec: 30, inputPerMin: 5000, callsPerMin: 3, outputWindow: 400, callsWindow: 3, activeAgents: 1, avgDecodeTokPerSec: 30 }],
    agents: [makeLiveAgent({ key: "same-key", agentId: "ag-a", title: "A Agent", liveTokPerSec: 30, lastActiveAt: t0 + 19_000, lastOutputAt: t0 + 19_000 })],
    calibrations: { "gpt-5": 3.8 },
  });

  const snapB = makeLiveSpeedSnapshot({
    generatedAt: t0 + 20_000,
    startAt: t0,
    buckets: [
      { at: t0, outputTokens: 400, measuredTokens: 400, arrivalTokens: 0, byProvider: { claude: 400 }, calls: 3, callsByProvider: { claude: 3 } },
    ],
    now: { throughput60s: 35, liveTokPerSec: 40, inputPerMin: 8000, activeAgents: 1, waitingAgents: 1, callsPerMin: 4 },
    peak: { outputPerSec: 40, at: t0 },
    providers: [{ provider: "codex", source: "native-log", throughput60s: 15, liveTokPerSec: 10, inputPerMin: 2000, callsPerMin: 2, outputWindow: 400, callsWindow: 2, activeAgents: 1, avgDecodeTokPerSec: 50 }],
    agents: [makeLiveAgent({ key: "same-key", agentId: "ag-b", title: "B Agent", liveTokPerSec: 40, lastActiveAt: t0 + 19_500, lastOutputAt: t0 + 19_500 })],
    calibrations: { "gpt-5": 4.2 },
  });

  const merged = mergeLiveSpeedSnapshots([
    { hostId: "host-a", hostLabel: "Alpha", snapshot: snapA },
    { hostId: "host-b", hostLabel: "Beta", snapshot: snapB },
  ])!;

  assert.equal(merged.now.liveTokPerSec, 70);
  assert.equal(merged.now.activeAgents, 2);
  assert.equal(merged.now.waitingAgents, 1);
  // Simultaneous bucket at t0: (300 + 400) / 10s = 70 tok/s peak!
  assert.deepEqual(merged.peak, { outputPerSec: 70, at: t0 });
  // Agents have distinct composite keys and are sorted by rate desc (B=40 before A=30)
  assert.equal(merged.agents.length, 2);
  assert.equal(merged.agents[0]?.key, "host-b:same-key");
  assert.equal(merged.agents[0]?.hostId, "host-b");
  assert.equal(merged.agents[0]?.hostLabel, "Beta");
  assert.equal(merged.agents[1]?.key, "host-a:same-key");
  assert.equal(merged.agents[1]?.hostId, "host-a");
  // Calibrations prefixed per host so they don't overwrite each other
  assert.equal(merged.calibrations["Alpha · gpt-5"], 3.8);
  assert.equal(merged.calibrations["Beta · gpt-5"], 4.2);
  // Providers merged (weighted decode avg = (30*400 + 50*400)/800 = 40)
  assert.equal(merged.providers[0]?.avgDecodeTokPerSec, 40);
  assert.equal(merged.providers[0]?.source, "live-stream");
});

test("mixed host versions display and sum fast live, decode and rolling rates without clipping", () => {
  const legacy = makeLiveSpeedSnapshot({
    now: { ...makeLiveSpeedSnapshot().now, liveTokPerSec: 3_100, activeAgents: 2 },
    agents: [
      makeLiveAgent({ key: "live", agentId: "live", liveTokPerSec: 3_100, decodeTokPerSec: 2_500 }),
      makeLiveAgent({ key: "decode", agentId: "decode", liveTokPerSec: null, decodeTokPerSec: 1_400 }),
    ],
  });
  const rolling = makeLiveSpeedSnapshot({
    now: { ...legacy.now, output10s: 21_000, liveTokPerSec: 2_100, activeAgents: 1 },
    agents: [makeLiveAgent({ key: "rolling", output10s: 21_000, liveTokPerSec: 2_100 })],
  });
  const merged = mergeLiveSpeedSnapshots([
    { hostId: "a", snapshot: legacy },
    { hostId: "b", snapshot: rolling },
  ])!;
  assert.deepEqual(merged.agents.map(agent => liveSpeedShared.resolveAgentDisplayRate(agent, merged.generatedAt)), [
    { rate: 3_100, mode: "live" },
    { rate: 2_100, mode: "live" },
    { rate: 1_400, mode: "decode" },
  ]);
  assert.equal(merged.now.output10s, 66_000);
  assert.deepEqual(liveSpeedShared.resolveHeadlineRate(merged), { rate: 6_600, mode: "live" });
  assert.equal(liveSpeedShared.resolveAgentDisplayRate(legacy.agents[0]!, legacy.generatedAt + 7_000).rate, 0);
  const { renderer, load } = createUiTestHarness({});
  const { LiveRateCard } = load("live-speed/live-rate");
  const card = renderer.render(renderer.reactRuntime.jsx(LiveRateCard, {
    theme: lightTheme, snapshot: merged, windowMinutes: 30, onWindow: () => {}, onOpenAgent: () => {},
  }));
  assert.match(collectText(card), /近 10 秒.*6,600.*3,100.*2,100.*1,400/s);
});

test("M3 stale-host deadline wakes a silent subscription once and cleans up on replacement", (t) => {
  const now = 1_750_000_100_000;
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now });
  const clock = hostRegistry.liveExpiry(now + liveSpeedShared.LIVE_HOST_STALE_MS + 1);
  let wakes = 0;
  const release = clock.subscribe(() => { wakes++; });
  const cancelled = clock.subscribe(() => assert.fail("replaced timer fired"));
  cancelled();
  t.mock.timers.tick(15_000);
  assert.equal(wakes, 0);
  assert.equal(clock.read(), false);
  t.mock.timers.tick(1);
  assert.equal(wakes, 1);
  assert.equal(clock.read(), true);
  t.mock.timers.tick(20_000);
  assert.equal(wakes, 1);
  release();
});

test("M3 sidebar expires by local receipt time, deduplicates IDs and cannot revive closed fallback", (t) => {
  const base = 1_750_000_100_000;
  t.mock.timers.enable({ apis: ["Date"], now: base });
  const registry = createLiveSpeedHostRegistry();
  const a = makeFakeHostClient({ serverId: "a" });
  const b = makeFakeHostClient({ serverId: "b" });
  t.after(connectLiveSpeedHost(a.client, { registry, hostId: "a" }));
  t.after(connectLiveSpeedHost(b.client, { registry, hostId: "b" }));
  const hosts: PluginHostSummary[] = ["a", "b", "a"].map(serverId => ({ serverId, label: serverId, status: "online" }));
  const summary = { liveRate: 10.1, runningCount: 2, waiting: true };
  const read = () => aggregateSidebarSummary({ hosts, registry: registry.read(), currentHostId: "a" });
  a.streams[0]!.push(summary);
  t.mock.timers.tick(15_000);
  b.streams[0]!.push({ liveRate: 21.2, runningCount: 1, waiting: false });
  assert.equal(registry.read().get("a")?.summaryReceivedAt, base);
  assert.equal(read().liveRate, 31.3);
  assert.equal(read().runningCount, 3);
  t.mock.timers.tick(1);
  assert.equal(read().liveRate, 21.2);
  assert.equal(read().runningCount, 1);
  assert.equal(read().waiting, false);
  assert.deepEqual(read().hostItems.map(h => h.hostId), ["b"]);
  const fallback = { hosts: hosts.slice(0, 1), registry: new Map(), currentHostId: "a", fallbackSummary: summary };
  assert.equal(aggregateSidebarSummary({ ...fallback, fallbackStatus: "live", fallbackReceivedAt: base }).liveRate, 0);
  assert.equal(aggregateSidebarSummary({ ...fallback, fallbackStatus: "closed", fallbackReceivedAt: Date.now() }).liveRate, 0);
  a.streams[0]!.push(summary);
  assert.equal(read().liveRate, 31.3);
});

test("M3 multi-host windows sum integer tokens once, clock skew cannot keep stale output alive", () => {
  const base = 1_750_000_100_000;
  const counters = { output10s: 2, output60s: 2, throughput60s: 0, liveTokPerSec: 0.2, activeAgents: 1,
    callsPerMin: 1, inputPerMin: 0 };
  const snapshot = makeLiveSpeedSnapshot({
    generatedAt: base + 60_000,
    now: { ...counters, waitingAgents: 0 },
    providers: [{ ...counters, provider: "codex", source: "native-log", callsWindow: 1, outputWindow: 2,
      avgDecodeTokPerSec: 300 }],
    agents: [makeLiveAgent({ output10s: 2, output60s: 2, status: "running", lastOutputAt: base + 60_000,
      liveTokPerSec: 0.2, decodeTokPerSec: 300 })],
  });
  const events = [
    { hostId: "a", snapshot, receivedAt: base },
    { hostId: "a", snapshot: makeLiveSpeedSnapshot(), receivedAt: base - 1 },
    { hostId: "b", snapshot: { ...snapshot, generatedAt: base - 60_000 }, receivedAt: base + 15_000 },
  ];
  const both = mergeLiveSpeedSnapshots(events, { now: base + 15_000 })!;
  assert.equal(both.agents.length, 2);
  assert.equal(both.now.output60s, 4);
  assert.equal(both.now.throughput60s, 0.1);
  assert.equal(both.providers[0]!.throughput60s, 0.1);
  assert.equal(both.providers[0]!.output10s, 4);
  assert.equal(liveSpeedShared.resolveHeadlineRate(both).rate, 0.4);
  const one = mergeLiveSpeedSnapshots(events, { now: base + 15_001 })!;
  assert.equal(one.now.activeAgents, 1);
  assert.equal(one.now.output10s, 2);
  assert.equal(one.providers[0]!.liveTokPerSec, 0.2);
  assert.equal(one.providers[0]!.outputWindow, 4);
  const stale = one.agents.find(a => a.hostId === "a")!;
  assert.equal(stale.status, "idle");
  assert.equal(liveSpeedShared.resolveAgentDisplayRate(stale, one.generatedAt).rate, 0);
  assert.equal(liveSpeedShared.resolveHeadlineRate(one).rate, 0.2);
  const silent = mergeLiveSpeedSnapshots(events, { now: base + 30_001 })!;
  assert.equal(silent.now.activeAgents, 0);
  assert.equal(silent.now.throughput60s, 0);
  assert.equal(liveSpeedShared.resolveHeadlineRate(silent).rate, 0);
  assert.equal(liveSpeedShared.resolveHeadlineRate({ ...snapshot, now: { ...snapshot.now, output10s: 0 } }).rate, 0);
});

test("mergeLiveSpeedSnapshots normalizes agent timestamps across 8s clock skew and staggered ticks without dropping active rates", () => {
  const baseT = 1_750_000_100_000;

  // 1. 8s cross-host clock skew: Host A is 8s behind Host B.
  const skewMerged = mergeLiveSpeedSnapshots([
    {
      hostId: "host-a",
      hostLabel: "Alpha",
      snapshot: makeLiveSpeedSnapshot({
        generatedAt: baseT,
        now: { throughput60s: 35, liveTokPerSec: 40, inputPerMin: 2000, activeAgents: 1, waitingAgents: 0, callsPerMin: 2 },
        agents: [
          makeLiveAgent({
            key: "ag-active",
            agentId: "ag-active",
            title: "Active Slow Clock",
            status: "running",
            waiting: null,
            liveTokPerSec: 40,
            lastOutputAt: baseT - 1_000,
            lastActiveAt: baseT - 1_000,
          }),
          makeLiveAgent({
            key: "ag-no-output-ts",
            agentId: "ag-no-output-ts",
            title: "Fallback ActiveAt",
            status: "running",
            waiting: null,
            liveTokPerSec: 18,
            lastOutputAt: undefined,
            lastActiveAt: baseT - 2_000,
          }),
          makeLiveAgent({
            key: "ag-stale",
            agentId: "ag-stale",
            title: "Genuinely Timed Out",
            status: "running",
            waiting: null,
            liveTokPerSec: 25,
            lastOutputAt: baseT - 7_000,
            lastActiveAt: baseT - 7_000,
          }),
          makeLiveAgent({
            key: "ag-null-output",
            agentId: "ag-null-output",
            title: "Null OutputAt",
            status: "running",
            waiting: null,
            liveTokPerSec: 15,
            lastOutputAt: null,
            lastActiveAt: baseT - 1_000,
          }),
        ],
      }),
    },
    {
      hostId: "host-b",
      hostLabel: "Beta",
      snapshot: makeLiveSpeedSnapshot({
        generatedAt: baseT + 8_000,
        now: { throughput60s: 0, liveTokPerSec: 0, inputPerMin: 0, activeAgents: 0, waitingAgents: 0, callsPerMin: 0 },
        agents: [],
      }),
    },
  ])!;

  assert.equal(skewMerged.generatedAt, baseT + 8_000);
  const activeAgent = skewMerged.agents.find((a) => a.agentId === "ag-active")!;
  const fallbackAgent = skewMerged.agents.find((a) => a.agentId === "ag-no-output-ts")!;
  const staleAgent = skewMerged.agents.find((a) => a.agentId === "ag-stale")!;
  const nullOutputAgent = skewMerged.agents.find((a) => a.agentId === "ag-null-output")!;

  assert.deepEqual(liveSpeedShared.resolveAgentDisplayRate(activeAgent, skewMerged.generatedAt), { rate: 40, mode: "live" });
  assert.equal(liveSpeedShared.isAgentActivelyOutputting(activeAgent, skewMerged.generatedAt), true);
  assert.deepEqual(liveSpeedShared.resolveAgentDisplayRate(fallbackAgent, skewMerged.generatedAt), { rate: 18, mode: "live" });
  assert.equal(liveSpeedShared.isAgentActivelyOutputting(fallbackAgent, skewMerged.generatedAt), true);
  assert.deepEqual(liveSpeedShared.resolveAgentDisplayRate(staleAgent, skewMerged.generatedAt), { rate: 0, mode: "idle" });
  assert.equal(nullOutputAgent.lastOutputAt, null);
  assert.deepEqual(liveSpeedShared.resolveAgentDisplayRate(nullOutputAgent, skewMerged.generatedAt), { rate: 0, mode: "idle" });
  assert.deepEqual(liveSpeedShared.resolveHeadlineRate(skewMerged), { rate: 58, mode: "live" });
  assert.equal(skewMerged.agents[0]?.agentId, "ag-active");

  // Verify downstream HeroSummaryCard classifies active slow-clock agents as outputting (not merely running).
  const { renderer, load } = createUiTestHarness({});
  const { HeroSummaryCard } = load("live-speed/token-sections");
  const heroTree = renderer.render(
    renderer.reactRuntime.jsx(HeroSummaryCard, {
      theme: lightTheme,
      tokenStats: makeTokenSnapshot(),
      live: skewMerged,
      compact: false,
    }),
  );
  assert.match(collectText(heroTree), /2 个会话输出中/);

  // 2. Staggered tick without clock skew: Host A agent at 3.5s age, Host B ticks 2.6s later (raw delta 6.1s > 6s).
  const staggerMerged = mergeLiveSpeedSnapshots([
    {
      hostId: "host-a",
      hostLabel: "Alpha",
      snapshot: makeLiveSpeedSnapshot({
        generatedAt: baseT,
        now: { throughput60s: 28, liveTokPerSec: 32, inputPerMin: 1000, activeAgents: 1, waitingAgents: 0, callsPerMin: 1 },
        agents: [
          makeLiveAgent({
            key: "ag-stagger",
            agentId: "ag-stagger",
            status: "running",
            waiting: null,
            liveTokPerSec: 32,
            lastOutputAt: baseT - 3_500,
            lastActiveAt: baseT - 3_500,
          }),
        ],
      }),
    },
    {
      hostId: "host-b",
      hostLabel: "Beta",
      snapshot: makeLiveSpeedSnapshot({
        generatedAt: baseT + 2_600,
        now: { throughput60s: 0, liveTokPerSec: 0, inputPerMin: 0, activeAgents: 0, waitingAgents: 0, callsPerMin: 0 },
        agents: [],
      }),
    },
  ])!;

  assert.equal(staggerMerged.generatedAt, baseT + 2_600);
  assert.deepEqual(
    liveSpeedShared.resolveAgentDisplayRate(staggerMerged.agents[0]!, staggerMerged.generatedAt),
    { rate: 32, mode: "live" },
  );
  assert.equal(liveSpeedShared.isAgentActivelyOutputting(staggerMerged.agents[0]!, staggerMerged.generatedAt), true);
});

function quotaInput(
  hostId: string,
  account: Partial<import("../../shared/quota").QuotaAccount> = {},
  error: string | null = null,
): import("./multi-host").HostQuotaSnapshot {
  return {
    hostId,
    hostLabel: hostId.toUpperCase(),
    snapshot: {
      generatedAt: Date.now(),
      refreshing: false,
      error,
      accounts: [{
        key: "codex-1",
        providerId: "codex",
        source: "Codex",
        maskedAccount: "a***@x",
        plan: "Pro",
        status: "available",
        fetchedAt: 100,
        windows: [makeQuotaWindow({ readingAt: 100 })],
        ...account,
      }],
    },
  };
}

test("mergeQuotaSnapshots takes the newest complete available reading and fills missing windows from healthy hosts", () => {
  const extra = makeQuotaWindow({ id: "extra", readingAt: 100 });
  const latest = makeQuotaWindow({
    readingAt: 200, usedPct: 95, tone: "danger", pace: 0.9, alarm: true,
    ahead: true, projectedDepleteAt: 400,
  });
  const failed = quotaInput("d", {
    fetchedAt: 400,
    windows: [makeQuotaWindow({ id: "failed", readingAt: 400 })],
  }, "timeout");
  const unavailable = quotaInput("c", { status: "unavailable", fetchedAt: 300 });
  const inputs = [
    quotaInput("a", { fetchedAt: null, windows: [makeQuotaWindow({ readingAt: 100 }), extra] }),
    quotaInput("b", { fetchedAt: null, windows: [latest] }),
    unavailable,
    failed,
  ];
  const merged = mergeQuotaSnapshots(inputs)!;
  assert.equal(merged.accounts.length, 1);
  assert.equal(merged.accounts[0]?.status, "available");
  assert.deepEqual(merged.accounts[0]?.windows, [latest, extra]);
  assert.equal(merged.accounts[0]?.hostId, "b");
  assert.equal(merged.error, null);
  assert.deepEqual(merged.hostErrors, [{ hostId: "d", hostLabel: "D", error: "timeout" }]);
  const allFailed = mergeQuotaSnapshots([quotaInput("a", { windows: [extra] }, "503"), failed])!;
  assert.equal(allFailed.accounts.length, 1);
  assert.equal(allFailed.accounts[0]?.status, "error");
  assert.deepEqual(allFailed.accounts[0]?.windows, failed.snapshot.accounts[0]?.windows);
  assert.equal(allFailed.error, "A：503；D：timeout");
});

test("mergeQuotaSnapshots keeps cached windows when a newer failed host has no cache", () => {
  const cached = makeQuotaWindow({ readingAt: 100 });
  const merged = mergeQuotaSnapshots([
    quotaInput("a", { windows: [cached] }, "timeout"),
    quotaInput("b", { status: "error", fetchedAt: 200, windows: [] }),
  ])!;

  assert.equal(merged.accounts.length, 1);
  assert.equal(merged.accounts[0]?.status, "error");
  assert.deepEqual(merged.accounts[0]?.windows, [cached]);
});

test("mergeQuotaSnapshots labels accounts per host and isolates single-host errors without poisoning healthy hosts", () => {
  const now = 1_750_000_000_000;
  const merged = mergeQuotaSnapshots([
    {
      hostId: "host-a",
      hostLabel: "Alpha",
      snapshot: {
        generatedAt: now,
        refreshing: false,
        error: "timeout",
        accounts: [
          {
            key: "codex-1",
            providerId: "codex",
            source: "Codex",
            maskedAccount: "a***@x",
            plan: "Pro",
            status: "available",
            fetchedAt: now,
            windows: [makeQuotaWindow({ usedPct: 50 })],
          },
        ],
      },
    },
    {
      hostId: "host-b",
      hostLabel: "Beta",
      snapshot: {
        generatedAt: now + 1000,
        refreshing: false,
        error: null,
        accounts: [
          {
            key: "codex-2",
            providerId: "codex",
            source: "Codex",
            maskedAccount: "b***@y",
            plan: "Team",
            status: "available",
            fetchedAt: now + 1000,
            windows: [makeQuotaWindow({ usedPct: 75 })],
          },
        ],
      },
    },
  ])!;

  assert.equal(merged.error, null);
  assert.equal(merged.hostErrors?.length, 1);
  assert.equal(merged.hostErrors?.[0]?.hostId, "host-a");
  assert.equal(merged.accounts.length, 2);
  // Distinct keys & host labels
  assert.equal(merged.accounts[0]?.key, "codex-1");
  assert.equal(merged.accounts[0]?.hostLabel, "Alpha");
  assert.equal(merged.accounts[0]?.status, "error");
  // Healthy host B stays available!
  assert.equal(merged.accounts[1]?.key, "codex-2");
  assert.equal(merged.accounts[1]?.hostLabel, "Beta");
  assert.equal(merged.accounts[1]?.status, "available");
});

test("mergeQuotaSnapshots only groups anonymous accounts with matching plans and comparable resets", () => {
  const resetsAt = 1_750_000_000_000;
  const anonymous: Partial<import("../../shared/quota").QuotaAccount> = {
    key: "antigravity-1",
    providerId: "antigravity",
    source: "Antigravity",
    maskedAccount: null,
    plan: null,
  };
  const first = quotaInput("a", {
    ...anonymous,
    windows: [makeQuotaWindow({ resetsAt, readingAt: 100 }), makeQuotaWindow({ id: "weekly", resetsAt, readingAt: 100 })],
  });
  const aligned = quotaInput("b", {
    ...anonymous,
    fetchedAt: 200,
    windows: [makeQuotaWindow({ resetsAt: resetsAt + 120_000, readingAt: 100 })],
  });
  const merged = mergeQuotaSnapshots([first, aligned])!;
  assert.equal(merged.accounts.length, 1);
  assert.equal(merged.accounts[0]?.hostId, "b");
  assert.deepEqual(merged.accounts[0]?.hostLabels, ["A", "B"]);
  assert.equal(merged.accounts[0]?.key, mergeQuotaSnapshots([aligned, first])?.accounts[0]?.key);
  const namedPlan = quotaInput("a", { ...first.snapshot.accounts[0], plan: "Pro" });
  const matchingPlan = quotaInput("b", { ...aligned.snapshot.accounts[0], plan: "Pro" });
  assert.equal(mergeQuotaSnapshots([namedPlan, matchingPlan])?.accounts.length, 1);

  for (const [reason, overrides] of Object.entries({
    "plan differs": { plan: "Pro" },
    "no windows": { windows: [] },
    "no shared ids": { windows: [makeQuotaWindow({ id: "other", resetsAt })] },
    "no shared reset times": { windows: [makeQuotaWindow({ resetsAt: null })] },
    "one of two common resets differs": {
      windows: [makeQuotaWindow({ resetsAt }), makeQuotaWindow({ id: "weekly", resetsAt: resetsAt + 120_001 })],
    },
  })) {
    const other = quotaInput("b", { ...aligned.snapshot.accounts[0], ...overrides });
    const accounts = mergeQuotaSnapshots([first, other])!.accounts;
    assert.equal(accounts.length, 2, reason);
    assert.equal(new Set(accounts.map(account => account.key)).size, 2, reason);
  }

  const farther = quotaInput("c", {
    ...anonymous,
    windows: [makeQuotaWindow({ resetsAt: resetsAt + 120_001 })],
  });
  const accounts = mergeQuotaSnapshots([farther, aligned, first])!.accounts;
  assert.deepEqual(accounts.map(account => account.hostLabels), [["A", "B"], ["C"]]);
});

test("buildHostLabels disambiguates duplicate labels and resolveOpenAgentTarget always resolves serverId", () => {
  const hosts: PluginHostSummary[] = [
    { serverId: "srv-1", label: "Mac", status: "online" },
    { serverId: "srv-2", label: "Mac", status: "online" },
    { serverId: "srv-3", label: "Linux", status: "offline" },
  ];
  const labels = buildHostLabels(hosts, new Map());
  assert.deepEqual(labels, {
    "srv-1": "Mac (srv-1)",
    "srv-2": "Mac (srv-2)",
    "srv-3": "Linux",
  });

  // Explicit item hostId wins over everything
  assert.deepEqual(resolveOpenAgentTarget("ag-1", "srv-2", "all", "srv-1"), {
    agentId: "ag-1",
    serverId: "srv-2",
  });
  // Single selected host wins when item hostId omitted
  assert.deepEqual(resolveOpenAgentTarget("ag-2", undefined, "srv-2", "srv-1"), {
    agentId: "ag-2",
    serverId: "srv-2",
  });
  // Falls back to current host when in "all" mode and item hostId omitted
  assert.deepEqual(resolveOpenAgentTarget("ag-3", undefined, "all", "srv-1"), {
    agentId: "ag-3",
    serverId: "srv-1",
  });

  const dummyRpc = (() => Promise.resolve({})) as PluginClientContext["rpc"];
  const dummySub = (() => Object.assign(() => {}, { ready: Promise.resolve(), release: async () => {} })) as PluginClientContext["subscribe"];
  const offlineRes = resolveTargetHosts({
    selectedHostId: "srv-3",
    hosts,
    registry: new Map(),
    hostLabels: labels,
    currentHost: { id: "srv-1", label: "Mac", rpc: dummyRpc, subscribe: dummySub },
  });
  assert.equal(offlineRes.offlineSelected, true);
  assert.equal(offlineRes.targets.length, 0);
});

// ============================================================================
// 4. Component Rendering & openAgent(serverId) Routing Tests
// ============================================================================

function createUiTestHarness(options: {
  hosts?: PluginHostSummary[];
  registryMap?: ReadonlyMap<string, import("./host-registry").LiveSpeedHostEntry>;
  fallbackSummary?: import("../../shared/live-speed").LiveSpeedSummary;
  rpcMap?: Map<unknown, (input: unknown) => Promise<unknown>>;
  sidebarRateMode?: import("../../shared/live-speed").SidebarRateMode;
}) {
  const renderer = createRenderer();
  const openedScreens: unknown[] = [];
  const toasts: unknown[] = [];
  const savedSettings: unknown[] = [];
  const hostsList = options.hosts ?? [{ serverId: "host-a", label: "Alpha", status: "online" }];
  const regMap = options.registryMap ?? new Map();
  const viewSettings = {
    status: "ready" as const,
    values: { sidebarRateMode: options.sidebarRateMode ?? "combined" },
    revision: "1",
    saveError: null,
    save: async (values: unknown, revision: string) => {
      savedSettings.push({ values, revision });
      viewSettings.values = values as { sidebarRateMode: import("../../shared/live-speed").SidebarRateMode };
      viewSettings.revision = String(Number(viewSettings.revision) + 1);
      return true;
    },
    reload: async () => {},
    reset: async () => {},
  };

  const origJsx = renderer.reactRuntime.jsx;
  const origJsxs = renderer.reactRuntime.jsxs;
  const wrapClassComponent = (type: unknown) => {
    if (typeof type === "function" && (type as { prototype?: { render?: unknown } }).prototype?.render) {
      return (props: unknown) => {
        const instance = new (type as new (p: unknown) => { render(): unknown })(props);
        return instance.render();
      };
    }
    return type;
  };
  const wrappedRuntime = {
    ...renderer.reactRuntime,
    jsx: (type: unknown, props: Record<string, unknown>, key?: string) => origJsx(wrapClassComponent(type), props, key),
    jsxs: (type: unknown, props: Record<string, unknown>, key?: string) => origJsxs(wrapClassComponent(type), props, key),
  };

  const modules: Record<string, unknown> = {
    react: {
      ...renderer.react,
      memo: (component: unknown) => component,
      useEffect: () => {},
      useSyncExternalStore: (_sub: unknown, get: () => unknown) => get(),
      Component: class {
        props: unknown;
        state: unknown;
        constructor(props: unknown) {
          this.props = props;
        }
        setState(next: unknown) {
          this.state = { ...(this.state as object), ...(next as object) };
        }
      },
    },
    "react/jsx-runtime": wrappedRuntime,
    "react-native": {
      Platform: { OS: "web" },
      StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 1, absoluteFill: {} },
      AccessibilityInfo: { addEventListener: () => ({ remove() {} }), isReduceMotionEnabled: async () => false },
      Animated: { Value: class { setValue() {} }, View: "AnimatedView", loop: () => ({ start() {}, stop() {} }), timing: () => ({}) },
      Easing: { out: () => () => 0, quad: () => 0 },
      View: "View",
      Text: "Text",
      Pressable: "Pressable",
    },
    "@getpaseo/plugin/client": {
      useHosts: () => hostsList,
      useSettings: () => viewSettings,
      useRpc: (contract: unknown) => async (input: unknown) => {
        const handler = options.rpcMap?.get(contract);
        if (handler) return handler(input);
        throw new Error("unmocked rpc");
      },
      useSubscription: (_contract: unknown, _input: unknown, onEvent: (ev: unknown) => void) => {
        if (options.fallbackSummary) onEvent(options.fallbackSummary);
        return { status: "live" };
      },
    },
    "@getpaseo/plugin/client/ui": {
      Icon: "Icon",
      ProviderIcon: "ProviderIcon",
      ScrollView: "ScrollView",
      SidebarRow: "SidebarRow",
      TextInput: "TextInput",
      useToast: () => ({
        show: (msg: string) => toasts.push({ kind: "show", msg }),
        error: (msg: string) => toasts.push({ kind: "error", msg }),
      }),
      Modal: Object.assign(({ open, children }: { open: boolean; children: unknown }) => (open ? children : null), {
        Content: "Content",
      }),
    },
    "@tanstack/react-query": {
      useQuery: () => ({ data: undefined, isFetching: false, error: null, refetch: async () => {} }),
    },
    "../../shared/live-speed": liveSpeedShared,
    "../../shared/observatory-stats": observatoryShared,
    "../../shared/stats-view": statsViewShared,
    "../../shared/stats-text": statsTextShared,
    "../../shared/token-stats": tokenShared,
    "../../shared/quota": quotaShared,
    "../../shared/insights": insightsShared,
    "../ui/tokens": uiTokens,
    "./tokens": uiTokens,
    "./format": formatMod,
    "./palette": paletteMod,
    "./layout": layoutMod,
    "./multi-host": multiHost,
    "./host-registry": {
      ...hostRegistry,
      useLiveClock: Date.now,
      useLiveSpeedHosts: () => regMap,
      useLiveSpeedHost: (id?: string | null) => (id ? regMap.get(id) : undefined),
    },
    "./local-time": localTimeMod,
    "../observatory/local-time": localTimeMod,
    "../observatory/preview": previewMod,
    "./preview": insightsPreviewMod,
    "../fingerprint/overview-tab": {
      FingerprintOverviewTab: "FingerprintOverviewTab",
    },
  };

  function load(path: string, ext = ".tsx") {
    const exports: Record<string, unknown> = {};
    compileTsx(new URL("../" + path + ext, import.meta.url))(exports, (name) => {
      assert.ok(modules[name], `Missing mocked module: ${name}`);
      return modules[name];
    });
    return exports;
  }

  modules["./sidebar-mode"] = load("live-speed/sidebar-mode", ".ts");
  (modules["./sidebar-mode"] as { sidebarRateModeStore: { clear(): void } }).sidebarRateModeStore.clear();
  for (const name of ["kit", "ui", "charts", "stats-common"]) {
    modules["../observatory/" + name] = modules["./" + name] = load("observatory/" + name);
  }
  modules["../ui/primitives"] = load("ui/primitives");
  modules["./charts"] = load("live-speed/charts");
  modules["./live-rate"] = modules["../live-speed/live-rate"] = load("live-speed/live-rate");
  modules["./quota-card"] = load("live-speed/quota-card");
  modules["./token-sections"] = load("live-speed/token-sections");
  modules["../observatory/stats-board"] = load("observatory/stats-board");
  modules["../observatory/stats-breakdown"] = load("observatory/stats-breakdown");
  modules["../observatory/stats-compare"] = load("observatory/stats-compare");
  modules["./views"] = load("insights/views");
  modules["../insights/panel"] = load("insights/panel");

  return { renderer, modules, load, openedScreens, toasts, savedSettings, viewSettings };
}

test("LiveSpeedSidebarItem aggregates multi-host liveRate across online hosts and ignores errored/offline hosts", () => {
  const registry = createLiveSpeedHostRegistry();
  const a = makeFakeHostClient({ serverId: "host-a", label: "Alpha" });
  const b = makeFakeHostClient({ serverId: "host-b", label: "Beta" });
  const stopA = connectLiveSpeedHost(a.client, { registry, hostId: "host-a", label: "Alpha" });
  const stopB = connectLiveSpeedHost(b.client, { registry, hostId: "host-b", label: "Beta" });
  a.streams[0]!.push({ liveRate: 21.5, runningCount: 1, waiting: false });
  b.streams[0]!.push({ liveRate: 16.0, runningCount: 2, waiting: true });

  const { renderer, load } = createUiTestHarness({
    hosts: [
      { serverId: "host-a", label: "Alpha", status: "online" },
      { serverId: "host-b", label: "Beta", status: "online" },
      { serverId: "host-c", label: "Gamma", status: "offline" },
    ],
    registryMap: registry.read(),
  });
  const { LiveSpeedSidebarItem } = load("live-speed/sidebar");
  const tree = renderer.render(
    renderer.reactRuntime.jsx(LiveSpeedSidebarItem, {
      theme: lightTheme,
      host: { id: "host-a", label: "Alpha" },
      layout: { compact: false, platform: "web" },
      currentScreen: null,
      openScreen: () => {},
      openPopover: () => {},
    }),
  );
  const row = findAll(tree, (n) => n.type === "SidebarRow")[0];
  assert.ok(row);
  assert.equal(collectText(row.props.trailing as never).replace(/\s+/g, ""), "37.5/s");

  stopA();
  stopB();
});

test("StatsBoard, LiveRateCard, TopSessionsCard, and QuotaCard display host labels and route openAgent with serverId", () => {
  const { renderer, load } = createUiTestHarness({});
  const { StatsBoard } = load("observatory/stats-board");
  const { LiveRateCard } = load("live-speed/live-rate");
  const { TopSessionsCard } = load("live-speed/token-sections");
  const { QuotaCard } = load("live-speed/quota-card");

  const opened: Array<[string, string | undefined]> = [];
  const onOpenAgent = (agentId: string, hostId?: string) => opened.push([agentId, hostId]);

  // 1. StatsBoard HighlightsCard passes hostId from merged records
  const mergedStats = mergeObservatoryStats([
    {
      hostId: "host-b",
      hostLabel: "Beta",
      snapshot: makeStatsSnapshot({
        records: {
          busiestDay: null,
          longestTurn: { ms: 120_000, agentId: "ag-long", title: "Long Turn", model: "gpt-5", at: "2026-05-15T10:00:00.000Z" },
          peakParallel: null,
          busiestSession: { agentId: "ag-chat", title: "Busy Chat", turns: 42 },
        },
      }),
    },
  ])!;
  const boardTree = renderer.render(
    renderer.reactRuntime.jsx(StatsBoard, {
      theme: lightTheme,
      compact: false,
      stats: mergedStats,
      loading: false,
      range: "7d",
      onRange: () => {},
      onRefresh: () => {},
      showHostBadge: true,
      onOpenAgent,
    }),
  );
  assert.match(collectText(boardTree), /Beta · Long Turn/);
  (findPressables(boardTree, /最长的一轮/)[0]!.props.onPress as () => void)();
  (findPressables(boardTree, /最能聊的会话/)[0]!.props.onPress as () => void)();

  // 2. LiveRateCard shows host tag and passes hostId
  const mergedLive = mergeLiveSpeedSnapshots(
    [
      {
        hostId: "host-a",
        hostLabel: "Alpha",
        snapshot: makeLiveSpeedSnapshot({
          now: { ...makeLiveSpeedSnapshot().now, output10s: 1500, output60s: 1500, liveTokPerSec: 150, throughput60s: 25 },
          agents: [makeLiveAgent({ agentId: "ag-live", title: "Streaming Alpha" })],
        }),
      },
    ],
    { multiHost: true },
  )!;
  const liveTree = renderer.render(
    renderer.reactRuntime.jsx(LiveRateCard, {
      theme: lightTheme,
      snapshot: mergedLive,
      windowMinutes: 30,
      onWindow: () => {},
      showHostBadge: true,
      onOpenAgent,
    }),
  );
  assert.match(collectText(liveTree), /Streaming Alpha.*Alpha/s);
  assert.match(collectText(liveTree), /近 10 秒.*150.*近 60 秒.*25/s);
  (findPressables(liveTree, /Streaming Alpha/)[0]!.props.onPress as () => void)();

  // 3. TopSessionsCard shows host label and passes hostId
  const mergedTokens = mergeTokenStats([
    {
      hostId: "host-c",
      hostLabel: "Gamma",
      snapshot: makeTokenSnapshot({
        totals: { ...tokenShared.emptyTokenCounts(), output: 1000, calls: 2 },
        sessions: [
          {
            ...tokenShared.emptyTokenCounts(),
            sessionId: "sess-g",
            source: "claude",
            model: "claude-opus",
            project: "proj-g",
            agentId: "ag-top",
            title: "Heavy Gamma",
            output: 1000,
            calls: 2,
            firstAt: 100,
            lastAt: 200,
            subagentCalls: 0,
          },
        ],
      }),
    },
  ])!;
  const sessionsTree = renderer.render(
    renderer.reactRuntime.jsx(TopSessionsCard, {
      theme: lightTheme,
      tokenStats: mergedTokens,
      showHostBadge: true,
      onOpenAgent,
    }),
  );
  assert.match(collectText(sessionsTree), /Gamma · proj-g/);
  (findPressables(sessionsTree, /Heavy Gamma/)[0]!.props.onPress as () => void)();

  assert.deepEqual(opened, [
    ["ag-long", "host-b"],
    ["ag-chat", "host-b"],
    ["ag-live", "host-a"],
    ["ag-top", "host-c"],
  ]);

  // 4. QuotaCard shows host labels and partial hostErrors warning
  const mergedQuota = mergeQuotaSnapshots([
    {
      hostId: "host-a",
      hostLabel: "Alpha",
      snapshot: { generatedAt: Date.now(), refreshing: false, error: "503", accounts: [] },
    },
    {
      hostId: "host-b",
      hostLabel: "Beta",
      snapshot: {
        generatedAt: Date.now(),
        refreshing: false,
        error: null,
        accounts: [
          {
            key: "acc-1",
            providerId: "codex",
            source: "Codex",
            maskedAccount: null,
            plan: "Pro",
            status: "available",
            fetchedAt: Date.now(),
            windows: [makeQuotaWindow({ usedPct: 35 })],
          },
        ],
      },
    },
  ])!;
  const quotaTree = renderer.render(
    renderer.reactRuntime.jsx(QuotaCard, {
      theme: lightTheme,
      compact: false,
      snapshot: mergedQuota,
      loading: false,
      showHostBadge: true,
      onRefresh: () => {},
    }),
  );
  const quotaText = collectText(quotaTree);
  assert.match(quotaText, /部分主机额度同步失败：\s*Alpha（503）/);
  assert.match(quotaText, /Codex.*Beta.*Pro/s);
});

test("QuotaCard shows one host, two hosts, or a folded host count only in all-host view", () => {
  const { renderer, load } = createUiTestHarness({ hosts: [] });
  const { QuotaCard } = load("live-speed/quota-card");
  const inputs = ["a", "b", "c", "d"].map(hostId => quotaInput(hostId));
  const render = (snapshot: NonNullable<ReturnType<typeof mergeQuotaSnapshots>>, showHostBadge: boolean) =>
    collectText(renderer.render(renderer.reactRuntime.jsx(QuotaCard, {
      theme: lightTheme, compact: false, snapshot, showHostBadge, loading: false, onRefresh: () => {},
    })));

  for (const [index, label] of ["A", "A · B", "A · B +1", "A · B +2"].entries()) {
    const snapshot = mergeQuotaSnapshots(inputs.slice(0, index + 1), { showHostLabel: true })!;
    assert.equal(snapshot.accounts[0]?.key, "codex-1");
    assert.ok(render(snapshot, true).replace(/\s+/g, " ").includes(`Codex ${label} a***@x`));
  }
  const single = mergeQuotaSnapshots(inputs.slice(0, 1), { showHostLabel: true })!;
  assert.ok(render(single, false).replace(/\s+/g, " ").includes("Codex a***@x"));
  delete single.accounts[0]!.hostLabels;
  assert.ok(render(single, true).replace(/\s+/g, " ").includes("Codex A a***@x"));
});

test("LiveSpeedScreen shows a host prefix on the tightest quota only for an unshared account", async (t) => {
  const registry = createLiveSpeedHostRegistry();
  const now = Date.now();
  const window = makeQuotaWindow({ usedPct: 85, readingAt: now, resetsAt: now + 60_000 });
  const shared = quotaInput("host-a", { fetchedAt: now, windows: [window] }).snapshot;
  let secondQuota = shared;
  const hostB = makeFakeHostClient({
    serverId: "host-b",
    label: "Beta",
    rpcHandler: async (contract) => {
      if (contract === quotaShared.readQuotaRpc) return secondQuota;
      throw new Error("unexpected rpc");
    },
  });
  t.after(connectLiveSpeedHost(hostB.client, { registry, hostId: "host-b", label: "Beta" }));
  const harness = createUiTestHarness({
    hosts: [
      { serverId: "host-a", label: "Alpha", status: "online" },
      { serverId: "host-b", label: "Beta", status: "online" },
    ],
    registryMap: registry.read(),
    rpcMap: new Map([[quotaShared.readQuotaRpc, async () => shared]]),
  });
  harness.modules["@tanstack/react-query"] = {
    useQuery: () => ({
      data: { snapshot: makeStatsSnapshot(), failedHosts: [] },
      isFetching: false, error: null, refetch: async () => {},
    }),
  };
  const Screen = harness.load("live-speed/screen").LiveSpeedScreen;
  let tree = harness.renderer.render(harness.renderer.reactRuntime.jsx(Screen, {
    theme: lightTheme,
    host: { id: "host-a", label: "Alpha" },
    layout: { compact: false, platform: "web" },
    params: { tab: "board" },
    navigation: { openAgent: () => {}, openWorkspace: () => {} },
  }));

  const refresh = async () => {
    const button = findPressables(tree, /刷新/)[0];
    assert.ok(button);
    (button.props.onPress as () => void)();
    await new Promise<void>(resolve => setImmediate(resolve));
    tree = harness.renderer.rerender();
    return findPressables(tree, /额度 ·/).map(node => node.props.accessibilityLabel);
  };
  assert.deepEqual(await refresh(), ["额度 · Codex 85%"]);
  secondQuota = quotaInput("host-b", {
    key: "codex-2", maskedAccount: "b***@x", fetchedAt: now,
    windows: [{ ...window, usedPct: 92 }],
  }).snapshot;
  assert.deepEqual(await refresh(), ["额度 · Beta · Codex 92%"]);
});

test("LiveSpeedScreen hides host selector on single host and shows multi-host selector + forwards hostId to FingerprintOverviewTab", () => {
  // Single host: no host selector rendered
  const single = createUiTestHarness({
    hosts: [{ serverId: "host-a", label: "Alpha", status: "online" }],
  });
  const SingleScreen = single.load("live-speed/screen").LiveSpeedScreen;
  const singleTree = single.renderer.render(
    single.renderer.reactRuntime.jsx(SingleScreen, {
      theme: lightTheme,
      host: { id: "host-a", label: "Alpha" },
      layout: { compact: false, platform: "web" },
      params: { tab: "fingerprint" },
      navigation: { openAgent: () => {}, openWorkspace: () => {} },
    }),
  );
  assert.doesNotMatch(collectText(singleTree), /全部主机/);
  const fpSingle = findAll(singleTree, (n) => n.type === "FingerprintOverviewTab")[0];
  assert.equal(fpSingle?.props.hostId, undefined);

  // Multi-host: selector shown, defaults to "all", switching to host-b forwards hostId="host-b"
  const multi = createUiTestHarness({
    hosts: [
      { serverId: "host-a", label: "Alpha", status: "online" },
      { serverId: "host-b", label: "Beta", status: "online" },
      { serverId: "host-c", label: "Gamma", status: "offline" },
    ],
  });
  const MultiScreen = multi.load("live-speed/screen").LiveSpeedScreen;
  const multiTree = multi.renderer.render(
    multi.renderer.reactRuntime.jsx(MultiScreen, {
      theme: lightTheme,
      host: { id: "host-a", label: "Alpha" },
      layout: { compact: false, platform: "web" },
      params: { tab: "fingerprint" },
      navigation: { openAgent: () => {}, openWorkspace: () => {} },
    }),
  );
  const multiText = collectText(multiTree);
  assert.match(multiText, /全部主机\s*\(\s*2\s*\/\s*3\s*\)/);
  assert.match(multiText, /Gamma\s*·\s*离线/);
  assert.equal(findAll(multiTree, (n) => n.type === "FingerprintOverviewTab")[0]?.props.hostId, "all");

  // Click Beta host pill -> switches selectedHostId to "host-b"
  const betaBtn = findPressables(multiTree, "Beta")[0];
  assert.ok(betaBtn);
  (betaBtn.props.onPress as () => void)();
  const rerendered = multi.renderer.rerender();
  assert.equal(findAll(rerendered, (n) => n.type === "FingerprintOverviewTab")[0]?.props.hostId, "host-b");

  // Click offline Gamma host pill on board tab -> shows offline notice with fallback button
  const boardTab = findPressables(rerendered, "看板")[0];
  assert.ok(boardTab);
  (boardTab.props.onPress as () => void)();
  let boardTree = multi.renderer.rerender();
  const gammaBtn = findPressables(boardTree, /Gamma/)[0];
  assert.ok(gammaBtn);
  (gammaBtn.props.onPress as () => void)();
  boardTree = multi.renderer.rerender();
  assert.match(collectText(boardTree), /当前离线或尚未连接/);
  const backToAll = findPressables(boardTree, /切换到全部主机/)[0];
  assert.ok(backToAll);
  (backToAll.props.onPress as () => void)();
  boardTree = multi.renderer.rerender();
  assert.doesNotMatch(collectText(boardTree), /当前离线或尚未连接/);
});

test("LiveSpeedScreen multi-host Board tab degrades on partial host error and routes scope + highlight openAgent with serverId", async () => {
  const registry = createLiveSpeedHostRegistry();
  const snapA = makeStatsSnapshot({
    totals: { ...observatoryShared.emptyStatsMetrics(), sessions: 3, turns: 9, completed: 9 },
    live: { open: 1, running: 1, approvals: 0, unread: 0, idle: 0 },
    scopes: [{ id: "ag-scope-a", title: "Scope Alpha", scope: "running" }],
    records: {
      busiestDay: null,
      longestTurn: { ms: 60_000, agentId: "ag-long-a", title: "Highlight Alpha", model: "gpt-5", at: "2026-05-15T10:00:00.000Z" },
      peakParallel: null,
      busiestSession: null,
    },
  });

  const hostA = makeFakeHostClient({
    serverId: "host-a",
    label: "Alpha",
    rpcHandler: async (contract) => {
      if (contract === observatoryShared.getStats) {
        return { mode: "full", unchanged: false, revision: "rev-a", ...snapA };
      }
      throw new Error("unexpected rpc on A");
    },
  });
  const hostB = makeFakeHostClient({
    serverId: "host-b",
    label: "Beta",
    rpcHandler: async () => {
      throw new Error("host-b unreachable");
    },
  });
  const stopA = connectLiveSpeedHost(hostA.client, { registry, hostId: "host-a", label: "Alpha" });
  const stopB = connectLiveSpeedHost(hostB.client, { registry, hostId: "host-b", label: "Beta" });

  let capturedQueryFn: (() => Promise<unknown>) | undefined;
  let queryData: unknown;
  const harness = createUiTestHarness({
    hosts: [
      { serverId: "host-a", label: "Alpha", status: "online" },
      { serverId: "host-b", label: "Beta", status: "online" },
    ],
    registryMap: registry.read(),
  });
  harness.modules["@tanstack/react-query"] = {
    useQuery: ({ queryFn }: { queryFn: () => Promise<unknown> }) => {
      capturedQueryFn = queryFn;
      return { data: queryData, isFetching: false, error: null, refetch: async () => {} };
    },
  };

  const navCalls: unknown[] = [];
  const Screen = harness.load("live-speed/screen").LiveSpeedScreen;
  harness.renderer.render(
    harness.renderer.reactRuntime.jsx(Screen, {
      theme: lightTheme,
      host: { id: "host-a", label: "Alpha" },
      layout: { compact: false, platform: "web" },
      params: { tab: "board" },
      navigation: {
        openAgent: (input: unknown) => navCalls.push(input),
        openWorkspace: () => {},
      },
    }),
  );

  // Run the real queryFn concurrently across host-a (succeeds) and host-b (fails)
  assert.ok(capturedQueryFn);
  queryData = await capturedQueryFn();
  let tree = harness.renderer.rerender();
  const text = collectText(tree);
  assert.match(text, /部分主机统计读取失败.*Beta（host-b unreachable）/);
  assert.match(text, /Alpha · Highlight Alpha/);

  // Click highlight agent -> opens with explicit serverId: "host-a"
  (findPressables(tree, /最长的一轮/)[0]!.props.onPress as () => void)();
  // Open running scope sheet -> click Scope Alpha -> opens with explicit serverId: "host-a"
  (findPressables(tree, /执行中/)[0]!.props.onPress as () => void)();
  tree = harness.renderer.rerender();
  const scopeBtn = findPressables(tree, /Scope Alpha/)[0];
  assert.ok(scopeBtn);
  (scopeBtn.props.onPress as () => void)();

  assert.deepEqual(navCalls, [
    { agentId: "ag-long-a", serverId: "host-a" },
    { agentId: "ag-scope-a", serverId: "host-a" },
  ]);

  stopA();
  stopB();
});

test("LiveSpeedScreen diagnostics reset in all-hosts mode targets only the selected host", async () => {
  const registry = createLiveSpeedHostRegistry();
  const resetCalls: string[] = [];
  const hostA = makeFakeHostClient({
    serverId: "host-a",
    label: "Alpha",
    rpcHandler: async (contract) => {
      if (contract === liveSpeedShared.resetLiveSpeedRpc) {
        resetCalls.push("host-a");
        return { ok: true };
      }
      throw new Error("unexpected rpc");
    },
  });
  const hostB = makeFakeHostClient({
    serverId: "host-b",
    label: "Beta",
    rpcHandler: async (contract) => {
      if (contract === liveSpeedShared.resetLiveSpeedRpc) {
        resetCalls.push("host-b");
        return { ok: true };
      }
      throw new Error("unexpected rpc");
    },
  });
  const stopA = connectLiveSpeedHost(hostA.client, { registry, hostId: "host-a", label: "Alpha" });
  const stopB = connectLiveSpeedHost(hostB.client, { registry, hostId: "host-b", label: "Beta" });

  const harness = createUiTestHarness({
    hosts: [
      { serverId: "host-a", label: "Alpha", status: "online" },
      { serverId: "host-b", label: "Beta", status: "online" },
    ],
    registryMap: registry.read(),
  });
  const Screen = harness.load("live-speed/screen").LiveSpeedScreen;
  let tree = harness.renderer.render(
    harness.renderer.reactRuntime.jsx(Screen, {
      theme: lightTheme,
      host: { id: "host-a", label: "Alpha" },
      layout: { compact: false, platform: "web" },
      params: { tab: "tokens" },
      navigation: { openAgent: () => {}, openWorkspace: () => {} },
    }),
  );
  // Open diagnostics sheet
  (findPressables(tree, /实时诊断与校准/)[0]!.props.onPress as () => void)();
  tree = harness.renderer.rerender();
  assert.match(collectText(tree), /全主机视图下，清空实时速度缓存需指定单台在线主机执行/);

  // Pick Beta inside diagnostics sheet (last Beta button is inside the sheet)
  const betaPills = findPressables(tree, "Beta");
  assert.ok(betaPills.length >= 2);
  (betaPills.at(-1)!.props.onPress as () => void)();
  tree = harness.renderer.rerender();

  // Two-step confirmation: arm -> confirm
  const armBtn = findPressables(tree, /清空 Beta 实时速度缓存/)[0];
  assert.ok(armBtn);
  (armBtn.props.onPress as () => void)();
  tree = harness.renderer.rerender();

  const confirmBtn = findPressables(tree, /确认清空 Beta 实时速度缓存/)[0];
  assert.ok(confirmBtn);
  await (confirmBtn.props.onPress as () => Promise<void>)();

  assert.deepEqual(resetCalls, ["host-b"]);

  stopA();
  stopB();
});

test("InsightsPanel routes openAgent with explicit serverId (host)", () => {
  const { renderer, load } = createUiTestHarness({});
  const { InsightsPanel } = load("insights/panel");
  const opened: Array<[string, string | undefined]> = [];

  // Override useQuery to return a live snapshot with a report so "查看会话" calls openAgent(source, host)
  const report = insightsPreviewMod.example("有建议").reports[0]!;
  const modules = (renderer as unknown as { _?: unknown });
  void modules;

  // Test via custom harness with useQuery returning live report
  const harness = createUiTestHarness({});
  harness.modules["@tanstack/react-query"] = {
    useQuery: ({ queryKey }: { queryKey: string[] }) => {
      if (queryKey[0] === "insights") {
        return {
          data: {
            settings: insightsShared.defaults,
            reports: [report],
            jobs: [],
            advice: [],
          },
          dataUpdatedAt: Date.now(),
          isError: false,
          refetch: async () => {},
        };
      }
      return {
        data: { agents: [], profiles: [], workspaces: [] },
        isError: false,
        refetch: async () => {},
      };
    },
  };
  const Panel = harness.load("insights/panel").InsightsPanel;
  void InsightsPanel;
  let tree = harness.renderer.render(
    harness.renderer.reactRuntime.jsx(Panel, {
      theme: lightTheme,
      wide: true,
      preview: false,
      host: "host-remote",
      openAgent: (id: string, serverId?: string) => opened.push([id, serverId]),
      top: () => {},
    }),
  );
  // Switch to "报告" tab and click "查看会话"
  const reportsTab = findPressables(tree, /报告/)[0];
  assert.ok(reportsTab);
  (reportsTab.props.onPress as () => void)();
  tree = harness.renderer.rerender();
  const openBtn = findPressables(tree, /查看会话/)[0];
  assert.ok(openBtn);
  (openBtn.props.onPress as () => void)();
  assert.deepEqual(opened, [[report.source, "host-remote"]]);
});

test("LiveSpeedScreen renders offlineNotice consistently on insights and fingerprint tabs when an offline host is selected", () => {
  const harness = createUiTestHarness({
    hosts: [
      { serverId: "host-a", label: "Alpha", status: "online" },
      { serverId: "host-c", label: "Gamma", status: "offline" },
    ],
  });
  const Screen = harness.load("live-speed/screen").LiveSpeedScreen;
  let tree = harness.renderer.render(
    harness.renderer.reactRuntime.jsx(Screen, {
      theme: lightTheme,
      host: { id: "host-a", label: "Alpha" },
      layout: { compact: false, platform: "web" },
      params: { tab: "insights", hostId: "host-c" },
      navigation: { openAgent: () => {}, openWorkspace: () => {} },
    }),
  );

  // Insights tab with offline host selected must render offlineNotice (not insightsUnavailable)
  const insightsText = collectText(tree);
  assert.match(insightsText, /主机「Gamma」当前离线或尚未连接/);
  assert.doesNotMatch(insightsText, /智能分析尚未连接，请稍候/);
  assert.equal(findPressables(tree, /切换到全部主机/).length, 1);

  // Switch to fingerprint tab while offline host is still selected -> must also render offlineNotice
  const fpTab = findPressables(tree, "会话指纹")[0];
  assert.ok(fpTab);
  (fpTab.props.onPress as () => void)();
  tree = harness.renderer.rerender();
  const fpText = collectText(tree);
  assert.match(fpText, /主机「Gamma」当前离线或尚未连接/);
  assert.equal(findAll(tree, (n) => n.type === "FingerprintOverviewTab").length, 0);

  // Clicking "切换到全部主机" restores FingerprintOverviewTab with hostId="all"
  const backBtn = findPressables(tree, /切换到全部主机/)[0];
  assert.ok(backBtn);
  (backBtn.props.onPress as () => void)();
  tree = harness.renderer.rerender();
  assert.doesNotMatch(collectText(tree), /当前离线或尚未连接/);
  assert.equal(findAll(tree, (n) => n.type === "FingerprintOverviewTab")[0]?.props.hostId, "all");
});

test("LiveSpeedScreen drops stale localSnapshot when local subscription transitions to error or closed (single-host and multi-host)", () => {
  const t0 = 1_750_000_180_000;
  const localSnap = makeLiveSpeedSnapshot({
    generatedAt: t0,
    now: { throughput60s: 40, liveTokPerSec: 45, inputPerMin: 1000, activeAgents: 1, waitingAgents: 0, callsPerMin: 2 },
    agents: [makeLiveAgent({ agentId: "ag-local", title: "Local Runner", liveTokPerSec: 45, lastActiveAt: t0 - 500, lastOutputAt: t0 - 500 })],
  });
  const remoteSnap = makeLiveSpeedSnapshot({
    generatedAt: t0,
    now: { throughput60s: 18, liveTokPerSec: 20, inputPerMin: 500, activeAgents: 1, waitingAgents: 0, callsPerMin: 1 },
    agents: [makeLiveAgent({ agentId: "ag-remote", title: "Remote Runner", liveTokPerSec: 20, lastActiveAt: t0 - 500, lastOutputAt: t0 - 500 })],
  });

  // 1. Single-host mode: live (45 tok/s) -> error ("ws closed") -> closed ("实时订阅已关闭")
  let singleSubState: { status: "live" } | { status: "closed" } | { status: "error"; error: Error } = { status: "live" };
  let pushSingleLocal: ((snap: import("../../shared/live-speed").LiveSpeedSnapshot) => void) | undefined;
  const singleHarness = createUiTestHarness({
    hosts: [{ serverId: "host-a", label: "Alpha", status: "online" }],
  });
  Object.assign(singleHarness.modules["@getpaseo/plugin/client"] as Record<string, unknown>, {
    useSubscription: (_contract: unknown, _input: unknown, onEvent: (ev: import("../../shared/live-speed").LiveSpeedSnapshot) => void) => {
      pushSingleLocal = onEvent;
      return singleSubState;
    },
  });
  const SingleScreen = singleHarness.load("live-speed/screen").LiveSpeedScreen;
  singleHarness.renderer.render(
    singleHarness.renderer.reactRuntime.jsx(SingleScreen, {
      theme: lightTheme,
      host: { id: "host-a", label: "Alpha" },
      layout: { compact: false, platform: "web" },
      params: { tab: "tokens" },
      navigation: { openAgent: () => {}, openWorkspace: () => {} },
    }),
  );

  assert.ok(pushSingleLocal);
  pushSingleLocal(localSnap);
  let singleTree = singleHarness.renderer.rerender();
  assert.match(collectText(singleTree), /45.*tok\/s/);
  assert.doesNotMatch(collectText(singleTree), /实时订阅异常/);

  // Transition to error: stale 45 tok/s must disappear, danger notice shown, NO multi-host partial warning!
  singleSubState = { status: "error", error: new Error("ws closed") };
  singleTree = singleHarness.renderer.rerender();
  let singleText = collectText(singleTree);
  assert.match(singleText, /实时订阅异常：ws closed/);
  assert.match(singleText, /实时流速暂时读不到：ws closed/);
  assert.doesNotMatch(singleText, /部分主机实时订阅异常/);
  assert.doesNotMatch(singleText, /Local Runner/);

  // Transition to closed: stale 45 tok/s must disappear, danger notice shows "实时订阅已关闭", NO partial warning!
  singleSubState = { status: "closed" };
  singleTree = singleHarness.renderer.rerender();
  singleText = collectText(singleTree);
  assert.match(singleText, /实时订阅异常：实时订阅已关闭/);
  assert.match(singleText, /实时流速暂时读不到：实时订阅已关闭/);
  assert.doesNotMatch(singleText, /部分主机实时订阅异常/);
  assert.doesNotMatch(singleText, /Local Runner/);

  // 2. Multi-host mode: Alpha (local, 45) + Beta (remote, 20) -> Alpha errors/closes -> only Beta (20) remains, no 65 tok/s pollution!
  const registry = createLiveSpeedHostRegistry();
  const hostA = makeFakeHostClient({ serverId: "host-a", label: "Alpha" });
  const hostB = makeFakeHostClient({ serverId: "host-b", label: "Beta" });
  const stopA = connectLiveSpeedHost(hostA.client, { registry, hostId: "host-a", label: "Alpha" });
  const stopB = connectLiveSpeedHost(hostB.client, { registry, hostId: "host-b", label: "Beta" });

  let multiSubState: { status: "live" } | { status: "closed" } | { status: "error"; error: Error } = { status: "live" };
  let pushMultiLocal: ((snap: import("../../shared/live-speed").LiveSpeedSnapshot) => void) | undefined;
  const activeFeedUnsubs: Array<() => void> = [];
  const subscribedFeeds = new WeakSet<object>();

  const multiHarness = createUiTestHarness({
    hosts: [
      { serverId: "host-a", label: "Alpha", status: "online" },
      { serverId: "host-b", label: "Beta", status: "online" },
    ],
    registryMap: registry.read(),
  });
  Object.assign(multiHarness.modules.react as Record<string, unknown>, {
    useSyncExternalStore: (sub: (listener: () => void) => () => void, get: () => unknown) => {
      if (!subscribedFeeds.has(sub)) {
        subscribedFeeds.add(sub);
        activeFeedUnsubs.push(sub(() => {}));
      }
      return get();
    },
  });
  Object.assign(multiHarness.modules["@getpaseo/plugin/client"] as Record<string, unknown>, {
    useSubscription: (_contract: unknown, _input: unknown, onEvent: (ev: import("../../shared/live-speed").LiveSpeedSnapshot) => void) => {
      pushMultiLocal = onEvent;
      return multiSubState;
    },
  });

  const MultiScreen = multiHarness.load("live-speed/screen").LiveSpeedScreen;
  multiHarness.renderer.render(
    multiHarness.renderer.reactRuntime.jsx(MultiScreen, {
      theme: lightTheme,
      host: { id: "host-a", label: "Alpha" },
      layout: { compact: false, platform: "web" },
      params: { tab: "tokens" },
      navigation: { openAgent: () => {}, openWorkspace: () => {} },
    }),
  );

  // Remote feed subscribed to hostB (index 1 since index 0 is connectLiveSpeedHost summary stream)
  assert.ok(pushMultiLocal);
  const remoteLiveStream = hostB.streams.find((s) => s.contract === liveSpeedShared.watchLiveSpeedSubscription);
  assert.ok(remoteLiveStream);
  pushMultiLocal(localSnap);
  remoteLiveStream.push(remoteSnap);

  let multiTree = multiHarness.renderer.rerender();
  let multiText = collectText(multiTree);
  assert.match(multiText, /65\s*tok\/s/);
  assert.match(multiText, /Local Runner/);
  assert.match(multiText, /Remote Runner/);

  // Local transitions to error -> stale 45 discarded, only Beta's 20 remains + partial warning shown.
  multiSubState = { status: "error", error: new Error("ws closed") };
  multiTree = multiHarness.renderer.rerender();
  multiText = collectText(multiTree);
  assert.match(multiText, /部分主机实时订阅异常，其余在线主机仍正常汇总：Alpha（ws closed）/);
  assert.doesNotMatch(multiText, /实时订阅异常：/);
  assert.doesNotMatch(multiText, /65\s*tok\/s/);
  assert.doesNotMatch(multiText, /Local Runner/);
  assert.match(multiText, /Remote Runner/);
  assert.match(multiText, /20\s*tok\/s/);

  // Local transitions to closed -> stale 45 still discarded, only Beta's 20 remains + closed partial warning shown.
  multiSubState = { status: "closed" };
  multiTree = multiHarness.renderer.rerender();
  multiText = collectText(multiTree);
  assert.match(multiText, /部分主机实时订阅异常，其余在线主机仍正常汇总：Alpha（实时订阅已关闭）/);
  assert.doesNotMatch(multiText, /实时订阅异常：/);
  assert.doesNotMatch(multiText, /65\s*tok\/s/);
  assert.doesNotMatch(multiText, /Local Runner/);
  assert.match(multiText, /Remote Runner/);
  assert.match(multiText, /20\s*tok\/s/);

  for (const unsub of activeFeedUnsubs) unsub();
  stopA();
  stopB();
});

test("buildHostShortTags produces concise, collision-free tags across English, shared-prefix, and Chinese host names", () => {
  const sharedPrefix = multiHost.buildHostShortTags(
    [
      { serverId: "h1", label: "Mac Studio", status: "online" },
      { serverId: "h2", label: "Mac Mini", status: "online" },
    ],
    new Map(),
  );
  assert.deepEqual(sharedPrefix, { h1: "S", h2: "M" });

  const sameInitial = multiHost.buildHostShortTags(
    [
      { serverId: "h1", label: "Mac Studio", status: "online" },
      { serverId: "h2", label: "Mac Server", status: "online" },
    ],
    new Map(),
  );
  assert.deepEqual(sameInitial, { h1: "St", h2: "Se" });

  const exactDuplicate = multiHost.buildHostShortTags(
    [
      { serverId: "h1", label: "Mac Studio", status: "online" },
      { serverId: "h2", label: "Mac Studio", status: "online" },
    ],
    new Map(),
  );
  assert.deepEqual(exactDuplicate, { h1: "S1", h2: "S2" });

  const chinese = multiHost.buildHostShortTags(
    [
      { serverId: "h1", label: "工作机", status: "online" },
      { serverId: "h2", label: "备用机", status: "online" },
    ],
    new Map(),
  );
  assert.deepEqual(chinese, { h1: "工", h2: "备" });
});

test("LiveSpeedSidebarItem renders per-host compact pills in split mode with overflow handling and running-dot fallback", () => {
  const registry = createLiveSpeedHostRegistry();
  const a = makeFakeHostClient({ serverId: "host-a", label: "Mac Studio" });
  const b = makeFakeHostClient({ serverId: "host-b", label: "Mac Mini" });
  const c = makeFakeHostClient({ serverId: "host-c", label: "Mac Book" });
  const stopA = connectLiveSpeedHost(a.client, { registry, hostId: "host-a", label: "Mac Studio" });
  const stopB = connectLiveSpeedHost(b.client, { registry, hostId: "host-b", label: "Mac Mini" });
  const stopC = connectLiveSpeedHost(c.client, { registry, hostId: "host-c", label: "Mac Book" });
  a.streams[0]!.push({ liveRate: 100, runningCount: 1, waiting: false });
  b.streams[0]!.push({ liveRate: 56, runningCount: 1, waiting: false });
  c.streams[0]!.push({ liveRate: 0, runningCount: 0, waiting: false });

  const hosts: PluginHostSummary[] = [
    { serverId: "host-a", label: "Mac Studio", status: "online" },
    { serverId: "host-b", label: "Mac Mini", status: "online" },
    { serverId: "host-c", label: "Mac Book", status: "online" },
  ];

  const harness = createUiTestHarness({
    hosts,
    registryMap: registry.read(),
    sidebarRateMode: "split",
  });
  harness.modules["./host-registry"] = {
    ...hostRegistry,
    useLiveClock: Date.now,
    useLiveSpeedHosts: () => registry.read(),
    useLiveSpeedHost: (id?: string | null) => (id ? registry.read().get(id) : undefined),
  };
  const { LiveSpeedSidebarItem } = harness.load("live-speed/sidebar");
  let tree = harness.renderer.render(
    harness.renderer.reactRuntime.jsx(LiveSpeedSidebarItem, {
      theme: lightTheme,
      host: { id: "host-a", label: "Mac Studio" },
      layout: { compact: false, platform: "web" },
      currentScreen: null,
      openScreen: () => {},
      openPopover: () => {},
    }),
  );
  let row = findAll(tree, (n) => n.type === "SidebarRow")[0];
  let trailingText = collectText(row?.props.trailing);
  assert.match(trailingText, /S 100\/s/);
  assert.match(trailingText, /M 56\/s/);
  assert.doesNotMatch(trailingText, /156\/s/);
  assert.doesNotMatch(trailingText, /\+1/);

  c.streams[0]!.push({ liveRate: 24, runningCount: 1, waiting: false });
  tree = harness.renderer.rerender();
  row = findAll(tree, (n) => n.type === "SidebarRow")[0];
  trailingText = collectText(row?.props.trailing);
  assert.match(trailingText, /S 100\/s/);
  assert.match(trailingText, /M 56\/s/);
  assert.match(trailingText, /\+1/);

  b.streams[0]!.push({ liveRate: 0, runningCount: 1, waiting: true });
  c.streams[0]!.push({ liveRate: 0, runningCount: 0, waiting: false });
  tree = harness.renderer.rerender();
  row = findAll(tree, (n) => n.type === "SidebarRow")[0];
  trailingText = collectText(row?.props.trailing);
  assert.match(trailingText, /S 100\/s/);
  assert.match(trailingText, /\bM\b/);

  a.streams[0]!.push({ liveRate: 0, runningCount: 0, waiting: false });
  b.streams[0]!.push({ liveRate: 0, runningCount: 0, waiting: false });
  tree = harness.renderer.rerender();
  row = findAll(tree, (n) => n.type === "SidebarRow")[0];
  assert.equal(row?.props.trailing, null);

  stopA();
  stopB();
  stopC();
});

test("LiveSpeedScreen multi-host toggle switches sidebar mode immediately and persists device setting, hidden on single host", () => {
  const registry = createLiveSpeedHostRegistry();
  const a = makeFakeHostClient({ serverId: "host-a", label: "Mac Studio" });
  const b = makeFakeHostClient({ serverId: "host-b", label: "Mac Mini" });
  const stopA = connectLiveSpeedHost(a.client, { registry, hostId: "host-a", label: "Mac Studio" });
  const stopB = connectLiveSpeedHost(b.client, { registry, hostId: "host-b", label: "Mac Mini" });
  a.streams[0]!.push({ liveRate: 100, runningCount: 1, waiting: false });
  b.streams[0]!.push({ liveRate: 56, runningCount: 1, waiting: false });

  const multiHosts: PluginHostSummary[] = [
    { serverId: "host-a", label: "Mac Studio", status: "online" },
    { serverId: "host-b", label: "Mac Mini", status: "online" },
  ];
  const harness = createUiTestHarness({
    hosts: multiHosts,
    registryMap: registry.read(),
    sidebarRateMode: "combined",
  });
  const { LiveSpeedScreen } = harness.load("live-speed/screen");
  const { LiveSpeedSidebarItem } = harness.load("live-speed/sidebar");

  let screenTree = harness.renderer.render(
    harness.renderer.reactRuntime.jsx(LiveSpeedScreen, {
      theme: lightTheme,
      host: { id: "host-a", label: "Mac Studio" },
      layout: { compact: false, platform: "web" },
      params: { tab: "tokens" },
      navigation: { openAgent: () => {}, openWorkspace: () => {} },
    }),
  );
  const toggleBtn = findPressables(screenTree, /侧栏速率/)[0];
  assert.ok(toggleBtn);
  assert.match(collectText(toggleBtn), /侧栏：总计/);

  (toggleBtn.props.onPress as () => void)();
  assert.equal(harness.savedSettings.length, 1);
  assert.deepEqual(harness.savedSettings[0], {
    values: { sidebarRateMode: "split" },
    revision: "1",
  });

  screenTree = harness.renderer.rerender();
  const updatedToggle = findPressables(screenTree, /侧栏速率/)[0];
  assert.match(collectText(updatedToggle), /侧栏：分机/);

  const sidebarTree = harness.renderer.render(
    harness.renderer.reactRuntime.jsx(LiveSpeedSidebarItem, {
      theme: lightTheme,
      host: { id: "host-a", label: "Mac Studio" },
      layout: { compact: false, platform: "web" },
      currentScreen: null,
      openScreen: () => {},
      openPopover: () => {},
    }),
  );
  const sidebarRow = findAll(sidebarTree, (n) => n.type === "SidebarRow")[0];
  const sidebarText = collectText(sidebarRow?.props.trailing);
  assert.match(sidebarText, /S 100\/s/);
  assert.match(sidebarText, /M 56\/s/);

  const singleHarness = createUiTestHarness({
    hosts: [{ serverId: "host-a", label: "Mac Studio", status: "online" }],
    registryMap: registry.read(),
  });
  const SingleScreen = singleHarness.load("live-speed/screen").LiveSpeedScreen;
  const singleTree = singleHarness.renderer.render(
    singleHarness.renderer.reactRuntime.jsx(SingleScreen, {
      theme: lightTheme,
      host: { id: "host-a", label: "Mac Studio" },
      layout: { compact: false, platform: "web" },
      params: { tab: "tokens" },
      navigation: { openAgent: () => {}, openWorkspace: () => {} },
    }),
  );
  assert.equal(findPressables(singleTree, /侧栏速率/).length, 0);

  stopA();
  stopB();
});
