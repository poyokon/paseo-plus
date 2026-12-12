import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { z } from "zod";
import {
  type PromptBookmark,
  promptBookmarkSchema,
  type PromptBookmarksSnapshot,
} from "../shared/prompt-bookmarks";
import { formatDisplayPath, pluginDataFile, writeJsonAtomic } from "./data-dir";

const EMPTY_REVISION = "empty";
const BOOKMARKS_FILE_NAME = "prompt-bookmarks.json";

const bookmarkFileSchema = z.object({
  version: z.literal(1),
  bookmarks: z.array(promptBookmarkSchema),
});

type Listener = (snapshot: PromptBookmarksSnapshot) => void;

const listeners = new Set<Listener>();
let writeChain: Promise<void> = Promise.resolve();

function normalizeBookmarks(bookmarks: readonly PromptBookmark[]): PromptBookmark[] {
  return bookmarks.map(({ id, title, text }) => ({ id, title, text }));
}

function computeRevision(bookmarks: readonly PromptBookmark[]): string {
  return createHash("sha256")
    .update(JSON.stringify({ version: 1, bookmarks: normalizeBookmarks(bookmarks) }))
    .digest("hex");
}

function isEnoent(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === "ENOENT"
  );
}

export function promptBookmarksPath(): string {
  return pluginDataFile(BOOKMARKS_FILE_NAME);
}

export async function readBookmarks(): Promise<PromptBookmarksSnapshot> {
  const filePath = promptBookmarksPath();
  const displayPath = formatDisplayPath(filePath);
  let raw: string;
  try {
    raw = await readFile(filePath, "utf8");
  } catch (error) {
    if (isEnoent(error)) {
      return { bookmarks: [], revision: EMPTY_REVISION, path: displayPath };
    }
    throw error;
  }

  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    throw new Error(`提示词文件不是有效 JSON：${displayPath}`);
  }

  const parsed = bookmarkFileSchema.safeParse(json);
  if (!parsed.success) {
    throw new Error(`提示词文件格式无效（未覆盖原文件）：${displayPath}`);
  }

  const normalized = normalizeBookmarks(parsed.data.bookmarks);
  return {
    bookmarks: normalized,
    revision: computeRevision(normalized),
    path: displayPath,
  };
}

export function writeBookmarks(input: {
  bookmarks: PromptBookmark[];
  revision: string;
}): Promise<PromptBookmarksSnapshot> {
  const run = async (): Promise<PromptBookmarksSnapshot> => {
    const filePath = promptBookmarksPath();
    const current = await readBookmarks();
    if (current.revision !== input.revision) {
      throw new Error("提示词已在其他客户端更新，请刷新后再保存。");
    }
    const normalized = normalizeBookmarks(input.bookmarks);
    const payload = { version: 1 as const, bookmarks: normalized };
    await writeJsonAtomic(filePath, payload);
    const next: PromptBookmarksSnapshot = {
      bookmarks: normalized,
      revision: computeRevision(normalized),
      path: current.path,
    };
    for (const listener of listeners) {
      try {
        listener(next);
      } catch (error) {
        console.error("Prompt bookmark subscriber failed", error);
      }
    }
    return next;
  };

  const result = writeChain.then(run, run);
  writeChain = result.then(
    () => undefined,
    () => undefined,
  );
  return result;
}

export function subscribeBookmarks(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
