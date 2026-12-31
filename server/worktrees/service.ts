import { TASK_BOT } from "../../shared/bot-workspaces";
import { createHash, randomUUID } from "node:crypto";
import type { Dirent } from "node:fs";
import { lstat, readdir, realpath, rmdir, symlink, unlink } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { RpcInput } from "@getpaseo/plugin";
import type { PluginHandlerContext, PluginServerContext } from "@getpaseo/plugin/server";
import { FACTORY_RUN_LABEL, isFactoryTerminalPhase, type FactoryCleanupReceipt, type FactoryRun } from "../../shared/factory";
import {
  cleanBranches, previewBranches, executeWorktreeCleanup, inspectWorktree, listWorktrees, prepareWorktreeCleanup, type WorktreeRow,
} from "../../shared/worktrees";
import { readPreparedDependencyLink, verifyIsolatedWorktree } from "../factory/workspace-prep";
import { boundedProbe, FACTORY_WORKSPACE_BRANCH_KEY, FACTORY_WORKSPACE_OWNER_KEY, FACTORY_WORKSPACE_PROJECT_KEY, FACTORY_WORKSPACE_RUN_KEY } from "./cleanup-safety";
import { createBranchCleanup, sameMerge } from "./branches";
import { CREATION_KEY } from "./grants";
import { getLocation } from "../location";
import { isSupervisorSource, SUPERVISOR_AGENT } from "../../shared/supervisor-workspaces";
import {
  confirmedMerge, createRemoteEvidenceCache, git, mapConcurrent, protectedName, resolveRemoteWithDeadline, retireBranch, readCommand, registrations, remoteEvidence, unknownRemote,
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
const canonical = (path?: string | null) => path ? realpath(path).catch(() => null) : Promise.resolve(null);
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

async function workingFiles(path: string, preparedRoot?: string, includeIgnored = true) {
  const [status, index, staged, operationPaths] = await Promise.all([
    git(path, "-c", "core.fsmonitor=false", "-c", "core.ignoreStat=false", "status", "--porcelain=v1", "-z", "--untracked-files=all", ...(includeIgnored ? ["--ignored=matching"] : []), "--ignore-submodules=none"),
    git(path, "ls-files", "-v", "-z"),
    git(path, "ls-files", "--stage", "-z"),
    git(path, "rev-parse", "--path-format=absolute", ...[
      "MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "BISECT_START", "rebase-merge", "rebase-apply", "sequencer", "index.lock",
    ].flatMap((marker) => ["--git-path", marker])),
  ]);
  const markers = operationPaths.trimEnd().split("\n");
  const operation = markers.length !== 8 || (await Promise.all(markers.map(absent))).includes(false);
  const dependencyLink = preparedRoot &&
    !index.split("\0").some((entry) => entry.slice(2) === "node_modules") &&
    await readPreparedDependencyLink(path, preparedRoot);
  const changes = status.split("\0").filter(Boolean);
  return {
    dependencyLink: dependencyLink || null,
    operation, dirty: changes.some((entry) => !dependencyLink || !["?? node_modules", "!! node_modules"].includes(entry)),
    hidden: index.split("\0").some((entry) => /^[a-zS] /.test(entry)),
    submodules: staged.split("\0").some((entry) => entry.startsWith("160000 ")),
  };
}

type RemoteLookup = (cwd: string, branch: string, head: string, cache?: RemoteEvidenceCache, deliveryTarget?: string) => Promise<RemoteEvidence>;
export type FactoryCleanupTarget = {
  workspaceId: string;
  cwd: string;
  projectCwd: string;
  branch?: string | null;
  expectedHeadSha?: string;
  ownershipToken?: string | null;
};

type FactoryContext = {
  runId: string;
  projectId: string;
  preparation?: boolean;
  retainBranch?: boolean;
  externalMerge?: { prUrl: string; preflight: boolean };
  previewReleased: () => boolean;
  assertOpen: () => void;
};

async function recheckGit(check: Check, externalMerge = false) {
  const { root, path, head, branch } = check.target;
  if (await canonical(path) !== path || await directoryIdentity(path) !== check.directoryIdentity) return false;
  const files = await workingFiles(path, externalMerge ? root : undefined);
  const verified = await verifyIsolatedWorktree({ cwd: path, projectCwd: root, expectedBranch: branch }).catch(() => null);
  const latest = registrations(await git(root, "worktree", "list", "--porcelain", "-z")).find((entry) => entry.path === path);
  return Boolean(verified?.headSha === head && verified?.cwd === path && latest && !latest.locked && !latest.residual && latest.head === head && latest.branch === branch &&
    await canonical(path) === path && await directoryIdentity(path) === check.directoryIdentity &&
    !files.operation && !files.dirty && !files.hidden && !files.submodules);
}

type InspectOptions = {
  existingRemote?: RemoteEvidence;
  factoryContext?: FactoryContext;
  afterRemoval?: boolean;
  includeRemote?: boolean;
  skipMainWorkingFiles?: boolean;
  autoArchive?: { requireSession: boolean };
  cache?: RemoteEvidenceCache;
  remoteDeadline?: number;
  onRemoteTimeout?: () => void;
};
type ListOptions = { includeRemote?: boolean; remoteTimeoutMs?: number };

const DEFAULT_LIST_CONCURRENCY = 8;
const DEFAULT_LIST_REMOTE_TIMEOUT_MS = 15_000;
const REPOSITORY_CONTAINERS = ["app", "apps"] as const;

async function childRepository(root: string, parts: readonly string[]) {
  if (parts.some((name) => !name || name === "." || name === ".." || /[\\\0]/u.test(name))) return null;
  const path = resolve(root, ...parts);
  if (relative(root, path) !== join(...parts)) return null;
  try {
    if (!(await lstat(path)).isDirectory()) return null;
    const marker = await lstat(join(path, ".git"));
    if ((!marker.isFile() && !marker.isDirectory()) || (await realpath(path)) !== path) return null;
    const stdout = await git(path, "rev-parse", "--show-toplevel");
    const topLevel = await realpath(stdout.replace(/\r?\n$/u, ""));
    return topLevel === path ? path : null;
  } catch {
    return null;
  }
}

async function scanChildRepositories(root: string, entries: Dirent[], prefix: readonly string[] = []) {
  const directories = entries.filter((entry) => entry.isDirectory());
  const results = await mapConcurrent(directories, DEFAULT_LIST_CONCURRENCY, async ({ name }) => {
    const parts = [...prefix, name];
    return (await childRepository(root, parts)) ? parts.join("/") : null;
  });
  return results.filter((entry): entry is string => entry !== null);
}

async function listChildRepositories(root: string) {
  const entries = await readdir(root, { withFileTypes: true });
  const repositories = await scanChildRepositories(root, entries);
  for (const container of REPOSITORY_CONTAINERS) {
    if (!entries.some((entry) => entry.name === container && entry.isDirectory())
      || repositories.includes(container)) continue;
    const path = join(root, container);
    const resolved = await canonical(path);
    if (resolved !== path) continue;
    const children = await readdir(path, { withFileTypes: true }).catch(() => []);
    repositories.push(...await scanChildRepositories(root, children, [container]));
  }
  return repositories.sort((left, right) => left.localeCompare(right));
}

export function createWorktreeManager(
  readRuns: () => Promise<FactoryRun[]>,
  lookupRemote: RemoteLookup = (cwd, branch, head, cache, deliveryTarget) => remoteEvidence(cwd, branch, head, readCommand, cache, deliveryTarget),
  remove = (root: string, path: string) => git(root, "worktree", "remove", "--", path),
  readWorktreeRoot: () => Promise<string | null> = () => getLocation().then(({ root, defaultRoot }) => root ?? defaultRoot),
) {
  const confirmations = new Map<string, Confirmation>();
  let queue = Promise.resolve();

  async function inventory(paseo: Paseo, projectFilter?: string, branchesOnly = false): Promise<State> {
    const [projectResult, entries, agentEntries, runs] = await Promise.all([
      paseo.projects.list(),
      allPages((cursor) => paseo.workspaces.list({ filter: { includeInternal: true, includeBackground: true }, page: { limit: 100, cursor } })),
      branchesOnly ? [] : allPages((cursor) => paseo.agents.list({ filter: { includeArchived: true, includeInternal: true, includeBackground: true }, page: { limit: 100, cursor } })),
      readRuns().catch(() => null),
    ]);
    const workspaces = await Promise.all(entries.map(async (value) => ({
      value, path: branchesOnly ? null : await canonical(value.workspaceDirectory),
    })));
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
        const children = await listChildRepositories(root).catch(() => {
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

  async function branchRepository(paseo: Paseo, id: string, projectId: string) {
    const state = await inventory(paseo, projectId, true);
    const main = state.targets.find((target) => target.main && target.id === id && target.registered && !target.residual);
    if (!main || !state.runs || main.root !== main.path) throw new Error("无法确认项目或任务状态");
    const identity = await directoryIdentity(main.root);
    if (!identity) throw new Error("仓库路径异常");
    const busy = new Set<string>();
    for (const { value } of state.workspaces) {
      if ((value.projectId === main.projectId || value.projectRootPath === main.root) &&
          value.gitRuntime?.currentBranch) busy.add(value.gitRuntime.currentBranch);
    }
    for (const run of state.runs) {
      if (isFactoryTerminalPhase(run.phase) && !run.activeSlot) continue;
      for (const repo of [run, ...run.repos]) {
        if (repo.projectId === main.projectId && repo.branch) busy.add(repo.branch);
      }
      for (const delivery of run.remoteDelivery ?? []) {
        if (delivery.projectCwd === main.root && delivery.branch) busy.add(delivery.branch);
      }
    }
    return { root: main.root, projectId: main.projectId, identity, busy };
  }
  const branches = createBranchCleanup(branchRepository, lookupRemote);

  async function retireAfterArchive(paseo: Paseo, check: Check, permitted: () => Promise<boolean>) {
    const { root, path, projectId, branch, head } = check.target;
    if (!branch || !head || !confirmedMerge(check.remote, head) || !await absent(path)) return null;
    const current = await lookupRemote(root, branch, head);
    const fresh = await branchRepository(paseo, hash([projectId, root, root]), projectId);
    if (fresh.busy.has(branch) || !sameMerge(check.remote, current, head) || !await absent(path) || !await permitted()) return null;
    return retireBranch(root, branch, head);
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
    ) || run.investigationWorkspaces?.some((entry) => entry.workspaceId === owner?.id)).sort((a, b) => a.id.localeCompare(b.id)) ?? [];
    const factory = Boolean(owner?.metadata?.[FACTORY_WORKSPACE_OWNER_KEY] || relatedRuns.length);
    const workspaceProject = await canonical(owner?.projectRootPath);
    const owned = Boolean(owner && owner.workspaceKind === "worktree" && owner.projectId === target.projectId &&
      owner.gitRuntime?.isPaseoOwnedWorktree === true && owner.workspaceDirectory === target.path &&
      (workspaceProject === target.root || (workspaceProject && inside(workspaceProject, target.root))));
    const source = target.main ? "main" : !path || target.residual ? "residual" : !owned ? "external" : factory ? "factory" : "paseo";
    if (target.main) blockers.push("主工作区");
    if (target.locked) blockers.push("Git Worktree 已锁定");
    if (!options.afterRemoval && (target.residual || !target.registered || path !== target.path)) blockers.push("Git 注册或规范路径异常");
    if (!owned) blockers.push("无唯一且可信的 Paseo 所有权");
    if (matches.length > 1) blockers.push("多个工作区占用此路径");
    if (owner && (owner.archivingAt || owner.status !== "done" || owner.setupStatus === "running" || (options.factoryContext && owner.pinnedAt) ||
      owner.scripts.some(({ lifecycle }) => lifecycle === "running"))) blockers.push("工作区、初始化或服务仍在运行或需要处理");
    const context = options.factoryContext;
    if (sessions.some((agent) => {
      if (agent.archivedAt) return false;
      if (agent.workspaceId !== owner?.id || agent.activeTurn) return true;
      if (agent.status === "closed") return false;
      return !(context && agent.labels?.[FACTORY_RUN_LABEL] === context.runId && agent.status === "idle");
    })) {
      blockers.push("存在未关闭或属于其他工作区的会话");
    }
    if (!state.runs) blockers.push("工厂任务状态未知");
    if (factory && ((!relatedRuns.length && !context?.preparation) || relatedRuns.some((run) => {
      const own = context?.runId === run.id;
      if (context && (!own || context.preparation)) return true;
      if (!own && (!isFactoryTerminalPhase(run.phase) || run.activeSlot)) return true;
      const holdsPreview = (preview?: { status: string } | null) => preview?.status === "ready" || preview?.status === "failed";
      if (own && (context.previewReleased() || context.externalMerge?.preflight)) return false;
      return (holdsPreview(run.preview) && (own || !run.delivery?.previewReleased)) ||
        run.repos.some((repo) => holdsPreview(repo.preview) && (own || !repo.previewReleased));
    }))) {
      blockers.push("工厂任务活跃、预览占用或归属不明");
    }
    if (!target.branch || !target.head) blockers.push("分支或 HEAD 未知");
    if (target.branch && protectedName(target.branch)) blockers.push("保护分支");
    if (owner?.gitRuntime?.currentBranch && owner.gitRuntime.currentBranch !== target.branch) blockers.push("Paseo 与 Git 分支不一致");

    const validGit = path === target.path && !target.residual && target.registered;
    const intent = context && relatedRuns.find((run) => run.id === context.runId)?.remoteDelivery?.find((item) =>
      item.workspaceId === owner?.id && item.projectId === target.projectId &&
      item.cwd === target.path && item.projectCwd === target.root && item.branch === target.branch && item.headSha === target.head);
    const shouldCheckFiles = validGit && !(options.skipMainWorkingFiles && target.main);
    const readyForArchive = !options.autoArchive || (!blockers.length && (!options.autoArchive.requireSession ||
      sessions.some((session) => session.workspaceId === owner?.id)));
    const shouldCheckRemote = readyForArchive && options.existingRemote === undefined && options.includeRemote !== false &&
      validGit && !target.main && Boolean(target.branch) && Boolean(target.head);
    const [files, verified, remote, terminals, fingerprint] = await Promise.all([
      shouldCheckFiles ? workingFiles(target.path, context?.externalMerge || context?.retainBranch ? target.root : undefined).catch(() => null) : null,
      validGit && !target.main && target.branch
        ? verifyIsolatedWorktree({ cwd: target.path, projectCwd: target.root, expectedBranch: target.branch }).catch(() => null) : null,
      options.existingRemote ?? (shouldCheckRemote
        ? resolveRemoteWithDeadline(
          () => lookupRemote(target.root, target.branch!, target.head!, options.cache, intent?.targetBranch),
          options.remoteDeadline,
          options.onRemoteTimeout,
        )
        : unknownRemote),
      owned && owner
        ? Promise.all([paseo.terminals.list({ workspaceId: owner.id }), paseo.terminals.list({ cwd: target.path })])
          .then((pages) => pages.flatMap((page) => page.entries)).catch(() => null) : null,
      validGit ? directoryIdentity(target.path) : null,
    ]);
    if (!options.afterRemoval && (!verified || verified.cwd !== target.path || verified.headSha !== target.head || verified.projectCwd !== target.root)) {
      blockers.push("隔离 Git Worktree 或 HEAD 无法核验");
    }
    if (!options.afterRemoval && ((shouldCheckFiles && !files) || !fingerprint)) blockers.push("无法核验本地文件");
    if (files?.operation) blockers.push("Git 操作未完成");
    if (files?.dirty) blockers.push("存在修改、未跟踪或忽略文件");
    if (files?.hidden || files?.submodules) blockers.push("存在隐藏索引状态或子模块");
    if (owned && (!terminals || terminals.length)) blockers.push(terminals?.length ? "存在终端占用" : "终端状态未知");
    if (remote.protected !== false) blockers.push(remote.protected ? "远程默认分支或受保护" : "远程保护状态未知");
    if (!context?.retainBranch && remote.unpublished !== false) blockers.push(remote.unpublished ? "存在未推送提交" : "推送状态未知");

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
      sessions: sessions.map((agent) => [agent.id, agent.workspaceId, agent.cwd, agent.status, agent.archivedAt, agent.activeTurn]),
      runs: relatedRuns.map((run) => [run.id, run.revision, run.updatedAt, run.phase, run.activeSlot]),
    });
    const branchDeletable = Boolean(owned && target.head && confirmedMerge(remote, target.head) && target.branch &&
      ((factory && target.branch.startsWith("factory/")) || target.branch === owner?.worktreeSlug));
    return { row, target, remote, owner, stamp, branchDeletable, directoryIdentity: fingerprint };
  }

  async function find(paseo: Paseo, id: string, projectId?: string, existingRemote?: Check["remote"],
    autoArchive?: InspectOptions["autoArchive"]) {
    const state = await inventory(paseo, projectId);
    const target = state.targets.find((item) => item.id === id);
    if (!target) throw new Error("Worktree 已不存在或项目已变更，请刷新");
    return inspect(paseo, state, target, { existingRemote, autoArchive });
  }

  async function scanList(paseo: Paseo, options: ListOptions = {}) {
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
  }
  const listings = new WeakMap<Paseo, Map<string, ReturnType<typeof scanList>>>();

  return {
    async cleanupMissingFactory(paseo: Paseo, input: FactoryCleanupTarget, context: FactoryContext): Promise<FactoryCleanupReceipt> {
      const receipt: FactoryCleanupReceipt = { workspaceId: input.workspaceId, status: "skipped", directoryRemoved: true };
      const signal = AbortSignal.timeout(30_000);
      try {
        return await boundedProbe(signal, async () => {
          const [state, owner, missing] = await Promise.all([
            inventory(paseo, context.projectId), paseo.workspaces.ref(input.workspaceId).refresh(), absent(input.cwd),
          ]);
          const run = state.runs?.find((item) => item.id === context.runId);
          if (!missing || !state.targets.some((item) => item.root === input.projectCwd && item.main) ||
              state.targets.some((item) => item.path === input.cwd && item.registered) ||
              !run || ![run, ...run.repos].some((item) => item.workspaceId === input.workspaceId &&
                item.projectId === context.projectId && item.cwd === input.cwd && item.branch === input.branch) ||
              !input.ownershipToken || owner?.id !== input.workspaceId ||
              owner.workspaceDirectory !== input.cwd || owner.workspaceKind !== "worktree" ||
              owner.metadata?.[FACTORY_WORKSPACE_OWNER_KEY] !== input.ownershipToken ||
              owner.metadata?.[FACTORY_WORKSPACE_RUN_KEY] !== context.runId ||
              owner.metadata?.[FACTORY_WORKSPACE_PROJECT_KEY] !== context.projectId ||
              owner.metadata?.[FACTORY_WORKSPACE_BRANCH_KEY] !== input.branch ||
              owner.archivingAt || owner.pinnedAt || owner.setupStatus === "running" ||
              owner.scripts.some(({ lifecycle }) => lifecycle === "running") ||
              state.runs?.some((other) => other.id !== run.id &&
                [other, ...other.repos, ...other.investigationWorkspaces].some((item) =>
                  item.workspaceId === input.workspaceId || item.cwd === input.cwd))) {
            throw new Error("无法核实已消失的 Worktree 或工作区归属");
          }
          context.assertOpen();
          if (context.externalMerge?.preflight) {
            return { ...receipt, status: "completed" };
          }
          signal.throwIfAborted();
          if (!await absent(input.cwd)) throw new Error("工作区目录重新出现，归档待核实");
          context.assertOpen();
          const archive = await paseo.workspaces.archive(input.workspaceId);
          if (archive.error || archive.workspaceId !== input.workspaceId || !archive.archivedAt) {
            throw new Error(archive.error ?? "工作区归档尚未确认");
          }
          return { ...receipt, status: "completed", archivedAt: archive.archivedAt };
        });
      } catch (error) {
        return { ...receipt, status: "pending", directoryRemoved: false,
          reason: error instanceof Error ? error.message : String(error) };
      }
    },
    async cleanupFactory(paseo: Paseo, input: FactoryCleanupTarget, context: FactoryContext): Promise<FactoryCleanupReceipt> {
      const receipt: FactoryCleanupReceipt = { workspaceId: input.workspaceId, status: "skipped", previewReleased: context.previewReleased() };
      const verifyRetainedBranch = async () => {
        if (!context.retainBranch) return;
        if (!input.branch?.startsWith("factory/") || !input.expectedHeadSha || !context.previewReleased() ||
            (await git(input.projectCwd, "rev-parse", "--verify", "refs/heads/" + input.branch)).trim() !== input.expectedHeadSha) {
          throw new Error("无法核实保留分支的交付提交或预览释放状态");
        }
      };
      const runCheck = async (prior?: Check, afterRemoval = false) => {
        await verifyRetainedBranch();
        const state = await inventory(paseo, context.projectId);
        const target = afterRemoval ? prior?.target
          : state.targets.find((item) => item.path === input.cwd && item.root === input.projectCwd);
        if (!target || target.branch !== input.branch || !input.expectedHeadSha || target.head !== input.expectedHeadSha) {
          throw new Error("Git 注册、分支或预期 HEAD 无法核实");
        }
        if (afterRemoval && (state.targets.some((item) => item.path === input.cwd && item.registered) || !await absent(input.cwd))) {
          throw new Error("Git 注册或工作区目录重新出现，归档待核实");
        }
        const check = await inspect(paseo, state, target, {
          existingRemote: context.externalMerge
            ? { merge: "merged", pr: context.externalMerge.prUrl, unpublished: false, protected: false }
            : afterRemoval ? prior?.remote : undefined,
          factoryContext: context, afterRemoval,
        });
        const owner = check.owner;
        if (!input.ownershipToken || owner?.id !== input.workspaceId ||
            (prior && owner.createdAt !== prior.owner?.createdAt) ||
            owner.metadata?.[FACTORY_WORKSPACE_OWNER_KEY] !== input.ownershipToken ||
            owner.metadata?.[FACTORY_WORKSPACE_RUN_KEY] !== context.runId ||
            owner.metadata?.[FACTORY_WORKSPACE_PROJECT_KEY] !== context.projectId ||
            owner.metadata?.[FACTORY_WORKSPACE_BRANCH_KEY] !== input.branch) {
          throw new Error("工作区、任务或所有权标记不匹配");
        }
        if (owner.archivingAt) {
          receipt.status = "pending";
          throw new Error("工作区正在归档，完成状态待核实");
        }
        const run = state.runs?.find((item) => item.id === context.runId);
        if (!context.preparation && !run) throw new Error("任务状态未知");
        if (!context.preparation && ![run!, ...run!.repos].some((repo) => repo.workspaceId === input.workspaceId &&
            repo.projectId === context.projectId && repo.cwd === input.cwd && repo.branch === input.branch)) {
          throw new Error("任务已不再持有该 Worktree");
        }
        if (check.row.blockers.length) throw new Error(check.row.blockers.join("、"));
        return check;
      };
      const controller = AbortSignal.timeout(30_000);
      let removalStarted = false;
      try {
        const check = await boundedProbe(controller, async () => {
          const check = await runCheck();
          const fresh = await runCheck(check, false);
          if (fresh.stamp !== check.stamp || !await recheckGit(fresh, Boolean(context.externalMerge || context.retainBranch))) {
            throw new Error("清理检查后工作区或 Git 状态已变化");
          }
          return fresh;
        });
        context.assertOpen();
        if (context.externalMerge?.preflight) return { ...receipt, status: "completed" };
        const linkPath = join(check.target.path, "node_modules");
        const link = context.externalMerge || context.retainBranch
          ? (await workingFiles(check.target.path, check.target.root)).dependencyLink : null;
        context.assertOpen();
        await verifyRetainedBranch();
        context.assertOpen();
        removalStarted = true;
        if (link) await unlink(linkPath);
        try {
          await boundedProbe(controller, () => remove(check.target.root, check.target.path));
        } catch (error) {
          if (link) await symlink(link, linkPath, "dir").catch(() => {});
          throw error;
        }
        receipt.directoryRemoved = await absent(input.cwd);
        if (!receipt.directoryRemoved) throw new Error("Git 移除后目录仍在");
        const readLocalBranch = () => git(check.target.root, "show-ref", "--verify", "--quiet", "refs/heads/" + input.branch)
          .then(() => true, (error) => error?.code === 1 ? false : undefined);
        const localBranchRetained = await readLocalBranch();
        if (localBranchRetained !== undefined) receipt.localBranchRetained = localBranchRetained;
        await boundedProbe(controller, () => runCheck(check, true));
        context.assertOpen();
        if (!await absent(input.cwd)) throw new Error("工作区目录重新出现，归档待核实");
        const archive = await boundedProbe(controller, () => paseo.workspaces.archive(input.workspaceId));
        receipt.directoryRemoved = await absent(input.cwd);
        await verifyRetainedBranch();
        const branchAfterArchive = await readLocalBranch();
        if (branchAfterArchive !== undefined) receipt.localBranchRetained = branchAfterArchive;
        if (archive.error) return { ...receipt, status: "failed", reason: archive.error };
        if (archive.workspaceId !== input.workspaceId || !archive.archivedAt) {
          return { ...receipt, status: "pending", reason: "工作区归档尚未确认" };
        }
        receipt.archivedAt = archive.archivedAt;
        return receipt.directoryRemoved ? { ...receipt, status: "completed" }
          : { ...receipt, status: "failed", reason: "工作区已归档，目录仍在" };
      } catch (error) {
        return {
          ...receipt,
          status: controller.aborted || receipt.status === "pending" ? "pending" : removalStarted ? "failed" : receipt.status,
          reason: controller.aborted ? "清理检查或操作超时，结果待核实" : (error instanceof Error ? error.message : String(error)),
        };
      }
    },
    previewBranches: branches.preview,
    cleanBranches(paseo: Paseo, input: RpcInput<typeof cleanBranches>) {
      const execution = queue.then(() => branches.execute(paseo, input));
      queue = execution.then(() => undefined, () => undefined);
      return execution;
    },
    cleanBotTask(paseo: Paseo, ws: Workspace, automatic: boolean, authorized: (fresh: Workspace) => Promise<boolean>) {
      const execution = queue.then(async () => {
        const path = ws.workspaceDirectory;
        const same = (fresh: Workspace) => fresh.id === ws.id && fresh.createdAt === ws.createdAt &&
          fresh.workspaceKind === ws.workspaceKind && fresh.workspaceDirectory === path &&
          fresh.projectId === ws.projectId && fresh.projectRootPath === ws.projectRootPath &&
          fresh.parentWorkspaceId === ws.parentWorkspaceId && fresh.activityAt === ws.activityAt &&
          !fresh.pinnedAt && !fresh.archivingAt && !fresh.internal && !fresh.background &&
          !fresh.lastUserMessageAt && fresh.status === "done" && fresh.setupStatus !== "running" &&
          !fresh.scripts.some(s => s.lifecycle === "running");
        if (!path || !ws.projectId || !ws.projectRootPath || !ws.createdAt || !ws.parentWorkspaceId || !same(ws) || !await authorized(ws)) return "状态变化或有人工操作";
        if (ws.workspaceKind === "worktree") {
          const id = hash([ws.projectId, ws.projectRootPath, path]);
          const check = await find(paseo, id, ws.projectId, undefined, { requireSession: false });
          if (check.row.blockers.length) return check.row.blockers.join("、");
          if (ws.githubRuntime?.error || (ws.githubRuntime?.pullRequest && (!ws.githubRuntime.pullRequest.isMerged ||
              ws.githubRuntime.pullRequest.headRefName !== check.row.branch || ws.githubRuntime.pullRequest.url !== check.remote.pr))) {
            return "当前 PR 未合并或归属不一致";
          }
          if (!check.row.head || check.row.source !== "paseo" || !confirmedMerge(check.remote, check.row.head)) return "未确认当前提交已合并";
          const fresh = await find(paseo, id, ws.projectId, check.remote);
          if (!fresh.owner || !same(fresh.owner) || fresh.stamp !== check.stamp || fresh.row.blockers.length ||
              !await recheckGit(fresh)) return "工作树已变化";
        } else {
          if (!["local_checkout", "directory"].includes(ws.workspaceKind) || ws.worktreeSlug ||
              ws.gitRuntime?.isPaseoOwnedWorktree || await canonical(path) !== path ||
              await canonical(ws.projectRootPath) !== path) return "不能确认是本地项目目录";
          const idle = async () => {
            const [sessions, terminals, runs] = await Promise.all([
              allPages(cursor => paseo.agents.list({ filter: { includeArchived: true, includeInternal: true, includeBackground: true },
                page: { limit: 100, cursor } })),
              paseo.terminals.list({ workspaceId: ws.id }), readRuns(),
            ]);
            const related = sessions.map(item => item.agent).filter(agent => agent.workspaceId === ws.id);
            if (automatic && !related.length) return "尚无已结束的执行会话";
            if (related.some(agent => agent.activeTurn || (!agent.archivedAt && agent.status !== "closed")) ||
                terminals.entries.length) return "仍有会话或终端";
            if (runs.some(run => [run, ...run.repos].some(repo => repo.workspaceId === ws.id) ||
                run.investigationWorkspaces?.some(entry => entry.workspaceId === ws.id))) return "工厂任务关联";
            return "";
          };
          const blocked = await idle();
          if (blocked) return blocked;
          if (ws.projectKind === "git" || ws.workspaceKind === "local_checkout" || !await absent(join(path, ".git"))) {
            if (await canonical((await git(path, "rev-parse", "--show-toplevel")).trim()) !== path) return "非独立项目根目录";
            const files = await workingFiles(path, undefined, false);
            if (files.dirty || files.hidden || files.submodules || files.operation) return "有未提交变更或 Git 操作";
            const branch = (await git(path, "symbolic-ref", "HEAD")).trim();
            const head = (await git(path, "rev-parse", "HEAD")).trim();
            const remote = await git(path, "ls-remote", "--symref", "origin", "HEAD");
            if (!remote.includes("ref: " + branch + "\tHEAD\n") || !remote.includes(head + "\tHEAD")) return "未确认与远端默认分支同步";
            const latest = await workingFiles(path, undefined, false);
            if (latest.dirty || latest.hidden || latest.operation || latest.submodules ||
                (await git(path, "rev-parse", "HEAD")).trim() !== head ||
                (await git(path, "symbolic-ref", "HEAD")).trim() !== branch) return "核验期间目录已变化";
          }
          const changed = await idle();
          if (changed) return changed;
        }
        const current = await paseo.workspaces.ref(ws.id).refresh();
        if (!current || !same(current) || current.worktreeSlug !== ws.worktreeSlug ||
            current.gitRuntime?.currentBranch !== ws.gitRuntime?.currentBranch ||
            current.githubRuntime?.pullRequest?.url !== ws.githubRuntime?.pullRequest?.url ||
            current.githubRuntime?.pullRequest?.isMerged !== ws.githubRuntime?.pullRequest?.isMerged ||
            current.gitRuntime?.isPaseoOwnedWorktree !== ws.gitRuntime?.isPaseoOwnedWorktree ||
            !await authorized(current)) return "复核时状态或归属已变化";
        const result = await paseo.workspaces.archive(ws.id);
        return result.workspaceId === ws.id && result.archivedAt && !result.error ? "" : "宿主未确认归档";
      });
      queue = execution.then(() => undefined, () => undefined);
      return execution;
    },
    archiveSupervisor(paseo: Paseo, created: Workspace, prUrl: string | null, authorized: () => Promise<boolean>,
      deleteBranch: () => Promise<boolean> = async () => false, checkout = false) {
      const execution = queue.then(async () => {
        const path = created.workspaceDirectory;
        const branch = created.gitRuntime?.currentBranch;
        const caller = created.metadata?.[SUPERVISOR_AGENT];
        if (!path || !branch || !created.projectId || !created.projectRootPath || !created.parentWorkspaceId || !caller || !isSupervisorSource(created.metadata)) return false;
        const id = hash([created.projectId, created.projectRootPath, path]);
        const requireSession = checkout || !prUrl;
        const eligible = ({ owner, row, remote }: Check) =>
          owner?.id === created.id && owner.createdAt === created.createdAt &&
          owner.parentWorkspaceId === created.parentWorkspaceId && owner.metadata?.[SUPERVISOR_AGENT] === caller &&
          isSupervisorSource(owner.metadata) && !owner.background && !owner.internal && !owner.pinnedAt &&
          !owner.lastUserMessageAt && owner.gitRuntime?.currentBranch === branch &&
          owner.metadata?.[TASK_BOT] === created.metadata?.[TASK_BOT] &&
          owner.metadata?.[CREATION_KEY] === created.metadata?.[CREATION_KEY] &&
          (!requireSession || row.sessions.length > 0) && !owner.githubRuntime?.error && (prUrl
            ? owner.githubRuntime?.pullRequest?.isMerged && owner.githubRuntime.pullRequest.url === prUrl &&
              owner.githubRuntime.pullRequest.headRefName === branch && remote.mergedPrHead === row.head && remote.pr === prUrl
            : !owner.githubRuntime?.pullRequest) &&
          row.source === "paseo" && !row.blockers.length && row.branch === branch && row.path === path &&
          !!row.head && confirmedMerge(remote, row.head);
        if (!await authorized()) return false;
        const check = await find(paseo, id, created.projectId, undefined, { requireSession });
        if (!eligible(check)) return false;
        const fresh = await find(paseo, id, created.projectId, check.remote);
        if (!eligible(fresh) || fresh.stamp !== check.stamp || !await recheckGit(fresh) || !await authorized()) return false;
        const result = await paseo.workspaces.archive(created.id);
        if (result.workspaceId !== created.id || !result.archivedAt || result.error) return false;
        if (!checkout && await deleteBranch()) await retireAfterArchive(paseo, fresh, deleteBranch).catch(() => null);
        return true;
      });
      queue = execution.then(() => undefined, () => undefined);
      return execution;
    },
    async list(paseo: Paseo, options: ListOptions = {}) {
      const key = JSON.stringify([options.includeRemote ?? true, options.remoteTimeoutMs ?? DEFAULT_LIST_REMOTE_TIMEOUT_MS]);
      let pending = listings.get(paseo);
      if (!pending) listings.set(paseo, pending = new Map());
      const current = pending.get(key);
      if (current) return structuredClone(await current);
      const request = scanList(paseo, options);
      pending.set(key, request);
      try {
        return await request;
      } finally {
        pending.delete(key);
      }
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
            const { root, branch } = current.target;
            if (!await recheckGit(fresh)) {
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
              const recovery = await retireAfterArchive(paseo, fresh, async () => fresh.branchDeletable).catch(() => null);
              message += recovery ? "，已删除本地分支，可从 " + recovery + " 恢复" : "，本地分支已保留";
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
  server.handle(previewBranches, (input, { paseo }) => manager.previewBranches(paseo, input));
  server.handle(cleanBranches, (input, { paseo }) => manager.cleanBranches(paseo, input));
  server.handle(listWorktrees, (input, { paseo }) => manager.list(paseo, { includeRemote: input.includeRemote }));
  server.handle(inspectWorktree, ({ id, measure }, { paseo }) => manager.detail(paseo, id, measure));
  server.handle(prepareWorktreeCleanup, (input, { paseo }) => manager.prepare(paseo, input));
  server.handle(executeWorktreeCleanup, ({ token }, { paseo }) => manager.execute(paseo, token));
  return manager;
}
