import { createDetailRequests } from "./detail-request";
import { Button, Card, Notice, SectionHeader } from "../ui/primitives";
import {
  type PluginAgentPanelProps,
  useRpc,
} from "@getpaseo/plugin/client";
import { Icon, ScrollView } from "@getpaseo/plugin/client/ui";
import { useCallback, useEffect, useState } from "react";
import { ActivityIndicator, StyleSheet, Text, View } from "react-native";
import {
  formatEffortTierLabel,
  readFingerprintDetailRpc,
  type SessionFingerprintDetail,
} from "../../shared/fingerprint";
import { providerDisplayName } from "../live-speed/format";
import {
  FingerprintStatusBadge,
  formatMs,
  formatRateVal,
  formatStamp,
} from "./badge";
import { useFingerprintSummary } from "./store";

function DetailRow({
  label,
  value,
  muted,
  foreground,
}: {
  label: string;
  value: string;
  muted: string;
  foreground: string;
}) {
  return (
    <View style={styles.detailRow}>
      <Text style={[styles.detailLabel, { color: muted }]}>{label}</Text>
      <Text selectable style={[styles.detailValue, styles.tabular, { color: foreground }]}>
        {value}
      </Text>
    </View>
  );
}

export function FingerprintAgentPanel(props: PluginAgentPanelProps) {
  return <SessionPanel key={props.params.agentId} {...props} />;
}

