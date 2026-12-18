import { type PluginSurfaceProps, useRpc } from "@getpaseo/plugin/client";
import { useToast } from "@getpaseo/plugin/client/ui";
import { useState } from "react";
import { Pressable, Text, View } from "react-native";
import {
  FINGERPRINT_HISTORY_LIMIT,
  runFingerprintRpc,
  targetKey,
  type FingerprintTarget,
  type FingerprintTargetSummary,
  type ProbeResult,
} from "../../shared/fingerprint";
import { Badge, Button, Card, SectionHeader, StatusDot } from "../ui/primitives";
import { createUiTokens, font, radius, space, type Tone } from "../ui/tokens";
import { useFingerprintOverview } from "./store";
import {
  buildUptimeSlots,
  computeUptimeRate,
  formatProbeTime,
  formatUptimeRate,
  statusTone,
  summarizeOverview,
} from "./uptime";

type Theme = PluginSurfaceProps["theme"];

const COMPACT_SLOT_COUNT = 24;

export const fingerprintStatusLabels = {
  normal: "正常", warn: "单次偏离", drift: "确认偏离",
  uncalibrated: "未录基准", error: "探测失败", running: "探测中",
};

const LEGEND_ITEMS: ReadonlyArray<{ label: string; tone: Tone | "empty" }> = [
  { label: "正常", tone: "success" },
  { label: "单次偏离", tone: "warning" },
  { label: "确认偏离", tone: "danger" },
  { label: "探测失败", tone: "muted" },
  { label: "未记录", tone: "empty" },
];

export function useRunFingerprint() {
  const call = useRpc(runFingerprintRpc);
  const toast = useToast();
  return async (input: Parameters<typeof call>[0]) => {
    try {
      const { started } = await call(input);
      if (!started) toast.error("没有可执行的目标，请检查目标状态");
    } catch {
      toast.error("无法启动指纹探测");
    }
  };
}

function targetLabel(target: Pick<FingerprintTarget, "backend" | "model" | "effort">) {
  return `${target.model} · ${target.backend} · ${target.effort}`;
}

function errorDescription(error: NonNullable<ProbeResult["error"]>) {
  return error === "insufficient" ? "有效整数不足 150 个" : "后端请求失败或超时";
}

function uptimeBadgeTone(rate: number | null, fallback: Tone): Tone {
  if (rate === null) return "muted";
  if (fallback === "danger" || rate < 80) return "danger";
  if (fallback === "warning" || rate < 99) return "warning";
  return "success";
}

function ProbeDetailStrip({
  theme,
  result,
  threshold,
  pinned,
}: {
  theme: Theme;
  result: ProbeResult;
  threshold: number | null;
  pinned: boolean;
}) {
  const t = createUiTokens(theme);
  const tone = statusTone(result.status);
  const metricParts = [
    result.distance === null ? null : `距离 ${result.distance.toFixed(4)}`,
    threshold === null ? null : `阈值 ${threshold.toFixed(4)}`,
  ].filter(Boolean);
  return (
    <View
      style={{
        backgroundColor: t.surface0,
        borderColor: t.border,
        borderWidth: t.stroke.thin,
        borderRadius: radius.medium,
        paddingHorizontal: space.sm,
        paddingVertical: space.xs + 2,
        gap: 2,
      }}
    >
      <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: space.xs }}>
        <StatusDot theme={theme} tone={tone} size={7} />
        <Text style={{ color: t.foreground, fontSize: font.small, fontWeight: "600" }}>
          {fingerprintStatusLabels[result.status]}
        </Text>
        <Text style={{ color: t.muted, fontSize: font.small }}>
          {new Date(result.at).toLocaleString()}
        </Text>
        {metricParts.length > 0 && (
          <Text style={{ color: t.muted, fontSize: font.small }}>
            {"· "}{metricParts.join(" · ")}
          </Text>
        )}
        {pinned && (
          <Text style={{ color: t.muted, fontSize: font.small }}>· 已固定</Text>
        )}
      </View>
      {result.error && (
        <Text style={{ color: t.tones.danger, fontSize: font.small }}>
          {errorDescription(result.error)}
        </Text>
      )}
      {result.closestTarget && (
        <Text selectable style={{ color: t.muted, fontSize: font.small }}>
          最接近基准 {targetLabel(result.closestTarget.target)} · 距离 {result.closestTarget.distance.toFixed(4)}
        </Text>
      )}
    </View>
  );
}

