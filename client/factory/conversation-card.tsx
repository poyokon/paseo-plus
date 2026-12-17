import { openExternalUrl, type PluginHostProps } from "@getpaseo/plugin/client";
import { Icon, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import { useMemo, useRef, useState, type ReactNode } from "react";
import { Platform, Pressable, Text, View } from "react-native";
import {
  FACTORY_STOP_AT_LABELS,
  getRunRepos,
  isMultiRepoRun,
  type FactoryCheckRun,
  type FactoryControlAction,
  type FactoryDelivery,
  type FactoryPreview,
  type FactoryRepoTarget,
  type FactoryRun,
} from "../../shared/factory";
import { Badge, Button, Card, Notice, StatusDot, row } from "../ui/primitives";
import { alphaHex, createUiTokens, fieldStyle, font, radius, space, stroke } from "../ui/tokens";
import { conversationCard } from "./conversation-model";
import {
  HUMAN_DELIVERY_LABELS,
  HUMAN_EXECUTION_KIND_LABELS,
  buildAcceptanceProofBrief,
  buildAcceptanceSummary,
  buildArtifactStats,
  buildPlanDecisionBrief,
  buildRunProgress,
  detectRunStall,
  formatCompactTime,
  formatDurationMs,
  isTerminalRun,
  latestProgressLabel,
  runProjectDisplayLabel,
  runStatusBadge,
  runTitle,
  safeUrl,
  type FactoryTone,
  type RunProgressStage,
} from "./model";
import { CompactProgressBar } from "./session-detail";
import { useFactoryClock, useFactoryFeed, type FactoryFeed } from "./store";

export type ConversationCardProps = {
  agentId: string;
  runId: string;
  theme: PluginHostProps["theme"];
};

type SafeDeliveryMode = "keep-branch" | "complete-report";

type CardActionKey =
  | "pause"
  | "resume"
  | "retry"
  | "approve"
  | "revise"
  | "accept"
  | "changes";

const MONO_FONT = Platform.OS === "ios" ? "Menlo" : "monospace";
const MAX_FEEDBACK_LENGTH = 200;

function isCheckFailed(check: FactoryCheckRun): boolean {
  return check.exitCode !== 0 || (typeof check.failed === "number" && check.failed > 0);
}

function parseTimestamp(iso: string | null | undefined): number {
  if (!iso) return 0;
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) ? parsed : 0;
}

function latestCheckRunsByCommand(checkRuns: readonly FactoryCheckRun[]): FactoryCheckRun[] {
  const latestByCommand = new Map<string, { run: FactoryCheckRun; timestamp: number; index: number }>();
  for (let index = 0; index < checkRuns.length; index += 1) {
    const checkRun = checkRuns[index];
    const command = checkRun.command.trim();
    if (!command) continue;
    const key = `${checkRun.repoId ?? ""}::${command}`;
    const timestamp = parseTimestamp(checkRun.at);
    const previous = latestByCommand.get(key);
    if (
      !previous ||
      timestamp > previous.timestamp ||
      (timestamp === previous.timestamp && index > previous.index)
    ) {
      latestByCommand.set(key, { run: checkRun, timestamp, index });
    }
  }
  return [...latestByCommand.values()]
    .sort((left, right) => left.index - right.index)
    .map((entry) => entry.run);
}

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
  if (tone === "success") return t.success;
  if (tone === "warning") return t.warning;
  if (tone === "danger") return t.danger;
  if (tone === "info") return t.accent;
  return t.muted;
}

