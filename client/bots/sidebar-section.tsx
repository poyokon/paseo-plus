import type { PluginTheme } from "@getpaseo/plugin";
import { useAgent, type PluginClientContext, type PluginScreenProps } from "@getpaseo/plugin/client";
import { Icon, ScrollView, SidebarRow } from "@getpaseo/plugin/client/ui";
import { useState } from "react";
import { Pressable, Switch, Text, View } from "react-native";
import { botDraftSchema, type BotRecord } from "../../shared/bots";
import { Button, StatusDot, row } from "../ui/primitives";
import { AdoptModal } from "./adopt-modal";
import { BotEditorModal } from "./bot-editor-modal";
import { botStatus, newBotDraft, sortBots } from "./model";
import { useBots, type Bots } from "./store";

const SCREEN_ID = "bots";
type Editor = { kind: "create" | "adopt" } | { kind: "edit"; id: string } | null;
type Open = (agentId: string, hostId: string) => void;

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

export function BotsSection({ theme, store, open, hideThreads, setHideThreads, initial, initialAgentId }: {
  theme: PluginTheme; store: Bots; open?: Open; hideThreads?: boolean; setHideThreads?: (value: boolean) => void;
  initial?: Editor; initialAgentId?: string;
}) {
  const [editor, setEditor] = useState<Editor>(initial ?? null);
  const [collapsed, setCollapsed] = useState(false);
  const [opening, setOpening] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const bot = editor?.kind === "edit" ? store.bots.find((entry) => entry.id === editor.id) : undefined;
  const close = () => setEditor(null);
  const hostId = store.hostId;

  async function openBot(id: string) {
    if (!hostId || !open || opening) return;
    setError(null);
    setOpening(id);
    try {
      const result = await store.ensure({ id });
      open(result.agentId, hostId);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "无法打开 Bot 会话");
    } finally {
      setOpening(null);
    }
  }

  return <View style={{ paddingHorizontal: 10, paddingBottom: 8, gap: 4 }}>
    <View style={row}>
      <Button theme={theme} label="Bots" variant="ghost" size="sm" expanded={!collapsed}
        icon={collapsed ? "ChevronRight" : "ChevronDown"} onPress={() => setCollapsed(!collapsed)} />
      {!collapsed && <>
        <Button theme={theme} label="新建" size="sm" disabled={!hostId || !!store.error} onPress={() => setEditor({ kind: "create" })} />
        <Button theme={theme} label="收编" size="sm" disabled={!hostId || !!store.error} onPress={() => setEditor({ kind: "adopt" })} />
      </>}
    </View>
    {!collapsed && <>
      {store.loading && <Text style={{ color: theme.colors.foregroundMuted }}>正在加载 Bots…</Text>}
      {(store.error || error) && <Text accessibilityRole="alert" style={{ color: theme.colors.statusDanger }}>{store.error ?? error}</Text>}
      {!store.loading && !store.error && !store.bots.length && <Text style={{ color: theme.colors.foregroundMuted }}>暂无 Bot</Text>}
      {hostId && sortBots(store.bots).map((entry) => <BotRow key={entry.id} bot={entry}
        hostId={hostId} theme={theme} busy={opening === entry.id} onOpen={open ? () => void openBot(entry.id) : undefined}
        onEdit={() => setEditor({ kind: "edit", id: entry.id })} />)}
      {setHideThreads && <View style={row}>
        <Switch value={hideThreads} onValueChange={setHideThreads} accessibilityLabel="在普通工作区列表中隐藏 Bot 线程" />
        <Text style={{ color: theme.colors.foregroundMuted, flexShrink: 1 }}>隐藏仅含 Bot 线程的工作区</Text>
      </View>}
    </>}
    {hostId && editor?.kind === "adopt" && <AdoptModal theme={theme} store={store} hostId={hostId}
      initialAgentId={initialAgentId} onClose={close} />}
    {hostId && (editor?.kind === "create" || bot) && <BotEditorModal key={bot?.id ?? "new"} theme={theme}
      hostId={hostId} bot={bot} initial={bot ?? newBotDraft()} onClose={close}
      onSave={async (draft) => {
        if (bot) await store.update({ id: bot.id, patch: botDraftSchema.parse(draft) });
        else await store.create(draft);
      }}
      onDelete={bot ? async () => { await store.remove({ id: bot.id }); } : undefined} />}
  </View>;
}

function BotsScreen({ theme, navigation, params }: PluginScreenProps) {
  const store = useBots();
  const initial = params.action === "create" || params.action === "adopt" ? { kind: params.action } as const : null;
  return <ScrollView keyboardShouldPersistTaps="handled">
    <BotsSection key={JSON.stringify(params)} theme={theme} store={store} initial={initial}
      initialAgentId={params.agentId} open={navigation ? (agentId, serverId) => navigation.openAgent({ agentId, serverId }) : undefined} />
  </ScrollView>;
}

export function registerBotsClient(client: PluginClientContext) {
  const remove = [
    client.addScreen({ id: SCREEN_ID, title: "管理 Bots", Component: BotsScreen }),
    client.addSidebarHeaderItem({
      id: SCREEN_ID, title: "Bots",
      Component: ({ currentScreen, openScreen }) => <SidebarRow label="Bots" icon="Sparkles"
        active={currentScreen?.screenId === SCREEN_ID} onPress={() => openScreen({ screenId: SCREEN_ID })} />,
    }),
    client.addCommandCenterItem({
      id: "bots-create", title: "新建 Bot", icon: "Plus", context: "global",
      onSelect: ({ openScreen }) => openScreen({ screenId: SCREEN_ID, params: { action: "create" } }),
    }),
    client.addCommandCenterItem({
      id: "bots-adopt-current", title: "收编当前会话为 Bot", icon: "Sparkles", context: "agent",
      onSelect: ({ openScreen, agent }) => openScreen({ screenId: SCREEN_ID, params: { action: "adopt", agentId: agent.id } }),
    }),
    client.addCommandCenterItem({
      id: "bots-manage", title: "管理 Bots", icon: "ListChecks", context: "global",
      onSelect: ({ openScreen }) => openScreen({ screenId: SCREEN_ID }),
    }),
  ];
  return () => { for (const cleanup of remove.reverse()) cleanup(); };
}
