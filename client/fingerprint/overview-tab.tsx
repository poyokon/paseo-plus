import type { PluginTheme } from "@getpaseo/plugin";
import { useRpc } from "@getpaseo/plugin/client";
import { Icon, useToast } from "@getpaseo/plugin/client/ui";
import { useCallback, useEffect, useMemo, useRef, useState, type ComponentProps } from "react";
import { Platform, Pressable, StyleSheet, Text, View } from "react-native";
import {
  formatEffortTierLabel,
  readFingerprintDetailRpc,
  readFingerprintOverviewRpc,
  resetFingerprintBaselineRpc,
  type FingerprintBaselineBucket,
  type FingerprintOverview,
  type FingerprintStatus,
  type SessionFingerprintDetail,
  type SessionFingerprintSummary,
} from "../../shared/fingerprint";
import { CompositionBar, InlineBar } from "../live-speed/charts";
import { formatDuration, formatRate, formatRelative, providerColor, providerDisplayName, withAlpha } from "../live-speed/format";
import { createLiveSpeedPalette, hueColor, linearGradient, type HueName } from "../live-speed/palette";
import { FingerprintStatusBadge, fingerprintPresentation, formatStamp } from "./badge";
import { useAllFingerprintSummaries } from "./store";

const HAIRLINE = Platform.OS === "web" ? 1 : StyleSheet.hairlineWidth;
const CONTROL_HEIGHT = Platform.OS === "android" ? 40 : 32;
const RESET_CONFIRM_MS = 3_500;
const DEFAULT_BASELINE_LIMIT = 8;

type IconName = NonNullable<ComponentProps<typeof Icon>["name"]>;
type StatusFilter = "all" | "attention" | FingerprintStatus;

const STATUS_PRIORITY: Record<FingerprintStatus, number> = {
  mismatch: 0,
  switched: 1,
  consistent: 2,
  insufficient: 3,
};

const FILTER_OPTIONS: readonly { key: StatusFilter; label: string }[] = [
  { key: "all", label: "全部" },
  { key: "attention", label: "异常与切换" },
  { key: "mismatch", label: "记录有差异" },
  { key: "switched", label: "中途切模型" },
  { key: "consistent", label: "记录一致" },
  { key: "insufficient", label: "证据不足" },
];

function formatModel(model: string | null, effort?: string | null): string {
  if (!model) return "—";
  if (effort) return `${model} (${effort})`;
  return model;
}

function sourceLabel(source: "native-log" | "live-stream"): string {
  return source === "native-log" ? "原生日志" : "实时流";
}

function mergeSessions(
  live: readonly SessionFingerprintSummary[],
  fetched: readonly SessionFingerprintSummary[] | undefined,
): SessionFingerprintSummary[] {
  const byId = new Map<string, SessionFingerprintSummary>();
  if (fetched) {
    for (const item of fetched) {
      byId.set(item.agentId, item);
    }
  }
  for (const item of live) {
    const prev = byId.get(item.agentId);
    if (!prev || item.updatedAt >= prev.updatedAt) {
      byId.set(item.agentId, item);
    }
  }
  return [...byId.values()].sort(
    (a, b) => STATUS_PRIORITY[a.status] - STATUS_PRIORITY[b.status] || b.updatedAt - a.updatedAt,
  );
}

interface KpiItem {
  key: string;
  icon: IconName;
  hue: HueName;
  label: string;
  value: string;
  note: string;
  highlight?: boolean;
}

function KpiTile({
  theme,
  compact,
  item,
}: {
  theme: PluginTheme;
  compact: boolean;
  item: KpiItem;
}) {
  const palette = createLiveSpeedPalette(theme);
  const tint = hueColor(theme, item.hue, "solid");
  const textTint = hueColor(theme, item.hue, "text");
  const soft = hueColor(theme, item.hue, "soft");
  const line = hueColor(theme, item.hue, "line");

  return (
    <View
      style={[
        styles.tile,
        compact && styles.tileCompact,
        {
          borderColor: item.highlight ? line : withAlpha(tint, palette.dark ? 0.24 : 0.16),
          overflow: "hidden",
        },
        linearGradient(
          [
            withAlpha(tint, item.highlight ? (palette.dark ? 0.24 : 0.13) : palette.dark ? 0.14 : 0.07),
            withAlpha(tint, palette.dark ? 0.04 : 0.015),
          ],
          150,
          palette.dark ? theme.colors.surface1 : theme.colors.surface0,
        ),
      ]}
    >
      <View style={[styles.rowCenterBetween, styles.gap6]}>
        <Text
          style={[styles.text11, styles.semibold, styles.fill, { color: theme.colors.foregroundMuted }]}
          numberOfLines={1}
        >
          {item.label}
        </Text>
        <View style={[styles.iconDisk, { backgroundColor: soft }]}>
          <Icon name={item.icon} size={13} color={textTint} />
        </View>
      </View>
      <Text
        numberOfLines={1}
        adjustsFontSizeToFit
        style={[
          compact ? styles.kpiValueCompact : styles.kpiValue,
          styles.tabular,
          { color: item.highlight ? textTint : theme.colors.foreground },
        ]}
      >
        {item.value}
      </Text>
      <Text style={[styles.text11, { color: theme.colors.foregroundMuted }]} numberOfLines={compact ? 2 : 1}>
        {item.note}
      </Text>
    </View>
  );
}

function DetailEvidenceRow({
  label,
  value,
  sub,
  theme,
  compact,
}: {
  label: string;
  value: string;
  sub?: string | null;
  theme: PluginTheme;
  compact: boolean;
}) {
  return (
    <View style={styles.detailEvidenceRow}>
      <Text style={[styles.text11, { color: theme.colors.foregroundMuted, width: compact ? 74 : 92 }]}>{label}</Text>
      <View style={styles.fill}>
        <Text style={[styles.text12, styles.semibold, { color: theme.colors.foreground }]} selectable numberOfLines={2}>
          {value}
        </Text>
        {!!sub && (
          <Text style={[styles.text10, { color: theme.colors.foregroundMuted }]} numberOfLines={2}>
            {sub}
          </Text>
        )}
      </View>
    </View>
  );
}

