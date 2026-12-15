import { openExternalUrl, useWorkspaceLayout, type PluginHostProps, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import { Icon, useToast } from "@getpaseo/plugin/client/ui";
import { Component, type ReactNode } from "react";
import { Platform, Pressable, StyleSheet, Text, View } from "react-native";
import { parseFormattedBlocks, parseInlineSegments, type FormattedBlock } from "./format";
import { navigateFactoryAgent, safeFactoryUrl, type FactoryTone } from "./model";
import type { FactoryFeed } from "./store";

export type FactoryTheme = PluginHostProps["theme"] & {
  readonly fontSize?: {
    readonly base?: number;
    readonly sm?: number;
    readonly lg?: number;
    readonly code?: number;
  };
};

const MONOSPACE_FONT = Platform.select({ ios: "Menlo", android: "monospace", default: "monospace" });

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
  const fontSize = kind === "title" ? theme.fontSize?.lg ?? 18 : kind === "small" ?
    theme.fontSize?.sm ?? 12 : theme.fontSize?.base ?? 14;
  return (
    <Text selectable={selectable} numberOfLines={lines} style={{
      color: tone ? toneColor(theme, tone) : theme.colors.foreground,
      fontSize,
      lineHeight: Math.round(fontSize * (kind === "title" ? 1.35 : 1.55)),
      fontWeight: kind === "title" ? "700" : "400",
      flexShrink: 1,
    }}>{children}</Text>
  );
}

function FormattedInline({ theme, text, tone, kind = "body", bold }: {
  theme: FactoryTheme;
  text: string;
  tone?: FactoryTone;
  kind?: "body" | "small";
  bold?: boolean;
}) {
  const baseSize = kind === "small" ? theme.fontSize?.sm ?? 12 : theme.fontSize?.base ?? 14;
  const codeSize = Math.max(11, Math.min(baseSize, theme.fontSize?.code ?? baseSize - 1));
  const color = tone ? toneColor(theme, tone) : theme.colors.foreground;
  const segments = parseInlineSegments(text);
  return (
    <Text selectable style={{
      color,
      fontSize: baseSize,
      lineHeight: Math.round(baseSize * 1.6),
      fontWeight: bold ? "700" : "400",
      flexShrink: 1,
    }}>
      {segments.map((segment, index) => {
        if (segment.kind === "bold") {
          return <Text key={index} style={{ fontWeight: "700", color }}>{segment.text}</Text>;
        }
        if (segment.kind === "code") {
          return (
            <Text key={index} style={{
              fontFamily: MONOSPACE_FONT,
              fontSize: codeSize,
              color: theme.colors.accent,
              backgroundColor: theme.colors.surface0,
            }}>{" "}{segment.text}{" "}</Text>
          );
        }
        return segment.text;
      })}
    </Text>
  );
}

