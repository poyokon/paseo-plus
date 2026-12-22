import type { PluginTheme } from "@getpaseo/plugin";
import { Icon, Modal, ScrollView } from "@getpaseo/plugin/client/ui";
import { useAgents, type PluginClientContext } from "@getpaseo/plugin/client";
import { useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Pressable, Text, View } from "react-native";
import { boundBotId, isExcludedBotSession, botBindingIssue, BOT_MAX_OPEN_THREADS, botDraftSchema, getOpenBotThreads, type BotRecord } from "../../shared/bots";
import { Button, Notice, SearchField, StatusDot, row } from "../ui/primitives";
import { createUiTokens } from "../ui/tokens";
import { formatCompactTime } from "../factory/model";
import { AdoptModal } from "./adopt-modal";
import { BotEditorModal, CompanionPicker } from "./bot-editor-modal";
import { BotActivity } from "./activity";
import { ChatPane } from "./chat-pane";
import { BotTopicDraft } from "./draft";
import type { BotLauncher, TopicDraft } from "./launch";
import { useOpenTopic } from "./use-open-topic";
import { BotAvatar } from "./identity";
import { aggregateBotSignals, botAgentIndicator, formatBotRpcError, isBotAgentUnread, isVisibleUnarchivedAgent, newBotDraft,
  sidebarBotTopics, sortBots, threadDisplayTitle, type BotThreadSignal } from "./model";
import type { Bots } from "./store";

type Signal = BotThreadSignal & { title: string; time?: string; issue?: string };
type Topic = ReturnType<typeof sidebarBotTopics>[number];
type Editor = { kind: "create" | "adopt" } | { kind: "avatar" | "edit"; id: string };

function useTopicSignals(hostId: string | null, bots: BotRecord[]) {
  const byAgent = useMemo(() => {
    const result = new Map<string, { bot: BotRecord; topic: Topic; index: number }>();
    for (const bot of bots) {
      sidebarBotTopics(bot).forEach((topic, index) => result.set(topic.agentId, { bot, topic, index }));
    }
    return result;
  }, [bots]);
  const groups = useAgents({
    hosts: hostId ? [hostId] : [],
    where: agent => agent.hostId === hostId && byAgent.has(agent.id),
    groupBy: agent => {
      const { bot, topic, index } = byAgent.get(agent.id)!;
      const bound = boundBotId(agent) === bot.id && !isExcludedBotSession(agent);
      const signal: Signal = {
        title: threadDisplayTitle(topic, index, bound ? agent.title : undefined, bot.name, bound ? agent.metadata : undefined),
        time: agent.lastActivityAt || topic.createdAt,
        tone: botAgentIndicator(agent).tone,
        unread: isBotAgentUnread(agent),
        issue: agent.status === "closed" || !isVisibleUnarchivedAgent(agent) ? "会话已关闭"
          : !bound ? "会话归属不匹配"
          : botBindingIssue(bot, agent) ?? undefined,
      };
      return { key: agent.id, title: JSON.stringify(signal) };
    },
  });
  return useMemo(() => new Map(groups.map(group =>
    [group.key, JSON.parse(group.title!) as Signal] as const)), [groups]);
}

