import type { PluginTheme } from "@getpaseo/plugin";
import { openExternalUrl } from "@getpaseo/plugin/client";
import { Icon, SettingsSwitch, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import { useRef, useState } from "react";
import { Platform, Pressable, Text, View } from "react-native";
import {
  type FactoryRunV2,
  type FactoryV2CheckRun,
  type FactoryV2DeliveryMode,
} from "../../shared/factory-v2";
import {
  Badge,
  Button,
  Card,
  StatusDot,
  row,
} from "../ui/primitives";
import { createUiTokens, fieldStyle, font, radius, space, stroke, type Tone } from "../ui/tokens";
import {
  HUMAN_DELIVERY_LABELS,
  HUMAN_EXECUTION_KIND_LABELS,
  buildAcceptanceProofBriefV2,
  buildAcceptanceSummary,
  buildPhaseStepper,
  buildPlanDecisionBriefV2,
  detectRunStallV2,
  formatCompactTimeV2,
  formatDurationMs,
  latestProgressLabelV2,
  primaryConversationAgentId,
  safeUrlV2,
  type PhaseStepStatus,
} from "./model";
import { useFactoryV2Clock, useFactoryV2Feed } from "./store";

const MONO_FONT = Platform.select({ ios: "Menlo", android: "monospace", default: "monospace" });
const COYOTE_TIME_MS = 3500;
const HITSTOP_MS = 450;

const GIT_DELIVERY_MODE_OPTIONS: readonly (readonly [FactoryV2DeliveryMode, string])[] = [
  ["merge-local", HUMAN_DELIVERY_LABELS["merge-local"]],
  ["push-pr", HUMAN_DELIVERY_LABELS["push-pr"]],
  ["keep-branch", HUMAN_DELIVERY_LABELS["keep-branch"]],
];

type PendingDestructiveAction = {
  id: string;
  label: string;
  doneLabel: string;
  execute: () => Promise<void>;
};

function useDestructiveCoyoteAction() {
  const [pending, setPending] = useState<PendingDestructiveAction | null>(null);
  const [hitstop, setHitstop] = useState<string | null>(null);
  const coyoteTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const hitstopTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingRef = useRef<PendingDestructiveAction | null>(null);
  const unmountedRef = useRef(false);

  function clearCoyoteTimer() {
    if (coyoteTimerRef.current !== null) {
      clearTimeout(coyoteTimerRef.current);
      coyoteTimerRef.current = null;
    }
  }

  function clearHitstopTimer() {
    if (hitstopTimerRef.current !== null) {
      clearTimeout(hitstopTimerRef.current);
      hitstopTimerRef.current = null;
    }
  }

  function showHitstop(label: string) {
    if (unmountedRef.current) return;
    clearHitstopTimer();
    setHitstop(label);
    hitstopTimerRef.current = setTimeout(() => {
      hitstopTimerRef.current = null;
      if (!unmountedRef.current) setHitstop(null);
    }, HITSTOP_MS);
  }

  async function runPending(action: PendingDestructiveAction) {
    clearCoyoteTimer();
    pendingRef.current = null;
    if (!unmountedRef.current) setPending(null);
    try {
      await action.execute();
      showHitstop(action.doneLabel);
    } catch {
    }
  }

  function arm(action: PendingDestructiveAction) {
    clearCoyoteTimer();
    clearHitstopTimer();
    setHitstop(null);
    pendingRef.current = action;
    setPending(action);
    coyoteTimerRef.current = setTimeout(() => {
      coyoteTimerRef.current = null;
      const current = pendingRef.current;
      if (current && current.id === action.id) {
        void runPending(current);
      }
    }, COYOTE_TIME_MS);
  }

  function undo() {
    clearCoyoteTimer();
    pendingRef.current = null;
    setPending(null);
    showHitstop("✓ 已撤销");
  }

  function commitNow() {
    const current = pendingRef.current;
    if (!current) return;
    void runPending(current);
  }

  const bindRootRef = useRef((node: unknown) => {
    if (node === null) {
      unmountedRef.current = true;
      if (coyoteTimerRef.current !== null) {
        clearTimeout(coyoteTimerRef.current);
        coyoteTimerRef.current = null;
      }
      if (hitstopTimerRef.current !== null) {
        clearTimeout(hitstopTimerRef.current);
        hitstopTimerRef.current = null;
      }
      pendingRef.current = null;
    } else {
      unmountedRef.current = false;
    }
  }).current;

  return { pending, hitstop, arm, undo, commitNow, showHitstop, bindRootRef };
}

function DestructiveUndoBar({
  theme,
  pending,
  disabled,
  onUndo,
  onCommitNow,
}: {
  theme: PluginTheme;
  pending: PendingDestructiveAction;
  disabled: boolean;
  onUndo(): void;
  onCommitNow(): void;
}) {
  const t = createUiTokens(theme);
  return (
    <View
      style={{
        flexDirection: "row",
        flexWrap: "wrap",
        alignItems: "center",
        justifyContent: "space-between",
        gap: space.sm,
        backgroundColor: t.tint(t.danger),
        borderColor: t.danger,
        borderWidth: stroke.thin,
        borderRadius: radius.medium,
        paddingHorizontal: space.md,
        paddingVertical: space.sm,
      }}
    >
      <Text style={{ color: t.danger, fontSize: font.small, fontWeight: "600", flexShrink: 1 }}>
        即将{pending.label}（3 秒内可撤销）
      </Text>
      <View style={row}>
        <Button theme={theme} size="sm" variant="secondary" label="撤销" onPress={onUndo} />
        <Button
          theme={theme}
          size="sm"
          variant="danger"
          label="立即执行"
          disabled={disabled}
          onPress={onCommitNow}
        />
      </View>
    </View>
  );
}

function HitstopStrip({ theme, label }: { theme: PluginTheme; label: string }) {
  const t = createUiTokens(theme);
  return (
    <View
      style={{
        flexDirection: "row",
        alignItems: "center",
        gap: space.xs,
        paddingHorizontal: space.sm,
        paddingVertical: space.xs,
        borderRadius: radius.small,
        backgroundColor: t.surface0,
        alignSelf: "flex-start",
      }}
    >
      <Text style={{ color: t.foreground, fontSize: font.small, fontWeight: "600" }}>{label}</Text>
    </View>
  );
}

function stepDotTone(status: PhaseStepStatus): Tone {
  if (status === "error") return "danger";
  if (status === "done") return "success";
  return "muted";
}

function formatCheckLabel(check: FactoryV2CheckRun): string {
  const counts: string[] = [];
  if (check.passed !== undefined) counts.push(`${check.passed} 通过`);
  if (check.failed !== undefined && check.failed > 0) counts.push(`${check.failed} 未通过`);
  return counts.length > 0 ? `${check.command} (${counts.join(", ")})` : check.command;
}

export function FactoryV2ConstraintsStrip({
  theme,
  run,
}: {
  theme: PluginTheme;
  run: FactoryRunV2;
}) {
  const t = createUiTokens(theme);
  const constraints = run.confirmedConstraints;

  return (
    <View
      style={{
        backgroundColor: t.surface1,
        borderColor: t.border,
        borderWidth: stroke.thin,
        borderRadius: radius.medium,
        paddingHorizontal: space.md,
        paddingVertical: space.sm,
        gap: space.xs,
      }}
    >
      <Text style={{ color: t.muted, fontSize: font.small, fontWeight: "600" }}>
        目标与已确认约束
      </Text>
      {constraints.length === 0 ? (
        <Text style={{ color: t.muted, fontSize: font.small }}>暂未添加额外约束</Text>
      ) : (
        <View style={{ gap: 4 }}>
          {constraints.map((item, index) => (
            <Text key={`${index}:${item}`} selectable style={{ color: t.foreground, fontSize: font.small, lineHeight: 19 }}>
              • {item}
            </Text>
          ))}
        </View>
      )}
    </View>
  );
}

export function FactoryV2PhaseStepper({
  theme,
  run,
  compact = false,
}: {
  theme: PluginTheme;
  run: FactoryRunV2;
  compact?: boolean;
}) {
  const t = createUiTokens(theme);
  const steps = buildPhaseStepper(run);

  return (
    <View
      style={{
        flexDirection: "row",
        flexWrap: compact ? "wrap" : "nowrap",
        alignItems: "center",
        gap: space.xs,
        paddingHorizontal: space.xs,
        paddingVertical: 2,
      }}
    >
      {steps.map((step, index) => {
        const active = step.status === "current" || step.status === "waiting" || step.status === "error";
        const isError = step.status === "error";
        return (
          <View
            key={step.phase}
            style={{
              flexDirection: "row",
              alignItems: "center",
              gap: space.xs,
              minWidth: 0,
            }}
          >
            {index > 0 ? <Icon name="ChevronRight" size={12} color={t.border} /> : null}
            <View
              style={{
                flexDirection: "row",
                alignItems: "center",
                gap: 6,
                paddingHorizontal: active ? space.sm : 4,
                paddingVertical: 3,
                borderRadius: radius.small,
                backgroundColor: active ? t.surface2 : "transparent",
              }}
            >
              {step.status === "done" ? (
                <Icon name="Check" size={12} color={t.muted} />
              ) : (
                <StatusDot theme={theme} tone={active ? (isError ? "danger" : "info") : stepDotTone(step.status)} size={6} />
              )}
              <Text
                numberOfLines={1}
                style={{
                  color: isError ? t.danger : active ? t.foreground : t.muted,
                  fontSize: font.small,
                  fontWeight: active ? "600" : "400",
                }}
              >
                {step.label}
              </Text>
              {active && !compact ? (
                <Text numberOfLines={1} style={{ color: t.muted, fontSize: 11 }}>
                  · {step.subLabel}
                </Text>
              ) : null}
            </View>
          </View>
        );
      })}
    </View>
  );
}

function PlanConfirmationCard({
  theme,
  run,
  readOnly,
  busy,
  onOpenAgent,
}: {
  theme: PluginTheme;
  run: FactoryRunV2;
  readOnly: boolean;
  busy: boolean;
  onOpenAgent?(agentId: string): void;
}) {
  const t = createUiTokens(theme);
  const feed = useFactoryV2Feed();
  const toast = useToast();
  const coyote = useDestructiveCoyoteAction();
  const plan = run.plan;
  const brief = plan ? buildPlanDecisionBriefV2(plan, run.planAnswers) : null;
  const leadAgentId = primaryConversationAgentId(run);

  const [answers, setAnswers] = useState<Record<string, string>>(() => ({
    ...(brief?.defaultAnswers ?? {}),
  }));
  const [customInputs, setCustomInputs] = useState<Record<string, boolean>>({});
  const [showDetails, setShowDetails] = useState(false);
  const [showNote, setShowNote] = useState(Boolean(run.planNote));
  const [note, setNote] = useState(run.planNote ?? "");
  const [revising, setRevising] = useState(false);
  const [feedback, setFeedback] = useState("");
  const disabled = readOnly || busy;

  async function handleApproveNow() {
    if (disabled) return;
    const cleanedAnswers: Record<string, string> = {};
    for (const [key, value] of Object.entries(answers)) {
      const trimmed = value.trim();
      if (trimmed.length > 0) cleanedAnswers[key] = trimmed;
    }
    setRevising(false);
    try {
      await feed.approvePlan({
        runId: run.id,
        expectedRevision: run.revision,
        answers: Object.keys(cleanedAnswers).length > 0 ? cleanedAnswers : undefined,
        note: note.trim() || undefined,
      });
      coyote.showHitstop("✓ 已开始");
      toast.show("已批准方案并开始执行", { variant: "default", durationMs: 1600 });
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "提交失败");
    }
  }

  async function handleRevise() {
    const trimmed = feedback.trim();
    if (disabled || !trimmed) return;
    try {
      await feed.revisePlan({
        runId: run.id,
        expectedRevision: run.revision,
        feedback: trimmed,
      });
      setFeedback("");
      setRevising(false);
      toast.show("已发回重新调整方向", { variant: "default", durationMs: 1600 });
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "提交意见失败");
    }
  }

  async function executeDiscard() {
    const cleanupOnDiscard = run.worktreeIsolated && feed.settings.cleanupWorktreeOnFinish;
    try {
      await feed.discardRun({
        runId: run.id,
        expectedRevision: run.revision,
        cleanupWorktree: cleanupOnDiscard,
      });
      toast.show(cleanupOnDiscard ? "已放弃改动并清理临时目录" : "已放弃任务", {
        variant: "default",
        durationMs: 1600,
      });
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "放弃失败");
      throw error;
    }
  }

  function armDiscard() {
    if (disabled) return;
    setRevising(false);
    coyote.arm({
      id: `discard:${run.id}:${run.revision}`,
      label: "放弃这个改动",
      doneLabel: "✓ 已放弃",
      execute: executeDiscard,
    });
  }

  if (!plan || !brief) {
    return (
      <View ref={coyote.bindRootRef}>
        <Card theme={theme} style={{ borderWidth: stroke.thin, borderColor: t.border }}>
          <Text style={{ color: t.muted, fontSize: font.small, fontWeight: "600" }}>等你拍板</Text>
          <Text style={{ color: t.foreground, fontSize: font.body }}>
            还没有整理出可执行方案，可以重试一次、打开负责人对话或放弃。
          </Text>
          <View style={row}>
            <Button
              theme={theme}
              variant="primary"
              label="重新规划"
              disabled={disabled}
              onPress={() => {
                void feed.controlRun({ runId: run.id, expectedRevision: run.revision, action: "retry" }).catch((error) => {
                  toast.error(error instanceof Error ? error.message : "重试失败");
                });
              }}
            />
            {leadAgentId && onOpenAgent ? (
              <Button
                theme={theme}
                variant="secondary"
                icon="MessageSquare"
                label="打开负责人对话"
                onPress={() => onOpenAgent(leadAgentId)}
              />
            ) : null}
            <Button
              theme={theme}
              variant="ghost"
              label="不要这个改动"
              disabled={disabled}
              onPress={armDiscard}
            />
          </View>
          {coyote.pending ? (
            <DestructiveUndoBar
              theme={theme}
              pending={coyote.pending}
              disabled={disabled}
              onUndo={coyote.undo}
              onCommitNow={coyote.commitNow}
            />
          ) : null}
          {coyote.hitstop ? <HitstopStrip theme={theme} label={coyote.hitstop} /> : null}
        </Card>
      </View>
    );
  }

  const executionKindLabel =
    brief.executionKindLabel ?? HUMAN_EXECUTION_KIND_LABELS[run.executionKind];
  const metaLine = [
    "等你拍板",
    executionKindLabel,
    brief.riskBadge.label,
    brief.impactLabel ?? "",
  ]
    .filter(Boolean)
    .join(" · ");

  const unconfirmedQuestions = brief.compactQuestions.filter(
    (question) => !(answers[question.id]?.trim().length),
  );
  const canApplySuggestions =
    brief.hasSuggestions &&
    Object.keys(brief.suggestedAnswers).some((id) => !(answers[id]?.trim().length));
  const needsConfirmation = unconfirmedQuestions.length > 0;

  function applyAllSuggestions() {
    if (disabled || !brief) return;
    setAnswers((prev) => {
      const next = { ...prev };
      for (const [id, value] of Object.entries(brief.suggestedAnswers)) {
        if (!next[id]?.trim()) {
          next[id] = value;
        }
      }
      return next;
    });
  }

  return (
    <View ref={coyote.bindRootRef}>
      <Card theme={theme} style={{ borderWidth: stroke.thin, borderColor: t.border }}>
        <View style={{ ...row, justifyContent: "space-between" }}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs, flex: 1, minWidth: 0 }}>
            <StatusDot theme={theme} tone={brief.riskBadge.level === "high" ? "danger" : "muted"} size={6} />
            <Text style={{ color: t.muted, fontSize: font.small, fontWeight: "500", flexShrink: 1 }}>
              {metaLine}
            </Text>
          </View>
          {leadAgentId && onOpenAgent ? (
            <Button
              theme={theme}
              size="sm"
              variant="ghost"
              icon="MessageSquare"
              label="打开负责人对话"
              onPress={() => onOpenAgent(leadAgentId)}
            />
          ) : null}
        </View>

        <Text
          selectable
          style={{ color: t.foreground, fontSize: font.title, lineHeight: 24, fontWeight: "700" }}
        >
          {brief.summary}
        </Text>

        {brief.compactQuestions.length > 0 ? (
          <View style={{ gap: space.md }}>
            {canApplySuggestions ? (
              <View style={{ ...row, justifyContent: "space-between" }}>
                <Text style={{ color: t.muted, fontSize: font.small }}>
                  以下决策需要你明确确认（AI 建议不会自动替你拍板）
                </Text>
                <Button
                  theme={theme}
                  size="sm"
                  variant="secondary"
                  label="采纳全部 AI 建议"
                  disabled={disabled}
                  onPress={applyAllSuggestions}
                />
              </View>
            ) : null}

            {brief.compactQuestions.map((question) => {
              const currentAnswer = answers[question.id] ?? "";
              const isConfirmed = currentAnswer.trim().length > 0;
              const statusLabel = isConfirmed
                ? "已选"
                : question.recommended
                  ? "AI 建议"
                  : "待确认";
              const hasOptions = question.options.length > 0;
              const isCustomOpen = !hasOptions || Boolean(customInputs[question.id]);

              return (
                <View
                  key={question.id}
                  style={{
                    gap: space.xs,
                    backgroundColor: t.surface0,
                    borderColor: t.border,
                    borderWidth: stroke.thin,
                    borderRadius: radius.medium,
                    padding: space.sm,
                  }}
                >
                  <View style={{ ...row, justifyContent: "space-between" }}>
                    <Text
                      selectable
                      style={{ color: t.foreground, fontSize: font.small, fontWeight: "600", flex: 1 }}
                    >
                      {question.prompt}
                    </Text>
                    <Badge
                      theme={theme}
                      label={statusLabel}
                      tone={isConfirmed ? "success" : "muted"}
                    />
                  </View>

                  {question.tradeoff ? (
                    <Text selectable style={{ color: t.muted, fontSize: font.small, lineHeight: 18 }}>
                      权衡：{question.tradeoff}
                    </Text>
                  ) : null}

                  {hasOptions ? (
                    <View style={row}>
                      {question.options.map((option) => {
                        const selected = currentAnswer === option.value;
                        const label = option.isRecommended
                          ? `${option.label}（AI 建议）`
                          : option.label;
                        return (
                          <Pressable
                            key={option.value}
                            accessibilityRole="button"
                            accessibilityState={{ selected, disabled }}
                            disabled={disabled}
                            onPress={() => {
                              setAnswers((prev) => ({ ...prev, [question.id]: option.value }));
                              setCustomInputs((prev) => ({ ...prev, [question.id]: false }));
                            }}
                            style={({ pressed }) => ({
                              paddingHorizontal: space.md,
                              paddingVertical: 7,
                              minHeight: 34,
                              borderRadius: radius.medium,
                              borderWidth: stroke.thin,
                              borderColor: selected ? t.foreground : t.border,
                              backgroundColor: selected ? t.surface2 : pressed ? t.surface2 : t.surface1,
                              opacity: disabled ? 0.48 : 1,
                              justifyContent: "center",
                            })}
                          >
                            <Text
                              style={{
                                color: selected ? t.foreground : t.muted,
                                fontSize: font.small,
                                fontWeight: selected ? "600" : "400",
                              }}
                            >
                              {label}
                            </Text>
                          </Pressable>
                        );
                      })}
                      <Button
                        theme={theme}
                        size="sm"
                        variant="ghost"
                        label="自定义"
                        disabled={disabled}
                        onPress={() =>
                          setCustomInputs((prev) => ({ ...prev, [question.id]: !prev[question.id] }))
                        }
                      />
                    </View>
                  ) : null}

                  {isCustomOpen ? (
                    <TextInput
                      accessibilityLabel={question.fullPrompt}
                      value={currentAnswer}
                      onChangeText={(value) => setAnswers((prev) => ({ ...prev, [question.id]: value }))}
                      placeholder="输入你的决定"
                      placeholderTextColor={t.muted}
                      editable={!disabled}
                      style={fieldStyle(theme)}
                    />
                  ) : null}
                </View>
              );
            })}
          </View>
        ) : null}

        {showNote ? (
          <View style={{ gap: space.xs }}>
            <Text style={{ color: t.muted, fontSize: font.small, fontWeight: "600" }}>
              补充约束（会同步给开发与复核）
            </Text>
            <TextInput
              accessibilityLabel="补充开发说明"
              value={note}
              onChangeText={setNote}
              placeholder="例如：不要改动已有公开接口，优先保持向后兼容"
              placeholderTextColor={t.muted}
              multiline
              editable={!disabled}
              style={[fieldStyle(theme), { minHeight: 64, textAlignVertical: "top" }]}
            />
          </View>
        ) : null}

        {needsConfirmation ? (
          <Text style={{ color: t.muted, fontSize: font.small }}>
            请先确认上方 {unconfirmedQuestions.length} 项决策{canApplySuggestions ? "，或点「采纳全部 AI 建议」" : ""}后再开始。
          </Text>
        ) : null}

        {coyote.pending ? (
          <DestructiveUndoBar
            theme={theme}
            pending={coyote.pending}
            disabled={disabled}
            onUndo={coyote.undo}
            onCommitNow={coyote.commitNow}
          />
        ) : null}

        {coyote.hitstop ? <HitstopStrip theme={theme} label={coyote.hitstop} /> : null}

        <View
          style={{
            ...row,
            justifyContent: "space-between",
            paddingTop: space.sm,
            borderTopWidth: stroke.thin,
            borderTopColor: t.border,
          }}
        >
          <View style={row}>
            <Button
              theme={theme}
              variant="primary"
              label={busy ? "正在开始…" : "批准并开始"}
              busy={busy}
              disabled={disabled || needsConfirmation}
              onPress={() => void handleApproveNow()}
            />
            <Button
              theme={theme}
              variant="secondary"
              label="换个方向"
              disabled={disabled}
              onPress={() => {
                setRevising((open) => !open);
              }}
            />
            <Button
              theme={theme}
              variant="ghost"
              size="sm"
              label={showNote ? "收起补充说明" : "补充说明"}
              disabled={disabled}
              onPress={() => setShowNote((open) => !open)}
            />
            <Button
              theme={theme}
              variant="ghost"
              size="sm"
              label="不要这个改动"
              disabled={disabled}
              onPress={armDiscard}
            />
          </View>

          <Button
            theme={theme}
            variant="ghost"
            size="sm"
            icon={showDetails ? "ChevronUp" : "ChevronDown"}
            expanded={showDetails}
            label={
              showDetails
                ? "收起细节"
                : brief.hiddenDetailSummary
                  ? `展开细节 · ${brief.hiddenDetailSummary}`
                  : "展开细节"
            }
            onPress={() => setShowDetails((open) => !open)}
          />
        </View>

        {revising ? (
          <View
            style={{
              gap: space.sm,
              backgroundColor: t.surface0,
              borderColor: t.border,
              borderWidth: stroke.thin,
              borderRadius: radius.medium,
              padding: space.md,
            }}
          >
            <Text style={{ color: t.foreground, fontSize: font.small, fontWeight: "600" }}>
              告诉负责人怎么调整方向
            </Text>
            <TextInput
              accessibilityLabel="方向调整意见"
              value={feedback}
              onChangeText={setFeedback}
              placeholder="例如：缩小改动范围，或换一种实现方式"
              placeholderTextColor={t.muted}
              multiline
              editable={!disabled}
              style={[fieldStyle(theme), { minHeight: 72, textAlignVertical: "top" }]}
            />
            <View style={row}>
              <Button
                theme={theme}
                variant="primary"
                size="sm"
                label={busy ? "正在发送…" : "发送重规划"}
                disabled={disabled || feedback.trim().length === 0}
                onPress={() => void handleRevise()}
              />
              <Button
                theme={theme}
                variant="ghost"
                size="sm"
                label="取消"
                disabled={disabled}
                onPress={() => setRevising(false)}
              />
            </View>
          </View>
        ) : null}

        {showDetails ? (
          <View
            style={{
              gap: space.md,
              backgroundColor: t.surface0,
              borderColor: t.border,
              borderWidth: stroke.thin,
              borderRadius: radius.medium,
              padding: space.md,
            }}
          >
            <View style={{ gap: space.xs }}>
              <Text style={{ color: t.muted, fontSize: font.small, fontWeight: "600" }}>实施步骤</Text>
              {plan.steps.map((step, index) => (
                <View key={`${index}:${step}`} style={{ flexDirection: "row", alignItems: "flex-start", gap: space.xs }}>
                  <Text style={{ color: t.muted, fontSize: font.small, fontWeight: "600", minWidth: 18 }}>
                    {index + 1}.
                  </Text>
                  <Text selectable style={{ color: t.foreground, fontSize: font.small, lineHeight: 19, flex: 1 }}>
                    {step}
                  </Text>
                </View>
              ))}
            </View>

            <View style={{ gap: space.xs }}>
              <Text style={{ color: t.muted, fontSize: font.small, fontWeight: "600" }}>验收标准</Text>
              {plan.acceptance.map((item, index) => (
                <Text key={`${index}:${item}`} selectable style={{ color: t.foreground, fontSize: font.small, lineHeight: 19 }}>
                  • {item}
                </Text>
              ))}
            </View>

            {plan.affectedAreas.length > 0 ? (
              <View style={{ gap: space.xs }}>
                <Text style={{ color: t.muted, fontSize: font.small, fontWeight: "600" }}>涉及区域</Text>
                <View style={row}>
                  {plan.affectedAreas.map((area) => (
                    <Badge key={area} theme={theme} label={area} tone="muted" />
                  ))}
                </View>
              </View>
            ) : null}

            {plan.commands.length > 0 ? (
              <View style={{ gap: space.xs }}>
                <Text style={{ color: t.muted, fontSize: font.small, fontWeight: "600" }}>自动检查命令</Text>
                <View style={row}>
                  {plan.commands.map((command) => (
                    <View
                      key={command}
                      style={{
                        backgroundColor: t.surface1,
                        borderColor: t.border,
                        borderWidth: stroke.thin,
                        borderRadius: radius.small,
                        paddingHorizontal: space.sm,
                        paddingVertical: space.xs,
                      }}
                    >
                      <Text selectable style={{ color: t.foreground, fontFamily: MONO_FONT, fontSize: font.small }}>
                        {command}
                      </Text>
                    </View>
                  ))}
                </View>
              </View>
            ) : null}
          </View>
        ) : null}
      </Card>
    </View>
  );
}

