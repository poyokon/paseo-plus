import {
  useHosts, useRpc, useSettings, useWorkspace, useWorkspaceLayout, useWorkspaces,
  type PluginHostProps, type PluginSurfaceProps, type PluginWorkspacePanelProps,
} from "@getpaseo/plugin/client";
import { Icon, ScrollView, SettingsSwitch, TextInput } from "@getpaseo/plugin/client/ui";
import { useMemo, useRef, useState } from "react";
import { Pressable, View } from "react-native";
import {
  FACTORY_LOCAL_CHECKS, FACTORY_GATE_POLICIES, FACTORY_GATE_POLICY_LABELS, FACTORY_ROLE_LABELS, FACTORY_TEMPLATES,
  FactorySettingsSchema, factoryControlRunRpc, factoryResolveGateRpc, factoryRespondPermissionRpc, factorySettings,
  factoryStartRunRpc, manualCompleteTarget, mergeConfirmation, type FactoryControlRunInput, type FactoryOverviewSnapshot,
  type FactoryResolveGateInput, type FactoryRun, type FactoryProfileInfo, type FactorySettings, type FactoryStageId,
} from "../../shared/factory";
import { FactoryFlowchart } from "./flowchart";
import { extractGateChoices, formatGateChoiceNote, type GateChoice } from "./format";
import {
  FactoryButton, FactoryCard, FactoryErrorBoundary, FactoryFormattedText, FactoryLink, FactoryNotices, factoryReadOnly, factoryStyles,
  FactoryTag, FactoryText, useFactoryToast, useOpenAgent, type FactoryTheme,
} from "./ui";
import {
  controlActionKinds, formatElapsed, gateActionKinds, gateDecision, gateKindLabel, historyEventLabel, isActiveRun,
  isRunWorkspaceArchived, localCheckHint, partitionProjectRuns, permissionDisabled, pickWorkspaceRun,
  runStatusPresentation, runTitle, stageStatusPresentation, stageTitle,
} from "./model";
import { FactoryRoster } from "./roster";
import { factoryPanelRunId, useFactoryClock, useFactoryDraft, useFactoryFeed } from "./store";

type Surface = Pick<PluginHostProps, "theme" | "layout">;
const defaultSettings = FactorySettingsSchema.parse({});
const isLiveWorkspace = (item: { readonly archivingAt: string | null }) => !item.archivingAt;

function inputStyle(theme: FactoryTheme) {
  return {
    color: theme.colors.foreground, backgroundColor: theme.colors.surface0, borderColor: theme.colors.border,
    fontSize: theme.fontSize?.base ?? 14, borderWidth: 1, borderRadius: 8, padding: 10,
  };
}

type Operation = {
  action: string;
  label: string;
  progress: string;
  success: string;
  icon?: string;
  variant?: "primary" | "danger";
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
  action: "cancel", label: "终止流水线", icon: "XCircle", variant: "danger",
  progress: "正在终止…", success: "流水线已终止",
  confirm: "终止后无法恢复这条流水线，已执行的操作不会撤销。",
} as const;
const retryWarning = "将重新执行当前阶段，可能重复写入或触发外部操作。请先核对上次执行结果。";

