import { t, tParts } from "../../shared/stats-text";
import { useMemo, useState, type ReactNode } from "react";
import { Pressable, Text, View } from "react-native";
import type { PluginTheme } from "@getpaseo/plugin";
import { Icon } from "@getpaseo/plugin/client/ui";
import type { StatsDay, StatsMetrics, StatsSnapshot } from "../../shared/observatory-stats";
import { achievements, averageTurnMs, bigNumber, dayPart, hasContent, level, observedParallelism, peakOf, percent, shortHours, successRate, weekdayForecast, weekdayNames, type Achievement } from "../../shared/stats-view";
import { Segmented, Sheet, fontSize, gradient, hue, isDarkTheme, radius, relativeTime, space, withAlpha, type Hue } from "./kit";
import { CalendarHeatmap, Card, DeltaChip, Donut, HeatLegend, Punchcard, Ring, Sparkline, TrendChart } from "./charts";
import { GlassPill, IconDisk, StatsGate, StatsHeader, rowHues, trackFor, type StatsViewProps } from "./stats-common";
import { Ping } from "../live-speed/live-rate";

export type SessionScopeTarget = "running" | "approval" | "unread" | "idle";
const dayLabel = (day: string) => `${Number(day.slice(5, 7))}/${Number(day.slice(8, 10))}`;
const longDay = (day: string) => t("{value1}月{value2}日 {value3}", { value1: Number(day.slice(5, 7)), value2: Number(day.slice(8, 10)), value3: weekdayNames[(new Date(`${day}T12:00:00`).getDay() + 6) % 7] });
const greeting = (hour: number) => hour < 5 ? "夜深了" : hour < 11 ? "早上好" : hour < 13 ? "中午好" : hour < 18 ? "下午好" : "晚上好";

export interface Tile { key: string; label: string; icon: string; colors: readonly [Hue, Hue]; value: string; sub?: string; current: number; previous: number; invert?: boolean; spark: number[]; ring?: number | null }
function tiles(stats: StatsSnapshot): Tile[] {
  const { totals, previous: p, daily } = stats;
  const spark = (pick: (day: StatsDay) => number) => daily.slice(-14).map(pick);
  const rate = successRate(totals), previousRate = successRate(p), avg = averageTurnMs(totals), par = observedParallelism(daily, totals.peakParallel), content = hasContent(totals);
  return [
    { key: "sessions", label: "会话", icon: "MessagesSquare", colors: ["blue", "cyan"], value: bigNumber(totals.sessions), sub: totals.childSessions ? t("其中子 Agent {count}", { count: bigNumber(totals.childSessions) }) : undefined, current: totals.sessions, previous: p.sessions, spark: spark(day => day.sessions) },
    { key: "turns", label: "对话轮次", icon: "Repeat", colors: ["violet", "fuchsia"], value: bigNumber(totals.turns), sub: totals.sessions ? t("每会话 {count} 轮", { count: (totals.turns / totals.sessions).toFixed(1) }) : undefined, current: totals.turns, previous: p.turns, spark: spark(day => day.turns) },
    { key: "success", label: "成功率", icon: "CircleCheckBig", colors: ["green", "lime"], value: percent(rate, rate !== null && rate < 0.995 ? 1 : 0), sub: t("失败 {value1} · 取消 {value2}", { value1: totals.failed, value2: totals.canceled }), current: rate ?? 0, previous: previousRate ?? 0, spark: spark(day => successRate(day) ?? 0), ring: rate },
    { key: "run", label: "工作时长", icon: "Timer", colors: ["pink", "orange"], value: shortHours(totals.runMs), sub: avg ? t("平均每轮 {value1}", { value1: shortHours(avg) }) : undefined, current: totals.runMs, previous: p.runMs, spark: spark(day => day.runMs) },
    { key: "busy", label: "并行时长", icon: "Layers", colors: ["orange", "amber"], value: totals.busyMs ? shortHours(totals.busyMs) : "—", sub: par ? t("平均 {count} 个 Agent 同时在跑", { count: par.toFixed(1) }) : totals.busyMs ? undefined : "从插件开始记录后累计", current: totals.busyMs, previous: p.busyMs, spark: spark(day => day.busyMs) },
    { key: "tools", label: "工具调用", icon: "Wrench", colors: ["cyan", "teal"], value: content ? bigNumber(totals.toolCalls) : "—", sub: totals.toolCalls ? t("失败率 {value1}", { value1: percent(totals.toolFailures / totals.toolCalls, 1) }) : "下一轮对话后开始统计", current: totals.toolCalls, previous: p.toolCalls, spark: spark(day => day.toolCalls) },
    { key: "code", label: "代码行", icon: "FileCode2", colors: ["green", "teal"], value: content ? `+${bigNumber(totals.linesAdded)}` : "—", sub: content ? t("−{value1} · {value2} 个文件", { value1: bigNumber(totals.linesRemoved), value2: bigNumber(totals.filesChanged) }) : "下一轮对话后开始统计", current: totals.linesAdded, previous: p.linesAdded, spark: spark(day => day.linesAdded) },
    { key: "approvals", label: "审批等待", icon: "Hand", colors: ["amber", "orange"], value: totals.waitMs ? shortHours(totals.waitMs) : "0", sub: totals.approvals ? t("{count} 次审批", { count: bigNumber(totals.approvals) }) : totals.waitMs ? "Agent 等你审批的总时长" : "没有让 Agent 等你", current: totals.waitMs, previous: p.waitMs, invert: true, spark: spark(day => day.waitMs) },
  ];
}

