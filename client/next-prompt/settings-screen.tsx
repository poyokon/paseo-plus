import { SettingsPage, SettingsFeedback } from "../ui/settings-page";
import { Button, Notice, row } from "../ui/primitives";
import { fieldStyle, font } from "../ui/tokens";
import { type PluginSurfaceProps, useSettings } from "@getpaseo/plugin/client";
import {
  SettingsCard,
  SettingsInput,
  type SettingsInputHandle,
  SettingsRow,
  SettingsSection,
  SettingsSelect,
  SettingsSwitch,
  TextInput,
  useToast,
} from "@getpaseo/plugin/client/ui";
import { useEffect, useRef, useState } from "react";
import { Text, View } from "react-native";
import {
  DEFAULT_NEXT_PROMPT_SETTINGS,
  nextPromptSettings,
  nextPromptSettingsSchema,
  type NextPromptBackend,
  type NextPromptSettingsValues,
} from "../../shared/next-prompt";

type SuggestionCountOption = "1" | "2" | "3";
type NullableString = string | null;

const BACKEND_OPTIONS: readonly { label: string; value: NextPromptBackend }[] = [
  { value: "antigravity-cli", label: "Antigravity CLI（Gemini · 默认）" },
  { value: "codex-cli", label: "Codex CLI" },
  { value: "openai-compatible", label: "OpenAI 兼容接口" },
];

const BACKEND_DEFAULT_MODELS: Partial<Record<NextPromptBackend, string>> = {
  "antigravity-cli": "gemini-4-hydrogen-low",
  "codex-cli": "gpt-6-luna",
};

const KNOWN_DEFAULT_MODELS: readonly string[] = Object.values(BACKEND_DEFAULT_MODELS).filter(
  (model): model is string => Boolean(model),
);

const MAX_SUGGESTIONS_OPTIONS: readonly { label: string; value: SuggestionCountOption }[] = [
  { value: "1", label: "1 条" },
  { value: "2", label: "2 条" },
  { value: "3", label: "3 条" },
];

function areSettingsEqual(a: NextPromptSettingsValues, b: NextPromptSettingsValues): boolean {
  return (
    a.enabled === b.enabled &&
    a.autoPredictOnTurnEnd === b.autoPredictOnTurnEnd &&
    a.onlyPredictFocusedAgent === b.onlyPredictFocusedAgent &&
    a.autoFillEmptyComposer === b.autoFillEmptyComposer &&
    a.backend === b.backend &&
    a.model === b.model &&
    a.maxSuggestions === b.maxSuggestions &&
    a.apiBaseUrl === b.apiBaseUrl &&
    a.apiKey === b.apiKey &&
    a.customInstruction === b.customInstruction
  );
}

export function NextPromptSettingsScreen({ host, theme, layout }: PluginSurfaceProps) {
  return <NextPromptSettingsBody key={host.id} hostId={host.id} theme={theme} layout={layout} />;
}

