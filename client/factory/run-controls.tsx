import { issueReport } from "../../shared/factory-report";
import { fieldStyle, font } from "../ui/tokens";
import { ConfirmBar } from "../ui/primitives";
import { useRpc, type PluginHostProps } from "@getpaseo/plugin/client";
import { TextInput } from "@getpaseo/plugin/client/ui";
import { useRef, useState } from "react";
import { View } from "react-native";
import {
  FACTORY_ROLE_LABELS, FACTORY_STAGE_META, factoryControlRunRpc, factoryManageRpc,
  manualCompleteTarget, mergeConfirmation, reviewRetryRound,
  type FactoryControlRunInput, type FactoryRun,
} from "../../shared/factory";
import {
  buildDecisionBrief, controlActionKinds, FACTORY_COPY, formatRunElapsed, stageTitle,
} from "./model";
import { useFactoryClock, useFactoryFeed } from "./store";
import {
  FactoryButton, FactoryFactRow, FactoryFormattedText, FactoryGhostButton,
  factoryReadOnly, factoryStyles, FactoryTag, FactoryText, toneColor, useFactoryToast,
  type FactoryTheme,
} from "./ui";

export type Surface = Pick<PluginHostProps, "theme" | "layout">;

export type Operation = {
  action: string;
  label: string;
  hint?: string;
  progress: string;
  success: string;
  icon?: string;
  variant?: "primary" | "danger";
  size?: "default" | "sm";
  confirm?: string;
};

export function inputStyle(theme: FactoryTheme) {
  return { ...fieldStyle(theme), fontSize: theme.fontSize?.base ?? font.body };
}

export const terminate = {
  action: "cancel", label: FACTORY_COPY.cancel, icon: "XCircle", variant: "danger",
  progress: "正在终止…", success: "已终止任务",
  confirm: "终止任务后无法恢复这条流水线，已执行的操作不会撤销。",
} as const;

export const retryWarning = (run: FactoryRun) => reviewRetryRound(run)
  ? "请核对上一轮推送、PR 和评审结果。仅在已确认没有未决提交且可以安全重试时继续。"
  : "将重新执行当前阶段，可能重复写入或触发外部操作。请先核对上次执行结果。";

export function useFactoryAction() {
  const [pendingAction, setPendingAction] = useState<string | null>(null);
  const lock = useRef(false);
  const toast = useFactoryToast();
  const feed = useFactoryFeed();

  async function submit(
    action: string,
    success: string,
    request: () => Promise<{ run: FactoryRun }>,
    onSuccess?: (run: FactoryRun) => void,
  ) {
    if (lock.current || factoryReadOnly(feed)) return;
    lock.current = true;
    setPendingAction(action);
    try {
      const result = await request();
      feed.applyRun(result.run);
      onSuccess?.(result.run);
      toast.success(success);
    } catch (error) {
      void feed.refreshFactoryFeed();
      toast.error(error instanceof Error ? error.message.replaceAll("门禁", "确认节点") : String(error));
    } finally {
      lock.current = false;
      setPendingAction(null);
    }
  }

  return { pendingAction, submit };
}

export function ActionBar<A extends string>({
  theme, operations, disabled, onAction, pendingAction, confirming, onConfirming,
}: {
  theme: FactoryTheme;
  operations: (Operation & { action: A })[];
  disabled: boolean;
  onAction(action: A, success: string): void;
  pendingAction: string | null;
  confirming?: A | null;
  onConfirming?: (action: A | null) => void;
}) {
  const [localConfirming, setLocalConfirming] = useState<A | null>(null);
  const controlled = onConfirming !== undefined;
  const activeConfirming = controlled ? (confirming ?? null) : localConfirming;
  const setConfirming = controlled ? onConfirming : setLocalConfirming;
  const selected = operations.find(item => item.action === activeConfirming);
  const anyConfirming = activeConfirming !== null;
  if (!operations.length) return null;
  return (
    <View style={factoryStyles.stack}>
      <View style={factoryStyles.row}>
        {operations.map(item => (
          <FactoryButton
            key={item.action}
            theme={theme}
            icon={item.icon}
            variant={item.variant}
            hint={item.hint}
            size={item.size}
            disabled={disabled || anyConfirming}
            label={pendingAction === item.action ? item.progress : item.label}
            onPress={() => item.confirm ? setConfirming(item.action) : onAction(item.action, item.success)}
          />
        ))}
      </View>
      {selected?.confirm && (
        <ConfirmBar
          theme={theme}
          label={selected.label}
          message={selected.confirm}
          disabled={disabled}
          onCancel={() => setConfirming(null)}
          onConfirm={() => { setConfirming(null); onAction(selected.action, selected.success); }}
        />
      )}
    </View>
  );
}

