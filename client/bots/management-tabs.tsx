import type { PluginTheme } from "@getpaseo/plugin";
import { useRpc, useSubscription } from "@getpaseo/plugin/client";
import { Modal, ScrollView } from "@getpaseo/plugin/client/ui";
import { useState, type ReactNode } from "react";
import { Switch, Text, View } from "react-native";
import {
  deleteBotMemoryRpc, deleteBotScheduleRpc, runBotScheduleRpc, toggleBotScheduleRpc,
  upsertBotMemoryRpc, upsertBotScheduleRpc, watchBotMemorySubscription,
  botMemoryEditSchema, botScheduleEditSchema,
  type BotMemoryItem, type BotRecord, type BotSchedule,
} from "../../shared/bots";
import { Button, Card, Notice, SegmentedControl, row } from "../ui/primitives";
import { BotField } from "./bot-editor-modal";

type Theme = { theme: PluginTheme };
const actions = { ...row, flexWrap: "wrap" } as const;
const timeLabel = (value: string | null) => value ? new Date(value).toLocaleString("zh-CN") : "—";

function Toggle({ theme, label, value, disabled, change }: Theme & {
  label: string; value: boolean; disabled?: boolean; change(value: boolean): void;
}) {
  return <View style={row}>
    <Switch accessibilityLabel={label} value={value} disabled={disabled} onValueChange={change} />
    <Text style={{ color: theme.colors.foreground }}>{label}</Text>
  </View>;
}

function useAction() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  async function run(operation: () => Promise<unknown>) {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await operation();
    } catch (error) {
      setError(error instanceof Error ? error.message : "操作失败，请重试。");
    } finally {
      setBusy(false);
    }
  }
  return { run, busy, error };
}

function EditModal({ theme, title, children, onClose, onSave }: Theme & {
  title: string; children: ReactNode; onClose(): void; onSave(): Promise<unknown>;
}) {
  const action = useAction();
  return <Modal open title={title} onOpenChange={(open) => { if (!open && !action.busy) onClose(); }}>
    <Modal.Content>
      <ScrollView style={{ maxHeight: 560 }} contentContainerStyle={{ gap: 10 }}>
        {children}
        {action.error && <Notice theme={theme} tone="danger" message={action.error} />}
        <View style={actions}>
          <Button theme={theme} label="保存" variant="primary" busy={action.busy} disabled={action.busy}
            onPress={() => void action.run(async () => { await onSave(); onClose(); })} />
          <Button theme={theme} label="取消" disabled={action.busy} onPress={onClose} />
        </View>
      </ScrollView>
    </Modal.Content>
  </Modal>;
}

function MemoryEditor({ theme, item, id, close }: Theme & { item?: BotMemoryItem; id: string; close(): void }) {
  const save = useRpc(upsertBotMemoryRpc);
  const [content, setContent] = useState(item?.content ?? "");
  const [category, setCategory] = useState(item?.category ?? "通用");
  const [pinned, setPinned] = useState(item?.pinned ?? false);
  return <EditModal theme={theme} title={item ? "编辑记忆" : "新增记忆"} onClose={close} onSave={() => {
    const result = botMemoryEditSchema.safeParse({ id: item?.id, content, category, pinned });
    if (!result.success) throw new Error("请填写分类（最多 80 字）和内容（最多 2,000 字）。");
    return save({ id, item: result.data });
  }}>
    <BotField theme={theme} label="分类" value={category} onChangeText={setCategory} />
    <BotField theme={theme} label="内容" value={content} onChangeText={setContent} multiline />
    <Toggle theme={theme} label="置顶" value={pinned} change={setPinned} />
    <Notice theme={theme} message="请勿保存口令、令牌或私钥。疑似凭据的内容会被拒绝。" />
  </EditModal>;
}

