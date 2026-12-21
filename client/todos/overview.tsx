import type { PluginTheme } from "@getpaseo/plugin";
import { Icon } from "@getpaseo/plugin/client/ui";
import { Pressable, Text, View } from "react-native";
import type { Todo } from "../../shared/todos";
import { Card, InlineBar } from "../observatory/charts";
import { gradient, hue, space } from "../observatory/kit";
import { localTime, localTimeZone } from "../observatory/local-time";
import { GlassPill, IconDisk, trackFor } from "../observatory/stats-common";
import { row } from "../ui/primitives";

export function TodoOverview({ theme, compact, todos, create }: {
  theme: PluginTheme; compact: boolean; todos: Todo[]; create(): void;
}) {
  const zone = localTimeZone();
  const today = localTime(Date.now(), "date", zone);
  const open = todos.filter(todo => todo.status === "open");
  const pinned = open.filter(todo => todo.pinned).length;
  const added = todos.filter(todo => localTime(todo.createdAt, "date", zone) === today).length;
  const metrics = [
    ["项目", "Folder", "blue", "cyan", "workspace"],
    ["Bot", "Bot", "violet", "indigo", "bot"],
    ["手动", "Pencil", "teal", "green", "manual"],
  ] as const;
  return <>
    <View style={[{ borderRadius: 20, padding: compact ? space.lg : space.xl, gap: space.lg },
      gradient(theme, ["#233680", "#4935A3", "#56309B"], { angle: 112 })]}>
      <View style={{ ...row, justifyContent: "space-between" }}>
        <View style={{ gap: space.xs, flexShrink: 1 }}>
          <Text accessibilityRole="header" style={{ color: "#FFFFFF", fontSize: compact ? 22 : 26, fontWeight: "800" }}>待办事项</Text>
          <Text style={{ color: "#EEF2FF", fontSize: 13 }}>{open.length ? pinned ? "优先处理 " + pinned + " 项置顶待办" : "还有 " + open.length + " 项待处理"
            : todos.length ? "所有待办已完成" : "保存进展，随时续接"}</Text>
        </View>
        <Pressable accessibilityRole="button" accessibilityLabel="新建待办" onPress={create}
          style={{ ...row, flexWrap: "nowrap", gap: 6, height: 38, paddingHorizontal: 16, borderRadius: 999, backgroundColor: "#FFFFFF" }}>
          <Icon name="Plus" size={16} color="#3730A3" />
          <Text style={{ color: "#3730A3", fontWeight: "700", fontSize: 14 }}>新建待办</Text>
        </Pressable>
      </View>
      <View style={row}>
        <GlassPill label="待处理" icon="Circle" value={open.length} />
        <GlassPill label="已置顶" icon="Pin" value={pinned} />
        <GlassPill label="已完成" icon="CheckCircle" value={todos.length - open.length} />
        <GlassPill label="今日新增" icon="Plus" value={added} />
      </View>
    </View>
    <View style={{ flexDirection: "row", gap: compact ? space.sm : space.md }}>
      {metrics.map(([label, icon, color, end, kind]) => {
        const count = open.filter(todo => todo.source.kind === kind).length;
        return <Card key={kind} theme={theme} padded={false} style={{ flex: 1, minWidth: 0, borderColor: hue(theme, color, "line") }}>
          <View accessibilityLabel={label + "待处理 " + count} style={[{ padding: compact ? space.sm : space.lg, gap: space.sm },
            gradient(theme, [color, end], { alpha: 0.085 })]}>
            <View style={{ flexDirection: compact ? "column" : "row", alignItems: compact ? "flex-start" : "center", gap: 6 }}>
              <View style={{ ...row, gap: 6, flexShrink: 1 }}>
                <IconDisk theme={theme} icon={icon} colors={[color, end]} size={compact ? 20 : 26} />
                <Text style={{ color: theme.colors.foreground, fontSize: 13, fontWeight: "600" }}>{label}{compact ? "" : "待处理"}</Text>
              </View>
              <Text style={{ marginLeft: compact ? 0 : "auto", color: theme.colors.foreground, fontWeight: "800", fontSize: compact ? 18 : 23 }}>{count}</Text>
            </View>
            <InlineBar value={count} max={open.length || 1} height={4} color={hue(theme, color)} track={trackFor(theme)} />
          </View>
        </Card>;
      })}
    </View>
  </>;
}
