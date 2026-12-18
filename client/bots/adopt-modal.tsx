import type { PluginTheme } from "@getpaseo/plugin";
import { useAgent, useAgents, useWorkspace, type AgentRef } from "@getpaseo/plugin/client";
import { Modal, ScrollView, useToast } from "@getpaseo/plugin/client/ui";
import { useMemo, useRef, useState } from "react";
import { Switch, Text, View } from "react-native";
import { Button, Notice, SearchField, row } from "../ui/primitives";
import { font, space } from "../ui/tokens";
import { BotForm } from "./bot-editor-modal";
import { botOwnerIds, formatBotRpcError, idleAdoptionBots, isAdoptable, isVisibleUnarchivedAgent, newBotDraft } from "./model";
import type { Bots } from "./store";

function AgentChoice({ reference, theme, select }: {
  reference: AgentRef; theme: PluginTheme; select: () => void;
}) {
  const agent = useAgent(reference);
  const workspace = useWorkspace(agent?.workspace ?? "");
  if (!agent) return null;
  const workspaceLabel = workspace ? (workspace.title ?? workspace.name) : null;
  const modelLabel = agent.model ? `${agent.provider}/${agent.model}` : agent.provider;
  const subtitle = [workspaceLabel, modelLabel].filter(Boolean).join(" · ") || "现有会话";
  return <Button theme={theme} size="sm" label={agent.title ?? "未命名会话"} hint={subtitle} onPress={select} />;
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
  const [formBusy, setFormBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const bindLockRef = useRef(false);
  const formBusyRef = useRef(false);
  const toast = useToast();

  const owned = useMemo(() => botOwnerIds(store.bots), [store.bots]);
  const candidates = useAgents({
    hosts: [hostId], where: (agent) => isAdoptable(agent, store.bots, owned, query),
  });
  const selected = useAgent(selectedId ?? "", (agent) => agent);
  const agent = selected?.hostId === hostId && isAdoptable(selected, store.bots, owned, "") ? selected : null;
  const selectedWorkspace = useWorkspace(agent?.workspace ?? "");
  const busyAgent = agent?.status === "running" || agent?.status === "initializing" || (agent?.requiresAttention && agent.attentionReason === "permission");
  const visibleAgents = useAgents({ hosts: [hostId], where: isVisibleUnarchivedAgent });
  const idleBots = idleAdoptionBots(store.bots, visibleAgents);
  const targetBot = idleBots.find((bot) => bot.id === targetBotId);
  const anyBusy = binding || formBusy;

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
    else toast.show("会话已收编", { variant: "success" });
  }

  function bind() {
    if (!targetBot || bindLockRef.current) return;
    bindLockRef.current = true;
    setBinding(true);
    setError(null);
    void adopt({ id: targetBot.id }).then(onClose).catch((failure: unknown) => {
      setError(formatBotRpcError(failure, "收编失败，请稍后重试。"));
    }).finally(() => {
      bindLockRef.current = false;
      setBinding(false);
    });
  }

  const intro = (
    <Text style={{ color: theme.colors.foregroundMuted, fontSize: font.small, lineHeight: 19 }}>
      将现有会话绑定为 Bot，完整保留原有聊天记录与上下文。
    </Text>
  );

  const selectedSubtitle = agent
    ? [
      selectedWorkspace ? (selectedWorkspace.title ?? selectedWorkspace.name) : null,
      agent.model ? `${agent.provider}/${agent.model}` : agent.provider,
    ].filter(Boolean).join(" · ")
    : "";

  const selectedHeader = agent && <View style={{ gap: space.sm }}>
    {intro}
    <View style={{ ...row, justifyContent: "space-between", flexWrap: "nowrap" }}>
      <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
        <Text numberOfLines={1} style={{ color: theme.colors.foreground, fontWeight: "600" }}>
          {agent.title ?? "未命名会话"}
        </Text>
        {selectedSubtitle ? (
          <Text numberOfLines={1} style={{ color: theme.colors.foregroundMuted, fontSize: font.small }}>
            {selectedSubtitle}
          </Text>
        ) : null}
      </View>
      <Button
        theme={theme}
        label="更换会话"
        size="sm"
        disabled={anyBusy}
        onPress={() => {
          setSelectedId(null);
          setTargetBotId(null);
          setReloadNow(false);
          setError(null);
        }}
      />
    </View>
    {idleBots.length > 0 && <View style={row}>
      <Button theme={theme} size="sm" label="创建新 Bot" disabled={anyBusy} selected={!targetBot} onPress={() => setTargetBotId(null)} />
      {idleBots.map((bot) => (
        <Button key={bot.id} theme={theme} size="sm" label={`绑定 ${bot.name}`} disabled={anyBusy}
          selected={targetBotId === bot.id} onPress={() => setTargetBotId(bot.id)} />
      ))}
    </View>}
  </View>;

  const reloadControl = <View style={{ gap: space.sm }}>
    <View style={row}>
      <Switch value={reloadNow && !busyAgent} disabled={Boolean(busyAgent) || anyBusy}
        accessibilityLabel="收编后立即重载会话以注入人设" onValueChange={setReloadNow} />
      <Text style={{ color: theme.colors.foreground, flexShrink: 1 }}>
        {busyAgent ? "会话正在处理任务，收编时跳过重载" : "收编后立即重载会话以注入人设"}
      </Text>
    </View>
    <View style={row}>
      <Switch value={claimFactoryRuns} disabled={anyBusy} accessibilityLabel="同时接管此会话下未完成的工厂任务"
        onValueChange={setClaimFactoryRuns} />
      <Text style={{ color: theme.colors.foreground, flexShrink: 1 }}>同时接管此会话下未完成的工厂任务</Text>
    </View>
  </View>;

  return <Modal
    open
    title="收编现有会话"
    onOpenChange={(open) => { if (!open && !bindLockRef.current && !formBusyRef.current) onClose(); }}
  >
    <Modal.Content scrollable={false} style={{ flex: 1, minHeight: 300, padding: 0 }}>
      {!agent ? (
        <ScrollView style={{ flex: 1, minHeight: 0 }} keyboardShouldPersistTaps="handled"
          contentContainerStyle={{ padding: space.lg, gap: space.md }}>
          {intro}
          <SearchField theme={theme} value={query} onChangeText={setQuery} placeholder="搜索会话标题或 ID" />
          <View style={{ gap: space.sm }}>
            {candidates.length ? candidates.map((reference) => (
              <AgentChoice key={reference.key} theme={theme} reference={reference}
                select={() => { setSelectedId(reference.id); setReloadNow(false); setError(null); }} />
            )) : <Notice theme={theme} message="暂无可收编的会话。" />}
          </View>
        </ScrollView>
      ) : targetBot ? (
        <View style={{ flex: 1, minHeight: 0 }}>
          <ScrollView style={{ flex: 1, minHeight: 0 }} keyboardShouldPersistTaps="handled"
            contentContainerStyle={{ padding: space.lg, gap: space.md }}>
            {selectedHeader}
            {reloadControl}
          </ScrollView>
          <View style={{
            borderTopWidth: 1, borderTopColor: theme.colors.border,
            backgroundColor: theme.colors.surface0,
            paddingHorizontal: space.lg, paddingVertical: space.md, gap: space.sm,
          }}>
            {error && <Notice theme={theme} tone="danger" message={error} />}
            <View style={row}>
              <Button theme={theme} label="绑定会话" variant="primary" busy={binding} disabled={binding} onPress={bind} />
              <Button theme={theme} label="取消" disabled={binding} onPress={onClose} />
            </View>
          </View>
        </View>
      ) : (
        <BotForm
          key={agent.id}
          theme={theme}
          hostId={hostId}
          initial={initial}
          header={selectedHeader}
          stickyFooter
          onBusyChange={(next) => { formBusyRef.current = next; setFormBusy(next); }}
          onClose={onClose}
          onSave={(draft) => adopt({ draft })}
          submitLabel="收编为 Bot"
        >
          {reloadControl}
        </BotForm>
      )}
    </Modal.Content>
  </Modal>;
}