export function BotsPanel({ theme, store, launcher, initialId, chatId, awaitingTopic, draft, composers, compactLayout, action, agentId, open, createTopic, settings, children }: {
  theme: PluginTheme; store: Bots; launcher: BotLauncher; chatId?: string; awaitingTopic: boolean; draft?: TopicDraft;
  composers: PluginClientContext["composers"]; compactLayout: boolean; initialId?: string; action?: string; agentId?: string;
  open?(id: string): void; createTopic?(bot: BotRecord): void; settings(): void; children?: ReactNode;
}) {
  const t = createUiTokens(theme);
  const [width, setWidth] = useState(0);
  const [fallback, setFallback] = useState<{ botId: string; chatId?: string }>();
  const [expanded, expand] = useState<string[]>([]);
  const [query, search] = useState("");
  const [term, filter] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [editor, edit] = useState<Editor | null>(action === "edit" && initialId
    ? { kind: "edit", id: initialId } : action === "create" || action === "adopt" ? { kind: action } : null);
  const { hostId, bots } = store;
  const route = JSON.stringify([initialId, chatId, draft?.id, action]);
  const { opening, openTopic } = useOpenTopic(store, launcher, route,
    (id, owner) => { if (hostId) launcher.open(id, hostId, owner); }, setError);
  const signals = useTopicSignals(hostId, bots);
  const compact = compactLayout || (width > 0 && width < 670);
  const narrow = width > 0 && width < 400;
  const entries = sortBots(bots).map(bot => {
    const topics = sidebarBotTopics(bot);
    const chats = topics.map((topic, index) => {
      const live = signals.get(topic.agentId);
      return { ...topic, live, title: live?.title ?? threadDisplayTitle(topic, index) };
    })
      .sort((a, b) => (Date.parse(b.live?.time ?? b.createdAt ?? "") || 0) - (Date.parse(a.live?.time ?? a.createdAt ?? "") || 0));
    const status = aggregateBotSignals(chats.flatMap(({ live }) => live && !live.issue ? [live] : []));
    const latest = chats.find(chat => chat.live && !chat.live.issue) ?? chats.find(chat => !chat.live?.issue);
    return { bot, topics, status, chats, latest };
  });
  const visible = entries.filter(({ bot }) => (bot.name + " " + bot.roleTitle).toLowerCase().includes(query.trim().toLowerCase()));
  const selected = entries.find(entry => entry.bot.id === (initialId ?? (compact ? undefined : fallback?.botId))) ??
    (initialId || compact ? undefined : entries[0]);
  const profile = action === "profile";
  const automatic = !chatId && !draft && !profile;
  const previousId = selected?.bot.id === fallback?.botId ? fallback?.chatId : undefined;
  const previous = selected?.chats.find(chat => chat.agentId === previousId);
  const pinnedInput = previousId && hostId && selected && launcher.hasReply(hostId, selected.bot.id, previousId);
  const automaticId = pinnedInput || (previous && !previous.live?.issue) ? previousId : selected?.latest?.agentId;
  const currentId = chatId ?? (automatic ? automaticId : undefined);
  const current = selected?.chats.find(chat => chat.agentId === currentId);
  useLayoutEffect(() => {
    if (automatic && selected && (fallback?.botId !== selected.bot.id || fallback.chatId !== currentId)) {
      setFallback({ botId: selected.bot.id, chatId: currentId });
    }
  }, [automatic, selected?.bot.id, currentId]);
  useLayoutEffect(() => { filter(""); setError(""); }, [route]);
  const bot = selected?.bot;
  const activeView = useRef(false);
  useLayoutEffect(() => {
    activeView.current = true;
    return () => { activeView.current = false; };
  }, []);
  const editing = editor && "id" in editor ? bots.find(entry => entry.id === editor.id) : undefined;
  const topics = (selected?.topics ?? []).map((topic, index) => {
    const live = signals.get(topic.agentId);
    const saved = bot?.threads.find(item => item.agentId === topic.agentId);
    return { id: topic.agentId, live, title: live?.title ?? threadDisplayTitle(topic, index),
      time: live?.time ?? topic.createdAt, pinned: !!saved?.pinned, canPin: !!saved };
  }).filter(topic => topic.title.toLowerCase().includes(term.trim().toLowerCase()))
    .sort((a, b) => (Date.parse(b.time ?? "") || 0) - (Date.parse(a.time ?? "") || 0));
  const choose = (id?: string) => launcher.openScreen({ screenId: "bots", params: id && hostId ? { botId: id, hostId, action: "profile" } : {} });
  const back = <Button theme={theme} label="Bots" icon="ChevronLeft" variant="ghost" onPress={() => choose()} />;
  const close = () => edit(null);
  async function change(operation: () => Promise<unknown>) {
    if (busy) return;
    setBusy(true);
    setError("");
    try { await operation(); }
    catch (cause) { setError(formatBotRpcError(cause)); }
    finally { setBusy(false); }
  }
  function openChat(owner: BotRecord, id: string) {
    if (busy || opening || signals.get(id)?.issue) return;
    setError("");
    void openTopic(owner, id);
  }
  const muted = { color: t.foregroundMuted, fontSize: t.font.small };
  const heading = { color: t.foreground, fontSize: 21, fontWeight: "700" as const };
  const disabled = !hostId || !!store.error || busy || opening;
  const limit = bot && getOpenBotThreads(bot).length >= BOT_MAX_OPEN_THREADS;
  return <View onLayout={event => setWidth(event.nativeEvent.layout.width)}
    style={{ flex: 1, minHeight: 0, backgroundColor: t.surface0 }}>
    {store.error && <Notice theme={theme} tone="danger" message={formatBotRpcError(store.error)} />}
    {!!error && <Notice theme={theme} tone="danger" message={error}>
      <Button theme={theme} label="关闭" onPress={() => setError("")} />
    </Notice>}
    <View style={{ flex: 1, minHeight: 0, flexDirection: "row" }}>
      {(!compact || (!bot && !draft)) && <View style={{ width: compact ? "100%" : Math.min(316, Math.max(236, width * 0.32)),
        borderRightWidth: compact ? 0 : 1, borderColor: t.border, backgroundColor: t.surface1 }}>
        <View style={{ padding: 16, gap: 14 }}>
          <View style={{ ...row, justifyContent: "space-between" }}>
            <Text accessibilityRole="header" style={heading}>Bots</Text>
            <Button theme={theme} icon="Plus" label="" accessibilityLabel="新建 Bot" disabled={disabled}
              onPress={() => edit({ kind: "create" })} />
          </View>
          <SearchField theme={theme} value={query} placeholder="搜索 Bot" accessibilityLabel="搜索 Bot"
            onChangeText={value => { search(value); filter(""); }} />
        </View>
        <ScrollView style={{ flex: 1 }} contentContainerStyle={{ paddingHorizontal: 10, gap: 4 }} keyboardShouldPersistTaps="handled">
          {store.loading && <Text style={muted}>正在加载 Bots…</Text>}
          {!store.loading && !visible.length && <Text style={muted}>{query ? "没有匹配的 Bot" : "新建 Bot 或收编已有会话"}</Text>}
          {visible.map(({ bot: item, status, chats, latest }) => {
            const active = item.id === bot?.id;
            const unfolded = expanded.includes(item.id);
            const unsent = hostId && launcher.getActive(hostId, item.id);
            const atLimit = getOpenBotThreads(item).length >= BOT_MAX_OPEN_THREADS;
            const toggle = () => expand(ids => ids.includes(item.id) ? ids.filter(id => id !== item.id) : [...ids, item.id]);
            const resume = () => {
              if (latest) openChat(item, latest.agentId);
              else if (!atLimit && hostId) launcher.openDraft(hostId, item.id, item.runtime);
              else choose(item.id);
            };
            return <View key={item.id}>
              <View style={{ ...row, flexWrap: "nowrap", gap: 2, borderRadius: 8, backgroundColor: active ? t.accentSoft : "transparent" }}>
                <Pressable accessibilityRole="button" accessibilityState={{ expanded: unfolded }}
                  accessibilityLabel={(unfolded ? "收起 " : "展开 ") + item.name + " 的话题"} onPress={toggle}
                  style={{ width: 26, minHeight: 40, justifyContent: "center", alignItems: "center" }}>
                  <Icon name={unfolded ? "ChevronDown" : "ChevronRight"} size={14} color={t.foregroundMuted} />
                </Pressable>
                <Pressable accessibilityRole="button" accessibilityLabel={`继续 ${item.name}，${status.label}，${status.unreadCount} 个未读话题`}
                  disabled={disabled} onPress={resume}
                  style={({ pressed }) => ({ ...row, flex: 1, minWidth: 0, flexWrap: "nowrap", gap: 7, minHeight: 40,
                    backgroundColor: pressed ? t.surface2 : "transparent", borderRadius: 6 })}>
                  <BotAvatar bot={item} size={22} surface={t.surface1} />
                  <Text numberOfLines={1} style={{ color: t.foreground, flexShrink: 1, fontSize: t.font.body,
                    fontWeight: status.unreadCount ? "700" : "500" }}>{item.name}</Text>
                  {item.pinned && <Icon name="Pin" size={11} color={t.foregroundMuted} />}
                  <BotActivity theme={theme} tone={status.tone} unread={status.unreadCount} />
                </Pressable>
                <Button theme={theme} icon="Plus" label="" variant="ghost" size="sm" accessibilityLabel={"新话题 " + item.name}
                  disabled={disabled || !createTopic || atLimit || (active && awaitingTopic)} onPress={() => createTopic?.(item)} />
                <Button theme={theme} icon="Ellipsis" label="" variant="ghost" size="sm" accessibilityLabel={"查看档案 " + item.name}
                  onPress={() => choose(item.id)} />
              </View>
              {unsent && unsent !== draft && unsent.text && !unsent.operation ? <Button theme={theme} size="sm"
                variant="ghost" icon="FileText" label={item.name + " · 继续草稿"} onPress={() => launcher.showDraft(unsent)} /> : null}
              {unfolded && <View style={{ paddingLeft: 28, gap: 2 }}>
                {!chats.length && <Text style={muted}>暂无话题</Text>}
                {chats.map(chat => <Pressable key={chat.agentId} accessibilityRole="button"
                  accessibilityLabel={"进入会话 " + chat.title} accessibilityState={{ selected: active && chat.agentId === currentId }}
                  disabled={disabled || !!chat.live?.issue} onPress={() => openChat(item, chat.agentId)}
                  style={({ pressed }) => ({ ...row, gap: 6, minHeight: 34, flexWrap: "nowrap", paddingHorizontal: 6,
                    backgroundColor: active && chat.agentId === currentId ? t.accentSoft : pressed ? t.surface2 : "transparent", borderRadius: 6 })}>
                  <Text numberOfLines={1} style={{ ...muted, flex: 1, color: chat.live?.unread ? t.foreground : t.foregroundMuted }}>
                    {chat.title}
                  </Text>
                  {chat.live?.issue ? <Icon name="TriangleAlert" size={14} color={t.warning} />
                    : chat.live && <BotActivity theme={theme} tone={chat.live.tone} unread={Number(chat.live.unread)} />}
                </Pressable>)}
              </View>}
            </View>;
          })}
          {children}
        </ScrollView>
        <View style={{ ...row, flexWrap: "wrap", padding: 12, borderTopWidth: 1, borderColor: t.border }}>
          <Button theme={theme} label="Bot 设置" icon="Settings" variant="ghost" size="sm" onPress={settings} />
          <Button theme={theme} label="收编会话" icon="UserPlus" variant="ghost" size="sm"
            disabled={disabled} onPress={() => edit({ kind: "adopt" })} />
        </View>
      </View>}
      {hostId && !profile && (bot || draft) ? <View style={{ flex: 1, minWidth: 0, minHeight: 0 }}>
        <View style={{ ...row, paddingHorizontal: 12, minHeight: 58, borderBottomWidth: 1, borderColor: t.border, flexWrap: "nowrap" }}>
          {compact && back}
          {bot && <BotAvatar bot={bot} size={30} surface={t.surface0} />}
          <View style={{ flex: 1, minWidth: 0 }}>
            <Text accessibilityRole="header" numberOfLines={1} style={{ color: t.foreground, fontSize: t.font.body, fontWeight: "700" }}>
              {bot?.name ?? "Bot"}
            </Text>
            <Text numberOfLines={1} style={muted}>{draft ? "新话题" : current?.title ?? (awaitingTopic ? "正在同步话题…" : "暂无可用话题")}</Text>
          </View>
          {bot && <Button theme={theme} size="sm" label="" icon="Ellipsis" variant="ghost" accessibilityLabel="Bot 档案与配置"
            onPress={() => choose(bot.id)} />}
        </View>
        {draft ? <BotTopicDraft key={draft.id} draft={draft} store={store} launcher={launcher} theme={theme} composers={composers}
          leave={cancelled => {
            if (!cancelled) return choose();
            if (draft.returnChatId && selected?.chats.some(chat => chat.agentId === draft.returnChatId && !chat.live?.issue)) {
              return launcher.open(draft.returnChatId, hostId, draft.botId);
            }
            launcher.openScreen({ screenId: "bots", params: { hostId, botId: draft.botId } });
          }} enter={id => {
            if (!draft.completed) launcher.expectSync(hostId, draft.botId, id);
            launcher.open(id, hostId, draft.botId);
          }} open={open} />
          : awaitingTopic ? <View style={{ flex: 1, alignItems: "center", justifyContent: "center" }}>
            <Text accessibilityLiveRegion="polite" style={muted}>正在等待宿主同步会话…</Text>
          </View> : bot && current && !current.live?.issue ? <ChatPane
            key={JSON.stringify([hostId, bot.id, current.agentId, bot.scope, bot.runtime.provider, bot.runtime.modeId,
              bot.threads.find(thread => thread.agentId === current.agentId)?.workspaceId ?? bot.activeWorkspaceId])}
            theme={theme} hostId={hostId} agentId={current.agentId} bot={bot} store={store} launcher={launcher}
            approval={current.live?.tone === "warning"} open={open} />
          : bot && <View style={{ flex: 1, alignItems: "center", justifyContent: "center", gap: 12, padding: 16 }}>
            <Text style={muted}>{current?.live?.issue ?? (currentId ? "话题已结束或链接已失效" : limit ? "请先关闭已结束的话题" : "新建话题开始聊天")}</Text>
            <Button theme={theme} variant="primary" icon="Plus" label="新话题" accessibilityLabel={`为 ${bot.name} 新建话题`}
              disabled={disabled || !createTopic || !!limit} onPress={() => createTopic?.(bot)} />
          </View>}
      </View> : bot && selected ? <ScrollView key={bot.id} style={{ flex: 1, minWidth: 0 }}
        contentContainerStyle={{ padding: compact ? 16 : 24, gap: 16, maxWidth: 980, width: "100%", alignSelf: "center" }}
        keyboardShouldPersistTaps="handled">
        <View style={{ ...row, justifyContent: "space-between", flexWrap: "wrap" }}>
          {compact ? back
            : <Text numberOfLines={1} style={{ ...muted, flex: 1 }}>Bots　/　{bot.name}</Text>}
          <Button theme={theme} label={bot.pinned ? "取消置顶" : "置顶"} size="sm" icon="Pin" variant="ghost" selected={bot.pinned}
            disabled={disabled} onPress={() => {
              void change(() => store.update({ id: bot.id, patch: { pinned: !bot.pinned } }));
            }} />
          <Button theme={theme} label="编辑" size="sm" icon="Pencil" variant="ghost" accessibilityLabel={`编辑 ${bot.name}`}
            disabled={disabled} onPress={() => edit({ kind: "edit", id: bot.id })} />
        </View>
        <View style={{ flexDirection: "row", alignItems: "center", gap: narrow ? 12 : 24, paddingBottom: 20,
          borderBottomWidth: 1, borderColor: t.border }}>
          <Pressable accessibilityRole="button" accessibilityLabel={`修改 ${bot.name} 的头像`} disabled={disabled}
            onPress={() => edit({ kind: "avatar", id: bot.id })}>
            <BotAvatar bot={bot} size={narrow ? 88 : compact || width < 820 ? 124 : 172} surface={t.surface0} />
          </Pressable>
          <View style={{ flex: 1, gap: 9, alignItems: "flex-start" }}>
            <Text accessibilityRole="header" numberOfLines={2} style={{ ...heading, fontSize: narrow ? 22 : 29 }}>{bot.name}</Text>
            <View style={row}>
              <StatusDot theme={theme} tone={selected.status.tone} />
              <Text style={{ color: t.statusTones[selected.status.tone], fontSize: t.font.body }}>{selected.status.label}</Text>
            </View>
            {!!bot.roleTitle && <Text style={{ color: t.foreground, fontSize: t.font.body }}>{bot.roleTitle}</Text>}
            <Button theme={theme} label="AI 生成头像" accessibilityLabel={`为 ${bot.name} 生成头像`} icon="Sparkles" size="sm" disabled={disabled}
              onPress={() => edit({ kind: "avatar", id: bot.id })} />
          </View>
        </View>
        <View style={{ ...row, justifyContent: "space-between" }}>
          <Text style={heading}>话题</Text>
          <Button theme={theme} label="新话题" variant="primary" icon="Plus" accessibilityLabel={`为 ${bot.name} 新建话题`}
            disabled={disabled || !createTopic || !!limit} onPress={() => createTopic?.(bot)} />
        </View>
        {limit && <Text style={muted}>已达到 {BOT_MAX_OPEN_THREADS} 个话题上限，请先在 Bot 档案中关闭一个话题。</Text>}
        <SearchField theme={theme} placeholder="搜索话题" accessibilityLabel="搜索话题" value={term} onChangeText={filter} />
        {!topics.length && <Text style={muted}>{term ? "没有匹配的话题" : "暂无话题，点击「新话题」开始。"}</Text>}
        {[true, false].map(pinned => {
          const group = topics.filter(topic => topic.pinned === pinned);
          return group.length > 0 && <View key={String(pinned)} style={{ gap: 4 }}>
            <Text style={muted}>{pinned ? "置顶" : "最近"}</Text>
            {group.map(topic => <View key={topic.id} style={{ ...row, gap: 4, borderBottomWidth: 1, borderColor: t.border }}>
              <Pressable accessibilityRole="button" accessibilityLabel={`打开话题 ${topic.title}`} disabled={disabled || !!topic.live?.issue}
                onPress={() => openChat(bot, topic.id)} style={({ pressed }) => ({ flex: 1, flexDirection: "row",
                  alignItems: "center", minWidth: 0, minHeight: 46, gap: 10, backgroundColor: pressed ? t.surface2 : "transparent" })}>
                <Icon name="MessageSquare" size={16} color={t.foregroundMuted} />
                <Text numberOfLines={1} style={{ flex: 1, color: t.foreground, fontSize: t.font.body,
                  fontWeight: topic.live?.unread ? "700" : "400" }}>{topic.title}</Text>
                {topic.live && !topic.live.issue && (topic.live.unread || !["muted", "success"].includes(topic.live.tone)) &&
                  <BotActivity theme={theme} tone={topic.live.tone} unread={Number(topic.live.unread)} />}
                {topic.live?.issue && <Text style={{ ...muted, color: t.warning, flexShrink: 1 }}>{topic.live.issue}</Text>}
                <Text style={muted}>{formatCompactTime(topic.time)}</Text>
              </Pressable>
              {topic.canPin && <Button theme={theme} label="" icon="Pin" selected={pinned} variant="ghost" size="sm"
                accessibilityLabel={`${pinned ? "取消置顶" : "置顶"}话题 ${topic.title}`} disabled={disabled}
                onPress={() => void change(() => store.pinThread({ id: bot.id, agentId: topic.id, pinned: !pinned }))} />}
            </View>)}
          </View>;
        })}
      </ScrollView> : !compact && <View style={{ flex: 1, justifyContent: "center", alignItems: "center" }}>
        <Text style={muted}>{query ? "试试其他名字或角色" : "选择一个 Bot 查看话题"}</Text>
      </View>}
    </View>
    {hostId && editor?.kind === "adopt" && <AdoptModal theme={theme} store={store} hostId={hostId}
      initialAgentId={agentId} onClose={close} />}
    {hostId && (editor?.kind === "create" || (editing && editor?.kind === "edit")) &&
      <BotEditorModal key={editing?.id ?? "new"} theme={theme} hostId={hostId} bot={editing}
        initial={editing ?? newBotDraft()} onClose={close}
        onSave={async draft => {
          if (editing) {
            await store.update({ id: editing.id, patch: botDraftSchema.parse(draft) });
            search("");
            choose(editing.id);
          } else {
            const revision = launcher.revision();
            const created = await store.create(draft);
            if (!activeView.current || launcher.revision() !== revision) return;
            search("");
            launcher.expectSync(hostId, created.id);
            launcher.openDraft(hostId, created.id, created.runtime);
          }
        }}
        onDelete={editing ? async () => { await store.remove({ id: editing.id }); choose(); } : undefined} />}
    {editing && editor?.kind === "avatar" && <Modal open title={`${editing.name} · AI 生成头像`}
      onOpenChange={next => { if (!next && !busy) close(); }}>
      <Modal.Content>
        <CompanionPicker theme={theme} role={editing.roleTitle} accent={editing.avatar.accent} busy={busy}
          direct onApply={async value => {
            setBusy(true);
            try {
              await store.update({ id: editing.id, patch: { avatar: { ...editing.avatar, kind: "generated", value } } });
              close();
            } finally { setBusy(false); }
          }} />
      </Modal.Content>
    </Modal>}
  </View>;
}
