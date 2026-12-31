import type { PluginTheme } from "@getpaseo/plugin";
import { Icon, Modal, TextInput, copyText, useToast } from "@getpaseo/plugin/client/ui";
import { useMemo, useRef, useState } from "react";
import { Platform, Pressable, Text, View } from "react-native";
import type {
  ScheduleAccess,
  ScheduleDedupeBy,
  ScheduleMisfire,
  ScheduleNotify,
  ScheduleOverlap,
  ScheduleTriggerType,
  ScriptEscalationKind,
  ScriptEscalationSessionMode,
  ScriptOutputMode,
  ScriptScheduleConfig,
  ScriptSchedulePlan,
  ScriptScheduleUpsertInput,
} from "../../shared/schedules";
import {
  DEDUPE_LABELS,
  MISFIRE_LABELS,
  OVERLAP_LABELS,
  SCHEDULE_DRAFT_TEMPLATES,
  SCRIPT_ESCALATION_KIND_LABELS,
  SCRIPT_ESCALATION_SESSION_MODE_LABELS,
  SCRIPT_OUTPUT_MODE_LABELS,
  SOURCE_LABELS,
  SUPPORTED_TIMEZONES,
  lookupLabel,
  validateScheduleDraft,
  type ScheduleDraftFields,
  type ScheduleTemplateKey,
} from "../../shared/schedules-model";
import { Button, Notice, row } from "../ui/primitives";
import { createUiTokens, fieldStyle, font, radius, space, stroke } from "../ui/tokens";
import {
  SCRIPT_FORM_PRESETS,
  addDraftStep,
  addScriptFormArg,
  createDraftUiState,
  createScriptFormState,
  formatNextTriggersSummary,
  formatScriptNextTriggersSummary,
  moveDraftStep,
  removeDraftStep,
  removeScriptFormArg,
  restoreDraftWriteGuardrails,
  scriptFormStateFromConfig,
  updateDraftAccess,
  updateDraftTriggerType,
  updateScriptFormArg,
  validateScriptForm,
  type AvailableBotChoice,
  type ScheduleDraftUiState,
  type ScheduleUiTokens,
  type ScriptPresetKey,
  type ScriptScheduleFormState,
} from "./model";

const MONO = Platform.OS === "ios" ? "Menlo" : "monospace";

type SheetMode = "script" | "spec";

const SHEET_MODE_OPTIONS: readonly (readonly [SheetMode, string])[] = [
  ["script", "脚本定时"],
  ["spec", "规范草稿"],
];

const SCRIPT_PRESET_OPTIONS: readonly (readonly [ScriptPresetKey, string])[] = [
  ["json_check", SCRIPT_FORM_PRESETS.json_check.label],
  ["http_probe", SCRIPT_FORM_PRESETS.http_probe.label],
  ["custom", SCRIPT_FORM_PRESETS.custom.label],
];

const SCRIPT_TRIGGER_OPTIONS: readonly (readonly ["interval" | "cron", string])[] = [
  ["interval", "固定间隔"],
  ["cron", "Cron 日历"],
];

const SCRIPT_OUTPUT_OPTIONS: readonly (readonly [ScriptOutputMode, string])[] = [
  ["auto", SCRIPT_OUTPUT_MODE_LABELS.auto],
  ["json", SCRIPT_OUTPUT_MODE_LABELS.json],
  ["exit-code", SCRIPT_OUTPUT_MODE_LABELS["exit-code"]],
];

const SCRIPT_ESCALATION_OPTIONS: readonly (readonly [ScriptEscalationKind, string])[] = [
  ["none", SCRIPT_ESCALATION_KIND_LABELS.none],
  ["bot", SCRIPT_ESCALATION_KIND_LABELS.bot],
];

const SCRIPT_ESCALATION_SESSION_MODE_OPTIONS: readonly (readonly [ScriptEscalationSessionMode, string])[] = [
  ["new_thread_per_incident", SCRIPT_ESCALATION_SESSION_MODE_LABELS.new_thread_per_incident],
  ["dedicated_thread", SCRIPT_ESCALATION_SESSION_MODE_LABELS.dedicated_thread],
  ["reuse_active", SCRIPT_ESCALATION_SESSION_MODE_LABELS.reuse_active],
];

const SCRIPT_PLAN_OPTIONS: readonly (readonly [ScriptSchedulePlan, string])[] = [
  ["paused", "暂停（建议先试跑）"],
  ["active", "立即启用"],
];

const CRON_PRESETS: readonly (readonly [string, string])[] = [
  ["*/5 * * * *", "每 5 分"],
  ["0 */6 * * *", "每 6 时"],
  ["0 21 * * *", "每天 21:00"],
  ["30 16 * * 5", "周五 16:30"],
  ["0 10 1 * *", "每月 1 日"],
];

const TEMPLATE_OPTIONS: readonly (readonly [ScheduleTemplateKey, string])[] = [
  ["monitor", SCHEDULE_DRAFT_TEMPLATES.monitor.label],
  ["weekly", SCHEDULE_DRAFT_TEMPLATES.weekly.label],
  ["event", SCHEDULE_DRAFT_TEMPLATES.event.label],
  ["write", SCHEDULE_DRAFT_TEMPLATES.write.label],
];

const TRIGGER_OPTIONS: readonly (readonly [ScheduleTriggerType, string])[] = [
  ["interval", "间隔"],
  ["cron", "日历"],
  ["event", "事件"],
  ["once", "单次"],
  ["manual", "手动"],
];

const ACCESS_OPTIONS: readonly (readonly [ScheduleAccess, string])[] = [
  ["read", "只读"],
  ["draft", "草稿"],
  ["write", "外部写入"],
];

const UNIT_OPTIONS: readonly (readonly ["M" | "H" | "S", string])[] = [
  ["M", "分钟"],
  ["H", "小时"],
  ["S", "秒"],
];

const OVERLAP_OPTIONS: readonly (readonly [ScheduleOverlap, string])[] = [
  ["skip", "跳过"],
  ["queue", "排队"],
  ["parallel", "并行"],
];

const MISFIRE_OPTIONS: readonly (readonly [ScheduleMisfire, string])[] = [
  ["skip", "跳过"],
  ["latest", "仅最新"],
  ["review", "人工复核"],
];

const DEDUPE_OPTIONS: readonly (readonly [ScheduleDedupeBy, string])[] = [
  ["slot", "计划时刻"],
  ["event_id", "事件 ID"],
  ["business_key", "业务对象键"],
  ["run_id", "请求 ID"],
];

const NOTIFY_OPTIONS: readonly (readonly [ScheduleNotify, string])[] = [
  ["changes", "变化通知"],
  ["summary", "定期汇总"],
  ["silent", "静默"],
];

const SOURCE_OPTIONS = Object.entries(SOURCE_LABELS) as [string, string][];

