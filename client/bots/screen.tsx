import { usePaseo, useSettings, type PluginClientContext, type PluginOpenScreenInput, type PluginScreenProps } from "@getpaseo/plugin/client";
import { Modal, ScrollView } from "@getpaseo/plugin/client/ui";
import { useState } from "react";
import { Text, View } from "react-native";
import { botDraftSchema, botsSettings } from "../../shared/bots";
import { FACTORY_SCREEN_ID } from "../../shared/factory";
import { useFactoryFeed } from "../factory/store";
import { Button, Notice, row } from "../ui/primitives";
import { AdoptModal } from "./adopt-modal";
import { BotEditorModal } from "./bot-editor-modal";
import { ChatPane } from "./chat-pane";
import { botRuns, InboxPane } from "./inbox-pane";
import { InspectorPane } from "./inspector-pane";
import { newBotDraft, sortBots } from "./model";
import { BotsSection } from "./sidebar-section";
import { useBotHandle, useBots } from "./store";

type OpenScreen = (input: PluginOpenScreenInput) => void;
type Editor = "create" | "adopt" | "edit" | null;

type BotsScreenProps = PluginScreenProps & Pick<PluginClientContext, "openScreen" | "workspaceLayout" | "openSettings">;

export function BotsScreen(props: BotsScreenProps) {
  const { host, params, theme, navigation, openScreen, openSettings, workspaceLayout } = props;
  const settings = useSettings(botsSettings);
  const store = useBots();
  const key = JSON.stringify([host.id, params.botId, params.action, params.agentId]);
  if (params.view === "chatroom" ||
      (params.view !== "manage" && settings.status === "ready" && settings.values.openMode === "chatroom")) {
    return <BotsRoom key={key} {...props} />;
  }
  return <ScrollView style={{ flex: 1, backgroundColor: theme.colors.surface0 }}
    contentContainerStyle={{ padding: 16, gap: 12, width: "100%", maxWidth: 720, alignSelf: "center" }}>
    <Text style={{ color: theme.colors.foreground, fontSize: 20, fontWeight: "700" }}>Bot 管理台</Text>
    <BotsSection key={key} theme={theme} store={store} openScreen={openScreen} workspaceLayout={workspaceLayout}
      open={navigation && ((agentId, serverId) => navigation.openAgent({ agentId, serverId }))}
      management={{ action: params.action, agentId: params.agentId, openSettings: () => openSettings("bots") }} />
  </ScrollView>;
}

