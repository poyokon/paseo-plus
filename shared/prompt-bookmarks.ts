import { defineRpc, defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";

export const bookmarkFields = z.object({
  title: z.string().trim().min(1, "请输入提示词名称。").max(80, "提示词名称最多 80 个字符。"),
  text: z
    .string()
    .max(16_000, "提示词最多 16,000 个字符。")
    .refine((text) => text.trim().length > 0, "请输入提示词。"),
});

export const promptBookmarkSchema = bookmarkFields.extend({
  id: z.string().min(1),
});

export type PromptBookmark = z.infer<typeof promptBookmarkSchema>;

export const promptBookmarksSnapshotSchema = z.object({
  bookmarks: z.array(promptBookmarkSchema),
  revision: z.string().min(1),
  path: z.string().min(1),
});

export type PromptBookmarksSnapshot = z.infer<typeof promptBookmarksSnapshotSchema>;

export const readPromptBookmarks = defineRpc({
  name: "bookmarks.read",
  input: z.object({}),
  output: promptBookmarksSnapshotSchema,
});

export const writePromptBookmarks = defineRpc({
  name: "bookmarks.write",
  input: z.object({
    bookmarks: z.array(promptBookmarkSchema),
    revision: z.string().min(1),
  }),
  output: promptBookmarksSnapshotSchema,
});

export const watchPromptBookmarks = defineSubscription({
  name: "bookmarks.watch",
  input: z.object({}),
  event: promptBookmarksSnapshotSchema,
});
