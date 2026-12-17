import { type PluginSurfaceProps, useSettings } from "@getpaseo/plugin/client";
import {
  SettingsCard,
  SettingsRow,
  SettingsSection,
  SettingsSwitch,
  useToast,
} from "@getpaseo/plugin/client/ui";
import { useState } from "react";
import {
  DEFAULT_QUICK_CHOICES_SETTINGS,
  quickChoicesSettings,
  type QuickChoicesSettingsValues,
} from "../../shared/quick-choices";
import { Button, Notice } from "../ui/primitives";
import { SettingsFeedback, SettingsPage } from "../ui/settings-page";

export function QuickChoicesSettingsScreen({ theme, layout }: PluginSurfaceProps) {
  const settings = useSettings(quickChoicesSettings);
  const toast = useToast();

  const [draft, setDraft] = useState<QuickChoicesSettingsValues>(DEFAULT_QUICK_CHOICES_SETTINGS);
  const [syncedRev, setSyncedRev] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  if (settings.status === "ready" && syncedRev !== settings.revision) {
    setSyncedRev(settings.revision);
    setDraft(settings.values);
  }

  const commit = async (next: QuickChoicesSettingsValues) => {
    if (settings.status !== "ready" || saving) return;
    setDraft(next);
    setSaving(true);
    try {
      const ok = await settings.save(next, settings.revision);
      if (!ok) {
        setSyncedRev(null);
        toast.error("设置已被其他窗口更新，请重试");
      }
    } catch (error) {
      setSyncedRev(null);
      toast.error(error instanceof Error ? error.message : "保存快捷选项设置失败");
    } finally {
      setSaving(false);
    }
  };

  if (settings.status !== "ready") {
    return (
      <SettingsPage theme={theme} layout={layout}>
        <SettingsFeedback theme={theme} source={settings} />
      </SettingsPage>
    );
  }

  return (
    <SettingsPage theme={theme} layout={layout}>
      {settings.saveError ? (
        <Notice theme={theme} tone="danger" message={settings.saveError}>
          <Button theme={theme} label="重新加载" onPress={() => void settings.reload()} />
        </Notice>
      ) : null}
      <SettingsSection title="快捷选项">
        <SettingsCard>
          <SettingsSwitch
            label="新会话自动启用快捷选项"
            hint="开启后，新建主会话会自动注入精简的 ```choices 协议说明，仅在需要你做方案选择或回答结构化问题时展示可点击选项卡片；子代理不注入。"
            value={draft.autoInstructions}
            disabled={saving}
            onValueChange={(autoInstructions) => void commit({ autoInstructions })}
          />
          <SettingsRow
            label="已有会话手动启用"
            hint="在当前会话输入 /choices 即可注入快捷选项协议说明，使后续选项提示以可点击卡片呈现。"
          />
          <SettingsRow
            label="交互与容错说明"
            hint="单题单选点击选项立即发送；多选或多题表单勾选后点击提交按钮一次性发送；支持「其他」自定义输入。无法解析的块会自动静默回退为普通代码块渲染。"
          />
        </SettingsCard>
      </SettingsSection>
    </SettingsPage>
  );
}
