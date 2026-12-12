import { useMemo, useState, type ReactNode } from "react";
import { Platform, Pressable, StyleSheet, Text, View } from "react-native";
import type { PluginTheme } from "@getpaseo/plugin";
import { Icon, ProviderIcon } from "@getpaseo/plugin/client/ui";
import {
  isAgentActivelyOutputting,
  resolveHeadlineRate,
  type LiveSpeedSnapshot,
} from "../../shared/live-speed";
import {
  TOKEN_OTHER,
  TOKEN_SOURCE_LABELS,
  TOKEN_UNMATCHED,
  cacheHitRate,
  outputSpeed,
  tokenTotal,
  type TokenCounts,
  type TokenRow,
  type TokenStatsSnapshot,
} from "../../shared/token-stats";
import { CompositionBar, DeltaChip, Donut, InlineBar, Ring, Sparkline, StackedColumns, TrendChart } from "./charts";
import { formatRate, formatTokens, providerColor, providerDisplayName, withAlpha } from "./format";
import { createLiveSpeedPalette, hueColor, linearGradient, type HueName } from "./palette";

type StatsProps = { theme: PluginTheme; tokenStats: TokenStatsSnapshot };
type BreakdownKind = "models" | "sources" | "providers" | "projects";

const TOKEN_PART_LABELS = [
  { key: "cacheRead", label: "缓存读取" },
  { key: "cacheWrite", label: "缓存写入" },
  { key: "input", label: "↑ 新输入" },
  { key: "output", label: "↓ 输出" },
] as const;

const TREND_MODES = [
  { key: "total", label: "总计" },
  { key: "noncached", label: "非缓存" },
  { key: "output", label: "↓ 输出" },
  { key: "speed", label: "↓ 速率" },
] as const;

const DAY_MS = 86_400_000;
const CONTROL_HEIGHT = Platform.OS === "android" ? 48 : 44;

function tokenPalette(theme: PluginTheme) {
  const { tokens } = createLiveSpeedPalette(theme);
  return TOKEN_PART_LABELS.map((part) => ({ ...part, color: tokens[part.key] }));
}

function share(value: number, total: number): number | null {
  return total > 0 ? value / total : null;
}

function percent(value: number | null): string {
  if (value === null) return "—";
  if (value > 0 && value < 0.001) return "<0.1%";
  return `${formatRate(value * 100)}%`;
}

function rate(value: number | null): string {
  return value === null ? "—" : `${formatRate(value)} tok/s`;
}

function localStamp(at: number, { timeZone, utcOffsetMinutes }: TokenStatsSnapshot, dateOnly = false): string {
  const options = {
    year: "numeric", month: "2-digit", day: "2-digit",
    ...(dateOnly ? {} : { hour: "2-digit", minute: "2-digit", hourCycle: "h23" }),
  } as const satisfies Intl.DateTimeFormatOptions;
  if (timeZone) {
    try {
      return new Intl.DateTimeFormat("zh-CN", { ...options, timeZone }).format(at);
    } catch {
      // An unsupported zone can still use the offset supplied in the snapshot.
    }
  }
  return new Intl.DateTimeFormat("zh-CN", { ...options, timeZone: "UTC" })
    .format(at + utcOffsetMinutes * 60_000);
}

function minor(theme: PluginTheme) {
  return [styles.minor, { color: theme.colors.foregroundMuted }];
}

function figure(theme: PluginTheme) {
  return [styles.figure, { color: theme.colors.foreground }];
}

function IconDisk({
  theme,
  icon,
  hues,
  size = 26,
}: {
  theme: PluginTheme;
  icon: string;
  hues: readonly [HueName, HueName];
  size?: number;
}) {
  return (
    <View
      style={[
        {
          width: size,
          height: size,
          borderRadius: Math.round(size / 2.6),
          alignItems: "center",
          justifyContent: "center",
        },
        linearGradient([hueColor(theme, hues[0]), hueColor(theme, hues[1])], 135),
      ]}
    >
      <Icon name={icon} size={Math.round(size * 0.54)} color="#ffffff" />
    </View>
  );
}

