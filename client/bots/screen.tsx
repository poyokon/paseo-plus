import { usePaseo, useSettings, type PluginClientContext, type PluginOpenScreenInput, type PluginScreenProps } from "@getpaseo/plugin/client";
import { Icon, ScrollView, useToast } from "@getpaseo/plugin/client/ui";
import { useLayoutEffect, useRef, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { botDraftSchema, botsSettings } from "../../shared/bots";
import { FACTORY_SCREEN_ID } from "../../shared/factory";
import { useFactoryFeed } from "../factory/store";
import { Button, Notice, row } from "../ui/primitives";
import { AdoptModal } from "./adopt-modal";
import { BotEditorModal } from "./bot-editor-modal";
import { ChatPane } from "./chat-pane";
import { botRuns, InboxPane } from "./inbox-pane";
import { InspectorPane } from "./inspector-pane";
import { formatBotRpcError, newBotDraft, sortBots } from "./model";
import { BOTS_SCREEN_ID, BotsSection } from "./sidebar-section";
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

type RoomTier = "single" | "two" | "three";

function roomTier(width: number): RoomTier {
  if (width < 680) return "single";
  if (width >= 1060) return "three";
  return "two";
}

function BotsRoom({ params, theme, layout, host, navigation, openScreen, openSettings }: PluginScreenProps & {
  openScreen: OpenScreen; openSettings: PluginClientContext["openSettings"];
}) {
  const store = useBots();
  const feed = useFactoryFeed();
  const paseo = usePaseo();
  const toast = useToast();
  const initialWidth = layout.compact ? 400 : 1200;
  const [containerWidth, setContainerWidth] = useState(initialWidth);
  const tier = roomTier(containerWidth);
  const singlePane = tier === "single";
  const twoPane = tier === "two";
  const threePane = tier === "three";
  const prevTier = useRef<RoomTier>(roomTier(initialWidth));
  const userToggledInspector = useRef(false);
  const [selected, setSelected] = useState<string | null>(params.botId ?? null);
  const [pinnedBotId, setPinnedBotId] = useState<string | null>(null);
  const [inbox, showInbox] = useState(!params.botId);
  const [inspector, showInspector] = useState(prevTier.current === "three");
  const [editor, setEditor] = useState<Editor>(params.action === "create" || params.action === "adopt" ? params.action : null);
  const [localThread, setLocalThread] = useState<{ botId: string; agentId: string | null; seq: number } | null>(() =>
    params.botId && params.agentId && params.action !== "adopt"
      ? { botId: params.botId, agentId: params.agentId, seq: 0 }
      : null,
  );
  const [creatingBots, setCreatingBots] = useState<ReadonlySet<string>>(() => new Set());
  const creatingBotsRef = useRef<Set<string>>(new Set());
  const threadOpSeqRef = useRef<Map<string, number>>(new Map());
  const nextBotOpSeq = (botId: string) => {
    const next = (threadOpSeqRef.current.get(botId) ?? 0) + 1;
    threadOpSeqRef.current.set(botId, next);
    return next;
  };
  const isLatestBotOpSeq = (botId: string, seq: number) => threadOpSeqRef.current.get(botId) === seq;
  const bot = selected !== null
    ? store.bots.find(({ id }) => id === selected)
    : !singlePane
      ? (pinnedBotId ? store.bots.find(({ id }) => id === pinnedBotId) : undefined) ?? sortBots(store.bots)[0]
      : undefined;
  const defaultBotId = selected === null && !singlePane ? (bot?.id ?? null) : null;
  useLayoutEffect(() => {
    if (selected === null && !singlePane && defaultBotId !== pinnedBotId) {
      setPinnedBotId(defaultBotId);
    }
  }, [selected, singlePane, defaultBotId, pinnedBotId]);
  const currentBotId = bot?.id ?? null;
  const currentBotActiveAgentId = bot?.activeAgentId ?? null;
  const prevBotIdRef = useRef<string | null>(currentBotId);
  useLayoutEffect(() => {
    if (prevBotIdRef.current !== currentBotId) {
      if (prevBotIdRef.current) nextBotOpSeq(prevBotIdRef.current);
      if (currentBotId) nextBotOpSeq(currentBotId);
      prevBotIdRef.current = currentBotId;
      setLocalThread((current) => current && current.botId === currentBotId ? current : null);
    }
  }, [currentBotId]);
  const localThreadInvalid = Boolean(
    bot &&
    localThread &&
    localThread.botId === bot.id &&
    localThread.agentId !== null && (
      bot.threads.some((entry) => entry.agentId === localThread.agentId && Boolean(entry.endedAt)) ||
      (localThread.seq === 0 && !bot.threads.some((entry) => entry.agentId === localThread.agentId))
    ),
  );
  useLayoutEffect(() => {
    if (currentBotId && localThread && localThread.botId === currentBotId &&
        (localThread.agentId === currentBotActiveAgentId || localThreadInvalid)) {
      setLocalThread(null);
    }
  }, [currentBotId, currentBotActiveAgentId, localThread, localThreadInvalid]);
  const creatingThread = Boolean(currentBotId && creatingBots.has(currentBotId));
  const hostId = store.hostId;
  const activeId = bot && localThread?.botId === bot.id && !localThreadInvalid
    ? localThread.agentId : bot?.activeAgentId ?? null;
  const handle = useBotHandle(activeId, hostId);
  const openAgent = navigation && hostId ? (agentId: string) => navigation.openAgent({ agentId, serverId: hostId }) : undefined;
  const openRun = (runId: string) => openScreen({ screenId: FACTORY_SCREEN_ID, params: { runId } });
  const compactInbox = singlePane && (inbox || !bot);
  const closeEditor = () => setEditor(null);
  const edit = () => setEditor("edit");
  const toggleInspector = (next: boolean) => {
    userToggledInspector.current = true;
    showInspector(next);
  };
  async function handleCreateThread() {
    if (!bot || creatingBotsRef.current.has(bot.id)) return;
    const targetBotId = bot.id;
    const seq = nextBotOpSeq(targetBotId);
    creatingBotsRef.current.add(targetBotId);
    setCreatingBots((current) => {
      const next = new Set(current);
      next.add(targetBotId);
      return next;
    });
    try {
      const result = await store.createThread({ id: targetBotId });
      if (isLatestBotOpSeq(targetBotId, seq)) {
        setLocalThread({ botId: targetBotId, agentId: result.agentId, seq });
      }
    } catch (failure) {
      if (isLatestBotOpSeq(targetBotId, seq)) {
        toast.error(formatBotRpcError(failure, "创建新话题失败"));
      }
    } finally {
      creatingBotsRef.current.delete(targetBotId);
      setCreatingBots((current) => {
        if (!current.has(targetBotId)) return current;
        const next = new Set(current);
        next.delete(targetBotId);
        return next;
      });
    }
  }
  async function handleSelectThread(threadAgentId: string) {
    if (!bot || threadAgentId === activeId) return;
    const targetBotId = bot.id;
    const seq = nextBotOpSeq(targetBotId);
    setLocalThread({ botId: targetBotId, agentId: threadAgentId, seq });
    try {
      const result = await store.selectThread({ id: targetBotId, agentId: threadAgentId });
      if (isLatestBotOpSeq(targetBotId, seq)) {
        setLocalThread({ botId: targetBotId, agentId: result.agentId, seq });
      }
    } catch (failure) {
      if (!isLatestBotOpSeq(targetBotId, seq)) return;
      setLocalThread((current) => current?.botId === targetBotId && current.seq === seq ? null : current);
      toast.error(formatBotRpcError(failure, "切换话题失败"));
    }
  }
  async function handleCloseThread(threadAgentId: string) {
    if (!bot) return;
    const targetBotId = bot.id;
    const seq = nextBotOpSeq(targetBotId);
    try {
      const result = await store.closeThread({ id: targetBotId, agentId: threadAgentId });
      if (!isLatestBotOpSeq(targetBotId, seq)) return;
      if (result.closed) {
        setLocalThread({ botId: targetBotId, agentId: result.activeAgentId, seq });
        toast.show("已结束话题", { variant: "success" });
      }
    } catch (failure) {
      if (isLatestBotOpSeq(targetBotId, seq)) {
        toast.error(formatBotRpcError(failure, "结束话题失败"));
      }
    }
  }
  async function handleRenameThread(threadAgentId: string, title: string) {
    if (!bot) return;
    try {
      await store.renameThread({ id: bot.id, agentId: threadAgentId, title });
      toast.show("已更新话题名称", { variant: "success" });
    } catch (failure) {
      toast.error(formatBotRpcError(failure, "重命名话题失败"));
    }
  }
  const inspectorPane = bot && hostId && <InspectorPane key={bot.id} bot={bot} hostId={hostId} theme={theme}
    readHandoff={store.readHandoff} runs={botRuns(bot, feed.runs)} openAgent={openAgent} onEdit={edit} openRun={openRun}
    activeThreadId={activeId} onCreateThread={() => void handleCreateThread()}
    onSelectThread={(id) => void handleSelectThread(id)} onCloseThread={handleCloseThread}
    onRenameThread={handleRenameThread} creatingThread={creatingThread} />;
  const inspectorVisible = Boolean(inspector && inspectorPane && (threePane || !compactInbox));
  const inspectorOverlay = !threePane;
  const overlayWidth = Math.min(360, Math.round(containerWidth * 0.92));

  return <View style={{ flex: 1, minHeight: 0, backgroundColor: theme.colors.surface0 }}
    onLayout={({ nativeEvent }) => {
      const nextWidth = Math.round(nativeEvent.layout.width);
      if (nextWidth <= 0) return;
      setContainerWidth((prev) => (prev === nextWidth ? prev : nextWidth));
      const nextTier = roomTier(nextWidth);
      if (nextTier !== prevTier.current) {
        prevTier.current = nextTier;
        if (nextTier === "single" && selected === null && bot) {
          setSelected(bot.id);
          setPinnedBotId(null);
        }
        if (!userToggledInspector.current) showInspector(nextTier === "three");
      }
    }}>
    <View style={{
      flexDirection: "row", alignItems: "center", justifyContent: "space-between",
      paddingHorizontal: 12, paddingVertical: 6, gap: 8,
      borderBottomWidth: 1, borderColor: theme.colors.border,
      backgroundColor: theme.colors.surface1,
    }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 6, minWidth: 0, flexShrink: 1 }}>
        <Icon name="MessageSquare" size={14} color={theme.colors.accent} />
        <Text numberOfLines={1} style={{ color: theme.colors.foreground, fontSize: 13, fontWeight: "600" }}>
          独立聊天室
        </Text>
      </View>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 4, flexShrink: 0 }}>
        <Button theme={theme} size="sm" variant="ghost" icon="LayoutGrid" label={singlePane ? "管理台" : "Bot 管理台"}
          onPress={() => openScreen({ screenId: BOTS_SCREEN_ID, params: { view: "manage" } })} />
        <Button theme={theme} size="sm" variant="ghost" icon="Settings" label={singlePane ? "" : "设置"}
          accessibilityLabel="打开 Bot 设置" onPress={() => openSettings("bots")} />
      </View>
    </View>
    <View style={{ flex: 1, minHeight: 0, flexDirection: "row", position: "relative" }}>
      {(!singlePane || compactInbox) && <View style={singlePane ? { flex: 1, minWidth: 0, minHeight: 0 } : {
        width: twoPane ? "34%" : "24%", maxWidth: 300, minWidth: 210, minHeight: 0,
        borderRightWidth: 1, borderColor: theme.colors.border,
      }}>
        <InboxPane theme={theme} store={store} activeId={bot?.id ?? null} runs={feed.runs}
          onSelect={(id) => { setPinnedBotId(null); setSelected(id); showInbox(false); if (!threePane) showInspector(false); }}
          onCreate={() => setEditor("create")} onAdopt={() => setEditor("adopt")} />
      </View>}
      {bot && hostId ? <View style={compactInbox ? { display: "none" } : { flex: 1, minWidth: 0, minHeight: 0 }}>
        <ChatPane key={bot.id} bot={bot} hostId={hostId} handle={handle} agentId={activeId} surface={{ theme, layout, host }}
          visible={!compactInbox && !(!threePane && inspector)} markRead={store.markRead}
          creatingThread={creatingThread}
          onCreateThread={() => void handleCreateThread()}
          onSelectThread={(id) => void handleSelectThread(id)}
          handoff={async (input) => {
            const targetBotId = bot.id;
            const seq = nextBotOpSeq(targetBotId);
            const result = await store.handoff(input);
            if (isLatestBotOpSeq(targetBotId, seq)) {
              setLocalThread({ botId: targetBotId, agentId: result.agentId, seq });
            }
            return result;
          }}
          ensure={async () => {
            const targetBotId = bot.id;
            const seq = nextBotOpSeq(targetBotId);
            const result = await store.ensure({ id: targetBotId });
            if (isLatestBotOpSeq(targetBotId, seq)) {
              setLocalThread({ botId: targetBotId, agentId: result.agentId, seq });
            }
            return paseo.agents.ref({ kind: "agent", id: result.agentId, hostId, key: JSON.stringify([hostId, result.agentId]) });
          }}
          onBack={singlePane ? () => { showInbox(true); showInspector(false); } : undefined}
          onEdit={edit}
          onInspector={() => toggleInspector(!inspector)} inspectorOpen={inspector} openAgent={openAgent} openRun={openRun} />
      </View> : !singlePane && <View style={{ flex: 1, minWidth: 0, minHeight: 0, justifyContent: "center", padding: 20 }}>
        <Notice theme={theme} message={store.loading ? "正在加载聊天室…" : "从收件箱选择 Bot，或新建一个 Bot。"} />
      </View>}
      {inspectorPane && <View
        pointerEvents={inspectorVisible ? "auto" : "none"}
        style={!inspectorVisible
          ? { display: "none" }
          : inspectorOverlay
            ? { position: "absolute", top: 0, bottom: 0, left: 0, right: 0, zIndex: 20, flexDirection: "row", justifyContent: "flex-end" }
            : { width: 340, minHeight: 0, borderLeftWidth: 1, borderColor: theme.colors.border }}>
        {inspectorOverlay && inspectorVisible ? <Pressable
          accessibilityRole="button"
          accessibilityLabel="关闭会话详情"
          onPress={() => toggleInspector(false)}
          style={{ flex: 1, backgroundColor: "rgba(0, 0, 0, 0.35)" }}
        /> : null}
        <View style={inspectorOverlay
          ? { width: overlayWidth, minHeight: 0, backgroundColor: theme.colors.surface0, borderLeftWidth: 1, borderColor: theme.colors.border }
          : { flex: 1, minHeight: 0 }}>
          <View style={{ ...row, flexWrap: "nowrap", justifyContent: "space-between", paddingHorizontal: 12, paddingVertical: 6,
            borderBottomWidth: 1, borderColor: theme.colors.border }}>
            <Text style={{ color: theme.colors.foreground, fontWeight: "700" }}>会话详情</Text>
            <Button theme={theme} variant="ghost" size="sm" label="" icon={inspectorOverlay ? "X" : "PanelRightClose"}
              accessibilityLabel={inspectorOverlay ? "关闭会话详情" : "收起会话详情"} onPress={() => toggleInspector(false)} />
          </View>
          {inspectorPane}
        </View>
      </View>}
    </View>
    {hostId && editor === "adopt" && <AdoptModal theme={theme} hostId={hostId} store={store}
      initialAgentId={params.agentId} onClose={closeEditor} />}
    {hostId && (editor === "create" || (editor === "edit" && bot)) && <BotEditorModal
      key={editor === "edit" ? bot?.id : "create"} theme={theme} hostId={hostId}
      bot={editor === "edit" ? bot : undefined} initial={editor === "edit" && bot ? bot : newBotDraft()}
      onClose={closeEditor} onSave={async (draft) => {
        if (editor === "edit" && bot) await store.update({ id: bot.id, patch: botDraftSchema.parse(draft) });
        else {
          const created = await store.create(draft);
          setPinnedBotId(null);
          setSelected(created.id);
          showInbox(false);
        }
      }} onDelete={editor === "edit" && bot ? async () => {
        await store.remove({ id: bot.id });
        setPinnedBotId(null);
        setSelected(null);
        showInbox(true);
      } : undefined} />}
  </View>;
}
