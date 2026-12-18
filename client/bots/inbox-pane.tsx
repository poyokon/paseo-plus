import type { PluginTheme } from "@getpaseo/plugin";
import { useAgent } from "@getpaseo/plugin/client";
import { Icon, ScrollView } from "@getpaseo/plugin/client/ui";
import { useCallback, useLayoutEffect, useState } from "react";
import { Pressable, Text, View } from "react-native";
import { getOpenBotThreads, type BotRecord, type BotThreadRef } from "../../shared/bots";
import type { FactoryRun } from "../../shared/factory";
import { Badge, Button, Notice, SearchField, StatusDot, row } from "../ui/primitives";
import { alphaHex, font } from "../ui/tokens";
import { botStatus, formatBotRpcError, sortBots } from "./model";
import { useBotHandle, useTailPreview, type Bots } from "./store";
import { hasUnread } from "./timeline";

export function BotAvatar({ bot, size = 40 }: { bot: BotRecord; size?: number }) {
  const { accent, kind, value } = bot.avatar;
  return <View style={{ width: size, height: size, borderRadius: size * 0.32, borderWidth: 1,
    borderColor: alphaHex(accent, 0.55), backgroundColor: alphaHex(accent, 0.14),
    justifyContent: "center", alignItems: "center", flexShrink: 0 }}>
    {kind === "icon" ? <Icon name={value} size={size * 0.52} color={accent} />
      : <Text numberOfLines={1} style={{ color: accent, fontSize: size * 0.46, fontWeight: "700" }}>{value}</Text>}
  </View>;
}

export function BotIdentity({ bot, theme, roleLines = 2 }: { bot: BotRecord; theme: PluginTheme; roleLines?: number }) {
  return <View style={{ ...row, flexGrow: 1, flexShrink: 1, minWidth: 0, flexWrap: "nowrap" }}>
    <BotAvatar bot={bot} />
    <View style={{ flex: 1, minWidth: 0 }}>
      <Text numberOfLines={1} style={{ color: theme.colors.foreground, fontSize: font.title, fontWeight: "700" }}>{bot.name}</Text>
      {!!bot.roleTitle && <Text numberOfLines={roleLines} style={{ color: theme.colors.foregroundMuted, fontSize: font.small }}>{bot.roleTitle}</Text>}
    </View>
  </View>;
}

export function botRuns(bot: BotRecord, runs: readonly FactoryRun[]) {
  const threads = new Set([bot.activeAgentId, ...bot.threads.map(({ agentId }) => agentId)]);
  return runs.filter((run) => !run.archivedAt && (run.originBotId ? run.originBotId === bot.id : run.originAgentId && threads.has(run.originAgentId)));
}

export function useBotAgent(agentId: string | null, hostId: string) {
  return useAgent(agentId ? { kind: "agent", id: agentId, hostId, key: JSON.stringify([hostId, agentId]) } : "");
}

function ThreadUnreadProbe({ thread, hostId, onChange }: {
  thread: BotThreadRef; hostId: string; onChange(agentId: string, unread: boolean): void;
}) {
  const agent = useBotAgent(thread.agentId, hostId);
  const unread = hasUnread(thread.lastReadAt ?? thread.createdAt, agent?.lastActivityAt ?? null);
  useLayoutEffect(() => {
    onChange(thread.agentId, unread);
    return () => onChange(thread.agentId, false);
  }, [thread.agentId, unread, onChange]);
  return null;
}

