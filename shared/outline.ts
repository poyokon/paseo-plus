import { defineRpc, defineSettings, defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";

export const OUTLINE_ID = "session-outline";
export const outlinePreferences = z.object({
  enabled: z.boolean().default(true),
  threshold: z.number().int().min(1).max(100).default(2),
  newestFirst: z.boolean().default(true),
});
export const outlineSettings = defineSettings({
  id: OUTLINE_ID, scope: "host", version: 1, schema: outlinePreferences,
});

const line = z.string().trim().min(1).max(100).regex(/^[^\r\n]+$/);
export const chapterHint = z.object({
  start: z.number().int().nonnegative(), end: z.number().int().nonnegative(),
  title: line.max(32), summary: line,
});
export type ChapterHint = z.infer<typeof chapterHint>;
export const relayCard = z.object({
  goal: line.refine(value => Array.from(value).length <= 40),
  blocker: line,
  decisions: z.array(line).max(5),
  stages: z.array(line).min(3).max(6),
  chapters: z.array(chapterHint).optional(),
});
const target = z.object({ agentId: z.string().trim().min(1).max(256) });
const turn = z.object({ seq: z.number(), question: z.string(), answer: z.string() });
export const noteText = z.string().max(500).regex(/^[^\r\n]*$/);
const snapshot = target.extend({
  approvals: z.array(z.string()), workspaceId: z.string().optional(), note: noteText, noteReady: z.boolean(), card: relayCard.nullable(), turns: z.array(turn), clues: z.array(z.string()),
  pending: z.number(), local: z.boolean(), refreshing: z.boolean(), error: z.string(),
});
export type Outline = z.infer<typeof snapshot>;
export type Turn = z.infer<typeof turn>;
const chapter = z.object({ seq: turn.shape.seq, title: z.string(), summary: z.string() });
const footer = target.extend({
  title: z.string(), count: z.number().int().nonnegative(), chapters: z.array(chapter), error: z.string(),
});
export type OutlineFooter = z.infer<typeof footer>;
export const watchOutlineFooter = defineSubscription({
  name: "outline.footer", input: target.extend({ expanded: z.boolean() }), event: footer,
});
export const watchOutlineChapter = defineSubscription({
  name: "outline.chapter", input: target.extend({ seq: turn.shape.seq }), event: z.array(turn),
});
export const watchOutline = defineSubscription({ name: "outline.watch", input: target, event: snapshot });
export const refreshOutline = defineRpc({
  name: "outline.refresh", input: target.extend({ full: z.boolean() }), output: z.boolean(),
});
export const saveOutlineNote = defineRpc({
  name: "outline.note", input: target.extend({ note: noteText, expected: noteText }), output: z.boolean(),
});