function RunningProgressCard({
  theme,
  run,
  readOnly,
  busy,
  onOpenAgent,
}: {
  theme: PluginTheme;
  run: FactoryRunV2;
  readOnly: boolean;
  busy: boolean;
  onOpenAgent?(agentId: string): void;
}) {
  const t = createUiTokens(theme);
  const feed = useFactoryV2Feed();
  const toast = useToast();
  const now = useFactoryV2Clock(true);
  const disabled = readOnly || busy;

  const progressLabel = latestProgressLabelV2(run);
  const stall = detectRunStallV2(run, now);
  const conversationAgentId = primaryConversationAgentId(run);
  const isDelivering = run.phase === "review";
  const recentChecks = run.checkRuns.slice(-3).reverse();
  const elapsedLabel =
    stall.elapsedMs >= 1000 ? `已等待 ${formatDurationMs(stall.elapsedMs)}` : formatCompactTimeV2(run.updatedAt, now);

  async function handleControl(action: "pause" | "retry") {
    if (disabled) return;
    try {
      await feed.controlRun({
        runId: run.id,
        expectedRevision: run.revision,
        action,
      });
      toast.show(action === "pause" ? "已暂停" : "正在重试这一步", {
        variant: "default",
        durationMs: 1600,
      });
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "操作失败");
    }
  }

  return (
    <Card theme={theme} style={{ borderWidth: stroke.thin, borderColor: t.border }}>
      <View style={{ ...row, justifyContent: "space-between" }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, flex: 1, minWidth: 0 }}>
          <StatusDot theme={theme} tone={stall.stalled ? "warning" : "info"} size={7} />
          <Text style={{ color: t.foreground, fontSize: font.title, fontWeight: "600", flexShrink: 1 }}>
            {progressLabel}
          </Text>
          {run.phase === "build" && run.reworkRound > 0 ? (
            <Text style={{ color: t.muted, fontSize: font.small }}>
              · 第 {run.reworkRound}/{run.maxRework} 轮修改
            </Text>
          ) : null}
        </View>
        <Text style={{ color: t.muted, fontSize: font.small }}>{elapsedLabel}</Text>
      </View>

      <Text style={{ color: t.muted, fontSize: font.body, lineHeight: 21 }}>
        {run.phase === "prepare"
          ? "负责人正在只读调查项目并整理方向方案，完成后会通知你拍板。"
          : isDelivering
            ? "正在按你选的方式完成交付。"
            : run.activeSlot === "reviewer"
              ? "正在做独立把关，通过后就可以直接验收。"
              : run.executionKind === "ops-local"
                ? "正在本地环境中执行调查/运维步骤并记录证据。"
                : "正在独立分支上写改动并自动跑检查，你可以去做别的事。"}
      </Text>

      {recentChecks.length > 0 ? (
        <View style={{ gap: space.xs }}>
          {recentChecks.map((check) => (
            <View
              key={check.id}
              style={{ flexDirection: "row", alignItems: "center", gap: space.xs }}
            >
              <StatusDot theme={theme} tone={check.exitCode === 0 ? "success" : "danger"} size={6} />
              <Text numberOfLines={1} style={{ color: t.muted, fontFamily: MONO_FONT, fontSize: font.small, flexShrink: 1 }}>
                {formatCheckLabel(check)}
              </Text>
            </View>
          ))}
        </View>
      ) : null}

      {stall.stalled ? (
        <View
          style={{
            backgroundColor: t.tint(t.warning),
            borderColor: t.warning,
            borderWidth: stroke.thin,
            borderRadius: radius.medium,
            padding: space.md,
            gap: space.sm,
          }}
        >
          <Text style={{ color: t.warning, fontSize: font.small, fontWeight: "700" }}>
            等待较久
          </Text>
          {stall.hint ? (
            <Text style={{ color: t.foreground, fontSize: font.small, lineHeight: 19 }}>
              {stall.hint}
            </Text>
          ) : null}
          <View style={row}>
            {conversationAgentId && onOpenAgent ? (
              <Button
                theme={theme}
                size="sm"
                variant="secondary"
                icon="MessageSquare"
                label="打开负责人对话"
                onPress={() => onOpenAgent(conversationAgentId)}
              />
            ) : null}
            {!isDelivering ? (
              <>
                <Button
                  theme={theme}
                  size="sm"
                  variant="secondary"
                  icon="RotateCcw"
                  label="重试这一步"
                  disabled={disabled}
                  onPress={() => void handleControl("retry")}
                />
                <Button
                  theme={theme}
                  size="sm"
                  variant="ghost"
                  icon="Pause"
                  label="暂停"
                  disabled={disabled}
                  onPress={() => void handleControl("pause")}
                />
              </>
            ) : null}
          </View>
        </View>
      ) : (
        <View style={row}>
          {conversationAgentId && onOpenAgent ? (
            <Button
              theme={theme}
              variant="secondary"
              size="sm"
              icon="MessageSquare"
              label="打开负责人对话"
              onPress={() => onOpenAgent(conversationAgentId)}
            />
          ) : null}
          {!isDelivering ? (
            <Button
              theme={theme}
              variant="ghost"
              size="sm"
              icon="Pause"
              label={busy ? "正在暂停…" : "暂停"}
              disabled={disabled}
              onPress={() => void handleControl("pause")}
            />
          ) : null}
        </View>
      )}
    </Card>
  );
}

