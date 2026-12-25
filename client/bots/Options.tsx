import type { PluginTheme } from "@getpaseo/plugin";
import { Icon, ScrollView } from "@getpaseo/plugin/client/ui";
import { useLayoutEffect, useState, type RefObject, type ReactNode } from "react";
import { Modal, Pressable, Text, View, useWindowDimensions } from "react-native";
import { nativeTokens, useHover } from "./native";

type Anchor = { right: number; top: number; bottom: number };

export function ToolbarPopover({ theme: { colors }, title, trigger, close, children, models = false }: {
  theme: PluginTheme; title: string; trigger: RefObject<View | null>; close(): void; children: ReactNode; models?: boolean;
}) {
  const { width, height } = useWindowDimensions();
  const sheet = width < 600;
  const [anchor, setAnchor] = useState<{ left: number; top: number; bottom: number }>();
  useLayoutEffect(() => {
    const button = trigger.current;
    if (sheet) return;
    if (!button) { setAnchor({ left: 8, top: height - 4, bottom: height }); return; }
    let active = true;
    button.measureInWindow((x, y, _w, h) => {
      if (active) setAnchor({ left: x, top: y, bottom: y + h });
    });
    return () => { active = false; };
  }, [trigger, sheet, width, height]);

  const panelWidth = sheet ? width : Math.min(models ? 576 : 272, width - 16);
  const preferred = models ? 372 : 300;
  const upper = (anchor?.top ?? height) - 12;
  const lower = height - (anchor?.bottom ?? height) - 12;
  const above = upper >= preferred || upper >= lower;
  const limit = sheet ? height * 0.8 : Math.max(0, Math.min(preferred, above ? upper : lower));
  const position = sheet ? { bottom: 0, left: 0 } : {
    left: Math.max(8, Math.min(width - panelWidth - 8, anchor?.left ?? 8)),
    ...(above ? { bottom: height - (anchor?.top ?? height) + 4 } : { top: (anchor?.bottom ?? 0) + 4 }),
  };
  return <Modal transparent visible onRequestClose={close}>
    <View style={{ flex: 1 }}>
      <Pressable accessibilityRole="button" accessibilityLabel={"关闭" + title} onPress={close}
        style={{ position: "absolute", inset: 0, backgroundColor: sheet ? "rgba(0,0,0,0.28)" : "transparent" }} />
      <View accessibilityViewIsModal testID="bots-popover" style={{ ...position, position: "absolute", width: panelWidth,
        maxHeight: limit, height: models ? Math.min(limit, sheet ? 480 : preferred) : undefined,
        opacity: sheet || anchor ? 1 : 0, overflow: "hidden", paddingBottom: sheet ? 20 : 0,
        backgroundColor: colors.surface0, borderColor: colors.border, borderWidth: 1, borderRadius: 12,
        elevation: 6, shadowColor: "#000", shadowOpacity: 0.16, shadowOffset: { width: 0, height: 4 }, shadowRadius: 14 }}>
        {children}
      </View>
    </View>
  </Modal>;
}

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

export function Option({ theme, label, hint, selected, icon, onPress, disabled, accessibilityLabel, compact, card }: {
  theme: PluginTheme; label: string; hint?: string; selected?: boolean; icon?: string;
  onPress(): void; disabled?: boolean; accessibilityLabel?: string; compact?: boolean; card?: boolean;
}) {
  const { colors } = theme;
  const { hovered, hoverProps } = useHover();
  return <Pressable accessibilityRole="button" accessibilityLabel={accessibilityLabel ?? label}
    accessibilityState={{ selected, disabled }} accessibilityHint={hint} disabled={disabled} onPress={onPress} {...hoverProps}
    style={({ pressed }) => ({ flexDirection: "row", alignItems: "center", gap: 10, minHeight: compact ? 36 : 44, padding: compact ? 7 : 10,
      ...(card && { borderWidth: 1, borderColor: selected || hovered || pressed ? colors.accent : colors.border }),
      borderRadius: 8, opacity: disabled ? 0.5 : 1, backgroundColor: selected ? nativeTokens(colors).surfaceSidebarSelected
        : pressed || hovered ? colors.surface2 : card ? colors.surface1 : "transparent" })}>
    {icon && <Icon name={icon} size={16} color={colors.foregroundMuted} />}
    <View style={{ flex: 1, gap: 3 }}>
      <Text style={{ color: colors.foreground, fontWeight: selected ? "600" : "400" }}>{label}</Text>
      {!!hint && <Text style={{ fontSize: 12, lineHeight: 17, color: colors.foregroundMuted }}>{hint}</Text>}
    </View>
    {selected && <Icon name="Check" size={18} color={colors.accent} />}
  </Pressable>;
}