export function FactoryLines({ theme, label, values }: { theme: FactoryTheme; label: string; values: readonly string[] }) {
  if (!values.length) return null;
  const formatted = values.map(item => /^([-*•]|\d+[.)]|P[0-3]\b)/.test(item.trim()) ? item.trim() : `• ${item.trim()}`).join("\n");
  return (
    <View style={{ gap: 6 }}>
      <FactoryText theme={theme} kind="small" tone="muted">{label}</FactoryText>
      <FactoryFormattedText theme={theme} text={formatted} />
    </View>
  );
}

export function RunElapsed({ theme, run }: { theme: FactoryTheme; run: FactoryRun }) {
  const stage = run.stages.find(item => item.id === run.currentStageId);
  const live = (run.status === "running" && !stage?.finishedAt) ||
    run.status === "waiting_gate" ||
    (Boolean(FACTORY_STAGE_META[run.currentStageId].isGate) &&
      run.status !== "completed" && run.status !== "canceled" && !stage?.finishedAt);
  const now = useFactoryClock(live);
  const label = formatRunElapsed(run, live ? now : Date.parse(run.updatedAt));
  if (!label) return null;
  return <FactoryText theme={theme} kind="small" tone="muted">{label}</FactoryText>;
}

export function isInterruptedUrgent(run: FactoryRun) {
  return !run.pendingPermission && !run.pendingGate &&
    ["paused", "failed", "stopping", "stop_unconfirmed"].includes(run.status);
}

