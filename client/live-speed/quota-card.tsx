import { quotaRisk, quotaSummary } from "./quota-summary";
import { Badge, Button, SectionHeader, row } from "../ui/primitives";
import type { PluginTheme } from "@getpaseo/plugin";
import { Icon, ProviderIcon } from "@getpaseo/plugin/client/ui";
import { useEffect, useState } from "react";
import { Text, View } from "react-native";
import type { QuotaAccount, QuotaSnapshot, QuotaWindow } from "../../shared/quota";
import { formatRate, providerColor } from "./format";
import { createLiveSpeedPalette, type LiveSpeedPalette } from "./palette";

type QuotaCardProps = {
  theme: PluginTheme;
  compact: boolean;
  snapshot?: QuotaSnapshot | null;
  loading: boolean;
  onRefresh: () => void;
};

const statusLabels: Record<QuotaAccount["status"], string> = {
  available: "可用",
  unavailable: "不可用",
  error: "读取失败",
};

function timeLeft(ms: number): string {
  const minutes = Math.max(1, Math.ceil(ms / 60_000));
  if (minutes < 60) return `${minutes} 分钟`;
  if (minutes < 1440) return `${formatRate(minutes / 60)} 小时`;
  return `${formatRate(minutes / 1440)} 天`;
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

function QuotaWindowRow({ quota, theme, now, palette }: {
  quota: QuotaWindow;
  theme: PluginTheme;
  now: number;
  palette: LiveSpeedPalette;
}) {
  const { usedPct, resetsAt, projectedDepleteAt, history } = quota;
  const colors = theme.colors;
  const danger = palette.danger;
  const warning = palette.warning;
  const normal = palette.positive;
  const risk = quotaRisk(quota);
  const color = risk ? danger : usedPct === null ? colors.foregroundMuted : usedPct >= 75 ? warning : normal;
  const usedLabel = usedPct === null ? "用量未知" : `已用 ${formatRate(usedPct)}%`;
  const label = windowLabel(quota);
  const untilReset = resetsAt === null ? null : resetsAt - now;
  const untilDeplete = projectedDepleteAt === null ? null : projectedDepleteAt - now;
  const depletion = untilDeplete === null || untilReset === null || untilReset <= 0 || untilDeplete >= untilReset
    ? null
    : untilDeplete > 0
      ? `按当前速率预计 ${timeLeft(untilDeplete)}后耗尽`
      : "按上次采样速率预计已耗尽，请刷新确认";

  return (
    <View style={{ gap: 5, borderTopWidth: 1, borderTopColor: palette.divider, paddingTop: 8 }}>
      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: 6 }}>
        <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", flexShrink: 1, gap: 6 }}>
          <Text style={{ color: colors.foreground, flexShrink: 1, fontSize: 12, fontWeight: "600" }}>{label}</Text>
          {risk && <Badge theme={theme} label={risk} tone="danger" />}
        </View>
        <Text style={{ color, fontSize: 12, fontVariant: ["tabular-nums"], marginLeft: "auto" }}>{usedLabel}</Text>
      </View>
      <View
        accessibilityRole={usedPct === null ? undefined : "progressbar"}
        accessibilityLabel={`${label}，${usedLabel}`}
        accessibilityValue={usedPct === null ? undefined : { min: 0, max: 100, now: Math.min(100, Math.round(usedPct)), text: usedLabel }}
        style={{ height: 5, borderRadius: 3, overflow: "hidden", backgroundColor: palette.track }}
      >
        {usedPct !== null && (
          <View style={{ height: "100%", width: `${Math.min(100, usedPct)}%`, borderRadius: 3, backgroundColor: color }} />
        )}
      </View>
      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
        <Text style={{ color: colors.foregroundMuted, fontSize: 12, flexShrink: 1 }}>
          {untilReset === null ? "重置时间未知" : untilReset > 0 ? `${timeLeft(untilReset)}后重置` : "已到重置时间，等待下次采样"}
        </Text>
        {history.length >= 2 && (
          <View
            accessible
            accessibilityLabel={`用量走势，${history.length} 个采样点`}
            style={{
              flexDirection: "row", alignItems: "flex-end", gap: history.length > 30 ? 0.5 : 1,
              height: 16, width: 88,
            }}
          >
            {history.map(({ at, pct }, index) => (
              <View key={`${at}-${index}`} style={{
                flex: 1, height: Math.max(1, Math.min(100, pct) * 0.16), borderRadius: 1,
                backgroundColor: color, opacity: 0.38 + 0.52 * index / (history.length - 1),
              }} />
            ))}
          </View>
        )}
      </View>
      {depletion && (
        <View style={{
          flexDirection: "row", alignItems: "center", gap: 5,
          padding: 6, borderRadius: 6, backgroundColor: palette.dangerSoft,
        }}>
          <Icon name="TriangleAlert" size={12} color={danger} />
          <Text style={{ color: danger, fontSize: 12, flexShrink: 1 }}>{depletion}</Text>
        </View>
      )}
    </View>
  );
}

