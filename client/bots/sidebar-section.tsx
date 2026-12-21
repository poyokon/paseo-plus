import type { PluginTheme } from "@getpaseo/plugin";
import type { PluginClientContext } from "@getpaseo/plugin/client";
import type { BotLauncher } from "./launch";
import { Icon } from "@getpaseo/plugin/client/ui";
import { useCallback, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { ActivityIndicator, Pressable, Text, View } from "react-native";
import { BOT_MAX_OPEN_THREADS, botDraftSchema, getOpenBotThreads, type BotRecord, type BotThreadRef } from "../../shared/bots";
import { Button, Card, Notice, StatusDot, row } from "../ui/primitives";
import { alphaHex, font, radius, space } from "../ui/tokens";
import { BotAvatarShortcut, BotAvatarStrip, BotEmptyTopics, BotManageButton, BotSidebarButton, BotTopicDrawer, BotTopicRow, useBotSidebarEscape } from "./avatar-strip";
import { AdoptModal } from "./adopt-modal";
import { BotEditorModal } from "./bot-editor-modal";
import { BotAvatar, useBotAgent } from "./identity";
import {
  aggregateBotSignals, botAgentIndicator, findActiveBotId, formatBotRpcError,
  isBotAgentUnread, isBotTopicActive, newBotDraft, resolveExpandedBotId, sidebarBotTopics, sortBots, threadDisplayTitle,
  toggleExpandedBotId, type BotThreadSignal,
} from "./model";
import type { Bots } from "./store";

export const BOTS_SCREEN_ID = "bots";
type Editor = { kind: "create" | "adopt" } | { kind: "edit"; id: string } | null;
type Open = (agentId: string, hostId: string) => void;
type SidebarTopic = Pick<BotThreadRef, "agentId" | "title"> & Partial<Pick<BotThreadRef, "createdAt">>;
type SidebarFixture = {
  signals: Readonly<Record<string, BotThreadSignal>>;
  createThread(id: string): Promise<void>;
  createBot(): void;
  editBot(bot: BotRecord): void;
};
type WorkspaceLayout = PluginClientContext["workspaceLayout"];

export function openBotThread(
  { agentId }: { agentId: string; workspaceId?: string },
  hostId: string,
  open: Open,
) {
  open(agentId, hostId);
}

function BotThreadProbe({ thread, hostId, onReport }: {
  thread: SidebarTopic;
  hostId: string;
  onReport(agentId: string, signal: BotThreadSignal | null): void;
}) {
  const agent = useBotAgent(thread.agentId, hostId);
  const tone = botAgentIndicator(agent).tone;
  const unread = isBotAgentUnread(agent);
  useLayoutEffect(() => {
    onReport(thread.agentId, { tone, unread });
    return () => onReport(thread.agentId, null);
  }, [thread.agentId, tone, unread, onReport]);
  return null;
}

function useAggregatedBotSignals(bot: BotRecord) {
  const openThreads = sidebarBotTopics(bot);
  const openCount = openThreads.length;
  const [signalsById, setSignalsById] = useState<Readonly<Record<string, BotThreadSignal>>>({});
  const reportThread = useCallback((agentId: string, signal: BotThreadSignal | null) => {
    setSignalsById((current) => {
      const prev = current[agentId];
      if (signal === null) {
        if (prev === undefined) return current;
        const next = { ...current };
        delete next[agentId];
        return next;
      }
      if (prev && prev.tone === signal.tone && prev.unread === signal.unread) return current;
      return { ...current, [agentId]: signal };
    });
  }, []);
  const aggregated = aggregateBotSignals(openThreads.flatMap(({ agentId }) => {
    const signal = signalsById[agentId];
    return signal ? [signal] : [];
  }));
  return { openThreads, openCount, aggregated, reportThread };
}

function LiveBotTopicRow({ thread, index, botName, hostId, theme, compact, active, onPress }: {
  thread: SidebarTopic; index: number; botName: string; hostId: string;
  theme: PluginTheme; compact?: boolean; active: boolean; onPress(): void;
}) {
  const agent = useBotAgent(thread.agentId, hostId);
  return <BotTopicRow theme={theme} compact={compact} botName={botName}
    title={threadDisplayTitle(thread, index, agent?.title, botName, agent?.metadata)} active={active}
    unread={isBotAgentUnread(agent)} tone={botAgentIndicator(agent).tone}
    timestamp={thread.createdAt} onPress={onPress} />;
}

function BotShortcut({ bot, hostId, ...props }: Omit<Parameters<typeof BotAvatarShortcut>[0], "tone" | "unread"> & {
  bot: BotRecord;
  hostId: string;
}) {
  const { openThreads, aggregated, reportThread } = useAggregatedBotSignals(bot);
  return <>
    {openThreads.map((thread) => <BotThreadProbe key={thread.agentId}
      thread={thread} hostId={hostId} onReport={reportThread} />)}
    <BotAvatarShortcut {...props} bot={bot} tone={aggregated.tone} unread={aggregated.unreadCount} />
  </>;
}

function BotRow({ bot, hostId, theme, onOpen, onEdit, busy, trailing }: {
  bot: BotRecord; hostId: string; theme: PluginTheme; onOpen?: () => void; onEdit?: () => void;
  busy: boolean; trailing?: ReactNode;
}) {
  const { openThreads, openCount, aggregated, reportThread } = useAggregatedBotSignals(bot);
  const hasAnyUnread = aggregated.unreadCount > 0;
  const { colors } = theme;
  return <View style={{ flexDirection: "row", alignItems: "center", minWidth: 0, gap: 4 }}>
    {openThreads.map((thread) => (
      <BotThreadProbe key={thread.agentId} thread={thread} hostId={hostId} onReport={reportThread} />
    ))}
    <Pressable accessibilityRole="button"
      accessibilityLabel={`${bot.name}，${aggregated.label}${hasAnyUnread ? `，有 ${aggregated.unreadCount} 个未读话题` : ""}`}
      accessibilityState={{ busy, disabled: !onOpen || busy }}
      disabled={!onOpen || busy} onPress={onOpen}
      style={({ pressed }) => ({
        flex: 1, minWidth: 0, minHeight: 40, flexDirection: "row", alignItems: "center",
        borderRadius: radius.medium, gap: space.sm, paddingHorizontal: 6, paddingVertical: 4,
        backgroundColor: pressed ? colors.surface2 : "transparent",
        opacity: busy ? 0.55 : 1,
      })}>
      {({ pressed }) => <>
        <BotAvatar bot={bot} size={28} surface={pressed ? colors.surface2 : colors.surface1} />
        <View style={{ flex: 1, minWidth: 0 }}>
          <Text numberOfLines={1} style={{ color: colors.foreground, fontWeight: hasAnyUnread ? "700" : "600", fontSize: font.body }}>
            {bot.name}
          </Text>
          {bot.roleTitle ? <Text numberOfLines={1} style={{ color: colors.foregroundMuted, fontSize: font.small }}>{bot.roleTitle}</Text> : null}
        </View>
        {openCount > 1 && <View style={{
          paddingHorizontal: 5, height: 18, borderRadius: radius.small,
          backgroundColor: colors.surface1, alignItems: "center", justifyContent: "center", flexShrink: 0,
        }}>
          <Text style={{ color: colors.foregroundMuted, fontSize: 11, fontWeight: "600", fontVariant: ["tabular-nums"] }}>
            {openCount} 话题
          </Text>
        </View>}
        {bot.pinned && <Icon name="Pin" size={12} color={colors.foregroundMuted} />}
        {hasAnyUnread && (aggregated.unreadCount > 1 ? (
          <View style={{
            minWidth: 16, height: 16, paddingHorizontal: 4, borderRadius: 8,
            backgroundColor: colors.accent, alignItems: "center", justifyContent: "center", flexShrink: 0,
          }}>
            <Text style={{ color: colors.accentForeground, fontSize: 10, fontWeight: "700", fontVariant: ["tabular-nums"] }}>
              {aggregated.unreadCount}
            </Text>
          </View>
        ) : (
          <View style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: colors.accent, flexShrink: 0 }} />
        ))}
        {busy ? <ActivityIndicator size="small" color={colors.accent} /> : <StatusDot theme={theme} tone={aggregated.tone} />}
      </>}
    </Pressable>
    {trailing}
    {onEdit && <Button theme={theme} label="" variant="ghost" icon="Pencil"
      accessibilityLabel={`编辑 ${bot.name}`} size="sm" onPress={onEdit} />}
  </View>;
}

