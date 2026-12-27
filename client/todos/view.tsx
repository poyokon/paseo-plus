import type { PluginTheme } from "@getpaseo/plugin";
import { useSettings } from "@getpaseo/plugin/client";
import { useLayoutEffect, useRef, useState } from "react";
import { Text, View } from "react-native";
import { defaultView, todoViewSettings, type Todo, type TodoView } from "../../shared/todos";
import { createDeviceWriteQueue } from "../sidebar-view/device-queue";
import { Button, row } from "../ui/primitives";
import { font, radius, space } from "../ui/tokens";
import { groups, groupTodos, priorities, sorts, sources, states } from "./model";

export function useTodoView() {
  const settings = useSettings(todoViewSettings);
  const latest = useRef(settings);
  latest.current = settings;
  const [view, setView] = useState(defaultView);
  const [warning, warn] = useState<string | null>(null);
  const [queue] = useState(() => createDeviceWriteQueue(defaultView, {
    save: (value, revision) => latest.current.save(value, revision),
    reload: () => latest.current.reload(),
    isEqual: (a, b) => JSON.stringify(a) === JSON.stringify(b),
    onSaveError: warn,
  }));
  const revision = settings.status === "ready" ? settings.revision : null;
  const values = settings.status === "ready" ? settings.values : null;
  useLayoutEffect(() => {
    if (revision && values) setView(queue.syncRemote(revision, values));
  }, [revision, values, queue]);
  useLayoutEffect(() => () => queue.dispose(), [queue]);
  function change(patch: Partial<TodoView>) {
    setView(queue.enqueue({ ...queue.getSnapshot().values, ...patch }));
  }
  function reset() {
    setView(queue.enqueue(defaultView));
    if (settings.status === "invalid") void settings.reset();
  }
  return { view, change, reset, warning: warning || (settings.status === "invalid" ? "本机视图偏好无效，请重置。" : null) };
}

type Option = readonly [string | boolean | null | undefined, string];

export function ViewControls({ theme, view, todos, change, reset }: {
  theme: PluginTheme; view: TodoView; todos: Todo[]; change(patch: Partial<TodoView>): void; reset(): void;
}) {
  const [panel, setPanel] = useState<"filters" | "view">();
  const count = Object.entries(view).filter(([key, value]) => key !== "group" && key !== "sort" && value !== undefined).length;
  function choices(key: keyof TodoView, name: string, options: readonly Option[], all = true) {
    const list: readonly Option[] = all ? [[undefined, "全部"], ...options] : options;
    return <View style={{ ...row, gap: space.xs }}>
      <Text style={{ width: 60, fontSize: font.small, color: theme.colors.foregroundMuted }}>{name}</Text>
      {list.map(([value, label]) => <Button key={value === undefined ? "all" : JSON.stringify(value)} theme={theme} size="sm" variant="ghost"
        accessibilityLabel={(all ? "筛选" : "") + name + " · " + label} label={label} selected={view[key] === value}
        onPress={() => change({ [key]: value })} />)}
    </View>;
  }
  function bindings(field: "projectId" | "assigneeBotId", empty: string): Option[] {
    return [[null, empty], ...groupTodos(todos, field).filter(g => g.key).map(g => [g.key, g.title] as const)];
  }
  return <>
    <View style={row}>
      <Button theme={theme} size="sm" label={count ? "筛选 · " + count : "筛选"} icon="Filter" expanded={panel === "filters"}
        selected={panel === "filters" || !!count} onPress={() => setPanel(panel === "filters" ? undefined : "filters")} />
      <Button theme={theme} size="sm" icon="SlidersHorizontal" label={groups.find(([key]) => key === view.group)![1] +
        " · " + sorts.find(([key]) => key === view.sort)![1]} accessibilityLabel="分组与排序" expanded={panel === "view"}
        selected={panel === "view"} onPress={() => setPanel(panel === "view" ? undefined : "view")} />
      <Button theme={theme} size="sm" variant="ghost" label="重置" onPress={reset} />
    </View>
    {panel && <View style={{ width: "100%", backgroundColor: theme.colors.surface1,
      padding: space.sm, gap: space.xs, borderRadius: radius.medium }}>
      {panel === "view" ? <>
        {choices("group", "分组", groups, false)}
        {choices("sort", "排序", sorts, false)}
      </> : <>
        {choices("status", "状态", states)}
        {choices("priority", "优先级", priorities.map(([v, label]) => [v === "none" ? null : v, label]))}
        {choices("projectId", "项目", bindings("projectId", "无项目"))}
        {choices("assigneeBotId", "负责 Bot", bindings("assigneeBotId", "未分配"))}
        {choices("source", "来源", sources.slice(1))}
        {choices("pinned", "置顶", [[true, "已置顶"], [false, "未置顶"]])}
        {choices("label", "标签", [...new Set(todos.flatMap(todo => todo.labels ?? []))].map(v => [v, v]))}
        {choices("dueDate", "截止日期", [[null, "无日期"], ...[...new Set(todos.flatMap(todo => todo.dueDate || []))]
          .sort().map(v => [v, v] as const)])}
      </>}
    </View>}
  </>;
}
