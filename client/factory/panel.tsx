import { openExternalUrl, useRpc, useSettings, useWorkspaceLayout, type PluginHostProps, type PluginWorkspacePanelProps } from "@getpaseo/plugin/client";
import { Loading, Markdown, ScrollView, SettingsSwitch, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import { useRef, useState } from "react";
import { View } from "react-native";
import {
  FACTORY_GATE_POLICIES, FACTORY_GATE_POLICY_LABELS, FACTORY_ROLE_LABELS, FACTORY_STAGE_META, FACTORY_TEMPLATES,
  FactorySettingsSchema, factoryControlRunRpc, factoryResolveGateRpc, factoryRespondPermissionRpc, factorySettings,
  factoryStartRunRpc, type FactoryControlRunInput, type FactoryResolveGateInput, type FactoryRun,
  type FactorySettings, type FactoryStageId,
} from "../../shared/factory";
import { FactoryButton, FactoryCard, FactoryFlowchart, factoryStyles, FactoryTag, FactoryText, type FactoryTheme } from "./flowchart";
import { formatElapsed, gateKindLabel, isActiveRun, newestRunsFirst, pickWorkspaceRun, runStatusPresentation, stageStatusPresentation } from "./model";
import { FactoryRoster } from "./roster";
import { useFactoryFeed } from "./store";

type Surface = Pick<PluginHostProps, "theme" | "layout">;
const defaultSettings = FactorySettingsSchema.parse({});

function inputStyle(theme: FactoryTheme) {
  return {
    color: theme.colors.foreground, backgroundColor: theme.colors.surface0, borderColor: theme.colors.border,
    fontSize: theme.fontSize?.base ?? 14, borderWidth: 1, borderRadius: 8, padding: 10,
  };
}

function useFactoryAction() {
  const [pending, setPending] = useState(false);
  const lock = useRef(false);
  const toast = useToast();

  async function submit(action: () => Promise<void>, waitForUpdate = false) {
    if (lock.current) return;
    lock.current = true;
    setPending(true);
    try {
      await action();
      if (waitForUpdate) return;
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error));
    }
    lock.current = false;
    setPending(false);
  }

  return { pending, submit };
}

