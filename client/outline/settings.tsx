import { type PluginSurfaceProps, useSettings } from "@getpaseo/plugin/client";
import { SettingsCard, SettingsRow, SettingsSection, SettingsSelect, SettingsSwitch, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import { useState } from "react";
import { View } from "react-native";
import { outlinePreferences, outlineSettings } from "../../shared/outline";
import { Button, row } from "../ui/primitives";
import { SettingsFeedback, SettingsPage } from "../ui/settings-page";
import { fieldStyle } from "../ui/tokens";

export function OutlineSettings({ theme, layout }: PluginSurfaceProps) {
  const settings = useSettings(outlineSettings);
  const toast = useToast();
  const [draft, edit] = useState<string>();
  if (settings.status !== "ready") return <SettingsPage theme={theme} layout={layout}>
    <SettingsFeedback theme={theme} source={settings} />
  </SettingsPage>;
  const { values, saving } = settings;
  const threshold = draft ?? String(values.threshold);
  const valid = outlinePreferences.shape.threshold.safeParse(Number(threshold)).success;
  async function commit(change: Partial<typeof values>) {
    if (settings.status !== "ready" || saving) return;
    try {
      if (await settings.save({ ...values, ...change }, settings.revision)) {
        if (change.threshold) edit(undefined);
      } else toast.error("设置已变化，请重试");
    } catch {
      toast.error("保存大纲设置失败");
    }
  }
  return <SettingsPage theme={theme} layout={layout}>
    <SettingsSection title="会话大纲">
      <SettingsCard>
        <SettingsSwitch label="启用会话大纲" value={values.enabled} disabled={saving}
          onValueChange={enabled => void commit({ enabled })} />
        <SettingsRow label="自动刷新触发轮数" hint="打开面板或展开聊天末尾的目录时，新增完整对话达到此轮数才使用 Next Prompt 模型。"
          error={valid ? null : "请输入 1 至 100 的整数"}>
          <View style={row}>
            <TextInput accessibilityLabel="自动刷新触发轮数" keyboardType="number-pad" value={threshold}
              maxLength={3} style={{ ...fieldStyle(theme), minWidth: 64 }} editable={!saving}
              onChangeText={edit} onSubmitEditing={() => valid && void commit({ threshold: Number(threshold) })} />
            {draft !== undefined && <Button theme={theme} size="sm" label="保存" disabled={!valid || saving}
              onPress={() => void commit({ threshold: Number(threshold) })} />}
          </View>
        </SettingsRow>
        <SettingsSelect label="提问目录默认排序" disabled={saving} value={values.newestFirst ? "desc" : "asc"}
          options={[{ label: "最新在前", value: "desc" }, { label: "最早在前", value: "asc" }]}
          onValueChange={value => void commit({ newestFirst: value === "desc" })} />
      </SettingsCard>
    </SettingsSection>
  </SettingsPage>;
}
