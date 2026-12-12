import { useMemo, useState } from "react";
import {
  type PluginButtonContentProps,
  type PluginButtonRegistration,
  type PluginClientContext,
  useComposers,
} from "@getpaseo/plugin/client";
import { Icon, Modal, TextInput, useToast } from "@getpaseo/plugin/client/ui";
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
          Content: PromptBookmarkPopover,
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

function PromptBookmarkPopover(props: PluginButtonContentProps) {
  const { theme, layout, close } = props;
  const selector = useMemo(
    () => (props.context === "agent" ? { agentId: props.agentId } : { focused: true as const }),
    [props.context, props.context === "agent" ? props.agentId : null],
  );
  const [composer] = useComposers(selector);
  const store = usePromptBookmarks();
  const toast = useToast();
  const [query, setQuery] = useState("");
  const [editor, setEditor] = useState<EditorState | null>(null);

  const currentPrompt = composer?.prompt ?? "";

  const styles = useMemo(
    () => ({
      root: { gap: 10, width: layout.compact ? ("100%" as const) : 396 },
      row: { flexDirection: "row" as const, alignItems: "center" as const, gap: 8 },
      searchWrap: {
        flex: 1,
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 6,
        paddingHorizontal: 10,
        paddingVertical: 6,
        borderRadius: 8,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface1,
      },
      searchInput: {
        flex: 1,
        minHeight: 20,
        padding: 0,
        color: theme.colors.foreground,
        fontSize: 13,
      },
      primaryBtn: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        justifyContent: "center" as const,
        gap: 4,
        paddingHorizontal: 10,
        paddingVertical: 7,
        borderRadius: 8,
        backgroundColor: theme.colors.accent,
      },
      primaryBtnText: {
        color: theme.colors.accentForeground,
        fontSize: 13,
        fontWeight: "600" as const,
      },
      secondaryBtn: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        justifyContent: "center" as const,
        gap: 6,
        paddingHorizontal: 10,
        paddingVertical: 7,
        borderRadius: 8,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface1,
      },
      secondaryBtnText: {
        color: theme.colors.foreground,
        fontSize: 12,
        fontWeight: "500" as const,
      },
      mutedText: {
        color: theme.colors.foregroundMuted,
        fontSize: 12,
      },
      errorText: {
        color: theme.colors.statusDanger,
        fontSize: 12,
      },
      list: { gap: 6 },
      itemCard: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 8,
        padding: 8,
        borderRadius: 8,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface1,
      },
      itemMain: {
        flex: 1,
        gap: 2,
      },
      itemTitle: {
        color: theme.colors.foreground,
        fontSize: 13,
        fontWeight: "600" as const,
      },
      itemPreview: {
        color: theme.colors.foregroundMuted,
        fontSize: 12,
      },
      editBtn: {
        paddingHorizontal: 8,
        paddingVertical: 5,
        borderRadius: 6,
        backgroundColor: theme.colors.surface2,
      },
      editBtnText: {
        color: theme.colors.foreground,
        fontSize: 12,
      },
      emptyBox: {
        paddingVertical: 14,
        paddingHorizontal: 8,
        alignItems: "center" as const,
        gap: 6,
      },
    }),
    [theme, layout.compact],
  );

  if (store.status === "loading") {
    return (
      <View style={styles.root}>
        <Text style={styles.mutedText}>正在读取提示词…</Text>
      </View>
    );
  }

  if (store.status !== "ready") {
    return (
      <View style={styles.root}>
        <Text style={styles.errorText}>读取提示词失败：{store.error}</Text>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="重试读取提示词"
          onPress={() => {
            void store.reload();
          }}
          style={styles.secondaryBtn}
        >
          <Text style={styles.secondaryBtnText}>重试</Text>
        </Pressable>
      </View>
    );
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
    void composer.focus().catch(() => {});
  }

  return (
    <View style={styles.root}>
      <View style={styles.row}>
        <View style={styles.searchWrap}>
          <Icon name="Search" size={14} color={theme.colors.foregroundMuted} />
          <TextInput
            accessibilityLabel="搜索提示词"
            placeholder="搜索提示词名称或内容…"
            placeholderTextColor={theme.colors.foregroundMuted}
            value={query}
            onChangeText={setQuery}
            style={styles.searchInput}
          />
          {query.length > 0 ? (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="清空搜索"
              onPress={() => setQuery("")}
            >
              <Icon name="X" size={14} color={theme.colors.foregroundMuted} />
            </Pressable>
          ) : null}
        </View>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="新增提示词"
          onPress={() => setEditor({ kind: "new", initialText: "" })}
          style={styles.primaryBtn}
        >
          <Icon name="Plus" size={14} color={theme.colors.accentForeground} />
          <Text style={styles.primaryBtnText}>新增</Text>
        </Pressable>
      </View>

      {currentPrompt.trim().length > 0 ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="将当前输入框内容存为提示词"
          onPress={() => setEditor({ kind: "new", initialText: currentPrompt })}
          style={styles.secondaryBtn}
        >
          <Icon name="BookmarkPlus" size={14} color={theme.colors.foregroundMuted} />
          <Text style={styles.secondaryBtnText}>将当前输入框内容存为提示词</Text>
        </Pressable>
      ) : null}

      {bookmarks.length === 0 ? (
        <View style={styles.emptyBox}>
          <Text style={styles.mutedText}>还没有收藏的提示词。</Text>
          <Text style={styles.mutedText}>点右上角「新增」收藏常用提示词片段。</Text>
        </View>
      ) : filtered.length === 0 ? (
        <View style={styles.emptyBox}>
          <Text style={styles.mutedText}>没有匹配的提示词。</Text>
        </View>
      ) : (
        <View style={styles.list}>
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
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={`编辑提示词：${bookmark.title}`}
                onPress={() => setEditor({ kind: "edit", bookmark })}
                style={styles.editBtn}
              >
                <Text style={styles.editBtnText}>编辑</Text>
              </Pressable>
            </View>
          ))}
        </View>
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
              key={editor.kind === "edit" ? editor.bookmark.id : `new:${editor.initialText.length}`}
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
        fontSize: 13,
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
      input: {
        paddingHorizontal: 12,
        paddingVertical: 10,
        borderRadius: 8,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface1,
        color: theme.colors.foreground,
        fontSize: 14,
      },
      textarea: {
        minHeight: 260,
        maxHeight: 420,
        paddingHorizontal: 12,
        paddingVertical: 10,
        borderRadius: 8,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface1,
        color: theme.colors.foreground,
        fontSize: 14,
        lineHeight: 21,
        textAlignVertical: "top" as const,
      },
      pathHint: {
        color: theme.colors.foregroundMuted,
        fontSize: 12,
      },
      errorText: {
        color: theme.colors.statusDanger,
        fontSize: 13,
      },
      actions: {
        flexDirection: "row" as const,
        alignItems: "center" as const,
        gap: 10,
        paddingTop: 4,
      },
      spacer: { flex: 1 },
      primaryBtn: {
        paddingHorizontal: 16,
        paddingVertical: 9,
        borderRadius: 8,
        backgroundColor: theme.colors.accent,
        opacity: store.saving ? 0.6 : 1,
      },
      primaryBtnText: {
        color: theme.colors.accentForeground,
        fontSize: 14,
        fontWeight: "600" as const,
      },
      secondaryBtn: {
        paddingHorizontal: 14,
        paddingVertical: 9,
        borderRadius: 8,
        borderWidth: 1,
        borderColor: theme.colors.border,
        backgroundColor: theme.colors.surface1,
        opacity: store.saving ? 0.6 : 1,
      },
      secondaryBtnText: {
        color: theme.colors.foreground,
        fontSize: 14,
      },
      dangerBtn: {
        paddingHorizontal: 14,
        paddingVertical: 9,
        borderRadius: 8,
        borderWidth: 1,
        borderColor: theme.colors.statusDanger,
        backgroundColor: confirmDelete ? theme.colors.statusDanger : "transparent",
        opacity: store.saving ? 0.6 : 1,
      },
      dangerBtnText: {
        color: confirmDelete ? theme.colors.accentForeground : theme.colors.statusDanger,
        fontSize: 14,
        fontWeight: "500" as const,
      },
    }),
    [theme, store.saving, confirmDelete],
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

      {displayError ? <Text style={styles.errorText}>{displayError}</Text> : null}

      <View style={styles.actions}>
        {original ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={confirmDelete ? "确认删除提示词" : "删除提示词"}
            disabled={store.saving}
            onPress={() => {
              if (confirmDelete) void submit(true);
              else setConfirmDelete(true);
            }}
            style={styles.dangerBtn}
          >
            <Text style={styles.dangerBtnText}>{confirmDelete ? "确认删除" : "删除"}</Text>
          </Pressable>
        ) : null}
        <View style={styles.spacer} />
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="取消编辑提示词"
          disabled={store.saving}
          onPress={onClose}
          style={styles.secondaryBtn}
        >
          <Text style={styles.secondaryBtnText}>取消</Text>
        </Pressable>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="保存提示词"
          disabled={store.saving}
          onPress={() => {
            void submit();
          }}
          style={styles.primaryBtn}
        >
          <Text style={styles.primaryBtnText}>{store.saving ? "保存中…" : "保存"}</Text>
        </Pressable>
      </View>
    </View>
  );
}