function FormattedBlockView({ theme, block, tone, kind = "body", index }: {
  theme: FactoryTheme;
  block: FormattedBlock;
  tone?: FactoryTone;
  kind?: "body" | "small";
  index: number;
}) {
  const baseSize = kind === "small" ? theme.fontSize?.sm ?? 12 : theme.fontSize?.base ?? 14;
  const codeSize = theme.fontSize?.code ?? theme.fontSize?.sm ?? 12;

  if (block.kind === "heading") {
    const headingSize = block.level === 1 ? (theme.fontSize?.lg ?? 17) : block.level === 2 ? baseSize + 1 : baseSize;
    return (
      <Text selectable style={{
        color: tone ? toneColor(theme, tone) : theme.colors.foreground,
        fontSize: headingSize,
        lineHeight: Math.round(headingSize * 1.4),
        fontWeight: "700",
        marginTop: index > 0 ? 4 : 0,
        flexShrink: 1,
      }}>{block.text}</Text>
    );
  }

  if (block.kind === "code") {
    return (
      <View style={{
        backgroundColor: theme.colors.surface0,
        borderColor: theme.colors.border,
        borderWidth: 1,
        borderRadius: 8,
        padding: 10,
      }}>
        <Text selectable style={{
          color: theme.colors.foreground,
          fontFamily: MONOSPACE_FONT,
          fontSize: codeSize,
          lineHeight: Math.round(codeSize * 1.5),
        }}>{block.text}</Text>
      </View>
    );
  }

  if (block.kind === "kv") {
    return (
      <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "baseline", gap: 6 }}>
        <Text style={{
          color: theme.colors.foregroundMuted,
          fontSize: theme.fontSize?.sm ?? 12,
          lineHeight: Math.round((theme.fontSize?.sm ?? 12) * 1.5),
          fontWeight: "600",
        }}>{block.label}</Text>
        <View style={{ flex: 1, minWidth: 140 }}>
          <FormattedInline theme={theme} text={block.value} tone={tone} kind={kind} />
        </View>
      </View>
    );
  }

  if (block.kind === "bullet") {
    return (
      <View style={{ flexDirection: "row", alignItems: "flex-start", gap: 8 }}>
        {block.badgeTone ? (
          <View style={{
            backgroundColor: theme.colors.surface0,
            borderColor: toneColor(theme, block.badgeTone),
            borderWidth: 1,
            borderRadius: 6,
            paddingHorizontal: 6,
            paddingVertical: 1,
            marginTop: 2,
          }}>
            <Text style={{
              color: toneColor(theme, block.badgeTone),
              fontSize: Math.max(10, (theme.fontSize?.sm ?? 12) - 1),
              fontWeight: "700",
            }}>{block.marker}</Text>
          </View>
        ) : (
          <Text style={{
            color: theme.colors.foregroundMuted,
            fontSize: baseSize,
            lineHeight: Math.round(baseSize * 1.6),
            fontWeight: "600",
            minWidth: block.marker === "•" ? 10 : 20,
          }}>{block.marker}</Text>
        )}
        <View style={{ flex: 1 }}>
          <FormattedInline theme={theme} text={block.text} tone={tone} kind={kind} />
        </View>
      </View>
    );
  }

  return <FormattedInline theme={theme} text={block.text} tone={tone} kind={kind} />;
}