function SessionDetailInline({
  theme,
  detail,
  loading,
  error,
  compact,
}: {
  theme: PluginTheme;
  detail: SessionFingerprintDetail | null | undefined;
  loading: boolean;
  error: string | null | undefined;
  compact: boolean;
}) {
  const palette = createLiveSpeedPalette(theme);

  if (loading && !detail) {
    return (
      <View style={[styles.detailBox, { borderTopColor: palette.divider, backgroundColor: theme.colors.surface2 }]}>
        <Text style={[styles.text12, { color: theme.colors.foregroundMuted }]}>正在加载三方核对明细与动力学基线…</Text>
      </View>
    );
  }

  if (error && !detail) {
    return (
      <View style={[styles.detailBox, { borderTopColor: palette.divider, backgroundColor: theme.colors.surface2 }]}>
        <Text style={[styles.text12, { color: palette.danger }]}>加载明细失败：{error}</Text>
      </View>
    );
  }

  if (!detail) {
    return (
      <View style={[styles.detailBox, { borderTopColor: palette.divider, backgroundColor: theme.colors.surface2 }]}>
        <Text style={[styles.text12, { color: theme.colors.foregroundMuted }]}>该会话已关闭或暂无更多明细。</Text>
      </View>
    );
  }

  const dynamics = detail.dynamics;
  const baseline = dynamics?.baseline ?? null;

  return (
    <View
      style={[
        styles.detailBox,
        {
          borderTopColor: palette.divider,
          backgroundColor: withAlpha(theme.colors.surface2, palette.dark ? 0.55 : 0.7),
        },
      ]}
    >
      <View style={compact ? styles.gap10 : styles.detailSplit}>
        <View style={[styles.detailSection, !compact && styles.fill, { borderColor: palette.divider, backgroundColor: theme.colors.surface1 }]}>
          <Text style={[styles.text11, styles.bold, { color: theme.colors.foreground }]}>三方硬证据明细</Text>
          <DetailEvidenceRow
            theme={theme}
            compact={compact}
            label="本轮预期"
            value={formatModel(detail.expectedModel, detail.expectedEffort)}
          />
          <DetailEvidenceRow
            theme={theme}
            compact={compact}
            label="Paseo 快照"
            value={formatModel(detail.snapshotModel)}
          />
          <DetailEvidenceRow
            theme={theme}
            compact={compact}
            label="运行时上报"
            value={formatModel(detail.runtimeModel)}
          />
          <DetailEvidenceRow
            theme={theme}
            compact={compact}
            label="本机原生日志"
            value={formatModel(detail.logModel, detail.logEffort)}
            sub={
              detail.logSource
                ? `来源：${detail.logSource}${detail.logObservedAt ? ` · ${formatStamp(detail.logObservedAt)}` : ""}`
                : "暂未匹配到本机原生日志"
            }
          />
          {detail.sessionId && (
            <DetailEvidenceRow theme={theme} compact={compact} label="原生会话 ID" value={detail.sessionId} />
          )}
        </View>

        <View style={[styles.detailSection, !compact && styles.fill, { borderColor: palette.divider, backgroundColor: theme.colors.surface1 }]}>
          <View style={[styles.rowCenterBetween, styles.rowWrap, styles.gap6]}>
            <Text style={[styles.text11, styles.bold, { color: theme.colors.foreground }]}>动力学参考（不判假）</Text>
            {dynamics && (
              <Text style={[styles.text10, { color: theme.colors.foregroundMuted }]}>
                {sourceLabel(dynamics.source)} · {formatEffortTierLabel(dynamics.effortTier)}
              </Text>
            )}
          </View>
          {dynamics ? (
            <>
              <View style={[styles.row, styles.gap8]}>
                <View style={[styles.miniStat, styles.fill, { backgroundColor: theme.colors.surface2 }]}>
                  <Text style={[styles.text10, { color: theme.colors.foregroundMuted }]} numberOfLines={1}>
                    本会话中位
                  </Text>
                  <Text
                    numberOfLines={1}
                    adjustsFontSizeToFit
                    style={[styles.text13, styles.bold, styles.tabular, { color: theme.colors.foreground }]}
                  >
                    {dynamics.decodeTokPerSec !== null ? `${formatRate(dynamics.decodeTokPerSec)} t/s` : "—"}
                  </Text>
                </View>
                <View style={[styles.miniStat, styles.fill, { backgroundColor: theme.colors.surface2 }]}>
                  <Text style={[styles.text10, { color: theme.colors.foregroundMuted }]} numberOfLines={1}>
                    14 天 P50
                  </Text>
                  <Text
                    numberOfLines={1}
                    adjustsFontSizeToFit
                    style={[styles.text13, styles.bold, styles.tabular, { color: theme.colors.foreground }]}
                  >
                    {baseline?.decodeP50 !== null && baseline?.decodeP50 !== undefined
                      ? `${formatRate(baseline.decodeP50)} t/s`
                      : "—"}
                  </Text>
                </View>
                <View style={[styles.miniStat, styles.fill, { backgroundColor: theme.colors.surface2 }]}>
                  <Text style={[styles.text10, { color: theme.colors.foregroundMuted }]} numberOfLines={1}>
                    P25–P75
                  </Text>
                  <Text
                    numberOfLines={1}
                    adjustsFontSizeToFit
                    style={[styles.text12, styles.semibold, styles.tabular, { color: theme.colors.foreground }]}
                  >
                    {baseline?.decodeP25 !== null && baseline?.decodeP75 !== null && baseline
                      ? `${formatRate(baseline.decodeP25)}–${formatRate(baseline.decodeP75)}`
                      : "—"}
                  </Text>
                </View>
              </View>
              <Text style={[styles.text11, { color: theme.colors.foregroundMuted }]}>
                合格样本 {dynamics.sampleCount} 条（{dynamics.outputTokens.toLocaleString("zh-CN")} tok）
                {dynamics.firstTextMs !== null ? ` · 首字 ${formatDuration(dynamics.firstTextMs)}` : ""}
                {dynamics.reasoningShare !== null ? ` · 思考 ${Math.round(dynamics.reasoningShare * 100)}%` : ""}
              </Text>
              {baseline?.note ? (
                <Text style={[styles.text11, { color: theme.colors.foregroundMuted }]}>{baseline.note}</Text>
              ) : baseline && baseline.scope !== "none" ? (
                <Text style={[styles.text11, { color: theme.colors.foregroundMuted }]}>
                  近 {baseline.windowDays} 天精确桶：{baseline.sampleCount} 条样本 / {baseline.sessionCount} 个历史会话
                </Text>
              ) : null}
            </>
          ) : (
            <Text style={[styles.text11, { color: theme.colors.foregroundMuted }]}>
              尚无满足 ≥150 输出 Token 且 ≥500ms 的合格输出步，继续积累中。
            </Text>
          )}
        </View>
      </View>

      {detail.recentTurns.length > 0 && (
        <View style={[styles.detailSection, { borderColor: palette.divider, backgroundColor: theme.colors.surface1 }]}>
          <Text style={[styles.text11, styles.bold, { color: theme.colors.foreground }]}>
            最近回合记录（{Math.min(detail.recentTurns.length, 6)} / {detail.turnCount}）
          </Text>
          {detail.recentTurns.slice(0, 6).map((turn, idx) => (
            <View
              key={`${turn.turnId ?? turn.at}-${idx}`}
              style={[
                styles.turnRow,
                idx > 0 && { borderTopWidth: HAIRLINE, borderTopColor: palette.divider },
              ]}
            >
              <View style={[styles.rowCenterBetween, styles.gap8]}>
                <FingerprintStatusBadge status={turn.status} theme={theme} compact />
                <Text style={[styles.text11, styles.tabular, { color: theme.colors.foregroundMuted }]}>
                  {formatStamp(turn.at)}
                </Text>
              </View>
              <Text style={[styles.text11, { color: theme.colors.foreground }]} numberOfLines={2}>
                快照 {formatModel(turn.snapshotModel)} · 日志 {formatModel(turn.logModel, turn.logEffort)}
              </Text>
              <Text style={[styles.text11, { color: theme.colors.foregroundMuted }]} numberOfLines={2}>
                {turn.reason}
              </Text>
            </View>
          ))}
        </View>
      )}
    </View>
  );
}