export function KpiTile({ theme, tile, width }: { theme: PluginTheme; tile: Tile; width: `${number}%` }) {
  const { colors } = theme, dark = isDarkTheme(theme), main = hue(theme, tile.colors[0]);
  const small = width === "50%";
  return <View style={{ width, padding: space.xs }}>
    <View style={[{ flexGrow: 1, borderRadius: 16, padding: small ? 9 : space.md, gap: space.sm, borderWidth: 1, borderColor: withAlpha(main, dark ? 0.3 : 0.22), overflow: "hidden" },
      gradient(theme, [withAlpha(main, dark ? 0.24 : 0.12), withAlpha(hue(theme, tile.colors[1]), dark ? 0.06 : 0.03)], { angle: 150 })]}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: small ? 4 : space.sm }}>
        <IconDisk theme={theme} icon={tile.icon} colors={tile.colors} size={small ? 19 : 26} />
        <Text style={{ flex: 1, color: colors.foregroundMuted, fontSize: small ? 12 : fontSize.small, fontWeight: "600" }}>{tile.label}</Text>
        <DeltaChip theme={theme} current={tile.current} previous={tile.previous} invert={tile.invert} />
      </View>
      <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
        <Text numberOfLines={1} adjustsFontSizeToFit style={{ flex: 1, color: colors.foreground, fontSize: small ? 21 : 26, lineHeight: 32, fontWeight: "800", fontVariant: ["tabular-nums"], letterSpacing: -0.5 }}>{tile.value}</Text>
        {tile.ring !== undefined ? <Ring size={34} stroke={4} progress={tile.ring ?? 0} color={main} track={trackFor(theme)} /> : null}
      </View>
      {tile.sub ? <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta }}>{tile.sub}</Text> : null}
      <View style={{ marginTop: "auto" }}><Sparkline values={tile.spark} color={main} muted={colors.foregroundMuted} height={24} /></View>
    </View>
  </View>;
}

export interface TokenShortcut { today: number; onOpen: () => void }