function FieldRow({
  t,
  label,
  error,
  children,
}: {
  t: ScheduleUiTokens;
  label: string;
  error?: string;
  children: React.ReactNode;
}) {
  return (
    <View style={{ gap: space.xs }}>
      <Text style={{ fontSize: font.small, fontWeight: "600", color: t.foreground }}>{label}</Text>
      {children}
      {error ? (
        <Text accessibilityRole="alert" style={{ fontSize: 11, color: t.danger }}>
          {error}
        </Text>
      ) : null}
    </View>
  );
}

function DraftSegmented<T extends string>({
  theme,
  options,
  value,
  compact,
  onChange,
}: {
  theme: PluginTheme;
  options: readonly (readonly [T, string])[];
  value: T;
  compact: boolean;
  onChange(next: T): void;
}) {
  return (
    <View
      style={{
        ...row,
        gap: space.xs,
        maxWidth: "100%",
        backgroundColor: theme.colors.surface2,
        borderRadius: radius.medium,
        padding: 2,
      }}
    >
      {options.map(([id, label]) => (
        <Button
          key={id}
          theme={theme}
          label={label}
          size="sm"
          variant="ghost"
          minTargetSize={compact ? 44 : undefined}
          selected={value === id}
          onPress={() => onChange(id)}
        />
      ))}
    </View>
  );
}

function ChipRow<T extends string>({
  t,
  options,
  value,
  onChange,
  compact,
}: {
  t: ScheduleUiTokens;
  options: readonly (readonly [T, string])[];
  value: T;
  onChange(next: T): void;
  compact: boolean;
}) {
  return (
    <View style={{ ...row, gap: space.xs }}>
      {options.map(([optValue, label]) => {
        const selected = optValue === value;
        return (
          <Pressable
            key={optValue}
            accessibilityRole="button"
            accessibilityLabel={label}
            accessibilityState={{ selected }}
            onPress={() => onChange(optValue)}
            style={({ pressed }) => ({
              minHeight: compact ? 44 : 30,
              paddingHorizontal: space.sm,
              alignItems: "center",
              justifyContent: "center",
              borderRadius: radius.small,
              borderWidth: stroke.thin,
              borderColor: selected ? t.accent : t.border,
              backgroundColor: selected ? t.accentSoft : pressed ? t.surface2 : t.surface0,
            })}
          >
            <Text
              style={{
                fontSize: font.small,
                fontWeight: selected ? "600" : "400",
                color: selected ? t.accent : t.foreground,
              }}
            >
              {label}
            </Text>
          </Pressable>
        );
      })}
    </View>
  );
}

