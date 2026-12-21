import { localTimeZone } from "../observatory/local-time";
import { InsightsPanel } from "../insights/panel";
import { previewThemes, sampleFingerprint, sampleQuota, sampleStats, sampleTokens } from "../observatory/preview";
import { BOTS_PREVIEW_SERVER_ID } from "../../shared/bots";
import { Button, Notice } from "../ui/primitives";
import { useQuery } from "@tanstack/react-query";
import { getStats, mergeStats } from "../../shared/observatory-stats";
import { currentReading } from "../../shared/quota";
import { StatsBoard, type SessionScopeTarget } from "../observatory/stats-board";
import { StatsBreakdown, type BreakdownDimension } from "../observatory/stats-breakdown";
import { StatsCompare } from "../observatory/stats-compare";
import { GlassPill, StatsHeader } from "../observatory/stats-common";
import { glow, gradient, hue, IconButton, isDarkTheme, Sheet, type Hue } from "../observatory/kit";
import { dashboardLayout, dashboardTabs, dashboardTab, type DashboardTab } from "./layout";
import type { PluginTheme } from "@getpaseo/plugin";
import { type PluginScreenProps, useRpc, useSubscription } from "@getpaseo/plugin/client";
import { Icon, ScrollView, useToast } from "@getpaseo/plugin/client/ui";
import { Component, useCallback, useEffect, useMemo, useRef, useState, type ComponentProps, type ReactNode } from "react";
import { Platform, Pressable, StyleSheet, Text, View, type ScrollView as NativeScrollView, type ViewStyle } from "react-native";
import {
  resetLiveSpeedRpc, watchLiveSpeedSubscription,
  type LiveSpeedSnapshot, type LiveSpeedWindow,
} from "../../shared/live-speed";
import { readQuotaRpc, type QuotaSnapshot } from "../../shared/quota";
import { readTokenStatsRpc, tokenTotal, type TokenStatsRange, type TokenStatsSnapshot } from "../../shared/token-stats";
import { FingerprintOverviewTab } from "../fingerprint/overview-tab";

import { formatClock } from "./format";
import { LiveRateCard } from "./live-rate";
import { QuotaCard } from "./quota-card";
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

type TokenRangeEntry = {
  zoneKey?: string;
  snapshot?: TokenStatsSnapshot;
  error?: string;
  request?: { force: boolean; result: Promise<boolean> };
};
type TokenRangeCache = Partial<Record<TokenStatsRange, TokenRangeEntry>>;
const errorMessage = (error: unknown) => error instanceof Error ? error.message : String(error);

export function LiveSpeedScreen(props: PluginScreenProps) {
  return <LiveSpeedDashboard key={props.host.id} {...props} />;
}

