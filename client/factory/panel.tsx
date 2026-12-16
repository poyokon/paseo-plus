import { issueReport, permissionSummary, supervisorReport } from "../../shared/factory-report";
import { fieldStyle, font } from "../ui/tokens";
import { ConfirmBar, SegmentedControl } from "../ui/primitives";
import {
  useHosts, useRpc, useSettings, useWorkspace, useWorkspaceLayout, useWorkspaces,
  type PluginHostProps, type PluginSurfaceProps, type PluginWorkspacePanelProps,
} from "@getpaseo/plugin/client";
import { Icon, ScrollView, SettingsSwitch, TextInput } from "@getpaseo/plugin/client/ui";
import { useMemo, useRef, useState } from "react";
import { Pressable, View } from "react-native";
import {
  FACTORY_ENV_TARGETS, FACTORY_ENV_TARGET_LABELS, FACTORY_LOCAL_CHECKS, FACTORY_GATE_POLICIES,
  FACTORY_GATE_POLICY_LABELS, FACTORY_ROLE_LABELS, FACTORY_STAGE_META, FACTORY_TEMPLATES, FactorySettingsSchema,
  canCompleteLocalDelivery, canResumeGateWorker, factoryControlRunRpc, factoryResolveGateRpc,
  factoryPermissionShownRpc, factoryRespondPermissionRpc, factorySettings, factoryStartRunRpc, isTimeoutGate,
  factoryManageRpc, appointedProfile, effectiveAppointment, manualCompleteTarget, mergeConfirmation, reviewRetryRound,
  type FactoryAdvisoryAction, type FactoryControlRunInput,
  type FactoryOverviewSnapshot, type FactoryResolveGateInput, type FactoryRun, type FactoryProfileInfo,
  type FactorySettings, type FactoryStageId,
} from "../../shared/factory";
import { FactoryAdvisorCard } from "./advisor-card";
import { FactoryFlowchart } from "./flowchart";
import { extractGateChoices, formatGateChoiceNote, summarizeDecisionText, type GateChoice } from "./format";
import { FactoryPreviewDecisionCard } from "./preview-card";
import {
  FactoryButton, FactoryCard, FactoryErrorBoundary, FactoryFactPill, FactoryFormattedText, FactoryGhostButton,
  FactoryLink, FactoryNotices, FactoryProgressBar, factoryReadOnly, factoryStyles, FactoryTag, FactoryText,
  useFactoryToast, useOpenAgent, type FactoryTheme,
} from "./ui";
import {
  buildDecisionBrief, controlActionKinds, formatDetailSubtitle, formatRunElapsed,
  formatRunProgressSummary, formatStageElapsedLabel, gateActionKinds, gateDecision, gateKindLabel, historyEventLabel,
  FACTORY_COPY, isActiveRun, isRunWorkspaceArchived, localCheckHint, needsUserAttention, partitionProjectRuns,
  permissionDisabled, pickWorkspaceRun, runProgressFraction, runStatusPresentation, runTitle, stageStatusPresentation,
  stageTitle,
} from "./model";
import { FactoryRoster } from "./roster";
import { factoryPanelRunId, useFactoryClock, useFactoryDraft, useFactoryFeed } from "./store";

type Surface = Pick<PluginHostProps, "theme" | "layout">;
const defaultSettings = FactorySettingsSchema.parse({});
const isLiveWorkspace = (item: { readonly archivingAt: string | null }) => !item.archivingAt;

export function CommandBar({ theme, run }: { theme: FactoryTheme; run: FactoryRun }) {
  const manage = useRpc(factoryManageRpc);
  const feed = useFactoryFeed();
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [reply, setReply] = useState<{ message: string; confirmation?: string; revision: number }>();
  const [open, setOpen] = useState(run.pendingGate?.kind === "rework_escalation");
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
  return <View style={factoryStyles.stack}>
    <FactoryGhostButton theme={theme} label={open ? "收起指挥栏" : "向主管下达指令"} onPress={() => setOpen(!open)} />
    {open && <>
      <FactoryText theme={theme} kind="small">本任务 · {run.id}</FactoryText>
      {!!run.reworkCount && <FactoryText theme={theme} kind="small">{issueReport(run).text}</FactoryText>}
      <View style={factoryStyles.row}>
        {actions.map(value =>
          <FactoryButton key={value} theme={theme} size="sm" variant="ghost" label={value} disabled={busy} onPress={() => update(value)} />)}
      </View>
      <TextInput accessibilityLabel="管理指令" style={inputStyle(theme)} value={text} editable={!busy}
        placeholder="下一轮补充：具体要求" placeholderTextColor={theme.colors.foregroundMuted} onChangeText={update} />
      {confirmation && reply ? <ConfirmBar theme={theme} message={reply.message} label="确认执行" disabled={busy}
        onConfirm={() => void submit()} onCancel={() => setReply(undefined)} /> : <>
        <FactoryButton theme={theme} size="sm" label="预览指令" disabled={busy || !text.trim()} onPress={() => void submit()} />
        {reply && <FactoryText theme={theme}>{reply.confirmation ? "任务已更新，请重新预览" : reply.message}</FactoryText>}
      </>}
    </>}
  </View>;
}

function SupervisorBrief({ theme, run }: { theme: FactoryTheme; run: FactoryRun }) {
  const [expanded, setExpanded] = useState(false);
  const report = supervisorReport(run);
  return <View>
    <FactoryText theme={theme}>{expanded ? report.text : report.headline}</FactoryText>
    {expanded && <FactoryText theme={theme} kind="small">{permissionSummary([run])}</FactoryText>}
    <FactoryGhostButton theme={theme} label={expanded ? "收起主管汇报" : "主管汇报与权限统计"}
      onPress={() => setExpanded(!expanded)} />
  </View>;
}

function inputStyle(theme: FactoryTheme) {
  return { ...fieldStyle(theme), fontSize: theme.fontSize?.base ?? font.body };
}

