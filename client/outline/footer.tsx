import type { PluginTheme } from "@getpaseo/plugin";
import { type PluginClientContext, useSettings, useSubscription, useWorkspaceLayout } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import { useState, type ComponentType } from "react";
import { Pressable, Text, View } from "react-native";
import { outlineSettings, watchOutlineChapter, watchOutlineFooter, type OutlineFooter, type Turn } from "../../shared/outline";
import { Button, row } from "../ui/primitives";
import { createUiTokens, readableSurfaceTheme, readableTextColor } from "../ui/tokens";

type Props = { agentId: string; workspaceId?: string; theme: PluginTheme; host: { id: string } };
type FooterHost = PluginClientContext & {
  addChatFooterItem?(item: { id: string; Component: ComponentType<Props> }): () => void;
};

export function registerOutlineFooter(client: FooterHost) {
  return client.addChatFooterItem?.({ id: "session-outline", Component: NativeFooter }) ?? (() => {});
}

function NativeFooter(props: Props) {
  const settings = useSettings(outlineSettings);
  if (!props.workspaceId || settings.status !== "ready" || !settings.values.enabled) return null;
  return <WorkspaceFooter key={JSON.stringify([props.host.id, props.workspaceId, props.agentId])}
    {...props} workspaceId={props.workspaceId} />;
}

function WorkspaceFooter({ agentId, workspaceId, theme }: Props & { workspaceId: string }) {
  const visible = useWorkspaceLayout(workspaceId, state => state.tabs.some(tab =>
    tab.panelId === "paseo/agent" && tab.params.agentId === agentId &&
    (state.focusedTabId === tab.id || state.panes.some(pane => pane.activeTabId === tab.id))));
  const [attempt, retry] = useState(0);
  return visible ? <Footer key={attempt} theme={readableSurfaceTheme(theme)} agentId={agentId}
    retry={() => retry(value => value + 1)} /> : null;
}

const pageSize = 8;
const line = { ...row, flexWrap: "nowrap" } as const;

function Footer({ theme, agentId, retry }: { theme: PluginTheme; agentId: string; retry(): void }) {
  const [data, setData] = useState<OutlineFooter>();
  const [expanded, expand] = useState(false);
  const [compact, setCompact] = useState(true);
  const sub = useSubscription(watchOutlineFooter, { agentId, expanded }, value => {
    if (value.agentId === agentId) setData(value);
  });
  if (data?.error || sub.status === "error" || sub.status === "closed") {
    return <Button theme={theme} variant="ghost" size="sm" icon="RefreshCw" label="重新加载会话大纲" onPress={retry} />;
  }
  if (!data?.count) return null;
  const t = createUiTokens(theme);
  const action = expanded ? "收起目录" : "全部章节";
  const caption = { color: t.muted, fontSize: t.font.small };
  return <View style={{ borderTopWidth: t.stroke.thin, borderColor: t.border, marginTop: t.space.sm, minWidth: 0 }}
    onLayout={event => setCompact(event.nativeEvent.layout.width < 560)}>
    <Pressable accessibilityRole="button" accessibilityState={{ expanded }}
      accessibilityLabel={data.title + "，第 " + data.count + " 章，" + action}
      onPress={() => expand(!expanded)}
      style={{ ...line, minHeight: t.space.xxl + t.space.md, paddingHorizontal: t.space.xs }}>
      <Icon name="List" size={t.font.heading} color={t.success} />
      <Text numberOfLines={1} style={{ color: t.foreground, fontWeight: "600", fontSize: t.font.body,
        flexShrink: 1, minWidth: 0 }}>{data.title}</Text>
      <Text style={caption}>第 {data.count} 章</Text>
      <View style={{ flex: 1 }} />
      <Text style={caption}>{action}</Text>
      <Icon name={expanded ? "ChevronUp" : "ChevronDown"} size={t.font.body} color={t.muted} />
    </Pressable>
    {expanded && (data.chapters.length
      ? <ChapterList theme={theme} agentId={agentId} chapters={data.chapters} compact={compact} />
      : <Text style={caption}>正在读取章节…</Text>)}
  </View>;
}

