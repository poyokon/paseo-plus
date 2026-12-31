import {
  type ComposerPillItemProps,
  type ComposerPillPopoverProps,
  focusComposerWithFallback,
  getDeclarativeComposerPillApi,
} from "./ui/composer-pill-compat";
import { Button, Notice, SearchField, SectionHeader, row } from "./ui/primitives";
import { fieldStyle, font, popoverSize, space } from "./ui/tokens";
import { useMemo, useState } from "react";
import {
  type PluginButtonContentProps,
  type PluginButtonRegistration,
  type PluginClientContext,
  useComposers,
} from "@getpaseo/plugin/client";
import { Icon, Modal, ScrollView, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import { Pressable, Text, View } from "react-native";
import type { PromptBookmark } from "../shared/prompt-bookmarks";
import {
  bookmarkPreview,
  type ReadyBookmarkStore,
  savePromptBookmark,
  usePromptBookmarks,
} from "./prompt-bookmark-store";

type Theme = PluginButtonContentProps["theme"];
type EditorState =
  | { kind: "new"; initialText: string }
  | { kind: "edit"; bookmark: PromptBookmark };

export function registerPromptBookmarkPills(client: PluginClientContext): () => void {
  const declarative = getDeclarativeComposerPillApi(client);
  if (declarative) {
    const { ComposerPill } = declarative;
    function PromptBookmarkPillItem({ openPopover }: ComposerPillItemProps) {
      return (
        <ComposerPill
          icon="Bookmark"
          label="提示词"
          title="常用提示词"
          onPress={() => openPopover(PromptBookmarkDeclarativePopover)}
        />
      );
    }
    return declarative.addComposerPillItem({
      id: "prompt-bookmarks",
      title: "提示词",
      Component: PromptBookmarkPillItem,
    });
  }

  const pills = new Map<string, { workspaceId: string; registration: PluginButtonRegistration }>();
  let stopped = false;
  let detachListener: (() => void) | undefined;
  let releaseSubscription: (() => Promise<void>) | undefined;
  const lifetime = new AbortController();

  const removePill = (agentId: string) => {
    const existing = pills.get(agentId);
    if (!existing) return;
    existing.registration.remove();
    pills.delete(agentId);
  };

  const ensurePill = (agent: { id: string; workspaceId?: string | null }) => {
    if (stopped || !agent.workspaceId) {
      removePill(agent.id);
      return;
    }
    const existing = pills.get(agent.id);
    if (existing?.workspaceId === agent.workspaceId) return;
    existing?.registration.remove();
    const registration = client.addComposerPill({
      id: "prompt-bookmarks",
      workspaceId: agent.workspaceId,
      agentId: agent.id,
      button: {
        title: "提示词",
        icon: "Bookmark",
        label: "提示词",
        behavior: {
          kind: "popover",
          Content: PromptBookmarkLegacyPopover,
        },
      },
    });
    pills.set(agent.id, { workspaceId: agent.workspaceId, registration });
  };

  void client.paseo.agents
    .list({ subscribe: {}, signal: lifetime.signal })
    .then(({ subscription }) => {
      if (stopped) {
        void subscription.release();
        return;
      }
      releaseSubscription = () => subscription.release();
      detachListener = subscription.subscribe({
        snapshot: ({ entries }) => {
          const active = new Map<string, string>();
          for (const { agent } of entries) {
            if (agent.workspaceId) active.set(agent.id, agent.workspaceId);
          }
          for (const [agentId, entry] of pills) {
            if (active.get(agentId) !== entry.workspaceId) removePill(agentId);
          }
          for (const { agent } of entries) ensurePill(agent);
        },
        update: (message) => {
          if (message.type !== "agent_update") return;
          const update = message.payload;
          if (update.kind === "remove") removePill(update.agentId);
          else ensurePill(update.agent);
        },
      });
    })
    .catch((error) => {
      if (!stopped) console.error("Prompt bookmark pill observation failed", error);
    });

  return () => {
    stopped = true;
    lifetime.abort();
    detachListener?.();
    detachListener = undefined;
    const release = releaseSubscription;
    releaseSubscription = undefined;
    if (release) void release();
    for (const { registration } of pills.values()) registration.remove();
    pills.clear();
  };
}

function PromptBookmarkDeclarativePopover(props: ComposerPillPopoverProps) {
  return (
    <PromptBookmarkPopoverBody
      key={props.host.id}
      hostId={props.host.id}
      agentId={props.agentId ?? null}
      theme={props.theme}
      layout={props.layout}
      close={props.close}
    />
  );
}

function PromptBookmarkLegacyPopover(props: PluginButtonContentProps) {
  return (
    <PromptBookmarkPopoverBody
      key={props.host.id}
      hostId={props.host.id}
      agentId={props.context === "agent" ? props.agentId : null}
      theme={props.theme}
      layout={props.layout}
      close={props.close}
    />
  );
}

function PromptBookmarkPopoverBody({
  hostId,
  agentId,
  theme,
  layout,
  close,
}: {
  hostId: string;
  agentId: string | null;
  theme: Theme;
  layout: PluginButtonContentProps["layout"];
  close: () => void;
}) {
  const selector = useMemo(
    () => (agentId ? { agentId } : { focused: true as const }),
    [agentId],
  );
  const [composer] = useComposers(selector);
  const store = usePromptBookmarks(hostId);
  const toast = useToast();
  const [query, setQuery] = useState("");
  const [editor, setEditor] = useState<EditorState | null>(null);

  const currentPrompt = composer?.prompt ?? "";

  const styles = useMemo(
    () => ({
      root: {
        gap: space.md,
        padding: space.md,
        ...popoverSize(layout.compact),
        maxHeight: layout.compact ? undefined : 430,
        flexShrink: 1,
        minHeight: 0,
      },
      scroll: {
        flexShrink: 1,
        minHeight: 0,
        maxHeight: layout.compact ? 260 : undefined,
      },
      list: { gap: space.sm },
      itemCard: {
        flexDirection: "row" as const, alignItems: "center" as const,
        gap: space.sm, padding: space.md, borderRadius: 8, backgroundColor: theme.colors.surface1,
      },
      itemMain: {
        flex: 1,
        gap: 2,
      },
      itemTitle: {
        color: theme.colors.foreground,
        fontSize: font.body,
        fontWeight: "600" as const,
      },
      itemPreview: {
        color: theme.colors.foregroundMuted,
        fontSize: 12,
      },
    }),
    [theme, layout.compact],
  );

  if (store.status !== "ready") {
    return <View style={styles.root}>
      {store.status === "loading" ? <Notice theme={theme} message="正在读取提示词…" /> :
        <Notice theme={theme} message={store.error} tone="danger">
          <Button theme={theme} label="重试" onPress={() => void store.reload()} />
        </Notice>}
    </View>;
  }

  const needle = query.trim().toLowerCase();
  const bookmarks = store.bookmarks;
  const filtered = needle
    ? bookmarks.filter(
        ({ title, text }) =>
          title.toLowerCase().includes(needle) || text.toLowerCase().includes(needle),
      )
    : bookmarks;

  function insertBookmark(bookmark: PromptBookmark) {
    if (!composer) {
      toast.error("当前会话输入框不可用。");
      return;
    }
    composer.insertText(bookmark.text);
    close();
    void focusComposerWithFallback({
      composer,
      fallbackText: bookmark.text,
      toast,
    });
  }

  return (
    <View style={styles.root}>
      <SectionHeader theme={theme} title="常用提示词">
        <Button theme={theme} variant="primary" size="sm" label="新增" icon="Plus"
          accessibilityLabel="新增提示词" onPress={() => setEditor({ kind: "new", initialText: "" })} />
      </SectionHeader>
      <SearchField theme={theme} accessibilityLabel="搜索提示词" placeholder="搜索名称或内容"
        value={query} onChangeText={setQuery} />
      {currentPrompt.trim().length > 0 && <Button theme={theme} label="收藏当前输入" icon="BookmarkPlus"
        onPress={() => setEditor({ kind: "new", initialText: currentPrompt })} />}
      {filtered.length === 0 ? (
        <Notice theme={theme} message={bookmarks.length ? "没有匹配的提示词。" : "还没有提示词，点击新增即可收藏。"} />
      ) : (
        <ScrollView keyboardShouldPersistTaps="handled" style={styles.scroll}
          contentContainerStyle={styles.list}>
          {filtered.map((bookmark) => (
            <View key={bookmark.id} style={styles.itemCard}>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={`插入提示词：${bookmark.title}`}
                onPress={() => insertBookmark(bookmark)}
                style={styles.itemMain}
              >
                <Text numberOfLines={1} style={styles.itemTitle}>
                  {bookmark.title}
                </Text>
                <Text numberOfLines={2} style={styles.itemPreview}>
                  {bookmarkPreview(bookmark.text)}
                </Text>
              </Pressable>
              <Button theme={theme} label="编辑" size="sm" accessibilityLabel={`编辑提示词：${bookmark.title}`}
                onPress={() => setEditor({ kind: "edit", bookmark })} />
            </View>
          ))}
        </ScrollView>
      )}

      <Modal
        title={editor?.kind === "edit" ? "编辑提示词" : "新增提示词"}
        icon={<Icon name="Bookmark" size={18} color={theme.colors.foregroundMuted} />}
        open={editor !== null}
        onOpenChange={(open) => {
          if (!open && !store.saving) setEditor(null);
        }}
      >
        <Modal.Content>
          {editor ? (
            <ModalBookmarkEditor
              key={editor.kind === "edit" ? `${hostId}:${editor.bookmark.id}` : `${hostId}:new:${editor.initialText.length}`}
              original={editor.kind === "edit" ? editor.bookmark : null}
              initialText={editor.kind === "new" ? editor.initialText : undefined}
              currentPrompt={currentPrompt}
              store={store}
              theme={theme}
              onClose={() => setEditor(null)}
            />
          ) : null}
        </Modal.Content>
      </Modal>
    </View>
  );
}

function ModalBookmarkEditor({
  original,
  initialText,
  currentPrompt,
  store,
  theme,
  onClose,
}: {
  original: PromptBookmark | null;
  initialText?: string;
  currentPrompt: string;
  store: ReadyBookmarkStore;
  theme: Theme;
  onClose: () => void;
}) {
  const [title, setTitle] = useState(original?.title ?? "");
  const [text, setText] = useState(original?.text ?? initialText ?? "");
  const [error, setError] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);

  const styles = useMemo(
    () => ({
      root: { gap: 14, width: "100%" as const },
      field: { gap: 6 },
      labelRow: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        justifyContent: "space-between" as const,
      },
      label: {
        color: theme.colors.foreground,
        fontSize: font.body,
        fontWeight: "500" as const,
      },
      linkBtn: {
        paddingHorizontal: 6,
        paddingVertical: 2,
      },
      linkText: {
        color: theme.colors.foregroundMuted,
        fontSize: 12,
      },
      input: fieldStyle(theme),
      textarea: {
        ...fieldStyle(theme), minHeight: 140, maxHeight: 320, lineHeight: 21, textAlignVertical: "top" as const,
      },
      pathHint: {
        color: theme.colors.foregroundMuted,
        fontSize: 12,
      },
    }),
    [theme],
  );

  async function submit(remove = false) {
    setError(null);
    const result = await savePromptBookmark({ store, original, title, text, remove });
    if (result.ok) {
      onClose();
      return;
    }
    if (result.error) setError(result.error);
  }

  const displayError = error ?? store.saveError;
  const canFillFromPrompt = !original && currentPrompt.trim().length > 0 && text !== currentPrompt;

  return (
    <View style={styles.root}>
      <View style={styles.field}>
        <Text style={styles.label}>提示词名称</Text>
        <TextInput
          accessibilityLabel="提示词名称"
          placeholder="例如：代码审查清单"
          placeholderTextColor={theme.colors.foregroundMuted}
          editable={!store.saving}
          maxLength={80}
          value={title}
          onChangeText={(value) => {
            setTitle(value);
            setConfirmDelete(false);
          }}
          style={styles.input}
        />
      </View>

      <View style={styles.field}>
        <View style={styles.labelRow}>
          <Text style={styles.label}>提示词内容</Text>
          {canFillFromPrompt ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="填入当前输入框内容"
              disabled={store.saving}
              onPress={() => setText(currentPrompt)}
              style={styles.linkBtn}
            >
              <Text style={styles.linkText}>填入当前输入</Text>
            </Pressable>
          ) : null}
        </View>
        <TextInput
          accessibilityLabel="提示词内容"
          placeholder="粘贴或输入常用提示词…"
          placeholderTextColor={theme.colors.foregroundMuted}
          multiline
          editable={!store.saving}
          value={text}
          onChangeText={(value) => {
            setText(value);
            setConfirmDelete(false);
          }}
          style={styles.textarea}
        />
        <Text style={styles.pathHint}>保存位置：{store.path}</Text>
      </View>

      {displayError && <Notice theme={theme} tone="danger" message={displayError} />}
      <View style={{ ...row, justifyContent: "flex-end" }}>
        {original && <Button theme={theme} variant="danger" label={confirmDelete ? "确认删除" : "删除"}
          disabled={store.saving} onPress={() => confirmDelete ? void submit(true) : setConfirmDelete(true)} />}
        <Button theme={theme} label="取消" disabled={store.saving} onPress={onClose} />
        <Button theme={theme} variant="primary" label={store.saving ? "保存中…" : "保存"}
          disabled={store.saving} onPress={() => void submit()} />
      </View>
    </View>
  );
}