function FactoryStartForm({ theme, layout, workspaceId, settings, hasActiveRun, onStarted, onBack }: Surface & {
  workspaceId: string;
  settings: FactorySettings;
  hasActiveRun: boolean;
  onStarted(run: FactoryRun): void;
  onBack?: () => void;
}) {
  const [title, setTitle] = useState("");
  const [requirement, setRequirement] = useState("");
  const [templateId, setTemplate] = useState(settings.defaultTemplateId);
  const [gatePolicy, setPolicy] = useState(settings.defaultGatePolicy);
  const [createIssue, setCreateIssue] = useState(settings.createIssueByDefault);
  const [issueNumberText, setIssueNumberText] = useState("");
  const start = useRpc(factoryStartRunRpc);
  const { pending, submit } = useFactoryAction();
  const parsedIssueNumber = /^\d+$/.test(issueNumberText.trim()) ? Number(issueNumberText.trim()) : null;
  const invalidIssueNumber = issueNumberText.trim().length > 0 && (!parsedIssueNumber || parsedIssueNumber <= 0);

  function startRun() {
    if (hasActiveRun || !requirement.trim() || invalidIssueNumber) return;
    void submit(async () => {
      const { run } = await start({
        workspaceId, title: title.trim() || undefined, requirement: requirement.trim(),
        templateId, gatePolicy, maxAutoRework: settings.maxAutoRework,
        createIssue: parsedIssueNumber ? false : createIssue,
        issueTrackerMode: settings.issueTrackerMode,
        issueNumber: parsedIssueNumber ?? undefined,
      });
      onStarted(run);
    });
  }

  return (
    <FactoryCard theme={theme} compact={layout.compact}>
      <FactoryText theme={theme} kind="title">启动软件工厂任务</FactoryText>
      <FactoryText theme={theme}>任务标题（可选）</FactoryText>
      <TextInput accessibilityLabel="任务标题" value={title} onChangeText={setTitle}
        editable={!pending} style={inputStyle(theme)} />
      <FactoryText theme={theme}>任务需求</FactoryText>
      <TextInput accessibilityLabel="任务需求" value={requirement} onChangeText={setRequirement}
        placeholder="填写目标、范围与验收要求" placeholderTextColor={theme.colors.foregroundMuted}
        multiline editable={!pending} style={[inputStyle(theme), { minHeight: 116, textAlignVertical: "top" }]} />
      <FactoryText theme={theme}>交付模板</FactoryText>
      <View style={factoryStyles.row}>
        {FACTORY_TEMPLATES.map(template => <FactoryButton key={template.id} theme={theme}
          label={template.label} selected={template.id === templateId} disabled={pending}
          onPress={() => setTemplate(template.id)} />)}
      </View>
      <FactoryText theme={theme} kind="small" tone="muted">
        {FACTORY_TEMPLATES.find(template => template.id === templateId)?.description}
      </FactoryText>
      <FactoryText theme={theme}>门禁策略</FactoryText>
      <View style={factoryStyles.row}>
        {FACTORY_GATE_POLICIES.map(policy => <FactoryButton key={policy} theme={theme}
          label={FACTORY_GATE_POLICY_LABELS[policy]} selected={policy === gatePolicy} disabled={pending}
          onPress={() => setPolicy(policy)} />)}
      </View>
      <FactoryText theme={theme}>关联已有 Issue 编号（可选）</FactoryText>
      <TextInput accessibilityLabel="已有 Issue 编号" value={issueNumberText} onChangeText={setIssueNumberText}
        placeholder="填写纯数字如 42，填写后直接绑定且不重复建单" placeholderTextColor={theme.colors.foregroundMuted}
        editable={!pending} style={inputStyle(theme)} />
      {invalidIssueNumber && <FactoryText theme={theme} tone="danger">Issue 编号必须为正整数。</FactoryText>}
      {!parsedIssueNumber && <SettingsSwitch label="入场拆解完自动创建 Issue"
        hint={settings.confirmPublicRepoIssue ? "私有仓自动建单，公开仓建单前暂停确认。" : "按 git remote 自动识别 GitHub / Gitea 创建。"}
        value={createIssue} disabled={pending} onValueChange={setCreateIssue} />}
      {hasActiveRun && <FactoryText theme={theme} tone="warning">当前 Workspace 仍有流水线，结束后可启动新任务。</FactoryText>}
      <View style={factoryStyles.row}>
        <FactoryButton theme={theme} label={pending ? "正在启动…" : "启动流水线"} icon="Play" variant="primary"
          disabled={pending || !requirement.trim() || hasActiveRun || invalidIssueNumber} onPress={startRun} />
        {onBack && <FactoryButton theme={theme} label="返回看板" onPress={onBack} />}
      </View>
    </FactoryCard>
  );
}

function FactoryPermissionCard({ theme, layout, navigation, run, readOnly }: Pick<PluginWorkspacePanelProps, "theme" | "layout" | "navigation"> & {
  run: FactoryRun;
  readOnly?: boolean;
}) {
  const permission = run.pendingPermission;
  const respond = useRpc(factoryRespondPermissionRpc);
  const workspaceLayout = useWorkspaceLayout(run.workspaceId);
  const toast = useToast();
  const { pending, submit } = useFactoryAction();
  if (!permission) return null;
  const disabled = pending || readOnly;
  const agentId = permission.agentId;
  const permissionId = permission.permissionId;

  function openAgent() {
    try {
      workspaceLayout.open({ panelId: "paseo/agent", params: { agentId } }, { placement: { type: "beside" } });
    } catch {
      if (navigation) navigation.openAgent({ agentId });
      else toast.error("无法打开岗位对话");
    }
  }

  function decide(behavior: "allow" | "deny") {
    if (disabled) return;
    void submit(async () => {
      await respond({ runId: run.id, agentId, permissionId, behavior });
    }, true);
  }

  return (
    <FactoryCard theme={theme} tone="warning" compact={layout.compact}>
      <FactoryTag theme={theme} label={`${FACTORY_ROLE_LABELS[permission.role]}等待权限`} icon="ShieldCheck" tone="warning" />
      <FactoryText theme={theme} kind="title">{permission.title}</FactoryText>
      <FactoryText theme={theme} kind="small" tone="muted">
        工具：{permission.name}{permission.description ? ` · ${permission.description}` : ""}
      </FactoryText>
      <View style={factoryStyles.row}>
        <FactoryButton theme={theme} variant="primary" icon="CheckCircle2" disabled={disabled}
          label={pending ? "正在提交…" : "允许执行"} onPress={() => decide("allow")} />
        <FactoryButton theme={theme} variant="danger" icon="XCircle" disabled={disabled}
          label="拒绝" onPress={() => decide("deny")} />
        <FactoryButton theme={theme} icon="MessageSquare" label="打开岗位对话" onPress={openAgent} />
      </View>
    </FactoryCard>
  );
}

