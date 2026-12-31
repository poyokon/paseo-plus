import { canSupplementEvidence, missingTestEvidence, getCheckIssue } from "../../shared/factory-evidence";
import type { PluginTheme } from "@getpaseo/plugin";
import { openExternalUrl } from "@getpaseo/plugin/client";
import { Icon, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import { useMemo, useRef, useState, type ReactNode } from "react";
import { Platform, Pressable, Text, View } from "react-native";
import {
  FACTORY_REPO_ROLE_LABELS,
  FACTORY_STOP_AT_LABELS,
  factoryCanPreserveChanges,
  getRunRepos,
  isMultiRepoRun,
  isFactoryPermissionWaiting,
  type FactoryDeliveryMode,
  type FactoryDiff,
  type FactoryDiffFile,
  type FactoryRepoTarget,
  type FactoryRun,
  type FactoryStopAt,
} from "../../shared/factory";
import { Button, StatusDot, row } from "../ui/primitives";
import { alphaHex, createUiTokens, readableSurfaceTheme, fieldStyle, font, radius, space, stroke } from "../ui/tokens";
import {
  FACTORY_CONTINUE_LABEL,
  FACTORY_CONTINUE_WAITING,
  factoryControlFeedback,
  HUMAN_DELIVERY_LABELS,
  HUMAN_EXECUTION_KIND_LABELS,
  buildAcceptanceSummary,
  buildArtifactStats,
  conversationPreviews,
  deliveryPresentation,
  hasLegacyPrReceipt,
  hasResumedLegacyDelivery,
  reviewReadyPresentation,
  reviewFixRequest,
  saveResultHint,
  snapshotVerificationBlockReason,
  runControlActions,
  workbenchRunOverview,
  additionalWorkbenchTechnicalIssue,
  workbenchTechnicalIssue,
  readableWorkbenchIssue,
  buildPlanDecisionBrief,
  buildRunSessions,
  detectRunStall,
  formatCompactTime,
  formatDurationMs,
  isNonGitRun,
  resolveExternalPrUiState,
  primaryConversationAgentId,
  runProjectDisplayLabel,
  runTitle,
  safeUrl,
  summarizeParallelReview,
  type RunSessionItem,
  describeLocalBranchCleanup,
} from "./model";
import { DispatchHistory } from "./dispatch-history";
import { FactoryPlanDisclosure } from "./plan-disclosure";
import { RunProgressTrack, useLiveSession } from "./session-detail";
import { useFactoryClock, useFactoryFeed } from "./store";

const MONO_FONT = Platform.OS === "ios" ? "Menlo" : Platform.OS === "android" ? "monospace" : "monospace";
const DESTRUCTIVE_UNDO_MS = 3_500;
const HITSTOP_MS = 1_600;
const GIT_DELIVERY_MODES: readonly FactoryDeliveryMode[] = ["merge-local", "push-pr", "keep-branch"];
const PREVIEW_DELIVERY_MODES: readonly FactoryDeliveryMode[] = ["keep-branch"];
const PR_DELIVERY_MODES: readonly FactoryDeliveryMode[] = ["push-pr", "keep-branch"];
const NON_GIT_DELIVERY_MODES: readonly FactoryDeliveryMode[] = ["complete-report"];
export type ArtifactDeliveryPolicy = {
  isNonGit: boolean;
  stopAt: FactoryStopAt | null;
  allowedModes: readonly FactoryDeliveryMode[];
  defaultMode: FactoryDeliveryMode;
  allowsMergeLocal: boolean;
  allowsPushPr: boolean;
  boundarySummary: string | null;
};

function normalizeRunStopAt(stopAt: FactoryRun["stopAt"] | undefined): FactoryStopAt | null {
  if (stopAt === "preview" || stopAt === "pr" || stopAt === "merge") {
    return stopAt;
  }
  return null;
}

export function resolveArtifactDeliveryPolicy(
  run: Pick<FactoryRun, "executionKind" | "repos" | "stopAt"> &
    Partial<Pick<FactoryRun, "originAgentId" | "originWorkspaceId">>,
): ArtifactDeliveryPolicy {
  const stopAt = normalizeRunStopAt(run.stopAt) ??
    (run.originAgentId?.trim() || run.originWorkspaceId?.trim() ? "preview" : null);
  if (isNonGitRun(run)) {
    return {
      isNonGit: true,
      stopAt,
      allowedModes: NON_GIT_DELIVERY_MODES,
      defaultMode: "complete-report",
      allowsMergeLocal: false,
      allowsPushPr: false,
      boundarySummary: "非 Git 任务仅验收并归档报告，不执行分支合并或目录清理。",
    };
  }
  if (stopAt === "preview") {
    return {
      isNonGit: false,
      stopAt,
      allowedModes: PREVIEW_DELIVERY_MODES,
      defaultMode: "keep-branch",
      allowsMergeLocal: false,
      allowsPushPr: false,
      boundarySummary:
        "当前策略为「预览后停住」：仅验收并保留分支，禁止本地合并与推送 PR，按设置安全清理隔离工作树。",
    };
  }
  if (stopAt === "pr") {
    return {
      isNonGit: false,
      stopAt,
      allowedModes: PR_DELIVERY_MODES,
      defaultMode: "push-pr",
      allowsMergeLocal: false,
      allowsPushPr: true,
      boundarySummary:
        "当前策略为「创建 PR 后停住」：禁止本地合并，仅支持推送分支创建 PR 或保留分支，不自动合并 PR。",
    };
  }
  if (stopAt === "merge") {
    return {
      isNonGit: false,
      stopAt,
      allowedModes: PR_DELIVERY_MODES,
      defaultMode: "push-pr",
      allowsMergeLocal: false,
      allowsPushPr: true,
      boundarySummary:
        "当前策略为「自动合并并清理」：禁止本地合并，手动采纳仅推送分支创建 PR 或保留分支，合并与收尾清理由 PR 流程负责。",
    };
  }
  return {
    isNonGit: false,
    stopAt: null,
    allowedModes: GIT_DELIVERY_MODES,
    defaultMode: "merge-local",
    allowsMergeLocal: true,
    allowsPushPr: true,
    boundarySummary: null,
  };
}

export function shouldCleanupWorktreeOnAccept(
  run: Pick<FactoryRun, "executionKind" | "repos" | "worktreeIsolated" | "stopAt">,
  mode: FactoryDeliveryMode,
  cleanupWorktreeOnFinish: boolean,
): boolean {
  if (isNonGitRun(run)) return false;
  const hasIsolatedWorktree =
    run.worktreeIsolated || (run.repos?.some((repo) => repo.worktreeIsolated) ?? false);
  if (!hasIsolatedWorktree) return false;
  if (mode === "complete-report") return false;
  return cleanupWorktreeOnFinish;
}

export function formatDeliveryBoundaryHint(
  policy: ArtifactDeliveryPolicy,
  mode: FactoryDeliveryMode,
  willCleanupWorktree: boolean,
  hasIsolatedWorktree: boolean,
): string {
  if (mode === "complete-report") {
    return "验收边界：仅归档报告，不执行 Git 合并，不清理本地目录。";
  }
  if (mode === "keep-branch") {
    const scope =
      policy.stopAt === "preview"
        ? "策略边界（预览后停住）：仅验收并保留分支，禁止本地合并与推送 PR"
        : "验收边界：仅保留分支，不合并目标分支、不推送 PR";
    return hasIsolatedWorktree
      ? willCleanupWorktree ? `${scope}，通过安全检查后清理隔离工作树。` : `${scope}，保留隔离工作树。`
      : `${scope}。`;
  }
  if (mode === "push-pr") {
    const policyPrefix =
      policy.stopAt === "pr" || policy.stopAt === "merge"
        ? `策略边界（${FACTORY_STOP_AT_LABELS[policy.stopAt]}）：禁止本地合并；`
        : "验收边界：";
    return willCleanupWorktree
      ? `${policyPrefix}推送分支并创建 PR，不合并目标分支，推送后按设置清理本地隔离工作树。`
      : `${policyPrefix}推送分支并创建 PR，不合并目标分支，保留本地隔离工作树。`;
  }
  return willCleanupWorktree
    ? "合并与清理边界：将分支合并到本地目标分支，并在成功后按设置清理本地隔离工作树。"
    : "合并与清理边界：将分支合并到本地目标分支，保留本地隔离工作树。";
}

type PendingDestructiveAction = {
  id: string;
  runId: string;
  expectedRevision?: number;
  label: string;
  doneLabel: string;
  execute: () => Promise<void>;
};

type HitstopFlash = {
  runId: string;
  label: string;
};

function useDestructiveUndo() {
  const toast = useToast();
  const [pending, setPending] = useState<PendingDestructiveAction | null>(null);
  const [hitstop, setHitstop] = useState<HitstopFlash | null>(null);
  const mountedRef = useRef(true);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const hitstopTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingRef = useRef<PendingDestructiveAction | null>(null);
  const generationRef = useRef(0);
  const pendingGenRef = useRef(0);

  function clearPendingTimer() {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }

  function clearHitstopTimer() {
    if (hitstopTimerRef.current !== null) {
      clearTimeout(hitstopTimerRef.current);
      hitstopTimerRef.current = null;
    }
  }

  function flash(label: string, runId: string) {
    clearHitstopTimer();
    if (!mountedRef.current) return;
    const gen = generationRef.current;
    setHitstop({ runId, label });
    hitstopTimerRef.current = setTimeout(() => {
      hitstopTimerRef.current = null;
      if (mountedRef.current && generationRef.current === gen) {
        setHitstop(null);
      }
    }, HITSTOP_MS);
  }

  async function runAction(action: PendingDestructiveAction, gen: number) {
    if (!mountedRef.current || generationRef.current !== gen) return;
    try {
      await action.execute();
      if (mountedRef.current && generationRef.current === gen) {
        flash(action.doneLabel, action.runId);
      }
    } catch (error) {
      if (mountedRef.current && generationRef.current === gen) {
        toast.error(error instanceof Error ? error.message : `${action.label}失败`);
      }
    }
  }

  function arm(action: PendingDestructiveAction) {
    clearPendingTimer();
    pendingGenRef.current += 1;
    const gen = generationRef.current;
    const pGen = pendingGenRef.current;
    pendingRef.current = action;
    setPending(action);
    timerRef.current = setTimeout(() => {
      timerRef.current = null;
      const current = pendingRef.current;
      if (
        !mountedRef.current ||
        generationRef.current !== gen ||
        pendingGenRef.current !== pGen ||
        current !== action
      ) {
        return;
      }
      pendingRef.current = null;
      setPending(null);
      void runAction(current, gen);
    }, DESTRUCTIVE_UNDO_MS);
  }

  function undo(expectedRunId?: string) {
    const current = pendingRef.current;
    if (expectedRunId && current && current.runId !== expectedRunId) return;
    clearPendingTimer();
    pendingGenRef.current += 1;
    pendingRef.current = null;
    setPending(null);
    if (current) {
      flash("✓ 已撤销", current.runId);
    }
  }

  function commitNow(expectedRunId?: string) {
    const current = pendingRef.current;
    if (!current) return;
    if (expectedRunId && current.runId !== expectedRunId) return;
    const gen = generationRef.current;
    clearPendingTimer();
    pendingGenRef.current += 1;
    pendingRef.current = null;
    setPending(null);
    void runAction(current, gen);
  }

  function cancelPending() {
    clearPendingTimer();
    pendingGenRef.current += 1;
    pendingRef.current = null;
    setPending(null);
  }

  function reset() {
    generationRef.current += 1;
    pendingGenRef.current += 1;
    clearPendingTimer();
    clearHitstopTimer();
    pendingRef.current = null;
    setPending(null);
    setHitstop(null);
  }

  const bindRootRef = useRef((node: unknown) => {
    if (node) {
      mountedRef.current = true;
      return;
    }
    mountedRef.current = false;
    generationRef.current += 1;
    pendingGenRef.current += 1;
    clearPendingTimer();
    clearHitstopTimer();
    pendingRef.current = null;
  }).current;

  return { pending, hitstop, arm, undo, commitNow, cancelPending, flash, reset, bindRootRef };
}

function MonoPrimaryButton({
  theme,
  label,
  icon,
  disabled,
  expanded,
  onPress,
}: {
  theme: PluginTheme;
  label: string;
  icon?: string;
  disabled?: boolean;
  expanded?: boolean;
  onPress(): void;
}) {
  const t = createUiTokens(theme);
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ disabled, expanded }}
      disabled={disabled}
      onPress={onPress}
      style={({ pressed }) => ({
        flexDirection: "row",
        alignItems: "center",
        justifyContent: "center",
        gap: 6,
        minHeight: 44,
        paddingHorizontal: 14,
        paddingVertical: 6,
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

function QuietButton({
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
        gap: 5,
        minHeight: 44,
        paddingHorizontal: 10,
        paddingVertical: 5,
        borderRadius: radius.small,
        borderWidth: stroke.thin,
        borderColor: t.border,
        backgroundColor: pressed ? t.surface2 : t.surface1,
        opacity: disabled ? 0.45 : 1,
      })}
    >
      {icon ? <Icon name={icon} size={13} color={t.foreground} /> : null}
      <Text style={{ color: t.foreground, fontSize: font.small, fontWeight: "500" }}>
        {label}
      </Text>
    </Pressable>
  );
}

