import type { PluginTheme } from "@getpaseo/plugin";
import { Icon, ScrollView } from "@getpaseo/plugin/client/ui";
import { useState } from "react";
import { Platform, Pressable, Text, View } from "react-native";
import type {
  ScheduleRun,
  ScriptScheduleConfig,
  ScriptSchedulePlan,
  ScriptTaskMeta,
} from "../../shared/schedules";
import {
  ACCESS_LABELS,
  CATEGORY_LABELS,
  CODE_LABELS,
  DEDUPE_LABELS,
  HEALTH_LABELS,
  MISFIRE_LABELS,
  NOTIFY_LABELS,
  OVERLAP_LABELS,
  PLAN_LABELS,
  SCRIPT_ESCALATION_EVENT_LABELS,
  SCRIPT_ESCALATION_SESSION_MODE_LABELS,
  SCRIPT_ESCALATION_STATUS_LABELS,
  SCRIPT_OUTPUT_MODE_LABELS,
  STATE_LABELS,
  analyzeSteps,
  buildVerdictSentence,
  fmtDelay,
  fmtDuration,
  fmtSGT,
  fmtSecShort,
  fmtSmartTime,
  fmtSpanMin,
  lookupLabel,
  resolveScriptEscalationSessionMode,
  type ScheduleIncident,
  type ScheduleSlotEntry,
  type ScheduleTaskViewModel,
  type ScheduleViewModel,
} from "../../shared/schedules-model";
import { Badge, Button, ConfirmBar, row } from "../ui/primitives";
import { createUiTokens, font, radius, space, stroke } from "../ui/tokens";
import { boardPalette } from "./board-tokens";
import {
  buildHistoryEntries,
  eventToneColor,
  incidentStatusTone,
  resolveEscalatedAgentId,
  scheduleBotLabel,
  resolveScriptRunMeta,
  shortSlotKindLabel,
  type ScheduleUiState,
  type ScheduleUiTokens,
} from "./model";

const MONO = Platform.OS === "ios" ? "Menlo" : "monospace";

function Section({
  t,
  title,
  trailing,
  children,
}: {
  t: ScheduleUiTokens;
  title?: string;
  trailing?: string;
  children: React.ReactNode;
}) {
  return (
    <View
      style={{
        paddingVertical: space.md,
        paddingHorizontal: space.md,
        borderBottomWidth: stroke.thin,
        borderColor: t.border,
        gap: space.sm,
      }}
    >
      {title ? (
        <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between" }}>
          <Text style={{ fontSize: font.small, fontWeight: "600", color: t.muted }}>{title}</Text>
          {trailing ? (
            <Text style={{ fontSize: font.small, color: t.muted, fontVariant: ["tabular-nums"] }}>
              {trailing}
            </Text>
          ) : null}
        </View>
      ) : null}
      {children}
    </View>
  );
}

function KvList({
  t,
  rows,
  monoValue = false,
}: {
  t: ScheduleUiTokens;
  rows: readonly (readonly [string, string])[];
  monoValue?: boolean;
}) {
  return (
    <View style={{ gap: 6 }}>
      {rows.map(([k, v]) => (
        <View
          key={k}
          style={{
            flexDirection: "row",
            alignItems: "flex-start",
            justifyContent: "space-between",
            gap: space.sm,
          }}
        >
          <Text style={{ fontSize: font.small, color: t.muted, width: 82, flexShrink: 0 }}>{k}</Text>
          <Text
            selectable
            style={{
              flex: 1,
              fontSize: font.small,
              color: t.foreground,
              textAlign: "right",
              fontFamily: monoValue ? MONO : undefined,
              fontVariant: ["tabular-nums"],
            }}
          >
            {v}
          </Text>
        </View>
      ))}
    </View>
  );
}

function QuietTag({
  t,
  label,
  tone = "muted",
}: {
  t: ScheduleUiTokens;
  label: string;
  tone?: "muted" | "warning" | "danger";
}) {
  const fg = tone === "danger" ? t.danger : tone === "warning" ? t.warning : t.muted;
  const bg = tone === "muted" ? t.surface2 : t.tint(fg);
  return (
    <View
      style={{
        paddingHorizontal: 6,
        paddingVertical: 2,
        borderRadius: radius.small,
        backgroundColor: bg,
      }}
    >
      <Text style={{ fontSize: font.small, fontWeight: "600", color: fg }}>{label}</Text>
    </View>
  );
}

function StatusMiniDot({ color }: { color: string }) {
  return (
    <View
      style={{
        width: 7,
        height: 7,
        borderRadius: 4,
        backgroundColor: color,
        flexShrink: 0,
      }}
    />
  );
}

