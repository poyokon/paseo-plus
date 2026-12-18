import { useProject, useProjects, useSettings, type PluginSurfaceProps, type ProjectRef } from "@getpaseo/plugin/client";
import { SettingsCard, SettingsInput, SettingsSection, SettingsSelect, SettingsSwitch, useToast, type SettingsInputHandle } from "@getpaseo/plugin/client/ui";
import { useCallback, useRef, useState } from "react";
import { Text, View } from "react-native";
import { botsDeviceSettings, botsSettings, type BotsSettingsValues } from "../../shared/bots";
import { Button, Notice, row } from "../ui/primitives";
import { SettingsFeedback } from "../ui/settings-page";
import { font, space } from "../ui/tokens";
import { formatBotRpcError } from "./model";

function ProjectOption({ reference, theme, selected, disabled, select }: {
  reference: ProjectRef; theme: PluginSurfaceProps["theme"]; selected: boolean; disabled: boolean; select(): void;
}) {
  const project = useProject(reference);
  return project && <Button theme={theme} size="sm" label={project.displayName} accessibilityLabel={project.rootPath}
    selected={selected} disabled={disabled} onPress={select} />;
}

function areBotsSettingsEqual(a: BotsSettingsValues, b: BotsSettingsValues): boolean {
  return a.openMode === b.openMode &&
    a.projectMode === b.projectMode &&
    a.workspaceRoot === b.workspaceRoot &&
    a.projectId === b.projectId;
}