function AcceptanceFocusCard({
  theme,
  run,
  readOnly,
  busy,
  onOpenAgent,
}: {
  theme: PluginTheme;
  run: FactoryRunV2;
  readOnly: boolean;
  busy: boolean;
  onOpenAgent?(agentId: string): void;
}) {
  const t = createUiTokens(theme);
  const feed = useFactoryV2Feed();
  const toast = useToast();
  const coyote = useDestructiveCoyoteAction();
  const proofBrief = buildAcceptanceProofBriefV2(run);
  const summary = buildAcceptanceSummary(run);
  const leadAgentId = primaryConversationAgentId(run);
  const isOpsLocal = run.executionKind === "ops-local";

  const [deliveryMode, setDeliveryMode] = useState<FactoryV2DeliveryMode>(() =>
    isOpsLocal ? "complete-report" : "merge-local",
  );
  const [cleanupWorktree, setCleanupWorktree] = useState<boolean>(
    run.worktreeIsolated ? feed.settings.cleanupWorktreeOnFinish : false,
  );
  const [allowBlockedAccept, setAllowBlockedAccept] = useState(false);
  const [targetBranch, setTargetBranch] = useState("");
  const [prTitle, setPrTitle] = useState("");
  const [selectedAdvisories, setSelectedAdvisories] = useState<readonly string[]>([]);
  const [changeFeedback, setChangeFeedback] = useState("");
  const [showChangeForm, setShowChangeForm] = useState(false);
  const [showDetails, setShowDetails] = useState(false);
  const [runningChecks, setRunningChecks] = useState(false);

  const disabled = readOnly || busy;
  const isBlocked = proofBrief.proofTone === "blocked";
  const needsChecks = summary.verifiedChecks.length === 0;
  const effectiveMode: FactoryV2DeliveryMode = isOpsLocal ? "complete-report" : deliveryMode;
  const requiresBlockedOverride =
    !isOpsLocal &&
    summary.blockers.length > 0 &&
    (effectiveMode === "merge-local" || effectiveMode === "push-pr");

  function handleModeChange(next: FactoryV2DeliveryMode) {
    setDeliveryMode(next);
    setAllowBlockedAccept(false);
    setCleanupWorktree(
      !run.worktreeIsolated || next === "keep-branch" || next === "complete-report"
        ? false
        : feed.settings.cleanupWorktreeOnFinish,
    );
  }

  function toggleAdvisory(item: string) {
    setSelectedAdvisories((current) =>
      current.includes(item) ? current.filter((entry) => entry !== item) : [...current, item],
    );
  }

  async function openExternal(url: string) {
    const safe = safeUrlV2(url);
    if (!safe) {
      toast.error("链接无效，仅支持不含认证信息的 HTTP/HTTPS 地址");
      return;
    }
    try {
      await openExternalUrl(safe);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "无法打开链接");
    }
  }

  async function handleRunChecks() {
    if (disabled || runningChecks) return;
    setRunningChecks(true);
    try {
      await feed.runChecks({ runId: run.id, withPreview: true });
      toast.show("自动检查已完成", { variant: "default", durationMs: 1600 });
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "检查失败");
    } finally {
      setRunningChecks(false);
    }
  }

  async function handleAcceptNow() {
    if (disabled || (requiresBlockedOverride && !allowBlockedAccept)) return;
    setShowChangeForm(false);
    try {
      await feed.acceptRun({
        runId: run.id,
        expectedRevision: run.revision,
        mode: effectiveMode,
        targetBranch: !isOpsLocal ? targetBranch.trim() || undefined : undefined,
        prTitle: effectiveMode === "push-pr" ? prTitle.trim() || undefined : undefined,
        cleanupWorktree:
          !run.worktreeIsolated || effectiveMode === "keep-branch" || effectiveMode === "complete-report"
            ? false
            : cleanupWorktree,
        allowBlockedAccept: requiresBlockedOverride ? allowBlockedAccept : undefined,
      });
      coyote.showHitstop(isOpsLocal ? "✓ 已归档" : "✓ 已交付");
      toast.show(`已完成 · ${HUMAN_DELIVERY_LABELS[effectiveMode]}`, {
        variant: "default",
        durationMs: 1800,
      });
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "交付失败");
    }
  }

  async function handleRequestChanges() {
    const trimmed = changeFeedback.trim();
    if (disabled || (trimmed.length === 0 && selectedAdvisories.length === 0)) return;
    try {
      await feed.requestChanges({
        runId: run.id,
        expectedRevision: run.revision,
        feedback: trimmed,
        selectedAdvisories: [...selectedAdvisories],
      });
      setChangeFeedback("");
      setSelectedAdvisories([]);
      setShowChangeForm(false);
      toast.show("已退回继续修改", { variant: "default", durationMs: 1600 });
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "提交修改要求失败");
    }
  }

  async function executeDiscard() {
    const cleanupOnDiscard = run.worktreeIsolated && feed.settings.cleanupWorktreeOnFinish;
    try {
      await feed.discardRun({
        runId: run.id,
        expectedRevision: run.revision,
        cleanupWorktree: cleanupOnDiscard,
      });
      toast.show(
        cleanupOnDiscard ? "已放弃改动并清理临时目录" : "已放弃任务（保留原目录）",
        { variant: "default", durationMs: 1600 },
      );
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "放弃失败");
      throw error;
    }
  }

  function armDiscard() {
    if (disabled) return;
    setShowChangeForm(false);
    coyote.arm({
      id: `discard:${run.id}:${run.revision}`,
      label: "放弃这个改动",
      doneLabel: "✓ 已放弃",
      execute: executeDiscard,
    });
  }

  const latestChecks = [...summary.failedChecks, ...summary.verifiedChecks];
  const canRequestChanges = changeFeedback.trim().length > 0 || selectedAdvisories.length > 0;

  return (
    <View ref={coyote.bindRootRef}>
      <Card theme={theme} style={{ borderWidth: stroke.thin, borderColor: t.border }}>
        <View style={{ ...row, justifyContent: "space-between" }}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs }}>
            <StatusDot
              theme={theme}
              tone={isBlocked ? "danger" : proofBrief.proofTone === "ready" ? "success" : "warning"}
              size={6}
            />
            <Text style={{ color: isBlocked ? t.danger : t.muted, fontSize: font.small, fontWeight: "600" }}>
              {proofBrief.verdictLabel} · {HUMAN_EXECUTION_KIND_LABELS[run.executionKind]}
            </Text>
          </View>
          {leadAgentId && onOpenAgent ? (
            <Button
              theme={theme}
              size="sm"
              variant="ghost"
              icon="MessageSquare"
              label="打开负责人对话"
              onPress={() => onOpenAgent(leadAgentId)}
            />
          ) : null}
        </View>

        <Text
          selectable
          style={{ color: t.foreground, fontSize: font.title, fontWeight: "700", lineHeight: 24 }}
        >
          {proofBrief.headline}
        </Text>

        <View
          style={{
            flexDirection: "row",
            flexWrap: "wrap",
            alignItems: "center",
            justifyContent: "space-between",
            gap: space.sm,
            backgroundColor: isBlocked ? t.tint(t.danger) : t.surface0,
            borderColor: isBlocked ? t.danger : t.border,
            borderWidth: stroke.thin,
            borderRadius: radius.medium,
            paddingHorizontal: space.md,
            paddingVertical: space.sm,
          }}
        >
          <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, flex: 1, minWidth: 160 }}>
            <Icon
              name={proofBrief.proofTone === "ready" ? "Check" : isBlocked ? "AlertTriangle" : "AlertCircle"}
              size={14}
              color={isBlocked ? t.danger : proofBrief.proofTone === "ready" ? t.success : t.muted}
            />
            <Text style={{ color: t.foreground, fontSize: font.small, fontWeight: "500", flex: 1 }}>
              {proofBrief.proofLine}
            </Text>
          </View>
          <View style={row}>
            {needsChecks ? (
              <Button
                theme={theme}
                size="sm"
                variant="secondary"
                icon="Play"
                label={runningChecks ? "检查中…" : "跑一下检查"}
                disabled={disabled || runningChecks}
                onPress={() => void handleRunChecks()}
              />
            ) : null}
            {proofBrief.previewUrl ? (
              <Button
                theme={theme}
                size="sm"
                variant="secondary"
                icon="ExternalLink"
                label="打开预览"
                onPress={() => void openExternal(proofBrief.previewUrl!)}
              />
            ) : null}
          </View>
        </View>

        {summary.blockers.length > 0 ? (
          <View
            style={{
              backgroundColor: t.tint(t.danger),
              borderColor: t.danger,
              borderWidth: stroke.thin,
              borderRadius: radius.medium,
              padding: space.md,
              gap: space.xs,
            }}
          >
            <Text style={{ color: t.danger, fontSize: font.small, fontWeight: "700" }}>
              {summary.reworkCapHit
                ? `有未解决的阻塞问题（已达 ${run.reworkRound}/${run.maxRework} 轮修改上限）`
                : "有未解决的阻塞问题"}
            </Text>
            {summary.blockers.map((item, index) => (
              <Text key={`${index}:${item}`} selectable style={{ color: t.foreground, fontSize: font.small, lineHeight: 19 }}>
                • {item}
              </Text>
            ))}
          </View>
        ) : null}

        {coyote.pending ? (
          <DestructiveUndoBar
            theme={theme}
            pending={coyote.pending}
            disabled={disabled}
            onUndo={coyote.undo}
            onCommitNow={coyote.commitNow}
          />
        ) : null}

        {coyote.hitstop ? <HitstopStrip theme={theme} label={coyote.hitstop} /> : null}

        <View
          style={{
            gap: space.sm,
            paddingTop: space.sm,
            borderTopWidth: stroke.thin,
            borderTopColor: t.border,
          }}
        >
          {!isOpsLocal ? (
            <View style={row}>
              {GIT_DELIVERY_MODE_OPTIONS.map(([modeId, modeLabel]) => {
                const selected = deliveryMode === modeId;
                return (
                  <Pressable
                    key={modeId}
                    accessibilityRole="button"
                    accessibilityState={{ selected, disabled }}
                    disabled={disabled}
                    onPress={() => handleModeChange(modeId)}
                    style={({ pressed }) => ({
                      paddingHorizontal: space.md,
                      paddingVertical: 7,
                      minHeight: 34,
                      borderRadius: radius.medium,
                      borderWidth: stroke.thin,
                      borderColor: selected ? t.foreground : t.border,
                      backgroundColor: selected ? t.surface2 : pressed ? t.surface2 : t.surface0,
                      opacity: disabled ? 0.48 : 1,
                      justifyContent: "center",
                    })}
                  >
                    <Text
                      style={{
                        color: selected ? t.foreground : t.muted,
                        fontSize: font.small,
                        fontWeight: selected ? "600" : "400",
                      }}
                    >
                      {modeLabel}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
          ) : null}

          {requiresBlockedOverride ? (
            <Pressable
              accessibilityRole="checkbox"
              accessibilityState={{ checked: allowBlockedAccept, disabled }}
              disabled={disabled}
              onPress={() => setAllowBlockedAccept((checked) => !checked)}
              style={({ pressed }) => ({
                flexDirection: "row",
                alignItems: "center",
                gap: space.sm,
                paddingVertical: space.xs,
                opacity: pressed ? 0.72 : 1,
              })}
            >
              <Icon
                name={allowBlockedAccept ? "CheckSquare" : "Square"}
                size={16}
                color={allowBlockedAccept ? t.danger : t.muted}
              />
              <Text style={{ color: t.danger, fontSize: font.small, fontWeight: "600", flex: 1 }}>
                忽略阻塞强制交付（我已人工核对风险）
              </Text>
            </Pressable>
          ) : null}

          <View style={{ ...row, justifyContent: "space-between" }}>
            <View style={row}>
              <Button
                theme={theme}
                variant="primary"
                label={
                  busy
                    ? isOpsLocal
                      ? "正在归档…"
                      : "正在交付…"
                    : isOpsLocal
                      ? "完成并归档报告"
                      : "采纳交付"
                }
                busy={busy}
                disabled={disabled || (requiresBlockedOverride && !allowBlockedAccept)}
                onPress={() => void handleAcceptNow()}
              />
              <Button
                theme={theme}
                variant="secondary"
                label={selectedAdvisories.length > 0 ? `继续改 (${selectedAdvisories.length})` : "继续改"}
                disabled={disabled}
                onPress={() => {
                  setShowChangeForm((open) => !open);
                }}
              />
              <Button
                theme={theme}
                variant="ghost"
                size="sm"
                label="不要这个改动"
                disabled={disabled}
                onPress={armDiscard}
              />
            </View>

            <Button
              theme={theme}
              variant="ghost"
              size="sm"
              icon={showDetails ? "ChevronUp" : "ChevronDown"}
              expanded={showDetails}
              label={
                showDetails
                  ? "收起细节"
                  : proofBrief.hiddenDetailSummary
                    ? `展开细节 · ${proofBrief.hiddenDetailSummary}`
                    : "展开细节"
              }
              onPress={() => setShowDetails((open) => !open)}
            />
          </View>
        </View>

        {showChangeForm ? (
          <View
            style={{
              backgroundColor: t.surface0,
              borderColor: t.border,
              borderWidth: stroke.thin,
              borderRadius: radius.medium,
              padding: space.md,
              gap: space.sm,
            }}
          >
            <Text style={{ color: t.foreground, fontSize: font.small, fontWeight: "600" }}>
              说明还想改哪些地方
            </Text>
            <TextInput
              accessibilityLabel="修改要求"
              value={changeFeedback}
              onChangeText={setChangeFeedback}
              placeholder="简述需要调整的地方（也可在展开细节中勾选建议）"
              placeholderTextColor={t.muted}
              multiline
              editable={!disabled}
              style={[fieldStyle(theme), { minHeight: 72, textAlignVertical: "top" }]}
            />
            <View style={row}>
              <Button
                theme={theme}
                variant="primary"
                size="sm"
                label={busy ? "正在发送…" : "发送并返回修改"}
                disabled={disabled || !canRequestChanges}
                onPress={() => void handleRequestChanges()}
              />
              <Button
                theme={theme}
                variant="ghost"
                size="sm"
                label="取消"
                disabled={disabled}
                onPress={() => setShowChangeForm(false)}
              />
            </View>
          </View>
        ) : null}

        {showDetails ? (
          <View
            style={{
              gap: space.md,
              backgroundColor: t.surface0,
              borderColor: t.border,
              borderWidth: stroke.thin,
              borderRadius: radius.medium,
              padding: space.md,
            }}
          >
            <View style={{ ...row, justifyContent: "space-between" }}>
              <View style={row}>
                <Text style={{ color: t.muted, fontSize: font.small, fontWeight: "600" }}>自动检查明细</Text>
                {summary.changedFilesCount > 0 ? (
                  <Text style={{ color: t.muted, fontSize: font.small }}>
                    · {summary.changedFilesCount} 个变更文件
                  </Text>
                ) : null}
                {summary.commitSha ? (
                  <Text style={{ color: t.muted, fontFamily: MONO_FONT, fontSize: font.small }}>
                    · {summary.commitSha.slice(0, 8)}
                  </Text>
                ) : null}
              </View>
              <Button
                theme={theme}
                size="sm"
                variant="ghost"
                icon="RefreshCw"
                label={runningChecks ? "检查中…" : "重新检查"}
                disabled={disabled || runningChecks}
                onPress={() => void handleRunChecks()}
              />
            </View>

            {latestChecks.length === 0 ? (
              <Text style={{ color: t.muted, fontSize: font.small }}>尚无自动检查记录。</Text>
            ) : (
              <View style={{ gap: space.xs }}>
                {latestChecks.map((check) => {
                  const ok = check.exitCode === 0;
                  const safeLog = safeUrlV2(check.logUrl);
                  const counts: string[] = [];
                  if (check.passed !== undefined) counts.push(`通过 ${check.passed}`);
                  if (check.failed !== undefined && check.failed > 0) counts.push(`未通过 ${check.failed}`);
                  if (check.skipped !== undefined && check.skipped > 0) counts.push(`跳过 ${check.skipped}`);
                  return (
                    <View
                      key={check.id}
                      style={{
                        flexDirection: "row",
                        flexWrap: "wrap",
                        alignItems: "center",
                        justifyContent: "space-between",
                        gap: space.sm,
                        backgroundColor: t.surface1,
                        borderColor: ok ? t.border : t.danger,
                        borderWidth: stroke.thin,
                        borderRadius: radius.medium,
                        paddingHorizontal: space.sm,
                        paddingVertical: space.xs,
                      }}
                    >
                      <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, flex: 1, minWidth: 160 }}>
                        <StatusDot theme={theme} tone={ok ? "success" : "danger"} size={6} />
                        <Text
                          selectable
                          numberOfLines={1}
                          style={{
                            color: t.foreground,
                            fontFamily: MONO_FONT,
                            fontSize: font.small,
                            flexShrink: 1,
                          }}
                        >
                          {check.command}
                        </Text>
                      </View>
                      <View style={row}>
                        <Text style={{ color: t.muted, fontSize: font.small }}>
                          {[ok ? "通过" : `退出码 ${check.exitCode}`, ...counts, formatDurationMs(check.durationMs)].join(" · ")}
                        </Text>
                        {safeLog ? (
                          <Button
                            theme={theme}
                            size="sm"
                            variant="ghost"
                            icon="ExternalLink"
                            label="日志"
                            onPress={() => void openExternal(safeLog)}
                          />
                        ) : null}
                      </View>
                    </View>
                  );
                })}
              </View>
            )}

            {!proofBrief.previewUrl ? (
              <Text style={{ color: t.muted, fontSize: font.small }}>
                预览状态：{summary.previewState.note}
              </Text>
            ) : null}

            {summary.unverified.length > 0 ? (
              <View style={{ gap: space.xs }}>
                <Text style={{ color: t.muted, fontSize: font.small, fontWeight: "600" }}>
                  待人工核对项
                </Text>
                {summary.unverified.map((item, index) => (
                  <Text key={`${index}:${item}`} selectable style={{ color: t.foreground, fontSize: font.small, lineHeight: 19 }}>
                    • {item}
                  </Text>
                ))}
              </View>
            ) : null}

            {summary.advisories.length > 0 ? (
              <View style={{ gap: space.xs }}>
                <Text style={{ color: t.muted, fontSize: font.small, fontWeight: "600" }}>
                  可选改进建议（不阻塞交付，勾选可随「继续改」一起改）
                </Text>
                {summary.advisories.map((item) => {
                  const checked = selectedAdvisories.includes(item);
                  return (
                    <Pressable
                      key={item}
                      accessibilityRole="checkbox"
                      accessibilityState={{ checked, disabled }}
                      disabled={disabled}
                      onPress={() => {
                        toggleAdvisory(item);
                        if (!checked) setShowChangeForm(true);
                      }}
                      style={({ pressed }) => ({
                        flexDirection: "row",
                        alignItems: "flex-start",
                        gap: space.sm,
                        paddingVertical: space.xs,
                        opacity: pressed ? 0.72 : 1,
                      })}
                    >
                      <Icon
                        name={checked ? "CheckSquare" : "Square"}
                        size={15}
                        color={checked ? t.foreground : t.muted}
                      />
                      <Text style={{ color: t.foreground, fontSize: font.small, lineHeight: 19, flex: 1 }}>
                        {item}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>
            ) : null}

            {!isOpsLocal && (effectiveMode === "merge-local" || effectiveMode === "push-pr") ? (
              <View
                style={{
                  gap: space.sm,
                  paddingTop: space.sm,
                  borderTopWidth: stroke.thin,
                  borderTopColor: t.border,
                }}
              >
                <Text style={{ color: t.muted, fontSize: font.small, fontWeight: "600" }}>交付选项</Text>
                <TextInput
                  accessibilityLabel="目标分支"
                  value={targetBranch}
                  onChangeText={setTargetBranch}
                  placeholder="目标分支（留空使用项目默认分支）"
                  placeholderTextColor={t.muted}
                  editable={!disabled}
                  style={fieldStyle(theme)}
                />
                {effectiveMode === "push-pr" ? (
                  <TextInput
                    accessibilityLabel="PR 标题"
                    value={prTitle}
                    onChangeText={setPrTitle}
                    placeholder="PR 标题（留空使用任务标题）"
                    placeholderTextColor={t.muted}
                    editable={!disabled}
                    style={fieldStyle(theme)}
                  />
                ) : null}
                {run.worktreeIsolated ? (
                  <SettingsSwitch
                    label="完成后自动清理临时目录"
                    hint="关闭后将保留独立工作目录供手动检查。"
                    value={cleanupWorktree}
                    disabled={disabled}
                    onValueChange={setCleanupWorktree}
                  />
                ) : null}
              </View>
            ) : null}
          </View>
        ) : null}
      </Card>
    </View>
  );
}

function RecoveryCard({
  theme,
  run,
  readOnly,
  busy,
  onOpenAgent,
}: {
  theme: PluginTheme;
  run: FactoryRunV2;
  readOnly: boolean;
  busy: boolean;
  onOpenAgent?(agentId: string): void;
}) {
  const t = createUiTokens(theme);
  const feed = useFactoryV2Feed();
  const toast = useToast();
  const coyote = useDestructiveCoyoteAction();
  const isFailed = run.status === "failed";
  const disabled = readOnly || busy;
  const conversationAgentId = primaryConversationAgentId(run);

  async function handleControl(action: "resume" | "retry") {
    if (disabled) return;
    try {
      await feed.controlRun({
        runId: run.id,
        expectedRevision: run.revision,
        action,
      });
      toast.show(action === "resume" ? "已继续执行" : "已开始重试", {
        variant: "default",
        durationMs: 1600,
      });
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "恢复失败");
    }
  }

  async function executeDiscard() {
    try {
      await feed.discardRun({
        runId: run.id,
        expectedRevision: run.revision,
        cleanupWorktree: run.worktreeIsolated && feed.settings.cleanupWorktreeOnFinish,
      });
      toast.show("已放弃任务", { variant: "default", durationMs: 1600 });
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "放弃失败");
      throw error;
    }
  }

  function armDiscard() {
    if (disabled) return;
    coyote.arm({
      id: `discard:${run.id}:${run.revision}`,
      label: "放弃这个改动",
      doneLabel: "✓ 已放弃",
      execute: executeDiscard,
    });
  }

  return (
    <View ref={coyote.bindRootRef}>
      <Card
        theme={theme}
        tone={isFailed ? "danger" : "warning"}
        style={{ borderWidth: stroke.thin, borderColor: isFailed ? t.danger : t.warning }}
      >
        <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs }}>
          <Icon name={isFailed ? "AlertTriangle" : "PauseCircle"} size={15} color={isFailed ? t.danger : t.warning} />
          <Text style={{ color: isFailed ? t.danger : t.warning, fontSize: font.small, fontWeight: "700" }}>
            {isFailed ? "遇到问题 · 需要处理" : "已暂停 · 可一键继续"}
          </Text>
        </View>
        <Text selectable style={{ color: t.foreground, fontSize: font.body, lineHeight: 21 }}>
          {run.lastError?.trim() ||
            (isFailed
              ? "这一步没有顺利完成，可以重试一次或点「打开负责人对话」排查。"
              : "任务已暂停，当前进展已保留。")}
        </Text>
        {coyote.pending ? (
          <DestructiveUndoBar
            theme={theme}
            pending={coyote.pending}
            disabled={disabled}
            onUndo={coyote.undo}
            onCommitNow={coyote.commitNow}
          />
        ) : null}
        {coyote.hitstop ? <HitstopStrip theme={theme} label={coyote.hitstop} /> : null}
        <View style={row}>
          {!isFailed ? (
            <Button
              theme={theme}
              variant="primary"
              label={busy ? "正在继续…" : "继续做"}
              busy={busy}
              disabled={disabled}
              onPress={() => void handleControl("resume")}
            />
          ) : null}
          <Button
            theme={theme}
            variant={isFailed ? "primary" : "secondary"}
            label={busy ? "正在重试…" : "重试这一步"}
            busy={isFailed && busy}
            disabled={disabled}
            onPress={() => void handleControl("retry")}
          />
          {conversationAgentId && onOpenAgent ? (
            <Button
              theme={theme}
              variant="ghost"
              size="sm"
              icon="MessageSquare"
              label="打开负责人对话"
              onPress={() => onOpenAgent(conversationAgentId)}
            />
          ) : null}
          <Button
            theme={theme}
            variant="ghost"
            size="sm"
            label="不要这个改动"
            disabled={disabled}
            onPress={armDiscard}
          />
        </View>
      </Card>
    </View>
  );
}

