import type { PluginAgentPanelProps, PluginClientContext } from "@getpaseo/plugin/client";
import { useState } from "react";
import { View } from "react-native";
import { botDraftSchema, boundBotId } from "../../shared/bots";
import { FACTORY_SCREEN_ID } from "../../shared/factory";
import { useFactoryFeed } from "../factory/store";
import { Button, Notice, row } from "../ui/primitives";
import { BotEditorModal } from "./bot-editor-modal";
import { HandoffModal } from "./handoff-modal";
import { botRuns, useBotAgent } from "./inbox-pane";
import { InspectorPane } from "./inspector-pane";
import { BOTS_SCREEN_ID, openBotThread } from "./sidebar-section";
import { useBots } from "./store";

export function BotAgentPanel({ params, theme, host, navigation, openScreen, workspaceLayout }: PluginAgentPanelProps &
  Pick<PluginClientContext, "openScreen" | "workspaceLayout">) {
  const store = useBots();
  const feed = useFactoryFeed();
  const [modal, setModal] = useState<"edit" | "handoff" | null>(null);
  const [navigationError, setNavigationError] = useState(false);
  const agent = useBotAgent(params.agentId, host.id);
  const bot = store.hostId === host.id ? store.bots.find((entry) =>
    entry.activeAgentId === params.agentId || entry.threads.some(({ agentId }) => agentId === params.agentId) ||
    Boolean(agent && boundBotId(agent) === entry.id)) : undefined;
  const active = useBotAgent(bot?.activeAgentId ?? null, host.id);
  const open = navigation && ((agentId: string, serverId: string) => navigation.openAgent({ agentId, serverId }));
  const close = () => setModal(null);
  return <View style={{ flex: 1, minHeight: 0 }}>
    {store.loading || store.error ? <View style={{ padding: 12 }}>
      <Notice theme={theme} message={store.error ?? "正在加载 Bot 档案…"} />
    </View> : bot ? <>
      <View style={{ ...row, flexWrap: "wrap", padding: 10 }}>
        <Button theme={theme} size="sm" label="打开 Bot 管理台"
          onPress={() => openScreen({ screenId: BOTS_SCREEN_ID, params: { view: "manage" } })} />
        <Button theme={theme} size="sm" label="在独立聊天室打开"
          onPress={() => openScreen({ screenId: BOTS_SCREEN_ID, params: { botId: bot.id, view: "chatroom" } })} />
        <Button theme={theme} size="sm" label="续命换线程" disabled={!bot.activeAgentId}
          onPress={() => { setNavigationError(false); setModal("handoff"); }} />
      </View>
      {navigationError && <Notice theme={theme} message="已换线程，请在线程标签中打开新会话。" />}
      <InspectorPane key={bot.id} bot={bot} theme={theme} hostId={host.id}
        runs={botRuns(bot, feed.runs)} readHandoff={store.readHandoff}
        onEdit={() => setModal("edit")} openAgent={open && ((id) => open(id, host.id))}
        openRun={(runId) => openScreen({ screenId: FACTORY_SCREEN_ID, params: { runId } })} />
      {modal === "edit" && <BotEditorModal theme={theme} hostId={host.id} bot={bot} initial={bot} onClose={close}
        onSave={async (draft) => { await store.update({ id: bot.id, patch: botDraftSchema.parse(draft) }); }}
        onDelete={async () => { await store.remove({ id: bot.id }); close(); }} />}
      {modal === "handoff" && <HandoffModal bot={bot} theme={theme} onClose={close}
        currentRuntime={{
          ...bot.runtime, provider: active?.provider ?? bot.runtime.provider, model: active?.model ?? bot.runtime.model,
          thinkingOptionId: active ? active.thinkingOptionId ?? undefined : bot.runtime.thinkingOptionId,
          modeId: active ? active.currentModeId ?? undefined : bot.runtime.modeId,
        }}
        threadBusy={!active || active.status === "running" || active.status === "initializing"}
        handoff={async (input) => {
          const result = await store.handoff(input);
          if (open) {
            try {
              openBotThread(result, host.id, open, workspaceLayout);
            } catch {
              setNavigationError(true);
            }
          }
          return result;
        }} />}
    </> : <View style={{ padding: 12 }}>
      <Button theme={theme} label="收编当前会话为 Bot" icon="Sparkles" disabled={store.hostId !== host.id}
        onPress={() => openScreen({ screenId: BOTS_SCREEN_ID, params: { action: "adopt", agentId: params.agentId } })} />
    </View>}
  </View>;
}
