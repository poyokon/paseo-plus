import { createHash, randomUUID } from "node:crypto";
import { lstat, realpath, rmdir } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import type { PluginHandlerContext, PluginServerContext } from "@getpaseo/plugin/server";
import { isFactoryTerminalPhase, type FactoryRun } from "../../shared/factory";
import {
  executeWorktreeCleanup, inspectWorktree, listWorktrees, prepareWorktreeCleanup, type WorktreeRow,
} from "../../shared/worktrees";
import { FACTORY_WORKSPACE_OWNER_KEY, verifyIsolatedWorktree } from "../factory/workspace-prep";
import { getLocation } from "../location";
import { listProjectRepositories } from "../repositories";
import {
  createRemoteEvidenceCache, git, protectedName, readCommand, registrations, remoteEvidence, unknownRemote,
  type RemoteEvidence, type RemoteEvidenceCache,
} from "./git";

type Paseo = PluginHandlerContext["paseo"];
type Workspace = Awaited<ReturnType<Paseo["workspaces"]["list"]>>["entries"][number];
type Agent = Awaited<ReturnType<Paseo["agents"]["list"]>>["entries"][number]["agent"];
type Registration = ReturnType<typeof registrations>[number];
type Repository = { projectId: string; project: string; root: string };
type Match = { value: Workspace; path: string | null };
type Target = Repository & Registration & { id: string; main: boolean; registered: boolean };
type State = { targets: Target[]; workspaces: Match[]; agents: Array<{ value: Agent; path: string | null }>; runs: FactoryRun[] | null; warnings: string[] };
type Check = { row: WorktreeRow; target: Target; directoryIdentity: string | null; remote: Awaited<ReturnType<typeof remoteEvidence>>; owner?: Workspace; stamp: string; branchDeletable: boolean };
type Confirmation = { expires: number; checks: Array<{ check: Check; deleteBranch: boolean }> };
type Result = { id: string; path: string; status: "success" | "skipped" | "failed"; message: string };

const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const canonical = (path?: string) => path ? realpath(path).catch(() => null) : Promise.resolve(null);
const inside = (root: string, path?: string | null) => {
  if (!path) return false;
  const child = relative(root, path);
  return child === "" || (!isAbsolute(child) && child !== ".." && !child.startsWith(".." + sep));
};

async function allPages<T>(load: (cursor?: string) => Promise<{ entries: T[]; pageInfo: { hasMore: boolean; nextCursor: string | null } }>) {
  const entries: T[] = [];
  const cursors = new Set<string>();
  let cursor: string | undefined;
  for (;;) {
    const page = await load(cursor);
    entries.push(...page.entries);
    if (!page.pageInfo.hasMore) return entries;
    const next = page.pageInfo.nextCursor;
    if (!next || cursors.has(next)) throw new Error("Paseo 列表分页不完整");
    cursors.add(next);
    cursor = next;
  }
}

async function absent(path: string) {
  return lstat(path).then(() => false, (error) => {
    if (error?.code === "ENOENT") return true;
    throw error;
  });
}

async function measure(path: string) {
  if (await canonical(path) !== path) return null;
  const { stdout } = await readCommand("du", ["-sk", path], path).catch(() => ({ stdout: "" }));
  const kib = /^(\d+)\s/.exec(stdout)?.[1];
  return kib ? Number(kib) * 1024 : null;
}

async function directoryIdentity(path: string) {
  return lstat(path).then(({ dev, ino }) => `${dev}:${ino}`).catch(() => null);
}

async function pruneEmptyParent(worktreePath: string, worktreeRoot: string | null) {
  if (!worktreeRoot) return;
  const parent = dirname(worktreePath);
  if (parent === worktreeRoot || parent === worktreePath) return;
  const parentStat = await lstat(parent).catch(() => null);
  if (!parentStat || parentStat.isSymbolicLink() || !parentStat.isDirectory()) return;
  const resolvedParent = await canonical(parent);
  if (!resolvedParent || resolvedParent !== parent || dirname(resolvedParent) !== worktreeRoot) return;
  await rmdir(resolvedParent).catch(() => undefined);
}

