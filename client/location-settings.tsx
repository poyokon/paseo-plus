import { SettingsPage } from "./ui/settings-page";
import { Button, Notice, row } from "./ui/primitives";
import { fieldStyle } from "./ui/tokens";
import { useState } from "react";
import type { RpcOutput } from "@getpaseo/plugin";
import { type PluginSurfaceProps, useRpc } from "@getpaseo/plugin/client";
import { SettingsCard, SettingsSection, TextInput } from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Text, View } from "react-native";
import { locationPath, readLocation, writeLocation } from "../shared/location";

type Location = RpcOutput<typeof readLocation>;
type Theme = PluginSurfaceProps["theme"];
type Layout = PluginSurfaceProps["layout"];

export function LocationSettings({ host, theme, layout }: PluginSurfaceProps) {
  const read = useRpc(readLocation);
  const write = useRpc(writeLocation);
  const queries = useQueryClient();
  const key = ["paseo-plus", "worktree-location", host.id];
  const location = useQuery({
    queryKey: key,
    queryFn: () => read({}),
    retry: false,
    refetchOnWindowFocus: false,
  });
  const save = useMutation({
    mutationFn: (root: string | null) => write({ root }),
    onMutate: () => queries.cancelQueries({ queryKey: key }),
    onSuccess: (saved) => queries.setQueryData<Location>(key, {
      root: saved.root,
      defaultRoot: saved.defaultRoot,
    }),
  });

  return (
    <SettingsPage theme={theme} layout={layout}>
    <SettingsSection title="新建工作树的默认目录">
      {location.data ? (
        <LocationForm
          key={location.data.root ?? ""}
          location={location.data}
          saving={save.isPending}
          error={save.error?.message}
          theme={theme}
          layout={layout}
          save={(root) => save.mutate(root)}
        />
      ) : location.isError ? (
        <Notice theme={theme} tone="danger" message={`读取目录失败 · ${location.error.message}`}>
          <Button theme={theme} label="重试" onPress={() => void location.refetch()} />
        </Notice>
      ) : (
        <Notice theme={theme} message="正在读取目录…" />
      )}
      <Text style={{ color: theme.colors.foregroundMuted, marginTop: 12 }} accessibilityLiveRegion="polite">
        {save.data?.changed ? "已保存。重启 Paseo daemon 后生效。" : "保存后需重启 Paseo daemon。"}
        {" 此设置适用于新建的 worktree。"}
      </Text>
    </SettingsSection>
    </SettingsPage>
  );
}

function LocationForm({ location, saving, error, theme, layout, save }: {
  location: Location;
  saving: boolean;
  error?: string;
  theme: Theme;
  layout: Layout;
  save: (root: string | null) => void;
}) {
  const [draft, setDraft] = useState(location.root ?? "");
  const parsed = locationPath.safeParse(draft);
  const canSave = parsed.success && parsed.data !== location.root;
  const inputError = draft.trim() && !parsed.success ? "请输入有效的目录路径。" : error;

  return (
    <SettingsCard>
      <View
        style={{
          paddingHorizontal: layout.compact ? 14 : 16,
          paddingVertical: layout.compact ? 12 : 14,
          gap: 10,
        }}
      >
        <View style={{ gap: 4 }}>
          <Text style={{ color: theme.colors.foreground, fontSize: 14, fontWeight: "500", lineHeight: 20 }}>
            目录路径
          </Text>
          <Text style={{ color: theme.colors.foregroundMuted, fontSize: 12, lineHeight: 18 }}>
            {`系统默认目录为 ${location.defaultRoot}。相对路径以 Paseo 主目录为起点。`}
          </Text>
        </View>
        <TextInput
          accessibilityLabel="目录路径"
          value={draft}
          onChangeText={setDraft}
          placeholder={location.defaultRoot}
          placeholderTextColor={theme.colors.foregroundMuted}
          editable={!saving}
          autoCapitalize="none"
          autoCorrect={false}
          spellCheck={false}
          returnKeyType="done"
          onSubmitEditing={() => {
            if (!saving && canSave) save(parsed.data);
          }}
          style={{
            ...fieldStyle(theme), width: "100%",
            borderColor: inputError ? theme.colors.statusDanger : theme.colors.border,
            opacity: saving ? 0.6 : 1,
          }}
        />
        {inputError ? (
          <Text
            style={{ color: theme.colors.statusDanger, fontSize: 12, lineHeight: 18 }}
            accessibilityLiveRegion="polite"
          >
            {inputError}
          </Text>
        ) : null}
      </View>
      <View style={{ ...row, paddingHorizontal: 16, paddingBottom: 12 }}>
        <Button theme={theme} label="恢复默认目录" disabled={saving || location.root === null}
          onPress={() => save(null)} />
        <Button theme={theme} variant="primary" label={saving ? "保存中…" : "保存"}
          disabled={saving || !canSave} onPress={() => { if (canSave) save(parsed.data); }} />
      </View>
    </SettingsCard>
  );
}
