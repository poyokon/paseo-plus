import type { Density } from "../../shared/design-visual";
import { Icon } from "@getpaseo/plugin/client/ui";
import { Image, Text, View } from "react-native";
import { Button, row } from "../ui/primitives";
import { font, learningLayout as layout, radius, space } from "../ui/tokens";
import { hero } from "./art";
import { lessons } from "./cases";
import { Grid, Save, type Reading } from "./reading";
import { between, Heading, type Canvas } from "./layout";

export function Discover({ theme, width, pending, review, open, reading, category, density, choose }: Canvas & {
  density?: Density; pending: number; review(): void; open(index: number): void; reading: Reading; category: string; choose(value: string): void;
}) {
  const narrow = width < layout.single;
  const priority = density === "紧凑" ? "calendar" : density === "宽松" ? "type" : undefined;
  const entries = lessons.filter(entry => category === "全部" ? entry.index !== 0 : category === entry.category);
  if (priority) entries.sort((a, b) => Number(b.id === priority) - Number(a.id === priority));
  const ink = layout.hero;
  const inverse = { ...theme, colors: { ...theme.colors, accent: ink.accent, accentForeground: ink.background,
    foreground: ink.foreground, foregroundMuted: ink.muted, surface2: ink.background } };
  const date = new Date().toLocaleDateString("zh-CN", { month: "long", day: "numeric", weekday: "short" });
  return <>
    <Heading theme={theme} title="今日精选" subtitle={date + "　 /　从真实问题中学习设计"}>
      {pending > 0 && <Button theme={theme} label={pending + " 条规则待确认"} icon="Sparkles" variant="ghost" tone="info" onPress={review} />}
    </Heading>
    <View style={{ backgroundColor: ink.background, borderRadius: radius.large + radius.small,
      overflow: "hidden", flexDirection: narrow ? "column-reverse" : "row", alignItems: "center" }}>
      <View style={{ ...(narrow ? { width: "100%" } : { flex: 1, minHeight: 322 }), justifyContent: "center",
        padding: width >= layout.wide ? space.xxl + space.sm : space.xl, gap: space.lg }}>
        <View style={row}>
          <Icon name="Layers" color={ink.accent} size={font.body} />
          <Text style={{ color: ink.accent, fontSize: font.small, fontWeight: "600" }}>工厂复盘　 /　交互设计　 ·　3 分钟</Text>
        </View>
        <Text accessibilityRole="header" style={{ color: ink.foreground, fontWeight: "700",
          fontSize: width < layout.wide ? layout.compactDisplay : layout.display }}>{"点开草稿后，\n为什么它消失了？"}</Text>
        <Text style={{ color: ink.muted, fontSize: font.body, lineHeight: font.heading }}>让草稿留在原位，用户才能顺着原来的路径继续编辑。</Text>
        <View style={row}>
          <Button theme={inverse} icon="ArrowRight" label="体验前后对比" variant="primary" onPress={() => open(0)} />
          <Save theme={inverse} reading={reading} index={0} />
        </View>
      </View>
      <Image source={{ uri: hero }} accessibilityLabel="层叠的侧栏里，草稿留在原位" resizeMode="contain"
        style={{ width: narrow ? "100%" : "50%", aspectRatio: 560 / 320 }} />
    </View>
    <View style={{ gap: space.lg }}>
      <View style={between}>
        <Text style={{ fontSize: width < 370 ? font.body : font.heading, fontWeight: "700", color: theme.colors.foreground }}>设计拆解</Text>
        <View style={{ flexDirection: "row" }}>
          {["全部", "界面", "视觉", "交互"].map(value => <Button key={value} theme={theme} label={value}
            size="sm" variant="ghost" selected={value === category} onPress={() => choose(value)} />)}
        </View>
      </View>
      <Grid theme={theme} width={width} reading={reading} open={open}
        entries={entries} />
    </View>
  </>;
}
