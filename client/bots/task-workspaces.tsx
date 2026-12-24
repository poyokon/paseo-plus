import { TaskCleanup } from "./task-cleanup";
import { useTaskOwner } from "./use-task-owner";
import type { PluginTheme } from "@getpaseo/plugin";
import { UnreadAgentRow } from "../unread-agent-row";
import { isForegroundUnread } from "../sidebar-view/model";
import { useAgents, type AgentRef, usePaseo, useWorkspace, useWorkspaces, type WorkspaceRef } from "@getpaseo/plugin/client";
import { useState } from "react";
import { Text, View } from "react-native";
import { taskOwnerLookup } from "../../shared/bot-workspaces";
import { Button, Card, Notice, row } from "../ui/primitives";
import { useBotList } from "./store";

type Props = { theme: PluginTheme; botId?: string; openAgent?(id: string, host: string): void; open?(id: string, host: string): void };

function useTaskUnread(botId?: string) {
  const { snapshot, error } = useBotList();
  const lookup = useTaskOwner(snapshot?.bots ?? [], snapshot?.hostId ?? null);
  const refs = useWorkspaces({ where: ws => {
    const owner = lookup(ws);
    return !!owner && !ws.archivingAt && (!botId || botId === owner.bot.id);
  } });
  const keys = new Set(refs.map(ref => ref.key));
  const groups = useAgents({
    where: agent => keys.has(agent.workspace.key) && isForegroundUnread(agent),
    groupBy: agent => agent.workspace.key,
  });
  const unread = new Map(groups.map(group => [group.key, group.items] as const));
  return { snapshot, error, lookup, refs, unread };
}

export function TaskUnreadBadge({ botId, theme }: Props) {
  const { unread } = useTaskUnread(botId);
  let count = 0;
  for (const agents of unread.values()) count += agents.length;
  return count ? <Text accessibilityLabel={`未读子会话 ${count}`} style={{
    backgroundColor: theme.colors.surface2, color: theme.colors.statusWarning,
    borderRadius: 10, paddingHorizontal: 7, fontSize: 12, fontWeight: "700",
  }}>{count}</Text> : null;
}

export function TaskWorkspaces(props: Props) {
  const { snapshot, error, lookup, refs, unread } = useTaskUnread(props.botId);
  if (error) return <Notice theme={props.theme} tone="danger" message={error} />;
  return <View style={{ gap: 10 }}>
    <Text style={{ color: props.theme.colors.foregroundMuted, fontSize: 12, fontWeight: "600" }}>任务工作区 · {snapshot ? refs.length : "加载中"}</Text>
    {refs.map(ref => <TaskRow key={ref.key} {...props} reference={ref} agents={unread.get(ref.key) ?? []} lookup={lookup} />)}
    {snapshot && <Card theme={props.theme} compact>
      {!refs.length && <Text style={{ color: props.theme.colors.foregroundMuted }}>暂无任务工作区</Text>}
      <TaskCleanup key={JSON.stringify([snapshot.hostId, props.botId])} theme={props.theme} botId={props.botId} lookup={lookup} />
    </Card>}
  </View>;
}

function TaskRow({ theme, reference, lookup, open, agents, openAgent }: Props & {
  agents: readonly AgentRef[]; reference: WorkspaceRef; lookup: ReturnType<typeof taskOwnerLookup>;
}) {
  const ws = useWorkspace(reference);
  const paseo = usePaseo();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  const owner = ws && lookup(ws);
  if (!ws || !owner) return null;
  const pinned = !!ws.pinnedAt;
  return <Card theme={theme} compact>
    <Text style={{ color: theme.colors.foregroundMuted }}>{owner.bot.name} · {owner.topic.title || ws.projectDisplayName}</Text>
    <Text style={{ color: theme.colors.foreground }}>{ws.title || ws.name} · {ws.indicatorLabel || ws.indicator}</Text>
    <Text style={{ color: theme.colors.foregroundMuted }}>未读子会话 · {agents.length}</Text>
    {agents.map(ref => <UnreadAgentRow key={ref.key} reference={ref} theme={theme} task openAgent={openAgent} />)}
    <View style={row}>
      {open && <Button theme={theme} label="打开" onPress={() => open(ws.id, ws.hostId)} />}
      <Button theme={theme} disabled={busy} label={pinned ? "交还 Bot 并取消置顶" : "接管并置顶"} onPress={async () => {
        setBusy(true);
        setError(false);
        try { await paseo.workspaces.ref(reference).setPinned(!pinned); }
        catch { setError(true); }
        finally { setBusy(false); }
      }} />
    </View>
    {error && <Notice theme={theme} tone="danger" message="置顶状态更新失败，请重试。" />}
  </Card>;
}
