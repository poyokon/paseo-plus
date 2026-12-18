import { useProject, useProjects, useWorkspace, useWorkspaces, type ProjectRef, type WorkspaceRef } from "@getpaseo/plugin/client";
import type { PluginTheme } from "@getpaseo/plugin";
import { Modal, TextInput } from "@getpaseo/plugin/client/ui";
import { useState, type ReactNode } from "react";
import { Switch, Text, View } from "react-native";
import { BOT_AVATAR_ICONS, BOT_DEFAULT_ACTIONS, allowsBotProject, botAutonomySchema, botDraftSchema, botMemorySettingsSchema, type BotDraft, type BotRecord } from "../../shared/bots";
import { Button, SegmentedControl, row } from "../ui/primitives";

type Theme = { theme: PluginTheme };

export function BotField({ theme, label, value, onChangeText, multiline, numeric }: Theme & {
  label: string; value: string; onChangeText: (value: string) => void; multiline?: boolean; numeric?: boolean;
}) {
  return <View style={{ gap: 4 }}>
    <Text style={{ color: theme.colors.foreground }}>{label}</Text>
    <TextInput accessibilityLabel={label} value={value} onChangeText={onChangeText} multiline={multiline}
      keyboardType={numeric ? "decimal-pad" : "default"}
      style={multiline ? { minHeight: 70, textAlignVertical: "top" } : undefined} />
  </View>;
}

function ProjectChoice({ reference, selected, onPress, theme }: Theme & {
  reference: ProjectRef; selected: boolean; onPress: () => void;
}) {
  const project = useProject(reference);
  if (!project) return null;
  return <Button theme={theme} size="sm" label={project.displayName} selected={selected} onPress={onPress} />;
}

function WorkspaceChoice({ reference, selected, onPress, theme }: Theme & {
  reference: WorkspaceRef; selected: boolean; onPress: () => void;
}) {
  const workspace = useWorkspace(reference);
  if (!workspace) return null;
  return <Button theme={theme} size="sm" label={workspace.title ?? workspace.name} selected={selected} onPress={onPress} />;
}

