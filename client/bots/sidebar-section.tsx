import type { PluginTheme } from "@getpaseo/plugin";
import type { PluginClientContext, PluginOpenScreenInput } from "@getpaseo/plugin/client";
import { Icon, useToast } from "@getpaseo/plugin/client/ui";
import { useCallback, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { ActivityIndicator, Pressable, Text, View } from "react-native";
import { BOT_MAX_OPEN_THREADS, botDraftSchema, getOpenBotThreads, type BotRecord, type BotThreadRef } from "../../shared/bots";
import { Button, Card, Notice, StatusDot, row } from "../ui/primitives";
import { alphaHex, createUiTokens, font, radius, space } from "../ui/tokens";
import { AdoptModal } from "./adopt-modal";
import { BotEditorModal } from "./bot-editor-modal";
import { BotAvatar, useBotAgent } from "./identity";
import {
  aggregateBotSignals, botAgentIndicator, chunkBotGridRows, findActiveBotId, formatBotRpcError,
  isBotAgentUnread, isBotTopicActive, newBotDraft, resolveExpandedBotId, sortBots, threadDisplayTitle,
  toggleExpandedBotId, type BotThreadSignal,
} from "./model";
import type { Bots } from "./store";

export const BOTS_SCREEN_ID = "bots";
type Editor = { kind: "create" | "adopt" } | { kind: "edit"; id: string } | null;
type Open = (agentId: string, hostId: string) => void;
type WorkspaceLayout = PluginClientContext["workspaceLayout"];

export function openBotThread(
  { agentId }: { agentId: string; workspaceId?: string },
  hostId: string,
  open: Open,
) {
  open(agentId, hostId);
}

function BotThreadProbe({ thread, hostId, onReport }: {
  thread: BotThreadRef;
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

function useAggregatedBotSignals(bot: BotRecord, hostId: string) {
  const openThreads = getOpenBotThreads(bot);
  const openCount = openThreads.length;
  const fallbackAgent = useBotAgent(openCount === 0 ? bot.activeAgentId : null, hostId);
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
  const aggregated = openCount > 0
    ? aggregateBotSignals(openThreads.flatMap((thread) => {
      const signal = signalsById[thread.agentId];
      return signal ? [signal] : [];
    }))
    : {
      ...botAgentIndicator(fallbackAgent),
      unreadCount: isBotAgentUnread(fallbackAgent) ? 1 : 0,
    };
  return { openThreads, openCount, aggregated, reportThread };
}

function BotTopicRow({ thread, index, botName, hostId, theme, compact, active, onPress }: {
  thread: BotThreadRef; index: number; botName: string; hostId: string;
  theme: PluginTheme; compact?: boolean; active: boolean; onPress(): void;
}) {
  const agent = useBotAgent(thread.agentId, hostId);
  const title = threadDisplayTitle(thread, index, agent?.title, botName);
  const unread = isBotAgentUnread(agent);
  const tone = botAgentIndicator(agent).tone;
  const { colors } = theme;
  return <Pressable accessibilityRole="button"
    accessibilityLabel={`打开 ${botName} 的话题 ${title}${unread ? "，有未读消息" : ""}`}
    accessibilityState={{ selected: active }}
    onPress={onPress}
    style={({ pressed }) => ({
      flexDirection: "row", alignItems: "center", gap: 6, minWidth: 0,
      minHeight: compact ? 34 : 26,
      paddingHorizontal: 8, paddingVertical: 3,
      borderRadius: radius.small,
      backgroundColor: active ? colors.surface2 : pressed ? colors.surface0 : "transparent",
    })}>
    <StatusDot theme={theme} tone={tone} size={6} />
    <Text numberOfLines={1} style={{
      flex: 1, minWidth: 0, fontSize: font.small,
      color: active || unread ? colors.foreground : colors.foregroundMuted,
      fontWeight: active || unread ? "600" : "400",
    }}>{title}</Text>
    {unread && <View style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: colors.accent, flexShrink: 0 }} />}
  </Pressable>;
}

function BotChip({ bot, hostId, theme, compact, active, drawerOpen, busy, onOpen, onToggleDrawer }: {
  bot: BotRecord;
  hostId: string;
  theme: PluginTheme;
  compact?: boolean;
  active: boolean;
  drawerOpen: boolean;
  busy: boolean;
  onOpen?: () => void;
  onToggleDrawer: () => void;
}) {
  const { openThreads, openCount, aggregated, reportThread } = useAggregatedBotSignals(bot, hostId);
  const [hovered, setHovered] = useState(false);
  const hasAnyUnread = aggregated.unreadCount > 0;
  const { colors } = theme;
  const tokens = createUiTokens(theme);
  const surfaceBg = drawerOpen || active || hovered ? colors.surface2 : colors.surface1;
  const borderColor = drawerOpen
    ? colors.accent
    : active
      ? alphaHex(colors.accent, 0.55)
      : hovered
        ? colors.border
        : alphaHex(colors.border, 0.45);

  return <View style={{
    flex: 1, minWidth: 0, flexDirection: "row", alignItems: "center",
    minHeight: compact ? 40 : 34,
    borderRadius: radius.medium, borderWidth: 1, borderColor,
    backgroundColor: surfaceBg, overflow: "hidden",
    opacity: busy ? 0.65 : 1,
  }}>
    {openThreads.map((thread) => (
      <BotThreadProbe key={thread.agentId} thread={thread} hostId={hostId} onReport={reportThread} />
    ))}
    <Pressable accessibilityRole="button"
      accessibilityLabel={`${bot.name}${bot.roleTitle ? `，${bot.roleTitle}` : ""}，${aggregated.label}${hasAnyUnread ? `，有 ${aggregated.unreadCount} 个未读话题` : ""}`}
      accessibilityState={{ busy, disabled: !onOpen || busy, selected: active }}
      disabled={!onOpen || busy}
      onPress={onOpen}
      onHoverIn={() => setHovered(true)}
      onHoverOut={() => setHovered(false)}
      style={({ pressed }) => ({
        flex: 1, minWidth: 0, alignSelf: "stretch",
        flexDirection: "row", alignItems: "center", gap: 6,
        paddingLeft: 6, paddingRight: 4, paddingVertical: 4,
        backgroundColor: pressed ? colors.surface2 : "transparent",
      })}>
      <View style={{ position: "relative", flexShrink: 0 }}>
        <BotAvatar bot={bot} size={22} />
        {!busy && aggregated.tone !== "muted" && <View style={{
          position: "absolute", right: -2, bottom: -2,
          width: 8, height: 8, borderRadius: 4,
          backgroundColor: tokens.statusTones[aggregated.tone],
          borderWidth: 1.5, borderColor: surfaceBg,
        }} />}
      </View>
      <View style={{ flex: 1, minWidth: 0, flexDirection: "row", alignItems: "center", gap: 3 }}>
        <Text numberOfLines={1} style={{
          flexShrink: 1, minWidth: 0, fontSize: 13, lineHeight: 16,
          color: colors.foreground,
          fontWeight: hasAnyUnread || active || drawerOpen ? "700" : "500",
        }}>
          {bot.name}
        </Text>
        {bot.pinned && <Icon name="Pin" size={10} color={colors.foregroundMuted} />}
      </View>
      {busy ? <ActivityIndicator size="small" color={colors.accent} /> : hasAnyUnread ? (
        aggregated.unreadCount > 1 ? (
          <View style={{
            minWidth: 16, height: 16, paddingHorizontal: 4, borderRadius: 8,
            backgroundColor: colors.accent, alignItems: "center", justifyContent: "center", flexShrink: 0,
          }}>
            <Text style={{
              color: colors.accentForeground, fontSize: 10, fontWeight: "700", fontVariant: ["tabular-nums"],
            }}>
              {aggregated.unreadCount}
            </Text>
          </View>
        ) : (
          <View style={{ width: 7, height: 7, borderRadius: 4, backgroundColor: colors.accent, flexShrink: 0 }} />
        )
      ) : null}
    </Pressable>
    <Pressable accessibilityRole="button"
      accessibilityLabel={`${drawerOpen ? "收起" : "展开"} ${bot.name} 的话题与操作${openCount > 0 ? `（${openCount} 个话题）` : ""}`}
      accessibilityState={{ expanded: drawerOpen }}
      hitSlop={{ top: 4, bottom: 4, right: 4 }}
      onPress={onToggleDrawer}
      style={({ pressed }) => ({
        alignSelf: "stretch", flexDirection: "row", alignItems: "center", justifyContent: "center",
        gap: 2, flexShrink: 0,
        paddingHorizontal: openCount > 1 ? 6 : 5,
        borderLeftWidth: 1, borderLeftColor: alphaHex(colors.border, 0.5),
        backgroundColor: pressed || drawerOpen ? alphaHex(colors.accent, drawerOpen ? 0.14 : 0.08) : "transparent",
      })}>
      {openCount > 1 && <Text style={{
        color: drawerOpen ? colors.accent : colors.foregroundMuted,
        fontSize: 11, fontWeight: "600", fontVariant: ["tabular-nums"],
      }}>{openCount}</Text>}
      <Icon name={drawerOpen ? "ChevronUp" : "ChevronDown"} size={12}
        color={drawerOpen ? colors.accent : colors.foregroundMuted} />
    </Pressable>
  </View>;
}

function BotTopicDrawer({
  bot, hostId, theme, compact, activeAgentId, botIsActive, creating, opening,
  onOpenTopic, onCreateTopic, onEdit, onClose,
}: {
  bot: BotRecord;
  hostId: string;
  theme: PluginTheme;
  compact?: boolean;
  activeAgentId?: string | null;
  botIsActive: boolean;
  creating: boolean;
  opening: boolean;
  onOpenTopic(thread: BotThreadRef): void;
  onCreateTopic(): void;
  onEdit(): void;
  onClose(): void;
}) {
  const openThreads = getOpenBotThreads(bot);
  const canCreateTopic = !creating && !opening && openThreads.length < BOT_MAX_OPEN_THREADS;
  const { colors } = theme;
  const iconButtonSize = compact ? 28 : 24;

  return <View style={{
    marginTop: 6, borderRadius: radius.medium,
    borderWidth: 1, borderColor: alphaHex(colors.accent, 0.35),
    backgroundColor: colors.surface1, overflow: "hidden",
  }}>
    <View style={{
      flexDirection: "row", alignItems: "center", gap: 6,
      paddingHorizontal: 8, paddingVertical: 6,
      borderBottomWidth: 1, borderBottomColor: colors.border,
    }}>
      <BotAvatar bot={bot} size={20} />
      <View style={{ flex: 1, minWidth: 0 }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 5 }}>
          <Text numberOfLines={1} style={{
            color: colors.foreground, fontSize: font.small, fontWeight: "700", flexShrink: 1,
          }}>
            {bot.name}
          </Text>
          {openThreads.length > 0 && <Text style={{
            color: colors.foregroundMuted, fontSize: 11, fontVariant: ["tabular-nums"], flexShrink: 0,
          }}>
            {openThreads.length} 话题
          </Text>}
        </View>
        {bot.roleTitle ? <Text numberOfLines={1} style={{
          color: colors.foregroundMuted, fontSize: 11, lineHeight: 14,
        }}>
          {bot.roleTitle}
        </Text> : null}
      </View>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 2, flexShrink: 0 }}>
        <Pressable accessibilityRole="button"
          accessibilityLabel={`为 ${bot.name} 新建话题`}
          accessibilityState={{ busy: creating, disabled: !canCreateTopic }}
          disabled={!canCreateTopic}
          hitSlop={4}
          onPress={onCreateTopic}
          style={({ pressed }) => ({
            flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 3,
            minWidth: iconButtonSize, height: iconButtonSize,
            paddingHorizontal: compact ? 0 : 7,
            borderRadius: radius.small,
            backgroundColor: pressed ? colors.surface0 : colors.surface2,
            opacity: canCreateTopic ? 1 : 0.45,
          })}>
          {creating
            ? <ActivityIndicator size="small" color={colors.accent} />
            : <Icon name="Plus" size={12} color={colors.foreground} />}
          {!compact && <Text style={{ fontSize: 11, fontWeight: "600", color: colors.foreground }}>新话题</Text>}
        </Pressable>
        <Pressable accessibilityRole="button"
          accessibilityLabel={`编辑 ${bot.name}`}
          hitSlop={4}
          onPress={onEdit}
          style={({ pressed }) => ({
            width: iconButtonSize, height: iconButtonSize, borderRadius: radius.small,
            alignItems: "center", justifyContent: "center",
            backgroundColor: pressed ? colors.surface2 : "transparent",
          })}>
          <Icon name="Pencil" size={12} color={colors.foregroundMuted} />
        </Pressable>
        <Pressable accessibilityRole="button"
          accessibilityLabel={`收起 ${bot.name} 的话题面板`}
          hitSlop={4}
          onPress={onClose}
          style={({ pressed }) => ({
            width: iconButtonSize, height: iconButtonSize, borderRadius: radius.small,
            alignItems: "center", justifyContent: "center",
            backgroundColor: pressed ? colors.surface2 : "transparent",
          })}>
          <Icon name="X" size={12} color={colors.foregroundMuted} />
        </Pressable>
      </View>
    </View>
    <View style={{ padding: 4, gap: 1 }}>
      {openThreads.length > 0 ? openThreads.map((thread, index) => (
        <BotTopicRow key={thread.agentId} thread={thread} index={index} botName={bot.name}
          hostId={hostId} theme={theme} compact={compact}
          active={isBotTopicActive(bot, thread.agentId, activeAgentId, botIsActive)}
          onPress={() => onOpenTopic(thread)} />
      )) : (
        <Text style={{
          fontSize: font.small, color: colors.foregroundMuted,
          paddingHorizontal: 8, paddingVertical: 6,
        }}>
          暂无已打开话题，点击「新话题」或直接点击 Bot 开始会话。
        </Text>
      )}
    </View>
  </View>;
}