export interface LiveCounts { running: number; approvals: number; unread: number; idle: number }
function Hero({ theme, stats, badges, narrow, onOpenScope, tokens, live: counted, quota }: { theme: PluginTheme; stats: StatsSnapshot; badges: Achievement[]; narrow: boolean; onOpenScope?: (scope: SessionScopeTarget) => void; tokens?: TokenShortcut; live?: LiveCounts; quota?: ReactNode }) {
  const today = stats.daily.at(-1), { streak } = stats, live = counted ?? stats.live, lv = level(badges);
  const hour = new Date().getHours();
  return <View style={[{ borderRadius: 20, padding: space.lg, gap: space.md, overflow: "hidden" }, gradient(theme, ["#FF4FB8", "#8B5CF6", "#3B82F6"], { angle: 125 })]}>
    <View style={{ flexDirection: "row", alignItems: "flex-start", gap: space.md }}>
      <View style={{ flex: 1, gap: 4 }}>
        <Text style={{ color: withAlpha("#ffffff", 0.85), fontSize: fontSize.small, fontWeight: "600" }}>{t("{value1}，今天已派出 {value2} 个 Agent", { value1: greeting(hour), value2: today?.sessions ?? 0 })}</Text>
        <Text style={{ color: "#ffffff", fontSize: narrow ? 23 : 28, lineHeight: narrow ? 29 : 34, fontWeight: "900", letterSpacing: -0.6 }}>{t("{value1} 轮对话{value2}", { value1: bigNumber(today?.turns ?? 0), value2: today?.runMs ? ` · ${shortHours(today.runMs)}` : "" })}</Text>
        <Text style={{ color: withAlpha("#ffffff", 0.8), fontSize: fontSize.meta }}>{t("近 {value1} 天 {value2} 个会话 · {value3} 轮", { value1: stats.daily.length, value2: bigNumber(stats.totals.sessions), value3: bigNumber(stats.totals.turns) })}</Text>
      </View>
      <View style={{ alignItems: "center", gap: 2, minWidth: 64 }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 2 }}><Icon name="Flame" size={22} color="#FFE08A" /><Text style={{ color: "#ffffff", fontSize: 26, fontWeight: "900", fontVariant: ["tabular-nums"] }}>{streak.current}</Text></View>
        <Text style={{ color: withAlpha("#ffffff", 0.85), fontSize: fontSize.meta, fontWeight: "600" }}>{"连续天数"}</Text>
        <View style={{ marginTop: 4, paddingHorizontal: 8, height: 20, borderRadius: 10, justifyContent: "center", backgroundColor: withAlpha("#000000", 0.2) }}><Text style={{ color: "#ffffff", fontSize: 11, fontWeight: "800" }}>{"Lv."}{lv.level} · {lv.unlocked}/{lv.total}</Text></View>
      </View>
    </View>
    <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.sm }}>
      <GlassPill label="执行中" value={live.running} mark={<View style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: "#ffffff" }}><Ping size={10} color="#ffffff" active={live.running > 0} /></View>} onPress={onOpenScope ? () => onOpenScope("running") : undefined} />
      <GlassPill label="待审批" value={live.approvals} icon="Hand" onPress={onOpenScope ? () => onOpenScope("approval") : undefined} />
      <GlassPill label="未读" value={live.unread} icon="Mail" onPress={onOpenScope ? () => onOpenScope("unread") : undefined} />
      <GlassPill label="空闲" value={live.idle} icon="MessageCircleMore" onPress={onOpenScope ? () => onOpenScope("idle") : undefined} />
      {tokens ? <GlassPill label="今日 Token" value={bigNumber(tokens.today)} icon="Coins" onPress={tokens.onOpen} /> : null}
      {quota}
    </View>
  </View>;
}