export function BotsSection({
  theme, store, open, openScreen, openDraft, management, compact, showDivider, searchQuery,
  collapsed: controlledCollapsed, onToggleCollapsed, activeAgentId, fixture,
}: {
  theme: PluginTheme; store: Bots; open?: Open;
  openScreen?: BotLauncher["openScreen"];
  openDraft?: BotLauncher["openDraft"];
  workspaceLayout?: WorkspaceLayout;
  management?: { action?: string; agentId?: string; openSettings(): void };
  compact?: boolean;
  showDivider?: boolean;
  searchQuery?: string;
  collapsed?: boolean;
  onToggleCollapsed?: () => void;
  activeAgentId?: string | null;
  fixture?: SidebarFixture;
}) {
  const [editor, setEditor] = useState<Editor>(
    management?.action === "create" || management?.action === "adopt" ? { kind: management.action } : null,
  );
  const [localCollapsed, setLocalCollapsed] = useState(false);
  const [expandedBotId, setExpandedBotId] = useState<string | null>(null);
  const [menuBotId, setMenuBotId] = useState<string | null>(null);
  const [showBotTools, setShowBotTools] = useState(false);
  const [opening, setOpening] = useState<string | null>(null);
  const [creating, setCreating] = useState<string | null>(null);
  const creatingLock = useRef(false);
  const [error, setError] = useState<string | null>(null);
  const bot = editor?.kind === "edit" ? store.bots.find((entry) => entry.id === editor.id) : undefined;
  const close = () => setEditor(null);
  const hostId = store.hostId;
  const { colors } = theme;

  const collapsed = controlledCollapsed ?? localCollapsed;
  function closeTools() {
    setMenuBotId(null);
    setShowBotTools(false);
  }
  const toggleCollapsed = () => {
    closeTools();
    if (onToggleCollapsed) onToggleCollapsed();
    else setLocalCollapsed((current) => !current);
  };

  function openTopic(thread: SidebarTopic) {
    if (!open || !hostId) return;
    closeTools();
    openBotThread(thread, hostId, open);
  }

  async function openBot(id: string) {
    if (!hostId || !open || opening) return;
    const target = store.bots.find(entry => entry.id === id);
    if (!target) return;
    if (!target.activeAgentId && !getOpenBotThreads(target).length && openDraft) {
      openDraft(hostId, id, target.runtime);
      return;
    }
    setError(null);
    setOpening(id);
    try {
      const result = await store.findAgent({ id });
      if (result) openBotThread(result, hostId, open);
      else openDraft?.(hostId, id, target.runtime);
    } catch (failure) {
      setError(formatBotRpcError(failure, "无法打开 Bot 会话"));
    } finally {
      setOpening(null);
    }
  }

  async function createTopic(id: string) {
    if (!hostId || creatingLock.current || opening) return;
    closeTools();
    const target = store.bots.find(entry => entry.id === id);
    if (!target) return;
    if (!fixture) {
      openDraft?.(hostId, id, target.runtime);
      return;
    }
    creatingLock.current = true;
    setError(null);
    setCreating(id);
    try {
      await fixture.createThread(id);
    } catch (failure) {
      setError(formatBotRpcError(failure, "创建新话题失败"));
      return;
    } finally {
      creatingLock.current = false;
      setCreating(null);
    }
  }

  const term = (searchQuery ?? "").trim().toLowerCase();
  const isSearching = !management && term.length > 0;
  const sorted = sortBots(store.bots);
  const visibleBots = isSearching
    ? sorted.filter((entry) => `${entry.name} ${entry.roleTitle}`.toLowerCase().includes(term))
    : sorted;
  const isCollapsed = !management && collapsed && !isSearching;
  useLayoutEffect(() => {
    setMenuBotId(null);
    setShowBotTools(false);
  }, [collapsed, term, hostId]);
  const disabledActions = !hostId || !!store.error;
  const activeBotId = findActiveBotId(visibleBots, activeAgentId);
  const resolvedExpandedBotId = resolveExpandedBotId(expandedBotId, visibleBots);
  const expandedBot = resolvedExpandedBotId
    ? visibleBots.find((entry) => entry.id === resolvedExpandedBotId) ?? null
    : null;
  const expandedTopics = expandedBot ? sidebarBotTopics(expandedBot) : [];
  async function togglePinned(entry: BotRecord) {
    setMenuBotId(null);
    setError(null);
    try {
      await store.update({ id: entry.id, patch: { pinned: !entry.pinned } });
    } catch (failure) {
      setError(formatBotRpcError(failure, "无法更新 Bot 置顶状态"));
    }
  }

  const attachEscape = useBotSidebarEscape(!management && !isCollapsed && (expandedBot || showBotTools) ? () => {
    if (showBotTools || (expandedBot && menuBotId === expandedBot.id)) closeTools();
    else setExpandedBotId(null);
  } : undefined);
  if (isSearching && visibleBots.length === 0) return null;

  return <View ref={attachEscape} style={management ? { gap: 10 } : { paddingBottom: 4 }}>
    {management ? <View style={row}>
      <Button theme={theme} label="新建 Bot" icon="Plus" size="sm" variant="primary"
        disabled={disabledActions} onPress={() => setEditor({ kind: "create" })} />
      <Button theme={theme} label="收编会话" icon="UserPlus" size="sm"
        disabled={disabledActions} onPress={() => setEditor({ kind: "adopt" })} />
      <Button theme={theme} label="设置" icon="Settings" size="sm" variant="ghost"
        onPress={management.openSettings} />
    </View> : <>
      <BotAvatarStrip theme={theme} collapsed={isCollapsed} expandedBotId={resolvedExpandedBotId} onToggle={toggleCollapsed}
        trailing={!isCollapsed && <BotManageButton theme={theme} expanded={showBotTools} onPress={() => {
          setMenuBotId(null);
          setShowBotTools((current) => !current);
        }} />}>
        {(reveal) => hostId && visibleBots.map((entry) => {
          const props = {
            bot: entry, theme, reveal,
            active: entry.id === activeBotId, expanded: entry.id === resolvedExpandedBotId,
            onToggle: () => {
              closeTools();
              setExpandedBotId((current) => toggleExpandedBotId(current, entry.id));
            },
            onMenu: () => {
              setShowBotTools(false);
              setExpandedBotId(entry.id);
              setMenuBotId(entry.id);
            },
          };
          if (!fixture) return <BotShortcut key={entry.id} hostId={hostId} {...props} />;
          const aggregate = aggregateBotSignals(sidebarBotTopics(entry).flatMap(({ agentId }) => {
            const signal = fixture.signals[agentId];
            return signal ? [signal] : [];
          }));
          return <BotAvatarShortcut key={entry.id} {...props} tone={aggregate.tone} unread={aggregate.unreadCount} />;
        })}
      </BotAvatarStrip>
      {!isCollapsed && showBotTools && <View style={{ ...row, flexWrap: "wrap", paddingHorizontal: 8 }}>
        <BotSidebarButton theme={theme} label="新建 Bot" icon="Plus" size="sm" disabled={disabledActions}
          onPress={() => {
            setShowBotTools(false);
            if (fixture) fixture.createBot();
            else setEditor({ kind: "create" });
          }} />
        {!fixture && <BotSidebarButton theme={theme} label="收编会话" icon="UserPlus" size="sm" disabled={disabledActions}
          onPress={() => { setShowBotTools(false); setEditor({ kind: "adopt" }); }} />}
        {openScreen && <BotSidebarButton theme={theme} label="Bot 管理台" accessibilityLabel="打开 Bot 管理台" icon="LayoutGrid" size="sm"
          onPress={event => { setShowBotTools(false); openScreen({ screenId: BOTS_SCREEN_ID }, event?.currentTarget); }} />}
      </View>}
    </>}
    {!isCollapsed && <View style={management ? { gap: 8 } : { paddingHorizontal: 8 }}>
      {store.loading && <Text style={{ color: colors.foregroundMuted, fontSize: font.small, paddingHorizontal: 6, paddingVertical: 4 }}>
        正在加载 Bots…
      </Text>}
      {store.error && <View style={{ paddingVertical: 2 }}>
        <Notice theme={theme} tone="danger" message={formatBotRpcError(store.error, "无法加载 Bot 列表")} />
      </View>}
      {error && <View style={{ paddingVertical: 2 }}>
        <Notice theme={theme} tone="danger" message={error}>
          <Button theme={theme} size="sm" variant="ghost" label="关闭" onPress={() => setError(null)} />
        </Notice>
      </View>}
      {!store.loading && !store.error && !visibleBots.length && (management
        ? <Notice theme={theme} message="暂无 Bot。点击上方「新建 Bot」或「收编会话」开始。" />
        : <Text style={{ color: colors.foregroundMuted, fontSize: font.small, paddingHorizontal: 6, paddingVertical: 4 }}>
          暂无 Bot
        </Text>)}
      {hostId && (management ? visibleBots.map((entry) => {
        const openThreads = getOpenBotThreads(entry);
        return (
          <Card key={entry.id} theme={theme} compact style={{ borderWidth: 1, borderColor: colors.border }}>
            <BotRow bot={entry} hostId={hostId} theme={theme} busy={opening === entry.id}
              onOpen={() => void openBot(entry.id)} />
            <View style={{ ...row, flexWrap: "wrap", justifyContent: "flex-end", gap: 6 }}>
              <Button theme={theme} label="新话题" icon="Plus" accessibilityLabel={`为 ${entry.name} 新建话题`} size="sm"
                busy={creating === entry.id}
                disabled={!openDraft || creating !== null || opening === entry.id || openThreads.length >= BOT_MAX_OPEN_THREADS}
                onPress={() => void createTopic(entry.id)} />
              <Button theme={theme} label="编辑" variant="ghost" icon="Pencil" size="sm"
                accessibilityLabel={`编辑 ${entry.name}`} onPress={() => setEditor({ kind: "edit", id: entry.id })} />
            </View>
          </Card>
        );
      }) : expandedBot && <BotTopicDrawer theme={theme} bot={expandedBot} creating={creating === expandedBot.id}
        canCreate={!!(fixture || openDraft) && !disabledActions && creating === null && !opening && getOpenBotThreads(expandedBot).length < BOT_MAX_OPEN_THREADS}
        menuOpen={menuBotId === expandedBot.id}
        onCreate={() => void createTopic(expandedBot.id)}
        onEdit={() => {
          setMenuBotId(null);
          if (fixture) fixture.editBot(expandedBot);
          else setEditor({ kind: "edit", id: expandedBot.id });
        }}
        onMenu={() => {
          setShowBotTools(false);
          setMenuBotId((current) => current === expandedBot.id ? null : expandedBot.id);
        }}
        onPin={() => void togglePinned(expandedBot)}>
        {expandedTopics.map((thread, index) => {
          const active = isBotTopicActive(thread.agentId, activeAgentId);
          const onPress = () => openTopic(thread);
          if (!fixture) return <LiveBotTopicRow key={thread.agentId} thread={thread} index={index} botName={expandedBot.name}
            hostId={hostId} theme={theme} compact={compact} active={active} onPress={onPress} />;
          const signal = fixture.signals[thread.agentId];
          return <BotTopicRow key={thread.agentId} theme={theme} compact={compact} botName={expandedBot.name}
            title={threadDisplayTitle(thread, index, undefined, expandedBot.name)} active={active}
            unread={signal?.unread ?? false} tone={signal?.tone ?? "muted"} timestamp={thread.createdAt} onPress={onPress} />;
        })}
        {!expandedTopics.length && <BotEmptyTopics theme={theme} />}
      </BotTopicDrawer>)}
    </View>}
    {!management && showDivider && <View style={{
      height: 1, backgroundColor: colors.border, marginHorizontal: 10, marginTop: 6,
    }} />}
    {hostId && editor?.kind === "adopt" && <AdoptModal theme={theme} store={store} hostId={hostId}
      initialAgentId={management?.agentId} onClose={close} />}
    {hostId && (editor?.kind === "create" || bot) && <BotEditorModal key={bot?.id ?? "new"} theme={theme}
      hostId={hostId} bot={bot} initial={bot ?? newBotDraft()} onClose={close}
      onSave={async (draft) => {
        if (bot) await store.update({ id: bot.id, patch: botDraftSchema.parse(draft) });
        else await store.create(draft);
      }}
      onDelete={bot ? async () => { await store.remove({ id: bot.id }); } : undefined} />}
  </View>;
}
