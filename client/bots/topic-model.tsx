import type { PluginTheme } from "@getpaseo/plugin";
import { usePaseo } from "@getpaseo/plugin/client";
import { Icon, ProviderIcon, ScrollView, TextInput } from "@getpaseo/plugin/client/ui";
import { useQuery } from "@tanstack/react-query";
import { useLayoutEffect, useRef, useState, type ReactNode, type Ref } from "react";
import { Pressable, Text, View, useWindowDimensions } from "react-native";
import { fieldStyle } from "../ui/tokens";
import { Button, row } from "../ui/primitives";
import { useRuntimeOptions, matchesCatalogModel, useBotRuntimeCatalog, useProviderInfo, useProviderModels } from "./bot-editor-modal";
import { normalizeProviderId, transitionBotRuntime, type BotRuntime } from "./model";
import { nativeTokens, useHover } from "./native";
import { Option, ToolbarPopover } from "./Options";

type PickerProps = {
  theme: PluginTheme;
  hostId: string;
  value: BotRuntime;
  label: string;
  disabled: boolean;
  sameProviderDisabled?: boolean;
  live?: import("./chat-stream").ChatState["agent"];
  onSelect(runtime: BotRuntime): void;
};

function CatalogRow({ theme: { colors }, hostId, provider, label, modelId, selected, disabled, onPress }: {
  theme: PluginTheme; hostId: string; provider: string; label: string; modelId?: string;
  selected: boolean; disabled?: boolean; onPress(): void;
}) {
  const { hovered, hoverProps } = useHover();
  return <Pressable accessibilityRole="button" accessibilityLabel={label} accessibilityHint={modelId}
    accessibilityState={{ selected, disabled }} disabled={disabled} onPress={onPress} {...hoverProps}
    style={({ pressed }) => ({ ...row, flexWrap: "nowrap", minHeight: 36, paddingHorizontal: 10, gap: 7,
      opacity: disabled ? 0.5 : 1, backgroundColor: selected ? nativeTokens(colors).surfaceSidebarSelected :
        hovered || pressed ? colors.surface2 : "transparent" })}>
    <ProviderIcon provider={provider} hostId={hostId} size={16} color={selected ? colors.foreground : colors.foregroundMuted} />
    <Text numberOfLines={1} style={{ flex: 1, minWidth: 0, color: colors.foreground, fontSize: 13,
      fontWeight: selected ? "600" : "400" }}>
      {label}
      {modelId && modelId !== label && <Text style={{ color: colors.foregroundMuted, fontWeight: "400", fontSize: 12 }}>
        {"  " + modelId}
      </Text>}
    </Text>
    {selected && modelId && <Icon name="Check" size={15} color={colors.accent} />}
  </Pressable>;
}

function ModelGroup({ theme, hostId, provider, providerLabel, active, query, value, sameProviderDisabled, onSelect }: PickerProps & {
  provider: string; providerLabel: string; active: boolean; query: string;
}) {
  const paseo = usePaseo();
  const models = useProviderModels(hostId, provider);
  const same = normalizeProviderId(provider) === normalizeProviderId(value.provider);
  const modes = useQuery({
    queryKey: ["paseo-plus", "bot-provider-modes", hostId, provider],
    enabled: !same && (active || !!query),
    queryFn: async () => {
      if (typeof paseo.providers.listModes !== "function") return [];
      const result = await paseo.providers.listModes(provider);
      if (result?.error) throw new Error(result.error);
      return result?.modes ?? [];
    },
    retry: false, staleTime: 60_000,
  });
  if (!active && !query) return null;
  const matches = (models.data ?? []).filter(model => !query ||
    [provider, providerLabel, model.label, model.id, ...model.aliases ?? []].some(name => name.toLowerCase().includes(query)));
  const muted = { fontSize: 13, padding: 10, color: theme.colors.foregroundMuted };
  if (!matches.length && query && !active) return null;
  return <>
    <Text numberOfLines={1} style={{ ...muted, fontWeight: "600" }}>{providerLabel}</Text>
    {models.isPending && <Text style={muted}>加载中…</Text>}
    {!models.isPending && !models.isError && !matches.length && <Text style={muted}>{query ? "没有匹配的模型" : "暂无可用模型"}</Text>}
    {models.isError && <Button theme={theme} label="重试模型目录" disabled={models.isFetching} onPress={() => void models.refetch()} />}
    {matches.map(model => {
      const selected = same && matchesCatalogModel(model, value.model);
      return <CatalogRow key={model.id} theme={theme} hostId={hostId} provider={provider} modelId={model.id}
        label={model.label} selected={selected}
        disabled={same ? sameProviderDisabled : modes.isFetching}
        onPress={() => onSelect(selected ? value : transitionBotRuntime(value, {
          provider, model: model.id, thinkingOptionId: model.defaultThinkingOptionId,
          allowedThinkingOptionIds: model.thinkingOptions?.map(option => option.id) ?? [],
          modes: modes.data,
        }))} />;
    })}
  </>;
}