function SectionCard({ theme, title, icon, accent, accentEnd, children }: {
  theme: PluginTheme;
  title: string;
  icon: string;
  accent?: string;
  accentEnd?: string;
  children: ReactNode;
}) {
  const p = createLiveSpeedPalette(theme);
  const color = accent ?? p.accent;
  const endColor = accentEnd ?? hueColor(theme, "violet");
  return (
    <View
      style={[
        styles.card,
        {
          backgroundColor: p.dark ? theme.colors.surface1 : theme.colors.surface0,
          borderColor: accent ? withAlpha(color, p.dark ? 0.28 : 0.2) : theme.colors.border,
          padding: 0,
          overflow: "hidden",
        },
      ]}
    >
      {accent ? (
        <View style={[{ height: 3 }, linearGradient([color, endColor], 90)]} />
      ) : null}
      <View style={{ padding: 16, gap: 14 }}>
        <View style={styles.heading}>
          <View
            style={{
              width: 26,
              height: 26,
              borderRadius: 8,
              alignItems: "center",
              justifyContent: "center",
              backgroundColor: withAlpha(color, p.dark ? 0.2 : 0.12),
            }}
          >
            <Icon name={icon} size={14} color={color} />
          </View>
          <Text accessibilityRole="header" style={[figure(theme), styles.headingText]}>{title}</Text>
        </View>
        {children}
      </View>
    </View>
  );
}

function GlassPill({ label, value, icon }: { label: string; value: string; icon: string }) {
  return (
    <View
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: 5,
        minHeight: 30,
        paddingHorizontal: 11,
        borderRadius: 999,
        backgroundColor: withAlpha("#ffffff", 0.18),
        borderWidth: 1,
        borderColor: withAlpha("#ffffff", 0.28),
      }}
    >
      <Icon name={icon} size={13} color="#ffffff" />
      <Text style={{ color: "#ffffff", fontSize: 13, fontWeight: "600" }}>{label}</Text>
      <Text style={{ color: "#ffffff", fontSize: 13, fontWeight: "800", fontVariant: ["tabular-nums"] }}>{value}</Text>
    </View>
  );
}

export function HeroSummaryCard({ theme, tokenStats, live, compact }: StatsProps & {
  live?: LiveSpeedSnapshot | null;
  compact: boolean;
}) {
  const p = createLiveSpeedPalette(theme);
  const { totals } = tokenStats;
  const today = tokenStats.daily.find((day) => day.day === tokenStats.to);
  const todayTotal = today ? tokenTotal(today) : 0;
  const todayOutput = today?.output ?? 0;
  const todayCalls = today?.calls ?? 0;
  const headline = resolveHeadlineRate(live);
  const streaming = headline.mode === "live";
  const hasRate = headline.rate > 0;
  const outputtingCount =
    live?.agents.filter((agent) => isAgentActivelyOutputting(agent, live.generatedAt)).length ?? 0;
  const activeCount = live?.now.activeAgents ?? 0;
  const rateStatus =
    outputtingCount > 0
      ? `${outputtingCount} 个会话输出中`
      : activeCount > 0
        ? `${activeCount} 个会话运行中`
        : "当前没有输出";
  const days = Number.parseInt(tokenStats.range, 10);
  const total = tokenTotal(totals);
  const hitText = percent(today ? cacheHitRate(today) : null);
  const todaySub = todayTotal > 0
    ? `输出 ${formatTokens(todayOutput)} · 调用 ${todayCalls.toLocaleString()} 次${hitText !== "—" ? ` · 缓存命中 ${hitText}` : ""}`
    : "今日暂无 Token 消耗";
  const overview = [
    { label: `近 ${days} 天`, value: formatTokens(total), icon: "Coins" },
    { label: "日均", value: formatTokens(total / days), icon: "CalendarDays" },
    ...(tokenStats.speed.p50 !== null ? [{ label: "中位速率", value: rate(tokenStats.speed.p50), icon: "Gauge" }] : []),
    ...(tokenStats.paseoShare !== null ? [{ label: "Paseo 会话", value: percent(tokenStats.paseoShare), icon: "Orbit" }] : []),
  ];

  return (
    <View
      style={[
        {
          borderRadius: 20,
          padding: compact ? 16 : 20,
          gap: 12,
          overflow: "hidden",
        },
        linearGradient(p.heroGradient, 125),
      ]}
    >
      <View style={{ flexDirection: "row", alignItems: "flex-start", gap: 12 }}>
        <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
          <Text style={{ color: withAlpha("#ffffff", 0.88), fontSize: 13, fontWeight: "700" }}>
            今天已消耗
          </Text>
          <View style={{ flexDirection: "row", alignItems: "baseline", gap: 5 }}>
            <Text
              numberOfLines={1}
              adjustsFontSizeToFit
              style={{
                color: "#ffffff",
                fontSize: compact ? 30 : 38,
                lineHeight: compact ? 36 : 44,
                fontWeight: "900",
                letterSpacing: -1,
                fontVariant: ["tabular-nums"],
              }}
            >
              {formatTokens(todayTotal)}
            </Text>
            <Text style={{ color: "#ffffff", fontSize: 16, fontWeight: "800" }}>tokens</Text>
          </View>
          <Text numberOfLines={2} style={{ color: withAlpha("#ffffff", 0.85), fontSize: 12, lineHeight: 18, fontVariant: ["tabular-nums"] }}>
            {todaySub}
          </Text>
        </View>

        <View
          accessibilityLabel={`实时输出速率每秒 ${hasRate ? formatRate(headline.rate) : "0"} 个 token`}
          style={{
            alignItems: "flex-end",
            gap: 2,
            minWidth: 92,
          }}
        >
          <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
            <View
              style={{
                width: 7,
                height: 7,
                borderRadius: 4,
                backgroundColor: streaming ? "#ffffff" : hasRate ? withAlpha("#ffffff", 0.78) : withAlpha("#ffffff", 0.5),
              }}
            />
            <Icon name="Zap" size={18} color="#FFF3B0" />
            <Text style={{ color: "#ffffff", fontSize: 26, fontWeight: "900", fontVariant: ["tabular-nums"] }}>
              {hasRate ? formatRate(headline.rate) : "0"}
            </Text>
          </View>
          <Text style={{ color: withAlpha("#ffffff", 0.88), fontSize: 12, fontWeight: "700" }}>
            tok/s · 实时
          </Text>
          <Text style={{ color: withAlpha("#ffffff", 0.8), fontSize: 11 }}>
            {rateStatus}
          </Text>
        </View>
      </View>

      <View style={styles.wrap}>
        {overview.map(({ label, value, icon }) => (
          <GlassPill key={label} label={label} value={value} icon={icon} />
        ))}
      </View>
    </View>
  );
}

