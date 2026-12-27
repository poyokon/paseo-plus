import type { PluginTheme } from "@getpaseo/plugin";
import { Text, View } from "react-native";
import type { Todo } from "../../shared/todos";
import { localTime, localTimeZone } from "../observatory/local-time";
import { Button, row } from "../ui/primitives";
import { createUiTokens, font, space } from "../ui/tokens";

export function TodoOverview({ theme, todos, create }: {
  theme: PluginTheme; todos: Todo[]; create(): void;
}) {
  const t = createUiTokens(theme);
  const zone = localTimeZone();
  const today = localTime(Date.now(), "date", zone);
  const added = todos.filter(todo => localTime(todo.createdAt, "date", zone) === today).length;
  const active = todos.filter(todo => todo.status !== "done" && todo.status !== "canceled");
  return <View style={{ ...row, justifyContent: "space-between" }}>
    <View style={{ gap: space.xs }}>
      <Text accessibilityRole="header" style={{ fontWeight: "700", color: t.foreground, fontSize: font.heading }}>待办事项</Text>
      <Text style={{ color: t.muted, fontSize: font.small }}>
        未结束 {active.length}　已阻塞 {active.filter(todo => todo.status === "blocked").length}　今日新增 {added}
      </Text>
    </View>
    <Button theme={theme} variant="primary" label="新建待办" icon="Plus" onPress={create} />
  </View>;
}
