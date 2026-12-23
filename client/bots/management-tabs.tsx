import type { PluginTheme } from "@getpaseo/plugin";
import { useRpc, useSubscription } from "@getpaseo/plugin/client";
import { Modal, ScrollView, useToast } from "@getpaseo/plugin/client/ui";
import { useRef, useState, type ReactNode } from "react";
import { Switch, Text, View } from "react-native";
import { nextBotCron } from "../../shared/bot-cron";
import {
  BOT_MEMORY_LIMIT,
  deleteBotMemoryRpc, deleteBotScheduleRpc, runBotScheduleRpc, toggleBotScheduleRpc,
  upsertBotMemoryRpc, upsertBotScheduleRpc, watchBotMemorySubscription,
  botMemoryEditSchema, botScheduleEditSchema,
  type BotMemoryItem, type BotRecord, type BotSchedule,
} from "../../shared/bots";
import { Button, Card, Notice, SegmentedControl, row } from "../ui/primitives";
import { font, space } from "../ui/tokens";
import { BotField } from "./bot-editor-modal";
import { formatBotRpcError, formatUtcOffsetLabel, localClockToUtc, utcClockToLocal } from "./model";

type Theme = { theme: PluginTheme };
const actions = { ...row, flexWrap: "wrap" } as const;
const timeLabel = (value: string | null) => value ? new Date(value).toLocaleString("zh-CN") : "—";

function Toggle({ theme, label, value, disabled, change }: Theme & {
  label: string; value: boolean; disabled?: boolean; change(value: boolean): void;
}) {
  return <View style={row}>
    <Switch accessibilityLabel={label} value={value} disabled={disabled} onValueChange={change} />
    <Text style={{ color: theme.colors.foreground, flexShrink: 1 }}>{label}</Text>
  </View>;
}

function useAction() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const lockedRef = useRef(false);
  async function run(operation: () => Promise<unknown>) {
    if (lockedRef.current) return false;
    lockedRef.current = true;
    setBusy(true);
    setError(null);
    try {
      await operation();
      return true;
    } catch (failure) {
      setError(formatBotRpcError(failure, "操作失败，请稍后重试。"));
      return false;
    } finally {
      lockedRef.current = false;
      setBusy(false);
    }
  }
  return { run, busy, error, isBusy: () => lockedRef.current };
}

function EditModal({ theme, title, children, onClose, onSave }: Theme & {
  title: string; children: ReactNode | ((busy: boolean) => ReactNode); onClose(): void; onSave(): Promise<unknown>;
}) {
  const action = useAction();
  return <Modal open title={title} onOpenChange={(open) => { if (!open && !action.isBusy()) onClose(); }}>
    <Modal.Content scrollable={false} style={{ flex: 1, minHeight: 280, padding: 0 }}>
      <ScrollView
        style={{ flex: 1, minHeight: 0 }}
        keyboardShouldPersistTaps="handled"
        contentContainerStyle={{ padding: space.lg, gap: space.md }}
      >
        {typeof children === "function" ? children(action.busy) : children}
      </ScrollView>
      <View style={{
        borderTopWidth: 1, borderTopColor: theme.colors.border,
        backgroundColor: theme.colors.surface0,
        paddingHorizontal: space.lg, paddingVertical: space.md, gap: space.sm,
      }}>
        {action.error && <Notice theme={theme} tone="danger" message={action.error} />}
        <View style={actions}>
          <Button theme={theme} label="保存" variant="primary" busy={action.busy} disabled={action.busy}
            onPress={() => void action.run(async () => { await onSave(); onClose(); })} />
          <Button theme={theme} label="取消" disabled={action.busy} onPress={onClose} />
        </View>
      </View>
    </Modal.Content>
  </Modal>;
}

