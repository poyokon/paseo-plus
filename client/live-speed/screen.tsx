import { localTimeZone } from "../observatory/local-time";
import { InsightsPanel } from "../insights/panel";
import { PREVIEW_SERVER_ID, previewThemes, sampleFingerprint, sampleQuota, sampleStats, sampleTokens } from "../observatory/preview";
import { Button, Notice } from "../ui/primitives";
import { useQuery } from "@tanstack/react-query";
import { getStats, mergeStats } from "../../shared/observatory-stats";
import { currentReading } from "../../shared/quota";
import { StatsBoard, type SessionScopeTarget } from "../observatory/stats-board";
import { StatsBreakdown, type BreakdownDimension } from "../observatory/stats-breakdown";
import { StatsCompare } from "../observatory/stats-compare";
import { GlassPill, StatsHeader } from "../observatory/stats-common";
import { Badge, glow, gradient, hue, IconButton, isDarkTheme, Sheet, type Hue } from "../observatory/kit";
import { dashboardLayout, dashboardTabs, dashboardTab, type DashboardTab } from "./layout";
import type { PluginTheme } from "@getpaseo/plugin";
import {
  type PluginClientContext,
  type PluginHostSummary,
  type PluginScreenProps,
  useHosts,
  useRpc,
  useSubscription,
} from "@getpaseo/plugin/client";
import { Icon, ScrollView, useToast } from "@getpaseo/plugin/client/ui";
import { Component, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ComponentProps, type ReactNode } from "react";
import { Platform, Pressable, StyleSheet, Text, View, type ScrollView as NativeScrollView, type ViewStyle } from "react-native";
import {
  resetLiveSpeedRpc, watchLiveSpeedSubscription,
  type LiveSpeedSnapshot, type LiveSpeedWindow, type SidebarRateMode,
} from "../../shared/live-speed";
import { readQuotaRpc, type QuotaSnapshot } from "../../shared/quota";
import { readTokenStatsRpc, tokenTotal, type TokenStatsRange } from "../../shared/token-stats";
import { FingerprintOverviewTab } from "../fingerprint/overview-tab";

import { formatClock } from "./format";
import { createMultiHostLiveSpeedFeed, useLiveClock, useLiveSpeedHosts } from "./host-registry";
import { LiveRateCard } from "./live-rate";
import {
  buildHostLabels,
  mergeLiveSpeedSnapshots,
  mergeObservatoryStats,
  mergeQuotaSnapshots,
  mergeTokenStats,
  resolveOpenAgentTarget,
  resolveTargetHosts,
  type HostFailure,
  type HostLiveSpeedSnapshot,
  type HostObservatoryStats,
  type HostQuotaSnapshot,
  type HostScopeId,
  type HostScopeTarget,
  type HostTokenStats,
  type MergedQuotaSnapshot,
  type MergedStatsScope,
  type MergedStatsSnapshot,
  type MergedTokenStatsSnapshot,
} from "./multi-host";
import { QuotaCard } from "./quota-card";
import { useSidebarRateMode } from "./sidebar-mode";
import {
  BackfillProgress, BreakdownCard, CoverageFooter, DailyTrendCard, HeroSummaryCard, HoursAndRecordsCard,
  KpiTileGrid, TokenCompositionCard, TopSessionsCard,
} from "./token-sections";

const HAIRLINE = Platform.OS === "web" ? 1 : StyleSheet.hairlineWidth;
const RESET_CONFIRM_MS = 3_000;
const REFRESH_FEEDBACK_MS = 2_500;
type Colors = PluginTheme["colors"];
type IconName = NonNullable<ComponentProps<typeof Icon>["name"]>;

class SectionErrorBoundary extends Component<{
  sectionName: string; theme: PluginTheme; children: ReactNode;
}, { failed: boolean }> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  render() {
    if (!this.state.failed) return this.props.children;
    const { sectionName, theme: { colors } } = this.props;
    return (
      <View style={[styles.border, styles.smallCard, styles.gap8, { backgroundColor: colors.surface1, borderColor: colors.border }]}>
        <Text accessibilityRole="alert" style={[styles.text13, styles.bold, { color: colors.foreground }]}>
          {sectionName}暂时无法显示
        </Text>
        <Button theme={this.props.theme} label="重试此区块"
          onPress={() => this.setState({ failed: false })} />
      </View>
    );
  }
}

const skeletonHero = [{ width: 96, height: 14 }, { width: 144, height: 36 }, { width: "68%", height: 12 }] satisfies ViewStyle[];
const skeletonTile = [{ width: "65%", height: 10 }, { width: "84%", height: 22 }] satisfies ViewStyle[];

function SkeletonOverview({ colors, compact }: { colors: Colors; compact: boolean }) {
  const columns = compact ? 2 : 4;
  const card = [styles.border, styles.smallCard, styles.skeletonCard, { backgroundColor: colors.surface1, borderColor: colors.border }];
  const blocks = (sizes: ViewStyle[]) => sizes.map((size, index) => (
    <View key={index} style={[styles.placeholder, { backgroundColor: colors.surface2 }, size]} />
  ));
  return (
    <View accessible accessibilityLabel="正在读取 Token 统计" accessibilityState={{ busy: true }} style={styles.gap8}>
      <View style={[card, { minHeight: compact ? 156 : 122 }]}>{blocks(skeletonHero)}</View>
      <View style={[styles.row, styles.gap8]}>
        {Array.from({ length: columns }, (_, column) => (
          <View key={column} style={[card, styles.fill]}>{blocks(skeletonTile)}</View>
        ))}
      </View>
    </View>
  );
}

