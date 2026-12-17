import type { PluginTheme } from "@getpaseo/plugin";
import { openExternalUrl } from "@getpaseo/plugin/client";
import { Icon, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import { useMemo, useRef, useState, type ReactNode } from "react";
import { Platform, Pressable, Text, View } from "react-native";
import {
  FACTORY_REPO_ROLE_LABELS,
  getRunRepos,
  isMultiRepoRun,
  type FactoryDeliveryMode,
  type FactoryDiff,
  type FactoryDiffFile,
  type FactoryRepoTarget,
  type FactoryRun,
} from "../../shared/factory";
import { Button, StatusDot, row } from "../ui/primitives";
import { alphaHex, createUiTokens, fieldStyle, font, radius, space, stroke } from "../ui/tokens";
import {
  HUMAN_DELIVERY_LABELS,
  HUMAN_EXECUTION_KIND_LABELS,
  buildAcceptanceSummary,
  buildArtifactStats,
  buildPlanDecisionBrief,
  buildRunSessions,
  detectRunStall,
  formatCompactTime,
  formatDurationMs,
  isTerminalRun,
  primaryConversationAgentId,
  runProjectDisplayLabel,
  runTitle,
  safeUrl,
  type RunSessionItem,
} from "./model";
import { RunProgressTrack, useLiveSession } from "./session-detail";
import { useFactoryClock, useFactoryFeed } from "./store";

const MONO_FONT = Platform.OS === "ios" ? "Menlo" : Platform.OS === "android" ? "monospace" : "monospace";
const DESTRUCTIVE_UNDO_MS = 3_500;
const HITSTOP_MS = 1_600;
const GIT_DELIVERY_MODES: readonly FactoryDeliveryMode[] = ["merge-local", "push-pr", "keep-branch"];

type PendingDestructiveAction = {
  id: string;
  label: string;
  doneLabel: string;
  execute: () => Promise<void>;
};

function useDestructiveUndo() {
  const toast = useToast();
  const [pending, setPending] = useState<PendingDestructiveAction | null>(null);
  const [hitstop, setHitstop] = useState<string | null>(null);
  const mountedRef = useRef(true);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const hitstopTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingRef = useRef<PendingDestructiveAction | null>(null);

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

  function flash(label: string) {
    clearHitstopTimer();
    if (!mountedRef.current) return;
    setHitstop(label);
    hitstopTimerRef.current = setTimeout(() => {
      hitstopTimerRef.current = null;
      if (mountedRef.current) setHitstop(null);
    }, HITSTOP_MS);
  }

  async function runAction(action: PendingDestructiveAction) {
    try {
      await action.execute();
      flash(action.doneLabel);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : `${action.label}失败`);
    }
  }

  function arm(action: PendingDestructiveAction) {
    clearPendingTimer();
    pendingRef.current = action;
    setPending(action);
    timerRef.current = setTimeout(() => {
      timerRef.current = null;
      const current = pendingRef.current;
      pendingRef.current = null;
      if (!mountedRef.current || !current) return;
      setPending(null);
      void runAction(current);
    }, DESTRUCTIVE_UNDO_MS);
  }

  function undo() {
    clearPendingTimer();
    pendingRef.current = null;
    setPending(null);
    flash("✓ 已撤销");
  }

  function commitNow() {
    const current = pendingRef.current;
    if (!current) return;
    clearPendingTimer();
    pendingRef.current = null;
    setPending(null);
    void runAction(current);
  }

  function reset() {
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
    clearPendingTimer();
    clearHitstopTimer();
    pendingRef.current = null;
  }).current;

  return { pending, hitstop, arm, undo, commitNow, flash, reset, bindRootRef };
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
        minHeight: 34,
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
        minHeight: 32,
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
  const modeSuffix = run.autopilot && run.phase !== "done" && run.phase !== "canceled" ? " · 全自动" : "";
  if (run.phase === "done") return run.delivery?.merged ? "已自动合并并清理" : "已完成交付";
  if (run.phase === "canceled") return "已丢弃";
  if (run.phase === "prepare") return `阶段 1/3 · 调研与规划${modeSuffix}`;
  if (run.phase === "build") {
    if (run.activeSlot === "reviewer") return `阶段 2/3 · 独立复核${modeSuffix}`;
    if (run.reworkRound > 0) return `阶段 2/3 · 自动返工 (${run.reworkRound}/${run.maxRework})${modeSuffix}`;
    return `阶段 2/3 · 编码与实跑校验${modeSuffix}`;
  }
  return `阶段 3/3 · 验收与交付${modeSuffix}`;
}