type Kpi = {
  label: string;
  hues: readonly [HueName, HueName];
  icon: string;
  pick: (counts: TokenCounts) => number | null;
  format: (value: number | null) => string;
  sub?: string;
  ring?: boolean;
};

function recentDays(tokenStats: TokenStatsSnapshot) {
  const days = Number.parseInt(tokenStats.range, 10);
  const count = Number.isFinite(days) ? Math.min(14, Math.max(1, days)) : 14;
  const end = Date.parse(`${tokenStats.to}T00:00:00Z`);
  if (!Number.isFinite(end)) return tokenStats.daily.slice(-count);
  const byDay = new Map(tokenStats.daily.map((day) => [day.day, day]));
  return Array.from({ length: count }, (_, index) => {
    const day = new Date(end - (count - 1 - index) * DAY_MS).toISOString().slice(0, 10);
    return byDay.get(day);
  });
}

const tokenFigure = (value: number | null) => value === null ? "—" : formatTokens(value);

export function KpiTileGrid({ theme, tokenStats, width }: StatsProps & { width: number }) {
  const p = createLiveSpeedPalette(theme);
  const { totals, previous, speed } = tokenStats;
  const recent = recentDays(tokenStats);
  const columns = width >= 920 ? 4 : width >= 640 ? 3 : 2;
  const kpis: Kpi[] = [
    { label: "总 Token", hues: ["amber", "orange"], icon: "Coins", pick: tokenTotal, format: tokenFigure },
    { label: "↓ 输出（含思考）", hues: ["pink", "fuchsia"], icon: "PenLine", pick: (counts) => counts.output, format: tokenFigure },
    { label: "缓存读取", hues: ["green", "teal"], icon: "Database", pick: (counts) => counts.cacheRead, format: tokenFigure },
    { label: "缓存写入", hues: ["sky", "blue"], icon: "Database", pick: (counts) => counts.cacheWrite, format: tokenFigure },
    { label: "↑ 新输入", hues: ["violet", "indigo"], icon: "ArrowUp", pick: (counts) => counts.input, format: tokenFigure },
    { label: "缓存命中率", hues: ["lime", "green"], icon: "Target", pick: cacheHitRate, format: percent, ring: true },
    {
      label: "↓ 输出速率", hues: ["cyan", "blue"], icon: "Gauge", pick: outputSpeed, format: rate,
      sub: `P50 ${rate(speed.p50)} · P90 ${rate(speed.p90)}`,
    },
    {
      label: "模型调用次数", hues: ["orange", "red"], icon: "Repeat2", pick: (counts) => counts.calls,
      format: (value) => value?.toLocaleString() ?? "—",
    },
  ];

  return (
    <View style={{ gap: 10 }}>
      {Array.from({ length: Math.ceil(kpis.length / columns) }, (_, row) => (
        <View key={row} style={{ flexDirection: "row", gap: 10 }}>
          {kpis.slice(row * columns, (row + 1) * columns).map((kpi) => {
            const current = kpi.pick(totals);
            const main = hueColor(theme, kpi.hues[0]);
            const secondary = hueColor(theme, kpi.hues[1]);
            return (
              <View
                key={kpi.label}
                style={[
                  {
                    flex: 1,
                    minWidth: 0,
                    borderRadius: 16,
                    padding: 14,
                    gap: 8,
                    borderWidth: 1,
                    borderColor: withAlpha(main, p.dark ? 0.3 : 0.2),
                    overflow: "hidden",
                  },
                  linearGradient(
                    [withAlpha(main, p.dark ? 0.22 : 0.1), withAlpha(secondary, p.dark ? 0.05 : 0.02)],
                    150,
                    p.dark ? theme.colors.surface1 : theme.colors.surface0,
                  ),
                ]}
              >
                <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
                  <IconDisk theme={theme} icon={kpi.icon} hues={kpi.hues} size={26} />
                  <Text numberOfLines={1} style={[minor(theme), { flex: 1, fontWeight: "600" }]}>{kpi.label}</Text>
                  <DeltaChip theme={theme} current={current} previous={kpi.pick(previous)} />
                </View>
                <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
                  <Text
                    numberOfLines={1}
                    adjustsFontSizeToFit
                    style={[
                      figure(theme),
                      { flex: 1, fontSize: width < 400 ? 20 : 25, lineHeight: width < 400 ? 26 : 31, fontWeight: "800" },
                    ]}
                  >
                    {kpi.format(current)}
                  </Text>
                  {kpi.ring && (
                    <Ring size={32} stroke={3.5} color={main} track={p.track} progress={current ?? 0} />
                  )}
                </View>
                {kpi.sub && <Text numberOfLines={1} style={minor(theme)}>{kpi.sub}</Text>}
                <Sparkline
                  values={recent.map((day) => day ? kpi.pick(day) : null)}
                  color={main}
                  muted={p.track}
                  height={24}
                />
              </View>
            );
          })}
          {Array.from({ length: Math.max(0, (row + 1) * columns - kpis.length) }, (_, index) => (
            <View key={index} style={{ flex: 1 }} />
          ))}
        </View>
      ))}
    </View>
  );
}