function AccountCard({ account, theme, compact, now, palette }: {
  account: QuotaAccount;
  theme: PluginTheme;
  compact: boolean;
  now: number;
  palette: LiveSpeedPalette;
}) {
  const colors = theme.colors;
  const statusColor = account.status === "available" ? palette.positive
    : account.status === "error" ? palette.danger : colors.foregroundMuted;
  const atRisk = account.windows.some((quota) => quotaRisk(quota) !== null);
  return (
    <View style={{
      flexGrow: compact ? 0 : 1, flexBasis: compact ? "auto" : 275, minWidth: 0,
      borderRadius: 8,
      borderLeftWidth: atRisk ? 3 : 1,
      borderLeftColor: atRisk ? palette.danger : palette.divider,
      backgroundColor: colors.surface0, padding: compact ? 12 : 14, gap: 8,
    }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 7, flexWrap: "wrap" }}>
        <ProviderIcon provider={account.providerId} size={16} color={providerColor(account.providerId, palette.dark)} />
        <Text style={{ color: colors.foreground, fontSize: 13, fontWeight: "700", flexShrink: 1 }}>{account.source}</Text>
        {account.maskedAccount && (
          <Text style={{ color: colors.foregroundMuted, fontSize: 12 }}>{account.maskedAccount}</Text>
        )}
        {account.plan && (
          <Text style={{
            color: colors.foregroundMuted, fontSize: 12, backgroundColor: colors.surface2,
            borderRadius: 4, paddingHorizontal: 5, paddingVertical: 2,
          }}>{account.plan}</Text>
        )}
        <View style={{ flexDirection: "row", alignItems: "center", gap: 4, marginLeft: "auto" }}>
          <View style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: statusColor }} />
          <Text style={{ color: statusColor, fontSize: 12 }}>{statusLabels[account.status]}</Text>
        </View>
      </View>
      {account.windows.map(quota => (
        <QuotaWindowRow key={quota.id} quota={quota} theme={theme} now={now} palette={palette} />
      ))}
      {account.windows.length === 0 && (
        <Text style={{ color: colors.foregroundMuted, fontSize: 12 }}>暂无额度窗口</Text>
      )}
    </View>
  );
}

export function QuotaCard({ theme, compact, snapshot, loading, onRefresh }: QuotaCardProps) {
  const [expanded, setExpanded] = useState(false);
  const [clock, setClock] = useState(Date.now);
  const accounts = snapshot?.accounts ?? [];
  const { atRisk, unavailable, highest } = quotaSummary(accounts);
  const showDetails = expanded || (!compact && accounts.length <= 2);
  const hasCountdown = accounts.some(account => account.windows.some(quota => quota.resetsAt !== null));
  useEffect(() => {
    if (!hasCountdown) return;
    const timer = setInterval(() => setClock(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, [hasCountdown]);

  const colors = theme.colors;
  const palette = createLiveSpeedPalette(theme);
  const refreshing = loading || snapshot?.refreshing === true;
  const error = snapshot?.error;
  const now = Math.max(clock, snapshot?.generatedAt ?? 0);

  return (
    <View style={{ gap: 8 }}>
      <SectionHeader theme={theme} title="服务商额度">
        <Button theme={theme} size="sm" variant="ghost" label={refreshing ? "刷新中…" : "刷新"}
          icon="RefreshCw" accessibilityLabel="刷新服务商额度" onPress={onRefresh} busy={refreshing} disabled={refreshing} />
      </SectionHeader>
      {accounts.length === 0 && !error && (
        <Text style={{ color: colors.foregroundMuted, fontSize: 12 }}>
          {refreshing ? "正在读取额度…" : "暂无 Provider 额度数据"}
        </Text>
      )}
      {(compact || accounts.length > 2) && accounts.length > 0 && (
        <View style={row}>
          <Button theme={theme} size="sm" label={`${accounts.length} 个账号`}
            icon={expanded ? "ChevronUp" : "ChevronDown"} expanded={expanded}
            onPress={() => setExpanded(open => !open)} />
          <Badge theme={theme} label={highest === null ? "用量未知" : `最高已用 ${formatRate(highest)}%`} />
          {atRisk > 0 && <Badge theme={theme} tone="danger" label={`${atRisk} 个账号额度紧张`} />}
          {unavailable > 0 && <Badge theme={theme} tone="warning" label={`${unavailable} 个账号不可用`} />}
        </View>
      )}
      {accounts.length > 0 && showDetails && (
        <View style={{ flexDirection: compact ? "column" : "row", flexWrap: compact ? "nowrap" : "wrap", gap: 8 }}>
          {accounts.map(account => (
            <AccountCard key={account.key} account={account} theme={theme} compact={compact} palette={palette} now={now} />
          ))}
        </View>
      )}
    </View>
  );
}
