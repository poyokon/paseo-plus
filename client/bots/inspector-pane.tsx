import type { PluginTheme } from "@getpaseo/plugin";
import { useProject, useProjects, useWorkspace, type ProjectRef } from "@getpaseo/plugin/client";
import { Modal, ScrollView, TextInput } from "@getpaseo/plugin/client/ui";
import { useRef, useState } from "react";
import { Text, View } from "react-native";
import { BOT_MAX_OPEN_THREADS, getOpenBotThreads, type BotRecord, type BotThreadRef } from "../../shared/bots";
import { FACTORY_STATUS_LABELS, FACTORY_SLOT_LABELS, type FactoryRun } from "../../shared/factory";
import { Badge, Button, Card, ConfirmBar, Notice, SegmentedControl, StatusDot, row } from "../ui/primitives";
import { fieldStyle, font } from "../ui/tokens";
import { BotMemoryTab, BotSchedulesTab } from "./management-tabs";
import { BotIdentity, useBotAgent } from "./inbox-pane";
import { BOT_ACTION_LABELS, BOT_AUTONOMY_LABELS, botStatus, formatBotRpcError, threadDisplayTitle } from "./model";
import { useBotHandle, type Bots } from "./store";

export type OpenAgent = (agentId: string) => void;

const tabs = [["profile", "Bot 档案"], ["tasks", "任务"], ["memory", "记忆"], ["schedules", "巡检"], ["threads", "线程"]] as const;
const scopes = { all_projects: "所有项目", selected_projects: "指定项目", home_only: "仅专属工作区" };

function ProjectChip({ reference, theme }: { reference: ProjectRef; theme: PluginTheme }) {
  const project = useProject(reference);
  return <Badge theme={theme} label={project?.displayName ?? reference.id} />;
}

function SelectedProjects({ hostId, projectIds, theme }: { hostId: string; projectIds: readonly string[]; theme: PluginTheme }) {
  const projects = useProjects({ hosts: [hostId] });
  if (!projectIds.length) return <Text style={{ color: theme.colors.foregroundMuted }}>未选择指定项目</Text>;
  const byId = new Map(projects.map((ref) => [ref.id, ref]));
  return <View style={{ ...row, gap: 4 }}>
    {projectIds.map((id) => {
      const ref = byId.get(id);
      return ref ? <ProjectChip key={ref.key} reference={ref} theme={theme} />
        : <Badge key={id} theme={theme} label={id} />;
    })}
  </View>;
}

function Fact({ label, value, theme }: { label: string; value: string | number; theme: PluginTheme }) {
  return <View style={{ gap: 3 }}>
    <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>{label}</Text>
    <Text selectable style={{ color: theme.colors.foreground }}>{value}</Text>
  </View>;
}

export function BotProfile({ bot, theme, hostId, onEdit }: { bot: BotRecord; theme: PluginTheme; hostId?: string; onEdit?: () => void }) {
  const autonomyLabel = BOT_AUTONOMY_LABELS[bot.autonomy.mode];
  const autonomyValue = bot.autonomy.mode === "custom"
    ? `${autonomyLabel}\n${bot.autonomy.allowedActions.length
      ? bot.autonomy.allowedActions.map((action) => BOT_ACTION_LABELS[action]).join("、")
      : "未允许任何自动操作"}`
    : autonomyLabel;
  return <Card theme={theme} compact color={bot.avatar.accent}>
    <BotIdentity bot={bot} theme={theme} />
    <Fact theme={theme} label="人设" value={bot.persona.systemPrompt || "未设置"} />
    <Fact theme={theme} label="语气" value={bot.persona.tone || "未设置"} />
    <View style={{ gap: 4 }}>
      <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>项目作用域</Text>
      <Text style={{ color: theme.colors.foreground }}>{scopes[bot.scope.mode]}</Text>
      {bot.scope.mode === "selected_projects" && (hostId
        ? <SelectedProjects hostId={hostId} projectIds={bot.scope.projectIds} theme={theme} />
        : <Text style={{ color: theme.colors.foregroundMuted }}>
          {bot.scope.projectIds.length ? `已选 ${bot.scope.projectIds.length} 个项目` : "未选择指定项目"}
        </Text>)}
    </View>
    <Fact theme={theme} label="授权档位" value={autonomyValue} />
    <Fact theme={theme} label="续命提醒" value={bot.autonomy.autoHandoffMode === "off" ? "已关闭"
      : `上下文达到 ${Math.round(bot.autonomy.autoHandoffOnContextRatio * 100)}% 时提醒`} />
    {onEdit && <View style={{ alignItems: "flex-start" }}>
      <Button theme={theme} label="编辑 Bot" size="sm" icon="Pencil" onPress={onEdit} />
    </View>}
  </Card>;
}