export function FactoryGateCard({ theme, layout, run, readOnly }: Surface & { run: FactoryRun; readOnly?: boolean }) {
  const gate = run.pendingGate;
  const resolve = useRpc(factoryResolveGateRpc);
  const { pending, submit } = useFactoryAction();
  const [note, setNote] = useState("");
  const [cleanup, setCleanup] = useState(run.cleanupWorktreeOnClose);
  const [confirmCancel, setConfirmCancel] = useState(false);
  if (!gate) return null;
  const disabled = pending || readOnly;

  function act(action: FactoryResolveGateInput["action"]) {
    if (disabled || !gate) return;
    const input: FactoryResolveGateInput = {
      runId: run.id,
      gateId: gate.id,
      action,
      note: note.trim() || undefined,
    };
    if (action === "approve" && gate.allowCleanupToggle) input.cleanupWorktree = cleanup;
    void submit(async () => {
      await resolve(input);
    }, true);
  }

  return (
    <FactoryCard theme={theme} tone="warning" compact={layout.compact}>
      <FactoryTag theme={theme} label={gateKindLabel(gate.kind)} icon="ShieldCheck" tone="warning" />
      <FactoryText theme={theme} kind="title">{gate.title}</FactoryText>
      {gate.summary && <Markdown>{gate.summary}</Markdown>}
      <TextInput accessibilityLabel="审批备注" value={note} onChangeText={setNote}
        placeholder="审批备注（可选）" placeholderTextColor={theme.colors.foregroundMuted}
        multiline editable={!disabled} style={[inputStyle(theme), { minHeight: 58, textAlignVertical: "top" }]} />
      {gate.allowCleanupToggle && <SettingsSwitch label="合并后清理 Worktree 与分支" value={cleanup}
        disabled={disabled} onValueChange={setCleanup} />}
      <View style={factoryStyles.row}>
        <FactoryButton theme={theme} variant="primary" icon="CheckCircle2" disabled={disabled || confirmCancel}
          label={pending ? "正在提交…" : gate.kind === "close" ? "批准合并收尾" : gate.kind === "issue_confirm" ? "确认创建 Issue 并继续" : "批准推进"}
          onPress={() => act("approve")} />
        {gate.kind === "issue_confirm"
          ? <FactoryButton theme={theme} label="跳过建单继续" icon="SkipForward" disabled={disabled || confirmCancel}
              onPress={() => act("skip")} />
          : <FactoryButton theme={theme} label="打回返工" icon="RotateCcw" disabled={disabled || confirmCancel}
              onPress={() => act("reject_rework")} />}
        <FactoryButton theme={theme} variant="danger" disabled={disabled} icon="XCircle"
          label={confirmCancel ? "确认终止流水线" : "终止流水线"}
          onPress={() => confirmCancel ? act("cancel") : setConfirmCancel(true)} />
        {confirmCancel && <FactoryButton theme={theme} label="返回审批" disabled={disabled} onPress={() => setConfirmCancel(false)} />}
      </View>
    </FactoryCard>
  );
}

