import { useState } from "react";
import type { RpcOutput } from "@getpaseo/plugin";
import { type PluginSurfaceProps, useRpc } from "@getpaseo/plugin/client";
import { SettingsAction, SettingsCard, SettingsSection, TextInput } from "@getpaseo/plugin/client/ui";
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
    <SettingsSection title="新建 worktree 的默认目录">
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
        <SettingsCard>
          <SettingsAction label="读取目录失败" error={location.error.message}
            actionLabel="重试" onPress={() => { void location.refetch(); }} />
        </SettingsCard>
      ) : (
        <Text style={{ color: theme.colors.foregroundMuted }} accessibilityLiveRegion="polite">
          正在读取目录…
        </Text>
      )}
      <Text style={{ color: theme.colors.foregroundMuted, marginTop: 12 }} accessibilityLiveRegion="polite">
        {save.data?.changed ? "已保存。重启 Paseo daemon 后生效。" : "保存后需重启 Paseo daemon。"}
        {" 此设置适用于新建的 worktree。"}
      </Text>
    </SettingsSection>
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
            width: "100%",
            paddingHorizontal: 12,
            paddingVertical: 9,
            borderRadius: 8,
            borderWidth: 1,
            borderColor: inputError ? theme.colors.statusDanger : theme.colors.border,
            backgroundColor: theme.colors.surface2,
            color: theme.colors.foreground,
            fontSize: 13,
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
      <SettingsAction
        label="保存自定义路径"
        actionLabel={saving ? "正在保存…" : "保存"}
        disabled={saving || !canSave}
        onPress={() => { if (canSave) save(parsed.data); }}
      />
      <SettingsAction
        label="使用系统默认目录"
        actionLabel="恢复默认"
        disabled={saving || location.root === null}
        onPress={() => save(null)}
      />
    </SettingsCard>
  );
}
