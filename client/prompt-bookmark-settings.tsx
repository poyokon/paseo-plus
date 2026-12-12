import { useState } from "react";
import type { PluginSurfaceProps } from "@getpaseo/plugin/client";
import {
  SettingsAction,
  SettingsCard,
  SettingsInput,
  SettingsRow,
  SettingsSection,
  TextInput,
} from "@getpaseo/plugin/client/ui";
import { Text, View } from "react-native";
import type { PromptBookmark } from "../shared/prompt-bookmarks";
import {
  type ReadyBookmarkStore,
  savePromptBookmark,
  usePromptBookmarks,
} from "./prompt-bookmark-store";

type Theme = PluginSurfaceProps["theme"];

export function PromptBookmarkSettings({ theme }: PluginSurfaceProps) {
  const store = usePromptBookmarks();
  const [editing, setEditing] = useState<PromptBookmark | null | undefined>(undefined);

  return (
    <SettingsSection title="常用提示词">
      {store.status === "loading" ? (
        <Text style={{ color: theme.colors.foregroundMuted }}>正在读取提示词…</Text>
      ) : store.status !== "ready" ? (
        <SettingsCard>
          <SettingsAction
            label="读取提示词失败"
            error={store.error}
            actionLabel="重试"
            onPress={() => {
              void store.reload();
            }}
          />
        </SettingsCard>
      ) : editing === undefined ? (
        <SettingsCard>
          <SettingsRow
            label="存储位置"
            hint={`${store.path}（独立保存，卸载或重装插件不会删除）`}
          />
          <SettingsAction
            label="收藏提示词片段"
            actionLabel="新增提示词"
            onPress={() => setEditing(null)}
          />
          {store.bookmarks.map((bookmark) => (
            <SettingsAction
              key={bookmark.id}
              label={bookmark.title}
              actionLabel="编辑"
              onPress={() => setEditing(bookmark)}
            />
          ))}
        </SettingsCard>
      ) : (
        <BookmarkEditor
          key={editing?.id ?? "new"}
          original={editing}
          store={store}
          theme={theme}
          close={() => setEditing(undefined)}
        />
      )}
    </SettingsSection>
  );
}

function BookmarkEditor({
  original,
  store,
  theme,
  close,
}: {
  original: PromptBookmark | null;
  store: ReadyBookmarkStore;
  theme: Theme;
  close: () => void;
}) {
  const [title, setTitle] = useState(original?.title ?? "");
  const [text, setText] = useState(original?.text ?? "");
  const [error, setError] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);

  async function save(remove = false) {
    setError(null);
    const result = await savePromptBookmark({ store, original, title, text, remove });
    if (result.ok) {
      close();
      return;
    }
    if (result.error) setError(result.error);
  }

  return (
    <SettingsCard>
      <SettingsInput
        label="提示词名称"
        initialValue={title}
        onChangeText={setTitle}
        disabled={store.saving}
      />
      <View style={{ padding: 12, gap: 8 }}>
        <Text style={{ color: theme.colors.foreground }}>提示词内容</Text>
        <TextInput
          accessibilityLabel="提示词内容"
          multiline
          editable={!store.saving}
          value={text}
          onChangeText={setText}
          style={{
            minHeight: 104,
            padding: 10,
            borderRadius: 8,
            borderWidth: 1,
            borderColor: theme.colors.border,
            backgroundColor: theme.colors.surface1,
            color: theme.colors.foreground,
            textAlignVertical: "top",
          }}
        />
      </View>
      <SettingsAction
        label={original ? "编辑提示词" : "新增提示词"}
        actionLabel="保存提示词"
        error={error ?? store.saveError}
        disabled={store.saving}
        onPress={() => {
          void save();
        }}
      />
      {original ? (
        <SettingsAction
          label="移除此提示词"
          actionLabel={confirmDelete ? "确认删除" : "删除提示词"}
          disabled={store.saving}
          onPress={() => {
            if (confirmDelete) void save(true);
            else setConfirmDelete(true);
          }}
        />
      ) : null}
      <SettingsAction
        label="返回提示词列表"
        actionLabel="取消"
        disabled={store.saving}
        onPress={close}
      />
    </SettingsCard>
  );
}