export function CommandBar({ theme, run }: { theme: FactoryTheme; run: FactoryRun }) {
  const manage = useRpc(factoryManageRpc);
  const feed = useFactoryFeed();
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [reply, setReply] = useState<{ message: string; confirmation?: string; revision: number }>();
  const [open, setOpen] = useState(false);
  const escalation = run.pendingGate?.kind === "rework_escalation";
  const canInterrupt = !run.specialist && !run.issueSubmissionPending && (escalation || (!run.pendingGate &&
    ["implement", "test", "rework", "deliver"].includes(run.currentStageId) && ["paused", "running"].includes(run.status)));
  const actions = [
    ...(canInterrupt ? ["让架构先分析一下"] : []),
    ...(canInterrupt && (escalation || run.currentStageId === "test") ? ["换个测试重新检查"] : []),
    ...(canInterrupt && (escalation || run.currentStageId === "rework") && issueReport(run).items.length ? ["只修第1项"] : []),
    "先别继续，等我决定",
  ];
  const confirmation = reply?.revision === run.revision ? reply.confirmation : undefined;

  function update(value: string) {
    setText(value);
    setReply(undefined);
  }

  async function submit() {
    setBusy(true);
    try {
      const result = await manage({ runId: run.id, expectedRevision: run.revision, text, confirmation });
      setReply({ ...result, revision: run.revision });
    } catch (error) {
      setReply({ message: error instanceof Error ? error.message : "指令未完成，请刷新核对", revision: run.revision });
    } finally {
      setBusy(false);
      if (confirmation) void feed.refreshFactoryFeed();
    }
  }

  return (
    <View style={{ gap: 8 }}>
      <View style={factoryStyles.row}>
        <FactoryGhostButton
          theme={theme}
          icon={open ? "ChevronDown" : "ChevronRight"}
          active={open}
          label={open ? "收起指令栏" : "向主管下达指令"}
          onPress={() => setOpen(!open)}
        />
      </View>
      {open && (
        <View style={{
          backgroundColor: theme.colors.surface0,
          borderColor: theme.colors.border,
          borderWidth: 1,
          borderRadius: 8,
          padding: 10,
          gap: 8,
        }}>
          {!!run.reworkCount && <FactoryText theme={theme} kind="small" tone="muted">{issueReport(run).summary}</FactoryText>}
          <View style={factoryStyles.row}>
            {actions.map(value => (
              <FactoryButton
                key={value}
                theme={theme}
                size="sm"
                variant="ghost"
                label={value}
                disabled={busy}
                onPress={() => update(value)}
              />
            ))}
          </View>
          <TextInput
            accessibilityLabel="管理指令"
            style={inputStyle(theme)}
            value={text}
            editable={!busy}
            placeholder="下一轮补充：具体要求"
            placeholderTextColor={theme.colors.foregroundMuted}
            onChangeText={update}
          />
          {confirmation && reply ? (
            <ConfirmBar
              theme={theme}
              message={reply.message}
              label="确认执行"
              disabled={busy}
              onConfirm={() => void submit()}
              onCancel={() => setReply(undefined)}
            />
          ) : (
            <View style={factoryStyles.row}>
              <FactoryButton
                theme={theme}
                size="sm"
                label="预览指令"
                disabled={busy || !text.trim()}
                onPress={() => void submit()}
              />
              {reply && (
                <FactoryText theme={theme} kind="small">
                  {reply.confirmation ? "任务已更新，请重新预览" : reply.message}
                </FactoryText>
              )}
            </View>
          )}
        </View>
      )}
    </View>
  );
}

