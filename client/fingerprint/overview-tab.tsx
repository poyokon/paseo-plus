import { type PluginSurfaceProps, useRpc } from "@getpaseo/plugin/client";
import { Icon, useToast } from "@getpaseo/plugin/client/ui";
import { useState } from "react";
import { Pressable, Text, View, type ViewStyle } from "react-native";
import {
  type FingerprintOverview,
  runFingerprintRpc,
  targetKey,
  type FingerprintTargetSummary,
  type ProbeResult,
} from "../../shared/fingerprint";
import { Card } from "../observatory/charts";
import { Badge, gradient, hue, isDarkTheme, relativeTime, toneHues, type Hue } from "../observatory/kit";
import { GlassPill, IconDisk } from "../observatory/stats-common";
import { localTime, localTimeZone } from "../observatory/local-time";
import { createUiTokens, font, radius, space } from "../ui/tokens";
import * as fingerprintStore from "./store";
import type { FingerprintHostEntry, FingerprintRunInput, FingerprintRunOutput } from "./store";
import {
  buildUptimeSlots,
  computeUptimeRate,
  formatProbeTime,
  formatUptimeRate,
  statusTone,
  summarizeOverview,
  OVERVIEW_SLOT_COUNT,
  type OverviewSummary,
} from "./uptime";

type Theme = PluginSurfaceProps["theme"];
type FingerprintExecutor = (input: FingerprintRunInput) => Promise<FingerprintRunOutput>;

const ACTION_HEIGHT = 24;
const COMPACT_SLOT_COUNT = 24;
const EMPTY_HOSTS: ReadonlyMap<string, FingerprintHostEntry> = new Map();

export const fingerprintStatusLabels = {
  normal: "正常", warn: "单次偏离", drift: "确认偏离",
  uncalibrated: "未录基准", error: "探测失败", running: "探测中",
};

export interface FingerprintOverviewTabProps {
  theme: Theme;
  twoColumns?: boolean;
  preview?: FingerprintOverview;
  hostId?: string | "all";
  hostLabels?: Readonly<Record<string, string>>;
}

function useFingerprintHostsSafe(): ReadonlyMap<string, FingerprintHostEntry> {
  if (typeof fingerprintStore.useFingerprintHosts === "function") {
    return fingerprintStore.useFingerprintHosts();
  }
  return EMPTY_HOSTS;
}

export function useRunFingerprint(preview = false, executor?: FingerprintExecutor) {
  const call = useRpc(runFingerprintRpc);
  const toast = useToast();
  return async (input: FingerprintRunInput) => {
    if (preview) return;
    try {
      const { started } = await (executor ?? call)(input);
      if (!started) toast.error("没有可执行的目标，请检查目标状态");
    } catch {
      toast.error("无法启动指纹探测");
    }
  };
}

function resolveHostDisplayLabels(
  entries: readonly FingerprintHostEntry[],
  hostLabels?: Readonly<Record<string, string>>,
): Map<string, string> {
  const baseLabels = new Map<string, string>();
  const baseCounts = new Map<string, number>();
  for (const entry of entries) {
    const base = hostLabels?.[entry.hostId]?.trim() || entry.label.trim() || entry.hostId;
    baseLabels.set(entry.hostId, base);
    baseCounts.set(base, (baseCounts.get(base) ?? 0) + 1);
  }
  const provisionalLabels = new Map<string, string>();
  const provisionalCounts = new Map<string, number>();
  for (const entry of entries) {
    const base = baseLabels.get(entry.hostId) ?? entry.hostId;
    const provisional = (baseCounts.get(base) ?? 0) > 1 ? `${base} (${entry.hostId.slice(0, 6)})` : base;
    provisionalLabels.set(entry.hostId, provisional);
    provisionalCounts.set(provisional, (provisionalCounts.get(provisional) ?? 0) + 1);
  }
  const resolved = new Map<string, string>();
  for (const entry of entries) {
    const base = baseLabels.get(entry.hostId) ?? entry.hostId;
    const provisional = provisionalLabels.get(entry.hostId) ?? base;
    resolved.set(
      entry.hostId,
      (provisionalCounts.get(provisional) ?? 0) > 1 ? `${base} (${entry.hostId})` : provisional,
    );
  }
  return resolved;
}

