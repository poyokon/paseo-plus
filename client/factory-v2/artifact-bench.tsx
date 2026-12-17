import type { PluginTheme } from "@getpaseo/plugin";
import { openExternalUrl } from "@getpaseo/plugin/client";
import { Icon, useToast } from "@getpaseo/plugin/client/ui";
import { useMemo, useRef, useState } from "react";
import { Platform, Pressable, Text, TextInput, View } from "react-native";
import {
  type FactoryRunV2,
  type FactoryV2DeliveryMode,
  type FactoryV2Diff,
  type FactoryV2DiffFile,
} from "../../shared/factory-v2";
import { Button, StatusDot, row } from "../ui/primitives";
import { createUiTokens, fieldStyle, font, radius, space, stroke } from "../ui/tokens";
import {
  HUMAN_DELIVERY_LABELS,
  HUMAN_EXECUTION_KIND_LABELS,
  buildAcceptanceSummary,
  buildArtifactStatsV2,
  buildPlanDecisionBriefV2,
  detectRunStallV2,
  formatCompactTimeV2,
  formatDurationMs,
  primaryConversationAgentId,
  safeUrlV2,
} from "./model";
import { useFactoryV2Clock, useFactoryV2Feed } from "./store";

const MONO_FONT = Platform.select({ ios: "Menlo", android: "monospace", default: "monospace" });
const COYOTE_GRACE_MS = 3500;
const HITSTOP_MS = 450;

const GIT_DELIVERY_MODES: readonly FactoryV2DeliveryMode[] = [
  "merge-local",
  "push-pr",
  "keep-branch",
];

type DestructiveAction = {
  id: string;
  label: string;
  doneLabel: string;
  execute(): Promise<void>;
};

function useDestructiveUndo() {
  const [pending, setPending] = useState<DestructiveAction | null>(null);
  const [hitstop, setHitstop] = useState<string | null>(null);
  const pendingRef = useRef<DestructiveAction | null>(null);
  const coyoteTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const hitstopTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const unmountedRef = useRef(false);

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

  function flash(label: string) {
    if (unmountedRef.current) return;
    if (hitstopTimerRef.current !== null) clearTimeout(hitstopTimerRef.current);
    setHitstop(label);
    hitstopTimerRef.current = setTimeout(() => {
      hitstopTimerRef.current = null;
      if (!unmountedRef.current) setHitstop(null);
    }, HITSTOP_MS);
  }

  function clearTimer() {
    if (coyoteTimerRef.current !== null) {
      clearTimeout(coyoteTimerRef.current);
      coyoteTimerRef.current = null;
    }
  }

  async function runAction(action: DestructiveAction) {
    clearTimer();
    pendingRef.current = null;
    if (!unmountedRef.current) setPending(null);
    try {
      await action.execute();
      flash(action.doneLabel);
    } catch {
      return;
    }
  }

  function arm(action: DestructiveAction) {
    clearTimer();
    pendingRef.current = action;
    setPending(action);
    coyoteTimerRef.current = setTimeout(() => {
      const current = pendingRef.current;
      if (current && current.id === action.id) {
        void runAction(current);
      }
    }, COYOTE_GRACE_MS);
  }

  function undo() {
    clearTimer();
    pendingRef.current = null;
    setPending(null);
    flash("✓ 已撤销");
  }

  function commitNow() {
    const current = pendingRef.current;
    if (!current) return;
    void runAction(current);
  }

  return { pending, hitstop, arm, undo, commitNow, flash, bindRootRef };
}

function DiffRatioBar({
  theme,
  insertions,
  deletions,
  width = 48,
}: {
  theme: PluginTheme;
  insertions: number;
  deletions: number;
  width?: number;
}) {
  const t = createUiTokens(theme);
  const total = insertions + deletions;
  if (total <= 0) {
    return (
      <View
        style={{
          width,
          height: 4,
          borderRadius: 2,
          backgroundColor: t.border,
          overflow: "hidden",
        }}
      />
    );
  }
  const addRatio = Math.max(0.12, Math.min(0.88, insertions / total));
  const addWidth = insertions === 0 ? 0 : deletions === 0 ? width : Math.round(width * addRatio);
  const delWidth = Math.max(0, width - addWidth);
  return (
    <View
      style={{
        width,
        height: 4,
        borderRadius: 2,
        backgroundColor: t.surface2,
        flexDirection: "row",
        overflow: "hidden",
      }}
    >
      {addWidth > 0 ? <View style={{ width: addWidth, height: 4, backgroundColor: t.success }} /> : null}
      {delWidth > 0 ? <View style={{ width: delWidth, height: 4, backgroundColor: t.danger }} /> : null}
    </View>
  );
}

