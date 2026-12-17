import { type PluginSurfaceProps, useSettings } from "@getpaseo/plugin/client";
import {
  SettingsCard,
  SettingsRow,
  SettingsSection,
  SettingsSelect,
  SettingsSwitch,
  TextInput,
  useToast,
} from "@getpaseo/plugin/client/ui";
import { useState } from "react";
import { Text, View } from "react-native";
import {
  AUTO_TITLE_SETTINGS_ID,
  DEFAULT_AUTO_TITLE_CATEGORIES,
  DEFAULT_AUTO_TITLE_MAX_LENGTH,
  DEFAULT_AUTO_TITLE_SETTINGS,
  DEFAULT_AUTO_TITLE_TEMPLATE,
  autoTitleSettings,
  autoTitleSettingsSchema,
  formatAutoAgentTitle,
  parseAutoTitleCategories,
  type AutoTitleSettingsValues,
} from "../../shared/auto-title";
import { Button, Notice, row } from "../ui/primitives";
import { SettingsFeedback, SettingsPage } from "../ui/settings-page";
import { createUiTokens, fieldStyle, font, space } from "../ui/tokens";

const TEMPLATE_PRESETS = [
  { value: "{type}｜{topic}", label: "类型｜简短主题（默认）" },
  { value: "{date}｜{type}·{topic}", label: "MM-DD｜类型·简短主题" },
  { value: "[{type}] {topic}", label: "[类型] 简短主题" },
  { value: "__custom__", label: "自定义模板" },
] as const;

const MAX_LENGTH_OPTIONS = [
  { value: "16", label: "16 字" },
  { value: "20", label: "20 字" },
  { value: "24", label: "24 字（默认）" },
  { value: "32", label: "32 字" },
];

function isPresetTemplate(template: string): boolean {
  return TEMPLATE_PRESETS.some((item) => item.value !== "__custom__" && item.value === template);
}

function areEqual(left: AutoTitleSettingsValues, right: AutoTitleSettingsValues): boolean {
  return (
    left.enabled === right.enabled &&
    left.categories === right.categories &&
    left.formatTemplate === right.formatTemplate &&
    left.maxLength === right.maxLength &&
    left.customInstruction === right.customInstruction
  );
}