function errorDescription(error: NonNullable<ProbeResult["error"]>) {
  return error === "insufficient" ? "有效整数不足 150 个" : "后端请求失败或超时";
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

function HeartbeatTooltip({ theme, result, threshold, targetId, index, count, width, dismiss }: {
  theme: Theme; result: ProbeResult; threshold: number | null; targetId: string;
  index: number; count: number; width: number; dismiss(): void;
}) {
  const dark = isDarkTheme(theme);
  const ink = dark ? "#F8FAFC" : "#0F172A";
  const tipWidth = Math.min(280, width);
  const left = Math.max(0, Math.min(width - tipWidth, (index + 0.5) * width / count - tipWidth / 2));
  const closest = result.closestTarget;
  const metrics = [
    result.distance === null ? null : `距离 ${result.distance.toFixed(4)}`,
    threshold === null ? null : `阈值 ${threshold.toFixed(4)}`,
  ].filter(Boolean);
  const detail = { color: dark ? "#E2E8F0" : "#334155", fontSize: 11, lineHeight: 15 };
  return <Pressable accessibilityRole="button" accessibilityLabel="关闭探测详情" onPress={dismiss} style={{
    position: "absolute", zIndex: 5, bottom: 26, width: tipWidth || "100%", left, maxWidth: "100%",
    backgroundColor: dark ? "#0F172A" : "#FFFFFF", borderWidth: 1, borderColor: dark ? "#64748B" : "#94A3B8",
    borderRadius: 9, paddingHorizontal: 9, paddingVertical: 5, boxShadow: "0px 3px 10px #00000029",
  }}>
    <View style={{ flexDirection: "row", alignItems: "center", gap: 5 }}>
      <Dot theme={theme} color={statusHue(result.status)} />
      <Text numberOfLines={1} style={{ ...detail, color: ink, fontWeight: "700", flexShrink: 1 }}>
        {fingerprintStatusLabels[result.status]} · {localTime(result.at, "detail")}
      </Text>
    </View>
    {result.error ? <Text numberOfLines={1} style={detail}>{errorDescription(result.error)}</Text>
      : metrics.length > 0 && <Text numberOfLines={1} style={detail}>{metrics.join(" · ")}</Text>}
    {closest && (targetKey(closest.target) !== targetId || result.status === "warn" || result.status === "drift") &&
      <Text numberOfLines={1} style={detail}>最接近 {closest.target.model} ({closest.distance.toFixed(4)})</Text>}
  </Pressable>;
}

function statusHue(status: FingerprintTargetSummary["status"]): Hue {
  const tone = statusTone(status);
  return tone === "muted" ? "gray" : toneHues[tone];
}

function Dot({ theme, color }: { theme: Theme; color: Hue }) {
  return <View style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: hue(theme, color) }} />;
}