function GenSectionBox({
  theme,
  children,
}: {
  theme: PluginTheme;
  children: ReactNode;
}) {
  const t = createUiTokens(theme);
  return (
    <View
      style={{
        backgroundColor: t.surface0,
        borderWidth: stroke.thin,
        borderColor: t.border,
        borderRadius: 10,
        overflow: "hidden",
      }}
    >
      {children}
    </View>
  );
}

function GenKeyValueRow({
  theme,
  label,
  value,
  valueColor,
  first = false,
  trailing,
  onPress,
}: {
  theme: PluginTheme;
  label: string;
  value: ReactNode;
  valueColor?: string;
  first?: boolean;
  trailing?: ReactNode;
  onPress?: () => void;
}) {
  const t = createUiTokens(theme);
  const content = (
    <View
      style={{
        flexDirection: "row",
        alignItems: "center",
        justifyContent: "space-between",
        paddingHorizontal: 14,
        paddingVertical: 10,
        borderTopWidth: first ? 0 : stroke.thin,
        borderTopColor: t.border,
        gap: space.md,
      }}
    >
      <Text numberOfLines={1} style={{ color: t.muted, fontSize: 13, flexShrink: 0 }}>
        {label}
      </Text>
      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "flex-end", gap: space.sm, flex: 1, minWidth: 0 }}>
        {typeof value === "string" ? (
          <Text
            numberOfLines={1}
            style={{
              color: valueColor ?? t.foreground,
              fontSize: 13,
              fontWeight: "500",
              textAlign: "right",
              flexShrink: 1,
              fontVariant: ["tabular-nums"],
            }}
          >
            {value}
          </Text>
        ) : (
          value
        )}
        {trailing ?? null}
      </View>
    </View>
  );

  if (!onPress) return content;
  return (
    <Pressable
      accessibilityRole="button"
      onPress={onPress}
      style={({ pressed }) => ({ backgroundColor: pressed ? t.surface1 : "transparent" })}
    >
      {content}
    </Pressable>
  );
}

function DiffRatioBar({
  theme,
  insertions,
  deletions,
  width = 40,
}: {
  theme: PluginTheme;
  insertions: number;
  deletions: number;
  width?: number;
}) {
  const t = createUiTokens(theme);
  const total = insertions + deletions;
  if (total <= 0) return null;
  const addWidth = Math.max(insertions > 0 ? 4 : 0, Math.round((insertions / total) * width));
  const delWidth = Math.max(deletions > 0 ? 4 : 0, width - addWidth);
  return (
    <View
      style={{
        flexDirection: "row",
        width,
        height: 4,
        borderRadius: 2,
        overflow: "hidden",
        backgroundColor: t.surface2,
      }}
    >
      {insertions > 0 ? <View style={{ width: addWidth, height: 4, backgroundColor: t.success }} /> : null}
      {deletions > 0 ? <View style={{ width: delWidth, height: 4, backgroundColor: t.danger }} /> : null}
    </View>
  );
}

function defaultDiffRepoId(repos: readonly FactoryRepoTarget[]): string | null {
  if (repos.length === 0) return null;
  const withChanges = repos.find(
    (repo) =>
      (repo.diffStats?.fileCount ?? 0) > 0 ||
      (repo.diffStats?.files.length ?? 0) > 0,
  );
  return (withChanges ?? repos[0])?.projectId ?? null;
}

function extractFilePatch(patch: string, filePath: string): string {
  if (!patch.trim()) return "";
  const chunks = patch.split(/(?=^diff --git )/m);
  const matched = chunks.find((chunk) => chunk.includes(` b/${filePath}`) || chunk.includes(`a/${filePath}`));
  return matched ? matched.trim() : "";
}

function pipelineStageLabel(run: FactoryRun): string {
  const stopAt = resolveArtifactDeliveryPolicy(run).stopAt;
  const delivery = deliveryPresentation(run);
  if (delivery) return delivery.label;
  const modeSuffix =
    run.phase !== "done" && run.phase !== "canceled"
      ? stopAt
        ? ` · ${FACTORY_STOP_AT_LABELS[stopAt]}`
        : run.autopilot
          ? " · 全自动"
          : ""
      : "";
  if (run.phase === "prepare") return `阶段 1/3 · 调研与规划${modeSuffix}`;
  if (run.phase === "build") {
    if (run.activeSlot === "reviewer") {
      const parallel = summarizeParallelReview(run);
      return parallel
        ? `阶段 2/3 · 并行独立复核 (${parallel.completed}/${parallel.total})${modeSuffix}`
        : `阶段 2/3 · 独立复核${modeSuffix}`;
    }
    if (run.reworkRound > 0) return `阶段 2/3 · 自动返工 (${run.reworkRound}/${run.maxRework})${modeSuffix}`;
    return `阶段 2/3 · 编码与实跑校验${modeSuffix}`;
  }
  if (run.phase === "review" && run.status === "ready") return reviewReadyPresentation(run).label;
  return `阶段 3/3 · 验收与交付${modeSuffix}`;
}

function calloutMetaForRun(
  run: FactoryRun,
  stats: ReturnType<typeof buildArtifactStats>,
  stalled: boolean,
  elapsedLabel: string,
): { icon: string; toneColorKey: "success" | "warning" | "danger" | "info" | "muted"; title: string; detail: string } {
  const delivery = deliveryPresentation(run);
  if (delivery) {
    return {
      icon: run.phase === "done" ? "CheckCircle2" : delivery.active ? "Clock" : "AlertCircle",
      toneColorKey: run.phase === "done" ? "success" : run.status === "failed" ? "danger"
        : delivery.active || run.phase === "canceled" ? "muted" : "warning",
      title: delivery.label,
      detail: run.status === "interrupted" || run.status === "failed"
        ? workbenchTechnicalIssue(delivery.detail) ?? ""
        : delivery.detail || run.delivery?.summary || "",
    };
  }
  if (run.phase === "prepare" && run.status === "needs_input") {
    return {
      icon: "CheckCircle2",
      toneColorKey: "success",
      title: stats.questionCount > 0 ? `调研完成 · 待确认 ${stats.questionCount} 项` : "调研完成 · 等待启动执行",
      detail: "已核实仓库与环境前提，确认下方要点后自动推进编码、检查与复核。",
    };
  }
  if (run.phase === "review" && run.status === "ready") {
    const readiness = reviewReadyPresentation(run);
    return {
      icon: readiness.tone === "success" ? "CheckCircle2" : "AlertCircle",
      toneColorKey: readiness.tone,
      title: readiness.label,
      detail: readiness.kind === "blocked" ? "暂不能交付。" : workbenchRunOverview(run).impact ?? run.review?.summary ?? "",
    };
  }
  if (isFactoryPermissionWaiting(run)) {
    return { icon: "AlertCircle", toneColorKey: "warning", title: "需要授权", detail: "请查看具体请求，再决定是否允许。" };
  }
  if (stalled) {
    return {
      icon: "Clock",
      toneColorKey: "muted",
      title: `上次更新在 ${elapsedLabel} 前`,
      detail: "暂时不用操作。",
    };
  }
  const parallelReview = run.activeSlot === "reviewer" ? summarizeParallelReview(run) : null;
  return {
    icon: "Cpu",
    toneColorKey: "muted",
    title: `${stats.teamPulse.roleLabel}${stats.teamPulse.elapsedLabel ? ` · ${stats.teamPulse.elapsedLabel}` : ""}`,
    detail:
      run.activeSlot === "planner"
        ? "正在只读调研代码与环境前提，无需手动干预。"
        : run.activeSlot === "reviewer"
          ? parallelReview
            ? `正在以 ${parallelReview.running || parallelReview.total} 路独立复核分片并行核验验收项与共享检查证据（已完成 ${parallelReview.completed}/${parallelReview.total}）。`
            : "正在以独立复核模型核验改动与检查证据。"
          : "正在隔离环境中自动实现改动并执行宿主检查。",
  };
}

function ArtifactBenchSessionRow({
  theme,
  session: baseSession,
  hostId,
  showSummary,
  onSelectSession,
  onOpenAgent,
}: {
  theme: PluginTheme;
  session: RunSessionItem;
  hostId?: string;
  showSummary: boolean;
  onSelectSession?: (agentId: string) => void;
  onOpenAgent(agentId: string): void;
}) {
  const t = createUiTokens(theme);
  const sessionItem = useLiveSession(baseSession, hostId);
  return (
    <View
      style={{
        paddingHorizontal: 14,
        paddingVertical: 10,
        borderTopWidth: stroke.thin,
        borderTopColor: t.border,
        flexDirection: "row",
        alignItems: "center",
        justifyContent: "space-between",
        gap: space.sm,
      }}
    >
      <Pressable
        accessibilityRole={onSelectSession ? "button" : undefined}
        disabled={!onSelectSession}
        onPress={() => onSelectSession?.(sessionItem.agentId)}
        style={{ flex: 1, minWidth: 0, gap: 3 }}
      >
        <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
          <StatusDot theme={theme} tone={sessionItem.tone} size={7} />
          <Text style={{ color: t.foreground, fontSize: 13, fontWeight: "600" }}>
            {sessionItem.roleLabel}
          </Text>
          <Text style={{ color: t.muted, fontSize: 11 }}>
            {sessionItem.statusLabel}
          </Text>
          {sessionItem.modelLabel ? (
            <Text numberOfLines={1} style={{ color: t.muted, fontSize: 11 }}>
              · {sessionItem.modelLabel}
            </Text>
          ) : null}
          {sessionItem.updatedAt ? (
            <Text style={{ color: t.muted, fontSize: 11, fontVariant: ["tabular-nums"] }}>
              · {formatCompactTime(sessionItem.updatedAt)}
            </Text>
          ) : null}
        </View>
        {sessionItem.summary && showSummary ? (
          <Text numberOfLines={2} style={{ color: t.muted, fontSize: 12, lineHeight: 17, paddingLeft: 13 }}>
            {sessionItem.summary}
          </Text>
        ) : null}
      </Pressable>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 6, flexShrink: 0 }}>
        {onSelectSession ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={`查看${sessionItem.roleLabel}会话详情`}
            onPress={() => onSelectSession(sessionItem.agentId)}
            style={({ pressed }) => ({
              paddingHorizontal: 9,
              paddingVertical: 4,
              borderRadius: radius.small,
              borderWidth: stroke.thin,
              borderColor: t.border,
              backgroundColor: pressed ? t.surface2 : t.surface1,
            })}
          >
            <Text style={{ color: t.foreground, fontSize: 11, fontWeight: "600" }}>
              看详情
            </Text>
          </Pressable>
        ) : null}
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`打开${sessionItem.roleLabel}原对话`}
          onPress={() => onOpenAgent(sessionItem.agentId)}
          style={({ pressed }) => ({
            paddingHorizontal: 8,
            paddingVertical: 4,
            borderRadius: radius.small,
            borderWidth: stroke.thin,
            borderColor: t.border,
            backgroundColor: pressed ? t.surface2 : t.surface0,
          })}
        >
          <Text style={{ color: t.muted, fontSize: 11, fontWeight: "500" }}>
            原对话 ↗
          </Text>
        </Pressable>
      </View>
    </View>
  );
}