export function BotMemoryTab({ bot, theme }: Theme & { bot: BotRecord }) {
  const [snapshot, setSnapshot] = useState<{ items: BotMemoryItem[] } | null>(null);
  const [edit, setEdit] = useState<BotMemoryItem | "new" | null>(null);
  const [confirm, setConfirm] = useState<string | null>(null);
  const subscription = useSubscription(watchBotMemorySubscription, { id: bot.id }, setSnapshot);
  const upsert = useRpc(upsertBotMemoryRpc);
  const remove = useRpc(deleteBotMemoryRpc);
  const { run, busy, error } = useAction();
  const items = [...(snapshot?.items ?? [])].sort((a, b) =>
    Number(b.pinned) - Number(a.pinned) || Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
  return <>
    <Card theme={theme} compact>
      <Text style={{ color: theme.colors.foreground }}>记忆注入{bot.memory.enabled ? `已开启 · ${bot.memory.maxInjectedChars} 字符` : "已关闭"}</Text>
      {bot.memory.agentMemorySpace && <Text style={{ color: theme.colors.foregroundMuted }}>记忆空间 · {bot.memory.agentMemorySpace}</Text>}
      <Button theme={theme} label="新增记忆" size="sm" disabled={busy} onPress={() => setEdit("new")} />
    </Card>
    {error && <Notice theme={theme} tone="danger" message={error} />}
    {(subscription.status === "error" || subscription.status === "closed") && <Notice theme={theme} tone="danger" message="无法订阅 Bot 记忆。" />}
    {snapshot && !items.length && <Notice theme={theme} message="此 Bot 暂无记忆。" />}
    {items.map(({ id, content, category, pinned, source, updatedAt }) => <Card key={id} theme={theme} compact>
      <Text style={{ color: theme.colors.foregroundMuted }}>
        {pinned ? "置顶 · " : ""}{category} · {source === "user" ? "用户" : "Bot"} · {timeLabel(updatedAt)}
      </Text>
      <Text selectable style={{ color: theme.colors.foreground }}>{content}</Text>
      <View style={actions}>
        <Button theme={theme} label="编辑" size="sm" disabled={busy} onPress={() => setEdit(items.find((entry) => entry.id === id) ?? null)} />
        <Button theme={theme} label={pinned ? "取消置顶" : "置顶"} size="sm" disabled={busy}
          onPress={() => void run(() => upsert({ id: bot.id, item: { id, content, category, pinned: !pinned } }))} />
        <Button theme={theme} label={confirm === id ? "确认删除" : "删除"} size="sm" variant="danger" disabled={busy}
          onPress={() => confirm === id ? void run(async () => { await remove({ id: bot.id, itemId: id }); setConfirm(null); }) : setConfirm(id)} />
        {confirm === id && <Button theme={theme} label="取消" size="sm" disabled={busy} onPress={() => setConfirm(null)} />}
      </View>
    </Card>)}
    {edit && <MemoryEditor theme={theme} id={bot.id} item={edit === "new" ? undefined : edit} close={() => setEdit(null)} />}
  </>;
}

const scheduleStatuses: Record<NonNullable<BotSchedule["lastStatus"]>, string> = {
  queued: "已发送，等待结果", completed: "已完成", failed: "失败", skipped_busy: "忙碌跳过",
  skipped_quiet: "静默跳过", skipped_missed: "漏跑跳过", skipped_unavailable: "无可用会话，已跳过",
};

function ScheduleEditor({ theme, schedule, id, close }: Theme & { schedule?: BotSchedule; id: string; close(): void }) {
  const save = useRpc(upsertBotScheduleRpc);
  const [name, setName] = useState(schedule?.name ?? "");
  const [prompt, setPrompt] = useState(schedule?.prompt ?? "");
  const [enabled, setEnabled] = useState(schedule?.enabled ?? true);
  const [kind, setKind] = useState<BotSchedule["kind"]>(schedule?.kind ?? "interval");
  const [minutes, setMinutes] = useState(String((schedule?.intervalMs ?? 3_600_000) / 60_000));
  const [cron, setCron] = useState(schedule?.cron ?? "0 9 * * *");
  const [quiet, setQuiet] = useState(Boolean(schedule?.quietHours));
  const [start, setStart] = useState(schedule?.quietHours?.start ?? "23:00");
  const [end, setEnd] = useState(schedule?.quietHours?.end ?? "08:00");
  const [skipIfBusy, setSkipIfBusy] = useState(schedule?.skipIfBusy ?? true);
  const [missedPolicy, setMissedPolicy] = useState<BotSchedule["missedPolicy"]>(schedule?.missedPolicy ?? "skip");
  const [notifyOnResult, setNotify] = useState(schedule?.notifyOnResult ?? false);

  return <EditModal theme={theme} title={schedule ? "编辑巡检" : "新建巡检"} onClose={close} onSave={() => {
    const result = botScheduleEditSchema.safeParse({
      id: schedule?.id, name, prompt, enabled, kind,
      intervalMs: kind === "interval" ? Math.round(Number(minutes) * 60_000) : undefined,
      cron: kind === "cron" ? cron : undefined,
      quietHours: quiet ? { start, end } : null,
      skipIfBusy, missedPolicy, notifyOnResult,
    });
    if (!result.success) throw new Error("请检查名称、巡检内容、触发规则和 HH:mm 静默时段。间隔至少为 1 分钟。");
    return save({ id, schedule: result.data });
  }}>
    <BotField theme={theme} label="名称" value={name} onChangeText={setName} />
    <BotField theme={theme} label="巡检内容" value={prompt} onChangeText={setPrompt} multiline />
    <Toggle theme={theme} label="启用巡检" value={enabled} change={setEnabled} />
    <SegmentedControl<BotSchedule["kind"]> theme={theme} value={kind} options={[["interval", "固定间隔"], ["cron", "Cron"]]} onChange={setKind} />
    {kind === "interval" ? <BotField theme={theme} label="间隔（分钟）" value={minutes} onChangeText={setMinutes} numeric />
      : <BotField theme={theme} label="五字段 Cron（UTC）" value={cron} onChangeText={setCron} />}
    <Toggle theme={theme} label="设置静默时段（UTC）" value={quiet} change={setQuiet} />
    {quiet && <>
      <BotField theme={theme} label="静默开始（HH:mm）" value={start} onChangeText={setStart} />
      <BotField theme={theme} label="静默结束（HH:mm）" value={end} onChangeText={setEnd} />
    </>}
    <Toggle theme={theme} label="会话忙碌时跳过" value={skipIfBusy} change={setSkipIfBusy} />
    <SegmentedControl<BotSchedule["missedPolicy"]> theme={theme} value={missedPolicy} options={[["skip", "跳过漏跑"], ["run_once", "补跑一次"]]} onChange={setMissedPolicy} />
    <Toggle theme={theme} label="通知巡检结果" value={notifyOnResult} change={setNotify} />
  </EditModal>;
}

export function BotSchedulesTab({ bot, theme }: Theme & { bot: BotRecord }) {
  const [edit, setEdit] = useState<BotSchedule | "new" | null>(null);
  const [confirm, setConfirm] = useState<string | null>(null);
  const toggle = useRpc(toggleBotScheduleRpc);
  const remove = useRpc(deleteBotScheduleRpc);
  const runNow = useRpc(runBotScheduleRpc);
  const { run, busy, error } = useAction();
  return <>
    <Button theme={theme} label="新建巡检" size="sm" disabled={busy} onPress={() => setEdit("new")} />
    {error && <Notice theme={theme} tone="danger" message={error} />}
    {!bot.schedules.length && <Notice theme={theme} message="此 Bot 暂无巡检计划。" />}
    {bot.schedules.map((schedule) => {
      const { id: scheduleId, name, enabled, kind, intervalMs, cron, lastStatus, lastRunAt, nextRunAt, quietHours, skipIfBusy, lastError } = schedule;
      return <Card key={scheduleId} theme={theme} compact>
        <Text style={{ color: theme.colors.foreground, fontWeight: "600" }}>{name}</Text>
        <Text style={{ color: theme.colors.foregroundMuted }}>
          {kind === "interval" ? `每 ${(intervalMs ?? 0) / 60_000} 分钟` : `Cron · ${cron}（UTC）`}
          {quietHours ? ` · 静默 ${quietHours.start}–${quietHours.end}（UTC）` : ""}
          {skipIfBusy ? " · 忙碌跳过" : " · 忙碌时排队"}
        </Text>
        <Text style={{ color: theme.colors.foregroundMuted }}>上次 · {lastStatus ? scheduleStatuses[lastStatus] : "尚未执行"} · {timeLabel(lastRunAt)}</Text>
        <Text style={{ color: theme.colors.foregroundMuted }}>下次 · {timeLabel(nextRunAt)}</Text>
        {lastError && <Notice theme={theme} tone="danger" message={lastError} />}
        <Toggle theme={theme} label="启用巡检" value={enabled} disabled={busy}
          change={(enabled) => void run(() => toggle({ id: bot.id, scheduleId, enabled }))} />
        <View style={actions}>
          <Button theme={theme} label="立即巡检" size="sm" disabled={!enabled || busy || Boolean(schedule.pendingRun)}
            onPress={() => void run(() => runNow({ id: bot.id, scheduleId }))} />
          <Button theme={theme} label="编辑" size="sm" disabled={busy} onPress={() => setEdit(schedule)} />
          <Button theme={theme} label={confirm === scheduleId ? "确认删除" : "删除"} size="sm" variant="danger" disabled={busy}
            onPress={() => confirm === scheduleId ? void run(async () => { await remove({ id: bot.id, scheduleId }); setConfirm(null); }) : setConfirm(scheduleId)} />
          {confirm === scheduleId && <Button theme={theme} label="取消" size="sm" disabled={busy} onPress={() => setConfirm(null)} />}
        </View>
      </Card>;
    })}
    {edit && <ScheduleEditor theme={theme} id={bot.id} schedule={edit === "new" ? undefined : edit} close={() => setEdit(null)} />}
  </>;
}