function BadgeView({ theme, badge, wide = false }: { theme: PluginTheme; badge: Achievement; wide?: boolean }) {
  const { colors } = theme;
  if (badge.unlocked) return <View style={[{ flexDirection: "row", alignItems: "center", gap: 6, minHeight: 32, paddingLeft: 6, paddingRight: 11, borderRadius: radius.full }, gradient(theme, badge.colors, { angle: 120 }), wide ? { alignSelf: "stretch" } : null]}>
    <View style={{ width: 22, height: 22, borderRadius: 11, alignItems: "center", justifyContent: "center", backgroundColor: withAlpha("#ffffff", 0.25) }}><Icon name={badge.icon} size={13} color="#ffffff" /></View>
    <Text numberOfLines={1} style={{ color: "#ffffff", fontSize: fontSize.small, fontWeight: "700" }}>{badge.title}</Text>
    {wide ? <Text numberOfLines={1} style={{ flex: 1, color: withAlpha("#ffffff", 0.85), fontSize: fontSize.meta, textAlign: "right" }}>{badge.description}</Text> : null}
  </View>;
  return <View style={[{ flexDirection: "row", alignItems: "center", gap: 6, minHeight: 32, paddingLeft: 6, paddingRight: 11, borderRadius: radius.full, borderWidth: 1, borderStyle: "dashed", borderColor: colors.border }, wide ? { alignSelf: "stretch" } : null]}>
    <View style={{ width: 22, height: 22, borderRadius: 11, alignItems: "center", justifyContent: "center", backgroundColor: colors.surface2 }}><Icon name={badge.icon} size={13} color={colors.foregroundMuted} /></View>
    <Text numberOfLines={1} style={{ color: colors.foregroundMuted, fontSize: fontSize.small, fontWeight: "600" }}>{badge.title}</Text>
    <Text style={{ color: colors.foregroundMuted, fontSize: fontSize.meta, fontVariant: ["tabular-nums"] }}>{bigNumber(badge.current)}/{bigNumber(badge.target)}</Text>
    {wide ? <Text numberOfLines={1} style={{ flex: 1, color: colors.foregroundMuted, fontSize: fontSize.meta, textAlign: "right" }}>{badge.description}</Text> : null}
  </View>;
}
function GrowthCard({ theme, badges }: { theme: PluginTheme; badges: Achievement[] }) {
  const [open, setOpen] = useState(false), lv = level(badges);
  const shown = [...badges.filter(badge => badge.unlocked), ...badges.filter(badge => !badge.unlocked).sort((a, b) => b.current / b.target - a.current / a.target)].slice(0, 7);
  return <Card theme={theme} title="成长档案" icon="Trophy" color="amber" trailing={<Pressable accessibilityRole="button" accessibilityLabel="查看全部徽章" onPress={() => setOpen(true)} hitSlop={8} style={{ flexDirection: "row", alignItems: "center", gap: 2 }}>
    <Text style={{ color: hue(theme, "amber", "text"), fontSize: fontSize.small, fontWeight: "700" }}>{"全部徽章"}</Text><Icon name="ChevronRight" size={14} color={hue(theme, "amber")} /></Pressable>}>
    <View style={{ flexDirection: "row", alignItems: "center", gap: space.md }}>
      <View style={[{ paddingHorizontal: 12, height: 30, borderRadius: 15, justifyContent: "center" }, gradient(theme, ["amber", "pink"], { angle: 120 })]}><Text style={{ color: "#ffffff", fontSize: fontSize.title, fontWeight: "900" }}>{"Lv."}{lv.level}</Text></View>
      <View style={{ flex: 1, gap: 4 }}>
        <View style={{ height: 8, borderRadius: 4, backgroundColor: trackFor(theme), overflow: "hidden" }}><View style={[{ height: 8, width: `${Math.max(4, lv.progress * 100)}%`, borderRadius: 4 }, gradient(theme, ["amber", "pink"], { angle: 90 })]} /></View>
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: fontSize.meta }}>{t("已点亮 {value1} / {value2} 枚 · 每 3 枚升一级", { value1: lv.unlocked, value2: lv.total })}</Text>
      </View>
    </View>
    <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.sm }}>{shown.map(badge => <BadgeView key={badge.id} theme={theme} badge={badge} />)}</View>
    <Sheet title="全部徽章" open={open} onClose={() => setOpen(false)}>
      <View style={{ gap: space.sm }}>{badges.map(badge => <BadgeView key={badge.id} theme={theme} badge={badge} wide />)}</View>
    </Sheet>
  </Card>;
}

