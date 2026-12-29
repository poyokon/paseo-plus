import { localTime } from "../observatory/local-time";
import { t } from "../../shared/stats-text";
import { Ping } from "./live-rate";
import { Badge, IconButton, aria, gradient, hue, isDarkTheme, relativeTime, radius, withAlpha, type Hue } from "../observatory/kit";
import { vendorOf } from "../../shared/observatory-stats";
import { vendorHue, trackFor } from "../observatory/stats-common";
import { currentReading, windowReset, type QuotaTone } from "../../shared/quota";

import { Card } from "../observatory/charts";
import { Button } from "../ui/primitives";
import type { PluginTheme } from "@getpaseo/plugin";
import { Icon } from "@getpaseo/plugin/client/ui";
import { useEffect, useState } from "react";
import { Text, View } from "react-native";
import type { QuotaSnapshot, QuotaWindow } from "../../shared/quota";
import { formatClock } from "./format";
import type { MergedQuotaAccount, MergedQuotaSnapshot } from "./multi-host";

type QuotaCardProps = {
  theme: PluginTheme;
  compact: boolean;
  snapshot?: MergedQuotaSnapshot | QuotaSnapshot | null;
  loading: boolean;
  showHostBadge?: boolean;
  onRefresh: () => void;
};

function timeLeft(ms: number) {
  const minutes = Math.max(1, Math.ceil(ms / 60000));
  const hours = Math.floor(minutes / 60);
  if (!hours) return minutes + " 分钟";
  if (hours < 24) return hours + " 小时" + (minutes % 60 ? " " + minutes % 60 + " 分" : "");
  return Math.floor(hours / 24) + " 天" + (hours % 24 ? " " + hours % 24 + " 小时" : "");
}

function when(at: number, now: number) {
  const d = new Date(at);
  if (d.toDateString() === new Date(now).toDateString()) return formatClock(at);
  const tomorrow = new Date(now);
  tomorrow.setDate(tomorrow.getDate() + 1);
  return (d.toDateString() === tomorrow.toDateString() ? "明天" : localTime(d, "day")) + " " + formatClock(at);
}

function prediction(q: QuotaWindow, now: number) {
  if ((q.usedPct ?? 0) >= 100) return "已用完";
  const method = (q.durationMs ?? 0) > 86400000 ? "按本周节奏" : "按当前速度";
  if (q.projectedDepleteAt !== null) return method + (q.projectedDepleteAt <= now ?
    "推算可能已经用完" : " " + when(q.projectedDepleteAt, now) + " 用完");
  if (q.projectedPct !== null) return method + "，重置时约 " + Math.round(q.projectedPct) + "%";
  return null;
}

function windowLabel(quota: QuotaWindow): string {
  const period = quota.id.split(":").at(-1);
  const label = quota.label
    .replace(/\b(?:5\s*(?:hours?|hrs?|h)|five.hour)\b/i, "5 小时")
    .replace(/\b(?:weekly|7\s*(?:days?|d))\b/i, "7 天");
  if (label) return label;
  if (period === "five_hour" || period === "18000s") return "5 小时";
  if (period === "weekly" || period === "604800s") return "7 天";
  return "额度窗口";
}


const toneHues: Record<QuotaTone, Hue> = { ok: "green", warning: "amber", danger: "red", neutral: "gray" };
const toneStops: Record<QuotaTone, readonly [Hue, Hue]> = { ok: ["teal", "green"], warning: ["amber", "orange"], danger: ["orange", "red"], neutral: ["gray", "gray"] };
function QuotaBar({ theme, quota, reset, stale }: { theme: PluginTheme; quota: QuotaWindow; reset: boolean; stale: boolean }) {
  const used = Math.min(100, Math.max(0, quota.usedPct ?? 0)), tone: QuotaTone = reset ? "neutral" : quota.tone;
  const pace = reset ? null : quota.pace, ahead = pace !== null && quota.ahead && !stale;
  const marker = <View style={{ width: 4, height: 18, alignItems: "center" }}>
    {ahead ? <View style={{ position: "absolute", top: -2, width: 10, height: 22 }}><Ping size={14} color={hue(theme, "red")} /></View> : null}
    <View style={{ width: 4, height: 18, borderRadius: 2, borderWidth: 1, borderColor: isDarkTheme(theme) ? theme.colors.surface1 : theme.colors.surface0, backgroundColor: ahead ? hue(theme, "red") : theme.colors.foreground }} />
  </View>;
  const label = t("已用 {value1}%{value2}", { value1: Math.round(used), value2: pace !== null ? t("，节奏刻度 {value1}%{value2}", { value1: Math.round(pace * 100), value2: ahead ? "，超前于节奏" : "" }) : "" });
  return <View accessibilityRole="progressbar" accessibilityLabel={label} {...aria({ valuenow: String(Math.round(used)), valuemin: "0", valuemax: "100" })} style={{ height: 18, justifyContent: "center" }}>
    <View style={{ height: 10, borderRadius: 5, backgroundColor: trackFor(theme), overflow: "hidden" }}>
      {used > 0 ? <View style={[{ width: `${Math.max(2, used)}%`, height: 10, borderRadius: 5, opacity: reset ? 0.35 : 1 }, gradient(theme, toneStops[tone], { angle: 90 })]} /> : null}
    </View>
    {pace !== null ? <View style={{ position: "absolute", top: 0, left: `${pace * 100}%`, marginLeft: -2 }}>{marker}</View> : null}
  </View>;
}

