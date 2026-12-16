import { useRpc, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import { Icon, SettingsSwitch, TextInput } from "@getpaseo/plugin/client/ui";
import { useState } from "react";
import { Pressable, View } from "react-native";
import {
  FACTORY_ROLE_LABELS, canCompleteLocalDelivery, canResumeGateWorker,
  factoryPermissionShownRpc, factoryResolveGateRpc, factoryRespondPermissionRpc,
  isTimeoutGate, manualCompleteTarget, mergeConfirmation, reviewRetryRound,
  type FactoryAdvisoryAction, type FactoryResolveGateInput, type FactoryRun,
} from "../../shared/factory";
import { FactoryAdvisorCard } from "./advisor-card";
import { extractGateChoices, formatGateChoiceNote, type GateChoice } from "./format";
import {
  buildDecisionBrief, FACTORY_COPY, gateActionKinds, gateDecision, gateKindLabel,
  permissionDisabled, runTitle,
} from "./model";
import { FactoryPreviewInlineStrip } from "./preview-card";
import {
  ActionBar, FactoryLines, inputStyle, isInterruptedUrgent, retryWarning, terminate,
  useFactoryAction, FactoryInterruptedCard, type Operation, type Surface,
} from "./run-controls";
import {
  FactoryErrorBoundary, FactoryFactRow, FactoryFormattedText, FactoryGhostButton,
  factoryStyles, FactoryTag, FactoryText, toneColor, useOpenAgent, type FactoryTheme,
} from "./ui";

export function FactoryPermissionCard({
  theme, layout, navigation, host, overview = false, workspaceArchived = false, run, readOnly,
}: PluginSurfaceProps & {
  overview?: boolean;
  workspaceArchived?: boolean;
  run: FactoryRun;
  readOnly?: boolean;
}) {
  const permission = run.pendingPermission;
  const respond = useRpc(factoryRespondPermissionRpc);
  const shown = useRpc(factoryPermissionShownRpc);
  const openAgent = useOpenAgent(run.workspaceId, navigation, host.id, overview, workspaceArchived);
  const { pendingAction, submit } = useFactoryAction();
  const [showDetails, setShowDetails] = useState(false);
  const [confirmingDenial, setConfirmingDenial] = useState<string | null>(null);
  if (!permission) return null;
  const { agentId, permissionId } = permission;
  const disabled = permissionDisabled(run, Boolean(readOnly), Boolean(pendingAction), workspaceArchived);
  const actionKey = JSON.stringify([run.id, run.revision, agentId, permissionId, permission.eventKey, disabled]);
  const confirming = confirmingDenial === actionKey;
  if (confirmingDenial !== null && !confirming) setConfirmingDenial(null);
  const brief = buildDecisionBrief(run, workspaceArchived);
  const options: (Operation & { action: "allow" | "deny" })[] = [
    { action: "allow", label: FACTORY_COPY.allow, variant: "primary", icon: "CheckCircle2", progress: "正在授权…", success: "已允许本次调用" },
    {
      action: "deny", label: FACTORY_COPY.deny, variant: "danger", icon: "XCircle", progress: "正在拒绝…", success: "已拒绝授权",
      confirm: "拒绝后本次工具调用不会执行，当前岗位可能无法继续任务。",
    },
  ];

  function respondToPermission(behavior: "allow" | "deny", success: string) {
    if (disabled) return;
    void submit(
      behavior,
      success,
      () => respond({ runId: run.id, agentId, permissionId, behavior, ...(permission?.eventKey && { eventKey: permission.eventKey }) }),
    );
  }

  return (
    <View style={{
      backgroundColor: theme.colors.surface1,
      borderColor: theme.colors.border,
      borderWidth: 1,
      borderLeftWidth: 3,
      borderLeftColor: toneColor(theme, "warning"),
      borderRadius: 10,
      padding: layout.compact ? 12 : 14,
      gap: 10,
    }}>
      <View
        style={factoryStyles.row}
        key={permission.eventKey}
        onLayout={() => {
          const key = permission.eventKey;
          if (!readOnly && !workspaceArchived && key && !run.permissionEvents?.some(e => e.key === key && e.panelAt)) {
            void shown({ runId: run.id, key, surface: "panel" }).catch(() => {});
          }
        }}
      >
        <FactoryTag theme={theme} label={`${FACTORY_ROLE_LABELS[permission.role]}待授权`} icon="ShieldCheck" tone="warning" />
        {workspaceArchived && <FactoryTag theme={theme} label="工作区已归档" icon="Archive" tone="muted" />}
      </View>
      <FactoryText theme={theme} kind="title">{brief.headline}</FactoryText>
      <FactoryFactRow theme={theme} items={brief.facts} />
      {brief.summary ? <FactoryText theme={theme} lines={2}>{brief.summary}</FactoryText> : null}
      {workspaceArchived && (
        <FactoryText theme={theme} kind="small" tone="warning">原工作区已归档，无法继续响应该授权请求。</FactoryText>
      )}
      {!workspaceArchived && (
        <FactoryAdvisorCard
          theme={theme}
          compact={layout.compact}
          run={run}
          targetKey={"perm:" + permissionId}
          workspaceArchived={workspaceArchived}
          operations={options}
          disabled={disabled || confirming}
          onApply={action => {
            if (disabled || confirming) return;
            const matched = options.find(item => item.action === action);
            if (!matched) return;
            if (matched.confirm) setConfirmingDenial(actionKey);
            else respondToPermission(matched.action, matched.success);
          }}
        />
      )}
      <ActionBar
        key={actionKey}
        theme={theme}
        operations={options}
        pendingAction={pendingAction}
        disabled={disabled}
        confirming={confirming ? "deny" : null}
        onConfirming={action => setConfirmingDenial(action === "deny" ? actionKey : null)}
        onAction={respondToPermission}
      />
      <View style={factoryStyles.row}>
        <FactoryGhostButton
          theme={theme}
          label={showDetails ? FACTORY_COPY.detailsOpen : FACTORY_COPY.detailsClosed}
          icon={showDetails ? "ChevronUp" : "ChevronDown"}
          active={showDetails}
          onPress={() => setShowDetails(!showDetails)}
        />
        {!workspaceArchived && (!overview || Boolean(navigation)) && (
          <FactoryGhostButton
            theme={theme}
            icon="MessageSquare"
            label="打开岗位对话"
            onPress={() => openAgent(agentId)}
          />
        )}
      </View>
      {showDetails && (
        <View style={factoryStyles.stack}>
          <FactoryText theme={theme} kind="small" tone="muted" selectable>{permission.name}</FactoryText>
          {permission.description ? <FactoryFormattedText theme={theme} text={permission.description} boxed /> : null}
        </View>
      )}
    </View>
  );
}

function GateChoiceList({ theme, compact, choices, selectedId, disabled, onSelect }: {
  theme: FactoryTheme;
  compact: boolean;
  choices: readonly GateChoice[];
  selectedId: string | null;
  disabled: boolean;
  onSelect(choice: GateChoice): void;
}) {
  if (choices.length < 2) return null;
  return (
    <View style={{ gap: 6 }}>
      <View style={factoryStyles.row}>
        <FactoryText theme={theme} kind="small" tone="muted">可选方案</FactoryText>
        <FactoryText theme={theme} kind="small" tone="muted">· 选择方案后自动填入处理意见</FactoryText>
      </View>
      <View style={{ gap: 6 }}>
        {choices.map(choice => {
          const active = selectedId === choice.id;
          return (
            <Pressable
              key={choice.id}
              accessibilityRole="button"
              accessibilityState={{ selected: active, disabled }}
              disabled={disabled}
              onPress={() => onSelect(choice)}
              style={({ pressed }) => ({
                backgroundColor: active ? theme.colors.surface2 : theme.colors.surface0,
                borderColor: active ? theme.colors.accent : theme.colors.border,
                borderWidth: 1,
                borderRadius: 8,
                padding: compact ? 8 : 10,
                gap: 5,
                opacity: disabled ? 0.5 : pressed ? 0.82 : 1,
              })}
            >
              <View style={factoryStyles.row}>
                <Icon
                  name={active ? "CheckCircle2" : "Circle"}
                  size={15}
                  color={active ? theme.colors.accent : theme.colors.foregroundMuted}
                />
                <FactoryTag theme={theme} label={choice.label} tone={active ? "info" : "muted"} />
              </View>
              <FactoryFormattedText theme={theme} text={choice.detail} kind="small" />
            </Pressable>
          );
        })}
      </View>
    </View>
  );
}

export type GateDraft = {
  note: string;
  publicNote: string;
  cleanup: boolean;
  selectedChoiceId: string | null;
};

export function FactoryGateCard({
  theme, layout, run, readOnly, overview = false, workspaceArchived = false, onOpenPreviewTab,
  gateDraft, onChangeGateDraft, onClearGateDraft,
}: Surface & {
  run: FactoryRun;
  readOnly: boolean;
  overview?: boolean;
  workspaceArchived?: boolean;
  onOpenPreviewTab?: () => void;
  gateDraft?: GateDraft;
  onChangeGateDraft?(next: GateDraft): void;
  onClearGateDraft?(): void;
}) {
  const gate = run.pendingGate;
  const resolve = useRpc(factoryResolveGateRpc);
  const { pendingAction, submit } = useFactoryAction();
  const [localDraft, setLocalDraft] = useState<GateDraft>(gateDraft ?? {
    note: "",
    publicNote: "",
    cleanup: run.cleanupWorktreeOnClose,
    selectedChoiceId: null,
  });
  const currentDraft = gateDraft ?? localDraft;
  const { note, publicNote, cleanup, selectedChoiceId } = currentDraft;
  const [showDetails, setShowDetails] = useState(false);
  const [showNote, setShowNote] = useState(Boolean(currentDraft.note.trim()));
  const [showPublicNote, setShowPublicNote] = useState(Boolean(currentDraft.publicNote.trim()));
  const [showMore, setShowMore] = useState(false);
  const [confirmState, setConfirmState] = useState<{ key: string; action: FactoryResolveGateInput["action"] } | null>(null);
  function patchDraft(patch: Partial<GateDraft>) {
    const next = { ...currentDraft, ...patch };
    setLocalDraft(next);
    onChangeGateDraft?.(next);
  }
  if (!gate) return null;
  const activeGate = gate;
  const disabled = Boolean(pendingAction || readOnly);
  const issue = gate.kind === "issue_confirm";
  const target = gate.issueTarget;
  const retry = gate.kind === "manual_intervention";
  const close = gate.kind === "close";
  const release = gate.kind === "release";
  const tone = issue || retry || close || release ? "danger" : "warning";
  const brief = buildDecisionBrief(run, workspaceArchived);
  const headline = brief.headline.trim();
  const duplicateHeadline = overview && Boolean(headline) &&
    (headline === run.title.trim() || headline === runTitle(run).trim());
  const parsed = extractGateChoices(gate.summary);
  const stageFindings = run.stages.find(stage => stage.id === gate.stageId)?.findings ?? [];
  const manualTarget = manualCompleteTarget(run);
  const localCompletable = canCompleteLocalDelivery(run);
  const resumable = canResumeGateWorker(run);
  const timeoutGate = resumable && isTimeoutGate(gate);
  const allowed = new Set(gateActionKinds(gate, workspaceArchived, Boolean(manualTarget), resumable, localCompletable));

  if (issue && run.issueSubmissionPending) allowed.delete("approve");
  const resumeOption: (Operation & { action: "resume" }) | null = allowed.has("resume") ? {
    action: "resume",
    variant: timeoutGate && !allowed.has("complete_verified") ? "primary" : undefined,
    icon: "Play",
    label: FACTORY_COPY.resumeWorker,
    hint: "不中断当前岗位，接回原轮次继续等待或读取结果",
    progress: "正在接回原岗位…",
    success: "已接回原岗位继续等待",
  } : null;

  const approveOption: (Operation & { action: "approve" }) | null = allowed.has("approve") ? {
    action: "approve",
    variant: timeoutGate ? undefined : "primary",
    icon: retry ? "RotateCcw" : "CheckCircle2",
    label: retry && reviewRetryRound(run) ? "停止并核对远端结果" : release ? FACTORY_COPY.approveRelease
      : issue ? (target ? FACTORY_COPY.approveIssue : "重新核对目标仓库")
      : close ? (gate.mergeTarget?.issue === undefined ? FACTORY_COPY.approveCloseUnverified
        : gate.mergeTarget.platform === "gitea" ? FACTORY_COPY.approveCloseGitea : FACTORY_COPY.approveClose)
      : gate.kind === "rework_escalation" ? FACTORY_COPY.approveReworkEscalation
      : gate.kind === "stage_approval" ? FACTORY_COPY.approveStage
      : FACTORY_COPY.retryStage,
    hint: release ? "推送分支并创建 PR，进入评审"
      : issue ? "外发创建 Issue 并推进"
      : close ? "核对 PR 并执行收尾"
      : gate.kind === "rework_escalation" ? "批准额外返工一轮"
      : gate.kind === "stage_approval" ? "启动下一阶段岗位"
      : undefined,
    progress: retry ? "正在重试…" : issue ? "正在创建 Issue…" : release ? "正在推送并创建 PR…" : "正在提交…",
    success: retry && reviewRetryRound(run) ? "已停止，请核对远端结果" : retry ? "已开始重试当前阶段" : issue ? "Issue 已创建" : "已批准，继续执行",
    confirm: retry && reviewRetryRound(run) ? "将停止原岗位并保留成果，核对远端结果后可另行重试。" : retry ? retryWarning(run) : close ? mergeConfirmation(gate.mergeTarget) +
      (!workspaceArchived && cleanup ? "\n收尾完成后将清理工作树和分支。请确认无需保留这些内容。" : "") : undefined,
  } : null;

  const completeVerifiedOption: (Operation & { action: "complete_verified" }) | null =
    allowed.has("complete_verified") && manualTarget ? {
      action: "complete_verified",
      label: FACTORY_COPY.completeVerified,
      icon: "CheckCircle2",
      variant: workspaceArchived ? "primary" : undefined,
      progress: "正在核验合并…",
      success: "已核验合并并完成任务",
      confirm: mergeConfirmation(manualTarget) +
        "\n将向代码托管平台核验该 PR 已按已审提交合并；核验通过后将流水线标记为已完成。" +
        (!workspaceArchived && (close ? cleanup : run.cleanupWorktreeOnClose)
          ? "\n核验完成后将清理工作树和分支。请确认无需保留这些内容。" : ""),
    } : null;

  const completeLocalOption: (Operation & { action: "complete_local" }) | null =
    allowed.has("complete_local") ? {
      action: "complete_local",
      label: FACTORY_COPY.completeLocal,
      hint: run.localDelivery === "local" ? "已核实没有 Git 远端，保留本地改动并结案" :
        run.localDelivery === "clear" ? "当前分支未查到 PR，结案前将再次核验" : "无需远端推送与 PR，保留本地改动并结案",
      icon: "CheckCircle2",
      progress: "正在本地结案…",
      success: "已完成本地交付并结案",
      confirm: "将跳过远端推送、PR 评审与合并收尾，保留当前工作区全部本地改动并将流水线标记为已完成。",
    } : null;

  const skipOption: (Operation & { action: "skip" }) | null = allowed.has("skip") ? {
    action: "skip",
    label: FACTORY_COPY.skipIssue,
    hint: "不建单，直接进入下阶段",
    icon: "SkipForward",
    progress: "正在跳过…",
    success: "已跳过建单，继续执行",
  } : null;

  const rejectOption: (Operation & { action: "reject_rework" }) | null = allowed.has("reject_rework") ? {
    action: "reject_rework",
    label: FACTORY_COPY.rejectRework,
    hint: release ? "退回研发返工修复" : undefined,
    icon: "RotateCcw",
    progress: "正在退回…",
    success: "已退回返工",
  } : null;

  const constructiveOptions: (Operation & { action: Exclude<FactoryResolveGateInput["action"], "recheck_delivery"> })[] = [];
  if (retry) {
    if (completeVerifiedOption) constructiveOptions.push(completeVerifiedOption);
    if (completeLocalOption) constructiveOptions.push(completeLocalOption);
    if (timeoutGate && resumeOption) constructiveOptions.push(resumeOption);
    if (approveOption) constructiveOptions.push(approveOption);
    if (!timeoutGate && resumeOption) constructiveOptions.push(resumeOption);
    if (rejectOption) constructiveOptions.push(rejectOption);
  } else {
    if (approveOption) constructiveOptions.push(approveOption);
    if (completeVerifiedOption) constructiveOptions.push(completeVerifiedOption);
    if (completeLocalOption) constructiveOptions.push(completeLocalOption);
    if (skipOption) constructiveOptions.push(skipOption);
    if (rejectOption) constructiveOptions.push(rejectOption);
  }

  const cancelOnly = allowed.has("cancel") && constructiveOptions.length === 0;
  const hasSecondaryCancel = allowed.has("cancel") && constructiveOptions.length > 0;
  const mainOptions: (Operation & { action: Exclude<FactoryResolveGateInput["action"], "recheck_delivery"> })[] =
    cancelOnly ? [terminate] : constructiveOptions;
  const advisoryOptions = hasSecondaryCancel ? [...mainOptions, terminate] : mainOptions;
  const actionKey = JSON.stringify([run.id, activeGate.id, run.revision, cleanup, readOnly, workspaceArchived]);
  if (confirmState && confirmState.key !== actionKey) setConfirmState(null);
  const confirmingAction = confirmState?.key === actionKey &&
    (!hasSecondaryCancel || confirmState.action !== "cancel" || showMore)
    ? confirmState.action : null;
  const hasDetails = Boolean(close || (issue && target) || (release && run.deliveryReport) ||
    parsed.lead || parsed.tail || stageFindings.length > 0);

  function selectChoice(choice: GateChoice) {
    const preset = formatGateChoiceNote(choice);
    if (selectedChoiceId === choice.id && note.trim() === preset) {
      patchDraft({ selectedChoiceId: null, note: "" });
      return;
    }
    patchDraft({ selectedChoiceId: choice.id, note: preset });
  }

  function updateNote(value: string) {
    let nextChoice = selectedChoiceId;
    if (selectedChoiceId) {
      const active = parsed.choices.find(item => item.id === selectedChoiceId);
      if (!active || value.trim() !== formatGateChoiceNote(active)) nextChoice = null;
    }
    patchDraft({ note: value, selectedChoiceId: nextChoice });
  }

  function submitGate(action: FactoryResolveGateInput["action"], success: string, overrideNote?: string) {
    const finalNote = overrideNote !== undefined ? overrideNote : note;
    void submit(
      action,
      success,
      () => resolve({
        ...gateDecision(run.id, activeGate, action, finalNote, publicNote, cleanup), expectedRevision: run.revision,
      }),
      action === "recheck_delivery" ? undefined : () => onClearGateDraft?.(),
    );
  }

  function applyAdvisory(action: FactoryAdvisoryAction, suggestedNote?: string | null) {
    if (disabled || confirmingAction || action === "allow" || action === "deny") return;
    if (!allowed.has(action)) return;
    const matched = advisoryOptions.find(item => item.action === action);
    if (!matched) return;
    const nextNote = suggestedNote?.trim() ? suggestedNote.trim() : note;
    if (suggestedNote?.trim()) {
      patchDraft({ note: nextNote, selectedChoiceId: null });
    }
    if (matched.confirm) {
      if (action === "cancel" && hasSecondaryCancel) setShowMore(true);
      setConfirmState({ key: actionKey, action });
      return;
    }
    submitGate(action, matched.success, nextNote);
  }

  function fillAdvisoryNote(text: string) {
    patchDraft({ note: text, selectedChoiceId: null });
    setShowNote(true);
  }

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
        <FactoryTag theme={theme} label={gateKindLabel(gate.kind)} icon={tone === "danger" ? "AlertTriangle" : "ShieldCheck"} tone={tone} />
        {workspaceArchived && <FactoryTag theme={theme} label="工作区已归档" icon="Archive" tone="muted" />}
      </View>
      {headline && !duplicateHeadline && <FactoryText theme={theme} kind="title">{brief.headline}</FactoryText>}
      <FactoryFactRow theme={theme} items={brief.facts} />
      {brief.summary ? <FactoryText theme={theme} lines={2}>{brief.summary}</FactoryText> : null}
      {!workspaceArchived && (release || (retry && gate.stageId === "review")) && (
        <View style={factoryStyles.row}>
          <FactoryText theme={theme} kind="small" tone={localCompletable ? "muted" : "warning"}>
            {run.remotePrObserved || run.prUrl || gate.reviewState ? "已有 PR 记录，不能本地结案" :
              localCompletable ? "提交结案时会再次核验" : "尚未确认远端状态，请核对 Git 配置和访问权限"}
          </FactoryText>
          <FactoryGhostButton
            theme={theme}
            label="重新核验远端"
            icon="RotateCcw"
            disabled={disabled}
            onPress={() => submitGate("recheck_delivery", "已更新远端核验结果")}
          />
        </View>
      )}
      {workspaceArchived && (
        <FactoryText theme={theme} kind="small" tone="warning">
          {allowed.has("complete_verified")
            ? "原工作区已归档，可核验远端 PR 合并状态并完成任务，或终止任务。"
            : "原工作区已归档，无法继续，仅可查看详情或终止任务。"}
        </FactoryText>
      )}
      {!issue && parsed.choices.length >= 2 && (
        <GateChoiceList
          theme={theme}
          compact={layout.compact}
          choices={parsed.choices}
          selectedId={selectedChoiceId}
          disabled={disabled}
          onSelect={selectChoice}
        />
      )}
      {gate.allowCleanupToggle && !workspaceArchived && (
        <SettingsSwitch
          label="合并后清理工作树与分支"
          value={cleanup}
          disabled={disabled}
          onValueChange={value => patchDraft({ cleanup: value })}
        />
      )}
      <FactoryPreviewInlineStrip
        theme={theme}
        run={run}
        onOpenPreviewTab={onOpenPreviewTab}
      />
      <FactoryAdvisorCard
        theme={theme}
        compact={layout.compact}
        run={run}
        targetKey={"gate:" + activeGate.id}
        workspaceArchived={workspaceArchived}
        operations={advisoryOptions}
        disabled={disabled || Boolean(confirmingAction)}
        onApply={applyAdvisory}
        onFillNote={fillAdvisoryNote}
      />
      <ActionBar
        key={actionKey}
        theme={theme}
        operations={mainOptions}
        pendingAction={pendingAction}
        disabled={disabled}
        confirming={confirmingAction}
        onConfirming={action => setConfirmState(action ? { key: actionKey, action } : null)}
        onAction={submitGate}
      />
      <View style={factoryStyles.row}>
        {hasDetails && (
          <FactoryGhostButton
            theme={theme}
            label={showDetails ? FACTORY_COPY.detailsOpen : FACTORY_COPY.detailsClosed}
            icon={showDetails ? "ChevronUp" : "ChevronDown"}
            active={showDetails}
            onPress={() => setShowDetails(!showDetails)}
          />
        )}
        <FactoryGhostButton
          theme={theme}
          label={note.trim() ? `${FACTORY_COPY.note}（已填）` : FACTORY_COPY.note}
          icon="FileText"
          active={showNote || Boolean(note.trim())}
          onPress={() => setShowNote(!showNote)}
        />
        {issue && target && !workspaceArchived && (
          <FactoryGhostButton
            theme={theme}
            label={publicNote.trim() ? `${FACTORY_COPY.publicNote}（已填）` : FACTORY_COPY.publicNote}
            icon="MessageSquare"
            active={showPublicNote || Boolean(publicNote.trim())}
            tone={publicNote.trim() ? "danger" : undefined}
            onPress={() => setShowPublicNote(!showPublicNote)}
          />
        )}
        {hasSecondaryCancel && (
          <FactoryGhostButton
            theme={theme}
            label={FACTORY_COPY.more}
            icon={showMore ? "ChevronUp" : "ChevronDown"}
            active={showMore}
            onPress={() => {
              const next = !showMore;
              setShowMore(next);
              if (!next && confirmState?.action === "cancel") setConfirmState(null);
            }}
          />
        )}
      </View>
      {hasDetails && showDetails && (
        <View style={factoryStyles.stack}>
          {close && <FactoryFormattedText theme={theme} text={mergeConfirmation(gate.mergeTarget)} boxed />}
          {issue && target ? (
            <View style={factoryStyles.stack}>
              <FactoryText theme={theme} kind="small" tone="muted" selectable>Issue 标题 · {target.title}</FactoryText>
              <FactoryFormattedText theme={theme} text={target.body} boxed />
              {gate.summary.startsWith("自动建单失败") && (
                <FactoryFormattedText theme={theme} text={gate.summary} tone="danger" kind="small" />
              )}
            </View>
          ) : (
            <View style={factoryStyles.stack}>
              {release && run.deliveryReport && <FactoryFormattedText theme={theme} text={run.deliveryReport} boxed />}
              {parsed.lead && <FactoryFormattedText theme={theme} text={parsed.lead} boxed />}
              {parsed.tail && <FactoryFormattedText theme={theme} text={parsed.tail} kind="small" tone="muted" />}
            </View>
          )}
          {stageFindings.length > 0 && (
            <FactoryLines theme={theme} label={`本阶段发现（${stageFindings.length} 项）`} values={stageFindings} />
          )}
        </View>
      )}
      {showNote && (
        <View style={{ gap: 6 }}>
          <FactoryText theme={theme} kind="small" tone="muted">
            {issue ? "内部意见（仅本地留档，不外发）" : "处理意见（可选）"}
          </FactoryText>
          <TextInput
            accessibilityLabel={issue ? "内部备注" : "处理意见"}
            value={note}
            onChangeText={updateNote}
            placeholder={parsed.choices.length >= 2 ? "点击上方方案自动填入，或补充自定义要求" : "补充处理意见（可选）"}
            placeholderTextColor={theme.colors.foregroundMuted}
            multiline
            editable={!disabled}
            style={[inputStyle(theme), { minHeight: 64, textAlignVertical: "top" }]}
          />
        </View>
      )}
      {showPublicNote && issue && target && !workspaceArchived && (
        <View style={{ gap: 6 }}>
          <FactoryText theme={theme} kind="small" tone="danger">公开追加到 Issue 正文（可选，会外发）</FactoryText>
          <TextInput
            accessibilityLabel="公开追加到 Issue 正文"
            value={publicNote}
            onChangeText={value => patchDraft({ publicNote: value })}
            multiline
            editable={!disabled}
            style={[inputStyle(theme), { minHeight: 58, textAlignVertical: "top" }]}
          />
        </View>
      )}
      {hasSecondaryCancel && showMore && (
        <ActionBar
          key={actionKey + ":more"}
          theme={theme}
          operations={[terminate]}
          pendingAction={pendingAction}
          disabled={disabled}
          confirming={confirmingAction}
          onConfirming={action => setConfirmState(action ? { key: actionKey, action } : null)}
          onAction={submitGate}
        />
      )}
    </View>
  );
}

