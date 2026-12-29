import { OutlinePanel } from "../outline/panel";
import { useWindowDimensions } from "react-native";
import { BotPanel } from "./BotPanel";
import { BotsSurface } from "./BotsSurface";
import { BotSidebar, BotGroup, ChatRow, DraftRow } from "./BotSidebar";
import { botColumns, PANEL_HEADER_HEIGHT } from "./columns";
import type { PluginTheme } from "@getpaseo/plugin";
import { Icon, Modal, ScrollView } from "@getpaseo/plugin/client/ui";
import { useAgents, type PluginClientContext } from "@getpaseo/plugin/client";
import { useCallback, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { Pressable, Text, View } from "react-native";
import { boundBotId, isExcludedBotSession, botBindingIssue, BOT_MAX_OPEN_THREADS, botDraftSchema, getOpenBotThreads, type BotRecord } from "../../shared/bots";
import { Button, Notice, SearchField, StatusDot, row } from "../ui/primitives";
import { createUiTokens } from "../ui/tokens";
import { formatCompactTime } from "../factory/model";
import { AdoptModal } from "./adopt-modal";
import { BotEditorModal, CompanionPicker } from "./bot-editor-modal";
import { BotActivity } from "./activity";
import { useChatDisplay } from "./Stream";
import { Conversation } from "./chat-pane";
import { BotTopicDraft } from "./draft";
import { isRecoverable, readCollapsedBots, saveCollapsedBots, type BotLauncher, type TopicDraft } from "./launch";
import { useOpenTopic } from "./use-open-topic";
import { BotAvatar } from "./identity";
import { aggregateBotSignals, botAgentIndicator, formatBotRpcError, isBotAgentUnread, isVisibleUnarchivedAgent, newBotDraft,
  sidebarBotTopics, sortBots, threadDisplayTitle, type BotThreadSignal } from "./model";
import type { Bots } from "./store";

type Signal = BotThreadSignal & { title: string; time?: string; issue?: string; unavailable?: "invalid" | "archived" };
type Topic = ReturnType<typeof sidebarBotTopics>[number];
type Editor = { kind: "create" | "adopt" } | { kind: "avatar" | "edit"; id: string };

function draftStatus(draft: TopicDraft) {
  if (draft.busy === "check") return "核对中";
  if (draft.busy) return draft.operation === "attachment" ? "准备接管中" : "发送中";
  if (draft.operation) {
    if (draft.checkRequired || !draft.result || draft.result.status === "uncertain") return "待核对";
    return draft.operation === "attachment" ? "继续原生接管" : "继续首发";
  }
  return draft.fork ? "分叉草稿" : "草稿";
}

function draftLabel(draft: TopicDraft) {
  const status = draftStatus(draft);
  const summary = draft.text.trim().split(/[\r\n]/, 1)[0]?.trim().replace(/\s+/g, " ")
    || (draft.images?.length ? "含 " + draft.images.length + " 张图片" : "");
  return summary ? status + " · " + summary : status;
}

const noSubscription = () => () => {};

function DraftRows({ theme, bot, entries, draft, launcher, disabled, opening, profile, empty }: {
  theme: PluginTheme; bot: BotRecord; entries: TopicDraft[]; draft?: TopicDraft;
  launcher: BotLauncher; disabled: boolean; opening: boolean; profile: boolean; empty: ReactNode;
}) {
  useSyncExternalStore(draft?.subscribeText ?? noSubscription, () => draft?.text);
  const visible = entries.filter(isRecoverable);
  if (!visible.length) return empty;
  return <>{visible.map(entry => <DraftRow key={entry.id} theme={theme} botName={bot.name}
    title={draftLabel(entry)} selected={entry === draft} disabled={disabled}
    onPress={() => {
      if (!opening && !profile && entry === draft) return;
      launcher.showDraft(entry);
    }} />)}</>;
}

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
      const workspaceId = bot.threads.find(t => t.agentId === agent.id)?.workspaceId ?? bot.activeWorkspaceId;
      const archived = !isVisibleUnarchivedAgent(agent);
      const invalid = !bound ? "会话归属不匹配"
        : !workspaceId || workspaceId !== agent.workspaceId ? "话题工作区不匹配" : undefined;
      const signal: Signal = {
        title: threadDisplayTitle(topic, index, bound ? agent.title : undefined, bot.name, bound ? agent.metadata : undefined),
        time: agent.lastActivityAt || topic.createdAt,
        tone: botAgentIndicator(agent).tone,
        unread: isBotAgentUnread(agent),
        unavailable: invalid ? "invalid" : archived ? "archived" : undefined,
        issue: invalid ?? (archived ? "会话已归档" : botBindingIssue(bot, agent) ?? undefined),
      };
      return { key: agent.id, title: JSON.stringify(signal) };
    },
  });
  return useMemo(() => new Map(groups.map(group =>
    [group.key, JSON.parse(group.title!) as Signal] as const)), [groups]);
}