type TrendMetric = "sessions" | "turns" | "runMs" | "toolCalls" | "linesAdded";
const trendMetrics: Record<TrendMetric, { label: string; hue: Hue; format: (value: number) => string; pick: (metrics: StatsMetrics) => number }> = {
  sessions: { label: "会话", hue: "blue", format: value => bigNumber(value), pick: metrics => metrics.sessions },
  turns: { label: "轮次", hue: "violet", format: value => bigNumber(value), pick: metrics => metrics.turns },
  runMs: { label: "时长", hue: "pink", format: shortHours, pick: metrics => metrics.runMs },
  toolCalls: { label: "工具", hue: "cyan", format: value => bigNumber(value), pick: metrics => metrics.toolCalls },
  linesAdded: { label: "代码", hue: "green", format: value => bigNumber(value), pick: metrics => metrics.linesAdded },
};
function TrendCard({ theme, stats }: { theme: PluginTheme; stats: StatsSnapshot }) {
  const [metric, setMetric] = useState<TrendMetric>("turns");
  const spec = trendMetrics[metric];
  const points = stats.daily.map(day => ({ label: dayLabel(day.day), value: spec.pick(day), detail: longDay(day.day) }));
  const forecast = weekdayForecast(stats.daily, day => spec.pick(day)).map(entry => ({ label: dayLabel(entry.day), value: entry.value, detail: t("{value1}（预测）", { value1: longDay(entry.day) }) }));
  const values = points.map(point => point.value), total = values.reduce((sum, value) => sum + value, 0), active = values.filter(value => value > 0).length, peak = peakOf(values);
  const next7 = forecast.reduce((sum, point) => sum + point.value, 0);
  return <Card theme={theme} title="趋势" icon="ChartColumnIncreasing" color="violet" trailing={<Segmented theme={theme} size="sm" value={metric} onChange={setMetric} accessibilityLabel="趋势指标" options={(Object.keys(trendMetrics) as TrendMetric[]).map(value => ({ value, label: trendMetrics[value].label }))} />}>
    <TrendChart theme={theme} points={points} forecast={forecast} color={spec.hue} format={spec.format} />
    <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.lg }}>
      <Figure theme={theme} label="日均" value={spec.format(active ? total / Math.max(1, points.length) : 0)} />
      <Figure theme={theme} label="峰值" value={peak ? `${spec.format(peak.value)} · ${dayLabel(stats.daily[peak.index]!.day)}` : "—"} />
      {forecast.length ? <Figure theme={theme} label="预测未来 7 天" value={spec.format(next7)} color={spec.hue} /> : null}
    </View>
  </Card>;
}
function Figure({ theme, label, value, color }: { theme: PluginTheme; label: string; value: string; color?: Hue }) {
  return <View style={{ gap: 1 }}>
    <Text style={{ color: theme.colors.foregroundMuted, fontSize: fontSize.meta }}>{label}</Text>
    <Text style={{ color: color ? hue(theme, color, "text") : theme.colors.foreground, fontSize: fontSize.body, fontWeight: "700", fontVariant: ["tabular-nums"] }}>{value}</Text>
  </View>;
}

function CalendarCard({ theme, stats }: { theme: PluginTheme; stats: StatsSnapshot }) {
  const [metric, setMetric] = useState<"sessions" | "turns">("sessions");
  const [selected, setSelected] = useState<string | null>(null);
  const values = metric === "sessions" ? stats.calendar.sessions : stats.calendar.turns;
  const total = values.reduce((sum, value) => sum + value, 0), activeDays = stats.calendar.sessions.filter((value, index) => value > 0 || (stats.calendar.turns[index] ?? 0) > 0).length;
  const index = selected ? Math.round((Date.parse(`${selected}T00:00:00Z`) - Date.parse(`${stats.calendar.start}T00:00:00Z`)) / 86_400_000) : -1;
  return <Card theme={theme} title="年度活跃" icon="CalendarDays" color="green" trailing={<Segmented theme={theme} size="sm" value={metric} onChange={setMetric} accessibilityLabel="日历指标" options={[{ value: "sessions", label: "会话" }, { value: "turns", label: "轮次" }]} />}>
    <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "baseline", gap: space.md }}>
      <Text style={{ color: theme.colors.foreground, fontSize: fontSize.title, fontWeight: "800" }}>{tParts("{count} 天活跃", { count: activeDays }).map((part, index) => part.param === "count" ? part.text : <Text key={index} style={{ fontSize: fontSize.small, fontWeight: "500", color: theme.colors.foregroundMuted }}>{part.text}</Text>)}</Text>
      <Text style={{ color: theme.colors.foreground, fontSize: fontSize.title, fontWeight: "800" }}>{tParts(metric === "sessions" ? "{count} 个会话" : "{count} 轮", { count: bigNumber(total) }).map((part, index) => part.param === "count" ? part.text : <Text key={index} style={{ fontSize: fontSize.small, fontWeight: "500", color: theme.colors.foregroundMuted }}>{part.text}</Text>)}</Text>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 3 }}><Icon name="Flame" size={14} color={hue(theme, "orange")} /><Text style={{ color: hue(theme, "orange", "text"), fontSize: fontSize.small, fontWeight: "700" }}>{t("连续 {value1} 天 · 最长 {value2} 天", { value1: stats.streak.current, value2: stats.streak.longest })}</Text></View>
    </View>
    <CalendarHeatmap theme={theme} start={stats.calendar.start} values={values} secondary={metric === "sessions" ? stats.calendar.turns : stats.calendar.sessions} color="green" selected={selected} onSelect={setSelected}
      describe={(day, value, extra) => t("{value1}，{value2}", { value1: longDay(day), value2: metric === "sessions" ? t("{value1} 个会话，{value2} 轮", { value1: value, value2: extra ?? 0 }) : t("{value1} 轮，{value2} 个会话", { value1: value, value2: extra ?? 0 }) })} />
    <View style={{ flexDirection: "row", alignItems: "center", gap: space.md }}>
      <Text style={{ flex: 1, color: theme.colors.foregroundMuted, fontSize: fontSize.meta }} numberOfLines={1}>
        {index >= 0 && selected ? t("{value1} · {value2} 个会话 · {value3} 轮", { value1: longDay(selected), value2: stats.calendar.sessions[index] ?? 0, value3: stats.calendar.turns[index] ?? 0 }) : "点格子看当天"}
      </Text>
      <HeatLegend theme={theme} color="green" />
    </View>
  </Card>;
}

