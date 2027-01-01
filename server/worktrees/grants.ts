import { TASK_BOT } from "../../shared/bot-workspaces";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { z } from "zod";
import { isSupervisorSource, SUPERVISOR_AGENT, type SupervisorSettings } from "../../shared/supervisor-workspaces";
import { writeJsonAtomic } from "../data-dir";

type Workspace = Awaited<ReturnType<PluginHandlerContext["paseo"]["workspaces"]["list"]>>["entries"][number];
export const CREATION_KEY = "paseo-plus.supervisorCreation";

const schema = z.object({
  local: z.boolean().optional(), botId: z.string().optional(), revision: z.string(), id: z.string().min(1), proof: z.string().regex(/^[a-f0-9]{64}$/),
  checkout: z.boolean(), prNumber: z.number().int().positive().optional(),
  closedTasks: z.boolean(), deleteBranch: z.boolean(),
});
export type Grant = z.infer<typeof schema>;

export function fingerprint(ws: Workspace) {
  const key = ws.metadata?.[CREATION_KEY];
  const caller = ws.metadata?.[SUPERVISOR_AGENT];
  const local = ["local_checkout", "directory"].includes(ws.workspaceKind) && ws.metadata?.[TASK_BOT] &&
    !ws.worktreeSlug && !ws.gitRuntime?.isPaseoOwnedWorktree;
  const ownedWorktree = ws.workspaceKind === "worktree" && (
    ws.gitRuntime ? ws.gitRuntime.isPaseoOwnedWorktree === true : Boolean(ws.worktreeSlug?.trim())
  );
  const branch = local ? "local:" + ws.workspaceKind : (ws.gitRuntime ? ws.gitRuntime.currentBranch : ws.branch);
  if (!isSupervisorSource(ws.metadata) || (!local && !ownedWorktree) ||
      typeof key !== "string" || !key || typeof caller !== "string" || !caller ||
      !ws.parentWorkspaceId || !ws.createdAt || !ws.workspaceDirectory || !ws.projectRootPath || !branch) return null;
  return createHash("sha256").update(JSON.stringify([
    ws.id, ws.createdAt, ws.projectId, ws.projectRootPath, ws.workspaceDirectory,
    ws.parentWorkspaceId, branch, caller, key, ...(ws.metadata?.[TASK_BOT] ? [ws.metadata[TASK_BOT]] : []),
  ])).digest("hex");
}

export function createGrantStore(file?: string) {
  const entries = new Map<string, Grant>();
  const ready = file ? readFile(file, "utf8").then((text) => {
    const rows = z.array(schema).parse(JSON.parse(text));
    for (const row of rows) entries.set(row.id, row);
  }).catch((error) => {
    if (error?.code !== "ENOENT") console.warn("[workspace-management] cannot restore creation records");
  }) : Promise.resolve();
  let writes = ready;
  function save() {
    if (file) writes = writes.then(() => writeJsonAtomic(file, [...entries.values()])).catch(() => {
      console.warn("[workspace-management] cannot save creation records");
    });
    return writes;
  }
  return {
    ready,
    get: (id: string) => entries.get(id),
    async put(grant: Grant) {
      entries.set(grant.id, grant);
      await save();
    },
    async forget(id: string) {
      await ready;
      if (entries.delete(id)) await save();
    },
    async restrict(config: SupervisorSettings | null, revision: string, restoring = false) {
      const enabled = config?.autoArchive;
      const closedTasks = !!config?.archiveClosedTasks;
      const deleteBranch = !!config?.deleteMergedBranch;
      await ready;
      let changed = false;
      for (const [id, grant] of entries) {
        if (!(grant.local ? config?.autoArchiveBotLocal : grant.botId ? config?.autoArchiveBot : enabled) || (grant.checkout && !closedTasks) || (restoring && grant.revision !== revision)) {
          entries.delete(id);
          changed = true;
        } else if (grant.revision !== revision || (grant.closedTasks && !closedTasks) || (grant.deleteBranch && !deleteBranch)) {
          entries.set(id, { ...grant, revision, closedTasks: grant.closedTasks && closedTasks,
            deleteBranch: grant.deleteBranch && deleteBranch });
          changed = true;
        }
      }
      if (changed) await save();
    },
    flush: () => writes,
  };
}
