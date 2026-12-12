import type { PluginTheme } from "@getpaseo/plugin";
import { type PluginScreenProps, useRpc, useSettings, useSubscription } from "@getpaseo/plugin/client";
import { Icon, ScrollView, useToast } from "@getpaseo/plugin/client/ui";
import { Component, useCallback, useEffect, useMemo, useRef, useState, type ComponentProps, type ReactNode } from "react";
import { Platform, Pressable, StyleSheet, Text, View, type ScrollView as NativeScrollView, type ViewStyle } from "react-native";
import {
  resetLiveSpeedRpc, watchLiveSpeedSubscription,
  type LiveSpeedSnapshot, type LiveSpeedWindow,
} from "../../shared/live-speed";
import { readQuotaRpc, type QuotaSnapshot } from "../../shared/quota";
import { TOKEN_STATS_RANGES, readTokenStatsRpc, tokenTotal, type TokenStatsRange, type TokenStatsSnapshot } from "../../shared/token-stats";
import {
  DEFAULT_FINGERPRINT_SETTINGS,
  fingerprintSettings,
} from "../../shared/fingerprint";
import { FingerprintOverviewTab } from "../fingerprint/overview-tab";
import { useFingerprintMap } from "../fingerprint/store";
import { withAlpha } from "./format";
import { LiveRateCard } from "./live-rate";
import { createLiveSpeedPalette, hueColor, type HueName } from "./palette";
import { QuotaCard } from "./quota-card";
import {
  BackfillProgress, BreakdownCard, CoverageFooter, DailyTrendCard, HeroSummaryCard, HoursAndRecordsCard,
  KpiTileGrid, TokenCompositionCard, TopSessionsCard,
} from "./token-sections";

const HAIRLINE = Platform.OS === "web" ? 1 : StyleSheet.hairlineWidth;
const CONTROL_HEIGHT = Platform.OS === "android" ? 40 : 32;
const RESET_CONFIRM_MS = 3_000;
const REFRESH_FEEDBACK_MS = 2_500;
type Colors = PluginTheme["colors"];
type IconName = NonNullable<ComponentProps<typeof Icon>["name"]>;

function SegmentedToggle<T extends string | number>({
  colors, options, value, onChange, label,
}: {
  colors: Colors; options: readonly T[]; value: T; onChange: (value: T) => void;
  label: (value: T) => string;
}) {
  return (
    <View accessibilityRole="tablist" style={[styles.segments, styles.borderedSegments, { borderColor: colors.border, backgroundColor: colors.surface2 }]}>
      {options.map((option) => {
        const selected = option === value;
        return (
          <Pressable key={option} accessibilityRole="tab"
            accessibilityState={{ selected }} onPress={() => onChange(option)}
            style={({ pressed }) => [
              styles.control, styles.segment,
              { backgroundColor: selected ? colors.surface0 : "transparent", opacity: pressed ? 0.7 : 1 },
            ]}>
            <Text style={[
              styles.text12,
              selected ? styles.bold : styles.medium,
              { color: selected ? colors.foreground : colors.foregroundMuted },
            ]}>{label(option)}</Text>
          </Pressable>
        );
      })}
    </View>
  );
}

function ActionButton({
  label, accessibilityLabel, onPress, color, backgroundColor, borderColor, busy, icon, compact,
}: {
  label: string; accessibilityLabel?: string; onPress: () => void; color: string;
  backgroundColor: string; borderColor?: string; busy?: boolean; icon?: IconName; compact?: boolean;
}) {
  return (
    <Pressable accessibilityRole="button" accessibilityLabel={accessibilityLabel}
      accessibilityState={busy === undefined ? undefined : { busy, disabled: busy }} disabled={busy}
      onPress={onPress} style={({ pressed }) => [
        styles.control, styles.action, icon ? styles.actionWithIcon : styles.actionSolo,
        compact && styles.compactAction, borderColor && styles.border,
        { backgroundColor, borderColor, opacity: pressed || busy ? (icon ? 0.6 : 0.7) : 1 },
      ]}>
      {icon && <Icon name={icon} size={compact ? 12 : 13} color={color} />}
      <Text style={[compact ? styles.text11 : styles.text12, styles.semibold, { color }]}>{label}</Text>
    </Pressable>
  );
}

