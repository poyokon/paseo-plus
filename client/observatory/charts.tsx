import type { ReactNode } from "react";
import { Text, View, type ViewStyle } from "react-native";
import type { PluginTheme } from "@getpaseo/plugin";
import { Icon } from "@getpaseo/plugin/client/ui";
import { fontSize, gradient, hairline, hue, isDarkTheme, space, withAlpha, type Hue } from "./kit";

export function Card({ theme, title, icon, color, trailing, children, padded = true, style }: {
  theme: PluginTheme; title?: string; icon?: string; color?: Hue; trailing?: ReactNode; children: ReactNode; padded?: boolean; style?: ViewStyle;
}) {
  const { colors } = theme, dark = isDarkTheme(theme);
  return <View style={[{ borderRadius: 16, borderWidth: hairline, borderColor: color ? withAlpha(hue(theme, color), dark ? 0.28 : 0.22) : colors.border, backgroundColor: dark ? colors.surface1 : colors.surface0, overflow: "hidden" }, style]}>
    {color ? <View style={[{ height: 3 }, gradient(theme, [color, color === "pink" ? "violet" : color === "violet" ? "blue" : color === "blue" ? "cyan" : color === "green" ? "lime" : color === "amber" ? "orange" : "pink"], { angle: 90 })]} /> : null}
    <View style={{ padding: padded ? space.lg : 0, gap: space.md }}>

      {title ? <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space.sm, minHeight: 24, paddingHorizontal: padded ? 0 : space.lg, paddingTop: padded ? 0 : space.lg }}>
        {icon ? <View style={[{ width: 24, height: 24, borderRadius: 8, alignItems: "center", justifyContent: "center" }, color ? { backgroundColor: hue(theme, color, "soft") } : { backgroundColor: colors.surface2 }]}><Icon name={icon} size={14} color={color ? hue(theme, color) : colors.foregroundMuted} /></View> : null}
        <Text numberOfLines={1} style={{ flexGrow: 1, flexShrink: 1, flexBasis: "auto", color: colors.foreground, fontSize: fontSize.title, fontWeight: "700" }}>{title}</Text>
        {trailing}
      </View> : null}
      {children}
    </View>
  </View>;
}