function ActionBar<A extends string>({ theme, operations, disabled, onAction, pendingAction }: {
  theme: FactoryTheme;
  operations: (Operation & { action: A })[];
  disabled: boolean;
  onAction(action: A, success: string): void;
  pendingAction: string | null;
}) {
  const [confirming, setConfirming] = useState<A | null>(null);
  const selected = operations.find(item => item.action === confirming);
  return <View style={factoryStyles.stack}>
    <View style={factoryStyles.row}>
      {operations.map(item => <FactoryButton key={item.action} theme={theme} icon={item.icon} variant={item.variant}
        disabled={disabled || Boolean(selected)} label={pendingAction === item.action ? item.progress : item.label}
        onPress={() => item.confirm ? setConfirming(item.action) : onAction(item.action, item.success)} />)}
    </View>
    {selected?.confirm && <FactoryCard theme={theme} tone="danger" compact>
      <FactoryTag theme={theme} tone="danger" icon="AlertTriangle" label={selected.label} />
      <FactoryText theme={theme}>{selected.confirm}</FactoryText>
      <View style={factoryStyles.row}>
        <FactoryButton theme={theme} label="确认执行" variant="danger" disabled={disabled}
          onPress={() => { setConfirming(null); onAction(selected.action, selected.success); }} />
        <FactoryButton theme={theme} label="取消" onPress={() => setConfirming(null)} />
      </View>
    </FactoryCard>}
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
    createIssue = settings.createIssueByDefault } = draft;
  const [advanced, setAdvanced] = useState(false);
  const [reviewStageActions, setReviewStageActions] = useState(false);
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
    }), run => { clear(); onStarted(run); });
  }

  return <FactoryCard theme={theme} compact={layout.compact}>
    <FactoryText theme={theme} kind="title">要做什么（任务需求）</FactoryText>
    <TextInput accessibilityLabel="任务需求" value={requirement} onChangeText={value => update({ requirement: value })}
      placeholder="写下目标、范围和验收要求" placeholderTextColor={theme.colors.foregroundMuted}
      multiline editable={!disabled} style={[inputStyle(theme), { minHeight: 116, textAlignVertical: "top" }]} />
    <FactoryText theme={theme}>执行方式速选</FactoryText>
    <View style={factoryStyles.row}>
      {FACTORY_TEMPLATES.map(template => <FactoryButton key={template.id} theme={theme}
        label={template.label} selected={template.id === templateId} disabled={disabled}
        onPress={() => update({ templateId: template.id })} />)}
    </View>
    <FactoryText theme={theme} kind="small" tone="muted">
      {FACTORY_GATE_POLICY_LABELS[gatePolicy]} · {FACTORY_TEMPLATES.find(template => template.id === templateId)?.description}
    </FactoryText>
    {gatePolicy === "strict-gates" && <SettingsSwitch label="授权审核本地 Git 检查与项目测试"
      hint={reviewStageActions && reviewLocalChecks ? "本轮按阶段审核，范围见下方说明。" : localCheckHint(tester) + "限单条命令 " + FACTORY_LOCAL_CHECKS.join("、") + "。"}
      value={reviewLocalChecks} disabled={disabled} onValueChange={value => {
        if (!value) setReviewStageActions(false);
        update({ reviewLocalChecks: value });
      }} />}
    {gatePolicy === "strict-gates" && reviewLocalChecks && <SettingsSwitch label="扩展为按阶段审核"
      hint="仅用于可信项目。允许 Gemini 在 Plan 等模式下按阶段审核复合命令、文件和工具操作，包括实现阶段的编辑与依赖安装。发布和合并仍需人工门禁。"
      value={reviewStageActions} disabled={disabled} onValueChange={setReviewStageActions} />}
    <FactoryButton theme={theme} label={advanced ? "收起高级选项" : "高级选项"} icon={advanced ? "ChevronUp" : "ChevronDown"}
      onPress={() => setAdvanced(!advanced)} />
    {advanced && <>
      <FactoryText theme={theme}>工厂名称</FactoryText>
      <TextInput accessibilityLabel="工厂名称" value={factoryName} onChangeText={value => update({ factoryName: value })}
        maxLength={48} placeholder="留空使用工作区名和任务编号" placeholderTextColor={theme.colors.foregroundMuted}
        editable={!disabled} style={inputStyle(theme)} />
      <FactoryText theme={theme}>任务标题（可选）</FactoryText>
      <TextInput accessibilityLabel="任务标题" value={title} onChangeText={value => update({ title: value })}
        editable={!disabled} style={inputStyle(theme)} />
      <FactoryText theme={theme}>确认策略</FactoryText>
      <View style={factoryStyles.row}>
        {FACTORY_GATE_POLICIES.map(policy => <FactoryButton key={policy} theme={theme}
          label={FACTORY_GATE_POLICY_LABELS[policy]} selected={policy === gatePolicy} disabled={disabled}
          onPress={() => update({ gatePolicy: policy })} />)}
      </View>
      <FactoryText theme={theme}>关联已有 Issue 编号（可选）</FactoryText>
      <TextInput accessibilityLabel="已有 Issue 编号" value={issueNumberText} onChangeText={value => update({ issueNumberText: value })}
        placeholder="如 42，填写后不重复建单" placeholderTextColor={theme.colors.foregroundMuted}
        editable={!disabled} style={inputStyle(theme)} />
      {!issueNumber && <SettingsSwitch label="需求分析后自动创建 Issue"
        hint={settings.confirmPublicRepoIssue ? "公开仓库或可见性未知时先确认。" : "将向代码托管平台发送任务信息。"}
        value={createIssue} disabled={disabled} onValueChange={value => update({ createIssue: value })} />}
    </>}
    {invalid && <FactoryText theme={theme} tone="danger">请在高级选项中填写有效的正整数 Issue 编号。</FactoryText>}
    <FactoryButton theme={theme} label={pendingAction === "start" ? "正在启动…" : "启动流水线"} icon="Play" variant="primary"
      disabled={disabled || !requirement.trim() || invalid} onPress={startRun} />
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
  const openAgent = useOpenAgent(run.workspaceId, navigation, host.id, overview, workspaceArchived);
  const { pendingAction, submit } = useFactoryAction();
  if (!permission) return null;
  const { agentId, permissionId } = permission;
  const options: (Operation & { action: "allow" | "deny" })[] = [
    { action: "allow", label: "允许执行", variant: "primary", icon: "CheckCircle2", progress: "正在允许…", success: "已授权执行" },
    { action: "deny", label: "拒绝", variant: "danger", icon: "XCircle", progress: "正在拒绝…", success: "已拒绝授权",
      confirm: "拒绝后本次工具调用不会执行，当前岗位可能无法继续任务。" },
  ];
  return <FactoryCard theme={theme} tone="warning" compact={layout.compact}>
    <View style={factoryStyles.row}>
      <FactoryTag theme={theme} label={`${FACTORY_ROLE_LABELS[permission.role]}待授权`} icon="ShieldCheck" tone="warning" />
      {workspaceArchived && <FactoryTag theme={theme} label="工作区已归档" icon="Archive" tone="muted" />}
    </View>
    <FactoryText theme={theme} kind="title">{permission.title}</FactoryText>
    <FactoryText theme={theme} selectable>{permission.name}{permission.description ? ` · ${permission.description}` : ""}</FactoryText>
    {workspaceArchived && <FactoryText theme={theme} kind="small" tone="warning">原工作区已归档，无法继续响应该授权请求。</FactoryText>}
    {(!(overview || workspaceArchived) || navigation) && <FactoryButton theme={theme} icon="MessageSquare" label="打开岗位对话"
      onPress={() => openAgent(agentId)} />}
    <ActionBar key={run.revision + ":" + readOnly + ":" + workspaceArchived} theme={theme} operations={options} pendingAction={pendingAction}
      disabled={permissionDisabled(run, Boolean(readOnly), Boolean(pendingAction), workspaceArchived)}
      onAction={(behavior, success) => void submit(behavior, success,
        () => respond({ runId: run.id, agentId, permissionId, behavior }))} />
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
    <View style={{ gap: 8 }}>
      <View style={factoryStyles.row}>
        <FactoryText theme={theme} kind="small" tone="muted">可选方案</FactoryText>
        <FactoryText theme={theme} kind="small" tone="muted">· 点击可自动填入处理意见</FactoryText>
      </View>
      <View style={{ gap: 8 }}>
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
                borderWidth: active ? 1.5 : 1,
                borderRadius: 10,
                padding: compact ? 10 : 12,
                gap: 6,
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
              <FactoryFormattedText theme={theme} text={choice.detail} />
            </Pressable>
          );
        })}
      </View>
    </View>
  );
}