export function FactoryFormattedText({ theme, text, tone, kind = "body", boxed }: {
  theme: FactoryTheme;
  text: string;
  tone?: FactoryTone;
  kind?: "body" | "small";
  boxed?: boolean;
}) {
  const blocks = parseFormattedBlocks(text);
  if (!blocks.length) return null;
  return (
    <View style={boxed ? {
      backgroundColor: theme.colors.surface0,
      borderColor: theme.colors.border,
      borderWidth: 1,
      borderRadius: 10,
      padding: 12,
      gap: 8,
    } : { gap: 7 }}>
      {blocks.map((block, index) => (
        <FormattedBlockView key={index} theme={theme} block={block} tone={tone} kind={kind} index={index} />
      ))}
    </View>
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

export function FactoryButton({ theme, label, hint, onPress, icon, variant, disabled, selected, size = "default" }: {
  theme: FactoryTheme;
  label: string;
  hint?: string;
  onPress(): void;
  icon?: string;
  variant?: "primary" | "danger";
  disabled?: boolean;
  selected?: boolean;
  size?: "default" | "sm";
}) {
  const { colors } = theme;
  const small = size === "sm";
  const color = variant === "primary" ? colors.accentForeground :
    variant === "danger" ? colors.statusDanger : colors.foreground;
  const hintColor = variant === "primary" ? colors.accentForeground : colors.foregroundMuted;
  const labelSize = small ? (theme.fontSize?.sm ?? 12) : (theme.fontSize?.base ?? 14);
  const hintSize = Math.max(10, (theme.fontSize?.sm ?? 12) - 1);
  return (
    <Pressable accessibilityRole="button" accessibilityState={{ disabled, selected }} disabled={disabled}
      onPress={onPress} style={({ pressed }) => ({
        flexDirection: "row", alignItems: "center", justifyContent: "center", gap: small ? 5 : 6,
        maxWidth: "100%", minHeight: small ? 32 : 40,
        paddingHorizontal: small ? 10 : 12, paddingVertical: small ? 5 : 8,
        borderRadius: 8, borderWidth: 1,
        borderColor: variant === "primary" || selected ? colors.accent :
          variant === "danger" ? colors.statusDanger : colors.border,
        backgroundColor: variant === "primary" ? colors.accent : selected ? colors.surface2 : colors.surface0,
        opacity: disabled ? 0.45 : pressed ? 0.75 : 1,
      })}>
      {icon && <Icon name={icon} size={small ? 13 : 15} color={color} />}
      {hint ? (
        <View style={{ flexShrink: 1, gap: 1 }}>
          <Text style={{ color, fontSize: labelSize, fontWeight: "600", flexShrink: 1 }}>{label}</Text>
          <Text style={{ color: hintColor, fontSize: hintSize, opacity: variant === "primary" ? 0.85 : 1, flexShrink: 1 }}>{hint}</Text>
        </View>
      ) : (
        <Text style={{ color, fontSize: labelSize, fontWeight: "600", flexShrink: 1 }}>{label}</Text>
      )}
    </Pressable>
  );
}

export function FactoryGhostButton({ theme, label, onPress, icon, active, disabled, tone }: {
  theme: FactoryTheme;
  label: string;
  onPress(): void;
  icon?: string;
  active?: boolean;
  disabled?: boolean;
  tone?: FactoryTone;
}) {
  const color = tone ? toneColor(theme, tone) : active ? theme.colors.accent : theme.colors.foregroundMuted;
  const fontSize = theme.fontSize?.sm ?? 12;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ disabled, selected: active }}
      disabled={disabled}
      onPress={onPress}
      style={({ pressed }) => ({
        flexDirection: "row",
        alignItems: "center",
        justifyContent: "center",
        gap: 5,
        maxWidth: "100%",
        minHeight: 30,
        paddingHorizontal: 8,
        paddingVertical: 4,
        borderRadius: 6,
        backgroundColor: pressed ? theme.colors.surface2 : active ? theme.colors.surface0 : "transparent",
        opacity: disabled ? 0.45 : pressed ? 0.85 : 1,
      })}
    >
      {icon && <Icon name={icon} size={13} color={color} />}
      <Text style={{ color, fontSize, fontWeight: active ? "600" : "500", flexShrink: 1 }}>{label}</Text>
    </Pressable>
  );
}

export function FactoryFactPill({ theme, label, tone }: {
  theme: FactoryTheme;
  label: string;
  tone?: FactoryTone;
}) {
  const color = tone ? toneColor(theme, tone) : theme.colors.foregroundMuted;
  const borderColor = tone && tone !== "muted" ? color : theme.colors.border;
  return (
    <View style={{
      alignSelf: "flex-start",
      flexDirection: "row",
      alignItems: "center",
      backgroundColor: theme.colors.surface0,
      borderColor,
      borderWidth: 1,
      borderRadius: 6,
      paddingVertical: 2,
      paddingHorizontal: 7,
      maxWidth: "100%",
    }}>
      <Text style={{
        color: tone ? color : theme.colors.foreground,
        fontSize: theme.fontSize?.sm ?? 12,
        fontWeight: tone && tone !== "muted" ? "600" : "500",
        flexShrink: 1,
      }}>{label}</Text>
    </View>
  );
}

export function FactoryProgressBar({ theme, ratio, tone = "info" }: {
  theme: FactoryTheme;
  ratio: number;
  tone?: FactoryTone;
}) {
  const clamped = Number.isFinite(ratio) ? Math.min(1, Math.max(0, ratio)) : 0;
  const widthPercent = `${Math.round(clamped * 100)}%` as `${number}%`;
  return (
    <View style={{
      width: "100%",
      height: 6,
      borderRadius: 3,
      backgroundColor: theme.colors.surface0,
      borderColor: theme.colors.border,
      borderWidth: 1,
      overflow: "hidden",
    }}>
      {clamped > 0 && (
        <View style={{
          height: "100%",
          width: widthPercent,
          borderRadius: 3,
          backgroundColor: toneColor(theme, tone),
        }} />
      )}
    </View>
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
