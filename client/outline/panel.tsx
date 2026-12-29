import { Activity } from "./activity";
import type { PluginTheme } from "@getpaseo/plugin";
import { type PluginAgentPanelProps, useAgent, useRpc, useSettings, useSubscription, useWorkspaceLayout } from "@getpaseo/plugin/client";
import { useLayoutEffect, useState } from "react";
import { Directory } from "./directory";
import { TextInput } from "@getpaseo/plugin/client/ui";
import { Badge, Button, Card, row } from "../ui/primitives";
import { Text, View } from "react-native";
import { outlineSettings, refreshOutline, saveOutlineNote, watchOutline, type Outline } from "../../shared/outline";
import { createUiTokens } from "../ui/tokens";

export function OutlineAgentPanel({ params, workspaceId, host, theme, tab, navigation }: PluginAgentPanelProps) {
  const focused = useWorkspaceLayout(workspaceId, state => {
    const active = state.tabs.find(item => item.id === state.focusedTabId);
    if (active?.panelId === "paseo/agent") return String(active.params.agentId ?? "");
    const visible = state.tabs.filter(item => item.panelId === "paseo/agent" &&
      state.panes.some(pane => pane.activeTabId === item.id));
    return visible.length === 1 ? String(visible[0].params.agentId ?? "") : "";
  });
  const hidden = useWorkspaceLayout(workspaceId, state => state.tabs.some(item => item.id === tab.id)
    && state.focusedTabId !== tab.id && !state.panes.some(pane => pane.activeTabId === tab.id));
  const [last, track] = useState(params.agentId);
  useLayoutEffect(() => track(params.agentId), [params.agentId]);
  useLayoutEffect(() => { if (focused) track(focused); }, [focused]);
  return hidden ? null : <OutlinePanel theme={theme} hostId={host.id} agentId={focused || last}
    openAgent={navigation && (agentId => navigation.openAgent({ agentId, serverId: host.id }))} />;
}

type Props = { theme: PluginTheme; hostId: string; agentId: string; openAgent?(id: string): void };

export function OutlinePanel(props: Props) {
  const settings = useSettings(outlineSettings);
  if (settings.status !== "ready" || !settings.values.enabled) {
    return <Text style={{ color: props.theme.colors.foregroundMuted }}>
      {settings.status === "ready" ? "会话大纲已关闭" : settings.status === "loading" ? "正在读取设置…" : "无法读取会话大纲设置"}
    </Text>;
  }
  return <SessionView key={JSON.stringify([props.hostId, props.agentId])} {...props} newestFirst={settings.values.newestFirst} />;
}

function SessionView({ theme, hostId, agentId, newestFirst, openAgent }: Props & { newestFirst: boolean }) {
  const t = createUiTokens(theme);
  const agent = useAgent({ kind: "agent", hostId, id: agentId, key: JSON.stringify([hostId, agentId]) });
  const [data, set] = useState<Outline>();
  const sub = useSubscription(watchOutline, { agentId }, set);
  const refresh = useRpc(refreshOutline);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const disconnected = sub.status === "error" || sub.status === "closed";
  async function request(full: boolean) {
    setBusy(true);
    setError("");
    try {
      if (!await refresh({ agentId, full })) setError("大纲未连接，请重新打开");
    } catch {
      setError("刷新失败，请重试");
    } finally {
      setBusy(false);
    }
  }
  const disabled = busy || !data || data.refreshing || disconnected;
  const badge = data?.refreshing ? "刷新中" : data?.local ? "仅本地模式" :
    data?.pending ? "有新对话可刷新 · " + data.pending : "最新";
  const message = disconnected ? "大纲连接中断，请重新打开" : !data ? "正在读取对话…" : data.error || error;
  return <View style={{ flex: 1, minHeight: 0, padding: t.space.md, gap: t.space.sm }}>
    <View style={{ ...row, flexWrap: "nowrap" }}>
      <Text numberOfLines={1} style={{ flex: 1, color: t.foreground, fontSize: t.font.title, fontWeight: "700" }}>
        {agent?.title || "会话大纲"}
      </Text>
      {data && !data.error && !disconnected && <Badge theme={theme} label={badge}
        tone={data.refreshing ? "info" : data.local ? "muted" : data.pending ? "warning" : "success"} />}
    </View>
    <View style={row}>
      <Button theme={theme} size="sm" label="增量刷新" icon="RefreshCw" disabled={disabled}
        onPress={() => void request(false)} />
      <Button theme={theme} size="sm" label="全量重算" variant="ghost" disabled={disabled}
        onPress={() => void request(true)} />
    </View>
    {data && <Note theme={theme} data={data} />}
    {!!message && <Text style={{ color: t.foregroundMuted, fontSize: t.font.small }}>{message}</Text>}
    {data && <Directory theme={theme} hostId={hostId} workspaceId={agent?.workspaceId || data.workspaceId}
      data={data} newestFirst={newestFirst}>
      <Activity theme={theme} agentId={agentId} hostId={hostId} approvals={data.approvals} openAgent={openAgent} />
      <Relay theme={theme} data={data} />
    </Directory>}
  </View>;
}