export function FactoryGateCard({
  theme, layout, run, readOnly, workspaceArchived = false,
}: Surface & { run: FactoryRun; readOnly: boolean; workspaceArchived?: boolean }) {
  const gate = run.pendingGate;
  const resolve = useRpc(factoryResolveGateRpc);
  const { pendingAction, submit } = useFactoryAction();
  const [note, setNote] = useState("");
  const [selectedChoiceId, setSelectedChoiceId] = useState<string | null>(null);
  const [showFindings, setShowFindings] = useState(false);
  const [publicNote, setPublicNote] = useState("");
  const [cleanup, setCleanup] = useState(run.cleanupWorktreeOnClose);
  if (!gate) return null;
  const disabled = Boolean(pendingAction || readOnly);
  const issue = gate.kind === "issue_confirm";
  const target = gate.issueTarget;
  const retry = gate.kind === "manual_intervention";
  const close = gate.kind === "close";
  const closeLabel = gate.mergeTarget?.issue === undefined ? "进入人工核对"
    : gate.mergeTarget.platform === "gitea" ? "确认只读核验收尾" : "批准合并收尾";
  const tone = issue || retry || close || gate.kind === "release" ? "danger" : "warning";
  const parsed = extractGateChoices(gate.summary);
  const stageFindings = run.stages.find(stage => stage.id === gate.stageId)?.findings ?? [];
  const manualTarget = manualCompleteTarget(run);
  const allowed = new Set(gateActionKinds(gate, workspaceArchived, Boolean(manualTarget)));
  const options: (Operation & { action: FactoryResolveGateInput["action"] })[] = [];
  if (allowed.has("approve")) {
    options.push({
      action: "approve", variant: "primary", icon: "CheckCircle2",
      label: close ? closeLabel : issue ? target ? "确认创建 Issue 并继续" : "重新核对建单目标" :
        retry ? "重试当前阶段" : gate.kind === "rework_escalation" ? "批准再返工一次" : "批准推进",
      progress: retry ? "正在重试…" : issue ? "正在建单…" : "正在批准…",
      success: retry ? "已开始重试" : issue ? "Issue 已创建" : "已批准推进",
      confirm: retry ? retryWarning : close ? mergeConfirmation(gate.mergeTarget) +
        (cleanup ? "\n收尾完成后将清理工作树和分支。请确认无需保留这些内容。" : "") : undefined,
    });
  }
  if (allowed.has("complete_verified") && manualTarget) {
    const willCleanup = !workspaceArchived && (close ? cleanup : run.cleanupWorktreeOnClose);
    options.push({
      action: "complete_verified",
      label: "核验合并并完成",
      icon: "CheckCircle2",
      variant: workspaceArchived ? "primary" : undefined,
      progress: "正在核验合并…",
      success: "已核验合并并完成",
      confirm: mergeConfirmation(manualTarget) +
        "\n将向代码托管平台核验该 PR 已按已审提交合并；核验通过后将流水线标记为已完成。" +
        (willCleanup ? "\n核验完成后将清理工作树和分支。请确认无需保留这些内容。" : ""),
    });
  }
  if (allowed.has("skip")) {
    options.push({ action: "skip", label: "跳过建单继续", icon: "SkipForward", progress: "正在跳过…", success: "已跳过建单" });
  }
  if (allowed.has("reject_rework")) {
    options.push({ action: "reject_rework", label: "打回返工", icon: "RotateCcw", progress: "正在打回…", success: "已打回返工" });
  }
  if (allowed.has("cancel")) options.push(terminate);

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

  return <FactoryCard theme={theme} tone={tone} compact={layout.compact}>
    <View style={factoryStyles.row}>
      <FactoryTag theme={theme} label={gateKindLabel(gate.kind)} icon={tone === "danger" ? "AlertTriangle" : "ShieldCheck"} tone={tone} />
      {workspaceArchived && <FactoryTag theme={theme} label="工作区已归档" icon="Archive" tone="muted" />}
    </View>
    <FactoryText theme={theme} kind="title">{gate.title}</FactoryText>
    {workspaceArchived && (
      <FactoryText theme={theme} tone="warning">
        {allowed.has("complete_verified")
          ? "原工作区已归档，无法继续执行或重试；可核验远端 PR 合并状态并完成收尾，或终止流水线。"
          : "原工作区已归档，无法继续执行或重试，仅可查看记录或终止流水线。"}
      </FactoryText>
    )}
    {close && <FactoryText theme={theme} selectable>{mergeConfirmation(gate.mergeTarget)}</FactoryText>}
    {issue && target ? <>
      <FactoryText theme={theme} selectable>
        {target.issuePlatform === "github" ? "GitHub" : "Gitea"} · {target.host}/{target.slug}
      </FactoryText>
      <FactoryTag theme={theme} tone={target.repoVisibility === "private" ? "warning" : "danger"}
        label={{ public: "公开仓库", private: "私有仓库", unknown: "可见性未知" }[target.repoVisibility]} />
      <FactoryText theme={theme} selectable>拟发标题 · {target.title}</FactoryText>
      <FactoryText theme={theme} kind="small" tone="muted">正文预览</FactoryText>
      <FactoryFormattedText theme={theme} text={target.body} boxed />
      {!workspaceArchived && <>
        <FactoryText theme={theme} tone="danger">公开追加到 Issue 正文（可选，会外发）</FactoryText>
        <TextInput accessibilityLabel="公开追加到 Issue 正文" value={publicNote} onChangeText={setPublicNote}
          multiline editable={!disabled} style={[inputStyle(theme), { minHeight: 58, textAlignVertical: "top" }]} />
      </>}
    </> : <View style={factoryStyles.stack}>
      {parsed.lead && <FactoryFormattedText theme={theme} text={parsed.lead} />}
      <GateChoiceList
        theme={theme}
        compact={layout.compact}
        choices={parsed.choices}
        selectedId={selectedChoiceId}
        disabled={disabled}
        onSelect={selectChoice}
      />
      {parsed.tail && <FactoryFormattedText theme={theme} text={parsed.tail} kind="small" tone="muted" />}
      {stageFindings.length > 0 && <View style={{ gap: 8 }}>
        <FactoryButton
          theme={theme}
          icon={showFindings ? "ChevronUp" : "ChevronDown"}
          label={showFindings ? `收起本阶段发现（${stageFindings.length} 项）` : `查看本阶段发现（${stageFindings.length} 项）`}
          onPress={() => setShowFindings(!showFindings)}
        />
        {showFindings && <FactoryFormattedText theme={theme} text={stageFindings.join("\n")} boxed />}
      </View>}
    </View>}
    <FactoryText theme={theme}>{issue ? "内部备注（仅本地留档，不外发）" : "处理意见（可选）"}</FactoryText>
    <TextInput accessibilityLabel={issue ? "内部备注" : "处理意见"} value={note} onChangeText={updateNote}
      placeholder={parsed.choices.length >= 2 ? "点击上方方案自动填入，或补充自定义要求" : undefined}
      placeholderTextColor={theme.colors.foregroundMuted}
      multiline editable={!disabled} style={[inputStyle(theme), { minHeight: 64, textAlignVertical: "top" }]} />
    {gate.allowCleanupToggle && !workspaceArchived && <SettingsSwitch label="合并后清理工作树与分支" value={cleanup}
      disabled={disabled} onValueChange={setCleanup} />}
    <ActionBar key={run.revision + ":" + cleanup + ":" + readOnly + ":" + workspaceArchived} theme={theme} operations={options} pendingAction={pendingAction} disabled={disabled}
      onAction={(action, success) => void submit(action, success,
        () => resolve(gateDecision(run.id, gate, action, note, publicNote, cleanup)))} />
  </FactoryCard>;
}