function Dots({ from, to, color, size = 2.5, spacing = 6 }: { from: [number, number]; to: [number, number]; color: string; size?: number; spacing?: number }) {
  const length = Math.hypot(to[0] - from[0], to[1] - from[1]), count = Math.max(2, Math.floor(length / spacing));
  return <>{Array.from({ length: count }, (_, index) => { const t = index / (count - 1); return <View key={index} style={{ position: "absolute", width: size, height: size, borderRadius: size / 2, backgroundColor: color,
    left: from[0] + (to[0] - from[0]) * t - size / 2, bottom: from[1] + (to[1] - from[1]) * t - size / 2 }} />; })}</>;
}

function QuotaSpark({ theme, quota, now, width, live, stale, height = 54 }: { theme: PluginTheme; quota: QuotaWindow; now: number; width: number; live: boolean; stale: boolean; height?: number }) {
  const [from, to] = quota.span, range = Math.max(1, to - from), plot = height - 4;
  const tone: QuotaTone = live ? quota.tone : "neutral", color = hue(theme, toneHues[tone]), alarm = live && !stale && quota.alarm, red = hue(theme, "red");
  const x = (at: number) => Math.min(width, Math.max(0, (at - from) / range * width)), y = (pct: number) => Math.min(1, Math.max(0, pct / 100)) * plot;
  const points = quota.history.map(({ at, pct }, i, series) => [at, pct, i > 0 && at - series[i-1].at > Math.max(900_000, range / 30)] as const), last = points.at(-1);
  const ends = points.map(([at], index) => { const next = points[index + 1]; return next && !next[2] ? x(next[0]) : index === points.length - 1 && live && !stale ? Math.max(x(at) + 2, x(Math.min(now, to))) : x(at) + 2; });
  const tip: [number, number] | null = last ? [ends.at(-1)!, y(last[1])] : null;
  const target: [number, number] | null = !live ? null : quota.projectedDepleteAt !== null
    ? [x(quota.projectedDepleteAt), y(100)] : quota.projectedPct !== null ? [width, y(quota.projectedPct)] : null;
  return <View accessibilityElementsHidden importantForAccessibility="no-hide-descendants" style={{ width, height }}>
    <View style={{ position: "absolute", left: 0, top: 0, width, height, borderRadius: radius.md, backgroundColor: withAlpha(color, isDarkTheme(theme) ? 0.1 : 0.06), overflow: "hidden" }}>
      {quota.durationMs !== null && live ? <Dots from={[0, 0]} to={[width, plot]} color={withAlpha(theme.colors.foregroundMuted, 0.45)} size={2} spacing={7} /> : null}
      {points.map(([at, pct], index) => <View key={at} style={{ position: "absolute", bottom: 0, left: x(at), width: Math.max(2, ends[index]! - x(at)), height: Math.max(2, y(pct)),
        backgroundColor: withAlpha(color, 0.2), borderTopWidth: 2, borderTopColor: color }} />)}
      {live && now >= from && now <= to ? <View style={{ position: "absolute", top: 0, bottom: 0, left: x(now), width: 1, backgroundColor: withAlpha(theme.colors.foregroundMuted, 0.5) }} /> : null}
      {tip && target ? <Dots from={tip} to={target} color={alarm ? red : stale ? withAlpha(theme.colors.foregroundMuted, 0.6) : color} /> : null}
    </View>
    {tip ? <View style={{ position: "absolute", left: tip[0] - 5, bottom: tip[1] - 5, width: 10, height: 10, alignItems: "center", justifyContent: "center" }}>
      <Ping size={10} color={red} active={alarm} /><View style={{ width: 7, height: 7, borderRadius: 4, backgroundColor: alarm ? red : color }} />
    </View> : null}
  </View>;
}

