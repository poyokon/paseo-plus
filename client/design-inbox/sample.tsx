import type { PluginTheme } from "@getpaseo/plugin";
import { Icon } from "@getpaseo/plugin/client/ui";
import { Text, View } from "react-native";
import { row } from "../ui/primitives";
import { createUiTokens, font, radius, space, stroke } from "../ui/tokens";
import { between } from "./layout";

export function Sample({ theme, tight, clicked, before }: {
  theme: PluginTheme; tight?: boolean; clicked?: boolean; before?: boolean;
}) {
  const t = createUiTokens(theme);
  const text = { color: t.muted, fontSize: font.body };
  return <View style={{ borderRadius: radius.large, borderColor: t.border, borderWidth: stroke.thin,
    backgroundColor: t.surface0, padding: space.md, gap: space.xs }}>
    <View style={{ ...between, padding: space.sm }}>
      <Text style={{ ...text, color: t.foreground, fontWeight: "600" }}>阿明</Text>
      <Icon name="ChevronDown" color={t.foreground} size={font.body} />
    </View>
    {["工作区使用统计", "草稿 · 调整侧栏布局", "排期与任务分组"].map((label, i) => {
      const active = clicked && i === 1;
      if (active && before) return null;
      const color = active ? t.accent : t.muted;
      return <View key={label} style={{ ...row, flexWrap: "nowrap", paddingHorizontal: space.sm,
        borderRadius: radius.small, backgroundColor: active ? t.accentSoft : undefined,
        paddingVertical: tight ? space.xs : space.sm + stroke.thin * 2 }}>
        <Icon name={i === 1 ? "Pencil" : "MessageCircle"} size={font.body} color={color} />
        <Text style={{ ...text, flex: 1, color }}>{label}</Text>
        {active && <Icon name="Check" size={font.body} color={color} />}
      </View>;
    })}
    {clicked && <Text style={{ ...text, borderTopWidth: stroke.thin, borderColor: t.border,
      paddingTop: space.md, color: before ? t.danger : t.accent }}>{before ? "暂无话题" : "正在编辑 · 调整侧栏布局"}</Text>}
  </View>;
}
