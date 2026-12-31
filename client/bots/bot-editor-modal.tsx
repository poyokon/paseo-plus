import { useVisibleProjects } from "../insights/projects";
import type { PluginTheme } from "@getpaseo/plugin";
import { useRpc, usePaseo, useProject, useWorkspace, useWorkspaces, type ProjectRef, type WorkspaceRef } from "@getpaseo/plugin/client";
import { Modal, ScrollView, SettingsCard, SettingsSelect, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { Image, KeyboardAvoidingView, Modal as NativeModal, Platform, Pressable, Text, View, useWindowDimensions } from "react-native";
import {
  botProviderModel, generateAvatarRpc, previewAvatarRpc, applyAvatarRpc, BOT_AVATAR_ICONS, BOT_DEFAULT_ACTIONS, allowsBotProject, botDraftSchema,
  type BotDraft, type BotRecord,
} from "../../shared/bots";
import { Button, ConfirmBar, Notice, SegmentedControl, row } from "../ui/primitives";
import { fieldStyle, font, radius, space } from "../ui/tokens";
import { BotAvatar } from "./identity";
import { BOT_ACTION_LABELS, BOT_AUTONOMY_LABELS, formatBotRpcError, isBotWorkspaceProjectPath, normalizeProviderId, transitionBotRuntime } from "./model";

type Theme = { theme: PluginTheme };
function FormSwitch({ theme: { colors }, label, value, disabled, onValueChange }: Theme & {
  label: string; value: boolean; disabled: boolean; onValueChange(value: boolean): void;
}) {
  return <Pressable accessibilityRole="switch" aria-checked={value} accessibilityLabel={label} accessibilityState={{ checked: value, disabled }}
    disabled={disabled} onPress={() => onValueChange(!value)}
    style={{ ...row, minHeight: 44, flexWrap: "nowrap", opacity: disabled ? 0.5 : 1 }}>
    <View style={{ width: 38, height: 22, padding: 3, borderRadius: 11, alignItems: value ? "flex-end" : "flex-start",
      backgroundColor: value ? colors.accent : colors.foregroundMuted }}>
      <View style={{ width: 16, height: 16, borderRadius: 8, backgroundColor: colors.accentForeground }} />
    </View>
    <Text style={{ color: colors.foreground, flexShrink: 1 }}>{label}</Text>
  </Pressable>;
}

type PaseoClient = ReturnType<typeof usePaseo>;

type CatalogModel = {
  id: string;
  label: string;
  aliases?: readonly string[];
  isDefault?: boolean;
  defaultThinkingOptionId?: string;
  thinkingOptions?: readonly { id: string; label: string }[];
};

type FieldErrors = Partial<Record<
  "name" | "roleTitle" | "avatarValue" | "avatarAccent" | "provider" | "model" | "greeting" | "systemPrompt" | "tone" | "ratio" | "memoryBudget",
  string
>>;

const CUSTOM_OPTION = "__custom__";
const EMPTY_MODEL_OPTION = "__empty__";
const DEFAULT_AVATAR_ACCENT = "#6366F1";
const FIELD_ERROR_SUMMARY = "请修正上方标红的必填项。";

const DEFAULT_AUTONOMY: BotRecord["autonomy"] = {
  mode: "confirm_each_action",
  allowedActions: [...BOT_DEFAULT_ACTIONS],
  autoHandoffOnContextRatio: 0.85,
  autoHandoffMode: "prompt",
};

const DEFAULT_MEMORY: BotRecord["memory"] = {
  enabled: true,
  maxInjectedChars: 4000,
  agentMemorySpace: null,
};

const PREVIEW_BOT_BASE: BotRecord = {
  id: "preview",
  name: "",
  roleTitle: "",
  avatar: { kind: "icon", value: "Bot", accent: "#6366F1" },
  persona: { systemPrompt: "", tone: "" },
  runtime: { provider: "preview", model: "preview" },
  scope: { mode: "all_projects", projectIds: [] },
  autonomy: DEFAULT_AUTONOMY,
  pinned: false,
  memory: DEFAULT_MEMORY,
  schedules: [],
  activeAgentId: null,
  activeWorkspaceId: null,
  threads: [],
  lastReadAt: null,
  createdAt: "1970-01-01T00:00:00.000Z",
  updatedAt: "1970-01-01T00:00:00.000Z",
};

const AVATAR_SWATCHES: readonly (readonly [string, string])[] = [
  ["#6366F1", "靛蓝"],
  ["#10B981", "翠绿"],
  ["#3B82F6", "天蓝"],
  ["#F59E0B", "琥珀"],
  ["#EF4444", "珊瑚红"],
  ["#EC4899", "玫粉"],
  ["#8B5CF6", "紫罗兰"],
  ["#14B8A6", "青绿"],
];

const AUTONOMY_ORDER: readonly BotRecord["autonomy"]["mode"][] = [
  "internal_autonomous",
  "report_only",
  "confirm_each_action",
  "custom",
];

const AUTONOMY_HINTS: Record<BotRecord["autonomy"]["mode"], string> = {
  internal_autonomous: "可自主发起常见内部协作动作，无需每次手动确认。",
  report_only: "仅在对话中汇报发现和建议，不主动触发工厂或审查操作。",
  confirm_each_action: "每次执行工厂或审查等操作前，都会先征求你的确认。",
  custom: "按下方开关逐项控制允许 Bot 自动执行的操作。",
};

const ICON_LABELS: readonly string[] = ["机器人", "闪光", "星星", "爱心", "书签"];
const HEX_COLOR = /^#[0-9a-fA-F]{6}$/;

function availableProvidersQueryKey(hostId?: string) {
  return ["paseo-plus", "bot-available-providers", hostId ?? ""] as const;
}

function providerModelsQueryKey(hostId: string | undefined, provider: string) {
  return ["paseo-plus", "bot-provider-models", hostId ?? "", provider] as const;
}

async function fetchProviderModels(paseo: PaseoClient, provider: string): Promise<readonly CatalogModel[]> {
  const { models, error } = await paseo.providers.listModels(provider);
  if (error) throw new Error(error);
  return (models ?? [])
    .filter((model) => model.isSelectable !== false && model.id.trim().length > 0)
    .map((model) => ({
      id: model.id,
      label: model.label?.trim() || model.id,
      aliases: model.aliases?.map((alias) => alias.trim()).filter(Boolean),
      isDefault: model.isDefault,
      defaultThinkingOptionId: model.defaultThinkingOptionId,
      thinkingOptions: model.thinkingOptions?.map((option) => ({ id: option.id, label: option.label?.trim() || option.id })),
    }));
}

export function matchesCatalogModel(model: CatalogModel, target: string): boolean {
  const normalized = target.trim();
  if (!normalized) return false;
  return model.id === normalized || Boolean(model.aliases?.includes(normalized));
}

function useAvailableProviders(hostId?: string) {
  const paseo = usePaseo();
  return useQuery({
    queryKey: availableProvidersQueryKey(hostId),
    queryFn: async (): Promise<readonly string[]> => {
      const available = await paseo.providers.listAvailable();
      if (available.error) throw new Error(available.error);
      return available.providers
        .filter((entry) => entry.available && entry.provider.trim().length > 0)
        .map((entry) => entry.provider.trim());
    },
    staleTime: 60_000,
    retry: false,
  });
}

export function useProviderInfo(hostId: string, enabled: boolean) {
  const paseo = usePaseo();
  const info = useQuery({
    queryKey: ["paseo-plus", "bot-provider-info", hostId],
    enabled: enabled && typeof paseo.providers.snapshot === "function",
    queryFn: async () => {
      const snapshot = await paseo.providers.snapshot();
      return new Map(snapshot.entries.map(entry => [normalizeProviderId(entry.provider),
        { label: entry.label?.trim(), defaultModeId: entry.defaultModeId }]));
    },
    staleTime: 60_000,
    retry: false,
  });
  return {
    providerLabel: (id: string) => {
      const key = normalizeProviderId(id);
      return info.data?.get(key)?.label || key.charAt(0).toUpperCase() + key.slice(1);
    },
    defaultModeId: (id: string) => info.data?.get(normalizeProviderId(id))?.defaultModeId,
  };
}

export function useProviderModels(hostId: string | undefined, provider: string | null) {
  const paseo = usePaseo();
  return useQuery({
    queryKey: providerModelsQueryKey(hostId, provider ?? ""),
    queryFn: () => fetchProviderModels(paseo, provider ?? ""),
    enabled: Boolean(provider),
    staleTime: 60_000,
    retry: false,
  });
}

export function useBotRuntimeCatalog(hostId: string | undefined, provider: string, customProvider: boolean,
  { preload = true } = {}) {
  const providersQuery = useAvailableProviders(hostId);
  const providers = providersQuery.data ?? [];
  const selectedBaseProvider = normalizeProviderId(provider);
  const matchedProvider = selectedBaseProvider
    ? providers.find((entry) => normalizeProviderId(entry) === selectedBaseProvider)
    : undefined;
  const selectedProviderId = !customProvider
    ? (matchedProvider ?? (preload && providersQuery.isPending && selectedBaseProvider ? selectedBaseProvider : null))
    : null;
  const modelsQuery = useProviderModels(hostId, selectedProviderId);
  const models = selectedProviderId ? (modelsQuery.data ?? []) : [];
  return {
    providersQuery,
    modelsQuery,
    providers,
    selectedBaseProvider,
    matchedProvider,
    selectedProviderId,
    models,
  };
}

export function BotField({
  theme, label, value, onChangeText, multiline, numeric, placeholder, hint, error, autoCapitalize, editable = true, maxLength,
}: Theme & {
  label: string;
  value: string;
  onChangeText: (value: string) => void;
  multiline?: boolean;
  numeric?: boolean;
  placeholder?: string;
  hint?: string;
  error?: string | null;
  autoCapitalize?: "none" | "sentences" | "words" | "characters";
  editable?: boolean;
  maxLength?: number;
}) {
  return <View style={{ gap: space.xs }}>
    <Text style={{ color: theme.colors.foreground, fontSize: font.body, fontWeight: "500" }}>{label}</Text>
    <TextInput
      accessibilityLabel={label}
      value={value}
      onChangeText={onChangeText}
      multiline={multiline}
      editable={editable}
      maxLength={maxLength}
      autoCapitalize={autoCapitalize}
      placeholder={placeholder}
      placeholderTextColor={theme.colors.foregroundMuted}
      keyboardType={numeric ? "decimal-pad" : "default"}
      style={[
        fieldStyle(theme),
        multiline ? { minHeight: 80, textAlignVertical: "top" } : undefined,
        error ? { borderColor: theme.colors.statusDanger } : undefined,
        !editable ? { opacity: 0.6 } : undefined,
      ]}
    />
    {hint && !error && <Text style={{ color: theme.colors.foregroundMuted, fontSize: font.small, lineHeight: 18 }}>{hint}</Text>}
    {error && <Text accessibilityRole="alert" style={{ color: theme.colors.statusDanger, fontSize: font.small }}>{error}</Text>}
  </View>;
}

type BotRuntimePickerProps = Theme & {
  hostId?: string;
  value: BotDraft["runtime"];
  onChange: (next: BotDraft["runtime"]) => void;
  disabled?: boolean;
  providerError?: string | null;
  modelError?: string | null;
  showAdvancedOptions?: boolean;
};

type BotRuntimeCatalog = ReturnType<typeof useBotRuntimeCatalog>;

function BotRuntimePickerView({
  theme, hostId, value, onChange, disabled, providerError, modelError, showAdvancedOptions = false,
  catalog, customProvider, setCustomProvider,
}: BotRuntimePickerProps & {
  catalog: BotRuntimeCatalog;
  customProvider: boolean;
  setCustomProvider: (next: boolean) => void;
}) {
  const paseo = usePaseo();
  const queryClient = useQueryClient();
  const [customModel, setCustomModel] = useState(false);
  const mountedRef = useRef(true);
  const providerRequestRef = useRef(0);
  const committedRef = useRef({ value, customProvider, customModel });

  useLayoutEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  useLayoutEffect(() => {
    committedRef.current = { value, customProvider, customModel };
  }, [value, customProvider, customModel]);

  const { providersQuery, modelsQuery, providers, selectedBaseProvider, matchedProvider, selectedProviderId } = catalog;
  const providersReady = !providersQuery.isPending;
  const providersError = providersQuery.isError;
  const hasProviders = providers.length > 0;
  const usingCustomProvider = customProvider || (providersReady && (!hasProviders || (Boolean(selectedBaseProvider) && !matchedProvider)));
  const models = !usingCustomProvider ? catalog.models : [];
  const modelsLoading = !usingCustomProvider && Boolean(selectedProviderId) && modelsQuery.isPending;
  const modelsReady = !selectedProviderId || !modelsQuery.isPending;
  const modelsError = !usingCustomProvider && Boolean(selectedProviderId) && modelsQuery.isError;
  const matchedModel = models.find((model) => matchesCatalogModel(model, value.model));
  const hasModels = models.length > 0;
  const usingCustomModel = customModel || (!usingCustomProvider && modelsReady && (!hasModels || (Boolean(value.model.trim()) && !matchedModel)));
  const modelOptions = hasModels ? [
    ...(!value.model.trim() && !usingCustomModel ? [{ value: EMPTY_MODEL_OPTION, label: "请选择模型…" }] : []),
    ...models.map((model) => ({ value: model.id, label: model.label })),
    { value: CUSTOM_OPTION, label: "自定义模型…" },
  ] : [];
  const selectedModelValue = usingCustomModel ? CUSTOM_OPTION : (matchedModel?.id ?? (value.model.trim() || EMPTY_MODEL_OPTION));
  const thinkingOptions = matchedModel?.thinkingOptions ?? [];

  function selectProvider(provider: string) {
    setCustomProvider(false);
    setCustomModel(false);
    const requestId = ++providerRequestRef.current;
    if (normalizeProviderId(value.provider) === normalizeProviderId(provider)) {
      const keepModel = catalog.models.find((model) => matchesCatalogModel(model, value.model));
      const nextModel = keepModel ?? catalog.models.find((model) => model.isDefault) ?? catalog.models[0];
      onChange(transitionBotRuntime(value, {
        provider,
        model: keepModel ? value.model : (nextModel?.id ?? value.model),
        thinkingOptionId: keepModel ? undefined : nextModel?.defaultThinkingOptionId,
        allowedThinkingOptionIds: nextModel?.thinkingOptions?.map((option) => option.id) ?? [],
      }));
      return;
    }
    const key = providerModelsQueryKey(hostId, provider);
    const cached = queryClient.getQueryData<readonly CatalogModel[]>(key);
    const cachedDefault = cached?.find((model) => model.isDefault) ?? cached?.[0];
    const nextRuntime = transitionBotRuntime(value, {
      provider,
      model: cachedDefault?.id ?? "",
      thinkingOptionId: cachedDefault?.defaultThinkingOptionId,
    });
    committedRef.current = { value: nextRuntime, customProvider: false, customModel: false };
    onChange(nextRuntime);
    if (cached !== undefined) return;
    void queryClient.fetchQuery({
      queryKey: key,
      queryFn: () => fetchProviderModels(paseo, provider),
      staleTime: 60_000,
    }).then((fetched) => {
      if (!mountedRef.current || providerRequestRef.current !== requestId) return;
      const committed = committedRef.current;
      if (committed.customProvider || committed.customModel) return;
      const latest = committed.value;
      if (normalizeProviderId(latest.provider) !== normalizeProviderId(provider) || latest.model.trim().length > 0) return;
      const defaultModel = fetched.find((model) => model.isDefault) ?? fetched[0];
      if (!defaultModel) return;
      const backfilled = transitionBotRuntime(latest, {
        provider,
        model: defaultModel.id,
        thinkingOptionId: defaultModel.defaultThinkingOptionId,
      });
      committedRef.current = { ...committed, value: backfilled };
      onChange(backfilled);
    }).catch(() => undefined);
  }

  return <View style={{ gap: space.sm }}>
    <View style={{ gap: space.xs }}>
      <Text style={{ color: theme.colors.foreground, fontSize: font.body, fontWeight: "500" }}>模型服务商</Text>
      {!providersReady && !customProvider && (
        <View style={row}>
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: font.small }}>正在读取可用模型服务商…</Text>
          <Button theme={theme} size="sm" variant="ghost" label="手动填写" disabled={disabled}
            onPress={() => { providerRequestRef.current += 1; setCustomProvider(true); setCustomModel(true); }} />
        </View>
      )}
      {hasProviders && <View style={row}>
        {providers.map((provider) => (
          <Button
            key={provider}
            theme={theme}
            size="sm"
            label={provider}
            disabled={disabled}
            selected={!usingCustomProvider && normalizeProviderId(value.provider) === normalizeProviderId(provider)}
            onPress={() => selectProvider(provider)}
          />
        ))}
        <Button
          theme={theme}
          size="sm"
          label="自定义…"
          disabled={disabled}
          selected={usingCustomProvider}
          onPress={() => {
            providerRequestRef.current += 1;
            setCustomProvider(true);
            setCustomModel(true);
          }}
        />
      </View>}
      {providersError && (
        <Notice theme={theme} tone="warning" message="无法读取可用模型服务商，可直接手动填写或重试。">
          <Button theme={theme} size="sm" label="重试" disabled={disabled || providersQuery.isFetching}
            onPress={() => void providersQuery.refetch()} />
        </Notice>
      )}
      {providersReady && !providersError && !hasProviders && (
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: font.small }}>
          暂无服务商目录，请手动填写服务商和模型名称。
        </Text>
      )}
      {!usingCustomProvider && providerError && (
        <Text accessibilityRole="alert" style={{ color: theme.colors.statusDanger, fontSize: font.small }}>{providerError}</Text>
      )}
    </View>

    {usingCustomProvider && (
      <BotField
        theme={theme}
        label={hasProviders ? "自定义服务商" : "服务商名称"}
        value={value.provider}
        editable={!disabled}
        autoCapitalize="none"
        placeholder="例如 codex、claude、antigravity"
        error={providerError}
        onChangeText={(provider) => {
          providerRequestRef.current += 1;
          onChange(transitionBotRuntime(value, { provider }));
        }}
      />
    )}

    {modelsLoading && !customModel && (
      <View style={row}>
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: font.small }}>正在读取可用模型…</Text>
        <Button theme={theme} size="sm" variant="ghost" label="手动填写" disabled={disabled}
          onPress={() => { providerRequestRef.current += 1; setCustomModel(true); }} />
      </View>
    )}

    {modelsError && (
      <Notice theme={theme} tone="warning" message="无法读取该服务商的模型列表，可直接手动填写或重试。">
        <Button theme={theme} size="sm" label="重试" disabled={disabled || modelsQuery.isFetching}
          onPress={() => { setCustomModel(false); void modelsQuery.refetch(); }} />
      </Notice>
    )}

    {!usingCustomProvider && hasModels && (
      <SettingsCard>
        <SettingsSelect
          label="模型名称"
          hint="从当前服务商可用模型中选择，或选「自定义模型…」手动填写。"
          error={usingCustomModel ? null : modelError}
          value={selectedModelValue}
          disabled={disabled}
          options={modelOptions}
          onValueChange={(next) => {
            if (next === EMPTY_MODEL_OPTION) return;
            providerRequestRef.current += 1;
            if (next === CUSTOM_OPTION) {
              setCustomModel(true);
              return;
            }
            setCustomModel(false);
            const picked = models.find((model) => model.id === next);
            onChange(transitionBotRuntime(value, {
              model: next,
              thinkingOptionId: picked?.defaultThinkingOptionId,
              allowedThinkingOptionIds: picked?.thinkingOptions?.map((option) => option.id) ?? [],
            }));
          }}
        />
      </SettingsCard>
    )}

    {!usingCustomProvider && usingCustomModel && !hasModels && !modelsError &&
      <Text style={{ color: theme.colors.foregroundMuted, fontSize: font.small }}>暂无模型目录，请手动填写模型名称。</Text>}
    {(usingCustomProvider || usingCustomModel) && (
      <BotField
        theme={theme}
        label={!usingCustomProvider && hasModels ? "自定义模型名称" : "模型名称"}
        value={value.model}
        editable={!disabled}
        autoCapitalize="none"
        placeholder="例如 gpt-5、claude-sonnet-4-5"
        error={modelError}
        onChangeText={(model) => {
          providerRequestRef.current += 1;
          onChange(transitionBotRuntime(value, { model }));
        }}
      />
    )}

    {showAdvancedOptions && <BotRuntimeAdvancedFields
      hostId={hostId}
      manual={usingCustomProvider}
      theme={theme}
      value={value}
      disabled={disabled}
      thinkingOptions={thinkingOptions}
      onChange={onChange}
    />}
  </View>;
}