export function BotsSettingsScreen({ theme, host }: PluginSurfaceProps) {
  const settings = useSettings(botsSettings);
  const deviceSettings = useSettings(botsDeviceSettings);
  const projects = useProjects({ hosts: [host.id] });
  const toast = useToast();
  const [error, setError] = useState<string | null>(null);
  const [draft, setDraft] = useState<{ revision: string; values: BotsSettingsValues }>();
  const workspaceInputRef = useRef<SettingsInputHandle | null>(null);
  const syncedRevisionRef = useRef<string | null>(null);
  const ignoringInputRef = useRef(false);

  const readyRevision = settings.status === "ready" ? settings.revision : null;
  const readyValues = settings.status === "ready" ? settings.values : null;
  const readyWorkspaceRoot = readyValues ? readyValues.workspaceRoot : "";
  const isDirty = Boolean(draft && readyValues && !areBotsSettingsEqual(draft.values, readyValues));

  const syncWorkspaceInput = useCallback((handle: SettingsInputHandle | null, text: string, revision: string | null) => {
    if (!handle || revision === null) return;
    syncedRevisionRef.current = revision;
    if (handle.getText() === text) return;
    ignoringInputRef.current = true;
    try {
      handle.replaceText(text);
    } finally {
      ignoringInputRef.current = false;
    }
  }, []);

  const bindWorkspaceInput = useCallback((handle: SettingsInputHandle | null) => {
    workspaceInputRef.current = handle;
    if (handle && readyRevision !== null && !isDirty && syncedRevisionRef.current !== readyRevision) {
      syncWorkspaceInput(handle, readyWorkspaceRoot, readyRevision);
    }
  }, [isDirty, readyRevision, readyWorkspaceRoot, syncWorkspaceInput]);

  if (settings.status !== "ready") {
    return <View style={{ width: "100%", paddingVertical: space.sm }}>
      <SettingsFeedback theme={theme} source={settings} />
    </View>;
  }

  const activeDraft = isDirty ? draft : undefined;
  const values = activeDraft ? activeDraft.values : settings.values;
  const hasExternalUpdate = Boolean(activeDraft && activeDraft.revision !== settings.revision);

  const update = (patch: Partial<BotsSettingsValues>) => {
    setError(null);
    const baseRevision = activeDraft?.revision ?? settings.revision;
    const nextValues = { ...values, ...patch };
    if (baseRevision === settings.revision && areBotsSettingsEqual(nextValues, settings.values)) {
      setDraft(undefined);
      return;
    }
    setDraft({ revision: baseRevision, values: nextValues });
  };

  function reload() {
    setError(null);
    setDraft(undefined);
    syncWorkspaceInput(workspaceInputRef.current, readyWorkspaceRoot, readyRevision);
    void settings.reload();
  }

  async function save() {
    if (settings.status !== "ready" || settings.saving) return;
    const parsed = botsSettings.schema.safeParse(values);
    if (!parsed.success) {
      setError("请检查设置项格式后重试。");
      return;
    }
    if (parsed.data.workspaceRoot && !parsed.data.workspaceRoot.startsWith("/")) {
      setError("默认工作区目录必须是宿主机上的绝对路径（以 / 开头）。");
      return;
    }
    setError(null);
    try {
      const saveRevision = draft?.revision ?? settings.revision;
      if (await settings.save(parsed.data, saveRevision)) {
        setDraft(undefined);
        syncedRevisionRef.current = null;
        toast.show("已保存 Bot 设置", { variant: "success" });
      } else {
        setError("设置已在其他地方更新，请重新加载后重试。");
      }
    } catch (failure) {
      setError(formatBotRpcError(failure, "保存 Bot 设置失败，请稍后重试。"));
    }
  }

  const errorMessage = error ?? (settings.saveError ? formatBotRpcError(settings.saveError, "保存 Bot 设置失败，请稍后重试。") : null);
  const missingSelectedProject = Boolean(
    values.projectId && !projects.some((reference) => reference.id === values.projectId),
  );

  return <View style={{ width: "100%", gap: space.lg, paddingTop: space.sm, paddingBottom: 24 }}>
    {hasExternalUpdate && <Notice theme={theme} tone="warning" message="设置已在其他位置更新，当前已保留你的未保存修改。">
      <Button theme={theme} label="放弃并重新加载" disabled={settings.saving} onPress={reload} />
    </Notice>}
    {errorMessage && <Notice theme={theme} tone="danger" message={errorMessage}>
      <Button theme={theme} label="重新加载" disabled={settings.saving} onPress={reload} />
    </Notice>}
    <SettingsSection title="Bot 设置">
      <SettingsCard>
        <SettingsSelect<BotsSettingsValues["openMode"]>
          label="打开方式"
          hint="决定点击 Bot 时是在 Paseo 原生会话中打开，还是进入独立聊天室。"
          value={values.openMode}
          disabled={settings.saving}
          options={[{ label: "原生会话框（推荐）", value: "native" }, { label: "独立聊天室", value: "chatroom" }]}
          onValueChange={(openMode) => update({ openMode })}
        />
        <SettingsSelect<BotsSettingsValues["projectMode"]>
          label="项目组织方式"
          hint="独立项目在按名称分组时会自动归入侧边栏 bots 分组并为每个 Bot 单独折叠一层，每个新话题占用一行工作区；共用项目会把所有 Bot 放在同一个项目下。"
          value={values.projectMode}
          disabled={settings.saving}
          options={[
            { label: "每个 Bot 独立项目（推荐）", value: "per_bot" },
            { label: "所有 Bot 共用同一个项目", value: "shared" },
          ]}
          onValueChange={(projectMode) => update({ projectMode })}
        />
        <SettingsInput
          ref={bindWorkspaceInput}
          label="默认工作区目录"
          initialValue={values.workspaceRoot}
          placeholder="例如 /path/to/bots"
          hint="留空时自动存放在插件数据目录的 bot-workspaces/ 下。如需自定义，请填写宿主机上的绝对路径。"
          disabled={settings.saving}
          onChangeText={(workspaceRoot) => { if (!ignoringInputRef.current) update({ workspaceRoot }); }}
        />
      </SettingsCard>
    </SettingsSection>
    <SettingsSection title="当前设备显示">
      <SettingsCard>
        <SettingsSwitch
          label="独立聊天室隐藏工具调用"
          hint="开启后在独立聊天室中隐藏终端与工具调用卡片，仅保留对话、错误提示与审批卡片。此选项仅影响当前设备，无需点击下方保存。"
          value={deviceSettings.status === "ready" ? deviceSettings.values.hideToolCalls : false}
          disabled={deviceSettings.status !== "ready" || deviceSettings.saving}
          onValueChange={(hideToolCalls) => {
            if (deviceSettings.status !== "ready" || deviceSettings.saving) return;
            void deviceSettings.save({ ...deviceSettings.values, hideToolCalls }, deviceSettings.revision)
              .then((saved) => {
                if (!saved) {
                  toast.show("设备显示设置已变更，正在重新加载。", { variant: "warning" });
                  void deviceSettings.reload();
                }
              })
              .catch((failure) => {
                toast.error(formatBotRpcError(failure, "更新显示设置失败，请稍后重试。"));
              });
          }}
        />
      </SettingsCard>
    </SettingsSection>
    {values.projectMode === "shared" && (
      <SettingsSection title="统一归属项目">
        <SettingsCard>
          <View style={{ padding: space.md, gap: space.sm }}>
            <Text style={{ color: theme.colors.foregroundMuted, fontSize: font.small, lineHeight: 18 }}>
              为新建 Bot 的专属工作区指定归属项目，便于在侧边栏统一整理。
            </Text>
            <View style={{ ...row, flexWrap: "wrap" }}>
              <Button theme={theme} label="自动使用 bots 目录项目" size="sm" selected={!values.projectId}
                disabled={settings.saving} onPress={() => update({ projectId: null })} />
              {projects.map((reference) => (
                <ProjectOption key={reference.key} reference={reference} theme={theme}
                  selected={values.projectId === reference.id} disabled={settings.saving}
                  select={() => update({ projectId: reference.id })} />
              ))}
            </View>
            {missingSelectedProject && (
              <Text style={{ color: theme.colors.statusWarning, fontSize: font.small, lineHeight: 18 }}>
                原项目已不存在，保存后将自动回退，建议重新选择。
              </Text>
            )}
          </View>
        </SettingsCard>
      </SettingsSection>
    )}
    <View style={{ ...row, alignItems: "center" }}>
      <Button
        theme={theme}
        label={settings.saving ? "保存中…" : "保存设置"}
        variant="primary"
        busy={settings.saving}
        disabled={!isDirty || settings.saving}
        onPress={() => void save()}
      />
      {isDirty && (
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: font.small }}>有未保存的更改</Text>
      )}
    </View>
  </View>;
}
