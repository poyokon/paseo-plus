import type { PluginTheme } from "@getpaseo/plugin";
import { useRpc } from "@getpaseo/plugin/client";
import { copyText, FlatList, Icon, useToast } from "@getpaseo/plugin/client/ui";
import { useMemo, useRef, useState, type ReactNode } from "react";
import { Pressable, Text, View } from "react-native";
import type { Outline, Turn } from "../../shared/outline";
import { captureTodo } from "../../shared/todos";
import { getTodoHost } from "../todos/host-registry";
import { Button, row } from "../ui/primitives";
import { createUiTokens } from "../ui/tokens";

type Props = {
  theme: PluginTheme; data: Outline; hostId: string; workspaceId?: string; newestFirst: boolean; children: ReactNode;
};

function transcript(turn: Turn) {
  return "用户：" + turn.question + (turn.answer ? "\n助手：" + turn.answer : "");
}

export function Directory({ theme, data, hostId, workspaceId, newestFirst, children }: Props) {
  const t = createUiTokens(theme);
  const toast = useToast();
  const capture = useRpc(captureTodo);
  const [expanded, expand] = useState<number>();
  const [more, showMore] = useState(false);
  const [saving, setSaving] = useState<number>();
  const busy = useRef(false);
  const turns = useMemo(() => newestFirst ? [...data.turns].reverse() : data.turns, [data.turns, newestFirst]);
  const caption = { fontSize: t.font.small, color: t.muted };
  const body = { fontSize: t.font.body, color: t.foreground };

  async function copy(text: string) {
    try {
      await copyText(text);
      toast.show("已复制", { variant: "success" });
    } catch {
      toast.show("复制失败", { variant: "error" });
    }
  }

  async function save(turn: Turn) {
    if (!workspaceId || busy.current) return;
    busy.current = true;
    setSaving(turn.seq);
    try {
      const invoke = getTodoHost(hostId)?.captureTodo ?? capture;
      const text = transcript(turn);
      await invoke({ agentId: data.agentId, workspaceId, hostId, title: turn.question.trim().slice(0, 240),
        outlineExcerpt: text.length > 6000 ? text.slice(0, 3000) + "\n…\n" + text.slice(-2990) : text });
      toast.show("已转入待办", { variant: "success" });
    } catch {
      toast.show("转入待办失败，请检查会话所属工作区", { variant: "error" });
    } finally {
      busy.current = false;
      setSaving(undefined);
    }
  }

  return <FlatList style={{ flex: 1 }} data={turns} keyExtractor={turn => String(turn.seq)}
    ListHeaderComponent={<View style={{ gap: t.space.sm }}>
      {children}
      <Text style={caption}>关键线索 · {data.clues.length}</Text>
      {data.clues.length > 0 && <View style={{ gap: t.space.xs }}>
        {data.clues.slice(0, more ? undefined : 3).map(value =>
          <Pressable key={value} accessibilityRole="button" accessibilityLabel={"复制 " + value}
            onPress={() => void copy(value.replace(/^Run /, ""))}
            style={{ ...row, flexWrap: "nowrap", padding: t.space.xs, borderRadius: t.radius.small, backgroundColor: t.surface1 }}>
            <Text numberOfLines={1} ellipsizeMode="middle" style={{ ...caption, color: t.foreground, flex: 1 }}>{value}</Text>
            <Icon name="Copy" size={t.font.body} color={t.muted} />
          </Pressable>)}
        {data.clues.length > 3 && <Button theme={theme} size="sm" variant="ghost" expanded={more}
          label={more ? "收起线索" : "展开其余 " + (data.clues.length - 3) + " 条"} onPress={() => showMore(!more)} />}
      </View>}
      <Text style={caption}>提问脉络 · {turns.length} · {newestFirst ? "最新在前" : "最早在前"}</Text>
    </View>}
    ListEmptyComponent={<Text style={{ ...caption, paddingVertical: t.space.md }}>暂无用户提问</Text>}
    renderItem={({ item }) => {
      const open = expanded === item.seq;
      return <View style={{ borderBottomWidth: t.stroke.thin, borderColor: t.border, paddingVertical: t.space.xs }}>
        <Pressable accessibilityRole="button" accessibilityState={{ expanded: open }}
          style={{ ...row, flexWrap: "nowrap", paddingVertical: t.space.sm }}
          onPress={() => expand(open ? undefined : item.seq)}>
          <Icon name={open ? "ChevronDown" : "ChevronRight"} size={t.font.body} color={t.muted} />
          <Text style={{ ...body, flex: 1 }} numberOfLines={open ? undefined : 2}>{item.question}</Text>
        </Pressable>
        {open && <View style={{ gap: t.space.sm }}>
          <Text selectable style={body}>{item.answer || "尚无收尾结论"}</Text>
          <View style={row}>
            <Button theme={theme} label="复制" icon="Copy" size="sm" onPress={() => void copy(transcript(item))} />
            <Button theme={theme} label="转待办" icon="ListChecks" size="sm" disabled={!workspaceId || saving !== undefined}
              busy={saving === item.seq} onPress={() => void save(item)} />
          </View>
        </View>}
      </View>;
    }} />;
}
