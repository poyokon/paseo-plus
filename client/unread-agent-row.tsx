import type { PluginTheme } from "@getpaseo/plugin";
import { useState } from "react";
import { Button, Notice, row } from "./ui/primitives";
import { canArchiveFinishedSubagent, isForegroundUnread } from "./sidebar-view/model";
import { usePaseo, useAgent, useWorkspace, type AgentRef } from "@getpaseo/plugin/client";
import { Text, View } from "react-native";

const archiving = new Set<string>();

export function UnreadAgentRow({ reference, theme, openAgent, task }: {
  openAgent?(id: string, host: string): void;
  task?: boolean;
  reference: AgentRef; theme: PluginTheme;
}) {
  const agent = useAgent(reference);
  const ws = useWorkspace(agent?.workspace ?? "");
  const paseo = usePaseo();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  if (!agent || !isForegroundUnread(agent) || ws?.archivingAt) return null;
  const eligible = canArchiveFinishedSubagent(agent);
  async function archive() {
    if (!agent || !canArchiveFinishedSubagent(agent) || archiving.has(reference.key)) return;
    archiving.add(reference.key);
    setBusy(true);
    setFailed(false);
    try {
      await paseo.agents.ref(agent.ref).archive();
    } catch {
      setFailed(true);
    } finally {
      archiving.delete(reference.key);
      setBusy(false);
    }
  }
  return <View style={{ padding: 8, gap: 4 }}>
    <Text numberOfLines={1} style={{ color: theme.colors.foreground }}>{agent.title || "未命名会话"}</Text>
    <Text numberOfLines={1} style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>
      {ws?.title || ws?.name || agent.workspace.id} · {agent.attentionReason === "permission" ? "待审批" : agent.status}
    </Text>
    <View style={row}>
      <Button theme={theme} size="sm" label={task ? "打开会话" : "打开"} disabled={!openAgent || busy}
        onPress={() => openAgent?.(agent.id, agent.hostId)} />
      <Button theme={theme} size="sm" label={task ? "归档子会话" : "归档"} busy={busy} showBusyIndicator
        disabled={!eligible || busy} onPress={archive} />
    </View>
    {failed && <Notice theme={theme} tone="danger" message="归档子会话失败，请检查会话状态后重试。" />}
  </View>;
}
