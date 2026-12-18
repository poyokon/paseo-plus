import { type PluginSurfaceProps, useRpc } from "@getpaseo/plugin/client";
import { useToast } from "@getpaseo/plugin/client/ui";
import { useState } from "react";
import { Pressable, Text, View, type StyleProp, type ViewStyle } from "react-native";
import {
  FINGERPRINT_HISTORY_LIMIT,
  runFingerprintRpc,
  targetKey,
  type FingerprintTargetSummary,
  type ProbeResult,
} from "../../shared/fingerprint";
import { Button, Card, StatusDot } from "../ui/primitives";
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
const BAR_TRACK_HEIGHT = 22;
const BAR_HEIGHT = 18;
const INFO_ROW_HEIGHT = 18;
const ACTION_HEIGHT = 24;
const TOOLTIP_MAX_WIDTH = 280;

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

function errorDescription(error: NonNullable<ProbeResult["error"]>) {
  return error === "insufficient" ? "有效整数不足 150 个" : "后端请求失败或超时";
}

function uptimeBadgeTone(rate: number | null, fallback: Tone): Tone {
  if (rate === null) return "muted";
  if (fallback === "danger" || rate < 80) return "danger";
  if (fallback === "warning" || rate < 99) return "warning";
  return "success";
}

function formatDetailTime(at: number): string {
  return new Date(at).toLocaleString(undefined, {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hour12: false,
  });
}

function CompactPill({ theme, label, tone }: { theme: Theme; label: string; tone: Tone }) {
  const t = createUiTokens(theme);
  const color = t.tones[tone];
  return (
    <View
      style={{
        height: ACTION_HEIGHT,
        justifyContent: "center",
        paddingHorizontal: 7,
        borderRadius: radius.small,
        backgroundColor: tone === "muted" ? t.surface2 : t.tint(color),
      }}
    >
      <Text numberOfLines={1} style={{ color, fontSize: 11, fontWeight: "600" }}>
        {label}
      </Text>
    </View>
  );
}

function InlineAction({
  theme,
  label,
  accessibilityLabel,
  variant,
  disabled,
  onPress,
}: {
  theme: Theme;
  label: string;
  accessibilityLabel: string;
  variant: "secondary" | "ghost";
  disabled: boolean;
  onPress(): void;
}) {
  const t = createUiTokens(theme);
  const isGhost = variant === "ghost";
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel}
      accessibilityState={{ disabled }}
      disabled={disabled}
      onPress={onPress}
      style={({ pressed }) => ({
        height: ACTION_HEIGHT,
        justifyContent: "center",
        paddingHorizontal: 8,
        borderRadius: radius.small,
        backgroundColor: isGhost ? "transparent" : t.surface2,
        opacity: disabled ? 0.45 : pressed ? 0.7 : 1,
      })}
    >
      <Text numberOfLines={1} style={{ color: isGhost ? t.muted : t.foreground, fontSize: font.small, fontWeight: "500" }}>
        {label}
      </Text>
    </Pressable>
  );
}