function Legend({ theme, items }: { theme: PluginTheme; items: readonly { label: string; color: string }[] }) {
  return (
    <View style={styles.wrap}>
      {items.map(({ label, color }) => (
        <View key={label} style={styles.heading}>
          <View style={[styles.dot, { backgroundColor: color }]} />
          <Text style={minor(theme)}>{label}</Text>
        </View>
      ))}
    </View>
  );
}

export function DailyTrendCard({ theme, tokenStats }: StatsProps) {
  const [mode, setMode] = useState<(typeof TREND_MODES)[number]["key"]>("total");
  const palette = tokenPalette(theme);
  const stack = mode === "total" || mode === "noncached";
  const parts = mode === "noncached" ? palette.filter(({ key }) => key === "input" || key === "output") : palette;
  const lineColor = mode === "speed" ? palette[2].color : palette[3].color;
  const averageColor = createLiveSpeedPalette(theme).trendAverage;
  const daily = useMemo(
    () => [...tokenStats.daily].filter(({ day }) => day >= tokenStats.from && day <= tokenStats.to)
      .sort((a, b) => a.day.localeCompare(b.day)),
    [tokenStats.daily, tokenStats.from, tokenStats.to],
  );
  const points = daily.map((day) => ({
    label: day.day.slice(5).replace("-", "/"),
    detail: day.day.replace(/-/g, "/"),
    value: mode === "speed" ? outputSpeed(day) : day.output,
    parts: parts.map(({ key }) => day[key]),
  }));

  return (
    <SectionCard theme={theme} title="每日用量趋势" icon="BarChart3" accent={hueColor(theme, "amber")} accentEnd={hueColor(theme, "orange")}>
      <View style={[styles.wrap, { gap: 4 }]}>
        {TREND_MODES.map(({ key, label }) => (
          <Pressable
            key={key}
            accessibilityRole="button"
            accessibilityState={{ selected: key === mode }}
            onPress={() => setMode(key)}
            style={({ pressed }) => [styles.control, {
              backgroundColor: pressed || key === mode ? theme.colors.surface2 : "transparent",
              borderColor: key === mode ? theme.colors.border : "transparent",
            }]}
          >
            <Text style={[key === mode ? figure(theme) : minor(theme), { fontSize: 12 }]}>{label}</Text>
          </Pressable>
        ))}
      </View>
      <Legend theme={theme} items={stack ? parts : [
        { label: mode === "speed" ? "↓ 输出速率（tok/s）" : "↓ 输出 Token", color: lineColor },
        { label: "7 日移动平均", color: averageColor },
      ]} />
      {stack ? (
        <StackedColumns key={mode} theme={theme} columns={points}
          colors={parts.map(({ color }) => color)} names={parts.map(({ label }) => label)} />
      ) : (
        <TrendChart key={mode} theme={theme} points={points} mode="line"
          color={lineColor} lineColor={averageColor} format={mode === "speed" ? formatRate : formatTokens} />
      )}
      {mode === "speed" && !points.some(({ value }) => value !== null) && (
        <Text style={minor(theme)}>此区间暂无可计算速率的调用。</Text>
      )}
    </SectionCard>
  );
}