export function ThreadPreview({ thread, hostId, theme, active, openAgent, readHandoff }: {
  thread: BotThreadRef; hostId: string; theme: PluginTheme; active?: boolean; openAgent?: OpenAgent; readHandoff?: (file: string) => Promise<{ content: string }>;
}) {
  const handle = useBotHandle(thread.agentId, hostId);
  const workspace = useWorkspace({
    kind: "workspace", id: thread.workspaceId, hostId, key: JSON.stringify([hostId, thread.workspaceId]),
  });
  const [summary, setSummary] = useState<string | null>(null);
  const [summaryError, setSummaryError] = useState<string | null>(null);
  const [summaryLoading, setSummaryLoading] = useState(false);
  const summaryLock = useRef(false);
  const [expanded, setExpanded] = useState(false);
  const [preview, setPreview] = useState<{ text: string; error: boolean } | null>(null);
  const toggle = () => {
    const next = !expanded;
    setExpanded(next);
    if (!next || (preview && !preview.error)) return;
    if (!handle) {
      setPreview({ text: "当前无法连接到该线程，请稍后重试。", error: true });
      return;
    }
    setPreview(null);
    void handle.timeline.refetch({ direction: "tail", limit: 8 }).then((page) => {
      if (page.error) throw new Error(page.error);
      const messages = page.entries.flatMap(({ item }) => item.type === "assistant_message" || item.type === "user_message"
        ? [`${item.type === "user_message" ? "你" : "Bot"} · ${item.text.slice(0, 240)}`] : []);
      setPreview({ text: messages.slice(-4).join("\n\n") || "此线程暂无消息", error: false });
    }).catch((error) => setPreview({ text: formatBotRpcError(error, "无法读取线程"), error: true }));
  };
  const openSummary = () => {
    if (!thread.handoffFile || !readHandoff || summaryLock.current) return;
    summaryLock.current = true;
    setSummaryLoading(true);
    setSummaryError(null);
    void readHandoff(thread.handoffFile)
      .then(({ content }) => setSummary(content))
      .catch((error) => setSummaryError(formatBotRpcError(error, "无法读取交接摘要。")))
      .finally(() => {
        summaryLock.current = false;
        setSummaryLoading(false);
      });
  };
  return <Card theme={theme} compact>
    <Text style={{ color: theme.colors.foreground, fontWeight: "600" }}>
      {thread.title?.trim() || (active ? "当前线程" : "历史线程")}
    </Text>
    <Fact theme={theme} label="创建时间" value={new Date(thread.createdAt).toLocaleString("zh-CN")} />
    {thread.provider && <Fact theme={theme} label="模型" value={[thread.provider, thread.model].filter(Boolean).join(" / ")} />}
    {thread.endedAt && <Fact theme={theme} label="结束时间" value={new Date(thread.endedAt).toLocaleString("zh-CN")} />}
    {thread.handoffFile && readHandoff && <View style={{ alignItems: "flex-start" }}>
      <Button theme={theme} size="sm" label={summaryLoading ? "正在读取摘要…" : "查看交接摘要"}
        busy={summaryLoading} disabled={summaryLoading} onPress={openSummary} />
    </View>}
    {summaryError && <Notice theme={theme} tone="danger" message={summaryError} />}
    {summary !== null && <Modal open title="交接摘要" onOpenChange={(open) => { if (!open) setSummary(null); }}>
      <Modal.Content><Text selectable style={{ color: theme.colors.foreground }}>{summary}</Text></Modal.Content>
    </Modal>}
    <Fact theme={theme} label="工作区" value={workspace ? (workspace.title || workspace.name) : thread.workspaceId} />
    <View style={row}>
      <Button theme={theme} size="sm" label={expanded ? "收起预览" : "查看预览"} expanded={expanded} onPress={toggle} />
      {openAgent && <Button theme={theme} size="sm" label="原生会话" onPress={() => openAgent(thread.agentId)} />}
    </View>
    {expanded && <Notice theme={theme} tone={preview?.error ? "danger" : "muted"} message={preview?.text ?? "正在读取线程…"} />}
  </Card>;
}

