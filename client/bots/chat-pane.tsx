import { HandoffModal } from "./handoff-modal";
import type { PluginTheme } from "@getpaseo/plugin";
import { useSettings, type PluginHostProps } from "@getpaseo/plugin/client";
import { copyText, FlatList, Icon, Markdown, ScrollView, StreamedText, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import { Component, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ActivityIndicator, Platform, Pressable, Text, View, type FlatList as NativeFlatList } from "react-native";
import { BOT_MAX_OPEN_THREADS, botProviderModel, botsDeviceSettings, getOpenBotThreads, isActiveBotAgent, type BotRecord, type BotThreadRef } from "../../shared/bots";
import { QUICK_CHOICES_BLOCK_KIND, QUICK_CHOICES_TIMELINE_VERSION } from "../../shared/quick-choices";
import { RICH_REPLY_BLOCK_KIND, RICH_REPLY_TIMELINE_VERSION } from "../../shared/rich-reply";
import { ConversationCard } from "../factory/conversation-card";
import { QuickChoicesBlockItem } from "../quick-choices/card";
import { RichReplyBlockItem } from "../rich-reply/card";
import { Badge, Button, Card, Notice, StatusDot, row } from "../ui/primitives";
import { alphaHex, font, radius, space } from "../ui/tokens";
import { Composer } from "./composer";
import { BotAvatar, BotIdentity, useBotAgent } from "./inbox-pane";
import { ThreadPreview, type OpenAgent } from "./inspector-pane";
import { formatBotRpcError, threadDisplayTitle, transitionBotRuntime } from "./model";
import { useBotThread, type Bots } from "./store";
import { contextUsage, filterChatRows, hasUnread, latestActivity, messageSegments, type BotHandle, type TimelineRow } from "./timeline";

class CardBoundary extends Component<{ children: ReactNode; fallback: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  render() { return this.state.failed ? this.props.fallback : this.props.children; }
}

const MONO_FONT = Platform.OS === "ios" ? "Menlo" : "monospace";

function formatCompactTime(date: Date): string {
  if (Number.isNaN(date.getTime())) return "";
  const now = new Date();
  const hh = String(date.getHours()).padStart(2, "0");
  const mm = String(date.getMinutes()).padStart(2, "0");
  const sameDay = date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate();
  if (sameDay) return `${hh}:${mm}`;
  const md = `${date.getMonth() + 1}/${date.getDate()} ${hh}:${mm}`;
  return date.getFullYear() === now.getFullYear() ? md : `${date.getFullYear()}/${md}`;
}

function CodeBlock({ theme, text, muted }: { theme: PluginTheme; text: string; muted?: boolean }) {
  return <View style={{
    backgroundColor: theme.colors.surface0, borderWidth: 1, borderColor: theme.colors.border,
    borderRadius: radius.small, padding: space.sm, minWidth: 0,
  }}>
    <Text selectable style={{
      color: muted ? theme.colors.foregroundMuted : theme.colors.foreground,
      fontFamily: MONO_FONT, fontSize: font.small, lineHeight: 18,
    }}>{text}</Text>
  </View>;
}

function CollapsedBlock({ theme, title, children }: { theme: PluginTheme; title: string; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  return <View style={{ gap: 5, minWidth: 0 }}>
    <View style={{ alignItems: "flex-start" }}>
      <Button theme={theme} size="sm" label={title} icon={open ? "ChevronDown" : "ChevronRight"} expanded={open}
        onPress={() => setOpen(!open)} />
    </View>
    {open && children}
  </View>;
}

function Message({ entry, bot, surface, streaming, open, openRun, agentId, workspaceId }: {
  entry: TimelineRow; bot: BotRecord; surface: PluginHostProps; streaming: boolean;
  agentId: string; workspaceId: string | null; open?: () => void; openRun(runId: string): void;
}) {
  const { item } = entry;
  const { theme } = surface;
  const toast = useToast();
  const timestamp = new Date(entry.timestamp);
  if (item.type === "tool_call") {
    const detail = item.detail;
    const summary = detail.type === "shell" ? [detail.command, detail.output].filter(Boolean).join("\n\n")
      : "text" in detail ? detail.text : "filePath" in detail ? detail.filePath : null;
    return <CollapsedBlock theme={theme} title={`${detail.type === "shell" ? "终端" : "工具"} · ${item.name}`}>
      <CodeBlock theme={theme} text={summary || toolStatuses[item.status]} muted={!summary} />
    </CollapsedBlock>;
  }
  if (item.type === "error" || item.type === "notification") return <Notice theme={theme} message={item.message} tone={item.type === "error" ? "danger" : "muted"} />;
  if (item.type !== "assistant_message" && item.type !== "user_message") return null;
  const user = item.type === "user_message";
  return <View style={{ flexDirection: "row", gap: 8, minWidth: 0, alignItems: "flex-start", justifyContent: user ? "flex-end" : "flex-start" }}>
    {!user && <BotAvatar bot={bot} size={30} />}
    <View style={{ maxWidth: user ? "84%" : "88%", minWidth: 0, gap: 5 }}>
      <View style={{ padding: 11, gap: 5, borderRadius: 14,
        backgroundColor: user ? alphaHex(bot.avatar.accent, 0.14) : theme.colors.surface1 }}>
        {messageSegments(item, streaming).map((part, index) => {
          if (part.kind === "text") return streaming
            ? <StreamedText key={index} text={part.text} phase="streaming" style={{ color: theme.colors.foreground }} />
            : <Markdown key={index}>{part.text}</Markdown>;
          if (part.kind === "shell") return <CollapsedBlock key={index} theme={theme} title="终端代码">
            <CodeBlock theme={theme} text={part.text} />
          </CollapsedBlock>;
          if (part.kind === "factory") {
            const fallback = <Button theme={theme} size="sm" label="打开工厂任务" onPress={() => openRun(part.runId)} />;
            return agentId && workspaceId
              ? <CardBoundary key={index} fallback={fallback}>
                <ConversationCard agentId={agentId} workspaceId={workspaceId} runId={part.runId} theme={theme} />
              </CardBoundary>
              : <View key={index}>{fallback}</View>;
          }
          if (part.kind !== "choices" && part.kind !== "reply") return null;
          const data = { code: part.code, complete: part.complete, fenceIndex: part.fenceIndex,
            messageId: item.messageId ?? String(entry.seqStart) };
          return <CardBoundary key={`${part.kind}-${part.fenceIndex}`} fallback={
            <Card theme={theme} compact>
              <Notice theme={theme} message={part.kind === "choices" ? "可在原生会话查看选项。" : "可在原生会话查看结构化回复。"} />
              {open && <Button theme={theme} size="sm" label="打开原生会话" onPress={open} />}
            </Card>
          }>
            {part.kind === "choices" ? <QuickChoicesBlockItem {...surface} agentId={agentId} timestamp={timestamp}
              item={{ type: "plugin", kind: QUICK_CHOICES_BLOCK_KIND, version: QUICK_CHOICES_TIMELINE_VERSION, data }} />
              : <RichReplyBlockItem {...surface} agentId={agentId} timestamp={timestamp}
                item={{ type: "plugin", kind: RICH_REPLY_BLOCK_KIND, version: RICH_REPLY_TIMELINE_VERSION, data }} />}
          </CardBoundary>;
        })}
      </View>
      <View style={{ ...row, flexWrap: "nowrap", minWidth: 0, gap: 6, justifyContent: user ? "flex-end" : "flex-start", paddingHorizontal: 2 }}>
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11, fontVariant: ["tabular-nums"] }}>
          {formatCompactTime(timestamp)}
        </Text>
        {!!item.text && <Pressable accessibilityRole="button" accessibilityLabel="复制消息" hitSlop={6}
          onPress={() => void copyText(item.text).then(() => toast.show("已复制")).catch(() => toast.error("无法复制消息"))}
          style={({ pressed }) => ({
            flexDirection: "row", alignItems: "center", gap: 3,
            paddingHorizontal: 5, paddingVertical: 2, borderRadius: radius.small,
            backgroundColor: pressed ? theme.colors.surface2 : "transparent",
            opacity: pressed ? 0.65 : 0.75,
          })}>
          <Icon name="Copy" size={12} color={theme.colors.foregroundMuted} />
        </Pressable>}
      </View>
    </View>
  </View>;
}