function TerminalSummaryCard({
  theme,
  run,
  readOnly,
  busy,
  onOpenAgent,
}: {
  theme: PluginTheme;
  run: FactoryRunV2;
  readOnly: boolean;
  busy: boolean;
  onOpenAgent?(agentId: string): void;
}) {
  const t = createUiTokens(theme);
  const feed = useFactoryV2Feed();
  const toast = useToast();
  const coyote = useDestructiveCoyoteAction();
  const isDone = run.phase === "done" || run.status === "done";
  const prUrl = safeUrlV2(run.delivery?.prUrl);
  const leadAgentId = primaryConversationAgentId(run);
  const disabled = readOnly || busy;

  async function openPr() {
    if (!prUrl) return;
    try {
      await openExternalUrl(prUrl);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "无法打开 PR 链接");
    }
  }

  async function executeDelete() {
    try {
      await feed.deleteRuns({ runIds: [run.id] });
      toast.show("已删除记录", { variant: "default", durationMs: 1600 });
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "删除失败");
      throw error;
    }
  }

  function armDelete() {
    if (disabled) return;
    coyote.arm({
      id: `delete:${run.id}`,
      label: "删除这条记录",
      doneLabel: "✓ 已删除",
      execute: executeDelete,
    });
  }

  return (
    <View ref={coyote.bindRootRef}>
      <Card theme={theme} style={{ borderWidth: stroke.thin, borderColor: t.border }}>
        <View style={{ ...row, justifyContent: "space-between" }}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs }}>
            <StatusDot theme={theme} tone={isDone ? "success" : "muted"} size={6} />
            <Text style={{ color: t.muted, fontSize: font.small, fontWeight: "600" }}>
              {[
                isDone ? "已完成" : "已放弃",
                run.delivery ? HUMAN_DELIVERY_LABELS[run.delivery.mode] : "",
              ]
                .filter(Boolean)
                .join(" · ")}
            </Text>
          </View>
          {run.completedAt ? (
            <Text style={{ color: t.muted, fontSize: font.small }}>
              {new Date(run.completedAt).toLocaleString()}
            </Text>
          ) : null}
        </View>

        <Text selectable style={{ color: t.foreground, fontSize: font.body, lineHeight: 21 }}>
          {run.delivery?.summary ||
            run.lastError ||
            (isDone ? "改动已交付完成。" : "已放弃这次任务，原项目未受影响。")}
        </Text>

        {coyote.pending ? (
          <DestructiveUndoBar
            theme={theme}
            pending={coyote.pending}
            disabled={disabled}
            onUndo={coyote.undo}
            onCommitNow={coyote.commitNow}
          />
        ) : null}

        {coyote.hitstop ? <HitstopStrip theme={theme} label={coyote.hitstop} /> : null}

        <View style={row}>
          {prUrl ? (
            <Button
              theme={theme}
              variant="secondary"
              size="sm"
              icon="ExternalLink"
              label="打开 PR"
              onPress={() => void openPr()}
            />
          ) : null}
          {leadAgentId && onOpenAgent ? (
            <Button
              theme={theme}
              variant="ghost"
              size="sm"
              icon="MessageSquare"
              label="打开负责人对话"
              onPress={() => onOpenAgent(leadAgentId)}
            />
          ) : null}
          <Button
            theme={theme}
            variant="ghost"
            size="sm"
            label="删除记录"
            disabled={disabled}
            onPress={armDelete}
          />
        </View>
      </Card>
    </View>
  );
}

