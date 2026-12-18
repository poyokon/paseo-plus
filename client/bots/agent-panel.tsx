import type { PluginAgentPanelProps, PluginClientContext } from "@getpaseo/plugin/client";
import { ScrollView } from "@getpaseo/plugin/client/ui";
import { useMemo, useRef, useState, useSyncExternalStore } from "react";
import { Text, View } from "react-native";
import { BOT_MAX_OPEN_THREADS, botDraftSchema, boundBotId, getOpenBotThreads, isActiveBotAgent } from "../../shared/bots";
import { FACTORY_SCREEN_ID } from "../../shared/factory";
import { useFactoryFeed } from "../factory/store";
import { Button, Notice } from "../ui/primitives";
import { font } from "../ui/tokens";
import { BotEditorModal } from "./bot-editor-modal";
import { HandoffModal } from "./handoff-modal";
import { botRuns, useBotAgent } from "./inbox-pane";
import { InspectorPane } from "./inspector-pane";
import { formatBotRpcError, transitionBotRuntime } from "./model";
import { BOTS_SCREEN_ID, openBotThread } from "./sidebar-section";
import { useBotHandle, useBots } from "./store";
import type { BotHandle } from "./timeline";

function useAgentDetail(handle: BotHandle | null) {
  const store = useMemo(() => {
    const initial = handle?.current() ?? null;
    let state: { agent: ReturnType<BotHandle["current"]>; settled: boolean; error: string | null } = {
      agent: initial,
      settled: !handle || initial !== null,
      error: null,
    };
    let listener: (() => void) | undefined;
    let version = 0;

    function publish(next: typeof state) {
      state = next;
      listener?.();
    }

    function refresh() {
      if (!handle) return;
      const request = ++version;
      if (state.settled || state.error !== null) {
        publish({ agent: state.agent, settled: false, error: null });
      }
      void handle.refresh().then(
        (result) => {
          if (!listener || request !== version) return;
          publish({ agent: result?.agent ?? null, settled: true, error: null });
        },
        (failure) => {
          if (!listener || request !== version) return;
          publish({
            agent: state.agent,
            settled: false,
            error: formatBotRpcError(failure, "无法读取会话状态"),
          });
        },
      );
    }

    return {
      read: () => state,
      retry: refresh,
      subscribe(notify: () => void) {
        listener = notify;
        const current = handle?.current() ?? null;
        const settled = !handle || current !== null;
        if (current !== state.agent || settled !== state.settled || state.error !== null) {
          state = { agent: current, settled, error: null };
        }
        if (!handle) return () => { listener = undefined; };
        const stop = handle.subscribe((update) => {
          ++version;
          publish({ agent: update.kind === "upsert" ? update.agent : null, settled: true, error: null });
        });
        if (!current) refresh();
        return () => {
          listener = undefined;
          ++version;
          stop();
        };
      },
    };
  }, [handle]);
  return { ...useSyncExternalStore(store.subscribe, store.read, store.read), retry: store.retry };
}