export function FactoryArtifactBench({
  theme: inputTheme,
  run,
  hostId,
  readOnly,
  showTitle = false,
  workbench = false,
  showConversationLink = true,
  sessions,
  onSelectSession,
  onOpenAgent,
  onOpenWorkspace,
}: {
  theme: PluginTheme;
  run: FactoryRun;
  hostId?: string;
  readOnly: boolean;
  showTitle?: boolean;
  workbench?: boolean;
  showConversationLink?: boolean;
  sessions?: readonly RunSessionItem[];
  onSelectSession?: (agentId: string) => void;
  onOpenAgent(agentId: string): void;
  onOpenWorkspace?: () => void;
}) {
  const theme = readableSurfaceTheme(inputTheme);
  const t = createUiTokens(theme);
  const feed = useFactoryFeed();
  const toast = useToast();
  const nowMs = useFactoryClock(run.status === "running");
  const undo = useDestructiveUndo();

  const deliveryPolicy = useMemo(() => resolveArtifactDeliveryPolicy(run), [run]);
  const [lastRunId, setLastRunId] = useState(run.id);
  const [lastRunRevision, setLastRunRevision] = useState(run.revision);
  const [answers, setAnswers] = useState<Record<string, string>>(run.planAnswers ?? {});
  const [customInputs, setCustomInputs] = useState<Record<string, boolean>>({});
  const [deliveryMode, setDeliveryMode] = useState<FactoryDeliveryMode>(deliveryPolicy.defaultMode);
  const [allowBlockedAccept, setAllowBlockedAccept] = useState(false);
  const [diffOpen, setDiffOpen] = useState(false);
  const [selectedDiffRepoId, setSelectedDiffRepoId] = useState<string | null>(null);
  const [selectedFile, setSelectedFile] = useState<string | null>(null);
  const [diffData, setDiffData] = useState<FactoryDiff | null>(null);
  const [diffLoadedRepoId, setDiffLoadedRepoId] = useState<string | null>(null);
  const [diffLoading, setDiffLoading] = useState(false);
  const [diffError, setDiffError] = useState<string | null>(null);
  const [moreOpen, setMoreOpen] = useState(false);
  const [deliveryOpen, setDeliveryOpen] = useState(false);
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [notesOpen, setNotesOpen] = useState(false);
  const [checking, setChecking] = useState(false);
  const [checkingRepoId, setCheckingRepoId] = useState<string | null>(null);
  const [deployingStaging, setDeployingStaging] = useState(false);
  const diffRequestSeqRef = useRef(0);
  const runSessionSeqRef = useRef(0);
  const controlRunIdsRef = useRef(new Set<string>());
  const [pendingControlIds, setPendingControlIds] = useState<ReadonlySet<string>>(new Set());
  const activeRunIdRef = useRef(run.id);
  activeRunIdRef.current = run.id;

  const runChanged = run.id !== lastRunId;
  const revisionChanged = !runChanged && run.revision !== lastRunRevision;

  if (runChanged) {
    runSessionSeqRef.current += 1;
    diffRequestSeqRef.current += 1;
    setLastRunId(run.id);
    setLastRunRevision(run.revision);
    setAnswers(run.planAnswers ?? {});
    setCustomInputs({});
    setDeliveryMode(deliveryPolicy.defaultMode);
    setAllowBlockedAccept(false);
    setDiffOpen(false);
    setSelectedDiffRepoId(null);
    setSelectedFile(null);
    setDiffData(null);
    setDiffLoadedRepoId(null);
    setDiffLoading(false);
    setDiffError(null);
    setDetailsOpen(false);
    setMoreOpen(false);
    setDeliveryOpen(false);
    setNotesOpen(false);
    setChecking(false);
    setCheckingRepoId(null);
    setDeployingStaging(false);
    undo.reset();
  } else if (revisionChanged) {
    setLastRunRevision(run.revision);
    setAllowBlockedAccept(false);
    undo.cancelPending();
  }

  const renderSessionSeq = runSessionSeqRef.current;
  const isCurrentRunSession = () =>
    activeRunIdRef.current === run.id && runSessionSeqRef.current === renderSessionSeq;

  const currentAnswers = runChanged ? (run.planAnswers ?? {}) : answers;
  const currentCustomInputs = runChanged ? {} : customInputs;
  const currentAllowBlockedAccept = runChanged || revisionChanged ? false : allowBlockedAccept;
  const currentDiffOpen = runChanged ? false : diffOpen;
  const currentSelectedDiffRepoId = runChanged ? null : selectedDiffRepoId;
  const currentSelectedFile = runChanged ? null : selectedFile;
  const currentDiffData = runChanged ? null : diffData;
  const currentDiffLoadedRepoId = runChanged ? null : diffLoadedRepoId;
  const currentDiffLoading = runChanged ? false : diffLoading;
  const currentDiffError = runChanged ? null : diffError;
  const currentNotesOpen = runChanged ? false : notesOpen;
  const currentChecking = runChanged ? false : checking;
  const currentCheckingRepoId = runChanged ? null : checkingRepoId;
  const currentDeployingStaging = runChanged ? false : deployingStaging;
  const currentUndoPending =
    runChanged ||
    revisionChanged ||
    !undo.pending ||
    undo.pending.runId !== run.id ||
    (undo.pending.expectedRevision !== undefined && undo.pending.expectedRevision !== run.revision)
      ? null
      : undo.pending;
  const currentUndoHitstop =
    runChanged || !undo.hitstop || undo.hitstop.runId !== run.id ? null : undo.hitstop.label;

  const rootRef = useRef((node: unknown) => {
    undo.bindRootRef(node);
    if (!node) {
      runSessionSeqRef.current += 1;
      diffRequestSeqRef.current += 1;
    }
  }).current;

  const multiRepo = isMultiRepoRun(run);
  const orderedRepos = useMemo(() => (multiRepo ? getRunRepos(run) : []), [multiRepo, run]);
  const activeDiffRepoId = useMemo(() => {
    if (!multiRepo) return null;
    if (currentSelectedDiffRepoId && orderedRepos.some((repo) => repo.projectId === currentSelectedDiffRepoId)) {
      return currentSelectedDiffRepoId;
    }
    return defaultDiffRepoId(orderedRepos);
  }, [multiRepo, orderedRepos, currentSelectedDiffRepoId]);
  const activeDiffRepo = useMemo(
    () => (activeDiffRepoId ? orderedRepos.find((repo) => repo.projectId === activeDiffRepoId) ?? null : null),
    [activeDiffRepoId, orderedRepos],
  );

  const acceptance = useMemo(() => buildAcceptanceSummary(run), [run]);
  const stats = useMemo(() => buildArtifactStats(run, nowMs, acceptance), [run, nowMs, acceptance]);
  const previewFailed = acceptance.previewState.status === "failed";
  const planBrief = useMemo(() => (run.plan ? buildPlanDecisionBrief(run.plan, run.planAnswers) : null), [run.plan, run.planAnswers]);
  const stall = useMemo(() => detectRunStall(run, nowMs), [run, nowMs]);
  const resolvedSessions = useMemo(
    () => sessions ?? buildRunSessions(run, feed.profiles, feed.slotBindings),
    [sessions, run, feed.profiles, feed.slotBindings],
  );
  const conversationAgentId = showConversationLink ? primaryConversationAgentId(run) : null;
  const busy = feed.busyRunIds.has(run.id) || pendingControlIds.has(run.id);
  const disabled = readOnly || busy;
  const isOpsLocal = deliveryPolicy.isNonGit;
  const hasIsolatedWorktree =
    run.worktreeIsolated || (run.repos?.some((repo) => repo.worktreeIsolated) ?? false);
  const isWaitingReply = run.phase === "prepare" && run.status === "needs_input";
  const controlActions = runControlActions(run);
  const reuseLegacyPr = deliveryPolicy.allowsPushPr && hasResumedLegacyDelivery(run) && hasLegacyPrReceipt(run);
  const isReadyAccept = reuseLegacyPr ||
    (run.phase === "review" && run.status === "ready" && !deliveryPresentation(run));
  const {
    isTerminal, hasLinkedPr, allPrsKnown, showRemoteRecoveryBanner, showTopDiscard, showPrStatusBar,
    merged: prMerged, closed: prClosed, statusSummary: prStatusSummary,
  } = resolveExternalPrUiState(run, !workbench || !readOnly);
  const mergeNeedsReview = run.status === "interrupted" || run.status === "failed";
  const rawDeliveryMode = reuseLegacyPr ? "push-pr" : runChanged ? deliveryPolicy.defaultMode : deliveryMode;
  const effectiveDeliveryMode: FactoryDeliveryMode = deliveryPolicy.allowedModes.includes(rawDeliveryMode)
    ? rawDeliveryMode
    : deliveryPolicy.defaultMode;
  const willCleanupWorktree = !reuseLegacyPr && shouldCleanupWorktreeOnAccept(
    run,
    effectiveDeliveryMode,
    feed.settings.cleanupWorktreeOnFinish,
  );
  const deliveryBoundaryHint = formatDeliveryBoundaryHint(
    deliveryPolicy,
    effectiveDeliveryMode,
    willCleanupWorktree,
    hasIsolatedWorktree,
  );
  const hasEmptyTestEvidence = !isOpsLocal && acceptance.failedChecks.some(missingTestEvidence);
  const isBlockedMerge =
    isReadyAccept &&
    !isOpsLocal &&
    acceptance.blockers.length > 0 &&
    (effectiveDeliveryMode === "merge-local" || effectiveDeliveryMode === "push-pr");

  const strictDeliveryBlocked = (deliveryPolicy.stopAt !== null || effectiveDeliveryMode === "push-pr") &&
    Boolean(snapshotVerificationBlockReason(run));
  const acceptDisabled = disabled || hasEmptyTestEvidence || strictDeliveryBlocked ||
    (isBlockedMerge && !currentAllowBlockedAccept);

  const unansweredCount = isWaitingReply && planBrief
    ? planBrief.compactQuestions.filter((q) => !(currentAnswers[q.id]?.trim())).length
    : 0;

  const canLoadDiff = !readOnly && typeof feed.getDiff === "function";
  const isDiffForActiveRepo = !multiRepo || currentDiffLoadedRepoId === activeDiffRepoId;
  const activeDiffData = isDiffForActiveRepo ? currentDiffData : null;

  async function ensureDiffLoaded(repoIdOverride?: string | null) {
    if (!isCurrentRunSession() || !canLoadDiff) return;
    const targetRepoId = repoIdOverride !== undefined ? repoIdOverride : activeDiffRepoId;
    const requestId = ++diffRequestSeqRef.current;
    setDiffLoading(true);
    setDiffError(null);
    try {
      const result = await feed.getDiff(
        multiRepo && targetRepoId
          ? { runId: run.id, repoId: targetRepoId }
          : { runId: run.id },
      );
      if (diffRequestSeqRef.current !== requestId || !isCurrentRunSession()) return;
      setDiffData(result);
      setDiffLoadedRepoId(multiRepo ? targetRepoId ?? null : null);
    } catch (error) {
      if (diffRequestSeqRef.current !== requestId || !isCurrentRunSession()) return;
      setDiffError(readableWorkbenchIssue(error instanceof Error ? error.message : null) ?? "请确认工作区连接与工作树仍可用后重试。");
    } finally {
      if (diffRequestSeqRef.current === requestId && isCurrentRunSession()) {
        setDiffLoading(false);
      }
    }
  }

  function handleSelectDiffRepo(repoId: string) {
    if (!isCurrentRunSession()) return;
    if (repoId === activeDiffRepoId && activeDiffData && currentDiffOpen) return;
    setSelectedDiffRepoId(repoId);
    setSelectedFile(null);
    setDiffData(null);
    setDiffLoadedRepoId(null);
    setDiffError(null);
    setDiffOpen(true);
    void ensureDiffLoaded(repoId);
  }

  function handleSelectFile(file: FactoryDiffFile) {
    if (!isCurrentRunSession()) return;
    if (currentSelectedFile === file.path && currentDiffOpen) {
      setSelectedFile(null);
      setDiffOpen(false);
      return;
    }
    setSelectedFile(file.path);
    setDiffOpen(true);
    if (!activeDiffData && !currentDiffLoading) {
      void ensureDiffLoaded(activeDiffRepoId);
    }
  }

  async function handleRunChecks(repoId?: string) {
    if (!isCurrentRunSession() || disabled || currentChecking || currentCheckingRepoId !== null) return;
    if (repoId) {
      setCheckingRepoId(repoId);
    } else {
      setChecking(true);
    }
    try {
      await feed.runChecks({
        runId: run.id,
        ...(repoId ? { repoId } : {}),
        withPreview: true,
      });
      if (isCurrentRunSession()) {
        undo.flash("✓ 检查已更新", run.id);
      }
    } catch (error) {
      if (isCurrentRunSession()) {
        toast.error(error instanceof Error ? error.message : "检查失败");
      }
    } finally {
      if (isCurrentRunSession()) {
        if (repoId) {
          setCheckingRepoId(null);
        } else {
          setChecking(false);
        }
      }
    }
  }

  async function handleDeployStaging() {
    if (!isCurrentRunSession() || disabled || currentDeployingStaging) return;
    setDeployingStaging(true);
    try {
      const result = await feed.deployStaging({
        runId: run.id,
        ...(run.stagingEnvId ? { stagingEnvId: run.stagingEnvId } : {}),
      });
      if (!isCurrentRunSession()) return;
      if (result.deployment.status === "ready") {
        undo.flash("✓ 已发布到 Staging", run.id);
      } else {
        toast.error(result.deployment.note || "发布 Staging 未就绪");
      }
    } catch (error) {
      if (isCurrentRunSession()) {
        toast.error(error instanceof Error ? error.message : "发布到 Staging 失败");
      }
    } finally {
      if (isCurrentRunSession()) {
        setDeployingStaging(false);
      }
    }
  }

  async function handleOpenUrl(rawUrl: string | null) {
    const safe = safeUrl(rawUrl);
    if (!safe) return;
    try {
      await openExternalUrl(safe);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "无法打开链接");
    }
  }

  async function handleApproveStart() {
    if (!isCurrentRunSession() || disabled || unansweredCount > 0) return;
    const cleaned: Record<string, string> = {};
    for (const [k, v] of Object.entries(currentAnswers)) {
      const trimmed = v.trim();
      if (trimmed) cleaned[k] = trimmed;
    }
    try {
      await feed.approvePlan({
        runId: run.id,
        expectedRevision: run.revision,
        answers: cleaned,
      });
      if (isCurrentRunSession()) {
        undo.flash("✓ 已开始执行", run.id);
      }
    } catch (error) {
      if (isCurrentRunSession()) {
        toast.error(error instanceof Error ? error.message : "启动失败");
      }
    }
  }

  async function handleAccept() {
    if (!isCurrentRunSession() || !isReadyAccept || acceptDisabled) return;
    if (!deliveryPolicy.allowedModes.includes(effectiveDeliveryMode)) {
      toast.error("当前停止策略不允许该交付方式");
      return;
    }
    try {
      await feed.acceptRun({
        runId: run.id,
        expectedRevision: run.revision,
        mode: effectiveDeliveryMode,
        cleanupWorktree: willCleanupWorktree,
        ...(isBlockedMerge && currentAllowBlockedAccept ? { allowBlockedAccept: true } : {}),
      });
      if (isCurrentRunSession()) {
        undo.flash(isOpsLocal ? "✓ 已完成" : "✓ 已交付", run.id);
      }
    } catch (error) {
      if (isCurrentRunSession()) {
        toast.error(error instanceof Error ? error.message : "交付失败");
      }
    }
  }

  function setControlPending(pending: boolean) {
    if (pending) controlRunIdsRef.current.add(run.id);
    else controlRunIdsRef.current.delete(run.id);
    setPendingControlIds(new Set(controlRunIdsRef.current));
  }

  async function handleControl(action: "pause" | "resume" | "retry", evidenceOnly = false) {
    if (!isCurrentRunSession() || disabled || (evidenceOnly ? !canSupplementEvidence(run) : !controlActions.includes(action)) || controlRunIdsRef.current.has(run.id)) return;
    setControlPending(true);
    try {
      const updated = await feed.controlRun({
        runId: run.id,
        expectedRevision: run.revision,
        action,
        ...(evidenceOnly ? { evidenceOnly: true } : {}),
        ...(action === "resume" && factoryCanPreserveChanges(run)
          ? { preserveChanges: true } : {}),
      });
      const notice = factoryControlFeedback(action, updated);
      if (notice && isCurrentRunSession()) {
        undo.flash(`✓ ${notice}`, run.id);
      }
    } catch (error) {
      if (isCurrentRunSession()) {
        toast.error(error instanceof Error ? error.message : "操作失败");
      }
    } finally {
      setControlPending(false);
    }
  }

  function armDiscard(options?: { cleanupWorktree?: boolean }) {
    if (!isCurrentRunSession() || disabled || isTerminal) return;
    const willDiscardCleanup = options?.cleanupWorktree ?? (!isOpsLocal && hasIsolatedWorktree);
    undo.arm({
      id: `discard:${run.id}:${run.revision}`,
      runId: run.id,
      expectedRevision: run.revision,
      label: willDiscardCleanup ? "丢弃此任务并清理隔离工作树" : "丢弃此任务",
      doneLabel: "✓ 已丢弃",
      execute: async () => {
        await feed.discardRun({
          runId: run.id,
          expectedRevision: run.revision,
          cleanupWorktree: willDiscardCleanup,
        });
      },
    });
  }

  async function handleSyncPrStatus() {
    if (!isCurrentRunSession() || disabled) return;
    try {
      const result = await feed.syncPrStatus({ runId: run.id });
      if (isCurrentRunSession()) {
        undo.flash(result.summary || "✓ 已刷新 PR 状态", run.id);
      }
    } catch (error) {
      if (isCurrentRunSession()) {
        toast.error(error instanceof Error ? error.message : "刷新 PR 状态失败");
      }
    }
  }

  async function handleSyncRemoteHead() {
    if (!isCurrentRunSession() || disabled || !showRemoteRecoveryBanner || !allPrsKnown) return;
    try {
      await feed.syncRemoteHead({ runId: run.id, expectedRevision: run.revision });
      if (isCurrentRunSession()) {
        undo.flash("✓ 已同步远端 HEAD", run.id);
      }
    } catch (error) {
      if (isCurrentRunSession()) {
        toast.error(error instanceof Error ? error.message : "同步远端 HEAD 失败");
      }
    }
  }

  async function handleCloseExternalPr(outcome: "merged" | "closed") {
    if (!isCurrentRunSession() || disabled || !allPrsKnown) return;
    try {
      await feed.closeExternalPr({ runId: run.id, expectedRevision: run.revision, outcome });
      if (isCurrentRunSession()) {
        undo.flash(outcome === "merged" ? "✓ 已确认外部合并" : "✓ 已确认外部关闭", run.id);
      }
    } catch (error) {
      if (isCurrentRunSession()) {
        toast.error(error instanceof Error ? error.message : "确认外部 PR 状态失败");
      }
    }
  }

  function armDelete() {
    if (!isCurrentRunSession() || disabled) return;
    undo.arm({
      id: `delete:${run.id}:${run.revision}`,
      runId: run.id,
      expectedRevision: run.revision,
      label: "删除记录",
      doneLabel: "✓ 已删除",
      execute: async () => {
        await feed.deleteRuns({ runIds: [run.id] });
      },
    });
  }

  async function handleToggleArchive() {
    if (!isCurrentRunSession() || disabled) return;
    const nextArchived = !run.archivedAt;
    try {
      await feed.archiveRuns({ runIds: [run.id], archived: nextArchived });
      if (isCurrentRunSession()) {
        undo.flash(nextArchived ? "✓ 已归档" : "✓ 已恢复", run.id);
      }
    } catch (error) {
      if (isCurrentRunSession()) {
        toast.error(error instanceof Error ? error.message : "操作失败");
      }
    }
  }

  const hasAnyRepoDiffStats = multiRepo && orderedRepos.some((repo) => Boolean(repo.diffStats));
  const fallbackDiffFiles = multiRepo
    ? activeDiffRepo?.diffStats?.files ?? (hasAnyRepoDiffStats ? [] : stats.files)
    : stats.files;
  const displayFiles = activeDiffData
    ? activeDiffData.files.length > 0 || multiRepo
      ? activeDiffData.files
      : fallbackDiffFiles
    : fallbackDiffFiles;
  const hasMultiRepoChanges =
    multiRepo &&
    orderedRepos.some(
      (repo) => (repo.diffStats?.fileCount ?? 0) > 0 || (repo.diffStats?.files.length ?? 0) > 0,
    );
  const displayPatch =
    currentSelectedFile && activeDiffData
      ? extractFilePatch(activeDiffData.patch, currentSelectedFile) || activeDiffData.patch
      : activeDiffData?.patch ?? "";
  const callout = calloutMetaForRun(run, stats, stall.stalled, formatDurationMs(stall.elapsedMs));
  const calloutIconColor =
    callout.toneColorKey === "success"
      ? t.success
      : callout.toneColorKey === "warning"
        ? t.warning
        : callout.toneColorKey === "danger"
          ? t.danger
          : callout.toneColorKey === "info"
            ? t.info
            : t.muted;
  const projectLabel = runProjectDisplayLabel(run);
  const branchShort = run.branch ? run.branch.replace(/^factory\//, "") : null;
  const prUrl = safeUrl(run.delivery?.prUrl) ?? safeUrl(run.prUrl);
  const prNumber = run.delivery?.prNumber ?? run.prNumber ?? null;
  const prPlatform = run.delivery?.prPlatform ?? run.prPlatform ?? null;
  const visibleRepoPreviews = conversationPreviews(run).repos;
  const cleanupReceiptItems = run.delivery
    ? [
        run.delivery.remoteBranchDeleted ? "远程分支 ✓" : null,
        ...describeLocalBranchCleanup(run.delivery),
        run.delivery.worktreeCleaned ? "本地 Worktree ✓" : null,
        run.delivery.workspaceArchived ? "临时工作区归档 ✓" : null,
        run.delivery.previewReleased ? "Preview 释放 ✓" : null,
      ].filter((item): item is string => Boolean(item))
    : [];
  const stagingUrl = safeUrl(run.stagingDeployment?.url ?? null);
  const availableStagingEnvs = feed.settings.dockerEnvironments.filter((env) => env.role === "staging");
  const canDeployStaging =
    (run.phase === "review" || run.phase === "done") &&
    (Boolean(run.stagingEnvId) || availableStagingEnvs.length > 0);
  const stagingTargetLabel = run.stagingEnvName ?? availableStagingEnvs[0]?.name ?? null;

  const overview = workbench ? workbenchRunOverview(run) : null;
  const featuredPreview = workbench ? conversationPreviews(run).primaryUrl : null;
  const ActionButton = featuredPreview ? QuietButton : MonoPrimaryButton;
  const result = run.status === "running" ? null
    : run.build?.summary?.trim() || run.delivery?.summary?.trim() || run.review?.summary?.trim();
  const failure = run.status === "failed" || run.status === "interrupted";
  const technicalIssue = failure
    ? additionalWorkbenchTechnicalIssue(run.lastError, overview?.issue)
    : undefined;
  const paused = overview?.status === "已暂停";
  const recovery = controlActions.find((action) => action !== "pause");
  const recoveryLabel = recovery === "retry" ? "重试"
    : busy ? FACTORY_CONTINUE_WAITING
    : factoryCanPreserveChanges(run) ? "保留改动继续" : FACTORY_CONTINUE_LABEL;
  const canRecover = Boolean(recovery) && !readOnly;
  const waitingPermission = isFactoryPermissionWaiting(run);
  const fixRequest = reviewFixRequest(run);
  async function handleReviewFix() {
    if (!isCurrentRunSession() || !fixRequest || disabled || controlRunIdsRef.current.has(run.id)) return;
    setControlPending(true);
    try {
      const updated = await feed.requestChanges({ runId: run.id, expectedRevision: run.revision, feedback: fixRequest });
      if (updated.id !== run.id || updated.requirementRevision <= run.requirementRevision) {
        throw new Error("还没确认是否开始修改，请刷新后查看。");
      }
      if (isCurrentRunSession()) undo.flash("已提交修改要求", run.id);
    } catch (error) {
      if (isCurrentRunSession()) toast.error(error instanceof Error ? error.message : "提交失败");
    } finally {
      setControlPending(false);
    }
  }
  const localSave = workbench && !reuseLegacyPr && deliveryPolicy.allowedModes.length === 1;
  const promoteDelivery = workbench && !readOnly && isReadyAccept && !reuseLegacyPr && !featuredPreview &&
    !hasLinkedPr && !prUrl && !run.recoveryPending && !run.remoteActivity && !snapshotVerificationBlockReason(run);
  const mainAction = waitingPermission ? {
      label: run.activeAgentId ? "查看授权请求" : "刷新状态",
      press: () => run.activeAgentId ? onOpenAgent(run.activeAgentId) : void feed.refresh(),
    }
    : fixRequest && !readOnly ? { label: "帮我修好并检查", press: () => void handleReviewFix(), disabled }
    : featuredPreview ? { label: "看效果", press: () => void handleOpenUrl(featuredPreview) }
    : prUrl ? { label: "查看合并请求", press: () => void handleOpenUrl(prUrl) }
    : promoteDelivery ? { label: deliveryOpen ? "收起选项" : isOpsLocal ? "保存报告" : localSave ? "保存成果" : "选择交付方式",
      press: () => setDeliveryOpen((open) => !open), disabled: busy, expanded: deliveryOpen }
    : recovery && canRecover ? { label: recoveryLabel, press: () => void handleControl(recovery), disabled }
    : null;
  const hasMore = !readOnly && (showRemoteRecoveryBanner || showPrStatusBar || isReadyAccept || isWaitingReply ||
    isTerminal || showTopDiscard || controlActions.includes("pause") || (canRecover && (featuredPreview || prUrl)));

  const environmentDetails = (
    <>
      <DispatchHistory key={run.id} run={run} theme={theme} />
      {resolvedSessions.length > 0 ? (
        <GenSectionBox theme={theme}>
          <View
            style={{
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "space-between",
              paddingHorizontal: 14,
              paddingVertical: 9,
            }}
          >
            <Text style={{ color: t.muted, fontSize: 12, fontWeight: "600" }}>
              任务会话（{resolvedSessions.length}）
            </Text>
            <Text style={{ color: t.muted, fontSize: 11 }}>
              点任意会话查看执行详情与时间线
            </Text>
          </View>
          {resolvedSessions.map((sessionItem) => (
            <ArtifactBenchSessionRow
              key={sessionItem.agentId}
              theme={theme}
              session={sessionItem}
              hostId={hostId}
              showSummary={run.phase !== "prepare"}
              onSelectSession={onSelectSession}
              onOpenAgent={onOpenAgent}
            />
          ))}
        </GenSectionBox>
      ) : null}

      <GenSectionBox theme={theme}>
        <GenKeyValueRow
          theme={theme}
          first
          label="自动化流水线"
          value={pipelineStageLabel(run)}
        />
        {!isOpsLocal ? (
          <GenKeyValueRow
            theme={theme}
            label="文件改动"
            value={
              stats.fileCount > 0 ? (
                <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs }}>
                  <Text style={{ color: t.foreground, fontSize: 13, fontWeight: "500", fontVariant: ["tabular-nums"] }}>
                    {stats.fileCount} 文件
                  </Text>
                  {stats.insertions > 0 ? (
                    <Text style={{ color: t.success, fontSize: 12, fontWeight: "600", fontVariant: ["tabular-nums"] }}>
                      +{stats.insertions}
                    </Text>
                  ) : null}
                  {stats.deletions > 0 ? (
                    <Text style={{ color: t.danger, fontSize: 12, fontWeight: "600", fontVariant: ["tabular-nums"] }}>
                      -{stats.deletions}
                    </Text>
                  ) : null}
                  <DiffRatioBar theme={theme} insertions={stats.insertions} deletions={stats.deletions} width={36} />
                </View>
              ) : run.build ? "0 个 Git 改动" : "暂无改动"
            }
            onPress={
              canLoadDiff && (stats.fileCount > 0 || hasMultiRepoChanges)
                ? () => {
                    const nextOpen = !currentDiffOpen;
                    setDiffOpen(nextOpen);
                    if (nextOpen && !activeDiffData && !currentDiffLoading) void ensureDiffLoaded(activeDiffRepoId);
                  }
                : undefined
            }
          />
        ) : (
          <GenKeyValueRow
            theme={theme}
            label="执行环境"
            value="本地工作目录（不建 Git 分支）"
          />
        )}
        <GenKeyValueRow
          theme={theme}
          label="自动检查"
          value={
            stats.totalChecks > 0
              ? `${stats.checkBadgeLabel} · ${stats.checksPassed}/${stats.totalChecks} 命令`
              : "未检查 · 0 次运行"
          }
          valueColor={
            stats.checkBadgeTone === "success"
              ? t.success
              : stats.checkBadgeTone === "danger"
                ? t.danger
                : t.muted
          }
          trailing={
            !readOnly && !isTerminal ? (
              <Pressable
                accessibilityRole="button"
                disabled={disabled || currentChecking || currentCheckingRepoId !== null}
                onPress={() => void handleRunChecks()}
                style={({ pressed }) => ({
                  paddingHorizontal: 8,
                  paddingVertical: 3,
                  borderRadius: radius.small,
                  borderWidth: stroke.thin,
                  borderColor: t.border,
                  backgroundColor: pressed ? t.surface2 : t.surface1,
                  opacity: disabled || currentChecking || currentCheckingRepoId !== null ? 0.45 : 1,
                })}
              >
                <Text style={{ color: t.foreground, fontSize: 11, fontWeight: "600" }}>
                  {currentChecking ? "跑中…" : "跑检查"}
                </Text>
              </Pressable>
            ) : null
          }
        />
        <GenKeyValueRow
          theme={theme}
          label="Preview 实时预览"
          value={
            previewFailed
              ? `${run.previewEnvName ? `${run.previewEnvName} · ` : ""}启动失败`
              : stats.previewUrl
                ? `${run.previewEnvName ? `${run.previewEnvName} · ` : ""}打开 ↗`
                : run.previewEnvName
                  ? `${run.previewEnvName} · 待同步`
                  : isOpsLocal
                    ? "按命令验证"
                    : "未配置"
          }
          valueColor={previewFailed ? t.danger : stats.previewUrl ? t.foreground : t.muted}
          onPress={stats.previewUrl ? () => void handleOpenUrl(stats.previewUrl) : undefined}
        />
        {deliveryPolicy.stopAt !== null ? (
          <GenKeyValueRow
            theme={theme}
            label="交付边界"
            value={
              isOpsLocal
                ? `${FACTORY_STOP_AT_LABELS[deliveryPolicy.stopAt]} · 非 Git 仅归档报告`
                : FACTORY_STOP_AT_LABELS[deliveryPolicy.stopAt]
            }
          />
        ) : null}
        {prUrl || prNumber || (!isOpsLocal && (deliveryPolicy.allowsPushPr && (deliveryPolicy.stopAt !== null || run.autopilot))) ? (
          <GenKeyValueRow
            theme={theme}
            label="PR 评审与合并"
            value={
              prUrl
                ? `${prPlatform === "gitea" ? "Gitea" : prPlatform === "github" ? "GitHub" : "PR"}${prNumber ? ` #${prNumber}` : ""} · ${run.delivery?.merged ? (mergeNeedsReview ? "合并回执待核对" : run.delivery.prMergedBy === "external" ? "外部已合并" : "已合并") : run.delivery?.prState === "closed" ? "已关闭未合并" : run.delivery?.prState === "draft" ? "草稿" : "打开"} ↗`
                : prNumber
                  ? `PR #${prNumber} · 暂无可用链接`
                  : deliveryPolicy.stopAt === "merge" && feed.settings.autoMergePr && run.autoMergePr !== false
                  ? "复核通过后自动提 PR 并合并"
                  : deliveryPolicy.stopAt === "pr"
                    ? "复核通过后自动提 PR（不自动合并）"
                    : "复核通过后自动提 PR"
            }
            valueColor={run.delivery?.merged && !mergeNeedsReview ? t.success : prUrl ? t.foreground : t.muted}
            onPress={prUrl ? () => void handleOpenUrl(prUrl) : undefined}
          />
        ) : null}
        {workbench && run.delivery?.prCheckedAt ? (
          <GenKeyValueRow
            theme={theme}
            label="合并状态上次同步"
            value={run.delivery.prCheckedAt.replace("T", " ").slice(0, 19)}
          />
        ) : null}
        {stagingTargetLabel || run.stagingDeployment ? (
          <GenKeyValueRow
            theme={theme}
            label="Staging 稳定测试"
            value={
              stagingUrl
                ? `${stagingTargetLabel ? `${stagingTargetLabel} · ` : ""}打开 ↗`
                : run.stagingDeployment?.status === "failed"
                  ? "发布失败"
                  : stagingTargetLabel
                    ? `${stagingTargetLabel} · 未发布`
                    : "未配置"
            }
            valueColor={
              stagingUrl
                ? t.success
                : run.stagingDeployment?.status === "failed"
                  ? t.danger
                  : t.muted
            }
            onPress={stagingUrl ? () => void handleOpenUrl(stagingUrl) : undefined}
            trailing={
              canDeployStaging ? (
                <Pressable
                  accessibilityRole="button"
                  disabled={disabled || currentDeployingStaging}
                  onPress={() => void handleDeployStaging()}
                  style={({ pressed }) => ({
                    paddingHorizontal: 8,
                    paddingVertical: 3,
                    borderRadius: radius.small,
                    borderWidth: stroke.thin,
                    borderColor: t.border,
                    backgroundColor: pressed ? t.surface2 : t.surface1,
                    opacity: disabled || currentDeployingStaging ? 0.45 : 1,
                  })}
                >
                  <Text style={{ color: t.foreground, fontSize: 11, fontWeight: "600" }}>
                    {currentDeployingStaging ? "发布中…" : "发布到 Staging"}
                  </Text>
                </Pressable>
              ) : null
            }
          />
        ) : null}
      </GenSectionBox>

      {multiRepo ? (
        <GenSectionBox theme={theme}>
          <View
            style={{
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "space-between",
              paddingHorizontal: 14,
              paddingVertical: 9,
            }}
          >
            <Text style={{ color: t.muted, fontSize: 12, fontWeight: "600" }}>
              关联项目（{orderedRepos.length}）
            </Text>
            {run.projectGroupName?.trim() ? (
              <Text numberOfLines={1} style={{ color: t.muted, fontSize: 11 }}>
                {run.projectGroupName.trim()}
              </Text>
            ) : null}
          </View>
          {orderedRepos.map((repo) => {
            const deliveredRepo = run.delivery?.repos?.find((item) => item.projectId === repo.projectId);
            const repoBranchShort = repo.branch ? repo.branch.replace(/^factory\//, "") : null;
            const repoPreviewUrl = visibleRepoPreviews.find((item) => item.id === repo.projectId)?.url ?? null;
            const repoPrUrl = safeUrl(repo.prUrl) ?? safeUrl(deliveredRepo?.prUrl);
            const repoPrNumber = repo.prNumber ?? deliveredRepo?.prNumber ?? null;
            const repoMerged = Boolean(repo.merged || deliveredRepo?.merged);
            const repoMergeLabel = repoMerged ? mergeNeedsReview ? " · 合并回执待核对" : " · 已合并" : "";
            const repoStagingUrl = safeUrl(repo.stagingDeployment?.url ?? null);
            const repoChecking = currentCheckingRepoId === repo.projectId;
            const hasDiffStats = Boolean(repo.diffStats && repo.diffStats.fileCount > 0);
            const hasMetaRow = hasDiffStats || Boolean(repoPreviewUrl || repoPrUrl || repoStagingUrl);

            return (
              <View
                key={repo.projectId}
                style={{
                  paddingHorizontal: 14,
                  paddingVertical: 10,
                  borderTopWidth: stroke.thin,
                  borderTopColor: t.border,
                  gap: 6,
                }}
              >
                <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: space.sm }}>
                  <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 6, flex: 1, minWidth: 0 }}>
                    <View
                      style={{
                        paddingHorizontal: 6,
                        paddingVertical: 2,
                        borderRadius: radius.small,
                        backgroundColor: t.surface2,
                        borderWidth: stroke.thin,
                        borderColor: t.border,
                      }}
                    >
                      <Text style={{ color: t.muted, fontSize: 10, fontWeight: "600" }}>
                        {FACTORY_REPO_ROLE_LABELS[repo.role]}
                      </Text>
                    </View>
                    <Text numberOfLines={1} style={{ color: t.foreground, fontSize: 13, fontWeight: "600" }}>
                      {repo.projectName}
                    </Text>
                    <Text style={{ color: t.muted, fontSize: 11, fontFamily: MONO_FONT }}>
                      [{repo.alias}]
                    </Text>
                    {repoBranchShort ? (
                      <Text numberOfLines={1} style={{ color: t.muted, fontSize: 11, fontFamily: MONO_FONT }}>
                        {repoBranchShort}
                      </Text>
                    ) : null}
                  </View>
                  {!isTerminal ? (
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel={`对 ${repo.projectName} 跑检查`}
                      disabled={disabled || currentChecking || currentCheckingRepoId !== null}
                      onPress={() => void handleRunChecks(repo.projectId)}
                      style={({ pressed }) => ({
                        paddingHorizontal: 8,
                        paddingVertical: 3,
                        borderRadius: radius.small,
                        borderWidth: stroke.thin,
                        borderColor: t.border,
                        backgroundColor: pressed ? t.surface2 : t.surface1,
                        opacity: disabled || currentChecking || currentCheckingRepoId !== null ? 0.45 : 1,
                        flexShrink: 0,
                      })}
                    >
                      <Text style={{ color: t.foreground, fontSize: 11, fontWeight: "600" }}>
                        {repoChecking ? "跑中…" : "跑检查"}
                      </Text>
                    </Pressable>
                  ) : null}
                </View>

                {hasMetaRow ? (
                  <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 10 }}>
                    {hasDiffStats && repo.diffStats ? (
                      <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
                        <Text style={{ color: t.muted, fontSize: 11, fontVariant: ["tabular-nums"] }}>
                          {repo.diffStats.fileCount}f
                        </Text>
                        {repo.diffStats.insertions > 0 ? (
                          <Text style={{ color: t.success, fontSize: 11, fontWeight: "600", fontVariant: ["tabular-nums"] }}>
                            +{repo.diffStats.insertions}
                          </Text>
                        ) : null}
                        {repo.diffStats.deletions > 0 ? (
                          <Text style={{ color: t.danger, fontSize: 11, fontWeight: "600", fontVariant: ["tabular-nums"] }}>
                            -{repo.diffStats.deletions}
                          </Text>
                        ) : null}
                      </View>
                    ) : null}
                    {repoPreviewUrl ? (
                      <Pressable
                        accessibilityRole="button"
                        accessibilityLabel={`打开 ${repo.projectName} Preview`}
                        onPress={() => void handleOpenUrl(repoPreviewUrl)}
                      >
                        <Text style={{ color: t.foreground, fontSize: 11, fontWeight: "600" }}>
                          Preview ↗
                        </Text>
                      </Pressable>
                    ) : null}
                    {repoPrUrl ? (
                      <Pressable
                        accessibilityRole="button"
                        accessibilityLabel={`打开 ${repo.projectName} PR`}
                        onPress={() => void handleOpenUrl(repoPrUrl)}
                      >
                        <Text
                          style={{
                            color: repoMerged && !mergeNeedsReview ? t.success : t.foreground,
                            fontSize: 11,
                            fontWeight: "600",
                            fontVariant: ["tabular-nums"],
                          }}
                        >
                          {repoPrNumber
                            ? `PR #${repoPrNumber}${repoMergeLabel} ↗`
                            : `PR${repoMergeLabel} ↗`}
                        </Text>
                      </Pressable>
                    ) : null}
                    {repoStagingUrl ? (
                      <Pressable
                        accessibilityRole="button"
                        accessibilityLabel={`打开 ${repo.projectName} Staging`}
                        onPress={() => void handleOpenUrl(repoStagingUrl)}
                      >
                        <Text style={{ color: t.success, fontSize: 11, fontWeight: "600" }}>
                          Staging ↗
                        </Text>
                      </Pressable>
                    ) : null}
                  </View>
                ) : null}
              </View>
            );
          })}
        </GenSectionBox>
      ) : null}
    </>
  );

  const planActions = (
    <>
      {isWaitingReply && planBrief ? (
        <View style={{ gap: space.sm }}>
          <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: space.sm }}>
            <Text style={{ color: t.foreground, fontSize: 13, fontWeight: "700" }}>
              {planBrief.compactQuestions.length > 0
                ? `需要回复 ${planBrief.compactQuestions.length} 个问题`
                : "准备就绪"}
            </Text>
            {planBrief.hasSuggestions ? (
              <QuietButton
                theme={theme}
                label="选推荐项"
                disabled={disabled}
                onPress={() => {
                  setAnswers((prev) => ({ ...prev, ...planBrief.suggestedAnswers }));
                  setCustomInputs({});
                }}
              />
            ) : null}
          </View>

          {planBrief.compactQuestions.length > 0 ? (
            <GenSectionBox theme={theme}>
              {planBrief.compactQuestions.map((question, qIdx) => {
                const currentAnswer = currentAnswers[question.id] ?? "";
                const hasOptions = question.options.length > 0;
                const customOpen = Boolean(currentCustomInputs[question.id]);
                const showInput = !hasOptions || customOpen;
                return (
                  <View
                    key={question.id}
                    style={{
                      paddingHorizontal: 14,
                      paddingVertical: 12,
                      borderTopWidth: qIdx > 0 ? stroke.thin : 0,
                      borderTopColor: t.border,
                      flexDirection: "row",
                      alignItems: "flex-start",
                      gap: 12,
                    }}
                  >
                    <View style={{ paddingTop: 2 }}>
                      <Icon
                        name={currentAnswer.trim() ? "CheckCircle2" : "CircleHelp"}
                        size={16}
                        color={currentAnswer.trim() ? t.success : t.muted}
                      />
                    </View>
                    <View style={{ flex: 1, minWidth: 0, gap: space.sm }}>
                      <Text style={{ color: t.foreground, fontSize: 13, fontWeight: "600", lineHeight: 19 }}>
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
                                  paddingHorizontal: 11,
                                  paddingVertical: 6,
                                  borderRadius: radius.small,
                                  borderWidth: stroke.thin,
                                  borderColor: selected ? t.foreground : t.border,
                                  backgroundColor: selected ? t.foreground : t.surface1,
                                  opacity: disabled ? 0.45 : pressed ? 0.8 : 1,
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
                              paddingHorizontal: 11,
                              paddingVertical: 6,
                              borderRadius: radius.small,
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
                  </View>
                );
              })}
            </GenSectionBox>
          ) : null}

          <View style={{ ...row, justifyContent: "space-between", paddingTop: 2 }}>
            <MonoPrimaryButton
              theme={theme}
              icon={workbench ? undefined : "Play"}
              label={unansweredCount > 0 ? `请先选完 ${unansweredCount} 题` : "开始执行"}
              disabled={disabled || unansweredCount > 0}
              onPress={() => void handleApproveStart()}
            />
            {!workbench ? (
              <Button theme={theme} size="sm" variant="ghost" label="丢弃"
                disabled={disabled} onPress={() => armDiscard()} />
            ) : null}
          </View>
        </View>
      ) : null}
    </>
  );

  const blockerDetails = (
    <>
      {acceptance.blockers.length > 0 ? (
        <GenSectionBox theme={theme}>
          <View style={{ paddingHorizontal: 14, paddingVertical: 9, backgroundColor: alphaHex(t.danger, t.dark ? 0.12 : 0.07) }}>
            <Text style={{ color: t.danger, fontSize: 12, fontWeight: "700" }}>
              阻塞项（{acceptance.blockers.length}）
            </Text>
          </View>
          {acceptance.blockers.map((blocker, idx) => (
            <View
              key={`${idx}:${blocker}`}
              style={{
                flexDirection: "row",
                alignItems: "flex-start",
                gap: 10,
                paddingHorizontal: 14,
                paddingVertical: 10,
                borderTopWidth: stroke.thin,
                borderTopColor: t.border,
              }}
            >
              <Icon name="AlertTriangle" size={14} color={t.danger} />
              <Text style={{ color: t.foreground, fontSize: 13, lineHeight: 19, flex: 1 }}>
                {blocker}
              </Text>
            </View>
          ))}
        </GenSectionBox>
      ) : null}
    </>
  );

  const verificationDetails = (
    <>
      {run.phase !== "prepare" && ((!workbench && run.build?.summary) || acceptance.advisories.length > 0 || acceptance.unverified.length > 0) ? (
        <GenSectionBox theme={theme}>
          <View style={{ paddingHorizontal: 14, paddingVertical: 9 }}>
            <Text style={{ color: t.muted, fontSize: 12, fontWeight: "600" }}>
              改动摘要与验收提示
            </Text>
          </View>
          {!workbench && run.build?.summary ? (
            <View style={{ paddingHorizontal: 14, paddingVertical: 10, borderTopWidth: stroke.thin, borderTopColor: t.border, gap: 3 }}>
              <Text style={{ color: t.muted, fontSize: 11, fontWeight: "600" }}>编码结果</Text>
              <Text selectable style={{ color: t.foreground, fontSize: 13, lineHeight: 19 }}>
                {run.build.summary}
              </Text>
            </View>
          ) : null}
          {acceptance.unverified.length > 0 ? (
            <View style={{ paddingHorizontal: 14, paddingVertical: 10, borderTopWidth: stroke.thin, borderTopColor: t.border, gap: 4 }}>
              <Text style={{ color: t.warning, fontSize: 11, fontWeight: "600" }}>
                未验证项（{acceptance.unverified.length}）
              </Text>
              {acceptance.unverified.map((item, idx) => (
                <Text key={`${idx}:${item}`} selectable style={{ color: t.foreground, fontSize: 12, lineHeight: 18 }}>
                  · {item}
                </Text>
              ))}
            </View>
          ) : null}
          {acceptance.advisories.length > 0 ? (
            <View style={{ paddingHorizontal: 14, paddingVertical: 10, borderTopWidth: stroke.thin, borderTopColor: t.border, gap: 4 }}>
              <Text style={{ color: t.muted, fontSize: 11, fontWeight: "600" }}>
                注意事项（{acceptance.advisories.length}）
              </Text>
              {acceptance.advisories.map((item, idx) => (
                <Text key={`${idx}:${item}`} selectable style={{ color: t.muted, fontSize: 12, lineHeight: 18 }}>
                  · {item}
                </Text>
              ))}
            </View>
          ) : null}
        </GenSectionBox>
      ) : null}

      {!isOpsLocal && canLoadDiff && (displayFiles.length > 0 || currentDiffOpen || hasMultiRepoChanges) ? (
        <GenSectionBox theme={theme}>
          <Pressable
            accessibilityRole="button"
            onPress={() => {
              const nextOpen = !currentDiffOpen;
              setDiffOpen(nextOpen);
              if (nextOpen && !activeDiffData && !currentDiffLoading) void ensureDiffLoaded(activeDiffRepoId);
            }}
            style={({ pressed }) => ({
              flexDirection: "row",
              alignItems: "center",
              justifyContent: "space-between",
              paddingHorizontal: 14,
              paddingVertical: 10,
              backgroundColor: pressed ? t.surface1 : "transparent",
            })}
          >
            <Text style={{ color: t.muted, fontSize: 12, fontWeight: "600" }}>
              变更文件（{displayFiles.length}）
            </Text>
            <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
              <Text style={{ color: t.muted, fontSize: 11 }}>{currentDiffOpen ? "收起 Diff" : "查看 Diff"}</Text>
              <Icon name={currentDiffOpen ? "ChevronUp" : "ChevronDown"} size={13} color={t.muted} />
            </View>
          </Pressable>

          {multiRepo ? (
            <View
              style={{
                flexDirection: "row",
                alignItems: "center",
                flexWrap: "wrap",
                gap: 6,
                paddingHorizontal: 14,
                paddingVertical: 8,
                borderTopWidth: stroke.thin,
                borderTopColor: t.border,
                backgroundColor: t.surface0,
              }}
            >
              {orderedRepos.map((repo) => {
                const selected = repo.projectId === activeDiffRepoId;
                const fileCount = repo.diffStats?.fileCount ?? 0;
                return (
                  <Pressable
                    key={repo.projectId}
                    accessibilityRole="button"
                    accessibilityState={{ selected }}
                    accessibilityLabel={`切换 Diff 仓库 ${repo.projectName}`}
                    onPress={() => handleSelectDiffRepo(repo.projectId)}
                    style={({ pressed }) => ({
                      flexDirection: "row",
                      alignItems: "center",
                      gap: 4,
                      paddingHorizontal: 9,
                      paddingVertical: 4,
                      borderRadius: radius.small,
                      borderWidth: stroke.thin,
                      borderColor: selected ? t.foreground : t.border,
                      backgroundColor: selected ? t.foreground : pressed ? t.surface2 : t.surface1,
                    })}
                  >
                    <Text
                      style={{
                        color: selected ? t.surface0 : t.foreground,
                        fontSize: 11,
                        fontWeight: selected ? "600" : "500",
                      }}
                    >
                      {repo.projectName}
                    </Text>
                    {fileCount > 0 ? (
                      <Text
                        style={{
                          color: selected ? t.surface0 : t.muted,
                          fontSize: 10,
                          fontVariant: ["tabular-nums"],
                        }}
                      >
                        {fileCount}f
                      </Text>
                    ) : null}
                  </Pressable>
                );
              })}
            </View>
          ) : null}

          {displayFiles.slice(0, 12).map((file) => {
            const active = currentSelectedFile === file.path && currentDiffOpen;
            return (
              <Pressable
                key={file.path}
                accessibilityRole="button"
                onPress={() => handleSelectFile(file)}
                style={({ pressed }) => ({
                  flexDirection: "row",
                  alignItems: "center",
                  justifyContent: "space-between",
                  paddingHorizontal: 14,
                  paddingVertical: 9,
                  borderTopWidth: stroke.thin,
                  borderTopColor: t.border,
                  backgroundColor: active || pressed ? t.surface1 : "transparent",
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

          {currentDiffOpen ? (
            <View
              style={{
                borderTopWidth: stroke.thin,
                borderTopColor: t.border,
                padding: 14,
                backgroundColor: t.surface0,
                gap: space.sm,
              }}
            >
              {currentDiffLoading ? (
                <Text style={{ color: t.muted, fontSize: font.small }}>加载 Diff 中…</Text>
              ) : currentDiffError ? (
                <View style={{ ...row, justifyContent: "space-between" }}>
                  <Text style={{ color: t.warning, fontSize: font.small, flex: 1 }}>
                    暂无法加载 Diff：{currentDiffError}
                  </Text>
                  <QuietButton theme={theme} label="重试" onPress={() => void ensureDiffLoaded(activeDiffRepoId)} />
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
        </GenSectionBox>
      ) : null}

      {run.checkRuns.length > 0 ? (
        <GenSectionBox theme={theme}>
          {run.checkRuns.slice(multiRepo ? -10 : -5).reverse().map((check, index) => {
            const issue = getCheckIssue(check);
            const passed = issue === null;
            const logUrl = safeUrl(check.logUrl);
            const repoPrefix = check.repoName?.trim() ? `[${check.repoName.trim()}] ` : "";
            return (
              <View
                key={check.id}
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  justifyContent: "space-between",
                  paddingHorizontal: 14,
                  paddingVertical: 9,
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
                    {`${repoPrefix}${check.command}`}
                  </Text>
                </View>
                <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, flexShrink: 0 }}>
                  <Text style={{ color: t.muted, fontSize: 11, fontVariant: ["tabular-nums"] }}>
                    {missingTestEvidence(check) ? `${issue} ` : ""}
                    {passed && typeof check.passed === "number" ? `${check.passed}✓ ` : ""}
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
        </GenSectionBox>
      ) : null}
    </>
  );

  const acceptActions = (
    <>
      {isReadyAccept && !readOnly ? (
        <View
          style={{
            borderTopWidth: stroke.thin,
            borderTopColor: t.border,
            paddingTop: space.md,
            gap: space.sm,
          }}
        >
          {canSupplementEvidence(run) && (
            <ActionButton theme={theme} icon="RotateCcw" label="仅补证复核 · 停在预览"
              disabled={disabled} onPress={() => void handleControl("retry", true)} />
          )}
          {!isOpsLocal && !reuseLegacyPr && !localSave ? (
            <View style={row}>
              {deliveryPolicy.allowedModes.map((mode) => {
                const selected = effectiveDeliveryMode === mode;
                return (
                  <Pressable
                    key={mode}
                    accessibilityRole="button"
                    accessibilityState={{ selected }}
                    onPress={() => {
                      if (!isCurrentRunSession() || !deliveryPolicy.allowedModes.includes(mode)) return;
                      setDeliveryMode(mode);
                    }}
                    style={({ pressed }) => ({
                      paddingHorizontal: 11,
                      paddingVertical: 6,
                      borderRadius: radius.small,
                      borderWidth: stroke.thin,
                      borderColor: selected ? t.foreground : t.border,
                      backgroundColor: selected ? t.foreground : t.surface0,
                      opacity: pressed ? 0.8 : 1,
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

          <Text style={{ color: t.muted, fontSize: 12, lineHeight: 17 }}>
            {localSave ? saveResultHint(run, feed.settings.cleanupWorktreeOnFinish)
              : reuseLegacyPr ? "核对原始回执后复用 PR，保留隔离工作树。" : deliveryBoundaryHint}
          </Text>

          {isBlockedMerge ? (
            <Pressable
              accessibilityRole="checkbox"
              accessibilityState={{ checked: currentAllowBlockedAccept }}
              onPress={() => {
                if (!isCurrentRunSession()) return;
                setAllowBlockedAccept((v) => !v);
              }}
              style={{ flexDirection: "row", alignItems: "center", gap: space.xs }}
            >
              <Icon
                name={currentAllowBlockedAccept ? "CheckSquare" : "Square"}
                size={15}
                color={currentAllowBlockedAccept ? t.danger : t.muted}
              />
              <Text style={{ color: t.danger, fontSize: font.small }}>
                忽略阻塞强制交付
              </Text>
            </Pressable>
          ) : null}

          <View style={{ ...row, justifyContent: "space-between" }}>
            <View style={row}>
              <ActionButton
                theme={theme}
                icon="Check"
                label={localSave ? isOpsLocal ? "保存报告并结束" : "保存到本地并结束"
                  : promoteDelivery ? "确认交付"
                  : reuseLegacyPr ? "复用原 PR" : isOpsLocal ? "标记完成" : "采纳交付"}
                disabled={acceptDisabled}
                onPress={() => void handleAccept()}
              />
              {conversationAgentId ? (
                <QuietButton
                  theme={theme}
                  icon="MessageSquare"
                  label="继续对话调整"
                  onPress={() => onOpenAgent(conversationAgentId)}
                />
              ) : null}
            </View>
            {!promoteDelivery ? <Button
              theme={theme}
              variant="ghost"
              size="sm"
              label="丢弃"
              disabled={disabled}
              onPress={() => armDiscard()}
            /> : null}
          </View>
        </View>
      ) : null}
    </>
  );

  const receiptActions = (
    <>
      {isTerminal ? (
        <View
          style={{
            borderTopWidth: stroke.thin,
            borderTopColor: t.border,
            paddingTop: space.md,
            gap: space.xs,
          }}
        >
          <View style={{ ...row, justifyContent: "space-between" }}>
            {!workbench ? <Text style={{ color: t.muted, fontSize: font.small, flexShrink: 1 }}>
              {run.archivedAt
                ? `已归档 · ${run.phase === "done" ? "任务已完成" : "任务已丢弃"}`
                : prUrl
                  ? `${run.delivery?.merged ? (run.delivery.prMergedBy === "external" ? "PR 已外部合并：" : "PR 已合并：") : "PR："}${prNumber ? `#${prNumber} ` : ""}${prUrl}`
                  : run.phase === "done"
                    ? "任务已完成"
                    : "任务已丢弃"}
            </Text> : null}
            <View style={row}>
              {!workbench && prUrl ? (
                <QuietButton
                  theme={theme}
                  icon="ExternalLink"
                  label="打开 PR"
                  onPress={() => void handleOpenUrl(prUrl)}
                />
              ) : null}
              <QuietButton
                theme={theme}
                icon={run.archivedAt ? "RotateCcw" : "Archive"}
                label={run.archivedAt ? "恢复归档" : "归档"}
                disabled={disabled}
                onPress={() => void handleToggleArchive()}
              />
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
          {cleanupReceiptItems.length > 0 ? (
            <Text style={{ color: t.success, fontSize: 12, fontWeight: "500" }}>
              收尾清理：{cleanupReceiptItems.join(" · ")}
            </Text>
          ) : null}
        </View>
      ) : null}
    </>
  );

  const reviewNote = run.review?.summary?.trim();
  const visibleReviewNote = reviewNote && (!workbench || reviewNote !== result) ? reviewNote : null;
  const noteConstraints = run.confirmedConstraints.filter((item) => item.trim());
  const noteEvents = run.events.filter((event) => event.detail.trim()).slice(-8).reverse();
  const notesDetails = (
    <>
      {visibleReviewNote || noteConstraints.length || noteEvents.length ? (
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
            accessibilityState={{ expanded: currentNotesOpen }}
            onPress={() => setNotesOpen((v) => !v)}
            style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", minHeight: 44 }}
          >
            <Text style={{ color: t.muted, fontSize: 12, fontWeight: "500" }}>
              AI 说明与记录
            </Text>
            <Icon name={currentNotesOpen ? "ChevronUp" : "ChevronDown"} size={13} color={t.muted} />
          </Pressable>

          {currentNotesOpen ? (
            <GenSectionBox theme={theme}>
              {visibleReviewNote ? (
                <View style={{ paddingHorizontal: 14, paddingVertical: 10 }}>
                  <Text selectable style={{ color: t.muted, fontSize: 12, lineHeight: 18 }}>
                    复核：{visibleReviewNote}
                  </Text>
                </View>
              ) : null}
              {noteConstraints.length > 0 ? (
                <View style={{ paddingHorizontal: 14, paddingVertical: 10, borderTopWidth: stroke.thin, borderTopColor: t.border }}>
                  <Text selectable style={{ color: t.muted, fontSize: 12, lineHeight: 18 }}>
                    约束：{noteConstraints.join(" · ")}
                  </Text>
                </View>
              ) : null}
              {noteEvents.length > 0 ? <View style={{ paddingHorizontal: 14, paddingVertical: 10, borderTopWidth: stroke.thin, borderTopColor: t.border, gap: 4 }}>
                {noteEvents.map((ev) => (
                  <Text key={ev.id} numberOfLines={2} style={{ color: t.muted, fontSize: 11, fontFamily: MONO_FONT }}>
                    {formatCompactTime(ev.at)} [{ev.slot}] {readableWorkbenchIssue(ev.detail) ?? "已记录状态变更。"}
                  </Text>
                ))}
              </View> : null}
            </GenSectionBox>
          ) : null}
        </View>
      ) : null}
    </>
  );

  const workbenchHeader = overview ? (
    <View style={{ gap: space.md }}>
      <Text accessibilityRole="header" textBreakStrategy="balanced"
        style={{
          color: t.foreground, fontSize: font.heading, lineHeight: 28, fontWeight: "700",
          ...(Platform.OS === "web" ? { textWrap: "balance" } : {}),
        }}>
        {runTitle(run)}
      </Text>
      <View style={{ gap: space.xs }}>
        {overview.issue ? (
          <Text style={{ color: t.statusTones[overview.tone ?? "danger"], fontSize: font.body, lineHeight: 21 }}>{overview.issue}</Text>
        ) : null}
        {failure ? (
          <Text style={{ color: paused ? t.muted : t.danger, fontSize: font.body, lineHeight: 21 }}>{[overview.status, overview.impact].filter(Boolean).join(" · ")}</Text>
        ) : null}
        {overview.next ? <Text style={{ color: t.muted, fontSize: font.body, lineHeight: 21 }}>{overview.next}</Text> : null}
        {!failure && (!result || overview.impact || overview.tone) ? (
          <Text style={{ color: t.muted, fontSize: font.body, lineHeight: 21 }}>
            {overview.tone ? <Text style={{ color: t.statusTones[overview.tone] }}>{overview.status}</Text> : overview.status}
            {overview.impact ? ` · ${overview.impact}` : null}
          </Text>
        ) : null}
        {busy ? <Text accessibilityLiveRegion="polite" style={{ color: t.muted, fontSize: font.body }}>处理中…</Text>
          : stall.stalled && !waitingPermission ? <Text style={{ color: t.muted, fontSize: font.small }}>{stall.hint}</Text> : null}
        {result && !failure ? (
          <Text selectable style={{ color: t.foreground, fontSize: font.body, lineHeight: 22 }}>{result}</Text>
        ) : null}
      </View>
      {mainAction || conversationAgentId || onOpenWorkspace || hasMore ? (
        <View style={row}>
          {!waitingPermission && run.slotExecution && (run.status === "interrupted" || run.status === "running") &&
            (run.lastError?.includes("待处理请求") || run.events.at(-1)?.kind === "permission_waiting") &&
            <QuietButton theme={theme} label="查看原岗位请求" onPress={() => onOpenAgent(run.slotExecution!.agentId)} />}
          {mainAction ? <MonoPrimaryButton theme={theme} label={mainAction.label} disabled={mainAction.disabled} expanded={mainAction.expanded} onPress={mainAction.press} /> : null}
          {waitingPermission && controlActions.includes("pause") && !readOnly ? (
            <QuietButton theme={theme} label="先暂停" disabled={disabled} onPress={() => void handleControl("pause")} />
          ) : fixRequest && featuredPreview ? (
            <QuietButton theme={theme} label="看效果" onPress={() => void handleOpenUrl(featuredPreview)} />
          ) : !waitingPermission && (conversationAgentId || onOpenWorkspace) ? (
            <QuietButton theme={theme} label={conversationAgentId ? (featuredPreview ? "还要改一点" : "对话") : "打开工作区"}
              onPress={() => conversationAgentId ? onOpenAgent(conversationAgentId) : onOpenWorkspace?.()} />
          ) : null}
          {hasMore ? (
            <Pressable accessibilityRole="button" accessibilityState={{ expanded: moreOpen }}
              onPress={() => setMoreOpen((open) => !open)}
              style={{ minHeight: 44, justifyContent: "center", paddingHorizontal: space.sm }}>
              <Text style={{ color: t.muted, fontSize: font.body }}>
                {moreOpen ? "收起更多" : featuredPreview && localSave && isReadyAccept && !fixRequest ? "保存成果与更多操作" : "更多"}
              </Text>
            </Pressable>
          ) : null}
        </View>
      ) : null}
    </View>
  ) : null;

  return (
    <View
      ref={rootRef}
      style={{
        backgroundColor: workbench ? t.surface0 : t.surface1,
        borderWidth: workbench ? 0 : stroke.thin,
        borderColor: t.border,
        borderRadius: radius.large,
        padding: workbench ? 0 : 20,
        gap: workbench ? space.lg : 16,
      }}
    >
      {workbench ? workbenchHeader : (
        <View style={{ flexDirection: "row", alignItems: "flex-start", justifyContent: "space-between", gap: space.md }}>
          <View style={{ flex: 1, minWidth: 0, gap: 4 }}>
            {showTitle ? (
              <Text
                numberOfLines={2}
                style={{
                  color: t.foreground,
                  fontSize: font.title,
                  lineHeight: 22,
                  fontWeight: "700",
                }}
              >
                {runTitle(run)}
              </Text>
            ) : (
              <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs }}>
                <StatusDot theme={theme} tone={stats.teamPulse.dotTone} size={7} />
                <Text numberOfLines={1} style={{ color: t.foreground, fontSize: font.body, fontWeight: "700" }}>
                  {stats.teamPulse.roleLabel}
                </Text>
                {stats.teamPulse.elapsedLabel ? (
                  <Text style={{ color: t.muted, fontSize: font.small, fontVariant: ["tabular-nums"] }}>
                    · {stats.teamPulse.elapsedLabel}
                  </Text>
                ) : null}
              </View>
            )}
            <Text numberOfLines={1} style={{ color: t.muted, fontSize: font.small, fontVariant: ["tabular-nums"] }}>
              {[projectLabel, HUMAN_EXECUTION_KIND_LABELS[run.executionKind], branchShort].filter(Boolean).join(" · ")}
            </Text>
          </View>

          <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs, flexShrink: 0 }}>
            {waitingPermission && run.activeAgentId ? (
              <MonoPrimaryButton theme={theme} label="查看授权请求" onPress={() => onOpenAgent(run.activeAgentId!)} />
            ) : conversationAgentId || onOpenWorkspace ? (
              <QuietButton
                theme={theme}
                icon="MessageSquare"
                label="对话"
                onPress={() => conversationAgentId ? onOpenAgent(conversationAgentId) : onOpenWorkspace?.()}
              />
            ) : null}
            {controlActions.includes("pause") ? (
              <QuietButton
                theme={theme}
                icon="Pause"
                label="暂停"
                disabled={disabled}
                onPress={() => void handleControl("pause")}
              />
            ) : controlActions.includes("resume") ? (
              <MonoPrimaryButton
                theme={theme}
                icon="Play"
                label={busy ? FACTORY_CONTINUE_WAITING
                    : factoryCanPreserveChanges(run) ? "保留改动继续" : FACTORY_CONTINUE_LABEL}
                disabled={disabled}
                onPress={() => void handleControl("resume")}
              />
            ) : controlActions.includes("retry") ? (
              <ActionButton
                theme={theme}
                icon="RotateCcw"
                label="重试"
                disabled={disabled}
                onPress={() => void handleControl("retry")}
              />
            ) : null}
            {showTopDiscard ? (
              <QuietButton
                theme={theme}
                icon="Trash2"
                label="丢弃"
                disabled={disabled}
                onPress={() => armDiscard({ cleanupWorktree: false })}
              />
            ) : null}
          </View>
        </View>
      )}

      {promoteDelivery && deliveryOpen ? acceptActions : null}
      <FactoryPlanDisclosure key={run.id} theme={theme} run={run} />

      {!workbench ? (
        <>
          <RunProgressTrack
            theme={theme}
            run={run}
            onSelectSession={onSelectSession}
          />

          <View
            style={{
              backgroundColor:
                callout.toneColorKey === "danger"
                  ? alphaHex(t.danger, t.dark ? 0.1 : 0.06)
                  : t.surface0,
              borderWidth: stroke.thin,
              borderColor:
                callout.toneColorKey === "danger"
                  ? alphaHex(t.danger, 0.4)
                  : t.border,
              borderRadius: 10,
              paddingHorizontal: 14,
              paddingVertical: 12,
              gap: 6,
            }}
          >
            <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: space.sm }}>
              <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs, flex: 1, minWidth: 0 }}>
                <Icon name={callout.icon} size={15} color={calloutIconColor} />
                <Text numberOfLines={1} style={{ color: t.foreground, fontSize: 13, fontWeight: "700", flex: 1 }}>
                  {callout.title}
                </Text>
              </View>

            </View>
            <Text numberOfLines={3} style={{ color: t.muted, fontSize: 13, lineHeight: 19, paddingLeft: 22 }}>
              {callout.detail}
            </Text>
            {readOnly && run.status === "interrupted" ? (
              <Text style={{ color: t.muted, fontSize: font.small }}>当前为只读模式，连接恢复后可继续。</Text>
            ) : null}
          </View>
        </>
      ) : null}

      {!workbench || (hasMore && moreOpen) ? (
        <>
          {workbench ? (
            <View style={row}>
              {!waitingPermission && controlActions.includes("pause") ? (
                <QuietButton theme={theme} label="暂停" disabled={disabled} onPress={() => void handleControl("pause")} />
              ) : null}
              {recovery && (featuredPreview || prUrl) ? (
                <QuietButton theme={theme} label={recoveryLabel} disabled={disabled} onPress={() => void handleControl(recovery)} />
              ) : null}
              {showTopDiscard || isWaitingReply || promoteDelivery ? (
                <QuietButton theme={theme} label="丢弃" disabled={disabled}
                  onPress={() => armDiscard(showTopDiscard ? { cleanupWorktree: false } : undefined)} />
              ) : null}
            </View>
          ) : null}
          {showRemoteRecoveryBanner ? (
            <View
              style={{
                backgroundColor: alphaHex(t.warning, t.dark ? 0.12 : 0.08),
                borderWidth: stroke.thin,
                borderColor: alphaHex(t.warning, 0.45),
                borderRadius: 10,
                paddingHorizontal: 14,
                paddingVertical: 12,
                gap: space.sm,
              }}
            >
              <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs }}>
                <Icon name="AlertTriangle" size={15} color={t.warning} />
                <Text style={{ color: t.foreground, fontSize: 13, fontWeight: "700" }}>
                  远端 PR 漂移 / 对账暂停
                </Text>
              </View>
              <Text style={{ color: t.muted, fontSize: 12, lineHeight: 18 }}>
                {allPrsKnown
                  ? "同步前请先在对应 worktree 拉取远端提交；同步后将失效旧验证证据，需重新检查与复核。"
                  : "尚未确认全部 PR 编号，请先恢复任务以重新核对远端状态。"}
              </Text>
              <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space.xs }}>
                {hasLinkedPr ? (
                  <QuietButton
                    theme={theme}
                    icon="RefreshCw"
                    label={workbench ? "刷新合并状态" : "刷新 PR 状态"}
                    disabled={disabled}
                    onPress={() => void handleSyncPrStatus()}
                  />
                ) : null}
                {allPrsKnown ? (
                  <>
                    <QuietButton
                      theme={theme}
                      icon="RefreshCw"
                      label="同步远端 HEAD"
                      disabled={disabled}
                      onPress={() => void handleSyncRemoteHead()}
                    />
                    <QuietButton
                      theme={theme}
                      icon="Check"
                      label="确认外部已合并"
                      disabled={disabled}
                      onPress={() => void handleCloseExternalPr("merged")}
                    />
                    <QuietButton
                      theme={theme}
                      icon="X"
                      label="确认外部已关闭"
                      disabled={disabled}
                      onPress={() => void handleCloseExternalPr("closed")}
                    />
                  </>
                ) : null}
              </View>
            </View>
          ) : null}

          {showPrStatusBar ? (
            <View
              style={{
                backgroundColor: alphaHex(
                  prMerged
                    ? t.success
                    : prClosed
                      ? t.warning
                      : t.info,
                  t.dark ? 0.12 : 0.08,
                ),
                borderWidth: stroke.thin,
                borderColor: alphaHex(
                  prMerged
                    ? t.success
                    : prClosed
                      ? t.warning
                      : t.info,
                  0.4,
                ),
                borderRadius: 10,
                paddingHorizontal: 14,
                paddingVertical: 10,
                gap: space.xs,
              }}
            >
              <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", justifyContent: "space-between", gap: space.xs }}>
                <Text style={{ color: t.foreground, fontSize: 12, fontWeight: "600", flexShrink: 1 }}>
                  {prStatusSummary}
                </Text>
                {!workbench && run.delivery?.prCheckedAt ? (
                  <Text style={{ color: t.muted, fontSize: 11 }}>
                    上次同步：{run.delivery.prCheckedAt.replace("T", " ").slice(0, 19)}
                  </Text>
                ) : null}
              </View>
              <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space.xs }}>
                {workbench && prUrl ? (
                  <QuietButton theme={theme} icon="ExternalLink" label="查看合并请求" onPress={() => void handleOpenUrl(prUrl)} />
                ) : null}
                {!workbench || !readOnly ? <>
                <QuietButton
                  theme={theme}
                  icon="RefreshCw"
                  label={workbench ? "刷新合并状态" : "刷新 PR 状态"}
                  disabled={disabled}
                  onPress={() => void handleSyncPrStatus()}
                />
                {allPrsKnown ? (
                  prMerged ? (
                    <Button
                      theme={theme}
                      variant="primary"
                      size="sm"
                      icon="Check"
                      label="确认外部已合并"
                      disabled={disabled}
                      onPress={() => void handleCloseExternalPr("merged")}
                    />
                  ) : (
                    <QuietButton
                      theme={theme}
                      icon="Check"
                      label="确认外部已合并"
                      disabled={disabled}
                      onPress={() => void handleCloseExternalPr("merged")}
                    />
                  )
                ) : null}
                {allPrsKnown && prClosed ? (
                  <QuietButton
                    theme={theme}
                    icon="X"
                    label="确认外部已关闭"
                    disabled={disabled}
                    onPress={() => void handleCloseExternalPr("closed")}
                  />
                ) : null}
                </> : null}
              </View>
            </View>
          ) : null}

          {!promoteDelivery ? acceptActions : null}
          {receiptActions}
        </>
      ) : null}

      {!workbench ? environmentDetails : null}

      {planActions}

      {!workbench ? <>{blockerDetails}{verificationDetails}</> : null}

      {currentUndoPending ? (
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
            backgroundColor: t.surface0,
            borderWidth: stroke.thin,
            borderColor: t.danger,
            borderRadius: 10,
            paddingHorizontal: 14,
            paddingVertical: 10,
            gap: space.sm,
          }}
        >
          <Text style={{ color: t.foreground, fontSize: font.small, flex: 1 }}>
            即将{currentUndoPending.label}（3 秒内可撤销）
          </Text>
          <View style={row}>
            <QuietButton theme={theme} label="撤销" onPress={() => undo.undo(run.id)} />
            <Button theme={theme} size="sm" variant="danger" label="立即执行" onPress={() => undo.commitNow(run.id)} />
          </View>
        </View>
      ) : null}

      {currentUndoHitstop ? (
        <Text style={{ color: t.success, fontSize: font.small, fontWeight: "600" }}>
          {currentUndoHitstop}
        </Text>
      ) : null}

      {workbench ? (
        <View style={{ borderTopWidth: stroke.thin, borderTopColor: t.border, gap: space.sm, paddingTop: space.sm }}>
          <Pressable
            accessibilityRole="button"
            accessibilityState={{ expanded: detailsOpen }}
            onPress={() => setDetailsOpen((open) => !open)}
            style={{ ...row, justifyContent: "space-between", minHeight: 44 }}
          >
            <Text style={{ color: t.foreground, fontSize: font.body, fontWeight: "600" }}>技术详情</Text>
            <Icon name={detailsOpen ? "ChevronUp" : "ChevronDown"} size={15} color={t.muted} />
          </Pressable>
          {detailsOpen ? (
            <>
              <Text style={{ color: t.muted, fontSize: 13 }}>
                {[projectLabel, HUMAN_EXECUTION_KIND_LABELS[run.executionKind], branchShort].filter(Boolean).join(" · ")}
              </Text>
              {technicalIssue ? <Text selectable style={{ color: t.foreground, fontSize: font.body }}>{technicalIssue}</Text> : null}
              <RunProgressTrack theme={theme} run={run} onSelectSession={onSelectSession} />
              {blockerDetails}
              {environmentDetails}
              {verificationDetails}
              {notesDetails}
            </>
          ) : null}
        </View>
      ) : notesDetails}
    </View>
  );
}