function calloutMetaForRun(
  run: FactoryRun,
  stats: ReturnType<typeof buildArtifactStats>,
  stalled: boolean,
  elapsedLabel: string,
): { icon: string; toneColorKey: "success" | "warning" | "danger" | "muted"; title: string; detail: string } {
  if (run.phase === "done") {
    return {
      icon: "CheckCircle2",
      toneColorKey: "success",
      title: "流水线已完成",
      detail: run.delivery?.summary || run.review?.summary || run.build?.summary || "本次任务已完成交付。",
    };
  }
  if (run.phase === "canceled") {
    return {
      icon: "XCircle",
      toneColorKey: "muted",
      title: "任务已丢弃",
      detail: "已停止后台流水线。",
    };
  }
  if (run.status === "failed") {
    return {
      icon: "AlertCircle",
      toneColorKey: "danger",
      title: "流水线执行异常",
      detail: run.lastError || "当前阶段运行出错，可重试或进入对话排查。",
    };
  }
  if (run.status === "interrupted") {
    return {
      icon: "PauseCircle",
      toneColorKey: "warning",
      title: "流水线已暂停",
      detail: "可随时继续后台执行，或先在对话里调整约束。",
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
    if (stats.blockerCount > 0) {
      return {
        icon: "AlertTriangle",
        toneColorKey: "danger",
        title: `发现 ${stats.blockerCount} 项阻断问题`,
        detail: "存在未解决阻断项，建议继续修改或核对后强制交付。",
      };
    }
    if (stats.totalChecks === 0) {
      return {
        icon: "AlertCircle",
        toneColorKey: "warning",
        title: "尚未运行自动检查",
        detail: "当前还没有检查实跑证据，建议先点「跑检查」验证再交付。",
      };
    }
    return {
      icon: "CheckCircle2",
      toneColorKey: "success",
      title: "独立复核已通过 · 可验收交付",
      detail: run.review?.summary || run.build?.summary || "编码、自动检查与独立复核已完成，可直接采纳交付。",
    };
  }
  if (stalled) {
    return {
      icon: "Clock",
      toneColorKey: "warning",
      title: `等待响应较久（${elapsedLabel || "3m+"}）`,
      detail: "后台步骤暂无新回报，可进入对话查看权限/进度，或点击重试。",
    };
  }
  return {
    icon: "Cpu",
    toneColorKey: "muted",
    title: `${stats.teamPulse.roleLabel}${stats.teamPulse.elapsedLabel ? ` · ${stats.teamPulse.elapsedLabel}` : ""}`,
    detail:
      run.activeSlot === "planner"
        ? "正在只读调研代码与环境前提，无需手动干预。"
        : run.activeSlot === "reviewer"
          ? "正在以独立复核模型核验改动与检查证据。"
          : "正在隔离环境中自动实现改动并执行宿主检查。",
  };
}

function ArtifactBenchSessionRow({
  theme,
  session: baseSession,
  showSummary,
  onSelectSession,
  onOpenAgent,
}: {
  theme: PluginTheme;
  session: RunSessionItem;
  showSummary: boolean;
  onSelectSession?: (agentId: string) => void;
  onOpenAgent(agentId: string): void;
}) {
  const t = createUiTokens(theme);
  const sessionItem = useLiveSession(baseSession);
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
  theme,
  run,
  readOnly,
  showTitle = false,
  sessions,
  onSelectSession,
  onOpenAgent,
}: {
  theme: PluginTheme;
  run: FactoryRun;
  readOnly: boolean;
  showTitle?: boolean;
  sessions?: readonly RunSessionItem[];
  onSelectSession?: (agentId: string) => void;
  onOpenAgent(agentId: string): void;
}) {
  const t = createUiTokens(theme);
  const feed = useFactoryFeed();
  const toast = useToast();
  const nowMs = useFactoryClock(run.status === "running");
  const undo = useDestructiveUndo();

  const [lastRunId, setLastRunId] = useState(run.id);
  const [answers, setAnswers] = useState<Record<string, string>>(run.planAnswers ?? {});
  const [customInputs, setCustomInputs] = useState<Record<string, boolean>>({});
  const [deliveryMode, setDeliveryMode] = useState<FactoryDeliveryMode>(
    run.executionKind === "ops-local" ? "complete-report" : "merge-local",
  );
  const [allowBlockedAccept, setAllowBlockedAccept] = useState(false);
  const [diffOpen, setDiffOpen] = useState(false);
  const [selectedDiffRepoId, setSelectedDiffRepoId] = useState<string | null>(null);
  const [selectedFile, setSelectedFile] = useState<string | null>(null);
  const [diffData, setDiffData] = useState<FactoryDiff | null>(null);
  const [diffLoadedRepoId, setDiffLoadedRepoId] = useState<string | null>(null);
  const [diffLoading, setDiffLoading] = useState(false);
  const [diffError, setDiffError] = useState<string | null>(null);
  const [notesOpen, setNotesOpen] = useState(false);
  const [checking, setChecking] = useState(false);
  const [checkingRepoId, setCheckingRepoId] = useState<string | null>(null);
  const [deployingStaging, setDeployingStaging] = useState(false);
  const diffRequestSeqRef = useRef(0);

  if (run.id !== lastRunId) {
    diffRequestSeqRef.current += 1;
    setLastRunId(run.id);
    setAnswers(run.planAnswers ?? {});
    setCustomInputs({});
    setDeliveryMode(run.executionKind === "ops-local" ? "complete-report" : "merge-local");
    setAllowBlockedAccept(false);
    setDiffOpen(false);
    setSelectedDiffRepoId(null);
    setSelectedFile(null);
    setDiffData(null);
    setDiffLoadedRepoId(null);
    setDiffLoading(false);
    setDiffError(null);
    setNotesOpen(false);
    setCheckingRepoId(null);
    undo.reset();
  }

  const multiRepo = isMultiRepoRun(run);
  const orderedRepos = useMemo(() => (multiRepo ? getRunRepos(run) : []), [multiRepo, run]);
  const activeDiffRepoId = useMemo(() => {
    if (!multiRepo) return null;
    if (selectedDiffRepoId && orderedRepos.some((repo) => repo.projectId === selectedDiffRepoId)) {
      return selectedDiffRepoId;
    }
    return defaultDiffRepoId(orderedRepos);
  }, [multiRepo, orderedRepos, selectedDiffRepoId]);
  const activeDiffRepo = useMemo(
    () => (activeDiffRepoId ? orderedRepos.find((repo) => repo.projectId === activeDiffRepoId) ?? null : null),
    [activeDiffRepoId, orderedRepos],
  );

  const stats = useMemo(() => buildArtifactStats(run, nowMs), [run, nowMs]);
  const acceptance = useMemo(() => buildAcceptanceSummary(run), [run]);
  const planBrief = useMemo(() => (run.plan ? buildPlanDecisionBrief(run.plan, run.planAnswers) : null), [run.plan, run.planAnswers]);
  const stall = useMemo(() => detectRunStall(run, nowMs), [run, nowMs]);
  const resolvedSessions = useMemo(
    () => sessions ?? buildRunSessions(run, feed.profiles, feed.slotBindings),
    [sessions, run, feed.profiles, feed.slotBindings],
  );
  const builderSession = useMemo(
    () => resolvedSessions.find((item) => item.slot === "builder") ?? null,
    [resolvedSessions],
  );
  const conversationAgentId = primaryConversationAgentId(run);
  const busy = feed.busyRunIds.has(run.id);
  const disabled = readOnly || busy;
  const isOpsLocal = run.executionKind === "ops-local";
  const isWaitingReply = run.phase === "prepare" && run.status === "needs_input";
  const isReadyAccept = run.phase === "review" && run.status === "ready";
  const isTerminal = isTerminalRun(run);
  const effectiveDeliveryMode: FactoryDeliveryMode = isOpsLocal ? "complete-report" : deliveryMode;
  const isBlockedMerge =
    isReadyAccept &&
    !isOpsLocal &&
    acceptance.blockers.length > 0 &&
    (effectiveDeliveryMode === "merge-local" || effectiveDeliveryMode === "push-pr");

  const unansweredCount = isWaitingReply && planBrief
    ? planBrief.compactQuestions.filter((q) => !(answers[q.id]?.trim())).length
    : 0;

  const isDiffForActiveRepo = !multiRepo || diffLoadedRepoId === activeDiffRepoId;
  const activeDiffData = isDiffForActiveRepo ? diffData : null;

  async function ensureDiffLoaded(repoIdOverride?: string | null) {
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
      if (diffRequestSeqRef.current !== requestId) return;
      setDiffData(result);
      setDiffLoadedRepoId(multiRepo ? targetRepoId ?? null : null);
    } catch (error) {
      if (diffRequestSeqRef.current !== requestId) return;
      setDiffError(error instanceof Error ? error.message : "加载 Diff 失败");
    } finally {
      if (diffRequestSeqRef.current === requestId) {
        setDiffLoading(false);
      }
    }
  }

  function handleSelectDiffRepo(repoId: string) {
    if (repoId === activeDiffRepoId && activeDiffData && diffOpen) return;
    setSelectedDiffRepoId(repoId);
    setSelectedFile(null);
    setDiffData(null);
    setDiffLoadedRepoId(null);
    setDiffError(null);
    setDiffOpen(true);
    void ensureDiffLoaded(repoId);
  }

  function handleSelectFile(file: FactoryDiffFile) {
    if (selectedFile === file.path && diffOpen) {
      setSelectedFile(null);
      setDiffOpen(false);
      return;
    }
    setSelectedFile(file.path);
    setDiffOpen(true);
    if (!activeDiffData && !diffLoading) {
      void ensureDiffLoaded(activeDiffRepoId);
    }
  }

  async function handleRunChecks(repoId?: string) {
    if (disabled || checking || checkingRepoId !== null) return;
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
      undo.flash("✓ 检查已更新");
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "检查失败");
    } finally {
      if (repoId) {
        setCheckingRepoId(null);
      } else {
        setChecking(false);
      }
    }
  }

  async function handleDeployStaging() {
    if (disabled || deployingStaging) return;
    setDeployingStaging(true);
    try {
      const result = await feed.deployStaging({
        runId: run.id,
        ...(run.stagingEnvId ? { stagingEnvId: run.stagingEnvId } : {}),
      });
      if (result.deployment.status === "ready") {
        undo.flash("✓ 已发布到 Staging");
      } else {
        toast.error(result.deployment.note || "发布 Staging 未就绪");
      }
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "发布到 Staging 失败");
    } finally {
      setDeployingStaging(false);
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
        answers: cleaned,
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
          cleanupWorktree: !isOpsLocal && run.worktreeIsolated,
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

  async function handleToggleArchive() {
    if (disabled) return;
    const nextArchived = !run.archivedAt;
    try {
      await feed.archiveRuns({ runIds: [run.id], archived: nextArchived });
      undo.flash(nextArchived ? "✓ 已归档" : "✓ 已恢复");
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "操作失败");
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
    selectedFile && activeDiffData
      ? extractFilePatch(activeDiffData.patch, selectedFile) || activeDiffData.patch
      : activeDiffData?.patch ?? "";
  const callout = calloutMetaForRun(run, stats, stall.stalled, formatDurationMs(stall.elapsedMs));
  const calloutIconColor =
    callout.toneColorKey === "success"
      ? t.success
      : callout.toneColorKey === "warning"
        ? t.warning
        : callout.toneColorKey === "danger"
          ? t.danger
          : t.muted;
  const projectLabel = runProjectDisplayLabel(run);
  const branchShort = run.branch ? run.branch.replace(/^factory\//, "") : null;
  const prUrl = safeUrl(run.delivery?.prUrl ?? run.prUrl ?? null);
  const prNumber = run.delivery?.prNumber ?? run.prNumber ?? null;
  const prPlatform = run.delivery?.prPlatform ?? run.prPlatform ?? null;
  const cleanupReceiptItems = run.delivery
    ? [
        run.delivery.remoteBranchDeleted ? "远程分支 ✓" : null,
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

  return (
    <View
      ref={undo.bindRootRef}
      style={{
        backgroundColor: t.surface1,
        borderWidth: stroke.thin,
        borderColor: t.border,
        borderRadius: radius.large,
        padding: 20,
        gap: 16,
      }}
    >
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
          {conversationAgentId ? (
            <QuietButton
              theme={theme}
              icon="MessageSquare"
              label="对话"
              onPress={() => onOpenAgent(conversationAgentId)}
            />
          ) : null}
          {run.status === "running" ? (
            <QuietButton
              theme={theme}
              icon="Pause"
              label="暂停"
              disabled={disabled}
              onPress={() => void handleControl("pause")}
            />
          ) : run.status === "interrupted" ? (
            <MonoPrimaryButton
              theme={theme}
              icon="Play"
              label="继续"
              disabled={disabled}
              onPress={() => void handleControl("resume")}
            />
          ) : run.status === "failed" ? (
            <MonoPrimaryButton
              theme={theme}
              icon="RotateCcw"
              label="重试"
              disabled={disabled}
              onPress={() => void handleControl("retry")}
            />
          ) : null}
        </View>
      </View>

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
          {stall.stalled && run.status === "running" ? (
            <QuietButton
              theme={theme}
              icon="RotateCcw"
              label="重试"
              disabled={disabled}
              onPress={() => void handleControl("retry")}
            />
          ) : null}
        </View>
        <Text numberOfLines={3} style={{ color: t.muted, fontSize: 13, lineHeight: 19, paddingLeft: 22 }}>
          {callout.detail}
        </Text>
      </View>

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
              ) : run.build ? (
                builderSession && onSelectSession ? "0 个 Git 改动 · 点此看编码会话 ↗" : "0 个 Git 改动（见编码会话）"
              ) : (
                "暂无改动"
              )
            }
            onPress={
              stats.fileCount > 0 || hasMultiRepoChanges
                ? () => {
                    const nextOpen = !diffOpen;
                    setDiffOpen(nextOpen);
                    if (nextOpen && !activeDiffData && !diffLoading) void ensureDiffLoaded(activeDiffRepoId);
                  }
                : run.build && builderSession && onSelectSession
                  ? () => onSelectSession(builderSession.agentId)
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
            !isTerminal ? (
              <Pressable
                accessibilityRole="button"
                disabled={disabled || checking || checkingRepoId !== null}
                onPress={() => void handleRunChecks()}
                style={({ pressed }) => ({
                  paddingHorizontal: 8,
                  paddingVertical: 3,
                  borderRadius: radius.small,
                  borderWidth: stroke.thin,
                  borderColor: t.border,
                  backgroundColor: pressed ? t.surface2 : t.surface1,
                  opacity: disabled || checking || checkingRepoId !== null ? 0.45 : 1,
                })}
              >
                <Text style={{ color: t.foreground, fontSize: 11, fontWeight: "600" }}>
                  {checking ? "跑中…" : "跑检查"}
                </Text>
              </Pressable>
            ) : null
          }
        />
        <GenKeyValueRow
          theme={theme}
          label="Preview 实时预览"
          value={
            stats.previewUrl
              ? `${run.previewEnvName ? `${run.previewEnvName} · ` : ""}打开 ↗`
              : run.previewEnvName
                ? `${run.previewEnvName} · 待同步`
                : isOpsLocal
                  ? "按命令验证"
                  : "未配置"
          }
          valueColor={stats.previewUrl ? t.foreground : t.muted}
          onPress={stats.previewUrl ? () => void handleOpenUrl(stats.previewUrl) : undefined}
        />
        {prUrl || prNumber || (run.autopilot && !isOpsLocal) ? (
          <GenKeyValueRow
            theme={theme}
            label="PR 评审与合并"
            value={
              prUrl
                ? `${prPlatform === "gitea" ? "Gitea" : prPlatform === "github" ? "GitHub" : "PR"}${prNumber ? ` #${prNumber}` : ""} · ${run.delivery?.merged ? "已自动合并" : "打开"} ↗`
                : run.autoMergePr
                  ? "复核通过后自动提 PR 并合并"
                  : "复核通过后自动提 PR"
            }
            valueColor={run.delivery?.merged ? t.success : prUrl ? t.foreground : t.muted}
            onPress={prUrl ? () => void handleOpenUrl(prUrl) : undefined}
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
                  disabled={disabled || deployingStaging}
                  onPress={() => void handleDeployStaging()}
                  style={({ pressed }) => ({
                    paddingHorizontal: 8,
                    paddingVertical: 3,
                    borderRadius: radius.small,
                    borderWidth: stroke.thin,
                    borderColor: t.border,
                    backgroundColor: pressed ? t.surface2 : t.surface1,
                    opacity: disabled || deployingStaging ? 0.45 : 1,
                  })}
                >
                  <Text style={{ color: t.foreground, fontSize: 11, fontWeight: "600" }}>
                    {deployingStaging ? "发布中…" : "发布到 Staging"}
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
            const repoPreviewUrl = safeUrl(repo.preview?.url ?? null);
            const repoPrUrl = safeUrl(repo.prUrl ?? deliveredRepo?.prUrl ?? null);
            const repoPrNumber = repo.prNumber ?? deliveredRepo?.prNumber ?? null;
            const repoMerged = Boolean(repo.merged || deliveredRepo?.merged);
            const repoStagingUrl = safeUrl(repo.stagingDeployment?.url ?? null);
            const repoChecking = checkingRepoId === repo.projectId;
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
                      disabled={disabled || checking || checkingRepoId !== null}
                      onPress={() => void handleRunChecks(repo.projectId)}
                      style={({ pressed }) => ({
                        paddingHorizontal: 8,
                        paddingVertical: 3,
                        borderRadius: radius.small,
                        borderWidth: stroke.thin,
                        borderColor: t.border,
                        backgroundColor: pressed ? t.surface2 : t.surface1,
                        opacity: disabled || checking || checkingRepoId !== null ? 0.45 : 1,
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
                            color: repoMerged ? t.success : t.foreground,
                            fontSize: 11,
                            fontWeight: "600",
                            fontVariant: ["tabular-nums"],
                          }}
                        >
                          {repoPrNumber
                            ? `PR #${repoPrNumber}${repoMerged ? " · 已合并" : ""} ↗`
                            : `PR${repoMerged ? " · 已合并" : ""} ↗`}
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
                const currentAnswer = answers[question.id] ?? "";
                const hasOptions = question.options.length > 0;
                const customOpen = Boolean(customInputs[question.id]);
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
              icon="Play"
              label={unansweredCount > 0 ? `请先选完 ${unansweredCount} 题` : "开始执行"}
              disabled={disabled || unansweredCount > 0}
              onPress={() => void handleApproveStart()}
            />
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

      {run.phase !== "prepare" && (run.build?.summary || acceptance.advisories.length > 0 || acceptance.unverified.length > 0) ? (
        <GenSectionBox theme={theme}>
          <View style={{ paddingHorizontal: 14, paddingVertical: 9 }}>
            <Text style={{ color: t.muted, fontSize: 12, fontWeight: "600" }}>
              改动摘要与验收提示
            </Text>
          </View>
          {run.build?.summary ? (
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

      {!isOpsLocal && (displayFiles.length > 0 || diffOpen || hasMultiRepoChanges) ? (
        <GenSectionBox theme={theme}>
          <Pressable
            accessibilityRole="button"
            onPress={() => {
              const nextOpen = !diffOpen;
              setDiffOpen(nextOpen);
              if (nextOpen && !activeDiffData && !diffLoading) void ensureDiffLoaded(activeDiffRepoId);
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
              <Text style={{ color: t.muted, fontSize: 11 }}>{diffOpen ? "收起 Diff" : "查看 Diff"}</Text>
              <Icon name={diffOpen ? "ChevronUp" : "ChevronDown"} size={13} color={t.muted} />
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

          {diffOpen ? (
            <View
              style={{
                borderTopWidth: stroke.thin,
                borderTopColor: t.border,
                padding: 14,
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
            const passed = check.exitCode === 0;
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
        </GenSectionBox>
      ) : null}

      {isReadyAccept ? (
        <View
          style={{
            borderTopWidth: stroke.thin,
            borderTopColor: t.border,
            paddingTop: space.md,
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

          <View style={{ ...row, justifyContent: "space-between" }}>
            <View style={row}>
              <MonoPrimaryButton
                theme={theme}
                icon="Check"
                label={isOpsLocal ? "标记完成" : "采纳交付"}
                disabled={disabled || (isBlockedMerge && !allowBlockedAccept)}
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
        <View
          style={{
            borderTopWidth: stroke.thin,
            borderTopColor: t.border,
            paddingTop: space.md,
            gap: space.xs,
          }}
        >
          <View style={{ ...row, justifyContent: "space-between" }}>
            <Text style={{ color: t.muted, fontSize: font.small, flexShrink: 1 }}>
              {run.archivedAt
                ? `已归档 · ${run.phase === "done" ? "任务已完成" : "任务已丢弃"}`
                : prUrl
                  ? `${run.delivery?.merged ? "PR 已自动合并：" : "PR："}${prNumber ? `#${prNumber} ` : ""}${prUrl}`
                  : run.phase === "done"
                    ? "任务已完成"
                    : "任务已丢弃"}
            </Text>
            <View style={row}>
              {prUrl ? (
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

      {undo.pending ? (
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
            即将{undo.pending.label}（3 秒内可撤销）
          </Text>
          <View style={row}>
            <QuietButton theme={theme} label="撤销" onPress={undo.undo} />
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
            <Text style={{ color: t.muted, fontSize: 12, fontWeight: "500" }}>
              AI 说明与记录（{run.events.length}）
            </Text>
            <Icon name={notesOpen ? "ChevronUp" : "ChevronDown"} size={13} color={t.muted} />
          </Pressable>

          {notesOpen ? (
            <GenSectionBox theme={theme}>
              {run.plan?.summary ? (
                <View style={{ paddingHorizontal: 14, paddingVertical: 10 }}>
                  <Text selectable style={{ color: t.muted, fontSize: 12, lineHeight: 18 }}>
                    {run.plan.summary}
                  </Text>
                </View>
              ) : null}
              {run.review?.summary ? (
                <View style={{ paddingHorizontal: 14, paddingVertical: 10, borderTopWidth: run.plan?.summary ? stroke.thin : 0, borderTopColor: t.border }}>
                  <Text selectable style={{ color: t.muted, fontSize: 12, lineHeight: 18 }}>
                    复核：{run.review.summary}
                  </Text>
                </View>
              ) : null}
              {run.confirmedConstraints.length > 0 ? (
                <View style={{ paddingHorizontal: 14, paddingVertical: 10, borderTopWidth: stroke.thin, borderTopColor: t.border }}>
                  <Text selectable style={{ color: t.muted, fontSize: 12, lineHeight: 18 }}>
                    约束：{run.confirmedConstraints.join(" · ")}
                  </Text>
                </View>
              ) : null}
              <View style={{ paddingHorizontal: 14, paddingVertical: 10, borderTopWidth: stroke.thin, borderTopColor: t.border, gap: 4 }}>
                {run.events.slice(-8).reverse().map((ev) => (
                  <Text key={ev.id} numberOfLines={2} style={{ color: t.muted, fontSize: 11, fontFamily: MONO_FONT }}>
                    {formatCompactTime(ev.at)} [{ev.slot}] {ev.detail}
                  </Text>
                ))}
              </View>
            </GenSectionBox>
          ) : null}
        </View>
      ) : null}
    </View>
  );
}