export function TokenCompositionCard({ theme, counts }: { theme: PluginTheme; counts: TokenCounts }) {
  const p = createLiveSpeedPalette(theme);
  const palette = tokenPalette(theme);
  const hit = cacheHitRate(counts);
  const total = tokenTotal(counts);
  return (
    <SectionCard theme={theme} title="Token 构成" icon="PieChart" accent={hueColor(theme, "green")} accentEnd={hueColor(theme, "teal")}>
      <View style={[styles.wrap, { alignItems: "center", justifyContent: "center", gap: 18 }]}>
        <Donut
          size={130} stroke={15} gap={3} track={p.track}
          segments={palette.map(({ key, color }) => ({ color, value: counts[key] }))}
        >
          <Text style={[figure(theme), { fontSize: 22, fontWeight: "900" }]}>{percent(hit)}</Text>
          <Text style={minor(theme)}>缓存命中率</Text>
        </Donut>
        <View style={{ flexGrow: 1, flexBasis: 156, gap: 8 }}>
          {palette.map(({ key, label, color }) => (
            <View key={key} style={styles.heading}>
              <View style={[styles.dot, { backgroundColor: color }]} />
              <Text style={[minor(theme), { flex: 1 }]}>{label}</Text>
              <Text style={figure(theme)}>{formatTokens(counts[key])}</Text>
              <Text style={[minor(theme), { minWidth: 38, textAlign: "right" }]}>
                {percent(share(counts[key], total))}
              </Text>
            </View>
          ))}
        </View>
      </View>
      <Text style={minor(theme)}>
        {hit === null ? "该范围暂无输入 Token。" : `每 100 个输入 Token 中约 ${Math.round(hit * 100)} 个命中缓存。`}
      </Text>
    </SectionCard>
  );
}

const VENDOR_LABELS: Readonly<Record<string, string>> = {
  anthropic: "Anthropic", google: "Google", openai: "OpenAI", xai: "xAI",
  deepseek: "DeepSeek", qwen: "Qwen", moonshot: "Moonshot",
};

function rankTitle(row: TokenRow, kind: BreakdownKind) {
  if (row.key === TOKEN_UNMATCHED) return "未关联 Paseo 会话";
  if (row.key === TOKEN_OTHER) return "其他";
  if (kind === "sources" && Object.hasOwn(TOKEN_SOURCE_LABELS, row.key)) {
    return TOKEN_SOURCE_LABELS[row.key as keyof typeof TOKEN_SOURCE_LABELS];
  }
  return row.label || row.key;
}