function QuotaWindowRow({ quota, theme, now, compact, current }: {
  quota: QuotaWindow; theme: PluginTheme; now: number; compact: boolean; current: boolean;
}) {
  const reset = windowReset(quota, now);
  const color = reset ? "gray" : toneHues[quota.tone];
  const main = hue(theme, color), dark = isDarkTheme(theme);
  const until = quota.resetsAt === null ? "重置时间未知" : reset ? "已过重置时刻 " + when(quota.resetsAt, now)
    : when(quota.resetsAt, now) + " 重置 · 还有 " + timeLeft(quota.resetsAt - now);
  const forecast = reset ? null : prediction(quota, now);
  const alarm = current && quota.alarm;
  const ink = current ? hue(theme, alarm ? "red" : color, "text") : theme.colors.foregroundMuted;
  return <View style={[{ flexGrow: 1, flexBasis: compact ? "100%" : 330, minWidth: 0, padding: 12, gap: 6,
    borderRadius: 14, borderWidth: 1, borderColor: alarm ? hue(theme,"red","line") : withAlpha(main,dark ? 0.32 : 0.24) },
    gradient(theme, [withAlpha(main,dark ? 0.18 : 0.09), withAlpha(main,dark ? 0.04 : 0.02)], {angle:150})]}>
    <View style={{ flexDirection: "row", alignItems: "center", gap: 12 }}>
      <View style={{ flex: 1, minWidth: 0, gap: 5 }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
          {alarm && <View style={{width:10,height:10}}><Ping size={10} color={hue(theme,"red")}/></View>}
          <Text numberOfLines={1} style={{ flexGrow: 1, flexShrink: 1, color: theme.colors.foreground, fontWeight: "700" }}>{windowLabel(quota)}</Text>
          <Text style={{ fontSize: 22, lineHeight:26, fontWeight: "900", color: reset ? theme.colors.foregroundMuted : hue(theme, color, "text") }}>{quota.usedPct === null ? "—" : Math.round(quota.usedPct) + "%"}</Text>
        </View>
        <QuotaBar theme={theme} quota={quota} reset={reset} stale={!current} />
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>{until}</Text>
        {forecast && <View style={{flexDirection:"row",gap:6,alignItems:"center"}}>
          <Icon name={alarm ? "TriangleAlert" : quota.projectedDepleteAt ? "TrendingUp" : "Gauge"} size={13} color={ink}/>
          <Text style={{flex:1,color:ink,fontSize:12,lineHeight:17,fontWeight:alarm ? "800" : "600"}}>
            {!current && "据 " + formatClock(quota.readingAt) + " 的读数，"}{forecast}
            {current && <Text style={{color:theme.colors.foregroundMuted}}> · 据 {formatClock(quota.readingAt)} 的读数</Text>}
          </Text>
        </View>}
      </View>
      <QuotaSpark theme={theme} quota={quota} live={!reset} stale={!current} now={now} width={compact ? 92 : 116} />
    </View>
  </View>;
}

function AccountCard({ account, theme, compact, now, showHostBadge = false }: {
  account: MergedQuotaAccount;
  theme: PluginTheme;
  compact: boolean;
  now: number;
  showHostBadge?: boolean;
}) {
  const colors = theme.colors;
  const [expanded, setExpanded] = useState(false);
  const brand = vendorHue(account.providerId==="antigravity" ? "google" : vendorOf(null, account.providerId));
  const stale = account.windows.filter(q => !currentReading(account,q,now));
  const summary = account.windows.filter(q => q.summary || (q.alarm && currentReading(account,q,now)));
  const fold = compact && summary.length > 0 && summary.length < account.windows.length;
  const shown = fold && !expanded ? summary : account.windows;
  const hostLabels = account.hostLabels ?? (account.hostLabel ? [account.hostLabel] : []);
  const hostBadge = hostLabels.slice(0, 2).join(" · ")
    + (hostLabels.length > 2 ? ` +${hostLabels.length - 2}` : "");
  return (
    <View style={{ gap: 8 }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 7, flexWrap: "wrap" }}>
        <View style={[{width:22,height:22,alignItems:"center",justifyContent:"center",borderRadius:7},
          gradient(theme,[brand,brand==="green"?"teal":brand==="orange"?"amber":"violet"])]}>
          <Text style={{fontWeight:"800",fontSize:12,color:"#ffffff"}}>{account.source.charAt(0).toUpperCase()}</Text>
        </View>
        <Text style={{ color: colors.foreground, fontSize: 13, fontWeight: "700", flexShrink: 1 }}>{account.source}</Text>
        {showHostBadge && hostBadge && <Badge theme={theme} tone="blue" icon="Server" label={hostBadge} />}
        {account.maskedAccount && (
          <Text style={{ color: colors.foregroundMuted, fontSize: 12 }}>{account.maskedAccount}</Text>
        )}
        {account.plan && <Badge theme={theme} tone={brand} label={account.plan}/>}
        {account.status !== "available" && <Badge theme={theme} tone="warning" icon="CircleAlert"
          label={account.status === "error" ? "读取失败" : "暂不可用"}/>}
        {!!stale.length && <Badge theme={theme} icon="History" tone="amber"
          label={"读数 "+formatClock(Math.min(...stale.map(q=>q.readingAt)))}/>}
      </View>
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>{shown.map(quota => (
        <QuotaWindowRow key={quota.id} quota={quota} theme={theme} now={now} compact={compact} current={currentReading(account, quota, now)} />
      ))}</View>
      {fold && <Button theme={theme} size="sm" variant="ghost" expanded={expanded} label={expanded ? "收起" : "还有 "+(account.windows.length-summary.length)+" 个窗口"} onPress={() => setExpanded(!expanded)} />}
      {account.windows.length === 0 && (
        <Text style={{ color: colors.foregroundMuted, fontSize: 12 }}>还没有读数</Text>
      )}
    </View>
  );
}