export function FactoryV2FocusCard({
  theme,
  run,
  readOnly,
  onOpenAgent,
}: {
  theme: PluginTheme;
  run: FactoryRunV2;
  readOnly: boolean;
  onOpenAgent?(agentId: string): void;
}) {
  const feed = useFactoryV2Feed();
  const busy = feed.isRunBusy(run.id);

  if (run.phase === "done" || run.phase === "canceled" || run.status === "done" || run.status === "canceled") {
    return (
      <TerminalSummaryCard
        key={`${run.id}:${run.revision}`}
        theme={theme}
        run={run}
        readOnly={readOnly}
        busy={busy}
        onOpenAgent={onOpenAgent}
      />
    );
  }

  if (run.status === "interrupted" || run.status === "failed") {
    return (
      <RecoveryCard
        key={`${run.id}:${run.revision}`}
        theme={theme}
        run={run}
        readOnly={readOnly}
        busy={busy}
        onOpenAgent={onOpenAgent}
      />
    );
  }

  if (run.phase === "prepare" && run.status === "needs_input") {
    return (
      <PlanConfirmationCard
        key={`${run.id}:${run.phase}:${run.status}`}
        theme={theme}
        run={run}
        readOnly={readOnly}
        busy={busy}
        onOpenAgent={onOpenAgent}
      />
    );
  }

  if (run.phase === "review" && run.status === "ready") {
    return (
      <AcceptanceFocusCard
        key={`${run.id}:${run.phase}:${run.status}`}
        theme={theme}
        run={run}
        readOnly={readOnly}
        busy={busy}
        onOpenAgent={onOpenAgent}
      />
    );
  }

  return (
    <RunningProgressCard
      key={`${run.id}:${run.phase}:${run.activeSlot ?? "host"}`}
      theme={theme}
      run={run}
      readOnly={readOnly}
      busy={busy}
      onOpenAgent={onOpenAgent}
    />
  );
}
