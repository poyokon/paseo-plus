import { useProject, useProjects, useSettings, type PluginSurfaceProps, type ProjectRef } from "@getpaseo/plugin/client";
import { SettingsCard, SettingsInput, SettingsSection, SettingsSelect } from "@getpaseo/plugin/client/ui";
import { useState } from "react";
import { View } from "react-native";
import { botsSettings, type BotsSettingsValues } from "../../shared/bots";
import { Button, Notice, row } from "../ui/primitives";
import { SettingsFeedback, SettingsPage } from "../ui/settings-page";

function ProjectOption({ reference, theme, selected, disabled, select }: {
  reference: ProjectRef; theme: PluginSurfaceProps["theme"]; selected: boolean; disabled: boolean; select(): void;
}) {
  const project = useProject(reference);
  return project && <Button theme={theme} size="sm" label={project.displayName} accessibilityLabel={project.rootPath}
    selected={selected} disabled={disabled} onPress={select} />;
}

export function BotsSettingsScreen({ theme, layout, host }: PluginSurfaceProps) {
  const settings = useSettings(botsSettings);
  const projects = useProjects({ hosts: [host.id] });
  const [error, setError] = useState<string | null>(null);
  const [draft, setDraft] = useState<{ revision: string; values: BotsSettingsValues }>();
  if (settings.status !== "ready") {
    return <SettingsPage theme={theme} layout={layout}><SettingsFeedback theme={theme} source={settings} /></SettingsPage>;
  }
  const values = draft?.revision === settings.revision ? draft.values : settings.values;
  const update = (patch: Partial<BotsSettingsValues>) => {
    setError(null);
    setDraft({ revision: settings.revision, values: { ...values, ...patch } });
  };
  async function save() {
    if (settings.status !== "ready" || settings.saving) return;
    const parsed = botsSettings.schema.parse(values);
    if (parsed.workspaceRoot && !parsed.workspaceRoot.startsWith("/")) {
      setError("Bot 工作区根目录必须是绝对路径。");
      return;
    }
    setError(null);
    try {
      if (await settings.save(parsed, settings.revision)) setDraft(undefined);
      else setError("设置已变更，请重新加载后重试。");
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "保存 Bot 设置失败。");
    }
  }

  return <SettingsPage theme={theme} layout={layout}>
    {(error || settings.saveError) && <Notice theme={theme} tone="danger" message={error ?? settings.saveError ?? ""}>
      <Button theme={theme} label="重新加载" onPress={() => { setError(null); void settings.reload(); }} />
    </Notice>}
    <SettingsSection title="Bot 设置">
      <SettingsCard>
        <SettingsSelect<BotsSettingsValues["openMode"]> label="打开方式" value={values.openMode} disabled={settings.saving}
          options={[{ label: "原生会话框（推荐）", value: "native" }, { label: "独立聊天室", value: "chatroom" }]}
          onValueChange={(openMode) => update({ openMode })} />
        <SettingsInput key={settings.revision} label="Bot 工作区根目录" initialValue={values.workspaceRoot}
          hint="留空时使用插件数据目录下的 bots/。自定义目录需为宿主机上的绝对路径。"
          disabled={settings.saving} onChangeText={(workspaceRoot) => update({ workspaceRoot })} />
      </SettingsCard>
    </SettingsSection>
    <SettingsSection title="统一归属项目">
      <SettingsCard>
        <View style={{ ...row, flexWrap: "wrap", padding: 12 }}>
          <Button theme={theme} label="自动使用 bots 目录项目" size="sm" selected={!values.projectId}
            disabled={settings.saving} onPress={() => update({ projectId: null })} />
          {projects.map((reference) => <ProjectOption key={reference.key} reference={reference} theme={theme}
            selected={values.projectId === reference.id} disabled={settings.saving}
            select={() => update({ projectId: reference.id })} />)}
        </View>
      </SettingsCard>
    </SettingsSection>
    <Button theme={theme} label="保存设置" variant="primary" busy={settings.saving}
      disabled={values === settings.values || settings.saving} onPress={() => void save()} />
  </SettingsPage>;
}