function MemoryEditor({ theme, item, id, close }: Theme & { item?: BotMemoryItem; id: string; close(): void }) {
  const save = useRpc(upsertBotMemoryRpc);
  const toast = useToast();
  const [content, setContent] = useState(item?.content ?? "");
  const [category, setCategory] = useState(item?.category ?? "通用");
  const [pinned, setPinned] = useState(item?.pinned ?? false);
  return <EditModal theme={theme} title={item ? "编辑记忆" : "新增记忆"} onClose={close} onSave={async () => {
    const result = botMemoryEditSchema.safeParse({ id: item?.id, content, category, pinned });
    if (!result.success) throw new Error("请填写分类（最多 80 字）和内容（最多 2,000 字）。");
    await save({ id, item: result.data });
    toast.show(item ? "已保存记忆" : "已新增记忆", { variant: "success" });
  }}>
    {(busy) => <>
      <BotField theme={theme} label="分类" value={category} editable={!busy} maxLength={80} placeholder="例如：通用、偏好、项目约定" onChangeText={setCategory} />
      <BotField theme={theme} label="内容" value={content} multiline editable={!busy} maxLength={2000} placeholder="输入希望 Bot 长期记住的信息…" onChangeText={setContent} />
      <Toggle theme={theme} label="置顶" value={pinned} disabled={busy} change={setPinned} />
      <Notice theme={theme} message="请勿保存口令、令牌或私钥。疑似凭据的内容会被拒绝。" />
    </>}
  </EditModal>;
}

export function BotMemoryTab({ bot, theme }: Theme & { bot: BotRecord }) {
  const [snapshot, setSnapshot] = useState<{ items: BotMemoryItem[] } | null>(null);
  const [edit, setEdit] = useState<BotMemoryItem | "new" | null>(null);
  const [confirm, setConfirm] = useState<string | null>(null);
  const subscription = useSubscription(watchBotMemorySubscription, { id: bot.id }, setSnapshot);
  const upsert = useRpc(upsertBotMemoryRpc);
  const remove = useRpc(deleteBotMemoryRpc);
  const toast = useToast();
  const { run, busy, error } = useAction();
  const items = [...(snapshot?.items ?? [])].sort((a, b) =>
    Number(b.pinned) - Number(a.pinned) || Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
  const totalChars = items.reduce((sum, item) => sum + item.content.length, 0);
  const hasSubError = subscription.status === "error" || subscription.status === "closed";

  return <>
    <Card theme={theme} compact>
      <Text style={{ color: theme.colors.foreground }}>
        {bot.memory.enabled
          ? `记忆注入已开启 · 已存 ${items.length}/${BOT_MEMORY_LIMIT} 条 · 约 ${totalChars}/${bot.memory.maxInjectedChars} 字符`
          : `记忆注入已关闭 · 已存 ${items.length}/${BOT_MEMORY_LIMIT} 条（约 ${totalChars} 字符）`}
      </Text>
      {bot.memory.agentMemorySpace && (
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: font.small }}>记忆空间 · {bot.memory.agentMemorySpace}</Text>
      )}
    </Card>
    {error && <Notice theme={theme} tone="danger" message={error} />}
    {hasSubError && <Notice theme={theme} tone="danger" message="无法订阅 Bot 记忆。" />}
    {snapshot === null && !hasSubError && <Notice theme={theme} message="正在读取记忆…" />}
    {snapshot && !items.length && <Card theme={theme} compact><Text style={{ color: theme.colors.foregroundMuted }}>此 Bot 暂无记忆。</Text></Card>}
    {items.map(({ id, content, category, pinned, source, updatedAt }) => <Card key={id} theme={theme} compact>
      <Text style={{ color: theme.colors.foregroundMuted, fontSize: font.small }}>
        {pinned ? "置顶 · " : ""}{category} · {source === "user" ? "用户" : "Bot"} · {timeLabel(updatedAt)}
      </Text>
      <Text selectable style={{ color: theme.colors.foreground }}>{content}</Text>
      <View style={actions}>
        <Button theme={theme} label="编辑" size="sm" disabled={busy} onPress={() => setEdit(items.find((entry) => entry.id === id) ?? null)} />
        <Button theme={theme} label={pinned ? "取消置顶" : "置顶"} size="sm" disabled={busy}
          onPress={() => void run(() => upsert({ id: bot.id, item: { id, content, category, pinned: !pinned } }))} />
        <Button theme={theme} label={confirm === id ? "确认删除" : "删除"} size="sm" variant="danger" disabled={busy}
          onPress={() => confirm === id ? void run(async () => {
            await remove({ id: bot.id, itemId: id });
            setConfirm(null);
            toast.show("已删除记忆", { variant: "info" });
          }) : setConfirm(id)} />
        {confirm === id && <Button theme={theme} label="取消" size="sm" disabled={busy} onPress={() => setConfirm(null)} />}
      </View>
    </Card>)}
    <Button theme={theme} label="新增记忆" size="sm" icon="Plus" disabled={busy} onPress={() => setEdit("new")} />
    {edit && (
      <MemoryEditor
        key={edit === "new" ? "new" : edit.id}
        theme={theme}
        id={bot.id}
        item={edit === "new" ? undefined : edit}
        close={() => setEdit(null)}
      />
    )}
  </>;
}