export function FingerprintOverviewTab({
  theme,
  compact,
  wide,
  refreshVersion,
  onOpenAgent,
}: {
  theme: PluginTheme;
  compact: boolean;
  wide: boolean;
  refreshVersion: number;
  onOpenAgent?: (agentId: string) => void;
}) {
  const readOverview = useRpc(readFingerprintOverviewRpc);
  const readDetail = useRpc(readFingerprintDetailRpc);
  const resetBaseline = useRpc(resetFingerprintBaselineRpc);
  const toast = useToast();
  const liveSummaries = useAllFingerprintSummaries();

  const [overview, setOverview] = useState<FingerprintOverview | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [statusFilter, setStatusFilter] = useState<StatusFilter>("all");
  const [providerFilter, setProviderFilter] = useState<string | null>(null);
  const [expandedAgentId, setExpandedAgentId] = useState<string | null>(null);
  const [detailsByAgent, setDetailsByAgent] = useState<Record<string, SessionFingerprintDetail | null>>({});
  const [detailLoadingId, setDetailLoadingId] = useState<string | null>(null);
  const [detailErrors, setDetailErrors] = useState<Record<string, string>>({});
  const [showAllBaselines, setShowAllBaselines] = useState(false);
  const [resetDeadline, setResetDeadline] = useState(0);
  const [resettingBaseline, setResettingBaseline] = useState(false);

  const mountedRef = useRef(true);
  const resetDeadlineRef = useRef(0);
  const resetTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const reqIdRef = useRef(0);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (resetTimerRef.current) clearTimeout(resetTimerRef.current);
    };
  }, []);

  const fetchOverview = useCallback(async () => {
    const reqId = ++reqIdRef.current;
    setLoading(true);
    try {
      const next = await readOverview({});
      if (!mountedRef.current || reqId !== reqIdRef.current) return;
      setOverview(next);
      setError(null);
    } catch (err) {
      if (!mountedRef.current || reqId !== reqIdRef.current) return;
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (mountedRef.current && reqId === reqIdRef.current) {
        setLoading(false);
      }
    }
  }, [readOverview]);

  useEffect(() => {
    void fetchOverview();
    setDetailsByAgent({});
  }, [fetchOverview, refreshVersion]);

  const loadDetail = useCallback(
    async (agentId: string) => {
      setDetailLoadingId(agentId);
      setDetailErrors((prev) => {
        if (!(agentId in prev)) return prev;
        const copy = { ...prev };
        delete copy[agentId];
        return copy;
      });
      try {
        const result = await readDetail({ agentId });
        if (!mountedRef.current) return;
        setDetailsByAgent((prev) => ({ ...prev, [agentId]: result }));
      } catch (err) {
        if (!mountedRef.current) return;
        const message = err instanceof Error ? err.message : String(err);
        setDetailErrors((prev) => ({ ...prev, [agentId]: message }));
      } finally {
        if (mountedRef.current) {
          setDetailLoadingId((current) => (current === agentId ? null : current));
        }
      }
    },
    [readDetail],
  );

  const expandedLiveUpdatedAt = useMemo(
    () => (expandedAgentId ? liveSummaries.find((s) => s.agentId === expandedAgentId)?.updatedAt ?? 0 : 0),
    [expandedAgentId, liveSummaries],
  );
  useEffect(() => {
    if (!expandedAgentId) return;
    void loadDetail(expandedAgentId);
  }, [expandedAgentId, expandedLiveUpdatedAt, refreshVersion, loadDetail]);

  const handleResetBaseline = useCallback(async () => {
    if (resettingBaseline) return;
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
    if (resetTimerRef.current) clearTimeout(resetTimerRef.current);
    resetDeadlineRef.current = 0;
    setResetDeadline(0);
    setResettingBaseline(true);
    try {
      const { ok } = await resetBaseline({});
      if (!ok) throw new Error("重置失败");
      if (!mountedRef.current) return;
      toast.show("已清空 14 天模型动力学基线", { variant: "success" });
      await fetchOverview();
    } catch {
      if (mountedRef.current) toast.error("清空基线失败");
    } finally {
      if (mountedRef.current) setResettingBaseline(false);
    }
  }, [fetchOverview, resetBaseline, resettingBaseline, toast]);

  const sessions = useMemo(
    () => mergeSessions(liveSummaries, overview?.sessions),
    [liveSummaries, overview?.sessions],
  );

  const stats = useMemo(() => {
    let consistent = 0;
    let mismatch = 0;
    let switched = 0;
    let insufficient = 0;
    let totalTurns = 0;
    let totalSwitches = 0;
    const byProvider = new Map<
      string,
      { provider: string; total: number; consistent: number; mismatch: number; switched: number; insufficient: number }
    >();

    for (const s of sessions) {
      totalTurns += s.turnCount;
      totalSwitches += s.modelSwitchCount;
      if (s.status === "consistent") consistent += 1;
      else if (s.status === "mismatch") mismatch += 1;
      else if (s.status === "switched") switched += 1;
      else insufficient += 1;

      const entry = byProvider.get(s.provider) ?? {
        provider: s.provider,
        total: 0,
        consistent: 0,
        mismatch: 0,
        switched: 0,
        insufficient: 0,
      };
      entry.total += 1;
      entry[s.status] += 1;
      byProvider.set(s.provider, entry);
    }

    const verified = consistent + mismatch + switched;
    const verifiedRate = verified > 0 ? Math.round((consistent / verified) * 100) : null;
    const attention = mismatch + switched;
    const providers = [...byProvider.values()].sort((a, b) => b.total - a.total || a.provider.localeCompare(b.provider));

    return {
      total: sessions.length,
      consistent,
      mismatch,
      switched,
      insufficient,
      attention,
      verified,
      verifiedRate,
      totalTurns,
      totalSwitches,
      providers,
    };
  }, [sessions]);

  const filteredSessions = useMemo(() => {
    return sessions.filter((s) => {
      if (providerFilter && s.provider !== providerFilter) return false;
      if (statusFilter === "all") return true;
      if (statusFilter === "attention") return s.status === "mismatch" || s.status === "switched";
      return s.status === statusFilter;
    });
  }, [providerFilter, sessions, statusFilter]);

  const baselines: readonly FingerprintBaselineBucket[] = overview?.baselines ?? [];
  const visibleBaselines = showAllBaselines ? baselines : baselines.slice(0, DEFAULT_BASELINE_LIMIT);
  const maxBaselineP50 = useMemo(
    () => Math.max(1, ...baselines.map((b) => b.decodeP50 ?? 0)),
    [baselines],
  );

  const kpiItems: KpiItem[] = [
    {
      key: "total",
      icon: "Fingerprint",
      hue: "sky",
      label: "活跃会话",
      value: String(stats.total),
      note: `${stats.providers.length} 个 Provider · ${stats.totalTurns} 轮`,
    },
    {
      key: "consistent",
      icon: "ShieldCheck",
      hue: "green",
      label: "三方记录一致",
      value: String(stats.consistent),
      note:
        stats.verifiedRate !== null
          ? `一致率 ${stats.verifiedRate}%（${stats.consistent}/${stats.verified}）`
          : `待核对 ${stats.insufficient} 个`,
    },
    {
      key: "mismatch",
      icon: "TriangleAlert",
      hue: "red",
      label: "模型/推理差异",
      value: String(stats.mismatch),
      note: stats.mismatch > 0 ? "预期、快照与日志有差异" : "未发现不一致",
      highlight: stats.mismatch > 0,
    },
    {
      key: "switched",
      icon: "Repeat2",
      hue: "amber",
      label: "中途切模型",
      value: String(stats.switched),
      note: `切换 ${stats.totalSwitches} 次 · 待核对 ${stats.insufficient}`,
      highlight: stats.switched > 0,
    },
  ];
  const kpiColumns = compact ? 2 : 4;

  const palette = createLiveSpeedPalette(theme);
  const { colors } = theme;
  const cardStyle = [
    styles.card,
    {
      borderColor: palette.dark ? palette.divider : colors.border,
      backgroundColor: palette.dark ? colors.surface1 : colors.surface0,
      padding: compact ? 14 : 18,
    },
  ];
  const now = Date.now();
  const confirmingReset = resetDeadline > 0;

  const filterCount = (key: StatusFilter): number => {
    switch (key) {
      case "all":
        return stats.total;
      case "attention":
        return stats.attention;
      case "mismatch":
        return stats.mismatch;
      case "switched":
        return stats.switched;
      case "consistent":
        return stats.consistent;
      case "insufficient":
        return stats.insufficient;
    }
  };

  return (
    <View style={styles.gap14}>
      {error && (
        <View
          style={[
            styles.alert,
            {
              borderColor: withAlpha(palette.danger, 0.4),
              borderLeftColor: palette.danger,
              backgroundColor: withAlpha(palette.danger, palette.dark ? 0.14 : 0.08),
            },
          ]}
        >
          <Text accessibilityRole="alert" style={[styles.text12, styles.semibold, { color: palette.danger }]}>
            读取会话指纹总览失败：{error}
          </Text>
        </View>
      )}

      <View style={styles.gap10}>
        {Array.from({ length: Math.ceil(kpiItems.length / kpiColumns) }, (_, rowIdx) => (
          <View key={rowIdx} style={[styles.row, styles.gap10]}>
            {kpiItems.slice(rowIdx * kpiColumns, (rowIdx + 1) * kpiColumns).map((item) => (
              <View key={item.key} style={styles.fill}>
                <KpiTile theme={theme} compact={compact} item={item} />
              </View>
            ))}
          </View>
        ))}
      </View>

      <View style={cardStyle}>
        <View style={[styles.rowCenterBetween, styles.rowWrap, styles.gap8]}>
          <View style={[styles.rowCenter, styles.gap8, styles.shrink]}>
            <View style={[styles.iconDisk, { backgroundColor: hueColor(theme, "violet", "soft") }]}>
              <Icon name="Layers" size={14} color={hueColor(theme, "violet", "text")} />
            </View>
            <Text style={[styles.text14, styles.bold, { color: colors.foreground }]} numberOfLines={1}>
              核对状态与 Provider 分布
            </Text>
          </View>
          {overview?.generatedAt ? (
            <Text style={[styles.text11, styles.tabular, { color: colors.foregroundMuted }]}>
              同步于 {formatStamp(overview.generatedAt)}
            </Text>
          ) : null}
        </View>

        <CompositionBar
          track={palette.track}
          height={10}
          segments={[
            { key: "consistent", value: stats.consistent, color: hueColor(theme, "green", "solid") },
            { key: "switched", value: stats.switched, color: hueColor(theme, "amber", "solid") },
            { key: "mismatch", value: stats.mismatch, color: hueColor(theme, "red", "solid") },
            { key: "insufficient", value: stats.insufficient, color: hueColor(theme, "gray", "solid") },
          ]}
        />

        <View style={[styles.rowWrap, styles.gap10]}>
          {(
            [
              ["consistent", "记录一致", stats.consistent, "green"],
              ["switched", "中途切模型", stats.switched, "amber"],
              ["mismatch", "记录有差异", stats.mismatch, "red"],
              ["insufficient", "证据不足", stats.insufficient, "gray"],
            ] as const
          ).map(([key, label, count, hue]) => {
            const pct = stats.total > 0 ? Math.round((count / stats.total) * 100) : 0;
            return (
              <View key={key} style={[styles.rowCenter, styles.gap6]}>
                <View style={[styles.dot, { backgroundColor: hueColor(theme, hue, "solid") }]} />
                <Text style={[styles.text12, { color: colors.foregroundMuted }]}>{label}</Text>
                <Text style={[styles.text12, styles.bold, styles.tabular, { color: colors.foreground }]}>
                  {count}
                </Text>
                <Text style={[styles.text11, styles.tabular, { color: colors.foregroundMuted }]}>({pct}%)</Text>
              </View>
            );
          })}
        </View>

        {stats.providers.length > 0 && (
          <View style={[styles.providerStrip, { borderTopColor: palette.divider }]}>
            <Text style={[styles.text11, styles.semibold, { color: colors.foregroundMuted }]}>
              按 Provider 筛选：
            </Text>
            <View style={[styles.rowWrap, styles.gap6]}>
              <Pressable
                accessibilityRole="button"
                accessibilityState={{ selected: providerFilter === null }}
                onPress={() => setProviderFilter(null)}
                style={({ pressed }) => [
                  styles.filterChip,
                  {
                    backgroundColor: providerFilter === null ? colors.surface2 : "transparent",
                    borderColor: providerFilter === null ? colors.foreground : palette.divider,
                    opacity: pressed ? 0.7 : 1,
                  },
                ]}
              >
                <Text
                  style={[
                    styles.text11,
                    providerFilter === null ? styles.bold : styles.medium,
                    { color: providerFilter === null ? colors.foreground : colors.foregroundMuted },
                  ]}
                >
                  全部
                </Text>
              </Pressable>
              {stats.providers.map((entry) => {
                const selected = providerFilter === entry.provider;
                const pColor = providerColor(entry.provider, palette.dark);
                const alertCount = entry.mismatch + entry.switched;
                return (
                  <Pressable
                    key={entry.provider}
                    accessibilityRole="button"
                    accessibilityState={{ selected }}
                    onPress={() => setProviderFilter(selected ? null : entry.provider)}
                    style={({ pressed }) => [
                      styles.filterChip,
                      {
                        backgroundColor: selected ? withAlpha(pColor, palette.dark ? 0.22 : 0.12) : "transparent",
                        borderColor: selected ? pColor : palette.divider,
                        opacity: pressed ? 0.7 : 1,
                      },
                    ]}
                  >
                    <View style={[styles.dot, { backgroundColor: pColor }]} />
                    <Text
                      style={[
                        styles.text11,
                        selected ? styles.bold : styles.medium,
                        { color: selected ? colors.foreground : colors.foregroundMuted },
                      ]}
                    >
                      {providerDisplayName(entry.provider)} {entry.total}
                    </Text>
                    {alertCount > 0 && (
                      <Text
                        style={[
                          styles.text10,
                          styles.bold,
                          styles.tabular,
                          { color: entry.mismatch > 0 ? palette.danger : palette.warning },
                        ]}
                      >
                        · {alertCount} 异动
                      </Text>
                    )}
                  </Pressable>
                );
              })}
            </View>
          </View>
        )}
      </View>

      <View style={cardStyle}>
        <View style={[styles.rowCenterBetween, styles.rowWrap, styles.gap6]}>
          <View style={[styles.rowCenter, styles.gap8]}>
            <View style={[styles.iconDisk, { backgroundColor: hueColor(theme, "sky", "soft") }]}>
              <Icon name="Fingerprint" size={14} color={hueColor(theme, "sky", "text")} />
            </View>
            <Text style={[styles.text14, styles.bold, { color: colors.foreground }]}>会话指纹列表</Text>
            <View style={[styles.countPill, { backgroundColor: colors.surface2 }]}>
              <Text style={[styles.text11, styles.bold, styles.tabular, { color: colors.foregroundMuted }]}>
                {filteredSessions.length} / {stats.total}
              </Text>
            </View>
          </View>
          <Text style={[styles.text11, { color: colors.foregroundMuted }]}>
            点击会话行展开详情
          </Text>
        </View>

        <View style={[styles.rowWrap, styles.gap6]}>
          {FILTER_OPTIONS.map((opt) => {
            const count = filterCount(opt.key);
            const selected = statusFilter === opt.key;
            const isAlertChip = opt.key === "attention" || opt.key === "mismatch";
            const accentColor =
              opt.key === "mismatch"
                ? palette.danger
                : opt.key === "switched" || opt.key === "attention"
                  ? palette.warning
                  : opt.key === "consistent"
                    ? palette.positive
                    : palette.accent;
            return (
              <Pressable
                key={opt.key}
                accessibilityRole="button"
                accessibilityState={{ selected }}
                onPress={() => setStatusFilter(opt.key)}
                style={({ pressed }) => [
                  styles.filterChip,
                  {
                    backgroundColor: selected
                      ? withAlpha(accentColor, palette.dark ? 0.2 : 0.12)
                      : colors.surface2,
                    borderColor: selected ? accentColor : isAlertChip && count > 0 ? withAlpha(accentColor, 0.35) : "transparent",
                    opacity: pressed ? 0.72 : 1,
                  },
                ]}
              >
                <Text
                  style={[
                    styles.text12,
                    selected ? styles.bold : styles.medium,
                    { color: selected ? accentColor : colors.foregroundMuted },
                  ]}
                >
                  {opt.label}
                </Text>
                <Text
                  style={[
                    styles.text11,
                    styles.bold,
                    styles.tabular,
                    {
                      color:
                        selected || (isAlertChip && count > 0) ? accentColor : colors.foregroundMuted,
                    },
                  ]}
                >
                  {count}
                </Text>
              </Pressable>
            );
          })}
        </View>

        {loading && sessions.length === 0 ? (
          <View style={[styles.emptyBox, { borderColor: palette.divider }]}>
            <Text style={[styles.text12, { color: colors.foregroundMuted }]}>正在读取活跃会话指纹…</Text>
          </View>
        ) : filteredSessions.length === 0 ? (
          <View style={[styles.emptyBox, { borderColor: palette.divider }]}>
            <Text style={[styles.text13, styles.semibold, { color: colors.foreground }]}>
              {stats.total === 0 ? "当前没有活跃的 Paseo 会话" : "当前筛选条件下无匹配会话"}
            </Text>
            <Text style={[styles.text12, { color: colors.foregroundMuted, textAlign: "center" }]}>
              {stats.total === 0
                ? "在 Paseo 中创建或打开会话后，系统会自动核对预期模型、快照与原生日志。"
                : "可切换上方状态或 Provider 筛选项查看其他会话。"}
            </Text>
          </View>
        ) : (
          <View style={styles.gap8}>
            {filteredSessions.map((session) => {
              const expanded = expandedAgentId === session.agentId;
              const tone = fingerprintPresentation(session.status, theme);
              const pColor = providerColor(session.provider, palette.dark);
              const highlightRow = session.status === "mismatch" || session.status === "switched";
              const modelFields: readonly { label: string; value: string; danger?: boolean; muted?: boolean }[] = [
                { label: "预期", value: formatModel(session.expectedModel, session.expectedEffort) },
                { label: "快照", value: formatModel(session.snapshotModel) },
                ...(session.runtimeModel ? [{ label: "运行时", value: session.runtimeModel }] : []),
                {
                  label: session.logSource ? `日志(${session.logSource})` : "原生日志",
                  value: formatModel(session.logModel, session.logEffort),
                  danger: Boolean(session.logModel && session.status === "mismatch"),
                  muted: !session.logModel,
                },
              ];

              return (
                <View
                  key={session.agentId}
                  style={[
                    styles.sessionCard,
                    {
                      borderColor: expanded
                        ? tone.border
                        : highlightRow
                          ? withAlpha(tone.color, palette.dark ? 0.35 : 0.25)
                          : palette.divider,
                      backgroundColor: expanded
                        ? withAlpha(tone.color, palette.dark ? 0.08 : 0.04)
                        : colors.surface1,
                    },
                  ]}
                >
                  <Pressable
                    accessibilityRole="button"
                    accessibilityState={{ expanded }}
                    onPress={() => setExpandedAgentId(expanded ? null : session.agentId)}
                    style={({ pressed }) => [styles.sessionHeader, { opacity: pressed ? 0.85 : 1 }]}
                  >
                    <View style={[styles.rowCenter, styles.gap8]}>
                      <FingerprintStatusBadge status={session.status} theme={theme} compact={compact} />
                      <Text
                        style={[styles.text13, styles.bold, styles.fill, { color: colors.foreground }]}
                        numberOfLines={1}
                      >
                        {session.title || "未命名会话"}
                      </Text>
                      {!compact && (
                        <>
                          <View style={[styles.providerBadge, { backgroundColor: withAlpha(pColor, palette.dark ? 0.18 : 0.1) }]}>
                            <View style={[styles.dotSmall, { backgroundColor: pColor }]} />
                            <Text style={[styles.text11, styles.semibold, { color: pColor }]}>
                              {providerDisplayName(session.provider)}
                            </Text>
                          </View>
                          <Text style={[styles.text11, styles.tabular, { color: colors.foregroundMuted }]}>
                            {session.turnCount} 轮 · {formatRelative(session.updatedAt, now)}
                          </Text>
                          {onOpenAgent && (
                            <Pressable
                              accessibilityRole="button"
                              accessibilityLabel={`打开会话 ${session.title || session.agentId}`}
                              onPress={(e) => {
                                e.stopPropagation?.();
                                onOpenAgent(session.agentId);
                              }}
                              style={({ pressed }) => [
                                styles.openBtn,
                                {
                                  borderColor: palette.divider,
                                  backgroundColor: colors.surface0,
                                  opacity: pressed ? 0.65 : 1,
                                },
                              ]}
                            >
                              <Text style={[styles.text11, styles.semibold, { color: colors.foreground }]}>打开</Text>
                              <Icon name="ChevronRight" size={12} color={colors.foregroundMuted} />
                            </Pressable>
                          )}
                        </>
                      )}
                      <Icon
                        name={expanded ? "ChevronUp" : "ChevronDown"}
                        size={15}
                        color={colors.foregroundMuted}
                      />
                    </View>

                    {compact && (
                      <View style={[styles.rowCenterBetween, styles.gap8]}>
                        <View style={[styles.rowCenter, styles.rowWrap, styles.gap6, styles.fill]}>
                          <View style={[styles.providerBadge, { backgroundColor: withAlpha(pColor, palette.dark ? 0.18 : 0.1) }]}>
                            <View style={[styles.dotSmall, { backgroundColor: pColor }]} />
                            <Text style={[styles.text11, styles.semibold, { color: pColor }]}>
                              {providerDisplayName(session.provider)}
                            </Text>
                          </View>
                          <Text style={[styles.text11, styles.tabular, { color: colors.foregroundMuted }]}>
                            {session.turnCount} 轮 · {formatRelative(session.updatedAt, now)}
                          </Text>
                        </View>
                        {onOpenAgent && (
                          <Pressable
                            accessibilityRole="button"
                            accessibilityLabel={`打开会话 ${session.title || session.agentId}`}
                            onPress={(e) => {
                              e.stopPropagation?.();
                              onOpenAgent(session.agentId);
                            }}
                            style={({ pressed }) => [
                              styles.openBtn,
                              styles.openBtnCompact,
                              {
                                borderColor: palette.divider,
                                backgroundColor: colors.surface0,
                                opacity: pressed ? 0.65 : 1,
                              },
                            ]}
                          >
                            <Text style={[styles.text11, styles.semibold, { color: colors.foreground }]}>打开</Text>
                            <Icon name="ChevronRight" size={12} color={colors.foregroundMuted} />
                          </Pressable>
                        )}
                      </View>
                    )}

                    <View
                      style={
                        compact
                          ? [styles.modelStripCompact, { backgroundColor: withAlpha(colors.surface2, palette.dark ? 0.6 : 0.8) }]
                          : [styles.row, styles.gap12]
                      }
                    >
                      {modelFields.map((field) => (
                        <View
                          key={field.label}
                          style={compact ? [styles.rowCenter, styles.gap8] : [styles.fill, styles.gap2]}
                        >
                          <Text
                            style={[
                              compact ? styles.text11 : styles.text10,
                              compact ? styles.modelLabelCompact : null,
                              { color: colors.foregroundMuted },
                            ]}
                            numberOfLines={1}
                          >
                            {field.label}
                          </Text>
                          <Text
                            style={[
                              styles.text12,
                              styles.semibold,
                              compact ? styles.fill : null,
                              {
                                color: field.danger
                                  ? palette.danger
                                  : field.muted
                                    ? colors.foregroundMuted
                                    : colors.foreground,
                              },
                            ]}
                            numberOfLines={1}
                          >
                            {field.value}
                          </Text>
                        </View>
                      ))}
                    </View>

                    {session.observedModels.length > 1 && (
                      <Text style={[styles.text11, styles.semibold, { color: palette.warning }]}>
                        切换轨迹：{session.observedModels.join(" → ")}（共 {session.modelSwitchCount} 次）
                      </Text>
                    )}

                    <Text style={[styles.text11, { color: colors.foregroundMuted }]} numberOfLines={2}>
                      {session.reason}
                    </Text>
                  </Pressable>

                  {expanded && (
                    <SessionDetailInline
                      theme={theme}
                      detail={detailsByAgent[session.agentId]}
                      loading={detailLoadingId === session.agentId}
                      error={detailErrors[session.agentId]}
                      compact={compact || !wide}
                    />
                  )}
                </View>
              );
            })}
          </View>
        )}
      </View>

      <View style={cardStyle}>
        <View style={[styles.rowCenterBetween, styles.rowWrap, styles.gap10]}>
          <View style={[styles.rowCenter, styles.gap8, styles.fill]}>
            <View style={[styles.iconDisk, { backgroundColor: hueColor(theme, "cyan", "soft") }]}>
              <Icon name="Gauge" size={14} color={hueColor(theme, "cyan", "text")} />
            </View>
            <View style={styles.fill}>
              <Text style={[styles.text14, styles.bold, { color: colors.foreground }]} numberOfLines={1}>
                近 {overview?.baselineWindowDays ?? 14} 天模型动力学基线
              </Text>
              <Text style={[styles.text11, { color: colors.foregroundMuted }]} numberOfLines={2}>
                {baselines.length} 个分层桶 · 共 {overview?.baselineSampleTotal ?? 0} 条合格样本（仅辅助参考，不判假）
              </Text>
            </View>
          </View>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={confirmingReset ? "确认清空 14 天基线" : "重置 14 天基线"}
            disabled={resettingBaseline || baselines.length === 0}
            onPress={() => void handleResetBaseline()}
            style={({ pressed }) => [
              styles.resetBtn,
              {
                borderColor: confirmingReset ? palette.warning : colors.border,
                backgroundColor: confirmingReset
                  ? withAlpha(palette.warning, palette.dark ? 0.18 : 0.1)
                  : colors.surface1,
                opacity: resettingBaseline || baselines.length === 0 ? 0.45 : pressed ? 0.7 : 1,
              },
            ]}
          >
            <Icon
              name={confirmingReset ? "TriangleAlert" : "RotateCcw"}
              size={12}
              color={confirmingReset ? palette.warning : colors.foregroundMuted}
            />
            <Text
              style={[
                styles.text11,
                styles.semibold,
                { color: confirmingReset ? palette.warning : colors.foregroundMuted },
              ]}
            >
              {resettingBaseline ? "清空中…" : confirmingReset ? "再次点击确认" : "重置基线"}
            </Text>
          </Pressable>
        </View>

        {baselines.length === 0 ? (
          <View style={[styles.emptyBox, { borderColor: palette.divider }]}>
            <Text style={[styles.text12, { color: colors.foregroundMuted, textAlign: "center" }]}>
              近 14 天尚无满足 ≥150 输出 Token 且 ≥500ms 的合格速度样本；随着对话进行会自动积累。
            </Text>
          </View>
        ) : (
          <View style={styles.gap8}>
            {visibleBaselines.map((bucket) => {
              const pColor = providerColor(bucket.provider, palette.dark);
              const p50 = bucket.decodeP50 ?? 0;
              return (
                <View
                  key={bucket.bucketKey}
                  style={[
                    styles.baselineRow,
                    { borderColor: palette.divider, backgroundColor: colors.surface1 },
                  ]}
                >
                  <View style={[styles.rowCenterBetween, styles.gap8]}>
                    <View style={[styles.rowCenter, styles.gap8, styles.fill]}>
                      <View style={[styles.dot, { backgroundColor: pColor }]} />
                      <Text style={[styles.text13, styles.bold, styles.fill, { color: colors.foreground }]} numberOfLines={1}>
                        {bucket.baseModel}
                      </Text>
                    </View>
                    <Text style={[styles.text13, styles.bold, styles.tabular, { color: colors.foreground }]}>
                      P50 {bucket.decodeP50 !== null ? `${formatRate(bucket.decodeP50)} tok/s` : "—"}
                    </Text>
                  </View>

                  <View style={[styles.rowCenterBetween, styles.rowWrap, styles.gap6]}>
                    <View style={[styles.rowCenter, styles.gap6]}>
                      <Text style={[styles.text11, styles.semibold, { color: pColor }]}>
                        {providerDisplayName(bucket.provider)}
                      </Text>
                      <View style={[styles.miniTag, { backgroundColor: colors.surface2 }]}>
                        <Text style={[styles.text10, { color: colors.foregroundMuted }]}>
                          {formatEffortTierLabel(bucket.effortTier)} · {sourceLabel(bucket.source)}
                        </Text>
                      </View>
                    </View>
                    <View style={[styles.rowWrap, styles.gap8]}>
                      <Text style={[styles.text11, styles.tabular, { color: colors.foregroundMuted }]}>
                        P25–P75{" "}
                        {bucket.decodeP25 !== null && bucket.decodeP75 !== null
                          ? `${formatRate(bucket.decodeP25)}–${formatRate(bucket.decodeP75)}`
                          : "—"}
                      </Text>
                      {bucket.firstTextP50 !== null && (
                        <Text style={[styles.text11, styles.tabular, { color: colors.foregroundMuted }]}>
                          首字 {formatDuration(bucket.firstTextP50)}
                        </Text>
                      )}
                      <Text style={[styles.text11, styles.tabular, { color: colors.foregroundMuted }]}>
                        {bucket.sampleCount} 样本 / {bucket.sessionCount} 会话
                      </Text>
                    </View>
                  </View>

                  <InlineBar value={p50} max={maxBaselineP50} color={pColor} track={palette.track} height={4} />
                </View>
              );
            })}

            {baselines.length > DEFAULT_BASELINE_LIMIT && (
              <Pressable
                accessibilityRole="button"
                onPress={() => setShowAllBaselines((open) => !open)}
                style={({ pressed }) => [
                  styles.expandMoreBtn,
                  { borderColor: palette.divider, opacity: pressed ? 0.7 : 1 },
                ]}
              >
                <Text style={[styles.text12, styles.semibold, { color: palette.accent }]}>
                  {showAllBaselines ? "收起基线列表" : `展开全部 ${baselines.length} 个分层桶`}
                </Text>
                <Icon name={showAllBaselines ? "ChevronUp" : "ChevronDown"} size={14} color={palette.accent} />
              </Pressable>
            )}
          </View>
        )}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  gap2: { gap: 2 },
  gap6: { gap: 6 },
  gap8: { gap: 8 },
  gap10: { gap: 10 },
  gap12: { gap: 12 },
  gap14: { gap: 14 },
  fill: { flex: 1, minWidth: 0 },
  shrink: { flexShrink: 1, minWidth: 0 },
  row: { flexDirection: "row" },
  rowCenter: { flexDirection: "row", alignItems: "center" },
  rowCenterBetween: { flexDirection: "row", alignItems: "center", justifyContent: "space-between" },
  rowWrap: { flexDirection: "row", flexWrap: "wrap", alignItems: "center" },
  text10: { fontSize: 10 },
  text11: { fontSize: 11 },
  text12: { fontSize: 12 },
  text13: { fontSize: 13 },
  text14: { fontSize: 14 },
  medium: { fontWeight: "500" },
  semibold: { fontWeight: "600" },
  bold: { fontWeight: "700" },
  tabular: { fontVariant: ["tabular-nums"] },
  alert: { padding: 10, borderRadius: 10, borderWidth: HAIRLINE, borderLeftWidth: 3 },
  card: { borderRadius: 16, borderWidth: HAIRLINE, gap: 12 },
  tile: { flex: 1, borderRadius: 14, borderWidth: HAIRLINE, padding: 14, gap: 6 },
  tileCompact: { padding: 12, gap: 5 },
  kpiValue: { fontSize: 24, fontWeight: "800", lineHeight: 28 },
  kpiValueCompact: { fontSize: 22, fontWeight: "800", lineHeight: 26 },
  iconDisk: { width: 26, height: 26, borderRadius: 8, alignItems: "center", justifyContent: "center" },
  dot: { width: 8, height: 8, borderRadius: 4 },
  dotSmall: { width: 6, height: 6, borderRadius: 3 },
  providerStrip: { paddingTop: 10, borderTopWidth: HAIRLINE, gap: 8 },
  filterChip: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    minHeight: 30,
    paddingHorizontal: 10,
    paddingVertical: 4,
    borderRadius: 999,
    borderWidth: HAIRLINE,
  },
  countPill: { paddingHorizontal: 8, paddingVertical: 2, borderRadius: 999 },
  emptyBox: {
    borderWidth: HAIRLINE,
    borderStyle: "dashed",
    borderRadius: 12,
    padding: 18,
    alignItems: "center",
    gap: 6,
  },
  sessionCard: { borderRadius: 12, borderWidth: HAIRLINE, overflow: "hidden" },
  sessionHeader: { padding: 12, gap: 8 },
  providerBadge: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    paddingHorizontal: 8,
    paddingVertical: 3,
    borderRadius: 999,
  },
  openBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 2,
    minHeight: 24,
    paddingHorizontal: 8,
    borderRadius: 6,
    borderWidth: HAIRLINE,
  },
  openBtnCompact: { minHeight: 28, paddingHorizontal: 10 },
  modelStripCompact: { borderRadius: 8, paddingHorizontal: 10, paddingVertical: 8, gap: 5 },
  modelLabelCompact: { width: 70 },
  detailBox: { padding: 12, borderTopWidth: HAIRLINE, gap: 10 },
  detailSplit: { flexDirection: "row", gap: 10, alignItems: "stretch" },
  detailSection: { borderRadius: 10, borderWidth: HAIRLINE, padding: 10, gap: 8 },
  detailEvidenceRow: { flexDirection: "row", alignItems: "flex-start", gap: 8 },
  miniStat: { paddingHorizontal: 8, paddingVertical: 6, borderRadius: 8, gap: 2 },
  turnRow: { paddingTop: 6, gap: 4 },
  resetBtn: {
    flexDirection: "row",
    alignItems: "center",
    gap: 5,
    minHeight: CONTROL_HEIGHT,
    paddingHorizontal: 10,
    borderRadius: 8,
    borderWidth: HAIRLINE,
  },
  baselineRow: { borderRadius: 10, borderWidth: HAIRLINE, padding: 10, gap: 8 },
  miniTag: { paddingHorizontal: 6, paddingVertical: 2, borderRadius: 6 },
  expandMoreBtn: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: 4,
    minHeight: 36,
    borderRadius: 10,
    borderWidth: HAIRLINE,
  },
});