function HostScopeBar({
  theme,
  hosts,
  hostLabels,
  connectedHostIds,
  selectedHostId,
  onSelect,
  sidebarRateMode,
  onToggleSidebarRateMode,
}: {
  theme: PluginTheme;
  hosts: readonly PluginHostSummary[];
  hostLabels: Readonly<Record<string, string>>;
  connectedHostIds: ReadonlySet<string>;
  selectedHostId: HostScopeId;
  onSelect: (next: HostScopeId) => void;
  sidebarRateMode: SidebarRateMode;
  onToggleSidebarRateMode: () => void;
}) {
  const { colors } = theme;
  const onlineCount = hosts.filter((item) => item.status === "online").length;
  const allSelected = selectedHostId === "all";
  return (
    <ScrollView
      horizontal
      showsHorizontalScrollIndicator={false}
      style={{ flexGrow: 0 }}
      contentContainerStyle={[styles.rowCenter, styles.gap6, { paddingHorizontal: 12 }]}
      accessibilityRole="tablist"
    >
      <Pressable
        accessibilityRole="tab"
        accessibilityState={{ selected: allSelected }}
        aria-selected={allSelected}
        accessibilityLabel={`全部主机（${onlineCount}/${hosts.length} 在线）`}
        onPress={() => onSelect("all")}
        style={({ pressed }) => [
          styles.hostPill,
          {
            backgroundColor: allSelected ? colors.accent : colors.surface1,
            borderColor: allSelected ? colors.accent : colors.border,
            opacity: pressed ? 0.78 : 1,
          },
        ]}
      >
        <Icon name="Server" size={13} color={allSelected ? colors.accentForeground : colors.foregroundMuted} />
        <Text
          numberOfLines={1}
          style={[
            styles.text12,
            styles.semibold,
            { color: allSelected ? colors.accentForeground : colors.foreground },
          ]}
        >
          全部主机 ({onlineCount}/{hosts.length})
        </Text>
      </Pressable>
      {hosts.map((item) => {
        const selected = selectedHostId === item.serverId;
        const label = hostLabels[item.serverId] || item.label || item.serverId;
        const online = item.status === "online";
        const connected = online && connectedHostIds.has(item.serverId);
        const dotColor = connected
          ? colors.statusSuccess
          : online
            ? colors.statusWarning
            : colors.foregroundMuted;
        return (
          <Pressable
            key={item.serverId}
            accessibilityRole="tab"
            accessibilityState={{ selected }}
            aria-selected={selected}
            accessibilityLabel={`${label}${online ? "" : "（离线）"}`}
            onPress={() => onSelect(item.serverId)}
            style={({ pressed }) => [
              styles.hostPill,
              {
                backgroundColor: selected ? colors.accent : colors.surface1,
                borderColor: selected ? colors.accent : colors.border,
                opacity: pressed ? 0.78 : online ? 1 : 0.68,
              },
            ]}
          >
            <View style={[styles.hostDot, { backgroundColor: selected ? colors.accentForeground : dotColor }]} />
            <Text
              numberOfLines={1}
              style={[
                styles.text12,
                selected ? styles.bold : styles.medium,
                { color: selected ? colors.accentForeground : colors.foreground },
              ]}
            >
              {label}{online ? "" : " · 离线"}
            </Text>
          </Pressable>
        );
      })}
      <View style={[styles.scopeDivider, { backgroundColor: colors.border }]} />
      <Pressable
        accessibilityRole="switch"
        accessibilityState={{ checked: sidebarRateMode === "split" }}
        accessibilityLabel={
          sidebarRateMode === "split"
            ? "侧栏速率：分主机胶囊，点击切换为合并总计"
            : "侧栏速率：合并总计，点击切换为分主机胶囊"
        }
        onPress={onToggleSidebarRateMode}
        style={({ pressed }) => [
          styles.hostPill,
          {
            backgroundColor: sidebarRateMode === "split" ? colors.surface2 : colors.surface1,
            borderColor: sidebarRateMode === "split" ? colors.accent : colors.border,
            opacity: pressed ? 0.78 : 1,
          },
        ]}
      >
        <Icon
          name={sidebarRateMode === "split" ? "LayoutGrid" : "Layers"}
          size={13}
          color={sidebarRateMode === "split" ? colors.accent : colors.foregroundMuted}
        />
        <Text
          numberOfLines={1}
          style={[
            styles.text12,
            sidebarRateMode === "split" ? styles.semibold : styles.medium,
            { color: sidebarRateMode === "split" ? colors.accent : colors.foregroundMuted },
          ]}
        >
          {sidebarRateMode === "split" ? "侧栏：分机" : "侧栏：总计"}
        </Text>
      </Pressable>
    </ScrollView>
  );
}

type TokenRangeEntry = {
  zoneKey?: string;
  snapshot?: MergedTokenStatsSnapshot;
  error?: string;
  failedHosts?: HostFailure[];
  request?: { force: boolean; result: Promise<boolean> };
};
type TokenRangeCache = Record<string, TokenRangeEntry | undefined>;
type QuotaScopedState = {
  scopeKey: string;
  snapshot: MergedQuotaSnapshot | null;
};

const errorMessage = (error: unknown) => error instanceof Error ? error.message : String(error);

function formatHostFailures(prefix: string, failures: readonly HostFailure[]): string | null {
  if (failures.length === 0) return null;
  const detail = failures.map((item) => `${item.hostLabel}（${item.error}）`).join("；");
  return `${prefix}：${detail}`;
}

export function LiveSpeedScreen(props: PluginScreenProps) {
  return <LiveSpeedDashboard key={props.host.id} {...props} />;
}