export function BreakdownCard({ theme, title, icon, accentColor, rows, kind, total, defaultLimit = 6 }: {
  theme: PluginTheme;
  title: string;
  icon: string;
  accentColor: string;
  rows: readonly TokenRow[];
  kind: BreakdownKind;
  total: number;
  defaultLimit?: number;
}) {
  const [expanded, setExpanded] = useState(false);
  const ordered = useMemo(() => [...rows].sort((a, b) => tokenTotal(b) - tokenTotal(a)), [rows]);
  const maxRow = Math.max(1, ...ordered.map(tokenTotal));
  const p = createLiveSpeedPalette(theme);
  const palette = tokenPalette(theme);
  const dark = p.dark;
  const visible = expanded ? ordered : ordered.slice(0, defaultLimit);

  return (
    <SectionCard theme={theme} title={title} icon={icon} accent={accentColor}>
      {kind === "sources" && (
        <Text style={minor(theme)}>
          按 {Object.values(TOKEN_SOURCE_LABELS).join("、")} 原生日志归类。
        </Text>
      )}
      {kind === "providers" && <Text style={minor(theme)}>按你在 Paseo 中配置的 Provider 归类。</Text>}
      {rows.length ? <Legend theme={theme} items={palette} /> : <Text style={minor(theme)}>该范围暂无用量。</Text>}
      {visible.map((row, index) => {
        const value = tokenTotal(row);
        const name = rankTitle(row, kind);
        const branding = (kind === "sources" || kind === "providers") && row.key !== TOKEN_UNMATCHED && row.key !== TOKEN_OTHER;
        const color = branding ? providerColor(row.key, dark) : accentColor;
        const vendor = row.vendor ? VENDOR_LABELS[row.vendor] ?? row.vendor : null;
        const subtitle = [
          vendor,
          `${row.sessions.toLocaleString()} 个会话`,
          row.lastAt === null ? null : `最近 ${new Date(row.lastAt).toLocaleDateString("zh-CN")}`,
        ].filter(Boolean).join(" · ");

        return (
          <View key={row.key} style={[styles.rankRow, { borderColor: p.divider }]}>
            <View style={styles.rankHeader}>
              <Text style={[minor(theme), styles.rankNumber, index < 3 ? { color } : null]}>{index + 1}</Text>
              <View style={[styles.rankMark, { backgroundColor: withAlpha(color, dark ? 0.17 : 0.10) }]}>
                {branding ? <ProviderIcon provider={row.key} color={color} size={14} /> :
                  <View style={[styles.dot, { backgroundColor: color }]} />}
              </View>
              <View style={styles.rankName}>
                <Text numberOfLines={2} style={figure(theme)}>{name}</Text>
                <Text style={minor(theme)}>{subtitle}</Text>
              </View>
              <View style={styles.rankValue}>
                <Text style={figure(theme)}>{formatTokens(value)}</Text>
                <Text style={minor(theme)}>{percent(share(value, total))}</Text>
              </View>
            </View>
            <View style={{ width: `${Math.max(4, (value / maxRow) * 100)}%` }}>
              <CompositionBar track={p.track} height={7}
                segments={palette.map(({ key, color: partColor }) => ({ key, color: partColor, value: row[key] }))} />
            </View>
            <Text style={minor(theme)}>
              ↓ 输出 {formatTokens(row.output)} · 命中率 {percent(cacheHitRate(row))} · ↓ 速率 {rate(outputSpeed(row))} · 调用 {row.calls.toLocaleString()}
            </Text>
          </View>
        );
      })}
      {rows.length > defaultLimit && (
        <Pressable accessibilityRole="button" accessibilityState={{ expanded }}
          onPress={() => setExpanded(!expanded)}
          style={({ pressed }) => [styles.control, styles.expand, {
            borderColor: theme.colors.border, backgroundColor: pressed ? theme.colors.surface2 : "transparent",
          }]}
        >
          <Text style={figure(theme)}>{expanded ? "收起" : `展开全部（${rows.length}）`}</Text>
          <Icon name={expanded ? "ChevronUp" : "ChevronDown"} size={14} color={accentColor} />
        </Pressable>
      )}
    </SectionCard>
  );
}