function FactoryRunControls({
  theme, run, readOnly, workspaceArchived = false,
}: { theme: FactoryTheme; run: FactoryRun; readOnly: boolean; workspaceArchived?: boolean }) {
  const control = useRpc(factoryControlRunRpc);
  const { pendingAction, submit } = useFactoryAction();
  const manualTarget = manualCompleteTarget(run);
  const allowed = controlActionKinds(run, workspaceArchived, Boolean(manualTarget));
  if (!allowed.length) return null;
  const catalog: Record<FactoryControlRunInput["action"], Operation & { action: FactoryControlRunInput["action"] }> = {
    pause: { action: "pause", label: "暂停", icon: "Pause", progress: "正在暂停…", success: "已暂停" },
    resume: { action: "resume", label: "恢复", icon: "Play", progress: "正在恢复…", success: "已恢复" },
    retry_stage: { action: "retry_stage", label: "重试当前阶段", icon: "RotateCcw", progress: "正在重试…", success: "已开始重试", confirm: retryWarning },
    complete_verified: {
      action: "complete_verified",
      label: "核验合并并完成",
      icon: "CheckCircle2",
      variant: workspaceArchived ? "primary" : undefined,
      progress: "正在核验合并…",
      success: "已核验合并并完成",
      confirm: mergeConfirmation(manualTarget) +
        "\n将向代码托管平台核验该 PR 已按已审提交合并；核验通过后将流水线标记为已完成。" +
        (!workspaceArchived && run.cleanupWorktreeOnClose ? "\n核验完成后将清理工作树和分支。请确认无需保留这些内容。" : ""),
    },
    skip_stage: {
      action: "skip_stage", label: "跳过当前阶段", icon: "SkipForward", progress: "正在跳过…", success: "已跳过当前阶段",
      confirm: `将跳过「${stageTitle(run, run.currentStageId)}」并推进，可能缺少实现或测试证据。`,
    },
    cancel: terminate,
  };
  const options = allowed.map(action => catalog[action]);

  return <View style={factoryStyles.stack}>
    {workspaceArchived && <FactoryText theme={theme} kind="small" tone="muted">
      {allowed.includes("complete_verified")
        ? "原工作区已归档，无法继续执行或重试；可核验远端 PR 合并状态并完成收尾，或终止流水线。"
        : "原工作区已归档，仅可终止流水线。"}
    </FactoryText>}
    <ActionBar key={run.revision + ":" + readOnly + ":" + workspaceArchived} theme={theme} operations={options} pendingAction={pendingAction} disabled={Boolean(pendingAction || readOnly)}
      onAction={(action, success) => {
        const base = { runId: run.id, expectedStageId: run.currentStageId, expectedRevision: run.revision };
        const input: FactoryControlRunInput = action === "skip_stage"
          ? { ...base, action, stageId: run.currentStageId, version: run.history.length }
          : { ...base, action };
        void submit(action, success, () => control(input));
      }} />
  </View>;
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
  const running = run.status === "running" && run.currentStageId === id && !stage?.finishedAt;
  const now = useFactoryClock(running);
  if (!stage?.startedAt) return null;
  return <FactoryText theme={theme} kind="small" tone="muted">
    耗时 {formatElapsed(stage.startedAt, stage.finishedAt, running ? now : Date.parse(run.updatedAt))}
  </FactoryText>;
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
      {selected === "test" && !stage?.artifacts.verificationCommands.some(command => command.trim()) &&
        <FactoryTag theme={theme} tone="warning" icon="AlertTriangle" label="未附验证命令证据" />}
      {commitUrl ? <FactoryLink theme={theme} label={`提交 ${commit}`} url={commitUrl} /> :
        commit && <FactoryText theme={theme} selectable>提交 · {commit}</FactoryText>}
      {prUrl && <FactoryLink theme={theme} label="打开 PR" url={prUrl} />}
      {reviewUrl && <FactoryLink theme={theme} label="打开评审" url={reviewUrl} />}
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
            <FactoryText theme={theme} selectable>{entry.detail}</FactoryText>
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
  const stage = run.stages.find(item => item.id === run.currentStageId);
  const failed = run.status === "failed" || stage?.status === "failed";
  return <>
    {run.pendingPermission && <FactoryErrorBoundary theme={theme} label="待授权" key={run.pendingPermission.permissionId}>
      <FactoryPermissionCard overview={overview} workspaceArchived={workspaceArchived} host={props.host} theme={theme} layout={layout} navigation={navigation} run={run} readOnly={readOnly} />
    </FactoryErrorBoundary>}
    {failed && !run.pendingGate && <FactoryCard theme={theme} compact tone="danger">
      <FactoryTag theme={theme} icon="AlertTriangle" tone="danger" label={stageTitle(run, run.currentStageId) + "失败"} />
      <FactoryText theme={theme} selectable>{stage?.error || stage?.summary || "请查看阶段详情，处理失败原因。"}</FactoryText>
    </FactoryCard>}
    {run.pendingGate && <FactoryErrorBoundary theme={theme} label="待确认" key={run.pendingGate.id}>
      <FactoryGateCard theme={theme} layout={layout} run={run} readOnly={readOnly} workspaceArchived={workspaceArchived} />
    </FactoryErrorBoundary>}
  </>;
}