export function FingerprintTargetCard({
  theme,
  item,
  allowRecord = false,
  slots = COMPACT_SLOT_COUNT,
  style,
  preview = false,
  hostLabel,
  executor,
}: {
  theme: Theme;
  item: FingerprintTargetSummary;
  allowRecord?: boolean;
  slots?: number;
  style?: ViewStyle;
  preview?: boolean;
  hostLabel?: string;
  executor?: FingerprintExecutor;
}) {
  const run = useRunFingerprint(preview, executor);
  const [hovered, setHovered] = useState<string | null>(null);
  const [pinned, setPinned] = useState<string | null>(null);
  const [width, setWidth] = useState(0);
  const key = targetKey(item.target);
  const latest = item.history[0];
  const inactive = preview || !item.target.enabled || item.status === "running";
  const color = item.target.enabled ? statusHue(item.status) : "gray";
  const zone = localTimeZone();
  const seen = new Map<number, number>();
  const bars = buildUptimeSlots(item.history, slots).map((slot, index) => {
    if (!slot) return { id: "empty-" + index, slot };
    const seq = seen.get(slot.at) ?? 0;
    seen.set(slot.at, seq + 1);
    return { id: `${slot.at}:${seq}`, slot };
  });
  const index = bars.findIndex(bar => bar.id === (hovered ?? pinned));
  const active = bars[index]?.slot;
  const oldest = bars.find(bar => bar.slot)?.slot;
  const rate = computeUptimeRate(item.history, slots);
  const tight = !allowRecord || width < 430;
  const meta = { color: theme.colors.foregroundMuted, fontSize: 11, lineHeight: 16 };
  const metrics = [
    latest?.distance == null ? null : `距离 ${latest.distance.toFixed(4)}`,
    item.threshold === null ? null : `阈值 ${item.threshold.toFixed(4)}`,
    `基准 ${item.baselineCount} 轮`,
  ].filter(Boolean).join(" · ");
  const barStyle: ViewStyle = { flex: 1, height: 22, paddingHorizontal: width < 420 ? 1 : 1.5, justifyContent: "center" };

  return <Card theme={theme} color={color} padded={false} style={style}>
    <View style={{ paddingHorizontal: 12, paddingVertical: 10, gap: 7, minWidth: 0 }}>
      <View pointerEvents={active && pinned ? "none" : "auto"} style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 6, minHeight: 46 }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 7, flexGrow: 1, flexBasis: item.target.backend === "openai-compatible" ? 175 : 137, minWidth: 0 }}>
          <Dot theme={theme} color={color} />
          <View style={{ flex: 1, minWidth: 0 }}>
            <Text selectable numberOfLines={1} style={{ color: theme.colors.foreground, fontSize: 14, lineHeight: 19, fontWeight: "700" }}>
              {item.target.model}
            </Text>
            <Text numberOfLines={1} style={meta}>{item.target.backend} · {item.target.effort}</Text>
          </View>
        </View>
        <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 4, maxWidth: "100%" }}>
          {hostLabel ? <Badge theme={theme} label={hostLabel} tone="indigo" /> : null}
          {rate !== null && <Badge theme={theme} label={formatUptimeRate(rate)} tone={rate < 80 ? "red" : rate < 99 ? "amber" : "green"} />}
          <Badge theme={theme} label={item.target.enabled ? fingerprintStatusLabels[item.status] : "已停用"} tone={color} />
          {allowRecord && <InlineAction theme={theme} label="录制" accessibilityLabel="录制基准" variant="ghost"
            disabled={inactive} onPress={() => void run({ action: "record", key })} />}
          <InlineAction theme={theme} label="探测" accessibilityLabel="立即探测" variant="secondary"
            disabled={inactive || !item.baselineCount} onPress={() => void run({ action: "probe", key })} />
        </View>
      </View>
      <View onLayout={({ nativeEvent }) => setWidth(Math.floor(nativeEvent.layout.width))} style={{ position: "relative" }}>
        {active && <HeartbeatTooltip theme={theme} result={active} threshold={item.threshold} targetId={key}
          index={index} count={bars.length} width={width} dismiss={() => { setHovered(null); setPinned(null); }} />}
        <View style={{ flexDirection: "row", height: 22 }}>
          {bars.map(({ slot, id }) => {
            const selected = id === bars[index]?.id;
            const bar = <View style={{ height: selected ? 22 : 18, borderRadius: 3,
              backgroundColor: slot ? hue(theme, statusHue(slot.status)) : theme.colors.surface2,
              opacity: active && !selected ? 0.45 : 1 }} />;
            return slot ? <Pressable key={id} style={barStyle} accessibilityRole="button"
              accessibilityLabel={`${localTime(slot.at, "detail", zone)} ${fingerprintStatusLabels[slot.status]}`}
              onHoverIn={() => setHovered(id)}
              onHoverOut={() => setHovered(current => current === id ? null : current)}
              onPress={() => { setHovered(null); setPinned(current => current === id ? null : id); }}>
              {bar}
            </Pressable> : <View key={id} style={barStyle}>{bar}</View>;
          })}
        </View>
      </View>
      <View style={{ flexDirection: "row", justifyContent: "space-between", alignItems: "center", gap: 5 }}>
        <Text style={meta}>{oldest ? formatProbeTime(oldest.at) : `最近 ${slots} 次`}</Text>
        {!tight && <Text numberOfLines={1} style={{ ...meta, flexShrink: 1 }}>{metrics}</Text>}
        <Text style={meta}>{latest ? formatProbeTime(latest.at) : "暂无记录"}</Text>
      </View>
      {tight && <Text style={{ ...meta, textAlign: "center" }}>{metrics}</Text>}
    </View>
  </Card>;
}

