import { useSettings, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import { Loading, ScrollView, SettingsCard, SettingsSection, SettingsSelect, SettingsSwitch } from "@getpaseo/plugin/client/ui";
import { useRef } from "react";
import { View } from "react-native";
import {
  FACTORY_GATE_POLICIES, FACTORY_GATE_POLICY_LABELS, FACTORY_ROLES, FACTORY_ROLE_LABELS,
  FACTORY_TEMPLATES, factorySettings, type FactorySettings,
} from "../../shared/factory";
import { FactoryButton, factoryStyles, FactoryText } from "./flowchart";
import { useFactorySnapshot } from "./store";

const GATE_OPTIONS = FACTORY_GATE_POLICIES.map(value => ({ value, label: FACTORY_GATE_POLICY_LABELS[value] }));
const TEMPLATE_OPTIONS = FACTORY_TEMPLATES.map(({ id, label }) => ({ value: id, label }));
const REWORK_OPTIONS = Array.from({ length: 10 }, (_, index) => ({
  value: String(index + 1), label: `${index + 1} 轮`,
}));

export function FactorySettingsScreen({ theme, layout }: PluginSurfaceProps) {
  const settings = useSettings(factorySettings);
  const snapshot = useFactorySnapshot();
  const saving = useRef(false);

  function update(patch: Partial<FactorySettings>) {
    if (settings.status !== "ready" || settings.saving || saving.current) return;
    saving.current = true;
    void settings.save({ ...settings.values, ...patch }, settings.revision)
      .finally(() => { saving.current = false; });
  }

  if (settings.status === "loading") return <Loading />;

  return (
    <ScrollView style={{ flex: 1, backgroundColor: theme.colors.surface0 }} contentContainerStyle={{
      padding: layout.compact ? 12 : 24, gap: 16, width: "100%", maxWidth: 720, alignSelf: "center",
    }}>
      {settings.status !== "ready" ? <>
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
            <SettingsSelect label="默认模板" value={settings.values.defaultTemplateId} options={TEMPLATE_OPTIONS}
              disabled={settings.saving} onValueChange={value => update({ defaultTemplateId: value })} />
            <SettingsSelect label="默认门禁策略" value={settings.values.defaultGatePolicy} options={GATE_OPTIONS}
              disabled={settings.saving} onValueChange={value => update({ defaultGatePolicy: value })} />
            <SettingsSelect label="最大自动返工轮次" value={String(settings.values.maxAutoRework)} options={REWORK_OPTIONS}
              disabled={settings.saving} onValueChange={value => update({ maxAutoRework: Number(value) })} />
            <SettingsSwitch label="自动打开工厂看板" value={settings.values.autoOpenPanel}
              disabled={settings.saving} onValueChange={value => update({ autoOpenPanel: value })} />
            <SettingsSwitch label="默认清理 Worktree 与分支" value={settings.values.cleanupWorktreeByDefault}
              hint="合并门禁可为当前流水线单独确认。" disabled={settings.saving}
              onValueChange={value => update({ cleanupWorktreeByDefault: value })} />
          </SettingsCard>
        </SettingsSection>
        <SettingsSection title="岗位 Profile 绑定">
          {!snapshot && <FactoryText theme={theme} kind="small" tone="muted">正在等待主机提供 Profile 列表。</FactoryText>}
          <SettingsCard>
            {FACTORY_ROLES.map(role => {
              const id = settings.values.roleProfileIds[role];
              const profiles = snapshot?.profiles ?? [];
              const options = [
                { value: "auto", label: "自动匹配" },
                ...profiles.map(profile => ({ value: `profile:${profile.id}`, label: `${profile.name} · ${profile.model}` })),
              ];
              if (id && !profiles.some(profile => profile.id === id)) {
                options.push({ value: `profile:${id}`, label: snapshot ? `不可用的 Profile（${id}）` : id });
              }
              return <SettingsSelect key={role} label={FACTORY_ROLE_LABELS[role]}
                options={options} value={id ? `profile:${id}` : "auto"}
                disabled={settings.saving || !snapshot}
                onValueChange={value => update({
                  roleProfileIds: { ...settings.values.roleProfileIds, [role]: value === "auto" ? null : value.slice("profile:".length) },
                })} />;
            })}
          </SettingsCard>
        </SettingsSection>
      </>}
    </ScrollView>
  );
}