function HeartbeatTooltip({
  theme,
  result,
  threshold,
  targetId,
  slotIndex,
  slotCount,
  trackWidth,
  placement,
}: {
  theme: Theme;
  result: ProbeResult;
  threshold: number | null;
  targetId: string;
  slotIndex: number;
  slotCount: number;
  trackWidth: number;
  placement: "top" | "bottom";
}) {
  const t = createUiTokens(theme);
  const tipWidth = trackWidth > 0 ? Math.min(TOOLTIP_MAX_WIDTH, trackWidth) : TOOLTIP_MAX_WIDTH;
  const horizontalStyle: ViewStyle = trackWidth > 0 && slotCount > 0
    ? {
      width: tipWidth,
      left: Math.max(
        0,
        Math.min(
          ((slotIndex + 0.5) / slotCount) * trackWidth - tipWidth / 2,
          Math.max(0, trackWidth - tipWidth),
        ),
      ),
    }
    : slotIndex <= Math.floor(slotCount * 0.25)
      ? { width: tipWidth, left: 0 }
      : { width: tipWidth, right: 0 };
  const verticalStyle: ViewStyle = placement === "top"
    ? { bottom: BAR_TRACK_HEIGHT + 4 }
    : { top: BAR_TRACK_HEIGHT + 4 };
  const metrics = [
    result.distance === null ? null : `距离 ${result.distance.toFixed(4)}`,
    threshold === null ? null : `阈值 ${threshold.toFixed(4)}`,
  ].filter(Boolean);
  const closestDiffers = Boolean(result.closestTarget && targetKey(result.closestTarget.target) !== targetId);
  const showClosest = Boolean(
    result.closestTarget && (closestDiffers || result.status === "warn" || result.status === "drift"),
  );
  return (
    <View
      pointerEvents="none"
      style={[
        {
          position: "absolute",
          zIndex: 50,
          maxWidth: "100%",
          backgroundColor: t.surface0,
          borderColor: t.border,
          borderWidth: t.stroke.thin,
          borderRadius: radius.medium,
          paddingHorizontal: 8,
          paddingVertical: 5,
          gap: 2,
          shadowColor: "#000000",
          shadowOpacity: t.dark ? 0.45 : 0.16,
          shadowRadius: 10,
          shadowOffset: { width: 0, height: 4 },
          elevation: 6,
        },
        horizontalStyle,
        verticalStyle,
      ]}
    >
      <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
        <StatusDot theme={theme} tone={statusTone(result.status)} size={6} />
        <Text numberOfLines={1} style={{ color: t.foreground, fontSize: font.small, lineHeight: 16, fontWeight: "600" }}>
          {fingerprintStatusLabels[result.status]}
        </Text>
        <Text numberOfLines={1} style={{ color: t.muted, fontSize: font.small, lineHeight: 16 }}>
          {formatDetailTime(result.at)}
        </Text>
      </View>
      {metrics.length > 0 && (
        <Text numberOfLines={1} style={{ color: t.muted, fontSize: font.small, lineHeight: 16 }}>
          {metrics.join(" · ")}
        </Text>
      )}
      {result.error && (
        <Text numberOfLines={1} style={{ color: t.tones.danger, fontSize: font.small, lineHeight: 16 }}>
          {errorDescription(result.error)}
        </Text>
      )}
      {showClosest && result.closestTarget && (
        <Text numberOfLines={1} style={{ color: t.muted, fontSize: font.small, lineHeight: 16 }}>
          最接近 {result.closestTarget.target.model} ({result.closestTarget.distance.toFixed(4)})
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
  style,
}: {
  theme: Theme;
  item: FingerprintTargetSummary;
  allowRecord?: boolean;
  slots?: number;
  style?: StyleProp<ViewStyle>;
}) {
  const t = createUiTokens(theme);
  const run = useRunFingerprint();
  const [hoveredId, setHoveredId] = useState<string | null>(null);
  const [trackWidth, setTrackWidth] = useState(0);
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
  const activeIndex = hoveredId ? keyedSlots.findIndex((entry) => entry.id === hoveredId) : -1;
  const activeSlot = activeIndex >= 0 ? keyedSlots[activeIndex]?.slot ?? null : null;
  const oldestRecorded = keyedSlots.find((entry) => entry.slot !== null)?.slot ?? null;
  const rate = computeUptimeRate(item.history, slotCount);
  const isTightCard = trackWidth > 0 && trackWidth < 520;
  const slotInset = slotCount > 30 && isTightCard ? 1 : 1.5;

  const latestClosestDiffers = Boolean(
    latest?.closestTarget && targetKey(latest.closestTarget.target) !== key,
  );
  const latestDistance = latest?.distance;
  const metricParts = [
    latestDistance !== null && latestDistance !== undefined ? `距离 ${latestDistance.toFixed(4)}` : null,
    item.threshold === null ? null : `阈值 ${item.threshold.toFixed(4)}`,
  ].filter(Boolean);
  const fallbackSummary = [
    `基准 ${item.baselineCount} 轮`,
    item.threshold === null ? null : `阈值 ${item.threshold.toFixed(4)}`,
  ].filter(Boolean).join(" · ");
  const centerText = latest?.error
    ? `失败：${errorDescription(latest.error)}`
    : latest?.closestTarget && (item.status === "drift" || item.status === "warn") && latestClosestDiffers
      ? `最接近 ${latest.closestTarget.target.model} (${latest.closestTarget.distance.toFixed(4)})`
      : metricParts.length > 0
        ? isTightCard
          ? metricParts.join(" · ")
          : `${metricParts.join(" · ")} · 基准 ${item.baselineCount} 轮`
        : fallbackSummary;
  const centerColor = latest?.error ? t.tones.danger : t.muted;

  return (
    <Card
      theme={theme}
      tone={tone}
      compact
      style={[
        {
          paddingHorizontal: space.md,
          paddingVertical: 10,
          gap: space.sm,
          position: "relative",
          zIndex: activeSlot ? 30 : 0,
          overflow: "visible",
        },
        style,
      ]}
    >
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          flexWrap: "wrap",
          gap: space.sm,
        }}
      >
        <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, flex: 1, minWidth: 140 }}>
          <StatusDot theme={theme} tone={tone} size={8} />
          <View style={{ flex: 1, minWidth: 0 }}>
            <Text selectable numberOfLines={1} style={{ color: t.foreground, fontSize: font.body, lineHeight: 18, fontWeight: "600" }}>
              {item.target.model}
            </Text>
            <Text numberOfLines={1} style={{ color: t.muted, fontSize: font.small, lineHeight: 16 }}>
              {item.target.backend} · {item.target.effort}{item.target.enabled ? "" : " · 已停用"}
            </Text>
          </View>
        </View>
        <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs, flexShrink: 0 }}>
          {rate !== null && (
            <CompactPill theme={theme} label={formatUptimeRate(rate)} tone={uptimeBadgeTone(rate, tone)} />
          )}
          <CompactPill theme={theme} label={fingerprintStatusLabels[item.status]} tone={tone} />
          {allowRecord && (
            <InlineAction
              theme={theme}
              label="录制"
              accessibilityLabel="录制基准"
              variant="ghost"
              disabled={inactive}
              onPress={() => void run({ action: "record", key })}
            />
          )}
          <InlineAction
            theme={theme}
            label="探测"
            accessibilityLabel="立即探测"
            variant="secondary"
            disabled={inactive || !item.baselineCount}
            onPress={() => void run({ action: "probe", key })}
          />
        </View>
      </View>

      <View
        onLayout={({ nativeEvent }) => setTrackWidth(Math.round(nativeEvent.layout.width))}
        style={{ position: "relative", overflow: "visible" }}
      >
        {activeSlot && (
          <HeartbeatTooltip
            theme={theme}
            result={activeSlot}
            threshold={item.threshold}
            targetId={key}
            slotIndex={activeIndex}
            slotCount={slotCount}
            trackWidth={trackWidth}
            placement={allowRecord ? "top" : "bottom"}
          />
        )}
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            height: BAR_TRACK_HEIGHT,
            marginHorizontal: -slotInset,
          }}
        >
          {keyedSlots.map(({ id, slot }) => {
            if (!slot) {
              return (
                <View
                  key={id}
                  style={{
                    flex: 1,
                    height: BAR_TRACK_HEIGHT,
                    paddingHorizontal: slotInset,
                    justifyContent: "center",
                  }}
                >
                  <View
                    style={{
                      width: "100%",
                      height: BAR_HEIGHT,
                      borderRadius: 3,
                      backgroundColor: t.surface2,
                      opacity: 0.9,
                    }}
                  />
                </View>
              );
            }
            const isSelected = hoveredId === id;
            const barColor = t.statusTones[statusTone(slot.status)];
            return (
              <Pressable
                key={id}
                accessibilityLabel={`${formatProbeTime(slot.at)} ${fingerprintStatusLabels[slot.status]}`}
                onHoverIn={() => setHoveredId(id)}
                onHoverOut={() => setHoveredId((current) => (current === id ? null : current))}
                style={{
                  flex: 1,
                  height: BAR_TRACK_HEIGHT,
                  paddingHorizontal: slotInset,
                  justifyContent: "center",
                }}
              >
                <View
                  style={{
                    width: "100%",
                    height: BAR_HEIGHT,
                    borderRadius: 3,
                    backgroundColor: barColor,
                    opacity: activeSlot && !isSelected ? 0.45 : slot.status === "error" ? 0.72 : 1,
                    borderWidth: isSelected ? t.stroke.thin : t.stroke.none,
                    borderColor: t.foreground,
                    transform: isSelected ? [{ scaleY: 1.15 }] : undefined,
                  }}
                />
              </Pressable>
            );
          })}
        </View>
      </View>

      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 6,
          height: INFO_ROW_HEIGHT,
          overflow: "hidden",
        }}
      >
        <Text numberOfLines={1} style={{ color: t.muted, fontSize: 11, flexShrink: 0 }}>
          {oldestRecorded && oldestRecorded !== latest ? formatProbeTime(oldestRecorded.at) : `最近 ${slotCount} 次`}
        </Text>
        <Text numberOfLines={1} style={{ color: centerColor, fontSize: 11, flex: 1, minWidth: 0, textAlign: "center" }}>
          {centerText}
        </Text>
        <Text numberOfLines={1} style={{ color: t.muted, fontSize: 11, flexShrink: 0 }}>
          {latest ? formatProbeTime(latest.at) : "暂无记录"}
        </Text>
      </View>
    </Card>
  );
}

