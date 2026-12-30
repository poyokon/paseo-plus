import { useRpc } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import { useLayoutEffect, useState, type ReactNode } from "react";
import { ActivityIndicator, Image, Text, View } from "react-native";
import type { Proposal } from "../../shared/design-inbox";
import { visualList, type Material, type Project } from "../../shared/design-visual";
import { Badge, Button, Notice, SearchField, row } from "../ui/primitives";
import { createUiTokens, font, learningLayout, radius, space, stroke } from "../ui/tokens";
import { covers } from "./art";
import { lessons } from "./cases";
import { Heading, Target, between, type Canvas } from "./layout";

const categories = { layout: "布局", state: "状态", color: "色彩", hierarchy: "信息层级", platform: "平台", a11y: "无障碍", interaction: "交互" };
const components: Record<string, string> = {
  button: "按钮", panel: "面板", sidebar: "侧栏", label: "文字", toolbar: "工具栏", dialog: "弹窗",
  list: "列表", surface: "页面", input: "输入框", navigation: "导航", card: "卡片", modal: "弹窗", header: "标题",
};
const platforms = { all: "全平台", web: "Web", mobile: "移动端", desktop: "桌面端", plugin: "插件", ios: "iOS", android: "Android" };
export const filters = ["全部", "规则", "案例", "已启用", "待确认", "已暂停", "已忽略"] as const;
export type Filter = typeof filters[number];
export type Selection = { proposal: string } | { material: string } | { lesson: number };
type Entry = { title: string; meta: string; state: Filter | ""; icon: string; keywords: string; selection: Selection };

export function useMaterials(active: boolean) {
  const list = useRpc(visualList);
  const [data, set] = useState<{ materials: Material[]; projects: Project[] }>();
  const [attempt, retry] = useState(0);
  const [error, fail] = useState(false);
  useLayoutEffect(() => {
    if (!active) return;
    let mounted = true;
    fail(false);
    void list({}).then(next => { if (mounted) set(next); }, () => { if (mounted) fail(true); });
    return () => { mounted = false; };
  }, [active, attempt]);
  return { data, error, retry: () => retry(attempt + 1) };
}

export function libraryEntries(items: Proposal[], materials: Material[], projects: Project[]): Entry[] {
  const entries: Entry[] = items.map(({ source, draft, diffSummary, status, id }) => {
    const origin = source.kind === "factory-rework" ? "工厂复盘" : source.name;
    const labels = draft.components.map(key => components[key] || key);
    return {
      title: draft.title, selection: { proposal: id }, icon: draft.category === "interaction" ? "MousePointer" : "List",
      state: status === "applied" ? "已启用" : status === "pending" ? "待确认" : "已忽略",
      meta: ["规则", categories[draft.category], origin, labels.join(" / "), draft.platforms.map(p => platforms[p]).join(" / "), draft.severity].join(" · "),
      keywords: [diffSummary, draft.do, draft.dont, draft.graduation_hint, ...draft.components, ...draft.platforms].join(" "),
    };
  });
  for (const { id, rule, observation, ignored, note } of materials) {
    if (!observation) continue;
    const draft = rule?.draft ?? observation;
    const project = projects.find(p => p.id === rule?.projectId);
    entries.push({
      title: draft.problem, selection: { material: id }, icon: "Image",
      state: rule ? rule.paused ? "已暂停" : "已启用" : ignored ? "已忽略" : "待确认",
      meta: ["规则", "截图学习", project?.name, rule?.component, rule?.platform].filter(Boolean).join(" · "),
      keywords: [note, draft.advice, draft.condition, draft.check, observation.evidence].join(" "),
    });
  }
  for (const entry of lessons) entries.push({
    title: entry.title, state: "", selection: { lesson: entry.index }, icon: "BookOpen",
    meta: ["案例", entry.kind, entry.source].join(" · "),
    keywords: [entry.category, entry.summary, entry.principle, entry.practice].join(" "),
  });
  return entries;
}