function modeIcon(id?: string, icon?: string) {
  const names = ["Shield", "ShieldPlus", "ShieldAlert", "ShieldEllipsis", "ShieldOff"];
  const official = names.find(name => name.toLowerCase() === icon?.replaceAll("-", "").toLowerCase());
  if (official) return official;
  switch (id) {
    case "full-access": case "bypassPermissions": return "ShieldOff";
    case "acceptEdits": case "auto-edit": return "ShieldPlus";
    case "auto": case "yolo": return "ShieldAlert";
    case "ask": case "plan": return "ShieldEllipsis";
    default: return "Shield";
  }
}

function ToolbarButton({ theme, title, label, icon, disabled, checked, expanded, trigger, onPress }: {
  theme: PluginTheme; title: string; label: string; icon?: ReactNode; disabled?: boolean;
  trigger?: Ref<View>; checked?: boolean; expanded?: boolean; onPress(): void;
}) {
  const { colors } = theme;
  const { hovered, hoverProps } = useHover();
  return <Pressable ref={trigger} accessibilityRole={checked === undefined ? "button" : "switch"} accessibilityLabel={title}
    accessibilityHint={label} accessibilityState={{ expanded, checked, disabled }} aria-checked={checked}
    disabled={disabled} onPress={onPress} {...hoverProps}
    style={({ pressed }) => ({ ...row, flexWrap: "nowrap", gap: 4, borderRadius: 7, paddingHorizontal: 6,
      maxWidth: "100%", minHeight: 34, opacity: disabled ? 0.55 : 1,
      backgroundColor: pressed || hovered || checked || expanded ? colors.surface2 : "transparent" })}>
    {icon}
    <Text numberOfLines={1} style={{ flexShrink: 1, fontSize: 12, maxWidth: 144,
      color: checked ? colors.accent : colors.foreground }}>{label}</Text>
    {checked === undefined && <Icon name="ChevronDown" size={13} color={colors.foregroundMuted} />}
  </Pressable>;
}

function ToolbarMenu({ theme, title, label, icon, disabled, items, selected, onSelect }: {
  theme: PluginTheme; title: string; label: string; icon?: string; disabled?: boolean;
  items: readonly { id: string; label?: string; icon?: string; description?: string }[];
  selected?: string; onSelect(id: string): void;
}) {
  const trigger = useRef<View>(null);
  const [open, setOpen] = useState(false);
  useLayoutEffect(() => { if (disabled) setOpen(false); }, [disabled]);
  const close = () => setOpen(false);
  const select = (id: string) => {
    close();
    if (id !== selected) onSelect(id);
  };
  return <>
    <ToolbarButton theme={theme} trigger={trigger} title={title} label={label} disabled={disabled} expanded={open}
      icon={icon && <Icon name={icon} size={15} color={theme.colors.foregroundMuted} />}
      onPress={() => setOpen(true)} />
    {open && !disabled && <ToolbarPopover theme={theme} title={title} trigger={trigger} close={close}>
      <ScrollView style={{ flexGrow: 0 }} contentContainerStyle={{ padding: 5 }} keyboardShouldPersistTaps="handled">
        {items.map(item => <Option compact key={item.id} theme={theme} label={item.label || item.id}
          icon={item.icon} hint={item.description} selected={item.id === selected} onPress={() => select(item.id)} />)}
      </ScrollView>
    </ToolbarPopover>}
  </>;
}