function AlertBanner({ message, color, dark }: { message: string; color: string; dark: boolean }) {
  return (
    <View style={[styles.border, styles.alert, {
      borderColor: withAlpha(color, 0.4), borderLeftColor: color,
      backgroundColor: withAlpha(color, dark ? 0.14 : 0.08),
    }]}>
      <Text accessibilityRole="alert" style={[styles.text12, styles.semibold, { color }]}>{message}</Text>
    </View>
  );
}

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
        <ActionButton label="重试此区块" color={colors.foreground} backgroundColor={colors.surface2}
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

function localTimeZone(): string | undefined {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || undefined;
  } catch {
    return undefined;
  }
}

type TokenRangeEntry = {
  snapshot?: TokenStatsSnapshot;
  error?: string;
  request?: { force: boolean; result: Promise<boolean> };
};
type TokenRangeCache = Partial<Record<TokenStatsRange, TokenRangeEntry>>;
const errorMessage = (error: unknown) => error instanceof Error ? error.message : String(error);

type DashboardTab = "tokens" | "fingerprint";

export function LiveSpeedScreen(props: PluginScreenProps) {
  return <LiveSpeedDashboard key={props.host.id} {...props} />;
}

function LiveSpeedDashboard({ theme, layout, navigation, params }: PluginScreenProps) {
  const requestedTab: DashboardTab = params?.tab === "fingerprint" ? "fingerprint" : "tokens";
  const [activeTab, setActiveTab] = useState<DashboardTab>(requestedTab);
  const [fpRefreshVersion, setFpRefreshVersion] = useState(0);
  const [range, setRange] = useState<TokenStatsRange>("7d");
  const [diagnosticsOpen, setDiagnosticsOpen] = useState(false);
  const [windowMinutes, setWindowMinutes] = useState<LiveSpeedWindow>(30);
  const [snapshot, setSnapshot] = useState<LiveSpeedSnapshot | null>(null);
  const tokenCacheRef = useRef<TokenRangeCache>({});
  const [tokenCache, setTokenCache] = useState(tokenCacheRef.current);
  const tokenEntry = tokenCache[range];
  const tokenStats = tokenEntry?.snapshot ?? null;
  const [quota, setQuota] = useState<QuotaSnapshot | null>(null);
  const [quotaLoading, setQuotaLoading] = useState(false);
  const [contentWidth, setContentWidth] = useState(0);
  const [resetting, setResetting] = useState(false);
  const [resetDeadline, setResetDeadline] = useState(0);
  const [refreshPhase, setRefreshPhase] = useState<"idle" | "requesting" | "settling">("idle");
  const [updatedAt, setUpdatedAt] = useState<number | null>(null);
  const resetDeadlineRef = useRef(0);
  const resetInFlight = useRef(false);
  const scrollRef = useRef<NativeScrollView>(null);

  const toast = useToast();
  const fpSettings = useSettings(fingerprintSettings);
  const fingerprintMap = useFingerprintMap();
  const showFingerprintBadges =
    fpSettings.status === "ready"
      ? fpSettings.values.showDashboardBadges
      : DEFAULT_FINGERPRINT_SETTINGS.showDashboardBadges;
  const resetLiveSpeed = useRpc(resetLiveSpeedRpc);
  const readTokenStats = useRpc(readTokenStatsRpc);
  const readQuota = useRpc(readQuotaRpc);

  const mountedRef = useRef(true);
  const quotaReqIdRef = useRef(0);
  const feedbackTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const resetTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [prevParamTab, setPrevParamTab] = useState(params?.tab);

  if (params?.tab !== prevParamTab) {
    setPrevParamTab(params?.tab);
    if (params?.tab === "fingerprint" || params?.tab === "tokens") {
      setActiveTab(params.tab);
    }
  }

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (feedbackTimerRef.current) clearTimeout(feedbackTimerRef.current);
      if (resetTimerRef.current) clearTimeout(resetTimerRef.current);
    };
  }, []);

  const fetchTokenStats = useCallback((targetRange: TokenStatsRange, forceRefresh = false): Promise<boolean> => {
    const entry = tokenCacheRef.current[targetRange];
    if (entry?.request && (!forceRefresh || entry.request.force)) return entry.request.result;

    const update = (next: TokenRangeEntry) => {
      tokenCacheRef.current = { ...tokenCacheRef.current, [targetRange]: next };
      setTokenCache(tokenCacheRef.current);
    };
    const finish = (next: TokenRangeEntry) => {
      if (!mountedRef.current || tokenCacheRef.current[targetRange]?.request?.result !== request) return false;
      update(next);
      return next.error === undefined;
    };
    const request: Promise<boolean> = Promise.resolve().then(async () => {
      try {
        const snapshot = await readTokenStats({
          range: targetRange,
          utcOffsetMinutes: -new Date().getTimezoneOffset(),
          timeZone: localTimeZone(),
          forceRefresh,
        });
        if (snapshot.range !== targetRange) throw new Error("返回的统计区间与请求不符");
        return finish({ snapshot });
      } catch (error) {
        return finish({ snapshot: entry?.snapshot, error: errorMessage(error) });
      }
    });
    update({ ...entry, request: { force: forceRefresh, result: request } });
    return request;
  }, [readTokenStats]);

  const fetchQuota = useCallback(async (forceRefresh = false) => {
    const reqId = ++quotaReqIdRef.current;
    setQuotaLoading(true);
    try {
      const result = await readQuota({ forceRefresh });
      if (!mountedRef.current || reqId !== quotaReqIdRef.current) return false;
      setQuota(result);
      return result.refreshing || result.error === null;
    } catch (error) {
      if (!mountedRef.current || reqId !== quotaReqIdRef.current) return false;
      setQuota((prev) => ({
        ...(prev ?? { generatedAt: Date.now(), accounts: [] }),
        refreshing: false,
        error: errorMessage(error),
      }));
      return false;
    } finally {
      if (mountedRef.current && reqId === quotaReqIdRef.current) setQuotaLoading(false);
    }
  }, [readQuota]);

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

  const subInput = useMemo(() => ({ windowMinutes }), [windowMinutes]);
  const subState = useSubscription(watchLiveSpeedSubscription, subInput, setSnapshot);

  const palette = createLiveSpeedPalette(theme);
  const { dark, accent, danger } = palette;
  const padding = layout.compact ? 14 : 24;
  const wide = !layout.compact && contentWidth >= 900;

  const pair = (left: ReactNode, right: ReactNode, ratio: number) =>
    wide ? (
      <View style={[styles.row, styles.pair]}>
        <View style={[styles.fill, { flex: ratio }]}>{left}</View>
        <View style={styles.fill}>{right}</View>
      </View>
    ) : <>{left}{right}</>;

  const handleReset = useCallback(async () => {
    if (resetInFlight.current) return;
    const now = Date.now();
    if (now >= resetDeadlineRef.current) {
      const deadline = now + RESET_CONFIRM_MS;
      resetDeadlineRef.current = deadline;
      setResetDeadline(deadline);
      if (resetTimerRef.current) clearTimeout(resetTimerRef.current);
      resetTimerRef.current = setTimeout(() => {
        if (!mountedRef.current || resetDeadlineRef.current !== deadline) return;
        resetDeadlineRef.current = 0;
        setResetDeadline(0);
      }, RESET_CONFIRM_MS);
      return;
    }
    resetDeadlineRef.current = 0;
    setResetDeadline(0);
    resetInFlight.current = true;
    setResetting(true);
    try {
      const { ok } = await resetLiveSpeed({});
      if (!ok) throw new Error("清空统计失败");
      if (!mountedRef.current) return;
      toast.show("已清空实时速度账本与校准", { variant: "success" });
    } catch {
      if (mountedRef.current) toast.error("清空统计失败");
    } finally {
      resetInFlight.current = false;
      if (mountedRef.current) setResetting(false);
    }
  }, [resetLiveSpeed, toast]);

  const openAgent = useCallback((agentId: string) => navigation?.openAgent({ agentId }), [navigation]);
  const calibrationEntries = Object.entries(snapshot?.calibrations ?? {}).slice(0, 8);

  const handleRefreshAll = async () => {
    if (activeTab === "fingerprint") {
      setFpRefreshVersion((v) => v + 1);
      setUpdatedAt(Date.now());
      return;
    }
    if (refreshPhase !== "idle") return;
    setUpdatedAt(null);
    setRefreshPhase("requesting");
    const results = await Promise.all([fetchTokenStats(range, true), fetchQuota(true)]);
    if (mountedRef.current) setRefreshPhase(results.every(Boolean) ? "settling" : "idle");
  };

  const fpCounts = useMemo(() => {
    let mismatch = 0;
    let switched = 0;
    for (const item of fingerprintMap.values()) {
      if (item.status === "mismatch") mismatch += 1;
      else if (item.status === "switched") switched += 1;
    }
    return { total: fingerprintMap.size, mismatch, switched, alert: mismatch + switched };
  }, [fingerprintMap]);

  const tokenRangeTotal = tokenStats ? tokenTotal(tokenStats.totals) : 0;

  type BreakdownKind = "models" | "sources" | "providers" | "projects";
  const breakdown = (kind: BreakdownKind, title: string, icon: IconName, hue: HueName, defaultLimit?: number) => tokenStats && (
    <SectionErrorBoundary sectionName={title} theme={theme}>
      <BreakdownCard theme={theme} title={title} icon={icon} accentColor={hueColor(theme, hue)}
        rows={tokenStats[kind]} kind={kind} total={tokenRangeTotal} defaultLimit={defaultLimit} />
    </SectionErrorBoundary>
  );

  const { colors } = theme;
  const foreground = { color: colors.foreground };
  const muted = { color: colors.foregroundMuted };
  const cardStyle = [styles.border, styles.card, {
    borderColor: dark ? palette.divider : colors.border,
    backgroundColor: dark ? colors.surface1 : colors.surface0,
    padding: layout.compact ? 14 : 18,
  }];
  const compactStats = layout.compact || (contentWidth > 0 && contentWidth < 560);
  const tokenError = tokenEntry?.error;
  const errors = [
    tokenError ? `历史 Token 统计加载异常：${tokenError}` : null,
    quota?.error ? `Provider 额度读取异常：${quota.error}` : null,
    subState.status === "error" ? `实时订阅异常：${subState.error.message}` : null,
  ];
  const refreshing = refreshPhase !== "idle";
  const confirmingReset = resetDeadline > 0;
  const resetColor = confirmingReset ? palette.warning : colors.foregroundMuted;

  return (
    <ScrollView ref={scrollRef} style={[styles.flex, { backgroundColor: colors.surface0 }]}
      contentContainerStyle={[styles.scrollContent, styles.gap14, { padding, paddingBottom: padding + 20 }]}>
      <View onLayout={({ nativeEvent }) => setContentWidth(Math.round(nativeEvent.layout.width))} style={styles.screenContent}>
        <View
          style={[
            styles.header,
            layout.compact && activeTab === "tokens" ? styles.compactHeader : styles.rowCenter,
          ]}
        >
          <View style={styles.shrink}>
            <View style={[styles.rowCenter, styles.gap8]}>
              <Icon name={activeTab === "fingerprint" ? "Fingerprint" : "Gauge"} size={20} color={accent} />
              <Text style={[styles.heavy, foreground, { fontSize: layout.compact ? 18 : 22 }]} numberOfLines={1}>
                {activeTab === "fingerprint" ? "会话指纹" : "Token 与速度"}
              </Text>
            </View>
          </View>
          <View style={styles.controls}>
            {activeTab === "tokens" && (
              <SegmentedToggle colors={colors} options={TOKEN_STATS_RANGES} value={range}
                onChange={setRange} label={(item) => `${item.slice(0, -1)} 天`} />
            )}
            <ActionButton
              compact={layout.compact}
              label={refreshing ? "刷新中…" : "刷新"}
              accessibilityLabel={activeTab === "fingerprint" ? "刷新会话指纹与基线" : "刷新统计与额度"}
              icon="RefreshCw"
              color={colors.foregroundMuted}
              backgroundColor={colors.surface1}
              borderColor={colors.border}
              busy={activeTab === "tokens" && refreshing}
              onPress={handleRefreshAll}
            />
            {updatedAt !== null && !layout.compact && (
              <View style={[styles.rowCenter, styles.gap4]}>
                <Icon name="Check" size={14} color={palette.positive} />
                <Text accessibilityLiveRegion="polite" style={[styles.text12, styles.semibold, { color: palette.positive }]}>
                  已更新 {new Date(updatedAt).toLocaleTimeString("zh-CN", { hour12: false })}
                </Text>
              </View>
            )}
            {activeTab === "tokens" && tokenStats && tokenEntry?.request && !tokenEntry.request.force && (
              <Text accessibilityLiveRegion="polite" style={[styles.text12, muted]}>同步中…</Text>
            )}
          </View>
        </View>

        <View
          accessibilityRole="tablist"
          style={[
            styles.segments,
            styles.tabs,
            compactStats && styles.tabsCompact,
            styles.border,
            { borderColor: colors.border, backgroundColor: colors.surface2 },
          ]}
        >
          {(
            [
              { key: "tokens", label: "Token 与速度", icon: "Gauge" as IconName },
              { key: "fingerprint", label: "会话指纹", icon: "Fingerprint" as IconName },
            ] as const
          ).map((item) => {
            const selected = activeTab === item.key;
            const showAlertBadge = item.key === "fingerprint" && fpCounts.alert > 0;
            const showCountBadge = item.key === "fingerprint" && !showAlertBadge && fpCounts.total > 0;
            const badgeColor = fpCounts.mismatch > 0 ? palette.danger : palette.warning;
            return (
              <Pressable
                key={item.key}
                accessibilityRole="tab"
                accessibilityState={{ selected }}
                onPress={() => setActiveTab(item.key)}
                style={({ pressed }) => [
                  styles.control,
                  styles.tab,
                  compactStats && styles.tabCompact,
                  styles.rowCenter,
                  styles.gap6,
                  {
                    backgroundColor: selected ? colors.surface0 : "transparent",
                    opacity: pressed ? 0.72 : 1,
                  },
                ]}
              >
                <Icon name={item.icon} size={14} color={selected ? accent : colors.foregroundMuted} />
                <Text
                  numberOfLines={1}
                  style={[
                    styles.text12,
                    selected ? styles.bold : styles.medium,
                    { color: selected ? colors.foreground : colors.foregroundMuted },
                  ]}
                >
                  {item.label}
                </Text>
                {showAlertBadge && (
                  <View style={[styles.tabBadge, { backgroundColor: withAlpha(badgeColor, dark ? 0.22 : 0.14) }]}>
                    <Text style={[styles.text10, styles.bold, styles.tabular, { color: badgeColor }]}>
                      {fpCounts.alert}
                    </Text>
                  </View>
                )}
                {showCountBadge && (
                  <View style={[styles.tabBadge, { backgroundColor: withAlpha(colors.foregroundMuted, dark ? 0.2 : 0.12) }]}>
                    <Text style={[styles.text10, styles.semibold, styles.tabular, { color: colors.foregroundMuted }]}>
                      {fpCounts.total}
                    </Text>
                  </View>
                )}
              </Pressable>
            );
          })}
        </View>

        {activeTab === "fingerprint" ? (
          <SectionErrorBoundary sectionName="会话指纹总览" theme={theme}>
            <FingerprintOverviewTab
              theme={theme}
              compact={compactStats}
              wide={wide}
              refreshVersion={fpRefreshVersion}
              onOpenAgent={navigation ? openAgent : undefined}
            />
          </SectionErrorBoundary>
        ) : (
          <>
        {errors.map((message) => message && <AlertBanner key={message} message={message} color={danger} dark={dark} />)}

        <SectionErrorBoundary sectionName="Provider 额度" theme={theme}>
          <View style={cardStyle}>
            <QuotaCard theme={theme} compact={compactStats} snapshot={quota}
              loading={quotaLoading || refreshing} onRefresh={() => void fetchQuota(true)} />
          </View>
        </SectionErrorBoundary>

        {!tokenStats && (!tokenError || tokenEntry?.request) && <SkeletonOverview colors={colors} compact={compactStats} />}

        {tokenStats && (
          <SectionErrorBoundary sectionName="用量总览" theme={theme}>
            <HeroSummaryCard theme={theme} tokenStats={tokenStats} live={snapshot} compact={compactStats} />
          </SectionErrorBoundary>
        )}

        <SectionErrorBoundary sectionName="实时流速" theme={theme}>
          <LiveRateCard
            theme={theme}
            snapshot={snapshot}
            error={subState.status === "error" ? subState.error.message : null}
            windowMinutes={windowMinutes}
            onWindow={setWindowMinutes}
            onOpenAgent={navigation ? openAgent : undefined}
            fingerprints={showFingerprintBadges ? fingerprintMap : undefined}
            compact={layout.compact}
          />
        </SectionErrorBoundary>

        {tokenStats && (
          <>
            <SectionErrorBoundary sectionName="用量指标" theme={theme}>
              <KpiTileGrid theme={theme} tokenStats={tokenStats} width={compactStats ? Math.min(contentWidth || 360, 639) : contentWidth || 960} />
            </SectionErrorBoundary>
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
                <TopSessionsCard theme={theme} tokenStats={tokenStats} onOpenAgent={navigation ? openAgent : undefined} />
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
        <View style={[cardStyle, styles.diagnosticsCard]}>
          <Pressable accessibilityRole="button" accessibilityState={{ expanded: diagnosticsOpen }}
            onPress={() => setDiagnosticsOpen((open) => !open)}
            style={({ pressed }) => [styles.rowCenter, styles.spread, styles.control, styles.gap8, { opacity: pressed ? 0.7 : 1 }]}>
            <Text style={[styles.text13, styles.bold, foreground]}>诊断与口径说明</Text>
            <Icon name={diagnosticsOpen ? "ChevronUp" : "ChevronDown"} size={16} color={colors.foregroundMuted} />
          </Pressable>
          {diagnosticsOpen && (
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
              <View style={styles.diagnosticsActions}>
                <ActionButton compact accessibilityLabel={confirmingReset ? "确认清空实时速度缓存" : "清空实时速度缓存"}
                  label={resetting ? "清空中…" : confirmingReset ? "确认清空？" : "清空实时缓存"}
                  icon={confirmingReset ? "TriangleAlert" : "RotateCcw"} color={resetColor}
                  borderColor={confirmingReset ? resetColor : colors.border}
                  backgroundColor={confirmingReset ? withAlpha(resetColor, dark ? 0.18 : 0.10) : colors.surface0}
                  busy={resetting} onPress={() => void handleReset()} />
              </View>
            </View>
          )}
        </View>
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
  stretch: { alignSelf: "stretch" },
  gap4: { gap: 4 },
  gap6: { gap: 6 },
  gap8: { gap: 8 },
  gap14: { gap: 14 },
  border: { borderWidth: HAIRLINE },
  text10: { fontSize: 10 },
  text11: { fontSize: 11 },
  text12: { fontSize: 12 },
  text13: { fontSize: 13 },
  medium: { fontWeight: "500" },
  semibold: { fontWeight: "600" },
  bold: { fontWeight: "700" },
  heavy: { fontWeight: "800" },
  tabular: { fontVariant: ["tabular-nums"] },
  scrollContent: { maxWidth: 1180, width: "100%", alignSelf: "center" },
  screenContent: { gap: 14, width: "100%" },
  header: { justifyContent: "space-between", gap: 10 },
  compactHeader: { flexDirection: "column", alignItems: "flex-start" },
  controls: { flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 8 },
  control: { minHeight: CONTROL_HEIGHT },
  segments: { flexDirection: "row" },
  borderedSegments: { padding: 2, borderRadius: 9, borderWidth: HAIRLINE },
  tabs: { alignSelf: "flex-start", gap: 4, padding: 3, borderRadius: 10 },
  tabsCompact: { alignSelf: "stretch" },
  segment: { justifyContent: "center", paddingHorizontal: 10, borderRadius: 7 },
  tab: { alignItems: "center", justifyContent: "center", paddingHorizontal: 14, borderRadius: 8 },
  tabCompact: { flex: 1, paddingHorizontal: 10 },
  tabBadge: { paddingHorizontal: 6, paddingVertical: 1, borderRadius: 999 },
  action: { paddingHorizontal: 10, borderRadius: 8 },
  actionWithIcon: { flexDirection: "row", alignItems: "center", gap: 5 },
  actionSolo: { alignSelf: "flex-start", justifyContent: "center" },
  compactAction: { paddingHorizontal: 9, gap: 4 },
  alert: { padding: 10, borderRadius: 10, borderLeftWidth: 3 },
  card: { borderRadius: 16, gap: 14 },
  smallCard: { borderRadius: 14, padding: 14 },
  skeletonCard: { gap: 10 },
  placeholder: { borderRadius: 5 },
  pair: { gap: 14, alignItems: "stretch" },
  diagnosticsCard: { paddingVertical: 0, gap: 0 },
  diagnosticsBody: { paddingBottom: 14, paddingTop: 10, borderTopWidth: HAIRLINE },
  diagnosticsActions: { flexDirection: "row", paddingTop: 4 },
});
