import { type PluginSurfaceProps, useSettings } from "@getpaseo/plugin/client";
import {
  Icon,
  Loading,
  ScrollView,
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
import { useEffect, useMemo, useRef, useState } from "react";
import { ActivityIndicator, Pressable, Text, View } from "react-native";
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

export function NextPromptSettingsScreen({ theme, layout }: PluginSurfaceProps) {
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
    if (lastSyncedRevisionRef.current === readyRevision) {
      return;
    }
    lastSyncedRevisionRef.current = readyRevision;
    setDraft(readyValues);
    setValidationError(null);
    modelInputRef.current?.replaceText(readyValues.model);
    apiBaseUrlInputRef.current?.replaceText(readyValues.apiBaseUrl);
    apiKeyInputRef.current?.replaceText(readyValues.apiKey);
  }, [readyRevision, readyValues]);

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

  const styles = useMemo(
    () => ({
      root: {
        flex: 1,
        backgroundColor: theme.colors.surface0,
      },
      scrollContent: {
        padding: layout.compact ? 14 : 24,
        gap: 16,
        maxWidth: 720,
        width: "100%" as const,
        alignSelf: "center" as const,
      },
      centerState: {
        flex: 1,
        alignItems: "center" as const,
        justifyContent: "center" as const,
        padding: 24,
        gap: 12,
        backgroundColor: theme.colors.surface0,
      },
      mutedText: {
        color: theme.colors.foregroundMuted,
        fontSize: 13,
        lineHeight: 19,
      },
      bannerBase: {
        borderRadius: 10,
        borderWidth: 1,
        paddingHorizontal: 12,
        paddingVertical: 10,
        gap: 6,
      },
      errorBanner: {
        backgroundColor: theme.colors.surface1,
        borderColor: theme.colors.statusDanger,
      },
      errorTitle: {
        color: theme.colors.statusDanger,
        fontSize: 13,
        fontWeight: "600" as const,
      },
      errorText: {
        color: theme.colors.statusDanger,
        fontSize: 12,
        lineHeight: 18,
      },
      warningBanner: {
        backgroundColor: theme.colors.surface1,
        borderColor: theme.colors.statusWarning,
      },
      warningTitle: {
        color: theme.colors.statusWarning,
        fontSize: 13,
        fontWeight: "600" as const,
      },
      successBanner: {
        backgroundColor: theme.colors.surface1,
        borderColor: theme.colors.statusSuccess,
      },
      successText: {
        color: theme.colors.statusSuccess,
        fontSize: 13,
        fontWeight: "500" as const,
      },
      multilineInput: {
        minHeight: 88,
        borderRadius: 8,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface0,
        color: theme.colors.foreground,
        paddingHorizontal: 10,
        paddingVertical: 8,
        fontSize: 13,
        lineHeight: 19,
        textAlignVertical: "top" as const,
        marginTop: 6,
      },
      actionBar: {
        flexDirection: layout.compact ? ("column" as const) : ("row" as const),
        alignItems: layout.compact ? ("stretch" as const) : ("center" as const),
        justifyContent: "space-between" as const,
        gap: 10,
        paddingTop: 4,
        paddingBottom: 16,
      },
      statusRow: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 6,
      },
      buttonGroup: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        justifyContent: layout.compact ? ("space-between" as const) : ("flex-end" as const),
        gap: 10,
      },
      primaryButton: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        justifyContent: "center" as const,
        gap: 6,
        backgroundColor: theme.colors.accent,
        borderRadius: 8,
        paddingHorizontal: 16,
        paddingVertical: 10,
        flex: layout.compact ? 1 : undefined,
      },
      primaryButtonText: {
        color: theme.colors.accentForeground,
        fontSize: 13,
        fontWeight: "600" as const,
      },
      secondaryButton: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        justifyContent: "center" as const,
        gap: 6,
        backgroundColor: theme.colors.surface1,
        borderColor: theme.colors.border,
        borderWidth: 1,
        borderRadius: 8,
        paddingHorizontal: 14,
        paddingVertical: 10,
        flex: layout.compact ? 1 : undefined,
      },
      secondaryButtonText: {
        color: theme.colors.foreground,
        fontSize: 13,
        fontWeight: "500" as const,
      },
      helperHint: {
        color: theme.colors.foregroundMuted,
        fontSize: 12,
        lineHeight: 17,
      },
    }),
    [theme, layout.compact],
  );

  if (settings.status === "loading") {
    return (
      <View style={styles.centerState}>
        <Loading />
        <Text style={styles.mutedText}>正在加载 Next Prompt 设置...</Text>
      </View>
    );
  }

  if (settings.status === "error") {
    return (
      <View style={styles.root}>
        <ScrollView contentContainerStyle={styles.scrollContent}>
          <View style={[styles.bannerBase, styles.errorBanner]}>
            <Text style={styles.errorTitle}>无法加载设置</Text>
            <Text style={styles.errorText}>{settings.error}</Text>
          </View>
          <View style={styles.buttonGroup}>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="重新加载设置"
              onPress={() => {
                void settings.reload();
              }}
              style={({ pressed }) => [
                styles.primaryButton,
                { opacity: pressed ? 0.85 : 1 },
              ]}
            >
              <Icon name="RefreshCw" size={14} color={theme.colors.accentForeground} />
              <Text style={styles.primaryButtonText}>重新加载</Text>
            </Pressable>
          </View>
        </ScrollView>
      </View>
    );
  }

  if (settings.status === "invalid") {
    return (
      <View style={styles.root}>
        <ScrollView contentContainerStyle={styles.scrollContent}>
          <View style={[styles.bannerBase, styles.warningBanner]}>
            <Text style={styles.warningTitle}>已保存的设置格式无效</Text>
            <Text style={styles.mutedText}>{settings.error}</Text>
          </View>
          <View style={styles.buttonGroup}>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="恢复默认设置"
              disabled={settings.saving}
              onPress={() => {
                void settings.reset().then((ok) => {
                  if (ok) {
                    toast.show("已恢复默认设置", { variant: "success" });
                  }
                });
              }}
              style={({ pressed }) => [
                styles.primaryButton,
                { opacity: settings.saving ? 0.55 : pressed ? 0.85 : 1 },
              ]}
            >
              <Text style={styles.primaryButtonText}>恢复默认设置</Text>
            </Pressable>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="重新加载设置"
              disabled={settings.saving}
              onPress={() => {
                void settings.reload();
              }}
              style={({ pressed }) => [
                styles.secondaryButton,
                { opacity: settings.saving ? 0.55 : pressed ? 0.85 : 1 },
              ]}
            >
              <Text style={styles.secondaryButtonText}>重新加载</Text>
            </Pressable>
          </View>
        </ScrollView>
      </View>
    );
  }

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
    <View style={styles.root}>
      <ScrollView contentContainerStyle={styles.scrollContent}>
        {combinedError ? (
          <View style={[styles.bannerBase, styles.errorBanner]}>
            <Text style={styles.errorTitle}>保存失败</Text>
            <Text style={styles.errorText}>{combinedError}</Text>
          </View>
        ) : null}

        {savedNotice && !isDirty ? (
          <View style={[styles.bannerBase, styles.successBanner]}>
            <Text style={styles.successText}>设置已保存并立即生效。</Text>
          </View>
        ) : null}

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
              hint={
                draft.backend === "openai-compatible"
                  ? "当前生效：请求将发送到此地址的 /chat/completions。"
                  : "当前使用本机 CLI；切换为 OpenAI 兼容接口后生效。"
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
                style={styles.multilineInput}
              />
            </SettingsRow>
          </SettingsCard>
        </SettingsSection>

        <View style={styles.actionBar}>
          <View style={styles.statusRow}>
            {settings.saving ? (
              <>
                <ActivityIndicator size="small" color={theme.colors.accent} />
                <Text style={styles.helperHint}>正在保存设置...</Text>
              </>
            ) : isDirty ? (
              <Text style={styles.helperHint}>有未保存的更改</Text>
            ) : savedNotice ? (
              <Text style={styles.successText}>已保存</Text>
            ) : (
              <Text style={styles.helperHint}>所有更改已同步</Text>
            )}
          </View>

          <View style={styles.buttonGroup}>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="恢复默认设置"
              disabled={settings.saving}
              onPress={() => {
                void handleReset();
              }}
              style={({ pressed }) => [
                styles.secondaryButton,
                { opacity: settings.saving ? 0.55 : pressed ? 0.85 : 1 },
              ]}
            >
              <Text style={styles.secondaryButtonText}>恢复默认</Text>
            </Pressable>

            <Pressable
              accessibilityRole="button"
              accessibilityLabel="保存设置"
              disabled={settings.saving}
              onPress={() => {
                void handleSave();
              }}
              style={({ pressed }) => [
                styles.primaryButton,
                { opacity: settings.saving ? 0.55 : pressed ? 0.85 : 1 },
              ]}
            >
              <Icon name="Sparkles" size={14} color={theme.colors.accentForeground} />
              <Text style={styles.primaryButtonText}>
                {settings.saving ? "保存中..." : "保存设置"}
              </Text>
            </Pressable>
          </View>
        </View>
      </ScrollView>
    </View>
  );
}