function SummaryTiles({ theme, data, wide }: { theme: Theme; data: OverviewSummary; wide: boolean }) {
  const { activeCount, calibratedCount, totalCount, normalCount, driftCount, warnCount, errorCount, uncalibratedCount, uptimeRate } = data;
  const deviation = driftCount + warnCount;
  const tiles: { title: string; icon: string; value: number; detail: string; colors: [Hue, Hue]; progress?: number }[] = [
    { title: "监控目标", icon: "Target", value: activeCount, colors: ["indigo", "violet"],
      detail: `共 ${totalCount} 个 · 已校准 ${calibratedCount} 个` },
    { title: "正常", icon: "CircleCheck", value: normalCount, colors: ["green", "lime"],
      detail: `近期正常率 ${formatUptimeRate(uptimeRate)}`, progress: uptimeRate ?? 0 },
    { title: "偏离预警", icon: "TriangleAlert", value: deviation, colors: deviation ? ["red", "pink"] : ["amber", "orange"],
      detail: `确认偏离 ${driftCount} · 单次偏离 ${warnCount}` },
    { title: "探测异常 / 待校准", icon: "Activity", value: errorCount + uncalibratedCount,
      colors: errorCount ? ["red", "orange"] : ["gray", "blue"], detail: `失败 ${errorCount} · 未录基准 ${uncalibratedCount}` },
  ];
  return <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 10 }}>
    {tiles.map(({ title, icon, value, colors, detail, progress }) =>
      <View key={title} style={[{ flexBasis: wide ? "23%" : "45%", flexGrow: 1, minWidth: 0, borderRadius: 16,
        padding: wide ? 15 : 10, gap: 7, borderWidth: 1, borderColor: hue(theme, colors[0], "line") },
        gradient(theme, colors, { alpha: isDarkTheme(theme) ? 0.19 : 0.11 })]}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
          <IconDisk theme={theme} icon={icon} colors={colors} size={wide ? 28 : 23} />
          <Text style={{ flexShrink: 1, color: theme.colors.foreground, fontSize: wide ? 14 : 12, fontWeight: "700" }}>{title}</Text>
        </View>
        <Text style={{ color: hue(theme, colors[0], "text"), fontSize: 30, fontWeight: "800", fontVariant: ["tabular-nums"] }}>{value}</Text>
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: wide ? 12 : 11 }}>{detail}</Text>
        {progress !== undefined && <View accessibilityRole="progressbar" accessibilityLabel="近期正常率"
          style={{ height: 6, borderRadius: 3, backgroundColor: hue(theme, "green", "soft") }}>
          <View style={[{ height: 6, borderRadius: 3, width: `${progress}%` }, gradient(theme, colors, { angle: 90 })]} />
        </View>}
      </View>)}
  </View>;
}

type RenderCardEntry = {
  key: string;
  item: FingerprintTargetSummary;
  hostLabel?: string;
  executor?: FingerprintExecutor;
};