async function workingFiles(path: string) {
  const [status, index, staged, operationPaths] = await Promise.all([
    git(path, "-c", "core.fsmonitor=false", "-c", "core.ignoreStat=false", "status", "--porcelain=v1", "-z", "--untracked-files=all", "--ignored=matching", "--ignore-submodules=none"),
    git(path, "ls-files", "-v", "-z"),
    git(path, "ls-files", "--stage", "-z"),
    git(path, "rev-parse", "--path-format=absolute", ...[
      "MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "BISECT_START", "rebase-merge", "rebase-apply", "sequencer", "index.lock",
    ].flatMap((marker) => ["--git-path", marker])),
  ]);
  const markers = operationPaths.trimEnd().split("\n");
  const operation = markers.length !== 8 || (await Promise.all(markers.map(absent))).includes(false);
  return {
    operation, dirty: status.length > 0,
    hidden: index.split("\0").some((entry) => /^[a-zS] /.test(entry)),
    submodules: staged.split("\0").some((entry) => entry.startsWith("160000 ")),
  };
}

type RemoteLookup = (cwd: string, branch: string, head: string, cache?: RemoteEvidenceCache) => Promise<RemoteEvidence>;
type InspectOptions = {
  existingRemote?: RemoteEvidence;
  includeRemote?: boolean;
  skipMainWorkingFiles?: boolean;
  cache?: RemoteEvidenceCache;
  remoteDeadline?: number;
  onRemoteTimeout?: () => void;
};
type ListOptions = { includeRemote?: boolean; remoteTimeoutMs?: number };

const DEFAULT_LIST_CONCURRENCY = 8;
const DEFAULT_LIST_REMOTE_TIMEOUT_MS = 15_000;

async function mapConcurrent<T, R>(items: readonly T[], limit: number, run: (item: T) => Promise<R>): Promise<R[]> {
  if (items.length === 0) return [];
  const results = new Array<R>(items.length);
  let cursor = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    for (;;) {
      const index = cursor;
      cursor += 1;
      if (index >= items.length) return;
      results[index] = await run(items[index]!);
    }
  });
  await Promise.all(workers);
  return results;
}

