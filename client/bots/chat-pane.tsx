import { HandoffModal } from "./handoff-modal";
import type { PluginTheme } from "@getpaseo/plugin";
import type { PluginHostProps } from "@getpaseo/plugin/client";
import { copyText, FlatList, Markdown, ScrollView, StreamedText, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import { Component, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Text, View, type FlatList as NativeFlatList } from "react-native";
import { botProviderModel, type BotRecord } from "../../shared/bots";
import { QUICK_CHOICES_BLOCK_KIND, QUICK_CHOICES_TIMELINE_VERSION } from "../../shared/quick-choices";
import { RICH_REPLY_BLOCK_KIND, RICH_REPLY_TIMELINE_VERSION } from "../../shared/rich-reply";
import { ConversationCard } from "../factory/conversation-card";
import { QuickChoicesBlockItem } from "../quick-choices/card";
import { RichReplyBlockItem } from "../rich-reply/card";
import { Badge, Button, Card, Notice, row } from "../ui/primitives";
import { alphaHex } from "../ui/tokens";
import { Composer } from "./composer";
import { BotAvatar, BotIdentity, useBotAgent } from "./inbox-pane";
import { ThreadPreview, type OpenAgent } from "./inspector-pane";
import { useBotThread, type Bots } from "./store";
import { contextUsage, displayRows, hasUnread, latestActivity, messageSegments, type BotHandle, type TimelineRow } from "./timeline";

class CardBoundary extends Component<{ children: ReactNode; fallback: ReactNode }, { failed: boolean }> {
  state = { failed: false };
  static getDerivedStateFromError() { return { failed: true }; }
  render() { return this.state.failed ? this.props.fallback : this.props.children; }
}

function CollapsedBlock({ theme, title, children }: { theme: PluginTheme; title: string; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  return <View style={{ gap: 5 }}>
    <Button theme={theme} size="sm" label={title} icon={open ? "ChevronDown" : "ChevronRight"} expanded={open}
      onPress={() => setOpen(!open)} />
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
      <Text selectable style={{ color: theme.colors.foregroundMuted }}>{summary || toolStatuses[item.status]}</Text>
    </CollapsedBlock>;
  }
  if (item.type === "error" || item.type === "notification") return <Notice theme={theme} message={item.message} tone={item.type === "error" ? "danger" : "muted"} />;
  if (item.type !== "assistant_message" && item.type !== "user_message") return null;
  const user = item.type === "user_message";
  return <View style={{ flexDirection: "row", gap: 8, alignItems: "flex-start", justifyContent: user ? "flex-end" : "flex-start" }}>
    {!user && <BotAvatar bot={bot} size={30} />}
    <View style={{ maxWidth: user ? "84%" : "88%", minWidth: 0, gap: 5 }}>
      <View style={{ padding: 11, gap: 5, borderRadius: 14,
        backgroundColor: user ? alphaHex(bot.avatar.accent, 0.14) : theme.colors.surface1 }}>
        {messageSegments(item, streaming).map((part, index) => {
          if (part.kind === "text") return streaming
            ? <StreamedText key={index} text={part.text} phase="streaming" style={{ color: theme.colors.foreground }} />
            : <Markdown key={index}>{part.text}</Markdown>;
          if (part.kind === "shell") return <CollapsedBlock key={index} theme={theme} title="终端代码">
            <Text selectable style={{ color: theme.colors.foreground }}>{part.text}</Text>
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
      <View style={{ ...row, justifyContent: user ? "flex-end" : "flex-start" }}>
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: 11 }}>{timestamp.toLocaleString("zh-CN")}</Text>
        {!!item.text && <Button theme={theme} variant="ghost" size="sm" label="" icon="Copy" accessibilityLabel="复制消息"
          onPress={() => void copyText(item.text).then(() => toast.show("已复制")).catch(() => toast.error("无法复制消息"))} />}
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
      setError(failure instanceof Error ? failure.message : "审批提交失败");
    }
  }
  const actions = request.actions?.length ? request.actions : null;
  const approve = !actions && request.kind !== "question";
  return <Card theme={theme} compact color={theme.colors.statusWarning}>
    <Text style={{ color: theme.colors.foreground, fontWeight: "700" }}>待审批 · {request.title || request.name}</Text>
    {!!request.description && <Text selectable style={{ color: theme.colors.foregroundMuted }}>{request.description}</Text>}
    {request.detail?.type === "shell" && <Text selectable style={{ color: theme.colors.foreground }}>{request.detail.command}</Text>}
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

export function ChatPane({ bot, hostId, handle, surface, visible, markRead, handoff, ensure, onEdit, onBack,
  onInspector, inspectorOpen, openAgent, openRun }: {
  bot: BotRecord; hostId: string; handle: BotHandle | null; surface: PluginHostProps; visible: boolean;
  markRead: Bots["markRead"]; handoff: Bots["handoff"]; ensure(): Promise<BotHandle>; onEdit(): void; onBack?: () => void;
  onInspector(): void; inspectorOpen: boolean; openAgent?: OpenAgent; openRun(runId: string): void;
}) {
  const { theme } = surface;
  const thread = useBotThread(handle);
  const snapshot = useBotAgent(handle?.id ?? null, hostId);
  const rows = useMemo(() => displayRows(thread.timeline.rows).filter(({ item }) =>
    item.type === "user_message" || item.type === "assistant_message" || item.type === "tool_call" ||
    item.type === "error" || item.type === "notification"), [thread.timeline.rows]);
  const lastAssistant = rows.findLast(({ item }) => item.type === "assistant_message");
  const activity = latestActivity(lastAssistant?.timestamp, snapshot?.lastActivityAt);
  const [atTail, setAtTail] = useState(true);
  const [showHandoff, setShowHandoff] = useState(false);
  const [showHistory, setShowHistory] = useState(false);
  const [readError, setReadError] = useState(false);
  const list = useRef<NativeFlatList<TimelineRow>>(null);
  const input = useRef<React.ComponentRef<typeof TextInput>>(null);
  const open = openAgent && handle ? () => openAgent(handle.id) : undefined;
  const usage = contextUsage(thread.agent?.lastUsage, bot.autonomy.autoHandoffOnContextRatio);
  const warn = usage?.nearLimit && bot.autonomy.autoHandoffMode === "prompt";
  const requestHandoff = bot.activeAgentId ? () => setShowHandoff(true) : undefined;
  const past = [...bot.threads].reverse().filter(({ agentId }) => agentId !== (handle?.id ?? bot.activeAgentId));
  const seen = useRef<string | null>(null);
  useLayoutEffect(() => {
    if (!visible || !atTail || thread.loading || thread.error || !activity || seen.current === activity || !hasUnread(bot.lastReadAt, activity)) return;
    const timer = setTimeout(() => {
      void markRead({ id: bot.id, readAt: new Date(activity).toISOString() })
        .then(() => { seen.current = activity; setReadError(false); })
        .catch(() => setReadError(true));
    }, 450);
    return () => clearTimeout(timer);
  }, [visible, atTail, thread.loading, thread.error, activity, bot.id, bot.lastReadAt, markRead]);

  return <View style={{ flex: 1, minWidth: 0, minHeight: 0 }}>
    <View style={{ padding: 12, gap: 8, borderBottomWidth: 1, borderColor: theme.colors.border }}>
      <View style={row}>
        {onBack && <Button theme={theme} label="" icon="ChevronLeft" accessibilityLabel="返回收件箱" onPress={onBack} />}
        <BotIdentity bot={bot} theme={theme} />
        <Button theme={theme} label="" size="sm" icon="Pencil" accessibilityLabel="编辑 Bot" onPress={onEdit} />
        {open && <Button theme={theme} label="" size="sm" icon="ExternalLink" accessibilityLabel="打开原生会话" onPress={open} />}
        <Button theme={theme} label="" size="sm" icon="PanelRight" accessibilityLabel="切换 Bot 档案"
          expanded={inspectorOpen} onPress={onInspector} />
      </View>
      <View style={row}>
        <Badge theme={theme} label={botProviderModel({
          provider: thread.agent?.provider ?? bot.runtime.provider,
          model: thread.agent?.model ?? bot.runtime.model,
        })} />
        {usage && <View style={{ ...row, flex: 1, flexWrap: "nowrap" }} accessibilityRole="progressbar"
          accessibilityLabel="上下文占用" accessibilityValue={{ text: `${usage.percent}%` }}>
          <View style={{ flex: 1, height: 5, borderRadius: 4, backgroundColor: theme.colors.surface2 }}>
            <View style={{ width: `${Math.min(100, usage.percent)}%`, height: 5, borderRadius: 4,
              backgroundColor: warn ? theme.colors.statusWarning : bot.avatar.accent }} />
          </View>
          <Text style={{ color: theme.colors.foregroundMuted }}>{usage.percent}%</Text>
        </View>}
      </View>
      {warn && <View style={row}>
        <Notice theme={theme} tone="warning" message="上下文接近上限。" />
        {requestHandoff && <Button theme={theme} size="sm" label="续命换线程" onPress={requestHandoff} />}
      </View>}
      {thread.error && <Notice theme={theme} tone="danger" message={thread.error} />}
      {readError && <Notice theme={theme} tone="danger" message="已读状态保存失败，可刷新时间线后重试。" />}
    </View>
    <FlatList ref={list} style={{ flex: 1 }} contentContainerStyle={{ padding: 14, gap: 12 }}
      data={rows} keyExtractor={(entry) => `${thread.timeline.epoch}:${entry.seqStart}`}
      keyboardShouldPersistTaps="handled" scrollEventThrottle={32}
      maintainVisibleContentPosition={{ minIndexForVisible: 1 }}
      onScroll={({ nativeEvent }) => {
        const { contentOffset, contentSize, layoutMeasurement } = nativeEvent;
        setAtTail(contentSize.height - contentOffset.y - layoutMeasurement.height < 72);
      }}
      onContentSizeChange={() => { if (atTail && !thread.loading && rows.length) list.current?.scrollToEnd({ animated: false }); }}
      ListHeaderComponent={<View style={{ gap: 8 }}>
        {!!past.length && <Button theme={theme} label={showHistory ? "收起更早线程记录" : "查看更早线程记录"} size="sm"
          expanded={showHistory} onPress={() => { setAtTail(false); setShowHistory(!showHistory); }} />}
        {showHistory && past.map((entry) => <ThreadPreview key={entry.agentId} thread={entry} hostId={hostId} theme={theme} openAgent={openAgent} />)}
        {thread.timeline.hasOlder && <Button theme={theme} label="加载更早消息" size="sm" disabled={thread.loading}
          onPress={() => { setAtTail(false); void thread.older(); }} />}
      </View>}
      ListEmptyComponent={thread.loading ? <Notice theme={theme} message="正在读取消息…" />
        : !thread.error ? <Card theme={theme} color={bot.avatar.accent}>
          <BotIdentity bot={bot} theme={theme} />
          <Text style={{ color: theme.colors.foreground }}>{bot.persona.greeting || `你好，我是 ${bot.name}。`}</Text>
          <Button theme={theme} label="开始对话" variant="primary" onPress={() => input.current?.focus()} />
        </Card> : null}
      renderItem={({ item }) => <Message entry={item} bot={bot} surface={surface} open={open} openRun={openRun}
        agentId={handle?.id ?? ""} workspaceId={thread.agent?.workspaceId ?? bot.activeWorkspaceId}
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
    <Composer theme={theme} handle={handle} thread={thread} ensure={ensure} open={open} edit={onEdit} handoff={requestHandoff} startRef={input} />
    {showHandoff && <HandoffModal key={bot.activeAgentId} bot={bot} theme={theme} handoff={handoff}
      currentRuntime={{
        ...bot.runtime, provider: thread.agent?.provider ?? bot.runtime.provider, model: thread.agent?.model ?? bot.runtime.model,
        thinkingOptionId: thread.agent ? thread.agent.thinkingOptionId ?? undefined : bot.runtime.thinkingOptionId,
        modeId: thread.agent ? thread.agent.currentModeId ?? undefined : bot.runtime.modeId,
      }}
      threadBusy={thread.loading || thread.agent?.status === "running" || thread.agent?.status === "initializing" ||
        Boolean(thread.agent?.activeTurn || thread.agent?.pendingPermissions?.length)}
      onClose={() => setShowHandoff(false)} />}
  </View>;
}
