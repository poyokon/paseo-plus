import type { PluginTheme } from "@getpaseo/plugin";
import { Modal, ScrollView } from "@getpaseo/plugin/client/ui";
import { useState } from "react";
import { Text, View } from "react-native";
import type { BotRecord, BotThreadRef } from "../../shared/bots";
import { FACTORY_STATUS_LABELS, FACTORY_SLOT_LABELS, type FactoryRun } from "../../shared/factory";
import { Button, Card, Notice, SegmentedControl, row } from "../ui/primitives";
import { BotIdentity } from "./inbox-pane";
import { useBotHandle, type Bots } from "./store";

export type OpenAgent = (agentId: string) => void;

const tabs = [["profile", "档案"], ["tasks", "任务"], ["memory", "记忆"], ["schedules", "巡检"], ["threads", "线程"]] as const;
const scopes = { all_projects: "所有项目", selected_projects: "指定项目", home_only: "仅专属工作区" };

function Fact({ label, value, theme }: { label: string; value: string | number; theme: PluginTheme }) {
  return <View style={{ gap: 3 }}>
    <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12 }}>{label}</Text>
    <Text selectable style={{ color: theme.colors.foreground }}>{value}</Text>
  </View>;
}

export function BotProfile({ bot, theme, onEdit }: { bot: BotRecord; theme: PluginTheme; onEdit?: () => void }) {
  return <Card theme={theme} compact color={bot.avatar.accent}>
    <BotIdentity bot={bot} theme={theme} />
    <Fact theme={theme} label="人设" value={bot.persona.systemPrompt || "未设置"} />
    <Fact theme={theme} label="语气" value={bot.persona.tone || "未设置"} />
    <Fact theme={theme} label="项目作用域" value={[
      scopes[bot.scope.mode], ...(bot.scope.mode === "selected_projects" ? bot.scope.projectIds : []),
    ].join("\n")} />
    <Fact theme={theme} label="授权档位" value={bot.autonomy.mode === "internal_autonomous" ? "授权范围内自主执行" : "逐项确认"} />
    <Fact theme={theme} label="续命提醒" value={bot.autonomy.autoHandoffMode === "off" ? "已关闭"
      : `上下文达到 ${Math.round(bot.autonomy.autoHandoffOnContextRatio * 100)}% 时提醒`} />
    {onEdit && <Button theme={theme} label="编辑 Bot" size="sm" icon="Pencil" onPress={onEdit} />}
  </Card>;
}

export function ThreadPreview({ thread, hostId, theme, active, openAgent, readHandoff }: {
  thread: BotThreadRef; hostId: string; theme: PluginTheme; active?: boolean; openAgent?: OpenAgent; readHandoff?: (file: string) => Promise<{ content: string }>;
}) {
  const handle = useBotHandle(thread.agentId, hostId);
  const [summary, setSummary] = useState<string | null>(null);
  const [summaryError, setSummaryError] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [preview, setPreview] = useState<{ text: string; error: boolean } | null>(null);
  const toggle = () => {
    setExpanded(!expanded);
    if (expanded || (preview && !preview.error) || !handle) return;
    setPreview(null);
    void handle.timeline.refetch({ direction: "tail", limit: 8 }).then((page) => {
      if (page.error) throw new Error(page.error);
      const messages = page.entries.flatMap(({ item }) => item.type === "assistant_message" || item.type === "user_message"
        ? [`${item.type === "user_message" ? "你" : "Bot"} · ${item.text.slice(0, 240)}`] : []);
      setPreview({ text: messages.slice(-4).join("\n\n") || "此线程暂无消息", error: false });
    }).catch((error) => setPreview({ text: error instanceof Error ? error.message : "无法读取线程", error: true }));
  };
  return <Card theme={theme} compact>
    <Text style={{ color: theme.colors.foreground, fontWeight: "600" }}>{active ? "当前线程" : "历史线程"}</Text>
    <Fact theme={theme} label="创建时间" value={new Date(thread.createdAt).toLocaleString("zh-CN")} />
    {thread.provider && <Fact theme={theme} label="模型" value={[thread.provider, thread.model].filter(Boolean).join(" / ")} />}
    {thread.endedAt && <Fact theme={theme} label="结束时间" value={new Date(thread.endedAt).toLocaleString("zh-CN")} />}
    {thread.handoffFile && readHandoff && <Button theme={theme} size="sm" label="查看交接摘要" onPress={() => {
      setSummaryError(false);
      void readHandoff(thread.handoffFile!).then(({ content }) => setSummary(content)).catch(() => setSummaryError(true));
    }} />}
    {summaryError && <Notice theme={theme} tone="danger" message="无法读取交接摘要。" />}
    {summary !== null && <Modal open title="交接摘要" onOpenChange={(open) => { if (!open) setSummary(null); }}>
      <Modal.Content><Text selectable style={{ color: theme.colors.foreground }}>{summary}</Text></Modal.Content>
    </Modal>}
    <Fact theme={theme} label="工作区 ID" value={thread.workspaceId} />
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
    <View style={{ padding: 10, borderBottomWidth: 1, borderColor: theme.colors.border }}>
      <SegmentedControl<(typeof tabs)[number][0]> theme={theme} options={tabs} value={tab} onChange={setTab} />
    </View>
    <ScrollView contentContainerStyle={{ padding: 12, gap: 10 }}>
      {tab === "profile" && <BotProfile bot={bot} theme={theme} onEdit={onEdit} />}
      {tab === "tasks" && (runs.length ? runs.map((run) => <Card key={run.id} theme={theme} compact>
        <Fact theme={theme} label={FACTORY_STATUS_LABELS[run.status]} value={run.title} />
        {run.activeSlot && <Fact theme={theme} label="当前子任务" value={FACTORY_SLOT_LABELS[run.activeSlot]} />}
        <Button theme={theme} label="查看工厂任务" size="sm" onPress={() => openRun(run.id)} />
      </Card>) : <Notice theme={theme} message="此 Bot 暂无关联工厂任务。" />)}
      {tab === "memory" && <Card theme={theme} compact>
        <Fact theme={theme} label="记忆配置" value={bot.memory.enabled ? "启用" : "关闭"} />
        <Fact theme={theme} label="注入字符上限" value={bot.memory.maxInjectedChars} />
        <Fact theme={theme} label="记忆空间" value={bot.memory.agentMemorySpace || "未设置"} />
        <Notice theme={theme} message="独立长期记忆工具将在后续阶段接入。" />
      </Card>}
      {tab === "schedules" && <Card theme={theme} compact>
        <Fact theme={theme} label="巡检计划数" value={bot.schedules.length} />
        <Notice theme={theme} message="定时巡检将在后续阶段接入。" />
      </Card>}
      {tab === "threads" && (bot.threads.length ? [...bot.threads].reverse().map((thread) =>
        <ThreadPreview key={thread.agentId} theme={theme} thread={thread} hostId={hostId}
          active={thread.agentId === bot.activeAgentId} openAgent={openAgent} readHandoff={(file) => readHandoff({ id: bot.id, file })} />
      ) : <Notice theme={theme} message="此 Bot 尚无线程。" />)}
    </ScrollView>
  </View>;
}