export function BotRuntimePicker(props: BotRuntimePickerProps) {
  const [customProvider, setCustomProvider] = useState(false);
  const catalog = useBotRuntimeCatalog(props.hostId, props.value.provider, customProvider);
  return <BotRuntimePickerView
    {...props}
    catalog={catalog}
    customProvider={customProvider}
    setCustomProvider={setCustomProvider}
  />;
}

type LiveAgent = NonNullable<import("./chat-stream").ChatState["agent"]>;

export function useRuntimeOptions({ hostId, value, live, manual, cwd = "." }: {
  hostId?: string; value: BotDraft["runtime"]; live?: LiveAgent; manual?: boolean; cwd?: string;
}) {
  const paseo = usePaseo();
  const provider = normalizeProviderId(value.provider);
  const modes = useQuery({
    queryKey: ["paseo-plus", "bot-provider-modes", hostId, provider],
    enabled: !!provider && !live?.availableModes?.length && !manual,
    queryFn: async () => {
      const result = await paseo.providers.listModes(provider);
      if (result.error) throw new Error(result.error);
      return result.modes ?? [];
    },
    retry: false, staleTime: 60_000,
  });
  const input = { provider: botProviderModel(value), cwd, modeId: value.modeId,
    thinkingOptionId: value.thinkingOptionId, providerOptions: value.options };
  const catalog = useQuery({
    queryKey: ["paseo-plus", "bot-provider-controls", hostId, input],
    enabled: !live && !manual && !!provider && !!value.model.trim() && typeof paseo.providers.listControls === "function",
    queryFn: async () => {
      const result = await paseo.providers.listControls(input);
      if (result.error) throw new Error(result.error);
      return result;
    },
    retry: false, staleTime: 60_000,
  });
  const choices = live?.availableModes?.length ? live.availableModes : modes.data ?? [];
  const controls = live ? live.controls : catalog.data?.controls;
  return { modes, choices, catalog, controls, options: live ? live.options : catalog.data?.options };
}

