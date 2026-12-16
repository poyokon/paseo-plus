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
  buildAcceptanceSummary,
  buildPhaseStepper,
  formatCompactTimeV2,
  formatDurationMs,
  safeUrlV2,
  type PhaseStepStatus,
} from "./model";
import { useFactoryV2Clock, useFactoryV2Feed } from "./store";

const MONO_FONT = Platform.select({ ios: "Menlo", android: "monospace", default: "monospace" });

const DELIVERY_MODE_OPTIONS: readonly (readonly [FactoryV2DeliveryMode, string])[] = [
  ["merge-local", "本地合并"],
  ["push-pr", "推送并建 PR"],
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
        flexDirection: compact ? "column" : "row",
        gap: space.sm,
      }}
    >
      {steps.map((step) => {
        const tone = stepTone(step.status);
        const accentColor = t.tones[tone];
        const highlighted = step.status === "current" || step.status === "waiting" || step.status === "error";
        return (
          <View
            key={step.phase}
            style={{
              flex: compact ? undefined : 1,
              minWidth: 0,
              backgroundColor: highlighted ? t.tint(accentColor) : t.surface1,
              borderColor: highlighted ? accentColor : t.border,
              borderWidth: stroke.thin,
              borderRadius: radius.medium,
              paddingHorizontal: space.md,
              paddingVertical: space.sm,
              gap: space.xs,
            }}
          >
            <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs }}>
              <Icon name={stepIcon(step.status)} size={14} color={accentColor} />
              <Text
                numberOfLines={1}
                style={{
                  color: step.status === "pending" ? t.muted : t.foreground,
                  fontSize: font.small,
                  fontWeight: "700",
                  flexShrink: 1,
                }}
              >
                {step.label}
              </Text>
            </View>
            <Text
              numberOfLines={1}
              style={{
                color: highlighted ? accentColor : t.muted,
                fontSize: font.small,
              }}
            >
              {step.subLabel}
            </Text>
          </View>
        );
      })}
    </View>
  );
}