export function TopicModelPicker(props: PickerProps) {
  const { theme, hostId, value, disabled, label } = props;
  const { colors } = theme;
  const { width } = useWindowDimensions();
  const trigger = useRef<View>(null);
  const compact = width < 600;
  const catalog = useBotRuntimeCatalog(hostId, value.provider, false, { preload: false });
  const { providers, matchedProvider, models, providersQuery } = catalog;
  const { choices, controls, options } = useRuntimeOptions(props);
  const [browse, setBrowse] = useState<string>();
  const open = browse !== undefined;
  const { providerLabel, defaultModeId } = useProviderInfo(hostId, open || (!!choices.length && !value.modeId));
  const [search, setSearch] = useState("");
  const active = browse && providers.includes(browse) ? browse : matchedProvider ?? providers[0];
  const close = () => { setBrowse(undefined); setSearch(""); };
  useLayoutEffect(() => { if (disabled) { setBrowse(undefined); setSearch(""); } }, [disabled]);
  const model = models.find(model => matchesCatalogModel(model, value.model));
  const modelLabel = model?.label ?? value.model;
  const provider = normalizeProviderId(value.provider);
  const locked = disabled || props.sameProviderDisabled;
  const thinking = model?.thinkingOptions ?? [];
  const level = value.thinkingOptionId ?? model?.defaultThinkingOptionId;
  const modes = choices.map(mode => ({ ...mode, icon: modeIcon(mode.id, mode.icon) }));
  const modeId = value.modeId || defaultModeId(provider) || "default";
  const currentMode = modes.find(mode => mode.id === modeId);
  const modeLabel = currentMode?.label || (modeId === "default" ? "Default" : modeId);
  return <>
    <ToolbarButton theme={theme} trigger={trigger} title={label} label={modelLabel} disabled={disabled || (!providers.length && !providersQuery.isError)}
      expanded={open} onPress={() => setBrowse(active ?? "")}
      icon={<ProviderIcon provider={provider} hostId={hostId} size={15} color={colors.foreground} />} />
    {!!thinking.length && <ToolbarMenu theme={theme} title="思考档位" icon="Brain" disabled={locked}
      label={thinking.find(item => item.id === level)?.label ?? level ?? "默认"} items={thinking} selected={level}
      onSelect={thinkingOptionId => props.onSelect({ ...value, thinkingOptionId })} />}
    {!!modes.length && <ToolbarMenu theme={theme} title="审核模式" disabled={locked}
      label={modeLabel} icon={currentMode?.icon ?? modeIcon(modeId)}
      items={modes} selected={currentMode?.id}
      onSelect={modeId => props.onSelect({ ...value, modeId })} />}
    {controls?.map(control => {
      if (control.type === "select" && !control.choices.length) return null;
      const { key, label } = control;
      const current = value.options?.[key] ?? options?.[key] ?? control.defaultValue;
      const set = (next: string | boolean) => props.onSelect({ ...value, options: { ...value.options, [key]: next } });
      return control.type === "toggle"
        ? <ToolbarButton key={key} theme={theme} title={label} label={label} disabled={locked} checked={current === true}
            icon={<Icon name={current === true ? "ToggleRight" : "ToggleLeft"} size={16}
              color={current === true ? colors.accent : colors.foregroundMuted} />} onPress={() => set(current !== true)} />
        : <ToolbarMenu key={key} theme={theme} title={label} disabled={locked}
            label={control.choices.find(item => item.value === current)?.label ?? label}
            selected={typeof current === "string" ? current : undefined} onSelect={set}
            items={control.choices.map(item => ({ id: item.value, label: item.label }))} />;
    })}
    {open && !disabled && <ToolbarPopover theme={theme} title="模型选择" models trigger={trigger} close={close}>
      <View style={{ ...row, flexWrap: "nowrap", paddingHorizontal: 12, borderBottomWidth: 1, borderColor: colors.border }}>
        <Icon name="Search" size={16} color={colors.foregroundMuted} />
        <TextInput accessibilityLabel="搜索服务商或模型" placeholder="搜索服务商或模型…" value={search}
          placeholderTextColor={colors.foregroundMuted} onChangeText={setSearch}
          style={{ ...fieldStyle(theme), flex: 1, minWidth: 0, minHeight: 42, paddingHorizontal: 0, borderWidth: 0,
            backgroundColor: "transparent" }} />
      </View>
      {providersQuery.isError && <Button theme={theme} label="重试模型目录" disabled={providersQuery.isFetching}
        onPress={() => void providersQuery.refetch()} />}
      {!providers.length && !providersQuery.isError && <Text style={{ color: colors.foregroundMuted, padding: 10 }}>
        {providersQuery.isPending ? "加载中…" : "暂无可用服务商"}
      </Text>}
      {!!providers.length && <View style={{ flex: 1, minHeight: 0, flexDirection: "row" }}>
        <ScrollView keyboardShouldPersistTaps="handled" style={{ flexGrow: 0, width: compact ? "36%" : 168 }}>
          {providers.map(id => <CatalogRow key={id} theme={theme} hostId={hostId} provider={id}
            label={providerLabel(id)} selected={active === id && !search.trim()}
            onPress={() => { setBrowse(id); setSearch(""); }} />)}
        </ScrollView>
        <View style={{ backgroundColor: colors.border, width: 1 }} />
        <ScrollView style={{ flex: 1, minWidth: 0 }} keyboardShouldPersistTaps="handled">
          {providers.map(id => <ModelGroup key={id} {...props} provider={id} providerLabel={providerLabel(id)} active={active === id}
            query={search.trim().toLowerCase()} onSelect={next => { close(); if (next !== value) props.onSelect(next); }} />)}
        </ScrollView>
      </View>}
    </ToolbarPopover>}
  </>;
}