function BotsRoom({ params, theme, layout, host, navigation, openScreen }: PluginScreenProps & { openScreen: OpenScreen }) {
  const store = useBots();
  const feed = useFactoryFeed();
  const paseo = usePaseo();
  const [selected, setSelected] = useState<string | null>(params.botId ?? null);
  const [inbox, showInbox] = useState(!params.botId);
  const [inspector, showInspector] = useState(!layout.compact);
  const [editor, setEditor] = useState<Editor>(params.action === "create" || params.action === "adopt" ? params.action : null);
  const [localThread, setLocalThread] = useState<{ botId: string; previous: string | null; agentId: string } | null>(null);
  const bot = store.bots.find(({ id }) => id === selected)
    ?? (!layout.compact && !selected ? sortBots(store.bots)[0] : undefined);
  const hostId = store.hostId;
  const activeId = bot && localThread?.botId === bot.id && localThread.previous === bot.activeAgentId
    ? localThread.agentId : bot?.activeAgentId ?? null;
  const handle = useBotHandle(activeId, hostId);
  const openAgent = navigation && hostId ? (agentId: string) => navigation.openAgent({ agentId, serverId: hostId }) : undefined;
  const openRun = (runId: string) => openScreen({ screenId: FACTORY_SCREEN_ID, params: { runId } });
  const compactInbox = layout.compact && (inbox || !bot);
  const closeEditor = () => setEditor(null);
  const edit = () => setEditor("edit");
  const inspectorPane = bot && hostId && <InspectorPane key={bot.id} bot={bot} hostId={hostId} theme={theme}
    readHandoff={store.readHandoff} runs={botRuns(bot, feed.runs)} openAgent={openAgent} onEdit={edit} openRun={openRun} />;

  return <View style={{ flex: 1, minHeight: 0, backgroundColor: theme.colors.surface0 }}>
    <View style={{ flex: 1, minHeight: 0, flexDirection: "row" }}>
      {(!layout.compact || compactInbox) && <View style={layout.compact ? { flex: 1 } : {
        width: "24%", maxWidth: 300, minWidth: 210, borderRightWidth: 1, borderColor: theme.colors.border,
      }}>
        <InboxPane theme={theme} store={store} activeId={bot?.id ?? null} runs={feed.runs}
          onSelect={(id) => { setSelected(id); showInbox(false); if (layout.compact) showInspector(false); }}
          onCreate={() => setEditor("create")} onAdopt={() => setEditor("adopt")} />
      </View>}
      {bot && hostId ? <View style={compactInbox ? { display: "none" } : { flex: 1, minWidth: 0 }}>
        <ChatPane key={bot.id} bot={bot} hostId={hostId} handle={handle} surface={{ theme, layout, host }}
          visible={!compactInbox && !(layout.compact && inspector)} markRead={store.markRead}
          handoff={async (input) => {
            const result = await store.handoff(input);
            setLocalThread({ botId: bot.id, previous: bot.activeAgentId, agentId: result.agentId });
            return result;
          }}
          ensure={async () => {
            const result = await store.ensure({ id: bot.id });
            setLocalThread({ botId: bot.id, previous: bot.activeAgentId, agentId: result.agentId });
            return paseo.agents.ref({ kind: "agent", id: result.agentId, hostId, key: JSON.stringify([hostId, result.agentId]) });
          }}
          onEdit={edit} onBack={layout.compact ? () => { showInbox(true); showInspector(false); } : undefined}
          onInspector={() => showInspector(!inspector)} inspectorOpen={inspector} openAgent={openAgent} openRun={openRun} />
      </View> : !layout.compact && <View style={{ flex: 1, justifyContent: "center", padding: 20 }}>
        <Notice theme={theme} message={store.loading ? "正在加载聊天室…" : "从收件箱选择 Bot，或新建一个 Bot。"} />
      </View>}
      {!layout.compact && inspector && inspectorPane && <View style={{ width: "29%", minWidth: 225,
        maxWidth: 350, borderLeftWidth: 1, borderColor: theme.colors.border }}>
        <View style={{ ...row, justifyContent: "space-between", paddingHorizontal: 12, paddingTop: 8 }}>
          <Text style={{ color: theme.colors.foreground, fontWeight: "700" }}>会话详情</Text>
          <Button theme={theme} size="sm" label="" icon="PanelRightClose" accessibilityLabel="收起会话详情" onPress={() => showInspector(false)} />
        </View>
        {inspectorPane}
      </View>}
    </View>
    {layout.compact && inspector && inspectorPane && !compactInbox && <Modal title="会话详情" open
      onOpenChange={(open) => { if (!open) showInspector(false); }}>
      <Modal.Content scrollable={false} style={{ minHeight: 340, flex: 1 }}>{inspectorPane}</Modal.Content>
    </Modal>}
    {hostId && editor === "adopt" && <AdoptModal theme={theme} hostId={hostId} store={store}
      initialAgentId={params.agentId} onClose={closeEditor} />}
    {hostId && (editor === "create" || (editor === "edit" && bot)) && <BotEditorModal
      key={editor === "edit" ? bot?.id : "create"} theme={theme} hostId={hostId}
      bot={editor === "edit" ? bot : undefined} initial={editor === "edit" && bot ? bot : newBotDraft()}
      onClose={closeEditor} onSave={async (draft) => {
        if (editor === "edit" && bot) await store.update({ id: bot.id, patch: botDraftSchema.parse(draft) });
        else {
          const created = await store.create(draft);
          setSelected(created.id);
          showInbox(false);
        }
      }} onDelete={editor === "edit" && bot ? async () => {
        await store.remove({ id: bot.id });
        setSelected(null);
        showInbox(true);
      } : undefined} />}
  </View>;
}
