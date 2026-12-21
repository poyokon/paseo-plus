import { t } from "../../shared/stats-text";
import type { ReactNode } from "react";
import { Text, View } from "react-native";
import type { PluginTheme } from "@getpaseo/plugin";
import { Icon } from "@getpaseo/plugin/client/ui";
import { TOKEN_STATS_RANGES, type TokenStatsRange } from "../../shared/token-stats";
import { IconButton, InfoButton, Segmented, Spacer, fontSize, isDarkTheme, radius, relativeTime, space, withAlpha } from "./kit";

const rangeOptions = TOKEN_STATS_RANGES.map(value => ({ value, label: `${parseInt(value, 10)} 天` }));

export function StatsHeader({ onRefresh, loading, theme, compact, range, onRange, extra, generatedAt, info, infoTitle }: {
  theme: PluginTheme; compact: boolean; range: TokenStatsRange; onRange: (range: TokenStatsRange) => void; extra?: ReactNode;
  onRefresh: () => void; loading: boolean; generatedAt?: string; info: readonly string[]; infoTitle: string;
}) {
  return <View style={{ flexDirection: "row", alignItems: "center", gap: compact ? 3 : space.sm, flexWrap: "wrap" }}>
    <Segmented theme={theme} size="sm" value={range} onChange={onRange} accessibilityLabel="统计范围" options={rangeOptions} />
    <IconButton theme={theme} icon="RefreshCw" size="sm" label={loading ? "刷新中" : "刷新"} disabled={loading} onPress={onRefresh} />
    <Spacer />
    {generatedAt ? <Text style={{ color: theme.colors.foregroundMuted, fontSize: fontSize.meta }}>{compact ? new Date(generatedAt).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit" }) : t("更新于 {value1}", { value1: relativeTime(generatedAt) })}</Text> : null}
    <InfoButton theme={theme} title={infoTitle} lines={info} />
    {extra}
  </View>;
}

export function GlassPill({ label, value, icon }: { label: string; value?: string | number; icon?: string }) {
  const body = <>
    {icon ? <Icon name={icon} size={13} color="#ffffff" /> : null}
    <Text style={{ color: "#ffffff", fontSize: fontSize.small, fontWeight: "600" }}>{label}</Text>
    {value !== undefined ? <Text style={{ color: "#ffffff", fontSize: fontSize.small, fontWeight: "800", fontVariant: ["tabular-nums"] }}>{value}</Text> : null}
  </>;
  const style = { flexDirection: "row" as const, alignItems: "center" as const, gap: 5, minHeight: 30, paddingHorizontal: 11, borderRadius: radius.full, backgroundColor: withAlpha("#ffffff", 0.18), borderWidth: 1, borderColor: withAlpha("#ffffff", 0.28) };
  return <View style={style}>{body}</View>;
}

export const trackFor = (theme: PluginTheme) => isDarkTheme(theme) ? withAlpha("#ffffff", 0.08) : withAlpha("#000000", 0.06);