function InboxRow({ bot, theme, hostId, selected, runCount, open }: {
  bot: BotRecord; theme: PluginTheme; hostId: string; selected: boolean; runCount: number; open(): void;
}) {
  const agent = useBotAgent(bot.activeAgentId, hostId);
  const handle = useBotHandle(bot.activeAgentId, hostId);
  const preview = useTailPreview(handle, agent?.lastActivityAt ?? null);
  const openThreads = getOpenBotThreads(bot);
  const openCount = openThreads.length;
  const [unreadIds, setUnreadIds] = useState<ReadonlySet<string>>(() => new Set());
  const reportUnread = useCallback((agentId: string, isUnread: boolean) => {
    setUnreadIds((current) => {
      if (current.has(agentId) === isUnread) return current;
      const next = new Set(current);
      if (isUnread) next.add(agentId);
      else next.delete(agentId);
      return next;
    });
  }, []);
  const openIdSet = new Set(openThreads.map((entry) => entry.agentId));
  const unreadCount = [...unreadIds].filter((id) => openIdSet.has(id)).length;
  const unread = openCount > 0 ? unreadCount > 0 : hasUnread(bot.lastReadAt, agent?.lastActivityAt ?? null);
  const state = botStatus(agent?.status);
  const { colors } = theme;
  const roleTitle = bot.roleTitle.trim();
  const previewText = preview?.text.trim().replace(/\s+/g, " ")
    || (bot.activeAgentId ? "暂无消息预览" : (bot.persona.greeting?.trim().replace(/\s+/g, " ") || "点击发起对话"));
  return <Pressable accessibilityRole="button" accessibilityState={{ selected }}
    accessibilityLabel={`${bot.name}，${state.label}${unread ? "，有未读消息" : ""}`}
    onPress={open} style={({ pressed }) => ({
      ...row, flexWrap: "nowrap", minWidth: 0, padding: 10, minHeight: 70, borderRadius: 12,
      backgroundColor: selected ? alphaHex(bot.avatar.accent, 0.12) : pressed ? colors.surface2 : "transparent",
    })}>
    <BotAvatar bot={bot} />
    {openThreads.map((thread) => (
      <ThreadUnreadProbe key={thread.agentId} thread={thread} hostId={hostId} onChange={reportUnread} />
    ))}
    <View style={{ flex: 1, minWidth: 0, gap: 3 }}>
      <View style={{ ...row, flexWrap: "nowrap", minWidth: 0 }}>
        <Text numberOfLines={1} style={{ flexShrink: 1, minWidth: 0, fontWeight: unread ? "700" : "600", color: colors.foreground }}>{bot.name}</Text>
        {bot.pinned && <Icon name="Pin" size={12} color={colors.foregroundMuted} />}
        <StatusDot theme={theme} tone={state.tone} />
        {unread && <View style={{ marginLeft: "auto", paddingHorizontal: 6, paddingVertical: 1, borderRadius: 999,
          backgroundColor: colors.accent, flexShrink: 0 }}>
          <Text style={{ color: colors.accentForeground, fontSize: 10, fontWeight: "700" }}>
            {unreadCount > 1 ? `未读 ${unreadCount}` : "未读"}
          </Text>
        </View>}
      </View>
      <View style={{ ...row, flexWrap: "nowrap", minWidth: 0, gap: 0 }}>
        {!!roleTitle && <Text numberOfLines={1} ellipsizeMode="tail"
          style={{ color: colors.foregroundMuted, fontSize: font.small, flexGrow: 0, flexShrink: 1, minWidth: 0 }}>
          {roleTitle}
        </Text>}
        <Text style={{ color: colors.foregroundMuted, fontSize: font.small, flexShrink: 0 }}>
          {roleTitle ? ` · ${state.label}` : state.label}
        </Text>
      </View>
      <Text numberOfLines={1} style={{ color: unread ? colors.foreground : colors.foregroundMuted, fontSize: font.small }}>
        {previewText}
      </Text>
      {(openCount > 1 || runCount > 0) && <View style={{ ...row, gap: 4 }}>
        {openCount > 1 && <Badge theme={theme} label={`${openCount} 话题`} />}
        {runCount > 0 && <Badge theme={theme} tone="info" label={`${runCount} 项运行中`} />}
      </View>}
    </View>
  </Pressable>;
}

export function InboxPane({ store, theme, activeId, runs, onSelect, onCreate, onAdopt }: {
  store: Bots; theme: PluginTheme; activeId: string | null; runs: readonly FactoryRun[];
  onSelect(id: string): void; onCreate(): void; onAdopt(): void;
}) {
  const [query, setQuery] = useState("");
  const term = query.trim().toLowerCase();
  const bots = sortBots(store.bots).filter((bot) => `${bot.name} ${bot.roleTitle}`.toLowerCase().includes(term));
  const hostId = store.hostId;
  return <View style={{ flex: 1, minHeight: 0 }}>
    <View style={{ padding: 14, gap: 10, borderBottomWidth: 1, borderColor: theme.colors.border }}>
      <Text style={{ color: theme.colors.foreground, fontSize: 22, fontWeight: "700" }}>Bot 收件箱</Text>
      <SearchField theme={theme} value={query} onChangeText={setQuery} placeholder="搜索昵称或角色" accessibilityLabel="搜索 Bot" />
      <View style={row}>
        <Button theme={theme} label="新建" icon="Plus" size="sm" variant="primary" disabled={!store.hostId || !!store.error} onPress={onCreate} />
        <Button theme={theme} label="收编" icon="Sparkles" size="sm" disabled={!store.hostId || !!store.error} onPress={onAdopt} />
      </View>
    </View>
    <ScrollView style={{ flex: 1, minHeight: 0 }} keyboardShouldPersistTaps="handled" contentContainerStyle={{ padding: 6 }}>
      {store.error ? <Notice theme={theme} message={formatBotRpcError(store.error, "无法加载 Bot 列表")} tone="danger" />
        : !bots.length && <Notice theme={theme} message={store.loading ? "正在加载 Bot…" : term ? "未找到匹配的 Bot" : "新建 Bot 或收编已有会话，开始对话。"} />}
      {hostId && bots.map((bot) => <InboxRow key={bot.id} hostId={hostId} bot={bot} theme={theme}
        selected={activeId === bot.id} runCount={botRuns(bot, runs).filter(({ status }) => status === "running").length} open={() => onSelect(bot.id)} />)}
    </ScrollView>
  </View>;
}