function FactoryRunControls({ theme, run, readOnly }: { theme: FactoryTheme; run: FactoryRun; readOnly: boolean }) {
  const control = useRpc(factoryControlRunRpc);
  const { pending, submit } = useFactoryAction();
  const [confirmCancel, setConfirmCancel] = useState(false);
  const canControl = run.status !== "completed" && run.status !== "canceled" && !run.pendingGate &&
    !FACTORY_STAGE_META[run.currentStageId].isGate && !FACTORY_STAGE_META[run.currentStageId].isTerminal;
  if (!canControl) return null;

  function act(action: FactoryControlRunInput["action"]) {
    if (readOnly) return;
    setConfirmCancel(false);
    const base = { runId: run.id };
    const input: FactoryControlRunInput = action === "skip_stage"
      ? { ...base, action, stageId: run.currentStageId, version: run.history.length }
      : { ...base, action };
    void submit(async () => { await control(input); }, true);
  }

  const toggle = run.status === "running" ? "pause" : run.status === "paused" ? "resume" : null;
  const disabled = pending || readOnly;
  return (
    <View style={factoryStyles.row}>
      {toggle && <FactoryButton theme={theme} label={toggle === "pause" ? "暂停" : "恢复"}
        icon={toggle === "pause" ? "Pause" : "Play"} disabled={disabled || confirmCancel} onPress={() => act(toggle)} />}
      <FactoryButton theme={theme} label="重试当前阶段" icon="RotateCcw" disabled={disabled || confirmCancel}
        onPress={() => act("retry_stage")} />
      {run.currentStageId !== "review" &&
        <FactoryButton theme={theme} label="跳过当前阶段" icon="SkipForward" disabled={disabled || confirmCancel}
          onPress={() => act("skip_stage")} />}
      <FactoryButton theme={theme} label={confirmCancel ? "确认终止流水线" : "终止"} variant="danger"
        disabled={disabled} onPress={() => confirmCancel ? act("cancel") : setConfirmCancel(true)} />
      {confirmCancel && <FactoryButton theme={theme} label="返回" disabled={disabled} onPress={() => setConfirmCancel(false)} />}
    </View>
  );
}

function FactoryLines({ theme, label, values }: { theme: FactoryTheme; label: string; values: readonly string[] }) {
  if (!values.length) return null;
  return (
    <View style={{ gap: 4 }}>
      <FactoryText theme={theme} kind="small" tone="muted">{label}</FactoryText>
      {values.map((item, index) => <FactoryText key={index} theme={theme} selectable>• {item}</FactoryText>)}
    </View>
  );
}

function safeUrl(value: string | null | undefined) {
  if (!value || !/^https?:\/\/[^\s<>]+$/i.test(value)) return null;
  return value;
}

