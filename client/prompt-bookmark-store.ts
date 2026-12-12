import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useRpc, useSubscription } from "@getpaseo/plugin/client";
import {
  bookmarkFields,
  type PromptBookmark,
  type PromptBookmarksSnapshot,
  readPromptBookmarks,
  watchPromptBookmarks,
  writePromptBookmarks,
} from "../shared/prompt-bookmarks";

const QUERY_KEY = ["paseo-plus", "prompt-bookmarks"] as const;
const WATCH_INPUT = {};

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export type PromptBookmarksStore =
  | {
      status: "loading";
      saving: boolean;
      saveError: string | null;
      reload(): Promise<void>;
    }
  | {
      status: "error";
      error: string;
      saving: boolean;
      saveError: string | null;
      reload(): Promise<void>;
    }
  | {
      status: "ready";
      bookmarks: PromptBookmark[];
      revision: string;
      path: string;
      saving: boolean;
      saveError: string | null;
      reload(): Promise<void>;
      save(bookmarks: PromptBookmark[], revision: string): Promise<boolean>;
    };

export type ReadyBookmarkStore = Extract<PromptBookmarksStore, { status: "ready" }>;

export function usePromptBookmarks(): PromptBookmarksStore {
  const queryClient = useQueryClient();
  const read = useRpc(readPromptBookmarks);
  const write = useRpc(writePromptBookmarks);

  const query = useQuery<PromptBookmarksSnapshot>({
    queryKey: QUERY_KEY,
    queryFn: () => read({}),
    staleTime: 0,
  });

  useSubscription(watchPromptBookmarks, WATCH_INPUT, (snapshot) => {
    queryClient.setQueryData(QUERY_KEY, snapshot);
  });

  const mutation = useMutation({
    mutationFn: (input: { bookmarks: PromptBookmark[]; revision: string }) => write(input),
    onSuccess: (snapshot) => {
      queryClient.setQueryData(QUERY_KEY, snapshot);
    },
  });

  const saving = mutation.isPending;
  const saveError = mutation.error ? errorMessage(mutation.error) : null;

  async function reload(): Promise<void> {
    mutation.reset();
    await query.refetch();
  }

  if (query.isPending) {
    return { status: "loading", saving, saveError, reload };
  }

  if (query.isError || !query.data) {
    return {
      status: "error",
      error: query.error ? errorMessage(query.error) : "无法读取提示词。",
      saving,
      saveError,
      reload,
    };
  }

  const { bookmarks, revision, path } = query.data;

  async function save(nextBookmarks: PromptBookmark[], expectedRevision: string): Promise<boolean> {
    try {
      await mutation.mutateAsync({ bookmarks: nextBookmarks, revision: expectedRevision });
      return true;
    } catch {
      return false;
    }
  }

  return {
    status: "ready",
    bookmarks,
    revision,
    path,
    saving,
    saveError,
    reload,
    save,
  };
}

export async function savePromptBookmark(options: {
  store: ReadyBookmarkStore;
  original: PromptBookmark | null;
  title: string;
  text: string;
  remove?: boolean;
}): Promise<{ ok: true } | { ok: false; error: string | null }> {
  const { store, original, title, text, remove = false } = options;
  const { bookmarks, revision } = store;
  const saved = bookmarks.find(({ id }) => id === original?.id);
  if (original && (saved?.title !== original.title || saved.text !== original.text)) {
    return {
      ok: false,
      error: "这条提示词已在其他客户端更新。请复制当前草稿，再重新打开。",
    };
  }
  const parsed = bookmarkFields.safeParse({ title, text });
  if (!remove && !parsed.success) {
    return { ok: false, error: parsed.error.issues[0].message };
  }
  const next = bookmarks.filter(({ id }) => id !== original?.id);
  if (!remove && parsed.success) {
    const entry: PromptBookmark = {
      id: original?.id ?? `${Date.now()}-${Math.random().toString(36).slice(2)}`,
      ...parsed.data,
    };
    const index = original ? bookmarks.findIndex(({ id }) => id === original.id) : next.length;
    next.splice(index, 0, entry);
  }
  const ok = await store.save(next, revision);
  return ok ? { ok: true } : { ok: false, error: null };
}

export function bookmarkPreview(text: string): string {
  return text.trim().replace(/\s+/g, " ").slice(0, 120);
}