export function ScheduleInspector({
  theme,
  vm,
  ui,
  isIncidentView,
  selectedTask,
  selectedSlot,
  selectedRun,
  selectedIncident,
  scriptMeta,
  botNameMap,
  scriptBusyAction,
  compact,
  onStepSlot,
  onPickAttempt,
  onToggleHistOpen,
  onTogglePolicyOpen,
  onToggleHistOnlyFail,
  onChangeHistPage,
  onLocateIncident,
  onReturnToIncidents,
  onToggleScriptPlan,
  onRunScriptNow,
  onEditScript,
  onDeleteScript,
  onOpenEscalatedAgent,
}: {
  theme: PluginTheme;
  vm: ScheduleViewModel;
  ui: ScheduleUiState;
  isIncidentView: boolean;
  selectedTask: ScheduleTaskViewModel | null;
  selectedSlot: ScheduleSlotEntry | null;
  selectedRun: ScheduleRun | null;
  selectedIncident: ScheduleIncident | null;
  scriptMeta?: ScriptTaskMeta;
  botNameMap?: ReadonlyMap<string, string>;
  scriptBusyAction?: "toggle" | "run" | "delete" | null;
  compact: boolean;
  onStepSlot(slotKey: string, attempt?: number | null): void;
  onPickAttempt(attempt: number): void;
  onToggleHistOpen(): void;
  onTogglePolicyOpen(): void;
  onToggleHistOnlyFail(): void;
  onChangeHistPage(delta: -1 | 1, totalPages: number): void;
  onLocateIncident(
    incidentId: string,
    taskId: string,
    slotKey: string | null,
    attempt: number | null,
  ): void;
  onReturnToIncidents?(): void;
  onToggleScriptPlan?(id: string, nextPlan: ScriptSchedulePlan): void;
  onRunScriptNow?(id: string): void;
  onEditScript?(config: ScriptScheduleConfig): void;
  onDeleteScript?(id: string): void;
  onOpenEscalatedAgent?(agentId: string): void;
}) {
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const t = createUiTokens(theme);
  const compactTarget = compact ? 44 : undefined;

  if (isIncidentView) {
    return (
      <IncidentInspectorBody
        theme={theme}
        t={t}
        vm={vm}
        inc={selectedIncident}
        compact={compact}
        onLocateIncident={onLocateIncident}
      />
    );
  }

  if (!selectedTask) {
    return (
      <View
        style={{
          flex: 1,
          alignItems: "center",
          justifyContent: "center",
          padding: space.xl,
          backgroundColor: t.surface0,
        }}
      >
        <Text style={{ fontSize: font.small, color: t.muted }}>暂无选中任务</Text>
      </View>
    );
  }

  const navSlots = selectedTask.slots;
  const pos = selectedSlot ? navSlots.findIndex((s) => s.slotKey === selectedSlot.slotKey) : -1;
  const prevSlot = pos > 0 ? navSlots[pos - 1] ?? null : null;
  const nextSlot = pos >= 0 && pos < navSlots.length - 1 ? navSlots[pos + 1] ?? null : null;
  const touchMin = compact ? 44 : 28;

  const colors = boardPalette(t);
  let verdictTitleA = "";
  let verdictColorA = t.muted;
  let verdictLabelA = "执行";
  let verdictTitleB = "";
  let verdictColorB = t.muted;
  let verdictLabelB = "业务";
  let showB = false;
  let diagText = "";
  let kvRows: (readonly [string, string])[] = [];
  const isAnnotated = Boolean(selectedSlot?.isAnnotated);

  if (selectedRun) {
    verdictTitleA = lookupLabel(STATE_LABELS, selectedRun.state);
    verdictColorA =
      selectedRun.state === "succeeded"
        ? colors.healthy
        : selectedRun.state === "failed" || selectedRun.state === "timeout"
          ? colors.failed
          : selectedRun.state === "running" || selectedRun.state === "queued"
            ? colors.running
            : selectedRun.state === "waiting" || selectedRun.state === "retrying"
              ? colors.warning
              : t.muted;
    verdictTitleB = lookupLabel(HEALTH_LABELS, selectedRun.health);
    verdictColorB =
      selectedRun.health === "ok"
        ? colors.healthy
        : selectedRun.health === "warning" || selectedRun.health === "critical"
          ? colors.warning
          : t.muted;
    showB = true;
    diagText = buildVerdictSentence(selectedTask.raw, selectedRun);

    const delay = fmtDelay(selectedRun.scheduled_at, selectedRun.started_at);
    const inFlight = ["running", "retrying", "waiting", "queued"].includes(selectedRun.state);
    kvRows = [
      ["计划", fmtSGT(selectedRun.scheduled_at, "full")],
      [
        "开始",
        selectedRun.started_at
          ? `${fmtSGT(selectedRun.started_at, "full")}${delay ? ` (${delay})` : ""}`
          : "—",
      ],
      [
        "结束",
        selectedRun.ended_at ? fmtSGT(selectedRun.ended_at, "full") : inFlight ? "进行中…" : "—",
      ],
      ["耗时", fmtDuration(selectedRun.started_at, selectedRun.ended_at)],
      ...(selectedRun.code
        ? ([["原因码", `${selectedRun.code} · ${lookupLabel(CODE_LABELS, selectedRun.code)}`]] as const)
        : []),
      ["来源", `${selectedTask.sourceLabel} · ${selectedTask.raw.native_id}`],
      ["负责人", selectedTask.raw.owner ?? "未登记"],
    ];
  } else if (selectedSlot?.kind === "miss") {
    verdictTitleA = "错过执行 · 待核对";
    verdictColorA = t.danger;
    verdictTitleB = "不适用";
    verdictColorB = t.muted;
    showB = true;
    diagText = "已过启动宽限且来源覆盖完整，但无启动或跳过记录。后续正常不替本次销账。";
    kvRows = [
      ["计划", fmtSGT(selectedSlot.at, "full")],
      ["宽限", `${selectedTask.raw.policy?.grace_s ?? 60}s · 已超时`],
      ["覆盖", selectedSlot.meta?.coverageNote ?? "来源完整覆盖"],
      ["来源", `${selectedTask.sourceLabel} · ${selectedTask.raw.native_id}`],
      ["负责人", selectedTask.raw.owner ?? "未登记"],
    ];
  } else if (selectedSlot?.kind === "lost") {
    verdictLabelA = "采集";
    verdictTitleA = "采集缺口 · 暂无数据";
    verdictColorA = t.muted;
    diagText = "缺少该时段覆盖证据，不计漏跑且中断前序异常的恢复计数。";
    kvRows = [
      ["计划", fmtSGT(selectedSlot.at, "full")],
      ["缺失区间", selectedSlot.meta?.gapSpan ?? "未知"],
      ["最后采集", fmtSGT(selectedSlot.meta?.lastTrustedAt, "hms")],
      ["来源", `${selectedTask.sourceLabel} · ${selectedTask.raw.native_id}`],
      ["负责人", selectedTask.raw.owner ?? "未登记"],
    ];
  } else {
    verdictLabelA = "计划";
    verdictTitleA = selectedSlot
      ? selectedSlot.kind === "none"
        ? "该时刻不调度"
        : "未来计划时刻"
      : lookupLabel(PLAN_LABELS, selectedTask.raw.plan);
    verdictColorA = selectedTask.raw.plan === "ended" ? t.warning : t.muted;
    const emptyPlanCopy: Readonly<Record<string, string>> = {
      ended: "计划已结束且无运行记录，需核查原因。",
      paused: "当前处于暂停态且尚无历史运行记录。",
      disabled: "计划已停用且尚无历史运行记录。",
      active: "计划已启用但尚无运行记录，请核对调度器状态。",
      unknown: "计划状态未知且尚无运行记录。",
    };
    diagText =
      selectedSlot?.kind === "none"
        ? `任务周期为「${selectedTask.cadenceLabel}」，该时刻不在计划内。`
        : selectedSlot?.kind === "later"
          ? "尚未到达计划触发时间。"
          : emptyPlanCopy[selectedTask.raw.plan] ?? "尚无运行记录。";
    kvRows = [
      ["周期", selectedTask.cadenceLabel],
      ["时区", selectedTask.raw.trigger.tz],
      ["下次计划", fmtSGT(selectedTask.raw.next_at, "full")],
      ["来源", `${selectedTask.sourceLabel} · ${selectedTask.raw.native_id}`],
      ["负责人", selectedTask.raw.owner ?? "未登记"],
    ];
  }

  const stepAnalysis =
    selectedTask.raw.steps && selectedTask.raw.steps.length > 0
      ? analyzeSteps(selectedTask.raw, selectedRun)
      : null;

  const sortedIncidents = [...selectedTask.taskIncidents].sort((a, b) => {
    const ar = selectedSlot && selectedSlot.incidentIds.includes(a.id) ? 0 : 1;
    const br = selectedSlot && selectedSlot.incidentIds.includes(b.id) ? 0 : 1;
    const ord: Readonly<Record<string, number>> = { 待核对: 0, 观察中: 1, 已恢复: 2 };
    return ar - br || (ord[a.status] ?? 9) - (ord[b.status] ?? 9);
  });

  const allHistory = buildHistoryEntries(selectedTask);
  const filteredHistory = ui.histOnlyFail
    ? allHistory.filter((entry) => ["fail", "timeout", "miss", "warn", "lost"].includes(entry.kind))
    : allHistory;
  const pageSize = 6;
  const totalPages = Math.max(1, Math.ceil(filteredHistory.length / pageSize));
  const safePage = Math.min(ui.histPage, totalPages - 1);
  const historySlice = filteredHistory.slice(safePage * pageSize, (safePage + 1) * pageSize);

  const policy = selectedTask.raw.policy;
  const policyRows: (readonly [string, string])[] = policy
    ? [
        ["触发", `${selectedTask.raw.trigger.type} · ${selectedTask.raw.trigger.value}`],
        ["时区", selectedTask.raw.trigger.tz],
        ["权限", lookupLabel(ACCESS_LABELS, policy.access)],
        ["超时/宽限", `${policy.timeout_s}s / ${policy.grace_s}s`],
        ["尝试/重叠", `${policy.max_attempts} 次 / ${lookupLabel(OVERLAP_LABELS, policy.overlap)}`],
        [
          "漏跑/去重",
          `${lookupLabel(MISFIRE_LABELS, policy.misfire)} / ${lookupLabel(DEDUPE_LABELS, policy.dedupe_by)}`,
        ],
        ["通知/冷却", `${lookupLabel(NOTIFY_LABELS, policy.notify)} / ${fmtSecShort(policy.cooldown_s)}`],
      ]
    : [
        ["触发", `${selectedTask.raw.trigger.type} · ${selectedTask.raw.trigger.value}`],
        ["时区", selectedTask.raw.trigger.tz],
        ["模式", "observed（只读观察，未声明统一策略）"],
      ];

  const runMeta = resolveScriptRunMeta(scriptMeta, selectedRun);
  const escalatedAgentId = resolveEscalatedAgentId(scriptMeta, runMeta);
  const confirmingDelete = Boolean(scriptMeta && confirmDeleteId === scriptMeta.config.id);
  const scriptBusy = Boolean(scriptBusyAction);

  const scriptCommandText = scriptMeta
    ? [scriptMeta.config.command, ...scriptMeta.config.args].join(" ")
    : "";
  const scriptBotId = scriptMeta?.config.escalation.botId;
  const scriptBotLabel = scheduleBotLabel(scriptBotId, botNameMap);
  const deliveredBot = runMeta?.escalatedAgentId ? runMeta.escalatedBotId : scriptMeta?.escalationState.lastEscalatedBotId;
  const scriptInfoRows: (readonly [string, string])[] = scriptMeta
    ? [
        ["命令", scriptCommandText],
        ["工作目录", scriptMeta.config.cwd],
        ["输出模式", lookupLabel(SCRIPT_OUTPUT_MODE_LABELS, scriptMeta.config.outputMode)],
        ["连续恢复", `连续 ${scriptMeta.config.recoveryThreshold} 轮正常确认`],
        [
          "异常唤醒",
          scriptMeta.config.escalation.kind === "bot"
            ? `${scriptBotLabel} · ${lookupLabel(SCRIPT_ESCALATION_SESSION_MODE_LABELS, resolveScriptEscalationSessionMode(scriptMeta.config.escalation))} · 冷却 ${fmtSecShort(scriptMeta.config.policy.cooldown_s)}${scriptMeta.config.escalation.notifyDesktop ? " · 桌面通知" : ""}`
            : `仅记录不唤醒${scriptMeta.config.escalation.notifyDesktop ? " · 桌面通知" : ""}`,
        ],
      ]
    : [];

  return (
    <ScrollView
      style={{
        flex: 1,
        backgroundColor: t.surface0,
        borderLeftWidth: compact ? stroke.none : stroke.thin,
        borderColor: t.border,
      }}
      contentContainerStyle={{ paddingBottom: space.xl }}
    >
      {compact && ui.fromIncidentId && onReturnToIncidents ? (
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
            paddingHorizontal: space.md,
            paddingVertical: space.xs,
            backgroundColor: t.accentSoft,
            borderBottomWidth: stroke.thin,
            borderColor: t.border,
          }}
        >
          <Button
            theme={theme}
            size="sm"
            variant="ghost"
            icon="ArrowLeft"
            label="返回异常事件"
            minTargetSize={compactTarget}
            onPress={onReturnToIncidents}
          />
          <Text style={{ fontSize: font.small, color: t.muted }}>已定位到该轮</Text>
        </View>
      ) : null}

      <Section t={t}>
        <View style={row}>
          <Text selectable style={{ flexShrink: 1, fontSize: font.title, fontWeight: "700", color: t.foreground }}>
            {selectedTask.raw.title}
          </Text>
          <Badge theme={theme} label={selectedTask.sourceLabel} color={colors.violet} />
        </View>
        <Text selectable style={{ fontSize: font.small, color: t.muted, fontFamily: MONO }}>
          {selectedTask.raw.id}
        </Text>

        {selectedSlot ? (
          <View
            style={{
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "space-between",
              backgroundColor: t.surface2,
              borderRadius: radius.small,
              padding: 2,
              marginTop: space.xs,
            }}
          >
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="上一轮"
              accessibilityState={{ disabled: !prevSlot }}
              disabled={!prevSlot}
              onPress={() => prevSlot && onStepSlot(prevSlot.slotKey)}
              style={({ pressed }) => ({
                minWidth: touchMin,
                minHeight: touchMin,
                alignItems: "center",
                justifyContent: "center",
                borderRadius: radius.small,
                opacity: !prevSlot ? 0.35 : pressed ? 0.7 : 1,
              })}
            >
              <Icon name="ChevronLeft" size={16} color={t.foreground} />
            </Pressable>
            <Text
              numberOfLines={1}
              style={{
                fontSize: font.small,
                fontWeight: "600",
                color: t.foreground,
                fontFamily: MONO,
                fontVariant: ["tabular-nums"],
              }}
            >
              {fmtSmartTime(selectedSlot.at, vm.asOf, true)}
              {selectedRun ? ` · #${selectedRun.attempt}` : ""}
            </Text>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="下一轮"
              accessibilityState={{ disabled: !nextSlot }}
              disabled={!nextSlot}
              onPress={() => nextSlot && onStepSlot(nextSlot.slotKey)}
              style={({ pressed }) => ({
                minWidth: touchMin,
                minHeight: touchMin,
                alignItems: "center",
                justifyContent: "center",
                borderRadius: radius.small,
                opacity: !nextSlot ? 0.35 : pressed ? 0.7 : 1,
              })}
            >
              <Icon name="ChevronRight" size={16} color={t.foreground} />
            </Pressable>
          </View>
        ) : null}

        {selectedSlot && selectedSlot.attempts.length > 1 ? (
          <View style={{ ...row, gap: space.xs }}>
            <Text style={{ fontSize: font.small, color: t.muted }}>尝试：</Text>
            {selectedSlot.attempts.map((attemptRun) => {
              const active = selectedRun?.attempt === attemptRun.attempt;
              return (
                <Pressable
                  key={attemptRun.attempt}
                  accessibilityRole="button"
                  accessibilityLabel={`尝试 #${attemptRun.attempt} ${lookupLabel(STATE_LABELS, attemptRun.state)}`}
                  accessibilityState={{ selected: active }}
                  onPress={() => onPickAttempt(attemptRun.attempt)}
                  style={({ pressed }) => ({
                    minHeight: compact ? 44 : 26,
                    paddingHorizontal: space.sm,
                    alignItems: "center",
                    justifyContent: "center",
                    borderRadius: radius.small,
                    borderWidth: stroke.thin,
                    borderColor: active ? t.accent : t.border,
                    backgroundColor: active ? t.accentSoft : pressed ? t.surface2 : t.surface0,
                  })}
                >
                  <Text
                    style={{
                      fontSize: font.small,
                      fontWeight: active ? "600" : "400",
                      color: active ? t.accent : t.foreground,
                      fontFamily: MONO,
                    }}
                  >
                    #{attemptRun.attempt} {lookupLabel(STATE_LABELS, attemptRun.state)}
                  </Text>
                </Pressable>
              );
            })}
          </View>
        ) : null}

        <View style={{ ...row, gap: space.md, marginTop: space.xs }}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 5 }}>
            <Text style={{ fontSize: font.small, color: t.muted }}>{verdictLabelA}</Text>
            <StatusMiniDot color={verdictColorA} />
            <Text style={{ fontSize: font.small, fontWeight: "600", color: t.foreground }}>
              {verdictTitleA}
            </Text>
          </View>
          {showB ? (
            <View style={{ flexDirection: "row", alignItems: "center", gap: 5 }}>
              <Text style={{ fontSize: font.small, color: t.muted }}>{verdictLabelB}</Text>
              <StatusMiniDot color={verdictColorB} />
              <Text style={{ fontSize: font.small, fontWeight: "600", color: t.foreground }}>
                {verdictTitleB}
              </Text>
            </View>
          ) : null}
          {isAnnotated ? <QuietTag t={t} label="人工核读" tone="warning" /> : null}
        </View>

        <Text selectable style={{ fontSize: font.small, color: t.muted, lineHeight: 19 }}>
          {diagText}
        </Text>

        {selectedTask.issues.length > 0 ? (
          <Text style={{ fontSize: font.small, color: t.warning, lineHeight: 17 }}>
            关注项：{selectedTask.issues.join(" · ")}
          </Text>
        ) : null}

        {scriptMeta ? (
          <View style={{ gap: space.sm, paddingTop: space.xs }}>
            <View style={{ ...row, gap: space.xs }}>
              <Button
                theme={theme}
                size="sm"
                icon={scriptMeta.config.plan === "active" ? "Pause" : "Play"}
                label={scriptMeta.config.plan === "active" ? "暂停" : "启用"}
                busy={scriptBusyAction === "toggle"}
                showBusyIndicator
                disabled={scriptBusy}
                minTargetSize={compactTarget}
                onPress={() =>
                  onToggleScriptPlan?.(
                    scriptMeta.config.id,
                    scriptMeta.config.plan === "active" ? "paused" : "active",
                  )
                }
              />
              <Button
                theme={theme}
                size="sm"
                icon="PlayCircle"
                label="试跑"
                accessibilityLabel="立即试跑脚本（仅抑制自动唤 Bot）"
                busy={scriptBusyAction === "run"}
                showBusyIndicator
                disabled={scriptBusy}
                minTargetSize={compactTarget}
                onPress={() => onRunScriptNow?.(scriptMeta.config.id)}
              />
              <Button
                theme={theme}
                size="sm"
                icon="Pencil"
                label="编辑"
                disabled={scriptBusy}
                minTargetSize={compactTarget}
                onPress={() => onEditScript?.(scriptMeta.config)}
              />
              <Button
                theme={theme}
                size="sm"
                variant="danger"
                icon="Trash2"
                label="删除"
                disabled={scriptBusy}
                minTargetSize={compactTarget}
                onPress={() => setConfirmDeleteId(scriptMeta.config.id)}
              />
            </View>

            <Text style={{ fontSize: font.small, color: t.muted, lineHeight: 16 }}>
              试跑将立即执行脚本（仅抑制自动唤 Bot，不屏蔽脚本自身副作用）。
            </Text>

            {confirmingDelete ? (
              <ConfirmBar
                theme={theme}
                message={`确认删除脚本定时「${scriptMeta.config.title}」及运行记录？此操作不可撤销。`}
                label="确认删除"
                disabled={scriptBusyAction === "delete"}
                onCancel={() => setConfirmDeleteId(null)}
                onConfirm={() => {
                  setConfirmDeleteId(null);
                  onDeleteScript?.(scriptMeta.config.id);
                }}
              />
            ) : null}
          </View>
        ) : null}
      </Section>

      {scriptMeta && (runMeta || escalatedAgentId) ? (
        <Section t={t} title="脚本执行与异常唤醒">
          {runMeta?.summary ? (
            <Text selectable style={{ fontSize: font.small, color: t.foreground, lineHeight: 19 }}>
              {runMeta.summary}
            </Text>
          ) : null}
          <KvList
            t={t}
            rows={[
              ...(runMeta
                ? ([
                    ["退出码", runMeta.exitCode === null ? "无（超时或未启动）" : String(runMeta.exitCode)],
                    ["脚本耗时", `${runMeta.durationMs} ms`],
                  ] as const)
                : []),
              ...(runMeta?.escalationKind
                ? ([["唤醒事件", lookupLabel(SCRIPT_ESCALATION_EVENT_LABELS, runMeta.escalationKind)]] as const)
                : []),
              ...(escalatedAgentId && deliveredBot && deliveredBot !== scriptBotId
                ? ([["排查会话所属 Bot", scheduleBotLabel(deliveredBot, botNameMap)]] as const)
                : []),
              ...(runMeta?.escalationStatus
                ? ([["唤醒结果", lookupLabel(SCRIPT_ESCALATION_STATUS_LABELS, runMeta.escalationStatus)]] as const)
                : []),
            ]}
            monoValue
          />
          {escalatedAgentId ? (
            <View style={{ alignItems: "flex-start", paddingTop: space.xs }}>
              <Button
                theme={theme}
                size="sm"
                variant="secondary"
                icon="ArrowUpRight"
                label="打开排查会话"
                minTargetSize={compactTarget}
                onPress={() => onOpenEscalatedAgent?.(escalatedAgentId)}
              />
            </View>
          ) : null}
        </Section>
      ) : null}

      {scriptMeta ? (
        <Section t={t} title="脚本与唤醒配置">
          <KvList t={t} rows={scriptInfoRows} monoValue />
        </Section>
      ) : null}

      <Section t={t} title="本轮信息">
        <KvList t={t} rows={kvRows} />
      </Section>

      {stepAnalysis ? (
        <Section t={t} title="执行步骤">
          <View style={{ gap: space.sm }}>
            {stepAnalysis.items.map((item) => {
              const isBad = item.state === "failed" || item.state === "timeout";
              const iconName =
                item.state === "succeeded"
                  ? "Check"
                  : isBad
                    ? "X"
                    : item.state === "skipped"
                      ? "CornerUpLeft"
                      : "Clock";
              const iconColor =
                item.state === "succeeded" ? t.success : isBad ? t.danger : t.muted;

              return (
                <View key={item.def.id} style={{ gap: 2 }}>
                  <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs }}>
                    <Icon name={iconName} size={13} color={iconColor} />
                    <Text
                      numberOfLines={1}
                      style={{
                        flex: 1,
                        fontSize: font.small,
                        fontWeight: "500",
                        color: t.foreground,
                      }}
                    >
                      {item.def.title}
                    </Text>
                    <Text
                      style={{
                        fontSize: font.small,
                        fontWeight: isBad ? "600" : "400",
                        color: isBad ? t.danger : t.muted,
                      }}
                    >
                      {item.statusLabel}
                    </Text>
                  </View>
                  {item.depNames.length > 0 ? (
                    <Text style={{ fontSize: font.small, color: t.muted, paddingLeft: 18 }}>
                      依赖：{item.depNames.join("、")}
                    </Text>
                  ) : null}
                  {item.sr?.code ? (
                    <Text
                      selectable
                      style={{
                        fontSize: font.small,
                        color: isBad ? t.danger : t.muted,
                        paddingLeft: 18,
                        fontFamily: MONO,
                      }}
                    >
                      {item.sr.code} · {lookupLabel(CODE_LABELS, item.sr.code)}
                    </Text>
                  ) : null}
                  {item.isDownstreamSkipped ? (
                    <Text style={{ fontSize: font.small, color: t.muted, paddingLeft: 18 }}>
                      上游失败跳过，未推断成功
                    </Text>
                  ) : null}
                </View>
              );
            })}
          </View>
        </Section>
      ) : null}

      {sortedIncidents.length > 0 ? (
        <Section t={t} title="关联异常" trailing="点节点切轮">
          <View style={{ gap: space.md }}>
            {sortedIncidents.slice(0, 3).map((inc) => {
              const statusTone = incidentStatusTone(inc.status);
              const statusColor =
                statusTone === "danger"
                  ? t.danger
                  : statusTone === "warning"
                    ? t.warning
                    : t.success;
              const span = inc.recoveredAt ? ` · ${fmtSpanMin(inc.firstAt, inc.recoveredAt)}恢复` : "";
              const compactEvents =
                inc.events.length <= 8
                  ? inc.events.map((ev, idx) => ({ kind: "event" as const, key: `${inc.id}:${idx}`, ev }))
                  : [
                      { kind: "event" as const, key: `${inc.id}:0`, ev: inc.events[0]! },
                      {
                        kind: "ellipsis" as const,
                        key: `${inc.id}:mid`,
                        count: inc.events.length - 6,
                      },
                      ...inc.events.slice(-5).map((ev, idx) => ({
                        kind: "event" as const,
                        key: `${inc.id}:tail:${idx}`,
                        ev,
                      })),
                    ];

              return (
                <View key={inc.id} style={{ gap: space.xs }}>
                  <View
                    style={{
                      flexDirection: "row",
                      alignItems: "center",
                      justifyContent: "space-between",
                      gap: space.sm,
                    }}
                  >
                    <Text
                      numberOfLines={1}
                      style={{ flex: 1, fontSize: font.small, fontWeight: "600", color: t.foreground }}
                    >
                      {inc.reason}
                      {span}
                    </Text>
                    <Text style={{ fontSize: font.small, fontWeight: "600", color: statusColor }}>
                      {inc.status}
                    </Text>
                  </View>
                  {inc.recoveryNote ? (
                    <Text style={{ fontSize: font.small, color: t.muted }}>{inc.recoveryNote}</Text>
                  ) : null}
                  <View style={{ gap: 4 }}>
                    {compactEvents.map((entry) => {
                      if (entry.kind === "ellipsis") {
                        return (
                          <Text
                            key={entry.key}
                            style={{ fontSize: font.small, color: t.muted, paddingHorizontal: space.xs }}
                          >
                            … 其余 {entry.count} 轮同类异常
                          </Text>
                        );
                      }
                      const { ev } = entry;
                      const isCurrent = Boolean(
                        selectedSlot &&
                          ev.slotKey === selectedSlot.slotKey &&
                          (!ev.attempt || !selectedRun || ev.attempt === selectedRun.attempt),
                      );
                      const disabled = !ev.slotKey;
                      const evTimeText = ev.at
                        ? fmtSmartTime(ev.at, vm.asOf, vm.datasetKind !== "demo")
                        : "尚无历史可信快照";
                      return (
                        <Pressable
                          key={entry.key}
                          accessibilityRole="button"
                          accessibilityLabel={`${evTimeText} ${ev.action}`}
                          accessibilityState={{ selected: isCurrent, disabled }}
                          disabled={disabled}
                          onPress={() => ev.slotKey && onStepSlot(ev.slotKey, ev.attempt)}
                          style={({ pressed }) => ({
                            flexDirection: "row",
                            alignItems: "center",
                            justifyContent: "space-between",
                            gap: space.sm,
                            minHeight: compact ? 44 : 28,
                            paddingHorizontal: space.sm,
                            borderRadius: radius.small,
                            backgroundColor: isCurrent
                              ? t.accentSoft
                              : pressed && !disabled
                                ? t.surface2
                                : "transparent",
                          })}
                        >
                          <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flex: 1 }}>
                            <StatusMiniDot color={eventToneColor(t, ev.tone)} />
                            <Text
                              style={{
                                fontSize: font.small,
                                color: isCurrent ? t.accent : t.muted,
                                fontFamily: MONO,
                                fontVariant: ["tabular-nums"],
                              }}
                            >
                              {evTimeText}
                            </Text>
                            <Text
                              numberOfLines={1}
                              style={{
                                flex: 1,
                                fontSize: font.small,
                                color: isCurrent ? t.accent : t.foreground,
                                fontWeight: isCurrent ? "600" : "400",
                              }}
                            >
                              {ev.action}
                            </Text>
                          </View>
                        </Pressable>
                      );
                    })}
                  </View>
                </View>
              );
            })}
          </View>
        </Section>
      ) : null}

      {allHistory.length > 0 ? (
        <View style={{ borderBottomWidth: stroke.thin, borderColor: t.border }}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={`运行历史 ${allHistory.length} 条`}
            accessibilityState={{ expanded: ui.histOpen }}
            onPress={onToggleHistOpen}
            style={({ pressed }) => ({
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "space-between",
              minHeight: compact ? 44 : 38,
              paddingHorizontal: space.md,
              backgroundColor: pressed ? t.surface2 : "transparent",
            })}
          >
            <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs }}>
              <Icon name={ui.histOpen ? "ChevronDown" : "ChevronRight"} size={14} color={t.muted} />
              <Text style={{ fontSize: font.small, fontWeight: "600", color: t.foreground }}>
                运行历史
              </Text>
            </View>
            <Text style={{ fontSize: font.small, color: t.muted, fontVariant: ["tabular-nums"] }}>
              {allHistory.length} 条
            </Text>
          </Pressable>

          {ui.histOpen ? (
            <View style={{ paddingHorizontal: space.md, paddingBottom: space.md, gap: space.sm }}>
              <Pressable
                accessibilityRole="checkbox"
                accessibilityLabel="仅看异常与失败"
                accessibilityState={{ checked: ui.histOnlyFail }}
                onPress={onToggleHistOnlyFail}
                style={({ pressed }) => ({
                  flexDirection: "row",
                  alignItems: "center",
                  gap: space.xs,
                  minHeight: compact ? 44 : 28,
                  alignSelf: "flex-start",
                  opacity: pressed ? 0.7 : 1,
                })}
              >
                <View
                  style={{
                    width: 15,
                    height: 15,
                    borderRadius: 4,
                    borderWidth: stroke.thin,
                    borderColor: ui.histOnlyFail ? t.accent : t.border,
                    backgroundColor: ui.histOnlyFail ? t.accent : "transparent",
                    alignItems: "center",
                    justifyContent: "center",
                  }}
                >
                  {ui.histOnlyFail ? <Icon name="Check" size={11} color={t.accentForeground} /> : null}
                </View>
                <Text style={{ fontSize: font.small, color: t.muted }}>仅看异常与失败</Text>
              </Pressable>

              {historySlice.length === 0 ? (
                <Text style={{ fontSize: font.small, color: t.muted, paddingVertical: space.xs }}>
                  无匹配记录
                </Text>
              ) : (
                <View style={{ gap: 2 }}>
                  {historySlice.map((entry) => {
                    const isCur = Boolean(
                      selectedSlot &&
                        entry.slotKey === selectedSlot.slotKey &&
                        (!entry.attempt || !selectedRun || entry.attempt === selectedRun.attempt),
                    );
                    return (
                      <Pressable
                        key={entry.key}
                        accessibilityRole="button"
                        accessibilityLabel={`${fmtSGT(entry.at, "mdhm")} ${shortSlotKindLabel(entry.kind)}`}
                        accessibilityState={{ selected: isCur }}
                        onPress={() => onStepSlot(entry.slotKey, entry.attempt)}
                        style={({ pressed }) => ({
                          flexDirection: "row",
                          alignItems: "center",
                          justifyContent: "space-between",
                          gap: space.sm,
                          minHeight: compact ? 44 : 30,
                          paddingHorizontal: space.sm,
                          borderRadius: radius.small,
                          backgroundColor: isCur ? t.accentSoft : pressed ? t.surface2 : "transparent",
                        })}
                      >
                        <Text
                          style={{
                            fontSize: font.small,
                            color: isCur ? t.accent : t.muted,
                            fontFamily: MONO,
                            fontVariant: ["tabular-nums"],
                          }}
                        >
                          {fmtSGT(entry.at, "mdhm")}
                          {entry.multi ? ` #${entry.attempt}` : ""}
                        </Text>
                        <Text
                          numberOfLines={1}
                          style={{
                            flex: 1,
                            fontSize: font.small,
                            color: isCur ? t.accent : t.foreground,
                          }}
                        >
                          {shortSlotKindLabel(entry.kind)}
                        </Text>
                        <Text
                          style={{
                            fontSize: font.small,
                            color: t.muted,
                            fontFamily: MONO,
                            fontVariant: ["tabular-nums"],
                          }}
                        >
                          {entry.run ? fmtDuration(entry.run.started_at, entry.run.ended_at) : "—"}
                        </Text>
                      </Pressable>
                    );
                  })}
                </View>
              )}

              {totalPages > 1 ? (
                <View
                  style={{
                    flexDirection: "row",
                    alignItems: "center",
                    justifyContent: "space-between",
                    paddingTop: space.xs,
                  }}
                >
                  <Button
                    theme={theme}
                    size="sm"
                    label="上一页"
                    minTargetSize={compactTarget}
                    disabled={safePage === 0}
                    onPress={() => onChangeHistPage(-1, totalPages)}
                  />
                  <Text style={{ fontSize: font.small, color: t.muted, fontVariant: ["tabular-nums"] }}>
                    {safePage + 1} / {totalPages}
                  </Text>
                  <Button
                    theme={theme}
                    size="sm"
                    label="下一页"
                    minTargetSize={compactTarget}
                    disabled={safePage >= totalPages - 1}
                    onPress={() => onChangeHistPage(1, totalPages)}
                  />
                </View>
              ) : null}
            </View>
          ) : null}
        </View>
      ) : null}

      <View style={{ borderBottomWidth: stroke.thin, borderColor: t.border }}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="触发与策略"
          accessibilityState={{ expanded: ui.policyOpen }}
          onPress={onTogglePolicyOpen}
          style={({ pressed }) => ({
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
            minHeight: compact ? 44 : 38,
            paddingHorizontal: space.md,
            backgroundColor: pressed ? t.surface2 : "transparent",
          })}
        >
          <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs }}>
            <Icon name={ui.policyOpen ? "ChevronDown" : "ChevronRight"} size={14} color={t.muted} />
            <Text style={{ fontSize: font.small, fontWeight: "600", color: t.foreground }}>
              触发与策略
            </Text>
          </View>
          <Text style={{ fontSize: font.small, color: t.muted }}>
            {policy ? lookupLabel(ACCESS_LABELS, policy.access) : "只读观察"}
          </Text>
        </Pressable>

        {ui.policyOpen ? (
          <View style={{ paddingHorizontal: space.md, paddingBottom: space.md }}>
            <KvList t={t} rows={policyRows} monoValue />
          </View>
        ) : null}
      </View>
    </ScrollView>
  );
}

