import { useAgents, useSettings, type PluginSidebarItemProps } from "@getpaseo/plugin/client";
import { SidebarRow, useToast } from "@getpaseo/plugin/client/ui";
import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { Pressable, View } from "react-native";
import { botBindingIssue, boundBotId, isExcludedBotSession, botsSettings, type BotRecord, type BotsSettingsValues } from "../../shared/bots";
import { Button, row } from "../ui/primitives";
import { BotActivity } from "./activity";
import { BotAvatar } from "./identity";
import type { BotLauncher } from "./launch";
import { useOpenTopic } from "./use-open-topic";
import { useBotsPreviewHost } from "./layout-preview";
import { botAgentIndicator, formatBotRpcError, isBotAgentUnread, isVisibleUnarchivedAgent, sidebarBotTopics, sidebarCompanions } from "./model";
import { BOTS_SCREEN_ID } from "./sidebar-section";
import { useBots } from "./store";

type Props = PluginSidebarItemProps & { launcher: BotLauncher };

export function BotsSidebarItem(props: Props) {
  const preview = useBotsPreviewHost();
  return preview ? null : <LiveBotsItem key={props.host.id} {...props} />;
}

function LiveBotsItem({ theme, host, launcher, layout, currentScreen }: Props) {
  const store = useBots();
  const settings = useSettings(botsSettings);
  const toast = useToast();
  const [menu, setMenu] = useState("");
  const saving = useRef(false);
  const mounted = useRef(false);
  const screenKey = JSON.stringify(currentScreen);
  const valid = store.hostId === host.id && !store.error && !store.layoutPreview;
  useLayoutEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  const { opening, openTopic } = useOpenTopic(store, launcher, screenKey,
    (id, botId) => launcher.open(id, host.id, botId), message => toast.error(message));
  useLayoutEffect(() => { setMenu(""); }, [valid, screenKey]);
  const bots = valid ? store.bots : [];
  const prefs = settings.status === "ready" ? settings.values : undefined;
  const collapsed = prefs?.companionsCollapsed ?? false;
  const visible = sidebarCompanions(bots, prefs?.companionLimit, prefs?.companionOrder);
  const owners = new Map(visible.flatMap(bot => sidebarBotTopics(bot).map(topic => [topic.agentId, bot] as const)));
  const groups = useAgents({
    hosts: [host.id],
    where: agent => {
      const owner = owners.get(agent.id);
      if (!owner || agent.hostId !== host.id || !isVisibleUnarchivedAgent(agent) || agent.status === "closed" ||
          isExcludedBotSession(agent) || botBindingIssue(owner, agent)) return false;
      const binding = boundBotId(agent);
      return binding === owner.id;
    },
    orderBy: ["lastActivityAt", "desc"],
    groupBy: agent => ["recent", botAgentIndicator(agent).tone, ...(isBotAgentUnread(agent) ? ["unread"] : [])],
  });
  if (store.layoutPreview) return null;
  const list = (key: string) => groups.find(group => group.key === key)?.items ?? [];
  const onBots = currentScreen?.screenId === BOTS_SCREEN_ID;
  const selectedId = onBots ? currentScreen.params.botId : undefined;
  const panel = (botId?: string) => launcher.openScreen({ screenId: BOTS_SCREEN_ID, params: botId ? { botId, hostId: host.id } : {} });
  function editor(botId: string) {
    setMenu("");
    launcher.openScreen({ screenId: BOTS_SCREEN_ID, params: {
      botId, hostId: host.id, action: "edit",
      requestId: String(launcher.revision() + 1),
    } });
  }
  async function save(patch: Partial<BotsSettingsValues>) {
    if (settings.status !== "ready" || settings.saving || saving.current) return;
    saving.current = true;
    try {
      if (!await settings.save({ ...settings.values, ...patch }, settings.revision) && mounted.current) {
        toast.error("Bots 侧栏设置保存失败，请重新加载后重试");
        await settings.reload();
      }
    } catch {
      if (mounted.current) toast.error("无法保存 Bots 侧栏设置");
    } finally {
      saving.current = false;
    }
  }
  function open(bot: BotRecord, agentId?: string) {
    if (!valid || opening) return;
    setMenu("");
    if (agentId && onBots && selectedId === bot.id && currentScreen.params.hostId === host.id &&
      currentScreen.params.chatId === agentId && !currentScreen.params.action && !currentScreen.params.draftId) return;
    if (agentId) return void openTopic(bot, agentId);
    if (sidebarBotTopics(bot).length) return panel(bot.id);
    launcher.openDraft(host.id, bot.id, bot.runtime);
  }
  return <View testID="bots-sidebar">
    <SidebarRow id="bots" icon="Bot" label="Bots" active={onBots && (collapsed || !visible.some(bot => bot.id === selectedId))}
      onPress={() => panel()} trailing={<View style={{ ...row, flexWrap: "nowrap", gap: 0 }}>
        {store.error && <BotActivity theme={theme} tone="danger" />}
        {!!visible.length && <Button theme={theme} label="" size="sm" variant="ghost" expanded={!collapsed}
          disabled={!prefs || settings.saving} icon={collapsed ? "ChevronRight" : "ChevronDown"}
          accessibilityLabel={collapsed ? "展开 Bots" : "折叠 Bots"} onPress={() => void save({ companionsCollapsed: !collapsed })} />}
      </View>} />
    {(settings.status === "error" || settings.status === "invalid") &&
      <Button theme={theme} size="sm" variant="ghost" label="设置不可用，重新加载" onPress={() => void settings.reload()} />}
    {!collapsed && visible.map((bot, index) => {
      const topics = new Set(sidebarBotTopics(bot).map(topic => topic.agentId));
      const first = (key: string) => list(key).find(item => topics.has(item.id))?.id;
      const unread = list("unread").filter(item => topics.has(item.id));
      const permission = first("warning");
      const failed = first("danger");
      const running = first("info");
      const focus = permission ?? failed ?? running ?? unread[0]?.id;
      const status = permission ? "待审批" : failed ? "异常" : running ? "运行中" : unread.length + " 未读";
      const toggle = () => setMenu(menu === bot.id ? "" : bot.id);
      return <View key={bot.id} testID={"bots-pin-" + bot.id}
        ref={view => {
          if (!view || layout.platform !== "web") return;
          const element = view as unknown as EventTarget;
          const show = (event: Event) => { event.preventDefault(); setMenu(bot.id); };
          element.addEventListener?.("contextmenu", show);
          return () => element.removeEventListener?.("contextmenu", show);
        }}>
        <PinnedRow bot={bot} theme={theme} active={selectedId === bot.id}
          onPress={() => {
            const draftId = currentScreen?.params.draftId;
            if (selectedId === bot.id && draftId && launcher.getDraft(host.id, bot.id, draftId)) return;
            void open(bot, first("recent"));
          }}
          trailing={<View style={{ ...row, flexWrap: "nowrap", gap: 0 }}>
            {focus && <Pressable accessibilityRole="button" accessibilityLabel={bot.name + " " + status}
              disabled={opening} style={{ minWidth: 24, minHeight: 28, alignItems: "center", justifyContent: "center" }}
              onPress={() => void open(bot, focus)} onLongPress={toggle}>
              <BotActivity theme={theme} tone={permission ? "warning" : failed ? "danger" : running ? "info" : "success"} unread={unread.length} />
            </Pressable>}
            <Button theme={theme} icon="Ellipsis" label="" variant="ghost" size="sm" accessibilityLabel={bot.name + " 更多操作"} onPress={toggle} />
          </View>} />
        {menu === bot.id && <View style={{ ...row, flexWrap: "wrap", paddingHorizontal: 8 }}>
          <Button theme={theme} size="sm" label="新话题" onPress={() => {
            setMenu("");
            launcher.openDraft(host.id, bot.id, bot.runtime, "", true);
          }} />
          <Button theme={theme} size="sm" label="档案" onPress={() => { setMenu(""); launcher.openScreen({ screenId: BOTS_SCREEN_ID, params: { botId: bot.id, hostId: host.id, action: "profile" } }); }} />
          <Button theme={theme} size="sm" label={bot.pinned ? "取消置顶" : "置顶"} onPress={() => {
            setMenu("");
            void store.update({ id: bot.id, patch: { pinned: !bot.pinned } })
              .catch(error => { if (mounted.current) toast.error(formatBotRpcError(error, "无法更新置顶")); });
          }} />
          {bot.pinned && index > 0 && <Button theme={theme} size="sm" disabled={!prefs || settings.saving} label="移到首位" onPress={() => {
            setMenu("");
            void save({ companionOrder: [bot.id, ...sidebarCompanions(bots, bots.length, prefs?.companionOrder)
              .filter(item => item.id !== bot.id).map(item => item.id)] });
          }} />}
          <Button theme={theme} size="sm" label="编辑" onPress={() => editor(bot.id)} />
        </View>}
      </View>;
    })}
  </View>;
}

function PinnedRow({ bot, theme, active, onPress, trailing }: {
  bot: BotRecord; theme: Props["theme"]; active: boolean; onPress(): void; trailing: React.ReactNode;
}) {
  const { kind, value, accent } = bot.avatar;
  const surface = theme.colors.surface0;
  const icon = useMemo(() => function SidebarAvatar({ size }: { size: number }) {
    return <BotAvatar bot={{ avatar: { kind, value, accent } }} size={Math.max(16, size)} surface={surface} />;
  }, [kind, value, accent, surface]);
  return <SidebarRow id={"bot-" + bot.id} icon={icon} label={bot.name} active={active} onPress={onPress} trailing={trailing} />;
}