export function FingerprintTargetCard({
  theme,
  item,
  allowRecord = false,
  slots: slotCount = COMPACT_SLOT_COUNT,
}: {
  theme: Theme;
  item: FingerprintTargetSummary;
  allowRecord?: boolean;
  slots?: number;
}) {
  const t = createUiTokens(theme);
  const run = useRunFingerprint();
  const [hoveredId, setHoveredId] = useState<string | null>(null);
  const [pinnedId, setPinnedId] = useState<string | null>(null);
  const key = targetKey(item.target);
  const latest = item.history[0] ?? null;
  const inactive = !item.target.enabled || item.status === "running";
  const tone = item.target.enabled ? statusTone(item.status) : "muted";
  const slots = buildUptimeSlots(item.history, slotCount);
  const seen = new Map<number, number>();
  const keyedSlots = slots.map((slot, index) => {
    if (!slot) return { id: `empty-${index}`, slot: null as ProbeResult | null };
    const seq = seen.get(slot.at) ?? 0;
    seen.set(slot.at, seq + 1);
    return { id: `${slot.at}:${seq}`, slot };
  });
  const activeId = hoveredId ?? pinnedId;
  const activeSlot = activeId ? keyedSlots.find((entry) => entry.id === activeId)?.slot ?? null : null;
  const oldestRecorded = keyedSlots.find((entry) => entry.slot !== null)?.slot ?? null;
  const rate = computeUptimeRate(item.history, slotCount);
  const summaryParts = [
    `基准 ${item.baselineCount} 轮`,
    item.threshold === null ? null : `阈值 ${item.threshold.toFixed(4)}`,
    latest?.distance === null || latest?.distance === undefined ? null : `距离 ${latest.distance.toFixed(4)}`,
  ].filter(Boolean);
  const showLatestAlert = !activeSlot && Boolean(
    latest?.error || (latest?.closestTarget && (item.status === "drift" || item.status === "warn")),
  );

  return (
    <Card theme={theme} tone={tone} compact style={{ gap: space.sm }}>
      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: space.sm }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, flexShrink: 1, minWidth: 0 }}>
          <StatusDot theme={theme} tone={tone} size={9} />
          <View style={{ flexShrink: 1, minWidth: 0 }}>
            <Text selectable numberOfLines={1} style={{ color: t.foreground, fontSize: font.body, fontWeight: "600" }}>
              {item.target.model}
            </Text>
            <Text numberOfLines={1} style={{ color: t.muted, fontSize: font.small }}>
              {item.target.backend} · {item.target.effort}{item.target.enabled ? "" : " · 已停用"}
            </Text>
          </View>
        </View>
        <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs }}>
          {rate !== null && (
            <Badge theme={theme} label={formatUptimeRate(rate)} tone={uptimeBadgeTone(rate, tone)} />
          )}
          <Badge theme={theme} label={fingerprintStatusLabels[item.status]} tone={tone} />
        </View>
      </View>

      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          gap: slotCount > 30 ? 2 : 3,
          height: 28,
        }}
      >
        {keyedSlots.map(({ id, slot }) => {
          if (!slot) {
            return (
              <View
                key={id}
                style={{
                  flex: 1,
                  minWidth: 2,
                  height: 22,
                  borderRadius: 3,
                  backgroundColor: t.surface2,
                  opacity: 0.9,
                }}
              />
            );
          }
          const isSelected = activeId === id;
          const barColor = t.statusTones[statusTone(slot.status)];
          return (
            <Pressable
              key={id}
              accessibilityRole="button"
              accessibilityLabel={`${formatProbeTime(slot.at)} ${fingerprintStatusLabels[slot.status]}`}
              accessibilityState={{ selected: pinnedId === id }}
              onHoverIn={() => setHoveredId(id)}
              onHoverOut={() => setHoveredId((current) => (current === id ? null : current))}
              onPress={() => setPinnedId((current) => (current === id ? null : id))}
              style={{
                flex: 1,
                minWidth: 2,
                height: isSelected ? 26 : 22,
                borderRadius: 3,
                backgroundColor: barColor,
                opacity: activeSlot && !isSelected ? 0.45 : slot.status === "error" ? 0.72 : 1,
                borderWidth: isSelected ? t.stroke.thin : t.stroke.none,
                borderColor: t.foreground,
              }}
            />
          );
        })}
      </View>

      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: space.xs }}>
        <Text style={{ color: t.muted, fontSize: font.small }}>
          {oldestRecorded && oldestRecorded !== latest ? formatProbeTime(oldestRecorded.at) : `最近 ${slotCount} 次`}
        </Text>
        <Text style={{ color: t.muted, fontSize: font.small }}>
          {summaryParts.join(" · ")}
        </Text>
        <Text style={{ color: t.muted, fontSize: font.small }}>
          {latest ? formatProbeTime(latest.at) : "暂无记录"}
        </Text>
      </View>

      {activeSlot && (
        <ProbeDetailStrip
          theme={theme}
          result={activeSlot}
          threshold={item.threshold}
          pinned={pinnedId !== null && activeId === pinnedId && hoveredId === null}
        />
      )}

      {showLatestAlert && latest && (
        <View style={{ gap: 2 }}>
          {latest.error && (
            <Text style={{ color: t.tones.danger, fontSize: font.small }}>
              最近一次失败：{errorDescription(latest.error)}
            </Text>
          )}
          {latest.closestTarget && (item.status === "drift" || item.status === "warn") && (
            <Text selectable style={{ color: t.muted, fontSize: font.small }}>
              最接近基准 {targetLabel(latest.closestTarget.target)} · 距离 {latest.closestTarget.distance.toFixed(4)}
            </Text>
          )}
        </View>
      )}

      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "flex-end", flexWrap: "wrap", gap: space.xs }}>
        {allowRecord && (
          <Button
            theme={theme}
            label="录制基准"
            variant="ghost"
            size="sm"
            disabled={inactive}
            onPress={() => void run({ action: "record", key })}
          />
        )}
        <Button
          theme={theme}
          label="立即探测"
          variant="secondary"
          size="sm"
          disabled={inactive || !item.baselineCount}
          onPress={() => void run({ action: "probe", key })}
        />
      </View>
    </Card>
  );
}