export function BotAgentPanel({ params, theme, host, navigation, openScreen, workspaceLayout }: PluginAgentPanelProps &
  Pick<PluginClientContext, "openScreen" | "workspaceLayout">) {
  const store = useBots();
  const feed = useFactoryFeed();
  const [modal, setModal] = useState<{ kind: "edit" } | { kind: "handoff"; agentId: string } | null>(null);
  const [navigationError, setNavigationError] = useState(false);
  const [threadActionError, setThreadActionError] = useState<string | null>(null);
  const [creatingThread, setCreatingThread] = useState(false);
  const creatingLock = useRef(false);
  const agent = useBotAgent(params.agentId, host.id);
  const bot = store.hostId === host.id ? store.bots.find((entry) =>
    entry.activeAgentId === params.agentId || entry.threads.some(({ agentId }) => agentId === params.agentId) ||
    Boolean(agent && boundBotId(agent) === entry.id)) : undefined;
  const openThreads = bot ? getOpenBotThreads(bot) : [];
  const handoffTargetId = bot && isActiveBotAgent(bot, params.agentId) ? params.agentId : null;
  const lockedHandoffId = modal?.kind === "handoff" ? modal.agentId : null;
  const lockedHandoffValid = Boolean(lockedHandoffId && bot && isActiveBotAgent(bot, lockedHandoffId) && lockedHandoffId === params.agentId);
  if (lockedHandoffId && !lockedHandoffValid) {
    setModal(null);
  }
  const inspectedAgentId = lockedHandoffValid ? lockedHandoffId : handoffTargetId;
  const active = useBotAgent(inspectedAgentId, host.id);
  const activeHandle = useBotHandle(inspectedAgentId, host.id);
  const detail = useAgentDetail(lockedHandoffValid ? activeHandle : null);
  const activeDetail = detail.agent;
  const activeRuntime = activeDetail ?? active;
  const activeStatus = activeDetail?.status ?? active?.status;
  const threadLoading = Boolean(inspectedAgentId && !active && !detail.settled && !detail.error);
  const threadError = detail.error ?? (inspectedAgentId && detail.settled && !activeRuntime
    ? "当前活跃会话不可用或已被删除，无法续命。"
    : null);
  const threadBusy = activeStatus === "running" || activeStatus === "initializing" ||
    Boolean(activeDetail?.activeTurn || activeDetail?.pendingPermissions?.length || active?.attentionReason === "permission");
  const open = navigation && ((agentId: string, serverId: string) => navigation.openAgent({ agentId, serverId }));
  const close = () => setModal(null);

  async function handleCreateThread() {
    if (!bot || creatingLock.current) return;
    creatingLock.current = true;
    setCreatingThread(true);
    setThreadActionError(null);
    setNavigationError(false);
    try {
      const result = await store.createThread({ id: bot.id });
      if (open) {
        try {
          openBotThread(result, host.id, open, workspaceLayout);
        } catch {
          setThreadActionError("已创建新话题，请在线程标签中打开。");
        }
      }
    } catch (failure) {
      setThreadActionError(formatBotRpcError(failure, "创建新话题失败"));
    } finally {
      creatingLock.current = false;
      setCreatingThread(false);
    }
  }

  async function handleCloseThread(threadAgentId: string) {
    if (!bot) return;
    setThreadActionError(null);
    try {
      await store.closeThread({ id: bot.id, agentId: threadAgentId });
    } catch (failure) {
      setThreadActionError(formatBotRpcError(failure, "结束话题失败"));
    }
  }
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
          <Button theme={theme} size="sm" variant="ghost" icon="Plus" label="新话题"
            accessibilityLabel="新建并发话题" busy={creatingThread}
            disabled={creatingThread || openThreads.length >= BOT_MAX_OPEN_THREADS}
            onPress={() => void handleCreateThread()} />
          <Button theme={theme} size="sm" variant="ghost" icon="RefreshCw" label="换线程"
            accessibilityLabel="续命换线程" disabled={!handoffTargetId}
            onPress={() => {
              if (!handoffTargetId) return;
              setNavigationError(false);
              setThreadActionError(null);
              setModal({ kind: "handoff", agentId: handoffTargetId });
            }} />
        </ScrollView>
      </View>
      {navigationError && <View style={{ paddingHorizontal: 10, paddingTop: 8 }}>
        <Notice theme={theme} tone="warning" message="已换线程，请在线程标签中打开新会话。" />
      </View>}
      {threadActionError && <View style={{ paddingHorizontal: 10, paddingTop: 8 }}>
        <Notice theme={theme} tone="danger" message={threadActionError}>
          <Button theme={theme} size="sm" variant="ghost" label="关闭" onPress={() => setThreadActionError(null)} />
        </Notice>
      </View>}
      <InspectorPane key={bot.id} bot={bot} theme={theme} hostId={host.id}
        runs={botRuns(bot, feed.runs)} readHandoff={store.readHandoff}
        onEdit={() => setModal({ kind: "edit" })} openAgent={open && ((id) => open(id, host.id))}
        openRun={(runId) => openScreen({ screenId: FACTORY_SCREEN_ID, params: { runId } })}
        activeThreadId={params.agentId} creatingThread={creatingThread}
        onCreateThread={() => void handleCreateThread()}
        onSelectThread={open ? (id) => open(id, host.id) : undefined}
        onCloseThread={handleCloseThread} />
      {modal?.kind === "edit" && <BotEditorModal key={bot.id} theme={theme} hostId={host.id} bot={bot} initial={bot} onClose={close}
        onSave={async (draft) => { await store.update({ id: bot.id, patch: botDraftSchema.parse(draft) }); }}
        onDelete={async () => { await store.remove({ id: bot.id }); close(); }} />}
      {lockedHandoffId && lockedHandoffValid && <HandoffModal key={lockedHandoffId} bot={bot} agentId={lockedHandoffId} hostId={host.id} theme={theme} onClose={close}
        currentRuntime={activeRuntime ? {
          ...transitionBotRuntime(bot.runtime, {
            provider: activeRuntime.provider ?? undefined,
            model: activeRuntime.model ?? undefined,
            thinkingOptionId: activeRuntime.thinkingOptionId ?? undefined,
          }),
          thinkingOptionId: activeRuntime.thinkingOptionId ?? undefined,
          modeId: activeRuntime.currentModeId ?? undefined,
        } : bot.runtime}
        threadLoading={threadLoading}
        threadError={threadError}
        onRetryThread={detail.retry}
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
