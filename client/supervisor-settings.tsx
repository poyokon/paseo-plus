import { TaskWorkspaces } from "./bots/task-workspaces";
import { type PluginSurfaceProps, useSettings } from "@getpaseo/plugin/client";
import { SettingsCard, SettingsRow, SettingsSection, SettingsSwitch, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import { useState } from "react";
import { Text, View } from "react-native";
import { supervisorSchema, supervisorSettings, supervisorTitle, type SupervisorSettings } from "../shared/supervisor-workspaces";
import { Button, Notice } from "./ui/primitives";
import { SettingsFeedback, SettingsPage } from "./ui/settings-page";
import { fieldStyle, font, space } from "./ui/tokens";

export function SupervisorSettingsScreen({ theme, layout, navigation }: PluginSurfaceProps) {
  const settings = useSettings(supervisorSettings);
  const toast = useToast();
  const [draft, setDraft] = useState<SupervisorSettings | null>(null);
  const [revision, setRevision] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  if (settings.status !== "ready") {
    return <SettingsPage theme={theme} layout={layout}><SettingsFeedback theme={theme} source={settings} /></SettingsPage>;
  }
  const values = draft ?? settings.values;
  function edit(patch: Partial<SupervisorSettings>) {
    if (settings.status !== "ready") return;
    if (!draft) setRevision(settings.revision);
    setDraft({ ...values, ...patch });
  }
  const parsed = supervisorSchema.safeParse(values);
  const stale = draft !== null && revision !== settings.revision;
  async function save() {
    if (saving || stale || !parsed.success || settings.status !== "ready") return;
    setSaving(true);
    try {
      if (await settings.save(parsed.data, settings.revision)) {
        setDraft(null);
        toast.show("工作区设置已保存", { variant: "success" });
      } else {
        toast.error("设置已更新，请重新加载");
      }
    } catch {
      toast.error("保存失败，请重试");
    } finally {
      setSaving(false);
    }
  }
  const toggle = (key: "autoArchiveBotLocal" | "autoArchiveBot" | "autoName" | "showInRecent" | "remindAfterMerge" | "autoArchive" | "archiveClosedTasks" | "deleteMergedBranch", label: string, hint: string) => (
    <SettingsSwitch label={label} hint={hint} value={values[key]} disabled={saving}
      onValueChange={(next) => edit({ [key]: next })} />
  );
  return (
    <SettingsPage theme={theme} layout={layout}>
      <SettingsSection title="Bot 任务工作区">
        <SettingsCard>
          {toggle("autoArchiveBot", "自动归档 Bot 已合并任务", "保存后授权移除此后由 Bot 新建且已安全合并的工作树。保留分支、历史工作区和已置顶任务。")}
          {toggle("autoArchiveBotLocal", "自动归档 Bot 本地目录任务", "仅处理开启后新建且执行会话已全部结束的任务。只归档工作区，保留项目目录。")}
          <TaskWorkspaces theme={theme}
            openAgent={navigation && ((agentId, serverId) => navigation.openAgent({ agentId, serverId }))}
            open={navigation && ((workspaceId, serverId) => navigation.openWorkspace({ workspaceId, serverId }))} />
        </SettingsCard>
      </SettingsSection>
      <SettingsSection title="主管创建的工作区">
        <SettingsCard>
          {toggle("autoName", "自动添加标题前缀", "仅用于新建的主管隔离工作区，手动、工厂和 Bot 工作区保持原样。")}
          <SettingsRow label="标题前缀">
            <TextInput accessibilityLabel="标题前缀" value={values.prefix} maxLength={24}
              editable={!saving && values.autoName} onChangeText={(prefix) => edit({ prefix })} style={fieldStyle(theme)} />
          </SettingsRow>
          <SettingsRow label="自动绑定标签" hint="留空可关闭。已有标签会保留。">
            <TextInput accessibilityLabel="自动绑定标签" value={values.label} maxLength={40}
              editable={!saving} onChangeText={(label) => edit({ label })} style={fieldStyle(theme)} />
          </SettingsRow>
          {parsed.success ? (
            <View style={{ padding: space.md, gap: space.xs }}>
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: font.small }}>新工作区预览</Text>
              <Text style={{ color: theme.colors.foreground }}>{supervisorTitle("修复搜索结果排序", parsed.data)}</Text>
              {parsed.data.label ? <Text style={{ color: theme.colors.accent, fontSize: font.small }}>{parsed.data.label}</Text> : null}
            </View>
          ) : <Notice theme={theme} tone="danger" message="请填写 1 至 24 个字符的标题前缀。" />}
          {toggle("showInRecent", "在「最近」中显示", "关闭后仍可在项目、搜索、运行中和待处理列表中找到工作区。")}
        </SettingsCard>
      </SettingsSection>
      <SettingsSection title="合并后">
        <SettingsCard>
          {toggle("remindAfterMerge", "提醒清理", "主机报告 PR 已合并时提醒一次。自动归档成功后不再提醒。")}
          {toggle("autoArchive", "自动归档并移除工作树", "仅限开启后由主管创建的工作树。置顶后保留。须核实归属、合并结果、文件和会话状态。")}
          {values.autoArchive && <>
            {toggle("archiveClosedTasks", "收尾已关闭的开发与评审任务", "所有会话关闭后，也检查检出已有分支的工作树和没有关联 PR 的任务。仅清理代码已合入默认分支的工作树。")}
            {toggle("deleteMergedBranch", "同时删除已合并的新建分支", "仅限主管新建的分支。评审检出的已有分支始终保留。")}
            <Notice theme={theme} tone="warning"
              message="保存即授权移除符合条件的工作树。重载后会重新核验创建记录。关闭自动归档会撤销已有许可。新增权限仅对以后创建的工作树生效。" />
          </>}
        </SettingsCard>
      </SettingsSection>
      {stale || settings.saveError ? (
        <Notice theme={theme} tone="danger" message={settings.saveError || "其他窗口已修改设置，请重新加载。"}>
          <Button theme={theme} label="重新加载" onPress={() => { setDraft(null); void settings.reload(); }} />
        </Notice>
      ) : null}
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.sm }}>
        <Button theme={theme} label="保存设置" variant="primary" disabled={saving || !draft || stale || !parsed.success} onPress={() => void save()} />
        <Button theme={theme} label="恢复默认" disabled={saving} onPress={() => edit(supervisorSchema.parse({}))} />
      </View>
    </SettingsPage>
  );
}