function HeartbeatLegend({ theme }: { theme: Theme }) {
  const t = createUiTokens(theme);
  return (
    <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: space.sm }}>
      {LEGEND_ITEMS.map(({ label, tone }) => (
        <View key={label} style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
          <View
            style={{
              width: 5,
              height: 11,
              borderRadius: 2,
              backgroundColor: tone === "empty" ? t.surface2 : t.statusTones[tone],
              opacity: tone === "empty" ? 0.9 : tone === "muted" ? 0.72 : 1,
            }}
          />
          <Text style={{ color: t.muted, fontSize: 11 }}>{label}</Text>
        </View>
      ))}
    </View>
  );
}

export function FingerprintOverviewTab({ theme, twoColumns = false }: { theme: Theme; twoColumns?: boolean }) {
  const t = createUiTokens(theme);
  const overview = useFingerprintOverview();
  const run = useRunFingerprint();
  const summary = overview ? summarizeOverview(overview.items) : null;
  const canRunAll = Boolean(
    overview?.items.some((item) => item.target.enabled && item.baselineCount && item.status !== "running"),
  );
  const cardLayoutStyle: ViewStyle = twoColumns
    ? { flexBasis: "48%", flexGrow: 1, minWidth: 0 }
    : { flexBasis: "100%", minWidth: 0 };
  const needsSpacer = twoColumns && Boolean(overview && overview.items.length % 2 === 1);

  return (
    <View style={{ gap: space.md, overflow: "visible" }}>
      {!overview && (
        <Text style={{ color: t.muted, fontSize: font.body }}>正在连接指纹监控…</Text>
      )}

      {overview && summary && (
        <Card
          theme={theme}
          tone={summary.tone}
          compact
          style={{ paddingHorizontal: space.md, paddingVertical: space.sm, gap: space.xs }}
        >
          <View
            style={{
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "space-between",
              flexWrap: "wrap",
              gap: space.sm,
            }}
          >
            <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: space.sm, flexShrink: 1 }}>
              <StatusDot theme={theme} tone={summary.tone} size={9} />
              <Text style={{ color: t.foreground, fontSize: font.body, fontWeight: "700" }}>
                {summary.title}
              </Text>
              <Text style={{ color: t.muted, fontSize: font.small }}>
                {summary.detail}
              </Text>
              <HeartbeatLegend theme={theme} />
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
        </Card>
      )}

      {overview?.items.length === 0 && (
        <Text style={{ color: t.muted, fontSize: font.body }}>
          在插件设置的「会话指纹」中添加监控目标，然后录制基准。
        </Text>
      )}

      {overview && overview.items.length > 0 && (
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.md, overflow: "visible" }}>
          {overview.items.map((item) => (
            <FingerprintTargetCard
              theme={theme}
              key={targetKey(item.target)}
              item={item}
              allowRecord
              slots={FINGERPRINT_HISTORY_LIMIT}
              style={cardLayoutStyle}
            />
          ))}
          {needsSpacer && <View pointerEvents="none" style={cardLayoutStyle} />}
        </View>
      )}
    </View>
  );
}
