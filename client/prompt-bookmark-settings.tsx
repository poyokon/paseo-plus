import { SettingsPage, SettingsFeedback } from "./ui/settings-page";
import { Button, Notice, row } from "./ui/primitives";
import { fieldStyle } from "./ui/tokens";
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

export function PromptBookmarkSettings({ host, theme, layout }: PluginSurfaceProps) {
  return <PromptBookmarkSettingsBody key={host.id} hostId={host.id} theme={theme} layout={layout} />;
}

function PromptBookmarkSettingsBody({
  hostId,
  theme,
  layout,
}: {
  hostId: string;
  theme: Theme;
  layout: PluginSurfaceProps["layout"];
}) {
  const store = usePromptBookmarks(hostId);
  const [editing, setEditing] = useState<PromptBookmark | null | undefined>(undefined);

  return (
    <SettingsPage theme={theme} layout={layout}>
    <SettingsSection title="常用提示词">
      {store.status !== "ready" ? <SettingsFeedback theme={theme} source={store} /> : editing === undefined ? (
        <SettingsCard>
          {store.bookmarks.length === 0 && <SettingsRow label="暂无提示词" hint="新增后可在会话输入区快速插入。" />}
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
    </SettingsPage>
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
        onChangeText={value => { setTitle(value); setConfirmDelete(false); }}
        disabled={store.saving}
      />
      <View style={{ padding: 12, gap: 8 }}>
        <Text style={{ color: theme.colors.foreground }}>提示词内容</Text>
        <TextInput
          accessibilityLabel="提示词内容"
          multiline
          editable={!store.saving}
          value={text}
          onChangeText={value => { setText(value); setConfirmDelete(false); }}
          style={{
            ...fieldStyle(theme), minHeight: 104,
            textAlignVertical: "top",
          }}
        />
      </View>
      {(error || store.saveError) && <Notice theme={theme} tone="danger" message={error ?? store.saveError ?? ""} />}
      <View style={{ ...row, padding: 12 }}>
        {original && <Button theme={theme} variant="danger" label={confirmDelete ? "确认删除" : "删除提示词"}
          disabled={store.saving} onPress={() => confirmDelete ? void save(true) : setConfirmDelete(true)} />}
        <Button theme={theme} label="取消" disabled={store.saving} onPress={close} />
        <Button theme={theme} label="保存提示词" variant="primary" disabled={store.saving} onPress={() => void save()} />
      </View>
    </SettingsCard>
  );
}
