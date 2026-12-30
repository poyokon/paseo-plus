import { lstat, mkdir, realpath } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { BOT_ID_METADATA_KEY, UPSTREAM_BOT_LABEL } from "../../shared/bots";
import { insightsFolder } from "../../shared/insights";
import { pluginDataFile } from "../data-dir";
import type { PaseoApi } from "../factory/profiles";
import { InsightError } from "./privacy";

export const marker = "paseo-plus.insights";

type Workspace = Awaited<ReturnType<PaseoApi["workspaces"]["list"]>>["entries"][number];

function matches(workspace: Workspace | null, path: string) {
  return workspace?.background === true && !workspace.archivingAt && workspace.metadata?.[marker] === "1" &&
    workspace.metadata[UPSTREAM_BOT_LABEL] == null && workspace.metadata[BOT_ID_METADATA_KEY] == null &&
    !!workspace.workspaceDirectory && resolve(workspace.workspaceDirectory) === path &&
    !!workspace.projectRootPath && resolve(workspace.projectRootPath) === path;
}

async function canonicalParent(path: string): Promise<string> {
  try { return await realpath(path); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT" || dirname(path) === path) throw error;
    return join(await canonicalParent(dirname(path)), basename(path));
  }
}

export async function insightsRoot() {
  const directory = resolve(pluginDataFile(insightsFolder));
  return join(await canonicalParent(dirname(directory)), insightsFolder);
}

const resolving = new Map<string, Promise<string>>();

async function findOrCreate(paseo: PaseoApi, directory: string) {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  if (!(await lstat(directory)).isDirectory()) throw new InsightError("分析隔离目录不可用");
  const path = await realpath(directory);
  const cursors = new Set<string>();
  let cursor: string | undefined;
  for (;;) {
    const page = await paseo.workspaces.list({ filter: { includeBackground: true }, page: { limit: 200, cursor } });
    for (const entry of page.entries) {
      if (!matches(entry, path)) continue;
      const current = await paseo.workspaces.ref(entry.id).refresh();
      if (current?.id === entry.id && matches(current, path)) return entry.id;
    }
    if (!page.pageInfo.hasMore) break;
    cursor = page.pageInfo.nextCursor ?? undefined;
    if (!cursor || cursors.has(cursor)) throw new InsightError("无法确认分析工作区列表完整性");
    cursors.add(cursor);
  }
  const created = await paseo.workspaces.create({
    source: { kind: "directory", path }, title: "智能分析", background: true, metadata: { [marker]: "1" },
  });
  const workspace = await paseo.workspaces.ref(created.id).refresh();
  if (!workspace || workspace.id !== created.id || !matches(workspace, path))
    throw new InsightError("无法确认分析工作区隔离，已停止分析");
  return workspace.id;
}

export async function analysisWorkspace(paseo: PaseoApi) {
  const directory = pluginDataFile(insightsFolder);
  const host = (await paseo.hosts.list()).self.serverId;
  const key = JSON.stringify([host, directory]);
  const pending = resolving.get(key);
  if (pending) return pending;
  const request = findOrCreate(paseo, directory).finally(() => resolving.delete(key));
  resolving.set(key, request);
  return request;
}
