import type { PluginTheme } from "@getpaseo/plugin";
import { useToast } from "@getpaseo/plugin/client/ui";
import { useState } from "react";
import { Pressable, Text, View } from "react-native";
import { boundBotId, upstreamBotId } from "../../shared/bots";
import { FACTORY_RUN_LABEL, isFactoryPermissionWaiting } from "../../shared/factory";
import { botRuns, useBotAgent } from "../bots/identity";
import { useBotList } from "../bots/store";
import { runStatusBadge, runTitle } from "../factory/model";
import { useFactoryFeed } from "../factory/store";
import { Badge, Button, row } from "../ui/primitives";
import { createUiTokens } from "../ui/tokens";

type Props = {
  theme: PluginTheme; hostId: string; agentId: string; approvals: string[]; openAgent?(id: string): void;
};

export function Activity({ theme, hostId, agentId, approvals, openAgent }: Props) {
  const agent = useBotAgent(agentId, hostId);
  const { snapshot } = useBotList();
  const feed = useFactoryFeed();
  const toast = useToast();
  const [all, showAll] = useState(false);
  const botId = agent && (boundBotId(agent) ?? upstreamBotId(agent));
  const bot = snapshot?.hostId === hostId && snapshot.bots.find(item => item.id === botId ||
    item.activeAgentId === agentId || item.threads.some(thread => thread.agentId === agentId));
  const related = new Set(bot ? botRuns(bot, feed.runs) : []);
  const runId = agent?.labels[FACTORY_RUN_LABEL] ?? agent?.metadata[FACTORY_RUN_LABEL];
  const runs = feed.runs.filter(run => !run.archivedAt && (related.has(run) || run.id === runId ||
    (botId && run.originBotId === botId) || run.originAgentId === agentId || run.activeAgentId === agentId ||
    run.leadAgentId === agentId || Object.values(run.slotAgentIds ?? {}).includes(agentId) ||
    run.dispatches?.some(dispatch => dispatch.agentId === agentId) ||
    run.reviewShards?.some(shard => shard.agentId === agentId)));
  if (!bot && !botId && !runId && !runs.length) return null;
  const waiting = runs.filter(isFactoryPermissionWaiting);
  const ordered = [...waiting, ...runs.filter(run => !isFactoryPermissionWaiting(run))];
  const pending = approvals.length ? approvals : agent?.attentionReason === "permission" ? ["会话授权"] : [];
  const t = createUiTokens(theme);
  return <View style={{ gap: t.space.xs }}>
    <View style={row}>
      <Text style={{ fontSize: t.font.small, color: t.muted }}>{bot ? bot.name : botId ? "Bot" : "工厂"} · {runs.length} 项任务</Text>
      {waiting.length > 0 && <Badge theme={theme} tone="warning" label={waiting.length + " 项任务待审批"} />}
    </View>
    {pending.map((title, index) => <Button key={index} theme={theme} label={"待审批 · " + title} size="sm"
      tone="warning" disabled={!openAgent} onPress={() => openAgent?.(agentId)} />)}
    {ordered.slice(0, all ? undefined : 3).map(run => {
      const { label, tone } = runStatusBadge(run);
      const needsApproval = isFactoryPermissionWaiting(run);
      return <Pressable key={run.id} accessibilityRole="button" style={{ ...row, flexWrap: "nowrap", paddingVertical: t.space.xs }}
        onPress={() => {
          if (!(needsApproval ? feed.openPermission(run.id) : feed.openOverview(run.id))) toast.error("无法打开工厂任务");
        }}>
        <Badge theme={theme} tone={tone} label={run.status === "failed" ? "失败" : label} />
        <Text numberOfLines={1} style={{ flex: 1, color: t.foreground, fontSize: t.font.small }}>{runTitle(run)}</Text>
      </Pressable>;
    })}
    {runs.length > 3 && <Button theme={theme} size="sm" variant="ghost" expanded={all}
      label={all ? "收起任务" : "查看全部任务"} onPress={() => showAll(!all)} />}
  </View>;
}