function BotRow({ bot, hostId, theme, onOpen, onEdit, busy, trailing }: {
  bot: BotRecord; hostId: string; theme: PluginTheme; onOpen?: () => void; onEdit?: () => void;
  busy: boolean; trailing?: ReactNode;
}) {
  const { openThreads, openCount, aggregated, reportThread } = useAggregatedBotSignals(bot, hostId);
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
      <BotAvatar bot={bot} size={28} />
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
    </Pressable>
    {trailing}
    {onEdit && <Button theme={theme} label="" variant="ghost" icon="Pencil"
      accessibilityLabel={`编辑 ${bot.name}`} size="sm" onPress={onEdit} />}
  </View>;
}

export function BotsSection({
  theme, store, open, openScreen, management, compact, showDivider, searchQuery,
  collapsed: controlledCollapsed, onToggleCollapsed, activeAgentId,
}: {
  theme: PluginTheme; store: Bots; open?: Open;
  openScreen?: (input: PluginOpenScreenInput) => void;
  workspaceLayout?: WorkspaceLayout;
  management?: { action?: string; agentId?: string; openSettings(): void };
  compact?: boolean;
  showDivider?: boolean;
  searchQuery?: string;
  collapsed?: boolean;
  onToggleCollapsed?: () => void;
  activeAgentId?: string | null;
}) {
  const toast = useToast();
  const [editor, setEditor] = useState<Editor>(
    management?.action === "create" || management?.action === "adopt" ? { kind: management.action } : null,
  );
  const [localCollapsed, setLocalCollapsed] = useState(false);
  const [expandedBotId, setExpandedBotId] = useState<string | null>(null);
  const [opening, setOpening] = useState<string | null>(null);
  const [creating, setCreating] = useState<string | null>(null);
  const creatingLock = useRef(false);
  const [error, setError] = useState<string | null>(null);
  const bot = editor?.kind === "edit" ? store.bots.find((entry) => entry.id === editor.id) : undefined;
  const close = () => setEditor(null);
  const hostId = store.hostId;
  const { colors } = theme;

  const collapsed = controlledCollapsed ?? localCollapsed;
  const toggleCollapsed = () => {
    if (onToggleCollapsed) onToggleCollapsed();
    else setLocalCollapsed((current) => !current);
  };

  function openTopic(thread: BotThreadRef) {
    if (!open || !hostId) return;
    openBotThread(thread, hostId, open);
  }

  async function openBot(id: string) {
    if (!hostId || !open || opening) return;
    setError(null);
    setOpening(id);
    try {
      const result = await store.ensure({ id });
      openBotThread(result, hostId, open);
    } catch (failure) {
      setError(formatBotRpcError(failure, "无法打开 Bot 会话"));
    } finally {
      setOpening(null);
    }
  }

  async function createAndOpenTopic(id: string) {
    if (!hostId || creatingLock.current || opening) return;
    creatingLock.current = true;
    setError(null);
    setCreating(id);
    let created: { agentId: string; workspaceId: string };
    try {
      created = await store.createThread({ id });
    } catch (failure) {
      setError(formatBotRpcError(failure, "创建新话题失败"));
      return;
    } finally {
      creatingLock.current = false;
      setCreating(null);
    }
    if (!open) {
      toast.show("话题已创建", { variant: "success" });
      return;
    }
    try {
      openBotThread(created, hostId, open);
    } catch {
      toast.show("话题已创建，请从列表中打开", { variant: "warning" });
    }
  }

  const term = (searchQuery ?? "").trim().toLowerCase();
  const isSearching = !management && term.length > 0;
  const sorted = sortBots(store.bots);
  const visibleBots = isSearching
    ? sorted.filter((entry) => `${entry.name} ${entry.roleTitle}`.toLowerCase().includes(term))
    : sorted;
  const isCollapsed = !management && collapsed && !isSearching;
  const disabledActions = !hostId || !!store.error;
  const activeBotId = findActiveBotId(visibleBots, activeAgentId);
  const resolvedExpandedBotId = resolveExpandedBotId(expandedBotId, visibleBots);
  const expandedBot = resolvedExpandedBotId
    ? visibleBots.find((entry) => entry.id === resolvedExpandedBotId) ?? null
    : null;
  const gridRows = chunkBotGridRows(visibleBots, 2);

  if (isSearching && visibleBots.length === 0) return null;

  return <View style={management ? { gap: 10 } : { paddingBottom: 4 }}>
    {management ? <View style={row}>
      <Button theme={theme} label="新建 Bot" icon="Plus" size="sm" variant="primary"
        disabled={disabledActions} onPress={() => setEditor({ kind: "create" })} />
      <Button theme={theme} label="收编会话" icon="UserPlus" size="sm"
        disabled={disabledActions} onPress={() => setEditor({ kind: "adopt" })} />
      <Button theme={theme} label="设置" icon="Settings" size="sm" variant="ghost"
        onPress={management.openSettings} />
    </View> : <View style={{
      flexDirection: "row", alignItems: "center",
      minHeight: compact ? 34 : 28,
      paddingLeft: 10, paddingRight: 6, paddingVertical: 2,
      marginHorizontal: 4, borderRadius: radius.medium, gap: space.xs,
    }}>
      <Pressable accessibilityRole="button"
        accessibilityLabel={`${isCollapsed ? "展开" : "折叠"} Bots，共 ${visibleBots.length} 个`}
        accessibilityState={{ expanded: !isCollapsed }}
        onPress={toggleCollapsed}
        style={({ pressed }) => ({
          flex: 1, minWidth: 0, flexDirection: "row", alignItems: "center",
          gap: space.sm, minHeight: compact ? 30 : 24, borderRadius: radius.small,
          backgroundColor: pressed ? colors.surface2 : "transparent",
        })}>
        <Icon name={isCollapsed ? "ChevronRight" : "ChevronDown"} size={13} color={colors.foregroundMuted} />
        <Icon name="Bot" size={13} color={colors.accent} />
        <Text accessibilityRole="header" numberOfLines={1} style={{
          color: colors.foreground, fontSize: font.small, fontWeight: "600", lineHeight: 16, flex: 1, minWidth: 0,
        }}>Bots</Text>
        <View style={{
          minWidth: 20, paddingHorizontal: 6, height: 18, borderRadius: radius.medium,
          backgroundColor: colors.surface1, alignItems: "center", justifyContent: "center",
        }}>
          <Text style={{
            color: colors.foregroundMuted, fontSize: font.small, fontWeight: "600", fontVariant: ["tabular-nums"],
          }}>{visibleBots.length}</Text>
        </View>
      </Pressable>
      <Pressable accessibilityRole="button" accessibilityLabel="新建 Bot" disabled={disabledActions} hitSlop={4}
        onPress={() => setEditor({ kind: "create" })}
        style={({ pressed }) => ({
          width: 24, height: 24, borderRadius: radius.small, alignItems: "center", justifyContent: "center",
          backgroundColor: pressed ? colors.surface2 : "transparent",
          opacity: disabledActions ? 0.4 : 1,
        })}>
        <Icon name="Plus" size={14} color={colors.foregroundMuted} />
      </Pressable>
      <Pressable accessibilityRole="button" accessibilityLabel="收编会话为 Bot" disabled={disabledActions} hitSlop={4}
        onPress={() => setEditor({ kind: "adopt" })}
        style={({ pressed }) => ({
          width: 24, height: 24, borderRadius: radius.small, alignItems: "center", justifyContent: "center",
          backgroundColor: pressed ? colors.surface2 : "transparent",
          opacity: disabledActions ? 0.4 : 1,
        })}>
        <Icon name="UserPlus" size={13} color={colors.foregroundMuted} />
      </Pressable>
      {openScreen && <Pressable accessibilityRole="button" accessibilityLabel="打开 Bot 管理台" hitSlop={4}
        onPress={() => openScreen({ screenId: BOTS_SCREEN_ID })}
        style={({ pressed }) => ({
          width: 24, height: 24, borderRadius: radius.small, alignItems: "center", justifyContent: "center",
          backgroundColor: pressed ? colors.surface2 : "transparent",
        })}>
        <Icon name="LayoutGrid" size={13} color={colors.foregroundMuted} />
      </Pressable>}
    </View>}
    {!isCollapsed && <View style={management ? { gap: 8 } : { paddingHorizontal: 8, paddingTop: 2 }}>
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
              <Button theme={theme} label="新话题" icon="Plus" size="sm"
                busy={creating === entry.id}
                disabled={creating !== null || opening === entry.id || openThreads.length >= BOT_MAX_OPEN_THREADS}
                onPress={() => void createAndOpenTopic(entry.id)} />
              <Button theme={theme} label="编辑" variant="ghost" icon="Pencil" size="sm"
                accessibilityLabel={`编辑 ${entry.name}`} onPress={() => setEditor({ kind: "edit", id: entry.id })} />
            </View>
          </Card>
        );
      }) : visibleBots.length > 0 ? (
        <View>
          <View style={{ gap: 6 }}>
            {gridRows.map((pair) => (
              <View key={pair.map((entry) => entry.id).join(":")} style={{ flexDirection: "row", gap: 6 }}>
                {pair.map((entry) => (
                  <BotChip
                    key={entry.id}
                    bot={entry}
                    hostId={hostId}
                    theme={theme}
                    compact={compact}
                    active={entry.id === activeBotId}
                    drawerOpen={entry.id === resolvedExpandedBotId}
                    busy={opening === entry.id}
                    onOpen={() => void openBot(entry.id)}
                    onToggleDrawer={() => setExpandedBotId((current) => toggleExpandedBotId(current, entry.id))}
                  />
                ))}
                {pair.length === 1 && <View style={{ flex: 1 }} />}
              </View>
            ))}
          </View>
          {expandedBot && (
            <BotTopicDrawer
              bot={expandedBot}
              hostId={hostId}
              theme={theme}
              compact={compact}
              activeAgentId={activeAgentId}
              botIsActive={expandedBot.id === activeBotId}
              creating={creating === expandedBot.id}
              opening={opening === expandedBot.id}
              onOpenTopic={openTopic}
              onCreateTopic={() => void createAndOpenTopic(expandedBot.id)}
              onEdit={() => setEditor({ kind: "edit", id: expandedBot.id })}
              onClose={() => setExpandedBotId(null)}
            />
          )}
        </View>
      ) : null)}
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
