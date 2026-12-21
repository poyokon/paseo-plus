import { useAgents, useSettings, type PluginSidebarItemProps } from "@getpaseo/plugin/client";
import { useToast } from "@getpaseo/plugin/client/ui";
import { useLayoutEffect, useRef, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { botBindingIssue, boundBotId, isExcludedBotSession, botsSettings, type BotRecord, type BotsSettingsValues } from "../../shared/bots";
import { Button, StatusDot, row } from "../ui/primitives";
import { font } from "../ui/tokens";
import { BotAvatar } from "./identity";
import { trackDraftRoute, type BotLauncher } from "./launch";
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
  const [busy, setBusy] = useState(false);
  const saving = useRef(false);
  const mounted = useRef(false);
  const active = useRef<ReturnType<typeof trackDraftRoute> | null>(null);
  const screenKey = JSON.stringify(currentScreen);
  const valid = store.hostId === host.id && !store.error && !store.layoutPreview;
  useLayoutEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  useLayoutEffect(() => {
    setBusy(false);
    if (!valid) setMenu("");
    return () => {
      active.current?.dispose();
      active.current = null;
    };
  }, [valid, screenKey]);
  const bots = valid ? store.bots : [];
  const owners = new Map(bots.flatMap(bot => sidebarBotTopics(bot).map(topic => [topic.agentId, bot] as const)));
  const groups = useAgents({
    hosts: [host.id],
    where: agent => {
      const owner = owners.get(agent.id);
      if (!owner || agent.hostId !== host.id || !isVisibleUnarchivedAgent(agent) || agent.status === "closed" ||
          isExcludedBotSession(agent) || botBindingIssue(owner, agent)) return false;
      const binding = boundBotId(agent);
      return !binding || binding === owner.id;
    },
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
  function editor(botId?: string) {
    setMenu("");
    launcher.openScreen({ screenId: BOTS_SCREEN_ID, params: {
      ...(botId ? { botId, action: "edit" } : { action: "create" }),
      requestId: String(launcher.revision() + 1),
    } });
  }
  async function save(patch: Partial<BotsSettingsValues>) {
    if (settings.status !== "ready" || settings.saving || saving.current) return;
    saving.current = true;
    try {
      if (!await settings.save({ ...settings.values, ...patch }, settings.revision) && mounted.current) {
        toast.error("伙伴侧栏设置保存失败，请重新加载后重试");
        await settings.reload();
      }
    } catch {
      if (mounted.current) toast.error("无法保存伙伴侧栏设置");
    } finally {
      saving.current = false;
    }
  }
  async function open(bot: BotRecord, agentId?: string) {
    if (!valid || active.current) return;
    if (!agentId) {
      if (sidebarBotTopics(bot).length) return panel(bot.id);
      return launcher.openDraft(host.id, bot.id, bot.runtime);
    }
    const revision = launcher.revision();
    const route = trackDraftRoute();
    active.current = route;
    const current = () => active.current === route && revision === launcher.revision() && route.current();
    setBusy(true);
    try {
      const result = bot.threads.some(thread => thread.agentId === agentId && !thread.endedAt)
        ? await store.selectThread({ id: bot.id, agentId })
        : await store.findAgent({ id: bot.id });
      if (!current()) return;
      if (result?.agentId !== agentId) throw new Error("话题归属已变化，请刷新后重试");
      launcher.open(agentId, host.id);
    } catch (error) {
      if (current()) toast.error(formatBotRpcError(error, "无法打开话题"));
    } finally {
      if (active.current === route) {
        route.dispose();
        active.current = null;
        if (mounted.current) setBusy(false);
      }
    }
  }
  const count = new Set([...list("warning"), ...list("danger"), ...list("unread")].map(item => item.id)).size;
  const summary = store.error ? "，加载失败" : count ? "，" + count + " 个话题需要关注" : list("info").length ? "，运行中" : "";
  return <View testID="bots-companions" style={{ paddingHorizontal: 8, gap: 2 }}>
    <View style={{ ...row, flexWrap: "nowrap", gap: 4 }}>
      <Button theme={theme} label="" size="sm" variant="ghost" expanded={!collapsed}
        disabled={!prefs || settings.saving} icon={collapsed ? "ChevronRight" : "ChevronDown"}
        accessibilityLabel={collapsed ? "展开伙伴" : "折叠伙伴"} onPress={() => void save({ companionsCollapsed: !collapsed })} />
      <Pressable accessibilityRole="button" accessibilityLabel={"查看全部伙伴" + summary} onPress={() => panel()}
        style={{ ...row, flexWrap: "nowrap", flex: 1, minWidth: 0, minHeight: 32 }}>
        <Text style={{ color: colors.foreground, fontSize: font.body, fontWeight: "600" }}>伙伴</Text>
        {store.error ? <StatusDot theme={theme} tone="danger" /> : count > 0
          ? <Text style={{ color: colors.statusWarning }}>{count}</Text>
          : list("info").length > 0 && <StatusDot theme={theme} tone="info" />}
      </Pressable>
      <Button theme={theme} icon="Plus" label="" size="sm" variant="ghost" accessibilityLabel="新建伙伴"
        onPress={() => editor()} />
    </View>
    {(settings.status === "error" || settings.status === "invalid") &&
      <Button theme={theme} size="sm" variant="ghost" label="设置不可用，重新加载" onPress={() => void settings.reload()} />}
    {!collapsed && visible.map((bot, index) => {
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
      const statusLabel = status + (unread.length && (permission || failed) ? " · " + unread.length : "");
      return <View key={bot.id}>
        <View style={{ ...row, gap: 4, flexWrap: "nowrap", minHeight: layout.compact ? 56 : 48 }}
          ref={view => {
            if (!view || layout.platform !== "web") return;
            const element = view as unknown as EventTarget;
            const show = (event: Event) => { event.preventDefault(); setMenu(bot.id); };
            element.addEventListener("contextmenu", show);
            return () => element.removeEventListener("contextmenu", show);
          }}>
          <Pressable accessibilityRole="button" hitSlop={4} accessibilityLabel={bot.name + " 档案"} onPress={() => panel(bot.id)}>
            <BotAvatar bot={bot} size={28} surface={colors.surface0} />
          </Pressable>
          <View style={{ flex: 1, minWidth: 0 }}>
            <Pressable accessibilityRole="button" accessibilityLabel={"打开伙伴 " + bot.name} disabled={busy}
              style={{ minHeight: layout.compact ? 28 : 24, justifyContent: "center" }} onLongPress={toggle}
              onPress={() => void open(bot, first("recent"))}>
              <Text numberOfLines={1} style={{ color: colors.foreground, fontSize: font.body }}>{bot.name}</Text>
            </Pressable>
            <Pressable accessibilityRole="button" accessibilityLabel={bot.name + " " + statusLabel} disabled={busy}
              style={{ ...row, flexWrap: "nowrap", gap: 4, minHeight: layout.compact ? 28 : 24 }} onLongPress={toggle}
              onPress={() => void open(bot, focus ?? first("recent"))}>
              <StatusDot theme={theme} tone={permission ? "warning" : failed ? "danger" : unread.length || running ? "info" : "muted"} />
              <Text numberOfLines={1} style={{ flexShrink: 1, color: colors.foregroundMuted, fontSize: font.small }}>{statusLabel}</Text>
            </Pressable>
          </View>
          <Button theme={theme} icon="Plus" label="" variant="ghost" size="sm" accessibilityLabel={"为 " + bot.name + " 新建话题"}
            onPress={() => launcher.openDraft(host.id, bot.id, bot.runtime)} />
          <Button theme={theme} icon="Ellipsis" label="" variant="ghost" size="sm" accessibilityLabel={bot.name + " 更多操作"} onPress={toggle} />
        </View>
        {menu === bot.id && <View style={{ ...row, flexWrap: "wrap" }}>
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
    {!collapsed && bots.length > visible.length && <Button theme={theme} variant="ghost" size="sm"
      label={`查看全部 ${bots.length} 个伙伴`} onPress={() => panel()} />}
  </View>;
}
