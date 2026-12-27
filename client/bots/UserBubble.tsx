import type { PluginTheme } from "@getpaseo/plugin";
import { Icon } from "@getpaseo/plugin/client/ui";
import type { ReactNode } from "react";
import { StyleSheet, Text, View } from "react-native";
import { createUiTokens, font, radius, space } from "../ui/tokens";
import { CONTENT_MAX_WIDTH } from "./native";

export const COMPACT_WIDTH_BREAKPOINT = 520;

export function UserBubble({ theme, compact, gapAbove = 0, text, imageCount, pending, delivery, children, numberOfLines }: {
  theme: PluginTheme; compact: boolean; gapAbove?: number; text: string; imageCount?: number;
  pending?: boolean; delivery?: string; children?: ReactNode; numberOfLines?: number;
}) {
  const t = createUiTokens(theme);
  return (
    <View
      style={{
        marginTop: gapAbove,
        width: "100%",
        maxWidth: CONTENT_MAX_WIDTH,
        alignSelf: "center",
        alignItems: "flex-end",
        minWidth: 0,
        gap: space.xs,
      }}
    >
      <View
        accessibilityLabel="你的消息"
        style={{
          maxWidth: compact ? "88%" : "78%",
          minWidth: 0,
          backgroundColor: t.surface2,
          borderWidth: StyleSheet.hairlineWidth,
          borderColor: t.border,
          borderRadius: radius.large,
          borderBottomRightRadius: radius.small,
          paddingHorizontal: space.md,
          paddingVertical: space.sm,
          gap: space.xs,
          opacity: pending ? 0.72 : 1,
        }}
      >
        {imageCount ? (
          <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs }}>
            <Icon name="Image" size={16} color={t.muted} />
            <Text style={{ color: t.muted, fontSize: font.small, flexShrink: 1 }}>
              {`${imageCount} 张图片 · 当前会话记录不提供预览`}
            </Text>
          </View>
        ) : null}
        {text.trim() ? <Text
          selectable numberOfLines={numberOfLines}
          style={{
            color: t.foreground,
            fontSize: font.body,
            lineHeight: Math.round(font.body * 1.48),
            flexShrink: 1,
          }}
        >
          {text}
        </Text> : null}
      </View>
      {children}
      {pending ? (
        <Text style={{ color: t.muted, fontSize: font.small }}>{delivery ?? "发送中…"}</Text>
      ) : null}
    </View>
  );
}