export function QuotaCard({ theme, compact, snapshot, loading, showHostBadge = false, onRefresh }: QuotaCardProps) {
  const [clock, setClock] = useState(Date.now);
  const accounts = (snapshot?.accounts ?? []) as readonly MergedQuotaAccount[];
  const hostErrors = snapshot && "hostErrors" in snapshot ? snapshot.hostErrors : undefined;
  const hasCountdown = accounts.length > 0;
  useEffect(() => {
    if (!hasCountdown) return;
    const timer = setInterval(() => setClock(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, [hasCountdown]);

  const colors = theme.colors;
  const refreshing = loading || snapshot?.refreshing === true;
  const error = snapshot?.error;
  const now = Math.max(clock, Date.now());

  const readings = accounts.flatMap(account => account.windows
    .filter(reading => reading.usedPct !== null)
    .map(reading => ({ reading, current: !error && currentReading(account, reading, now) })));
  const color = readings.some(({ reading, current }) => current && (reading.alarm || reading.tone === "danger")) ? "red"
    : readings.some(({ reading, current }) => !current || reading.tone === "warning") ? "amber"
    : readings.some(({ reading }) => reading.tone === "ok") ? "green" : "blue";

  return (
    <Card theme={theme} title="额度" icon="Gauge" color={color} trailing={
      <View style={{flexDirection:"row",alignItems:"center",gap:6}}>
        <Text style={{color:colors.foregroundMuted,fontSize:12}}>
          {refreshing ? "读取中" : snapshot?.generatedAt ? relativeTime(snapshot.generatedAt,now)+"更新" : ""}
        </Text>
        <IconButton theme={theme} size="sm" label={error?"重试":"刷新"} icon="RefreshCw" onPress={onRefresh} disabled={refreshing}/>
      </View>
    }>
      {!!error && <Text style={{color:colors.statusWarning,fontSize:12}}>
        {accounts.length ? "额度同步失败，显示的是上次结果：" : "额度暂时读不到："}{error}
      </Text>}
      {!error && !!hostErrors?.length && <Text style={{color:colors.statusWarning,fontSize:12}}>
        部分主机额度同步失败：{hostErrors.map(item => `${item.hostLabel}（${item.error}）`).join("；")}
      </Text>}
      {accounts.length === 0 && !error && !hostErrors?.length && (
        <Text style={{ color: colors.foregroundMuted, fontSize: 12 }}>
          {refreshing ? "正在读取额度…" : "宿主还没有可读的额度：在这台主机上登录 Claude Code、Codex 等之后会出现在这里。"}
        </Text>
      )}
      {accounts.length > 0 && (
        <View style={{ gap: 14 }}>
          {accounts.map(account => (
            <AccountCard key={account.key} account={error ? { ...account, status: "error" } : account} theme={theme} compact={compact} now={now} showHostBadge={showHostBadge} />
          ))}
        </View>
      )}
    </Card>
  );
}