export function BotForm({ theme, hostId, initial, onSave, onDelete, children, submitLabel, onClose }: Theme & {
  hostId: string;
  initial: BotDraft;
  onSave: (draft: BotDraft) => Promise<void>;
  onDelete?: () => Promise<void>;
  children?: ReactNode;
  submitLabel: string;
  onClose: () => void;
}) {
  const [draft, setDraft] = useState(initial);
  const [ratio, setRatio] = useState(String((initial.autonomy?.autoHandoffOnContextRatio ?? 0.85) * 100));
  const [memoryBudget, setMemoryBudget] = useState(String(initial.memory?.maxInjectedChars ?? 4000));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [workspacesVisible, showWorkspaces] = useState(false);
  const projects = useProjects({ hosts: [hostId] });
  const workspaces = useWorkspaces({
    hosts: [hostId],
    where: (ws) => workspacesVisible && !ws.background && allowsBotProject(draft.scope, ws.project.id),
  });
  const autonomy = botAutonomySchema.parse(draft.autonomy ?? {});
  const memory = { ...botMemorySettingsSchema.parse({}), ...draft.memory };
  const set = <K extends keyof BotDraft>(field: K, value: BotDraft[K]) => setDraft((current) => ({ ...current, [field]: value }));

  async function run(operation: () => Promise<void>) {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await operation();
      onClose();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "操作失败");
    } finally {
      setBusy(false);
    }
  }

  function submit() {
    const result = botDraftSchema.safeParse({
      ...draft,
      memory: { ...memory, maxInjectedChars: memoryBudget.trim() ? Number(memoryBudget) : NaN },
      autonomy: { ...autonomy, autoHandoffOnContextRatio: ratio.trim() ? Number(ratio) / 100 : NaN },
    });
    if (!result.success) {
      setError("请检查昵称、头像、模型配置、记忆配置及 0–100% 的续接提醒阈值");
      return;
    }
    void run(() => onSave(result.data));
  }

  return <View style={{ gap: 10 }}>
    <BotField theme={theme} label="昵称" value={draft.name} onChangeText={(value) => set("name", value)} />
    <BotField theme={theme} label="角色" value={draft.roleTitle} onChangeText={(value) => set("roleTitle", value)} />
    <Text style={{ color: theme.colors.foreground }}>头像</Text>
    <SegmentedControl theme={theme} options={[["icon", "图标"], ["emoji", "表情"], ["monogram", "字母"]]}
      value={draft.avatar.kind} onChange={(kind) => set("avatar", {
        ...draft.avatar, kind, value: kind === "icon" ? "Bot" : kind === "emoji" ? "🤖" : "B",
      })} />
    {draft.avatar.kind === "icon" ? <View style={row}>
      {BOT_AVATAR_ICONS.map((icon, index) => <Button key={icon} theme={theme} icon={icon} size="sm"
        label="" accessibilityLabel={["机器人", "闪光", "星星", "爱心", "书签"][index]}
        selected={draft.avatar.value === icon} onPress={() => set("avatar", { ...draft.avatar, value: icon })} />)}
    </View> : <BotField theme={theme} label={draft.avatar.kind === "emoji" ? "表情" : "字母"}
      value={draft.avatar.value} onChangeText={(value) => set("avatar", { ...draft.avatar, value })} />}
    <BotField theme={theme} label="头像配色（#RRGGBB）" value={draft.avatar.accent}
      onChangeText={(accent) => set("avatar", { ...draft.avatar, accent })} />
    <BotField theme={theme} label="人设" value={draft.persona.systemPrompt} multiline
      onChangeText={(systemPrompt) => set("persona", { ...draft.persona, systemPrompt })} />
    <BotField theme={theme} label="语气" value={draft.persona.tone}
      onChangeText={(tone) => set("persona", { ...draft.persona, tone })} />
    <BotField theme={theme} label="提供者标识" value={draft.runtime.provider}
      onChangeText={(provider) => set("runtime", { ...draft.runtime, provider })} />
    <BotField theme={theme} label="模型标识" value={draft.runtime.model}
      onChangeText={(model) => set("runtime", { ...draft.runtime, model })} />
    <BotField theme={theme} label="思考选项（可选）" value={draft.runtime.thinkingOptionId ?? ""}
      onChangeText={(value) => set("runtime", { ...draft.runtime, thinkingOptionId: value.trim() || undefined })} />
    <BotField theme={theme} label="运行模式（可选）" value={draft.runtime.modeId ?? ""}
      onChangeText={(value) => set("runtime", { ...draft.runtime, modeId: value.trim() || undefined })} />
    <Text style={{ color: theme.colors.foreground }}>项目作用域</Text>
    <SegmentedControl theme={theme} value={draft.scope.mode}
      options={[["all_projects", "所有项目"], ["selected_projects", "指定项目"], ["home_only", "仅专属工作区"]]}
      onChange={(mode) => set("scope", { ...draft.scope, mode, defaultWorkspaceId: undefined })} />
    {draft.scope.mode === "selected_projects" && <View style={row}>
      {projects.map((project) => <ProjectChoice key={project.key} reference={project} theme={theme}
        selected={draft.scope.projectIds.includes(project.id)} onPress={() => set("scope", {
          ...draft.scope,
          projectIds: draft.scope.projectIds.includes(project.id)
            ? draft.scope.projectIds.filter((id) => id !== project.id) : [...draft.scope.projectIds, project.id],
          defaultWorkspaceId: undefined,
        })} />)}
    </View>}
    {draft.scope.mode !== "home_only" && <>
      <Button theme={theme} size="sm" variant="ghost" expanded={workspacesVisible}
        label={draft.scope.defaultWorkspaceId ? "更改默认工作区" : "选择默认工作区"} onPress={() => showWorkspaces(!workspacesVisible)} />
      {workspacesVisible && <View style={row}>
        <Button theme={theme} size="sm" label="Bot 专属工作区" selected={!draft.scope.defaultWorkspaceId}
          onPress={() => set("scope", { ...draft.scope, defaultWorkspaceId: undefined })} />
        {workspaces.map((workspace) => <WorkspaceChoice key={workspace.key} theme={theme} reference={workspace}
          selected={draft.scope.defaultWorkspaceId === workspace.id}
          onPress={() => set("scope", { ...draft.scope, defaultWorkspaceId: workspace.id })} />)}
      </View>}
    </>}
    <Text style={{ color: theme.colors.foreground }}>自主权</Text>
    <SegmentedControl theme={theme} value={autonomy.mode} options={[["internal_autonomous", "内部自主"], ["report_only", "仅汇报"], ["confirm_each_action", "逐项确认"], ["custom", "自定义"]]}
      onChange={(mode) => set("autonomy", { ...autonomy, mode })} />
    {autonomy.mode === "custom" && BOT_DEFAULT_ACTIONS.map((action, index) => {
      const labels = ["启动预览任务", "要求修改", "重试工厂任务", "恢复工厂任务", "发起只读审查"];
      return <View key={action} style={row}>
        <Switch accessibilityLabel={labels[index]} value={autonomy.allowedActions.includes(action)}
          onValueChange={(enabled) => set("autonomy", { ...autonomy, allowedActions: enabled
            ? [...autonomy.allowedActions, action] : autonomy.allowedActions.filter((item) => item !== action) })} />
        <Text style={{ color: theme.colors.foreground }}>{labels[index]}</Text>
      </View>;
    })}
    <BotField theme={theme} label="续接提醒阈值（%，默认 85）" value={ratio} onChangeText={setRatio} numeric />
    <SegmentedControl theme={theme} value={autonomy.autoHandoffMode}
      options={[["prompt", "达阈值提醒"], ["auto_when_idle", "空闲自动续命"], ["off", "关闭"]]}
      onChange={(autoHandoffMode) => set("autonomy", { ...autonomy, autoHandoffMode })} />
    <View style={row}>
      <Switch accessibilityLabel="置顶" value={draft.pinned ?? false} onValueChange={(value) => set("pinned", value)} />
      <Text style={{ color: theme.colors.foreground }}>置顶</Text>
    </View>
    <View style={row}>
      <Switch accessibilityLabel="注入长期记忆" value={memory.enabled}
        onValueChange={(enabled) => set("memory", { ...memory, enabled })} />
      <Text style={{ color: theme.colors.foreground }}>注入长期记忆</Text>
    </View>
    <BotField theme={theme} label="记忆注入字符上限" value={memoryBudget} onChangeText={setMemoryBudget} numeric />
    <BotField theme={theme} label="记忆空间（可选）" value={memory.agentMemorySpace ?? ""}
      onChangeText={(value) => set("memory", { ...memory, agentMemorySpace: value.trim() ? value : null })} />
    {children}
    {error && <Text accessibilityRole="alert" style={{ color: theme.colors.statusDanger }}>{error}</Text>}
    <View style={row}>
      <Button theme={theme} label={submitLabel} variant="primary" busy={busy} disabled={busy} onPress={submit} />
      <Button theme={theme} label="取消" disabled={busy} onPress={onClose} />
      {onDelete && <Button theme={theme} label={confirmDelete ? "确认删除 Bot 记录" : "删除 Bot"} variant="danger"
        disabled={busy} onPress={() => confirmDelete ? void run(onDelete) : setConfirmDelete(true)} />}
    </View>
  </View>;
}

export function BotEditorModal({ theme, bot, hostId, initial, onSave, onDelete, onClose }: Theme & {
  bot?: BotRecord; hostId: string; initial: BotDraft; onSave: (draft: BotDraft) => Promise<void>;
  onDelete?: () => Promise<void>; onClose: () => void;
}) {
  return <Modal open title={bot ? "编辑 Bot" : "新建 Bot"} onOpenChange={(value) => { if (!value) onClose(); }}>
    <Modal.Content>
      <BotForm theme={theme} hostId={hostId} initial={initial} onSave={onSave} onDelete={onDelete}
        onClose={onClose} submitLabel={bot ? "保存" : "创建"} />
    </Modal.Content>
  </Modal>;
}
