import type { PluginTheme } from "@getpaseo/plugin";
import { openExternalUrl } from "@getpaseo/plugin/client";
import { Icon, SettingsSwitch, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import { useState } from "react";
import { Platform, Pressable, Text, View } from "react-native";
import {
  FACTORY_V2_DELIVERY_MODE_LABELS,
  type FactoryRunV2,
  type FactoryV2CheckRun,
  type FactoryV2DeliveryMode,
} from "../../shared/factory-v2";
import {
  Badge,
  Button,
  Card,
  ConfirmBar,
  SegmentedControl,
  StatusDot,
  row,
} from "../ui/primitives";
import { createUiTokens, fieldStyle, font, radius, space, stroke, type Tone } from "../ui/tokens";
import {
  buildAcceptanceProofBriefV2,
  buildAcceptanceSummary,
  buildPhaseStepper,
  buildPlanDecisionBriefV2,
  formatCompactTimeV2,
  formatDurationMs,
  safeUrlV2,
  type PhaseStepStatus,
} from "./model";
import { useFactoryV2Clock, useFactoryV2Feed } from "./store";

const MONO_FONT = Platform.select({ ios: "Menlo", android: "monospace", default: "monospace" });

const DELIVERY_MODE_OPTIONS: readonly (readonly [FactoryV2DeliveryMode, string])[] = [
  ["merge-local", "本地合并"],
  ["push-pr", "推分支建 PR"],
  ["keep-branch", "保留分支"],
];

function stepTone(status: PhaseStepStatus): Tone {
  switch (status) {
    case "done":
      return "success";
    case "current":
      return "info";
    case "waiting":
      return "warning";
    case "error":
      return "danger";
    case "pending":
      return "muted";
  }
}

function stepIcon(status: PhaseStepStatus): string {
  switch (status) {
    case "done":
      return "CheckCircle2";
    case "current":
      return "Loader";
    case "waiting":
      return "Clock";
    case "error":
      return "AlertTriangle";
    case "pending":
      return "Circle";
  }
}

function activeBuildStageLabel(run: FactoryRunV2): { label: string; tone: Tone; icon: string } {
  if (run.activeSlot === "reviewer") {
    return { label: "独立复核中", tone: "info", icon: "ShieldCheck" };
  }
  if (run.activeSlot === "builder") {
    return { label: "编码中", tone: "info", icon: "Code" };
  }
  return { label: "宿主实跑验证中", tone: "info", icon: "Terminal" };
}

function formatCheckBadgeLabel(check: FactoryV2CheckRun): string {
  const counts: string[] = [];
  if (check.passed !== undefined) counts.push(`${check.passed} 通过`);
  if (check.failed !== undefined && check.failed > 0) counts.push(`${check.failed} 失败`);
  const suffix = counts.length > 0 ? ` (${counts.join(", ")})` : "";
  return `${check.command}${suffix}`;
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
        backgroundColor: t.surface1,
        borderColor: t.border,
        borderWidth: stroke.thin,
        borderRadius: radius.medium,
        paddingHorizontal: space.md,
        paddingVertical: space.xs,
        minHeight: 36,
      }}
    >
      {steps.map((step, index) => {
        const tone = stepTone(step.status);
        const accentColor = t.tones[tone];
        const active = step.status === "current" || step.status === "waiting" || step.status === "error";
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
            {index > 0 ? <Icon name="ChevronRight" size={13} color={t.border} /> : null}
            <View
              style={{
                flexDirection: "row",
                alignItems: "center",
                gap: space.xs,
                paddingHorizontal: active ? space.sm : space.xs,
                paddingVertical: 2,
                borderRadius: radius.small,
                backgroundColor: active ? t.tint(accentColor) : "transparent",
              }}
            >
              <Icon name={stepIcon(step.status)} size={13} color={accentColor} />
              <Text
                numberOfLines={1}
                style={{
                  color: active ? accentColor : step.status === "done" ? t.foreground : t.muted,
                  fontSize: font.small,
                  fontWeight: active ? "700" : "500",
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
}: {
  theme: PluginTheme;
  run: FactoryRunV2;
  readOnly: boolean;
  busy: boolean;
}) {
  const t = createUiTokens(theme);
  const feed = useFactoryV2Feed();
  const toast = useToast();
  const plan = run.plan;
  const brief = plan ? buildPlanDecisionBriefV2(plan) : null;

  const [answers, setAnswers] = useState<Record<string, string>>(() => ({
    ...(brief?.defaultAnswers ?? {}),
    ...run.planAnswers,
  }));
  const [customInputs, setCustomInputs] = useState<Record<string, boolean>>({});
  const [showDetails, setShowDetails] = useState(false);
  const [note, setNote] = useState("");
  const [revising, setRevising] = useState(false);
  const [feedback, setFeedback] = useState("");
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const disabled = readOnly || busy;

  async function handleApprove() {
    if (disabled) return;
    const cleanedAnswers: Record<string, string> = {};
    for (const [key, value] of Object.entries(answers)) {
      const trimmed = value.trim();
      if (trimmed.length > 0) cleanedAnswers[key] = trimmed;
    }
    try {
      await feed.approvePlan({
        runId: run.id,
        expectedRevision: run.revision,
        answers: Object.keys(cleanedAnswers).length > 0 ? cleanedAnswers : undefined,
        note: note.trim() || undefined,
      });
      toast.show("已批准方案，开始开发自证", { variant: "success", durationMs: 1800 });
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "批准方案失败");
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
      toast.show("已发送方向调整意见，正在重规划", { variant: "info", durationMs: 1800 });
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "提交修改意见失败");
    }
  }

  async function handleDiscard() {
    if (disabled) return;
    const cleanupOnDiscard = feed.settings.cleanupWorktreeOnFinish;
    try {
      await feed.discardRun({
        runId: run.id,
        expectedRevision: run.revision,
        cleanupWorktree: cleanupOnDiscard,
      });
      setConfirmDiscard(false);
      toast.show(
        cleanupOnDiscard ? "已放弃任务并清理 Worktree" : "已放弃任务",
        { variant: "default", durationMs: 1800 },
      );
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "放弃任务失败");
    }
  }

  if (!plan || !brief) {
    return (
      <Card theme={theme} tone="warning">
        <Badge theme={theme} label="待你拍板" icon="FileText" tone="warning" />
        <Text style={{ color: t.muted, fontSize: font.body }}>
          尚未收到结构化方案，可重试规划或放弃任务。
        </Text>
        <View style={row}>
          <Button
            theme={theme}
            variant="primary"
            icon="RotateCcw"
            label="重试规划"
            disabled={disabled}
            onPress={() => {
              void feed.controlRun({ runId: run.id, expectedRevision: run.revision, action: "retry" }).catch((error) => {
                toast.error(error instanceof Error ? error.message : "重试失败");
              });
            }}
          />
          <Button
            theme={theme}
            variant="ghost"
            tone="danger"
            label="放弃"
            disabled={disabled}
            onPress={() => setConfirmDiscard(true)}
          />
        </View>
        {confirmDiscard ? (
          <ConfirmBar
            theme={theme}
            message={
              feed.settings.cleanupWorktreeOnFinish
                ? "确认放弃此任务并清理隔离 Worktree？"
                : "确认放弃此任务？"
            }
            label="确认放弃"
            disabled={disabled}
            onCancel={() => setConfirmDiscard(false)}
            onConfirm={() => void handleDiscard()}
          />
        ) : null}
      </Card>
    );
  }

  return (
    <Card theme={theme} tone="warning">
      <View style={row}>
        <Badge theme={theme} label="待你拍板" icon="ClipboardCheck" tone="warning" />
        <Badge theme={theme} label={brief.riskBadge.label} tone={brief.riskBadge.tone} />
        {brief.impactLabel ? <Badge theme={theme} label={brief.impactLabel} tone="muted" /> : null}
      </View>

      <Text
        selectable
        numberOfLines={2}
        style={{ color: t.foreground, fontSize: font.title, lineHeight: 24, fontWeight: "700" }}
      >
        {brief.headline}
      </Text>

      {brief.compactQuestions.length > 0 ? (
        <View style={{ gap: space.sm }}>
          {brief.compactQuestions.map((question) => {
            const currentAnswer = answers[question.id] ?? "";
            const hasOptions = question.options.length > 0;
            const isCustomOpen = !hasOptions || Boolean(customInputs[question.id]);
            return (
              <View key={question.id} style={{ gap: space.xs }}>
                <Text
                  numberOfLines={1}
                  style={{ color: t.foreground, fontSize: font.small, fontWeight: "600" }}
                >
                  {question.shortPrompt}
                </Text>
                {hasOptions ? (
                  <View style={row}>
                    {question.options.map((option) => {
                      const selected = currentAnswer === option.value;
                      const label = option.isRecommended
                        ? `${option.shortLabel} · 推荐`
                        : option.shortLabel;
                      return (
                        <Button
                          key={option.value}
                          theme={theme}
                          size="sm"
                          variant="ghost"
                          label={label}
                          selected={selected}
                          disabled={disabled}
                          onPress={() => {
                            setAnswers((prev) => ({ ...prev, [question.id]: option.value }));
                            setCustomInputs((prev) => ({ ...prev, [question.id]: false }));
                          }}
                        />
                      );
                    })}
                    <Button
                      theme={theme}
                      size="sm"
                      variant="ghost"
                      label="自定义"
                      selected={Boolean(customInputs[question.id])}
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
                    placeholder="输入自定义偏好"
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
            icon="Play"
            label={busy ? "正在启动…" : "批准开干"}
            busy={busy}
            disabled={disabled}
            onPress={() => void handleApprove()}
          />
          <Button
            theme={theme}
            variant="secondary"
            icon="MessageSquare"
            label="改方向"
            selected={revising}
            disabled={disabled}
            onPress={() => {
              setRevising((open) => !open);
              setConfirmDiscard(false);
            }}
          />
          <Button
            theme={theme}
            variant="ghost"
            tone="danger"
            size="sm"
            label="放弃"
            disabled={disabled}
            onPress={() => {
              setConfirmDiscard((open) => !open);
              setRevising(false);
            }}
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
              ? "收起详细方案"
              : brief.hiddenDetailSummary
                ? `查看详细方案 · ${brief.hiddenDetailSummary}`
                : "查看详细方案"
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
            说明想调整的方向
          </Text>
          <TextInput
            accessibilityLabel="方案修改意见"
            value={feedback}
            onChangeText={setFeedback}
            placeholder="例如：缩小改动范围、改用现有组件或换一种实现策略"
            placeholderTextColor={t.muted}
            multiline
            editable={!disabled}
            style={[fieldStyle(theme), { minHeight: 76, textAlignVertical: "top" }]}
          />
          <View style={row}>
            <Button
              theme={theme}
              variant="primary"
              size="sm"
              label={busy ? "正在提交…" : "发送重规划"}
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

      {confirmDiscard ? (
        <ConfirmBar
          theme={theme}
          message={
            feed.settings.cleanupWorktreeOnFinish
              ? "放弃后将终止流程并清理隔离 Worktree，主工作区不受影响。"
              : "放弃后将终止流程并保留隔离 Worktree 供手动检查。"
          }
          label="确认放弃"
          disabled={disabled}
          onCancel={() => setConfirmDiscard(false)}
          onConfirm={() => void handleDiscard()}
        />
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
            <Text style={{ color: t.muted, fontSize: font.small, fontWeight: "700" }}>完整方案摘要</Text>
            <Text selectable style={{ color: t.foreground, fontSize: font.small, lineHeight: 20 }}>
              {plan.summary}
            </Text>
          </View>

          <View style={{ gap: space.xs }}>
            <Text style={{ color: t.muted, fontSize: font.small, fontWeight: "700" }}>实施步骤</Text>
            {plan.steps.map((step, index) => (
              <View key={`${index}:${step}`} style={{ flexDirection: "row", alignItems: "flex-start", gap: space.xs }}>
                <Text style={{ color: t.accent, fontSize: font.small, fontWeight: "700", minWidth: 18 }}>
                  {index + 1}.
                </Text>
                <Text selectable style={{ color: t.foreground, fontSize: font.small, lineHeight: 19, flex: 1 }}>
                  {step}
                </Text>
              </View>
            ))}
          </View>

          <View style={{ gap: space.xs }}>
            <Text style={{ color: t.muted, fontSize: font.small, fontWeight: "700" }}>验收标准</Text>
            {plan.acceptance.map((item, index) => (
              <View key={`${index}:${item}`} style={{ flexDirection: "row", alignItems: "flex-start", gap: space.xs }}>
                <Icon name="Check" size={13} color={t.success} />
                <Text selectable style={{ color: t.foreground, fontSize: font.small, lineHeight: 19, flex: 1 }}>
                  {item}
                </Text>
              </View>
            ))}
          </View>

          {plan.affectedAreas.length > 0 ? (
            <View style={{ gap: space.xs }}>
              <Text style={{ color: t.muted, fontSize: font.small, fontWeight: "700" }}>涉及区域</Text>
              <View style={row}>
                {plan.affectedAreas.map((area) => (
                  <Badge key={area} theme={theme} label={area} tone="muted" />
                ))}
              </View>
            </View>
          ) : null}

          {plan.commands.length > 0 ? (
            <View style={{ gap: space.xs }}>
              <Text style={{ color: t.muted, fontSize: font.small, fontWeight: "700" }}>宿主验证命令</Text>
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

          {brief.compactQuestions.some((q) => q.fullPrompt !== q.shortPrompt) ? (
            <View style={{ gap: space.xs }}>
              <Text style={{ color: t.muted, fontSize: font.small, fontWeight: "700" }}>完整问题原文</Text>
              {brief.compactQuestions.map((question) => (
                <Text key={question.id} selectable style={{ color: t.foreground, fontSize: font.small, lineHeight: 19 }}>
                  • {question.fullPrompt}
                </Text>
              ))}
            </View>
          ) : null}

          <View style={{ gap: space.xs }}>
            <Text style={{ color: t.muted, fontSize: font.small, fontWeight: "700" }}>附加开发说明（可选）</Text>
            <TextInput
              accessibilityLabel="补充开发说明"
              value={note}
              onChangeText={setNote}
              placeholder="批准开干时顺带传达的约束或补充"
              placeholderTextColor={t.muted}
              multiline
              editable={!disabled}
              style={[fieldStyle(theme), { minHeight: 64, textAlignVertical: "top" }]}
            />
          </View>
        </View>
      ) : null}
    </Card>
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

  const isPrepare = run.phase === "prepare";
  const isDelivering = run.phase === "review";
  const stageBadge = isPrepare
    ? { label: run.plan ? "按反馈重规划中" : "立项规划中", tone: "info" as Tone, icon: "Compass" }
    : isDelivering
      ? { label: "执行交付中", tone: "info" as Tone, icon: "GitMerge" }
      : activeBuildStageLabel(run);

  const recentChecks = run.checkRuns.slice(-3).reverse();

  async function handlePause() {
    if (disabled) return;
    try {
      await feed.controlRun({
        runId: run.id,
        expectedRevision: run.revision,
        action: "pause",
      });
      toast.show("任务已暂停", { variant: "default", durationMs: 1600 });
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "暂停失败");
    }
  }

  return (
    <Card theme={theme} tone="info">
      <View style={{ ...row, justifyContent: "space-between" }}>
        <View style={row}>
          <StatusDot theme={theme} tone="info" size={8} />
          <Badge theme={theme} label={stageBadge.label} icon={stageBadge.icon} tone={stageBadge.tone} />
          {run.phase === "build" && run.reworkRound > 0 ? (
            <Badge
              theme={theme}
              label={`返工 ${run.reworkRound}/${run.maxRework}`}
              tone="warning"
            />
          ) : null}
        </View>
        <Text style={{ color: t.muted, fontSize: font.small }}>
          {formatCompactTimeV2(run.updatedAt, now)}
        </Text>
      </View>

      <Text style={{ color: t.foreground, fontSize: font.body, lineHeight: 21 }}>
        {isPrepare
          ? "正在分析代码库并生成 3 秒拍板摘要，完成后通知你。"
          : isDelivering
            ? "正在按你的交付方式完成合并与清理。"
            : run.activeSlot === "reviewer"
              ? "独立模型正在复核改动与机器实跑证据，完成后进入验收。"
              : "正在隔离 Worktree 中编码并自动实跑验证，无需你介入。"}
      </Text>

      {recentChecks.length > 0 ? (
        <View style={row}>
          {recentChecks.map((check) => (
            <Badge
              key={check.id}
              theme={theme}
              icon={check.exitCode === 0 ? "Check" : "X"}
              tone={check.exitCode === 0 ? "success" : "danger"}
              label={formatCheckBadgeLabel(check)}
            />
          ))}
        </View>
      ) : null}

      <View style={row}>
        {run.activeAgentId && onOpenAgent ? (
          <Button
            theme={theme}
            variant="secondary"
            size="sm"
            icon="MessageSquare"
            label="查看会话"
            onPress={() => onOpenAgent(run.activeAgentId!)}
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
            onPress={() => void handlePause()}
          />
        ) : null}
      </View>
    </Card>
  );
}

function AcceptanceFocusCard({
  theme,
  run,
  readOnly,
  busy,
}: {
  theme: PluginTheme;
  run: FactoryRunV2;
  readOnly: boolean;
  busy: boolean;
}) {
  const t = createUiTokens(theme);
  const feed = useFactoryV2Feed();
  const toast = useToast();
  const proofBrief = buildAcceptanceProofBriefV2(run);
  const summary = buildAcceptanceSummary(run);

  const [deliveryMode, setDeliveryMode] = useState<FactoryV2DeliveryMode>("merge-local");
  const [cleanupWorktree, setCleanupWorktree] = useState<boolean>(feed.settings.cleanupWorktreeOnFinish);
  const [targetBranch, setTargetBranch] = useState("");
  const [prTitle, setPrTitle] = useState("");
  const [selectedAdvisories, setSelectedAdvisories] = useState<readonly string[]>([]);
  const [changeFeedback, setChangeFeedback] = useState("");
  const [showChangeForm, setShowChangeForm] = useState(false);
  const [showDetails, setShowDetails] = useState(false);
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const [runningChecks, setRunningChecks] = useState(false);

  const disabled = readOnly || busy;
  const cardTone: Tone =
    proofBrief.proofTone === "ready"
      ? "success"
      : proofBrief.proofTone === "partial"
        ? "warning"
        : "danger";

  function handleModeChange(next: FactoryV2DeliveryMode) {
    setDeliveryMode(next);
    setCleanupWorktree(next === "keep-branch" ? false : feed.settings.cleanupWorktreeOnFinish);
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
      toast.show("宿主验证已完成", { variant: "success", durationMs: 1800 });
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "重新验证失败");
    } finally {
      setRunningChecks(false);
    }
  }

  async function handleAccept() {
    if (disabled) return;
    try {
      await feed.acceptRun({
        runId: run.id,
        expectedRevision: run.revision,
        mode: deliveryMode,
        targetBranch: targetBranch.trim() || undefined,
        prTitle: deliveryMode === "push-pr" ? prTitle.trim() || undefined : undefined,
        cleanupWorktree: deliveryMode === "keep-branch" ? false : cleanupWorktree,
      });
      toast.show(`已完成交付 · ${FACTORY_V2_DELIVERY_MODE_LABELS[deliveryMode]}`, {
        variant: "success",
        durationMs: 2000,
      });
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "采纳交付失败");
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
      toast.show("已退回开发继续修改", { variant: "info", durationMs: 1800 });
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "提交修改要求失败");
    }
  }

  async function handleDiscard() {
    if (disabled) return;
    const cleanupOnDiscard = feed.settings.cleanupWorktreeOnFinish;
    try {
      await feed.discardRun({
        runId: run.id,
        expectedRevision: run.revision,
        cleanupWorktree: cleanupOnDiscard,
      });
      setConfirmDiscard(false);
      toast.show(
        cleanupOnDiscard ? "已放弃任务并清理 Worktree" : "已放弃任务（保留 Worktree）",
        { variant: "default", durationMs: 1800 },
      );
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "放弃任务失败");
    }
  }

  const latestChecks = [...summary.failedChecks, ...summary.verifiedChecks];
  const canRequestChanges = changeFeedback.trim().length > 0 || selectedAdvisories.length > 0;
  const proofAccent = t.tones[cardTone];

  return (
    <Card theme={theme} tone={cardTone}>
      <View style={row}>
        <Badge
          theme={theme}
          label={proofBrief.verdictLabel}
          icon={
            proofBrief.proofTone === "ready"
              ? "CheckCircle2"
              : proofBrief.proofTone === "partial"
                ? "AlertCircle"
                : "AlertTriangle"
          }
          tone={cardTone}
        />
      </View>

      <Text
        selectable
        numberOfLines={2}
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
          backgroundColor: t.tint(proofAccent),
          borderColor: proofAccent,
          borderWidth: stroke.thin,
          borderRadius: radius.medium,
          paddingHorizontal: space.md,
          paddingVertical: space.sm,
        }}
      >
        <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, flex: 1, minWidth: 160 }}>
          <Icon
            name={proofBrief.proofTone === "ready" ? "Check" : "AlertTriangle"}
            size={15}
            color={proofAccent}
          />
          <Text style={{ color: t.foreground, fontSize: font.small, fontWeight: "600", flex: 1 }}>
            {proofBrief.proofLine}
          </Text>
        </View>
        {proofBrief.previewUrl ? (
          <Button
            theme={theme}
            size="sm"
            variant="primary"
            icon="ExternalLink"
            label="打开预览"
            onPress={() => void openExternal(proofBrief.previewUrl!)}
          />
        ) : null}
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
              ? `未解阻塞（已达 ${run.reworkRound}/${run.maxRework} 轮返工上限）`
              : "未解阻塞"}
          </Text>
          {summary.blockers.map((item, index) => (
            <Text key={`${index}:${item}`} selectable style={{ color: t.foreground, fontSize: font.small, lineHeight: 19 }}>
              • {item}
            </Text>
          ))}
        </View>
      ) : null}

      <View
        style={{
          gap: space.sm,
          paddingTop: space.sm,
          borderTopWidth: stroke.thin,
          borderTopColor: t.border,
        }}
      >
        <SegmentedControl
          theme={theme}
          options={DELIVERY_MODE_OPTIONS}
          value={deliveryMode}
          onChange={handleModeChange}
        />

        <View style={{ ...row, justifyContent: "space-between" }}>
          <View style={row}>
            <Button
              theme={theme}
              variant="primary"
              icon="CheckCircle2"
              label={busy ? "正在交付…" : "采纳交付"}
              busy={busy}
              disabled={disabled}
              onPress={() => void handleAccept()}
            />
            <Button
              theme={theme}
              variant="secondary"
              icon="RotateCcw"
              label={selectedAdvisories.length > 0 ? `继续改 (${selectedAdvisories.length})` : "继续改"}
              selected={showChangeForm}
              disabled={disabled}
              onPress={() => {
                setShowChangeForm((open) => !open);
                setConfirmDiscard(false);
              }}
            />
            <Button
              theme={theme}
              variant="ghost"
              tone="danger"
              size="sm"
              label="放弃"
              disabled={disabled}
              onPress={() => {
                setConfirmDiscard((open) => !open);
                setShowChangeForm(false);
              }}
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
                ? "收起验收细节"
                : proofBrief.hiddenDetailSummary
                  ? `查看验收细节 · ${proofBrief.hiddenDetailSummary}`
                  : "查看验收细节"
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
            退回开发修改
          </Text>
          <TextInput
            accessibilityLabel="修改要求"
            value={changeFeedback}
            onChangeText={setChangeFeedback}
            placeholder="简述需要调整的地方（也可在验收细节中勾选建议）"
            placeholderTextColor={t.muted}
            multiline
            editable={!disabled}
            style={[fieldStyle(theme), { minHeight: 76, textAlignVertical: "top" }]}
          />
          <View style={row}>
            <Button
              theme={theme}
              variant="primary"
              size="sm"
              label={busy ? "正在提交…" : "发送并返回开发"}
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

      {confirmDiscard ? (
        <ConfirmBar
          theme={theme}
          message={
            feed.settings.cleanupWorktreeOnFinish
              ? "放弃任务将按设置清理隔离 Worktree，未合并改动将不再交付。"
              : "放弃任务将终止交付并按设置保留隔离 Worktree 供手动检查。"
          }
          label={feed.settings.cleanupWorktreeOnFinish ? "确认放弃并清理 Worktree" : "确认放弃任务"}
          disabled={disabled}
          onCancel={() => setConfirmDiscard(false)}
          onConfirm={() => void handleDiscard()}
        />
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
              <Text style={{ color: t.muted, fontSize: font.small, fontWeight: "700" }}>宿主实跑检查</Text>
              {summary.changedFilesCount > 0 ? (
                <Badge theme={theme} label={`${summary.changedFilesCount} 个文件`} tone="muted" />
              ) : null}
              {summary.commitSha ? (
                <Badge theme={theme} label={summary.commitSha.slice(0, 8)} icon="GitCommit" tone="muted" />
              ) : null}
            </View>
            <Button
              theme={theme}
              size="sm"
              variant="ghost"
              icon="RefreshCw"
              label={runningChecks ? "验证中…" : "重新验证"}
              disabled={disabled || runningChecks}
              onPress={() => void handleRunChecks()}
            />
          </View>

          {latestChecks.length === 0 ? (
            <Text style={{ color: t.muted, fontSize: font.small }}>尚无宿主验证记录。</Text>
          ) : (
            <View style={{ gap: space.xs }}>
              {latestChecks.map((check) => {
                const ok = check.exitCode === 0;
                const safeLog = safeUrlV2(check.logUrl);
                const counts: string[] = [];
                if (check.passed !== undefined) counts.push(`通过 ${check.passed}`);
                if (check.failed !== undefined && check.failed > 0) counts.push(`失败 ${check.failed}`);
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
                      <Badge
                        theme={theme}
                        label={ok ? "exit 0" : `exit ${check.exitCode}`}
                        icon={ok ? "Check" : "X"}
                        tone={ok ? "success" : "danger"}
                      />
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
                        {[...counts, formatDurationMs(check.durationMs)].join(" · ")}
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
              <Text style={{ color: t.warning, fontSize: font.small, fontWeight: "700" }}>
                未自动验证项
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
              <Text style={{ color: t.muted, fontSize: font.small, fontWeight: "700" }}>
                次要建议（P2，不阻塞交付；勾选可随「继续改」返工）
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
                      size={16}
                      color={checked ? t.accent : t.muted}
                    />
                    <Text style={{ color: t.foreground, fontSize: font.small, lineHeight: 19, flex: 1 }}>
                      {item}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
          ) : null}

          {deliveryMode === "merge-local" || deliveryMode === "push-pr" ? (
            <View
              style={{
                gap: space.sm,
                paddingTop: space.sm,
                borderTopWidth: stroke.thin,
                borderTopColor: t.border,
              }}
            >
              <Text style={{ color: t.muted, fontSize: font.small, fontWeight: "700" }}>交付选项</Text>
              <TextInput
                accessibilityLabel="目标分支"
                value={targetBranch}
                onChangeText={setTargetBranch}
                placeholder="目标分支（留空使用项目默认分支）"
                placeholderTextColor={t.muted}
                editable={!disabled}
                style={fieldStyle(theme)}
              />
              {deliveryMode === "push-pr" ? (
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
              <SettingsSwitch
                label="交付后清理隔离 Worktree"
                hint="关闭后将保留隔离工作树目录供手动检查。"
                value={cleanupWorktree}
                disabled={disabled}
                onValueChange={setCleanupWorktree}
              />
            </View>
          ) : null}
        </View>
      ) : null}
    </Card>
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
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const isFailed = run.status === "failed";
  const disabled = readOnly || busy;

  async function handleControl(action: "resume" | "retry") {
    if (disabled) return;
    try {
      await feed.controlRun({
        runId: run.id,
        expectedRevision: run.revision,
        action,
      });
      toast.show(action === "resume" ? "已续跑任务" : "已开始重试本阶段", {
        variant: "info",
        durationMs: 1800,
      });
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "恢复执行失败");
    }
  }

  async function handleDiscard() {
    if (disabled) return;
    try {
      await feed.discardRun({
        runId: run.id,
        expectedRevision: run.revision,
        cleanupWorktree: feed.settings.cleanupWorktreeOnFinish,
      });
      setConfirmDiscard(false);
      toast.show("已放弃任务", { variant: "default", durationMs: 1800 });
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "放弃任务失败");
    }
  }

  return (
    <Card theme={theme} tone={isFailed ? "danger" : "warning"}>
      <Badge
        theme={theme}
        label={isFailed ? "执行失败 · 可重试" : "已中断 · 可一键续跑"}
        icon={isFailed ? "AlertTriangle" : "PauseCircle"}
        tone={isFailed ? "danger" : "warning"}
      />
      <Text selectable style={{ color: t.foreground, fontSize: font.body, lineHeight: 21 }}>
        {run.lastError?.trim() ||
          (isFailed
            ? "当前阶段未能完成，可重试本阶段或查看会话排查。"
            : "进程重启或暂停导致中断，隔离工作区状态已保留。")}
      </Text>
      <View style={row}>
        {!isFailed ? (
          <Button
            theme={theme}
            variant="primary"
            icon="Play"
            label={busy ? "正在续跑…" : "一键续跑"}
            busy={busy}
            disabled={disabled}
            onPress={() => void handleControl("resume")}
          />
        ) : null}
        <Button
          theme={theme}
          variant={isFailed ? "primary" : "secondary"}
          icon="RotateCcw"
          label={busy ? "正在重试…" : "重试本阶段"}
          busy={isFailed && busy}
          disabled={disabled}
          onPress={() => void handleControl("retry")}
        />
        {run.activeAgentId && onOpenAgent ? (
          <Button
            theme={theme}
            variant="ghost"
            size="sm"
            icon="MessageSquare"
            label="查看会话"
            onPress={() => onOpenAgent(run.activeAgentId!)}
          />
        ) : null}
        <Button
          theme={theme}
          variant="ghost"
          tone="danger"
          size="sm"
          label="放弃"
          disabled={disabled}
          onPress={() => setConfirmDiscard((open) => !open)}
        />
      </View>
      {confirmDiscard ? (
        <ConfirmBar
          theme={theme}
          message={
            feed.settings.cleanupWorktreeOnFinish
              ? "确认放弃该任务并清理隔离 Worktree？"
              : "确认放弃该任务？"
          }
          label="确认放弃"
          disabled={disabled}
          onCancel={() => setConfirmDiscard(false)}
          onConfirm={() => void handleDiscard()}
        />
      ) : null}
    </Card>
  );
}

function TerminalSummaryCard({
  theme,
  run,
  readOnly,
  busy,
}: {
  theme: PluginTheme;
  run: FactoryRunV2;
  readOnly: boolean;
  busy: boolean;
}) {
  const t = createUiTokens(theme);
  const feed = useFactoryV2Feed();
  const toast = useToast();
  const [confirmDelete, setConfirmDelete] = useState(false);
  const isDone = run.phase === "done" || run.status === "done";
  const prUrl = safeUrlV2(run.delivery?.prUrl);
  const disabled = readOnly || busy;

  async function openPr() {
    if (!prUrl) return;
    try {
      await openExternalUrl(prUrl);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "无法打开 PR 链接");
    }
  }

  async function handleDelete() {
    if (disabled) return;
    try {
      await feed.deleteRuns({ runIds: [run.id] });
      setConfirmDelete(false);
      toast.show("已删除任务记录", { variant: "default", durationMs: 1600 });
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "删除记录失败");
    }
  }

  return (
    <Card theme={theme} tone={isDone ? "success" : "muted"}>
      <View style={{ ...row, justifyContent: "space-between" }}>
        <View style={row}>
          <Badge
            theme={theme}
            label={isDone ? "已完成交付" : "任务已放弃"}
            icon={isDone ? "CheckCircle2" : "XCircle"}
            tone={isDone ? "success" : "muted"}
          />
          {run.delivery ? (
            <Badge theme={theme} label={FACTORY_V2_DELIVERY_MODE_LABELS[run.delivery.mode]} tone="info" />
          ) : null}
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
          (isDone ? "任务已交付完成。" : "该任务已被放弃，未合并到主分支。")}
      </Text>

      <View style={row}>
        {prUrl ? (
          <Button
            theme={theme}
            variant="primary"
            size="sm"
            icon="ExternalLink"
            label="打开 PR"
            onPress={() => void openPr()}
          />
        ) : null}
        <Button
          theme={theme}
          variant="ghost"
          size="sm"
          icon="Trash2"
          label="删除记录"
          disabled={disabled}
          onPress={() => setConfirmDelete((open) => !open)}
        />
      </View>

      {confirmDelete ? (
        <ConfirmBar
          theme={theme}
          message="仅删除列表中的历史记录，不影响已有 Git 提交或分支。"
          label="确认删除记录"
          disabled={disabled}
          onCancel={() => setConfirmDelete(false)}
          onConfirm={() => void handleDelete()}
        />
      ) : null}
    </Card>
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
    return <TerminalSummaryCard key={`${run.id}:${run.revision}`} theme={theme} run={run} readOnly={readOnly} busy={busy} />;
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