function OpenThreadCard({ thread, index, botName, hostId, theme, current, openAgent, onSelectThread, onCloseThread, onRenameThread }: {
  thread: BotThreadRef; index: number; botName: string; hostId: string; theme: PluginTheme; current: boolean;
  openAgent?: OpenAgent; onSelectThread?: (agentId: string) => void;
  onCloseThread?: (agentId: string) => void | Promise<void>;
  onRenameThread?: (agentId: string, title: string) => void | Promise<void>;
}) {
  const agent = useBotAgent(thread.agentId, hostId);
  const [confirmClose, setConfirmClose] = useState(false);
  const [closing, setClosing] = useState(false);
  const closingLock = useRef(false);
  const [renaming, setRenaming] = useState(false);
  const [draftTitle, setDraftTitle] = useState("");
  const [savingRename, setSavingRename] = useState(false);
  const renameLock = useRef(false);
  const title = threadDisplayTitle(thread, index, agent?.title, botName);
  const status = agent?.attentionReason === "permission"
    ? { label: "待审批", tone: "warning" as const }
    : botStatus(agent?.status);
  return <Card theme={theme} compact color={current ? theme.colors.accent : undefined}>
    <View style={{ ...row, flexWrap: "nowrap", justifyContent: "space-between", minWidth: 0 }}>
      <View style={{ ...row, flexWrap: "nowrap", flex: 1, minWidth: 0, gap: 6 }}>
        <StatusDot theme={theme} tone={status.tone} />
        <Text numberOfLines={1} style={{ color: theme.colors.foreground, fontWeight: "600", flexShrink: 1 }}>{title}</Text>
      </View>
      {current && <Badge theme={theme} tone="info" label="当前" />}
    </View>
    <Text style={{ color: theme.colors.foregroundMuted, fontSize: font.small }}>
      {status.label} · {new Date(thread.createdAt).toLocaleString("zh-CN")}
    </Text>
    {renaming && onRenameThread && (
      <View style={{ gap: 6 }}>
        <TextInput
          value={draftTitle}
          onChangeText={setDraftTitle}
          editable={!savingRename}
          maxLength={120}
          placeholder="输入话题名称（留空恢复默认）"
          placeholderTextColor={theme.colors.foregroundMuted}
          accessibilityLabel="话题名称"
          style={{ ...fieldStyle(theme), minHeight: 36, paddingVertical: 6 }}
        />
        <View style={row}>
          <Button theme={theme} size="sm" variant="primary" label="保存" busy={savingRename} disabled={savingRename}
            onPress={() => {
              if (renameLock.current) return;
              renameLock.current = true;
              setSavingRename(true);
              void Promise.resolve(onRenameThread(thread.agentId, draftTitle.trim())).finally(() => {
                renameLock.current = false;
                setSavingRename(false);
                setRenaming(false);
              });
            }} />
          <Button theme={theme} size="sm" label="取消" disabled={savingRename} onPress={() => setRenaming(false)} />
        </View>
      </View>
    )}
    <View style={row}>
      {!current && onSelectThread && (
        <Button theme={theme} size="sm" label="切换" onPress={() => onSelectThread(thread.agentId)} />
      )}
      {onRenameThread && !renaming && !confirmClose && (
        <Button theme={theme} size="sm" variant="ghost" label="重命名" onPress={() => {
          setDraftTitle(thread.title?.trim() || title);
          setRenaming(true);
        }} />
      )}
      {openAgent && (
        <Button theme={theme} size="sm" variant="ghost" label="原生会话" onPress={() => openAgent(thread.agentId)} />
      )}
      {onCloseThread && !confirmClose && !renaming && (
        <Button theme={theme} size="sm" variant="ghost" tone="danger" label="结束话题"
          onPress={() => setConfirmClose(true)} />
      )}
    </View>
    {confirmClose && onCloseThread && (
      <ConfirmBar
        theme={theme}
        message="确定结束此话题吗？历史消息仍会保留。"
        label="确认结束"
        disabled={closing}
        onCancel={() => setConfirmClose(false)}
        onConfirm={() => {
          if (closingLock.current) return;
          closingLock.current = true;
          setClosing(true);
          void Promise.resolve(onCloseThread(thread.agentId)).finally(() => {
            closingLock.current = false;
            setClosing(false);
            setConfirmClose(false);
          });
        }}
      />
    )}
  </Card>;
}