function compactPlanHeadline(text: string): string {
  const trimmed = text.trim();
  const colonIdx = trimmed.search(/：|:\s/);
  if (colonIdx > 4 && colonIdx <= 36) {
    return trimmed.slice(0, colonIdx);
  }
  return trimmed;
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
  const [answers, setAnswers] = useState<Record<string, string>>(() => ({ ...run.planAnswers }));
  const [customInputs, setCustomInputs] = useState<Record<string, boolean>>({});
  const [note, setNote] = useState("");
  const [showNote, setShowNote] = useState(false);
  const [showDetails, setShowDetails] = useState(false);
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
      toast.show("已批准方案，进入开发自证阶段", { variant: "success", durationMs: 1800 });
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
      toast.show("已提交修改意见，正在重规划", { variant: "info", durationMs: 1800 });
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "提交修改意见失败");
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
      toast.show("已放弃该任务", { variant: "default", durationMs: 1800 });
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "放弃任务失败");
    }
  }

  if (!plan) {
    return (
      <Card theme={theme} tone="warning">
        <Badge theme={theme} label="等待确认方案" icon="FileText" tone="warning" />
        <Text style={{ color: t.muted, fontSize: font.body }}>
          当前任务等待确认，但尚未收到结构化方案。你可以重试规划或放弃任务。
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
            variant="danger"
            label="放弃"
            disabled={disabled}
            onPress={() => setConfirmDiscard(true)}
          />
        </View>
        {confirmDiscard ? (
          <ConfirmBar
            theme={theme}
            message="确定放弃此任务？将清理隔离 Worktree。"
            label="确认放弃"
            disabled={disabled}
            onCancel={() => setConfirmDiscard(false)}
            onConfirm={() => void handleDiscard()}
          />
        ) : null}
      </Card>
    );
  }

  const hiddenStepCount = showDetails ? 0 : Math.max(0, plan.steps.length - 3);
  const visibleSteps = showDetails ? plan.steps : plan.steps.slice(0, 3);
  const hasTruncatedCopy =
    plan.summary.length > 75 ||
    plan.steps.some((step) => step.length > 42 || compactPlanHeadline(step) !== step.trim());
  const detailMetaParts: string[] = [];
  if (hiddenStepCount > 0) detailMetaParts.push(`共 ${plan.steps.length} 步`);
  if (plan.acceptance.length > 0) detailMetaParts.push(`验收 ${plan.acceptance.length} 条`);
  if (plan.affectedAreas.length > 0) detailMetaParts.push(`区域 ${plan.affectedAreas.length} 个`);
  if (plan.commands.length > 0) detailMetaParts.push(`命令 ${plan.commands.length} 条`);
  const hasCollapsibleDetails = hasTruncatedCopy || detailMetaParts.length > 0;

  return (
    <Card theme={theme} tone="warning">
      <View style={{ ...row, justifyContent: "space-between" }}>
        <Badge theme={theme} label="阶段 1 · 确认方向" icon="ClipboardCheck" tone="warning" />
        <Text style={{ color: t.muted, fontSize: font.small }}>
          拍板后自动编码、实跑验证并交叉复核
        </Text>
      </View>

      <Text
        selectable
        numberOfLines={showDetails ? undefined : 2}
        style={{ color: t.foreground, fontSize: font.body, lineHeight: 21, fontWeight: "600" }}
      >
        {plan.summary}
      </Text>

      <View style={{ gap: space.xs }}>
        <Text style={{ color: t.muted, fontSize: font.small, fontWeight: "700" }}>核心方向</Text>
        {visibleSteps.map((step, index) => (
          <View key={`${index}:${step}`} style={{ flexDirection: "row", alignItems: "flex-start", gap: space.sm }}>
            <Text style={{ color: t.accent, fontSize: font.body, fontWeight: "700", minWidth: 18 }}>
              {index + 1}.
            </Text>
            <Text
              selectable
              numberOfLines={showDetails ? undefined : 1}
              style={{ color: t.foreground, fontSize: font.body, lineHeight: 20, flex: 1 }}
            >
              {showDetails ? step : compactPlanHeadline(step)}
            </Text>
          </View>
        ))}
      </View>

      {hasCollapsibleDetails ? (
        <View style={{ gap: space.sm }}>
          <Pressable
            accessibilityRole="button"
            onPress={() => setShowDetails((open) => !open)}
            style={({ pressed }) => ({
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "space-between",
              paddingHorizontal: space.sm,
              paddingVertical: space.xs,
              borderRadius: radius.small,
              backgroundColor: pressed ? t.surface2 : t.surface0,
              borderWidth: stroke.thin,
              borderColor: t.border,
              gap: space.sm,
            })}
          >
            <Text style={{ color: t.muted, fontSize: font.small, fontWeight: "600", flex: 1 }}>
              {showDetails
                ? "收起详细方案"
                : detailMetaParts.length > 0
                  ? `展开详细方案（${detailMetaParts.join(" · ")}）`
                  : "展开详细方案"}
            </Text>
            <Icon name={showDetails ? "ChevronUp" : "ChevronDown"} size={14} color={t.muted} />
          </Pressable>

          {showDetails ? (
            <View style={{ gap: space.md, paddingLeft: space.xs }}>
              {plan.acceptance.length > 0 ? (
                <View style={{ gap: space.xs }}>
                  <Text style={{ color: t.muted, fontSize: font.small, fontWeight: "700" }}>验收标准</Text>
                  {plan.acceptance.map((item, index) => (
                    <View key={`${index}:${item}`} style={{ flexDirection: "row", alignItems: "flex-start", gap: space.sm }}>
                      <Icon name="Check" size={14} color={t.success} />
                      <Text selectable style={{ color: t.foreground, fontSize: font.small, lineHeight: 20, flex: 1 }}>
                        {item}
                      </Text>
                    </View>
                  ))}
                </View>
              ) : null}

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
                          backgroundColor: t.surface0,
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
        </View>
      ) : null}

      {plan.questions.length > 0 ? (
        <View
          style={{
            gap: space.sm,
            paddingTop: space.sm,
            borderTopWidth: stroke.thin,
            borderTopColor: t.border,
          }}
        >
          <Text style={{ color: t.foreground, fontSize: font.small, fontWeight: "700" }}>
            待定项（可选）
          </Text>
          {plan.questions.map((question) => {
            const currentAnswer = answers[question.id] ?? "";
            const hasCustomAnswer =
              currentAnswer.length > 0 && !question.options.includes(currentAnswer);
            const showInput =
              question.options.length === 0 || Boolean(customInputs[question.id]) || hasCustomAnswer;
            return (
              <View key={question.id} style={{ gap: space.xs }}>
                <Text
                  numberOfLines={showDetails ? undefined : 2}
                  style={{ color: t.foreground, fontSize: font.small, lineHeight: 19, fontWeight: "500" }}
                >
                  {question.prompt}
                </Text>
                {question.options.length > 0 ? (
                  <View style={row}>
                    {question.options.map((option) => (
                      <Button
                        key={option}
                        theme={theme}
                        size="sm"
                        variant="ghost"
                        label={option}
                        selected={currentAnswer === option}
                        disabled={disabled}
                        onPress={() => {
                          setAnswers((prev) => ({
                            ...prev,
                            [question.id]: prev[question.id] === option ? "" : option,
                          }));
                          setCustomInputs((prev) => ({ ...prev, [question.id]: false }));
                        }}
                      />
                    ))}
                    <Button
                      theme={theme}
                      size="sm"
                      variant="ghost"
                      label={showInput ? "收起输入" : "自定义"}
                      selected={showInput}
                      disabled={disabled}
                      onPress={() =>
                        setCustomInputs((prev) => ({ ...prev, [question.id]: !prev[question.id] }))
                      }
                    />
                  </View>
                ) : null}
                {showInput ? (
                  <TextInput
                    accessibilityLabel={question.prompt}
                    value={currentAnswer}
                    onChangeText={(value) => setAnswers((prev) => ({ ...prev, [question.id]: value }))}
                    placeholder="输入你的补充答复"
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
        <TextInput
          accessibilityLabel="补充开发说明"
          value={note}
          onChangeText={setNote}
          placeholder="可选：批准方案时给开发者的补充约束或说明"
          placeholderTextColor={t.muted}
          multiline
          editable={!disabled}
          style={[fieldStyle(theme), { minHeight: 72, textAlignVertical: "top" }]}
        />
      ) : null}

      <View
        style={{
          ...row,
          paddingTop: space.sm,
          borderTopWidth: stroke.thin,
          borderTopColor: t.border,
        }}
      >
        <Button
          theme={theme}
          variant="primary"
          icon="Play"
          label={busy ? "正在提交…" : "批准方案并开始开发"}
          busy={busy}
          disabled={disabled}
          onPress={() => void handleApprove()}
        />
        <Button
          theme={theme}
          variant="secondary"
          icon="MessageSquare"
          label="提修改意见重规划"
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
          size="sm"
          label={showNote ? "隐藏补充说明" : "附加说明"}
          disabled={disabled}
          onPress={() => setShowNote((open) => !open)}
        />
        <Button
          theme={theme}
          variant="danger"
          size="sm"
          label="放弃"
          disabled={disabled}
          onPress={() => {
            setConfirmDiscard((open) => !open);
            setRevising(false);
          }}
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
            请说明希望调整方案哪些地方
          </Text>
          <TextInput
            accessibilityLabel="方案修改意见"
            value={feedback}
            onChangeText={setFeedback}
            placeholder="例如：缩小变更范围、改用现有模块或补充某个边界场景的测试"
            placeholderTextColor={t.muted}
            multiline
            editable={!disabled}
            style={[fieldStyle(theme), { minHeight: 84, textAlignVertical: "top" }]}
          />
          <View style={row}>
            <Button
              theme={theme}
              variant="primary"
              size="sm"
              label={busy ? "正在提交…" : "发送并重新规划"}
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
          message="放弃任务后将终止流程并清理隔离 Worktree，主工作区不受影响。"
          label="确认放弃任务"
          disabled={disabled}
          onCancel={() => setConfirmDiscard(false)}
          onConfirm={() => void handleDiscard()}
        />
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

  const recentChecks = run.checkRuns.slice(-4).reverse();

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
          {run.phase === "build" ? (
            <Badge
              theme={theme}
              label={
                run.reworkRound > 0
                  ? `第 ${run.reworkRound} / ${run.maxRework} 轮返工`
                  : `首轮实现 · 返工上限 ${run.maxRework} 轮`
              }
              tone={run.reworkRound > 0 ? "warning" : "muted"}
            />
          ) : null}
        </View>
        <Text style={{ color: t.muted, fontSize: font.small }}>
          更新于 {formatCompactTimeV2(run.updatedAt, now)}
        </Text>
      </View>

      <Text style={{ color: t.foreground, fontSize: font.body, lineHeight: 21 }}>
        {isPrepare
          ? "规划模型正在分析项目结构、检测验证命令并起草实施方案，完成后会停在方案确认卡片。"
          : isDelivering
            ? "正在按你的交付选项执行合并/推送与清理。"
            : run.activeSlot === "reviewer"
              ? "独立复核模型正在审查改动与宿主实跑结果；仅 P0/P1 阻塞问题会触发自动返工，完成后会进入验收交付。"
              : "开发模型正在隔离 Worktree 中编码并调用宿主验证命令，无需人工审批命令弹窗。"}
      </Text>

      {recentChecks.length > 0 ? (
        <View style={{ gap: space.xs }}>
          <Text style={{ color: t.muted, fontSize: font.small, fontWeight: "700" }}>实时宿主验证结果</Text>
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
        </View>
      ) : null}

      <View style={row}>
        {run.activeAgentId && onOpenAgent ? (
          <Button
            theme={theme}
            variant="secondary"
            size="sm"
            icon="MessageSquare"
            label="查看当前会话"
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
  const summary = buildAcceptanceSummary(run);

  const [deliveryMode, setDeliveryMode] = useState<FactoryV2DeliveryMode>("merge-local");
  const [cleanupWorktree, setCleanupWorktree] = useState<boolean>(feed.settings.cleanupWorktreeOnFinish);
  const [targetBranch, setTargetBranch] = useState("");
  const [prTitle, setPrTitle] = useState("");
  const [selectedAdvisories, setSelectedAdvisories] = useState<readonly string[]>([]);
  const [changeFeedback, setChangeFeedback] = useState("");
  const [showChangeForm, setShowChangeForm] = useState(false);
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const [runningChecks, setRunningChecks] = useState(false);

  const disabled = readOnly || busy;
  const cardTone: Tone =
    summary.readinessTone === "ready"
      ? "success"
      : summary.readinessTone === "partial"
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
      toast.show("已退回开发自证阶段继续修改", { variant: "info", durationMs: 1800 });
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

  return (
    <Card theme={theme} tone={cardTone}>
      <View style={{ ...row, justifyContent: "space-between" }}>
        <View style={row}>
          <Badge
            theme={theme}
            label={summary.readinessLabel}
            icon={
              summary.readinessTone === "ready"
                ? "CheckCircle2"
                : summary.readinessTone === "partial"
                  ? "AlertCircle"
                  : "AlertTriangle"
            }
            tone={cardTone}
          />
          {summary.changedFilesCount > 0 ? (
            <Badge theme={theme} label={`${summary.changedFilesCount} 个变更文件`} tone="muted" />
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

      <View style={{ gap: space.xs }}>
        <Text style={{ color: t.foreground, fontSize: font.title, fontWeight: "700", lineHeight: 22 }}>
          {summary.headline}
        </Text>
        {run.review?.summary ? (
          <Text selectable style={{ color: t.muted, fontSize: font.body, lineHeight: 21 }}>
            {run.review.summary}
          </Text>
        ) : run.build?.summary ? (
          <Text selectable style={{ color: t.muted, fontSize: font.body, lineHeight: 21 }}>
            {run.build.summary}
          </Text>
        ) : null}
      </View>

      <View style={{ gap: space.xs }}>
        <Text style={{ color: t.muted, fontSize: font.small, fontWeight: "700" }}>宿主实跑验证</Text>
        {latestChecks.length === 0 ? (
          <Text style={{ color: t.muted, fontSize: font.small }}>
            尚无宿主验证记录，可点击右上角「重新验证」执行检测。
          </Text>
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
                    backgroundColor: t.surface0,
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
      </View>

      {summary.previewState.status === "ready" && summary.previewState.url ? (
        <View
          style={{
            flexDirection: "row",
            flexWrap: "wrap",
            alignItems: "center",
            justifyContent: "space-between",
            gap: space.sm,
            backgroundColor: t.accentSoft,
            borderColor: t.accent,
            borderWidth: stroke.thin,
            borderRadius: radius.medium,
            paddingHorizontal: space.md,
            paddingVertical: space.sm,
          }}
        >
          <View style={{ flex: 1, minWidth: 180, gap: 2 }}>
            <Text style={{ color: t.accent, fontSize: font.small, fontWeight: "700" }}>
              实时预览已就绪 · {summary.previewState.source === "remote-docker" ? "远端 Docker" : "本机宿主"}
            </Text>
            <Text selectable numberOfLines={1} style={{ color: t.foreground, fontFamily: MONO_FONT, fontSize: font.small }}>
              {summary.previewState.url}
            </Text>
          </View>
          <Button
            theme={theme}
            size="sm"
            variant="primary"
            icon="ExternalLink"
            label="打开预览"
            onPress={() => void openExternal(summary.previewState.url!)}
          />
        </View>
      ) : (
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            gap: space.sm,
            backgroundColor: t.surface0,
            borderRadius: radius.medium,
            paddingHorizontal: space.md,
            paddingVertical: space.sm,
          }}
        >
          <Icon name="Info" size={14} color={t.muted} />
          <Text style={{ color: t.muted, fontSize: font.small, flex: 1, lineHeight: 18 }}>
            {summary.previewState.note}
          </Text>
        </View>
      )}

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
              ? `P0/P1 未解阻塞（已达 ${run.reworkRound}/${run.maxRework} 轮自动返工上限，请人工裁决）`
              : "P0/P1 阻塞问题"}
          </Text>
          {summary.blockers.map((item, index) => (
            <Text key={`${index}:${item}`} selectable style={{ color: t.foreground, fontSize: font.small, lineHeight: 19 }}>
              • {item}
            </Text>
          ))}
        </View>
      ) : null}

      {summary.unverified.length > 0 ? (
        <View
          style={{
            backgroundColor: t.tint(t.warning),
            borderRadius: radius.medium,
            padding: space.md,
            gap: space.xs,
          }}
        >
          <Text style={{ color: t.warning, fontSize: font.small, fontWeight: "700" }}>
            未自动验证项（请人工确认）
          </Text>
          {summary.unverified.map((item, index) => (
            <Text key={`${index}:${item}`} selectable style={{ color: t.foreground, fontSize: font.small, lineHeight: 19 }}>
              • {item}
            </Text>
          ))}
        </View>
      ) : null}

      {summary.advisories.length > 0 ? (
        <View
          style={{
            backgroundColor: t.surface0,
            borderColor: t.border,
            borderWidth: stroke.thin,
            borderRadius: radius.medium,
            padding: space.md,
            gap: space.xs,
          }}
        >
          <Text style={{ color: t.muted, fontSize: font.small, fontWeight: "700" }}>
            P2 可选改进建议（不阻塞交付，勾选可随「继续修改」一起返工）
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

      <View
        style={{
          gap: space.md,
          paddingTop: space.md,
          borderTopWidth: stroke.thin,
          borderTopColor: t.border,
        }}
      >
        <View style={{ gap: space.sm }}>
          <Text style={{ color: t.foreground, fontSize: font.small, fontWeight: "700" }}>
            1. 采纳交付
          </Text>
          <SegmentedControl
            theme={theme}
            options={DELIVERY_MODE_OPTIONS}
            value={deliveryMode}
            onChange={handleModeChange}
          />
          {deliveryMode === "merge-local" || deliveryMode === "push-pr" ? (
            <View style={{ gap: space.sm }}>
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
          ) : (
            <Text style={{ color: t.muted, fontSize: font.small }}>
              将保留分支 {run.branch}，不会修改主工作区，也不会推送远端。
            </Text>
          )}
          {summary.readinessTone === "blocked" ? (
            <Text style={{ color: t.danger, fontSize: font.small }}>
              当前仍存在未解阻塞项或失败验证；如已人工评估风险，仍可确认采纳交付。
            </Text>
          ) : null}
          <View style={row}>
            <Button
              theme={theme}
              variant="primary"
              icon="CheckCircle2"
              label={busy ? "正在交付…" : `采纳交付 · ${FACTORY_V2_DELIVERY_MODE_LABELS[deliveryMode]}`}
              busy={busy}
              disabled={disabled}
              onPress={() => void handleAccept()}
            />
          </View>
        </View>

        <View
          style={{
            gap: space.sm,
            paddingTop: space.sm,
            borderTopWidth: stroke.thin,
            borderTopColor: t.border,
          }}
        >
          <View style={row}>
            <Button
              theme={theme}
              variant="secondary"
              icon="RotateCcw"
              label={
                selectedAdvisories.length > 0
                  ? `继续修改（已选 ${selectedAdvisories.length} 条建议）`
                  : "继续修改"
              }
              selected={showChangeForm}
              disabled={disabled}
              onPress={() => {
                setShowChangeForm((open) => !open);
                setConfirmDiscard(false);
              }}
            />
            <Button
              theme={theme}
              variant="danger"
              icon="Trash2"
              label="放弃任务"
              disabled={disabled}
              onPress={() => {
                setConfirmDiscard((open) => !open);
                setShowChangeForm(false);
              }}
            />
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
                退回开发自证阶段修改
              </Text>
              <TextInput
                accessibilityLabel="修改要求"
                value={changeFeedback}
                onChangeText={setChangeFeedback}
                placeholder="填写需要修改的具体要求（也可仅勾选上方 P2 建议）"
                placeholderTextColor={t.muted}
                multiline
                editable={!disabled}
                style={[fieldStyle(theme), { minHeight: 84, textAlignVertical: "top" }]}
              />
              <View style={row}>
                <Button
                  theme={theme}
                  variant="primary"
                  size="sm"
                  label={busy ? "正在提交…" : "发送修改要求并返回开发"}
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
                  ? "放弃任务将按设置清理该任务的隔离 Worktree，未合并的改动将不再交付。"
                  : "放弃任务将终止交付并按设置保留隔离 Worktree 供手动检查。"
              }
              label={
                feed.settings.cleanupWorktreeOnFinish ? "确认放弃并清理 Worktree" : "确认放弃任务"
              }
              disabled={disabled}
              onCancel={() => setConfirmDiscard(false)}
              onConfirm={() => void handleDiscard()}
            />
          ) : null}
        </View>
      </View>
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
        label={isFailed ? "执行失败 · 可重试恢复" : "任务已中断 · 可一键续跑"}
        icon={isFailed ? "AlertTriangle" : "PauseCircle"}
        tone={isFailed ? "danger" : "warning"}
      />
      <Text selectable style={{ color: t.foreground, fontSize: font.body, lineHeight: 21 }}>
        {run.lastError?.trim() ||
          (isFailed
            ? "当前阶段未能完成，你可以重试本阶段或查看对应会话排查原因。"
            : "进程重启或用户手动暂停导致任务中断，隔离 Worktree 状态已保留。")}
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
          variant="danger"
          size="sm"
          label="放弃"
          disabled={disabled}
          onPress={() => setConfirmDiscard((open) => !open)}
        />
      </View>
      {confirmDiscard ? (
        <ConfirmBar
          theme={theme}
          message="确认放弃该任务并清理隔离 Worktree？"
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
          {run.delivery?.worktreeCleaned ? (
            <Badge theme={theme} label="Worktree 已清理" tone="muted" />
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

      {run.delivery?.targetBranch || run.delivery?.commitSha ? (
        <Text style={{ color: t.muted, fontSize: font.small, fontFamily: MONO_FONT }}>
          {[
            run.delivery.targetBranch ? `目标分支 ${run.delivery.targetBranch}` : "",
            run.delivery.commitSha ? `提交 ${run.delivery.commitSha.slice(0, 8)}` : "",
          ]
            .filter(Boolean)
            .join(" · ")}
        </Text>
      ) : null}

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
