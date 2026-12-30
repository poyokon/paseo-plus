import type { PluginTheme } from "@getpaseo/plugin";
import { Icon, ScrollView } from "@getpaseo/plugin/client/ui";
import type { ReactNode } from "react";
import { Pressable, Text, View, type ViewStyle } from "react-native";
import { Button, row } from "../ui/primitives";
import { createUiTokens, font, learningLayout as layout, space, stroke } from "../ui/tokens";
import { PANEL_HEADER_HEIGHT } from "../bots/columns";

export const tabs = [
  ["发现", "Compass"], ["知识库", "Library"], ["收藏", "Bookmark"],
  ["我的审美", "Heart"], ["AI 学习", "Sparkles"], ["质量报告", "ChartColumn"],
] as const;
export type Tab = typeof tabs[number][0];
export type Canvas = { theme: PluginTheme; width: number };
export const fill = { flex: 1, minWidth: 0, minHeight: 0 };
export const between = { ...row, justifyContent: "space-between" } as const;

export function Target({ label, children, onPress, style, selected, tab, disabled }: {
  label: string; children: ReactNode; onPress(): void; style?: ViewStyle;
  selected?: boolean; tab?: boolean; disabled?: boolean;
}) {
  return <Pressable accessibilityRole={tab ? "tab" : "button"} accessibilityLabel={label}
    accessibilityState={{ selected, disabled }} disabled={disabled} onPress={onPress}
    style={({ pressed }) => ({ minWidth: 0, minHeight: 36, ...style, opacity: pressed ? 0.72 : 1 })}>
    {children}
  </Pressable>;
}

export function Frame({ theme, width, page, go, search, settings, submit, disabled, children }: Canvas & {
  page: Tab; go(value: Tab): void; search(): void; settings(): void; submit(): void; disabled: boolean; children: ReactNode;
}) {
  const t = createUiTokens(theme);
  const bottom = width < layout.single;
  const small = width < layout.wide;
  const nav = <View style={{ flexDirection: "row", ...(bottom ? {
    borderTopWidth: stroke.thin, borderTopColor: t.border, paddingVertical: space.xs,
  } : { flexShrink: 1 }) }}>
    {tabs.map(([name, icon]) => {
      const active = page === name;
      const color = active ? t.accent : t.muted;
      return <Target key={name} tab label={name} selected={active} onPress={() => go(name)}
        style={{ alignItems: "center", justifyContent: "center", height: PANEL_HEADER_HEIGHT,
          gap: space.xs, ...(bottom ? { flex: 1 } : { paddingHorizontal: small ? space.sm : space.lg }),
          borderBottomWidth: stroke.thin * 2, borderBottomColor: active && !bottom ? color : "transparent" }}>
        {bottom && <Icon name={icon} color={color} size={font.heading} />}
        <Text numberOfLines={1} style={{ color, fontSize: small ? font.small : font.body, fontWeight: active ? "700" : "600" }}>{name}</Text>
      </Target>;
    })}
  </View>;
  return <View style={fill}>
    <View style={{ ...between, flexWrap: "nowrap", minHeight: PANEL_HEADER_HEIGHT,
      borderBottomWidth: stroke.thin, borderColor: t.border, paddingHorizontal: small ? space.md : space.xl }}>
      {bottom ? <View style={row}>
        <Icon name={tabs.find(([name]) => name === page)![1]} size={font.heading} color={t.accent} />
        <Text style={{ color: t.foreground, fontWeight: "700", fontSize: font.body }}>{page}</Text>
      </View> : nav}
      <View style={{ ...row, gap: space.xs }}>
        <Button theme={theme} label="" size="sm" variant="ghost" icon="Search" accessibilityLabel="搜索知识库" onPress={search} />
        <Button theme={theme} label="" size="sm" variant="ghost" icon="Settings" accessibilityLabel="信源与设置" disabled={disabled} onPress={settings} />
        <Button theme={theme} label={small ? "" : "提交素材"} size="sm" icon="Plus" accessibilityLabel="提交素材" onPress={submit} />
      </View>
    </View>
    {children}
    {bottom && nav}
  </View>;
}

export function Page({ width, children }: { width: number; children: ReactNode }) {
  return <ScrollView style={fill} keyboardShouldPersistTaps="handled">
    <View style={{ alignSelf: "center", width: width < layout.single ? "92%" : "91%",
      maxWidth: layout.maxWidth, paddingVertical: width < layout.single ? space.xl : space.xxl, gap: space.xl }}>
      {children}
    </View>
  </ScrollView>;
}

export function Heading({ theme, title, subtitle, children }: {
  theme: PluginTheme; title: string; subtitle: string; children?: ReactNode;
}) {
  const t = createUiTokens(theme);
  return <View style={between}>
    <View style={{ gap: space.sm, maxWidth: "100%" }}>
      <Text accessibilityRole="header" style={{ color: t.foreground, fontSize: font.heading, fontWeight: "700" }}>{title}</Text>
      <Text style={{ color: t.muted, fontSize: font.small, lineHeight: font.heading }}>{subtitle}</Text>
    </View>
    {children}
  </View>;
}