const scheduleStatuses: Record<NonNullable<BotSchedule["lastStatus"]>, string> = {
  queued: "已发送，等待结果", completed: "已完成", failed: "失败", skipped_busy: "忙碌跳过",
  skipped_quiet: "静默跳过", skipped_missed: "漏跑跳过", skipped_unavailable: "无可用会话，已跳过",
};

function ScheduleEditor({ theme, schedule, id, close }: Theme & { schedule?: BotSchedule; id: string; close(): void }) {
  const save = useRpc(upsertBotScheduleRpc);
  const toast = useToast();
  const offsetMinutes = new Date().getTimezoneOffset();
  const tzLabel = formatUtcOffsetLabel(offsetMinutes);

  const [name, setName] = useState(schedule?.name ?? "");
  const [prompt, setPrompt] = useState(schedule?.prompt ?? "");
  const [enabled, setEnabled] = useState(schedule?.enabled ?? true);
  const [kind, setKind] = useState<BotSchedule["kind"]>(schedule?.kind ?? "interval");
  const [minutes, setMinutes] = useState(String((schedule?.intervalMs ?? 3_600_000) / 60_000));
  const [cron, setCron] = useState(schedule?.cron ?? "0 9 * * *");
  const [quiet, setQuiet] = useState(Boolean(schedule?.quietHours));
  const [start, setStart] = useState(
    schedule?.quietHours ? (utcClockToLocal(schedule.quietHours.start, offsetMinutes) ?? schedule.quietHours.start) : "23:00",
  );
  const [end, setEnd] = useState(
    schedule?.quietHours ? (utcClockToLocal(schedule.quietHours.end, offsetMinutes) ?? schedule.quietHours.end) : "08:00",
  );
  const [skipIfBusy, setSkipIfBusy] = useState(schedule?.skipIfBusy ?? true);
  const [missedPolicy, setMissedPolicy] = useState<BotSchedule["missedPolicy"]>(schedule?.missedPolicy ?? "skip");
  const [notifyOnResult, setNotify] = useState(schedule?.notifyOnResult ?? false);

  const nextCronPreview = kind === "cron" && cron.trim() ? nextBotCron(cron.trim(), Date.now()) : undefined;
  const utcStartPreview = localClockToUtc(start, offsetMinutes);
  const utcEndPreview = localClockToUtc(end, offsetMinutes);

  return <EditModal theme={theme} title={schedule ? "编辑巡检" : "新建巡检"} onClose={close} onSave={async () => {
    const quietHours = quiet ? {
      start: localClockToUtc(start, offsetMinutes) ?? start.trim(),
      end: localClockToUtc(end, offsetMinutes) ?? end.trim(),
    } : null;
    const result = botScheduleEditSchema.safeParse({
      id: schedule?.id, name, prompt, enabled, kind,
      intervalMs: kind === "interval" ? Math.round(Number(minutes) * 60_000) : undefined,
      cron: kind === "cron" ? cron : undefined,
      quietHours,
      skipIfBusy, missedPolicy, notifyOnResult,
    });
    if (!result.success) throw new Error("请检查名称、巡检内容、触发规则和 HH:mm 静默时段。间隔至少为 1 分钟。");
    await save({ id, schedule: result.data });
    toast.show(schedule ? "已保存巡检计划" : "已创建巡检计划", { variant: "success" });
  }}>
    {(busy) => <>
      <BotField theme={theme} label="名称" value={name} editable={!busy} maxLength={80} placeholder="例如：每日晨报、构建状态巡检" onChangeText={setName} />
      <BotField theme={theme} label="巡检内容" value={prompt} multiline editable={!busy} maxLength={8000} placeholder="描述每次巡检时要发送给 Bot 的指令…" onChangeText={setPrompt} />
      <Toggle theme={theme} label="启用巡检" value={enabled} disabled={busy} change={setEnabled} />
      <View pointerEvents={busy ? "none" : "auto"} style={{ alignItems: "flex-start", opacity: busy ? 0.5 : 1 }}>
        <SegmentedControl<BotSchedule["kind"]> theme={theme} value={kind} options={[["interval", "固定间隔"], ["cron", "Cron"]]}
          onChange={(next) => { if (!busy) setKind(next); }} />
      </View>
      {kind === "interval" ? (
        <BotField theme={theme} label="间隔（分钟）" value={minutes} numeric editable={!busy} placeholder="60" hint="至少 1 分钟。" onChangeText={setMinutes} />
      ) : <View style={{ gap: space.xs }}>
        <BotField
          theme={theme}
          label="五字段 Cron（UTC）"
          value={cron}
          editable={!busy}
          autoCapitalize="none"
          placeholder="0 9 * * *"
          hint={`Cron 表达式按 UTC 时区解析（当前本地时区为 ${tzLabel}）。`}
          onChangeText={setCron}
        />
        {cron.trim().length > 0 && (
          nextCronPreview !== undefined ? (
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: font.small }}>
              下次本地执行：{new Date(nextCronPreview).toLocaleString("zh-CN")}
            </Text>
          ) : (
            <Text style={{ color: theme.colors.statusWarning, fontSize: font.small }}>
              表达式格式无效，请输入五字段 UTC Cron（分 时 日 月 周）。
            </Text>
          )
        )}
      </View>}
      <Toggle theme={theme} label={`设置静默时段（本地时间 ${tzLabel}）`} value={quiet} disabled={busy} change={setQuiet} />
      {quiet && <View style={{ gap: space.sm }}>
        <BotField theme={theme} label="静默开始（HH:mm，本地）" value={start} editable={!busy} autoCapitalize="none" placeholder="23:00" onChangeText={setStart} />
        <BotField theme={theme} label="静默结束（HH:mm，本地）" value={end} editable={!busy} autoCapitalize="none" placeholder="08:00" onChangeText={setEnd} />
        {offsetMinutes !== 0 && utcStartPreview && utcEndPreview && (
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: font.small }}>
            将按 UTC 保存为 {utcStartPreview}–{utcEndPreview}。
          </Text>
        )}
      </View>}
      <Toggle theme={theme} label="会话忙碌时跳过" value={skipIfBusy} disabled={busy} change={setSkipIfBusy} />
      <View style={{ gap: space.xs }}>
        <Text style={{ color: theme.colors.foreground, fontSize: font.body, fontWeight: "500" }}>漏跑策略</Text>
        <View pointerEvents={busy ? "none" : "auto"} style={{ alignItems: "flex-start", opacity: busy ? 0.5 : 1 }}>
          <SegmentedControl<BotSchedule["missedPolicy"]> theme={theme} value={missedPolicy}
            options={[["skip", "跳过漏跑"], ["run_once", "补跑一次"]]}
            onChange={(next) => { if (!busy) setMissedPolicy(next); }} />
        </View>
      </View>
      <Toggle theme={theme} label="通知巡检结果" value={notifyOnResult} disabled={busy} change={setNotify} />
    </>}
  </EditModal>;
}