function stageIconName(stage: RunProgressStage): string {
  if (stage.status === "done") return "CheckCircle2";
  if (stage.status === "active") return "Loader";
  if (stage.status === "waiting") return "Clock";
  if (stage.status === "error") return "AlertTriangle";
  if (stage.status === "canceled") return "XCircle";
  return "Circle";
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

function readyPreviewUrlFromObject(preview: FactoryPreview | null | undefined): string | null {
  if (!preview || preview.status !== "ready") return null;
  return safeUrl(preview.url);
}

function isRunCanceled(run: Pick<FactoryRun, "phase" | "status">): boolean {
  return run.phase === "canceled" || run.status === "canceled";
}

function isRunDone(run: Pick<FactoryRun, "phase" | "status">): boolean {
  return run.phase === "done" || run.status === "done";
}

function resolveRepoPreviewReleased(
  run: FactoryRun,
  repo: FactoryRepoTarget,
): boolean | null {
  if (repo.previewReleased === true || run.delivery?.previewReleased === true) {
    return true;
  }
  const deliveredRepo = run.delivery?.repos?.find(
    (item) => item.projectId === repo.projectId,
  );
  if (typeof deliveredRepo?.previewReleased === "boolean") {
    return deliveredRepo.previewReleased;
  }
  if (typeof run.delivery?.previewReleased === "boolean") {
    return run.delivery.previewReleased;
  }
  return null;
}

function canShowPreviewWithReleaseState(
  done: boolean,
  released: boolean | null,
): boolean {
  if (released === true) return false;
  if (done) return released === false;
  return true;
}

function collectVisibleRepoPreviews(
  run: FactoryRun,
  orderedRepos: readonly FactoryRepoTarget[],
): { id: string; name: string; role: FactoryRepoTarget["role"]; url: string }[] {
  if (isRunCanceled(run)) return [];
  const done = isRunDone(run);
  const items: { id: string; name: string; role: FactoryRepoTarget["role"]; url: string }[] = [];
  for (const repo of orderedRepos) {
    const released = resolveRepoPreviewReleased(run, repo);
    if (!canShowPreviewWithReleaseState(done, released)) continue;
    const url = readyPreviewUrlFromObject(repo.preview);
    if (url) {
      items.push({ id: repo.projectId, name: repo.projectName, role: repo.role, url });
    }
  }
  return items;
}

function resolveVisiblePrimaryPreviewUrl(
  run: FactoryRun,
  visibleRepoPreviews: readonly { role: FactoryRepoTarget["role"]; url: string }[],
): string | null {
  if (isRunCanceled(run)) return null;
  const done = isRunDone(run);
  const runReleased = resolvePreviewReleased(run.delivery);
  if (canShowPreviewWithReleaseState(done, runReleased)) {
    const direct = readyPreviewUrlFromObject(run.preview);
    if (direct) return direct;
  }
  const frontend = visibleRepoPreviews.find((item) => item.role === "frontend");
  if (frontend) return frontend.url;
  return visibleRepoPreviews[0]?.url ?? null;
}

function resolvePreviewReleased(delivery: FactoryDelivery | null | undefined): boolean | null {
  if (!delivery) return null;
  if (typeof delivery.previewReleased === "boolean") {
    return delivery.previewReleased;
  }
  if (
    delivery.repos &&
    delivery.repos.length > 0 &&
    delivery.repos.every((repo) => typeof repo.previewReleased === "boolean")
  ) {
    return delivery.repos.every((repo) => repo.previewReleased === true);
  }
  return null;
}

function buildSafeAcceptReceipt(
  delivery: FactoryDelivery | null | undefined,
  fallbackMode: SafeDeliveryMode,
  hadPreview: boolean,
): string {
  const mode = delivery?.mode ?? fallbackMode;
  const parts: string[] = ["已结束任务"];
  if (mode === "complete-report") {
    parts.push("已归档报告并保留目录");
  } else {
    parts.push(delivery?.worktreeCleaned ? "已保留分支（工作树已清理）" : "已保留分支与工作树");
  }
  const previewReleased = resolvePreviewReleased(delivery);
  if (previewReleased === true) {
    parts.push("已释放预览");
  } else if (previewReleased === false && hadPreview) {
    parts.push("预览未释放");
  } else if (hadPreview) {
    parts.push("预览释放状态待确认");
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
  if (action === "resume") return "恢复";
  return "重试";
}

function controlActionDoneText(action: FactoryControlAction): string {
  if (action === "pause") return "已暂停后台执行";
  if (action === "resume") return "已恢复后台执行";
  return "已触发当前阶段重试";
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

export function ConversationCard({ agentId, runId, theme }: ConversationCardProps) {
  const t = createUiTokens(theme);
  const feed = useFactoryFeed();

  const hasValidIds = agentId.trim().length > 0 && runId.trim().length > 0;
  const run = useMemo(() => {
    if (!hasValidIds) return null;
    return (
      feed.runs.find((item) => item.id === runId && item.originAgentId === agentId) ??
      null
    );
  }, [agentId, feed.runs, hasValidIds, runId]);

  const nowMs = useFactoryClock(run?.status === "running");
  const readOnly = feed.connectionState !== "connected" || Boolean(feed.error);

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

  const contentKey = `${run.id}:${run.requirementRevision}:${planQuestionsSignature(run)}`;
  return (
    <ConversationCardContent
      key={contentKey}
      activeRun={run}
      feed={feed}
      nowMs={nowMs}
      readOnly={readOnly}
      theme={theme}
    />
  );
}

function ConversationCardContent({
  activeRun,
  feed,
  nowMs,
  readOnly,
  theme,
}: {
  activeRun: FactoryRun;
  feed: FactoryFeed;
  nowMs: number;
  readOnly: boolean;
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
  const [changesOpen, setChangesOpen] = useState(false);
  const [changesFeedback, setChangesFeedback] = useState("");
  const [selectedAdvisories, setSelectedAdvisories] = useState<string[]>([]);
  const [evidenceOpen, setEvidenceOpen] = useState(false);
  const [planDetailsOpen, setPlanDetailsOpen] = useState(false);
  const [pendingAction, setPendingAction] = useState<CardActionKey | null>(null);
  const [localError, setLocalError] = useState<string | null>(null);
  const [actionNotice, setActionNotice] = useState<string | null>(null);
  const mountedRef = useRef(true);
  const inFlightRef = useRef(false);
  const bindRootRef = useRef((node: unknown) => {
    mountedRef.current = Boolean(node);
  }).current;
  const cardModel = conversationCard(activeRun);
  const rawStatusBadge = runStatusBadge(activeRun);
  const progress = buildRunProgress(activeRun);
  const stats = buildArtifactStats(activeRun, nowMs);
  const acceptance = buildAcceptanceSummary(activeRun);
  const proofBrief = buildAcceptanceProofBrief(activeRun);
  const latestUniqueChecks = latestCheckRunsByCommand(activeRun.checkRuns);
  const failedUniqueChecks = latestUniqueChecks.filter(isCheckFailed);
  const hasFailedCheck = failedUniqueChecks.length > 0;
  const checkBadgeTone: FactoryTone =
    hasFailedCheck
      ? "danger"
      : latestUniqueChecks.length > 0
        ? "success"
        : "muted";
  const checkBadgeLabel =
    hasFailedCheck
      ? stats.totalTestsFailed > 0
        ? `${stats.totalTestsFailed} ✗`
        : `${failedUniqueChecks.length} ✗`
      : stats.checkBadgeLabel;
  const stall = detectRunStall(activeRun, nowMs);
  const planBrief = activeRun.plan
    ? buildPlanDecisionBrief(activeRun.plan, activeRun.planAnswers)
    : null;
  const multiRepo = isMultiRepoRun(activeRun);
  const orderedRepos = multiRepo ? getRunRepos(activeRun) : [];
  const isTerminal = isTerminalRun(activeRun);
  const isOpsLocal = activeRun.executionKind === "ops-local";
  const merged = isRunMerged(activeRun);
  const storeBusy = feed.isRunBusy(activeRun.id) || feed.busyRunIds.has(activeRun.id);
  const busy = storeBusy || pendingAction !== null;
  const actionsDisabled = readOnly || busy;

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
  const canPause = !isTerminal && activeRun.status === "running";
  const canResume = !isTerminal && activeRun.status === "interrupted";
  const canRetry =
    !isTerminal && (activeRun.status === "failed" || activeRun.status === "interrupted");
  const canAcceptSafe =
    !isTerminal &&
    activeRun.phase === "review" &&
    activeRun.status === "ready" &&
    cardModel.actions.includes("accept");
  const canReworkInReview =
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
  const verdictBadgeTone: FactoryTone = verdictBlocked
    ? "danger"
    : activeRun.phase === "review" && !canAcceptSafe
      ? "warning"
      : proofBrief.proofTone === "ready"
        ? "success"
        : proofBrief.proofTone === "blocked"
          ? "danger"
          : "warning";
  const verdictBadgeLabel =
    verdictBlocked || (activeRun.phase === "review" && !canAcceptSafe)
      ? cardModel.status
      : proofBrief.verdictLabel;
  const verdictProofLine =
    verdictBlocked || (activeRun.phase === "review" && !canAcceptSafe)
      ? cardModel.detail
      : proofBrief.proofLine;
  const statusBadge =
    activeRun.phase === "review" && !canAcceptSafe
      ? { label: cardModel.status, tone: verdictBlocked ? ("danger" as const) : ("warning" as const) }
      : hasFailedCheck && !isTerminal
        ? { label: cardModel.status, tone: "danger" as const }
        : rawStatusBadge;
  const progressSubtitle =
    activeRun.phase === "review" && !canAcceptSafe
      ? cardModel.status
      : latestProgressLabel(activeRun);

  const projectLabel = runProjectDisplayLabel(activeRun);
  const branchShort = activeRun.branch ? activeRun.branch.replace(/^factory\//, "") : null;
  const prUrl = safeUrl(activeRun.delivery?.prUrl ?? activeRun.prUrl ?? null);
  const prNumber = activeRun.delivery?.prNumber ?? activeRun.prNumber ?? null;
  const repoPreviewLinks = multiRepo
    ? collectVisibleRepoPreviews(activeRun, orderedRepos)
    : [];
  const fallbackRepoPreviews = multiRepo
    ? repoPreviewLinks
    : collectVisibleRepoPreviews(
        activeRun,
        [...(activeRun.repos ?? [])].sort((left, right) => left.order - right.order),
      );
  const primaryPreviewUrl = resolveVisiblePrimaryPreviewUrl(activeRun, fallbackRepoPreviews);
  const hasPreviewForRun = Boolean(
    readyPreviewUrlFromObject(activeRun.preview) ||
      activeRun.repos.some((repo) => Boolean(readyPreviewUrlFromObject(repo.preview))),
  );
  const latestChecks = activeRun.checkRuns.slice(-5).reverse();
  const displayFiles = stats.files.slice(0, 8);
  const errorMessage = localError ?? feed.actionError;

  const metaParts = [
    projectLabel,
    HUMAN_EXECUTION_KIND_LABELS[activeRun.executionKind],
    branchShort,
    activeRun.stopAt ? FACTORY_STOP_AT_LABELS[activeRun.stopAt] : null,
    activeRun.requirementRevision > 1 ? `需求 v${activeRun.requirementRevision}` : null,
    stats.teamPulse.elapsedLabel || null,
  ].filter((part): part is string => Boolean(part));

  const evidenceCounts = [
    stats.fileCount > 0 ? `${stats.fileCount} 文件` : null,
    stats.totalChecks > 0 ? `${stats.totalChecks} 检查` : null,
    acceptance.unverified.length > 0 ? `${acceptance.unverified.length} 未验` : null,
    acceptance.advisories.length > 0 ? `${acceptance.advisories.length} 建议` : null,
  ].filter((part): part is string => Boolean(part));

  const hasEvidenceDetails = Boolean(
    activeRun.build?.summary ||
      activeRun.review?.summary ||
      latestChecks.length > 0 ||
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
    if (!mountedRef.current || readOnly || storeBusy || pendingAction !== null || inFlightRef.current) {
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

  async function handleOpenUrl(rawUrl: string | null) {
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
    const ok = await runGuardedAction(
      action,
      `${controlActionLabel(action)}任务失败`,
      () =>
        feed.controlRun({
          runId: activeRun.id,
          expectedRevision: activeRun.revision,
          action,
        }),
    );
    if (ok) {
      setActionNotice(controlActionDoneText(action));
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
    const acceptedBox: { run: FactoryRun | null } = { run: null };
    const ok = await runGuardedAction("accept", "验收提交失败", async () => {
      acceptedBox.run = await feed.acceptRun({
        runId: activeRun.id,
        expectedRevision: activeRun.revision,
        mode: safeMode,
        cleanupWorktree: false,
      });
    });
    if (ok) {
      setChangesOpen(false);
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
    if (!mountedRef.current || !canRequestChanges) return;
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
        feed.requestChanges({
          runId: activeRun.id,
          expectedRevision: activeRun.revision,
          feedback: trimmedChanges,
          selectedAdvisories: validSelectedAdvisories,
        }),
    );
    if (ok) {
      setChangesFeedback("");
      setSelectedAdvisories([]);
      setChangesOpen(false);
      setActionNotice(
        canReworkInReview ? "已提交返工反馈，进入重新修改" : "已提交运行中需求变更",
      );
    }
  }

  function toggleAdvisory(item: string) {
    if (actionsDisabled) return;
    setSelectedAdvisories((prev) =>
      prev.includes(item) ? prev.filter((entry) => entry !== item) : [...prev, item],
    );
  }

  function handleDismissError() {
    setLocalError(null);
    feed.clearActionError();
  }

  const cardTone: FactoryTone =
    activeRun.status === "failed" || acceptance.blockers.length > 0 || hasFailedCheck
      ? "danger"
      : activeRun.phase === "done"
        ? "success"
        : activeRun.status === "needs_input" ||
            activeRun.status === "ready" ||
            activeRun.status === "interrupted"
          ? "warning"
          : activeRun.status === "running"
            ? "info"
            : "muted";

  return (
    <View ref={bindRootRef}>
      <Card
        theme={theme}
        compact
        tone={cardTone}
        style={{
          marginVertical: space.xs,
          borderWidth: stroke.thin,
          borderColor: t.border,
        }}
      >
      <View
        style={{
          ...row,
          alignItems: "flex-start",
          justifyContent: "space-between",
          gap: space.sm,
        }}
      >
        <View style={{ flexGrow: 1, flexShrink: 1, flexBasis: 160, minWidth: 0, gap: 3 }}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs, minWidth: 0 }}>
            <StatusDot theme={theme} tone={statusBadge.tone} size={7} />
            <Text
              numberOfLines={2}
              style={{
                color: t.foreground,
                fontSize: font.body,
                fontWeight: "700",
                flex: 1,
                minWidth: 0,
              }}
            >
              {runTitle(activeRun)}
            </Text>
          </View>
          <Text
            numberOfLines={1}
            style={{
              color: t.muted,
              fontSize: font.small,
              fontVariant: ["tabular-nums"],
            }}
          >
            {metaParts.join(" · ")}
          </Text>
        </View>

        <View style={{ ...row, gap: space.xs, flexShrink: 1, maxWidth: "100%" }}>
          <Badge theme={theme} tone={statusBadge.tone} label={statusBadge.label} />
          <Button
            theme={theme}
            size="sm"
            variant="ghost"
            icon="ExternalLink"
            label="看板"
            accessibilityLabel="在软件工厂看板中查看任务"
            onPress={() => {
              feed.openOverview(activeRun.id);
            }}
          />
        </View>
      </View>

      {readOnly ? (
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

      {activeRun.status === "failed" && activeRun.lastError ? (
        <Notice theme={theme} tone="danger" message={`执行异常：${activeRun.lastError}`} />
      ) : null}

      {stall.stalled && activeRun.status === "running" && stall.hint ? (
        <Notice theme={theme} tone="warning" message={stall.hint} />
      ) : null}

      {actionNotice ? (
        <Text style={{ color: t.success, fontSize: font.small, fontWeight: "600" }}>
          {actionNotice}
        </Text>
      ) : null}

      <CompactSection theme={theme}>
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
            style={{
              color: t.foreground,
              fontSize: font.small,
              fontWeight: "600",
              flex: 1,
              minWidth: 0,
            }}
          >
            {`${progress.label} · ${progressSubtitle}`}
          </Text>
          <Text
            style={{
              color: t.muted,
              fontSize: font.small,
              fontWeight: "600",
              fontVariant: ["tabular-nums"],
            }}
          >
            {`${progress.percent}%`}
          </Text>
        </View>

        <CompactProgressBar
          theme={theme}
          percent={progress.percent}
          tone={progress.tone}
          height={4}
        />

        <View style={{ ...row, gap: space.xs }}>
          {progress.stages.map((stage) => {
            const color = toneColor(t, stage.tone);
            return (
              <View
                key={stage.key}
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 4,
                  paddingHorizontal: space.sm,
                  paddingVertical: 3,
                  borderRadius: radius.small,
                  borderWidth: stroke.thin,
                  borderColor:
                    stage.status === "active" ||
                    stage.status === "waiting" ||
                    stage.status === "error"
                      ? alphaHex(color, 0.45)
                      : t.border,
                  backgroundColor: t.surface1,
                }}
              >
                <Icon name={stageIconName(stage)} size={12} color={color} />
                <Text style={{ color: t.foreground, fontSize: 11, fontWeight: "600" }}>
                  {stage.label}
                </Text>
                <Text style={{ color: stage.status === "pending" ? t.muted : color, fontSize: 11 }}>
                  {stage.detailLabel}
                </Text>
              </View>
            );
          })}
        </View>
      </CompactSection>

      <CompactSection theme={theme}>
        <View style={{ ...row, justifyContent: "space-between" }}>
          <View style={{ ...row, gap: space.xs, flexGrow: 1, flexShrink: 1, flexBasis: 140, minWidth: 0 }}>
            {!isOpsLocal ? (
              <Badge
                theme={theme}
                tone={stats.fileCount > 0 ? "info" : "muted"}
                label={
                  stats.fileCount > 0
                    ? `${stats.fileCount} 文件 (+${stats.insertions}/-${stats.deletions})`
                    : activeRun.build
                      ? "0 文件改动"
                      : "待产出改动"
                }
              />
            ) : (
              <Badge theme={theme} tone="muted" label="本地运维/调研" />
            )}
            <Badge
              theme={theme}
              tone={checkBadgeTone}
              label={
                latestUniqueChecks.length > 0
                  ? `检查 ${checkBadgeLabel}`
                  : "未跑检查"
              }
            />
            {activeRun.review || activeRun.phase === "review" || activeRun.phase === "done" ? (
              <Badge
                theme={theme}
                tone={verdictBadgeTone}
                label={verdictBadgeLabel}
              />
            ) : null}
          </View>

          <View style={{ ...row, gap: space.xs, flexShrink: 1, maxWidth: "100%" }}>
            {primaryPreviewUrl ? (
              <Button
                theme={theme}
                size="sm"
                variant="secondary"
                icon="ExternalLink"
                label="预览"
                accessibilityLabel="打开预览地址"
                onPress={() => void handleOpenUrl(primaryPreviewUrl)}
              />
            ) : null}
            {prUrl ? (
              <Button
                theme={theme}
                size="sm"
                variant="ghost"
                icon="ExternalLink"
                label={prNumber ? `PR #${prNumber}` : "PR"}
                accessibilityLabel="打开 PR 页面"
                onPress={() => void handleOpenUrl(prUrl)}
              />
            ) : null}
            {hasEvidenceDetails ? (
              <Button
                theme={theme}
                size="sm"
                variant="ghost"
                icon={evidenceOpen ? "ChevronUp" : "ChevronDown"}
                label={evidenceOpen ? "收起证据" : "证据明细"}
                expanded={evidenceOpen}
                onPress={() => setEvidenceOpen((prev) => !prev)}
              />
            ) : null}
          </View>
        </View>

        {activeRun.review || activeRun.phase === "review" ? (
          <Text style={{ color: t.muted, fontSize: font.small, lineHeight: 18 }}>
            {verdictProofLine}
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
          <View
            style={{
              borderTopWidth: stroke.thin,
              borderTopColor: t.border,
              paddingTop: space.sm,
              gap: space.sm,
            }}
          >
            {activeRun.build?.summary ? (
              <View style={{ gap: 2 }}>
                <Text style={{ color: t.muted, fontSize: 11, fontWeight: "600" }}>
                  编码摘要
                </Text>
                <Text selectable style={{ color: t.foreground, fontSize: font.small, lineHeight: 18 }}>
                  {activeRun.build.summary}
                </Text>
              </View>
            ) : null}

            {activeRun.review?.summary ? (
              <View style={{ gap: 2 }}>
                <Text style={{ color: t.muted, fontSize: 11, fontWeight: "600" }}>
                  独立复核
                </Text>
                <Text selectable style={{ color: t.foreground, fontSize: font.small, lineHeight: 18 }}>
                  {activeRun.review.summary}
                </Text>
              </View>
            ) : null}

            {latestChecks.length > 0 ? (
              <View style={{ gap: 4 }}>
                <Text style={{ color: t.muted, fontSize: 11, fontWeight: "600" }}>
                  最近验证命令
                </Text>
                {latestChecks.map((check) => {
                  const failed = isCheckFailed(check);
                  const logUrl = safeUrl(check.logUrl);
                  const prefix = check.repoName?.trim() ? `[${check.repoName.trim()}] ` : "";
                  const failedCountLabel =
                    typeof check.failed === "number" && check.failed > 0
                      ? `${check.failed}✗ `
                      : "";
                  const passedCountLabel =
                    !failed && typeof check.passed === "number"
                      ? `${check.passed}✓ `
                      : "";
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
                          name={failed ? "X" : "Check"}
                          size={12}
                          color={failed ? t.danger : t.success}
                        />
                        <Text
                          numberOfLines={1}
                          style={{
                            color: t.foreground,
                            fontFamily: MONO_FONT,
                            fontSize: 11,
                            flex: 1,
                          }}
                        >
                          {`${prefix}${check.command}`}
                        </Text>
                      </View>
                      <View style={{ flexDirection: "row", alignItems: "center", gap: space.xs }}>
                        <Text
                          style={{
                            color: failed ? t.danger : t.muted,
                            fontSize: 11,
                            fontVariant: ["tabular-nums"],
                          }}
                        >
                          {`${failedCountLabel}${passedCountLabel}${formatDurationMs(check.durationMs)}`}
                        </Text>
                        {logUrl ? (
                          <Pressable
                            accessibilityRole="button"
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
      </CompactSection>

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
            <View style={{ ...row, gap: space.xs, flexGrow: 1, flexShrink: 1, flexBasis: 140, minWidth: 0 }}>
              <Text style={{ color: t.foreground, fontSize: font.small, fontWeight: "700" }}>
                方案待拍板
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
              <Button
                theme={theme}
                size="sm"
                variant="ghost"
                icon={planDetailsOpen ? "ChevronUp" : "ChevronDown"}
                label={planDetailsOpen ? "收起步骤" : "方案详情"}
                expanded={planDetailsOpen}
                onPress={() => setPlanDetailsOpen((prev) => !prev)}
              />
            </View>
          </View>

          <Text selectable style={{ color: t.foreground, fontSize: font.small, lineHeight: 19 }}>
            {planBrief.summary}
          </Text>

          {planDetailsOpen ? (
            <View
              style={{
                borderTopWidth: stroke.thin,
                borderTopColor: t.border,
                paddingTop: space.xs,
                gap: space.xs,
              }}
            >
              <Text style={{ color: t.muted, fontSize: 11, fontWeight: "600" }}>
                实施步骤
              </Text>
              {activeRun.plan.steps.map((step, idx) => (
                <Text
                  key={`${idx}:${step}`}
                  style={{ color: t.foreground, fontSize: font.small, lineHeight: 18 }}
                >
                  {`${idx + 1}. ${step}`}
                </Text>
              ))}
              <Text style={{ color: t.muted, fontSize: 11, fontWeight: "600", marginTop: 2 }}>
                验收标准
              </Text>
              {activeRun.plan.acceptance.map((item, idx) => (
                <Text
                  key={`${idx}:${item}`}
                  style={{ color: t.muted, fontSize: font.small, lineHeight: 18 }}
                >
                  {`· ${item}`}
                </Text>
              ))}
            </View>
          ) : null}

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

          <TextInput
            accessibilityLabel={canReworkInReview ? "返工反馈说明" : "运行中变更说明"}
            value={changesFeedback}
            onChangeText={setChangesFeedback}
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
            <Button
              theme={theme}
              size="sm"
              variant="ghost"
              label="取消"
              disabled={busy}
              onPress={() => setChangesOpen(false)}
            />
          </View>
        </CompactSection>
      ) : null}

      {!isTerminal ? (
        <View
          style={{
            borderTopWidth: stroke.thin,
            borderTopColor: t.border,
            paddingTop: space.sm,
            gap: space.xs,
          }}
        >
          {canAcceptSafe ? (
            <Text style={{ color: t.muted, fontSize: 11 }}>
              {safeMode === "complete-report"
                ? hasPreviewForRun
                  ? "验收后将结束任务、归档报告并保留目录，同时释放当前预览。"
                  : "验收后将结束任务、归档报告并保留目录（若有预览将一并释放）。"
                : hasPreviewForRun
                  ? "验收后将结束任务、如有改动会本地提交到隔离分支并保留分支与工作树（不合并、不推送），同时释放当前预览。"
                  : "验收后将结束任务、如有改动会本地提交到隔离分支并保留分支与工作树（不合并、不推送；若有预览将一并释放）。"}
            </Text>
          ) : activeRun.phase === "review" ? (
            <Text style={{ color: t.muted, fontSize: 11 }}>
              {`当前暂不可直接验收：${cardModel.detail}`}
            </Text>
          ) : null}

          <View style={row}>
            {canAcceptSafe ? (
              <Button
                theme={theme}
                size="sm"
                variant={acceptance.blockers.length > 0 ? "secondary" : "primary"}
                icon="Check"
                busy={pendingAction === "accept"}
                disabled={actionsDisabled}
                label={
                  pendingAction === "accept"
                    ? "验收中…"
                    : safeMode === "complete-report"
                      ? "验收并归档报告"
                      : "验收（仅保留分支）"
                }
                onPress={() => void handleSafeAccept()}
              />
            ) : null}

            {canRequestChanges ? (
              <Button
                theme={theme}
                size="sm"
                variant={
                  canReworkInReview && acceptance.blockers.length > 0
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
                onPress={() => setChangesOpen((prev) => !prev)}
              />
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
                label={pendingAction === "resume" ? "恢复中…" : "恢复"}
                onPress={() => void handleControl("resume")}
              />
            ) : null}

            {canRetry ? (
              <Button
                theme={theme}
                size="sm"
                variant={canResume ? "secondary" : "primary"}
                icon="RotateCcw"
                busy={pendingAction === "retry"}
                disabled={actionsDisabled}
                label={pendingAction === "retry" ? "重试中…" : "重试"}
                onPress={() => void handleControl("retry")}
              />
            ) : null}
          </View>
        </View>
      ) : (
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
          {activeRun.completedAt ? (
            <Text style={{ color: t.muted, fontSize: 11 }}>
              {`结束于 ${formatCompactTime(activeRun.completedAt, nowMs)}`}
            </Text>
          ) : null}
        </View>
      )}
      </Card>
    </View>
  );
}