export function FactoryRunControls({
  theme, run, readOnly, workspaceArchived = false,
}: { theme: FactoryTheme; run: FactoryRun; readOnly: boolean; workspaceArchived?: boolean }) {
  const control = useRpc(factoryControlRunRpc);
  const { pendingAction, submit } = useFactoryAction();
  const [showMore, setShowMore] = useState(false);
  const [confirmState, setConfirmState] = useState<{ key: string; action: FactoryControlRunInput["action"] } | null>(null);
  const manualTarget = manualCompleteTarget(run);
  const allowed = controlActionKinds(run, workspaceArchived, Boolean(manualTarget));
  if (!allowed.length) return null;

  const hasResume = allowed.includes("resume");
  const hasCompleteVerified = allowed.includes("complete_verified");
  const primaryActions: FactoryControlRunInput["action"][] = [];
  if (allowed.includes("pause")) primaryActions.push("pause");
  if (hasResume) primaryActions.push("resume");
  if (hasCompleteVerified) primaryActions.push("complete_verified");
  if (run.status === "failed" && !hasResume && !hasCompleteVerified && allowed.includes("retry_stage")) {
    primaryActions.push("retry_stage");
  }
  const primarySet = new Set(primaryActions);
  let secondaryActions = allowed.filter(action => !primarySet.has(action));
  if (primaryActions.length === 0) {
    primaryActions.push(...secondaryActions);
    secondaryActions = [];
  }

  const catalog: Record<FactoryControlRunInput["action"], Operation & { action: FactoryControlRunInput["action"] }> = {
    finish_handoff: {
      action: "finish_handoff", label: "完成交接", icon: "CheckCircle2", progress: "正在核对任命…",
      success: "交接完成，任务保持暂停", confirm: "核对并完成原任免操作，暂不派发任务。",
    },
    abandon_handoff: {
      action: "abandon_handoff", label: "撤销交接", icon: "RotateCcw", progress: "正在撤销…",
      success: "已撤销待办交接", confirm: "放弃未写入的任免操作，任务保持暂停。已写入的任命不会撤回。",
    },
    pause: run.status === "stop_unconfirmed" ? {
      action: "pause", label: "重新检查并停止",
      icon: "Pause", progress: "正在核对…", success: "已确认停止",
    } : { action: "pause", label: FACTORY_COPY.pause, icon: "Pause", progress: "正在暂停…", success: "已暂停任务" },
    resume: {
      action: "resume", label: FACTORY_COPY.resume, icon: "Play", variant: "primary",
      progress: "正在恢复…", success: "已继续任务",
    },
    retry_stage: {
      action: "retry_stage", label: FACTORY_COPY.retryStage, icon: "RotateCcw",
      variant: primarySet.has("retry_stage") ? "primary" : undefined,
      progress: "正在重试…", success: "已开始重试当前阶段", confirm: retryWarning(run),
    },
    complete_verified: {
      action: "complete_verified",
      label: FACTORY_COPY.completeVerified,
      icon: "CheckCircle2",
      variant: workspaceArchived || !hasResume ? "primary" : undefined,
      progress: "正在核验合并…",
      success: "已核验合并并完成任务",
      confirm: mergeConfirmation(manualTarget) +
        "\n将向代码托管平台核验该 PR 已按已审提交合并；核验通过后将流水线标记为已完成。" +
        (!workspaceArchived && run.cleanupWorktreeOnClose ? "\n核验完成后将清理工作树和分支。请确认无需保留这些内容。" : ""),
    },
    skip_stage: {
      action: "skip_stage", label: FACTORY_COPY.skipStage, icon: "SkipForward", progress: "正在跳过…", success: "已跳过当前阶段",
      confirm: `将跳过「${stageTitle(run, run.currentStageId)}」并推进，可能缺少实现或测试证据。`,
    },
    cancel: run.status === "stop_unconfirmed" ? { ...terminate, label: "重新停止并终止" } : terminate,
  };

  const primaryOptions = primaryActions.map(action => catalog[action]);
  const secondaryOptions = secondaryActions.map(action => catalog[action]);
  const disabled = Boolean(pendingAction || readOnly);
  const controlKey = `${run.revision}:${readOnly}:${workspaceArchived}`;
  const confirmingAction = confirmState?.key === controlKey &&
    (primarySet.has(confirmState.action) || (showMore && secondaryActions.includes(confirmState.action)))
    ? confirmState.action : null;

  function executeControl(action: FactoryControlRunInput["action"], success: string) {
    const base = { runId: run.id, expectedStageId: run.currentStageId, expectedRevision: run.revision };
    const input: FactoryControlRunInput = action === "skip_stage"
      ? { ...base, action, stageId: run.currentStageId, version: run.history.length }
      : { ...base, action, ...(action === "retry_stage" && reviewRetryRound(run) && { checkedReviewRound: reviewRetryRound(run) }) };
    void submit(action, success, () => control(input));
  }

  return (
    <View style={factoryStyles.stack}>
      {workspaceArchived && (
        <FactoryText theme={theme} kind="small" tone="muted">
          {allowed.includes("complete_verified")
            ? "原工作区已归档，可核验远端 PR 合并状态并完成任务，或终止任务。"
            : "原工作区已归档，仅可终止任务。"}
        </FactoryText>
      )}
      {run.pendingHandoff && (
        <FactoryText theme={theme} tone="warning">
          待处理交接 · {FACTORY_ROLE_LABELS[run.pendingHandoff.role]} · {run.pendingHandoff.candidate
            ? "任命 " + run.pendingHandoff.candidate.name + " / " + run.pendingHandoff.candidate.model
            : run.pendingHandoff.action === "dismiss" ? "解聘" : "恢复默认安排"}
        </FactoryText>
      )}
      <ActionBar
        key={controlKey}
        theme={theme}
        operations={primaryOptions}
        pendingAction={pendingAction}
        disabled={disabled}
        confirming={confirmingAction}
        onConfirming={action => setConfirmState(action ? { key: controlKey, action } : null)}
        onAction={executeControl}
      />
      {secondaryOptions.length > 0 && (
        <View style={factoryStyles.stack}>
          <View style={factoryStyles.row}>
            <FactoryGhostButton
              theme={theme}
              label={FACTORY_COPY.more}
              icon={showMore ? "ChevronUp" : "ChevronDown"}
              active={showMore}
              onPress={() => {
                const next = !showMore;
                setShowMore(next);
                if (!next && confirmState && !primarySet.has(confirmState.action)) setConfirmState(null);
              }}
            />
          </View>
          {showMore && (
            <ActionBar
              key={controlKey + ":more"}
              theme={theme}
              operations={secondaryOptions}
              pendingAction={pendingAction}
              disabled={disabled}
              confirming={confirmingAction}
              onConfirming={action => setConfirmState(action ? { key: controlKey, action } : null)}
              onAction={executeControl}
            />
          )}
        </View>
      )}
    </View>
  );
}