export function BotSchedulesTab({ bot, theme }: Theme & { bot: BotRecord }) {
  const [edit, setEdit] = useState<BotSchedule | "new" | null>(null);
  const [confirm, setConfirm] = useState<string | null>(null);
  const toggle = useRpc(toggleBotScheduleRpc);
  const remove = useRpc(deleteBotScheduleRpc);
  const runNow = useRpc(runBotScheduleRpc);
  const toast = useToast();
  const { run, busy, error } = useAction();
  const offsetMinutes = new Date().getTimezoneOffset();

  return <>
    {error && <Notice theme={theme} tone="danger" message={error} />}
    {!bot.schedules.length && <Card theme={theme} compact><Text style={{ color: theme.colors.foregroundMuted }}>此 Bot 暂无巡检计划。</Text></Card>}
    {bot.schedules.map((schedule) => {
      const {
        id: scheduleId, name, prompt, enabled, kind, intervalMs, cron,
        lastStatus, lastRunAt, nextRunAt, quietHours, skipIfBusy, missedPolicy, notifyOnResult, lastError, pendingRun,
      } = schedule;
      const localQuiet = quietHours
        ? `${utcClockToLocal(quietHours.start, offsetMinutes) ?? quietHours.start}–${utcClockToLocal(quietHours.end, offsetMinutes) ?? quietHours.end}`
        : null;
      const ruleParts = [
        kind === "interval" ? `每 ${(intervalMs ?? 0) / 60_000} 分钟` : `Cron · ${cron}（UTC）`,
        localQuiet ? `静默 ${localQuiet}（本地）` : null,
        skipIfBusy ? "忙碌跳过" : "忙碌时排队",
        missedPolicy === "run_once" ? "漏跑补跑一次" : "漏跑跳过",
        notifyOnResult ? "结果通知" : null,
      ].filter(Boolean).join(" · ");

      return <Card key={scheduleId} theme={theme} compact>
        <Text style={{ color: theme.colors.foreground, fontWeight: "600" }}>{name}</Text>
        <Text numberOfLines={2} style={{ color: theme.colors.foreground, fontSize: font.small, lineHeight: 19 }}>{prompt}</Text>
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: font.small, lineHeight: 18 }}>{ruleParts}</Text>
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: font.small }}>
          上次 · {lastStatus ? scheduleStatuses[lastStatus] : "尚未执行"}{lastRunAt ? ` · ${timeLabel(lastRunAt)}` : ""}
        </Text>
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: font.small }}>下次 · {timeLabel(nextRunAt)}</Text>
        {lastError && <Notice theme={theme} tone="danger" message={formatBotRpcError(lastError, lastError)} />}
        <Toggle theme={theme} label="启用巡检" value={enabled} disabled={busy}
          change={(nextEnabled) => void run(() => toggle({ id: bot.id, scheduleId, enabled: nextEnabled }))} />
        <View style={actions}>
          <Button theme={theme} label={pendingRun ? "巡检中…" : "立即巡检"} size="sm"
            busy={Boolean(pendingRun)} disabled={!enabled || busy || Boolean(pendingRun)}
            onPress={() => void run(async () => {
              const result = await runNow({ id: bot.id, scheduleId });
              if (result.lastStatus === "queued") toast.show("已触发立即巡检，正在排队执行", { variant: "info" });
              else if (result.lastStatus === "completed") toast.show("立即巡检已完成", { variant: "success" });
              else if (result.lastStatus === "skipped_busy") toast.show("当前会话忙碌，已跳过本次巡检", { variant: "warning" });
              else if (result.lastStatus === "skipped_quiet") toast.show("当前处于静默时段，已跳过本次巡检", { variant: "warning" });
              else if (result.lastStatus === "skipped_unavailable") toast.show("暂无可用 Bot 会话，已跳过本次巡检", { variant: "warning" });
              else if (result.lastStatus === "failed") toast.error(formatBotRpcError(result.lastError, "立即巡检发送失败"));
              else toast.show("已更新巡检状态", { variant: "info" });
            })} />
          <Button theme={theme} label="编辑" size="sm" disabled={busy} onPress={() => setEdit(schedule)} />
          <Button theme={theme} label={confirm === scheduleId ? "确认删除" : "删除"} size="sm" variant="danger" disabled={busy}
            onPress={() => confirm === scheduleId ? void run(async () => {
              await remove({ id: bot.id, scheduleId });
              setConfirm(null);
              toast.show("已删除巡检计划", { variant: "info" });
            }) : setConfirm(scheduleId)} />
          {confirm === scheduleId && <Button theme={theme} label="取消" size="sm" disabled={busy} onPress={() => setConfirm(null)} />}
        </View>
      </Card>;
    })}
    <Button theme={theme} label="新建巡检" size="sm" icon="Plus" disabled={busy} onPress={() => setEdit("new")} />
    {edit && (
      <ScheduleEditor
        key={edit === "new" ? "new" : edit.id}
        theme={theme}
        id={bot.id}
        schedule={edit === "new" ? undefined : edit}
        close={() => setEdit(null)}
      />
    )}
  </>;
}