export function InspectorPane({
  bot, theme, hostId, runs, openAgent, onEdit, openRun, readHandoff,
  activeThreadId, onCreateThread, onSelectThread, onCloseThread, onRenameThread, creatingThread = false,
}: {
  bot: BotRecord; theme: PluginTheme; hostId: string; runs: readonly FactoryRun[]; readHandoff: Bots["readHandoff"];
  openAgent?: OpenAgent; onEdit(): void; openRun(runId: string): void;
  activeThreadId?: string | null; onCreateThread?: () => void;
  onSelectThread?: (agentId: string) => void; onCloseThread?: (agentId: string) => void | Promise<void>;
  onRenameThread?: (agentId: string, title: string) => void | Promise<void>;
  creatingThread?: boolean;
}) {
  const [tab, setTab] = useState<(typeof tabs)[number][0]>("profile");
  const openThreads = getOpenBotThreads(bot);
  const historyThreads = [...bot.threads].filter((thread) => thread.endedAt != null).reverse();
  const currentThreadId = activeThreadId !== undefined ? activeThreadId : bot.activeAgentId;
  return <View style={{ flex: 1, minHeight: 0 }}>
    <View style={{ borderBottomWidth: 1, borderColor: theme.colors.border }}>
      <ScrollView horizontal showsHorizontalScrollIndicator={false} style={{ flexGrow: 0 }}
        contentContainerStyle={{ paddingHorizontal: 10, paddingVertical: 8, flexGrow: 0 }}>
        <SegmentedControl<(typeof tabs)[number][0]> theme={theme} options={tabs} value={tab} onChange={setTab} />
      </ScrollView>
    </View>
    <ScrollView style={{ flex: 1, minHeight: 0 }} contentContainerStyle={{ padding: 12, gap: 10 }}>
      {tab === "profile" && <BotProfile bot={bot} hostId={hostId} theme={theme} onEdit={onEdit} />}
      {tab === "tasks" && (runs.length ? runs.map((run) => <Card key={run.id} theme={theme} compact>
        <Fact theme={theme} label={FACTORY_STATUS_LABELS[run.status]} value={run.title} />
        {run.activeSlot && <Fact theme={theme} label="当前子任务" value={FACTORY_SLOT_LABELS[run.activeSlot]} />}
        <View style={{ alignItems: "flex-start" }}>
          <Button theme={theme} label="查看工厂任务" size="sm" onPress={() => openRun(run.id)} />
        </View>
      </Card>) : <Notice theme={theme} message="此 Bot 暂无关联工厂任务。" />)}
      {tab === "memory" && <BotMemoryTab key={bot.id} bot={bot} theme={theme} />}
      {tab === "schedules" && <BotSchedulesTab key={bot.id} bot={bot} theme={theme} />}
      {tab === "threads" && <>
        {onCreateThread && <View style={{ alignItems: "flex-start" }}>
          <Button theme={theme} size="sm" icon="Plus" label="新话题"
            busy={creatingThread}
            disabled={creatingThread || openThreads.length >= BOT_MAX_OPEN_THREADS}
            onPress={onCreateThread} />
        </View>}
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: font.small, fontWeight: "600" }}>
          进行中的话题（{openThreads.length}/{BOT_MAX_OPEN_THREADS}）
        </Text>
        {openThreads.length ? openThreads.map((thread, index) => (
          <OpenThreadCard key={thread.agentId} thread={thread} index={index} botName={bot.name}
            hostId={hostId} theme={theme} current={thread.agentId === currentThreadId}
            openAgent={openAgent} onSelectThread={onSelectThread} onCloseThread={onCloseThread}
            onRenameThread={onRenameThread} />
        )) : <Notice theme={theme} message="暂无进行中的话题。" />}
        {historyThreads.length > 0 && <>
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: font.small, fontWeight: "600", marginTop: 4 }}>
            历史记录（{historyThreads.length}）
          </Text>
          {historyThreads.map((thread) => (
            <ThreadPreview key={thread.agentId} theme={theme} thread={thread} hostId={hostId}
              openAgent={openAgent} readHandoff={(file) => readHandoff({ id: bot.id, file })} />
          ))}
        </>}
      </>}
    </ScrollView>
  </View>;
}