export function RuntimeFields({ theme, hostId, value, onChange, disabled, live, thinkingOptions, manual, allowManualMode, cwd = "." }: Theme & {
  hostId?: string;
  value: BotDraft["runtime"];
  onChange(next: BotDraft["runtime"]): void;
  disabled?: boolean;
  live?: LiveAgent;
  thinkingOptions?: CatalogModel["thinkingOptions"];
  manual?: boolean;
  allowManualMode?: boolean;
  cwd?: string;
}) {
  const { modes, choices, catalog, controls, options } = useRuntimeOptions({ hostId, value, live, manual, cwd });
  const label = { color: theme.colors.foreground, fontSize: font.body, fontWeight: "500" as const };
  return <View style={{ gap: space.sm, minWidth: 0 }}>
    {!!thinkingOptions?.length && <>
      <Text style={label}>思考档位 · {value.thinkingOptionId ?? "默认"}</Text>
      <View style={row}>{thinkingOptions.map(item =>
        <Button key={item.id} theme={theme} size="sm" label={item.label} disabled={disabled}
          selected={item.id === value.thinkingOptionId} onPress={() => onChange({ ...value, thinkingOptionId: item.id })} />)}
      </View>
    </>}
    {allowManualMode && (manual || (!choices.length && !live && !modes.isPending)) ?
      <BotField theme={theme} label="运行模式（可选）" value={value.modeId ?? ""} editable={!disabled}
        autoCapitalize="none" placeholder="留空则使用默认模式"
        onChangeText={next => onChange({ ...value, modeId: next.trim() || undefined })} /> :
      <>
        <Text style={label}>审核模式 · {value.modeId ?? "默认"}</Text>
        <View style={row}>
          {!live && <Button theme={theme} size="sm" label="默认模式" disabled={disabled} selected={!value.modeId}
            onPress={() => onChange({ ...value, modeId: undefined })} />}
          {choices.map(mode => <Button key={mode.id} theme={theme} size="sm" label={mode.label || mode.id}
            selected={mode.id === value.modeId} disabled={disabled} onPress={() => onChange({ ...value, modeId: mode.id })} />)}
        </View>
      </>}
    {controls?.map(control => {
      const key = control.key;
      const current = value.options?.[key] ?? options?.[key] ?? control.defaultValue;
      const set = (next: boolean | string) => onChange({ ...value, options: { ...value.options, [key]: next } });
      return control.type === "toggle"
        ? <FormSwitch key={key} theme={theme} label={control.label} value={current === true}
            disabled={!!disabled} onValueChange={set} />
        : <View key={key} style={{ gap: space.xs }}>
            <Text style={label}>{control.label}</Text>
            <View style={row}>{control.choices.map(choice =>
              <Button key={choice.value} theme={theme} size="sm" label={choice.label} selected={current === choice.value}
                disabled={disabled} onPress={() => set(choice.value)} />)}</View>
          </View>;
    })}
    {!live && !manual && catalog.isError && <Button theme={theme} size="sm" label="重试服务商选项" onPress={() => void catalog.refetch()} />}
  </View>;
}