export function FactoryInterruptedCard({
  theme, layout, run, readOnly, workspaceArchived = false,
}: Surface & { run: FactoryRun; readOnly: boolean; workspaceArchived?: boolean }) {
  const [showDetails, setShowDetails] = useState(false);
  const stage = run.stages.find(item => item.id === run.currentStageId);
  const failed = run.status === "failed" || run.status === "stop_unconfirmed";
  const tone = failed ? "danger" : "warning";
  const brief = buildDecisionBrief(run, workspaceArchived);
  const hasDetailContent = Boolean(stage?.error || stage?.summary || (stage?.findings.length ?? 0) > 0 || brief.detailLines.length > 0);
  return (
    <View style={{
      backgroundColor: theme.colors.surface1,
      borderColor: theme.colors.border,
      borderWidth: 1,
      borderLeftWidth: 3,
      borderLeftColor: toneColor(theme, tone),
      borderRadius: 10,
      padding: layout.compact ? 12 : 14,
      gap: 10,
    }}>
      <View style={factoryStyles.row}>
        <FactoryTag
          theme={theme}
          icon={failed ? "AlertTriangle" : "Pause"}
          tone={tone}
          label={run.detached ? "待接回 · 岗位可能仍在运行" : run.status === "stop_unconfirmed" ? "停止未确认" : run.status === "stopping" ? "停止中" : failed ? "执行受阻" : "已暂停任务"}
        />
        {workspaceArchived && <FactoryTag theme={theme} label="工作区已归档" icon="Archive" tone="muted" />}
      </View>
      <FactoryText theme={theme} kind="title">{brief.headline}</FactoryText>
      <FactoryFactRow theme={theme} items={brief.facts} />
      {brief.summary ? <FactoryText theme={theme} lines={2}>{brief.summary}</FactoryText> : null}
      <FactoryRunControls theme={theme} run={run} readOnly={readOnly} workspaceArchived={workspaceArchived} />
      {hasDetailContent && (
        <View style={factoryStyles.stack}>
          <View style={factoryStyles.row}>
            <FactoryGhostButton
              theme={theme}
              label={showDetails ? FACTORY_COPY.detailsOpen : FACTORY_COPY.detailsClosed}
              icon={showDetails ? "ChevronUp" : "ChevronDown"}
              active={showDetails}
              onPress={() => setShowDetails(!showDetails)}
            />
          </View>
          {showDetails && (
            <View style={factoryStyles.stack}>
              {stage?.error && <FactoryFormattedText theme={theme} text={stage.error} tone="danger" boxed />}
              {stage?.summary && stage.summary !== stage.error && <FactoryFormattedText theme={theme} text={stage.summary} boxed />}
              {(stage?.findings.length ?? 0) > 0 && (
                <FactoryLines theme={theme} label={`本阶段发现（${stage!.findings.length} 项）`} values={stage!.findings} />
              )}
              {!stage?.error && !stage?.summary && brief.detailLines.length > 0 && (
                <FactoryFormattedText theme={theme} text={brief.detailLines.join("\n")} boxed />
              )}
            </View>
          )}
        </View>
      )}
    </View>
  );
}