export function TopSessionsCard({ theme, tokenStats, onOpenAgent }: StatsProps & {
  onOpenAgent?: (agentId: string) => void;
}) {
  const ordered = useMemo(
    () => [...tokenStats.sessions].sort((a, b) => tokenTotal(b) - tokenTotal(a)).slice(0, 20),
    [tokenStats.sessions],
  );
  const total = tokenTotal(tokenStats.totals);
  const p = createLiveSpeedPalette(theme);
  const accent = hueColor(theme, "red");
  return (
    <SectionCard theme={theme} title="用量最高的 20 个会话" icon="Flame" accent={accent} accentEnd={hueColor(theme, "pink")}>
      {!ordered.length && <Text style={minor(theme)}>该范围暂无会话。</Text>}
      {ordered.map((session, index) => {
        const { agentId } = session;
        const open = agentId && onOpenAgent ? () => onOpenAgent(agentId) : undefined;
        const value = tokenTotal(session);
        const title = session.title || `${providerDisplayName(session.source)} 会话`;
        const subtitle = [
          session.project || "未知项目", session.model || "未知模型",
          `子代理调用 ${session.subagentCalls.toLocaleString()} 次`, localStamp(session.lastAt, tokenStats),
        ].join(" · ");
        const content = (
          <>
            <View style={styles.rankHeader}>
              <Text style={[minor(theme), styles.rankNumber]}>{index + 1}</Text>
              <View style={styles.rankName}>
                <Text numberOfLines={2} style={figure(theme)}>{title}</Text>
                <Text style={minor(theme)}>{subtitle}</Text>
              </View>
              <View style={styles.rankValue}>
                <Text style={figure(theme)}>{formatTokens(value)}</Text>
                <Text style={minor(theme)}>{percent(share(value, total))}</Text>
              </View>
              {open && <Icon name="ChevronRight" size={14} color={accent} />}
            </View>
            <InlineBar color={accent} track={p.track} value={value} max={total} />
          </>
        );
        const key = `${session.source}:${session.sessionId}`;
        const style = [styles.rankRow, { borderColor: p.divider }];
        return open ? (
          <Pressable key={key} accessibilityRole="button" accessibilityHint="打开 Paseo 会话"
            onPress={open} style={({ pressed }) => [...style, { opacity: pressed ? 0.7 : 1 }]}>
            {content}
          </Pressable>
        ) : <View key={key} style={style}>{content}</View>;
      })}
    </SectionCard>
  );
}

export function HoursAndRecordsCard({ theme, tokenStats }: StatsProps) {
  const { hours, records } = tokenStats;
  const p = createLiveSpeedPalette(theme);
  const dark = p.dark;
  const accent = hueColor(theme, "violet");
  const peak = Math.max(...hours);
  const peakIndex = peak > 0 ? hours.indexOf(peak) : undefined;
  const hour = (value: number) => `${String(value).padStart(2, "0")}:00`;
  const recordItems = [
    {
      title: "最忙的一天", icon: "CalendarDays", hues: ["amber", "orange"] as const,
      value: records.peakDay ? `${formatTokens(records.peakDay.total)} Token` : "—",
      detail: records.peakDay?.day.replace(/-/g, "/"),
    },
    {
      title: "最快单次调用", icon: "Zap", hues: ["cyan", "blue"] as const,
      value: rate(records.fastest?.tps ?? null),
      detail: records.fastest && [
        records.fastest.model, `↓ ${formatTokens(records.fastest.output)} Token`, localStamp(records.fastest.at, tokenStats),
      ].filter(Boolean).join(" · "),
    },
    {
      title: "最长单次输出", icon: "FileText", hues: ["pink", "fuchsia"] as const,
      value: records.biggest ? `↓ ${formatTokens(records.biggest.output)} Token` : "—",
      detail: records.biggest && [records.biggest.model, localStamp(records.biggest.at, tokenStats)].filter(Boolean).join(" · "),
    },
  ];
  const columns = hours.map((value, index) => ({
    label: String(index).padStart(2, "0"),
    detail: `${hour(index)}–${hour(index + 1)}`,
    parts: index === peakIndex ? [0, value] : [value, 0],
  }));

  return (
    <SectionCard theme={theme} title="24 小时分布与纪录" icon="Clock" accent={accent} accentEnd={hueColor(theme, "blue")}>
      <Text style={minor(theme)}>
        所选范围 · 本地小时{tokenStats.timeZone ? `（${tokenStats.timeZone}）` : ""}
        {peakIndex !== undefined ? ` · 峰值 ${hour(peakIndex)}–${hour(peakIndex + 1)} · ${formatTokens(peak)} Token` : ""}
      </Text>
      <StackedColumns theme={theme} height={104} highlight={peakIndex}
        columns={columns} colors={[withAlpha(accent, dark ? 0.55 : 0.45), accent]} />
      <View style={styles.wrap}>
        {recordItems.map(({ title, icon, hues, value, detail }) => (
          <View key={title} style={{
            flexGrow: 1, flexBasis: 160, flexDirection: "row", alignItems: "center", gap: 10, padding: 10, borderRadius: 12, backgroundColor: theme.colors.surface2,
          }}>
            <IconDisk theme={theme} icon={icon} hues={hues} size={30} />
            <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
              <Text numberOfLines={1} style={minor(theme)}>{title}</Text>
              <Text numberOfLines={1} style={figure(theme)}>{value}</Text>
              {detail && <Text numberOfLines={1} style={minor(theme)}>{detail}</Text>}
            </View>
          </View>
        ))}
      </View>
    </SectionCard>
  );
}

