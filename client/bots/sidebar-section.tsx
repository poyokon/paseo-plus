import type { PluginTheme } from "@getpaseo/plugin";
import { useAgent, useSettings, type PluginClientContext, type PluginSidebarItemProps, type PluginOpenScreenInput } from "@getpaseo/plugin/client";
import { Icon, SidebarRow, useToast } from "@getpaseo/plugin/client/ui";
import { useRef, useState, type ReactNode } from "react";
import { ActivityIndicator, Pressable, Text, View } from "react-native";
import { BOT_MAX_OPEN_THREADS, botDraftSchema, botsSettings, getOpenBotThreads, type BotRecord } from "../../shared/bots";
import { Button, Card, Notice, StatusDot, row } from "../ui/primitives";
import { font, radius, space } from "../ui/tokens";
import { AdoptModal } from "./adopt-modal";
import { BotEditorModal } from "./bot-editor-modal";
import { BotAvatar } from "./inbox-pane";
import { botStatus, formatBotRpcError, newBotDraft, sortBots } from "./model";
import { useBots, type Bots } from "./store";

export const BOTS_SCREEN_ID = "bots";
type Editor = { kind: "create" | "adopt" } | { kind: "edit"; id: string } | null;
type Open = (agentId: string, hostId: string) => void;
type WorkspaceLayout = PluginClientContext["workspaceLayout"];

export function openBotThread(
  { agentId, workspaceId }: { agentId: string; workspaceId: string },
  hostId: string, open: Open, workspaceLayout: WorkspaceLayout,
) {
  open(agentId, hostId);
  try {
    workspaceLayout(workspaceId).open({ panelId: "bots-profile", params: { agentId } }, { placement: { type: "beside" } });
  } catch {
    // The native conversation remains available when the layout cannot open a side pane.
  }
}

function BotRow({ bot, hostId, theme, onOpen, onEdit, busy, trailing }: {
  bot: BotRecord; hostId: string; theme: PluginTheme; onOpen?: () => void; onEdit?: () => void;
  busy: boolean; trailing?: ReactNode;
}) {
  const status = useAgent(bot.activeAgentId ?? "", (agent) => agent.hostId === hostId ? agent.status : null);
  const state = botStatus(status);
  const openCount = getOpenBotThreads(bot).length;
  const { colors } = theme;
  return <View style={{ flexDirection: "row", alignItems: "center", minWidth: 0, gap: 4 }}>
    <Pressable accessibilityRole="button" accessibilityLabel={`${bot.name}，${state.label}`}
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
        <Text numberOfLines={1} style={{ color: colors.foreground, fontWeight: "600", fontSize: font.body }}>{bot.name}</Text>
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
      {busy ? <ActivityIndicator size="small" color={colors.accent} /> : <StatusDot theme={theme} tone={state.tone} />}
    </Pressable>
    {trailing}
    {onEdit && <Button theme={theme} label="" variant="ghost" icon="Pencil"
      accessibilityLabel={`编辑 ${bot.name}`} size="sm" onPress={onEdit} />}
  </View>;
}