function MetricTile({
  theme,
  label,
  value,
  valueColor,
  sub,
  action,
  onPress,
}: {
  theme: PluginTheme;
  label: string;
  value: string;
  valueColor?: string;
  sub?: React.ReactNode;
  action?: React.ReactNode;
  onPress?: () => void;
}) {
  const t = createUiTokens(theme);
  const body = (
    <View
      style={{
        flex: 1,
        minWidth: 110,
        backgroundColor: t.surface1,
        borderWidth: stroke.thin,
        borderColor: t.border,
        borderRadius: radius.medium,
        paddingHorizontal: space.md,
        paddingVertical: space.sm,
        gap: 4,
      }}
    >
      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: space.xs }}>
        <Text numberOfLines={1} style={{ color: t.muted, fontSize: 11, fontWeight: "600" }}>
          {label}
        </Text>
        {action ?? null}
      </View>
      <Text
        numberOfLines={1}
        style={{
          color: valueColor ?? t.foreground,
          fontSize: font.title,
          fontWeight: "700",
          fontVariant: ["tabular-nums"],
        }}
      >
        {value}
      </Text>
      {sub ?? null}
    </View>
  );

  if (!onPress) return body;
  return (
    <Pressable
      accessibilityRole="button"
      onPress={onPress}
      style={({ pressed }) => ({ flex: 1, minWidth: 110, opacity: pressed ? 0.78 : 1 })}
    >
      {body}
    </Pressable>
  );
}

function MonoPrimaryButton({
  theme,
  label,
  icon,
  disabled,
  onPress,
}: {
  theme: PluginTheme;
  label: string;
  icon?: string;
  disabled?: boolean;
  onPress(): void;
}) {
  const t = createUiTokens(theme);
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ disabled }}
      disabled={disabled}
      onPress={onPress}
      style={({ pressed }) => ({
        flexDirection: "row",
        alignItems: "center",
        justifyContent: "center",
        gap: 6,
        minHeight: 36,
        paddingHorizontal: 14,
        paddingVertical: 7,
        borderRadius: radius.medium,
        borderWidth: disabled ? stroke.thin : 0,
        borderColor: t.border,
        backgroundColor: disabled ? t.surface2 : t.foreground,
        opacity: pressed && !disabled ? 0.82 : 1,
      })}
    >
      {icon ? <Icon name={icon} size={14} color={disabled ? t.muted : t.surface0} /> : null}
      <Text
        style={{
          color: disabled ? t.muted : t.surface0,
          fontSize: font.small,
          fontWeight: "600",
        }}
      >
        {label}
      </Text>
    </Pressable>
  );
}

function extractFilePatch(patch: string, filePath: string): string {
  if (!patch.trim()) return "";
  const chunks = patch.split(/(?=^diff --git )/m);
  const matched = chunks.find((chunk) => chunk.includes(` b/${filePath}`) || chunk.includes(`a/${filePath}`));
  return matched ? matched.trim() : "";
}