function SessionPanel({ theme, layout, params }: PluginAgentPanelProps) {
  const [requests] = useState(createDetailRequests);
  const agentId = params.agentId;
  const liveSummary = useFingerprintSummary(agentId);
  const readDetail = useRpc(readFingerprintDetailRpc);

  const [detail, setDetail] = useState<SessionFingerprintDetail | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    await requests.load<SessionFingerprintDetail>(agentId, readDetail, {
      success: setDetail,
      failure: setError,
      finish: () => setLoading(false),
    });
  }, [agentId, readDetail, requests]);

  useEffect(() => {
    void load();
    return requests.cancel;
  }, [requests, load, liveSummary?.updatedAt]);

  const { colors } = theme;
  const pad = layout.compact ? 12 : 18;

  if (loading && !detail) {
    return (
      <View style={[styles.center, { backgroundColor: colors.surface0 }]}>
        <ActivityIndicator color={colors.accent} />
        <Text style={[styles.muted, { color: colors.foregroundMuted }]}>正在读取会话指纹记录…</Text>
      </View>
    );
  }

  if (error && !detail) {
    return (
      <View style={[styles.center, { backgroundColor: colors.surface0 }]}>
        <Notice theme={theme} message={error} tone="danger">
          <Button theme={theme} label="重试" icon="RefreshCw" onPress={() => void load()} />
        </Notice>
      </View>
    );
  }

  if (!detail) {
    return (
      <View style={[styles.center, { backgroundColor: colors.surface0 }]}>
        <Icon name="Clock" size={20} color={colors.foregroundMuted} />
        <Text style={[styles.title, { color: colors.foreground }]}>暂无此会话的指纹记录</Text>
        <Text style={[styles.muted, { color: colors.foregroundMuted }]}>
          会话完成首轮交互并匹配本机日志后，这里会展示模型核对与速度与延迟。
        </Text>
      </View>
    );
  }

  const dynamics = detail.dynamics;
  const baseline = dynamics?.baseline ?? null;

  return (
    <ScrollView
      style={{ flex: 1, backgroundColor: colors.surface0 }}
      contentContainerStyle={{ padding: pad, gap: 12, maxWidth: 820, width: "100%", alignSelf: "center" }}
    >
      <Card theme={theme} compact={layout.compact}>
        <View style={styles.headerRow}>
          <View style={styles.headerLeft}>
            <FingerprintStatusBadge status={detail.status} theme={theme} />
            <Text numberOfLines={1} style={[styles.title, { color: colors.foreground }]}>
              {detail.title || "未命名会话"}
            </Text>
          </View>
          <Button theme={theme} size="sm" accessibilityLabel="刷新会话指纹" label={loading ? "刷新中…" : "刷新"}
            icon="RefreshCw" onPress={() => void load()} busy={loading} disabled={loading} />
        </View>
        {error && <Notice theme={theme} message={`刷新失败，显示上次记录 · ${error}`} tone="warning" />}
        <Text style={[styles.reason, { color: colors.foreground }]}>{detail.reason}</Text>
        {detail.observedModels.length > 1 && (
          <View style={[styles.trailBox, { backgroundColor: colors.surface0, borderColor: colors.border }]}>
            <Text style={[styles.smallLabel, { color: colors.foregroundMuted }]}>模型变更轨迹</Text>
            <Text style={[styles.mono, { color: colors.foreground }]}>
              {detail.observedModels.join(" → ")}
            </Text>
          </View>
        )}
      </Card>

      <Card theme={theme} compact={layout.compact}>
        <SectionHeader theme={theme} title="三方模型记录核对" />
        <Text style={[styles.muted, { color: colors.foregroundMuted }]}>仅核对本地记录，无法证明服务端实际使用的模型。</Text>
        <DetailRow
          label="Provider"
          value={providerDisplayName(detail.provider)}
          muted={colors.foregroundMuted}
          foreground={colors.foreground}
        />
        <DetailRow
          label="本轮预期"
          value={[detail.expectedModel ?? "—", detail.expectedEffort ? `(${detail.expectedEffort})` : null].filter(Boolean).join(" ")}
          muted={colors.foregroundMuted}
          foreground={colors.foreground}
        />
        <DetailRow
          label="Paseo 快照"
          value={detail.snapshotModel ?? "—"}
          muted={colors.foregroundMuted}
          foreground={colors.foreground}
        />
        <DetailRow
          label="运行时模型"
          value={detail.runtimeModel ?? "—"}
          muted={colors.foregroundMuted}
          foreground={colors.foreground}
        />
        <DetailRow
          label="原生日志实录"
          value={
            detail.logModel
              ? [
                  detail.logModel,
                  detail.logEffort ? `(${detail.logEffort})` : null,
                  detail.logSource ? `[${detail.logSource}]` : null,
                ]
                  .filter(Boolean)
                  .join(" ")
              : "尚未匹配"
          }
          muted={colors.foregroundMuted}
          foreground={colors.foreground}
        />
        <DetailRow
          label="日志最近核对"
          value={formatStamp(detail.logObservedAt)}
          muted={colors.foregroundMuted}
          foreground={colors.foreground}
        />
        <DetailRow
          label="关联 Session ID"
          value={detail.sessionId ?? "—"}
          muted={colors.foregroundMuted}
          foreground={colors.foreground}
        />
      </Card>

      <Card theme={theme} compact={layout.compact}>
        <View style={styles.headerRow}>
          <Text style={[styles.sectionTitle, { color: colors.foreground }]}>速度与延迟</Text>
          <Text style={[styles.smallTag, { color: colors.foregroundMuted, borderColor: colors.border }]}>
            仅作观测参考
          </Text>
        </View>
        {dynamics ? (
          <>
            <View style={styles.kpiRow}>
              <View style={[styles.kpiBox, { backgroundColor: colors.surface0, borderColor: colors.border }]}>
                <Text style={[styles.smallLabel, { color: colors.foregroundMuted }]}>本会话中位速率</Text>
                <Text style={[styles.kpiValue, styles.tabular, { color: colors.foreground }]}>
                  {formatRateVal(dynamics.decodeTokPerSec)}
                </Text>
              </View>
              <View style={[styles.kpiBox, { backgroundColor: colors.surface0, borderColor: colors.border }]}>
                <Text style={[styles.smallLabel, { color: colors.foregroundMuted }]}>首段文本延迟</Text>
                <Text style={[styles.kpiValue, styles.tabular, { color: colors.foreground }]}>
                  {formatMs(dynamics.firstTextMs)}
                </Text>
              </View>
              {dynamics.reasoningShare !== null && (
                <View style={[styles.kpiBox, { backgroundColor: colors.surface0, borderColor: colors.border }]}>
                  <Text style={[styles.smallLabel, { color: colors.foregroundMuted }]}>思考占比</Text>
                  <Text style={[styles.kpiValue, styles.tabular, { color: colors.foreground }]}>
                    {`${Math.round(dynamics.reasoningShare * 100)}%`}
                  </Text>
                </View>
              )}
            </View>

            <DetailRow
              label="测量口径"
              value={`${dynamics.source === "native-log" ? "原生日志" : "实时流"} · ${dynamics.measuredKind === "measured" ? "实测" : "估算"} · 推理档 ${formatEffortTierLabel(dynamics.effortTier)} · 本会话 ${dynamics.sampleCount} 步`}
              muted={colors.foregroundMuted}
              foreground={colors.foreground}
            />
            <DetailRow
              label="可比基线分桶"
              value={dynamics.bucketKey}
              muted={colors.foregroundMuted}
              foreground={colors.foreground}
            />
            {baseline && baseline.scope !== "none" ? (
              <>
                <DetailRow
                  label={`近 ${baseline.windowDays} 天 P25 / P50 / P75`}
                  value={`${formatRateVal(baseline.decodeP25)} / ${formatRateVal(baseline.decodeP50)} / ${formatRateVal(baseline.decodeP75)}`}
                  muted={colors.foregroundMuted}
                  foreground={colors.foreground}
                />
                {baseline.firstTextP50 !== null && (
                  <DetailRow
                    label="历史首段延迟 P50"
                    value={formatMs(baseline.firstTextP50)}
                    muted={colors.foregroundMuted}
                    foreground={colors.foreground}
                  />
                )}
                <DetailRow
                  label="基线样本覆盖"
                  value={`${baseline.sampleCount} 条样本 · ${baseline.sessionCount} 个历史会话（已排除当前会话）`}
                  muted={colors.foregroundMuted}
                  foreground={colors.foreground}
                />
                {baseline.note && (
                  <Text style={[styles.note, { color: colors.statusWarning }]}>{baseline.note}</Text>
                )}
              </>
            ) : (
              <Text style={[styles.note, { color: colors.foregroundMuted }]}>
                {baseline?.note ?? "近 14 天可比样本不足，继续积累中"}
              </Text>
            )}
          </>
        ) : (
          <Text style={[styles.muted, { color: colors.foregroundMuted }]}>
            尚无满足最小有效门槛（输出 ≥ 150 tok 且耗时 ≥ 500ms）的动力学样本。
          </Text>
        )}
        <Text style={[styles.footnote, { color: colors.foregroundMuted }]}>
          说明：订阅模式下无服务端 logprobs，动力学速率会受云端排队、缓存与提示长度影响，仅作行为观测参考；不落盘任何对话原文。
        </Text>
      </Card>

      <Card theme={theme} compact={layout.compact}>
        <Text style={[styles.sectionTitle, { color: colors.foreground }]}>
          回合核对历史（最近 {detail.recentTurns.length} 轮）
        </Text>
        {detail.recentTurns.length === 0 ? (
          <Text style={[styles.muted, { color: colors.foregroundMuted }]}>暂无已完成回合记录。</Text>
        ) : (
          detail.recentTurns.map((turn, idx) => (
            <View
              key={`${turn.turnId ?? "t"}-${turn.at}-${idx}`}
              style={[styles.turnRow, idx > 0 && { borderTopWidth: 1, borderTopColor: colors.border }]}
            >
              <View style={styles.headerRow}>
                <FingerprintStatusBadge status={turn.status} theme={theme} compact />
                <Text style={[styles.smallLabel, styles.tabular, { color: colors.foregroundMuted }]}>
                  {formatStamp(turn.at)}
                </Text>
              </View>
              <Text style={[styles.turnMeta, { color: colors.foreground }]}>{turn.reason}</Text>
              <Text style={[styles.smallLabel, styles.tabular, { color: colors.foregroundMuted }]}>
                预期 {turn.expectedModel ?? "—"} · 快照 {turn.snapshotModel ?? "—"} · 日志 {turn.logModel ?? "—"}
              </Text>
            </View>
          ))
        )}
      </Card>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  center: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    padding: 24,
    gap: 10,
  },
  headerRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
    flexWrap: "wrap",
  },
  headerLeft: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    flex: 1,
    minWidth: 0,
  },
  title: {
    fontSize: 15,
    fontWeight: "700",
    flexShrink: 1,
  },
  sectionTitle: {
    fontSize: 13,
    fontWeight: "700",
  },
  reason: {
    fontSize: 13,
    lineHeight: 19,
  },
  muted: {
    fontSize: 12,
    lineHeight: 18,
  },
  note: {
    fontSize: 12,
    lineHeight: 16,
  },
  footnote: {
    fontSize: 12,
    lineHeight: 16,
    marginTop: 2,
  },
  trailBox: {
    borderWidth: 0,
    borderRadius: 8,
    padding: 8,
    gap: 4,
  },
  mono: {
    fontSize: 12,
    fontWeight: "600",
  },
  detailRow: {
    flexDirection: "row",
    justifyContent: "space-between",
    alignItems: "flex-start",
    gap: 12,
  },
  detailLabel: {
    fontSize: 12,
    flexShrink: 0,
  },
  detailValue: {
    fontSize: 12,
    fontWeight: "500",
    flex: 1,
    textAlign: "right",
  },
  kpiRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 8,
  },
  kpiBox: {
    flex: 1,
    minWidth: 110,
    borderRadius: 8,
    borderWidth: 0,
    padding: 10,
    gap: 4,
  },
  kpiValue: {
    fontSize: 15,
    fontWeight: "700",
  },
  smallLabel: {
    fontSize: 12,
  },
  smallTag: {
    fontSize: 12,
    fontWeight: "600",
    paddingHorizontal: 6,
    paddingVertical: 2,
    borderRadius: 6,
    borderWidth: 0,
  },
  turnRow: {
    paddingTop: 8,
    gap: 4,
  },
  turnMeta: {
    fontSize: 12,
    lineHeight: 17,
  },
  tabular: {
    fontVariant: ["tabular-nums"],
  },
});