type Chapters = OutlineFooter["chapters"];

function ChapterList({ theme, agentId, chapters, compact }: { theme: PluginTheme; agentId: string; chapters: Chapters; compact: boolean }) {
  const [selected, select] = useState<number>();
  const [limit, show] = useState(pageSize);
  const t = createUiTokens(theme);
  const start = Math.max(0, chapters.length - limit);
  const highlight = t.tint(t.success);
  const activeText = readableTextColor(t.success, t.surface0);
  return <View style={{ paddingBottom: t.space.sm }}>
    {start > 0 && <Button theme={theme} variant="ghost" size="sm" label={"显示更早的 " + Math.min(start, pageSize) + " 章"}
      onPress={() => show(limit + pageSize)} />}
    {chapters.slice(start).map(({ title, summary, seq }, index) => {
      const current = index + start === chapters.length - 1;
      const open = selected === seq;
      return <View key={seq}>
        <Pressable accessibilityRole="button" accessibilityState={{ expanded: open, selected: current }}
          accessibilityLabel={"第 " + (start + index + 1) + " 章，" + title + "，" + summary}
          onPress={() => select(open ? undefined : seq)}
          style={{ ...line, minHeight: t.space.xxl + t.space.md, padding: t.space.sm,
            borderRadius: t.radius.medium, backgroundColor: current ? highlight : undefined }}>
          <Text style={{ color: current ? activeText : t.muted, width: t.space.xl, textAlign: "center", fontSize: t.font.small }}>
            {current ? "●" : String(index + start + 1).padStart(2, "0")}
          </Text>
          <View style={{ flex: 1, minWidth: 0, flexDirection: compact ? "column" : "row",
            alignItems: compact ? "stretch" : "center", gap: compact ? t.space.xs : t.space.md }}>
            <Text numberOfLines={1} style={{ color: current ? activeText : t.foreground, fontSize: t.font.body,
              fontWeight: "500", width: compact ? undefined : t.font.body * 10 }}>{title}</Text>
            <Text numberOfLines={compact ? 2 : 1} style={{ color: t.muted, fontSize: t.font.small, flexShrink: 1 }}>
              {summary}
            </Text>
          </View>
          <Icon name={open ? "ChevronDown" : "ChevronRight"} size={t.font.body} color={t.muted} />
        </Pressable>
        {open && <Questions agentId={agentId} seq={seq} theme={theme} />}
      </View>;
    })}
  </View>;
}

function Questions({ theme, agentId, seq }: { theme: PluginTheme; agentId: string; seq: number }) {
  const t = createUiTokens(theme);
  const [turns, setTurns] = useState<Turn[]>();
  const [full, reveal] = useState(false);
  const sub = useSubscription(watchOutlineChapter, { agentId, seq }, setTurns);
  const failed = sub.status === "closed" || sub.status === "error";
  if (failed || !turns?.length) return <Text style={{ color: t.muted, fontSize: t.font.small, marginLeft: t.space.xxl }}>
    {failed ? "读取失败，请重新展开本章" : "正在读取问答…"}
  </Text>;
  const long = turns.length > 3 || turns.some(({ question, answer }) => question.length > 600 || answer.length > 600);
  return <View style={{ marginLeft: t.space.lg, marginVertical: t.space.sm, paddingHorizontal: t.space.lg,
    borderLeftWidth: t.stroke.thin, borderColor: t.border, gap: t.space.md }}>
    {(full ? turns : turns.slice(-3)).map(turn => <View key={turn.seq} style={{ gap: t.space.sm }}>
      <Text selectable style={{ color: t.muted, fontSize: t.font.body }}>
        {full ? turn.question : turn.question.slice(0, 600)}
      </Text>
      <Text selectable style={{ color: t.foreground, fontSize: t.font.body }}>
        {(full ? turn.answer : turn.answer.slice(0, 600)) || "等待回复"}
      </Text>
    </View>)}
    {long && <Button theme={theme} size="sm" variant="ghost" label={full ? "收起长问答" : "查看完整问答"}
      expanded={full} onPress={() => reveal(!full)} />}
  </View>;
}
