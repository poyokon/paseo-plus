import { useState } from "react";
import type { RpcOutput } from "@getpaseo/plugin";
import { type PluginSurfaceProps, useRpc } from "@getpaseo/plugin/client";
import { TextInput } from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Text, View } from "react-native";
import { locationPath, readLocation, writeLocation } from "../../shared/location";
import { Button, Card, Notice, row } from "../ui/primitives";
import { createUiTokens, fieldStyle, font, space } from "../ui/tokens";

type Location = RpcOutput<typeof readLocation>;
type Theme = PluginSurfaceProps["theme"];

export function LocationSettingsCard({ host, theme }: Pick<PluginSurfaceProps, "host" | "theme">) {
  const read = useRpc(readLocation);
  const write = useRpc(writeLocation);
  const queries = useQueryClient();
  const t = createUiTokens(theme);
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
    <Card theme={theme}>
      <Text style={{ color: t.foreground, fontSize: font.body, fontWeight: "700" }}>
        新建工作树的默认目录
      </Text>
      {location.data ? (
        <LocationForm
          key={location.data.root ?? ""}
          location={location.data}
          saving={save.isPending}
          error={save.error?.message}
          theme={theme}
          save={(root) => save.mutate(root)}
        />
      ) : location.isError ? (
        <Notice theme={theme} tone="danger" message={`读取目录失败 · ${location.error.message}`}>
          <Button theme={theme} size="sm" label="重试" onPress={() => void location.refetch()} />
        </Notice>
      ) : (
        <Notice theme={theme} message="正在读取目录…" />
      )}
      <Text style={{ color: t.muted, fontSize: font.small }} accessibilityLiveRegion="polite">
        {save.data?.changed ? "已保存。重启 Paseo daemon 后生效。" : "保存后需重启 Paseo daemon。"}
        {" 此设置适用于新建的 worktree。"}
      </Text>
    </Card>
  );
}

function LocationForm({ location, saving, error, theme, save }: {
  location: Location;
  saving: boolean;
  error?: string;
  theme: Theme;
  save: (root: string | null) => void;
}) {
  const [draft, setDraft] = useState(location.root ?? "");
  const parsed = locationPath.safeParse(draft);
  const canSave = parsed.success && parsed.data !== location.root;
  const inputError = draft.trim() && !parsed.success ? "请输入有效的目录路径。" : error;

  return (
    <View style={{ gap: space.sm }}>
      <Text style={{ color: theme.colors.foregroundMuted, fontSize: font.small, lineHeight: 18 }}>
        {`系统默认目录为 ${location.defaultRoot}。相对路径以 Paseo 主目录为起点。`}
      </Text>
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
          ...fieldStyle(theme),
          width: "100%",
          borderColor: inputError ? theme.colors.statusDanger : theme.colors.border,
          opacity: saving ? 0.6 : 1,
        }}
      />
      {inputError ? (
        <Text
          style={{ color: theme.colors.statusDanger, fontSize: font.small, lineHeight: 18 }}
          accessibilityLiveRegion="polite"
        >
          {inputError}
        </Text>
      ) : null}
      <View style={row}>
        <Button
          theme={theme}
          size="sm"
          label="恢复默认目录"
          disabled={saving || location.root === null}
          onPress={() => save(null)}
        />
        <Button
          theme={theme}
          size="sm"
          variant="primary"
          label={saving ? "保存中…" : "保存"}
          disabled={saving || !canSave}
          onPress={() => { if (canSave) save(parsed.data); }}
        />
      </View>
    </View>
  );
}