export function Library({ theme, width, items, visual, query, filter, focus, select, update, tools, scanError }: Canvas & {
  items: Proposal[]; visual: ReturnType<typeof useMaterials>; query: string; filter: Filter; focus: number;
  select(value: Selection): void; update(query: string, filter: Filter): void; tools: ReactNode; scanError?: string;
}) {
  const t = createUiTokens(theme);
  const entries = libraryEntries(items, visual.data?.materials ?? [], visual.data?.projects ?? []);
  const [limit, more] = useState(40);
  const term = query.trim().toLowerCase();
  const found = entries.filter(entry =>
    (filter === "全部" || filter === entry.state || filter === (entry.state ? "规则" : "案例")) &&
    [entry.title, entry.meta, entry.keywords].join(" ").toLowerCase().includes(term));
  const narrow = width < learningLayout.single;
  return <>
    <Heading theme={theme} title="知识库" subtitle="规则用于指导开发，案例用于启发设计。">
      <View style={{ width: narrow ? "100%" : 380, maxWidth: "100%" }}>
        <SearchField key={focus} theme={theme} autoFocus={focus > 0} value={query} onChangeText={v => update(v, filter)}
          accessibilityLabel="搜索提案" placeholder="搜索标题、来源、组件、P1…" />
      </View>
    </Heading>
    <View style={{ gap: space.md }}>
      <View style={between}>
        <View style={{ ...row, gap: space.xs, maxWidth: "100%", minWidth: 0 }}>
          {filters.map(value => <Button key={value} theme={theme} label={value} size="sm" variant="ghost"
            selected={value === filter} onPress={() => update(query, value)} />)}
        </View>
        <View style={{ ...row, maxWidth: "100%", minWidth: 0 }}>{tools}</View>
      </View>
      {!!scanError && <View style={{ maxWidth: "100%", minWidth: 0 }}>
        <Notice theme={theme} tone="warning" message={scanError} />
      </View>}
      {visual.error ? <Notice theme={theme} tone="warning" message="项目规则读取失败">
        <Button theme={theme} label="重读项目规则" onPress={visual.retry} />
      </Notice> : !visual.data && <ActivityIndicator color={t.accent} />}
      <View style={{ borderTopWidth: stroke.thin, borderColor: t.border }}>
        {found.slice(0, limit).map(({ selection, title, icon, state, meta }) =>
          <Target key={JSON.stringify(selection)} label={title} onPress={() => select(selection)}
            style={{ ...row, flexWrap: "nowrap", borderBottomWidth: stroke.thin, borderColor: t.border,
              paddingVertical: space.lg, gap: narrow ? space.sm : space.lg }}>
            {"lesson" in selection ?
              <Image source={{ uri: covers[selection.lesson] }} style={{ width: narrow ? 76 : 110, aspectRatio: 400 / 196, borderRadius: radius.medium }} /> :
              <View style={{ backgroundColor: t.surface2, borderRadius: radius.large, padding: space.md }}>
                <Icon name={icon} size={font.title} color={t.accent} />
              </View>}
            <View style={{ flex: 1, minWidth: 0, gap: space.sm }}>
              <Text numberOfLines={2} style={{ color: t.foreground, fontWeight: "600", fontSize: font.title }}>{title}</Text>
              <Text numberOfLines={1} style={{ color: t.muted, fontSize: font.small }}>{meta}</Text>
            </View>
            {!!state && <View><Badge theme={theme} label={state} tone={state === "已启用" ? "success" : "muted"} /></View>}
            <Icon name="ChevronRight" size={font.body} color={t.muted} />
          </Target>)}
      </View>
      {!found.length && <Notice theme={theme} message="没有匹配的内容，试试其他关键词。">
        <Button theme={theme} label="查看全部" onPress={() => update("", "全部")} />
      </Notice>}
      {limit < found.length && <Button theme={theme} label="加载更多" onPress={() => more(limit + 40)} />}
    </View>
  </>;
}
