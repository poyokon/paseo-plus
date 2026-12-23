import type { PluginTheme } from "@getpaseo/plugin";
import { usePaseo } from "@getpaseo/plugin/client";
import { Icon, ScrollView, TextInput } from "@getpaseo/plugin/client/ui";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { Modal, Pressable, Text, View, useWindowDimensions } from "react-native";
import { fieldStyle } from "../ui/tokens";
import { Button, row } from "../ui/primitives";
import { RuntimeFields, matchesCatalogModel, useBotRuntimeCatalog, useProviderModels } from "./bot-editor-modal";
import { normalizeProviderId, transitionBotRuntime, type BotRuntime } from "./model";
import { Option, Options } from "./Options";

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

function ModelGroup({ theme, hostId, provider, active, query, value, sameProviderDisabled, onSelect }: PickerProps & {
  provider: string; active: boolean; query: string;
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
    [provider, model.label, model.id, ...model.aliases ?? []].some(name => name.toLowerCase().includes(query)));
  const muted = { fontSize: 13, padding: 10, color: theme.colors.foregroundMuted };
  if (!matches.length && query && !active) return null;
  return <>
    <Text style={muted}>{provider} · {models.isPending ? "加载中…" : matches.length + " 个模型"}</Text>
    {models.isError && <Button theme={theme} label="重试模型目录" onPress={() => void models.refetch()} />}
    {matches.map(model => {
      const selected = same && matchesCatalogModel(model, value.model);
      return <Option key={model.id} theme={theme} label={model.label} selected={selected}
        disabled={same ? sameProviderDisabled : modes.isFetching}
        onPress={() => onSelect(selected ? value : transitionBotRuntime(value, {
          provider, model: model.id, thinkingOptionId: model.defaultThinkingOptionId,
          allowedThinkingOptionIds: model.thinkingOptions?.map(option => option.id) ?? [],
          modes: modes.data,
        }))} />;
    })}
  </>;
}

export function TopicModelPicker(props: PickerProps) {
  const { theme, hostId, value, disabled, label } = props;
  const { colors } = theme;
  const { width, height } = useWindowDimensions();
  const compact = width < 600;
  const catalog = useBotRuntimeCatalog(hostId, value.provider, false);
  const { providers, matchedProvider, models, modelsQuery, providersQuery } = catalog;
  const [settings, showSettings] = useState(false);
  const [browse, setBrowse] = useState<string>();
  const [search, setSearch] = useState("");
  const active = browse && providers.includes(browse) ? browse : matchedProvider ?? providers[0];
  const close = () => { setBrowse(undefined); setSearch(""); };
  const model = models.find(model => matchesCatalogModel(model, value.model));
  const modelLabel = model?.label ?? value.model;
  const provider = normalizeProviderId(value.provider);
  const failed = providersQuery.isError ? providersQuery : modelsQuery.isError ? modelsQuery : null;
  return <>
    <View style={{ ...row, flexShrink: 1, minWidth: 0, gap: 4 }}>
    <Pressable accessibilityRole="button" accessibilityLabel={label} accessibilityHint={modelLabel}
      accessibilityState={{ expanded: !!browse }} disabled={disabled || !providers.length}
      onPress={() => setBrowse(active)}
      style={{ ...row, flexShrink: 1, maxWidth: compact ? 178 : 280, minWidth: 72, minHeight: 36, paddingHorizontal: 8,
        flexWrap: "nowrap", gap: 4, borderRadius: 8, backgroundColor: colors.surface2 }}>
      <Text numberOfLines={1} style={{ flexShrink: 1, fontSize: 12, color: colors.foreground }}>{provider} · {modelLabel}</Text>
      {!!providers.length && <Icon name="ChevronDown" size={14} color={colors.foregroundMuted} />}
    </Pressable>
    {failed && !browse && <Button theme={theme} variant="ghost" label="重试模型目录" onPress={() => void failed.refetch()} />}
    <Button theme={theme} variant="ghost" size="sm" icon="SlidersHorizontal" label="配置"
      accessibilityLabel="思考与权限设置" disabled={disabled || props.sameProviderDisabled} onPress={() => showSettings(true)} />
    </View>
    {settings && !disabled && <Options theme={theme} title="思考与权限设置" close={() => showSettings(false)}>
      <View style={{ padding: 12, gap: 12 }}>
        <Text style={{ color: colors.foregroundMuted }}>{provider} · {modelLabel}</Text>
        <RuntimeFields theme={theme} hostId={hostId} value={value} live={props.live}
          thinkingOptions={model?.thinkingOptions ?? []} disabled={props.sameProviderDisabled}
          onChange={next => { if (props.live) showSettings(false); props.onSelect(next); }} />
        <Button theme={theme} label="完成" onPress={() => showSettings(false)} />
      </View>
    </Options>}
    {!!browse && !disabled && <Modal transparent visible onRequestClose={close}>
      <View style={{ flex: 1, alignItems: "center", justifyContent: compact ? "flex-end" : "center" }}>
        <Pressable accessibilityRole="button" accessibilityLabel="关闭模型选择" onPress={close}
          style={{ position: "absolute", inset: 0, backgroundColor: "rgba(0,0,0,0.32)" }} />
        <View accessibilityViewIsModal style={{ width: "100%", maxWidth: compact ? width : Math.min(660, width - 32),
          height: Math.min(520, height * 0.82), borderRadius: 16, borderWidth: 1, borderColor: colors.border,
          backgroundColor: colors.surface0, padding: 14, paddingBottom: compact ? 24 : 14, gap: 10 }}>
          <View style={{ ...row, justifyContent: "space-between" }}>
            <Text accessibilityRole="header" style={{ fontSize: 16, fontWeight: "600", color: colors.foreground }}>{label}</Text>
            <Button theme={theme} variant="ghost" icon="X" label="" accessibilityLabel="关闭" onPress={close} />
          </View>
          <TextInput accessibilityLabel="搜索服务商或模型" placeholder="搜索服务商或模型" value={search}
            placeholderTextColor={colors.foregroundMuted} onChangeText={setSearch} style={fieldStyle(theme)} />
          <View style={{ flex: 1, minHeight: 0, flexDirection: compact ? "column" : "row", gap: 10 }}>
            <ScrollView horizontal={compact} keyboardShouldPersistTaps="handled"
              style={{ flexGrow: 0, width: compact ? "100%" : 190, maxHeight: compact ? 54 : undefined }}>
              {providers.map(id => <View key={id} style={{ minWidth: compact ? 108 : undefined }}>
                <Option theme={theme} label={id} selected={active === id && !search.trim()}
                  onPress={() => { setBrowse(id); setSearch(""); }} />
              </View>)}
            </ScrollView>
            <View style={{ backgroundColor: colors.border, width: compact ? "100%" : 1, height: compact ? 1 : "100%" }} />
            <ScrollView style={{ flex: 1, minWidth: 0 }} keyboardShouldPersistTaps="handled">
              {providers.map(id => <ModelGroup key={id} {...props} provider={id} active={active === id}
                query={search.trim().toLowerCase()} onSelect={next => { close(); if (next !== value) props.onSelect(next); }} />)}
            </ScrollView>
          </View>
        </View>
      </View>
    </Modal>}
  </>;
}
