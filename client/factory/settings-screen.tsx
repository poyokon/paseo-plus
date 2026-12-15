import { useRpc, useSettings, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import { ScrollView, SettingsCard, SettingsSection, SettingsSelect, SettingsSwitch } from "@getpaseo/plugin/client/ui";
import { useState } from "react";
import { View } from "react-native";
import {
  FACTORY_GATE_POLICIES, FACTORY_GATE_POLICY_LABELS, FACTORY_ISSUE_TRACKERS, FACTORY_ISSUE_TRACKER_LABELS,
  FACTORY_ADVISOR_TONES, FACTORY_ADVISOR_TONE_LABELS,
  FactorySettingsSchema, FACTORY_ROLES, FACTORY_ROLE_LABELS, FACTORY_TEMPLATES, factorySettings, type FactorySettings,
} from "../../shared/factory";
import { FactoryButton, factoryStyles, FactoryText, FactoryNotices, useFactoryToast } from "./ui";
import { useFactoryFeed, createSettingsQueue, patchFactorySettings, factorySettingsRpc } from "./store";

const GATE_OPTIONS = FACTORY_GATE_POLICIES.map(value => ({ value, label: FACTORY_GATE_POLICY_LABELS[value] }));
const ISSUE_TRACKER_OPTIONS = FACTORY_ISSUE_TRACKERS.map(value => ({ value, label: FACTORY_ISSUE_TRACKER_LABELS[value] }));
const ADVISOR_TONE_OPTIONS = FACTORY_ADVISOR_TONES.map(value => ({ value, label: FACTORY_ADVISOR_TONE_LABELS[value] }));
const TEMPLATE_OPTIONS = FACTORY_TEMPLATES.map(({ id, label }) => ({ value: id, label }));
const REWORK_OPTIONS = Array.from({ length: 10 }, (_, index) => ({
  value: String(index + 1), label: `${index + 1} 轮`,
}));

export function FactorySettingsScreen({ theme, layout }: PluginSurfaceProps) {
  const settings = useSettings(factorySettings);
  const feed = useFactoryFeed();
  const { snapshot } = feed;
  const toast = useFactoryToast();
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

  function update(patch: Partial<FactorySettings>) {
    if (settings.status === "ready") void enqueue(patch, save);
  }

  return (
    <ScrollView style={{ flex: 1, backgroundColor: theme.colors.surface0 }} contentContainerStyle={{
      padding: layout.compact ? 12 : 24, gap: 16, width: "100%", maxWidth: 720, alignSelf: "center",
    }}>
      <FactoryNotices theme={theme} feed={feed} reload={() => void settings.reload()} />
      {settings.status === "loading" ? <FactoryText theme={theme} tone="muted">正在加载设置…</FactoryText> :
        settings.status !== "ready" ? <>
        <FactoryText theme={theme} tone="danger">{settings.error}</FactoryText>
        <View style={factoryStyles.row}>
          <FactoryButton theme={theme} label="重新加载" onPress={() => void settings.reload()} />
          {settings.status === "invalid" && <FactoryButton theme={theme} label="恢复默认设置"
            disabled={settings.saving} onPress={() => void settings.reset()} />}
        </View>
      </> : <>
        {settings.saveError && <View style={factoryStyles.stack}>
          <FactoryText theme={theme} tone="danger">保存失败 · {settings.saveError}</FactoryText>
          <FactoryButton theme={theme} label="重新加载设置" onPress={() => void settings.reload()} />
        </View>}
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
            <SettingsSwitch label="公开仓库建单前人工确认" value={values.confirmPublicRepoIssue}
              hint="公开或可见性未知的仓库在创建 Issue 前暂停确认，私有仓库自动建单。"
              onValueChange={value => update({ confirmPublicRepoIssue: value })} />
          </SettingsCard>
        </SettingsSection>
        <SettingsSection title="辅政太监（票拟助手）">
          <SettingsCard>
            <SettingsSwitch label="启用辅政太监" value={values.advisorEnabled}
              hint="在门禁与待授权奏折顶部自动呈送定性、推荐决断与拟定朱批，复用「下一句预测」轻量模型通道。"
              onValueChange={value => update({ advisorEnabled: value })} />
            <SettingsSwitch label="奏折上呈时自动拟票" value={values.advisorAutoTrigger}
              disabled={!values.advisorEnabled}
              hint="开启后门禁出现即自动拟票；关闭后仅点击「宣辅政太监拟票」时调用模型。"
              onValueChange={value => update({ advisorAutoTrigger: value })} />
            <SettingsSelect label="票拟口吻" value={values.advisorTone} options={ADVISOR_TONE_OPTIONS}
              disabled={!values.advisorEnabled}
              onValueChange={value => update({ advisorTone: value })} />
          </SettingsCard>
        </SettingsSection>
        <SettingsSection title="岗位预设">
          <SettingsCard>
            {FACTORY_ROLES.map(role => {
              const id = values.roleProfileIds[role];
              const profiles = snapshot?.profiles ?? [];
              const options = [
                { value: "auto", label: "自动匹配" },
                ...profiles.map(profile => ({ value: `profile:${profile.id}`, label: `${profile.name} · ${profile.model}` })),
              ];
              if (id && !profiles.some(profile => profile.id === id)) {
                options.push({ value: `profile:${id}`, label: snapshot ? `不可用的岗位预设（${id}）` : id });
              }
              return <SettingsSelect key={role} label={FACTORY_ROLE_LABELS[role]}
                options={options} value={id ? `profile:${id}` : "auto"}
                disabled={!snapshot || Boolean(feed.error) || feed.connectionState !== "connected"}
                onValueChange={value => update({
                  roleProfileIds: { [role]: value === "auto" ? null : value.slice("profile:".length) },
                })} />;
            })}
          </SettingsCard>
        </SettingsSection>
      </>}
    </ScrollView>
  );
}