export function BotsPanel({ title, theme, store, launcher, initialId, chatId, awaitingTopic, draft, draftId, composers, compactLayout, action, agentId, openWorkspace, open, createTopic, settings }: {
  title: string; theme: PluginTheme; store: Bots; launcher: BotLauncher; chatId?: string; awaitingTopic: boolean; draft?: TopicDraft; draftId?: string;
  composers: PluginClientContext["composers"]; compactLayout: boolean; initialId?: string; action?: string; agentId?: string;
  openWorkspace?(id: string): void; open?(id: string): void; createTopic?(bot: BotRecord): void; settings(): void;
}) {
  const t = createUiTokens(theme);
  const viewport = useWindowDimensions();
  const display = useChatDisplay(theme);
  const [width, setWidth] = useState(viewport.width);
  const [panelBot, setPanelBot] = useState("");
  const { hostId, bots } = store;
  const savedView = hostId ? launcher.sidebarViews.get(hostId) : undefined;
  const [outlineOpen, showOutline] = useState(savedView?.outlineOpen ?? false);
  const [listWidth, resizeList] = useState(savedView?.listWidth ?? 320);
  const [panelWidth, resizePanel] = useState(savedView?.panelWidth ?? 320);
  const [fallback, setFallback] = useState<{ botId: string; chatId?: string }>();
  const [collapsed, setCollapsed] = useState(() => savedView?.collapsed ?? (hostId ? readCollapsedBots(hostId) : []));
  const [searchCollapsed, setSearchCollapsed] = useState<string[]>([]);
  const [query, search] = useState(savedView?.query ?? "");
  useLayoutEffect(() => {
    if (hostId) launcher.sidebarViews.set(hostId, { query, collapsed, listWidth, panelWidth, outlineOpen });
  }, [launcher, hostId, query, collapsed, listWidth, panelWidth, outlineOpen]);
  const [term, filter] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [editor, edit] = useState<Editor | null>(action === "edit" && initialId
    ? { kind: "edit", id: initialId } : action === "create" || action === "adopt" ? { kind: action } : null);
  const route = JSON.stringify([initialId, chatId, draftId, action]);
  const { opening, openTopic } = useOpenTopic(store, launcher, route,
    (id, owner) => { if (hostId) launcher.open(id, hostId, owner); }, setError);
  const signals = useTopicSignals(hostId, bots);
  const compact = botColumns(width, compactLayout, false).stacked;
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
  const needle = query.trim().toLowerCase();
  const visible = entries.filter(({ bot, chats }) => (bot.name + " " + bot.roleTitle).toLowerCase().includes(needle)
    || chats.some(chat => chat.title.toLowerCase().includes(needle)));
  const draftsByBot = new Map<string, TopicDraft[]>();
  for (const entry of hostId ? launcher.hostDrafts(hostId) : []) {
    const group = draftsByBot.get(entry.botId);
    if (group) group.push(entry);
    else draftsByBot.set(entry.botId, [entry]);
  }
  const selected = entries.find(entry => entry.bot.id === (initialId ?? fallback?.botId)) ??
    (initialId || compact ? undefined : entries[0]);
  const profile = action === "profile";
  const automatic = !chatId && !draftId && !profile;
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
  const binding = bot?.threads.find(thread => thread.agentId === currentId);
  const panelOpen = !profile && !!bot && (panelBot === bot.id || outlineOpen);
  const columns = botColumns(width, compactLayout, panelOpen, listWidth, panelWidth);
  useLayoutEffect(() => { if (!panelOpen) setPanelBot(""); }, [bot?.id, profile]);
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
  const back = <Button theme={theme} label="Bots" icon="ChevronLeft" variant="ghost" onPress={() => { setFallback(undefined); choose(); }} />;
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
    if (busy || !hostId) return;
    if (!opening && !profile && !draftId && current?.agentId === id && owner.id === bot?.id) return;
    setError("");
    if (signals.get(id)?.issue) return launcher.open(id, hostId, owner.id);
    void openTopic(owner, id, true);
  }
  const canEnd = bot && current && bot.threads.some(t => t.agentId === current.agentId && !t.endedAt);
  const endTopic = useMemo(() => canEnd && bot && current && <Button theme={theme} size="sm" label="结束话题" disabled={busy}
    onPress={() => void change(async () => {
      const revision = launcher.revision();
      await store.closeThread({ id: bot.id, agentId: current.agentId });
      if (activeView.current && launcher.revision() === revision) choose(bot.id);
    })} />, [canEnd, bot, current?.agentId, theme, busy, launcher, store, hostId]);
  const muted = { color: t.foregroundMuted, fontSize: t.font.small };
  const heading = { color: t.foreground, fontSize: 21, fontWeight: "700" as const };
  const selectionDisabled = !hostId || !!store.error || busy;
  const disabled = selectionDisabled || opening;
  const limit = bot && getOpenBotThreads(bot).length >= BOT_MAX_OPEN_THREADS;
  const newTopic = useMemo(() => bot && <Button theme={theme} variant="primary" icon="Plus" label="新话题"
    accessibilityLabel={`为 ${bot.name} 新建话题`} disabled={disabled || !createTopic || !!limit} onPress={() => createTopic?.(bot)} />, [bot, theme, disabled, createTopic, limit]);
  const enter = useCallback((id: string) => {
    if (!activeView.current || !bot || !hostId) return;
    launcher.expectSync(hostId, bot.id, id);
    launcher.open(id, hostId, bot.id);
  }, [bot, hostId, launcher]);
  return <View onLayout={event => { if (event.nativeEvent.layout.width > 0) setWidth(event.nativeEvent.layout.width); }}
    style={{ flex: 1, minHeight: 0, backgroundColor: t.surface0 }}>
    {store.error && <Notice theme={theme} tone="danger" message={formatBotRpcError(store.error)} />}
    {!!error && <Notice theme={theme} tone="danger" message={error}>
      <Button theme={theme} label="关闭" onPress={() => setError("")} />
    </Notice>}
    <BotsSurface theme={theme} columns={columns} resizeList={resizeList} resizePanel={resizePanel}
      settingsPanel={panelOpen && hostId && bot && <View style={{ flex: 1, minHeight: 0 }}>
        <View style={{ ...row, padding: t.space.xs, flexWrap: "wrap" }}>
          <Button theme={theme} label="Bot 档案" size="sm" variant="ghost" selected={!outlineOpen}
            onPress={() => { setPanelBot(bot.id); showOutline(false); }} />
          <Button theme={theme} label="会话大纲" size="sm" variant="ghost" selected={outlineOpen}
            onPress={() => showOutline(true)} />
          {outlineOpen && <Button theme={theme} label="" icon="X" accessibilityLabel="收起会话大纲" size="sm" variant="ghost"
            onPress={() => { showOutline(false); setPanelBot(""); }} />}
        </View>
        {outlineOpen ? current && current.live?.unavailable !== "invalid" && !draft && !awaitingTopic
          ? <OutlinePanel openAgent={open} theme={theme} hostId={hostId} agentId={current.agentId} />
          : <Text style={muted}>选择已有话题查看大纲</Text>
        : <BotPanel openWorkspace={openWorkspace} key={bot.id} bot={bot} hostId={hostId}
        theme={theme} store={store} launcher={launcher} compact={compact} activeThreadId={currentId}
        open={open} select={id => { setPanelBot(""); openChat(bot, id); }}
        onEdit={() => edit({ kind: "edit", id: bot.id })} onClose={() => setPanelBot("")} />}
      </View>}
      sidebar={(!compact || (!bot && !draft)) && <BotSidebar title={title} theme={theme} query={query}
        setQuery={value => { search(value); setSearchCollapsed([]); filter(""); }} footer={<>
          <Button theme={theme} icon="Plus" label="新建 Bot" size="sm" variant="ghost" disabled={disabled}
            onPress={() => edit({ kind: "create" })} />
          <View style={{ flex: 1 }} />
          <Button theme={theme} label="" accessibilityLabel="收编会话" icon="UserPlus" variant="ghost" size="sm"
            disabled={disabled} onPress={() => edit({ kind: "adopt" })} />
          <Button theme={theme} label="" accessibilityLabel="Bot 设置" icon="Settings" variant="ghost" size="sm" onPress={settings} />
        </>}>
          {store.loading && <Text style={muted}>正在加载 Bots…</Text>}
          {!store.loading && !visible.length && <Text style={{ ...muted, paddingLeft: 8 }}>{query ? "没有匹配的 Bot" : "新建 Bot 或收编已有会话"}</Text>}
          {visible.map(({ bot: item, status, chats, latest }) => {
            const active = item.id === bot?.id;
            const hidden = needle ? searchCollapsed : collapsed;
            const unfolded = !hidden.includes(item.id);
            const atLimit = getOpenBotThreads(item).length >= BOT_MAX_OPEN_THREADS;
            const toggle = () => {
              const next = unfolded ? [...hidden, item.id] : hidden.filter(id => id !== item.id);
              if (needle) return setSearchCollapsed(next);
              setCollapsed(next);
              if (hostId) saveCollapsedBots(hostId, next);
            };
            const resume = () => {
              if (!opening && active && !profile && (draft || current && !current.live?.issue)) return;
              if (latest) openChat(item, latest.agentId);
              else if (!atLimit && hostId) launcher.openDraft(hostId, item.id, item.runtime);
              else choose(item.id);
            };
            return <BotGroup key={item.id} theme={theme} bot={item} compact={compact} active={active}
              isOpen={unfolded} aggregate={status} disabled={selectionDisabled} onToggle={toggle} onSelect={resume}
              canCreate={!disabled && !!createTopic && !atLimit && !(active && awaitingTopic)}
              onCreate={() => createTopic?.(item)} onProfile={() => choose(item.id)}
              onEdit={() => edit({ kind: "edit", id: item.id })}
              onPin={() => void change(() => store.update({ id: item.id, patch: { pinned: !item.pinned } }))}>
              <DraftRows theme={theme} bot={item} entries={draftsByBot.get(item.id) ?? []} draft={active ? draft : undefined}
                launcher={launcher} disabled={busy} opening={opening} profile={profile} empty={!chats.length && <Text style={muted}>暂无话题</Text>} />
              {chats.map(chat => <ChatRow key={chat.agentId} theme={theme} title={chat.title} live={chat.live}
                selected={active && chat.agentId === currentId} disabled={selectionDisabled} onPress={() => openChat(item, chat.agentId)} />)}
            </BotGroup>;
          })}
      </BotSidebar>}>
      {hostId && !profile && (bot || draft) ? <View style={{ flex: 1, minWidth: 0, minHeight: 0 }}>
        <View style={{ ...row, paddingHorizontal: 12, height: PANEL_HEADER_HEIGHT, borderBottomWidth: 1, borderColor: t.border, flexWrap: "nowrap" }}>
          {compact && back}
          {bot && <BotAvatar bot={bot} size={30} surface={t.surface0} />}
          <View style={{ flex: 1, minWidth: 0 }}>
            <Text accessibilityRole="header" numberOfLines={1} style={{ color: t.foreground, fontSize: t.font.body, fontWeight: "700" }}>
              {title !== "Bots" ? title + " / " : ""}{bot?.name ?? "Bot"}
            </Text>
            <Text numberOfLines={1} style={muted}>{draft ? "新话题" : draftId ? (opening ? "正在切换话题…" : "草稿或话题链接已失效") : current?.title ?? (awaitingTopic ? "正在同步话题…" : "暂无可用话题")}</Text>
          </View>
          {display.control}
          {bot && <Button theme={theme} size="sm" label="" icon="PanelRight" variant="ghost" accessibilityLabel="Bot 档案与配置" selected={panelOpen}
            onPress={() => { showOutline(false); setPanelBot(panelOpen ? "" : bot.id); }} />}
        </View>
        {draft ? <BotTopicDraft key={draft.id} draft={draft} store={store} launcher={launcher} theme={theme} composers={composers}
          leave={cancelled => {
            if (!cancelled) return choose();
            if (draft.returnChatId && selected?.chats.some(chat => chat.agentId === draft.returnChatId && !chat.live?.issue)) {
              return launcher.open(draft.returnChatId, hostId, draft.botId);
            }
            launcher.openScreen({ screenId: "bots", params: { hostId, botId: draft.botId } });
          }} enter={id => {
            launcher.expectSync(hostId, draft.botId, id);
            launcher.open(id, hostId, draft.botId);
          }} open={open} />
          : draftId ? <Notice theme={theme} message={opening ? "正在切换话题…" : "草稿或话题链接已失效"}>
            {!opening && <Button theme={theme} label="返回 Bots" onPress={() => choose()} />}
          </Notice>
          : awaitingTopic ? <View style={{ flex: 1, alignItems: "center", justifyContent: "center" }}>
            <Text accessibilityLiveRegion="polite" style={muted}>正在等待宿主同步会话…</Text>
          </View> : bot && current && !current.live?.unavailable ? <Conversation
            key={JSON.stringify([hostId, bot.id, current.agentId, current.live?.issue, bot.scope,
              binding?.workspaceId ?? bot.activeWorkspaceId])}
            theme={theme} hostId={hostId} agentId={current.agentId} composers={composers} bot={bot} store={store} launcher={launcher}
            enter={enter}
            readOnlyReason={current.live?.issue} endTopic={endTopic} newTopic={newTopic}
            display={display.mode} approval={current.live?.tone === "warning"} open={open} />
          : bot && <View style={{ flex: 1, alignItems: "center", justifyContent: "center", gap: 12, padding: 16 }}>
            <Text accessibilityLiveRegion="polite" style={muted}>{current?.live?.issue ??
              (currentId ? "话题已结束、已归档或链接已失效" : limit ? "请先关闭已结束的话题" : "新建话题开始聊天")}</Text>
            {current?.live?.unavailable === "archived" && endTopic}
            {limit && current?.live?.unavailable && <Text style={muted}>话题数量已达上限，请先在 Bot 档案中结束其他话题。</Text>}
            {newTopic}
          </View>}
      </View> : bot && selected ? <ScrollView key={bot.id} style={{ flex: 1, minWidth: 0 }}
        contentContainerStyle={{ padding: compact ? 16 : 24, gap: 16, maxWidth: 980, width: "100%", alignSelf: "center" }}
        keyboardShouldPersistTaps="handled">
        <View style={{ ...row, justifyContent: "space-between", flexWrap: "wrap" }}>
          {compact ? back
            : <Text numberOfLines={1} style={{ ...muted, flex: 1 }}>{title}　/　{bot.name}</Text>}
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
            <Text accessibilityRole="header" numberOfLines={2} style={{ ...heading, fontSize: narrow ? 22 : 29 }}>{compact && title !== "Bots" ? title + " / " : ""}{bot.name}</Text>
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
          {newTopic}
        </View>
        {limit && <Text style={muted}>已达到 {BOT_MAX_OPEN_THREADS} 个话题上限，请先在 Bot 档案中关闭一个话题。</Text>}
        <SearchField theme={theme} placeholder="搜索话题" accessibilityLabel="搜索话题" value={term} onChangeText={filter} />
        {!topics.length && <Text style={muted}>{term ? "没有匹配的话题" : "暂无话题，点击「新话题」开始。"}</Text>}
        {[true, false].map(pinned => {
          const group = topics.filter(topic => topic.pinned === pinned);
          return group.length > 0 && <View key={String(pinned)} style={{ gap: 4 }}>
            <Text style={muted}>{pinned ? "置顶" : "最近"}</Text>
            {group.map(topic => <View key={topic.id} style={{ ...row, gap: 4, borderBottomWidth: 1, borderColor: t.border }}>
              <Pressable accessibilityRole="button" accessibilityLabel={"打开话题 " + topic.title + (topic.live?.issue ? "，" + topic.live.issue : "")} disabled={selectionDisabled}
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
        <Text style={{ ...muted, paddingLeft: 8 }}>{query ? "试试其他名字或角色" : "选择一个 Bot 查看话题"}</Text>
      </View>}
    </BotsSurface>
    {hostId && editor?.kind === "adopt" && <AdoptModal theme={theme} store={store} hostId={hostId}
      initialAgentId={agentId} onClose={close} />}
    {hostId && (editor?.kind === "create" || (editing && editor?.kind === "edit")) &&
      <BotEditorModal key={editing?.id ?? "new"} theme={theme} hostId={hostId} bot={editing}
        initial={editing ?? newBotDraft()} onClose={close}
        onSave={async draft => {
          if (editing) {
            await store.update({ id: editing.id, patch: botDraftSchema.parse(draft) });
            search("");
            if (profile) choose(editing.id);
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
        <CompanionPicker theme={theme} hostId={hostId ?? undefined} role={editing.roleTitle} accent={editing.avatar.accent} busy={busy}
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