function BotRuntimeAdvancedFields({
  theme, hostId, value, disabled, thinkingOptions, onChange, manual,
}: Theme & {
  hostId?: string;
  manual: boolean;
  value: BotDraft["runtime"];
  disabled?: boolean;
  thinkingOptions: readonly { id: string; label: string }[];
  onChange: (next: BotDraft["runtime"]) => void;
}) {
  return <View style={{ gap: space.sm }}>
    {thinkingOptions.length > 0 ? <View style={{ gap: space.xs }}>
      <Text style={{ color: theme.colors.foreground, fontSize: font.body, fontWeight: "500" }}>思考深度（可选）</Text>
      <View style={row}>
        <Button theme={theme} size="sm" label="默认" disabled={disabled} selected={!value.thinkingOptionId}
          onPress={() => onChange({ ...value, thinkingOptionId: undefined })} />
        {thinkingOptions.map((option) => (
          <Button key={option.id} theme={theme} size="sm" label={option.label} disabled={disabled}
            selected={value.thinkingOptionId === option.id}
            onPress={() => onChange({ ...value, thinkingOptionId: option.id })} />
        ))}
      </View>
    </View> : (
      <BotField
        theme={theme}
        label="思考深度（可选）"
        value={value.thinkingOptionId ?? ""}
        editable={!disabled}
        autoCapitalize="none"
        placeholder="留空则使用模型默认设置"
        onChangeText={(next) => onChange({ ...value, thinkingOptionId: next.trim() || undefined })}
      />
    )}
    <RuntimeFields allowManualMode theme={theme} hostId={hostId} value={value} onChange={onChange}
      disabled={disabled} manual={manual} />
  </View>;
}

export function ProjectChoice({ reference, selected, onPress, theme }: Theme & {
  reference: ProjectRef; selected: boolean; onPress: () => void;
}) {
  const project = useProject(reference);
  if (!project) return null;
  return <Button theme={theme} size="sm" label={project.displayName} selected={selected} onPress={onPress} />;
}

function WorkspaceChoice({ reference, selected, onPress, theme }: Theme & {
  reference: WorkspaceRef; selected: boolean; onPress: () => void;
}) {
  const workspace = useWorkspace(reference);
  if (!workspace) return null;
  return <Button theme={theme} size="sm" label={workspace.title ?? workspace.name} selected={selected} onPress={onPress} />;
}

function SelectedWorkspaceSummary({ hostId, workspaceId, theme }: Theme & {
  hostId: string; workspaceId?: string;
}) {
  const workspace = useWorkspace(
    workspaceId ? { kind: "workspace", id: workspaceId, hostId, key: JSON.stringify([hostId, workspaceId]) } : "",
  );
  if (!workspaceId) {
    return <Text style={{ color: theme.colors.foregroundMuted, fontSize: font.small }}>当前默认：Bot 专属工作区</Text>;
  }
  if (!workspace) {
    return <Text style={{ color: theme.colors.statusWarning, fontSize: font.small }}>当前默认：已选工作区（暂不可见或已归档）</Text>;
  }
  const title = workspace.title ?? workspace.name;
  const detail = workspace.projectDisplayName ? `${title}（${workspace.projectDisplayName}）` : title;
  return <Text style={{ color: theme.colors.foregroundMuted, fontSize: font.small }}>当前默认：{detail}</Text>;
}