function HighlightsCard({ theme, stats, showHostBadge = false, onOpenAgent }: { theme: PluginTheme; stats: StatsSnapshot; showHostBadge?: boolean; onOpenAgent?: (agentId: string, hostId?: string) => void }) {
  const { records } = stats;
  const peakCell = peakOf(stats.punchcard.turns.some(value => value > 0) ? stats.punchcard.turns : stats.punchcard.sessions);
  const rows: Array<{ key: string; icon: string; colors: readonly [Hue, Hue]; label: string; value: string; detail?: string; agentId?: string; hostId?: string }> = [];
  const withHost = (detail: string, record: { hostLabel?: string }) => showHostBadge && record.hostLabel ? `${record.hostLabel} · ${detail}` : detail;
  if (records.longestTurn) {
    const rec = records.longestTurn as NonNullable<StatsSnapshot["records"]["longestTurn"]> & { hostId?: string; hostLabel?: string };
    rows.push({ key: "turn", icon: "Timer", colors: ["red", "orange"], label: "最长的一轮", value: shortHours(rec.ms), detail: withHost(rec.title, rec), agentId: rec.agentId, hostId: rec.hostId });
  }
  if (records.busiestDay) rows.push({ key: "day", icon: "CalendarCheck", colors: ["blue", "violet"], label: "最忙的一天", value: t("{value1}月{value2}日", { value1: Number(records.busiestDay.day.slice(5, 7)), value2: Number(records.busiestDay.day.slice(8, 10)) }), detail: t("{value1} 个会话 · {value2} 轮", { value1: records.busiestDay.sessions, value2: bigNumber(records.busiestDay.turns) }) });
  if (records.peakParallel) {
    const rec = records.peakParallel as NonNullable<StatsSnapshot["records"]["peakParallel"]> & { hostLabel?: string };
    rows.push({ key: "parallel", icon: "Network", colors: ["fuchsia", "violet"], label: "峰值并发", value: t("{count} 个 Agent", { count: rec.count }), detail: withHost(relativeTime(rec.at), rec) });
  }
  if (records.busiestSession) {
    const rec = records.busiestSession as NonNullable<StatsSnapshot["records"]["busiestSession"]> & { hostId?: string; hostLabel?: string };
    rows.push({ key: "session", icon: "MessagesSquare", colors: ["cyan", "blue"], label: "最能聊的会话", value: t("{count} 轮", { count: rec.turns }), detail: withHost(rec.title, rec), agentId: rec.agentId, hostId: rec.hostId });
  }
  if (peakCell) rows.push({ key: "hour", icon: peakCell.index % 24 < 6 ? "Moon" : "Sun", colors: peakCell.index % 24 < 6 ? ["indigo", "violet"] : ["amber", "orange"], label: "高峰时段", value: `${weekdayNames[Math.floor(peakCell.index / 24)]} ${String(peakCell.index % 24).padStart(2, "0")}:00`, detail: dayPart(peakCell.index % 24) });
  return <Card theme={theme} title="高光时刻" icon="Sparkles" color="fuchsia">
    {rows.length ? rows.map(row => {
      const body = <>
        <IconDisk theme={theme} icon={row.icon} colors={row.colors} size={30} />
        <View style={{ flex: 1, minWidth: 0 }}>
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: fontSize.meta }}>{row.label}</Text>
          {row.detail ? <Text numberOfLines={1} style={{ color: theme.colors.foreground, fontSize: fontSize.small }}>{row.detail}</Text> : null}
        </View>
        <Text style={{ color: hue(theme, row.colors[0], "text"), fontSize: fontSize.body, fontWeight: "800", fontVariant: ["tabular-nums"] }}>{row.value}</Text>
      </>;
      return row.agentId && onOpenAgent ? <Pressable key={row.key} accessibilityRole="button" accessibilityLabel={`${row.label} ${row.value} ${row.detail ?? ""}`} onPress={() => onOpenAgent(row.agentId!, row.hostId)} style={state => ({ flexDirection: "row", alignItems: "center", gap: space.md, opacity: state.pressed ? 0.7 : 1 })}>{body}</Pressable>
        : <View key={row.key} style={{ flexDirection: "row", alignItems: "center", gap: space.md }}>{body}</View>;
    }) : <Text style={{ color: theme.colors.foregroundMuted, fontSize: fontSize.small }}>{"多跑几轮，这里会出现你的纪录"}</Text>}
  </Card>;
}