function LiveSpeedDashboard({ host, theme: hostTheme, layout, navigation, params }: PluginScreenProps) {
  const search = (globalThis as { location?: { search?: string } }).location?.search;
  const requestedTab = dashboardTab(params?.tab, search);
  const [activeTab, setActiveTab] = useState<DashboardTab>(requestedTab);
  const [example, setExample] = useState<keyof typeof previewThemes | null>(null);
  const canPreview = host.id === PREVIEW_SERVER_ID;
  const demo = canPreview && example;
  const fingerprintDemo = useMemo(() => demo ? sampleFingerprint(Date.now()) : undefined, [demo]);
  const theme = demo ? previewThemes[demo] : hostTheme;
  const [range, setRange] = useState<TokenStatsRange>("7d");
  const [dimension, setDimension] = useState<BreakdownDimension>("models");
  const [scope, setScope] = useState<SessionScopeTarget | null>(null);

  const hosts = useHosts();
  const registry = useLiveSpeedHosts();
  const { mode: sidebarRateMode, setMode: setSidebarRateMode } = useSidebarRateMode();
  const isMultiHost = !canPreview && hosts.length > 1;
  const hostLabels = useMemo(() => buildHostLabels(hosts, registry, host), [hosts, registry, host]);
  const [pickedHost, setPickedHost] = useState<HostScopeId | null>(() => {
    const requestedHost = params?.hostId?.trim();
    return requestedHost || null;
  });

  const selectedHostId: HostScopeId = !isMultiHost
    ? host.id
    : pickedHost === "all"
      ? "all"
      : pickedHost && hosts.some((item) => item.serverId === pickedHost)
        ? pickedHost
        : "all";
  const isAllHosts = isMultiHost && selectedHostId === "all";

  const localGetStats = useRpc(getStats);
  const localResetLiveSpeed = useRpc(resetLiveSpeedRpc);
  const localReadTokenStats = useRpc(readTokenStatsRpc);
  const localReadQuota = useRpc(readQuotaRpc);

  const fallbackRpc = useMemo<PluginClientContext["rpc"]>(() => {
    return (async (contract: unknown, input: unknown) => {
      if (contract === getStats) return localGetStats(input as Parameters<typeof localGetStats>[0]);
      if (contract === readTokenStatsRpc) return localReadTokenStats(input as Parameters<typeof localReadTokenStats>[0]);
      if (contract === readQuotaRpc) return localReadQuota(input as Parameters<typeof localReadQuota>[0]);
      if (contract === resetLiveSpeedRpc) return localResetLiveSpeed(input as Parameters<typeof localResetLiveSpeed>[0]);
      throw new Error("当前主机未注册此 RPC");
    }) as PluginClientContext["rpc"];
  }, [localGetStats, localReadTokenStats, localReadQuota, localResetLiveSpeed]);

  const fallbackSubscribe = useMemo<PluginClientContext["subscribe"]>(() => {
    return (() => {
      throw new Error("当前主机实时订阅由本地桥接管理");
    }) as unknown as PluginClientContext["subscribe"];
  }, []);

  const rawResolved = resolveTargetHosts({
    selectedHostId,
    hosts,
    registry,
    hostLabels,
    currentHost: {
      id: host.id,
      label: host.label,
      rpc: fallbackRpc,
      subscribe: fallbackSubscribe,
    },
  });

  const stableTargetsRef = useRef<HostScopeTarget[]>([]);
  const targets = useMemo(() => {
    const prev = stableTargetsRef.current;
    const next = rawResolved.targets;
    if (
      prev.length === next.length &&
      prev.every(
        (item, index) =>
          item.hostId === next[index]!.hostId &&
          item.label === next[index]!.label &&
          item.rpc === next[index]!.rpc &&
          item.subscribe === next[index]!.subscribe,
      )
    ) {
      return prev;
    }
    stableTargetsRef.current = next;
    return next;
  }, [rawResolved.targets]);

  const targetIdsKey = useMemo(() => targets.map((item) => item.hostId).join(","), [targets]);
  const scopeCacheKey = isAllHosts ? `all:${targetIdsKey}` : selectedHostId;
  const offlineSelected = rawResolved.offlineSelected;

  const connectedHostIds = useMemo(() => {
    const ids = new Set<string>(registry.keys());
    ids.add(host.id);
    return ids;
  }, [registry, host.id]);

  const timeZone = localTimeZone();
  const utcOffsetMinutes = -new Date().getTimezoneOffset();
  const forceWalk = useRef(false);

  const execution = useQuery<{ snapshot: MergedStatsSnapshot | null; failedHosts: HostFailure[] }>({
    queryKey: ["paseo-plus", "execution-stats", selectedHostId, targetIdsKey, range, timeZone, utcOffsetMinutes],
    enabled: activeTab !== "insights" && activeTab !== "fingerprint" && activeTab !== "tokens" && !offlineSelected && targets.length > 0,
    queryFn: async () => {
      const forceRefresh = forceWalk.current;
      forceWalk.current = false;
      const settled = await Promise.allSettled(
        targets.map(async (target): Promise<HostObservatoryStats> => {
          const response = await target.rpc(getStats, { range, timeZone, utcOffsetMinutes, forceRefresh });
          return {
            hostId: target.hostId,
            hostLabel: isAllHosts ? target.label : undefined,
            snapshot: mergeStats(undefined, response),
          };
        }),
      );
      const fulfilled: HostObservatoryStats[] = [];
      const failedHosts: HostFailure[] = [];
      settled.forEach((result, index) => {
        const target = targets[index]!;
        if (result.status === "fulfilled") {
          fulfilled.push(result.value);
        } else {
          failedHosts.push({
            hostId: target.hostId,
            hostLabel: target.label,
            error: errorMessage(result.reason),
          });
        }
      });
      if (fulfilled.length === 0 && failedHosts.length > 0) {
        throw new Error(failedHosts.map((item) => (isAllHosts ? `${item.hostLabel}：${item.error}` : item.error)).join("；"));
      }
      return {
        snapshot: mergeObservatoryStats(fulfilled),
        failedHosts,
      };
    },
    refetchInterval: 30_000,
    retry: false,
  });

  const [diagnosticsOpen, setDiagnosticsOpen] = useState(false);
  const [windowMinutes, setWindowMinutes] = useState<LiveSpeedWindow>(30);
  const [localSnapshot, setLocalSnapshot] = useState<(LiveSpeedSnapshot & { receivedAt: number }) | null>(null);
  const localSubInput = useMemo(() => ({ windowMinutes }), [windowMinutes]);
  const receive = useCallback((event: LiveSpeedSnapshot) => setLocalSnapshot({ ...event, receivedAt: Date.now() }), []);
  const localSubState = useSubscription(watchLiveSpeedSubscription, localSubInput, receive);
  const localSubError =
    localSubState.status === "error"
      ? localSubState.error.message.trim() || "实时订阅异常"
      : localSubState.status === "closed"
        ? "实时订阅已关闭"
        : null;

  const remoteSubTargets = useMemo(
    () =>
      offlineSelected
        ? []
        : targets.filter((target) => target.hostId !== host.id && target.subscribe !== fallbackSubscribe),
    [offlineSelected, targets, host.id, fallbackSubscribe],
  );
  const remoteLiveFeed = useMemo(
    () => createMultiHostLiveSpeedFeed(remoteSubTargets, windowMinutes),
    [remoteSubTargets, windowMinutes],
  );
  const remoteLiveState = useSyncExternalStore(
    remoteLiveFeed.subscribe,
    remoteLiveFeed.read,
    remoteLiveFeed.read,
  );

  const liveNow = useLiveClock([localSnapshot?.receivedAt, ...remoteLiveState.receivedAt.values()]);
  const { snapshot, liveSubFailures, liveSubAllError } = useMemo(() => {
    const activeSnapshots: HostLiveSpeedSnapshot[] = [];
    const failures: HostFailure[] = [];

    for (const target of targets) {
      if (target.hostId === host.id) {
        if (localSubError) {
          failures.push({ hostId: target.hostId, hostLabel: target.label, error: localSubError });
        } else if (localSnapshot) {
          activeSnapshots.push({
            hostId: target.hostId,
            hostLabel: isAllHosts ? target.label : undefined,
            snapshot: localSnapshot,
            receivedAt: localSnapshot.receivedAt,
          });
        }
        continue;
      }
      const hostSnap = remoteLiveState.snapshots.get(target.hostId);
      if (hostSnap) {
        activeSnapshots.push({
          hostId: target.hostId,
          hostLabel: isAllHosts ? target.label : undefined,
          snapshot: hostSnap,
          receivedAt: remoteLiveState.receivedAt.get(target.hostId),
        });
      }
      const hostErr = remoteLiveState.errors.get(target.hostId);
      if (hostErr) {
        failures.push({ hostId: target.hostId, hostLabel: target.label, error: hostErr });
      }
    }

    const merged = mergeLiveSpeedSnapshots(activeSnapshots, { multiHost: isAllHosts, now: liveNow });
    const allErr =
      activeSnapshots.length === 0 && failures.length > 0
        ? failures.map((item) => (isAllHosts ? `${item.hostLabel}：${item.error}` : item.error)).join("；")
        : null;
    return {
      snapshot: merged,
      liveSubFailures: activeSnapshots.length > 0 ? failures : [],
      liveSubAllError: allErr,
    };
  }, [targets, host.id, localSnapshot, localSubError, remoteLiveState, isAllHosts, liveNow]);

  const tokenCacheRef = useRef<TokenRangeCache>({});
  const [tokenCache, setTokenCache] = useState(tokenCacheRef.current);
  const zoneKey = `${timeZone ?? ""}:${utcOffsetMinutes}`;
  const tokenCacheKey = `${scopeCacheKey}:${range}`;
  const tokenEntry = tokenCache[tokenCacheKey]?.zoneKey === zoneKey ? tokenCache[tokenCacheKey] : undefined;
  const tokenStats = useMemo(
    () => (tokenEntry?.snapshot && demo ? sampleTokens(tokenEntry.snapshot) : tokenEntry?.snapshot ?? null),
    [tokenEntry?.snapshot, demo],
  );
  const stats = useMemo(
    () => (execution.data?.snapshot && demo ? sampleStats(execution.data.snapshot) : execution.data?.snapshot ?? undefined),
    [demo, execution.data?.snapshot],
  );
  const [quotaState, setQuotaState] = useState<QuotaScopedState>({ scopeKey: scopeCacheKey, snapshot: null });
  const reading = quotaState.scopeKey === scopeCacheKey ? quotaState.snapshot : null;
  const quota: MergedQuotaSnapshot | null = useMemo(() => (demo ? sampleQuota(Date.now()) : reading), [demo, reading]);
  const [quotaLoading, setQuotaLoading] = useState(false);
  const [contentWidth, setContentWidth] = useState(0);
  const [resetting, setResetting] = useState(false);
  const [resetConfirm, setResetConfirm] = useState<{ hostId: string; deadline: number } | null>(null);
  const [resetTargetHostId, setResetTargetHostId] = useState<string>(host.id);
  const [refreshPhase, setRefreshPhase] = useState<"idle" | "requesting" | "settling">("idle");
  const [updatedAt, setUpdatedAt] = useState<number | null>(null);
  const resetConfirmRef = useRef<{ hostId: string; deadline: number } | null>(null);
  const resetInFlight = useRef(false);
  const scrollRef = useRef<NativeScrollView>(null);

  const toast = useToast();

  const mountedRef = useRef(true);
  const quotaReqIdRef = useRef(0);
  const feedbackTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const resetTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [prevParamTab, setPrevParamTab] = useState(requestedTab);

  if (requestedTab !== prevParamTab) {
    setPrevParamTab(requestedTab);
    setActiveTab(requestedTab);
  }

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (feedbackTimerRef.current) clearTimeout(feedbackTimerRef.current);
      if (resetTimerRef.current) clearTimeout(resetTimerRef.current);
    };
  }, []);

  const clearResetConfirm = useCallback(() => {
    resetConfirmRef.current = null;
    setResetConfirm(null);
    if (resetTimerRef.current) {
      clearTimeout(resetTimerRef.current);
      resetTimerRef.current = null;
    }
  }, []);

  const selectHostScope = useCallback((next: HostScopeId) => {
    clearResetConfirm();
    setPickedHost(next);
  }, [clearResetConfirm]);

  const selectResetTarget = useCallback((nextHostId: string) => {
    clearResetConfirm();
    setResetTargetHostId(nextHostId);
  }, [clearResetConfirm]);

  const fetchTokenStats = useCallback(
    (targetRange: TokenStatsRange, forceRefresh = false): Promise<boolean> => {
      if (offlineSelected || targets.length === 0) return Promise.resolve(false);
      const cacheKey = `${scopeCacheKey}:${targetRange}`;
      const cached = tokenCacheRef.current[cacheKey];
      const entry = cached?.zoneKey === zoneKey ? cached : undefined;
      if (entry?.request && (!forceRefresh || entry.request.force)) return entry.request.result;

      const update = (next: TokenRangeEntry) => {
        tokenCacheRef.current = { ...tokenCacheRef.current, [cacheKey]: { ...next, zoneKey } };
        setTokenCache(tokenCacheRef.current);
      };
      const finish = (next: TokenRangeEntry) => {
        if (!mountedRef.current || tokenCacheRef.current[cacheKey]?.request?.result !== request) return false;
        update(next);
        return next.error === undefined && (next.failedHosts?.length ?? 0) === 0;
      };
      const request: Promise<boolean> = Promise.resolve().then(async () => {
        const settled = await Promise.allSettled(
          targets.map(async (target): Promise<HostTokenStats> => {
            const snap = await target.rpc(readTokenStatsRpc, {
              range: targetRange,
              utcOffsetMinutes,
              timeZone,
              forceRefresh,
            });
            if (snap.range !== targetRange) throw new Error("返回的统计区间与请求不符");
            return {
              hostId: target.hostId,
              hostLabel: isAllHosts ? target.label : undefined,
              snapshot: snap,
            };
          }),
        );
        const fulfilled: HostTokenStats[] = [];
        const failedHosts: HostFailure[] = [];
        settled.forEach((result, index) => {
          const target = targets[index]!;
          if (result.status === "fulfilled") {
            fulfilled.push(result.value);
          } else {
            failedHosts.push({
              hostId: target.hostId,
              hostLabel: target.label,
              error: errorMessage(result.reason),
            });
          }
        });
        if (fulfilled.length === 0) {
          const err = failedHosts.map((item) => (isAllHosts ? `${item.hostLabel}：${item.error}` : item.error)).join("；") || "读取失败";
          return finish({ snapshot: entry?.snapshot, error: err });
        }
        const merged = mergeTokenStats(fulfilled);
        return finish({
          snapshot: merged ?? entry?.snapshot,
          failedHosts: failedHosts.length > 0 ? failedHosts : undefined,
        });
      });
      update({ ...entry, request: { force: forceRefresh, result: request } });
      return request;
    },
    [offlineSelected, targets, scopeCacheKey, timeZone, utcOffsetMinutes, zoneKey, isAllHosts],
  );

  const fetchQuota = useCallback(
    async (forceRefresh = false) => {
      if (offlineSelected || targets.length === 0) return false;
      const reqId = ++quotaReqIdRef.current;
      const reqScopeKey = scopeCacheKey;
      setQuotaLoading(true);
      try {
        const settled = await Promise.allSettled(
          targets.map(async (target): Promise<HostQuotaSnapshot> => {
            const result = await target.rpc(readQuotaRpc, { forceRefresh });
            return {
              hostId: target.hostId,
              hostLabel: target.label,
              snapshot: result,
            };
          }),
        );
        if (!mountedRef.current || reqId !== quotaReqIdRef.current) return false;
        const inputs: HostQuotaSnapshot[] = settled.map((result, index) => {
          const target = targets[index]!;
          if (result.status === "fulfilled") return result.value;
          return {
            hostId: target.hostId,
            hostLabel: target.label,
            snapshot: {
              generatedAt: Date.now(),
              refreshing: false,
              error: errorMessage(result.reason),
              accounts: [],
            } satisfies QuotaSnapshot,
          };
        });
        const merged = mergeQuotaSnapshots(inputs, { showHostLabel: isAllHosts });
        setQuotaState({ scopeKey: reqScopeKey, snapshot: merged });
        return Boolean(merged && (merged.refreshing || (merged.error === null && !merged.hostErrors?.length)));
      } catch (error) {
        if (!mountedRef.current || reqId !== quotaReqIdRef.current) return false;
        setQuotaState((prev) => ({
          scopeKey: reqScopeKey,
          snapshot: {
            ...(prev.scopeKey === reqScopeKey && prev.snapshot
              ? prev.snapshot
              : { generatedAt: Date.now(), accounts: [] }),
            refreshing: false,
            error: errorMessage(error),
          },
        }));
        return false;
      } finally {
        if (mountedRef.current && reqId === quotaReqIdRef.current) setQuotaLoading(false);
      }
    },
    [offlineSelected, targets, scopeCacheKey, isAllHosts],
  );

  useEffect(() => { void fetchTokenStats(range); }, [fetchTokenStats, range]);

  const backfillDone = tokenStats ? tokenStats.coverage.backfill.status !== "scanning" : false;
  useEffect(() => {
    const timer = setInterval(() => void fetchTokenStats(range), backfillDone ? 30_000 : 3_000);
    return () => clearInterval(timer);
  }, [backfillDone, fetchTokenStats, range]);

  useEffect(() => { void fetchQuota(); }, [fetchQuota]);

  const quotaRefreshing = quota?.refreshing === true;
  useEffect(() => {
    if (quotaLoading) return;
    const timer = setTimeout(() => void fetchQuota(), quotaRefreshing ? 5_000 : 5 * 60_000);
    return () => clearTimeout(timer);
  }, [quotaLoading, quotaRefreshing, quota?.generatedAt, fetchQuota]);

  if (refreshPhase === "settling" && !quotaLoading && !quotaRefreshing) {
    setRefreshPhase("idle");
    if (!quota?.error) {
      setUpdatedAt(Date.now());
      if (feedbackTimerRef.current) clearTimeout(feedbackTimerRef.current);
      feedbackTimerRef.current = setTimeout(() => {
        if (mountedRef.current) setUpdatedAt(null);
      }, REFRESH_FEEDBACK_MS);
    }
  }

  const padding = layout.compact ? 16 : 24;
  const { wide, compact: compactStats } = dashboardLayout(contentWidth, layout.compact);

  const pair = (left: ReactNode, right: ReactNode, ratio: number) =>
    wide ? (
      <View style={[styles.row, styles.pair]}>
        <View style={[styles.fill, { flex: ratio }]}>{left}</View>
        <View style={styles.fill}>{right}</View>
      </View>
    ) : <>{left}{right}</>;

  const effectiveResetTarget = useMemo(() => {
    if (!isAllHosts) return targets[0] ?? null;
    return (
      targets.find((item) => item.hostId === resetTargetHostId) ??
      targets.find((item) => item.hostId === host.id) ??
      targets[0] ??
      null
    );
  }, [isAllHosts, targets, resetTargetHostId, host.id]);

  const handleReset = useCallback(async () => {
    if (resetInFlight.current || !effectiveResetTarget) return;
    const now = Date.now();
    const armed = resetConfirmRef.current;
    if (!armed || armed.hostId !== effectiveResetTarget.hostId || now >= armed.deadline) {
      const next = { hostId: effectiveResetTarget.hostId, deadline: now + RESET_CONFIRM_MS };
      resetConfirmRef.current = next;
      setResetConfirm(next);
      if (resetTimerRef.current) clearTimeout(resetTimerRef.current);
      resetTimerRef.current = setTimeout(() => {
        if (!mountedRef.current || resetConfirmRef.current !== next) return;
        resetConfirmRef.current = null;
        setResetConfirm(null);
      }, RESET_CONFIRM_MS);
      return;
    }
    clearResetConfirm();
    resetInFlight.current = true;
    setResetting(true);
    try {
      const { ok } = await effectiveResetTarget.rpc(resetLiveSpeedRpc, {});
      if (!ok) throw new Error("清空统计失败");
      if (!mountedRef.current) return;
      toast.show(
        isMultiHost
          ? `已清空「${effectiveResetTarget.label}」实时速度账本与校准`
          : "已清空实时速度账本与校准",
        { variant: "success" },
      );
    } catch {
      if (mountedRef.current) toast.error("清空统计失败");
    } finally {
      resetInFlight.current = false;
      if (mountedRef.current) setResetting(false);
    }
  }, [effectiveResetTarget, clearResetConfirm, isMultiHost, toast]);

  const openAgent = useCallback(
    (agentId: string, serverId?: string) => {
      if (!navigation) return;
      navigation.openAgent(resolveOpenAgentTarget(agentId, serverId, selectedHostId, host.id));
    },
    [navigation, selectedHostId, host.id],
  );

  const calibrationEntries = Object.entries(snapshot?.calibrations ?? {}).slice(0, 8);

  const handleRefreshAll = async () => {
    if (refreshPhase !== "idle") return;
    setUpdatedAt(null);
    setRefreshPhase("requesting");
    const results = await Promise.all([fetchTokenStats(range, true), fetchQuota(true)]);
    if (mountedRef.current) setRefreshPhase(results.every(Boolean) ? "settling" : "idle");
  };

  const tokenRangeTotal = tokenStats ? tokenTotal(tokenStats.totals) : 0;

  type BreakdownKind = "models" | "sources" | "providers" | "projects";
  const breakdown = (kind: BreakdownKind, title: string, icon: IconName, color: Hue, defaultLimit?: number) => tokenStats && (
    <SectionErrorBoundary sectionName={title} theme={theme}>
      <BreakdownCard theme={theme} title={title} icon={icon} color={color}
        rows={tokenStats[kind]} kind={kind} total={tokenRangeTotal} defaultLimit={defaultLimit} />
    </SectionErrorBoundary>
  );

  const { colors } = theme;
  const foreground = { color: colors.foreground };
  const muted = { color: colors.foregroundMuted };
  const tokenError = tokenEntry?.error;
  const tokenPartialNotice = formatHostFailures("部分主机历史 Token 统计加载失败，已展示其余在线主机汇总", tokenEntry?.failedHosts ?? []);
  const livePartialNotice = formatHostFailures("部分主机实时订阅异常，其余在线主机仍正常汇总", liveSubFailures);
  const statsPartialNotice = formatHostFailures("部分主机统计读取失败，已展示其余在线主机汇总", execution.data?.failedHosts ?? []);

  const errors = [
    tokenError ? `历史 Token 统计加载异常：${tokenError}` : null,
    quota?.error ? `Provider 额度读取异常：${quota.error}` : null,
    liveSubAllError ? `实时订阅异常：${liveSubAllError}` : null,
  ];
  const warnings = [tokenPartialNotice, livePartialNotice];
  const refreshing = refreshPhase !== "idle";
  const confirmingReset = Boolean(
    resetConfirm && effectiveResetTarget && resetConfirm.hostId === effectiveResetTarget.hostId,
  );

  const statsProps = {
    theme, compact: layout.compact || contentWidth < 850, stats, loading: execution.isFetching,
    error: execution.error?.message, range, onRange: setRange,
    onRefresh: () => {
      forceWalk.current = true;
      void execution.refetch();
      if (activeTab === "board") void handleRefreshAll();
    },
  };
  const showTab = (next: DashboardTab) => {
    setActiveTab(next);
    scrollRef.current?.scrollTo({ y: 0, animated: false });
  };
  const toTokens = () => showTab("tokens");
  const tightest = quota?.accounts.flatMap(account => account.windows.map(item => ({
    item,
    source: isAllHosts && account.hostLabel && (account.hostLabels?.length ?? 0) <= 1
      ? `${account.hostLabel} · ${account.source}`
      : account.source,
    current: !quota.error && currentReading(account, item, Date.now()),
  }))).filter(entry => entry.item.usedPct !== null).sort((a, b) => Number(b.current) - Number(a.current)
    || Number(b.item.alarm) - Number(a.item.alarm) || b.item.usedPct! - a.item.usedPct!)[0];
  const scopes: MergedStatsScope[] = (execution.data?.snapshot?.scopes.filter(entry => entry.scope === scope) ?? []);

  const insightsHostId = isAllHosts ? host.id : selectedHostId;
  const insightsEntry = registry.get(insightsHostId);
  const insightsHostLabel = hostLabels[insightsHostId] || insightsHostId;
  const insightsRpc = insightsEntry?.rpc;
  const insightsUnavailable = !canPreview && insightsHostId !== host.id && !insightsEntry;

  const selectedHostLabel = selectedHostId === "all" ? "全部主机" : (hostLabels[selectedHostId] || selectedHostId);
  const selectedHostOffline = selectedHostId !== "all" && hosts.some((item) => item.serverId === selectedHostId && item.status !== "online");
  const offlineNotice = offlineSelected ? (
    <View style={styles.gap8}>
      <Notice
        theme={theme}
        tone="warning"
        message={`主机「${selectedHostLabel}」当前离线或尚未连接，暂无法读取统计数据。`}
      />
      <View style={styles.row}>
        <Button theme={theme} size="sm" variant="secondary" label="切换到全部主机" onPress={() => selectHostScope("all")} />
      </View>
    </View>
  ) : null;

  return (
    <ScrollView ref={scrollRef} style={[styles.flex, { backgroundColor: colors.surface0 }]}
      contentContainerStyle={[styles.scrollContent, styles.gap14, { padding, paddingBottom: padding + 20 }]}>
      <View onLayout={({ nativeEvent }) => setContentWidth(Math.round(nativeEvent.layout.width))} style={styles.screenContent}>
        <ScrollView horizontal showsHorizontalScrollIndicator={false} style={{ flexGrow: 0 }}
          contentContainerStyle={{ gap: 4, alignItems: "center", padding: 12 }} accessibilityRole="tablist">
          {dashboardTabs.map(({ key, label, icon, colors: tabColors }) => {
            const selected = activeTab === key;
            return <Pressable key={key} accessibilityRole="tab" accessibilityState={{ selected }} aria-selected={selected}
              accessibilityLabel={label} onPress={() => showTab(key)}
              style={(state) => [styles.rowCenter, { gap: compactStats ? 3 : 6 },
                { borderRadius: 24, paddingHorizontal: compactStats ? 5 : 16, minHeight: 38, opacity: state.pressed ? 0.75 : 1 },
                selected ? [gradient(theme, tabColors, { angle: 120 }), glow(theme, hue(theme, tabColors[1]), 12)]
                  : (state as { hovered?: boolean }).hovered && { backgroundColor: hue(theme, tabColors[0], "soft") }]}>
              <Icon name={icon} size={compactStats ? 14 : 16} color={selected ? "#ffffff" : hue(theme, tabColors[0], isDarkTheme(theme) ? "solid" : "text")} />
              <Text numberOfLines={1} style={{ fontWeight: "700", fontSize: compactStats ? 13 : 14, color: selected ? "#ffffff" : colors.foreground }}>{label}</Text>
            </Pressable>;
          })}
        </ScrollView>
        {isMultiHost && (
          <HostScopeBar
            theme={theme}
            hosts={hosts}
            hostLabels={hostLabels}
            connectedHostIds={connectedHostIds}
            selectedHostId={selectedHostId}
            onSelect={selectHostScope}
            sidebarRateMode={sidebarRateMode}
            onToggleSidebarRateMode={() =>
              setSidebarRateMode(sidebarRateMode === "split" ? "combined" : "split")
            }
          />
        )}
        {canPreview && <View style={[styles.rowCenter, styles.gap8, { flexWrap: "wrap" }]}>
          <Text style={[muted, styles.text12]}>{demo ? "示例数据" : "隔离预览"}</Text>
          {(["light", "dark"] as const).map(mode => <Button key={mode} theme={theme} size="sm" variant="ghost"
            label={mode === "light" ? "浅色示例" : "深色示例"} onPress={() => setExample(mode)} />)}
          {demo && <Button theme={theme} size="sm" variant="ghost" label="退出" onPress={() => setExample(null)} />}
        </View>}
        {activeTab === "board" ? (
          offlineNotice ?? (
            <SectionErrorBoundary theme={theme} sectionName="看板">
              {statsPartialNotice && <Notice theme={theme} message={statsPartialNotice} tone="warning" />}
              <StatsBoard {...statsProps} showHostBadge={isAllHosts} onOpenAgent={navigation ? openAgent : undefined} onOpenScope={setScope}
                onOpenBreakdown={() => { setDimension("models"); showTab("breakdown"); }}
                tokens={tokenStats ? { today: tokenStats.daily.at(-1) ? tokenTotal(tokenStats.daily.at(-1)!) : 0, onOpen: toTokens } : undefined}
                quota={tightest && <GlassPill label={tightest.current ? "额度 · "+tightest.source : "读数 "+formatClock(tightest.item.readingAt)}
                  value={Math.round(tightest.item.usedPct!) + "%"} icon="Gauge" onPress={toTokens} />} />
              <Sheet title="会话状态 · 最多显示 40 个" open={scope !== null} onClose={() => setScope(null)}>
                {scopes.length === 0 && <Text style={muted}>暂无匹配会话</Text>}
                {scopes.map(entry => <Pressable key={`${entry.hostId ?? host.id}:${entry.scope}:${entry.id}`} accessibilityRole="button"
                  onPress={() => { setScope(null); openAgent(entry.id, entry.hostId); }}
                  style={[styles.rowCenter, styles.gap8, { paddingVertical: 10 }]}>
                  <Text numberOfLines={1} style={[foreground, styles.fill]}>{entry.title}</Text>
                  {isAllHosts && entry.hostLabel && <Badge theme={theme} tone="blue" label={entry.hostLabel} />}
                </Pressable>)}
              </Sheet>
            </SectionErrorBoundary>
          )
        ) : activeTab === "breakdown" ? (
          offlineNotice ?? (
            <SectionErrorBoundary theme={theme} sectionName="明细">
              {statsPartialNotice && <Notice theme={theme} message={statsPartialNotice} tone="warning" />}
              <StatsBreakdown {...statsProps} dimension={dimension} onDimension={setDimension} />
            </SectionErrorBoundary>
          )
        ) : activeTab === "compare" ? (
          offlineNotice ?? (
            <SectionErrorBoundary theme={theme} sectionName="横评">
              {statsPartialNotice && <Notice theme={theme} message={statsPartialNotice} tone="warning" />}
              <StatsCompare {...statsProps} />
            </SectionErrorBoundary>
          )
        ) : activeTab === "insights" ? (
          offlineNotice ?? (
            insightsUnavailable ? (
              <View style={styles.gap8}>
                <Notice
                  theme={theme}
                  tone="warning"
                  message={`主机「${insightsHostLabel}」的智能分析尚未连接，请稍候或切换到当前主机。`}
                />
                <View style={styles.row}>
                  <Button theme={theme} size="sm" variant="secondary" label={`切换到 ${hostLabels[host.id] || host.id}`} onPress={() => selectHostScope(host.id)} />
                </View>
              </View>
            ) : (
              <SectionErrorBoundary theme={theme} sectionName="智能分析">
                {isAllHosts && (
                  <Notice
                    theme={theme}
                    tone="info"
                    message={`智能分析按单台主机管理，当前展示「${insightsHostLabel}」，可在顶部切换其他主机。`}
                  />
                )}
                <InsightsPanel
                  key={insightsHostId}
                  host={insightsHostId}
                  rpc={insightsRpc}
                  theme={theme}
                  wide={wide}
                  preview={canPreview}
                  openAgent={navigation ? (id, serverId) => openAgent(id, serverId ?? insightsHostId) : undefined}
                  top={() => scrollRef.current?.scrollTo({ y: 0, animated: false })}
                />
              </SectionErrorBoundary>
            )
          )
        ) : activeTab === "fingerprint" ? (
          selectedHostOffline ? offlineNotice : (
            <SectionErrorBoundary sectionName="会话指纹总览" theme={theme}>
              <FingerprintOverviewTab
                theme={theme}
                preview={fingerprintDemo}
                twoColumns={contentWidth >= 960}
                hostId={isMultiHost ? selectedHostId : undefined}
                hostLabels={isMultiHost ? hostLabels : undefined}
              />
            </SectionErrorBoundary>
          )
        ) : offlineNotice ? (
          offlineNotice
        ) : (
          <>
        <StatsHeader theme={theme} compact={compactStats} range={range} onRange={setRange}
          onRefresh={handleRefreshAll} loading={refreshing} generatedAt={tokenStats ? updatedAt ?? tokenStats.generatedAt : undefined}
          extra={<IconButton theme={theme} icon="SlidersHorizontal" size="sm" label="实时诊断与校准" onPress={() => setDiagnosticsOpen(true)} />}
          infoTitle="Token 与速度统计口径" info={[
            isAllHosts
              ? "全主机视图并发汇总全部在线主机的 CLI 日志与实时流速，单台主机失败会自动降级而不阻断其他主机。"
              : "按设备时区汇总本机 CLI 日志。总量含缓存读写与新输入，输出含日志报告的思考 Token。环比取上一等长周期。",
            "实时值汇总流式估测与净解码速率。空闲时归零。半透明脉冲代表缺少时长的整轮输出，不计入速率和峰值。",
            "额度由 Paseo 提供。进度条刻度表示已过时间占比，超前超过一个百分点时发光。短窗按近期速率，长窗按本期节奏预测。",
            "读取失败或读数超过 15 分钟后停用告警。虚线仅为估算，实际额度以服务商为准。",
          ]} />
        {errors.map((message) => message && <Notice key={message} theme={theme} message={message} tone="danger" />)}
        {warnings.map((message) => message && <Notice key={message} theme={theme} message={message} tone="warning" />)}

        {!tokenStats && (!tokenError || tokenEntry?.request) && <SkeletonOverview colors={colors} compact={compactStats} />}

        {tokenStats && (
          <SectionErrorBoundary sectionName="用量总览" theme={theme}>
            <HeroSummaryCard theme={theme} tokenStats={tokenStats} live={snapshot} compact={compactStats} />
          </SectionErrorBoundary>
        )}

        <SectionErrorBoundary sectionName="Provider 额度" theme={theme}>
          <QuotaCard theme={theme} compact={compactStats} snapshot={quota}
            loading={quotaLoading || refreshing} showHostBadge={isAllHosts} onRefresh={() => void fetchQuota(true)} />
        </SectionErrorBoundary>

        {tokenStats && (
            <SectionErrorBoundary sectionName="用量指标" theme={theme}>
              <KpiTileGrid theme={theme} tokenStats={tokenStats} width={compactStats ? Math.min(contentWidth || 360, 559) : contentWidth || 960} />
            </SectionErrorBoundary>
        )}

        <SectionErrorBoundary sectionName="实时流速" theme={theme}>
          <LiveRateCard
            theme={theme}
            snapshot={snapshot}
            error={liveSubAllError}
            windowMinutes={windowMinutes}
            onWindow={setWindowMinutes}
            showHostBadge={isAllHosts}
            onOpenAgent={navigation ? openAgent : undefined}
          />
        </SectionErrorBoundary>

        {tokenStats && (
          <>
            {pair(
              <SectionErrorBoundary sectionName="每日趋势" theme={theme}>
                <DailyTrendCard theme={theme} tokenStats={tokenStats} />
              </SectionErrorBoundary>,
              <SectionErrorBoundary sectionName="Token 构成" theme={theme}>
                <TokenCompositionCard theme={theme} counts={tokenStats.totals} />
              </SectionErrorBoundary>,
              1.4,
            )}
            {pair(
              <View style={styles.gap14}>
                {breakdown("models", "模型用量", "Cpu", "cyan", 8)}
                {breakdown("sources", "按 CLI 工具来源", "Layers", "amber")}
              </View>,
              <View style={styles.gap14}>
                {breakdown("providers", "按 Paseo Provider 配置", "Network", "violet")}
                {breakdown("projects", "项目用量", "FolderGit2", "blue")}
              </View>,
              1.15,
            )}
            {pair(
              <SectionErrorBoundary sectionName="会话排行" theme={theme}>
                <TopSessionsCard theme={theme} tokenStats={tokenStats} showHostBadge={isAllHosts} onOpenAgent={navigation ? openAgent : undefined} />
              </SectionErrorBoundary>,
              <SectionErrorBoundary sectionName="小时分布与纪录" theme={theme}>
                <HoursAndRecordsCard theme={theme} tokenStats={tokenStats} />
              </SectionErrorBoundary>,
              1.2,
            )}
          </>
        )}
        {tokenStats && (
          <SectionErrorBoundary sectionName="回填进度" theme={theme}>
            <BackfillProgress theme={theme} tokenStats={tokenStats} />
          </SectionErrorBoundary>
        )}
        {tokenStats && (
          <SectionErrorBoundary sectionName="日志覆盖汇总" theme={theme}>
            <CoverageFooter theme={theme} tokenStats={tokenStats} />
          </SectionErrorBoundary>
        )}
        <Sheet title="实时诊断与校准" open={diagnosticsOpen} onClose={() => setDiagnosticsOpen(false)}>
            <View style={[styles.gap8, styles.diagnosticsBody, { borderTopColor: colors.border }]}>
              <Text style={[styles.text12, muted]}>
                Token 统计以本机 CLI 日志为准。输入含缓存，输出含日志上报的思考 Token；实时流速汇总当前运行中会话的实时流与净解码速度，全部空闲时归零。
              </Text>
              <Text style={[styles.text12, muted]}>
                Antigravity（agy）历史日志缺少单步结束时间。相关调用计入 Token 用量，速率统计仅纳入有可靠时长的调用。
              </Text>
              <Text style={[styles.text12, styles.semibold, foreground]}>实时流模型校准（可见字符/tok）</Text>
              <View style={[styles.row, styles.wrap, styles.gap8]}>
                {calibrationEntries.length > 0 ? calibrationEntries.map(([model, ratio]) => (
                  <Text key={model} style={[styles.text12, styles.tabular, muted]}>{model} {ratio.toFixed(2)}</Text>
                )) : <Text style={[styles.text12, muted]}>暂无校准数据</Text>}
              </View>
              {isAllHosts && targets.length > 0 && (
                <View style={styles.gap6}>
                  <Text style={[styles.text12, muted]}>
                    全主机视图下，清空实时速度缓存需指定单台在线主机执行（不影响其他主机）：
                  </Text>
                  <View style={[styles.row, styles.wrap, styles.gap6]}>
                    {targets.map((target) => {
                      const picked = effectiveResetTarget?.hostId === target.hostId;
                      return (
                        <Pressable
                          key={target.hostId}
                          accessibilityRole="button"
                          accessibilityState={{ selected: picked }}
                          onPress={() => selectResetTarget(target.hostId)}
                          style={[
                            styles.hostPill,
                            {
                              backgroundColor: picked ? colors.accent : colors.surface2,
                              borderColor: picked ? colors.accent : colors.border,
                            },
                          ]}
                        >
                          <Text
                            style={[
                              styles.text12,
                              picked ? styles.bold : styles.medium,
                              { color: picked ? colors.accentForeground : colors.foreground },
                            ]}
                          >
                            {target.label}
                          </Text>
                        </Pressable>
                      );
                    })}
                  </View>
                </View>
              )}
              <View style={styles.diagnosticsActions}>
                <Button
                  theme={theme}
                  size="sm"
                  disabled={resetting || !effectiveResetTarget}
                  variant={confirmingReset ? "danger" : "secondary"}
                  accessibilityLabel={
                    confirmingReset
                      ? `确认清空${effectiveResetTarget && isMultiHost ? ` ${effectiveResetTarget.label} ` : ""}实时速度缓存`
                      : `清空${effectiveResetTarget && isMultiHost ? ` ${effectiveResetTarget.label} ` : ""}实时速度缓存`
                  }
                  label={
                    resetting
                      ? "清空中…"
                      : confirmingReset
                        ? isMultiHost && effectiveResetTarget
                          ? `确认清空「${effectiveResetTarget.label}」？`
                          : "确认清空？"
                        : isMultiHost && effectiveResetTarget
                          ? `清空「${effectiveResetTarget.label}」实时缓存`
                          : "清空实时缓存"
                  }
                  icon={confirmingReset ? "TriangleAlert" : "RotateCcw"}
                  busy={resetting}
                  onPress={() => void handleReset()}
                />
              </View>
            </View>
        </Sheet>
          </>
        )}
      </View>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  row: { flexDirection: "row" },
  rowCenter: { flexDirection: "row", alignItems: "center" },
  wrap: { flexWrap: "wrap" },
  spread: { justifyContent: "space-between" },
  flex: { flex: 1 },
  fill: { flex: 1, minWidth: 0 },
  shrink: { flexShrink: 1 },
  gap4: { gap: 4 },
  gap6: { gap: 6 },
  gap8: { gap: 8 },
  gap14: { gap: 14 },
  border: { borderWidth: HAIRLINE },
  text12: { fontSize: 12 },
  text13: { fontSize: 13 },
  medium: { fontWeight: "500" },
  semibold: { fontWeight: "600" },
  bold: { fontWeight: "700" },
  heavy: { fontWeight: "800" },
  tabular: { fontVariant: ["tabular-nums"] },
  scrollContent: { maxWidth: 1180, width: "100%", alignSelf: "center" },
  screenContent: { gap: 14, width: "100%" },
  smallCard: { borderRadius: 14, padding: 14 },
  skeletonCard: { gap: 10 },
  placeholder: { borderRadius: 5 },
  pair: { gap: 14, alignItems: "stretch" },
  diagnosticsBody: { paddingBottom: 14, paddingTop: 10, borderTopWidth: HAIRLINE },
  diagnosticsActions: { flexDirection: "row", paddingTop: 4 },
  hostPill: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    minHeight: 30,
    paddingHorizontal: 10,
    borderRadius: 999,
    borderWidth: HAIRLINE,
  },
  hostDot: {
    width: 7,
    height: 7,
    borderRadius: 4,
  },
  scopeDivider: {
    width: HAIRLINE,
    height: 18,
    marginHorizontal: 2,
  },
});
