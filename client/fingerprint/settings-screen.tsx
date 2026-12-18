import { type PluginSurfaceProps, useSettings } from "@getpaseo/plugin/client";
import { SettingsCard, SettingsRow, SettingsSection, SettingsSelect, SettingsSwitch, useToast } from "@getpaseo/plugin/client/ui";
import { useState } from "react";
import { TextInput, View } from "react-native";
import {
  fingerprintEfforts, fingerprintIntervals, fingerprintSettings, fingerprintSettingsSchema,
  type FingerprintSettingsValues, type FingerprintTarget,
} from "../../shared/fingerprint";
import { NextPromptBackendSchema } from "../../shared/next-prompt";
import { Button, Notice } from "../ui/primitives";
import { SettingsFeedback, SettingsPage } from "../ui/settings-page";

export function FingerprintSettingsScreen({ theme, layout }: PluginSurfaceProps) {
  const settings = useSettings(fingerprintSettings);
  return <SettingsPage theme={theme} layout={layout}>
    {settings.status !== "ready" && <SettingsFeedback theme={theme} source={settings} />}
    {settings.status === "ready" && <FingerprintSettingsForm key={settings.revision} theme={theme}
      values={settings.values} saving={settings.saving} save={(values) => settings.save(values, settings.revision)} />}
  </SettingsPage>;
}

const pillModeOptions = [
  { value: "drift", label: "仅确认偏离时显示" },
  { value: "always", label: "匹配监控目标时显示" },
  { value: "off", label: "关闭" },
] as const;

function FingerprintSettingsForm({ theme, values, save, saving }: {
  theme: PluginSurfaceProps["theme"];
  values: FingerprintSettingsValues;
  save: (values: FingerprintSettingsValues) => Promise<boolean>;
  saving: boolean;
}) {
  const [nextRowId, setNextRowId] = useState(values.targets.length);
  const [draft, setDraft] = useState(() => ({
    ...values,
    rows: values.targets.map((target, id) => ({ id, target })),
  }));
  const [error, setError] = useState<string | null>(null);
  const toast = useToast();

  const updateTarget = (id: number, patch: Partial<FingerprintTarget>) => {
    setDraft((current) => ({
      ...current,
      rows: current.rows.map((row) => row.id === id ? { ...row, target: { ...row.target, ...patch } } : row),
    }));
  };
  async function onSave() {
    const { rows, ...rest } = draft;
    const parsed = fingerprintSettingsSchema.safeParse({ ...rest, targets: rows.map((row) => row.target) });
    if (!parsed.success) {
      setError(parsed.error.issues[0]?.message ?? "请检查监控设置");
      return;
    }
    try {
      setError(null);
      if (await save(parsed.data)) toast.show("已保存指纹设置", { variant: "success" });
      else setError("设置保存失败，请检查是否已在其他窗口更新");
    } catch {
      setError("设置保存失败，请重试");
    }
  }

  const inputStyle = { color: theme.colors.foreground, backgroundColor: theme.colors.surface0, padding: 8, minWidth: 160 };
  return <>
    <SettingsSection title="定时探测">
      <SettingsCard>
        <SettingsSwitch label="启用定时探测" value={draft.enabled} disabled={saving}
          hint="仅对已启用且已录制基准的目标定时发出请求。"
          onValueChange={(enabled) => setDraft({ ...draft, enabled })} />
        <SettingsSelect label="探测周期" value={String(draft.intervalMinutes)}
          options={fingerprintIntervals.map((value) => ({ value, label: `${value} 分钟` }))} disabled={saving}
          onValueChange={(value) => setDraft({ ...draft, intervalMinutes: Number(value) as FingerprintSettingsValues["intervalMinutes"] })} />
        <SettingsSelect label="输入区胶囊" value={draft.pillMode} options={pillModeOptions} disabled={saving}
          onValueChange={(pillMode) => setDraft({ ...draft, pillMode })} />
        <SettingsSelect label="基准轮数" value={String(draft.baselineRounds)}
          options={Array.from({ length: 14 }, (_, index) => ({ value: String(index + 2), label: String(index + 2) }))}
          disabled={saving} onValueChange={(value) => setDraft({ ...draft, baselineRounds: Number(value) })} />
        <SettingsSelect label="偏离后复核轮数" value={String(draft.confirmRounds)}
          options={["1", "2", "3", "4", "5"].map((value) => ({ value, label: value }))}
          disabled={saving} onValueChange={(value) => setDraft({ ...draft, confirmRounds: Number(value) })} />
      </SettingsCard>
    </SettingsSection>
    <SettingsSection title="监控目标">
      {draft.rows.map(({ id, target }) => <SettingsCard key={id}>
        <SettingsSwitch label="启用目标" value={target.enabled} disabled={saving}
          onValueChange={(enabled) => updateTarget(id, { enabled })} />
        <SettingsSelect label="探测后端" value={target.backend} disabled={saving}
          hint={target.backend === "openai-compatible" ? "复用此宿主 Next Prompt 的兼容接口地址与 API Key。" : undefined}
          options={NextPromptBackendSchema.options.map((value) => ({ value, label: value }))}
          onValueChange={(backend) => updateTarget(id, { backend })} />
        <SettingsRow label="模型" hint="填写后端使用的模型名称。">
          <TextInput accessibilityLabel="模型" value={target.model} editable={!saving} maxLength={120}
            autoCapitalize="none" style={inputStyle} onChangeText={(model) => updateTarget(id, { model })} />
        </SettingsRow>
        <SettingsSelect label="推理档" value={target.effort} disabled={saving}
          options={fingerprintEfforts.map((value) => ({ value, label: value }))}
          onValueChange={(effort) => updateTarget(id, { effort })} />
        <SettingsRow label="会话 Provider" hint="留空时按后端匹配 antigravity、codex 或 openai。">
          <TextInput accessibilityLabel="会话 Provider" value={target.sessionProvider} editable={!saving} maxLength={64}
            autoCapitalize="none" style={inputStyle} onChangeText={(sessionProvider) => updateTarget(id, { sessionProvider })} />
        </SettingsRow>
        <View style={{ padding: 8, alignItems: "flex-start" }}>
          <Button theme={theme} label="移除目标" disabled={saving}
            onPress={() => setDraft((current) => ({ ...current, rows: current.rows.filter((row) => row.id !== id) }))} />
        </View>
      </SettingsCard>)}
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
        <Button theme={theme} label="添加目标" disabled={saving || draft.rows.length >= 32}
          onPress={() => {
            const id = nextRowId;
            setNextRowId((value) => value + 1);
            setDraft((current) => ({
              ...current,
              rows: [...current.rows, {
                id,
                target: { backend: "antigravity-cli", model: "", effort: "low", enabled: true, sessionProvider: "" },
              }],
            }));
          }} />
        <Button theme={theme} label="保存设置" busy={saving} disabled={saving} onPress={() => void onSave()} />
      </View>
      {error && <Notice theme={theme} tone="danger" message={error} />}
    </SettingsSection>
  </>;
}