export function BackfillProgress({ theme, tokenStats }: StatsProps) {
  const { backfill } = tokenStats.coverage;
  const scanning = backfill.status === "scanning";
  if (!scanning) return null;

  const p = createLiveSpeedPalette(theme);
  const amber = hueColor(theme, "amber");
  const pink = hueColor(theme, "pink");
  const byteProgress = backfill.bytes > 0 ? Math.min(1, backfill.bytesDone / backfill.bytes) : 0;
  const progressLabel = percent(byteProgress);
  return (
    <View
      style={{
        gap: 6,
        padding: 12,
        borderRadius: 12,
        backgroundColor: hueColor(theme, "amber", "soft"),
        borderWidth: 1,
        borderColor: hueColor(theme, "amber", "line"),
      }}
    >
      <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
        <Icon name="Clock" size={16} color={amber} />
        <Text accessibilityRole="header" style={[figure(theme), { flex: 1, fontSize: 13 }]}>
          正在导入历史日志 · {progressLabel}
        </Text>
        <Text style={minor(theme)}>
          {backfill.filesDone.toLocaleString("zh-CN")} / {backfill.files.toLocaleString("zh-CN")} 文件
        </Text>
      </View>
      <View
        accessibilityRole="progressbar"
        accessibilityLabel="历史日志回填"
        accessibilityValue={{ min: 0, max: 100, now: Math.round(byteProgress * 100), text: progressLabel }}
        style={{ height: 6, borderRadius: 3, backgroundColor: p.track, overflow: "hidden" }}
      >
        <View
          style={[
            { height: 6, width: `${Math.max(3, byteProgress * 100)}%`, borderRadius: 3 },
            linearGradient([amber, pink], 90, amber),
          ]}
        />
      </View>
      <Text style={[minor(theme), { fontSize: 11 }]}>导入过程中统计数值会持续增长，完成后自动缓存。</Text>
    </View>
  );
}

export function CoverageFooter({ theme, tokenStats }: StatsProps) {
  const { backfill, earliestAt, roots } = tokenStats.coverage;
  const empty = backfill.status === "empty";
  const rootCounts = new Map<string, number>();
  for (const { source, archived, files } of roots) {
    if (files <= 0) continue;
    const label = `${TOKEN_SOURCE_LABELS[source]}${archived ? "（归档）" : ""}`;
    rootCounts.set(label, (rootCounts.get(label) ?? 0) + files);
  }
  const failedRoots = roots.filter(({ error }) => error !== null).length;
  const sources = [
    ...(empty ? ["未在本机扫描到可用日志目录或文件"] : [...rootCounts].map(([label, files]) => `${label} ${files.toLocaleString("zh-CN")} 个日志`)),
    failedRoots ? `${failedRoots} 个日志目录读取失败` : null,
    earliestAt === null ? null : `最早 ${localStamp(earliestAt, tokenStats, true)}`,
    `Paseo 会话占 ${percent(tokenStats.paseoShare)}`,
  ].filter(Boolean).join(" · ");
  return (
    <View style={{ gap: 6, paddingVertical: 4 }}>
      <Text style={[minor(theme), { textAlign: "center" }]}>{sources}</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  card: { borderRadius: 16, borderWidth: 1, padding: 16, gap: 14, minWidth: 0 },
  heading: { flexDirection: "row", alignItems: "center", gap: 8 },
  headingText: { fontSize: 16, fontWeight: "700", flexShrink: 1 },
  minor: { fontSize: 12, fontVariant: ["tabular-nums"] },
  figure: { fontSize: 14, fontWeight: "700", fontVariant: ["tabular-nums"] },
  wrap: { flexDirection: "row", flexWrap: "wrap", gap: 8 },
  tile: { flex: 1, padding: 12, gap: 8 },
  dot: { width: 9, height: 9, borderRadius: 4.5 },
  control: {
    borderWidth: 1, minHeight: CONTROL_HEIGHT, borderRadius: 9, paddingHorizontal: 10,
    justifyContent: "center", alignItems: "center",
  },
  rankRow: { borderBottomWidth: 1, paddingVertical: 10, gap: 6 },
  rankHeader: { flexDirection: "row", alignItems: "center", gap: 8 },
  rankNumber: { width: 22, textAlign: "center", fontWeight: "800" },
  rankMark: { width: 22, height: 22, borderRadius: 6, alignItems: "center", justifyContent: "center" },
  rankName: { flex: 1, minWidth: 0, gap: 2 },
  rankValue: { alignItems: "flex-end", gap: 2 },
  expand: { flexDirection: "row", alignSelf: "center", gap: 6 },
});