export function FingerprintOverviewTab({
  theme,
  twoColumns = false,
  preview,
  hostId,
  hostLabels,
}: FingerprintOverviewTabProps) {
  const isAllHosts = !preview && hostId === "all";
  const hostsMap = useFingerprintHostsSafe();
  const specificHostId = !preview && hostId && hostId !== "all" ? hostId : undefined;
  const specificHostEntry = specificHostId ? hostsMap.get(specificHostId) : undefined;
  const live = fingerprintStore.useFingerprintOverview(specificHostId);
  const runSingle = useRunFingerprint(!!preview, specificHostEntry?.run);
  const toast = useToast();
  const muted = { color: theme.colors.foregroundMuted, fontSize: 12 };

  let cards: RenderCardEntry[] = [];
  let connectingCount = 0;
  let readyHosts: FingerprintHostEntry[] = [];

  if (preview) {
    cards = preview.items.map((item) => ({
      key: targetKey(item.target),
      item,
    }));
  } else if (isAllHosts) {
    const allEntries = Array.from(hostsMap.values());
    readyHosts = allEntries.filter((entry) => entry.overview !== null);
    connectingCount = allEntries.length - readyHosts.length;
    if (readyHosts.length === 0) {
      return <Text style={muted}>正在连接指纹监控…</Text>;
    }
    const labels = resolveHostDisplayLabels(allEntries, hostLabels);
    cards = readyHosts.flatMap((entry) => {
      const hostLabel = labels.get(entry.hostId) ?? entry.label;
      return (entry.overview?.items ?? []).map((item) => ({
        key: `${entry.hostId}:${targetKey(item.target)}`,
        item,
        hostLabel,
        executor: entry.run,
      }));
    });
  } else {
    if (!live) {
      if (specificHostId && hostsMap.size > 0 && !specificHostEntry) {
        return <Text style={muted}>该主机当前未连接指纹监控…</Text>;
      }
      return <Text style={muted}>正在连接指纹监控…</Text>;
    }
    cards = live.items.map((item) => ({
      key: `${specificHostId ?? "local"}:${targetKey(item.target)}`,
      item,
      executor: specificHostEntry?.run,
    }));
  }

  const items = cards.map((entry) => entry.item);
  const summary = summarizeOverview(items);
  const canRunAll = !preview && items.some(item => item.target.enabled && item.baselineCount && item.status !== "running");

  const runAll = async () => {
    if (preview) return;
    if (!isAllHosts) {
      await runSingle({ action: "all" });
      return;
    }
    const runnableHosts = readyHosts.filter((entry) =>
      entry.overview?.items.some((item) => item.target.enabled && item.baselineCount && item.status !== "running"),
    );
    if (runnableHosts.length === 0) return;
    const results = await Promise.allSettled(runnableHosts.map((entry) => entry.run({ action: "all" })));
    let started = 0;
    let failed = 0;
    for (const result of results) {
      if (result.status === "fulfilled") started += result.value.started;
      else failed += 1;
    }
    if (failed === runnableHosts.length) toast.error("无法启动指纹探测");
    else if (failed > 0) toast.error("部分主机无法启动指纹探测");
    else if (!started) toast.error("没有可执行的目标，请检查目标状态");
  };

  const layout: ViewStyle = { flexBasis: twoColumns ? "48%" : "100%", flexGrow: 1, minWidth: 0 };
  const row: ViewStyle = { flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 8 };
  const zone = localTimeZone();
  const { latestAt } = summary;
  return <View style={{ gap: space.md }}>
    <View style={[{ padding: twoColumns ? 22 : 16, gap: 14, borderRadius: 20 },
      gradient(theme, ["#4F46E5", "#7C3AED", "#0789A8"], { angle: 115 })]}>
      <View style={[row, { justifyContent: "space-between" }]}>
        <View style={row}>
          <Icon name="Fingerprint" size={20} color="#FFFFFF" />
          <Text style={{ color: "#FFFFFF", fontSize: 15, fontWeight: "700" }}>会话指纹监控</Text>
        </View>
        <Text style={{ color: "#FFFFFF", fontSize: 12 }}>
          {latestAt === null ? "暂无探测" : localTime(latestAt, "detail")} · {zone ?? "本地时间"}
        </Text>
      </View>
      <View style={[row, { justifyContent: "space-between" }]}>
        <Text style={{ color: "#FFFFFF", fontSize: twoColumns ? 30 : 24, fontWeight: "800" }}>{summary.title}</Text>
        <Pressable accessibilityRole="button" accessibilityLabel="全部探测" disabled={!canRunAll}
          accessibilityState={{ disabled: !canRunAll }} onPress={() => void runAll()}
          style={{ flexDirection: "row", alignItems: "center", justifyContent: "center", height: 38, borderRadius: 999,
            paddingHorizontal: 16, gap: 6, backgroundColor: "#FFFFFF", opacity: canRunAll || preview ? 1 : 0.65 }}>
          <Icon name="Radar" color="#4338CA" size={16} />
          <Text numberOfLines={1} style={{ color: "#4338CA", fontSize: 14, fontWeight: "700", lineHeight: 20 }}>全部探测</Text>
        </Pressable>
      </View>
      <View style={row}>
        <GlassPill icon="Target" label="启用目标" value={summary.activeCount} />
        <GlassPill icon="CircleCheck" label="近期正常率" value={formatUptimeRate(summary.uptimeRate)} />
        <GlassPill icon="Layers" label="探测样本" value={summary.sampleCount} />
        <GlassPill icon="Clock" label="最近探测" value={latestAt === null ? "—" : relativeTime(latestAt)} />
      </View>
    </View>
    <SummaryTiles theme={theme} data={summary} wide={twoColumns} />
    <View style={[row, { justifyContent: "space-between" }]}>
      <Text style={{ color: theme.colors.foreground, fontSize: 16, fontWeight: "700" }}>目标心跳</Text>
      <View style={row}>
        {(["normal", "warn", "drift", "error"] as const).map(state =>
          <View key={state} style={{ flexDirection: "row", gap: 4, alignItems: "center" }}>
            <Dot theme={theme} color={statusHue(state)} />
            <Text style={muted}>{fingerprintStatusLabels[state]}</Text>
          </View>)}
        <View style={{ height: 12, width: 6, borderRadius: 2, backgroundColor: theme.colors.surface2 }} />
        <Text style={muted}>未记录</Text>
      </View>
    </View>
    {connectingCount > 0 && <Text style={muted}>另有 {connectingCount} 台主机正在连接指纹监控…</Text>}
    {!cards.length && <Text style={muted}>在插件设置的「会话指纹」中添加监控目标，然后录制基准。</Text>}
    <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.md }}>
      {cards.map(({ key, item, hostLabel, executor }) => <FingerprintTargetCard key={key} item={item} theme={theme}
        preview={!!preview} allowRecord slots={OVERVIEW_SLOT_COUNT} style={layout} hostLabel={hostLabel} executor={executor} />)}
      {twoColumns && cards.length % 2 === 1 && <View pointerEvents="none" style={layout} />}
    </View>
  </View>;
}
