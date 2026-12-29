import { gradient } from "../observatory/kit";
import { Card } from "../observatory/charts";
import type { PluginTheme } from "@getpaseo/plugin";
import { memo, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import {
  AccessibilityInfo,
  Animated,
  Easing,
  Platform,
  Pressable,
  StyleSheet,
  Text,
  View,
  type StyleProp,
  type ViewStyle,
} from "react-native";
import {
  LIVE_SPEED_WINDOWS,
  resolveAgentDisplayRate,
  resolveHeadlineRate,
  type LiveSpeedAgent,
  type LiveSpeedSnapshot,
  type LiveSpeedWaiting,
  type LiveSpeedWindow,
} from "../../shared/live-speed";
import {
  formatClock,
  formatRate,
  formatRelative,
  formatTokens,
  niceCeiling,
  providerColor,
  providerDisplayName,
  withAlpha,
} from "./format";
import type { MergedLiveSpeedAgent, MergedLiveSpeedSnapshot } from "./multi-host";
import { createLiveSpeedPalette, hueColor } from "./palette";

const WEB = Platform.OS === "web";
const HAIRLINE = WEB ? 1 : StyleSheet.hairlineWidth;
const AXIS_WIDTH = 44;
const MAX_VISIBLE_AGENTS = 12;

const WAITING_LABELS: Record<NonNullable<LiveSpeedWaiting>, string> = {
  tool: "等待工具",
  permission: "等待审批",
  delegated: "子代理执行中",
};

const easeOut = Easing.out(Easing.quad);
const webAnim = (
  WEB
    ? StyleSheet.create({
        ping: {
          animationIterationCount: "infinite",
          animationKeyframes: [
            { "0%": { transform: "scale(1)", opacity: 0.6 }, "75%": { transform: "scale(2.3)", opacity: 0 }, "100%": { transform: "scale(2.3)", opacity: 0 } },
          ],
          animationDuration: "1.7s",
          animationTimingFunction: "cubic-bezier(0, 0, 0.2, 1)",
        },
      } as never)
    : {}
) as Record<"ping", StyleProp<ViewStyle>>;

let reducedMotion = false;
const reducedListeners = new Set<() => void>();
let reducedSubscription: { remove?: () => void } | undefined;

function subscribeReducedMotion(listener: () => void): () => void {
  reducedListeners.add(listener);
  if (!reducedSubscription) {
    const publish = (next: boolean) => {
      if (next === reducedMotion) return;
      reducedMotion = next;
      for (const notify of reducedListeners) notify();
    };
    reducedSubscription = AccessibilityInfo.addEventListener?.("reduceMotionChanged", publish) ?? {};
    AccessibilityInfo.isReduceMotionEnabled?.().then(publish).catch(() => {});
  }
  return () => {
    reducedListeners.delete(listener);
    if (!reducedListeners.size) {
      reducedSubscription?.remove?.();
      reducedSubscription = undefined;
    }
  };
}

function useReducedMotion(): boolean {
  return useSyncExternalStore(subscribeReducedMotion, () => reducedMotion, () => reducedMotion);
}

export function Ping({ size, color, active = true }: { size: number; color: string; active?: boolean }) {
  const reduced = useReducedMotion();
  const running = active && !reduced;
  const value = useRef(new Animated.Value(0)).current;

  useEffect(() => {
    if (WEB || !running) {
      if (!WEB) value.setValue(0);
      return;
    }
    const animation = Animated.loop(
      Animated.timing(value, { toValue: 1, duration: 1700, easing: easeOut, useNativeDriver: true, isInteraction: false }),
    );
    animation.start();
    return () => animation.stop();
  }, [running, value]);

  if (!running) return null;
  const ring: ViewStyle = {
    position: "absolute",
    width: size,
    height: size,
    borderRadius: size / 2,
    backgroundColor: color,
  };
  if (WEB) {
    return (
      <View pointerEvents="none" style={styles.pingOverlay}>
        <View style={[ring, webAnim.ping]} />
      </View>
    );
  }
  return (
    <View pointerEvents="none" style={styles.pingOverlay}>
      <Animated.View
        style={[
          ring,
          {
            opacity: value.interpolate({ inputRange: [0, 0.75, 1], outputRange: [0.6, 0, 0] }),
            transform: [{ scale: value.interpolate({ inputRange: [0, 0.75, 1], outputRange: [1, 2.3, 2.3] }) }],
          },
        ]}
      />
    </View>
  );
}

const LiveRateChart = memo(function LiveRateChart({
  theme,
  snapshot,
  height = 132,
}: {
  theme: PluginTheme;
  snapshot: LiveSpeedSnapshot;
  height?: number;
}) {
  const [width, setWidth] = useState(0);
  const [pickedMinute, setPickedMinute] = useState<number | null>(null);

  const { bucketMs, startAt, windowMinutes } = snapshot;
  const buckets = useMemo(() => snapshot.buckets.map(bucket => ({
    ...bucket, outputTokens: bucket.measuredTokens ?? bucket.outputTokens,
  })), [snapshot.buckets]);
  const count = buckets.length;
  const secPerBucket = bucketMs / 1000;
  const plotWidth = Math.max(0, width - AXIS_WIDTH);
  const colWidth = count > 0 ? plotWidth / count : 0;
  const gap = colWidth >= 3 ? 1 : 0;
  const barWidth = Math.max(1, colWidth - gap);

  const maxOutput = useMemo(
    () => buckets.reduce((best, bucket) => (bucket.outputTokens > best ? bucket.outputTokens : best), 1),
    [buckets],
  );
  const ceiling = niceCeiling(maxOutput / secPerBucket);
  const scaleY = (perSec: number) => Math.min(1, perSec / ceiling) * height;

  const orange = hueColor(theme, "orange");
  const orangeText = hueColor(theme, "orange", "text");
  const pink = hueColor(theme, "pink");
  const gridColor = createLiveSpeedPalette(theme).grid;
  const mutedColor = theme.colors.foregroundMuted;
  const minutes = Math.ceil(count / 6);

  const pickedSummary = useMemo(() => {
    if (pickedMinute === null) return null;
    const slice = buckets.slice(pickedMinute * 6, pickedMinute * 6 + 6);
    if (!slice.length) return null;
    let tokens = 0;
    let calls = 0;
    let arrivals = 0;
    for (const bucket of slice) {
      tokens += bucket.outputTokens;
      calls += bucket.calls;
      arrivals += bucket.arrivalTokens ?? 0;
    }
    return {
      time: formatClock(startAt + pickedMinute * 60_000),
      avgRate: tokens / 60, arrivals,
      calls,
    };
  }, [pickedMinute, buckets, startAt]);

  const lastPerSec = count > 0 ? buckets[count - 1]!.outputTokens / secPerBucket : 0;

  return (
    <View style={styles.chartContainer}>
      <View onLayout={({ nativeEvent }) => setWidth(Math.round(nativeEvent.layout.width))} style={{ height: height + 2 }}>
        {[0, 0.5, 1].map((step) => (
          <View key={step} style={[styles.gridLine, { bottom: step * height, backgroundColor: gridColor }]} />
        ))}
        {[0.5, 1].map((step) => (
          <Text
            key={step}
            numberOfLines={1}
            adjustsFontSizeToFit
            style={[styles.axisLabel, styles.tabular, { color: mutedColor, bottom: step * height - 7 }]}
          >
            {formatRate(ceiling * step)}
          </Text>
        ))}
        <Text style={[styles.axisLabel, { color: mutedColor, bottom: -1 }]}>tok/s</Text>

        {width > 0 &&
          buckets.map((bucket, index) => {
            if (bucket.outputTokens <= 0 && !bucket.arrivalTokens) return null;
            const perSec = bucket.outputTokens / secPerBucket;
            const barHeight = Math.max(2, scaleY(perSec));
            const isLast = index === count - 1;
            return (
              <View key={bucket.at} pointerEvents="none" style={StyleSheet.absoluteFill}>
              {!!bucket.arrivalTokens && <View style={[styles.bar, {
                left: AXIS_WIDTH + index * colWidth, width: Math.max(2, barWidth),
                height: height * 0.28, backgroundColor: pink, opacity: 0.35,
              }]} />}
              {bucket.outputTokens > 0 && <View
                style={[
                  styles.bar,
                  {
                    left: AXIS_WIDTH + index * colWidth,
                    width: barWidth,
                    height: barHeight,
                  },
                  isLast
                    ? gradient(theme, ["pink", "orange", "amber"], { angle: 180 })
                    : { backgroundColor: orange, opacity: 0.3 + 0.7 * (index / Math.max(1, count)) },
                ]}
              />}
              </View>
            );
          })}

        {width > 0 && count > 0 && (
          <View
            pointerEvents="none"
            style={[
              styles.liveTip,
              {
                left: AXIS_WIDTH + (count - 1) * colWidth + colWidth / 2 - 5,
                bottom: Math.max(2, scaleY(lastPerSec)) - 5,
              },
            ]}
          >
            <Ping size={10} color={pink} active={lastPerSec > 0} />
            <View style={[styles.liveTipDot, { backgroundColor: pink }]} />
          </View>
        )}

        {width > 0 &&
          Array.from({ length: minutes }, (_, minute) => {
            const slice = buckets.slice(minute * 6, minute * 6 + 6);
            const avgRate = slice.reduce((sum, bucket) => sum + bucket.outputTokens, 0) / 60;
            const timeLabel = formatClock(startAt + minute * 60_000);
            const selected = pickedMinute === minute;
            return (
              <Pressable
                key={minute}
                accessibilityRole="button"
                accessibilityLabel={`${timeLabel}，每秒 ${formatRate(avgRate)} 个 token`}
                onPress={() => setPickedMinute(selected ? null : minute)}
                style={[
                  styles.minuteHit,
                  {
                    left: AXIS_WIDTH + minute * 6 * colWidth,
                    width: 6 * colWidth,
                    backgroundColor: selected ? withAlpha(orange, 0.12) : "transparent",
                  },
                ]}
              />
            );
          })}
      </View>

      <View style={styles.timeRow}>
        {[windowMinutes, Math.round((windowMinutes * 2) / 3), Math.round(windowMinutes / 3)].map((ago) => (
          <Text key={ago} style={[styles.timeTick, styles.tabular, { color: mutedColor }]}>
            −{ago} 分
          </Text>
        ))}
        <Text style={[styles.timeNow, { color: mutedColor }]}>现在</Text>
      </View>

      {buckets.some(bucket => bucket.arrivalTokens) && <Text style={{ fontSize: 12, color: mutedColor }}>
        半透明柱标记整轮输出到达，不计入速率和峰值
      </Text>}
      {pickedSummary && (
        <Text style={[styles.pickedText, styles.tabular, { color: theme.colors.foreground }]}>
          {pickedSummary.time} 这一分钟 ·{" "}
          <Text style={[styles.pickedRate, { color: orangeText }]}>{formatRate(pickedSummary.avgRate)} tok/s</Text> ·{" "}
          {pickedSummary.calls} 次调用{pickedSummary.arrivals ? " · 无时长输出 " + formatTokens(pickedSummary.arrivals) : ""}
        </Text>
      )}
    </View>
  );
});

const MiniBars = memo(function MiniBars({
  values,
  color,
  muted,
}: {
  values: readonly number[];
  color: string;
  muted: string;
}) {
  const peak = Math.max(1, ...values);
  return (
    <View accessibilityElementsHidden importantForAccessibility="no-hide-descendants" style={styles.miniBars}>
      {values.map((value, index) => (
        <View
          key={index}
          style={{
            flex: 1,
            height: value > 0 ? Math.max(2, (value / peak) * 18) : 1.5,
            borderRadius: 1,
            backgroundColor: value > 0 ? color : muted,
            opacity: value > 0 ? 0.45 + (0.55 * index) / values.length : 1,
          }}
        />
      ))}
    </View>
  );
});

const LiveAgentRow = memo(function LiveAgentRow({
  theme,
  agent,
  now,
  dark,
  track,
  showHostBadge = false,
  onOpenAgent,
}: {
  theme: PluginTheme;
  agent: MergedLiveSpeedAgent;
  now: number;
  dark: boolean;
  track: string;
  showHostBadge?: boolean;
  onOpenAgent?: (agentId: string, hostId?: string) => void;
}) {
  const color = providerColor(agent.provider, dark);
  const orangeText = hueColor(theme, "orange", "text");
  const displayRate = resolveAgentDisplayRate(agent, now);
  const running = agent.status === "running";
  const liveOutput = displayRate.rate > 0;
  const titled = Boolean(agent.title?.trim());
  const title = agent.title?.trim() || (agent.agentId ? "未命名 Agent" : "未关联 Paseo 的会话");
  const waitText = running && agent.waiting ? WAITING_LABELS[agent.waiting] : null;
  const meta = [
    agent.model ?? providerDisplayName(agent.provider),
    waitText,
    `10 分钟输出 ${formatTokens(agent.output10m)}`,
    formatRelative(agent.lastActiveAt, now),
  ]
    .filter(Boolean)
    .join(" · ");

  const body = (
    <>
      <View style={styles.agentDotWrap}>
        <Ping size={10} color={color} active={running} />
        <View style={[styles.agentDot, { backgroundColor: color }]} />
      </View>
      <View style={styles.agentBody}>
        <View style={styles.agentTitleRow}>
          <Text
            numberOfLines={1}
            style={[styles.agentTitle, { color: titled ? theme.colors.foreground : theme.colors.foregroundMuted }]}
          >
            {title}
          </Text>
          {showHostBadge && agent.hostLabel ? (
            <View style={[styles.hostTag, { backgroundColor: theme.colors.surface2, borderColor: theme.colors.border }]}>
              <Text numberOfLines={1} style={[styles.hostTagText, { color: theme.colors.foregroundMuted }]}>
                {agent.hostLabel}
              </Text>
            </View>
          ) : null}
        </View>
        <Text numberOfLines={1} style={[styles.agentMeta, styles.tabular, { color: theme.colors.foregroundMuted }]}>
          {meta}
        </Text>
      </View>
      <MiniBars values={agent.recent} color={color} muted={track} />
      <Text
        numberOfLines={1}
        style={[
          styles.agentRate,
          styles.tabular,
          {
            color: liveOutput
              ? orangeText
              : running
                ? theme.colors.foreground
                : theme.colors.foregroundMuted,
          },
        ]}
      >
        {formatRate(displayRate.rate)}
        <Text style={[styles.agentUnit, { color: theme.colors.foregroundMuted }]}> tok/s</Text>
      </Text>
    </>
  );

  const label = `${title}，当前每秒 ${formatRate(displayRate.rate)} 个 token`;
  return agent.agentId && onOpenAgent ? (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      onPress={() => onOpenAgent(agent.agentId!, agent.hostId)}
      style={({ pressed }) => [styles.agentRow, { opacity: pressed ? 0.7 : 1 }]}
    >
      {body}
    </Pressable>
  ) : (
    <View accessibilityLabel={label} style={styles.agentRow}>
      {body}
    </View>
  );
});

export function LiveRateCard({
  theme,
  snapshot,
  error,
  windowMinutes,
  onWindow,
  showHostBadge = false,
  onOpenAgent,
}: {
  theme: PluginTheme;
  snapshot: MergedLiveSpeedSnapshot | LiveSpeedSnapshot | null;
  error?: string | null;
  windowMinutes: LiveSpeedWindow;
  onWindow: (minutes: LiveSpeedWindow) => void;
  showHostBadge?: boolean;
  onOpenAgent?: (agentId: string, hostId?: string) => void;
}) {
  const { colors } = theme;
  const palette = createLiveSpeedPalette(theme);
  const { dark } = palette;
  const orangeText = hueColor(theme, "orange", "text");
  const visibleAgents = useMemo(
    () => (snapshot?.agents ?? []).slice(0, MAX_VISIBLE_AGENTS),
    [snapshot?.agents],
  );
  const headline = resolveHeadlineRate(snapshot);

  const stats = snapshot
    ? [
        {
          label: "峰值",
          value: snapshot.peak ? `${formatRate(snapshot.peak.outputPerSec)} tok/s` : "—",
          sub: snapshot.peak ? formatClock(snapshot.peak.at) : "窗口内无输出",
        },
        {
          label: "读入上下文",
          value: `${formatTokens(snapshot.now.inputPerMin)}/分`,
          sub: "含缓存读取",
        },
        {
          label: "调用",
          value: `${formatRate(snapshot.now.callsPerMin)} 次/分`,
          sub: "最近 1 分钟",
        },
      ]
    : [];

  return (
    <Card theme={theme} title="实时流速" color="orange" icon="Zap" trailing={
      <View
        accessibilityLabel="流速时间窗"
        style={[styles.windowSwitch, { backgroundColor: colors.surface2, borderColor: colors.border }]}
      >
        {LIVE_SPEED_WINDOWS.map((minutes) => {
          const selected = minutes === windowMinutes;
          return (
            <Pressable
              key={minutes}
              accessibilityRole="button"
              accessibilityState={{ selected }}
              onPress={() => onWindow(minutes)}
              style={({ pressed }) => [
                styles.windowOption,
                {
                  backgroundColor: selected ? colors.surface0 : "transparent",
                  opacity: pressed ? 0.72 : 1,
                },
              ]}
            >
              <Text
                style={[
                  styles.windowText,
                  selected ? styles.windowTextSelected : styles.windowTextIdle,
                  { color: selected ? colors.foreground : colors.foregroundMuted },
                ]}
              >
                {minutes} 分钟
              </Text>
            </Pressable>
          );
        })}
      </View>
    }>

        {!snapshot ? (
          <Text style={[styles.statusText, { color: error ? hueColor(theme, "red", "text") : colors.foregroundMuted }]}>
            {error ? `实时流速暂时读不到：${error}` : "正在连接实时流速…"}
          </Text>
        ) : (
          <>
            <View style={styles.metricsRow}>
              <View>
                <Text style={[styles.metricLabel, { color: colors.foregroundMuted }]}>
                  {snapshot.now.output10s === undefined ? "当前输出" : "当前输出 · 近 10 秒"}
                </Text>
                <Text
                  accessibilityLabel={`当前输出每秒 ${formatRate(headline.rate)} 个 token`}
                  style={[
                    styles.heroRate,
                    styles.tabular,
                    { color: headline.rate > 0 ? orangeText : colors.foregroundMuted },
                  ]}
                >
                  {formatRate(headline.rate)}
                  <Text style={styles.heroUnit}> tok/s</Text>
                </Text>
                {snapshot.now.output60s !== undefined && (
                  <Text style={[styles.metricSub, styles.tabular, { color: colors.foregroundMuted }]}>
                    近 60 秒 {formatRate(snapshot.now.throughput60s)} tok/s
                  </Text>
                )}
              </View>
              {stats.map(({ label, value, sub }) => (
                <View key={label}>
                  <Text style={[styles.metricLabel, { color: colors.foregroundMuted }]}>{label}</Text>
                  <Text style={[styles.metricValue, styles.tabular, { color: colors.foreground }]}>{value}</Text>
                  <Text style={[styles.metricSub, { color: colors.foregroundMuted }]}>{sub}</Text>
                </View>
              ))}
            </View>

            <LiveRateChart key={snapshot.windowMinutes} theme={theme} snapshot={snapshot} />

            {visibleAgents.length > 0 ? (
              <View style={[styles.agentSection, { borderTopColor: palette.divider }]}>
                {visibleAgents.map((agent) => (
                  <LiveAgentRow
                    key={agent.key}
                    theme={theme}
                    agent={agent}
                    now={snapshot.generatedAt}
                    dark={dark}
                    track={palette.track}
                    showHostBadge={showHostBadge}
                    onOpenAgent={onOpenAgent}
                  />
                ))}
              </View>
            ) : (
              <View style={[styles.emptyBox, { backgroundColor: hueColor(theme, "gray", "soft") }]}>
                <Text style={[styles.statusText, { color: colors.foregroundMuted }]}>最近 10 分钟没有模型在输出</Text>
              </View>
            )}
          </>
        )}
    </Card>
  );
}

const styles = StyleSheet.create({
  windowSwitch: {
    flexDirection: "row",
    padding: 2,
    borderRadius: 9,
    borderWidth: HAIRLINE,
  },
  windowOption: {
    minHeight: 28,
    paddingHorizontal: 10,
    borderRadius: 7,
    justifyContent: "center",
    alignItems: "center",
  },
  windowText: {
    fontSize: 12,
  },
  windowTextSelected: {
    fontWeight: "700",
  },
  windowTextIdle: {
    fontWeight: "500",
  },
  statusText: {
    fontSize: 13,
  },
  metricsRow: {
    flexDirection: "row",
    alignItems: "flex-end",
    flexWrap: "wrap",
    columnGap: 24,
    rowGap: 10,
  },
  metricLabel: {
    fontSize: 12,
    fontWeight: "600",
  },
  heroRate: {
    fontSize: 34,
    lineHeight: 40,
    fontWeight: "900",
    letterSpacing: -0.8,
  },
  heroUnit: {
    fontSize: 14,
    fontWeight: "700",
  },
  metricValue: {
    fontSize: 16,
    fontWeight: "800",
  },
  metricSub: {
    fontSize: 12,
  },
  tabular: {
    fontVariant: ["tabular-nums"],
  },
  chartContainer: {
    gap: 6,
  },
  gridLine: {
    position: "absolute",
    left: AXIS_WIDTH,
    right: 0,
    height: HAIRLINE,
  },
  axisLabel: {
    position: "absolute",
    left: 0,
    width: AXIS_WIDTH - 6,
    textAlign: "right",
    fontSize: 10,
  },
  bar: {
    position: "absolute",
    bottom: 0,
    borderTopLeftRadius: 2,
    borderTopRightRadius: 2,
  },
  liveTip: {
    position: "absolute",
    width: 10,
    height: 10,
    alignItems: "center",
    justifyContent: "center",
  },
  liveTipDot: {
    width: 7,
    height: 7,
    borderRadius: 4,
  },
  minuteHit: {
    position: "absolute",
    top: 0,
    bottom: 0,
  },
  timeRow: {
    flexDirection: "row",
    marginLeft: AXIS_WIDTH,
  },
  timeTick: {
    flex: 1,
    fontSize: 10,
  },
  timeNow: {
    fontSize: 10,
  },
  pickedText: {
    fontSize: 12,
  },
  pickedRate: {
    fontWeight: "800",
  },
  agentSection: {
    borderTopWidth: HAIRLINE,
    paddingTop: 6,
  },
  agentRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 10,
    minHeight: 40,
    paddingVertical: 4,
  },
  agentDotWrap: {
    width: 10,
    height: 10,
    alignItems: "center",
    justifyContent: "center",
  },
  agentDot: {
    width: 8,
    height: 8,
    borderRadius: 4,
  },
  agentBody: {
    flex: 1,
    minWidth: 0,
  },
  agentTitleRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    minWidth: 0,
  },
  agentTitle: {
    fontSize: 13,
    fontWeight: "700",
    flexShrink: 1,
  },
  hostTag: {
    paddingHorizontal: 5,
    paddingVertical: 1,
    borderRadius: 6,
    borderWidth: HAIRLINE,
    maxWidth: 110,
  },
  hostTagText: {
    fontSize: 10,
    fontWeight: "600",
  },
  agentMeta: {
    fontSize: 12,
  },
  miniBars: {
    flexDirection: "row",
    alignItems: "flex-end",
    gap: 1.5,
    height: 18,
    width: 54,
  },
  agentRate: {
    width: 78,
    textAlign: "right",
    fontSize: 13,
    fontWeight: "800",
  },
  agentUnit: {
    fontSize: 10,
    fontWeight: "500",
  },
  emptyBox: {
    flexDirection: "row",
    alignItems: "center",
    padding: 10,
    borderRadius: 10,
  },
  pingOverlay: {
    position: "absolute",
    top: 0,
    right: 0,
    bottom: 0,
    left: 0,
    alignItems: "center",
    justifyContent: "center",
  },
});
