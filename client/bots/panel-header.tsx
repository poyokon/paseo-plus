import { useAgents, useSettings, type PluginSidebarItemProps } from "@getpaseo/plugin/client";
import { useToast } from "@getpaseo/plugin/client/ui";
import { useLayoutEffect, useRef, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { botsSettings, type BotRecord, type BotsSettingsValues } from "../../shared/bots";
import { Button, StatusDot, row } from "../ui/primitives";
import { font } from "../ui/tokens";
import { BotAvatar } from "./identity";
import type { BotLauncher } from "./launch";
import { useBotsPreviewHost } from "./layout-preview";
import { botAgentIndicator, formatBotRpcError, isBotAgentUnread, isVisibleUnarchivedAgent, sidebarBotTopics, sidebarCompanions } from "./model";
import { BOTS_SCREEN_ID } from "./sidebar-section";
import { useBots } from "./store";

type Props = PluginSidebarItemProps & { launcher: BotLauncher };

export function BotsSidebarItem(props: Props) {
  const preview = useBotsPreviewHost();
  return preview ? null : <LiveBotsItem key={props.host.id} {...props} />;
}

function LiveBotsItem({ theme, host, launcher, layout }: Props) {
  const store = useBots();
  const settings = useSettings(botsSettings);
  const toast = useToast();
  const [menu, setMenu] = useState("");
  const [busy, setBusy] = useState(false);
  const lock = useRef(false);
  const alive = useRef(false);
  const valid = store.hostId === host.id && !store.error && !store.layoutPreview;
  useLayoutEffect(() => {
    alive.current = valid;
    return () => { alive.current = false; };
  }, [valid]);
  const bots = valid ? store.bots : [];
  const ids = new Set(bots.flatMap(bot => sidebarBotTopics(bot).map(topic => topic.agentId)));
  const groups = useAgents({
    hosts: [host.id],
    where: agent => agent.hostId === host.id && ids.has(agent.id) && isVisibleUnarchivedAgent(agent) && agent.status !== "closed",
    orderBy: ["lastActivityAt", "desc"],
    groupBy: agent => ["recent", botAgentIndicator(agent).tone, ...(isBotAgentUnread(agent) ? ["unread"] : [])],
  });
  if (store.layoutPreview) return null;
  const list = (key: string) => groups.find(group => group.key === key)?.items ?? [];
  const prefs = settings.status === "ready" ? settings.values : undefined;
  const collapsed = prefs?.companionsCollapsed ?? false;
  const visible = sidebarCompanions(bots, prefs?.companionLimit, prefs?.companionOrder);
  const colors = theme.colors;
  const panel = (botId?: string) => launcher.openScreen({ screenId: BOTS_SCREEN_ID, params: botId ? { botId } : {} });
  async function save(patch: Partial<BotsSettingsValues>) {
    if (settings.status !== "ready" || settings.saving) return;
    try {
      if (!await settings.save({ ...settings.values, ...patch }, settings.revision)) await settings.reload();
    } catch { toast.error("无法保存伙伴侧栏设置"); }
  }
  async function open(bot: BotRecord, agentId?: string) {
    if (!valid || lock.current) return;
    if (!agentId) {
      if (sidebarBotTopics(bot).length) return panel(bot.id);
      return launcher.openDraft(host.id, bot.id, bot.runtime);
    }
    const revision = launcher.revision();
    lock.current = true;
    setBusy(true);
    try {
      const result = bot.threads.some(thread => thread.agentId === agentId && !thread.endedAt)
        ? await store.selectThread({ id: bot.id, agentId })
        : await store.findAgent({ id: bot.id });
      if (!alive.current || revision !== launcher.revision()) return;
      if (result?.agentId !== agentId) throw new Error("话题归属已变化，请刷新后重试");
      launcher.open(agentId, host.id);
    } catch (error) {
      if (alive.current) toast.error(formatBotRpcError(error, "无法打开话题"));
    } finally {
      lock.current = false;
      if (alive.current) setBusy(false);
    }
  }
  const count = new Set([...list("warning"), ...list("danger"), ...list("unread")].map(item => item.id)).size;
  return <View style={{ paddingHorizontal: 8, gap: 2 }}>
    <View style={row}>
      <Button theme={theme} label="" size="sm" variant="ghost" expanded={!collapsed}
        disabled={!prefs || settings.saving} icon={collapsed ? "ChevronRight" : "ChevronDown"}
        accessibilityLabel={collapsed ? "展开伙伴" : "折叠伙伴"} onPress={() => void save({ companionsCollapsed: !collapsed })} />
      <Pressable accessibilityRole="button" accessibilityLabel="查看全部伙伴" onPress={() => panel()}
        style={{ ...row, flex: 1, minHeight: 32 }}>
        <Text style={{ color: colors.foreground, fontSize: font.body, fontWeight: "600" }}>伙伴</Text>
        {store.error ? <StatusDot theme={theme} tone="danger" /> : count > 0
          ? <Text style={{ color: colors.statusWarning }}>{count}</Text>
          : list("info").length > 0 && <StatusDot theme={theme} tone="info" />}
      </Pressable>
      <Button theme={theme} icon="Plus" label="" size="sm" variant="ghost" accessibilityLabel="新建伙伴"
        onPress={() => launcher.openScreen({ screenId: BOTS_SCREEN_ID, params: { action: "create" } })} />
    </View>
    {!collapsed && visible.map(bot => {
      const topics = new Set(sidebarBotTopics(bot).map(topic => topic.agentId));
      const first = (key: string) => list(key).find(item => topics.has(item.id))?.id;
      const unread = list("unread").filter(item => topics.has(item.id));
      const permission = first("warning");
      const failed = first("danger");
      const running = first("info");
      const focus = permission ?? failed ?? unread[0]?.id ?? running;
      const status = permission ? "待审批" : failed ? "异常" : unread.length ? unread.length + " 未读"
        : running ? "运行中" : topics.size ? "最近话题" : "新话题";
      const toggle = () => setMenu(menu === bot.id ? "" : bot.id);
      const contextMenu = layout.platform === "web" ? { onContextMenu: (event: { preventDefault(): void }) => {
        event.preventDefault();
        setMenu(bot.id);
      } } : {};
      return <View key={bot.id}>
        <View style={{ ...row, gap: 4, flexWrap: "nowrap", minHeight: layout.compact ? 44 : 38 }}>
          <Pressable accessibilityRole="button" hitSlop={4} accessibilityLabel={bot.name + " 档案"} onPress={() => panel(bot.id)}>
            <BotAvatar bot={bot} size={28} />
          </Pressable>
          <Pressable accessibilityRole="button" accessibilityLabel={"打开伙伴 " + bot.name} disabled={busy} {...contextMenu}
            style={{ flex: 1, minWidth: 0, paddingVertical: 8 }} onLongPress={toggle}
            onPress={() => void open(bot, first("recent"))}>
            <Text numberOfLines={1} style={{ color: colors.foreground, fontSize: font.body }}>{bot.name}</Text>
          </Pressable>
          <Pressable accessibilityRole="button" accessibilityLabel={bot.name + " " + status} disabled={busy}
            style={{ ...row, gap: 4, paddingVertical: 8 }} onPress={() => void open(bot, focus ?? first("recent"))}>
            <StatusDot theme={theme} tone={permission ? "warning" : failed ? "danger" : running ? "info" : "muted"} />
            <Text numberOfLines={1} style={{ color: colors.foregroundMuted, fontSize: font.small }}>{status}{unread.length && (permission || failed) ? " · " + unread.length : ""}</Text>
          </Pressable>
          <Button theme={theme} icon="Plus" label="" variant="ghost" size="sm" accessibilityLabel={"为 " + bot.name + " 新建话题"}
            onPress={() => launcher.openDraft(host.id, bot.id, bot.runtime)} />
          <Button theme={theme} icon="Ellipsis" label="" variant="ghost" size="sm" accessibilityLabel={bot.name + " 更多操作"} onPress={toggle} />
        </View>
        {menu === bot.id && <View style={{ ...row, flexWrap: "wrap" }}>
          <Button theme={theme} size="sm" label={bot.pinned ? "取消置顶" : "置顶"} onPress={() => {
            setMenu("");
            void store.update({ id: bot.id, patch: { pinned: !bot.pinned } })
              .catch(error => toast.error(formatBotRpcError(error, "无法更新置顶")));
          }} />
          {bot.pinned && <Button theme={theme} size="sm" disabled={!prefs || settings.saving} label="移到首位" onPress={() => {
            setMenu("");
            void save({ companionOrder: [bot.id, ...sidebarCompanions(bots, bots.length, prefs?.companionOrder)
              .filter(item => item.id !== bot.id).map(item => item.id)] });
          }} />}
          <Button theme={theme} size="sm" label="编辑" onPress={() => launcher.openScreen({
            screenId: BOTS_SCREEN_ID, params: { botId: bot.id, action: "edit" },
          })} />
        </View>}
      </View>;
    })}
    {!collapsed && bots.length > visible.length && <Button theme={theme} variant="ghost" size="sm"
      label={`查看全部 ${bots.length} 个伙伴`} onPress={() => panel()} />}
  </View>;
}