function RhythmCard({ theme, stats }: { theme: PluginTheme; stats: StatsSnapshot }) {
  const [metric, setMetric] = useState<"turns" | "sessions">("turns");
  const values = stats.punchcard[metric], peak = peakOf(values);
  const byDay = Array.from({ length: 7 }, (_, day) => values.slice(day * 24, day * 24 + 24).reduce((sum, value) => sum + value, 0)), topDay = peakOf(byDay);
  return <Card theme={theme} title="活跃时段" icon="Clock4" color="indigo" trailing={<Segmented theme={theme} size="sm" value={metric} onChange={setMetric} accessibilityLabel="时段指标" options={[{ value: "turns", label: "轮次" }, { value: "sessions", label: "会话" }]} />}>
    <Punchcard theme={theme} values={values} color="indigo" describe={(weekday, hour, value) => t("{value1} {value2} 点，{value3}", { value1: weekdayNames[weekday], value2: hour, value3: value })} />
    <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.lg, alignItems: "center" }}>
      <Figure theme={theme} label="高峰" value={peak ? `${weekdayNames[Math.floor(peak.index / 24)]} ${String(peak.index % 24).padStart(2, "0")}:00 · ${dayPart(peak.index % 24)}` : "—"} color="indigo" />
      <Figure theme={theme} label="最活跃" value={topDay ? weekdayNames[topDay.index]! : "—"} />
      <View style={{ marginLeft: "auto" }}><HeatLegend theme={theme} color="indigo" /></View>
    </View>
  </Card>;
}

function ModelMixCard({ theme, stats, onOpenBreakdown }: { theme: PluginTheme; stats: StatsSnapshot; onOpenBreakdown?: () => void }) {
  const rows = stats.models.filter(row => row.turns > 0 || row.sessions > 0);
  const colors = rowHues(rows, "model"), total = rows.reduce((sum, row) => sum + (row.turns || row.sessions), 0);
  const top = rows.slice(0, 6);
  return <Card theme={theme} title="模型阵容" icon="Cpu" color="cyan" trailing={onOpenBreakdown ? <Pressable accessibilityRole="button" accessibilityLabel="查看模型明细" onPress={onOpenBreakdown} hitSlop={8} style={{ flexDirection: "row", alignItems: "center", gap: 2 }}>
    <Text style={{ color: hue(theme, "cyan", "text"), fontSize: fontSize.small, fontWeight: "700" }}>{"明细"}</Text><Icon name="ChevronRight" size={14} color={hue(theme, "cyan")} /></Pressable> : undefined}>
    {rows.length ? <View style={{ flexDirection: "row", alignItems: "center", gap: space.lg }}>
      <Donut size={112} stroke={16} gap={3} track={trackFor(theme)} segments={rows.map(row => ({ value: row.turns || row.sessions, color: hue(theme, colors.get(row.key) ?? "gray") }))}>
        <Text style={{ color: theme.colors.foreground, fontSize: 22, fontWeight: "900" }}>{rows.filter(row => row.key !== "__other__").length}</Text>
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>{"个模型"}</Text>
      </Donut>
      <View style={{ flex: 1, minWidth: 0, gap: 6 }}>
        {top.map(row => <View key={row.key} style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
          <View style={{ width: 10, height: 10, borderRadius: 3, backgroundColor: hue(theme, colors.get(row.key) ?? "gray") }} />
          <Text numberOfLines={1} style={{ flex: 1, color: theme.colors.foreground, fontSize: fontSize.small }}>{row.label}</Text>
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: fontSize.meta, fontVariant: ["tabular-nums"] }}>{percent(total ? (row.turns || row.sessions) / total : 0)}</Text>
        </View>)}
      </View>
    </View> : <Text style={{ color: theme.colors.foregroundMuted, fontSize: fontSize.small }}>{"还没有模型数据"}</Text>}
  </Card>;
}

