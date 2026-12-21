import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

export const WORKTREES_SCREEN_ID = "global-worktrees";
const id = z.string().regex(/^[a-f0-9]{64}$/);
const nullable = z.string().nullable();
const row = z.object({
  id, projectId: z.string(), project: z.string(), repository: z.string(), path: z.string(),
  source: z.enum(["main", "paseo", "factory", "external", "residual"]),
  branch: nullable, head: nullable, activity: nullable,
  locked: z.boolean(), dirty: z.boolean().nullable(), unpublished: z.boolean().nullable(),
  merge: z.enum(["merged", "unmerged", "unknown"]), pr: nullable,
  sessions: z.array(z.object({ id: z.string(), title: z.string(), status: z.string() })),
  tasks: z.array(z.object({ id: z.string(), title: z.string(), status: z.string() })),
  blockers: z.array(z.string()),
});
export type WorktreeRow = z.infer<typeof row>;

export const listWorktrees = defineRpc({
  name: "worktrees.list", input: z.object({ includeRemote: z.boolean().default(true) }),
  output: z.object({ rows: z.array(row), warnings: z.array(z.string()) }),
});
export const inspectWorktree = defineRpc({
  name: "worktrees.inspect", input: z.object({ id, measure: z.boolean().default(false) }).strict(),
  output: z.object({ row, bytes: z.number().nullable() }),
});
export const prepareWorktreeCleanup = defineRpc({
  name: "worktrees.prepare-cleanup",
  input: z.object({ ids: z.array(id).min(1), batch: z.boolean(), deleteBranch: z.boolean() }).strict(),
  output: z.object({
    token: z.string().uuid().nullable(),
    items: z.array(z.object({ row, reason: nullable, bytes: z.number().nullable(), deleteBranch: z.boolean() })),
  }),
});
export const executeWorktreeCleanup = defineRpc({
  name: "worktrees.execute-cleanup", input: z.object({ token: z.string().uuid() }).strict(),
  output: z.object({ results: z.array(z.object({
    id, path: z.string(), status: z.enum(["success", "skipped", "failed"]), message: z.string(),
  })) }),
});

export const previewBranches = defineRpc({
  name: "worktrees.preview-branches",
  input: z.object({ repositoryId: id, projectId: z.string().min(1), page: z.number().int().nonnegative().default(0) }).strict(),
  output: z.object({
    token: z.string().uuid().nullable(), hasMore: z.boolean(),
    items: z.array(z.object({ id, branch: z.string(), head: z.string(), pr: nullable, reason: nullable })),
  }),
});
export const cleanBranches = defineRpc({
  name: "worktrees.clean-branches",
  input: z.object({ token: z.string().uuid(), ids: z.array(id).min(1).max(20) }).strict(),
  output: executeWorktreeCleanup.output,
});