function mapValidationIssues(issues: readonly { path: readonly PropertyKey[]; message: string }[]): {
  fields: FieldErrors;
  hasAdvanced: boolean;
  banner: string | null;
} {
  const fields: FieldErrors = {};
  let hasAdvanced = false;
  let banner: string | null = null;
  for (const issue of issues) {
    const key = issue.path.join(".");
    if (key === "name") fields.name ??= "请填写 Bot 昵称（最多 80 字）。";
    else if (key === "roleTitle") fields.roleTitle ??= "角色描述最多 120 字。";
    else if (key === "avatar.value" || key === "avatar") fields.avatarValue ??= "请选择有效的头像图标，或填写表情/字母。";
    else if (key === "avatar.accent") fields.avatarAccent ??= "请输入有效的 6 位十六进制色值，例如 #6366F1。";
    else if (key === "runtime.provider") fields.provider ??= "请选择或填写模型服务商。";
    else if (key === "runtime.model") fields.model ??= "请选择或填写模型名称。";
    else if (key === "persona.greeting") fields.greeting ??= "问候语最多 2,000 字。";
    else if (key === "persona.systemPrompt") fields.systemPrompt ??= "人设最多 32,000 字。";
    else if (key === "persona.tone") fields.tone ??= "语气描述最多 1,000 字。";
    else if (key === "autonomy.autoHandoffOnContextRatio") {
      fields.ratio ??= "请输入 0–100 之间的数字。";
      hasAdvanced = true;
    } else if (key === "memory.maxInjectedChars") {
      fields.memoryBudget ??= "请输入不小于 0 的整数。";
      hasAdvanced = true;
    } else {
      banner ??= issue.message || "请检查标红的表单项后重试。";
    }
  }
  return { fields, hasAdvanced, banner };
}

export function CompanionPicker({ theme, hostId, role, accent, busy, direct, onApply }: Theme & {
  hostId?: string; role: string; accent: string; busy: boolean; direct?: boolean; onApply(id: string): void | Promise<void>;
}) {
  const generate = useRpc(generateAvatarRpc);
  const preview = useRpc(previewAvatarRpc);
  const apply = useRpc(applyAvatarRpc);
  const cache = useQueryClient();
  const [detail, setDetail] = useState("");
  const [job, setJob] = useState("");
  const [working, setWorking] = useState(false);
  const [error, setError] = useState("");
  const [loaded, setLoaded] = useState("");
  const result = useQuery({
    queryKey: ["bot-avatar-preview", hostId, job], enabled: !!job, queryFn: () => preview({ id: job }),
    refetchInterval: (query) => query.state.data?.state === "pending" ? 2000 : false,
    retry: 1, staleTime: Infinity,
  });
  const data = result.data;
  const waiting = !!job && !result.isError && (!data || data.state === "pending");
  const disabled = busy || working || waiting;
  async function request(usePreview: boolean) {
    if (disabled) return;
    setWorking(true);
    setError("");
    try {
      if (usePreview && data?.state === "ready") {
        await apply({ id: job });
        cache.setQueryData(["bot-avatar", hostId, job], { image: data.image });
        await onApply(job);
        setJob("");
      } else {
        setJob((await generate({ role, detail, accent })).id);
      }
    } catch (cause) {
      setError(formatBotRpcError(cause, "头像操作失败，请重试。"));
    } finally {
      setWorking(false);
    }
  }
  const message = error || (result.isError ? "预览读取失败" : data?.state === "error" ? data.message : "");
  return <View style={{ gap: space.xs }}>
    <BotField theme={theme} label="白色伙伴 · 配件（可选）" value={detail} onChangeText={setDetail}
      editable={!disabled} maxLength={160} placeholder="例如深蓝耳机、嫩芽圆眼镜或黄色围巾"
      hint={"生成时会将角色、配件和配色发送给 OpenAI，可能产生费用。" + (direct ? "预览后可直接保存。" : "使用后保存 Bot 才会生效。")} />
    {data?.state === "ready" && <Image key={job} accessibilityLabel="白色伙伴头像预览"
      source={{ uri: "data:image/webp;base64," + data.image }} style={{ width: 128, height: 128 }}
      onLoad={() => setLoaded(job)} onError={() => setError("无法显示头像，请重新生成。")} />}
    <View style={row}>
      <Button theme={theme} label={waiting ? "生成中…" : job ? "重新生成" : "AI 生成头像"}
        size="sm" busy={waiting || working} disabled={disabled} onPress={() => void request(false)} />
      {data?.state === "ready" && <Button theme={theme} variant="primary" label={direct ? "使用并保存" : "使用此头像"}
        size="sm" disabled={disabled || loaded !== job} onPress={() => void request(true)} />}
      {result.isError && <Button theme={theme} size="sm" label="重新读取" onPress={() => void result.refetch()} />}
    </View>
    {!!message && <Notice theme={theme} tone="warning" message={message} />}
  </View>;
}