function FactoryStageDetail({ theme, layout, run, selected }: Surface & { run: FactoryRun; selected: FactoryStageId }) {
  const stage = run.stages.find(item => item.id === selected);
  const meta = FACTORY_STAGE_META[selected];
  const history = run.history.filter(entry => entry.stageId === selected).slice().reverse();
  const prUrl = safeUrl(stage?.artifacts.prUrl ?? (selected === "deliver" || selected === "review" ? run.prUrl : null));
  const reviewUrl = safeUrl(stage?.artifacts.reviewUrl ?? (selected === "review" ? run.reviewUrl : null));
  const repoUrl = safeUrl(stage?.artifacts.prUrl ?? run.prUrl)?.match(/^(https?:\/\/[^/]+\/[^/]+\/[^/]+)\/pulls?\/\d+/i)?.[1];
  const commit = stage?.artifacts.commitSha;
  const commitUrl = repoUrl && commit && /^[\da-f]{7,64}$/i.test(commit) ? `${repoUrl}/commit/${commit}` : null;
  const elapsed = stage ? formatElapsed(stage.startedAt, stage.finishedAt,
    run.currentStageId === stage.id && run.status === "running" ? Date.now() : Date.parse(run.updatedAt)) : "—";

  return (
    <FactoryCard theme={theme} compact={layout.compact}>
      <View style={factoryStyles.row}>
        <FactoryText theme={theme} kind="title">{meta.title}</FactoryText>
        {stage && <FactoryTag theme={theme} label={stageStatusPresentation(stage.status)[0]} tone={stageStatusPresentation(stage.status)[1]} />}
        {stage && stage.attempt > 0 && <FactoryText theme={theme} kind="small" tone="muted">
          第 {stage.attempt} 次执行{elapsed !== "—" ? ` · ${elapsed}` : ""}
        </FactoryText>}
      </View>
      {selected === "intake" && <FactoryLines theme={theme} label="验收标准" values={run.acceptanceCriteria} />}
      {selected === "design" && run.designNotes && <Markdown>{run.designNotes}</Markdown>}
      {selected === "deliver" && run.deliveryReport && <Markdown>{run.deliveryReport}</Markdown>}
      {stage?.summary && stage.summary !== (selected === "design" ? run.designNotes : selected === "deliver" ? run.deliveryReport : null) &&
        <Markdown>{stage.summary}</Markdown>}
      {stage?.error && <FactoryText theme={theme} tone="danger" selectable>{stage.error}</FactoryText>}
      <FactoryLines theme={theme} label="Findings" values={stage?.findings ?? []} />
      <FactoryLines theme={theme} label="产物文件" values={stage?.artifacts.changedFiles ?? []} />
      <FactoryLines theme={theme} label="验证命令" values={stage?.artifacts.verificationCommands ?? []} />
      {commitUrl ? <Markdown>{`[Commit ${commit}](<${commitUrl}>)`}</Markdown> :
        commit && <FactoryText theme={theme} selectable>Commit · {commit}</FactoryText>}
      {prUrl && <Markdown>{`[打开 PR](<${prUrl}>)`}</Markdown>}
      {reviewUrl && <Markdown>{`[打开评审](<${reviewUrl}>)`}</Markdown>}
      {history.length > 0 ? (
        <View style={factoryStyles.stack}>
          <FactoryText theme={theme} kind="small" tone="muted">执行时间线</FactoryText>
          {history.map(entry => (
            <View key={entry.id} style={{ borderLeftWidth: 2, borderLeftColor: theme.colors.border, paddingLeft: 10, gap: 3 }}>
              <FactoryText theme={theme} kind="small" tone="muted">{new Date(entry.at).toLocaleString()} · {FACTORY_ROLE_LABELS[entry.role]}</FactoryText>
              <FactoryText theme={theme} selectable>{entry.detail}</FactoryText>
            </View>
          ))}
        </View>
      ) : <FactoryText theme={theme} tone="muted">此阶段暂无执行记录。</FactoryText>}
    </FactoryCard>
  );
}

