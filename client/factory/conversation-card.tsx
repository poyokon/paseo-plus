import { DispatchHistory } from "./dispatch-history";
import { matchesConversationOrigin } from "./conversation-model";
import { openExternalUrl, type PluginHostProps } from "@getpaseo/plugin/client";
import { Icon, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import { useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Platform, Pressable, Text, View } from "react-native";
import { getCheckIssue } from "../../shared/factory-evidence";
import {
  FACTORY_STOP_AT_LABELS,
  factoryCanPreserveChanges,
  isMultiRepoRun,
  isFactoryPermissionWaiting,
  type FactoryControlAction,
  type FactoryDelivery,
  type FactoryRun,
} from "../../shared/factory";
import { Badge, Button, Card, Notice, row } from "../ui/primitives";
import { alphaHex, createUiTokens, readableTextColor, readableSurfaceTheme, fieldStyle, font, radius, space, stroke } from "../ui/tokens";
import {
  conversationCard,
} from "./conversation-model";
import {
  FACTORY_CONTINUE_LABEL,
  FACTORY_CONTINUE_WAITING,
  factoryControlFeedback,
  HUMAN_DELIVERY_LABELS,
  HUMAN_EXECUTION_KIND_LABELS,
  buildAcceptanceSummary,
  buildArtifactStats,
  conversationPreviews,
  readyPreviewUrlFromObject,
  resolvePreviewReleased,
  buildPlanDecisionBrief,
  buildRunProgress,
  detectRunStall,
  formatCompactTime,
  formatDurationMs,
  resolveExternalPrUiState,
  reviewReadiness,
  reviewFixRequest,
  saveResultHint,
  latestProgressLabel,
  runProjectDisplayLabel,
  runStatusBadge,
  workbenchRunOverview,
  additionalWorkbenchTechnicalIssue,
  deliveryPresentation,
  runTitle,
  safeUrl,
  type FactoryTone,
  type RunProgressStage,
  describeLocalBranchCleanup,
} from "./model";
import { FactoryPlanDisclosure } from "./plan-disclosure";
import { useFactoryClock, useFactoryFeed, type FactoryFeed } from "./store";

export type ConversationCardProps = {
  agentId: string;
  workspaceId: string;
  runId: string;
  theme: PluginHostProps["theme"];
  staticPreview?: boolean;
};

type SafeDeliveryMode = "keep-branch" | "complete-report";

type CardActionKey =
  | "pause"
  | "resume"
  | "retry"
  | "approve"
  | "revise"
  | "accept"
  | "changes"
  | "sync-pr"
  | "sync-head"
  | "close-pr"
  | "archive"
  | DestructiveAction;

type DestructiveAction = "discard" | "delete";
const DESTRUCTIVE_UNDO_MS = 3_000;
const HITSTOP_MS = 1_600;

const MONO_FONT = Platform.OS === "ios" ? "Menlo" : "monospace";
const MAX_FEEDBACK_LENGTH = 200;
const DEFAULT_CHECK_LIMIT = 5;

function toErrorMessage(error: unknown, fallback: string): string {
  if (error instanceof Error && error.message.trim().length > 0) {
    return error.message;
  }
  if (typeof error === "string" && error.trim().length > 0) {
    return error;
  }
  return fallback;
}

function toneColor(t: ReturnType<typeof createUiTokens>, tone: FactoryTone): string {
  return t.statusTones[tone];
}

function SuccessMark({ tokens, size }: { tokens: ReturnType<typeof createUiTokens>; size: number }) {
  return (
    <View style={{ width: size, height: size, borderRadius: size / 2, alignItems: "center",
      justifyContent: "center", backgroundColor: tokens.success }}>
      <Icon name="Check" color={readableTextColor(tokens.surface1, tokens.success)} size={size - 4} />
    </View>
  );
}

function StageTrack({ stages, theme }: {
  stages: RunProgressStage[];
  theme: PluginHostProps["theme"];
}) {
  const t = createUiTokens(theme);
  return (
    <View style={{ flexDirection: "row", paddingVertical: space.xs }}>
      {stages.map((stage, index) => {
        const label = stage.key === "build" ? "开发" : stage.label;
        const done = stage.status === "done";
        const color = toneColor(t, stage.tone);
        const link = (connected: boolean, complete: boolean) => (
          <View style={{ flex: 1, height: 1, backgroundColor: !connected ? "transparent" : complete ? t.success : alphaHex(t.muted, 0.4) }} />
        );
        return (
          <View key={stage.key} accessible accessibilityLabel={`${label} · ${stage.detailLabel}`}
            style={{ flex: 1, alignItems: "center", gap: space.xs }}>
            <View style={{ flexDirection: "row", width: "100%", alignItems: "center", gap: 3 }}>
              {link(index > 0, stages[index - 1]?.status === "done")}
              {done ? (
                <SuccessMark tokens={t} size={18} />
              ) : (
                <Icon name={stage.status === "error" ? "AlertTriangle" : stage.status === "canceled" ? "XCircle"
                  : stage.status === "active" ? "CircleDot" : "Circle"} size={18} color={color} />
              )}
              {link(index < stages.length - 1, done)}
            </View>
            <Text style={{ fontSize: font.small, color: done ? t.foreground : readableTextColor(color, t.surface1) }}>{label}</Text>
          </View>
        );
      })}
    </View>
  );
}

function isRunMerged(run: FactoryRun): boolean {
  return Boolean(
    run.delivery?.merged ||
      run.delivery?.repos?.some((repo) => repo.merged) ||
      run.repos.some((repo) => repo.merged),
  );
}

function safeDeliveryModeForRun(run: FactoryRun): SafeDeliveryMode {
  return run.executionKind === "ops-local" ? "complete-report" : "keep-branch";
}

function buildSafeAcceptReceipt(
  delivery: FactoryDelivery | null | undefined,
  fallbackMode: SafeDeliveryMode,
  hadPreview: boolean,
): string {
  const mode = delivery?.mode ?? fallbackMode;
  const parts = [mode === "complete-report" ? "报告已保存，任务已结束" : "改动已保存在本地，任务已结束"];
  if (delivery?.worktreeCleaned) parts.push("临时目录已清理");
  const previewReleased = resolvePreviewReleased(delivery);
  if (previewReleased === true) {
    parts.push("预览已关闭");
  } else if (previewReleased === false && hadPreview) {
    parts.push("预览仍在运行");
  } else if (hadPreview) {
    parts.push("预览是否关闭还未确认");
  }
  return parts.join(" · ");
}

function planQuestionsSignature(run: FactoryRun): string {
  if (!run.plan) return "";
  return JSON.stringify(
    run.plan.questions.map((q) => ({
      id: q.id,
      prompt: q.prompt,
      options: q.options,
      recommended: q.recommended ?? null,
      tradeoff: q.tradeoff ?? null,
    })),
  );
}

function controlActionLabel(action: FactoryControlAction): string {
  if (action === "pause") return "暂停";
  if (action === "resume") return FACTORY_CONTINUE_LABEL;
  return "重试";
}

function CompactSection({
  theme,
  children,
  tone,
}: {
  theme: PluginHostProps["theme"];
  children: ReactNode;
  tone?: "danger" | "warning" | "default";
}) {
  const t = createUiTokens(theme);
  const borderColor =
    tone === "danger"
      ? alphaHex(t.danger, 0.45)
      : tone === "warning"
        ? alphaHex(t.warning, 0.45)
        : t.border;
  const backgroundColor =
    tone === "danger"
      ? alphaHex(t.danger, t.dark ? 0.1 : 0.05)
      : tone === "warning"
        ? alphaHex(t.warning, t.dark ? 0.1 : 0.05)
        : t.surface0;
  return (
    <View
      style={{
        backgroundColor,
        borderWidth: stroke.thin,
        borderColor,
        borderRadius: radius.medium,
        paddingHorizontal: space.md,
        paddingVertical: space.sm,
        gap: space.sm,
      }}
    >
      {children}
    </View>
  );
}

export function ConversationCard(props: ConversationCardProps) {
  return <ConversationCardForTask key={JSON.stringify([props.agentId, props.workspaceId, props.runId])} {...props} theme={readableSurfaceTheme(props.theme)} />;
}

function ConversationCardForTask({ agentId, workspaceId, runId, theme, staticPreview = false }: ConversationCardProps) {
  const t = createUiTokens(theme);
  const feed = useFactoryFeed();
  const [changesSubmitting, setChangesSubmitting] = useState(false);
  const [changesReceipt, setChangesReceipt] = useState<{ revision: number; message: string } | null>(null);

  const hasValidIds = agentId.trim().length > 0 && runId.trim().length > 0;
  const run = useMemo(() => {
    if (!hasValidIds) return null;
    return (
      feed.runs.find((item) => item.id === runId && matchesConversationOrigin(item, agentId, workspaceId)) ??
      null
    );
  }, [agentId, workspaceId, feed.runs, hasValidIds, runId]);

  const nowMs = useFactoryClock(run?.status === "running");
  const readOnly = staticPreview || feed.connectionState !== "connected" || Boolean(feed.error);

  if (!hasValidIds) {
    return null;
  }

  if (!run) {
    if (!feed.snapshot) {
      if (feed.error || feed.connectionState === "error" || feed.connectionState === "reconnecting") {
        return (
          <Card
            theme={theme}
            compact
            tone="warning"
            style={{
              marginVertical: space.xs,
              borderWidth: stroke.thin,
              borderColor: t.border,
            }}
          >
            <Notice
              theme={theme}
              tone="warning"
              message={
                feed.error
                  ? `工厂连接异常（只读）：${feed.error}`
                  : "正在重新连接工厂主机（只读）…"
              }
            >
              <Button
                theme={theme}
                size="sm"
                icon="RefreshCw"
                label="刷新"
                onPress={() => void feed.refresh()}
              />
            </Notice>
          </Card>
        );
      }
      return (
        <Card
          theme={theme}
          compact
          style={{
            marginVertical: space.xs,
            borderWidth: stroke.thin,
            borderColor: t.border,
          }}
        >
          <View style={row}>
            <Icon name="Factory" size={15} color={t.muted} />
            <Text style={{ color: t.muted, fontSize: font.small }}>
              正在同步工厂任务状态…
            </Text>
          </View>
        </Card>
      );
    }
    return null;
  }

  const requirementRevision = run.requirementRevision;
  async function submitChanges(input: Parameters<FactoryFeed["requestChanges"]>[0]) {
    setChangesSubmitting(true);
    setChangesReceipt(null);
    try {
      const updated = await feed.requestChanges(input);
      if (updated.id !== runId || updated.requirementRevision <= requirementRevision) {
        throw new Error("主机未确认反馈提交，请刷新任务后重试");
      }
      setChangesReceipt({
        revision: updated.requirementRevision,
        message: run?.phase === "review" ? "返工反馈已提交" : "需求变更已提交",
      });
    } finally {
      setChangesSubmitting(false);
    }
  }

  const contentKey = `${run.id}:${run.requirementRevision}:${planQuestionsSignature(run)}`;
  return (
    <ConversationCardContent
      key={contentKey}
      activeRun={run}
      changesSubmitting={changesSubmitting}
      changesReceipt={changesReceipt?.revision === requirementRevision ? changesReceipt.message : null}
      submitChanges={submitChanges}
      feed={feed}
      nowMs={nowMs}
      readOnly={readOnly}
      staticPreview={staticPreview}
      theme={theme}
    />
  );
}

function ConversationCardContent({
  activeRun,
  changesSubmitting,
  changesReceipt,
  submitChanges,
  feed,
  nowMs,
  readOnly,
  staticPreview,
  theme,
}: {
  activeRun: FactoryRun;
  changesSubmitting: boolean;
  changesReceipt: string | null;
  submitChanges(input: Parameters<FactoryFeed["requestChanges"]>[0]): Promise<void>;
  feed: FactoryFeed;
  nowMs: number;
  readOnly: boolean;
  staticPreview: boolean;
  theme: PluginHostProps["theme"];
}) {
  const t = createUiTokens(theme);
  const toast = useToast();
  const [answers, setAnswers] = useState<Record<string, string>>(() => ({
    ...(activeRun.planAnswers ?? {}),
  }));
  const [customInputs, setCustomInputs] = useState<Record<string, boolean>>({});
  const [planNote, setPlanNote] = useState<string>(activeRun.planNote ?? "");
  const [reviseOpen, setReviseOpen] = useState(false);
  const [reviseFeedback, setReviseFeedback] = useState("");
  const [actionPanel, setActionPanel] = useState<"changes" | "confirmSave" | null>(null);
  const changesOpen = actionPanel === "changes";
  const confirmSave = actionPanel === "confirmSave";
  const [changesFeedback, setChangesFeedback] = useState("");
  const [selectedAdvisories, setSelectedAdvisories] = useState<string[]>([]);
  const [clearedDraft, setClearedDraft] = useState<{ feedback: string; advisories: string[] } | null>(null);
  const [moreOpen, setMoreOpen] = useState(false);
  const [evidenceOpen, setEvidenceOpen] = useState(false);
  const [allChecksOpen, setAllChecksOpen] = useState(false);
  const [pendingAction, setPendingAction] = useState<CardActionKey | null>(null);
  const [localError, setLocalError] = useState<string | null>(null);
  const [actionNotice, setActionNotice] = useState<string | null>(null);
  const [pendingDestructive, setPendingDestructive] = useState<DestructiveAction | null>(null);
  const [hitstop, setHitstop] = useState<string | null>(null);
  const destructiveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mountedRef = useRef(true);
  const inFlightRef = useRef(false);
  const bindRootRef = useRef((node: unknown) => {
    mountedRef.current = Boolean(node);
  }).current;
  const acceptance = useMemo(() => buildAcceptanceSummary(activeRun), [activeRun]);
  const previews = useMemo(() => conversationPreviews(activeRun), [activeRun]);
  const cardModel = conversationCard(activeRun, acceptance, previews);
  const rawStatusBadge = runStatusBadge(activeRun);
  const automaticRunning = (activeRun.skipPlanConfirm || activeRun.autopilot) && activeRun.status === "running";
  const overview = workbenchRunOverview(activeRun);
  const waitingPermission = isFactoryPermissionWaiting(activeRun);
  const fixRequest = reviewFixRequest(activeRun);
  const progress = buildRunProgress(activeRun);
  const stats = buildArtifactStats(activeRun, nowMs, acceptance);
  const hasFailedCheck = stats.checksFailed > 0;
  const stall = detectRunStall(activeRun, nowMs);
  const planBrief = activeRun.plan
    ? buildPlanDecisionBrief(activeRun.plan, activeRun.planAnswers)
    : null;
  const multiRepo = isMultiRepoRun(activeRun);
  const prUi = resolveExternalPrUiState(activeRun, !staticPreview);
  const { isTerminal } = prUi;
  const isOpsLocal = activeRun.executionKind === "ops-local";
  const merged = isRunMerged(activeRun);
  const storeBusy = feed.isRunBusy(activeRun.id) || feed.busyRunIds.has(activeRun.id);
  const busy = storeBusy || changesSubmitting || pendingAction !== null;
  const actionsDisabled = readOnly || busy;
  const lifecycleDisabled = actionsDisabled || Boolean(activeRun.remoteActivity);

  useLayoutEffect(() => {
    setActionPanel(panel => panel === "confirmSave" ? null : panel);
    setMoreOpen(false);
    setPendingDestructive(null);
    return () => {
      if (destructiveTimer.current !== null) {
        clearTimeout(destructiveTimer.current);
        destructiveTimer.current = null;
      }
    };
  }, [activeRun.id, activeRun.revision, lifecycleDisabled]);

  useLayoutEffect(() => {
    if (!hitstop) return;
    const timer = setTimeout(() => setHitstop(null), HITSTOP_MS);
    return () => clearTimeout(timer);
  }, [hitstop]);

  const canApprovePlan =
    !isTerminal &&
    activeRun.phase === "prepare" &&
    activeRun.status === "needs_input" &&
    Boolean(activeRun.plan);
  const canRevisePlan =
    !isTerminal &&
    activeRun.phase === "prepare" &&
    (activeRun.status === "needs_input" ||
      activeRun.status === "interrupted" ||
      activeRun.status === "failed");
  const canPause = cardModel.actions.includes("pause");
  const canResume = cardModel.actions.includes("resume");
  const canRetry = cardModel.actions.includes("retry");
  const canAcceptSafe =
    !isTerminal &&
    activeRun.phase === "review" &&
    activeRun.status === "ready" && !activeRun.archivedAt && !activeRun.recoveryPending && !activeRun.remoteActivity &&
    cardModel.actions.includes("accept");
  const delivery = deliveryPresentation(activeRun);
  const deliveryActive = delivery?.active === true;
  const canReworkInReview =
    !deliveryActive &&
    !isTerminal &&
    !merged &&
    activeRun.phase === "review" &&
    (activeRun.status === "ready" ||
      activeRun.status === "interrupted" ||
      activeRun.status === "failed");
  const canChangeInBuild =
    !isTerminal &&
    !merged &&
    activeRun.phase === "build" &&
    (activeRun.status === "running" ||
      activeRun.status === "interrupted" ||
      activeRun.status === "failed");
  const canRequestChanges = canReworkInReview || canChangeInBuild;

  const safeMode = safeDeliveryModeForRun(activeRun);
  const unansweredCount =
    canApprovePlan && planBrief
      ? planBrief.compactQuestions.filter((q) => !(answers[q.id]?.trim())).length
      : 0;
  const validSelectedAdvisories = canReworkInReview
    ? selectedAdvisories.filter((item) => acceptance.advisories.includes(item))
    : [];
  const trimmedPlanNote = planNote.trim();
  const trimmedRevise = reviseFeedback.trim();
  const trimmedChanges = changesFeedback.trim();
  const planNoteTooLong = trimmedPlanNote.length > MAX_FEEDBACK_LENGTH;
  const reviseTooLong = trimmedRevise.length > MAX_FEEDBACK_LENGTH;
  const changesTooLong = trimmedChanges.length > MAX_FEEDBACK_LENGTH;
  const canSubmitChanges =
    !changesTooLong && (trimmedChanges.length > 0 || validSelectedAdvisories.length > 0);
  const verdictBlocked =
    hasFailedCheck ||
    acceptance.blockers.length > 0 ||
    activeRun.review?.verdict === "rework";
  const isReviewReady = activeRun.phase === "review" && activeRun.status === "ready";
  const failedOrPaused = activeRun.status === "failed" || activeRun.status === "interrupted";
  const distinctTechnicalIssue = failedOrPaused
    ? additionalWorkbenchTechnicalIssue(activeRun.lastError, overview.issue)
    : undefined;
  const statusBadge = {
    label: overview.status,
    tone: overview.tone ?? (activeRun.status === "failed" ? "danger" as const
      : activeRun.status === "interrupted" && overview.status === "已暂停" ? "muted" as const
      : activeRun.status === "running" ? "info" as const
      : isReviewReady ? progress.tone
      : activeRun.phase === "review" && !canAcceptSafe && !deliveryActive
        ? verdictBlocked ? "danger" as const : "warning" as const
        : hasFailedCheck && !isTerminal ? "danger" as const
      : rawStatusBadge.tone),
  };
  const progressSubtitle = activeRun.status === "running" ? latestProgressLabel(activeRun) : null;

  const projectLabel = runProjectDisplayLabel(activeRun);
  const branchShort = activeRun.branch ? activeRun.branch.replace(/^factory\//, "") : null;
  const prLinks = new Map<string, string>();
  const primaryPrUrl = safeUrl(activeRun.delivery?.prUrl) ?? safeUrl(activeRun.prUrl);
  const prNumber = activeRun.delivery?.prNumber ?? activeRun.prNumber;
  if (primaryPrUrl) prLinks.set(primaryPrUrl, prNumber ? `PR #${prNumber}` : "PR");
  for (const repo of [...(activeRun.delivery?.repos ?? []), ...activeRun.repos]) {
    const url = safeUrl(repo.prUrl);
    if (url && !prLinks.has(url)) {
      prLinks.set(url, `${repo.alias} · PR${repo.prNumber ? ` #${repo.prNumber}` : ""}`);
    }
  }
  const repoPreviewLinks = multiRepo ? previews.repos : [];
  const primaryPreviewUrl = previews.primaryUrl;
  const hasPreviewForRun = Boolean(
    readyPreviewUrlFromObject(activeRun.preview) ||
      activeRun.repos.some((repo) => Boolean(readyPreviewUrlFromObject(repo.preview))),
  );
  const { failedChecks, verifiedChecks } = acceptance;
  const checkCount = failedChecks.length + verifiedChecks.length;
  const currentChecks = [...failedChecks].reverse().concat([...verifiedChecks].reverse());
  const displayChecks = allChecksOpen ? currentChecks : currentChecks.slice(0, DEFAULT_CHECK_LIMIT);
  const displayFiles = stats.files.slice(0, 8);
  const errorMessage = localError ?? feed.actionError;

  const metaParts = [
    projectLabel,
    `需求 v${activeRun.requirementRevision}`,
    stats.teamPulse.elapsedLabel || null,
  ].filter((part): part is string => Boolean(part));

  const evidenceCounts = [
    acceptance.unverified.length > 0 ? `${acceptance.unverified.length} 未验` : null,
    acceptance.advisories.length > 0 ? `${acceptance.advisories.length} 建议` : null,
  ].filter((part): part is string => Boolean(part));

  const resultSummary = isTerminal || canAcceptSafe
    ? activeRun.build?.summary?.trim() || activeRun.review?.summary?.trim()
    : undefined;
  const evidenceBuild = activeRun.build?.summary?.trim();
  const distinctBuild = evidenceBuild && evidenceBuild !== resultSummary ? evidenceBuild : null;
  const evidenceReview = activeRun.review?.summary?.trim();
  const distinctReview = evidenceReview && evidenceReview !== resultSummary && evidenceReview !== distinctBuild ? evidenceReview : null;
  const showPendingEvidence = !isTerminal && !automaticRunning && !failedOrPaused;
  const hasEvidenceDetails = Boolean(
    distinctBuild || distinctReview || branchShort || distinctTechnicalIssue || activeRun.review?.scopeNotes?.length ||
      checkCount > 0 ||
      displayFiles.length > 0 ||
      acceptance.unverified.length > 0 ||
      acceptance.advisories.length > 0 ||
      activeRun.confirmedConstraints.length > 0,
  );

  async function runGuardedAction(
    actionKey: CardActionKey,
    fallbackError: string,
    task: () => Promise<unknown>,
  ): Promise<boolean> {
    if (feed.onSampleAction) {
      feed.onSampleAction();
      return false;
    }
    if (!mountedRef.current || actionsDisabled || inFlightRef.current) {
      return false;
    }
    inFlightRef.current = true;
    setPendingAction(actionKey);
    setLocalError(null);
    setActionNotice(null);
    try {
      await task();
      return mountedRef.current;
    } catch (error) {
      const message = toErrorMessage(error, fallbackError);
      if (mountedRef.current) {
        setLocalError(message);
      }
      toast.error(message);
      return false;
    } finally {
      if (mountedRef.current) {
        inFlightRef.current = false;
        setPendingAction(null);
      }
    }
  }

  const versionedRun = { runId: activeRun.id, expectedRevision: activeRun.revision };

  async function handleSyncPrStatus() {
    if (lifecycleDisabled || !prUi.hasLinkedPr) return;
    let summary = "";
    const ok = await runGuardedAction("sync-pr", "刷新 PR 状态失败", async () => {
      summary = (await feed.syncPrStatus({ runId: activeRun.id })).summary;
    });
    if (ok) setHitstop(summary || "已刷新 PR 状态");
  }

  async function handleSyncRemoteHead() {
    if (lifecycleDisabled || !prUi.showRemoteRecoveryBanner || !prUi.allPrsKnown) return;
    const ok = await runGuardedAction("sync-head", "同步远端 HEAD 失败", () => feed.syncRemoteHead(versionedRun));
    if (ok) setHitstop("已同步远端 HEAD");
  }

  async function handleCloseExternalPr(outcome: "merged" | "closed") {
    if (lifecycleDisabled || !prUi.allPrsKnown) return;
    const ok = await runGuardedAction("close-pr", "确认外部 PR 状态失败", () =>
      feed.closeExternalPr({ ...versionedRun, outcome }));
    if (ok) setHitstop(outcome === "merged" ? "已确认外部合并" : "已确认外部关闭");
  }

  async function handleToggleArchive() {
    if (lifecycleDisabled || !isTerminal) return;
    const archived = !activeRun.archivedAt;
    const failure = archived ? "归档任务记录失败" : "恢复归档记录失败";
    const ok = await runGuardedAction("archive", failure, async () => {
      const result = await feed.archiveRuns({ runIds: [activeRun.id], archived });
      if (!result.archivedIds.includes(activeRun.id)) throw new Error(failure);
    });
    if (ok) setHitstop(archived ? "已归档" : "已恢复归档");
  }

  function finishDestructive(action: DestructiveAction, timer: ReturnType<typeof setTimeout>, execute: boolean) {
    if (destructiveTimer.current !== timer || lifecycleDisabled) return;
    clearTimeout(timer);
    destructiveTimer.current = null;
    setPendingDestructive(null);
    if (!execute) {
      setHitstop("已撤销");
      return;
    }
    void executeDestructive(action);
  }

  function destructiveHandler(execute: boolean) {
    const timer = destructiveTimer.current;
    return () => {
      if (pendingDestructive && timer !== null) finishDestructive(pendingDestructive, timer, execute);
    };
  }

  async function executeDestructive(action: DestructiveAction) {
    const ok = await runGuardedAction(action, action === "discard" ? "丢弃任务失败" : "删除记录失败", async () => {
      if (action === "discard") {
        await feed.discardRun({ ...versionedRun, cleanupWorktree: false });
      } else {
        const result = await feed.deleteRuns({ runIds: [activeRun.id] });
        if (!result.deletedIds.includes(activeRun.id)) throw new Error("删除记录失败");
      }
    });
    if (ok) setHitstop(action === "discard" ? "已丢弃任务" : "已删除记录");
  }

  function armDestructive(action: DestructiveAction) {
    if (feed.onSampleAction) return feed.onSampleAction();
    if (lifecycleDisabled || inFlightRef.current || destructiveTimer.current !== null) return;
    const timer = setTimeout(() => finishDestructive(action, timer, true), DESTRUCTIVE_UNDO_MS);
    destructiveTimer.current = timer;
    setPendingDestructive(action);
    setHitstop(null);
  }

  async function handleOpenUrl(rawUrl: string | null) {
    if (feed.onSampleAction) return feed.onSampleAction();
    const safe = safeUrl(rawUrl);
    if (!safe) return;
    try {
      await openExternalUrl(safe);
    } catch (error) {
      const message = toErrorMessage(error, "无法打开链接");
      if (mountedRef.current) {
        setLocalError(message);
      }
      toast.error(message);
    }
  }

  async function handleControl(action: FactoryControlAction) {
    if (!cardModel.actions.includes(action)) return;
    let notice: string | null = null;
    const ok = await runGuardedAction(
      action,
      `${controlActionLabel(action)}任务失败`,
      async () => {
        const run = await feed.controlRun({
          runId: activeRun.id,
          expectedRevision: activeRun.revision,
          action,
          ...(action === "resume" && factoryCanPreserveChanges(activeRun)
            ? { preserveChanges: true } : {}),
        });
        notice = factoryControlFeedback(action, run);
      },
    );
    if (ok) {
      setActionNotice(notice);
    }
  }

  async function handleApprovePlan() {
    if (!mountedRef.current || !canApprovePlan || unansweredCount > 0) return;
    if (planNoteTooLong) {
      setLocalError(`补充说明不能超过 ${MAX_FEEDBACK_LENGTH} 字`);
      return;
    }
    const cleanedAnswers: Record<string, string> = {};
    for (const [key, value] of Object.entries(answers)) {
      const trimmed = value.trim();
      if (trimmed.length > 0) {
        cleanedAnswers[key] = trimmed;
      }
    }
    const ok = await runGuardedAction("approve", "批准方案失败", () =>
      feed.approvePlan({
        runId: activeRun.id,
        expectedRevision: activeRun.revision,
        answers: cleanedAnswers,
        ...(trimmedPlanNote.length > 0 ? { note: trimmedPlanNote } : {}),
      }),
    );
    if (ok) {
      setReviseOpen(false);
      setActionNotice("已批准方案，进入开发执行");
    }
  }

  async function handleRevisePlan() {
    if (!mountedRef.current || !canRevisePlan) return;
    if (trimmedRevise.length === 0) {
      setLocalError("请填写方案调整意见");
      return;
    }
    if (reviseTooLong) {
      setLocalError(`方案调整意见不能超过 ${MAX_FEEDBACK_LENGTH} 字`);
      return;
    }
    const ok = await runGuardedAction("revise", "提交方案调整失败", () =>
      feed.revisePlan({
        runId: activeRun.id,
        expectedRevision: activeRun.revision,
        feedback: trimmedRevise,
      }),
    );
    if (ok) {
      setReviseFeedback("");
      setReviseOpen(false);
      setActionNotice("已提交调整意见，正在重新规划");
    }
  }

  async function handleSafeAccept() {
    if (!mountedRef.current || !canAcceptSafe) {
      return;
    }
    if (hasPreviewForRun && !confirmSave) {
      setActionPanel("confirmSave");
      return;
    }
    const acceptedBox: { run: FactoryRun | null } = { run: null };
    const ok = await runGuardedAction("accept", "验收提交失败", async () => {
      acceptedBox.run = await feed.acceptRun({
        runId: activeRun.id,
        expectedRevision: activeRun.revision,
        mode: safeMode,
      });
    });
    if (ok) {
      setActionPanel(null);
      setActionNotice(
        buildSafeAcceptReceipt(
          acceptedBox.run?.delivery,
          safeMode,
          hasPreviewForRun,
        ),
      );
    }
  }

  async function handleRequestChanges() {
    if (!mountedRef.current || !canRequestChanges || actionsDisabled || inFlightRef.current) return;
    if (changesTooLong) {
      setLocalError(`反馈不能超过 ${MAX_FEEDBACK_LENGTH} 字`);
      return;
    }
    if (!canSubmitChanges) {
      setLocalError(
        canReworkInReview
          ? "请填写返工反馈或勾选至少一条复核建议"
          : "请填写需要变更的需求说明",
      );
      return;
    }
    const ok = await runGuardedAction(
      "changes",
      canReworkInReview ? "提交返工反馈失败" : "提交运行中变更失败",
      () =>
        submitChanges({
          runId: activeRun.id,
          expectedRevision: activeRun.revision,
          feedback: trimmedChanges,
          selectedAdvisories: validSelectedAdvisories,
        }),
    );
    if (ok) {
      setChangesFeedback("");
      setSelectedAdvisories([]);
      setClearedDraft(null);
      setActionPanel(null);
    }
  }

  function editChangesFeedback(value: string) {
    if (actionsDisabled || inFlightRef.current) return;
    setChangesFeedback(value);
    setClearedDraft(null);
  }

  function clearChangesDraft() {
    if (actionsDisabled || inFlightRef.current || (!changesFeedback && validSelectedAdvisories.length === 0)) return;
    setClearedDraft({ feedback: changesFeedback, advisories: validSelectedAdvisories });
    setChangesFeedback("");
    setSelectedAdvisories([]);
  }

  function restoreChangesDraft() {
    if (actionsDisabled || inFlightRef.current || !clearedDraft) return;
    setChangesFeedback(clearedDraft.feedback);
    setSelectedAdvisories(clearedDraft.advisories);
    setClearedDraft(null);
  }

  function toggleAdvisory(item: string) {
    if (actionsDisabled || inFlightRef.current) return;
    setClearedDraft(null);
    setSelectedAdvisories((prev) =>
      prev.includes(item) ? prev.filter((entry) => entry !== item) : [...prev, item],
    );
  }

  function handleDismissError() {
    setLocalError(null);
    feed.clearActionError();
  }

  const waitingAcceptance = canAcceptSafe && !isOpsLocal && activeRun.preview?.status !== "failed";
  const divider = alphaHex(t.foreground, t.dark ? 0.15 : 0.18);
  const section = { borderTopWidth: stroke.thin, borderTopColor: divider, paddingTop: space.md, gap: space.sm };
  const hasChecklist = Boolean(activeRun.plan?.items?.length);
  const outline = { borderWidth: stroke.thin, borderColor: alphaHex(t.foreground, 0.26),
    borderRadius: radius.medium, maxWidth: "100%" as const };
  const previewButton = primaryPreviewUrl && activeRun.preview?.status !== "failed" && !waitingPermission && !fixRequest ? (
    <View style={outline}>
      <Button theme={theme} size="sm" variant="secondary" icon="ExternalLink" label="打开预览"
        accessibilityLabel="打开预览地址" onPress={() => void handleOpenUrl(primaryPreviewUrl)} />
    </View>
  ) : null;
  const acceptGreen = t.dark ? "#238653" : "#197746";
  const acceptTheme = { ...theme, colors: { ...theme.colors, accent: acceptGreen,
    accentForeground: readableTextColor("#ffffff", acceptGreen) } };

  return (
    <View ref={bindRootRef} style={{ marginVertical: space.xs, padding: space.lg, gap: space.md,
      minWidth: 0, maxWidth: "100%", borderRadius: radius.large, backgroundColor: t.surface1,
      borderWidth: stroke.thin, borderColor: divider }}>
      <View style={{ flexDirection: "row", alignItems: "flex-start", gap: space.sm }}>
        <View style={{ paddingTop: 2 }}><Icon name="Layers" size={19} color={t.success} /></View>
        <View style={{ flex: 1, minWidth: 0, gap: space.xs }}>
          <Text accessibilityRole="header" style={{ color: t.foreground, fontSize: font.title,
            lineHeight: 22, fontWeight: "700", ...(Platform.OS === "web" ? { textWrap: "balance" } : {}) }}>
            {runTitle(activeRun)}
          </Text>
          <Text style={{ color: t.muted, fontSize: font.small, lineHeight: 18, fontVariant: ["tabular-nums"] }}>
            {metaParts.join(" · ")}
          </Text>
        </View>
        <View style={{ alignItems: "flex-end", maxWidth: "42%" }}>
          {waitingAcceptance ? (
            <View style={{ ...row, gap: space.xs, paddingVertical: 3, paddingHorizontal: space.sm,
              borderWidth: stroke.thin, borderRadius: radius.small, borderColor: alphaHex(t.warning, 0.7) }}>
              <Icon name="Clock" size={13} color={t.warning} />
              <Text style={{ color: t.warning, fontSize: font.small, fontWeight: "600" }}>待验收</Text>
            </View>
          ) : (
            <Badge theme={theme} tone={statusBadge.tone} color={toneColor(t, statusBadge.tone)}
              label={canAcceptSafe && isOpsLocal && !overview.impact ? cardModel.status : statusBadge.label} />
          )}
          <Button theme={theme} size="sm" variant="ghost" icon="ExternalLink" label="工作台"
            accessibilityLabel="在软件工厂工作台中查看任务" onPress={() => feed.openOverview(activeRun.id)} />
        </View>
      </View>
      <StageTrack stages={progress.stages} theme={theme} />

      {overview.issue || overview.impact || overview.next ? (
        <View style={{ gap: space.xs }}>
          {overview.issue ? <Text style={{ color: t.statusTones[overview.tone ?? "danger"], fontSize: font.body }}>{overview.issue}</Text> : null}
          {overview.impact ? <Text style={{ color: t.muted, fontSize: font.body }}>{overview.impact}</Text> : null}
          {overview.next ? <Text style={{ color: t.muted, fontSize: font.body }}>{overview.next}</Text> : null}
        </View>
      ) : null}

      {resultSummary ? (
        <Text style={{ color: t.foreground, fontSize: font.body }}>{resultSummary}</Text>
      ) : null}

      {hasChecklist ? (
        <View style={section}>
          <FactoryPlanDisclosure key={waitingAcceptance ? "ready" : "list"} theme={theme} run={activeRun} view="conversation-list" />
        </View>
      ) : null}
      {busy && !changesSubmitting ? (
        <Text accessibilityLiveRegion="polite" style={{ color: t.muted, fontSize: font.body }}>处理中…</Text>
      ) : activeRun.status === "running" && !waitingPermission ? (
        <Text style={{ color: t.muted, fontSize: font.small }}>
          {stall.hint ?? (activeRun.reworkRound > 0 && activeRun.activeSlot === "builder"
            ? "发现了问题，正在修复，暂时不用操作。" : "暂时不用操作。")}
        </Text>
      ) : null}

      {readOnly && !staticPreview ? (
        <Notice
          theme={theme}
          tone="warning"
          message={
            feed.error
              ? `连接已断开（只读模式）：${feed.error}`
              : "正在重新连接工厂主机（当前为只读模式）"
          }
        >
          <Button
            theme={theme}
            size="sm"
            icon="RefreshCw"
            label="刷新"
            onPress={() => void feed.refresh()}
          />
        </Notice>
      ) : null}

      {errorMessage ? (
        <Notice theme={theme} tone="danger" message={errorMessage}>
          <Button
            theme={theme}
            size="sm"
            variant="ghost"
            label="关闭"
            onPress={handleDismissError}
          />
        </Notice>
      ) : null}

      {changesSubmitting && !(changesOpen && canRequestChanges) ? (
        <Notice theme={theme} tone="info" message="提交中…" />
      ) : null}

      {changesReceipt ? <Notice theme={theme} tone="success" message={changesReceipt} /> : null}

      {actionNotice ? (
        <Text style={{ color: t.success, fontSize: font.small, fontWeight: "600" }}>
          {actionNotice}
        </Text>
      ) : null}

      {prUi.showRemoteRecoveryBanner || prUi.showPrStatusBar ? (
        <CompactSection theme={theme} tone={prUi.showRemoteRecoveryBanner || prUi.closed ? "warning" : "default"}>
          {prUi.showRemoteRecoveryBanner ? (
            <>
              <Text style={{ color: t.foreground, fontSize: font.small, fontWeight: "600" }}>
                远端 PR 漂移 / 对账暂停
              </Text>
              <Text style={{ color: t.muted, fontSize: 11 }}>
                {prUi.allPrsKnown
                  ? "请先在对应工作树拉取远端提交。同步 HEAD 后须重新检查与复核。"
                  : "尚未确认全部 PR 编号，请先恢复任务以核对远端状态。"}
              </Text>
            </>
          ) : (
            <>
              <Text style={{ color: t.foreground, fontSize: font.small }}>{prUi.statusSummary}</Text>
              {activeRun.delivery?.prCheckedAt ? (
                <Text style={{ color: t.muted, fontSize: 11 }}>
                  上次同步：{activeRun.delivery.prCheckedAt.replace("T", " ").slice(0, 19)}
                </Text>
              ) : null}
            </>
          )}
          {!staticPreview ? <View style={row}>
            <Button theme={theme} size="sm" variant="secondary" label="刷新 PR 状态"
              disabled={lifecycleDisabled || !prUi.hasLinkedPr} onPress={() => void handleSyncPrStatus()} />
            {prUi.showRemoteRecoveryBanner && prUi.allPrsKnown ? (
              <Button theme={theme} size="sm" variant="secondary" label="同步远端 HEAD"
                disabled={lifecycleDisabled} onPress={() => void handleSyncRemoteHead()} />
            ) : null}
            {prUi.allPrsKnown ? (
              <Button theme={theme} size="sm" variant={prUi.showPrStatusBar && prUi.merged ? "primary" : "secondary"}
                label="确认外部已合并" disabled={lifecycleDisabled}
                onPress={() => void handleCloseExternalPr("merged")} />
            ) : null}
            {prUi.allPrsKnown && (prUi.showRemoteRecoveryBanner || prUi.closed) ? (
              <Button theme={theme} size="sm" variant="secondary" label="确认外部已关闭"
                disabled={lifecycleDisabled} onPress={() => void handleCloseExternalPr("closed")} />
            ) : null}
          </View> : null}
        </CompactSection>
      ) : null}

      <View style={section}>
        <View style={{ ...row, justifyContent: "space-between" }}>
          <View style={{ ...row, flexShrink: 1 }}>
            {stats.totalChecks > 0 ? (
              <View style={row}>
                {hasFailedCheck ? <Icon name="AlertTriangle" size={16} color={t.danger} />
                  : <SuccessMark tokens={t} size={16} />}
                <Text style={{ color: hasFailedCheck ? t.danger : t.foreground, fontSize: font.body, fontWeight: "600" }}>
                  {hasFailedCheck ? `检查 ${stats.checkBadgeLabel}` : stats.totalTestsPassed
                    ? `${stats.totalTestsPassed.toLocaleString("en-US")} 项测试通过` : `${stats.checksPassed} 项检查通过`}
                </Text>
              </View>
            ) : showPendingEvidence && !isOpsLocal ? <Text style={{ color: t.muted, fontSize: font.small }}>未跑检查</Text> : null}
            {!isOpsLocal && (stats.fileCount > 0 || activeRun.diffStats || showPendingEvidence) ? (
              <View style={{ ...row, borderLeftWidth: stats.totalChecks ? stroke.thin : 0, borderLeftColor: divider,
                paddingLeft: stats.totalChecks ? space.md : 0 }}>
                <Text style={{ color: t.foreground, fontSize: font.body }}>
                  {stats.fileCount || activeRun.diffStats ? `${stats.fileCount} 个文件` : activeRun.build ? "0 文件改动" : "待产出改动"}
                </Text>
                {activeRun.diffStats ? <>
                  <Text style={{ color: t.success, fontSize: font.body }}>+{stats.insertions}</Text>
                  <Text style={{ color: t.danger, fontSize: font.body }}>−{stats.deletions}</Text>
                </> : null}
              </View>
            ) : null}
            {isReviewReady && activeRun.preview?.status === "failed" && cardModel.status !== statusBadge.label ?
              <Badge theme={theme} tone={delivery ? progress.tone : reviewReadiness(activeRun).tone} label={cardModel.status} /> : null}
          </View>
          <Pressable accessibilityRole="button" accessibilityState={{ expanded: evidenceOpen }}
            onPress={() => { setEvidenceOpen(!evidenceOpen); setAllChecksOpen(false); }}
            style={{ flexDirection: "row", alignItems: "center", minHeight: 32, gap: space.xs, marginLeft: "auto" }}>
            <Text style={{ color: hasFailedCheck ? t.danger : t.muted, fontSize: font.small }}>
              {evidenceOpen ? "收起技术详情" : hasFailedCheck ? `查看失败原因（${failedChecks.length}）` : "技术详情"}
            </Text>
            <Icon name={evidenceOpen ? "ChevronUp" : "ChevronDown"} size={15} color={t.muted} />
          </Pressable>
        </View>
        {prLinks.size ? <View style={row}>
            {[...prLinks].map(([url, label]) => (
              <Button
                key={url}
                theme={theme}
                size="sm"
                variant="ghost"
                icon="ExternalLink"
                label={label}
                accessibilityLabel="打开 PR 页面"
                onPress={() => void handleOpenUrl(url)}
              />
            ))}
        </View> : null}

        {isReviewReady && isOpsLocal && canAcceptSafe ? (
          <Text style={{ color: t.muted, fontSize: font.small, lineHeight: 18 }}>
            {cardModel.detail}
          </Text>
        ) : null}

        {repoPreviewLinks.length > 1 ? (
          <View style={{ ...row, gap: space.xs }}>
            {repoPreviewLinks.map((item) => (
              <Button
                key={item.id}
                theme={theme}
                size="sm"
                variant="ghost"
                icon="ExternalLink"
                label={`${item.name} 预览`}
                onPress={() => void handleOpenUrl(item.url)}
              />
            ))}
          </View>
        ) : !primaryPreviewUrl && !isTerminal && activeRun.preview ? (
          <Text style={{ color: t.muted, fontSize: 11 }}>
            {`预览状态：${acceptance.previewState.note}`}
          </Text>
        ) : null}

        {!evidenceOpen && evidenceCounts.length > 0 ? (
          <Text style={{ color: t.muted, fontSize: 11 }}>
            {evidenceCounts.join(" · ")}
          </Text>
        ) : null}

        {evidenceOpen ? (
          <View style={{ gap: space.xs }}>
            <Text style={{ color: t.muted, fontSize: font.small }}>
              {[HUMAN_EXECUTION_KIND_LABELS[activeRun.executionKind], activeRun.stopAt ? FACTORY_STOP_AT_LABELS[activeRun.stopAt] : null,
                progressSubtitle].filter(Boolean).join(" · ")}
            </Text>
            <FactoryPlanDisclosure theme={theme} run={activeRun} view="details" summaryVisible={canApprovePlan && Boolean(planBrief)} />
            <DispatchHistory key={activeRun.id} run={activeRun} theme={theme} />
          </View>
        ) : null}
        {hasEvidenceDetails && evidenceOpen ? (
          <View
            style={{
              borderTopWidth: stroke.thin,
              borderTopColor: divider,
              paddingTop: space.sm,
              gap: space.sm,
            }}
          >
            {distinctTechnicalIssue ? <Text selectable style={{ color: t.foreground, fontSize: font.body }}>{distinctTechnicalIssue}</Text> : null}
            {displayChecks.length > 0 ? (
              <View style={{ gap: 4 }}>
                <Text style={{ color: t.muted, fontSize: 11, fontWeight: "600" }}>
                  {`当前检查（${displayChecks.length}/${checkCount}）`}
                </Text>
                {displayChecks.map((check) => {
                  const issue = getCheckIssue(check);
                  const logUrl = safeUrl(check.logUrl);
                  const repoId = check.repoId?.trim();
                  const repoName = check.repoName?.trim() ||
                    activeRun.repos.find((repo) => repo.projectId === repoId)?.alias ||
                    repoId || (multiRepo ? null : activeRun.projectName);
                  const command = repoName ? `[${repoName}] ${check.command}` : check.command;
                  const result = issue ?? (typeof check.passed === "number" ? `${check.passed}✓` : "通过");
                  return (
                    <View
                      key={check.id}
                      style={{
                        flexDirection: "row",
                        alignItems: "center",
                        justifyContent: "space-between",
                        gap: space.sm,
                      }}
                    >
                      <View
                        style={{
                          flexDirection: "row",
                          alignItems: "center",
                          gap: 4,
                          flex: 1,
                          minWidth: 0,
                        }}
                      >
                        <Icon
                          name={issue ? "X" : "Check"}
                          size={12}
                          color={issue ? t.danger : t.success}
                        />
                        <Text
                          accessibilityLabel={command}
                          numberOfLines={2}
                          style={{
                            color: t.foreground,
                            fontFamily: MONO_FONT,
                            fontSize: 11,
                            flex: 1,
                          }}
                        >
                          {command}
                        </Text>
                      </View>
                      <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs }}>
                        <Text
                          style={{
                            color: issue ? t.danger : t.muted,
                            fontSize: 11,
                            fontVariant: ["tabular-nums"],
                          }}
                        >
                          {`${result} · ${formatDurationMs(check.durationMs)}`}
                        </Text>
                        {logUrl ? (
                          <Pressable
                            accessibilityRole="link"
                            accessibilityLabel={`打开日志：${command}`}
                            onPress={() => void handleOpenUrl(logUrl)}
                          >
                            <Text style={{ color: t.accent, fontSize: 11, fontWeight: "600" }}>
                              日志 ↗
                            </Text>
                          </Pressable>
                        ) : null}
                      </View>
                    </View>
                  );
                })}
                {checkCount > DEFAULT_CHECK_LIMIT ? (
                  <Button
                    theme={theme}
                    size="sm"
                    variant="ghost"
                    icon={allChecksOpen ? "ChevronUp" : "ChevronDown"}
                    label={allChecksOpen ? "收起更多检查" : `展开更多检查（${checkCount - DEFAULT_CHECK_LIMIT}）`}
                    expanded={allChecksOpen}
                    onPress={() => setAllChecksOpen((prev) => !prev)}
                  />
                ) : null}
              </View>
            ) : null}

            {branchShort ? <Text style={{ color: t.muted, fontSize: font.small }}>分支：{activeRun.branch}</Text> : null}
            {distinctBuild ? (
              <View style={{ gap: 2 }}>
                <Text style={{ color: t.muted, fontSize: 11, fontWeight: "600" }}>
                  编码摘要
                </Text>
                <Text selectable style={{ color: t.foreground, fontSize: font.small, lineHeight: 18 }}>
                  {distinctBuild}
                </Text>
              </View>
            ) : null}

            {distinctReview ? (
              <View style={{ gap: 2 }}>
                <Text style={{ color: t.muted, fontSize: 11, fontWeight: "600" }}>
                  独立复核
                </Text>
                <Text selectable style={{ color: t.foreground, fontSize: font.small, lineHeight: 18 }}>
                  {distinctReview}
                </Text>
              </View>
            ) : null}

            {displayFiles.length > 0 ? (
              <View style={{ gap: 3 }}>
                <Text style={{ color: t.muted, fontSize: 11, fontWeight: "600" }}>
                  {`变更文件（显示 ${displayFiles.length}/${stats.fileCount || displayFiles.length}）`}
                </Text>
                {displayFiles.map((file) => (
                  <View
                    key={file.path}
                    style={{
                      flexDirection: "row",
                      alignItems: "center",
                      justifyContent: "space-between",
                      gap: space.sm,
                    }}
                  >
                    <Text
                      numberOfLines={1}
                      style={{
                        color: t.foreground,
                        fontFamily: MONO_FONT,
                        fontSize: 11,
                        flex: 1,
                      }}
                    >
                      {`${file.status} ${file.path}`}
                    </Text>
                    <Text
                      style={{
                        color: t.muted,
                        fontFamily: MONO_FONT,
                        fontSize: 11,
                        fontVariant: ["tabular-nums"],
                      }}
                    >
                      {`+${file.insertions}/-${file.deletions}`}
                    </Text>
                  </View>
                ))}
              </View>
            ) : null}

            {acceptance.unverified.length > 0 ? (
              <View style={{ gap: 2 }}>
                <Text style={{ color: t.warning, fontSize: 11, fontWeight: "600" }}>
                  {`待人工核对（${acceptance.unverified.length}）`}
                </Text>
                {acceptance.unverified.map((item, idx) => (
                  <Text
                    key={`${idx}:${item}`}
                    selectable
                    style={{ color: t.foreground, fontSize: font.small, lineHeight: 18 }}
                  >
                    {`· ${item}`}
                  </Text>
                ))}
              </View>
            ) : null}

            {acceptance.advisories.length > 0 ? (
              <View style={{ gap: 2 }}>
                <Text style={{ color: t.muted, fontSize: 11, fontWeight: "600" }}>
                  {`可选建议（${acceptance.advisories.length}）`}
                </Text>
                {acceptance.advisories.map((item, idx) => (
                  <Text
                    key={`${idx}:${item}`}
                    selectable
                    style={{ color: t.muted, fontSize: font.small, lineHeight: 18 }}
                  >
                    {`· ${item}`}
                  </Text>
                ))}
              </View>
            ) : null}

            {activeRun.review?.scopeNotes?.length ? (
              <View style={{ gap: 2 }}>
                <Text style={{ color: t.muted, fontSize: 11, fontWeight: "600" }}>后续与范围说明</Text>
                {activeRun.review?.scopeNotes.map((note, idx) => (
                  <Text key={idx} selectable style={{ color: t.muted, fontSize: font.small, lineHeight: 18 }}>
                    {note.kind === "later-stage" ? "后续核验" : "约定范围外"} · {note.detail}
                  </Text>
                ))}
              </View>
            ) : null}
            {activeRun.confirmedConstraints.length > 0 ? (
              <View style={{ gap: 2 }}>
                <Text style={{ color: t.muted, fontSize: 11, fontWeight: "600" }}>
                  已确认约束
                </Text>
                <Text selectable style={{ color: t.muted, fontSize: 11, lineHeight: 17 }}>
                  {activeRun.confirmedConstraints.join(" · ")}
                </Text>
              </View>
            ) : null}
          </View>
        ) : null}
      </View>

      {acceptance.blockers.length > 0 ? (
        <CompactSection theme={theme} tone="danger">
          <Text style={{ color: t.danger, fontSize: font.small, fontWeight: "700" }}>
            {`阻断项（${acceptance.blockers.length}）`}
          </Text>
          {acceptance.blockers.map((blocker, idx) => (
            <View
              key={`${idx}:${blocker}`}
              style={{ flexDirection: "row", alignItems: "flex-start", gap: space.xs }}
            >
              <Icon name="AlertTriangle" size={13} color={t.danger} />
              <Text
                selectable
                style={{ color: t.foreground, fontSize: font.small, lineHeight: 18, flex: 1 }}
              >
                {blocker}
              </Text>
            </View>
          ))}
        </CompactSection>
      ) : null}

      {canApprovePlan && planBrief && activeRun.plan ? (
        <CompactSection theme={theme} tone="warning">
          <View style={{ ...row, justifyContent: "space-between" }}>
            <View style={{ ...row, gap: space.xs, flexGrow: 1, flexShrink: 1, minWidth: 0 }}>
              <Text style={{ color: t.foreground, fontSize: font.small, fontWeight: "700" }}>
                请确认方案
              </Text>
              <Badge
                theme={theme}
                tone={planBrief.riskBadge.tone}
                label={planBrief.riskBadge.label}
              />
              {planBrief.impactLabel ? (
                <Text numberOfLines={1} style={{ color: t.muted, fontSize: 11, flexShrink: 1 }}>
                  {planBrief.impactLabel}
                </Text>
              ) : null}
            </View>

            <View style={{ ...row, gap: space.xs, flexShrink: 1, maxWidth: "100%" }}>
              {planBrief.hasSuggestions ? (
                <Button
                  theme={theme}
                  size="sm"
                  variant="ghost"
                  label="选推荐项"
                  disabled={actionsDisabled}
                  onPress={() => {
                    setAnswers((prev) => ({ ...prev, ...planBrief.suggestedAnswers }));
                    setCustomInputs({});
                  }}
                />
              ) : null}
            </View>
          </View>

          <Text style={{ color: t.foreground, fontSize: font.body, lineHeight: 21 }}>{activeRun.plan.summary}</Text>
          {planBrief.compactQuestions.map((question) => {
            const currentAnswer = answers[question.id] ?? "";
            const hasOptions = question.options.length > 0;
            const customOpen = Boolean(customInputs[question.id]);
            const showInput = !hasOptions || customOpen;
            return (
              <View
                key={question.id}
                style={{
                  borderTopWidth: stroke.thin,
                  borderTopColor: t.border,
                  paddingTop: space.sm,
                  gap: space.xs,
                }}
              >
                <View style={{ flexDirection: "row", alignItems: "flex-start", gap: space.xs }}>
                  <Icon
                    name={currentAnswer.trim().length > 0 ? "CheckCircle2" : "CircleHelp"}
                    size={14}
                    color={currentAnswer.trim().length > 0 ? t.success : t.muted}
                  />
                  <Text
                    style={{
                      color: t.foreground,
                      fontSize: font.small,
                      fontWeight: "600",
                      flex: 1,
                      lineHeight: 18,
                    }}
                  >
                    {question.prompt}
                  </Text>
                </View>

                {question.tradeoff ? (
                  <Text style={{ color: t.muted, fontSize: 11, lineHeight: 16 }}>
                    {question.tradeoff}
                  </Text>
                ) : null}

                {hasOptions ? (
                  <View style={row}>
                    {question.options.map((opt) => {
                      const selected = currentAnswer === opt.value;
                      return (
                        <Button
                          key={opt.value}
                          theme={theme}
                          size="sm"
                          variant="secondary"
                          selected={selected}
                          disabled={actionsDisabled}
                          label={opt.isRecommended ? `${opt.label} · 推荐` : opt.label}
                          onPress={() => {
                            setAnswers((prev) => ({ ...prev, [question.id]: opt.value }));
                            setCustomInputs((prev) => ({ ...prev, [question.id]: false }));
                          }}
                        />
                      );
                    })}
                    <Button
                      theme={theme}
                      size="sm"
                      variant="ghost"
                      selected={customOpen}
                      disabled={actionsDisabled}
                      label="其他"
                      onPress={() => {
                        setCustomInputs((prev) => ({
                          ...prev,
                          [question.id]: !prev[question.id],
                        }));
                      }}
                    />
                  </View>
                ) : null}

                {showInput ? (
                  <TextInput
                    accessibilityLabel={question.prompt}
                    value={currentAnswer}
                    onChangeText={(value) =>
                      setAnswers((prev) => ({ ...prev, [question.id]: value }))
                    }
                    placeholder="输入你的决定…"
                    placeholderTextColor={t.muted}
                    editable={!actionsDisabled}
                    style={fieldStyle(theme)}
                  />
                ) : null}
              </View>
            );
          })}

          <TextInput
            accessibilityLabel="方案补充说明"
            value={planNote}
            onChangeText={setPlanNote}
            placeholder="可选补充约束或说明（最多 200 字）…"
            placeholderTextColor={t.muted}
            maxLength={MAX_FEEDBACK_LENGTH}
            editable={!actionsDisabled}
            style={fieldStyle(theme)}
          />
          {trimmedPlanNote.length > 0 ? (
            <Text
              style={{
                color: planNoteTooLong ? t.danger : t.muted,
                fontSize: 11,
                fontVariant: ["tabular-nums"],
              }}
            >
              {planNoteTooLong
                ? `补充说明超出字数限制（${trimmedPlanNote.length}/${MAX_FEEDBACK_LENGTH}）`
                : `${trimmedPlanNote.length}/${MAX_FEEDBACK_LENGTH}`}
            </Text>
          ) : null}

          <View style={row}>
            <Button
              theme={theme}
              size="sm"
              variant="primary"
              icon="Play"
              busy={pendingAction === "approve"}
              disabled={actionsDisabled || unansweredCount > 0 || planNoteTooLong}
              label={
                pendingAction === "approve"
                  ? "启动中…"
                  : unansweredCount > 0
                    ? `请先回答 ${unansweredCount} 题`
                    : "批准并开始"
              }
              onPress={() => void handleApprovePlan()}
            />
            {canRevisePlan ? (
              <Button
                theme={theme}
                size="sm"
                variant="secondary"
                icon="MessageSquare"
                expanded={reviseOpen}
                disabled={actionsDisabled}
                label={reviseOpen ? "收起调整" : "提出调整"}
                onPress={() => setReviseOpen((prev) => !prev)}
              />
            ) : null}
          </View>
        </CompactSection>
      ) : null}

      {reviseOpen && canRevisePlan ? (
        <CompactSection theme={theme}>
          <View style={{ ...row, justifyContent: "space-between" }}>
            <Text style={{ color: t.foreground, fontSize: font.small, fontWeight: "600" }}>
              调整规划方案
            </Text>
            <Text
              style={{
                color: reviseTooLong ? t.danger : t.muted,
                fontSize: 11,
                fontVariant: ["tabular-nums"],
              }}
            >
              {`${trimmedRevise.length}/${MAX_FEEDBACK_LENGTH}`}
            </Text>
          </View>
          <TextInput
            accessibilityLabel="方案调整意见"
            value={reviseFeedback}
            onChangeText={setReviseFeedback}
            placeholder="说明希望修改的范围、约束或取舍（最多 200 字）…"
            placeholderTextColor={t.muted}
            maxLength={MAX_FEEDBACK_LENGTH}
            multiline
            editable={!actionsDisabled}
            style={fieldStyle(theme)}
          />
          {reviseTooLong ? (
            <Text style={{ color: t.danger, fontSize: 11 }}>
              {`方案调整意见最多 ${MAX_FEEDBACK_LENGTH} 字`}
            </Text>
          ) : null}
          <View style={row}>
            <Button
              theme={theme}
              size="sm"
              variant="primary"
              icon="Check"
              busy={pendingAction === "revise"}
              disabled={actionsDisabled || trimmedRevise.length === 0 || reviseTooLong}
              label={pendingAction === "revise" ? "提交中…" : "提交重规划"}
              onPress={() => void handleRevisePlan()}
            />
            <Button
              theme={theme}
              size="sm"
              variant="ghost"
              label="取消"
              disabled={busy}
              onPress={() => setReviseOpen(false)}
            />
          </View>
        </CompactSection>
      ) : null}

      {changesOpen && canRequestChanges ? (
        <CompactSection theme={theme}>
          <View style={{ ...row, justifyContent: "space-between" }}>
            <Text style={{ color: t.foreground, fontSize: font.small, fontWeight: "600" }}>
              {canReworkInReview ? "提交返工反馈" : "运行中需求变更"}
            </Text>
            <Text
              style={{
                color: changesTooLong ? t.danger : t.muted,
                fontSize: 11,
                fontVariant: ["tabular-nums"],
              }}
            >
              {`${trimmedChanges.length}/${MAX_FEEDBACK_LENGTH}`}
            </Text>
          </View>

          {canReworkInReview && acceptance.advisories.length > 0 ? (
            <View style={{ gap: space.xs }}>
              <Text style={{ color: t.muted, fontSize: 11 }}>
                可勾选一并处理的复核建议：
              </Text>
              <View style={row}>
                {acceptance.advisories.map((item) => {
                  const selected = validSelectedAdvisories.includes(item);
                  return (
                    <Button
                      key={item}
                      theme={theme}
                      size="sm"
                      variant="secondary"
                      selected={selected}
                      disabled={actionsDisabled}
                      label={item}
                      onPress={() => toggleAdvisory(item)}
                    />
                  );
                })}
              </View>
            </View>
          ) : null}

          <Text style={{ color: t.muted, fontSize: 12 }}>
            范围变更每行一项，如「新增：验收条件」「取消 M2」「替代 M1 新条件」「替代 目标 新目标」。普通反馈用于修复。
          </Text>
          {activeRun.confirmedConstraints.map((constraint, index) => (
            <Text key={index} selectable style={{ color: t.muted }}>C{index + 1} · {constraint}</Text>
          ))}
          <TextInput
            accessibilityLabel={canReworkInReview ? "返工反馈说明" : "运行中变更说明"}
            value={changesFeedback}
            onChangeText={editChangesFeedback}
            placeholder={
              canReworkInReview
                ? "填写需要修复或调整的具体要求（最多 200 字）…"
                : "填写需要追加或调整的需求说明（最多 200 字）…"
            }
            placeholderTextColor={t.muted}
            maxLength={MAX_FEEDBACK_LENGTH}
            multiline
            editable={!actionsDisabled}
            style={fieldStyle(theme)}
          />
          {changesTooLong ? (
            <Text style={{ color: t.danger, fontSize: 11 }}>
              {`反馈最多 ${MAX_FEEDBACK_LENGTH} 字`}
            </Text>
          ) : null}

          <View style={row}>
            <Button
              theme={theme}
              size="sm"
              variant="primary"
              icon="RotateCcw"
              busy={pendingAction === "changes"}
              disabled={actionsDisabled || !canSubmitChanges || changesTooLong}
              label={
                pendingAction === "changes"
                  ? "提交中…"
                  : canReworkInReview
                    ? "提交返工"
                    : "提交变更"
              }
              onPress={() => void handleRequestChanges()}
            />
            {clearedDraft || changesFeedback || validSelectedAdvisories.length > 0 ? (
              <Button
                theme={theme}
                size="sm"
                variant="ghost"
                label={clearedDraft ? "撤销清空" : "清空草稿"}
                disabled={actionsDisabled}
                onPress={clearedDraft ? restoreChangesDraft : clearChangesDraft}
              />
            ) : null}
            <Button
              theme={theme}
              size="sm"
              variant="ghost"
              label="取消"
              disabled={busy}
              onPress={() => setActionPanel(null)}
            />
          </View>
        </CompactSection>
      ) : null}

      {!isTerminal && !staticPreview ? (
        <View
          style={{
            borderTopWidth: stroke.thin,
            borderTopColor: divider,
            paddingTop: space.md,
            gap: space.sm,
          }}
        >
          {canAcceptSafe ? (
            <Text style={{ color: t.muted, fontSize: font.small, lineHeight: 18 }}>
              {saveResultHint(activeRun, feed.snapshot?.settings.cleanupWorktreeOnFinish ?? true)}
            </Text>
          ) : activeRun.phase === "review" && !automaticRunning ? (
            <Text style={{ color: t.muted, fontSize: 11 }}>
              {`当前暂不可直接验收：${cardModel.detail}`}
            </Text>
          ) : null}

          <View style={{ ...row, justifyContent: "flex-end" }}>
            {previewButton ? <View style={{ marginRight: "auto", maxWidth: "100%" }}>{previewButton}</View> : null}
            {waitingPermission ? (
              <Button theme={theme} size="sm" variant="primary" label="查看授权请求" disabled={actionsDisabled}
                onPress={() => {
                  if (!actionsDisabled && !feed.openPermission(activeRun.id)) setLocalError("无法打开授权请求，请刷新任务。");
                }} />
            ) : null}
            {fixRequest && canReworkInReview && !changesOpen ? (
              <Button theme={theme} size="sm" variant="primary" label="帮我修好并检查"
                disabled={actionsDisabled} busy={pendingAction === "changes"}
                onPress={() => void runGuardedAction("changes", "提交修改要求失败", () =>
                  submitChanges({ ...versionedRun, feedback: fixRequest }))} />
            ) : null}
            {canRequestChanges && (!waitingPermission || moreOpen) ? (
              <View style={outline}>
                <Button
                  theme={theme}
                  size="sm"
                  variant={
                    canReworkInReview && !fixRequest && acceptance.blockers.length > 0
                      ? "primary"
                      : "secondary"
                  }
                  icon="RotateCcw"
                  expanded={changesOpen}
                  disabled={actionsDisabled}
                  label={
                    changesOpen
                      ? canReworkInReview
                        ? "收起返工"
                        : "收起变更"
                      : canReworkInReview
                        ? "反馈返工"
                        : "变更需求"
                  }
                  onPress={() => setActionPanel(panel => panel === "changes" ? null : "changes")}
                />
              </View>
            ) : null}

            {canRevisePlan && !canApprovePlan ? (
              <Button
                theme={theme}
                size="sm"
                variant="secondary"
                icon="MessageSquare"
                expanded={reviseOpen}
                disabled={actionsDisabled}
                label={reviseOpen ? "收起调整" : "调整方案"}
                onPress={() => setReviseOpen((prev) => !prev)}
              />
            ) : null}

            {canPause ? (
              <Button
                theme={theme}
                size="sm"
                variant="secondary"
                icon="Pause"
                busy={pendingAction === "pause"}
                disabled={actionsDisabled}
                label={pendingAction === "pause" ? "暂停中…" : "暂停"}
                onPress={() => void handleControl("pause")}
              />
            ) : null}

            {canResume ? (
              <Button
                theme={theme}
                size="sm"
                variant="primary"
                icon="Play"
                busy={pendingAction === "resume"}
                disabled={actionsDisabled}
                label={pendingAction === "resume" ? FACTORY_CONTINUE_WAITING
                  : factoryCanPreserveChanges(activeRun) ? "保留改动继续" : FACTORY_CONTINUE_LABEL}
                onPress={() => void handleControl("resume")}
              />
            ) : null}

            {canRetry ? (
              <Button
                theme={theme}
                size="sm"
                variant="primary"
                icon="RotateCcw"
                busy={pendingAction === "retry"}
                disabled={actionsDisabled}
                label={pendingAction === "retry" ? "重试中…" : "重试"}
                onPress={() => void handleControl("retry")}
              />
            ) : null}
            <View style={{ ...row, maxWidth: "100%", justifyContent: "flex-end" }}>
              {confirmSave && canAcceptSafe ? (
                <Button theme={theme} size="sm" variant="ghost" label="取消保存" onPress={() => setActionPanel(null)} />
              ) : null}
              {canAcceptSafe ? (
                <Button
                  theme={acceptTheme}
                  size="sm"
                  variant={acceptance.blockers.length > 0 ? "secondary" : "primary"}
                  icon="Check"
                  busy={pendingAction === "accept"}
                  disabled={actionsDisabled}
                  label={
                    pendingAction === "accept"
                      ? "验收中…"
                      : confirmSave ? "确认保存并关闭预览"
                      : safeMode === "complete-report"
                        ? "验收并归档报告"
                        : "验收（仅保留分支）"
                  }
                  onPress={() => void handleSafeAccept()}
                />
              ) : null}
              <View style={outline}>
                <Button theme={theme} size="sm" label="" icon="Ellipsis" accessibilityLabel="更多操作"
                  disabled={lifecycleDisabled} expanded={moreOpen} onPress={() => setMoreOpen(value => !value)} />
              </View>
            </View>
          </View>
          {moreOpen ? (
            <View style={{ alignSelf: "flex-end" }}>
              <Button theme={theme} size="sm" variant="danger" label="丢弃"
                disabled={lifecycleDisabled || pendingDestructive !== null} onPress={() => armDestructive("discard")} />
            </View>
          ) : null}
        </View>
      ) : isTerminal && (activeRun.delivery || activeRun.completedAt) ? (
        <View
          style={{
            borderTopWidth: stroke.thin,
            borderTopColor: t.border,
            paddingTop: space.sm,
            gap: 2,
          }}
        >
          <View style={{ ...row, justifyContent: "space-between" }}>
            <Text style={{ color: t.muted, fontSize: font.small, flexShrink: 1 }}>
              {activeRun.phase === "done"
                ? activeRun.delivery?.summary || "已结束任务"
                : "任务已放弃"}
            </Text>
            {activeRun.delivery ? (
              <Badge
                theme={theme}
                tone="success"
                label={HUMAN_DELIVERY_LABELS[activeRun.delivery.mode]}
              />
            ) : null}
          </View>
          {activeRun.phase === "done" &&
          activeRun.delivery &&
          (activeRun.delivery.mode === "keep-branch" ||
            activeRun.delivery.mode === "complete-report") ? (
            <Text style={{ color: t.muted, fontSize: 11 }}>
              {buildSafeAcceptReceipt(
                activeRun.delivery,
                activeRun.delivery.mode,
                hasPreviewForRun,
              )}
            </Text>
          ) : null}
          {describeLocalBranchCleanup(activeRun.delivery).map((detail) => (
            <Text key={detail} style={{ color: t.muted, fontSize: 11 }}>{detail}</Text>
          ))}
          {activeRun.completedAt ? (
            <Text style={{ color: t.muted, fontSize: 11 }}>
              {`结束于 ${formatCompactTime(activeRun.completedAt, nowMs)}`}
            </Text>
          ) : null}
        </View>
      ) : null}
      {staticPreview || isTerminal ? <View style={row}>
        {previewButton}
        {!staticPreview ? (
          <>
            <Button theme={theme} size="sm" variant="secondary" label={activeRun.archivedAt ? "恢复归档" : "归档"}
              disabled={lifecycleDisabled} onPress={() => void handleToggleArchive()} />
            <Button theme={theme} size="sm" variant="danger" label="删除记录"
              disabled={lifecycleDisabled || pendingDestructive !== null} onPress={() => armDestructive("delete")} />
          </>
        ) : null}
      </View> : null}
      {pendingDestructive && destructiveTimer.current !== null ? (
        <CompactSection theme={theme} tone="warning">
          <Text style={{ color: t.foreground, fontSize: font.small }}>
            {pendingDestructive === "discard" ? "3 秒后丢弃任务，保留隔离工作树。" : "3 秒后删除任务记录。"}
          </Text>
          <View style={row}>
            <Button theme={theme} size="sm" variant="secondary" label="撤销" disabled={lifecycleDisabled}
              onPress={destructiveHandler(false)} />
            <Button theme={theme} size="sm" variant="danger" label="立即执行" disabled={lifecycleDisabled}
              onPress={destructiveHandler(true)} />
          </View>
        </CompactSection>
      ) : null}
      {hitstop ? <Text style={{ color: t.success, fontSize: font.small }}>{hitstop}</Text> : null}
    </View>
  );
}