function NextPromptSettingsBody({
  hostId,
  theme,
  layout,
}: {
  hostId: string;
  theme: PluginSurfaceProps["theme"];
  layout: PluginSurfaceProps["layout"];
}) {
  const settings = useSettings(nextPromptSettings);
  const toast = useToast();

  const [draft, setDraft] = useState<NextPromptSettingsValues>(DEFAULT_NEXT_PROMPT_SETTINGS);
  const [validationError, setValidationError] = useState<NullableString>(null);
  const [savedNotice, setSavedNotice] = useState(false);

  const lastSyncedRevisionRef = useRef<NullableString>(null);
  const modelInputRef = useRef<SettingsInputHandle>(null);
  const apiBaseUrlInputRef = useRef<SettingsInputHandle>(null);
  const apiKeyInputRef = useRef<SettingsInputHandle>(null);

  const readyRevision = settings.status === "ready" ? settings.revision : null;
  const readyValues = settings.status === "ready" ? settings.values : null;

  useEffect(() => {
    if (!readyRevision || !readyValues) {
      return;
    }
    const syncKey = `${hostId}:${readyRevision}`;
    if (lastSyncedRevisionRef.current === syncKey) {
      return;
    }
    lastSyncedRevisionRef.current = syncKey;
    setDraft(readyValues);
    setValidationError(null);
    modelInputRef.current?.replaceText(readyValues.model);
    apiBaseUrlInputRef.current?.replaceText(readyValues.apiBaseUrl);
    apiKeyInputRef.current?.replaceText(readyValues.apiKey);
  }, [hostId, readyRevision, readyValues]);

  const isDirty = readyValues ? !areSettingsEqual(draft, readyValues) : false;

  const updateDraft = <K extends keyof NextPromptSettingsValues>(
    key: K,
    value: NextPromptSettingsValues[K],
  ) => {
    setDraft((prev) => ({ ...prev, [key]: value }));
    setSavedNotice(false);
    setValidationError(null);
  };

  const handleBackendChange = (nextBackend: NextPromptBackend) => {
    const nextDefaultModel = BACKEND_DEFAULT_MODELS[nextBackend];
    const currentModel = draft.model.trim();
    const shouldSwitchModel =
      nextDefaultModel !== undefined &&
      (currentModel.length === 0 || KNOWN_DEFAULT_MODELS.includes(currentModel));

    setDraft((prev) => ({
      ...prev,
      backend: nextBackend,
      model: shouldSwitchModel ? nextDefaultModel : prev.model,
    }));
    if (shouldSwitchModel) {
      modelInputRef.current?.replaceText(nextDefaultModel);
    }
    setSavedNotice(false);
    setValidationError(null);
  };

  if (settings.status !== "ready") return <SettingsPage theme={theme} layout={layout}>
    <SettingsFeedback theme={theme} source={settings} />
  </SettingsPage>;

  const handleSave = async () => {
    setValidationError(null);
    setSavedNotice(false);

    const parsed = nextPromptSettingsSchema.safeParse(draft);
    if (!parsed.success) {
      const firstIssue = parsed.error.issues[0];
      setValidationError(firstIssue?.message ?? "请检查输入项格式后再保存。");
      return;
    }

    if (
      parsed.data.backend === "openai-compatible" &&
      parsed.data.apiBaseUrl.trim().length === 0
    ) {
      setValidationError("选择 OpenAI 兼容接口时，请填写接口地址。");
      return;
    }

    const ok = await settings.save(parsed.data, settings.revision);
    if (ok) {
      setSavedNotice(true);
      toast.show("Next Prompt 设置已保存", { variant: "success" });
    }
  };

  const handleReset = async () => {
    setValidationError(null);
    setSavedNotice(false);
    const ok = await settings.reset();
    if (ok) {
      toast.show("已恢复默认设置", { variant: "info" });
    }
  };

  const combinedError = validationError ?? settings.saveError;
  const maxSuggestionsValue = String(
    Math.min(3, Math.max(1, Math.round(draft.maxSuggestions))),
  ) as SuggestionCountOption;
  const modelPlaceholder =
    BACKEND_DEFAULT_MODELS[draft.backend] ??
    (DEFAULT_NEXT_PROMPT_SETTINGS.model || "gemini-4-hydrogen-low");

  return (
    <SettingsPage theme={theme} layout={layout}>
        <SettingsSection title="基础行为">
          <SettingsCard>
            <SettingsSwitch
              label="启用下一步提示词预测"
              hint="关闭后将停止自动与手动胶囊预测，并隐藏输入框上方的建议胶囊。"
              value={draft.enabled}
              disabled={settings.saving}
              onValueChange={(value) => updateDraft("enabled", value)}
            />
            <SettingsSwitch
              label="回合结束后自动预测"
              hint="每轮 Agent 回复完成后自动生成 1–3 条下一步提示词；也可随时用 /next 手动触发。"
              value={draft.autoPredictOnTurnEnd}
              disabled={settings.saving || !draft.enabled}
              onValueChange={(value) => updateDraft("autoPredictOnTurnEnd", value)}
            />
            <SettingsSwitch
              label="仅当前聚焦会话自动预测"
              hint="仅在当前查看该会话时自动预测（后台完成的会话将在切回查看时补预测），避免后台多工作区并行消耗；随时可用 /next 手动预测"
              value={draft.onlyPredictFocusedAgent}
              disabled={settings.saving || !draft.enabled || !draft.autoPredictOnTurnEnd}
              onValueChange={(value) => updateDraft("onlyPredictFocusedAgent", value)}
            />
            <SettingsSwitch
              label="输入框为空时自动预填"
              hint="预测完成且当前输入框为空时自动填入第 1 条建议，绝不覆盖已输入内容也不抢焦点。"
              value={draft.autoFillEmptyComposer}
              disabled={settings.saving || !draft.enabled}
              onValueChange={(value) => updateDraft("autoFillEmptyComposer", value)}
            />
            <SettingsSelect<SuggestionCountOption>
              label="最多生成条数"
              hint="第 1 条显示在主胶囊，其余建议收纳在「更多」浮层中。"
              value={maxSuggestionsValue}
              options={MAX_SUGGESTIONS_OPTIONS}
              disabled={settings.saving}
              onValueChange={(value) => updateDraft("maxSuggestions", Number(value))}
            />
          </SettingsCard>
        </SettingsSection>

        <SettingsSection title="模型与推理后端">
          <SettingsCard>
            <SettingsSelect<NextPromptBackend>
              label="推理后端"
              hint="默认使用本机 Antigravity CLI（Gemini），也可切换 Codex CLI 或 OpenAI 兼容 HTTP 接口。"
              value={draft.backend}
              options={BACKEND_OPTIONS}
              disabled={settings.saving}
              onValueChange={handleBackendChange}
            />
            <SettingsInput
              ref={modelInputRef}
              label="模型名称"
              hint="默认 gemini-4-hydrogen-low，可按需填写如 gemini-4-hydrogen-low、gemini-4-neon-low、gpt-6-luna 等模型名。"
              initialValue={draft.model}
              placeholder={modelPlaceholder}
              disabled={settings.saving}
              onChangeText={(text) => updateDraft("model", text)}
            />
          </SettingsCard>
        </SettingsSection>

        <SettingsSection title="OpenAI 兼容接口">
          <SettingsCard>
            <SettingsInput
              ref={apiBaseUrlInputRef}
              label="接口地址（API Base URL）"
              error={draft.backend === "openai-compatible" && !draft.apiBaseUrl.trim() ? "请填写接口地址" : null}
              hint={
                draft.backend === "openai-compatible"
                  ? "当前生效：请求将发送到此地址的 /chat/completions。"
                  : "切换为 OpenAI 兼容接口后生效。"
              }
              initialValue={draft.apiBaseUrl}
              placeholder={DEFAULT_NEXT_PROMPT_SETTINGS.apiBaseUrl}
              disabled={settings.saving}
              onChangeText={(text) => updateDraft("apiBaseUrl", text)}
            />
            <SettingsInput
              ref={apiKeyInputRef}
              label="API Key"
              hint="保存在当前 Host 设置中，输入时自动遮罩。"
              initialValue={draft.apiKey}
              placeholder="sk-..."
              secureTextEntry
              disabled={settings.saving}
              onChangeText={(text) => updateDraft("apiKey", text)}
            />
          </SettingsCard>
        </SettingsSection>

        <SettingsSection title="提示词偏好">
          <SettingsCard>
            <SettingsRow
              label="自定义提示词偏好"
              hint="可选补充说明，例如偏好中文简洁指令、优先建议测试或代码审查等（最多 500 字）。"
            >
              <TextInput
                multiline
                editable={!settings.saving}
                value={draft.customInstruction}
                onChangeText={(text) => updateDraft("customInstruction", text)}
                placeholder="例如：优先用中文生成简短、可直接执行的后续指令"
                placeholderTextColor={theme.colors.foregroundMuted}
                maxLength={500}
                style={{ ...fieldStyle(theme), minHeight: 108, textAlignVertical: "top" }}
              />
            </SettingsRow>
          </SettingsCard>
        </SettingsSection>

        {combinedError && <Notice theme={theme} tone="danger" message={combinedError} />}
        <View style={{ ...row, justifyContent: "space-between" }}>
          <Text accessibilityLiveRegion="polite" style={{ color: theme.colors.foregroundMuted, fontSize: font.small }}>
            {settings.saving ? "正在保存…" : isDirty ? "有未保存的更改" : savedNotice ? "已保存" : "已同步"}
          </Text>
          <View style={row}>
            <Button theme={theme} label="恢复默认" disabled={settings.saving} onPress={() => void handleReset()} />
            <Button theme={theme} label={settings.saving ? "保存中…" : "保存设置"} variant="primary"
              disabled={settings.saving} onPress={() => void handleSave()} />
          </View>
        </View>
    </SettingsPage>
  );
}