function Relay({ theme, data }: { theme: PluginTheme; data: Outline }) {
  const t = createUiTokens(theme);
  const { card } = data;
  const body = { color: t.foreground, fontSize: t.font.body };
  const caption = { color: t.muted, fontSize: t.font.small };
  return <Card theme={theme} compact style={{ gap: t.space.xs }}>
    <Text style={caption}>接力卡{card && (data.pending || data.local) ? " · 上次结果" : ""}</Text>
    {card ? <>
      <Text style={{ ...body, fontWeight: "700" }}>{card.goal}</Text>
      <View style={{ backgroundColor: t.tint(t.warning), padding: t.space.sm, borderRadius: t.radius.small }}>
        <Text style={{ ...body, fontWeight: "600" }}>卡点 / 待拍板　{card.blocker}</Text>
      </View>
      <Text style={caption}>已定结论与避坑</Text>
      {card.decisions.length ? card.decisions.map((item, i) => <Text key={i} style={body}>· {item}</Text>)
        : <Text style={body}>暂无</Text>}
      <Text style={caption}>阶段节点</Text>
      <Text style={body}>{card.stages.join(" → ")}</Text>
    </> : <Text style={caption}>{data.refreshing ? "正在生成…" : data.local ? "请检查 Next Prompt 配置或稍后重试"
      : data.pending ? "尚未达到自动刷新轮数，可手动刷新" : "等待首轮对话完成"}</Text>}
  </Card>;
}

function Note({ theme, data }: { theme: PluginTheme; data: Outline }) {
  const t = createUiTokens(theme);
  const save = useRpc(saveOutlineNote);
  const [draft, edit] = useState<{ expected: string; note: string }>();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  async function submit() {
    if (!draft || saving) return;
    setSaving(true);
    try {
      if (await save({ agentId: data.agentId, ...draft })) {
        edit(undefined);
        setError("");
      } else {
        setError("便签已变化或连接中断，草稿未保存");
      }
    } catch {
      setError("便签保存失败，请重试");
    } finally {
      setSaving(false);
    }
  }
  return <View style={{ gap: t.space.xs }}>
    <View style={{ ...row, flexWrap: "nowrap" }}>
      <TextInput style={{ flex: 1, minWidth: 0, padding: t.space.sm, color: t.foreground,
        backgroundColor: t.surface1, fontSize: t.font.body, borderRadius: t.radius.small }}
        placeholder={data.noteReady ? "写一行便签…" : "便签读取失败"} placeholderTextColor={t.muted}
        accessibilityLabel="会话便签" editable={data.noteReady && !saving} multiline={false} maxLength={500}
        value={draft?.note ?? data.note} onSubmitEditing={() => void submit()}
        onChangeText={text => {
          const note = text.replace(/[\r\n]+/g, " ");
          edit(note === data.note ? undefined : { note, expected: draft?.expected ?? data.note });
          setError("");
        }} />
      {draft && <Button theme={theme} label="保存" size="sm" disabled={saving} onPress={() => void submit()} />}
    </View>
    {!!error && <View style={row}>
      <Text style={{ color: t.danger, fontSize: t.font.small }}>{error}</Text>
      <Button theme={theme} label="恢复已保存内容" size="sm" variant="ghost"
        onPress={() => { edit(undefined); setError(""); }} />
    </View>}
  </View>;
}