async function resolveRemoteWithDeadline(
  load: () => Promise<RemoteEvidence>,
  deadline?: number,
  onTimeout?: () => void,
): Promise<RemoteEvidence> {
  if (deadline === undefined) return load().catch(() => unknownRemote);
  const remaining = deadline - Date.now();
  if (remaining <= 0) {
    onTimeout?.();
    return unknownRemote;
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<RemoteEvidence>((resolve) => {
    timer = setTimeout(() => {
      onTimeout?.();
      resolve(unknownRemote);
    }, remaining);
  });
  try {
    return await Promise.race([load().catch(() => unknownRemote), timeout]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export function createWorktreeManager(
  readRuns: () => Promise<FactoryRun[]>,
  lookupRemote: RemoteLookup = (cwd, branch, head, cache) => remoteEvidence(cwd, branch, head, readCommand, cache),
  remove = (root: string, path: string) => git(root, "worktree", "remove", "--", path),
  readWorktreeRoot: () => Promise<string | null> = () => getLocation().then(({ root, defaultRoot }) => root ?? defaultRoot),
) {
  const confirmations = new Map<string, Confirmation>();
  let queue = Promise.resolve();

  async function inventory(paseo: Paseo, projectFilter?: string): Promise<State> {
    const [projectResult, entries, agentEntries, runs] = await Promise.all([
      paseo.projects.list(),
      allPages((cursor) => paseo.workspaces.list({ filter: { includeInternal: true, includeBackground: true }, page: { limit: 100, cursor } })),
      allPages((cursor) => paseo.agents.list({ filter: { includeArchived: true, includeInternal: true, includeBackground: true }, page: { limit: 100, cursor } })),
      readRuns().catch(() => null),
    ]);
    const workspaces = await Promise.all(entries.map(async (value) => ({ value, path: await canonical(value.workspaceDirectory) })));
    const agents = await Promise.all(agentEntries.map(async ({ agent: value }) => ({ value, path: await canonical(value.cwd) })));
    const targets: Target[] = [];
    const warnings: string[] = runs ? [] : ["工厂任务状态未知"];
    const filteredProjects = projectFilter
      ? projectResult.projects.filter((project) => project.projectId === projectFilter)
      : projectResult.projects;
    const scanned = await mapConcurrent(filteredProjects, DEFAULT_LIST_CONCURRENCY, async (project) => {
      const localTargets: Target[] = [];
      const localWarnings: string[] = [];
      const label = project.projectCustomName || project.projectDisplayName;
      const root = await canonical(project.projectRootPath);
      if (!root) {
        localWarnings.push(label + " · 项目目录不可访问");
        return { targets: localTargets, warnings: localWarnings };
      }
      const repositories: string[] = [];
      const top = await git(root, "rev-parse", "--show-toplevel").catch(() => "");
      if (top && await canonical(top.replace(/\n$/, "")) === root) repositories.push(root);
      if (project.projectKind !== "git") {
        const children = await listProjectRepositories(root).catch(() => {
          localWarnings.push(label + " · 子仓库枚举失败");
          return [];
        });
        repositories.push(...children.map((path) => join(root, path)));
      }
      for (const repo of repositories) {
        const metadata = { projectId: project.projectId, project: label, root: repo };
        const records = await git(repo, "worktree", "list", "--porcelain", "-z").then(registrations).catch(() => null);
        if (!records || !records.length) {
          localWarnings.push(label + " · Git Worktree 解析失败");
          continue;
        }
        for (const [index, record] of records.entries()) {
          if (!isAbsolute(record.path)) continue;
          localTargets.push({ ...metadata, ...record, id: hash([project.projectId, repo, record.path]), main: index === 0 || record.path === repo, registered: true });
        }
      }
      for (const { value } of workspaces) {
        const path = value.workspaceDirectory;
        if (value.projectId !== project.projectId || value.workspaceKind !== "worktree" || !path || !isAbsolute(path)) continue;
        if (localTargets.some((target) => target.projectId === project.projectId && target.path === path)) continue;
        localTargets.push({
          projectId: project.projectId, project: label, root, path, head: null, branch: value.gitRuntime?.currentBranch ?? null,
          id: hash([project.projectId, root, path]), residual: true, locked: false, main: false, registered: false,
        });
      }
      return { targets: localTargets, warnings: localWarnings };
    });
    for (const item of scanned) {
      targets.push(...item.targets);
      warnings.push(...item.warnings);
    }
    return { targets, warnings, workspaces, agents, runs };
  }

  async function inspect(paseo: Paseo, state: State, target: Target, options: InspectOptions = {}): Promise<Check> {
    const blockers: string[] = [];
    const path = await canonical(target.path);
    const matches = state.workspaces.filter((item) => inside(target.path, item.path) || inside(target.path, item.value.workspaceDirectory));
    let owner = matches.length === 1 ? matches[0].value : undefined;
    if (owner && !target.main) {
      const updated = await paseo.workspaces.ref(owner.id).refresh().catch(() => null);
      owner = updated?.id === owner.id ? updated : undefined;
    }
    const sessions = state.agents.filter(({ value, path: cwd }) =>
      matches.some(({ value: workspace }) => workspace.id === value.workspaceId) || inside(target.path, cwd) || inside(target.path, value.cwd),
    ).map(({ value }) => value).sort((a, b) => a.id.localeCompare(b.id));
    const relatedRuns = state.runs?.filter((run) => [run, ...run.repos].some((repo) =>
      repo.workspaceId === owner?.id || inside(target.path, repo.cwd) || (repo.projectId === target.projectId && Boolean(target.branch) && repo.branch === target.branch),
    )).sort((a, b) => a.id.localeCompare(b.id)) ?? [];
    const factory = Boolean(owner?.metadata?.[FACTORY_WORKSPACE_OWNER_KEY] || relatedRuns.length);
    const workspaceProject = await canonical(owner?.projectRootPath);
    const owned = Boolean(owner && owner.workspaceKind === "worktree" && owner.projectId === target.projectId &&
      owner.gitRuntime?.isPaseoOwnedWorktree === true && owner.workspaceDirectory === target.path &&
      (workspaceProject === target.root || (workspaceProject && inside(workspaceProject, target.root))));
    const source = target.main ? "main" : !path || target.residual ? "residual" : !owned ? "external" : factory ? "factory" : "paseo";
    if (target.main) blockers.push("主工作区");
    if (target.locked) blockers.push("Git Worktree 已锁定");
    if (target.residual || !target.registered || path !== target.path) blockers.push("Git 注册或规范路径异常");
    if (!owned) blockers.push("无唯一且可信的 Paseo 所有权");
    if (matches.length > 1) blockers.push("多个工作区占用此路径");
    if (owner && (owner.archivingAt || owner.status !== "done" || owner.setupStatus === "running" ||
      owner.scripts.some(({ lifecycle }) => lifecycle === "running"))) blockers.push("工作区、初始化或服务仍在运行或需要处理");
    if (sessions.some((agent) => !agent.archivedAt && (agent.status !== "closed" || agent.workspaceId !== owner?.id))) {
      blockers.push("存在未关闭或属于其他工作区的会话");
    }
    if (!state.runs) blockers.push("工厂任务状态未知");
    if (factory && (!relatedRuns.length || relatedRuns.some((run) => !isFactoryTerminalPhase(run.phase) || run.activeSlot ||
      (run.preview?.status === "ready" && !run.delivery?.previewReleased) ||
      run.repos.some((repo) => repo.preview?.status === "ready" && !repo.previewReleased)))) {
      blockers.push("工厂任务活跃、预览占用或归属不明");
    }
    if (!target.branch || !target.head) blockers.push("分支或 HEAD 未知");
    if (target.branch && protectedName(target.branch)) blockers.push("保护分支");
    if (owner?.gitRuntime?.currentBranch && owner.gitRuntime.currentBranch !== target.branch) blockers.push("Paseo 与 Git 分支不一致");

    const validGit = path === target.path && !target.residual && target.registered;
    const shouldCheckFiles = validGit && !(options.skipMainWorkingFiles && target.main);
    const shouldCheckRemote = options.existingRemote === undefined && options.includeRemote !== false &&
      validGit && !target.main && Boolean(target.branch) && Boolean(target.head);
    const [files, verified, remote, terminals, fingerprint] = await Promise.all([
      shouldCheckFiles ? workingFiles(target.path).catch(() => null) : null,
      validGit && !target.main && target.branch
        ? verifyIsolatedWorktree({ cwd: target.path, projectCwd: target.root, expectedBranch: target.branch }).catch(() => null) : null,
      options.existingRemote ?? (shouldCheckRemote
        ? resolveRemoteWithDeadline(
          () => lookupRemote(target.root, target.branch!, target.head!, options.cache),
          options.remoteDeadline,
          options.onRemoteTimeout,
        )
        : unknownRemote),
      owned && owner
        ? Promise.all([paseo.terminals.list({ workspaceId: owner.id }), paseo.terminals.list({ cwd: target.path })])
          .then((pages) => pages.flatMap((page) => page.entries)).catch(() => null) : null,
      validGit ? directoryIdentity(target.path) : null,
    ]);
    if (!verified || verified.cwd !== target.path || verified.headSha !== target.head || verified.projectCwd !== target.root) {
      blockers.push("隔离 Git Worktree 或 HEAD 无法核验");
    }
    if ((shouldCheckFiles && !files) || !fingerprint) blockers.push("无法核验本地文件");
    if (files?.operation) blockers.push("Git 操作未完成");
    if (files?.dirty) blockers.push("存在修改、未跟踪或忽略文件");
    if (files?.hidden || files?.submodules) blockers.push("存在隐藏索引状态或子模块");
    if (owned && (!terminals || terminals.length)) blockers.push(terminals?.length ? "存在终端占用" : "终端状态未知");
    if (remote.protected !== false) blockers.push(remote.protected ? "远程默认分支或受保护" : "远程保护状态未知");
    if (remote.unpublished !== false) blockers.push(remote.unpublished ? "存在未推送提交" : "推送状态未知");

    const pr = remote.pr ?? [owner?.githubRuntime?.pullRequest?.url, ...relatedRuns.flatMap((run) =>
      [run, ...run.repos].filter((repo) => repo.workspaceId === owner?.id || repo.cwd === target.path).map((repo) => repo.prUrl),
    )].find(Boolean) ?? null;
    const row: WorktreeRow = {
      id: target.id, projectId: target.projectId, project: target.project, repository: target.root, path: target.path,
      source, head: target.head, branch: target.branch, locked: target.locked, dirty: files?.dirty ?? null,
      activity: owner?.activityAt ?? null, merge: remote.merge, pr, unpublished: remote.unpublished,
      sessions: sessions.map((agent) => ({ id: agent.id, title: agent.title || agent.id, status: agent.archivedAt ? "已归档" : agent.status })),
      tasks: relatedRuns.map((run) => ({ id: run.id, title: run.title, status: run.status })), blockers,
    };
    const stamp = hash({
      target, fingerprint, verified, files, remote, blockers,
      owner: owner && [owner.id, owner.workspaceDirectory, owner.projectRootPath, owner.createdAt,
        owner.status, owner.activityAt, owner.setupStatus, owner.gitRuntime?.isPaseoOwnedWorktree, owner.metadata?.[FACTORY_WORKSPACE_OWNER_KEY]],
      sessions: sessions.map((agent) => [agent.id, agent.workspaceId, agent.cwd, agent.status, agent.archivedAt]),
      runs: relatedRuns.map((run) => [run.id, run.revision, run.updatedAt, run.phase, run.activeSlot]),
    });
    const branchDeletable = Boolean(owned && remote.merge === "merged" && target.branch &&
      ((factory && target.branch.startsWith("factory/")) || target.branch === owner?.worktreeSlug));
    return { row, target, remote, owner, stamp, branchDeletable, directoryIdentity: fingerprint };
  }

  async function find(paseo: Paseo, id: string, projectId?: string, existingRemote?: Check["remote"]) {
    const state = await inventory(paseo, projectId);
    const target = state.targets.find((item) => item.id === id);
    if (!target) throw new Error("Worktree 已不存在或项目已变更，请刷新");
    return inspect(paseo, state, target, { existingRemote });
  }

  return {
    async list(paseo: Paseo, options: ListOptions = {}) {
      const includeRemote = options.includeRemote ?? true;
      const remoteTimeoutMs = options.remoteTimeoutMs ?? DEFAULT_LIST_REMOTE_TIMEOUT_MS;
      const state = await inventory(paseo);
      const cache = createRemoteEvidenceCache();
      const remoteDeadline = includeRemote ? Date.now() + remoteTimeoutMs : undefined;
      let timedOut = false;
      const checks = await mapConcurrent(state.targets, DEFAULT_LIST_CONCURRENCY, (target) => inspect(paseo, state, target, {
        includeRemote,
        skipMainWorkingFiles: true,
        cache,
        remoteDeadline,
        onRemoteTimeout: () => { timedOut = true; },
      }));
      const warnings = timedOut
        ? [...state.warnings, "部分远程状态检查超时，已先显示本地信息；可点击刷新重试"]
        : state.warnings;
      return { rows: checks.map(({ row }) => row), warnings };
    },
    async detail(paseo: Paseo, id: string, size: boolean) {
      const { row, target } = await find(paseo, id);
      return { row, bytes: size && target.registered && !target.residual ? await measure(row.path) : null };
    },
    async prepare(paseo: Paseo, input: { ids: string[]; batch: boolean; deleteBranch: boolean }) {
      const ids = [...new Set(input.ids)];
      if (!input.batch && ids.length !== 1) throw new Error("单项确认只能包含一个 Worktree");
      const state = await inventory(paseo);
      const cache = createRemoteEvidenceCache();
      const checks: Confirmation["checks"] = [];
      const items = [];
      for (const id of ids) {
        const target = state.targets.find((entry) => entry.id === id);
        if (!target) throw new Error("选择包含已失效的 Worktree，请刷新");
        const check = await inspect(paseo, state, target, { cache });
        const { row } = check;
        const reason = row.blockers.join("、") || (input.batch && row.merge !== "merged" ? "批量仅支持已确认合并项" : null);
        const deleteBranch = !reason && check.branchDeletable && input.deleteBranch;
        if (!reason) checks.push({ check, deleteBranch });
        items.push({ row, reason, deleteBranch, bytes: reason ? null : await measure(row.path) });
      }
      for (const [id, confirmation] of confirmations) if (confirmation.expires < Date.now()) confirmations.delete(id);
      while (confirmations.size >= 100) confirmations.delete(confirmations.keys().next().value!);
      const token = checks.length ? randomUUID() : null;
      if (token) confirmations.set(token, { checks, expires: Date.now() + 5 * 60_000 });
      return { token, items };
    },
    execute(paseo: Paseo, token: string) {
      const confirmation = confirmations.get(token);
      confirmations.delete(token);
      if (!confirmation) throw new Error("确认已失效，请重新检查");
      const execution = queue.then(async () => {
        if (confirmation.expires < Date.now()) throw new Error("确认已过期，请重新检查");
        const results: Result[] = [];
        let worktreeRootPromise: Promise<string | null> | undefined;
        const resolveWorktreeRoot = () => (worktreeRootPromise ??= readWorktreeRoot().then(
          (dir) => (dir ? canonical(dir) : null),
          () => null,
        ));
        for (const { check, deleteBranch } of confirmation.checks) {
          const { id, path, projectId } = check.row;
          let removalStarted = false;
          let removed = false;
          try {
            const current = await find(paseo, id, projectId);
            if (current.row.blockers.length || current.stamp !== check.stamp || !current.owner) {
              results.push({ id, path, status: "skipped", message: current.row.blockers.join("、") || "状态已变化，请重新确认" });
              continue;
            }
            const fresh = await find(paseo, id, projectId, current.remote);
            if (!fresh.owner || fresh.stamp !== current.stamp) {
              results.push({ id, path, status: "skipped", message: fresh.row.blockers.join("、") || "工作区或会话状态已变化，请重新确认" });
              continue;
            }
            const { root, head, branch } = current.target;
            const latest = registrations(await git(root, "worktree", "list", "--porcelain", "-z")).find((entry) => entry.path === path);
            const files = latest && await workingFiles(path);
            if (!latest || latest.locked || latest.residual || latest.head !== head || latest.branch !== branch ||
              await canonical(path) !== path || await directoryIdentity(path) !== fresh.directoryIdentity ||
              !files || files.operation || files.dirty || files.hidden || files.submodules) {
              results.push({ id, path, status: "skipped", message: "Git 注册或本地文件发生变化，请重新确认" });
              continue;
            }
            removalStarted = true;
            await remove(root, path);
            removed = await absent(path);
            if (!removed) throw new Error("目录仍然存在");
            const archive = await paseo.workspaces.archive(fresh.owner.id);
            if (archive.error || !archive.archivedAt || archive.workspaceId !== fresh.owner.id) throw new Error("未确认归档");
            await pruneEmptyParent(path, await resolveWorktreeRoot());
            let message = "已移除 Worktree 并归档工作区，会话历史已保留";
            if (deleteBranch && branch) {
              const latestRemote = await lookupRemote(root, branch, head!).catch(() => unknownRemote);
              const tip = await git(root, "rev-parse", "--verify", "refs/heads/" + branch).catch(() => "");
              const deleted = tip.trim() === head && latestRemote.protected === false && latestRemote.merge === "merged" &&
                await git(root, "branch", "-d", "--", branch).then(() => true).catch(() => false);
              message += deleted ? "，已删除本地分支" : "，本地分支已保留";
            }
            results.push({ id, path, status: "success", message });
          } catch {
            results.push({ id, path, status: removalStarted ? "failed" : "skipped", message: removed
              ? "目录已移除，工作区归档未确认" : removalStarted ? "Git 移除失败，请刷新核对目录与注册" : "无法重新核验，请刷新后确认" });
          }
        }
        return { results };
      });
      queue = execution.then(() => undefined, () => undefined);
      return execution;
    },
  };
}

export function registerWorktrees(server: PluginServerContext, readRuns: () => Promise<FactoryRun[]>) {
  const manager = createWorktreeManager(readRuns);
  server.handle(listWorktrees, (input, { paseo }) => manager.list(paseo, { includeRemote: input.includeRemote }));
  server.handle(inspectWorktree, ({ id, measure }, { paseo }) => manager.detail(paseo, id, measure));
  server.handle(prepareWorktreeCleanup, (input, { paseo }) => manager.prepare(paseo, input));
  server.handle(executeWorktreeCleanup, ({ token }, { paseo }) => manager.execute(paseo, token));
}