const toolStatuses = { running: "执行中", completed: "已完成", failed: "执行失败", canceled: "已取消" };

type Permission = NonNullable<BotHandle["pendingPermissions"]>[number];
function PermissionCard({ request, handle, theme, open }: {
  request: Permission; handle: BotHandle; theme: PluginTheme; open?: () => void;
}) {
  const submitted = useRef(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  async function respond(behavior: "allow" | "deny", selectedActionId?: string) {
    if (submitted.current) return;
    submitted.current = true;
    setBusy(true);
    setError(null);
    try {
      await handle.respondToPermission({ requestId: request.id, response: { behavior, selectedActionId } });
    } catch (failure) {
      submitted.current = false;
      setBusy(false);
      setError(formatBotRpcError(failure, "审批提交失败"));
    }
  }
  const actions = request.actions?.length ? request.actions : null;
  const approve = !actions && request.kind !== "question";
  return <Card theme={theme} compact color={theme.colors.statusWarning}>
    <Text style={{ color: theme.colors.foreground, fontWeight: "700" }}>待审批 · {request.title || request.name}</Text>
    {!!request.description && <Text selectable style={{ color: theme.colors.foregroundMuted }}>{request.description}</Text>}
    {request.detail?.type === "shell" && <CodeBlock theme={theme} text={request.detail.command} />}
    {error && <Notice theme={theme} message={error} tone="danger" />}
    <View style={row}>
      {request.kind !== "question" && actions?.map((action) => <Button key={action.id} theme={theme} label={action.label}
        disabled={busy} size="sm" variant={action.behavior === "deny" ? "danger" : "primary"}
        onPress={() => void respond(action.behavior, action.id)} />)}
      {approve && <Button theme={theme} label="允许" size="sm" variant="primary" disabled={busy} onPress={() => void respond("allow")} />}
      {(!actions || request.kind === "question") && <Button theme={theme} label="拒绝" size="sm" variant="danger"
        disabled={busy} onPress={() => void respond("deny")} />}
      {request.kind === "question" && open && <Button theme={theme} label="在原生会话回答" size="sm" onPress={open} />}
    </View>
  </Card>;
}

function TopicPill({ thread, index, botName, botAccent, hostId, theme, selected, onSelect }: {
  thread: BotThreadRef; index: number; botName: string; botAccent: string;
  hostId: string; theme: PluginTheme; selected: boolean; onSelect(): void;
}) {
  const agent = useBotAgent(thread.agentId, hostId);
  const title = threadDisplayTitle(thread, index, agent?.title, botName);
  const unread = !selected && hasUnread(thread.lastReadAt ?? thread.createdAt, agent?.lastActivityAt ?? null);
  const tone = agent?.attentionReason === "permission"
    ? "warning"
    : agent?.status === "error"
      ? "danger"
      : agent?.status === "running" || agent?.status === "initializing"
        ? "info"
        : "muted";
  const { colors } = theme;
  return <Pressable
    accessibilityRole="tab"
    accessibilityState={{ selected }}
    accessibilityLabel={`${title}${unread ? "，有未读消息" : ""}`}
    onPress={onSelect}
    style={({ pressed }) => ({
      flexDirection: "row", alignItems: "center", gap: 6,
      paddingHorizontal: 10, paddingVertical: 6, minHeight: 34, maxWidth: 200,
      borderRadius: 999,
      borderWidth: 1,
      borderColor: selected ? alphaHex(botAccent, 0.7) : colors.border,
      backgroundColor: selected ? alphaHex(botAccent, 0.14) : pressed ? colors.surface2 : colors.surface1,
      flexShrink: 0,
    })}>
    <StatusDot theme={theme} tone={tone} size={7} />
    <Text numberOfLines={1} style={{
      color: selected || unread ? colors.foreground : colors.foregroundMuted,
      fontSize: font.small,
      fontWeight: selected || unread ? "700" : "500",
      flexShrink: 1,
    }}>{title}</Text>
    {unread && <View style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: colors.accent, flexShrink: 0 }} />}
  </Pressable>;
}

