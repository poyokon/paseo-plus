import { openExternalUrl, useWorkspaceLayout, type PluginHostProps, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import { Icon, useToast } from "@getpaseo/plugin/client/ui";
import { Component, type ReactNode } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import { navigateFactoryAgent, safeFactoryUrl, type FactoryTone } from "./model";
import type { FactoryFeed } from "./store";

export type FactoryTheme = PluginHostProps["theme"] & {
  readonly fontSize?: { readonly base?: number; readonly sm?: number; readonly lg?: number };
};

export const factoryStyles = StyleSheet.create({
  row: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 8 },
  stack: { gap: 10 },
});

export function toneColor(theme: FactoryTheme, tone: FactoryTone) {
  const { colors } = theme;
  return {
    muted: colors.foregroundMuted,
    success: colors.statusSuccess,
    warning: colors.statusWarning,
    danger: colors.statusDanger,
    info: colors.accent,
  }[tone];
}

export function FactoryText({ theme, children, kind = "body", tone, lines, selectable }: {
  theme: FactoryTheme;
  children: ReactNode;
  kind?: "body" | "small" | "title";
  tone?: FactoryTone;
  lines?: number;
  selectable?: boolean;
}) {
  return (
    <Text selectable={selectable} numberOfLines={lines} style={{
      color: tone ? toneColor(theme, tone) : theme.colors.foreground,
      fontSize: kind === "title" ? theme.fontSize?.lg ?? 18 : kind === "small" ?
        theme.fontSize?.sm ?? 12 : theme.fontSize?.base ?? 14,
      fontWeight: kind === "title" ? "700" : "400",
      flexShrink: 1,
    }}>{children}</Text>
  );
}

export function FactoryCard({ theme, children, tone, compact }: {
  theme: FactoryTheme;
  children: ReactNode;
  tone?: FactoryTone;
  compact?: boolean;
}) {
  return (
    <View style={{
      backgroundColor: tone ? theme.colors.surface2 : theme.colors.surface1,
      ...(tone === "danger" || tone === "warning" ? { borderLeftWidth: 4 } : {}),
      borderColor: tone ? toneColor(theme, tone) : theme.colors.border,
      borderWidth: 1, borderRadius: 12, padding: compact ? 12 : 16, gap: 10,
    }}>{children}</View>
  );
}

export function FactoryTag({ theme, label, tone, icon }: {
  theme: FactoryTheme;
  label: string;
  tone: FactoryTone;
  icon?: string;
}) {
  const color = toneColor(theme, tone);
  return (
    <View style={{
      alignSelf: "flex-start", flexDirection: "row", alignItems: "center", gap: 5,
      backgroundColor: theme.colors.surface2, borderRadius: 14,
      paddingVertical: 4, paddingHorizontal: 8, maxWidth: "100%",
    }}>
      {icon && <Icon name={icon} size={13} color={color} />}
      <Text style={{ color, fontSize: theme.fontSize?.sm ?? 12, fontWeight: "600", flexShrink: 1 }}>{label}</Text>
    </View>
  );
}

export function FactoryButton({ theme, label, onPress, icon, variant, disabled, selected }: {
  theme: FactoryTheme;
  label: string;
  onPress(): void;
  icon?: string;
  variant?: "primary" | "danger";
  disabled?: boolean;
  selected?: boolean;
}) {
  const { colors } = theme;
  const color = variant === "primary" ? colors.accentForeground :
    variant === "danger" ? colors.statusDanger : colors.foreground;
  return (
    <Pressable accessibilityRole="button" accessibilityState={{ disabled, selected }} disabled={disabled}
      onPress={onPress} style={({ pressed }) => ({
        flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 6,
        maxWidth: "100%", minHeight: 40, paddingHorizontal: 12, paddingVertical: 8, borderRadius: 8, borderWidth: 1,
        borderColor: variant === "primary" || selected ? colors.accent :
          variant === "danger" ? colors.statusDanger : colors.border,
        backgroundColor: variant === "primary" ? colors.accent : selected ? colors.surface2 : colors.surface0,
        opacity: disabled ? 0.45 : pressed ? 0.75 : 1,
      })}>
      {icon && <Icon name={icon} size={15} color={color} />}
      <Text style={{ color, fontSize: theme.fontSize?.base ?? 14, fontWeight: "600", flexShrink: 1 }}>{label}</Text>
    </Pressable>
  );
}

