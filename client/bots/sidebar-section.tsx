import type { PluginTheme } from "@getpaseo/plugin";
import { useAgent, useSettings, type PluginClientContext, type PluginSidebarItemProps, type PluginOpenScreenInput } from "@getpaseo/plugin/client";
import { Icon, SidebarRow } from "@getpaseo/plugin/client/ui";
import { useState } from "react";
import { Pressable, Switch, Text, View } from "react-native";
import { botDraftSchema, botsSettings, type BotRecord } from "../../shared/bots";
import { Button, StatusDot, row } from "../ui/primitives";
import { AdoptModal } from "./adopt-modal";
import { BotEditorModal } from "./bot-editor-modal";
import { botStatus, newBotDraft, sortBots } from "./model";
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

function BotRow({ bot, hostId, theme, onOpen, onEdit, busy }: {
  bot: BotRecord; hostId: string; theme: PluginTheme; onOpen?: () => void; onEdit: () => void; busy: boolean;
}) {
  const status = useAgent(bot.activeAgentId ?? "", (agent) => agent.hostId === hostId ? agent.status : null);
  const state = botStatus(status);
  const { colors } = theme;
  return <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
    <Pressable accessibilityRole="button" accessibilityLabel={`${bot.name}，${state.label}`}
      accessibilityState={{ busy, disabled: !onOpen || busy }}
      disabled={!onOpen || busy} onPress={onOpen}
      style={({ pressed }) => ({
        flex: 1, minHeight: 44, flexDirection: "row", alignItems: "center",
        borderRadius: 8, gap: 8, paddingHorizontal: 6, backgroundColor: pressed ? colors.surface2 : "transparent",
      })}>
      <View style={{ width: 30, height: 30, borderRadius: 9, borderWidth: 1, borderColor: bot.avatar.accent,
        justifyContent: "center", alignItems: "center" }}>
        {bot.avatar.kind === "icon" ? <Icon name={bot.avatar.value} size={17} color={bot.avatar.accent} />
          : <Text numberOfLines={1} style={{ color: bot.avatar.accent, fontWeight: "700" }}>{bot.avatar.value}</Text>}
      </View>
      <View style={{ flex: 1 }}>
        <Text numberOfLines={1} style={{ color: colors.foreground, fontWeight: "600" }}>{bot.name}</Text>
        {bot.roleTitle ? <Text numberOfLines={1} style={{ color: colors.foregroundMuted, fontSize: 12 }}>{bot.roleTitle}</Text> : null}
      </View>
      {bot.pinned && <Icon name="Pin" size={12} color={colors.foregroundMuted} />}
      <StatusDot theme={theme} tone={state.tone} />
    </Pressable>
    <Button theme={theme} label="" icon="Pencil" accessibilityLabel={`编辑 ${bot.name}`} size="sm" onPress={onEdit} />
  </View>;
}

export function BotsSection({ theme, store, open, hideThreads, setHideThreads, openScreen, workspaceLayout, management }: {
  theme: PluginTheme; store: Bots; open?: Open; hideThreads?: boolean; setHideThreads?: (value: boolean) => void;
  openScreen: (input: PluginOpenScreenInput) => void;
  workspaceLayout: WorkspaceLayout;
  management?: { action?: string; agentId?: string; openSettings(): void };
}) {
  const settings = useSettings(botsSettings);
  const [editor, setEditor] = useState<Editor>(
    management?.action === "create" || management?.action === "adopt" ? { kind: management.action } : null,
  );
  const [collapsed, setCollapsed] = useState(false);
  const [opening, setOpening] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const bot = editor?.kind === "edit" ? store.bots.find((entry) => entry.id === editor.id) : undefined;
  const close = () => setEditor(null);
  const hostId = store.hostId;

  const openChatroom = (id: string) =>
    openScreen({ screenId: BOTS_SCREEN_ID, params: { botId: id, view: "chatroom" } });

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
      setError(failure instanceof Error ? failure.message : "无法打开 Bot 会话");
    } finally {
      setOpening(null);
    }
  }

  return <View style={{ paddingHorizontal: 10, paddingBottom: 8, gap: 4 }}>
    <View style={row}>
      {!management && <Button theme={theme} label="Bots" variant="ghost" size="sm" expanded={!collapsed}
        icon={collapsed ? "ChevronRight" : "ChevronDown"} onPress={() => setCollapsed(!collapsed)} />}
      {!collapsed && <>
        <Button theme={theme} label="新建" size="sm" disabled={!hostId || !!store.error} onPress={() => setEditor({ kind: "create" })} />
        <Button theme={theme} label="收编" size="sm" disabled={!hostId || !!store.error} onPress={() => setEditor({ kind: "adopt" })} />
        {management && <Button theme={theme} label="打开设置" size="sm" onPress={management.openSettings} />}
      </>}
    </View>
    {!collapsed && <>
      {store.loading && <Text style={{ color: theme.colors.foregroundMuted }}>正在加载 Bots…</Text>}
      {(store.error || error) && <Text accessibilityRole="alert" style={{ color: theme.colors.statusDanger }}>{store.error ?? error}</Text>}
      {!store.loading && !store.error && !store.bots.length && <Text style={{ color: theme.colors.foregroundMuted }}>暂无 Bot</Text>}
      {hostId && sortBots(store.bots).map((entry) => <View key={entry.id}>
        <BotRow bot={entry} hostId={hostId} theme={theme} busy={opening === entry.id}
          onOpen={() => void openBot(entry.id)} onEdit={() => setEditor({ kind: "edit", id: entry.id })} />
        {management && <View style={{ alignItems: "flex-end" }}>
          <Button theme={theme} label="独立聊天室" size="sm" variant="ghost" onPress={() => openChatroom(entry.id)} />
        </View>}
      </View>)}
      {setHideThreads && <View style={row}>
        <Switch value={hideThreads} onValueChange={setHideThreads} accessibilityLabel="在普通工作区列表中隐藏 Bot 线程" />
        <Text style={{ color: theme.colors.foregroundMuted, flexShrink: 1 }}>隐藏仅含 Bot 线程的工作区</Text>
      </View>}
    </>}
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
  return <SidebarRow label="Bots" icon="Sparkles" active={currentScreen?.screenId === BOTS_SCREEN_ID}
    onPress={() => openScreen({ screenId: BOTS_SCREEN_ID })} />;
}