export function ChatPane({ bot, hostId, handle, agentId, surface, visible, markRead, handoff, ensure, onEdit, onBack,
  onInspector, inspectorOpen, openAgent, openRun, onCreateThread, onSelectThread, creatingThread = false }: {
  bot: BotRecord; hostId: string; handle: BotHandle | null; agentId?: string | null; surface: PluginHostProps; visible: boolean;
  markRead: Bots["markRead"]; handoff: Bots["handoff"]; ensure(): Promise<BotHandle>; onEdit(): void; onBack?: () => void;
  onInspector(): void; inspectorOpen: boolean; openAgent?: OpenAgent; openRun(runId: string): void;
  onCreateThread?: () => void; onSelectThread?: (agentId: string) => void;
  creatingThread?: boolean;
}) {
  const { theme } = surface;
  const toast = useToast();
  const deviceSettings = useSettings(botsDeviceSettings);
  const hideToolCalls = deviceSettings.status === "ready" ? deviceSettings.values.hideToolCalls : false;
  const compactHeader = Boolean(onBack);
  const viewedAgentId = agentId !== undefined ? agentId : bot.activeAgentId;
  const draftKey = viewedAgentId ?? "empty";
  const draftsRef = useRef<Map<string, { text: string; version: number }>>(new Map());
  const draftSeqRef = useRef(0);
  const [composerEpoch, setComposerEpoch] = useState(0);
  const activeDraftKeyRef = useRef(draftKey);
  const activeComposerEpochRef = useRef(composerEpoch);
  const openThreads = useMemo(() => getOpenBotThreads(bot), [bot]);
  const currentThread = viewedAgentId ? bot.threads.find((entry) => entry.agentId === viewedAgentId) : undefined;
  const threadLastReadAt = currentThread ? (currentThread.lastReadAt ?? currentThread.createdAt) : bot.lastReadAt;
  const thread = useBotThread(handle);
  const snapshot = useBotAgent(handle?.id ?? null, hostId);
  const { rows, hiddenToolCount } = useMemo(
    () => filterChatRows(thread.timeline.rows, hideToolCalls),
    [thread.timeline.rows, hideToolCalls],
  );
  function toggleHideToolCalls() {
    if (deviceSettings.status !== "ready" || deviceSettings.saving) return;
    const next = !deviceSettings.values.hideToolCalls;
    void deviceSettings.save({ ...deviceSettings.values, hideToolCalls: next }, deviceSettings.revision)
      .then((saved) => {
        if (!saved) {
          toast.show("显示设置已在其他位置更新，正在重新加载。", { variant: "warning" });
          void deviceSettings.reload();
        }
      })
      .catch((failure) => {
        toast.error(formatBotRpcError(failure, "更新工具调用显示设置失败"));
      });
  }
  const lastAssistant = rows.findLast(({ item }) => item.type === "assistant_message");
  const activity = latestActivity(lastAssistant?.timestamp, snapshot?.lastActivityAt);
  const [prevAgentId, setPrevAgentId] = useState(viewedAgentId);
  const [atTail, setAtTail] = useState(true);
  const [handoffAgentId, setHandoffAgentId] = useState<string | null>(null);
  const [showHistory, setShowHistory] = useState(false);
  const [readError, setReadError] = useState(false);
  if (prevAgentId !== viewedAgentId) {
    setPrevAgentId(viewedAgentId);
    setComposerEpoch((current) => current + 1);
    setAtTail(true);
    setHandoffAgentId(null);
    setShowHistory(false);
    setReadError(false);
  }
  useLayoutEffect(() => {
    activeDraftKeyRef.current = draftKey;
    activeComposerEpochRef.current = composerEpoch;
  }, [draftKey, composerEpoch]);
  const handoffTargetValid = Boolean(handoffAgentId && isActiveBotAgent(bot, handoffAgentId));
  if (handoffAgentId && !handoffTargetValid) {
    setHandoffAgentId(null);
  }
  const list = useRef<NativeFlatList<TimelineRow>>(null);
  const input = useRef<React.ComponentRef<typeof TextInput>>(null);
  const open = openAgent && handle ? () => openAgent(handle.id) : undefined;
  const usage = contextUsage(thread.agent?.lastUsage, bot.autonomy.autoHandoffOnContextRatio);
  const warn = usage?.nearLimit && bot.autonomy.autoHandoffMode === "prompt";
  const requestHandoff = viewedAgentId && isActiveBotAgent(bot, viewedAgentId)
    ? () => setHandoffAgentId(viewedAgentId)
    : undefined;
  const past = [...bot.threads].reverse().filter((entry) => Boolean(entry.endedAt) && entry.agentId !== viewedAgentId);
  const seen = useRef<string | null>(null);
  useLayoutEffect(() => {
    const seenKey = activity ? `${viewedAgentId ?? ""}:${activity}` : null;
    if (!visible || !atTail || thread.loading || thread.error || !activity || seen.current === seenKey || !hasUnread(threadLastReadAt, activity)) return;
    const timer = setTimeout(() => {
      void markRead({ id: bot.id, agentId: viewedAgentId ?? undefined, readAt: new Date(activity).toISOString() })
        .then(() => { seen.current = seenKey; setReadError(false); })
        .catch(() => setReadError(true));
    }, 450);
    return () => clearTimeout(timer);
  }, [visible, atTail, thread.loading, thread.error, activity, bot.id, viewedAgentId, threadLastReadAt, markRead]);

  return <View style={{ flex: 1, minWidth: 0, minHeight: 0 }}>
    <View style={{ padding: compactHeader ? 10 : 12, gap: compactHeader ? 6 : 8, borderBottomWidth: 1, borderColor: theme.colors.border, flexShrink: 0 }}>
      <View style={{ ...row, flexWrap: "nowrap", minWidth: 0, gap: compactHeader ? 6 : 8 }}>
        {onBack && <Button theme={theme} size="sm" variant="ghost" label="" icon="ChevronLeft"
          accessibilityLabel="返回收件箱" onPress={onBack} />}
        <BotIdentity bot={bot} theme={theme} roleLines={1} />
        <View style={{ ...row, flexWrap: "nowrap", gap: compactHeader ? 2 : 4, flexShrink: 0 }}>
          <Button theme={theme} label="" size="sm" variant="ghost" icon={hideToolCalls ? "EyeOff" : "Terminal"}
            accessibilityLabel={hideToolCalls ? "显示工具调用信息" : "隐藏工具调用信息"}
            selected={hideToolCalls}
            disabled={deviceSettings.status !== "ready" || deviceSettings.saving}
            onPress={toggleHideToolCalls} />
          <Button theme={theme} label="" size="sm" variant="ghost" icon="Pencil" accessibilityLabel="编辑 Bot" onPress={onEdit} />
          {open && <Button theme={theme} label="" size="sm" variant="ghost" icon="ExternalLink" accessibilityLabel="打开原生会话" onPress={open} />}
          <Button theme={theme} label="" size="sm" variant="ghost" icon="PanelRight"
            accessibilityLabel={inspectorOpen ? "收起会话详情" : "展开会话详情"}
            selected={inspectorOpen} expanded={inspectorOpen} onPress={onInspector} />
        </View>
      </View>
      <View style={{ ...row, minWidth: 0 }}>
        <Badge theme={theme} label={botProviderModel({
          provider: thread.agent?.provider ?? bot.runtime.provider,
          model: thread.agent?.model ?? bot.runtime.model,
        })} />
        {usage && <View style={{ ...row, flex: 1, minWidth: 0, flexWrap: "nowrap" }} accessibilityRole="progressbar"
          accessibilityLabel="上下文占用" accessibilityValue={{ text: `${usage.percent}%` }}>
          <View style={{ flex: 1, minWidth: 40, height: 5, borderRadius: 4, backgroundColor: theme.colors.surface2 }}>
            <View style={{ width: `${Math.min(100, usage.percent)}%`, height: 5, borderRadius: 4,
              backgroundColor: warn ? theme.colors.statusWarning : bot.avatar.accent }} />
          </View>
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: font.small, fontVariant: ["tabular-nums"], flexShrink: 0 }}>
            {usage.percent}%
          </Text>
        </View>}
      </View>
      {warn && <Notice theme={theme} tone="warning" message="上下文接近上限，建议换线程继续对话。">
        {requestHandoff && <Button theme={theme} size="sm" label="续命换线程" onPress={requestHandoff} />}
      </Notice>}
      {thread.error && <Notice theme={theme} tone="danger" message={formatBotRpcError(thread.error, "无法读取会话消息")} />}
      {readError && <Notice theme={theme} tone="danger" message="已读状态保存失败，可刷新时间线后重试。" />}
    </View>
    {(openThreads.length > 0 || onCreateThread) && <View style={{
      flexDirection: "row", alignItems: "center",
      flexShrink: 0, minHeight: 46,
      borderBottomWidth: 1, borderColor: theme.colors.border,
      backgroundColor: theme.colors.surface0,
    }}>
      <ScrollView horizontal showsHorizontalScrollIndicator={false} style={{ flex: 1, flexGrow: 1 }}
        contentContainerStyle={{ flexDirection: "row", alignItems: "center", gap: 6, paddingHorizontal: 12, paddingVertical: 6 }}>
        {openThreads.map((entry, index) => (
          <TopicPill key={entry.agentId} thread={entry} index={index} botName={bot.name}
            botAccent={bot.avatar.accent} hostId={hostId} theme={theme}
            selected={entry.agentId === viewedAgentId}
            onSelect={() => onSelectThread?.(entry.agentId)} />
        ))}
        {onCreateThread && (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="新建话题"
            accessibilityState={{
              busy: creatingThread,
              disabled: creatingThread || openThreads.length >= BOT_MAX_OPEN_THREADS,
            }}
            disabled={creatingThread || openThreads.length >= BOT_MAX_OPEN_THREADS}
            onPress={onCreateThread}
            style={({ pressed }) => ({
              flexDirection: "row", alignItems: "center", gap: 4,
              paddingHorizontal: 10, paddingVertical: 6, minHeight: 34,
              borderRadius: 999,
              borderWidth: 1, borderStyle: "dashed", borderColor: theme.colors.border,
              backgroundColor: pressed ? theme.colors.surface2 : "transparent",
              opacity: creatingThread || openThreads.length >= BOT_MAX_OPEN_THREADS ? 0.45 : 1,
              flexShrink: 0,
            })}>
            {creatingThread
              ? <ActivityIndicator size="small" color={theme.colors.accent} />
              : <Icon name="Plus" size={13} color={theme.colors.foregroundMuted} />}
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: font.small, fontWeight: "600" }}>
              新话题
            </Text>
          </Pressable>
        )}
      </ScrollView>
      {openThreads.length > 0 && (
        <View style={{ paddingRight: 12, paddingLeft: 4, flexShrink: 0 }}>
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11, fontVariant: ["tabular-nums"] }}>
            {openThreads.length}/{BOT_MAX_OPEN_THREADS}
          </Text>
        </View>
      )}
    </View>}
    <FlatList key={viewedAgentId ?? "empty"} ref={list} style={{ flex: 1 }} contentContainerStyle={{ padding: 14, gap: 12 }}
      data={rows} keyExtractor={(entry) => `${thread.timeline.epoch}:${entry.seqStart}`}
      keyboardShouldPersistTaps="handled" scrollEventThrottle={32}
      maintainVisibleContentPosition={{ minIndexForVisible: 1 }}
      onScroll={({ nativeEvent }) => {
        const { contentOffset, contentSize, layoutMeasurement } = nativeEvent;
        setAtTail(contentSize.height - contentOffset.y - layoutMeasurement.height < 72);
      }}
      onContentSizeChange={() => { if (atTail && !thread.loading && rows.length) list.current?.scrollToEnd({ animated: false }); }}
      ListHeaderComponent={<View style={{ gap: 8 }}>
        {!!past.length && <View style={{ alignItems: "flex-start" }}>
          <Button theme={theme} label={showHistory ? "收起更早线程记录" : "查看更早线程记录"} size="sm"
            expanded={showHistory} onPress={() => { setAtTail(false); setShowHistory(!showHistory); }} />
        </View>}
        {showHistory && past.map((entry) => <ThreadPreview key={entry.agentId} thread={entry} hostId={hostId} theme={theme} openAgent={openAgent} />)}
        {thread.timeline.hasOlder && <View style={{ alignItems: "flex-start" }}>
          <Button theme={theme} label="加载更早消息" size="sm" disabled={thread.loading}
            onPress={() => { setAtTail(false); void thread.older(); }} />
        </View>}
      </View>}
      ListEmptyComponent={thread.loading ? <Notice theme={theme} message="正在读取消息…" />
        : hiddenToolCount > 0 ? <Notice theme={theme} message={`已隐藏 ${hiddenToolCount} 条工具调用信息，可点击右上角按钮恢复显示。`}>
          <Button theme={theme} size="sm" label="显示工具调用"
            disabled={deviceSettings.status !== "ready" || deviceSettings.saving}
            onPress={toggleHideToolCalls} />
        </Notice>
        : !thread.error ? <View style={{ width: "100%", maxWidth: 420, alignSelf: "center", marginTop: 24 }}>
          <Card theme={theme} color={bot.avatar.accent}>
            <BotIdentity bot={bot} theme={theme} />
            <Text style={{ color: theme.colors.foreground, lineHeight: 21 }}>{bot.persona.greeting || `你好，我是 ${bot.name}。`}</Text>
            <View style={{ alignItems: "flex-start" }}>
              <Button theme={theme} label="开始对话" variant="primary" onPress={() => input.current?.focus()} />
            </View>
          </Card>
        </View> : null}
      renderItem={({ item }) => <Message entry={item} bot={bot} surface={surface} open={open} openRun={openRun}
        agentId={handle?.id ?? ""} workspaceId={thread.agent?.workspaceId ?? currentThread?.workspaceId ?? bot.activeWorkspaceId}
        streaming={item.seqEnd === thread.timeline.liveAssistantSeq &&
          (thread.agent?.status === "running" || Boolean(thread.agent?.activeTurn))} />} />
    {!atTail && <View style={{ alignItems: "flex-end", paddingHorizontal: 12, paddingBottom: 5 }}>
      <Button theme={theme} size="sm" label="回到最新消息" icon="ChevronDown"
        onPress={() => { setAtTail(true); list.current?.scrollToEnd({ animated: false }); }} />
    </View>}
    {handle && !!thread.agent?.pendingPermissions?.length && <ScrollView style={{ flexGrow: 0, maxHeight: 220 }}
      contentContainerStyle={{ padding: 10, gap: 8 }}>
      {thread.agent.pendingPermissions.map((request) => <PermissionCard key={request.id} request={request} handle={handle} theme={theme} open={open} />)}
    </ScrollView>}
    <Composer key={`${draftKey}:${composerEpoch}`} theme={theme} handle={handle} thread={thread} ensure={ensure} handoff={requestHandoff}
      startRef={input}
      initialDraft={draftsRef.current.get(draftKey)?.text ?? ""}
      initialDraftVersion={draftsRef.current.get(draftKey)?.version ?? 0}
      onDraftChange={(value, expected) => {
        const current = draftsRef.current.get(draftKey);
        if (expected) {
          if (current && current.text === expected.text && current.version === expected.version) {
            draftsRef.current.delete(draftKey);
            if (draftKey === activeDraftKeyRef.current && composerEpoch !== activeComposerEpochRef.current) {
              setComposerEpoch((epoch) => epoch + 1);
            }
          }
          return current?.version ?? 0;
        }
        const version = ++draftSeqRef.current;
        if (value) draftsRef.current.set(draftKey, { text: value, version });
        else draftsRef.current.delete(draftKey);
        return version;
      }} />
    {handoffAgentId && handoffTargetValid && <HandoffModal key={handoffAgentId} bot={bot} agentId={handoffAgentId} hostId={hostId} theme={theme} handoff={handoff}
      currentRuntime={thread.agent ? {
        ...transitionBotRuntime(bot.runtime, {
          provider: thread.agent.provider ?? undefined,
          model: thread.agent.model ?? undefined,
          thinkingOptionId: thread.agent.thinkingOptionId ?? undefined,
        }),
        thinkingOptionId: thread.agent.thinkingOptionId ?? undefined,
        modeId: thread.agent.currentModeId ?? undefined,
      } : bot.runtime}
      threadLoading={thread.loading}
      threadError={!thread.loading && !thread.agent
        ? (thread.error ? formatBotRpcError(thread.error, "无法读取会话状态") : "当前活跃会话不可用，请刷新后重试。")
        : null}
      onRetryThread={handle ? () => { void thread.refresh(); } : undefined}
      threadBusy={thread.agent?.status === "running" || thread.agent?.status === "initializing" ||
        Boolean(thread.agent?.activeTurn || thread.agent?.pendingPermissions?.length)}
      onClose={() => setHandoffAgentId(null)} />}
  </View>;
}
