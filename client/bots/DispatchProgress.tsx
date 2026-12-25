import type { PluginTheme } from "@getpaseo/plugin";
import { useAgents } from "@getpaseo/plugin/client";
import { useState } from "react";
import { Pressable, ScrollView, Text, View } from "react-native";
import { Button, row } from "../ui/primitives";
import { isVisibleUnarchivedAgent } from "./model";

const states = ["待审批", "失败", "执行中", "等待中", "已结束"] as const;
type Child = { id: string; title: string; model?: string; state: typeof states[number] };

export function useDelegations(hostId: string, agentId: string) {
  const groups = useAgents({
    hosts: [hostId],
    where: agent => {
      if (agent.hostId !== hostId || agent.id === agentId || agent.background ||
          !isVisibleUnarchivedAgent(agent)) return false;
      const parents = [agent.parentAgentId, agent.parentAgent?.id, agent.labels?.["paseo.parent-agent-id"]].filter(Boolean);
      return parents.length > 0 && parents.every(id => id === agentId) &&
        (agent.parentAgent?.hostId ?? hostId) === hostId &&
        (agent.labels?.["paseo.parent-server-id"] ?? hostId) === hostId;
    },
    groupBy: agent => {
      const waiting = (agent as { waitingOn?: number }).waitingOn ?? agent.backgroundWork?.count;
      const state = agent.attentionReason === "permission" ? "待审批"
        : agent.status === "error" || agent.attentionReason === "error" ? "失败"
        : agent.status === "running" || agent.status === "initializing" ? "执行中"
        : waiting > 0 ? "等待中" : "已结束";
      return { key: agent.id, title: JSON.stringify({
        title: agent.title || agent.labels?.role || "子会话", model: agent.model || agent.provider, state,
      }) };
    },
  });
  const children: Child[] = groups.map(group => ({ id: group.key, ...JSON.parse(group.title!) }));
  return children.sort((a, b) => states.indexOf(a.state) - states.indexOf(b.state));
}

export function DispatchProgress({ theme, agents, open }: {
  theme: PluginTheme; agents: Child[]; open?: (id: string) => void;
}) {
  const [expanded, toggle] = useState(false);
  if (!agents.length) return null;
  const { colors } = theme;
  const summary = states.flatMap(state => {
    const count = agents.filter(agent => agent.state === state).length;
    return count ? [state + " " + count] : [];
  }).join(" · ");
  const color = (state: Child["state"]) => state === "待审批" ? colors.statusWarning
    : state === "失败" ? colors.statusDanger : state === "已结束" ? colors.statusSuccess : colors.accent;
  return <View style={{ marginHorizontal: 14, paddingVertical: 4, gap: 4 }}>
    <Pressable accessibilityRole="button" accessibilityLabel="派工进度" accessibilityHint={summary} accessibilityState={{ expanded }}
      onPress={() => toggle(value => !value)} style={{ paddingVertical: 5, gap: 5 }}>
      <View style={{ ...row, flexWrap: "nowrap" }}>
        <Text style={{ color: colors.foreground, fontSize: 13, fontWeight: "600" }}>派工 · {agents.length}</Text>
        <Text style={{ flex: 1, color: colors.foregroundMuted, fontSize: 12 }}>{summary}</Text>
        <Text style={{ color: colors.foreground, fontSize: 12 }}>{expanded ? "收起" : "展开"}</Text>
      </View>
      <View style={{ flexDirection: "row", gap: 3 }}>
        {agents.map(agent => <View key={agent.id} style={{ flex: 1, height: 3, borderRadius: 2,
          backgroundColor: color(agent.state) }} />)}
      </View>
    </Pressable>
    {expanded && <ScrollView keyboardShouldPersistTaps="handled" style={{ maxHeight: 142 }}>
      {agents.map(agent => <View key={agent.id} style={{ ...row, flexWrap: "nowrap", paddingVertical: 3 }}>
        <View style={{ flex: 1, minWidth: 0 }}>
          <Text numberOfLines={1} style={{ color: colors.foreground, fontSize: 13 }}>{agent.title}</Text>
          {!!agent.model && <Text numberOfLines={1} style={{ color: colors.foregroundMuted, fontSize: 12 }}>{agent.model}</Text>}
        </View>
        <Text style={{ color: color(agent.state), fontSize: 12 }}>{agent.state}</Text>
        {open && <Button theme={theme} size="sm" label="打开" accessibilityLabel={"打开子会话 " + agent.title}
          onPress={() => open(agent.id)} />}
      </View>)}
    </ScrollView>}
  </View>;
}