export function BotForm({
  theme, hostId, initial, onSave, onDelete, children, submitLabel, onClose,
  onBusyChange, stickyFooter = false, header, successMessage, deleteSuccessMessage,
}: Theme & {
  hostId: string;
  initial: BotDraft;
  onSave: (draft: BotDraft) => Promise<void>;
  onDelete?: () => Promise<void>;
  children?: ReactNode;
  submitLabel: string;
  onClose: () => void;
  onBusyChange?: (busy: boolean) => void;
  stickyFooter?: boolean;
  header?: ReactNode;
  successMessage?: string;
  deleteSuccessMessage?: string;
}) {
  const toast = useToast();
  const [draft, setDraft] = useState(initial);
  const [ratio, setRatio] = useState(String(Math.round((initial.autonomy?.autoHandoffOnContextRatio ?? 0.85) * 1000) / 10));
  const [memoryBudget, setMemoryBudget] = useState(String(initial.memory?.maxInjectedChars ?? 4000));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<FieldErrors>({});
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [workspacesVisible, showWorkspaces] = useState(false);
  const [customProvider, setCustomProvider] = useState(false);
  const lockedRef = useRef(false);

  const projects = useVisibleProjects({
    hosts: [hostId],
    where: (project) =>
      draft.scope.projectIds.includes(project.ref.id) ||
      !isBotWorkspaceProjectPath(project.rootPath),
  });
  const workspaces = useWorkspaces({
    hosts: [hostId],
    where: (ws) => advancedOpen && workspacesVisible && !ws.background && allowsBotProject(draft.scope, ws.project?.id ?? null),
  });
  const catalog = useBotRuntimeCatalog(hostId, draft.runtime.provider, customProvider);
  const matchedModel = !customProvider && catalog.matchedProvider
    ? catalog.models.find((model) => matchesCatalogModel(model, draft.runtime.model))
    : undefined;

  const autonomy: BotRecord["autonomy"] = {
    ...DEFAULT_AUTONOMY,
    ...draft.autonomy,
    allowedActions: draft.autonomy?.allowedActions ?? DEFAULT_AUTONOMY.allowedActions,
  };
  const memory: BotRecord["memory"] = { ...DEFAULT_MEMORY, ...draft.memory };

  const clearErrors = (...keys: (keyof FieldErrors)[]) => {
    setFieldErrors((current) => {
      let changed = false;
      const next = { ...current };
      for (const key of keys) {
        if (next[key]) {
          delete next[key];
          changed = true;
        }
      }
      return changed ? next : current;
    });
  };

  const set = <K extends keyof BotDraft>(field: K, value: BotDraft[K]) => {
    setDraft((current) => ({ ...current, [field]: value }));
  };

  async function run(operation: () => Promise<void>, doneToast?: string, toastVariant: "success" | "info" = "success") {
    if (lockedRef.current) return;
    lockedRef.current = true;
    setBusy(true);
    onBusyChange?.(true);
    setError(null);
    try {
      await operation();
      if (doneToast) toast.show(doneToast, { variant: toastVariant });
      onClose();
    } catch (failure) {
      setError(formatBotRpcError(failure, "操作失败，请稍后重试。"));
    } finally {
      lockedRef.current = false;
      setBusy(false);
      onBusyChange?.(false);
    }
  }

  function submit() {
    const parsedBudget = memory.enabled
      ? (memoryBudget.trim() ? Number(memoryBudget) : NaN)
      : (Number.isInteger(memory.maxInjectedChars) && memory.maxInjectedChars >= 0 ? memory.maxInjectedChars : 4000);
    const result = botDraftSchema.safeParse({
      ...draft,
      avatar: { ...draft.avatar, accent: draft.avatar.accent.trim() || DEFAULT_AVATAR_ACCENT },
      memory: { ...memory, maxInjectedChars: parsedBudget },
      autonomy: { ...autonomy, autoHandoffOnContextRatio: ratio.trim() ? Number(ratio) / 100 : NaN },
    });
    if (!result.success) {
      const mapped = mapValidationIssues(result.error.issues);
      setFieldErrors(mapped.fields);
      if (mapped.hasAdvanced) setAdvancedOpen(true);
      setError(mapped.banner ?? (Object.keys(mapped.fields).length > 0 ? FIELD_ERROR_SUMMARY : "请检查表单填写内容后重试。"));
      return;
    }
    setFieldErrors({});
    void run(() => onSave(result.data), successMessage, "success");
  }

  const safeAccent = HEX_COLOR.test(draft.avatar.accent.trim()) ? draft.avatar.accent.trim() : DEFAULT_AVATAR_ACCENT;
  const safeAvatarValue = draft.avatar.kind === "icon"
    ? (BOT_AVATAR_ICONS.some((icon) => icon === draft.avatar.value) ? draft.avatar.value : "Bot")
    : (draft.avatar.value.trim() || (draft.avatar.kind === "emoji" ? "🤖" : "B"));
  const previewBot: BotRecord = {
    ...PREVIEW_BOT_BASE,
    name: draft.name,
    roleTitle: draft.roleTitle,
    avatar: { kind: draft.avatar.kind, value: safeAvatarValue, accent: safeAccent },
  };

  const fields = <View style={{ gap: space.md }}>
    {header}
    <View style={{
      flexDirection: "row", alignItems: "center", gap: space.md, padding: space.md,
      backgroundColor: theme.colors.surface1, borderRadius: radius.large,
      borderWidth: 1, borderColor: theme.colors.border,
    }}>
      <BotAvatar bot={previewBot} size={48} surface={theme.colors.surface1} />
      <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
        <Text numberOfLines={1} style={{ color: theme.colors.foreground, fontSize: font.title, fontWeight: "700" }}>
          {draft.name.trim() || "未命名 Bot"}
        </Text>
        <Text numberOfLines={1} style={{ color: theme.colors.foregroundMuted, fontSize: font.small }}>
          {draft.roleTitle.trim() || "填写角色以帮助区分分工"}
        </Text>
      </View>
    </View>

    <Text style={{ color: theme.colors.foreground, fontSize: font.title, fontWeight: "700" }}>基础信息</Text>

    <BotField
      theme={theme}
      label="昵称"
      value={draft.name}
      editable={!busy}
      maxLength={80}
      placeholder="例如：阿明、小禾"
      error={fieldErrors.name}
      onChangeText={(value) => { set("name", value); clearErrors("name"); }}
    />
    <BotField
      theme={theme}
      label="角色"
      value={draft.roleTitle}
      editable={!busy}
      maxLength={120}
      placeholder="例如：研发助理、代码审查员"
      error={fieldErrors.roleTitle}
      onChangeText={(value) => { set("roleTitle", value); clearErrors("roleTitle"); }}
    />

    <View style={{ gap: space.xs }}>
      <Text style={{ color: theme.colors.foreground, fontSize: font.body, fontWeight: "500" }}>头像</Text>
      <View style={{ alignItems: "flex-start" }}>
        <SegmentedControl
          theme={theme}
          options={[["icon", "图标"], ["emoji", "表情"], ["monogram", "字母"]]}
          value={draft.avatar.kind}
          onChange={(kind) => {
            set("avatar", {
              ...draft.avatar,
              kind,
              value: kind === "icon" ? "Bot" : kind === "emoji" ? "🤖" : "B",
            });
            clearErrors("avatarValue");
          }}
        />
      </View>
      {draft.avatar.kind === "icon" ? <View style={row}>
        {BOT_AVATAR_ICONS.map((icon, index) => (
          <Button
            key={icon}
            theme={theme}
            icon={icon}
            size="sm"
            label=""
            disabled={busy}
            accessibilityLabel={ICON_LABELS[index]}
            selected={draft.avatar.value === icon}
            onPress={() => { set("avatar", { ...draft.avatar, value: icon }); clearErrors("avatarValue"); }}
          />
        ))}
      </View> : draft.avatar.kind === "generated" ? <BotAvatar bot={previewBot} size={96} /> : (
        <BotField
          theme={theme}
          label={draft.avatar.kind === "emoji" ? "表情" : "字母"}
          value={draft.avatar.value}
          editable={!busy}
          maxLength={32}
          placeholder={draft.avatar.kind === "emoji" ? "例如 🤖" : "例如 B"}
          error={fieldErrors.avatarValue}
          onChangeText={(value) => { set("avatar", { ...draft.avatar, value }); clearErrors("avatarValue"); }}
        />
      )}
      <CompanionPicker theme={theme} hostId={hostId} role={draft.roleTitle} accent={safeAccent} busy={busy}
        onApply={(value) => {
          setDraft((current) => ({ ...current, avatar: { ...current.avatar, kind: "generated", value } }));
          clearErrors("avatarValue");
        }} />
    </View>

    <View style={{ gap: space.xs }}>
      <Text style={{ color: theme.colors.foreground, fontSize: font.body, fontWeight: "500" }}>头像配色</Text>
      <View style={row}>
        {AVATAR_SWATCHES.map(([hex, label]) => {
          const selected = draft.avatar.accent.trim().toLowerCase() === hex.toLowerCase();
          return <Pressable
            key={hex}
            accessibilityRole="button"
            accessibilityLabel={`头像配色：${label}`}
            accessibilityState={{ selected }}
            disabled={busy}
            onPress={() => { set("avatar", { ...draft.avatar, accent: hex }); clearErrors("avatarAccent"); }}
            style={{
              width: 30, height: 30, borderRadius: 15, backgroundColor: hex,
              borderWidth: selected ? 3 : 1,
              borderColor: selected ? theme.colors.foreground : theme.colors.border,
              opacity: busy ? 0.5 : 1,
            }}
          />;
        })}
      </View>
      <View style={{ ...row, flexWrap: "nowrap" }}>
        <View style={{ flex: 1 }}>
          <BotField
            theme={theme}
            label="自定义色值（可选）"
            value={draft.avatar.accent}
            editable={!busy}
            autoCapitalize="none"
            maxLength={7}
            placeholder="#6366F1"
            error={fieldErrors.avatarAccent}
            onChangeText={(accent) => { set("avatar", { ...draft.avatar, accent }); clearErrors("avatarAccent"); }}
          />
        </View>
        <View accessibilityLabel={"当前配色 " + safeAccent} style={{ width: 24, height: 24, marginTop: 22,
          backgroundColor: safeAccent, borderRadius: 12, borderColor: theme.colors.border, borderWidth: 1 }} />
      </View>
    </View>

    <BotRuntimePickerView
      theme={theme}
      hostId={hostId}
      value={draft.runtime}
      disabled={busy}
      providerError={fieldErrors.provider}
      modelError={fieldErrors.model}
      catalog={catalog}
      customProvider={customProvider}
      setCustomProvider={setCustomProvider}
      onChange={(runtime) => {
        set("runtime", runtime);
        clearErrors("provider", "model");
      }}
    />

    <BotField
      theme={theme}
      label="问候语（可选）"
      value={draft.persona.greeting ?? ""}
      editable={!busy}
      maxLength={2000}
      placeholder="例如：你好，我是研发助理，有什么可以帮你？"
      hint="新对话打开时展示在欢迎卡片中。"
      error={fieldErrors.greeting}
      onChangeText={(value) => { set("persona", { ...draft.persona, greeting: value || undefined }); clearErrors("greeting"); }}
    />
    <BotField
      theme={theme}
      label="人设"
      value={draft.persona.systemPrompt}
      multiline
      editable={!busy}
      maxLength={32000}
      placeholder="描述这个 Bot 的职责、背景和工作方式…"
      error={fieldErrors.systemPrompt}
      onChangeText={(systemPrompt) => { set("persona", { ...draft.persona, systemPrompt }); clearErrors("systemPrompt"); }}
    />
    <BotField
      theme={theme}
      label="语气"
      value={draft.persona.tone}
      editable={!busy}
      maxLength={1000}
      placeholder="例如：简洁专业、友好耐心"
      error={fieldErrors.tone}
      onChangeText={(tone) => { set("persona", { ...draft.persona, tone }); clearErrors("tone"); }}
    />

    <View style={{
      borderTopWidth: 1, borderTopColor: theme.colors.border, paddingTop: space.md, gap: space.md,
    }}>
      <View style={{ alignItems: "flex-start" }}>
        <Button
          theme={theme}
          size="sm"
          variant="secondary"
          icon={advancedOpen ? "ChevronUp" : "ChevronDown"}
          expanded={advancedOpen}
          label={advancedOpen ? "收起高级设置" : "展开高级设置"}
          onPress={() => setAdvancedOpen((open) => !open)}
        />
      </View>

      {advancedOpen && <View style={{ gap: space.md }}>
        <Text style={{ color: theme.colors.foreground, fontSize: font.body }}>新话题工作区</Text>
        <SegmentedControl theme={theme} value={draft.chatWorkspace ?? "visible"}
          options={[["visible", "可见"], ["background", "后台"]]}
          onChange={mode => set("chatWorkspace", mode)} />
        <Text style={{ color: theme.colors.foregroundMuted, fontSize: font.small }}>
          后台模式需要主机支持。同一 Bot 在相同作用域、目录和项目下复用后台工作区。切回可见模式不会迁移已有话题。
        </Text>
        <BotRuntimeAdvancedFields
          hostId={hostId}
          manual={customProvider || (!catalog.providersQuery.isPending && !catalog.matchedProvider)}
          theme={theme}
          value={draft.runtime}
          disabled={busy}
          thinkingOptions={matchedModel?.thinkingOptions ?? []}
          onChange={(runtime) => set("runtime", runtime)}
        />

        <View style={{ gap: space.xs }}>
          <Text style={{ color: theme.colors.foreground, fontSize: font.body, fontWeight: "500" }}>项目作用域</Text>
          <View style={{ alignItems: "flex-start" }}>
            <SegmentedControl
              theme={theme}
              value={draft.scope.mode}
              options={[["all_projects", "所有项目"], ["selected_projects", "指定项目"], ["home_only", "仅专属工作区"]]}
              onChange={(mode) => set("scope", { ...draft.scope, mode, defaultWorkspaceId: undefined })}
            />
          </View>
          {draft.scope.mode === "selected_projects" && (
            projects.length > 0 ? <View style={{ gap: space.xs }}>
              <View style={row}>
                {projects.map((project) => (
                  <ProjectChoice
                    key={project.key}
                    reference={project}
                    theme={theme}
                    selected={draft.scope.projectIds.includes(project.id)}
                    onPress={() => set("scope", {
                      ...draft.scope,
                      projectIds: draft.scope.projectIds.includes(project.id)
                        ? draft.scope.projectIds.filter((id) => id !== project.id)
                        : [...draft.scope.projectIds, project.id],
                      defaultWorkspaceId: undefined,
                    })}
                  />
                ))}
              </View>
              {draft.scope.projectIds.length === 0 && (
                <Text style={{ color: theme.colors.foregroundMuted, fontSize: font.small }}>
                  请选择至少一个项目；未选择时将无法匹配项目工作区。
                </Text>
              )}
            </View> : (
              <Text style={{ color: theme.colors.foregroundMuted, fontSize: font.small }}>
                当前宿主暂无可选项目。
              </Text>
            )
          )}
        </View>

        {draft.scope.mode !== "home_only" && <View style={{ gap: space.xs }}>
          <Text style={{ color: theme.colors.foreground, fontSize: font.body, fontWeight: "500" }}>默认工作区</Text>
          <SelectedWorkspaceSummary hostId={hostId} workspaceId={draft.scope.defaultWorkspaceId} theme={theme} />
          <View style={{ alignItems: "flex-start" }}>
            <Button
              theme={theme}
              size="sm"
              variant="secondary"
              expanded={workspacesVisible}
              label={workspacesVisible ? "收起工作区列表" : (draft.scope.defaultWorkspaceId ? "更改默认工作区" : "选择默认工作区")}
              onPress={() => showWorkspaces((visible) => !visible)}
            />
          </View>
          {workspacesVisible && <View style={row}>
            <Button
              theme={theme}
              size="sm"
              label="Bot 专属工作区"
              selected={!draft.scope.defaultWorkspaceId}
              onPress={() => set("scope", { ...draft.scope, defaultWorkspaceId: undefined })}
            />
            {workspaces.map((workspace) => (
              <WorkspaceChoice
                key={workspace.key}
                theme={theme}
                reference={workspace}
                selected={draft.scope.defaultWorkspaceId === workspace.id}
                onPress={() => set("scope", { ...draft.scope, defaultWorkspaceId: workspace.id })}
              />
            ))}
          </View>}
        </View>}

        <View style={{ gap: space.xs }}>
          <Text style={{ color: theme.colors.foreground, fontSize: font.body, fontWeight: "500" }}>授权档位</Text>
          <View style={row}>
            {AUTONOMY_ORDER.map((mode) => (
              <Button
                key={mode}
                theme={theme}
                size="sm"
                label={BOT_AUTONOMY_LABELS[mode]}
                disabled={busy}
                selected={autonomy.mode === mode}
                onPress={() => set("autonomy", { ...autonomy, mode })}
              />
            ))}
          </View>
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: font.small, lineHeight: 18 }}>
            {AUTONOMY_HINTS[autonomy.mode]}
          </Text>
          {autonomy.mode === "custom" && <View style={{ gap: space.xs, paddingTop: space.xs }}>
            {BOT_DEFAULT_ACTIONS.map((action) => (
              <FormSwitch key={action} theme={theme} label={BOT_ACTION_LABELS[action]}
                disabled={busy}
                value={autonomy.allowedActions.includes(action)}
                onValueChange={(enabled) => set("autonomy", {
                  ...autonomy,
                  allowedActions: enabled
                    ? [...autonomy.allowedActions, action]
                    : autonomy.allowedActions.filter((item) => item !== action),
                })}
              />
            ))}
          </View>}
        </View>

        <View style={{ gap: space.sm }}>
          <BotField
            theme={theme}
            label="上下文提醒阈值（%）"
            value={ratio}
            numeric
            editable={!busy}
            placeholder="85"
            hint="对话上下文达到该比例时提醒或自动交接，范围 0–100。"
            error={fieldErrors.ratio}
            onChangeText={(value) => { setRatio(value); clearErrors("ratio"); }}
          />
          <Text style={{ color: theme.colors.foreground, fontWeight: "500" }}>自动交接</Text>
          <View style={{ alignItems: "flex-start" }}>
            <SegmentedControl
              theme={theme}
              value={autonomy.autoHandoffMode}
              options={[["prompt", "达阈值提醒"], ["auto_when_idle", "空闲时交接"], ["off", "关闭"]]}
              onChange={(autoHandoffMode) => set("autonomy", { ...autonomy, autoHandoffMode })}
            />
          </View>
        </View>

        <View style={{ gap: space.sm }}>
          <FormSwitch theme={theme} label="注入长期记忆"
            disabled={busy}
            value={memory.enabled}
            onValueChange={(enabled) => { set("memory", { ...memory, enabled }); clearErrors("memoryBudget"); }}
          />
          {memory.enabled && <>
            <BotField
              theme={theme}
              label="记忆注入字符上限"
              value={memoryBudget}
              numeric
              editable={!busy}
              placeholder="4000"
              error={fieldErrors.memoryBudget}
              onChangeText={(value) => { setMemoryBudget(value); clearErrors("memoryBudget"); }}
            />
            <BotField
              theme={theme}
              label="记忆空间（可选）"
              value={memory.agentMemorySpace ?? ""}
              editable={!busy}
              placeholder="留空则使用默认记忆空间"
              hint="多个 Bot 填写相同名称可共享长期记忆。"
              onChangeText={(value) => set("memory", { ...memory, agentMemorySpace: value.trim() ? value : null })}
            />
          </>}
        </View>

        <FormSwitch theme={theme} label="在列表中置顶显示"
          disabled={busy}
          value={draft.pinned ?? false}
          onValueChange={(value) => set("pinned", value)}
        />
      </View>}
    </View>

    {children}
  </View>;

  const footer = <View style={{ gap: space.sm }}>
    {error && <Notice theme={theme} tone="danger" message={error} />}
    {onDelete && confirmDelete && (
      <ConfirmBar
        theme={theme}
        message="删除后将移除此 Bot 的配置、人设与定时巡检计划，但不会删除已产生的历史会话记录。"
        label="确认删除"
        disabled={busy}
        onCancel={() => setConfirmDelete(false)}
        onConfirm={() => void run(onDelete, deleteSuccessMessage, "info")}
      />
    )}
    <View style={{ ...row, justifyContent: "space-between" }}>
      <View>
        {onDelete && !confirmDelete && (
          <Button theme={theme} label="删除 Bot" variant="danger" disabled={busy} onPress={() => setConfirmDelete(true)} />
        )}
      </View>
      <View style={row}>
        <Button theme={theme} label="取消" disabled={busy} onPress={onClose} />
        <Button theme={theme} label={submitLabel} variant="primary" busy={busy} disabled={busy} onPress={submit} />
      </View>
    </View>
  </View>;

  if (stickyFooter) {
    return <View style={{ flex: 1, minHeight: 0 }}>
      <ScrollView
        style={{ flex: 1, minHeight: 0 }}
        keyboardShouldPersistTaps="handled"
        contentContainerStyle={{ padding: space.lg, paddingBottom: space.xxl }}
      >
        {fields}
      </ScrollView>
      <View style={{
        borderTopWidth: 1, borderTopColor: theme.colors.foregroundMuted,
        backgroundColor: theme.colors.surface0,
        paddingHorizontal: space.lg, paddingVertical: space.md,
      }}>
        {footer}
      </View>
    </View>;
  }

  return <View style={{ gap: space.md }}>
    {fields}
    {footer}
  </View>;
}