export function FactoryWorkspacePanel(props: PluginWorkspacePanelProps) {
  const { workspaceId, theme, layout } = props;
  const feed = useFactoryFeed();
  const settings = useSettings(factorySettings);
  const [mode, setMode] = useState<"current" | "new" | "history">("current");
  const [historyId, setHistoryId] = useState<string | null>(null);
  const [started, setStarted] = useState<FactoryRun | null>(null);
  const [selection, setSelection] = useState<{ runId: string; stageId: FactoryStageId } | null>(null);
  const runs = feed.snapshot?.runs.filter(run => run.workspaceId === workspaceId).sort(newestRunsFirst) ?? [];
  const current = started && !runs.some(run => run.id === started.id) ? started : pickWorkspaceRun(runs, workspaceId);
  const visible = mode === "history" ? runs.find(run => run.id === historyId) ?? current : current;
  const stageId = visible && selection?.runId === visible.id ? selection.stageId : visible?.currentStageId;
  const hasActive = Boolean(current && isActiveRun(current));

  if (!feed.snapshot && !feed.error) return <Loading />;

  return (
    <ScrollView style={{ flex: 1, backgroundColor: theme.colors.surface0 }}
      contentContainerStyle={{ gap: 12, padding: layout.compact ? 12 : 20, maxWidth: 1100, width: "100%", alignSelf: "center" }}>
      <View style={factoryStyles.row}>
        <View style={{ flexGrow: 1 }}>
          <FactoryText theme={theme} kind="title">软件工厂</FactoryText>
        </View>
        {runs.length > 0 && <FactoryButton theme={theme} label={mode === "history" ? "当前看板" : "历史记录"}
          icon="History" onPress={() => setMode(mode === "history" ? "current" : "history")} />}
        {mode !== "new" && current && <FactoryButton theme={theme} label="新建流水线" icon="Plus" onPress={() => setMode("new")} />}
      </View>
      {feed.error && <FactoryText theme={theme} tone="danger">实时更新中断 · {feed.error}</FactoryText>}
      {mode === "history" && (
        <FactoryCard theme={theme} compact={layout.compact}>
          <FactoryText theme={theme} kind="title">流水线记录</FactoryText>
          {runs.map(run => <FactoryButton key={run.id} theme={theme} selected={run.id === visible?.id}
            label={`${run.title} · ${runStatusPresentation(run.status)[0]} · ${new Date(run.createdAt).toLocaleString()}`}
            onPress={() => setHistoryId(run.id)} />)}
        </FactoryCard>
      )}
      {feed.snapshot && (mode === "new" || !visible || (mode === "current" && !hasActive)) && !feed.error && (
        settings.status === "loading" ? <Loading /> :
          <FactoryStartForm theme={theme} layout={layout} workspaceId={workspaceId}
            settings={settings.status === "ready" ? settings.values : defaultSettings} hasActiveRun={hasActive}
            onBack={mode === "new" && current ? () => setMode("current") : undefined}
            onStarted={run => { setStarted(run); setMode("current"); setSelection(null); }} />
      )}
      {feed.snapshot && visible && stageId && mode !== "new" && (
        <>
          <FactoryCard theme={theme} compact={layout.compact}>
            <FactoryText theme={theme} kind="title">{visible.title}</FactoryText>
            <View style={factoryStyles.row}>
              <FactoryTag theme={theme} label={runStatusPresentation(visible.status)[0]} tone={runStatusPresentation(visible.status)[1]} />
              <FactoryTag theme={theme} label={FACTORY_STAGE_META[visible.currentStageId].title} tone="muted" />
              <FactoryTag theme={theme} label={FACTORY_ROLE_LABELS[visible.currentRole]} tone={isActiveRun(visible) ? "info" : "muted"} />
              <FactoryTag theme={theme} label={`返工 ${visible.reworkCount} / ${visible.maxAutoRework}`}
                tone={visible.reworkCount ? "warning" : "muted"} />
              {visible.issueNumber !== null && (visible.issueUrl
                ? <FactoryButton theme={theme} icon="ExternalLink" label={`Issue #${visible.issueNumber}`}
                    onPress={() => void openExternalUrl(visible.issueUrl!)} />
                : <FactoryTag theme={theme} label={`Issue #${visible.issueNumber}`} icon="FileText" tone="info" />)}
            </View>
            <FactoryRunControls key={`${visible.id}:${visible.updatedAt}:${visible.history.length}`}
              theme={theme} run={visible} readOnly={Boolean(feed.error)} />
          </FactoryCard>
          {visible.pendingPermission && <FactoryPermissionCard key={visible.pendingPermission.permissionId}
            theme={theme} layout={layout} navigation={props.navigation} run={visible} readOnly={Boolean(feed.error)} />}
          {visible.pendingGate && <FactoryGateCard key={visible.pendingGate.id} theme={theme} layout={layout}
            run={visible} readOnly={Boolean(feed.error)} />}
          <FactoryFlowchart theme={theme} layout={layout} run={visible} selected={stageId}
            onSelect={next => setSelection({ runId: visible.id, stageId: next })} />
          <FactoryStageDetail theme={theme} layout={layout} run={visible} selected={stageId} />
          <FactoryRoster {...props} run={visible} snapshot={feed.snapshot} />
        </>
      )}
    </ScrollView>
  );
}