type Operation = {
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

function useFactoryAction() {
  const [pendingAction, setPendingAction] = useState<string | null>(null);
  const lock = useRef(false);
  const toast = useFactoryToast();
  const feed = useFactoryFeed();

  async function submit(action: string, success: string, request: () => Promise<{ run: FactoryRun }>,
    onSuccess?: (run: FactoryRun) => void) {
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

const terminate = {
  action: "cancel", label: FACTORY_COPY.cancel, icon: "XCircle", variant: "danger",
  progress: "正在终止…", success: "已终止任务",
  confirm: "终止任务后无法恢复这条流水线，已执行的操作不会撤销。",
} as const;
const retryWarning = (run: FactoryRun) => reviewRetryRound(run)
  ? "请核对上一轮推送、PR 和评审结果。仅在已确认没有未决提交且可以安全重试时继续。"
  : "将重新执行当前阶段，可能重复写入或触发外部操作。请先核对上次执行结果。";

function ActionBar<A extends string>({ theme, operations, disabled, onAction, pendingAction, confirming, onConfirming }: {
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
  return <View style={factoryStyles.stack}>
    <View style={factoryStyles.row}>
      {operations.map(item => <FactoryButton key={item.action} theme={theme} icon={item.icon} variant={item.variant}
        hint={item.hint} size={item.size}
        disabled={disabled || anyConfirming} label={pendingAction === item.action ? item.progress : item.label}
        onPress={() => item.confirm ? setConfirming(item.action) : onAction(item.action, item.success)} />)}
    </View>
    {selected?.confirm && <ConfirmBar theme={theme} label={selected.label}
      message={selected.confirm} disabled={disabled} onCancel={() => setConfirming(null)}
      onConfirm={() => { setConfirming(null); onAction(selected.action, selected.success); }} />}
  </View>;
}

function FactoryStartForm({ theme, layout, workspaceId, settings, tester, blocked, onStarted }: Surface & {
  workspaceId: string;
  settings: FactorySettings;
  tester?: FactoryProfileInfo;
  blocked: boolean;
  onStarted(run: FactoryRun): void;
}) {
  const { draft, update, clear } = useFactoryDraft(workspaceId);
  const { factoryName, title, requirement, issueNumberText, reviewLocalChecks = true,
    templateId = settings.defaultTemplateId, gatePolicy = settings.defaultGatePolicy,
    createIssue = settings.createIssueByDefault, envTarget = "auto" } = draft;
  const [advanced, setAdvanced] = useState(false);
  const [reviewStageActions, setReviewStageActions] = useState(true);
  const start = useRpc(factoryStartRunRpc);
  const { pendingAction, submit } = useFactoryAction();
  const disabled = blocked || Boolean(pendingAction);
  const issueNumber = /^\d+$/.test(issueNumberText.trim()) ? Number(issueNumberText.trim()) : undefined;
  const invalid = Boolean(issueNumberText.trim()) && (!issueNumber || !Number.isSafeInteger(issueNumber));

  function startRun() {
    if (disabled || !requirement.trim() || invalid) return;
    void submit("start", "流水线已启动", () => start({
      workspaceId, factoryName: factoryName.trim(), reviewStageActions, reviewLocalChecks: reviewLocalChecks && gatePolicy === "strict-gates",
      title: title.trim() || undefined, requirement: requirement.trim(),
      templateId, gatePolicy, maxAutoRework: settings.maxAutoRework,
      createIssue: issueNumber ? false : createIssue, issueTrackerMode: settings.issueTrackerMode, issueNumber,
      envTarget,
    }), run => { clear(); onStarted(run); });
  }

  return <FactoryCard theme={theme} compact={layout.compact}>
    <FactoryText theme={theme} kind="title">要做什么（任务需求）</FactoryText>
    <TextInput accessibilityLabel="任务需求" value={requirement} onChangeText={value => update({ requirement: value })}
      placeholder="写下目标、范围和验收要求" placeholderTextColor={theme.colors.foregroundMuted}
      multiline editable={!disabled} style={[inputStyle(theme), { minHeight: 116, textAlignVertical: "top" }]} />
    <View style={factoryStyles.row}>
      {FACTORY_TEMPLATES.map(template => <FactoryButton key={template.id} theme={theme} size="sm"
        label={template.label} selected={template.id === templateId} disabled={disabled}
        onPress={() => update({ templateId: template.id })} />)}
    </View>
    <FactoryText theme={theme} kind="small" tone="muted" lines={1}>
      {FACTORY_GATE_POLICY_LABELS[gatePolicy]} · {FACTORY_TEMPLATES.find(template => template.id === templateId)?.description}
    </FactoryText>
    {invalid && <FactoryText theme={theme} tone="danger">请在高级选项中填写有效的正整数 Issue 编号。</FactoryText>}
    <View style={factoryStyles.row}>
      <FactoryButton theme={theme} label={pendingAction === "start" ? "正在启动…" : "启动流水线"} icon="Play" variant="primary"
        disabled={disabled || !requirement.trim() || invalid} onPress={startRun} />
      <FactoryGhostButton theme={theme} label={advanced ? "收起高级选项" : "高级选项"}
        icon={advanced ? "ChevronUp" : "ChevronDown"} active={advanced} onPress={() => setAdvanced(!advanced)} />
    </View>
    {advanced && <View style={factoryStyles.stack}>
      {gatePolicy === "strict-gates" && <SettingsSwitch label="授权审核本地 Git 检查与项目测试"
        hint={reviewStageActions && reviewLocalChecks ? "本轮按阶段审核，范围见下方说明。" : localCheckHint(tester) + "限单条命令 " + FACTORY_LOCAL_CHECKS.join("、") + "。"}
        value={reviewLocalChecks} disabled={disabled} onValueChange={value => {
          if (!value) setReviewStageActions(false);
          update({ reviewLocalChecks: value });
        }} />}
      {gatePolicy === "strict-gates" && reviewLocalChecks && <SettingsSwitch label="扩展为按阶段审核"
        hint="仅用于可信项目。允许 Gemini 在 Plan 等模式下按阶段审核复合命令、文件和工具操作，包括实现阶段的编辑与依赖安装。发布和合并仍需人工门禁。"
        value={reviewStageActions} disabled={disabled} onValueChange={setReviewStageActions} />}
      <FactoryText theme={theme}>工厂名称</FactoryText>
      <TextInput accessibilityLabel="工厂名称" value={factoryName} onChangeText={value => update({ factoryName: value })}
        maxLength={48} placeholder="留空使用工作区名和任务编号" placeholderTextColor={theme.colors.foregroundMuted}
        editable={!disabled} style={inputStyle(theme)} />
      <FactoryText theme={theme}>任务标题（可选）</FactoryText>
      <TextInput accessibilityLabel="任务标题" value={title} onChangeText={value => update({ title: value })}
        editable={!disabled} style={inputStyle(theme)} />
      <FactoryText theme={theme}>确认策略</FactoryText>
      <View style={factoryStyles.row}>
        {FACTORY_GATE_POLICIES.map(policy => <FactoryButton key={policy} theme={theme} size="sm"
          label={FACTORY_GATE_POLICY_LABELS[policy]} selected={policy === gatePolicy} disabled={disabled}
          onPress={() => update({ gatePolicy: policy })} />)}
      </View>
      <FactoryText theme={theme}>预览与验证轨道</FactoryText>
      <View style={factoryStyles.row}>
        {FACTORY_ENV_TARGETS.map(target => <FactoryButton key={target} theme={theme} size="sm"
          label={FACTORY_ENV_TARGET_LABELS[target]} selected={target === envTarget} disabled={disabled}
          onPress={() => update({ envTarget: target })} />)}
      </View>
      <FactoryText theme={theme}>关联已有 Issue 编号（可选）</FactoryText>
      <TextInput accessibilityLabel="已有 Issue 编号" value={issueNumberText} onChangeText={value => update({ issueNumberText: value })}
        placeholder="如 42，填写后不重复建单" placeholderTextColor={theme.colors.foregroundMuted}
        editable={!disabled} style={inputStyle(theme)} />
      {!issueNumber && <SettingsSwitch label="需求分析后自动创建 Issue"
        hint={settings.confirmPublicRepoIssue ? "公开仓库或可见性未知时先确认。" : "将向代码托管平台发送任务信息。"}
        value={createIssue} disabled={disabled} onValueChange={value => update({ createIssue: value })} />}
    </View>}
  </FactoryCard>;
}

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
    void submit(behavior, success, () => respond({ runId: run.id, agentId, permissionId, behavior, ...(permission?.eventKey && { eventKey: permission.eventKey }) }));
  }

  return <FactoryCard theme={theme} tone="warning" compact={layout.compact}>
    <View style={factoryStyles.row} key={permission.eventKey} onLayout={() => {
      const key = permission.eventKey;
      if (!readOnly && !workspaceArchived && key && !run.permissionEvents?.some(e => e.key === key && e.panelAt)) {
        void shown({ runId: run.id, key, surface: "panel" }).catch(() => {});
      }
    }}>
      <FactoryTag theme={theme} label={`${FACTORY_ROLE_LABELS[permission.role]}待授权`} icon="ShieldCheck" tone="warning" />
      {workspaceArchived && <FactoryTag theme={theme} label="工作区已归档" icon="Archive" tone="muted" />}
    </View>
    <FactoryText theme={theme} kind="title">{brief.headline}</FactoryText>
    {brief.facts.length > 0 && <View style={factoryStyles.row}>
      {brief.facts.map((fact, index) => (
        <FactoryFactPill key={`${fact.label}:${index}`} theme={theme} label={fact.label} tone={fact.tone} />
      ))}
    </View>}
    {brief.summary ? <FactoryText theme={theme} lines={2}>{brief.summary}</FactoryText> : null}
    {workspaceArchived && <FactoryText theme={theme} kind="small" tone="warning">原工作区已归档，无法继续响应该授权请求。</FactoryText>}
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
    <ActionBar key={actionKey} theme={theme} operations={options} pendingAction={pendingAction}
      disabled={disabled} confirming={confirming ? "deny" : null}
      onConfirming={action => setConfirmingDenial(action === "deny" ? actionKey : null)}
      onAction={respondToPermission} />
    <View style={factoryStyles.row}>
      <FactoryGhostButton theme={theme}
        label={showDetails ? FACTORY_COPY.detailsOpen : FACTORY_COPY.detailsClosed}
        icon={showDetails ? "ChevronUp" : "ChevronDown"} active={showDetails}
        onPress={() => setShowDetails(!showDetails)} />
      {!workspaceArchived && (!overview || Boolean(navigation)) && (
        <FactoryGhostButton theme={theme} icon="MessageSquare" label="打开岗位对话"
          onPress={() => openAgent(agentId)} />
      )}
    </View>
    {showDetails && <View style={factoryStyles.stack}>
      <FactoryText theme={theme} kind="small" tone="muted" selectable>{permission.name}</FactoryText>
      {permission.description ? <FactoryFormattedText theme={theme} text={permission.description} boxed /> : null}
    </View>}
  </FactoryCard>;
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
                backgroundColor: active ? theme.colors.surface1 : theme.colors.surface0,
                borderColor: active ? theme.colors.accent : theme.colors.border,
                borderWidth: active ? 1 : 0,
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

export function FactoryGateCard({
  theme, layout, run, readOnly, overview = false, workspaceArchived = false,
}: Surface & { run: FactoryRun; readOnly: boolean; overview?: boolean; workspaceArchived?: boolean }) {
  const gate = run.pendingGate;
  const resolve = useRpc(factoryResolveGateRpc);
  const { pendingAction, submit } = useFactoryAction();
  const [note, setNote] = useState("");
  const [selectedChoiceId, setSelectedChoiceId] = useState<string | null>(null);
  const [publicNote, setPublicNote] = useState("");
  const [cleanup, setCleanup] = useState(run.cleanupWorktreeOnClose);
  const [showDetails, setShowDetails] = useState(false);
  const [showNote, setShowNote] = useState(false);
  const [showPublicNote, setShowPublicNote] = useState(false);
  const [showMore, setShowMore] = useState(false);
  const [confirmState, setConfirmState] = useState<{ key: string; action: FactoryResolveGateInput["action"] } | null>(null);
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
      setSelectedChoiceId(null);
      setNote("");
      return;
    }
    setSelectedChoiceId(choice.id);
    setNote(preset);
  }

  function updateNote(value: string) {
    setNote(value);
    if (selectedChoiceId) {
      const active = parsed.choices.find(item => item.id === selectedChoiceId);
      if (!active || value.trim() !== formatGateChoiceNote(active)) setSelectedChoiceId(null);
    }
  }

  function submitGate(action: FactoryResolveGateInput["action"], success: string, overrideNote?: string) {
    const finalNote = overrideNote !== undefined ? overrideNote : note;
    void submit(action, success, () => resolve({
      ...gateDecision(run.id, activeGate, action, finalNote, publicNote, cleanup), expectedRevision: run.revision,
    }));
  }

  function applyAdvisory(action: FactoryAdvisoryAction, suggestedNote?: string | null) {
    if (disabled || confirmingAction || action === "allow" || action === "deny") return;
    if (!allowed.has(action)) return;
    const matched = advisoryOptions.find(item => item.action === action);
    if (!matched) return;
    const nextNote = suggestedNote?.trim() ? suggestedNote.trim() : note;
    if (suggestedNote?.trim()) {
      setNote(nextNote);
      setSelectedChoiceId(null);
    }
    if (matched.confirm) {
      if (action === "cancel" && hasSecondaryCancel) setShowMore(true);
      setConfirmState({ key: actionKey, action });
      return;
    }
    submitGate(action, matched.success, nextNote);
  }

  function fillAdvisoryNote(text: string) {
    setNote(text);
    setSelectedChoiceId(null);
    setShowNote(true);
  }

  return <FactoryCard theme={theme} tone={tone} compact={layout.compact}>
    <View style={factoryStyles.row}>
      <FactoryTag theme={theme} label={gateKindLabel(gate.kind)} icon={tone === "danger" ? "AlertTriangle" : "ShieldCheck"} tone={tone} />
      {workspaceArchived && <FactoryTag theme={theme} label="工作区已归档" icon="Archive" tone="muted" />}
    </View>
    {headline && !duplicateHeadline && <FactoryText theme={theme} kind="title">{brief.headline}</FactoryText>}
    {brief.facts.length > 0 && <View style={factoryStyles.row}>
      {brief.facts.map((fact, index) => (
        <FactoryFactPill key={`${fact.label}:${index}`} theme={theme} label={fact.label} tone={fact.tone} />
      ))}
    </View>}
    {brief.summary ? <FactoryText theme={theme} lines={2}>{brief.summary}</FactoryText> : null}
    {!workspaceArchived && (release || (retry && gate.stageId === "review")) && <View style={factoryStyles.row}>
      <FactoryText theme={theme} kind="small" tone={localCompletable ? "muted" : "warning"}>
        {run.remotePrObserved || run.prUrl || gate.reviewState ? "已有 PR 记录，不能本地结案" :
          localCompletable ? "提交结案时会再次核验" : "尚未确认远端状态，请核对 Git 配置和访问权限"}
      </FactoryText>
      <FactoryGhostButton theme={theme} label="重新核验远端" icon="RotateCcw" disabled={disabled}
        onPress={() => submitGate("recheck_delivery", "已更新远端核验结果")} />
    </View>}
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
    {gate.allowCleanupToggle && !workspaceArchived && <SettingsSwitch label="合并后清理工作树与分支" value={cleanup}
      disabled={disabled} onValueChange={setCleanup} />}
    {gate.kind === "rework_escalation" && !readOnly && !workspaceArchived &&
      <CommandBar key={gate.id} theme={theme} run={run} />}
    <FactoryPreviewDecisionCard
      theme={theme}
      compact
      run={run}
      readOnly={readOnly}
      workspaceArchived={workspaceArchived}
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
    <ActionBar key={actionKey}
      theme={theme} operations={mainOptions} pendingAction={pendingAction} disabled={disabled}
      confirming={confirmingAction}
      onConfirming={action => setConfirmState(action ? { key: actionKey, action } : null)}
      onAction={submitGate} />
    <View style={factoryStyles.row}>
      {hasDetails && (
        <FactoryGhostButton theme={theme}
          label={showDetails ? FACTORY_COPY.detailsOpen : FACTORY_COPY.detailsClosed}
          icon={showDetails ? "ChevronUp" : "ChevronDown"} active={showDetails}
          onPress={() => setShowDetails(!showDetails)} />
      )}
      <FactoryGhostButton theme={theme}
        label={note.trim() ? `${FACTORY_COPY.note}（已填）` : FACTORY_COPY.note}
        icon="FileText" active={showNote || Boolean(note.trim())}
        onPress={() => setShowNote(!showNote)} />
      {issue && target && !workspaceArchived && (
        <FactoryGhostButton theme={theme}
          label={publicNote.trim() ? `${FACTORY_COPY.publicNote}（已填）` : FACTORY_COPY.publicNote}
          icon="MessageSquare" active={showPublicNote || Boolean(publicNote.trim())}
          tone={publicNote.trim() ? "danger" : undefined}
          onPress={() => setShowPublicNote(!showPublicNote)} />
      )}
      {hasSecondaryCancel && (
        <FactoryGhostButton theme={theme}
          label={FACTORY_COPY.more}
          icon={showMore ? "ChevronUp" : "ChevronDown"} active={showMore}
          onPress={() => {
            const next = !showMore;
            setShowMore(next);
            if (!next && confirmState?.action === "cancel") setConfirmState(null);
          }} />
      )}
    </View>
    {hasDetails && showDetails && <View style={factoryStyles.stack}>
      {close && <FactoryFormattedText theme={theme} text={mergeConfirmation(gate.mergeTarget)} boxed />}
      {issue && target ? <View style={factoryStyles.stack}>
        <FactoryText theme={theme} kind="small" tone="muted" selectable>Issue 标题 · {target.title}</FactoryText>
        <FactoryFormattedText theme={theme} text={target.body} boxed />
        {gate.summary.startsWith("自动建单失败") && (
          <FactoryFormattedText theme={theme} text={gate.summary} tone="danger" kind="small" />
        )}
      </View> : <View style={factoryStyles.stack}>
        {release && run.deliveryReport && <FactoryFormattedText theme={theme} text={run.deliveryReport} boxed />}
        {parsed.lead && <FactoryFormattedText theme={theme} text={parsed.lead} boxed />}
        {parsed.tail && <FactoryFormattedText theme={theme} text={parsed.tail} kind="small" tone="muted" />}
      </View>}
      {stageFindings.length > 0 && (
        <FactoryLines theme={theme} label={`本阶段发现（${stageFindings.length} 项）`} values={stageFindings} />
      )}
    </View>}
    {showNote && <View style={{ gap: 6 }}>
      <FactoryText theme={theme} kind="small" tone="muted">
        {issue ? "内部意见（仅本地留档，不外发）" : "处理意见（可选）"}
      </FactoryText>
      <TextInput accessibilityLabel={issue ? "内部备注" : "处理意见"} value={note} onChangeText={updateNote}
        placeholder={parsed.choices.length >= 2 ? "点击上方方案自动填入，或补充自定义要求" : "补充处理意见（可选）"}
        placeholderTextColor={theme.colors.foregroundMuted}
        multiline editable={!disabled} style={[inputStyle(theme), { minHeight: 64, textAlignVertical: "top" }]} />
    </View>}
    {showPublicNote && issue && target && !workspaceArchived && <View style={{ gap: 6 }}>
      <FactoryText theme={theme} kind="small" tone="danger">公开追加到 Issue 正文（可选，会外发）</FactoryText>
      <TextInput accessibilityLabel="公开追加到 Issue 正文" value={publicNote} onChangeText={setPublicNote}
        multiline editable={!disabled} style={[inputStyle(theme), { minHeight: 58, textAlignVertical: "top" }]} />
    </View>}
    {hasSecondaryCancel && showMore && (
      <ActionBar key={actionKey + ":more"}
        theme={theme} operations={[terminate]} pendingAction={pendingAction} disabled={disabled}
        confirming={confirmingAction}
        onConfirming={action => setConfirmState(action ? { key: actionKey, action } : null)}
        onAction={submitGate} />
    )}
  </FactoryCard>;
}

function FactoryRunControls({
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

  return <View style={factoryStyles.stack}>
    {workspaceArchived && <FactoryText theme={theme} kind="small" tone="muted">
      {allowed.includes("complete_verified")
        ? "原工作区已归档，可核验远端 PR 合并状态并完成任务，或终止任务。"
        : "原工作区已归档，仅可终止任务。"}
    </FactoryText>}
    {run.pendingHandoff && <FactoryText theme={theme} tone="warning">
      待处理交接 · {FACTORY_ROLE_LABELS[run.pendingHandoff.role]} · {run.pendingHandoff.candidate
        ? "任命 " + run.pendingHandoff.candidate.name + " / " + run.pendingHandoff.candidate.model
        : run.pendingHandoff.action === "dismiss" ? "解聘" : "恢复默认安排"}
    </FactoryText>}
    <ActionBar key={controlKey}
      theme={theme} operations={primaryOptions} pendingAction={pendingAction} disabled={disabled}
      confirming={confirmingAction}
      onConfirming={action => setConfirmState(action ? { key: controlKey, action } : null)}
      onAction={executeControl} />
    {secondaryOptions.length > 0 && <View style={factoryStyles.stack}>
      <View style={factoryStyles.row}>
        <FactoryGhostButton theme={theme}
          label={FACTORY_COPY.more}
          icon={showMore ? "ChevronUp" : "ChevronDown"} active={showMore}
          onPress={() => {
            const next = !showMore;
            setShowMore(next);
            if (!next && confirmState && !primarySet.has(confirmState.action)) setConfirmState(null);
          }} />
      </View>
      {showMore && (
        <ActionBar key={controlKey + ":more"}
          theme={theme} operations={secondaryOptions} pendingAction={pendingAction} disabled={disabled}
          confirming={confirmingAction}
          onConfirming={action => setConfirmState(action ? { key: controlKey, action } : null)}
          onAction={executeControl} />
      )}
    </View>}
  </View>;
}

function FactoryInterruptedCard({
  theme, layout, run, readOnly, workspaceArchived = false,
}: Surface & { run: FactoryRun; readOnly: boolean; workspaceArchived?: boolean }) {
  const [showDetails, setShowDetails] = useState(false);
  const stage = run.stages.find(item => item.id === run.currentStageId);
  const failed = run.status === "failed" || run.status === "stop_unconfirmed";
  const tone = failed ? "danger" : "warning";
  const brief = buildDecisionBrief(run, workspaceArchived);
  const hasDetailContent = Boolean(stage?.error || stage?.summary || (stage?.findings.length ?? 0) > 0 || brief.detailLines.length > 0);
  return <FactoryCard theme={theme} tone={tone} compact={layout.compact}>
    <View style={factoryStyles.row}>
      <FactoryTag theme={theme} icon={failed ? "AlertTriangle" : "Pause"} tone={tone}
        label={run.detached ? "待接回 · 岗位可能仍在运行" : run.status === "stop_unconfirmed" ? "停止未确认" : run.status === "stopping" ? "停止中" : failed ? "执行受阻" : "已暂停任务"} />
      {workspaceArchived && <FactoryTag theme={theme} label="工作区已归档" icon="Archive" tone="muted" />}
    </View>
    <FactoryText theme={theme} kind="title">{brief.headline}</FactoryText>
    {brief.facts.length > 0 && <View style={factoryStyles.row}>
      {brief.facts.map((fact, index) => (
        <FactoryFactPill key={`${fact.label}:${index}`} theme={theme} label={fact.label} tone={fact.tone} />
      ))}
    </View>}
    {brief.summary ? <FactoryText theme={theme} lines={2}>{brief.summary}</FactoryText> : null}
    <FactoryRunControls theme={theme} run={run} readOnly={readOnly} workspaceArchived={workspaceArchived} />
    {hasDetailContent && <View style={factoryStyles.stack}>
      <View style={factoryStyles.row}>
        <FactoryGhostButton theme={theme}
          label={showDetails ? FACTORY_COPY.detailsOpen : FACTORY_COPY.detailsClosed}
          icon={showDetails ? "ChevronUp" : "ChevronDown"} active={showDetails}
          onPress={() => setShowDetails(!showDetails)} />
      </View>
      {showDetails && <View style={factoryStyles.stack}>
        {stage?.error && <FactoryFormattedText theme={theme} text={stage.error} tone="danger" boxed />}
        {stage?.summary && stage.summary !== stage.error && <FactoryFormattedText theme={theme} text={stage.summary} boxed />}
        {(stage?.findings.length ?? 0) > 0 && (
          <FactoryLines theme={theme} label={`本阶段发现（${stage!.findings.length} 项）`} values={stage!.findings} />
        )}
        {!stage?.error && !stage?.summary && brief.detailLines.length > 0 && (
          <FactoryFormattedText theme={theme} text={brief.detailLines.join("\n")} boxed />
        )}
      </View>}
    </View>}
  </FactoryCard>;
}

function FactoryLines({ theme, label, values }: { theme: FactoryTheme; label: string; values: readonly string[] }) {
  if (!values.length) return null;
  const formatted = values.map(item => /^([-*•]|\d+[.)]|P[0-3]\b)/.test(item.trim()) ? item.trim() : `• ${item.trim()}`).join("\n");
  return (
    <View style={{ gap: 6 }}>
      <FactoryText theme={theme} kind="small" tone="muted">{label}</FactoryText>
      <FactoryFormattedText theme={theme} text={formatted} />
    </View>
  );
}

function StageElapsed({ theme, run, id }: { theme: FactoryTheme; run: FactoryRun; id: FactoryStageId }) {
  const stage = run.stages.find(item => item.id === id);
  const meta = FACTORY_STAGE_META[id];
  const running = !meta.isTerminal && run.status === "running" && run.currentStageId === id && !stage?.finishedAt;
  const waitingGate = run.currentStageId === id &&
    (run.status === "waiting_gate" ||
      (Boolean(meta.isGate) && run.status !== "completed" && run.status !== "canceled" && !stage?.finishedAt));
  const live = running || waitingGate;
  const now = useFactoryClock(live);
  const label = formatStageElapsedLabel(run, id, live ? now : Date.parse(run.updatedAt));
  if (!label) return null;
  return <FactoryText theme={theme} kind="small" tone="muted">{label}</FactoryText>;
}

function RunElapsed({ theme, run }: { theme: FactoryTheme; run: FactoryRun }) {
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

export function FactoryStageDetail({ theme, layout, run, selected }: Surface & { run: FactoryRun; selected: FactoryStageId }) {
  const stage = run.stages.find(item => item.id === selected);
  const history = run.history.filter(entry => entry.stageId === selected).slice().reverse();
  const prUrl = stage?.artifacts.prUrl ?? (selected === "deliver" || selected === "review" ? run.prUrl : null);
  const reviewUrl = stage?.artifacts.reviewUrl ?? (selected === "review" ? run.reviewUrl : null);
  const repoUrl = (stage?.artifacts.prUrl ?? run.prUrl)?.match(/^(https?:\/\/[^/]+\/[^/]+\/[^/]+)\/pulls?\/\d+/i)?.[1];
  const commit = stage?.artifacts.commitSha;
  const commitUrl = repoUrl && commit && /^[\da-f]{7,64}$/i.test(commit) ? `${repoUrl}/commit/${commit}` : null;
  return (
    <FactoryCard theme={theme} compact={layout.compact}>
      <View style={factoryStyles.row}>
        <FactoryText theme={theme} kind="title">{stageTitle(run, selected)}</FactoryText>
        {stage && <FactoryTag theme={theme} label={stageStatusPresentation(run, selected)[0]} tone={stageStatusPresentation(run, selected)[1]} />}
        {stage && stage.attempt > 0 && <FactoryText theme={theme} kind="small" tone="muted">
          第 {stage.attempt} 次执行
        </FactoryText>}
      </View>
      <StageElapsed theme={theme} run={run} id={selected} />
      {selected === "intake" && <FactoryLines theme={theme} label="验收标准" values={run.acceptanceCriteria} />}
      {selected === "design" && run.designNotes && <FactoryFormattedText theme={theme} text={run.designNotes} boxed />}
      {selected === "deliver" && run.deliveryReport && <FactoryFormattedText theme={theme} text={run.deliveryReport} boxed />}
      {stage?.summary && stage.summary !== (selected === "design" ? run.designNotes : selected === "deliver" ? run.deliveryReport : null) &&
        <FactoryFormattedText theme={theme} text={stage.summary} />}
      {stage?.error && <FactoryFormattedText theme={theme} text={stage.error} tone="danger" />}
      <FactoryLines theme={theme} label="检查发现" values={stage?.findings ?? []} />
      <FactoryLines theme={theme} label="产物文件" values={stage?.artifacts.changedFiles ?? []} />
      <FactoryLines theme={theme} label="验证命令" values={stage?.artifacts.verificationCommands ?? []} />
      {selected === "test" && stage && (stage.status === "passed" || stage.status === "rework" || stage.status === "failed") &&
        !stage.artifacts.verificationCommands.some(command => command.trim()) &&
        <FactoryTag theme={theme} tone="warning" icon="AlertTriangle" label="未附验证命令证据" />}
      {commitUrl ? <FactoryLink theme={theme} label={`提交 ${commit}`} url={commitUrl} /> :
        commit && <FactoryText theme={theme} selectable>提交 · {commit}</FactoryText>}
      {prUrl && <FactoryLink theme={theme} label="打开 PR" url={prUrl} />}
      {reviewUrl && <FactoryLink theme={theme} label="打开评审" url={reviewUrl} />}
      {stage?.artifacts.previewUrl && <FactoryLink theme={theme} label="打开开发预览" url={stage.artifacts.previewUrl} />}
      {stage?.artifacts.reportUrl && <FactoryLink theme={theme} label="测试报告 / 回放" url={stage.artifacts.reportUrl} />}
      {stage?.artifacts.videoUrl && <FactoryLink theme={theme} label="验证录屏" url={stage.artifacts.videoUrl} />}
      {history.length > 0 ? (
        <View style={factoryStyles.stack}>
          <FactoryText theme={theme} kind="small" tone="muted">执行时间线</FactoryText>
          {history.map(entry => (
            <View key={entry.id} style={{ borderLeftWidth: 2, borderLeftColor: theme.colors.border, paddingLeft: 10, gap: 4 }}>
              <FactoryText theme={theme} kind="small" tone="muted">{new Date(entry.at).toLocaleString()} · {FACTORY_ROLE_LABELS[entry.role]}</FactoryText>
              <FactoryFormattedText theme={theme} text={entry.detail} />
            </View>
          ))}
        </View>
      ) : <FactoryText theme={theme} tone="muted">此阶段暂无执行记录。</FactoryText>}
    </FactoryCard>
  );
}

export function FactoryRunTimeline({ theme, layout, run }: Surface & { run: FactoryRun }) {
  const entries = run.history.slice().reverse();
  return (
    <FactoryCard theme={theme} compact={layout.compact}>
      <View style={factoryStyles.row}>
        <FactoryText theme={theme} kind="title">完整时间线</FactoryText>
        <FactoryTag theme={theme} label={String(entries.length)} tone="muted" />
      </View>
      {entries.length > 0 ? entries.map(entry => {
        const tone = entry.event === "failed" || entry.event === "canceled" || entry.event === "workspace_archive_failed" ? "danger"
          : ["rework", "changes_requested", "blocked", "waiting_gate", "escalate", "permission_requested", "workspace_archive_skipped"].includes(entry.event) ? "warning"
          : ["completed", "manual_complete", "pass", "approved", "ready", "proceed", "workspace_archived"].includes(entry.event) ? "success" : "muted";
        return (
          <View key={entry.id} style={{ borderLeftWidth: 2, borderLeftColor: theme.colors.border, paddingLeft: 10, gap: 4 }}>
            <View style={factoryStyles.row}>
              <FactoryTag theme={theme} label={historyEventLabel(entry.event)} tone={tone} />
              <FactoryText theme={theme} kind="small" tone="muted">
                {stageTitle(run, entry.stageId)} · {FACTORY_ROLE_LABELS[entry.role]} · {new Date(entry.at).toLocaleString()}
              </FactoryText>
            </View>
            <FactoryFormattedText theme={theme} text={entry.detail} kind="small" />
          </View>
        );
      }) : <FactoryText theme={theme} tone="muted">暂无执行时间线记录。</FactoryText>}
    </FactoryCard>
  );
}

export function FactoryWorkspacePanel(props: PluginWorkspacePanelProps) {
  const workspaceLayout = useWorkspaceLayout(props.workspaceId);
  const target = factoryPanelRunId(workspaceLayout, props.tab.id);
  return <FactoryPanelContent key={props.workspaceId + ":" + (target ? target + ":" + props.revision : "current")} {...props} target={target} />;
}

function isInterruptedUrgent(run: FactoryRun) {
  return !run.pendingPermission && !run.pendingGate &&
    ["paused", "failed", "stopping", "stop_unconfirmed"].includes(run.status);
}

export function FactoryUrgentActions({
  props, run, readOnly, overview = false, workspaceArchived = false,
}: {
  props: PluginSurfaceProps;
  run: FactoryRun;
  readOnly: boolean;
  overview?: boolean;
  workspaceArchived?: boolean;
}) {
  const { theme, layout, navigation } = props;
  const interrupted = isInterruptedUrgent(run);
  return <>
    {run.pendingPermission && <FactoryErrorBoundary theme={theme} label="待授权" key={run.pendingPermission.permissionId}>
      <FactoryPermissionCard overview={overview} workspaceArchived={workspaceArchived} host={props.host} theme={theme} layout={layout} navigation={navigation} run={run} readOnly={readOnly} />
    </FactoryErrorBoundary>}
    {interrupted && <FactoryErrorBoundary theme={theme} label="受阻与暂缓" key={`${run.id}:${run.status}:${run.currentStageId}`}>
      <FactoryInterruptedCard theme={theme} layout={layout} run={run} readOnly={readOnly} workspaceArchived={workspaceArchived} />
    </FactoryErrorBoundary>}
    {run.pendingGate && <FactoryErrorBoundary theme={theme} label="待确认" key={run.pendingGate.id}>
      <FactoryGateCard theme={theme} layout={layout} run={run} readOnly={readOnly} overview={overview} workspaceArchived={workspaceArchived} />
    </FactoryErrorBoundary>}
  </>;
}

function RunSummaryCard({
  props, run, readOnly, onStart, overview = false, workspaceArchived = false, showControls = true,
  showArchivedTag = true, onReturnBoard, drawerOpen, onToggleDrawer,
}: {
  props: PluginSurfaceProps;
  run: FactoryRun;
  readOnly: boolean;
  onStart?: () => void;
  overview?: boolean;
  workspaceArchived?: boolean;
  showControls?: boolean;
  showArchivedTag?: boolean;
  onReturnBoard?: () => void;
  drawerOpen?: boolean;
  onToggleDrawer?: () => void;
}) {
  const { theme, layout, navigation, host } = props;
  const [expanded, setExpanded] = useState(false);
  const [showReport, setShowReport] = useState(false);
  const openAgent = useOpenAgent(run.workspaceId, navigation, host.id, overview, workspaceArchived);
  const active = isActiveRun(run);
  const agentId = run.pendingPermission?.agentId ?? run.activeAgentId ??
    run.stages.find(stage => stage.id === run.currentStageId)?.agentId ?? run.roleAgents[run.currentRole]?.agentId;
  const showAgentAction = Boolean(active && !workspaceArchived && agentId && (!overview || navigation));
  const [label, tone] = runStatusPresentation(run);
  const progress = runProgressFraction(run);
  const rawResult = !active ? (run.deliveryReport || run.history.at(-1)?.detail || null) : null;
  const resultSummary = rawResult ? summarizeDecisionText(rawResult, 160).brief : "";
  const deliveryReport = run.deliveryReport?.trim() ? run.deliveryReport : null;
  const location = formatDetailSubtitle(run);
  const renderControls = showControls && !isInterruptedUrgent(run);
  const reworkTagLabel = run.status === "completed"
    ? `历史返工 ${run.reworkCount} 轮`
    : run.status === "canceled"
      ? `返工 ${run.reworkCount} 轮`
      : `返工 ${run.reworkCount} / ${run.maxAutoRework}`;
  const reworkTagTone = run.status === "completed" || run.status === "canceled" ? "muted" : "warning";
  return <FactoryCard theme={theme} compact={layout.compact}>
    <View style={factoryStyles.row}>
      <FactoryTag theme={theme} label={label} tone={tone} />
      {workspaceArchived && showArchivedTag && <FactoryTag theme={theme} label="工作区已归档" icon="Archive" tone="muted" />}
      <FactoryText theme={theme} kind="title">{runTitle(run)}</FactoryText>
    </View>
    {(overview || workspaceArchived) && location ? <FactoryText theme={theme} kind="small" tone="muted">{location}</FactoryText> : null}
    <FactoryProgressBar theme={theme} ratio={progress.ratio} tone={tone} />
    <SupervisorBrief theme={theme} run={run} />
    {!readOnly && !workspaceArchived && !run.completedAt && run.pendingGate?.kind !== "rework_escalation" && <CommandBar key={run.id} theme={theme} run={run} />}
    <View style={factoryStyles.row}>
      <FactoryText theme={theme} kind="small">{formatRunProgressSummary(run)}</FactoryText>
      <RunElapsed theme={theme} run={run} />
      {run.reworkCount > 0 && <FactoryTag theme={theme} label={reworkTagLabel} tone={reworkTagTone} />}
    </View>
    <FactoryText theme={theme} kind="small" tone="muted">
      创建于 {new Date(run.createdAt).toLocaleString()} · 更新于 {new Date(run.updatedAt).toLocaleString()}
      {run.completedAt ? ` · 结束于 ${new Date(run.completedAt).toLocaleString()}` : ""}
    </FactoryText>
    {resultSummary ? <FactoryText theme={theme} selectable lines={2}>{resultSummary}</FactoryText> : null}
    <View style={factoryStyles.row}>
      {onStart && <FactoryButton theme={theme} label="新建任务" variant="primary" icon="Plus" onPress={onStart} />}
      {showAgentAction && agentId && (
        <FactoryButton theme={theme} size="sm" icon="MessageSquare" label="当前岗位对话" onPress={() => openAgent(agentId)} />
      )}
      {run.prUrl && <FactoryLink theme={theme} label="打开 PR" url={run.prUrl} />}
      {run.reviewUrl && <FactoryLink theme={theme} label="打开评审" url={run.reviewUrl} />}
      {run.issueNumber !== null && (run.issueUrl
        ? <FactoryLink theme={theme} label={`Issue #${run.issueNumber}`} url={run.issueUrl} />
        : <FactoryTag theme={theme} label={`Issue #${run.issueNumber}`} icon="FileText" tone="info" />)}
      {deliveryReport && (
        <FactoryGhostButton theme={theme} label={showReport ? "收起交付报告" : "查阅交付报告"}
          icon={showReport ? "ChevronUp" : "ChevronDown"} active={showReport}
          onPress={() => setShowReport(!showReport)} />
      )}
      <FactoryGhostButton theme={theme} label={expanded ? "收起原始需求" : "原始需求"} icon={expanded ? "ChevronUp" : "ChevronDown"}
        active={expanded} onPress={() => setExpanded(!expanded)} />
      {onReturnBoard && <FactoryGhostButton theme={theme} label="返回看板" onPress={onReturnBoard} />}
      {onToggleDrawer && (
        <FactoryGhostButton theme={theme}
          label={drawerOpen ? FACTORY_COPY.detailsOpen : FACTORY_COPY.detailsClosed}
          icon={drawerOpen ? "ChevronUp" : "ChevronDown"} active={Boolean(drawerOpen)}
          onPress={onToggleDrawer} />
      )}
    </View>
    {showReport && deliveryReport && <FactoryFormattedText theme={theme} text={deliveryReport} boxed />}
    {expanded && <FactoryFormattedText theme={theme} text={run.requirement} boxed />}
    <FactoryPreviewDecisionCard
      theme={theme}
      compact
      run={run}
      readOnly={readOnly}
      workspaceArchived={workspaceArchived}
    />
    {renderControls && <FactoryRunControls theme={theme} run={run} readOnly={readOnly} workspaceArchived={workspaceArchived} />}
  </FactoryCard>;
}

export function FactoryRunSummary({
  props, run, readOnly, onStart, overview = false, workspaceArchived = false, showArchivedTag = true,
}: {
  props: PluginSurfaceProps;
  run: FactoryRun;
  readOnly: boolean;
  onStart?: () => void;
  overview?: boolean;
  workspaceArchived?: boolean;
  showArchivedTag?: boolean;
}) {
  return <RunSummaryCard props={props} run={run} readOnly={readOnly} onStart={onStart}
    overview={overview} workspaceArchived={workspaceArchived} showArchivedTag={showArchivedTag} />;
}

const detailSections = ["进度与流程", "阶段详情", "团队岗位", "完整时间线"] as const;
const panelSections = [...detailSections, "历史记录"] as const;
type DetailSection = typeof detailSections[number];
type PanelSection = typeof panelSections[number];

export function FactoryRunRecordDetail({
  props, run, snapshot, readOnly, overview = true, workspaceArchived = false,
}: {
  props: PluginSurfaceProps;
  run: FactoryRun;
  snapshot: FactoryOverviewSnapshot;
  readOnly: boolean;
  overview?: boolean;
  workspaceArchived?: boolean;
}) {
  const { theme, layout, host } = props;
  const [showArchiveTabs, setShowArchiveTabs] = useState(false);
  const [section, setSection] = useState<DetailSection>("进度与流程");
  const [selection, setSelection] = useState<{ runId: string; stageId: FactoryStageId; current: FactoryStageId } | null>(null);
  const selected = selection?.runId === run.id ? selection : null;
  const stageId = selected?.stageId ?? run.currentStageId;
  return <>
    <FactoryErrorBoundary theme={theme} key={run.id + ":urgent"} label="待处理任务">
      <FactoryUrgentActions props={props} run={run} readOnly={readOnly} overview={overview} workspaceArchived={workspaceArchived} />
    </FactoryErrorBoundary>
    <FactoryRunSummary key={run.id} props={props} run={run} readOnly={readOnly} overview={overview}
      workspaceArchived={workspaceArchived} showArchivedTag={!needsUserAttention(run)} />
    <View style={factoryStyles.row}>
      <FactoryGhostButton
        theme={theme}
        icon={showArchiveTabs ? "ChevronUp" : "ChevronDown"}
        active={showArchiveTabs}
        label={showArchiveTabs ? "收起任务详情" : "查看流程、岗位和时间线"}
        onPress={() => setShowArchiveTabs(!showArchiveTabs)}
      />
    </View>
    {showArchiveTabs && <>
      <View style={factoryStyles.row}>
        <SegmentedControl theme={theme} options={detailSections.map(name => [name, name] as const)}
            value={section} onChange={name => {
            if (name === "阶段详情" && !selected) {
              setSelection({ runId: run.id, stageId, current: run.currentStageId });
            }
            setSection(name);
          }} />
      </View>
      {selected && stageId !== run.currentStageId && <FactoryButton theme={theme} variant="primary"
        label={`${selected.current !== run.currentStageId ? "已推进到" : "当前为"}${stageTitle(run, run.currentStageId)} · 回到当前阶段`}
        onPress={() => {
          setSelection({ runId: run.id, stageId: run.currentStageId, current: run.currentStageId });
          setSection("阶段详情");
        }} />}
      <FactoryErrorBoundary theme={theme} label={section} key={run.id + section + (section === "阶段详情" ? stageId : "")}>
        {section === "进度与流程" && <FactoryFlowchart theme={theme} layout={layout} run={run} selected={stageId}
          onSelect={next => {
            setSelection({ runId: run.id, stageId: next, current: run.currentStageId });
            setSection("阶段详情");
          }} />}
        {section === "阶段详情" && <FactoryStageDetail theme={theme} layout={layout} run={run} selected={stageId} />}
        {section === "团队岗位" && <FactoryRoster {...props} readOnly={readOnly} run={run} snapshot={snapshot} hostId={host.id} overview={overview} workspaceArchived={workspaceArchived} />}
        {section === "完整时间线" && <FactoryRunTimeline theme={theme} layout={layout} run={run} />}
      </FactoryErrorBoundary>
    </>}
  </>;
}

function HistoryList({ theme, title, runs, activeWorkspaceIds, hostOnline, showWorkspace, onSelect }: {
  theme: FactoryTheme;
  title: string;
  runs: FactoryRun[];
  activeWorkspaceIds: ReadonlySet<string>;
  hostOnline: boolean;
  showWorkspace: boolean;
  onSelect(run: FactoryRun): void;
}) {
  if (!runs.length) return null;
  return <FactoryCard theme={theme} compact>
    <View style={factoryStyles.row}>
      <FactoryText theme={theme} kind="title">{title}</FactoryText>
      <FactoryTag theme={theme} label={String(runs.length)} tone="muted" />
    </View>
    {runs.map(run => {
      const [label, tone] = runStatusPresentation(run);
      const archived = isRunWorkspaceArchived(run.workspaceId, activeWorkspaceIds, hostOnline);
      const subtitle = showWorkspace ? formatDetailSubtitle(run) : "";
      return <Pressable accessibilityRole="button" key={run.id} onPress={() => onSelect(run)}
        style={({ pressed }) => ({
          paddingVertical: 8, borderBottomWidth: 1, borderColor: theme.colors.border,
          backgroundColor: pressed ? theme.colors.surface2 : theme.colors.surface1, gap: 4,
        })}>
        <FactoryText theme={theme} lines={1}>{runTitle(run)}</FactoryText>
        <View style={factoryStyles.row}>
          <FactoryTag theme={theme} label={label} tone={tone} />
          {archived && <FactoryTag theme={theme} label="工作区已归档" icon="Archive" tone="muted" />}
          {subtitle ? (
            <FactoryText theme={theme} kind="small" tone="muted" lines={1}>{subtitle}</FactoryText>
          ) : null}
          <FactoryText theme={theme} kind="small" tone="muted">{new Date(run.createdAt).toLocaleString()}</FactoryText>
        </View>
      </Pressable>;
    })}
  </FactoryCard>;
}

function RunHistory({ theme, workspaceRuns, projectRuns, activeWorkspaceIds, hostOnline, onSelect }: {
  theme: FactoryTheme;
  workspaceRuns: FactoryRun[];
  projectRuns: FactoryRun[];
  activeWorkspaceIds: ReadonlySet<string>;
  hostOnline: boolean;
  onSelect(run: FactoryRun): void;
}) {
  if (!workspaceRuns.length && !projectRuns.length) {
    return <FactoryCard theme={theme} compact>
      <FactoryText theme={theme} tone="muted">暂无历史记录。</FactoryText>
    </FactoryCard>;
  }
  return <View style={factoryStyles.stack}>
    <HistoryList theme={theme} title="本工作区历史" runs={workspaceRuns}
      activeWorkspaceIds={activeWorkspaceIds} hostOnline={hostOnline} showWorkspace={false} onSelect={onSelect} />
    <HistoryList theme={theme} title="同项目其他工作区（含已归档）" runs={projectRuns}
      activeWorkspaceIds={activeWorkspaceIds} hostOnline={hostOnline} showWorkspace onSelect={onSelect} />
  </View>;
}

function ActiveRunStrip({
  theme, run, drawerOpen, onToggleDrawer, onStart, onReturnBoard,
}: {
  theme: FactoryTheme;
  run: FactoryRun;
  drawerOpen: boolean;
  onToggleDrawer(): void;
  onStart?: () => void;
  onReturnBoard?: () => void;
}) {
  const [label, tone] = runStatusPresentation(run);
  return <FactoryCard theme={theme} compact>
    <View style={factoryStyles.row}>
      <FactoryTag theme={theme} label={label} tone={tone} />
      <View style={{ flex: 1, minWidth: 120 }}>
        <FactoryText theme={theme} lines={1}>{runTitle(run)}</FactoryText>
      </View>
      <FactoryText theme={theme} kind="small" tone="muted">
        {stageTitle(run, run.currentStageId)} · {FACTORY_ROLE_LABELS[run.currentRole]}
      </FactoryText>
      <RunElapsed theme={theme} run={run} />
      {onStart && <FactoryButton theme={theme} size="sm" icon="Plus" label="新建任务" onPress={onStart} />}
      {onReturnBoard && <FactoryGhostButton theme={theme} label="返回看板" onPress={onReturnBoard} />}
      <FactoryGhostButton theme={theme}
        label={drawerOpen ? FACTORY_COPY.detailsOpen : FACTORY_COPY.detailsClosed}
        icon={drawerOpen ? "ChevronUp" : "ChevronDown"} active={drawerOpen}
        onPress={onToggleDrawer} />
    </View>
  </FactoryCard>;
}

function CompactOverseeCard({
  theme, run, readOnly, workspaceArchived, drawerOpen, onToggleDrawer, onStart, onReturnBoard,
}: {
  theme: FactoryTheme;
  run: FactoryRun;
  readOnly: boolean;
  workspaceArchived: boolean;
  drawerOpen: boolean;
  onToggleDrawer(): void;
  onStart?: () => void;
  onReturnBoard?: () => void;
}) {
  const [label, tone] = runStatusPresentation(run);
  const progress = runProgressFraction(run);
  const runningControls = controlActionKinds(run, workspaceArchived, Boolean(manualCompleteTarget(run))).length > 0;
  const reworkTagLabel = run.status === "completed"
    ? `历史返工 ${run.reworkCount} 轮`
    : run.status === "canceled"
      ? `返工 ${run.reworkCount} 轮`
      : `返工 ${run.reworkCount} / ${run.maxAutoRework}`;
  const reworkTagTone = run.status === "completed" || run.status === "canceled" ? "muted" : "warning";
  return <FactoryCard theme={theme} compact>
    <View style={factoryStyles.row}>
      <FactoryTag theme={theme} label={label} tone={tone} />
      {workspaceArchived && <FactoryTag theme={theme} label="工作区已归档" icon="Archive" tone="muted" />}
      <View style={{ flex: 1, minWidth: 120 }}>
        <FactoryText theme={theme} kind="title" lines={1}>{runTitle(run)}</FactoryText>
      </View>
    </View>
    <FactoryProgressBar theme={theme} ratio={progress.ratio} tone={tone} />
    <SupervisorBrief theme={theme} run={run} />
    {!readOnly && !workspaceArchived && !run.completedAt && run.pendingGate?.kind !== "rework_escalation" && <CommandBar key={run.id} theme={theme} run={run} />}
    <View style={factoryStyles.row}>
      <FactoryText theme={theme} kind="small" tone="muted">{formatRunProgressSummary(run)}</FactoryText>
      <RunElapsed theme={theme} run={run} />
      {run.reworkCount > 0 && <FactoryTag theme={theme} label={reworkTagLabel} tone={reworkTagTone} />}
    </View>
    {runningControls && <FactoryRunControls theme={theme} run={run} readOnly={readOnly} workspaceArchived={workspaceArchived} />}
    <View style={factoryStyles.row}>
      {onStart && <FactoryButton theme={theme} size="sm" variant="primary" icon="Plus" label="新建任务" onPress={onStart} />}
      {run.issueNumber !== null && (run.issueUrl
        ? <FactoryLink theme={theme} label={`Issue #${run.issueNumber}`} url={run.issueUrl} />
        : <FactoryTag theme={theme} label={`Issue #${run.issueNumber}`} icon="FileText" tone="info" />)}
      {run.prUrl && <FactoryLink theme={theme} label="打开 PR" url={run.prUrl} />}
      {run.reviewUrl && <FactoryLink theme={theme} label="打开评审" url={run.reviewUrl} />}
      {onReturnBoard && <FactoryGhostButton theme={theme} label="返回看板" onPress={onReturnBoard} />}
      <FactoryGhostButton theme={theme}
        label={drawerOpen ? FACTORY_COPY.detailsOpen : FACTORY_COPY.detailsClosed}
        icon={drawerOpen ? "ChevronUp" : "ChevronDown"} active={drawerOpen}
        onPress={onToggleDrawer} />
    </View>
  </FactoryCard>;
}

function FactoryPanelContent(props: PluginWorkspacePanelProps & { target: string | null }) {
  const { workspaceId, theme, layout, target, host } = props;
  const feed = useFactoryFeed();
  const { snapshot } = feed;
  const hosts = useHosts();
  const hostOnline = hosts.some(item => item.serverId === host.id && item.status === "online") ||
    feed.connectionState === "connected";
  const workspaceQuery = useMemo(() => ({ hosts: [host.id], where: isLiveWorkspace }), [host.id]);
  const liveWorkspaces = useWorkspaces(workspaceQuery);
  const activeWorkspaceIds = useMemo(() => new Set(liveWorkspaces.map(item => item.id)), [liveWorkspaces]);
  const projectId = useWorkspace(workspaceId, item => item.projectId);
  const currentProjectName = useWorkspace(workspaceId, item => item.projectDisplayName);
  const openAgent = useOpenAgent(workspaceId, props.navigation, host.id);
  const settings = useSettings(factorySettings);
  const [creating, setCreating] = useState(false);
  const [historyId, setHistoryId] = useState(target);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [section, setSection] = useState<PanelSection>("进度与流程");
  const [selection, setSelection] = useState<{ runId: string; stageId: FactoryStageId; current: FactoryStageId } | null>(null);
  const { workspaceRuns, projectRuns } = partitionProjectRuns(snapshot?.runs ?? [], workspaceId, [currentProjectName]);
  const tester = effectiveAppointment(snapshot?.appointments ?? [], "tester", { id: "", projectId: projectId ?? undefined });
  const current = pickWorkspaceRun(workspaceRuns, workspaceId);
  const visible = historyId
    ? workspaceRuns.find(run => run.id === historyId) ?? projectRuns.find(run => run.id === historyId)
    : current;
  const hasActive = Boolean(current && isActiveRun(current));
  const foreignWorkspace = Boolean(visible && visible.workspaceId !== workspaceId);
  const visibleArchived = Boolean(visible && isRunWorkspaceArchived(visible.workspaceId, activeWorkspaceIds, hostOnline));
  const workers = snapshot?.unfinishedWorkers.filter(item => item.workspaceId === workspaceId) ?? [];
  const readOnly = factoryReadOnly(feed);
  const reason = hasActive ? "当前流水线结束后可新建任务" : workers.length ? "旧岗位结束后可新建任务" :
    readOnly ? "只读期间无法启动任务" : snapshot?.appointmentWarning ?? null;
  const form = !hasActive && (creating || (!current && !historyId));
  const selected = visible && selection?.runId === visible.id ? selection : null;
  const stageId = selected?.stageId ?? visible?.currentStageId;
  const otherActive = hasActive && current !== visible ? current : null;
  const totalHistory = workspaceRuns.length + projectRuns.length;
  const panelReadOnly = readOnly || Boolean(otherActive) || foreignWorkspace;
  const attention = Boolean(visible && needsUserAttention(visible));
  const canReturnBoard = Boolean(historyId && !otherActive && !foreignWorkspace);
  const foreignSubtitle = foreignWorkspace && visible ? formatDetailSubtitle(visible) : "";

  function showBoard(id: string | null = null) {
    setCreating(false);
    setHistoryId(id);
    setDrawerOpen(false);
    setSelection(null);
    setSection("进度与流程");
  }

  function showHistory() {
    setCreating(false);
    setHistoryId(current?.id ?? projectRuns[0]?.id ?? null);
    setDrawerOpen(true);
    setSelection(null);
    setSection("历史记录");
  }

  return <ScrollView style={{ flex: 1, backgroundColor: theme.colors.surface0 }}
    contentContainerStyle={{ gap: 12, padding: layout.compact ? 12 : 20, maxWidth: 1100, width: "100%", alignSelf: "center" }}>
    <FactoryNotices theme={theme} feed={feed} />
    {workers.map(worker => <FactoryCard theme={theme} compact tone="warning" key={worker.agentId}>
      <FactoryTag theme={theme} icon="AlertTriangle" label="旧岗位尚未确认结束" tone="warning" />
      <FactoryText theme={theme} lines={1}>{workspaceRuns.find(item => item.id === worker.runId)?.title ?? worker.agentId}</FactoryText>
      <FactoryButton theme={theme} label="打开旧会话" onPress={() => openAgent(worker.agentId)} />
    </FactoryCard>)}
    {snapshot && <>
      {otherActive && <FactoryCard theme={theme} compact tone={runStatusPresentation(otherActive)[1]}>
        <FactoryTag theme={theme} icon="Factory" label={"当前任务 · " + runStatusPresentation(otherActive)[0]}
          tone={runStatusPresentation(otherActive)[1]} />
        <FactoryButton theme={theme} label={"返回当前任务 · " + runTitle(otherActive)} onPress={() => showBoard()} />
      </FactoryCard>}
      {foreignWorkspace && visible && !form && <FactoryCard theme={theme} compact tone="info">
        <View style={factoryStyles.row}>
          <FactoryTag theme={theme} icon="Folder" label="同项目其他工作区记录" tone="info" />
        </View>
        {foreignSubtitle ? <FactoryText theme={theme} kind="small" tone="muted">{foreignSubtitle}</FactoryText> : null}
        <View style={factoryStyles.row}>
          <FactoryButton theme={theme} label={current ? "返回本工作区看板" : "返回新建任务"} onPress={() => showBoard()} />
          <FactoryButton theme={theme} icon="ExternalLink" label="在总览中打开" onPress={() => { feed.openOverview(visible.id); }} />
        </View>
      </FactoryCard>}
      {form || !visible ? (
        <>
          <View style={factoryStyles.row}>
            <View style={{ flexGrow: 1 }}><FactoryText theme={theme} kind="title">软件工厂</FactoryText></View>
            {((historyId && !otherActive && !foreignWorkspace) || (form && current)) && (
              <FactoryButton theme={theme} size="sm" label="返回看板" onPress={() => showBoard()} />
            )}
            {form && totalHistory > 0 && (
              <FactoryButton theme={theme} size="sm" label={`历史记录（${totalHistory}）`} onPress={showHistory} />
            )}
            {!form && !visible && (
              <FactoryButton theme={theme} size="sm" label="新建任务" icon="Plus"
                disabled={Boolean(reason)} onPress={() => setCreating(true)} />
            )}
            {reason && <FactoryText theme={theme} kind="small" tone="muted">{reason}</FactoryText>}
          </View>
          {form ? (
            <FactoryStartForm theme={theme} layout={layout} workspaceId={workspaceId}
              tester={tester ? appointedProfile(tester, snapshot.profiles) ?? undefined : snapshot.profiles.find(profile => profile.id === snapshot.roleBindings.tester)}
              settings={settings.status === "ready" ? settings.values : defaultSettings} blocked={Boolean(reason)}
              onStarted={() => showBoard()} />
          ) : (
            <FactoryText theme={theme} tone="warning">该任务已不在当前快照中，请返回看板。</FactoryText>
          )}
        </>
      ) : stageId ? (
        <>
          {attention && (
            <FactoryErrorBoundary theme={theme} key={visible.id} label="待处理任务">
              <FactoryUrgentActions props={props} run={visible} readOnly={panelReadOnly}
                overview={foreignWorkspace} workspaceArchived={visibleArchived} />
            </FactoryErrorBoundary>
          )}
          {attention ? (
            <ActiveRunStrip
              theme={theme}
              run={visible}
              drawerOpen={drawerOpen}
              onToggleDrawer={() => setDrawerOpen(!drawerOpen)}
              onStart={reason ? undefined : () => setCreating(true)}
              onReturnBoard={canReturnBoard ? () => showBoard() : undefined}
            />
          ) : !drawerOpen ? (
            <CompactOverseeCard
              key={visible.id}
              theme={theme}
              run={visible}
              readOnly={panelReadOnly}
              workspaceArchived={visibleArchived}
              drawerOpen={drawerOpen}
              onToggleDrawer={() => setDrawerOpen(!drawerOpen)}
              onStart={reason ? undefined : () => setCreating(true)}
              onReturnBoard={canReturnBoard ? () => showBoard() : undefined}
            />
          ) : null}
          {drawerOpen && <>
            <RunSummaryCard key={visible.id} props={props} run={visible} readOnly={panelReadOnly}
              overview={foreignWorkspace} workspaceArchived={visibleArchived}
              showArchivedTag={!attention}
              showControls
              onStart={!attention && !reason ? () => setCreating(true) : undefined}
              onReturnBoard={!attention && canReturnBoard ? () => showBoard() : undefined}
              drawerOpen={!attention ? drawerOpen : undefined}
              onToggleDrawer={!attention ? () => setDrawerOpen(!drawerOpen) : undefined} />
            <View style={factoryStyles.row}>
              <SegmentedControl theme={theme} options={panelSections.map(name => [name, name] as const)}
            value={section} onChange={name => {
                  if (name === "阶段详情" && !selected) {
                    setSelection({ runId: visible.id, stageId, current: visible.currentStageId });
                  }
                  setSection(name);
                }} />
            </View>
            {selected && stageId !== visible.currentStageId && <FactoryButton theme={theme} variant="primary"
              label={`${selected.current !== visible.currentStageId ? "已推进到" : "当前为"}${stageTitle(visible, visible.currentStageId)} · 回到当前阶段`}
              onPress={() => {
                setSelection({ runId: visible.id, stageId: visible.currentStageId, current: visible.currentStageId });
                setSection("阶段详情");
              }} />}
            <FactoryErrorBoundary theme={theme} label={section} key={visible.id + section + (section === "阶段详情" ? stageId : "")}>
              {section === "进度与流程" && <FactoryFlowchart theme={theme} layout={layout} run={visible} selected={stageId}
                onSelect={next => {
                  setSelection({ runId: visible.id, stageId: next, current: visible.currentStageId });
                  setSection("阶段详情");
                }} />}
              {section === "阶段详情" && <FactoryStageDetail theme={theme} layout={layout} run={visible} selected={stageId} />}
              {section === "团队岗位" && <FactoryRoster {...props} readOnly={panelReadOnly} run={visible} snapshot={snapshot} hostId={host.id}
                overview={foreignWorkspace} workspaceArchived={visibleArchived} />}
              {section === "完整时间线" && <FactoryRunTimeline theme={theme} layout={layout} run={visible} />}
              {section === "历史记录" && <RunHistory theme={theme} workspaceRuns={workspaceRuns} projectRuns={projectRuns}
                activeWorkspaceIds={activeWorkspaceIds} hostOnline={hostOnline} onSelect={run => showBoard(run.id)} />}
            </FactoryErrorBoundary>
          </>}
        </>
      ) : <FactoryText theme={theme} tone="warning">该任务已不在当前快照中，请返回看板。</FactoryText>}
    </>}
  </ScrollView>;
}
