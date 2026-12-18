import type { PluginTheme } from "@getpaseo/plugin";
import { useAgent, useAgents, type AgentRef } from "@getpaseo/plugin/client";
import { Modal, useToast } from "@getpaseo/plugin/client/ui";
import { useMemo, useState } from "react";
import { Switch, Text, View } from "react-native";
import { Button, SearchField, row } from "../ui/primitives";
import { BotForm } from "./bot-editor-modal";
import { botOwnerIds, idleAdoptionBots, isAdoptable, isVisibleUnarchivedAgent, newBotDraft } from "./model";
import type { Bots } from "./store";

function AgentChoice({ reference, theme, select }: {
  reference: AgentRef; theme: PluginTheme; select: () => void;
}) {
  const agent = useAgent(reference);
  if (!agent) return null;
  return <Button theme={theme} size="sm" label={agent.title ?? "未命名会话"} hint={agent.id} onPress={select} />;
}

export function AdoptModal({ theme, store, hostId, initialAgentId, onClose }: {
  theme: PluginTheme; store: Bots; hostId: string; initialAgentId?: string; onClose: () => void;
}) {
  const [query, setQuery] = useState("");
  const [selectedId, setSelectedId] = useState(initialAgentId ?? null);
  const [claimFactoryRuns, setClaimFactoryRuns] = useState(true);
  const [reloadNow, setReloadNow] = useState(false);
  const [targetBotId, setTargetBotId] = useState<string | null>(null);
  const [binding, setBinding] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const toast = useToast();
  const owned = useMemo(() => botOwnerIds(store.bots), [store.bots]);
  const candidates = useAgents({
    hosts: [hostId], where: (agent) => isAdoptable(agent, store.bots, owned, query),
  });
  const selected = useAgent(selectedId ?? "", (agent) => agent);
  const agent = selected?.hostId === hostId && isAdoptable(selected, store.bots, owned, "") ? selected : null;
  const busyAgent = agent?.status === "running" || agent?.status === "initializing" || agent?.requiresAttention && agent.attentionReason === "permission";
  const visibleAgents = useAgents({ hosts: [hostId], where: isVisibleUnarchivedAgent });
  const idleBots = idleAdoptionBots(store.bots, visibleAgents);
  const targetBot = idleBots.find((bot) => bot.id === targetBotId);
  const initial = newBotDraft();
  if (agent) {
    initial.name = (agent.title ?? "").slice(0, 80);
    initial.runtime = {
      provider: agent.provider,
      model: agent.model ?? "",
      modeId: agent.currentModeId ?? undefined,
      thinkingOptionId: agent.thinkingOptionId ?? undefined,
    };
  }

  async function adopt(target: { id: string } | { draft: typeof initial }) {
    if (!agent) throw new Error("所选会话已不可收编");
    const result = await store.adopt({ ...target, agentId: agent.id, claimFactoryRuns, reloadNow: reloadNow && !busyAgent });
    if (result.reload === "busy") toast.show("已收编，会话正在处理任务，已跳过重载", { variant: "info" });
    else if (result.reload === "failed") toast.error("已收编，重载失败");
    else toast.show("会话已收编", { variant: "info" });
  }

  function bind() {
    if (!targetBot || binding) return;
    setBinding(true);
    setError(null);
    void adopt({ id: targetBot.id }).then(onClose).catch((failure: unknown) => {
      setError(failure instanceof Error ? failure.message : "收编失败");
    }).finally(() => setBinding(false));
  }

  const reloadControl = <><View style={row}>
    <Switch value={reloadNow && !busyAgent} disabled={Boolean(busyAgent)}
      accessibilityLabel="收编后立即重载会话以注入人设" onValueChange={setReloadNow} />
    <Text style={{ color: theme.colors.foreground, flexShrink: 1 }}>
      {busyAgent ? "会话正在处理任务，收编时跳过重载" : "收编后立即重载会话以注入人设"}
    </Text>
  </View><View style={row}>
    <Switch value={claimFactoryRuns} accessibilityLabel="同时接管此会话下未完成的工厂任务"
      onValueChange={setClaimFactoryRuns} />
    <Text style={{ color: theme.colors.foreground, flexShrink: 1 }}>同时接管此会话下未完成的工厂任务</Text>
  </View></>;

  return <Modal open title="收编现有会话" onOpenChange={(open) => { if (!open) onClose(); }}>
    <Modal.Content>
      <View style={{ gap: 10 }}>
        {!agent ? <>
          <SearchField theme={theme} value={query} onChangeText={setQuery} placeholder="搜索会话标题或 ID" />
          {candidates.length ? candidates.map((reference) => <AgentChoice key={reference.key} theme={theme}
            reference={reference} select={() => { setSelectedId(reference.id); setReloadNow(false); }} />)
            : <Text style={{ color: theme.colors.foregroundMuted }}>暂无可收编的会话</Text>}
        </> : <>
          <View style={row}>
            <Text style={{ color: theme.colors.foreground, flexShrink: 1 }}>{agent.title ?? agent.id}</Text>
            <Button theme={theme} label="更换会话" size="sm" onPress={() => {
              setSelectedId(null); setTargetBotId(null); setReloadNow(false); setError(null);
            }} />
          </View>
          {idleBots.length > 0 && <View style={row}>
            <Button theme={theme} size="sm" label="创建新 Bot" selected={!targetBot} onPress={() => setTargetBotId(null)} />
            {idleBots.map((bot) => <Button key={bot.id} theme={theme} size="sm" label={`绑定 ${bot.name}`}
              selected={targetBotId === bot.id} onPress={() => setTargetBotId(bot.id)} />)}
          </View>}
          {targetBot ? <>
            {reloadControl}
            {error && <Text accessibilityRole="alert" style={{ color: theme.colors.statusDanger }}>{error}</Text>}
            <Button theme={theme} label="绑定会话" variant="primary" busy={binding} disabled={binding} onPress={bind} />
          </> : <BotForm key={agent.id} theme={theme} hostId={hostId} initial={initial}
            onClose={onClose} onSave={(draft) => adopt({ draft })} submitLabel="收编为 Bot">
            {reloadControl}
          </BotForm>}
        </>}
      </View>
    </Modal.Content>
  </Modal>;
}