export function StatsBoard({ theme, compact, stats, loading, error, range, onRange, onRefresh, onOpenScope, onOpenAgent, onOpenBreakdown, tokens, live, quota, showHostBadge }: StatsViewProps & {
  onOpenScope?: (scope: SessionScopeTarget) => void; onOpenAgent?: (agentId: string, hostId?: string) => void; onOpenBreakdown?: () => void; tokens?: TokenShortcut;
   live?: LiveCounts;
   quota?: ReactNode;
   showHostBadge?: boolean;
}) {
  const [width, setWidth] = useState(0);
  const wide = width >= 900;
  return <>
    <View onLayout={event => setWidth(event.nativeEvent.layout.width)} style={{ gap: space.lg, width: "100%", maxWidth: 1180, alignSelf: "center" }}>
      <StatsHeader onRefresh={onRefresh} loading={loading} theme={theme} compact={compact} stats={stats} range={range} onRange={onRange} />
      <StatsGate theme={theme} stats={stats} loading={loading} error={error} onRefresh={onRefresh}>{snapshot => <BoardBody theme={theme} stats={snapshot} wide={wide} width={width} onOpenScope={onOpenScope} onOpenAgent={onOpenAgent} onOpenBreakdown={onOpenBreakdown} tokens={tokens} live={live} quota={quota} showHostBadge={showHostBadge} />}</StatsGate>
    </View>
  </>;
}
function BoardBody({ theme, stats, wide, width, onOpenScope, onOpenAgent, onOpenBreakdown, tokens, live, quota, showHostBadge }: { theme: PluginTheme; stats: StatsSnapshot; wide: boolean; width: number; onOpenScope?: (scope: SessionScopeTarget) => void; onOpenAgent?: (agentId: string, hostId?: string) => void; onOpenBreakdown?: () => void; live?: LiveCounts; quota?: ReactNode; tokens?: TokenShortcut; showHostBadge?: boolean }) {
  const badges = useMemo(() => achievements(stats), [stats]);
  const columns = width >= 900 ? 4 : width && width < 300 ? 1 : 2;
  const pair = (left: ReactNode, right: ReactNode, ratio = 1.6) => wide ? <View style={{ flexDirection: "row", gap: space.lg, alignItems: "stretch" }}><View style={{ flex: ratio, minWidth: 0 }}>{left}</View><View style={{ flex: 1, minWidth: 0 }}>{right}</View></View> : <>{left}{right}</>;
  return <>
    <Hero theme={theme} stats={stats} badges={badges} narrow={width > 0 && width < 420} onOpenScope={onOpenScope} tokens={tokens} live={live} quota={quota} />
    <View style={{ flexDirection: "row", flexWrap: "wrap", margin: -space.xs }}>{tiles(stats).map(tile => <KpiTile key={tile.key} theme={theme} tile={tile} width={`${100 / columns}%`} />)}</View>
    {pair(<CalendarCard theme={theme} stats={stats} />, <GrowthCard theme={theme} badges={badges} />)}
    {pair(<TrendCard theme={theme} stats={stats} />, <HighlightsCard theme={theme} stats={stats} showHostBadge={showHostBadge} onOpenAgent={onOpenAgent} />)}
    {pair(<RhythmCard theme={theme} stats={stats} />, <ModelMixCard theme={theme} stats={stats} onOpenBreakdown={onOpenBreakdown} />, 1.3)}
  </>;
}
