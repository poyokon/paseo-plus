import { useProject, useProjects, useSettings, type PluginSurfaceProps, type ProjectRef } from "@getpaseo/plugin/client";
import { SettingsCard, SettingsInput, SettingsSection, SettingsSelect, useToast, type SettingsInputHandle } from "@getpaseo/plugin/client/ui";
import { useCallback, useRef, useState } from "react";
import { Text, View } from "react-native";
import { botsSettings, type BotsSettingsValues } from "../../shared/bots";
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
  return a.openMode === b.openMode && a.workspaceRoot === b.workspaceRoot && a.projectId === b.projectId;
}

export function BotsSettingsScreen({ theme, host }: PluginSurfaceProps) {
  const settings = useSettings(botsSettings);
  const projects = useProjects({ hosts: [host.id] });
  const toast = useToast();
  const [error, setError] = useState<string | null>(null);
  const [draft, setDraft] = useState<{ revision: string; values: BotsSettingsValues }>();
  const workspaceInputRef = useRef<SettingsInputHandle | null>(null);
  const syncedRevisionRef = useRef<string | null>(null);

  const readyRevision = settings.status === "ready" ? settings.revision : null;
  const readyWorkspaceRoot = settings.status === "ready" ? settings.values.workspaceRoot : "";

  const bindWorkspaceInput = useCallback((handle: SettingsInputHandle | null) => {
    workspaceInputRef.current = handle;
    if (handle && readyRevision !== null && syncedRevisionRef.current !== readyRevision) {
      syncedRevisionRef.current = readyRevision;
      handle.replaceText(readyWorkspaceRoot);
    }
  }, [readyRevision, readyWorkspaceRoot]);

  if (settings.status !== "ready") {
    return <View style={{ width: "100%", paddingVertical: space.sm }}>
      <SettingsFeedback theme={theme} source={settings} />
    </View>;
  }

  const values = draft?.revision === settings.revision ? draft.values : settings.values;
  const isDirty = !areBotsSettingsEqual(values, settings.values);

  const update = (patch: Partial<BotsSettingsValues>) => {
    setError(null);
    setDraft({ revision: settings.revision, values: { ...values, ...patch } });
  };

  function reload() {
    setError(null);
    setDraft(undefined);
    syncedRevisionRef.current = null;
    workspaceInputRef.current?.replaceText(readyWorkspaceRoot);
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
      if (await settings.save(parsed.data, settings.revision)) {
        setDraft(undefined);
        toast.show("已保存 Bot 设置", { variant: "success" });
      } else {
        setError("设置已在其他地方更新，请重新加载后重试。");
      }
    } catch (failure) {
      setError(formatBotRpcError(failure, "保存 Bot 设置失败，请稍后重试。"));
    }
  }

  const errorMessage = error ?? (settings.saveError ? formatBotRpcError(settings.saveError, "保存 Bot 设置失败，请稍后重试。") : null);

  return <View style={{ width: "100%", gap: space.lg, paddingVertical: space.sm }}>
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
        <SettingsInput
          ref={bindWorkspaceInput}
          label="默认工作区目录"
          initialValue={values.workspaceRoot}
          placeholder="例如 /path/to/bots"
          hint="留空时自动存放在插件数据目录的 bots/ 下。如需自定义，请填写宿主机上的绝对路径。"
          disabled={settings.saving}
          onChangeText={(workspaceRoot) => update({ workspaceRoot })}
        />
      </SettingsCard>
    </SettingsSection>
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
        </View>
      </SettingsCard>
    </SettingsSection>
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
