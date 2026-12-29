import { type PluginSurfaceProps, usePaseo, useSettings } from "@getpaseo/plugin/client";
import { SettingsCard, SettingsRow, SettingsSection, SettingsSelect, SettingsSwitch, useToast } from "@getpaseo/plugin/client/ui";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { TextInput, View } from "react-native";
import {
  fingerprintEfforts, fingerprintIntervals, fingerprintSettings, fingerprintSettingsSchema, normalizeEffortTier, targetKey,
  type FingerprintSettingsValues, type FingerprintTarget,
} from "../../shared/fingerprint";
import { NextPromptBackendSchema, type NextPromptBackend } from "../../shared/next-prompt";
import { Button, Notice } from "../ui/primitives";
import { SettingsFeedback, SettingsPage } from "../ui/settings-page";

type Effort = FingerprintTarget["effort"];

export type CatalogModel = {
  id: string;
  label?: string | null;
  isDefault?: boolean;
  thinkingOptions?: readonly { id: string }[] | null;
};

export type ModelCatalog = Partial<Record<"antigravity" | "codex", readonly CatalogModel[]>>;

const CUSTOM_MODEL = "__custom__";

const pillModeOptions = [
  { value: "drift", label: "仅确认偏离时显示" },
  { value: "always", label: "匹配监控目标时显示" },
  { value: "off", label: "关闭" },
] as const;

function catalogProviderFor(backend: NextPromptBackend): "antigravity" | "codex" | null {
  if (backend === "antigravity-cli") return "antigravity";
  if (backend === "codex-cli") return "codex";
  return null;
}

export function supportedEffortsFor(model: CatalogModel | undefined): Effort[] {
  const options = model?.thinkingOptions;
  if (!options?.length) return [...fingerprintEfforts];
  const allowed = new Set(options.map((option) => normalizeEffortTier(option.id)));
  const filtered = fingerprintEfforts.filter((effort) => allowed.has(effort));
  return filtered.length ? filtered : [...fingerprintEfforts];
}

export function resolveEffortFor(model: CatalogModel | undefined, current: Effort): Effort {
  const supported = supportedEffortsFor(model);
  return supported.includes(current) ? current : supported[0];
}

export function pickNextTarget(catalog: ModelCatalog, existing: readonly FingerprintTarget[]): FingerprintTarget {
  const used = new Set(existing.map(targetKey));
  for (const backend of ["antigravity-cli", "codex-cli"] as const) {
    const provider = catalogProviderFor(backend);
    const models = provider ? catalog[provider] ?? [] : [];
    const ordered = [...models].sort((a, b) => Number(Boolean(b.isDefault)) - Number(Boolean(a.isDefault)));
    for (const model of ordered) {
      const effort = resolveEffortFor(model, "low");
      const candidate: FingerprintTarget = { backend, model: model.id, effort, enabled: true, sessionProvider: "" };
      if (!used.has(targetKey(candidate))) return candidate;
    }
  }
  return { backend: "antigravity-cli", model: "", effort: "low", enabled: true, sessionProvider: "" };
}

export function FingerprintSettingsScreen({ host, theme, layout }: PluginSurfaceProps) {
  const settings = useSettings(fingerprintSettings);
  const paseo = usePaseo();
  const catalogQuery = useQuery({
    queryKey: ["paseo-plus", "fingerprint-models", host.id],
    queryFn: async (): Promise<ModelCatalog> => {
      const load = async (provider: "antigravity" | "codex") => {
        try {
          const { models } = await paseo.providers.listModels(provider);
          return (models ?? []).filter((model) => model.isSelectable !== false && model.id.trim().length > 0);
        } catch {
          return [];
        }
      };
      const [antigravity, codex] = await Promise.all([load("antigravity"), load("codex")]);
      return { antigravity, codex };
    },
    staleTime: 60_000,
    retry: false,
  });
  return <SettingsPage theme={theme} layout={layout}>
    {settings.status !== "ready" && <SettingsFeedback theme={theme} source={settings} />}
    {settings.status === "ready" && <FingerprintSettingsForm key={`${host.id}:${settings.revision}`} theme={theme}
      catalog={catalogQuery.data ?? {}} catalogReady={!catalogQuery.isPending}
      values={settings.values} saving={settings.saving} save={(values) => settings.save(values, settings.revision)} />}
  </SettingsPage>;
}

