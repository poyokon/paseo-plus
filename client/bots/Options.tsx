import type { PluginTheme } from "@getpaseo/plugin";
import { Icon, ScrollView } from "@getpaseo/plugin/client/ui";
import type { ReactNode } from "react";
import { Modal, Pressable, Text, View, useWindowDimensions } from "react-native";
import { nativeTokens, useHover } from "./native";

type Anchor = { right: number; top: number; bottom: number };

export function Options({ theme, title, close, anchor, children }: {
  theme: PluginTheme; title: string; close(): void; anchor?: Anchor; children: ReactNode;
}) {
  const { width, height } = useWindowDimensions();
  const { colors } = theme;
  const sheet = !anchor && width < 600;
  const above = anchor && anchor.bottom + 180 > height && anchor.top > height / 2;
  const position = anchor ? {
    position: "absolute" as const, width: 168, left: Math.max(8, Math.min(width - 176, anchor.right - 168)),
    ...(above ? { bottom: height - anchor.top + 4 } : { top: anchor.bottom + 4 }),
    maxHeight: Math.max(80, (above ? anchor.top : height - anchor.bottom) - 12),
  } : { width: "100%" as const, maxWidth: sheet ? width : 360, maxHeight: height * 0.85 };
  return <Modal transparent visible onRequestClose={close}>
    <View style={{ flex: 1, alignItems: "center", justifyContent: sheet ? "flex-end" : "center" }}>
      <Pressable accessibilityLabel={"关闭" + title} accessibilityRole="button" onPress={close}
        style={{ position: "absolute", inset: 0, backgroundColor: anchor ? "transparent" : "rgba(0,0,0,0.28)" }} />
      <View accessibilityViewIsModal style={{ ...position, backgroundColor: colors.surface0, borderColor: colors.border,
        borderWidth: 1, borderRadius: 12, padding: 6, paddingBottom: sheet ? 24 : 6, elevation: 6,
        shadowColor: "#000", shadowOpacity: 0.16, shadowOffset: { width: 0, height: 4 }, shadowRadius: 14 }}>
        {!anchor && <Text accessibilityRole="header" style={{ padding: 12, fontWeight: "600", color: colors.foreground }}>{title}</Text>}
        <ScrollView style={{ flexGrow: 0 }} keyboardShouldPersistTaps="handled">{children}</ScrollView>
      </View>
    </View>
  </Modal>;
}

export function Option({ theme, label, hint, selected, icon, onPress, disabled, accessibilityLabel }: {
  theme: PluginTheme; label: string; hint?: string; selected?: boolean; icon?: string;
  onPress(): void; disabled?: boolean; accessibilityLabel?: string;
}) {
  const { colors } = theme;
  const { hovered, hoverProps } = useHover();
  return <Pressable accessibilityRole="button" accessibilityLabel={accessibilityLabel ?? label}
    accessibilityState={{ selected, disabled }} accessibilityHint={hint} disabled={disabled} onPress={onPress} {...hoverProps}
    style={({ pressed }) => ({ flexDirection: "row", alignItems: "center", gap: 10, minHeight: 44, padding: 10,
      borderRadius: 8, opacity: disabled ? 0.5 : 1, backgroundColor: selected ? nativeTokens(colors).surfaceSidebarSelected
        : pressed || hovered ? colors.surface2 : "transparent" })}>
    {icon && <Icon name={icon} size={16} color={colors.foregroundMuted} />}
    <View style={{ flex: 1, gap: 3 }}>
      <Text style={{ color: colors.foreground, fontWeight: selected ? "600" : "400" }}>{label}</Text>
      {!!hint && <Text style={{ fontSize: 12, lineHeight: 17, color: colors.foregroundMuted }}>{hint}</Text>}
    </View>
    {selected && <Icon name="Check" size={18} color={colors.accent} />}
  </Pressable>;
}