export function FactoryUrgentActions({
  props, run, readOnly, overview = false, workspaceArchived = false, onOpenPreviewTab,
  gateDraft, onChangeGateDraft, onClearGateDraft,
}: {
  props: PluginSurfaceProps;
  run: FactoryRun;
  readOnly: boolean;
  overview?: boolean;
  workspaceArchived?: boolean;
  onOpenPreviewTab?: () => void;
  gateDraft?: GateDraft;
  onChangeGateDraft?(next: GateDraft): void;
  onClearGateDraft?(): void;
}) {
  const { theme, layout, navigation } = props;
  const interrupted = isInterruptedUrgent(run);
  return (
    <>
      {run.pendingPermission && (
        <FactoryErrorBoundary theme={theme} label="待授权" key={run.pendingPermission.permissionId}>
          <FactoryPermissionCard
            overview={overview}
            workspaceArchived={workspaceArchived}
            host={props.host}
            theme={theme}
            layout={layout}
            navigation={navigation}
            run={run}
            readOnly={readOnly}
          />
        </FactoryErrorBoundary>
      )}
      {interrupted && (
        <FactoryErrorBoundary theme={theme} label="受阻与暂缓" key={`${run.id}:${run.status}:${run.currentStageId}`}>
          <FactoryInterruptedCard
            theme={theme}
            layout={layout}
            run={run}
            readOnly={readOnly}
            workspaceArchived={workspaceArchived}
          />
        </FactoryErrorBoundary>
      )}
      {run.pendingGate && (
        <FactoryErrorBoundary theme={theme} label="待确认" key={run.pendingGate.id}>
          <FactoryGateCard
            theme={theme}
            layout={layout}
            run={run}
            readOnly={readOnly}
            overview={overview}
            workspaceArchived={workspaceArchived}
            onOpenPreviewTab={onOpenPreviewTab}
            gateDraft={gateDraft}
            onChangeGateDraft={onChangeGateDraft}
            onClearGateDraft={onClearGateDraft}
          />
        </FactoryErrorBoundary>
      )}
    </>
  );
}