function HeartbeatLegend({ theme }: { theme: Theme }) {
  const t = createUiTokens(theme);
  return (
    <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: space.md }}>
      {LEGEND_ITEMS.map(({ label, tone }) => (
        <View key={label} style={{ flexDirection: "row", alignItems: "center", gap: space.xs }}>
          <View
            style={{
              width: 6,
              height: 12,
              borderRadius: 2,
              backgroundColor: tone === "empty" ? t.surface2 : t.statusTones[tone],
              opacity: tone === "empty" ? 0.9 : tone === "muted" ? 0.72 : 1,
            }}
          />
          <Text style={{ color: t.muted, fontSize: font.small }}>{label}</Text>
        </View>
      ))}
    </View>
  );
}

export function FingerprintOverviewTab({ theme }: { theme: Theme }) {
  const t = createUiTokens(theme);
  const overview = useFingerprintOverview();
  const run = useRunFingerprint();
  const summary = overview ? summarizeOverview(overview.items) : null;
  const canRunAll = Boolean(
    overview?.items.some((item) => item.target.enabled && item.baselineCount && item.status !== "running"),
  );

  return (
    <View style={{ gap: space.md }}>
      <SectionHeader theme={theme} title="主动指纹探测监控面板" />

      {!overview && (
        <Text style={{ color: t.muted, fontSize: font.body }}>正在连接指纹监控…</Text>
      )}

      {overview && summary && (
        <Card theme={theme} tone={summary.tone} compact style={{ gap: space.sm }}>
          <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: space.sm }}>
            <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, flexShrink: 1 }}>
              <StatusDot theme={theme} tone={summary.tone} size={11} />
              <View style={{ flexShrink: 1 }}>
                <Text style={{ color: t.foreground, fontSize: font.title, fontWeight: "700" }}>
                  {summary.title}
                </Text>
                <Text style={{ color: t.muted, fontSize: font.small }}>
                  {summary.detail}
                </Text>
              </View>
            </View>
            <Button
              theme={theme}
              label="全部探测"
              variant="primary"
              size="sm"
              disabled={!canRunAll}
              onPress={() => void run({ action: "all" })}
            />
          </View>
          <HeartbeatLegend theme={theme} />
        </Card>
      )}

      {overview?.items.length === 0 && (
        <Text style={{ color: t.muted, fontSize: font.body }}>
          在插件设置的「会话指纹」中添加监控目标，然后录制基准。
        </Text>
      )}

      {overview?.items.map((item) => (
        <FingerprintTargetCard
          theme={theme}
          key={targetKey(item.target)}
          item={item}
          allowRecord
          slots={FINGERPRINT_HISTORY_LIMIT}
        />
      ))}
    </View>
  );
}
