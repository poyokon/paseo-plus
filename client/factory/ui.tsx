import { Badge, Button, Card, row, StatusDot, type ButtonProps } from "../ui/primitives";
import { createUiTokens, font, space } from "../ui/tokens";
import { openExternalUrl, useWorkspaceLayout, type PluginHostProps, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import { useToast } from "@getpaseo/plugin/client/ui";
import { Component, type ReactNode } from "react";
import { Platform, StyleSheet, Text, View } from "react-native";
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
  row,
  stack: { gap: space.md },
});

export function toneColor(theme: FactoryTheme, tone: FactoryTone) {
  return createUiTokens(theme).tones[tone];
}

export function FactoryText({ theme, children, kind = "body", tone, lines, selectable }: {
  theme: FactoryTheme;
  children: ReactNode;
  kind?: "body" | "small" | "title" | "heading" | "metric";
  tone?: FactoryTone;
  lines?: number;
  selectable?: boolean;
}) {
  const fontSize = kind === "metric" ? font.metric
    : kind === "heading" ? font.heading
    : kind === "title" ? theme.fontSize?.lg ?? font.title
    : kind === "small" ? theme.fontSize?.sm ?? font.small
    : theme.fontSize?.base ?? font.body;
  const bold = kind === "title" || kind === "heading" || kind === "metric";
  const lineScale = kind === "metric" ? 1.2 : kind === "heading" ? 1.3 : kind === "title" ? 1.35 : 1.55;
  return (
    <Text selectable={selectable} numberOfLines={lines} style={{
      color: tone ? toneColor(theme, tone) : theme.colors.foreground,
      fontSize,
      lineHeight: Math.round(fontSize * lineScale),
      fontWeight: bold ? "700" : "400",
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
  const baseSize = kind === "small" ? theme.fontSize?.sm ?? font.small : theme.fontSize?.base ?? font.body;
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
  const baseSize = kind === "small" ? theme.fontSize?.sm ?? font.small : theme.fontSize?.base ?? font.body;
  const codeSize = theme.fontSize?.code ?? theme.fontSize?.sm ?? font.small;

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
          fontSize: theme.fontSize?.sm ?? font.small,
          lineHeight: Math.round((theme.fontSize?.sm ?? font.small) * 1.5),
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
              fontSize: Math.max(10, (theme.fontSize?.sm ?? font.small) - 1),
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
      borderRadius: 8,
      padding: 12,
      gap: 8,
    } : { gap: 7 }}>
      {blocks.map((block, index) => (
        <FormattedBlockView key={index} theme={theme} block={block} tone={tone} kind={kind} index={index} />
      ))}
    </View>
  );
}

export const FactoryCard = Card;
export const FactoryTag = Badge;
export const FactoryButton = Button;
export const FactoryFactPill = Badge;
export { StatusDot };

export function FactoryFactRow({ theme, items }: {
  theme: FactoryTheme;
  items: readonly { label: string; tone?: FactoryTone }[];
}) {
  const visible = items.filter(item => item.label.trim().length > 0);
  if (!visible.length) return null;
  const fontSize = theme.fontSize?.sm ?? font.small;
  const lineHeight = Math.round(fontSize * 1.5);
  return (
    <Text selectable style={{ color: theme.colors.foregroundMuted, fontSize, lineHeight, flexShrink: 1 }}>
      {visible.map((item, index) => (
        <Text key={`${item.label}:${index}`}>
          {index > 0 ? " · " : ""}
          <Text style={{
            color: item.tone ? toneColor(theme, item.tone) : theme.colors.foregroundMuted,
            fontWeight: item.tone && item.tone !== "muted" ? "600" : "400",
          }}>{item.label}</Text>
        </Text>
      ))}
    </Text>
  );
}

export function FactoryGhostButton({ active, ...props }: ButtonProps & { active?: boolean }) {
  return <Button {...props} variant="ghost" size="sm" selected={active} />;
}

export function FactoryProgressBar({ theme, ratio, tone = "info", height = 4 }: {
  theme: FactoryTheme;
  ratio: number;
  tone?: FactoryTone;
  height?: number;
}) {
  const clamped = Number.isFinite(ratio) ? Math.min(1, Math.max(0, ratio)) : 0;
  const widthPercent = `${Math.round(clamped * 100)}%` as `${number}%`;
  const barRadius = height / 2;
  return (
    <View style={{
      width: "100%",
      height,
      borderRadius: barRadius,
      backgroundColor: theme.colors.surface2,
      overflow: "hidden",
    }}>
      {clamped > 0 && (
        <View style={{
          height: "100%",
          width: widthPercent,
          borderRadius: barRadius,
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

export function FactoryLink({ theme, label, url, variant = "ghost", size = "sm" }: {
  theme: FactoryTheme;
  label: string;
  url: string;
  variant?: ButtonProps["variant"];
  size?: ButtonProps["size"];
}) {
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
  return <FactoryButton theme={theme} variant={variant} size={size} label={label} icon="ExternalLink" onPress={() => void open()} />;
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
    {snapshot?.appointmentWarning && <FactoryText theme={theme} tone="danger">{snapshot.appointmentWarning}</FactoryText>}
    {snapshot?.storageWarning && <FactoryCard theme={theme} compact tone="danger">
      <FactoryTag theme={theme} icon="AlertTriangle" label="存储异常 · 已启用只读保护" tone="danger" />
      <FactoryText theme={theme} selectable>{snapshot.storageWarning}</FactoryText>
      <FactoryButton theme={theme} label="立即刷新" onPress={() => void refreshFactoryFeed()} />
    </FactoryCard>}
  </>;
}