export function BotEditorModal({ theme, bot, hostId, initial, onSave, onDelete, onClose }: Theme & {
  bot?: BotRecord;
  hostId: string;
  initial: BotDraft;
  onSave: (draft: BotDraft) => Promise<void>;
  onDelete?: () => Promise<void>;
  onClose: () => void;
}) {
  const busyRef = useRef(false);
  const { width } = useWindowDimensions();
  const [openedOnNarrowScreen] = useState(() => width < 600);
  const title = bot ? "编辑 Bot" : "新建 Bot";
  const dismiss = () => { if (!busyRef.current) onClose(); };
  const form = <BotForm
    theme={theme}
    hostId={hostId}
    initial={initial}
    onSave={onSave}
    onDelete={onDelete}
    onClose={onClose}
    onBusyChange={(next) => { busyRef.current = next; }}
    stickyFooter
    submitLabel={bot ? "保存" : "创建"}
    successMessage={bot ? "已保存 Bot 设置" : "已创建 Bot"}
    deleteSuccessMessage="已删除 Bot"
  />;
  if (openedOnNarrowScreen) return <NativeModal visible transparent onRequestClose={dismiss}>
    <KeyboardAvoidingView behavior={Platform.OS === "ios" ? "padding" : undefined}
      style={{ flex: 1, justifyContent: "flex-end", alignItems: "center", backgroundColor: "rgba(0,0,0,0.36)" }}>
      <Pressable accessibilityLabel="关闭编辑器" onPress={dismiss} style={{ position: "absolute", inset: 0 }} />
      <View accessibilityViewIsModal style={{ height: "92%", width: "100%", maxWidth: 560, overflow: "hidden",
        backgroundColor: theme.colors.surface0, borderTopLeftRadius: 16, borderTopRightRadius: 16, paddingBottom: 12 }}>
        <View style={{ ...row, paddingHorizontal: space.lg, minHeight: 52, justifyContent: "space-between",
          borderBottomWidth: 1, borderColor: theme.colors.border }}>
          <Text accessibilityRole="header" style={{ color: theme.colors.foreground, fontWeight: "600", fontSize: font.title }}>{title}</Text>
          <Button theme={theme} label="" icon="X" accessibilityLabel={"关闭" + title} variant="ghost" onPress={dismiss} />
        </View>
        {form}
      </View>
    </KeyboardAvoidingView>
  </NativeModal>;
  return <Modal open title={title} onOpenChange={open => { if (!open) dismiss(); }}>
    <Modal.Content scrollable={false} style={{ flex: 1, minHeight: 320 }} contentContainerStyle={{ padding: 0, gap: 0 }}>
      {form}
    </Modal.Content>
  </Modal>;
}
