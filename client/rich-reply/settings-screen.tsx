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
  DEFAULT_RICH_REPLY_SETTINGS,
  richReplySettings,
  type RichReplySettingsValues,
} from "../../shared/rich-reply";
import { Button, Notice } from "../ui/primitives";
import { SettingsFeedback, SettingsPage } from "../ui/settings-page";

export function RichReplySettingsScreen({ theme, layout }: PluginSurfaceProps) {
  const settings = useSettings(richReplySettings);
  const toast = useToast();

  const [draft, setDraft] = useState<RichReplySettingsValues>(DEFAULT_RICH_REPLY_SETTINGS);
  const [syncedRev, setSyncedRev] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  if (settings.status === "ready" && syncedRev !== settings.revision) {
    setSyncedRev(settings.revision);
    setDraft(settings.values);
  }

  const commit = async (next: RichReplySettingsValues) => {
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
      toast.error(error instanceof Error ? error.message : "保存结构化回复设置失败");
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
      <SettingsSection title="结构化回复卡片">
        <SettingsCard>
          <SettingsSwitch
            label="新会话自动启用结构化回复卡片"
            hint="开启后，新建主会话会自动注入精简的 ```reply 协议说明，仅在排查、会审、对比或长总结时以可折叠卡片呈现；短回复保持普通文本，子代理不注入。"
            value={draft.autoInstructions}
            disabled={saving}
            onValueChange={(autoInstructions) => void commit({ autoInstructions })}
          />
          <SettingsRow
            label="已有会话手动启用"
            hint="在当前会话输入 /reply 即可注入结构化回复协议说明，使后续长回复以分块卡片呈现。"
          />
          <SettingsRow
            label="共存与容错说明"
            hint="支持与 ```choices 快捷选项卡片及软件工厂卡片在同一条回复中共存。无法解析的块会自动静默回退为普通代码块渲染。"
          />
        </SettingsCard>
      </SettingsSection>
    </SettingsPage>
  );
}