export function AutoTitleSettingsScreen({ theme, layout }: PluginSurfaceProps) {
  const t = createUiTokens(theme);
  const settings = useSettings(autoTitleSettings);
  const toast = useToast();

  const [draft, setDraft] = useState<AutoTitleSettingsValues>(DEFAULT_AUTO_TITLE_SETTINGS);
  const [syncedRev, setSyncedRev] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  if (settings.status === "ready" && syncedRev !== settings.revision) {
    setSyncedRev(settings.revision);
    setDraft(settings.values);
  }

  const commit = async (nextRaw: AutoTitleSettingsValues) => {
    if (settings.status !== "ready" || saving) return;
    const parsed = autoTitleSettingsSchema.safeParse(nextRaw);
    if (!parsed.success) {
      toast.error(parsed.error.issues[0]?.message ?? "会话命名设置格式无效");
      return;
    }
    const next = parsed.data;
    setDraft(next);
    setSaving(true);
    try {
      const ok = await settings.save(next, settings.revision);
      if (!ok) {
        setSyncedRev(null);
        toast.error("设置已被其他窗口更新，请重试");
      } else {
        toast.show("已保存会话命名设置", { variant: "success" });
      }
    } catch (error) {
      setSyncedRev(null);
      toast.error(error instanceof Error ? error.message : "保存会话命名设置失败");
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

  const dirty = !areEqual(draft, settings.values);
  const isDefault = areEqual(draft, DEFAULT_AUTO_TITLE_SETTINGS);
  const presetValue = isPresetTemplate(draft.formatTemplate) ? draft.formatTemplate : "__custom__";
  const previewTitle =
    formatAutoAgentTitle(
      { type: parseAutoTitleCategories(draft.categories)[0] ?? "开发", topic: "工作区自动标签" },
      draft,
    ) ?? "开发｜工作区自动标签";

  return (
    <SettingsPage theme={theme} layout={layout}>
      {settings.saveError ? (
        <Notice theme={theme} tone="danger" message={settings.saveError}>
          <Button theme={theme} label="重新加载" onPress={() => void settings.reload()} />
        </Notice>
      ) : null}

      <SettingsSection title="会话自动命名" testID={`${AUTO_TITLE_SETTINGS_ID}-general`}>
        <SettingsCard>
          <SettingsSwitch
            label="首轮结束后自动格式化普通会话标题"
            hint="自动把首轮原话总结为简短规范标题；自动跳过软件工厂、派工子代理、后台任务及已手工命名的会话。"
            value={draft.enabled}
            disabled={saving}
            onValueChange={(enabled) => void commit({ ...draft, enabled })}
          />
          <SettingsRow
            label="当前效果预览"
            hint={`示例输出：${previewTitle}`}
          />
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title="命名格式与词表">
        <SettingsCard>
          <SettingsSelect
            label="常用格式预设"
            hint="支持占位符：{type}（类型）、{topic}（简短主题）、{date}（MM-DD 日期）。"
            value={presetValue}
            options={TEMPLATE_PRESETS}
            disabled={saving}
            onValueChange={(value) => {
              if (value !== "__custom__") {
                setDraft((current) => ({ ...current, formatTemplate: value }));
              }
            }}
          />
          <SettingsRow
            label="标题格式模板"
            hint={`留空将使用默认模板「${DEFAULT_AUTO_TITLE_TEMPLATE}」。`}
          >
            <TextInput
              accessibilityLabel="标题格式模板"
              value={draft.formatTemplate}
              onChangeText={(formatTemplate) => setDraft((current) => ({ ...current, formatTemplate }))}
              placeholder={DEFAULT_AUTO_TITLE_TEMPLATE}
              placeholderTextColor={t.muted}
              editable={!saving}
              maxLength={60}
              style={{ ...fieldStyle(theme), width: "100%", opacity: saving ? 0.6 : 1 }}
            />
          </SettingsRow>
          <SettingsRow
            label="类型词表"
            hint={`用逗号分隔，模型会优先从中选择 {type}。默认：${DEFAULT_AUTO_TITLE_CATEGORIES}`}
          >
            <TextInput
              accessibilityLabel="类型词表"
              value={draft.categories}
              onChangeText={(categories) => setDraft((current) => ({ ...current, categories }))}
              placeholder={DEFAULT_AUTO_TITLE_CATEGORIES}
              placeholderTextColor={t.muted}
              editable={!saving}
              maxLength={120}
              style={{ ...fieldStyle(theme), width: "100%", opacity: saving ? 0.6 : 1 }}
            />
          </SettingsRow>
          <SettingsSelect
            label="标题最大长度"
            value={String(draft.maxLength || DEFAULT_AUTO_TITLE_MAX_LENGTH)}
            options={MAX_LENGTH_OPTIONS}
            disabled={saving}
            onValueChange={(value) =>
              setDraft((current) => ({ ...current, maxLength: Number(value) || DEFAULT_AUTO_TITLE_MAX_LENGTH }))
            }
          />
          <SettingsRow
            label="补充命名规则（可选）"
            hint="例如「保留英文缩写、不要出现动词前缀」（最多 300 字）。"
          >
            <TextInput
              accessibilityLabel="补充命名规则"
              multiline
              value={draft.customInstruction}
              onChangeText={(customInstruction) => setDraft((current) => ({ ...current, customInstruction }))}
              placeholder="可选：补充个人偏好规则"
              placeholderTextColor={t.muted}
              editable={!saving}
              maxLength={300}
              style={{ ...fieldStyle(theme), width: "100%", minHeight: 72, opacity: saving ? 0.6 : 1 }}
            />
          </SettingsRow>
          <View style={{ paddingHorizontal: layout.compact ? 14 : 16, paddingVertical: 12, gap: space.sm }}>
            <View style={row}>
              <Button
                theme={theme}
                size="sm"
                variant="primary"
                label={saving ? "保存中…" : "保存修改"}
                disabled={saving || !dirty}
                onPress={() => void commit(draft)}
              />
              {!isDefault ? (
                <Button
                  theme={theme}
                  size="sm"
                  variant="ghost"
                  label="恢复默认"
                  disabled={saving}
                  onPress={() => void commit(DEFAULT_AUTO_TITLE_SETTINGS)}
                />
              ) : null}
            </View>
            {dirty ? (
              <Text style={{ color: t.muted, fontSize: font.small }}>有未保存的格式改动。</Text>
            ) : null}
          </View>
        </SettingsCard>
      </SettingsSection>

      <SettingsSection title="推理模型与手动触发">
        <SettingsCard>
          <SettingsRow
            label="轻量推理模型"
            hint="自动复用「Next Prompt」设置页中配置的轻量推理后端与模型（默认本机 Antigravity CLI / gemini-4-hydrogen-low），无需重复配置凭据。"
          />
          <SettingsRow
            label="手动改名 / 重新生成"
            hint="在任意会话输入 /title 可按当前规则重新生成规范标题；输入 /title 开发｜自定义标题 可直接重命名。"
          />
        </SettingsCard>
      </SettingsSection>
    </SettingsPage>
  );
}