function FingerprintSettingsForm({ theme, catalog, catalogReady, values, save, saving }: {
  theme: PluginSurfaceProps["theme"];
  catalog: ModelCatalog;
  catalogReady: boolean;
  values: FingerprintSettingsValues;
  save: (values: FingerprintSettingsValues) => Promise<boolean>;
  saving: boolean;
}) {
  const [nextRowId, setNextRowId] = useState(values.targets.length);
  const [draft, setDraft] = useState(() => ({
    ...values,
    rows: values.targets.map((target, id) => ({ id, target, custom: false })),
  }));
  const [error, setError] = useState<string | null>(null);
  const toast = useToast();

  const updateRow = (id: number, patch: Partial<FingerprintTarget>, custom?: boolean) => {
    setDraft((current) => ({
      ...current,
      rows: current.rows.map((row) => row.id === id
        ? { ...row, target: { ...row.target, ...patch }, custom: custom ?? row.custom }
        : row),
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

  const inputStyle = { color: theme.colors.foreground, backgroundColor: theme.colors.surface0, padding: 8, minWidth: 180 };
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
      {draft.rows.map(({ id, target, custom }) => {
        const provider = catalogProviderFor(target.backend);
        const models = provider ? catalog[provider] ?? [] : [];
        const selectedModel = models.find((model) => model.id === target.model);
        const hasCatalog = provider !== null && (models.length > 0 || !catalogReady);
        const showCustomInput = !hasCatalog || custom || (catalogReady && !selectedModel);
        const modelOptions = hasCatalog ? [
          ...models.map((model) => ({ value: model.id, label: model.label?.trim() || model.id })),
          ...(!catalogReady && target.model.trim() && !selectedModel ? [{ value: target.model, label: target.model }] : []),
          { value: CUSTOM_MODEL, label: "自定义模型…" },
        ] : [];
        const selectValue = showCustomInput ? CUSTOM_MODEL : (selectedModel?.id ?? (target.model.trim() || CUSTOM_MODEL));
        const effortOptions = Array.from(new Set([...supportedEffortsFor(selectedModel), target.effort]))
          .map((value) => ({ value, label: value }));
        return <SettingsCard key={id}>
          <SettingsSwitch label="启用目标" value={target.enabled} disabled={saving}
            onValueChange={(enabled) => updateRow(id, { enabled })} />
          <SettingsSelect label="探测后端" value={target.backend} disabled={saving}
            hint={target.backend === "openai-compatible" ? "复用此宿主 Next Prompt 的兼容接口地址与 API Key。" : undefined}
            options={NextPromptBackendSchema.options.map((value) => ({ value, label: value }))}
            onValueChange={(backend) => {
              const nextProvider = catalogProviderFor(backend);
              const nextModels = nextProvider ? catalog[nextProvider] ?? [] : [];
              const nextDefault = nextModels.find((model) => model.isDefault) ?? nextModels[0];
              if (nextProvider && nextDefault && !nextModels.some((model) => model.id === target.model)) {
                updateRow(id, { backend, model: nextDefault.id, effort: resolveEffortFor(nextDefault, target.effort) }, false);
              } else {
                updateRow(id, { backend }, false);
              }
            }} />
          {hasCatalog && <SettingsSelect label="模型"
            hint={!catalogReady && models.length === 0 ? "正在读取宿主模型列表…" : "从当前后端可用模型中选择，或选「自定义模型…」手动填写。"}
            value={selectValue} disabled={saving} options={modelOptions}
            onValueChange={(value) => {
              if (value === CUSTOM_MODEL) {
                updateRow(id, {}, true);
                return;
              }
              const next = models.find((model) => model.id === value);
              updateRow(id, { model: value, effort: resolveEffortFor(next, target.effort) }, false);
            }} />}
          {showCustomInput && <SettingsRow label={hasCatalog ? "自定义模型名" : "模型"} hint="填写后端使用的模型名称。">
            <TextInput accessibilityLabel={hasCatalog ? "自定义模型名" : "模型"} value={target.model} editable={!saving} maxLength={120}
              autoCapitalize="none" placeholder={provider ? "输入模型 ID" : "例如 gpt-4o"}
              placeholderTextColor={theme.colors.foregroundMuted}
              style={inputStyle} onChangeText={(model) => updateRow(id, { model }, hasCatalog)} />
          </SettingsRow>}
          <SettingsSelect label="推理档" value={target.effort} disabled={saving}
            options={effortOptions}
            onValueChange={(effort) => updateRow(id, { effort })} />
          <SettingsRow label="会话 Provider" hint="留空时按后端匹配 antigravity、codex 或 openai。">
            <TextInput accessibilityLabel="会话 Provider" value={target.sessionProvider} editable={!saving} maxLength={64}
              autoCapitalize="none" style={inputStyle} onChangeText={(sessionProvider) => updateRow(id, { sessionProvider })} />
          </SettingsRow>
          <View style={{ padding: 8, alignItems: "flex-start" }}>
            <Button theme={theme} label="移除目标" disabled={saving}
              onPress={() => setDraft((current) => ({ ...current, rows: current.rows.filter((row) => row.id !== id) }))} />
          </View>
        </SettingsCard>;
      })}
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
        <Button theme={theme} label="添加目标" disabled={saving || draft.rows.length >= 32}
          onPress={() => {
            const id = nextRowId;
            setNextRowId((value) => value + 1);
            setDraft((current) => ({
              ...current,
              rows: [...current.rows, {
                id,
                target: pickNextTarget(catalog, current.rows.map((row) => row.target)),
                custom: false,
              }],
            }));
          }} />
        <Button theme={theme} label="保存设置" busy={saving} disabled={saving} onPress={() => void onSave()} />
      </View>
      {error && <Notice theme={theme} tone="danger" message={error} />}
    </SettingsSection>
  </>;
}