export function FactoryRunSummary({
  props, run, readOnly, onStart, overview = false, workspaceArchived = false,
}: {
  props: PluginSurfaceProps;
  run: FactoryRun;
  readOnly: boolean;
  onStart?: () => void;
  overview?: boolean;
  workspaceArchived?: boolean;
}) {
  const { theme, layout, navigation, host } = props;
  const [expanded, setExpanded] = useState(false);
  const openAgent = useOpenAgent(run.workspaceId, navigation, host.id, overview, workspaceArchived);
  const agentId = run.pendingPermission?.agentId ?? run.activeAgentId ??
    run.stages.find(stage => stage.id === run.currentStageId)?.agentId ?? run.roleAgents[run.currentRole]?.agentId;
  const [label, tone] = runStatusPresentation(run);
  const result = !isActiveRun(run) && (run.deliveryReport || run.history.at(-1)?.detail);
  const location = [run.projectName, run.workspaceName].filter(Boolean).join(" / ");
  return <FactoryCard theme={theme} compact={layout.compact}>
    <View style={factoryStyles.row}>
      <FactoryTag theme={theme} label={label} tone={tone} />
      {workspaceArchived && <FactoryTag theme={theme} label="工作区已归档" icon="Archive" tone="muted" />}
      <FactoryText theme={theme} kind="title">{runTitle(run)}</FactoryText>
    </View>
    {(overview || workspaceArchived) && location && <FactoryText theme={theme} kind="small" tone="muted">{location}</FactoryText>}
    <View style={factoryStyles.row}>
      <FactoryText theme={theme}>{stageTitle(run, run.currentStageId)} · {FACTORY_ROLE_LABELS[run.currentRole]}</FactoryText>
      <StageElapsed theme={theme} run={run} id={run.currentStageId} />
      {run.reworkCount > 0 && <FactoryTag theme={theme} label={`返工 ${run.reworkCount} / ${run.maxAutoRework}`} tone="warning" />}
    </View>
    <FactoryText theme={theme} kind="small" tone="muted">
      创建于 {new Date(run.createdAt).toLocaleString()} · 更新于 {new Date(run.updatedAt).toLocaleString()}
      {run.completedAt ? ` · 结束于 ${new Date(run.completedAt).toLocaleString()}` : ""}
    </FactoryText>
    {result && <FactoryText theme={theme} selectable lines={4}>{result}</FactoryText>}
    <View style={factoryStyles.row}>
      {onStart && <FactoryButton theme={theme} label="发起新任务" variant="primary" icon="Plus" onPress={onStart} />}
      {agentId && (!(overview || workspaceArchived) || navigation) && (
        <FactoryButton theme={theme} icon="MessageSquare" label="当前岗位对话" onPress={() => openAgent(agentId)} />
      )}
      <FactoryButton theme={theme} label={expanded ? "收起原始需求" : "原始需求"} icon={expanded ? "ChevronUp" : "ChevronDown"}
        onPress={() => setExpanded(!expanded)} />
      {run.issueNumber !== null && (run.issueUrl
        ? <FactoryLink theme={theme} label={`Issue #${run.issueNumber}`} url={run.issueUrl} />
        : <FactoryTag theme={theme} label={`Issue #${run.issueNumber}`} icon="FileText" tone="info" />)}
      {run.prUrl && <FactoryLink theme={theme} label="打开 PR" url={run.prUrl} />}
      {run.reviewUrl && <FactoryLink theme={theme} label="打开评审" url={run.reviewUrl} />}
    </View>
    {expanded && <FactoryFormattedText theme={theme} text={run.requirement} boxed />}
    <FactoryRunControls theme={theme} run={run} readOnly={readOnly} workspaceArchived={workspaceArchived} />
  </FactoryCard>;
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
  const [section, setSection] = useState<DetailSection>("进度与流程");
  const [selection, setSelection] = useState<{ runId: string; stageId: FactoryStageId; current: FactoryStageId } | null>(null);
  const selected = selection?.runId === run.id ? selection : null;
  const stageId = selected?.stageId ?? run.currentStageId;
  return <>
    <FactoryErrorBoundary theme={theme} key={run.id + ":urgent"} label="待处理任务">
      <FactoryUrgentActions props={props} run={run} readOnly={readOnly} overview={overview} workspaceArchived={workspaceArchived} />
    </FactoryErrorBoundary>
    <FactoryRunSummary key={run.id} props={props} run={run} readOnly={readOnly} overview={overview} workspaceArchived={workspaceArchived} />
    <View style={factoryStyles.row}>
      {detailSections.map(name => <FactoryButton key={name} theme={theme} label={name} selected={section === name}
        onPress={() => {
          if (name === "阶段详情" && !selected) {
            setSelection({ runId: run.id, stageId, current: run.currentStageId });
          }
          setSection(name);
        }} />)}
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
      {section === "团队岗位" && <FactoryRoster {...props} run={run} snapshot={snapshot} hostId={host.id} overview={overview} workspaceArchived={workspaceArchived} />}
      {section === "完整时间线" && <FactoryRunTimeline theme={theme} layout={layout} run={run} />}
    </FactoryErrorBoundary>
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
      return <Pressable accessibilityRole="button" key={run.id} onPress={() => onSelect(run)}
        style={({ pressed }) => ({
          paddingVertical: 8, borderBottomWidth: 1, borderColor: theme.colors.border,
          backgroundColor: pressed ? theme.colors.surface2 : theme.colors.surface1, gap: 4,
        })}>
        <FactoryText theme={theme} lines={1}>{runTitle(run)}</FactoryText>
        <View style={factoryStyles.row}>
          <FactoryTag theme={theme} label={label} tone={tone} />
          {archived && <FactoryTag theme={theme} label="工作区已归档" icon="Archive" tone="muted" />}
          {showWorkspace && run.workspaceName && (
            <FactoryText theme={theme} kind="small" tone="muted" lines={1}>{run.workspaceName}</FactoryText>
          )}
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
  const currentProjectName = useWorkspace(workspaceId, item => item.projectDisplayName);
  const openAgent = useOpenAgent(workspaceId, props.navigation, host.id);
  const settings = useSettings(factorySettings);
  const [creating, setCreating] = useState(false);
  const [historyId, setHistoryId] = useState(target);
  const [section, setSection] = useState<PanelSection>("进度与流程");
  const [selection, setSelection] = useState<{ runId: string; stageId: FactoryStageId; current: FactoryStageId } | null>(null);
  const { workspaceRuns, projectRuns } = partitionProjectRuns(snapshot?.runs ?? [], workspaceId, [currentProjectName]);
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
    readOnly ? "只读期间无法启动任务" : null;
  const form = !hasActive && (creating || (!current && !historyId));
  const selected = visible && selection?.runId === visible.id ? selection : null;
  const stageId = selected?.stageId ?? visible?.currentStageId;
  const otherActive = hasActive && current !== visible ? current : null;
  const totalHistory = workspaceRuns.length + projectRuns.length;

  function showBoard(id: string | null = null) {
    setCreating(false);
    setHistoryId(id);
    setSelection(null);
    setSection("进度与流程");
  }

  function showHistory() {
    setCreating(false);
    setHistoryId(current?.id ?? projectRuns[0]?.id ?? null);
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
          {visibleArchived && <FactoryTag theme={theme} icon="Archive" label="工作区已归档" tone="muted" />}
        </View>
        <FactoryText theme={theme} kind="small" tone="muted">{visible.workspaceName}</FactoryText>
        <View style={factoryStyles.row}>
          <FactoryButton theme={theme} label={current ? "返回本工作区看板" : "返回新建任务"} onPress={() => showBoard()} />
          <FactoryButton theme={theme} icon="ExternalLink" label="在总览中打开" onPress={() => { feed.openOverview(visible.id); }} />
        </View>
      </FactoryCard>}
      {visible && !form && <FactoryErrorBoundary theme={theme} key={visible.id} label="待处理任务">
        <FactoryUrgentActions props={props} run={visible} readOnly={readOnly || Boolean(otherActive) || foreignWorkspace}
          overview={foreignWorkspace} workspaceArchived={visibleArchived} />
      </FactoryErrorBoundary>}
      <View style={factoryStyles.row}>
        <View style={{ flexGrow: 1 }}><FactoryText theme={theme} kind="title">软件工厂</FactoryText></View>
        {((historyId && !otherActive && !foreignWorkspace) || (form && current)) && <FactoryButton theme={theme} label="返回看板" onPress={() => showBoard()} />}
        {form && totalHistory > 0 && <FactoryButton theme={theme} label={`历史记录（${totalHistory}）`} onPress={showHistory} />}
        {!form && (reason || !visible) && <FactoryButton theme={theme} label="新建任务" icon="Plus"
          disabled={Boolean(reason)} onPress={() => setCreating(true)} />}
        {reason && <FactoryText theme={theme} kind="small" tone="muted">{reason}</FactoryText>}
      </View>
      {form ? <FactoryStartForm theme={theme} layout={layout} workspaceId={workspaceId}
        tester={snapshot.profiles.find(profile => profile.id === snapshot.roleBindings.tester)}
        settings={settings.status === "ready" ? settings.values : defaultSettings} blocked={Boolean(reason)}
        onStarted={() => showBoard()} /> : visible && stageId ? <>
        <FactoryRunSummary key={visible.id} props={props} run={visible} readOnly={readOnly || Boolean(otherActive) || foreignWorkspace}
          overview={foreignWorkspace} workspaceArchived={visibleArchived}
          onStart={reason ? undefined : () => setCreating(true)} />
        <View style={factoryStyles.row}>
          {panelSections.map(name => <FactoryButton key={name} theme={theme} label={name} selected={section === name}
            onPress={() => {
              if (name === "阶段详情" && !selected) {
                setSelection({ runId: visible.id, stageId, current: visible.currentStageId });
              }
              setSection(name);
            }} />)}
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
          {section === "团队岗位" && <FactoryRoster {...props} run={visible} snapshot={snapshot} hostId={host.id}
            overview={foreignWorkspace} workspaceArchived={visibleArchived} />}
          {section === "完整时间线" && <FactoryRunTimeline theme={theme} layout={layout} run={visible} />}
          {section === "历史记录" && <RunHistory theme={theme} workspaceRuns={workspaceRuns} projectRuns={projectRuns}
            activeWorkspaceIds={activeWorkspaceIds} hostOnline={hostOnline} onSelect={run => showBoard(run.id)} />}
        </FactoryErrorBoundary>
      </> : <FactoryText theme={theme} tone="warning">该任务已不在当前快照中，请返回看板。</FactoryText>}
    </>}
  </ScrollView>;
}
