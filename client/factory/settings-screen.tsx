import { SettingsPage, SettingsFeedback } from "../ui/settings-page";
import { Button, Notice } from "../ui/primitives";
import { useRpc, useSettings, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import { SettingsCard, SettingsSection, SettingsSelect, SettingsSwitch } from "@getpaseo/plugin/client/ui";
import { useState } from "react";
import {
  FACTORY_GATE_POLICIES, FACTORY_GATE_POLICY_LABELS, FACTORY_ISSUE_TRACKERS, FACTORY_ISSUE_TRACKER_LABELS,
  type TestMode, FACTORY_ADVISOR_TONES,
  FactorySettingsSchema, FACTORY_ROLES, FACTORY_ROLE_LABELS, FACTORY_TEMPLATES, factorySettings, type FactorySettings,
} from "../../shared/factory";
import { PersonnelEditor } from "./personnel";
import { FactoryButton, factoryReadOnly, FactoryNotices, useFactoryToast } from "./ui";
import { useFactoryFeed, createSettingsQueue, patchFactorySettings, factorySettingsRpc } from "./store";

const TEST_OPTIONS: { value: TestMode; label: string }[] = [
  { value: "off", label: "关闭 · 原审核策略" },
  { value: "shadow", label: "模拟评估 · 不改变审批" },
  { value: "reads", label: "授权受限只读检查" },
  { value: "verify", label: "授权只读及经审核的本地验证" },
];
const GATE_OPTIONS = FACTORY_GATE_POLICIES.map(value => ({ value, label: FACTORY_GATE_POLICY_LABELS[value] }));
const ISSUE_TRACKER_OPTIONS = FACTORY_ISSUE_TRACKERS.map(value => ({ value, label: FACTORY_ISSUE_TRACKER_LABELS[value] }));
const ADVISOR_TONE_OPTIONS = FACTORY_ADVISOR_TONES.map(value => ({
  value, label: value === "imperial" ? "古典风格" : "简明直述",
}));
const TEMPLATE_OPTIONS = FACTORY_TEMPLATES.map(({ id, label }) => ({ value: id, label }));
const REWORK_OPTIONS = Array.from({ length: 10 }, (_, index) => ({
  value: String(index + 1), label: `${index + 1} 轮`,
}));

export function FactorySettingsScreen({ theme, layout }: PluginSurfaceProps) {
  const settings = useSettings(factorySettings);
  const feed = useFactoryFeed();
  const { snapshot } = feed;
  const toast = useFactoryToast();
  const [editing, setEditing] = useState<typeof FACTORY_ROLES[number] | null>(null);
  const read = useRpc(factorySettingsRpc.read);
  const [pending, setPending] = useState<Partial<FactorySettings>[]>([]);
  const [enqueue] = useState(() => createSettingsQueue(setPending, toast));

  async function save(patch: Partial<FactorySettings>) {
    const latest = await read({});
    if (latest.status !== "ready") throw new Error(latest.error);
    const next = patchFactorySettings(FactorySettingsSchema.parse(latest.values), patch);
    return settings.save(next, latest.revision);
  }
  const values = pending.reduce<FactorySettings>(patchFactorySettings,
    settings.status === "ready" ? settings.values : FactorySettingsSchema.parse({}));

  const projects = new Map(Object.keys(values.projectTestModes ?? {}).map(id => [id, id]));
  for (const run of snapshot?.runs ?? []) {
    if (run.projectId) projects.set(run.projectId, run.projectName + " · " + run.projectId);
  }

  function update(patch: Partial<FactorySettings>) {
    if (settings.status === "ready") void enqueue(patch, save);
  }

  return (
    <SettingsPage theme={theme} layout={layout}>
      <FactoryNotices theme={theme} feed={feed} reload={() => void settings.reload()} />
      {settings.status !== "ready" ? <SettingsFeedback theme={theme} source={settings} /> : <>
        {settings.saveError && <Notice theme={theme} tone="danger" message={settings.saveError}>
          <Button theme={theme} label="重新加载设置" onPress={() => void settings.reload()} />
        </Notice>}
        <SettingsSection title="流水线默认值">
          <SettingsCard>
            <SettingsSelect label="默认模板" value={values.defaultTemplateId} options={TEMPLATE_OPTIONS}
              onValueChange={value => update({ defaultTemplateId: value })} />
            <SettingsSelect label="默认确认策略" value={values.defaultGatePolicy} options={GATE_OPTIONS}
              onValueChange={value => update({ defaultGatePolicy: value })} />
            <SettingsSelect label="最大自动返工轮次" value={String(values.maxAutoRework)} options={REWORK_OPTIONS}
              onValueChange={value => update({ maxAutoRework: Number(value) })} />
            <SettingsSwitch label="自动打开工厂看板" value={values.autoOpenPanel}
              onValueChange={value => update({ autoOpenPanel: value })} />
            <SettingsSwitch label="默认清理工作树与分支" value={values.cleanupWorktreeByDefault}
              hint="合并前可为当前流水线单独确认。"
              onValueChange={value => update({ cleanupWorktreeByDefault: value })} />
            <SettingsSwitch label="立项自动创建 Issue" value={values.createIssueByDefault}
              hint="需求入场拆解完成后自动建单或弹确认，创建 PR 时自动追加 Closes #编号。"
              onValueChange={value => update({ createIssueByDefault: value })} />
            <SettingsSelect label="Issue 平台适配" value={values.issueTrackerMode}
              options={ISSUE_TRACKER_OPTIONS}
              onValueChange={value => update({ issueTrackerMode: value })} />
            <SettingsSwitch label="权限通知去重" value={values.deduplicatePermissionNotifications}
              hint="默认先记录基线。开启后，重启恢复同一待办时不再发送通知。不同请求仍需各自审批。"
              onValueChange={value => update({ deduplicatePermissionNotifications: value })} />
            <SettingsSwitch label="公开仓库建单前人工确认" value={values.confirmPublicRepoIssue}
              hint="公开或可见性未知的仓库在创建 Issue 前暂停确认，私有仓库自动建单。"
              onValueChange={value => update({ confirmPublicRepoIssue: value })} />
          </SettingsCard>
        </SettingsSection>
        <SettingsSection title="测试权限 · 按项目">
          <Notice theme={theme} tone="info" message="仅适用于启用阶段审核的测试岗位和 Gemini Auto。只读范围限本工作区 Git、源码和测试报告。本地验证会执行项目代码，需通过脚本与风险审核。其他操作交给人工。项目首次派工后可配置。" />
          {Array.from(projects, ([id, label]) => <SettingsCard key={id}>
            <SettingsSelect label={label} options={TEST_OPTIONS} value={values.projectTestModes?.[id] ?? "shadow"}
              disabled={factoryReadOnly(feed)}
              onValueChange={value => update({ projectTestModes: { [id]: value as TestMode } })} />
          </SettingsCard>)}
        </SettingsSection>
        <SettingsSection title="决策顾问">
          <SettingsCard>
            <SettingsSwitch label="启用决策顾问" value={values.advisorEnabled}
              hint="使用 Next Prompt 的模型分析待确认任务和授权请求。建议由你决定是否采纳。"
              onValueChange={value => update({ advisorEnabled: value })} />
            <SettingsSwitch label="自动生成建议" value={values.advisorAutoTrigger}
              disabled={!values.advisorEnabled}
              hint="关闭后，仅在点击「生成决策建议」时请求模型。"
              onValueChange={value => update({ advisorAutoTrigger: value })} />
            <SettingsSelect label="建议文风" value={values.advisorTone} options={ADVISOR_TONE_OPTIONS}
              disabled={!values.advisorEnabled}
              onValueChange={value => update({ advisorTone: value })} />
          </SettingsCard>
        </SettingsSection>
        <SettingsSection title="Bot 人事 · 全厂默认">
          {snapshot && FACTORY_ROLES.map(role => {
            const profile = snapshot.profiles.find(item => item.id === snapshot.roleBindings[role]);
            return <SettingsCard key={role}>
              <FactoryButton theme={theme} label={FACTORY_ROLE_LABELS[role] + " · " +
                (profile ? profile.name + " / " + profile.model : "岗位空缺")}
                expanded={editing === role} onPress={() => setEditing(editing === role ? null : role)} />
              {editing === role && <PersonnelEditor key={role} theme={theme} role={role} snapshot={snapshot}
                disabled={factoryReadOnly(feed)} />}
            </SettingsCard>;
          })}
        </SettingsSection>
      </>}
    </SettingsPage>
  );
}