export class FactoryErrorBoundary extends Component<{
  theme: FactoryTheme;
  label: string;
  children: ReactNode;
}, { failed: boolean }> {
  override state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  override render() {
    const { theme, children, label } = this.props;
    if (!this.state.failed) return children;
    return <FactoryCard theme={theme} compact tone="danger">
      <FactoryText theme={theme} tone="danger">{label}暂时无法显示</FactoryText>
      <FactoryButton theme={theme} label="重试" onPress={() => this.setState({ failed: false })} />
    </FactoryCard>;
  }
}

export function useFactoryToast() {
  const toast = useToast();
  return {
    success: (message: string) => toast.show(message, { variant: "success", durationMs: 1600 }),
    error: (message: string) => toast.error(message),
  };
}

export function useOpenAgent(
  workspaceId: string, navigation: PluginSurfaceProps["navigation"], serverId?: string, overview = false,
  workspaceArchived = false,
) {
  const layout = useWorkspaceLayout(workspaceId);
  const toast = useToast();
  return (agentId: string) => {
    try {
      navigateFactoryAgent({ workspaceId, agentId, serverId }, navigation, () => {
        layout.open({ panelId: "paseo/agent", params: { agentId } }, { placement: { type: "beside" } });
      }, overview, workspaceArchived);
    } catch {
      toast.error(workspaceArchived ? "原工作区已归档，无法打开该岗位对话" : "无法打开岗位对话");
    }
  };
}

export function FactoryLink({ theme, label, url }: { theme: FactoryTheme; label: string; url: string }) {
  const toast = useToast();
  async function open() {
    try {
      const safe = safeFactoryUrl(url);
      if (!safe) throw new Error("链接无效，仅支持不含登录信息的 HTTP 或 HTTPS 地址");
      await openExternalUrl(safe);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "无法打开链接");
    }
  }
  return <FactoryButton theme={theme} label={label} icon="ExternalLink" onPress={() => void open()} />;
}

export function factoryReadOnly(feed: FactoryFeed) {
  return feed.connectionState !== "connected" || Boolean(feed.error || feed.snapshot?.storageWarning);
}

export function FactoryNotices({ theme, feed, reload }: {
  theme: FactoryTheme;
  feed: FactoryFeed;
  reload?: () => void;
}) {
  const { snapshot, connectionState, error, lastSyncedAt, refreshFactoryFeed } = feed;
  const failed = error || connectionState === "error" || connectionState === "reconnecting";
  return <>
    {!snapshot && !failed && <FactoryText theme={theme} tone="muted">正在连接主机，加载软件工厂数据…</FactoryText>}
    {(failed || (snapshot && connectionState !== "connected")) && <FactoryCard theme={theme} compact tone={snapshot ? "warning" : "danger"}>
      <FactoryTag theme={theme} icon="AlertTriangle" tone={snapshot ? "warning" : "danger"}
        label={snapshot ? "连接中断 · 正在重连，暂时只读" : "无法加载软件工厂"} />
      {error && <FactoryText theme={theme} selectable>{error}</FactoryText>}
      {snapshot && <FactoryText theme={theme} kind="small">最后同步 · {lastSyncedAt ? new Date(lastSyncedAt).toLocaleString() : "未知"}</FactoryText>}
      <FactoryButton theme={theme} icon="RefreshCw" label={reload ? "重新加载" : snapshot ? "立即刷新" : "立即重试"}
        onPress={() => { void refreshFactoryFeed(); reload?.(); }} />
    </FactoryCard>}
    {snapshot?.storageWarning && <FactoryCard theme={theme} compact tone="danger">
      <FactoryTag theme={theme} icon="AlertTriangle" label="存储异常 · 已启用只读保护" tone="danger" />
      <FactoryText theme={theme} selectable>{snapshot.storageWarning}</FactoryText>
      <FactoryButton theme={theme} label="立即刷新" onPress={() => void refreshFactoryFeed()} />
    </FactoryCard>}
  </>;
}
