import type { PluginAgentPanelProps, PluginClientContext } from "@getpaseo/plugin/client";
import { ScrollView } from "@getpaseo/plugin/client/ui";
import { useMemo, useState, useSyncExternalStore } from "react";
import { Text, View } from "react-native";
import { botDraftSchema, boundBotId } from "../../shared/bots";
import { FACTORY_SCREEN_ID } from "../../shared/factory";
import { useFactoryFeed } from "../factory/store";
import { Button, Notice } from "../ui/primitives";
import { font } from "../ui/tokens";
import { BotEditorModal } from "./bot-editor-modal";
import { HandoffModal } from "./handoff-modal";
import { botRuns, useBotAgent } from "./inbox-pane";
import { InspectorPane } from "./inspector-pane";
import { formatBotRpcError } from "./model";
import { BOTS_SCREEN_ID, openBotThread } from "./sidebar-section";
import { useBotHandle, useBots } from "./store";
import type { BotHandle } from "./timeline";

function useAgentDetail(handle: BotHandle | null) {
  const store = useMemo(() => {
    let current = handle?.current() ?? null;
    return {
      read: () => current,
      subscribe(notify: () => void) {
        current = handle?.current() ?? null;
        if (!handle) return () => {};
        return handle.subscribe((update) => {
          current = update.kind === "upsert" ? update.agent : null;
          notify();
        });
      },
    };
  }, [handle]);
  return useSyncExternalStore(store.subscribe, store.read, store.read);
}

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
  const activeHandle = useBotHandle(bot?.activeAgentId ?? null, host.id);
  const activeDetail = useAgentDetail(modal === "handoff" ? activeHandle : null);
  const activeRuntime = activeDetail ?? active;
  const activeStatus = activeDetail?.status ?? active?.status;
  const threadLoading = Boolean(bot?.activeAgentId && !active);
  const threadBusy = activeStatus === "running" || activeStatus === "initializing" ||
    Boolean(activeDetail?.activeTurn || activeDetail?.pendingPermissions?.length || active?.attentionReason === "permission");
  const open = navigation && ((agentId: string, serverId: string) => navigation.openAgent({ agentId, serverId }));
  const close = () => setModal(null);
  return <View style={{ flex: 1, minHeight: 0 }}>
    {store.loading || store.error ? <View style={{ padding: 12 }}>
      <Notice theme={theme} tone={store.error ? "danger" : "muted"}
        message={store.error ? formatBotRpcError(store.error, "无法加载 Bot 档案") : "正在加载 Bot 档案…"} />
    </View> : bot ? <>
      <View style={{ borderBottomWidth: 1, borderBottomColor: theme.colors.border }}>
        <ScrollView horizontal showsHorizontalScrollIndicator={false} style={{ flexGrow: 0 }}
          contentContainerStyle={{ flexDirection: "row", alignItems: "center", gap: 4, paddingHorizontal: 8, paddingVertical: 6 }}>
          <Button theme={theme} size="sm" variant="ghost" icon="LayoutGrid" label="管理台"
            accessibilityLabel="打开 Bot 管理台"
            onPress={() => openScreen({ screenId: BOTS_SCREEN_ID, params: { view: "manage" } })} />
          <Button theme={theme} size="sm" variant="ghost" icon="MessageSquare" label="聊天室"
            accessibilityLabel="在独立聊天室打开"
            onPress={() => openScreen({ screenId: BOTS_SCREEN_ID, params: { botId: bot.id, view: "chatroom" } })} />
          <Button theme={theme} size="sm" variant="ghost" icon="RefreshCw" label="换线程"
            accessibilityLabel="续命换线程" disabled={!bot.activeAgentId}
            onPress={() => { setNavigationError(false); setModal("handoff"); }} />
        </ScrollView>
      </View>
      {navigationError && <View style={{ paddingHorizontal: 10, paddingTop: 8 }}>
        <Notice theme={theme} tone="warning" message="已换线程，请在线程标签中打开新会话。" />
      </View>}
      <InspectorPane key={bot.id} bot={bot} theme={theme} hostId={host.id}
        runs={botRuns(bot, feed.runs)} readHandoff={store.readHandoff}
        onEdit={() => setModal("edit")} openAgent={open && ((id) => open(id, host.id))}
        openRun={(runId) => openScreen({ screenId: FACTORY_SCREEN_ID, params: { runId } })} />
      {modal === "edit" && <BotEditorModal theme={theme} hostId={host.id} bot={bot} initial={bot} onClose={close}
        onSave={async (draft) => { await store.update({ id: bot.id, patch: botDraftSchema.parse(draft) }); }}
        onDelete={async () => { await store.remove({ id: bot.id }); close(); }} />}
      {modal === "handoff" && <HandoffModal bot={bot} theme={theme} onClose={close}
        currentRuntime={{
          ...bot.runtime, provider: activeRuntime?.provider ?? bot.runtime.provider, model: activeRuntime?.model ?? bot.runtime.model,
          thinkingOptionId: activeRuntime ? activeRuntime.thinkingOptionId ?? undefined : bot.runtime.thinkingOptionId,
          modeId: activeRuntime ? activeRuntime.currentModeId ?? undefined : bot.runtime.modeId,
        }}
        threadLoading={threadLoading}
        threadBusy={threadBusy}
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
    </> : <View style={{ padding: 14, gap: 10, alignItems: "flex-start" }}>
      <Text style={{ color: theme.colors.foregroundMuted, fontSize: font.body, lineHeight: 20 }}>
        当前会话尚未绑定 Bot。收编后可配置固定人设、长期记忆与定时巡检，并在独立聊天室中统一管理。
      </Text>
      <Button theme={theme} label="收编当前会话为 Bot" icon="Bot" disabled={store.hostId !== host.id}
        onPress={() => openScreen({ screenId: BOTS_SCREEN_ID, params: { action: "adopt", agentId: params.agentId } })} />
    </View>}
  </View>;
}
