import type { PluginTheme } from "@getpaseo/plugin";
import { useProject, useProjects, useWorkspace, type ProjectRef } from "@getpaseo/plugin/client";
import { Modal, ScrollView } from "@getpaseo/plugin/client/ui";
import { useRef, useState } from "react";
import { Text, View } from "react-native";
import type { BotRecord, BotThreadRef } from "../../shared/bots";
import { FACTORY_STATUS_LABELS, FACTORY_SLOT_LABELS, type FactoryRun } from "../../shared/factory";
import { Badge, Button, Card, Notice, SegmentedControl, row } from "../ui/primitives";
import { BotMemoryTab, BotSchedulesTab } from "./management-tabs";
import { BotIdentity } from "./inbox-pane";
import { BOT_AUTONOMY_LABELS, formatBotRpcError } from "./model";
import { useBotHandle, type Bots } from "./store";

export type OpenAgent = (agentId: string) => void;

const tabs = [["profile", "Bot 档案"], ["tasks", "任务"], ["memory", "记忆"], ["schedules", "巡检"], ["threads", "线程"]] as const;
const scopes = { all_projects: "所有项目", selected_projects: "指定项目", home_only: "仅专属工作区" };
const actionLabels: Record<BotRecord["autonomy"]["allowedActions"][number], string> = {
  factory_launch_preview: "启动预览任务",
  factory_control_change: "要求修改",
  factory_control_retry: "重试工厂任务",
  factory_control_resume: "恢复工厂任务",
  dispatch_readonly_review: "发起只读审查",
};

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
      ? bot.autonomy.allowedActions.map((action) => actionLabels[action]).join("、")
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
    <Text style={{ color: theme.colors.foreground, fontWeight: "600" }}>{active ? "当前线程" : "历史线程"}</Text>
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

export function InspectorPane({ bot, theme, hostId, runs, openAgent, onEdit, openRun, readHandoff }: {
  bot: BotRecord; theme: PluginTheme; hostId: string; runs: readonly FactoryRun[]; readHandoff: Bots["readHandoff"];
  openAgent?: OpenAgent; onEdit(): void; openRun(runId: string): void;
}) {
  const [tab, setTab] = useState<(typeof tabs)[number][0]>("profile");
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
      {tab === "threads" && (bot.threads.length ? [...bot.threads].reverse().map((thread) =>
        <ThreadPreview key={thread.agentId} theme={theme} thread={thread} hostId={hostId}
          active={thread.agentId === bot.activeAgentId} openAgent={openAgent} readHandoff={(file) => readHandoff({ id: bot.id, file })} />
      ) : <Notice theme={theme} message="此 Bot 尚无线程。" />)}
    </ScrollView>
  </View>;
}