function LiveSpeedDashboard({ host, theme: hostTheme, layout, navigation, params }: PluginScreenProps) {
  const search = (globalThis as { location?: { search?: string } }).location?.search;
  const requestedTab = dashboardTab(params?.tab, search);
  const [activeTab, setActiveTab] = useState<DashboardTab>(requestedTab);
  const [example, setExample] = useState<keyof typeof previewThemes | null>(null);
  const canPreview = host.id === BOTS_PREVIEW_SERVER_ID;
  const demo = canPreview && example;
  const fingerprintDemo = useMemo(() => demo ? sampleFingerprint(Date.now()) : undefined, [demo]);
  const theme = demo ? previewThemes[demo] : hostTheme;
  const [range, setRange] = useState<TokenStatsRange>("7d");
  const [dimension, setDimension] = useState<BreakdownDimension>("models");
  const [scope, setScope] = useState<SessionScopeTarget | null>(null);
  const getExecutionStats = useRpc(getStats);
  const timeZone = localTimeZone();
  const utcOffsetMinutes = -new Date().getTimezoneOffset();
  const forceWalk = useRef(false);
  const execution = useQuery({
    queryKey: ["paseo-plus", "execution-stats", host.id, range, timeZone, utcOffsetMinutes],
    enabled: activeTab !== "insights" && activeTab !== "fingerprint" && activeTab !== "tokens",
    queryFn: async () => {
      const forceRefresh = forceWalk.current;
      forceWalk.current = false;
      return mergeStats(undefined, await getExecutionStats({ range, timeZone, utcOffsetMinutes, forceRefresh }));
    },
    refetchInterval: 30_000, retry: false,
  });
  const [diagnosticsOpen, setDiagnosticsOpen] = useState(false);
  const [windowMinutes, setWindowMinutes] = useState<LiveSpeedWindow>(30);
  const [snapshot, setSnapshot] = useState<LiveSpeedSnapshot | null>(null);
  const tokenCacheRef = useRef<TokenRangeCache>({});
  const [tokenCache, setTokenCache] = useState(tokenCacheRef.current);
  const zoneKey = `${timeZone ?? ""}:${utcOffsetMinutes}`;
  const tokenEntry = tokenCache[range]?.zoneKey === zoneKey ? tokenCache[range] : undefined;
  const tokenStats = useMemo(() => tokenEntry?.snapshot && demo ? sampleTokens(tokenEntry.snapshot)
    : tokenEntry?.snapshot ?? null, [tokenEntry?.snapshot, demo]);
  const stats = useMemo(() => execution.data && demo ? sampleStats(execution.data) : execution.data, [demo, execution.data]);
  const [reading, setQuota] = useState<QuotaSnapshot | null>(null);
  const quota = useMemo(() => demo ? sampleQuota(Date.now()) : reading, [demo, reading]);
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
  const resetLiveSpeed = useRpc(resetLiveSpeedRpc);
  const readTokenStats = useRpc(readTokenStatsRpc);
  const readQuota = useRpc(readQuotaRpc);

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

  const fetchTokenStats = useCallback((targetRange: TokenStatsRange, forceRefresh = false): Promise<boolean> => {
    const cached = tokenCacheRef.current[targetRange];
    const entry = cached?.zoneKey === zoneKey ? cached : undefined;
    if (entry?.request && (!forceRefresh || entry.request.force)) return entry.request.result;

    const update = (next: TokenRangeEntry) => {
      tokenCacheRef.current = { ...tokenCacheRef.current, [targetRange]: { ...next, zoneKey } };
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
          utcOffsetMinutes,
          timeZone,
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
  }, [readTokenStats, timeZone, utcOffsetMinutes, zoneKey]);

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



  const padding = layout.compact ? 16 : 24;
  const { wide, compact: compactStats } = dashboardLayout(contentWidth, layout.compact);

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
  const errors = [
    tokenError ? `历史 Token 统计加载异常：${tokenError}` : null,
    quota?.error ? `Provider 额度读取异常：${quota.error}` : null,
    subState.status === "error" ? `实时订阅异常：${subState.error.message}` : null,
  ];
  const refreshing = refreshPhase !== "idle";
  const confirmingReset = resetDeadline > 0;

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
    item, source: account.source, current: !quota.error && currentReading(account, item, Date.now()),
  }))).filter(entry => entry.item.usedPct !== null).sort((a, b) => Number(b.current) - Number(a.current)
    || Number(b.item.alarm) - Number(a.item.alarm) || b.item.usedPct! - a.item.usedPct!)[0];
  const scopes = execution.data?.scopes.filter(entry => entry.scope === scope) ?? [];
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
        {canPreview && <View style={[styles.rowCenter, styles.gap8, { flexWrap: "wrap" }]}>
          <Text style={[muted, styles.text12]}>{demo ? "示例数据" : "隔离预览"}</Text>
          {(["light", "dark"] as const).map(mode => <Button key={mode} theme={theme} size="sm" variant="ghost"
            label={mode === "light" ? "浅色示例" : "深色示例"} onPress={() => setExample(mode)} />)}
          {demo && <Button theme={theme} size="sm" variant="ghost" label="退出" onPress={() => setExample(null)} />}
        </View>}
        {activeTab === "board" ? (
          <SectionErrorBoundary theme={theme} sectionName="看板">
            <StatsBoard {...statsProps} onOpenAgent={openAgent} onOpenScope={setScope}
              onOpenBreakdown={() => { setDimension("models"); showTab("breakdown"); }}
              tokens={tokenStats ? { today: tokenStats.daily.at(-1) ? tokenTotal(tokenStats.daily.at(-1)!) : 0, onOpen: toTokens } : undefined}
              quota={tightest && <GlassPill label={tightest.current ? "额度 · "+tightest.source : "读数 "+formatClock(tightest.item.readingAt)}
                value={Math.round(tightest.item.usedPct!) + "%"} icon="Gauge" onPress={toTokens} />} />
            <Sheet title="会话状态 · 最多显示 40 个" open={scope !== null} onClose={() => setScope(null)}>
              {scopes.length === 0 && <Text style={muted}>暂无匹配会话</Text>}
              {scopes.map(entry => <Pressable key={entry.id} accessibilityRole="button"
                onPress={() => { setScope(null); openAgent(entry.id); }}>
                <Text style={[foreground, { paddingVertical: 10 }]}>{entry.title}</Text>
              </Pressable>)}
            </Sheet>
          </SectionErrorBoundary>
        ) : activeTab === "breakdown" ? (
          <SectionErrorBoundary theme={theme} sectionName="明细">
            <StatsBreakdown {...statsProps} dimension={dimension} onDimension={setDimension} />
          </SectionErrorBoundary>
        ) : activeTab === "compare" ? (
          <SectionErrorBoundary theme={theme} sectionName="横评"><StatsCompare {...statsProps} /></SectionErrorBoundary>
        ) : activeTab === "insights" ? (
          <SectionErrorBoundary theme={theme} sectionName="智能分析">
            <InsightsPanel host={host.id} theme={theme} wide={wide} preview={canPreview} openAgent={openAgent}
              top={() => scrollRef.current?.scrollTo({ y: 0, animated: false })} />
          </SectionErrorBoundary>
        ) : activeTab === "fingerprint" ? (
          <SectionErrorBoundary sectionName="会话指纹总览" theme={theme}>
            <FingerprintOverviewTab theme={theme} preview={fingerprintDemo} twoColumns={contentWidth >= 960} />
          </SectionErrorBoundary>
        ) : (
          <>
        <StatsHeader theme={theme} compact={compactStats} range={range} onRange={setRange}
          onRefresh={handleRefreshAll} loading={refreshing} generatedAt={tokenStats ? updatedAt ?? tokenStats.generatedAt : undefined}
          extra={<IconButton theme={theme} icon="SlidersHorizontal" size="sm" label="实时诊断与校准" onPress={() => setDiagnosticsOpen(true)} />}
          infoTitle="Token 与速度统计口径" info={[
            "按设备时区汇总本机 CLI 日志。总量含缓存读写与新输入，输出含日志报告的思考 Token。环比取上一等长周期。",
            "实时值汇总流式估测与净解码速率。空闲时归零。半透明脉冲代表缺少时长的整轮输出，不计入速率和峰值。",
            "额度由 Paseo 提供。进度条刻度表示已过时间占比，超前超过一个百分点时发光。短窗按近期速率，长窗按本期节奏预测。",
            "读取失败或读数超过 15 分钟后停用告警。虚线仅为估算，实际额度以服务商为准。",
          ]} />
        {errors.map((message) => message && <Notice key={message} theme={theme} message={message} tone="danger" />)}

        {!tokenStats && (!tokenError || tokenEntry?.request) && <SkeletonOverview colors={colors} compact={compactStats} />}

        {tokenStats && (
          <SectionErrorBoundary sectionName="用量总览" theme={theme}>
            <HeroSummaryCard theme={theme} tokenStats={tokenStats} live={snapshot} compact={compactStats} />
          </SectionErrorBoundary>
        )}

        <SectionErrorBoundary sectionName="Provider 额度" theme={theme}>
          <QuotaCard theme={theme} compact={compactStats} snapshot={quota}
            loading={quotaLoading || refreshing} onRefresh={() => void fetchQuota(true)} />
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
            error={subState.status === "error" ? subState.error.message : null}
            windowMinutes={windowMinutes}
            onWindow={setWindowMinutes}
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
              <View style={styles.diagnosticsActions}>
                <Button theme={theme} size="sm" disabled={resetting} variant={confirmingReset ? "danger" : "secondary"}
                  accessibilityLabel={confirmingReset ? "确认清空实时速度缓存" : "清空实时速度缓存"}
                  label={resetting ? "清空中…" : confirmingReset ? "确认清空？" : "清空实时缓存"}
                  icon={confirmingReset ? "TriangleAlert" : "RotateCcw"}
                  busy={resetting} onPress={() => void handleReset()} />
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
});