function IncidentInspectorBody({
  theme,
  t,
  vm,
  inc,
  compact,
  onLocateIncident,
}: {
  theme: PluginTheme;
  t: ScheduleUiTokens;
  vm: ScheduleViewModel;
  inc: ScheduleIncident | null;
  compact: boolean;
  onLocateIncident(
    incidentId: string,
    taskId: string,
    slotKey: string | null,
    attempt: number | null,
  ): void;
}) {
  const compactTarget = compact ? 44 : undefined;

  if (!inc) {
    return (
      <View
        style={{
          flex: 1,
          alignItems: "center",
          justifyContent: "center",
          padding: space.xl,
          backgroundColor: t.surface0,
        }}
      >
        <Text style={{ fontSize: font.small, color: t.muted }}>暂无选中异常事件</Text>
      </View>
    );
  }

  const ruleText =
    inc.recoveryNote
      ? `${inc.recoveryNote}。需先在任务规范中明确恢复阈值与业务对象规则，再由原系统确认关闭。`
      : ({
          miss: "漏跑按原计划时刻独立建档，后续正常绝不自动销账，须人工核对或关联补跑记录。",
          warn: "同类业务异常按 (任务, 类别, 原因码) 合并；仅连续 2 轮明确「执行成功+业务正常」才确认恢复，非正常或未知证据重置计数。",
          fail: "同类执行失败合并追踪；仅连续 2 轮执行成功确认恢复，跳过/缺采/失败重置计数。",
          lost: "采集缺口独立记录，不计漏跑；连续 2 轮恢复可信采集后关闭。",
          plan: "计划级关注项（结束无记录、缺下次时间或计划时间已过），需核对原调度器状态。",
        }[inc.category] ?? "");

  const statusTone = incidentStatusTone(inc.status);
  const statusColor =
    statusTone === "danger" ? t.danger : statusTone === "warning" ? t.warning : t.success;
  const hitDetail =
    inc.hitCount > 1 && inc.hitCount !== inc.streakCount
      ? `累计 ${inc.hitCount} 轮（当前连续 ${inc.streakCount} 轮）`
      : `${inc.hitCount} 轮`;
  const isStaticSnap = vm.datasetKind !== "live" && vm.datasetKind !== "stale";
  const fmtObserved = (iso: string | null) =>
    iso ? fmtSGT(iso, "full") : "尚无历史可信快照";
  const timeKv: (readonly [string, string])[] = inc.isObservedSnapshotTime
    ? isStaticSnap
      ? [["本次观察时间", fmtObserved(inc.firstAt)]]
      : [
          ["首次观察时间", fmtObserved(inc.firstAt)],
          ["最近观察时间", fmtObserved(inc.lastAt)],
        ]
    : [
        ["首次发现", fmtObserved(inc.firstAt)],
        ["最近异常", fmtObserved(inc.lastAt)],
      ];

  const kvRows: (readonly [string, string])[] = [
    ["状态", inc.status],
    ["类别", lookupLabel(CATEGORY_LABELS, inc.category)],
    ...timeKv,
    ["涉及轮数", hitDetail],
    [
      "恢复确认",
      inc.recoveredAt
        ? `${fmtSmartTime(inc.recoveredAt, vm.asOf, true)}（${fmtSpanMin(inc.firstAt, inc.recoveredAt)}）`
        : inc.recoveryNote ?? inc.status,
    ],
    ...(inc.code ? ([["原因码", inc.code]] as const) : []),
  ];

  return (
    <ScrollView
      style={{
        flex: 1,
        backgroundColor: t.surface0,
        borderLeftWidth: compact ? stroke.none : stroke.thin,
        borderColor: t.border,
      }}
      contentContainerStyle={{ paddingBottom: space.xl }}
    >
      <Section t={t}>
        <Text selectable style={{ fontSize: font.title, fontWeight: "700", color: t.foreground }}>
          {inc.taskTitle}
        </Text>
        <Text selectable style={{ fontSize: font.small, color: t.muted }}>
          {inc.reason}
          {inc.isAnnotated ? " · 人工核读标注" : ""}
        </Text>
        <View style={{ ...row, gap: space.sm, marginTop: space.xs }}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
            <StatusMiniDot color={statusColor} />
            <Text style={{ fontSize: font.small, fontWeight: "600", color: statusColor }}>
              {inc.status}
            </Text>
          </View>
          <QuietTag t={t} label={lookupLabel(CATEGORY_LABELS, inc.category)} />
        </View>
      </Section>

      <Section t={t} title="异常档案">
        <KvList t={t} rows={kvRows} monoValue />
      </Section>

      <Section t={t} title="判定规则">
        <Text selectable style={{ fontSize: font.small, color: t.muted, lineHeight: 19 }}>
          {ruleText}
        </Text>
      </Section>

      <Section t={t} title="事件轨迹" trailing={`${inc.events.length} 节点`}>
        <View style={{ gap: 6 }}>
          {inc.events.map((ev, idx) => (
            <View
              key={`${inc.id}:ev:${idx}`}
              style={{
                flexDirection: "row",
                alignItems: "center",
                justifyContent: "space-between",
                gap: space.sm,
                minHeight: compact ? 44 : 30,
              }}
            >
              <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flex: 1 }}>
                <StatusMiniDot color={eventToneColor(t, ev.tone)} />
                <Text
                  style={{
                    fontSize: font.small,
                    color: t.muted,
                    fontFamily: MONO,
                    fontVariant: ["tabular-nums"],
                  }}
                >
                  {ev.at
                    ? fmtSmartTime(ev.at, vm.asOf, vm.datasetKind !== "demo")
                    : "尚无历史可信快照"}
                </Text>
                <Text numberOfLines={1} style={{ flex: 1, fontSize: font.small, color: t.foreground }}>
                  {ev.action}
                </Text>
              </View>
              <Button
                theme={theme}
                size="sm"
                variant="ghost"
                label={ev.slotKey ? "定位" : "查看任务"}
                icon="ArrowUpRight"
                minTargetSize={compactTarget}
                onPress={() => onLocateIncident(inc.id, inc.taskId, ev.slotKey, ev.attempt)}
              />
            </View>
          ))}
        </View>
      </Section>
    </ScrollView>
  );
}