export function DraftSheetModal({
  theme,
  open,
  compact,
  editingConfig = null,
  availableBots = [],
  submitting = false,
  submitError = null,
  onSubmitScript,
  onClose,
}: {
  theme: PluginTheme;
  open: boolean;
  compact: boolean;
  editingConfig?: ScriptScheduleConfig | null;
  availableBots?: readonly AvailableBotChoice[];
  submitting?: boolean;
  submitError?: string | null;
  onSubmitScript?(input: ScriptScheduleUpsertInput): void;
  onClose(): void;
}) {
  const isEditing = Boolean(editingConfig);
  const [mode, setMode] = useState<SheetMode>("script");
  const [scriptForm, setScriptForm] = useState<ScriptScheduleFormState>(() =>
    editingConfig ? scriptFormStateFromConfig(editingConfig) : createScriptFormState("json_check"),
  );
  const [draft, setDraft] = useState<ScheduleDraftUiState>(() => createDraftUiState("monitor"));
  const [manualCopyText, setManualCopyText] = useState<string | null>(null);
  const draftVersionRef = useRef(0);
  const copyReqRef = useRef(0);
  const toast = useToast();
  const t = createUiTokens(theme);
  const inputBase = fieldStyle(theme);
  const compactTarget = compact ? 44 : undefined;

  const effectiveMode: SheetMode = isEditing ? "script" : mode;
  const scriptValidation = useMemo(() => validateScriptForm(scriptForm), [scriptForm]);
  const scriptSummary = useMemo(
    () => formatScriptNextTriggersSummary(scriptValidation, scriptForm.triggerType),
    [scriptValidation, scriptForm.triggerType],
  );

  const validation = useMemo(() => validateScheduleDraft(draft.fields), [draft.fields]);
  const summary = useMemo(() => formatNextTriggersSummary(validation), [validation]);
  const errorMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const err of validation.errors) {
      if (!map.has(err.fid)) map.set(err.fid, err.msg);
    }
    return map;
  }, [validation.errors]);

  const stepErrors = validation.errors.filter(
    (e) => e.fid === "sf-steps" || e.fid.startsWith("sf-st-"),
  );
  const advErrors = validation.errors.filter((e) => e.inAdv).length;
  const f = draft.fields;
  const stepSummary =
    f.steps.length > 0 ? f.steps.map((s) => s.title).join(" → ") : "无步骤";
  const policySummary = `${f.timeout_s}s 超时 · ${f.max_attempts} 次 · 重叠${lookupLabel(OVERLAP_LABELS, f.overlap)} · 漏跑${lookupLabel(MISFIRE_LABELS, f.misfire)} · ${lookupLabel(DEDUPE_LABELS, f.dedupe_by)}`;

  const mutateDraft = (updater: (prev: ScheduleDraftUiState) => ScheduleDraftUiState) => {
    draftVersionRef.current += 1;
    setManualCopyText(null);
    setDraft(updater);
  };

  const patchFields = (patch: Partial<ScheduleDraftFields>) => {
    mutateDraft((prev) => ({ ...prev, fields: { ...prev.fields, ...patch } }));
  };

  const patchScript = (patch: Partial<ScriptScheduleFormState>) => {
    setScriptForm((prev) => ({ ...prev, ...patch }));
  };

  const handleClose = () => {
    draftVersionRef.current += 1;
    copyReqRef.current += 1;
    setManualCopyText(null);
    onClose();
  };

  const handleCopy = (content: string | null, label: string) => {
    if (!content || !validation.schemaOk) return;
    const capturedDraftVer = draftVersionRef.current;
    const capturedCopyReq = ++copyReqRef.current;
    setManualCopyText(null);
    void copyText(content).then(
      () => {
        if (
          draftVersionRef.current !== capturedDraftVer ||
          copyReqRef.current !== capturedCopyReq
        ) {
          return;
        }
        toast.show(`已复制${label}`, { variant: "success" });
      },
      () => {
        if (
          draftVersionRef.current !== capturedDraftVer ||
          copyReqRef.current !== capturedCopyReq
        ) {
          return;
        }
        setManualCopyText(content);
        toast.show("剪贴板不可用，请在下方选中复制。", { variant: "warning" });
      },
    );
  };

  const borderFor = (fid: string) => (errorMap.has(fid) ? { borderColor: t.danger } : null);
  const scriptBorderFor = (key: string) =>
    Object.prototype.hasOwnProperty.call(scriptValidation.fieldErrors, key)
      ? { borderColor: t.danger }
      : null;

  const showStepsBody = draft.stepsOpen || stepErrors.length > 0;
  const showAdvBody = draft.advOpen || advErrors > 0;
  const botChipOptions = availableBots.map((b) => [b.id, b.name] as const);

  return (
    <Modal
      open={open}
      title={
        isEditing
          ? "编辑脚本定时"
          : effectiveMode === "script"
            ? "新建脚本定时"
            : "新建定时任务（暂停草稿）"
      }
      onOpenChange={(next) => {
        if (!next) handleClose();
      }}
    >
      <Modal.Content contentContainerStyle={{ padding: space.lg, gap: space.md }}>
        {!isEditing ? (
          <DraftSegmented
            theme={theme}
            options={SHEET_MODE_OPTIONS}
            value={mode}
            compact={compact}
            onChange={(nextMode) => {
              draftVersionRef.current += 1;
              setManualCopyText(null);
              setMode(nextMode);
            }}
          />
        ) : null}

        {effectiveMode === "script" ? (
          <>
            {!isEditing ? (
              <View style={{ gap: space.xs }}>
                <Text style={{ fontSize: 11, fontWeight: "600", color: t.muted }}>快捷预设</Text>
                <DraftSegmented
                  theme={theme}
                  options={SCRIPT_PRESET_OPTIONS}
                  value={scriptForm.preset}
                  compact={compact}
                  onChange={(preset) => setScriptForm(createScriptFormState(preset))}
                />
              </View>
            ) : null}

            <View
              style={{
                backgroundColor: t.surface1,
                borderRadius: radius.large,
                padding: space.md,
                gap: space.md,
                borderWidth: stroke.thin,
                borderColor: t.border,
              }}
            >
              <Text style={{ fontSize: 11, fontWeight: "600", color: t.muted }}>命令与位置</Text>
              <FieldRow t={t} label="任务名称" error={scriptValidation.fieldErrors.title}>
                <TextInput
                  accessibilityLabel="脚本任务名称"
                  value={scriptForm.title}
                  onChangeText={(title) => patchScript({ title })}
                  placeholder="例如：本地服务状态巡检"
                  placeholderTextColor={t.muted}
                  style={[inputBase, scriptBorderFor("title")]}
                />
              </FieldRow>

              <FieldRow t={t} label="负责人" error={scriptValidation.fieldErrors.owner}>
                <TextInput
                  accessibilityLabel="脚本负责人"
                  value={scriptForm.owner}
                  onChangeText={(owner) => patchScript({ owner })}
                  placeholder="例如：值班组"
                  placeholderTextColor={t.muted}
                  style={[inputBase, scriptBorderFor("owner")]}
                />
              </FieldRow>

              <FieldRow t={t} label="执行命令" error={scriptValidation.fieldErrors.command}>
                <TextInput
                  accessibilityLabel="执行命令"
                  value={scriptForm.command}
                  onChangeText={(command) => patchScript({ command })}
                  placeholder="例如：python3、node、curl（直接执行，不经 Shell）"
                  placeholderTextColor={t.muted}
                  style={[inputBase, { fontFamily: MONO }, scriptBorderFor("command")]}
                />
              </FieldRow>

              <FieldRow t={t} label="命令参数（逐项传递，无 Shell 拼接）" error={scriptValidation.fieldErrors.args}>
                <View style={{ gap: space.xs }}>
                  {scriptForm.args.map((arg, idx) => {
                    const argErrKey = `args.${idx}`;
                    const argErr = scriptValidation.fieldErrors[argErrKey];
                    return (
                      <View key={idx} style={{ gap: 2 }}>
                        <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs }}>
                          <Text style={{ fontSize: 11, color: t.muted, fontFamily: MONO, width: 20 }}>
                            {idx + 1}
                          </Text>
                          <TextInput
                            accessibilityLabel={`命令参数 ${idx + 1}`}
                            value={arg}
                            onChangeText={(val) =>
                              setScriptForm((prev) => updateScriptFormArg(prev, idx, val))
                            }
                            multiline
                            placeholder="参数值（可为空字符串）"
                            placeholderTextColor={t.muted}
                            style={[
                              inputBase,
                              { flex: 1, minWidth: 120, fontFamily: MONO },
                              scriptBorderFor(argErrKey),
                            ]}
                          />
                          <Button
                            theme={theme}
                            size="sm"
                            variant="ghost"
                            label=""
                            icon="Trash2"
                            minTargetSize={compactTarget}
                            accessibilityLabel={`删除参数 ${idx + 1}`}
                            onPress={() =>
                              setScriptForm((prev) => removeScriptFormArg(prev, idx))
                            }
                          />
                        </View>
                        {argErr ? (
                          <Text
                            accessibilityRole="alert"
                            style={{ fontSize: 11, color: t.danger, paddingLeft: 24 }}
                          >
                            {argErr}
                          </Text>
                        ) : null}
                      </View>
                    );
                  })}
                  <View style={{ alignItems: "flex-start" }}>
                    <Button
                      theme={theme}
                      size="sm"
                      icon="Plus"
                      label="添加参数"
                      disabled={scriptForm.args.length >= 64}
                      minTargetSize={compactTarget}
                      onPress={() => setScriptForm((prev) => addScriptFormArg(prev))}
                    />
                  </View>
                </View>
              </FieldRow>

              <FieldRow t={t} label="工作目录" error={scriptValidation.fieldErrors.cwd}>
                <TextInput
                  accessibilityLabel="工作目录"
                  value={scriptForm.cwd}
                  onChangeText={(cwd) => patchScript({ cwd })}
                  placeholder="例如：. 或项目目录路径"
                  placeholderTextColor={t.muted}
                  style={[inputBase, { fontFamily: MONO }, scriptBorderFor("cwd")]}
                />
              </FieldRow>
            </View>

            <View
              style={{
                backgroundColor: t.surface1,
                borderRadius: radius.large,
                padding: space.md,
                gap: space.md,
                borderWidth: stroke.thin,
                borderColor: t.border,
              }}
            >
              <Text style={{ fontSize: 11, fontWeight: "600", color: t.muted }}>定时与解析</Text>
              <FieldRow
                t={t}
                label="触发方式"
                error={
                  scriptValidation.fieldErrors["trigger.value"] ??
                  scriptValidation.fieldErrors["trigger.tz"]
                }
              >
                <DraftSegmented
                  theme={theme}
                  options={SCRIPT_TRIGGER_OPTIONS}
                  value={scriptForm.triggerType}
                  compact={compact}
                  onChange={(triggerType) => patchScript({ triggerType })}
                />

                {scriptForm.triggerType === "interval" ? (
                  <View style={{ ...row, gap: space.sm }}>
                    <Text style={{ fontSize: font.small, color: t.muted }}>每</Text>
                    <TextInput
                      accessibilityLabel="脚本间隔数值"
                      value={scriptForm.intervalNum}
                      onChangeText={(intervalNum) => patchScript({ intervalNum })}
                      keyboardType="numeric"
                      placeholder="5"
                      placeholderTextColor={t.muted}
                      style={[
                        inputBase,
                        { width: 84, fontFamily: MONO },
                        scriptBorderFor("trigger.value"),
                      ]}
                    />
                    <DraftSegmented
                      theme={theme}
                      options={UNIT_OPTIONS}
                      value={scriptForm.intervalUnit}
                      compact={compact}
                      onChange={(intervalUnit) => patchScript({ intervalUnit })}
                    />
                  </View>
                ) : (
                  <View style={{ gap: space.xs }}>
                    <TextInput
                      accessibilityLabel="脚本 Cron 表达式"
                      value={scriptForm.cronValue}
                      onChangeText={(cronValue) => patchScript({ cronValue })}
                      placeholder="*/5 * * * *"
                      placeholderTextColor={t.muted}
                      style={[
                        inputBase,
                        { fontFamily: MONO },
                        scriptBorderFor("trigger.value"),
                      ]}
                    />
                    <ChipRow
                      t={t}
                      options={CRON_PRESETS}
                      value={scriptForm.cronValue.trim()}
                      onChange={(cronValue) => patchScript({ cronValue })}
                      compact={compact}
                    />
                  </View>
                )}

                <View style={{ gap: space.xs, paddingTop: space.xs }}>
                  <Text style={{ fontSize: 11, color: t.muted }}>时区</Text>
                  <ChipRow
                    t={t}
                    options={SUPPORTED_TIMEZONES.map((tz) => [tz, tz] as const)}
                    value={scriptForm.tz}
                    onChange={(tz) => patchScript({ tz })}
                    compact={compact}
                  />
                </View>
              </FieldRow>

              <FieldRow t={t} label="输出模式">
                <DraftSegmented
                  theme={theme}
                  options={SCRIPT_OUTPUT_OPTIONS}
                  value={scriptForm.outputMode}
                  compact={compact}
                  onChange={(outputMode) => patchScript({ outputMode })}
                />
              </FieldRow>

              <View style={{ ...row, gap: space.md }}>
                <View style={{ flex: 1, minWidth: 100 }}>
                  <FieldRow t={t} label="超时 (秒)" error={scriptValidation.fieldErrors.timeoutS}>
                    <TextInput
                      accessibilityLabel="脚本超时秒数"
                      value={scriptForm.timeoutS}
                      onChangeText={(timeoutS) => patchScript({ timeoutS })}
                      keyboardType="numeric"
                      style={[inputBase, { fontFamily: MONO }, scriptBorderFor("timeoutS")]}
                    />
                  </FieldRow>
                </View>
                <View style={{ flex: 1, minWidth: 100 }}>
                  <FieldRow t={t} label="冷却 (秒)" error={scriptValidation.fieldErrors.cooldownS}>
                    <TextInput
                      accessibilityLabel="脚本冷却秒数"
                      value={scriptForm.cooldownS}
                      onChangeText={(cooldownS) => patchScript({ cooldownS })}
                      keyboardType="numeric"
                      style={[inputBase, { fontFamily: MONO }, scriptBorderFor("cooldownS")]}
                    />
                  </FieldRow>
                </View>
                <View style={{ flex: 1, minWidth: 100 }}>
                  <FieldRow
                    t={t}
                    label="连续恢复轮数"
                    error={scriptValidation.fieldErrors.recoveryThreshold}
                  >
                    <TextInput
                      accessibilityLabel="连续恢复轮数"
                      value={scriptForm.recoveryThreshold}
                      onChangeText={(recoveryThreshold) => patchScript({ recoveryThreshold })}
                      keyboardType="numeric"
                      style={[
                        inputBase,
                        { fontFamily: MONO },
                        scriptBorderFor("recoveryThreshold"),
                      ]}
                    />
                  </FieldRow>
                </View>
              </View>

              <FieldRow t={t} label="通知策略">
                <DraftSegmented
                  theme={theme}
                  options={NOTIFY_OPTIONS}
                  value={scriptForm.notify}
                  compact={compact}
                  onChange={(notify) => patchScript({ notify })}
                />
              </FieldRow>
            </View>

            <View
              style={{
                backgroundColor: t.surface1,
                borderRadius: radius.large,
                padding: space.md,
                gap: space.md,
                borderWidth: stroke.thin,
                borderColor: t.border,
              }}
            >
              <Text style={{ fontSize: 11, fontWeight: "600", color: t.muted }}>异常唤醒与状态</Text>
              <FieldRow t={t} label="异常唤醒方式">
                <DraftSegmented
                  theme={theme}
                  options={SCRIPT_ESCALATION_OPTIONS}
                  value={scriptForm.escalationKind}
                  compact={compact}
                  onChange={(escalationKind) => patchScript({ escalationKind })}
                />
              </FieldRow>

              {scriptForm.escalationKind === "bot" ? (
                <>
                  <FieldRow
                    t={t}
                    label="目标 Bot"
                    error={scriptValidation.fieldErrors["escalation.botId"]}
                  >
                    {botChipOptions.length > 0 ? (
                      <ChipRow
                        t={t}
                        options={botChipOptions}
                        value={scriptForm.botId.trim()}
                        onChange={(botId) => patchScript({ botId })}
                        compact={compact}
                      />
                    ) : (
                      <Text style={{ fontSize: font.small, color: t.muted }}>
                        暂无可用 Bot，可仅记录或手动填写 Bot ID
                      </Text>
                    )}
                    <TextInput
                      accessibilityLabel="目标 Bot ID"
                      value={scriptForm.botId}
                      onChangeText={(botId) => patchScript({ botId })}
                      placeholder="输入或上方点选 Bot ID"
                      placeholderTextColor={t.muted}
                      style={[
                        inputBase,
                        { fontFamily: MONO },
                        scriptBorderFor("escalation.botId"),
                      ]}
                    />
                    <Text style={{ fontSize: 11, color: t.muted, lineHeight: 16 }}>
                      原版 Bot 需在本机启用 Plus 外挂适配，并已有专属工作区。
                    </Text>
                  </FieldRow>

                  <FieldRow t={t} label="会话方式">
                    <ChipRow
                      t={t}
                      options={SCRIPT_ESCALATION_SESSION_MODE_OPTIONS}
                      value={scriptForm.escalationSessionMode}
                      onChange={(escalationSessionMode) => patchScript({ escalationSessionMode })}
                      compact={compact}
                    />
                    <Text style={{ fontSize: 11, color: t.muted, lineHeight: 16 }}>
                      新建会话自动继承 Bot 默认安全模式，不打断当前对话。
                    </Text>
                  </FieldRow>

                  <FieldRow
                    t={t}
                    label="补充排查提示词（可选）"
                    error={scriptValidation.fieldErrors["escalation.triagePrompt"]}
                  >
                    <TextInput
                      accessibilityLabel="排查提示词"
                      value={scriptForm.triagePrompt}
                      onChangeText={(triagePrompt) => patchScript({ triagePrompt })}
                      multiline
                      placeholder="例如：优先检查上游限流日志并给出处置建议"
                      placeholderTextColor={t.muted}
                      style={[inputBase, { minHeight: 68 }]}
                    />
                  </FieldRow>
                </>
              ) : null}

              <Pressable
                accessibilityRole="switch"
                accessibilityLabel="同时发送桌面通知"
                accessibilityState={{ checked: scriptForm.notifyDesktop }}
                onPress={() => patchScript({ notifyDesktop: !scriptForm.notifyDesktop })}
                style={({ pressed }) => ({
                  flexDirection: "row",
                  alignItems: "center",
                  justifyContent: "space-between",
                  minHeight: compact ? 44 : 36,
                  paddingHorizontal: space.sm,
                  borderRadius: radius.small,
                  backgroundColor: pressed ? t.surface2 : t.surface0,
                  borderWidth: stroke.thin,
                  borderColor: t.border,
                })}
              >
                <Text style={{ fontSize: font.small, color: t.foreground }}>同时发送桌面通知</Text>
                <View
                  style={{
                    paddingHorizontal: space.sm,
                    paddingVertical: 2,
                    borderRadius: radius.small,
                    backgroundColor: scriptForm.notifyDesktop ? t.accentSoft : t.surface2,
                  }}
                >
                  <Text
                    style={{
                      fontSize: 11,
                      fontWeight: "600",
                      color: scriptForm.notifyDesktop ? t.accent : t.muted,
                    }}
                  >
                    {scriptForm.notifyDesktop ? "已开启" : "已关闭"}
                  </Text>
                </View>
              </Pressable>

              <FieldRow t={t} label="保存后状态">
                <DraftSegmented
                  theme={theme}
                  options={SCRIPT_PLAN_OPTIONS}
                  value={scriptForm.plan}
                  compact={compact}
                  onChange={(plan) => patchScript({ plan })}
                />
              </FieldRow>
            </View>

            <View
              style={{
                backgroundColor: scriptSummary.isError ? t.tint(t.danger) : t.surface1,
                borderRadius: radius.medium,
                padding: space.md,
                borderWidth: stroke.thin,
                borderColor: scriptSummary.isError ? t.danger : t.border,
              }}
            >
              <Text
                selectable
                style={{
                  fontSize: font.small,
                  color: scriptSummary.isError ? t.danger : t.foreground,
                  lineHeight: 18,
                }}
              >
                {scriptSummary.text}
              </Text>
            </View>

            {submitError ? <Notice theme={theme} tone="danger" message={submitError} /> : null}

            <View
              style={{
                flexDirection: "row",
                alignItems: "center",
                justifyContent: "space-between",
                flexWrap: "wrap",
                gap: space.sm,
                paddingTop: space.xs,
              }}
            >
              <Text style={{ fontSize: 11, color: t.muted }}>
                健康轮次零 LLM 调用 · 仅异常按策略唤醒
              </Text>
              <View style={{ ...row, gap: space.sm }}>
                <Button
                  theme={theme}
                  label="取消"
                  disabled={submitting}
                  minTargetSize={compactTarget}
                  onPress={handleClose}
                />
                <Button
                  theme={theme}
                  variant="primary"
                  icon="Check"
                  label={isEditing ? "保存修改" : "保存脚本定时"}
                  busy={submitting}
                  showBusyIndicator
                  disabled={!scriptValidation.ok || submitting}
                  minTargetSize={compactTarget}
                  onPress={() => {
                    if (scriptValidation.ok && scriptValidation.value) {
                      onSubmitScript?.(scriptValidation.value);
                    }
                  }}
                />
              </View>
            </View>
          </>
        ) : (
          <>
            <View style={{ gap: space.xs }}>
              <Text style={{ fontSize: 11, fontWeight: "600", color: t.muted }}>场景模板</Text>
              <DraftSegmented
                theme={theme}
                options={TEMPLATE_OPTIONS}
                value={draft.template}
                compact={compact}
                onChange={(tpl) => mutateDraft((prev) => createDraftUiState(tpl, prev.previewOpen))}
              />
            </View>

            <View
              style={{
                backgroundColor: t.surface1,
                borderRadius: radius.large,
                padding: space.md,
                gap: space.md,
                borderWidth: stroke.thin,
                borderColor: t.border,
              }}
            >
              <Text style={{ fontSize: 11, fontWeight: "600", color: t.muted }}>基本</Text>
              <FieldRow t={t} label="任务名称" error={errorMap.get("sf-title")}>
                <TextInput
                  accessibilityLabel="任务名称"
                  value={f.title}
                  onChangeText={(title) => patchFields({ title })}
                  placeholder="例如：抢购服务 5 分钟巡检"
                  placeholderTextColor={t.muted}
                  style={[inputBase, borderFor("sf-title")]}
                />
              </FieldRow>

              <FieldRow t={t} label="负责人" error={errorMap.get("sf-owner")}>
                <TextInput
                  accessibilityLabel="负责人"
                  value={f.owner}
                  onChangeText={(owner) => patchFields({ owner })}
                  placeholder="例如：值班组 / 报告负责人"
                  placeholderTextColor={t.muted}
                  style={[inputBase, borderFor("sf-owner")]}
                />
              </FieldRow>

              <FieldRow
                t={t}
                label="触发方式"
                error={
                  errorMap.get("sf-int-num") ??
                  errorMap.get("sf-cron") ??
                  errorMap.get("sf-event") ??
                  errorMap.get("sf-once") ??
                  errorMap.get("sf-manual") ??
                  errorMap.get("sf-tz")
                }
              >
                <DraftSegmented
                  theme={theme}
                  options={TRIGGER_OPTIONS}
                  value={f.triggerType}
                  compact={compact}
                  onChange={(triggerType) =>
                    mutateDraft((prev) => updateDraftTriggerType(prev, triggerType))
                  }
                />

                {f.triggerType === "interval" ? (
                  <View style={{ ...row, gap: space.sm }}>
                    <Text style={{ fontSize: font.small, color: t.muted }}>每</Text>
                    <TextInput
                      accessibilityLabel="间隔数值"
                      value={String(f.intervalNum)}
                      onChangeText={(intervalNum) => patchFields({ intervalNum })}
                      keyboardType="numeric"
                      placeholder="5"
                      placeholderTextColor={t.muted}
                      style={[inputBase, { width: 84, fontFamily: MONO }, borderFor("sf-int-num")]}
                    />
                    <DraftSegmented
                      theme={theme}
                      options={UNIT_OPTIONS}
                      value={f.intervalUnit}
                      compact={compact}
                      onChange={(intervalUnit) => patchFields({ intervalUnit })}
                    />
                    <Text style={{ fontSize: 11, color: t.muted, fontFamily: MONO }}>
                      {validation.draftTask.trigger.value}
                    </Text>
                  </View>
                ) : f.triggerType === "cron" ? (
                  <View style={{ gap: space.xs }}>
                    <TextInput
                      accessibilityLabel="Cron 表达式"
                      value={f.cronValue}
                      onChangeText={(cronValue) => patchFields({ cronValue })}
                      placeholder="30 16 * * 5"
                      placeholderTextColor={t.muted}
                      style={[inputBase, { fontFamily: MONO }, borderFor("sf-cron")]}
                    />
                    <ChipRow
                      t={t}
                      options={CRON_PRESETS}
                      value={f.cronValue.trim()}
                      onChange={(cronValue) => patchFields({ cronValue })}
                      compact={compact}
                    />
                  </View>
                ) : f.triggerType === "event" ? (
                  <TextInput
                    accessibilityLabel="事件名"
                    value={f.eventValue}
                    onChangeText={(eventValue) => patchFields({ eventValue })}
                    placeholder="monitor.incident.opened"
                    placeholderTextColor={t.muted}
                    style={[inputBase, { fontFamily: MONO }, borderFor("sf-event")]}
                  />
                ) : f.triggerType === "once" ? (
                  <TextInput
                    accessibilityLabel="单次 UTC 时间"
                    value={f.onceValue}
                    onChangeText={(onceValue) => patchFields({ onceValue })}
                    placeholder="2026-12-29T01:00:00Z"
                    placeholderTextColor={t.muted}
                    style={[inputBase, { fontFamily: MONO }, borderFor("sf-once")]}
                  />
                ) : (
                  <TextInput
                    accessibilityLabel="手动请求标识"
                    value={f.manualValue}
                    onChangeText={(manualValue) => patchFields({ manualValue })}
                    placeholder="manual.inspect"
                    placeholderTextColor={t.muted}
                    style={[inputBase, { fontFamily: MONO }, borderFor("sf-manual")]}
                  />
                )}

                <View style={{ gap: space.xs, paddingTop: space.xs }}>
                  <Text style={{ fontSize: 11, color: t.muted }}>时区</Text>
                  <ChipRow
                    t={t}
                    options={SUPPORTED_TIMEZONES.map((tz) => [tz, tz] as const)}
                    value={f.tz}
                    onChange={(tz) => patchFields({ tz })}
                    compact={compact}
                  />
                </View>
              </FieldRow>
            </View>

            <View
              style={{
                backgroundColor: t.surface1,
                borderRadius: radius.large,
                padding: space.md,
                gap: space.md,
                borderWidth: stroke.thin,
                borderColor: t.border,
              }}
            >
              <Text style={{ fontSize: 11, fontWeight: "600", color: t.muted }}>权限与来源</Text>
              <FieldRow t={t} label="操作权限">
                <DraftSegmented
                  theme={theme}
                  options={ACCESS_OPTIONS}
                  value={f.access}
                  compact={compact}
                  onChange={(access) => {
                    mutateDraft((prev) => updateDraftAccess(prev, access));
                    if (access === "write") {
                      toast.show("已自动套用外部写入 4 项安全护栏", { variant: "info" });
                    }
                  }}
                />
                {f.access === "write" ? (
                  <Notice
                    theme={theme}
                    tone={validation.writeConflicts > 0 ? "danger" : "warning"}
                    message={
                      validation.writeConflicts > 0
                        ? `存在 ${validation.writeConflicts} 项外部写入护栏冲突，已禁止导出`
                        : "已锁定安全护栏：单次尝试、禁并行、漏跑人工复核、业务键去重"
                    }
                  >
                    {validation.writeConflicts > 0 ? (
                      <Button
                        theme={theme}
                        size="sm"
                        variant="primary"
                        minTargetSize={compactTarget}
                        label="恢复安全护栏"
                        onPress={() => {
                          mutateDraft((prev) => restoreDraftWriteGuardrails(prev));
                          toast.show("已恢复外部写入安全护栏", { variant: "success" });
                        }}
                      />
                    ) : null}
                  </Notice>
                ) : null}
              </FieldRow>

              <FieldRow t={t} label="调度来源" error={errorMap.get("sf-source")}>
                <ChipRow
                  t={t}
                  options={SOURCE_OPTIONS}
                  value={f.source}
                  onChange={(source) => patchFields({ source })}
                  compact={compact}
                />
              </FieldRow>

              <FieldRow t={t} label="原生标识" error={errorMap.get("sf-nid")}>
                <TextInput
                  accessibilityLabel="原生标识"
                  value={f.native_id}
                  onChangeText={(native_id) => patchFields({ native_id })}
                  placeholder="ops-purchase-monitor.timer"
                  placeholderTextColor={t.muted}
                  style={[inputBase, { fontFamily: MONO }, borderFor("sf-nid")]}
                />
              </FieldRow>

              <FieldRow t={t} label="稳定 ID" error={errorMap.get("sf-id")}>
                <TextInput
                  accessibilityLabel="稳定 ID"
                  value={f.id}
                  onChangeText={(id) => patchFields({ id })}
                  placeholder="ops.purchase.monitor"
                  placeholderTextColor={t.muted}
                  style={[inputBase, { fontFamily: MONO }, borderFor("sf-id")]}
                />
              </FieldRow>
            </View>

            <View
              style={{
                backgroundColor: t.surface1,
                borderRadius: radius.large,
                borderWidth: stroke.thin,
                borderColor: stepErrors.length > 0 ? t.danger : t.border,
                overflow: "hidden",
              }}
            >
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={`执行步骤 ${f.steps.length} 步${stepErrors.length > 0 ? ` ${stepErrors.length} 冲突` : ""}`}
                accessibilityState={{ expanded: showStepsBody }}
                onPress={() => setDraft((prev) => ({ ...prev, stepsOpen: !prev.stepsOpen }))}
                style={({ pressed }) => ({
                  flexDirection: "row",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: space.sm,
                  minHeight: 44,
                  paddingHorizontal: space.md,
                  backgroundColor: pressed ? t.surface2 : "transparent",
                })}
              >
                <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs }}>
                  <Icon
                    name={showStepsBody ? "ChevronDown" : "ChevronRight"}
                    size={15}
                    color={t.muted}
                  />
                  <Text style={{ fontSize: font.small, fontWeight: "600", color: t.foreground }}>
                    执行步骤 ({f.steps.length} 步)
                  </Text>
                  {stepErrors.length > 0 ? (
                    <Text style={{ fontSize: font.small, fontWeight: "600", color: t.danger }}>
                      ({stepErrors.length} 冲突)
                    </Text>
                  ) : null}
                </View>
                <Text numberOfLines={1} style={{ flex: 1, fontSize: 11, color: t.muted, textAlign: "right" }}>
                  {stepSummary}
                </Text>
              </Pressable>

              {showStepsBody ? (
                <View
                  style={{
                    padding: space.md,
                    paddingTop: 0,
                    gap: space.sm,
                    borderTopWidth: stroke.thin,
                    borderColor: t.border,
                  }}
                >
                  {errorMap.get("sf-steps") ? (
                    <Text accessibilityRole="alert" style={{ fontSize: 11, color: t.danger, paddingTop: space.sm }}>
                      {errorMap.get("sf-steps")}
                    </Text>
                  ) : null}
                  {f.steps.map((step, idx) => (
                    <View key={idx} style={{ gap: space.xs, paddingTop: space.sm }}>
                      <View style={{ ...row, gap: space.xs }}>
                        <Text style={{ fontSize: 11, color: t.muted, fontFamily: MONO, width: 18 }}>
                          {idx + 1}
                        </Text>
                        <TextInput
                          accessibilityLabel={`步骤 ${idx + 1} 名称`}
                          value={step.title}
                          onChangeText={(title) =>
                            mutateDraft((prev) => ({
                              ...prev,
                              fields: {
                                ...prev.fields,
                                steps: prev.fields.steps.map((s, i) => (i === idx ? { ...s, title } : s)),
                              },
                            }))
                          }
                          placeholder="步骤名称"
                          placeholderTextColor={t.muted}
                          style={[inputBase, { flex: 1, minWidth: 110 }, borderFor(`sf-st-t-${idx}`)]}
                        />
                        <TextInput
                          accessibilityLabel={`步骤 ${idx + 1} ID`}
                          value={step.id}
                          onChangeText={(id) =>
                            mutateDraft((prev) => ({
                              ...prev,
                              fields: {
                                ...prev.fields,
                                steps: prev.fields.steps.map((s, i) => (i === idx ? { ...s, id } : s)),
                              },
                            }))
                          }
                          placeholder="step_id"
                          placeholderTextColor={t.muted}
                          style={[
                            inputBase,
                            { flex: 1, minWidth: 96, fontFamily: MONO },
                            borderFor(`sf-st-i-${idx}`),
                          ]}
                        />
                        <Button
                          theme={theme}
                          size="sm"
                          variant="ghost"
                          label=""
                          icon="ArrowUp"
                          minTargetSize={compactTarget}
                          accessibilityLabel="上移步骤"
                          disabled={idx === 0}
                          onPress={() => mutateDraft((prev) => moveDraftStep(prev, idx, -1))}
                        />
                        <Button
                          theme={theme}
                          size="sm"
                          variant="ghost"
                          label=""
                          icon="ArrowDown"
                          minTargetSize={compactTarget}
                          accessibilityLabel="下移步骤"
                          disabled={idx === f.steps.length - 1}
                          onPress={() => mutateDraft((prev) => moveDraftStep(prev, idx, 1))}
                        />
                        <Button
                          theme={theme}
                          size="sm"
                          variant="ghost"
                          label=""
                          icon="Trash2"
                          minTargetSize={compactTarget}
                          accessibilityLabel="删除步骤"
                          onPress={() => mutateDraft((prev) => removeDraftStep(prev, idx))}
                        />
                      </View>
                      {errorMap.get(`sf-st-t-${idx}`) ? (
                        <Text accessibilityRole="alert" style={{ fontSize: 11, color: t.danger }}>
                          {errorMap.get(`sf-st-t-${idx}`)}
                        </Text>
                      ) : null}
                      {errorMap.get(`sf-st-i-${idx}`) ? (
                        <Text accessibilityRole="alert" style={{ fontSize: 11, color: t.danger }}>
                          {errorMap.get(`sf-st-i-${idx}`)}
                        </Text>
                      ) : null}
                    </View>
                  ))}
                  <View style={{ alignItems: "flex-start", paddingTop: space.xs }}>
                    <Button
                      theme={theme}
                      size="sm"
                      icon="Plus"
                      minTargetSize={compactTarget}
                      label="添加步骤"
                      onPress={() => mutateDraft((prev) => addDraftStep(prev))}
                    />
                  </View>
                </View>
              ) : null}
            </View>

            <View
              style={{
                backgroundColor: t.surface1,
                borderRadius: radius.large,
                borderWidth: stroke.thin,
                borderColor: advErrors > 0 ? t.danger : t.border,
                overflow: "hidden",
              }}
            >
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={`高级策略与验收${advErrors > 0 ? ` ${advErrors} 冲突` : ""}`}
                accessibilityState={{ expanded: showAdvBody }}
                onPress={() => setDraft((prev) => ({ ...prev, advOpen: !prev.advOpen }))}
                style={({ pressed }) => ({
                  flexDirection: "row",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: space.sm,
                  minHeight: 44,
                  paddingHorizontal: space.md,
                  backgroundColor: pressed ? t.surface2 : "transparent",
                })}
              >
                <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs }}>
                  <Icon
                    name={showAdvBody ? "ChevronDown" : "ChevronRight"}
                    size={15}
                    color={t.muted}
                  />
                  <Text style={{ fontSize: font.small, fontWeight: "600", color: t.foreground }}>
                    高级策略与验收
                  </Text>
                  {advErrors > 0 ? (
                    <Text style={{ fontSize: font.small, fontWeight: "600", color: t.danger }}>
                      ({advErrors} 冲突)
                    </Text>
                  ) : null}
                </View>
                <Text numberOfLines={1} style={{ flex: 1, fontSize: 11, color: t.muted, textAlign: "right" }}>
                  {policySummary}
                </Text>
              </Pressable>

              {showAdvBody ? (
                <View
                  style={{
                    padding: space.md,
                    gap: space.md,
                    borderTopWidth: stroke.thin,
                    borderColor: t.border,
                  }}
                >
                  <View style={{ ...row, gap: space.md }}>
                    <View style={{ flex: 1, minWidth: 110 }}>
                      <FieldRow t={t} label="超时 (秒)" error={errorMap.get("sf-timeout")}>
                        <TextInput
                          accessibilityLabel="超时秒数"
                          value={String(f.timeout_s)}
                          onChangeText={(timeout_s) => patchFields({ timeout_s })}
                          keyboardType="numeric"
                          style={[inputBase, { fontFamily: MONO }, borderFor("sf-timeout")]}
                        />
                      </FieldRow>
                    </View>
                    <View style={{ flex: 1, minWidth: 110 }}>
                      <FieldRow t={t} label="启动宽限 (秒)" error={errorMap.get("sf-grace")}>
                        <TextInput
                          accessibilityLabel="启动宽限秒数"
                          value={String(f.grace_s)}
                          onChangeText={(grace_s) => patchFields({ grace_s })}
                          keyboardType="numeric"
                          style={[inputBase, { fontFamily: MONO }, borderFor("sf-grace")]}
                        />
                      </FieldRow>
                    </View>
                  </View>

                  <View style={{ ...row, gap: space.md }}>
                    <View style={{ flex: 1, minWidth: 110 }}>
                      <FieldRow t={t} label="最大尝试次数" error={errorMap.get("sf-attempts")}>
                        <TextInput
                          accessibilityLabel="最大尝试次数"
                          value={String(f.max_attempts)}
                          onChangeText={(max_attempts) => patchFields({ max_attempts })}
                          keyboardType="numeric"
                          style={[inputBase, { fontFamily: MONO }, borderFor("sf-attempts")]}
                        />
                      </FieldRow>
                    </View>
                    <View style={{ flex: 1, minWidth: 110 }}>
                      <FieldRow t={t} label="通知冷却 (秒)" error={errorMap.get("sf-cooldown")}>
                        <TextInput
                          accessibilityLabel="通知冷却秒数"
                          value={String(f.cooldown_s)}
                          onChangeText={(cooldown_s) => patchFields({ cooldown_s })}
                          keyboardType="numeric"
                          style={[inputBase, { fontFamily: MONO }, borderFor("sf-cooldown")]}
                        />
                      </FieldRow>
                    </View>
                  </View>

                  <FieldRow t={t} label="重叠策略" error={errorMap.get("sf-overlap")}>
                    <DraftSegmented
                      theme={theme}
                      options={OVERLAP_OPTIONS}
                      value={f.overlap}
                      compact={compact}
                      onChange={(overlap) => patchFields({ overlap })}
                    />
                  </FieldRow>

                  <FieldRow t={t} label="错过计划" error={errorMap.get("sf-misfire")}>
                    <DraftSegmented
                      theme={theme}
                      options={MISFIRE_OPTIONS}
                      value={f.misfire}
                      compact={compact}
                      onChange={(misfire) => patchFields({ misfire })}
                    />
                  </FieldRow>

                  <FieldRow t={t} label="去重依据" error={errorMap.get("sf-dedupe")}>
                    <ChipRow
                      t={t}
                      options={DEDUPE_OPTIONS}
                      value={f.dedupe_by}
                      onChange={(dedupe_by) => patchFields({ dedupe_by })}
                      compact={compact}
                    />
                  </FieldRow>

                  <FieldRow t={t} label="通知方式">
                    <DraftSegmented
                      theme={theme}
                      options={NOTIFY_OPTIONS}
                      value={f.notify}
                      compact={compact}
                      onChange={(notify) => patchFields({ notify })}
                    />
                  </FieldRow>

                  <FieldRow t={t} label="处理对象">
                    <TextInput
                      accessibilityLabel="处理对象"
                      value={f.runbook.target}
                      onChangeText={(target) => patchFields({ runbook: { ...f.runbook, target } })}
                      style={inputBase}
                    />
                  </FieldRow>
                  <FieldRow t={t} label="成功标准">
                    <TextInput
                      accessibilityLabel="成功标准"
                      value={f.runbook.success}
                      onChangeText={(success) => patchFields({ runbook: { ...f.runbook, success } })}
                      style={inputBase}
                    />
                  </FieldRow>
                  <FieldRow t={t} label="证据位置">
                    <TextInput
                      accessibilityLabel="证据位置"
                      value={f.runbook.evidence}
                      onChangeText={(evidence) => patchFields({ runbook: { ...f.runbook, evidence } })}
                      style={inputBase}
                    />
                  </FieldRow>
                  <FieldRow t={t} label="恢复条件">
                    <TextInput
                      accessibilityLabel="恢复条件"
                      value={f.runbook.recovery}
                      onChangeText={(recovery) => patchFields({ runbook: { ...f.runbook, recovery } })}
                      style={inputBase}
                    />
                  </FieldRow>
                </View>
              ) : null}
            </View>

            <View
              style={{
                backgroundColor: summary.isError ? t.tint(t.danger) : t.surface1,
                borderRadius: radius.medium,
                padding: space.md,
                gap: space.sm,
                borderWidth: stroke.thin,
                borderColor: summary.isError ? t.danger : t.border,
              }}
            >
              <View
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: space.sm,
                }}
              >
                <Text
                  selectable
                  style={{
                    flex: 1,
                    fontSize: font.small,
                    color: summary.isError ? t.danger : t.foreground,
                    lineHeight: 18,
                  }}
                >
                  {summary.text}
                </Text>
                <Button
                  theme={theme}
                  size="sm"
                  variant="ghost"
                  minTargetSize={compactTarget}
                  label={draft.previewOpen ? "收起预览" : "查看 JSON / 说明"}
                  onPress={() => setDraft((prev) => ({ ...prev, previewOpen: !prev.previewOpen }))}
                />
              </View>

              {draft.previewOpen ? (
                !validation.schemaOk ? (
                  <Notice
                    theme={theme}
                    tone="danger"
                    message={`存在 ${validation.errors.length} 处校验错误，修正后可预览与复制`}
                  />
                ) : (
                  <View style={{ gap: space.sm }}>
                    <DraftSegmented
                      theme={theme}
                      options={
                        [
                          ["json", "v1 JSON"],
                          ["runbook", "操作说明"],
                        ] as const
                      }
                      value={draft.previewTab}
                      compact={compact}
                      onChange={(previewTab) => setDraft((prev) => ({ ...prev, previewTab }))}
                    />
                    <View
                      style={{
                        backgroundColor: t.surface0,
                        borderRadius: radius.small,
                        borderWidth: stroke.thin,
                        borderColor: t.border,
                        padding: space.sm,
                      }}
                    >
                      <Text
                        selectable
                        style={{
                          fontSize: 11,
                          color: t.foreground,
                          fontFamily: MONO,
                          lineHeight: 17,
                        }}
                      >
                        {draft.previewTab === "json"
                          ? validation.draftJson ?? ""
                          : validation.exportRunbookMd ?? ""}
                      </Text>
                    </View>
                  </View>
                )
              ) : null}
            </View>

            {validation.schemaOk && manualCopyText !== null ? (
              <View style={{ gap: space.xs }}>
                <Notice theme={theme} tone="warning" message="请手动选中下方内容复制：" />
                <Text
                  selectable
                  style={{
                    fontSize: 11,
                    color: t.foreground,
                    fontFamily: MONO,
                    backgroundColor: t.surface1,
                    padding: space.sm,
                    borderRadius: radius.small,
                  }}
                >
                  {manualCopyText}
                </Text>
              </View>
            ) : null}

            <View
              style={{
                flexDirection: "row",
                alignItems: "center",
                justifyContent: "space-between",
                flexWrap: "wrap",
                gap: space.sm,
                paddingTop: space.xs,
              }}
            >
              <Text style={{ fontSize: 11, color: t.muted }}>
                离线草稿 · plan=paused · 不启用调度
              </Text>
              <View style={{ ...row, gap: space.sm }}>
                <Button
                  theme={theme}
                  label="取消"
                  minTargetSize={compactTarget}
                  onPress={handleClose}
                />
                <Button
                  theme={theme}
                  icon="Copy"
                  label="复制操作说明"
                  minTargetSize={compactTarget}
                  disabled={!validation.schemaOk}
                  onPress={() => handleCopy(validation.exportRunbookMd, "操作说明")}
                />
                <Button
                  theme={theme}
                  variant="primary"
                  icon="Copy"
                  label="复制草稿 JSON"
                  minTargetSize={compactTarget}
                  disabled={!validation.schemaOk}
                  onPress={() => handleCopy(validation.draftJson, "草稿 JSON")}
                />
              </View>
            </View>
          </>
        )}
      </Modal.Content>
    </Modal>
  );
}