export function FactoryV2ArtifactBench({
  theme,
  run,
  readOnly,
  onOpenAgent,
}: {
  theme: PluginTheme;
  run: FactoryRunV2;
  readOnly: boolean;
  onOpenAgent(agentId: string): void;
}) {
  const t = createUiTokens(theme);
  const feed = useFactoryV2Feed();
  const toast = useToast();
  const now = useFactoryV2Clock(run.status === "running");
  const busy = feed.isRunBusy(run.id);
  const disabled = readOnly || busy;
  const undo = useDestructiveUndo();

  const stats = useMemo(() => buildArtifactStatsV2(run, now), [run, now]);
  const acceptance = useMemo(() => buildAcceptanceSummary(run), [run]);
  const planBrief = useMemo(
    () => (run.plan ? buildPlanDecisionBriefV2(run.plan, run.planAnswers) : null),
    [run.plan, run.planAnswers],
  );
  const stall = useMemo(() => detectRunStallV2(run, now), [run, now]);
  const conversationAgentId = primaryConversationAgentId(run);

  const [answers, setAnswers] = useState<Record<string, string>>(() => ({ ...run.planAnswers }));
  const [customInputs, setCustomInputs] = useState<Record<string, boolean>>({});
  const [deliveryMode, setDeliveryMode] = useState<FactoryV2DeliveryMode>(
    run.executionKind === "ops-local" ? "complete-report" : "merge-local",
  );
  const [allowBlockedAccept, setAllowBlockedAccept] = useState(false);
  const [checking, setChecking] = useState(false);
  const [diffOpen, setDiffOpen] = useState(false);
  const [selectedFile, setSelectedFile] = useState<string | null>(null);
  const [diffData, setDiffData] = useState<FactoryV2Diff | null>(null);
  const [diffLoading, setDiffLoading] = useState(false);
  const [diffError, setDiffError] = useState<string | null>(null);
  const [notesOpen, setNotesOpen] = useState(false);

  const isOpsLocal = run.executionKind === "ops-local";
  const effectiveDeliveryMode: FactoryV2DeliveryMode = isOpsLocal ? "complete-report" : deliveryMode;
  const isTerminal = run.phase === "done" || run.phase === "canceled";
  const isWaitingReply = run.phase === "prepare" && run.status === "needs_input";
  const isReadyAccept = run.phase === "review" && run.status === "ready";
  const isBlockedMerge =
    !isOpsLocal &&
    acceptance.blockers.length > 0 &&
    (effectiveDeliveryMode === "merge-local" || effectiveDeliveryMode === "push-pr");

  const unansweredCount = planBrief
    ? planBrief.compactQuestions.filter((q) => !(answers[q.id]?.trim())).length
    : 0;

  async function ensureDiffLoaded() {
    if (diffLoading || isOpsLocal) return;
    setDiffLoading(true);
    setDiffError(null);
    try {
      const next = await feed.getDiff({ runId: run.id });
      setDiffData(next);
    } catch (error) {
      setDiffError(error instanceof Error ? error.message : "加载 Diff 失败");
    } finally {
      setDiffLoading(false);
    }
  }

  function handleSelectFile(file: FactoryV2DiffFile) {
    if (selectedFile === file.path && diffOpen) {
      setSelectedFile(null);
      setDiffOpen(false);
      return;
    }
    setSelectedFile(file.path);
    setDiffOpen(true);
    if (!diffData && !diffLoading) {
      void ensureDiffLoaded();
    }
  }

  async function handleRunChecks() {
    if (disabled || checking) return;
    setChecking(true);
    try {
      await feed.runChecks({
        runId: run.id,
        withPreview: true,
      });
      undo.flash("✓ 检查已更新");
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "检查失败");
    } finally {
      setChecking(false);
    }
  }

  async function handleOpenUrl(rawUrl: string | null) {
    const safe = safeUrlV2(rawUrl);
    if (!safe) return;
    try {
      await openExternalUrl(safe);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "无法打开链接");
    }
  }

  async function handleApproveStart() {
    if (disabled || unansweredCount > 0) return;
    const cleaned: Record<string, string> = {};
    for (const [k, v] of Object.entries(answers)) {
      const trimmed = v.trim();
      if (trimmed) cleaned[k] = trimmed;
    }
    try {
      await feed.approvePlan({
        runId: run.id,
        expectedRevision: run.revision,
        answers: Object.keys(cleaned).length > 0 ? cleaned : undefined,
      });
      undo.flash("✓ 已开始执行");
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "启动失败");
    }
  }

  async function handleAccept() {
    if (disabled) return;
    if (isBlockedMerge && !allowBlockedAccept) return;
    try {
      await feed.acceptRun({
        runId: run.id,
        expectedRevision: run.revision,
        mode: effectiveDeliveryMode,
        cleanupWorktree: !isOpsLocal && run.worktreeIsolated && feed.settings.cleanupWorktreeOnFinish,
        ...(isBlockedMerge && allowBlockedAccept ? { allowBlockedAccept: true } : {}),
      });
      undo.flash(isOpsLocal ? "✓ 已完成" : "✓ 已交付");
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "交付失败");
    }
  }

  async function handleControl(action: "pause" | "resume" | "retry") {
    if (disabled) return;
    try {
      await feed.controlRun({
        runId: run.id,
        expectedRevision: run.revision,
        action,
      });
      undo.flash(action === "pause" ? "✓ 已暂停" : "✓ 已继续");
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "操作失败");
    }
  }

  function armDiscard() {
    if (disabled) return;
    undo.arm({
      id: `discard:${run.id}:${run.revision}`,
      label: "丢弃此任务",
      doneLabel: "✓ 已丢弃",
      execute: async () => {
        await feed.discardRun({
          runId: run.id,
          expectedRevision: run.revision,
          cleanupWorktree: run.worktreeIsolated && feed.settings.cleanupWorktreeOnFinish,
        });
      },
    });
  }

  function armDelete() {
    if (disabled) return;
    undo.arm({
      id: `delete:${run.id}:${run.revision}`,
      label: "删除记录",
      doneLabel: "✓ 已删除",
      execute: async () => {
        await feed.deleteRuns({ runIds: [run.id] });
      },
    });
  }

  const displayFiles = diffData && diffData.files.length > 0 ? diffData.files : stats.files;
  const displayPatch =
    selectedFile && diffData ? extractFilePatch(diffData.patch, selectedFile) || diffData.patch : diffData?.patch ?? "";

  const showMetricTiles = !isWaitingReply || stats.fileCount > 0 || stats.totalChecks > 0 || Boolean(stats.previewUrl);

  return (
    <View ref={undo.bindRootRef} style={{ gap: space.md }}>
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          justifyContent: "space-between",
          backgroundColor: t.surface1,
          borderWidth: stroke.thin,
          borderColor: t.border,
          borderRadius: radius.medium,
          paddingHorizontal: space.md,
          paddingVertical: space.sm,
          gap: space.sm,
        }}
      >
        <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, flex: 1, minWidth: 0 }}>
          <StatusDot theme={theme} tone={stats.teamPulse.dotTone} size={7} />
          <Text numberOfLines={1} style={{ color: t.foreground, fontSize: font.body, fontWeight: "700" }}>
            {stats.teamPulse.roleLabel}
          </Text>
          {stats.teamPulse.elapsedLabel ? (
            <Text style={{ color: t.muted, fontSize: font.small, fontVariant: ["tabular-nums"] }}>
              {stats.teamPulse.elapsedLabel}
            </Text>
          ) : null}
          <Text style={{ color: t.muted, fontSize: 11 }}>
            {HUMAN_EXECUTION_KIND_LABELS[run.executionKind]}
          </Text>
        </View>

        <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs }}>
          {conversationAgentId ? (
            <Button
              theme={theme}
              size="sm"
              variant="secondary"
              icon="MessageSquare"
              label="对话"
              onPress={() => onOpenAgent(conversationAgentId)}
            />
          ) : null}
          {run.status === "running" ? (
            <Button
              theme={theme}
              size="sm"
              variant="ghost"
              icon="Pause"
              label=""
              accessibilityLabel="暂停"
              disabled={disabled}
              onPress={() => void handleControl("pause")}
            />
          ) : run.status === "interrupted" ? (
            <Button
              theme={theme}
              size="sm"
              variant="secondary"
              icon="Play"
              label="继续"
              disabled={disabled}
              onPress={() => void handleControl("resume")}
            />
          ) : null}
        </View>
      </View>

      {run.status === "failed" || run.status === "interrupted" || stall.stalled ? (
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
            flexWrap: "wrap",
            gap: space.sm,
            backgroundColor: t.tint(run.status === "failed" ? t.danger : t.warning),
            borderWidth: stroke.thin,
            borderColor: run.status === "failed" ? t.danger : t.warning,
            borderRadius: radius.medium,
            paddingHorizontal: space.md,
            paddingVertical: space.sm,
          }}
        >
          <Text
            numberOfLines={2}
            style={{
              color: run.status === "failed" ? t.danger : t.warning,
              fontSize: font.small,
              fontWeight: "600",
              flex: 1,
              minWidth: 160,
            }}
          >
            {run.lastError || (stall.stalled ? `已等待 ${formatDurationMs(stall.elapsedMs)} 无进展` : "任务已暂停")}
          </Text>
          <View style={row}>
            <MonoPrimaryButton
              theme={theme}
              icon="RotateCcw"
              label="重试"
              disabled={disabled}
              onPress={() => void handleControl("retry")}
            />
          </View>
        </View>
      ) : null}

      {showMetricTiles ? (
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.sm }}>
          <MetricTile
            theme={theme}
            label={isOpsLocal ? "模式" : "文件改动"}
            value={isOpsLocal ? "非 Git" : `${stats.fileCount} 文件`}
            sub={
              isOpsLocal ? (
                <Text style={{ color: t.muted, fontSize: 11 }}>不改代码仓</Text>
              ) : (
                <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs }}>
                  <Text style={{ color: t.success, fontSize: 11, fontWeight: "700", fontVariant: ["tabular-nums"] }}>
                    +{stats.insertions}
                  </Text>
                  <Text style={{ color: t.danger, fontSize: 11, fontWeight: "700", fontVariant: ["tabular-nums"] }}>
                    -{stats.deletions}
                  </Text>
                  <DiffRatioBar theme={theme} insertions={stats.insertions} deletions={stats.deletions} width={44} />
                </View>
              )
            }
            onPress={
              !isOpsLocal
                ? () => {
                    const nextOpen = !diffOpen;
                    setDiffOpen(nextOpen);
                    if (nextOpen && !diffData && !diffLoading) void ensureDiffLoaded();
                  }
                : undefined
            }
          />

          <MetricTile
            theme={theme}
            label="自动检查"
            value={stats.checkBadgeLabel}
            valueColor={
              stats.checkBadgeTone === "success"
                ? t.success
                : stats.checkBadgeTone === "danger"
                  ? t.danger
                  : t.muted
            }
            action={
              !isTerminal ? (
                <Pressable
                  accessibilityRole="button"
                  disabled={disabled || checking}
                  onPress={() => void handleRunChecks()}
                  style={({ pressed }) => ({ opacity: disabled || checking ? 0.45 : pressed ? 0.7 : 1 })}
                >
                  <Text style={{ color: t.foreground, fontSize: 11, fontWeight: "600" }}>
                    {checking ? "跑中…" : "跑检查"}
                  </Text>
                </Pressable>
              ) : null
            }
            sub={
              <Text numberOfLines={1} style={{ color: t.muted, fontSize: 11 }}>
                {stats.totalChecks > 0 ? `${stats.checksPassed}/${stats.totalChecks} 命令` : "0 次运行"}
              </Text>
            }
          />

          <MetricTile
            theme={theme}
            label="预览"
            value={stats.previewUrl ? "打开 ↗" : isOpsLocal ? "本地" : "无预览"}
            valueColor={stats.previewUrl ? t.foreground : t.muted}
            sub={
              <Text numberOfLines={1} style={{ color: t.muted, fontSize: 11 }}>
                {stats.previewUrl ? "预览就绪" : run.branch ? run.branch.replace(/^factory\//, "") : "未配置"}
              </Text>
            }
            onPress={stats.previewUrl ? () => void handleOpenUrl(stats.previewUrl) : undefined}
          />
        </View>
      ) : null}

      {isWaitingReply && planBrief ? (
        <View
          style={{
            backgroundColor: t.surface1,
            borderWidth: stroke.thin,
            borderColor: t.border,
            borderRadius: radius.large,
            padding: space.lg,
            gap: space.md,
          }}
        >
          <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: space.sm }}>
            <Text style={{ color: t.foreground, fontSize: font.body, fontWeight: "700" }}>
              {planBrief.compactQuestions.length > 0
                ? `需要回复 ${planBrief.compactQuestions.length} 个问题`
                : "已调研完成"}
            </Text>
            {planBrief.hasSuggestions ? (
              <Button
                theme={theme}
                size="sm"
                variant="secondary"
                label="选推荐项"
                disabled={disabled}
                onPress={() => {
                  setAnswers((prev) => ({ ...prev, ...planBrief.suggestedAnswers }));
                  setCustomInputs({});
                }}
              />
            ) : null}
          </View>

          {planBrief.compactQuestions.map((question, qIdx) => {
            const currentAnswer = answers[question.id] ?? "";
            const hasOptions = question.options.length > 0;
            const customOpen = Boolean(customInputs[question.id]);
            const showInput = !hasOptions || customOpen;
            return (
              <View
                key={question.id}
                style={{
                  gap: space.sm,
                  borderTopWidth: qIdx > 0 ? stroke.thin : 0,
                  borderTopColor: t.border,
                  paddingTop: qIdx > 0 ? space.md : 0,
                }}
              >
                <Text style={{ color: t.foreground, fontSize: font.small, fontWeight: "600", lineHeight: 20 }}>
                  {question.prompt}
                </Text>
                {hasOptions ? (
                  <View style={row}>
                    {question.options.map((opt) => {
                      const selected = currentAnswer === opt.value;
                      return (
                        <Pressable
                          key={opt.value}
                          accessibilityRole="button"
                          accessibilityState={{ selected, disabled }}
                          disabled={disabled}
                          onPress={() => {
                            setAnswers((prev) => ({ ...prev, [question.id]: opt.value }));
                            setCustomInputs((prev) => ({ ...prev, [question.id]: false }));
                          }}
                          style={({ pressed }) => ({
                            paddingHorizontal: 12,
                            paddingVertical: 7,
                            borderRadius: radius.medium,
                            borderWidth: stroke.thin,
                            borderColor: selected ? t.foreground : t.border,
                            backgroundColor: selected ? t.foreground : t.surface2,
                            opacity: disabled ? 0.45 : pressed ? 0.82 : 1,
                          })}
                        >
                          <Text
                            style={{
                              color: selected ? t.surface0 : t.foreground,
                              fontSize: font.small,
                              fontWeight: selected ? "600" : "400",
                            }}
                          >
                            {opt.isRecommended ? `${opt.label} · 推荐` : opt.label}
                          </Text>
                        </Pressable>
                      );
                    })}
                    <Pressable
                      accessibilityRole="button"
                      disabled={disabled}
                      onPress={() =>
                        setCustomInputs((prev) => ({ ...prev, [question.id]: !prev[question.id] }))
                      }
                      style={({ pressed }) => ({
                        paddingHorizontal: 12,
                        paddingVertical: 7,
                        borderRadius: radius.medium,
                        borderWidth: stroke.thin,
                        borderColor: customOpen ? t.foreground : t.border,
                        backgroundColor: customOpen ? t.foreground : "transparent",
                        opacity: disabled ? 0.45 : pressed ? 0.78 : 1,
                      })}
                    >
                      <Text
                        style={{
                          color: customOpen ? t.surface0 : t.muted,
                          fontSize: font.small,
                          fontWeight: customOpen ? "600" : "500",
                        }}
                      >
                        其他
                      </Text>
                    </Pressable>
                  </View>
                ) : null}
                {showInput ? (
                  <TextInput
                    accessibilityLabel={question.prompt}
                    value={currentAnswer}
                    onChangeText={(value) => setAnswers((prev) => ({ ...prev, [question.id]: value }))}
                    placeholder="直接输入答复…"
                    placeholderTextColor={t.muted}
                    editable={!disabled}
                    style={fieldStyle(theme)}
                  />
                ) : null}
              </View>
            );
          })}

          <View
            style={{
              ...row,
              justifyContent: "space-between",
              borderTopWidth: stroke.thin,
              borderTopColor: t.border,
              paddingTop: space.md,
            }}
          >
            <View style={row}>
              <MonoPrimaryButton
                theme={theme}
                icon="Play"
                label={unansweredCount > 0 ? `请先选完 ${unansweredCount} 题` : "开始执行"}
                disabled={disabled || unansweredCount > 0}
                onPress={() => void handleApproveStart()}
              />
            </View>
            <Button
              theme={theme}
              size="sm"
              variant="ghost"
              label="丢弃"
              disabled={disabled}
              onPress={armDiscard}
            />
          </View>
        </View>
      ) : null}

      {acceptance.blockers.length > 0 ? (
        <View
          style={{
            backgroundColor: t.tint(t.danger),
            borderWidth: stroke.thin,
            borderColor: t.danger,
            borderRadius: radius.medium,
            padding: space.sm,
            gap: space.xs,
          }}
        >
          <Text style={{ color: t.danger, fontSize: font.small, fontWeight: "700" }}>
            阻塞项（{acceptance.blockers.length}）
          </Text>
          {acceptance.blockers.map((blocker, idx) => (
            <Text key={`${idx}:${blocker}`} numberOfLines={2} style={{ color: t.foreground, fontSize: font.small }}>
              • {blocker}
            </Text>
          ))}
        </View>
      ) : null}

      {!isOpsLocal && (displayFiles.length > 0 || diffOpen) ? (
        <View
          style={{
            backgroundColor: t.surface1,
            borderWidth: stroke.thin,
            borderColor: t.border,
            borderRadius: radius.medium,
            overflow: "hidden",
          }}
        >
          <Pressable
            accessibilityRole="button"
            onPress={() => {
              const nextOpen = !diffOpen;
              setDiffOpen(nextOpen);
              if (nextOpen && !diffData && !diffLoading) void ensureDiffLoaded();
            }}
            style={({ pressed }) => ({
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "space-between",
              paddingHorizontal: space.md,
              paddingVertical: space.sm,
              backgroundColor: pressed ? t.surface2 : "transparent",
            })}
          >
            <Text style={{ color: t.foreground, fontSize: font.small, fontWeight: "700" }}>
              变更文件（{displayFiles.length}）
            </Text>
            <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs }}>
              <Text style={{ color: t.muted, fontSize: 11 }}>{diffOpen ? "收起 Diff" : "看 Diff"}</Text>
              <Icon name={diffOpen ? "ChevronUp" : "ChevronDown"} size={14} color={t.muted} />
            </View>
          </Pressable>

          {displayFiles.slice(0, 12).map((file) => {
            const active = selectedFile === file.path && diffOpen;
            return (
              <Pressable
                key={file.path}
                accessibilityRole="button"
                onPress={() => handleSelectFile(file)}
                style={({ pressed }) => ({
                  flexDirection: "row",
                  alignItems: "center",
                  justifyContent: "space-between",
                  paddingHorizontal: space.md,
                  paddingVertical: 7,
                  borderTopWidth: stroke.thin,
                  borderTopColor: t.border,
                  backgroundColor: active || pressed ? t.surface2 : "transparent",
                  gap: space.sm,
                })}
              >
                <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs, flex: 1, minWidth: 0 }}>
                  <Text
                    style={{
                      color:
                        file.status === "A"
                          ? t.success
                          : file.status === "D"
                            ? t.danger
                            : t.muted,
                      fontFamily: MONO_FONT,
                      fontSize: 11,
                      fontWeight: "700",
                      width: 16,
                    }}
                  >
                    {file.status}
                  </Text>
                  <Text numberOfLines={1} style={{ color: t.foreground, fontFamily: MONO_FONT, fontSize: 12, flex: 1 }}>
                    {file.path}
                  </Text>
                </View>
                <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs, flexShrink: 0 }}>
                  {file.insertions > 0 ? (
                    <Text style={{ color: t.success, fontFamily: MONO_FONT, fontSize: 11 }}>
                      +{file.insertions}
                    </Text>
                  ) : null}
                  {file.deletions > 0 ? (
                    <Text style={{ color: t.danger, fontFamily: MONO_FONT, fontSize: 11 }}>
                      -{file.deletions}
                    </Text>
                  ) : null}
                  <DiffRatioBar theme={theme} insertions={file.insertions} deletions={file.deletions} width={32} />
                </View>
              </Pressable>
            );
          })}

          {diffOpen ? (
            <View
              style={{
                borderTopWidth: stroke.thin,
                borderTopColor: t.border,
                padding: space.md,
                backgroundColor: t.surface0,
                gap: space.sm,
              }}
            >
              {diffLoading ? (
                <Text style={{ color: t.muted, fontSize: font.small }}>加载 Diff 中…</Text>
              ) : diffError ? (
                <View style={{ ...row, justifyContent: "space-between" }}>
                  <Text style={{ color: t.warning, fontSize: font.small, flex: 1 }}>
                    暂无法加载 Diff：{diffError}
                  </Text>
                  <Button theme={theme} size="sm" variant="secondary" label="重试" onPress={() => void ensureDiffLoaded()} />
                </View>
              ) : displayPatch ? (
                <Text selectable style={{ color: t.foreground, fontFamily: MONO_FONT, fontSize: 11, lineHeight: 16 }}>
                  {displayPatch.slice(0, 6000)}
                </Text>
              ) : (
                <Text style={{ color: t.muted, fontSize: font.small }}>暂无代码差异</Text>
              )}
            </View>
          ) : null}
        </View>
      ) : null}

      {run.checkRuns.length > 0 ? (
        <View
          style={{
            backgroundColor: t.surface1,
            borderWidth: stroke.thin,
            borderColor: t.border,
            borderRadius: radius.medium,
            overflow: "hidden",
          }}
        >
          {run.checkRuns.slice(-5).reverse().map((check, index) => {
            const passed = check.exitCode === 0;
            const logUrl = safeUrlV2(check.logUrl);
            return (
              <View
                key={check.id}
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  justifyContent: "space-between",
                  paddingHorizontal: space.md,
                  paddingVertical: 7,
                  borderTopWidth: index > 0 ? stroke.thin : 0,
                  borderTopColor: t.border,
                  gap: space.sm,
                }}
              >
                <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs, flex: 1, minWidth: 0 }}>
                  <Icon
                    name={passed ? "Check" : "X"}
                    size={13}
                    color={passed ? t.success : t.danger}
                  />
                  <Text numberOfLines={1} style={{ color: t.foreground, fontFamily: MONO_FONT, fontSize: 12, flex: 1 }}>
                    {check.command}
                  </Text>
                </View>
                <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, flexShrink: 0 }}>
                  <Text style={{ color: t.muted, fontSize: 11, fontVariant: ["tabular-nums"] }}>
                    {typeof check.passed === "number" ? `${check.passed}✓ ` : ""}
                    {formatDurationMs(check.durationMs)}
                  </Text>
                  {logUrl ? (
                    <Pressable accessibilityRole="button" onPress={() => void handleOpenUrl(logUrl)}>
                      <Text style={{ color: t.foreground, fontSize: 11, fontWeight: "600" }}>日志 ↗</Text>
                    </Pressable>
                  ) : null}
                </View>
              </View>
            );
          })}
        </View>
      ) : null}

      {isReadyAccept ? (
        <View
          style={{
            backgroundColor: t.surface1,
            borderWidth: stroke.thin,
            borderColor: t.border,
            borderRadius: radius.medium,
            padding: space.md,
            gap: space.sm,
          }}
        >
          {!isOpsLocal ? (
            <View style={row}>
              {GIT_DELIVERY_MODES.map((mode) => {
                const selected = deliveryMode === mode;
                return (
                  <Pressable
                    key={mode}
                    accessibilityRole="button"
                    accessibilityState={{ selected }}
                    onPress={() => setDeliveryMode(mode)}
                    style={({ pressed }) => ({
                      paddingHorizontal: 12,
                      paddingVertical: 7,
                      borderRadius: radius.medium,
                      borderWidth: stroke.thin,
                      borderColor: selected ? t.foreground : t.border,
                      backgroundColor: selected ? t.foreground : t.surface2,
                      opacity: pressed ? 0.82 : 1,
                    })}
                  >
                    <Text style={{ color: selected ? t.surface0 : t.foreground, fontSize: font.small, fontWeight: selected ? "600" : "400" }}>
                      {HUMAN_DELIVERY_LABELS[mode]}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
          ) : null}

          {isBlockedMerge ? (
            <Pressable
              accessibilityRole="checkbox"
              accessibilityState={{ checked: allowBlockedAccept }}
              onPress={() => setAllowBlockedAccept((v) => !v)}
              style={{ flexDirection: "row", alignItems: "center", gap: space.xs }}
            >
              <Icon
                name={allowBlockedAccept ? "CheckSquare" : "Square"}
                size={15}
                color={allowBlockedAccept ? t.danger : t.muted}
              />
              <Text style={{ color: t.danger, fontSize: font.small }}>
                忽略阻塞强制交付
              </Text>
            </Pressable>
          ) : null}

          <View style={row}>
            <MonoPrimaryButton
              theme={theme}
              icon="Check"
              label={isOpsLocal ? "标记完成" : "采纳交付"}
              disabled={disabled || (isBlockedMerge && !allowBlockedAccept)}
              onPress={() => void handleAccept()}
            />
            {conversationAgentId ? (
              <Button
                theme={theme}
                variant="secondary"
                icon="MessageSquare"
                label="继续对话调整"
                onPress={() => onOpenAgent(conversationAgentId)}
              />
            ) : null}
            <Button
              theme={theme}
              variant="ghost"
              size="sm"
              label="丢弃"
              disabled={disabled}
              onPress={armDiscard}
            />
          </View>
        </View>
      ) : null}

      {isTerminal ? (
        <View style={{ ...row, justifyContent: "space-between" }}>
          <Text style={{ color: t.muted, fontSize: font.small }}>
            {run.delivery?.prUrl ? `PR: ${run.delivery.prUrl}` : run.phase === "done" ? "任务已完成" : "任务已丢弃"}
          </Text>
          <View style={row}>
            {run.delivery?.prUrl ? (
              <Button
                theme={theme}
                size="sm"
                variant="secondary"
                icon="ExternalLink"
                label="打开 PR"
                onPress={() => void handleOpenUrl(run.delivery?.prUrl ?? null)}
              />
            ) : null}
            <Button
              theme={theme}
              size="sm"
              variant="ghost"
              label="删除记录"
              disabled={disabled}
              onPress={armDelete}
            />
          </View>
        </View>
      ) : null}

      {undo.pending ? (
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
            backgroundColor: t.surface2,
            borderWidth: stroke.thin,
            borderColor: t.danger,
            borderRadius: radius.medium,
            paddingHorizontal: space.md,
            paddingVertical: space.sm,
            gap: space.sm,
          }}
        >
          <Text style={{ color: t.foreground, fontSize: font.small, flex: 1 }}>
            即将{undo.pending.label}（3 秒内可撤销）
          </Text>
          <View style={row}>
            <Button theme={theme} size="sm" variant="secondary" label="撤销" onPress={undo.undo} />
            <Button theme={theme} size="sm" variant="danger" label="立即执行" onPress={undo.commitNow} />
          </View>
        </View>
      ) : null}

      {undo.hitstop ? (
        <Text style={{ color: t.success, fontSize: font.small, fontWeight: "600" }}>
          {undo.hitstop}
        </Text>
      ) : null}

      {stats.hasTextNotes ? (
        <View
          style={{
            borderTopWidth: stroke.thin,
            borderTopColor: t.border,
            paddingTop: space.sm,
            gap: space.sm,
          }}
        >
          <Pressable
            accessibilityRole="button"
            accessibilityState={{ expanded: notesOpen }}
            onPress={() => setNotesOpen((v) => !v)}
            style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between" }}
          >
            <Text style={{ color: t.muted, fontSize: font.small, fontWeight: "600" }}>
              AI 说明与记录（{run.events.length}）
            </Text>
            <Icon name={notesOpen ? "ChevronUp" : "ChevronDown"} size={14} color={t.muted} />
          </Pressable>

          {notesOpen ? (
            <View style={{ gap: space.sm }}>
              {run.plan?.summary ? (
                <Text selectable style={{ color: t.muted, fontSize: font.small, lineHeight: 19 }}>
                  {run.plan.summary}
                </Text>
              ) : null}
              {run.review?.summary ? (
                <Text selectable style={{ color: t.muted, fontSize: font.small, lineHeight: 19 }}>
                  复核：{run.review.summary}
                </Text>
              ) : null}
              {run.confirmedConstraints.length > 0 ? (
                <Text selectable style={{ color: t.muted, fontSize: font.small, lineHeight: 18 }}>
                  约束：{run.confirmedConstraints.join(" · ")}
                </Text>
              ) : null}
              <View style={{ gap: 4 }}>
                {run.events.slice(-8).reverse().map((ev) => (
                  <Text key={ev.id} numberOfLines={2} style={{ color: t.muted, fontSize: 11, fontFamily: MONO_FONT }}>
                    {formatCompactTimeV2(ev.at)} [{ev.slot}] {ev.detail}
                  </Text>
                ))}
              </View>
            </View>
          ) : null}
        </View>
      ) : null}
    </View>
  );
}