export function BotsSection({ theme, store, open, openScreen, workspaceLayout, management, compact, showDivider, searchQuery }: {
  theme: PluginTheme; store: Bots; open?: Open;
  openScreen: (input: PluginOpenScreenInput) => void;
  workspaceLayout: WorkspaceLayout;
  management?: { action?: string; agentId?: string; openSettings(): void };
  compact?: boolean;
  showDivider?: boolean;
  searchQuery?: string;
}) {
  const settings = useSettings(botsSettings);
  const toast = useToast();
  const [editor, setEditor] = useState<Editor>(
    management?.action === "create" || management?.action === "adopt" ? { kind: management.action } : null,
  );
  const [collapsed, setCollapsed] = useState(false);
  const [opening, setOpening] = useState<string | null>(null);
  const [creating, setCreating] = useState<string | null>(null);
  const creatingLock = useRef(false);
  const [error, setError] = useState<string | null>(null);
  const bot = editor?.kind === "edit" ? store.bots.find((entry) => entry.id === editor.id) : undefined;
  const close = () => setEditor(null);
  const hostId = store.hostId;
  const { colors } = theme;

  const openChatroom = (id?: string) =>
    openScreen({ screenId: BOTS_SCREEN_ID, params: id ? { botId: id, view: "chatroom" } : { view: "chatroom" } });

  async function openBot(id: string) {
    if ((!management && settings.status === "ready" && settings.values.openMode === "chatroom") || !open) {
      openChatroom(id);
      return;
    }
    if (!hostId || !open || opening) return;
    setError(null);
    setOpening(id);
    try {
      const result = await store.ensure({ id });
      openBotThread(result, hostId, open, workspaceLayout);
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
    try {
      if ((settings.status === "ready" && settings.values.openMode === "chatroom") || !open) {
        openChatroom(id);
      } else {
        openBotThread(created, hostId, open, workspaceLayout);
      }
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

  if (isSearching && visibleBots.length === 0) return null;

  return <View style={management ? { gap: 10 } : { paddingBottom: 4 }}>
    {management ? <View style={row}>
      <Button theme={theme} label="新建 Bot" icon="Plus" size="sm" variant="primary"
        disabled={disabledActions} onPress={() => setEditor({ kind: "create" })} />
      <Button theme={theme} label="收编会话" icon="UserPlus" size="sm"
        disabled={disabledActions} onPress={() => setEditor({ kind: "adopt" })} />
      <Button theme={theme} label="独立聊天室" icon="MessageSquare" size="sm" variant="ghost"
        onPress={() => openChatroom()} />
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
        onPress={() => setCollapsed(!collapsed)}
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
          width: 26, height: 26, borderRadius: radius.small, alignItems: "center", justifyContent: "center",
          backgroundColor: pressed ? colors.surface2 : "transparent",
          opacity: disabledActions ? 0.4 : 1,
        })}>
        <Icon name="Plus" size={14} color={colors.foregroundMuted} />
      </Pressable>
      <Pressable accessibilityRole="button" accessibilityLabel="收编会话为 Bot" disabled={disabledActions} hitSlop={4}
        onPress={() => setEditor({ kind: "adopt" })}
        style={({ pressed }) => ({
          width: 26, height: 26, borderRadius: radius.small, alignItems: "center", justifyContent: "center",
          backgroundColor: pressed ? colors.surface2 : "transparent",
          opacity: disabledActions ? 0.4 : 1,
        })}>
        <Icon name="UserPlus" size={13} color={colors.foregroundMuted} />
      </Pressable>
    </View>}
    {!isCollapsed && <View style={management ? { gap: 8 } : { paddingHorizontal: 6, gap: 2 }}>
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
        : <Text style={{ color: colors.foregroundMuted, fontSize: font.small, paddingHorizontal: 10, paddingVertical: 4 }}>
          暂无 Bot
        </Text>)}
      {hostId && visibleBots.map((entry) => management ? (
        <Card key={entry.id} theme={theme} compact style={{ borderWidth: 1, borderColor: colors.border }}>
          <BotRow bot={entry} hostId={hostId} theme={theme} busy={opening === entry.id}
            onOpen={() => void openBot(entry.id)}
            trailing={<View style={{ flexDirection: "row", alignItems: "center", gap: 4, flexShrink: 0 }}>
              <Button theme={theme} label="新话题" icon="Plus" size="sm"
                busy={creating === entry.id}
                disabled={creating !== null || opening === entry.id || getOpenBotThreads(entry).length >= BOT_MAX_OPEN_THREADS}
                onPress={() => void createAndOpenTopic(entry.id)} />
              <Button theme={theme} label="聊天室" icon="MessageSquare" size="sm"
                onPress={() => openChatroom(entry.id)} />
              <Button theme={theme} label="" variant="ghost" icon="Pencil" size="sm"
                accessibilityLabel={`编辑 ${entry.name}`} onPress={() => setEditor({ kind: "edit", id: entry.id })} />
            </View>} />
        </Card>
      ) : (
        <BotRow key={entry.id} bot={entry} hostId={hostId} theme={theme} busy={opening === entry.id}
          onOpen={() => void openBot(entry.id)} onEdit={() => setEditor({ kind: "edit", id: entry.id })} />
      ))}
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

export function BotsSidebarItem({ currentScreen, openScreen }: PluginSidebarItemProps) {
  return <SidebarRow label="Bots" icon="Bot" active={currentScreen?.screenId === BOTS_SCREEN_ID}
    onPress={() => openScreen({ screenId: BOTS_SCREEN_ID })} />;
}
