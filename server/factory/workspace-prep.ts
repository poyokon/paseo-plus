import { execFile } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { access, lstat, readFile, readlink, realpath, stat, symlink, unlink } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import {
  DEFAULT_FACTORY_WORKSPACE_LABEL,
  FACTORY_RUN_LABEL,
  formatFactoryWorkspaceTitle,
  normalizeFactoryWorkspaceLabel,
} from "../../shared/factory";
import { FactoryProjectConfigSchema, loadFactoryProjectConfig } from "./preview-config";

const runExecFile = promisify(execFile);

export const FACTORY_WORKSPACE_OWNER_KEY = "paseo-plus.factory.owner";
const FACTORY_WORKSPACE_PROJECT_KEY = "paseo-plus.factory.projectId";
const FACTORY_WORKSPACE_BRANCH_KEY = "paseo-plus.factory.branch";
const FACTORY_WORKSPACE_RUN_KEY = "paseo-plus.factory.runId";

const LOCKFILE_CANDIDATES = [
  "pnpm-lock.yaml",
  "package-lock.json",
  "yarn.lock",
  "bun.lock",
  "bun.lockb",
  "npm-shrinkwrap.json",
] as const;

const PACKAGE_VERIFY_SCRIPTS = ["check", "typecheck", "test", "build"] as const;
const DEFAULT_NPM_INIT_TEST_SCRIPT = /^echo\s+["']Error:\s+no test specified["']\s*&&\s*exit\s+1$/i;
const GIT_SHA_PATTERN = /^[a-f0-9]{40,64}$/i;

export type PaseoApi = PluginHandlerContext["paseo"];
export type PaseoProject = Awaited<ReturnType<PaseoApi["projects"]["list"]>>["projects"][number];
export type PaseoWorkspaceCreateOptions = Parameters<PaseoApi["workspaces"]["create"]>[0];
export type PaseoWorkspaceHandle = Awaited<ReturnType<PaseoApi["workspaces"]["create"]>>;
export type PaseoWorkspace = NonNullable<ReturnType<PaseoWorkspaceHandle["current"]>>;
export type PaseoWorkspaceArchiveResult = Awaited<ReturnType<PaseoApi["workspaces"]["archive"]>>;

export type WorkspacePrepHandle = Pick<
  PaseoWorkspaceHandle,
  "id" | "projectId" | "directory" | "name" | "metadata" | "current" | "refresh" | "archive"
> & {
  setLabel?: PaseoWorkspaceHandle["setLabel"];
};

export interface WorkspacePrepPaseoApi {
  readonly projects: Pick<PaseoApi["projects"], "list">;
  readonly workspaces: {
    create(options: PaseoWorkspaceCreateOptions): Promise<WorkspacePrepHandle>;
    ref(workspace: string | PaseoWorkspace): WorkspacePrepHandle;
    archive(workspace: string | WorkspacePrepHandle, requestId?: string): Promise<PaseoWorkspaceArchiveResult>;
    open?: (input: string | { cwd: string; requestId?: string }, requestId?: string) => Promise<WorkspacePrepHandle>;
    list?: () => Promise<{ entries: readonly PaseoWorkspace[] }>;
  };
  readonly agents?: {
    list?: PaseoApi["agents"]["list"];
  };
  readonly terminals?: {
    list?: PaseoApi["terminals"]["list"];
  };
}

export type WorkspacePrepErrorCode =
  | "INVALID_INPUT"
  | "PROJECT_NOT_FOUND"
  | "WORKSPACE_NOT_FOUND"
  | "INVALID_DIRECTORY"
  | "NOT_GIT_PROJECT"
  | "INVALID_GIT_REPO"
  | "INVALID_BASE_BRANCH"
  | "WORKTREE_VALIDATION_FAILED"
  | "CLEANUP_REFUSED"
  | "ARCHIVE_FAILED";

export class WorkspacePrepError extends Error {
  readonly code: WorkspacePrepErrorCode;
  readonly compensated: boolean;

  constructor(code: WorkspacePrepErrorCode, message: string, options?: { compensated?: boolean; cause?: unknown }) {
    super(message, options?.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = "WorkspacePrepError";
    this.code = code;
    this.compensated = options?.compensated ?? false;
  }
}

export interface PrepareProjectWorktreeInput {
  projectId: string;
  title: string;
  baseBranch?: string | null;
  expectedProjectCwd?: string;
  branchNameOverride?: string;
  worktreeSlugOverride?: string;
  paseo: WorkspacePrepPaseoApi;
  runId?: string;
  skipWarmup?: boolean;
  originWorkspaceId?: string | null;
  workspaceLabel?: string | null;
}

export interface PrepareInvestigationWorkspaceInput {
  workspaceLabel?: string | null;
  expectedTarget?: ProbedFactoryTarget;
  runId: string;
  originWorkspaceId?: string | null;
  projectId?: string | null;
  workspaceId?: string | null;
  title: string;
  paseo: WorkspacePrepPaseoApi;
}

export interface ProbedFactoryTarget {
  projectId: string;
  projectName: string;
  projectCwd: string;
  cwd: string;
  isGitRepo: boolean;
  branch: string | null;
  baseSha: string | null;
  verificationCommands: string[];
}

export interface PreparedInvestigationWorkspace extends ProbedFactoryTarget {
  workspaceLabel?: string | null;
  workspaceId: string;
  workspaceName: string;
  worktreeIsolated: false;
  ownershipToken?: string;
  rollback?: () => Promise<{ compensated: boolean; note: string }>;
}

export interface ArchiveOwnedInvestigationWorkspaceInput {
  workspaceId: string;
  projectId: string;
  runId: string;
  owner: string;
  paseo: WorkspacePrepPaseoApi;
  originWorkspaceId?: string | null;
  protectedWorkspaceIds?: ReadonlySet<string>;
  allowRunningOwnAgents?: boolean;
}

export interface ArchiveOwnedInvestigationWorkspaceResult {
  archived: boolean;
  alreadyArchived: boolean;
  archivedAt: string | null;
  reason?: string;
}

export interface DependencyWarmupResult {
  status: "linked" | "already_present" | "skipped";
  symlinkPath: string | null;
  targetPath: string | null;
  lockfile: string | null;
  reason: string;
}

export interface PreparedProjectWorktree {
  projectId: string;
  projectName: string;
  projectCwd: string;
  workspaceId: string;
  workspaceName: string;
  workspaceLabel?: string | null;
  cwd: string;
  branch: string;
  baseSha: string;
  ownershipToken: string;
  verificationCommands: string[];
  warmup: DependencyWarmupResult;
}

export interface CleanupPreparedWorktreeInput {
  workspaceId: string;
  cwd: string;
  projectCwd: string;
  paseo: WorkspacePrepPaseoApi;
  expectedBranch?: string | null;
  ownershipToken?: string | null;
}

export interface CleanupPreparedWorktreeResult {
  cleaned: boolean;
  alreadyArchived: boolean;
  archivedAt: string | null;
  removedSymlink: boolean;
  reason?: string;
}

export interface VerifiedWorktreeInfo {
  cwd: string;
  projectCwd: string;
  branch: string;
  headSha: string;
  commonGitDir: string;
}

interface VerifiedGitRepo {
  root: string;
  gitDir: string;
  commonGitDir: string;
  headSha: string;
}

function buildSanitizedGitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    GIT_TERMINAL_PROMPT: "0",
    GIT_NO_REPLACE_OBJECTS: "1",
    GIT_NO_LAZY_FETCH: "1",
  };
  for (const key of ["PATH", "HOME", "USER", "LOGNAME", "TMPDIR", "LANG", "LC_ALL", "SystemRoot"]) {
    const value = process.env[key];
    if (value !== undefined) {
      env[key] = value;
    }
  }
  return env;
}

async function runGit(cwd: string, args: readonly string[]): Promise<string> {
  const { stdout } = await runExecFile("git", ["--no-pager", "--no-optional-locks", ...args], {
    cwd,
    env: buildSanitizedGitEnv(),
    timeout: 5_000,
    maxBuffer: 1024 * 1024,
    windowsHide: true,
  });
  return stdout.replace(/\r?\n$/u, "");
}

function isErrnoCode(error: unknown, code: string): boolean {
  return typeof error === "object" && error !== null && "code" in error && (error as { code?: unknown }).code === code;
}

async function pathExists(targetPath: string): Promise<boolean> {
  try {
    await access(targetPath);
    return true;
  } catch {
    return false;
  }
}

async function sha256File(filePath: string): Promise<string> {
  const content = await readFile(filePath);
  return createHash("sha256").update(content).digest("hex");
}

function normalizeBranchSlug(title: string): string {
  const ascii = title
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/gu, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, "-")
    .replace(/^-+|-+$/gu, "")
    .slice(0, 32)
    .replace(/-+$/gu, "");
  return ascii.length > 0 ? ascii : "task";
}

function normalizeShortId(shortId?: string): string {
  if (typeof shortId === "string") {
    const cleaned = shortId.toLowerCase().replace(/[^a-z0-9]/gu, "").slice(0, 12);
    if (cleaned.length >= 4) {
      return cleaned;
    }
  }
  return randomBytes(4).toString("hex");
}

export function buildFactoryBranchName(
  title: string,
  shortId?: string,
): { branchName: string; worktreeSlug: string; shortId: string } {
  const slug = normalizeBranchSlug(title);
  const id = normalizeShortId(shortId);
  const worktreeSlug = `${slug}-${id}`;
  return {
    branchName: `factory/${worktreeSlug}`,
    worktreeSlug,
    shortId: id,
  };
}

async function inspectGitRepositoryRoot(rootPath: string): Promise<VerifiedGitRepo> {
  let canonicalRoot: string;
  try {
    canonicalRoot = await realpath(rootPath);
  } catch (error) {
    throw new WorkspacePrepError("INVALID_GIT_REPO", `项目目录不存在或无法访问：${rootPath}`, { cause: error });
  }
  let rootStats: Awaited<ReturnType<typeof stat>>;
  try {
    rootStats = await stat(canonicalRoot);
  } catch (error) {
    throw new WorkspacePrepError("INVALID_GIT_REPO", `无法读取项目目录状态：${canonicalRoot}`, { cause: error });
  }
  if (!rootStats.isDirectory()) {
    throw new WorkspacePrepError("INVALID_GIT_REPO", `项目路径不是目录：${canonicalRoot}`);
  }
  try {
    const inside = await runGit(canonicalRoot, ["rev-parse", "--is-inside-work-tree"]);
    if (inside !== "true") {
      throw new WorkspacePrepError("INVALID_GIT_REPO", `目录不在 Git 工作树中：${canonicalRoot}`);
    }
    const topLevelRaw = await runGit(canonicalRoot, ["rev-parse", "--show-toplevel"]);
    const topLevel = await realpath(topLevelRaw);
    if (topLevel !== canonicalRoot) {
      throw new WorkspacePrepError(
        "INVALID_GIT_REPO",
        `项目路径不是 Git 仓库根目录（期望 ${topLevel}，实际 ${canonicalRoot}）`,
      );
    }
    const [gitDirRaw, commonDirRaw, headSha] = await Promise.all([
      runGit(canonicalRoot, ["rev-parse", "--path-format=absolute", "--git-dir"]),
      runGit(canonicalRoot, ["rev-parse", "--path-format=absolute", "--git-common-dir"]),
      runGit(canonicalRoot, ["rev-parse", "--verify", "HEAD^{commit}"]),
    ]);
    if (!GIT_SHA_PATTERN.test(headSha)) {
      throw new WorkspacePrepError("INVALID_GIT_REPO", `Git 仓库 HEAD 提交无效：${canonicalRoot}`);
    }
    const [gitDir, commonGitDir] = await Promise.all([realpath(gitDirRaw), realpath(commonDirRaw)]);
    return { root: canonicalRoot, gitDir, commonGitDir, headSha };
  } catch (error) {
    if (error instanceof WorkspacePrepError) {
      throw error;
    }
    throw new WorkspacePrepError("INVALID_GIT_REPO", `无法校验 Git 仓库（可能缺少有效提交或不是 Git 仓库）：${canonicalRoot}`, {
      cause: error,
    });
  }
}

async function validateBaseBranch(projectRoot: string, rawBaseBranch: string): Promise<string> {
  const baseBranch = rawBaseBranch.trim();
  if (!baseBranch) {
    return "";
  }
  if (
    baseBranch.startsWith("-") ||
    /[\s~^:?*[\]\\\0]/u.test(baseBranch) ||
    baseBranch.includes("..") ||
    baseBranch.includes("@{") ||
    baseBranch.endsWith("/") ||
    baseBranch.endsWith(".lock")
  ) {
    throw new WorkspacePrepError("INVALID_BASE_BRANCH", `基线分支名称不合法：${baseBranch}`);
  }
  try {
    await runGit(projectRoot, ["check-ref-format", "--allow-onelevel", baseBranch]);
  } catch (error) {
    throw new WorkspacePrepError("INVALID_BASE_BRANCH", `基线分支格式无效：${baseBranch}`, { cause: error });
  }
  try {
    const resolvedSha = await runGit(projectRoot, ["rev-parse", "--verify", "--end-of-options", `${baseBranch}^{commit}`]);
    if (!GIT_SHA_PATTERN.test(resolvedSha)) {
      throw new WorkspacePrepError("INVALID_BASE_BRANCH", `基线分支未指向有效提交：${baseBranch}`);
    }
  } catch (error) {
    if (error instanceof WorkspacePrepError) {
      throw error;
    }
    throw new WorkspacePrepError("INVALID_BASE_BRANCH", `基线分支不存在或无法解析：${baseBranch}`, { cause: error });
  }
  return baseBranch;
}

export async function verifyIsolatedWorktree(input: {
  cwd: string;
  projectCwd: string;
  expectedBranch?: string | null;
}): Promise<VerifiedWorktreeInfo> {
  const projectRepo = await inspectGitRepositoryRoot(input.projectCwd);
  let canonicalWorktreeCwd: string;
  try {
    canonicalWorktreeCwd = await realpath(input.cwd);
  } catch (error) {
    throw new WorkspacePrepError("WORKTREE_VALIDATION_FAILED", `Worktree 目录不存在或无法访问：${input.cwd}`, {
      cause: error,
    });
  }
  if (canonicalWorktreeCwd === projectRepo.root) {
    throw new WorkspacePrepError("WORKTREE_VALIDATION_FAILED", "目标路径指向主仓库目录，而非隔离 Worktree");
  }
  let gitMarker: Awaited<ReturnType<typeof lstat>>;
  try {
    gitMarker = await lstat(join(canonicalWorktreeCwd, ".git"));
  } catch (error) {
    throw new WorkspacePrepError("WORKTREE_VALIDATION_FAILED", `目标目录缺少 .git 文件，不是有效 Worktree：${canonicalWorktreeCwd}`, {
      cause: error,
    });
  }
  if (!gitMarker.isFile() || gitMarker.isSymbolicLink()) {
    throw new WorkspacePrepError("WORKTREE_VALIDATION_FAILED", `目标目录的 .git 不是标准 linked worktree 指针文件：${canonicalWorktreeCwd}`);
  }
  const worktreeRepo = await inspectGitRepositoryRoot(canonicalWorktreeCwd);
  if (worktreeRepo.gitDir === worktreeRepo.commonGitDir) {
    throw new WorkspacePrepError("WORKTREE_VALIDATION_FAILED", `目标目录是独立主仓库而非 linked worktree：${canonicalWorktreeCwd}`);
  }
  if (worktreeRepo.commonGitDir !== projectRepo.commonGitDir) {
    throw new WorkspacePrepError("WORKTREE_VALIDATION_FAILED", `Worktree 不属于目标项目的 Git 仓库：${canonicalWorktreeCwd}`);
  }
  let currentBranch: string;
  try {
    currentBranch = await runGit(canonicalWorktreeCwd, ["symbolic-ref", "--short", "HEAD"]);
  } catch (error) {
    throw new WorkspacePrepError("WORKTREE_VALIDATION_FAILED", `Worktree 当前处于游离 HEAD 状态而非目标分支`, {
      cause: error,
    });
  }
  if (input.expectedBranch && currentBranch !== input.expectedBranch) {
    throw new WorkspacePrepError(
      "WORKTREE_VALIDATION_FAILED",
      `Worktree 分支不匹配（期望 ${input.expectedBranch}，实际 ${currentBranch}）`,
    );
  }
  return {
    cwd: canonicalWorktreeCwd,
    projectCwd: projectRepo.root,
    branch: currentBranch,
    headSha: worktreeRepo.headSha,
    commonGitDir: worktreeRepo.commonGitDir,
  };
}

function hasValidOwnershipProof(params: {
  createdId: string;
  snapshot: PaseoWorkspace | null;
  projectId: string;
  projectRoot: string;
  branchName: string;
  worktreeSlug: string;
  ownershipToken: string;
  existingWorkspaceIds: ReadonlySet<string> | null;
}): boolean {
  const { createdId, snapshot, projectId, projectRoot, branchName, worktreeSlug, ownershipToken, existingWorkspaceIds } = params;
  if (!createdId) {
    return false;
  }
  if (existingWorkspaceIds?.has(createdId)) {
    return false;
  }
  if (!snapshot) {
    return false;
  }
  if (snapshot.id !== createdId) {
    return false;
  }
  if (snapshot.projectId !== projectId) {
    return false;
  }
  if (snapshot.workspaceKind !== "worktree") {
    return false;
  }
  if (snapshot.workspaceDirectory && resolve(snapshot.workspaceDirectory) === projectRoot) {
    return false;
  }
  const recordedOwner = snapshot.metadata?.[FACTORY_WORKSPACE_OWNER_KEY];
  if (recordedOwner !== undefined) {
    return recordedOwner === ownershipToken;
  }
  if (!existingWorkspaceIds) {
    return false;
  }
  if (snapshot.gitRuntime?.isPaseoOwnedWorktree === false) {
    return false;
  }
  const matchesSlug = snapshot.worktreeSlug === worktreeSlug;
  const matchesBranch = snapshot.gitRuntime?.currentBranch === branchName;
  return matchesSlug || matchesBranch;
}

async function compensateCreatedWorkspace(params: {
  runId?: string;
  paseo: WorkspacePrepPaseoApi;
  createdHandle: WorkspacePrepHandle;
  initialSnapshot: PaseoWorkspace | null;
  projectId: string;
  projectRoot: string;
  branchName: string;
  worktreeSlug: string;
  ownershipToken: string;
  existingWorkspaceIds: ReadonlySet<string> | null;
}): Promise<{ compensated: boolean; note: string }> {
  const {
    paseo,
    createdHandle,
    initialSnapshot,
    projectId,
    projectRoot,
    branchName,
    worktreeSlug,
    ownershipToken,
    existingWorkspaceIds,
  } = params;
  const latestSnapshot = await paseo.workspaces
    .ref(createdHandle.id)
    .refresh()
    .catch(() => initialSnapshot);
  const candidateSnapshot = latestSnapshot ?? initialSnapshot;
  if (params.runId && (!latestSnapshot ||
      latestSnapshot.metadata?.[FACTORY_WORKSPACE_RUN_KEY] !== params.runId ||
      latestSnapshot.metadata?.[FACTORY_WORKSPACE_PROJECT_KEY] !== projectId ||
      latestSnapshot.metadata?.[FACTORY_WORKSPACE_OWNER_KEY] !== ownershipToken ||
      latestSnapshot.metadata?.[FACTORY_WORKSPACE_BRANCH_KEY] !== branchName)) {
    return { compensated: false, note: "无法核实任务归属，已跳过补偿归档" };
  }
  const workspaceDir = candidateSnapshot?.workspaceDirectory ?? createdHandle.directory;
  if (workspaceDir) {
    const resolvedDir = await realpath(workspaceDir).catch(() => resolve(workspaceDir));
    if (resolvedDir === projectRoot) {
      return { compensated: false, note: "工作区目录指向主仓库，已跳过补偿归档以保护现有工作区" };
    }
  }
  const ownsWorkspace = hasValidOwnershipProof({
    createdId: createdHandle.id,
    snapshot: candidateSnapshot,
    projectId,
    projectRoot,
    branchName,
    worktreeSlug,
    ownershipToken,
    existingWorkspaceIds,
  });
  if (!ownsWorkspace) {
    return { compensated: false, note: "未通过所有权校验（可能是已有或漂移的工作区），已跳过补偿归档" };
  }
  try {
    const archiveResult = await paseo.workspaces.archive(createdHandle.id);
    if (archiveResult.error) {
      return { compensated: false, note: `补偿归档失败：${archiveResult.error}` };
    }
    return { compensated: true, note: "已安全补偿归档本次新建的异常工作区" };
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return { compensated: false, note: `补偿归档异常：${detail}` };
  }
}

export async function warmupWorktreeDependencies(input: {
  worktreeCwd: string;
  projectCwd: string;
}): Promise<DependencyWarmupResult> {
  const worktreeCwd = await realpath(input.worktreeCwd).catch(() => resolve(input.worktreeCwd));
  const projectCwd = await realpath(input.projectCwd).catch(() => resolve(input.projectCwd));
  if (worktreeCwd === projectCwd) {
    return {
      status: "skipped",
      symlinkPath: null,
      targetPath: null,
      lockfile: null,
      reason: "worktree 与源项目目录相同，跳过依赖预热",
    };
  }
  const worktreeNodeModules = join(worktreeCwd, "node_modules");
  const existingTarget = await lstat(worktreeNodeModules).catch((error: unknown) => {
    if (isErrnoCode(error, "ENOENT")) {
      return null;
    }
    throw error;
  });
  if (existingTarget) {
    return {
      status: "already_present",
      symlinkPath: existingTarget.isSymbolicLink() ? worktreeNodeModules : null,
      targetPath: null,
      lockfile: null,
      reason: "worktree 已存在 node_modules，无需预热链接",
    };
  }
  const sourceNodeModules = join(projectCwd, "node_modules");
  let sourceNodeModulesStat: Awaited<ReturnType<typeof stat>>;
  let canonicalSourceNodeModules: string;
  try {
    canonicalSourceNodeModules = await realpath(sourceNodeModules);
    sourceNodeModulesStat = await stat(canonicalSourceNodeModules);
  } catch {
    return {
      status: "skipped",
      symlinkPath: null,
      targetPath: null,
      lockfile: null,
      reason: "源仓库不存在 node_modules，跳过依赖预热",
    };
  }
  if (!sourceNodeModulesStat.isDirectory()) {
    return {
      status: "skipped",
      symlinkPath: null,
      targetPath: null,
      lockfile: null,
      reason: "源仓库 node_modules 不是目录，跳过依赖预热",
    };
  }
  const [worktreeDirStat, projectDirStat] = await Promise.all([stat(worktreeCwd), stat(projectCwd)]);
  if (worktreeDirStat.dev !== projectDirStat.dev || worktreeDirStat.dev !== sourceNodeModulesStat.dev) {
    return {
      status: "skipped",
      symlinkPath: null,
      targetPath: null,
      lockfile: null,
      reason: "worktree 与源仓库不在同一本地文件系统，跳过 node_modules 符号链接",
    };
  }
  const matchedLockfiles: string[] = [];
  for (const name of LOCKFILE_CANDIDATES) {
    const sourceLock = join(projectCwd, name);
    const worktreeLock = join(worktreeCwd, name);
    const [sourceLockInfo, worktreeLockInfo] = await Promise.all([
      lstat(sourceLock).catch((error: unknown) => (isErrnoCode(error, "ENOENT") ? null : Promise.reject(error))),
      lstat(worktreeLock).catch((error: unknown) => (isErrnoCode(error, "ENOENT") ? null : Promise.reject(error))),
    ]);
    if (!sourceLockInfo && !worktreeLockInfo) {
      continue;
    }
    if (!sourceLockInfo || !worktreeLockInfo) {
      return {
        status: "skipped",
        symlinkPath: null,
        targetPath: null,
        lockfile: name,
        reason: `源仓库与 worktree 的 lockfile（${name}）存在性不一致，跳过预热`,
      };
    }
    if (sourceLockInfo.isSymbolicLink() || worktreeLockInfo.isSymbolicLink() || !sourceLockInfo.isFile() || !worktreeLockInfo.isFile()) {
      return {
        status: "skipped",
        symlinkPath: null,
        targetPath: null,
        lockfile: name,
        reason: `lockfile（${name}）不是普通文件，跳过预热`,
      };
    }
    const [sourceHash, worktreeHash] = await Promise.all([sha256File(sourceLock), sha256File(worktreeLock)]);
    if (sourceHash !== worktreeHash) {
      return {
        status: "skipped",
        symlinkPath: null,
        targetPath: null,
        lockfile: name,
        reason: `lockfile（${name}）内容哈希不一致，跳过 node_modules 预热`,
      };
    }
    matchedLockfiles.push(name);
  }
  if (matchedLockfiles.length === 0) {
    return {
      status: "skipped",
      symlinkPath: null,
      targetPath: null,
      lockfile: null,
      reason: "未检测到可比对的 lockfile，跳过 node_modules 预热",
    };
  }
  try {
    await symlink(canonicalSourceNodeModules, worktreeNodeModules, "dir");
  } catch (error) {
    if (isErrnoCode(error, "EEXIST")) {
      return {
        status: "already_present",
        symlinkPath: worktreeNodeModules,
        targetPath: canonicalSourceNodeModules,
        lockfile: matchedLockfiles[0],
        reason: "worktree node_modules 在链接时已存在",
      };
    }
    return {
      status: "skipped",
      symlinkPath: null,
      targetPath: null,
      lockfile: matchedLockfiles[0],
      reason: `创建 node_modules 符号链接失败：${error instanceof Error ? error.message : String(error)}`,
    };
  }
  return {
    status: "linked",
    symlinkPath: worktreeNodeModules,
    targetPath: canonicalSourceNodeModules,
    lockfile: matchedLockfiles[0],
    reason: `已根据一致的 ${matchedLockfiles[0]} 安全链接源仓库 node_modules`,
  };
}

async function detectPackageManager(cwd: string): Promise<"pnpm" | "yarn" | "bun" | "npm"> {
  if (await pathExists(join(cwd, "pnpm-lock.yaml"))) return "pnpm";
  if (await pathExists(join(cwd, "yarn.lock"))) return "yarn";
  if ((await pathExists(join(cwd, "bun.lock"))) || (await pathExists(join(cwd, "bun.lockb")))) return "bun";
  return "npm";
}

function formatPackageScriptCommand(pm: "pnpm" | "yarn" | "bun" | "npm", scriptName: string): string {
  if (pm === "npm" && scriptName === "test") {
    return "npm test";
  }
  return `${pm} run ${scriptName}`;
}

export async function detectVerificationCommands(cwd: string): Promise<string[]> {
  const commands: string[] = [];
  const seen = new Set<string>();
  const add = (candidate: string | undefined | null) => {
    const trimmed = candidate?.trim();
    if (!trimmed || seen.has(trimmed)) {
      return;
    }
    seen.add(trimmed);
    commands.push(trimmed);
  };

  const configPath = join(cwd, ".paseo-factory.json");
  if (await pathExists(configPath)) {
    try {
      const [rawConfig, resolvedPlan] = await Promise.all([
        readFile(configPath, "utf8"),
        loadFactoryProjectConfig(cwd),
      ]);
      const explicitConfig = FactoryProjectConfigSchema.parse(JSON.parse(rawConfig));
      if (explicitConfig.verify) {
        add(resolvedPlan.config.verify?.fastCommand ?? explicitConfig.verify.fastCommand);
        add(resolvedPlan.config.verify?.e2eCommand ?? explicitConfig.verify.e2eCommand);
        add(resolvedPlan.config.verify?.visualCommand ?? explicitConfig.verify.visualCommand);
      }
      if (explicitConfig.preview?.buildCommand) {
        add(resolvedPlan.config.preview?.buildCommand ?? explicitConfig.preview.buildCommand);
      }
    } catch {
      void 0;
    }
  }

  const packageJsonPath = join(cwd, "package.json");
  if (await pathExists(packageJsonPath)) {
    try {
      const rawPkg = await readFile(packageJsonPath, "utf8");
      const parsed = JSON.parse(rawPkg) as { scripts?: Record<string, unknown> };
      const scripts = parsed?.scripts;
      if (scripts && typeof scripts === "object") {
        const pm = await detectPackageManager(cwd);
        for (const scriptName of PACKAGE_VERIFY_SCRIPTS) {
          const body = scripts[scriptName];
          if (typeof body !== "string") {
            continue;
          }
          const trimmedBody = body.trim();
          if (!trimmedBody) {
            continue;
          }
          if (scriptName === "test" && DEFAULT_NPM_INIT_TEST_SCRIPT.test(trimmedBody)) {
            continue;
          }
          add(formatPackageScriptCommand(pm, scriptName));
        }
      }
    } catch {
      void 0;
    }
  }

  if (await pathExists(join(cwd, "pyproject.toml"))) {
    add("pytest");
  }
  if (await pathExists(join(cwd, "go.mod"))) {
    add("go test ./...");
  }
  if (await pathExists(join(cwd, "Cargo.toml"))) {
    add("cargo test");
  }

  return commands;
}

async function resolveExistingDirectory(rawPath: string, label: string): Promise<string> {
  let canonical: string;
  try {
    canonical = await realpath(rawPath);
  } catch (error) {
    throw new WorkspacePrepError("INVALID_DIRECTORY", `${label}不存在或无法访问：${rawPath}`, { cause: error });
  }
  let dirStat: Awaited<ReturnType<typeof stat>>;
  try {
    dirStat = await stat(canonical);
  } catch (error) {
    throw new WorkspacePrepError("INVALID_DIRECTORY", `无法读取${label}状态：${canonical}`, { cause: error });
  }
  if (!dirStat.isDirectory()) {
    throw new WorkspacePrepError("INVALID_DIRECTORY", `${label}不是目录：${canonical}`);
  }
  return canonical;
}

async function probeGitDirectory(dirPath: string): Promise<{
  isGitRepo: boolean;
  branch: string | null;
  baseSha: string | null;
}> {
  try {
    const inside = await runGit(dirPath, ["rev-parse", "--is-inside-work-tree"]);
    if (inside !== "true") {
      return { isGitRepo: false, branch: null, baseSha: null };
    }
    const topLevelRaw = await runGit(dirPath, ["rev-parse", "--show-toplevel"]);
    const topLevel = await realpath(topLevelRaw);
    if (topLevel !== dirPath) {
      return { isGitRepo: false, branch: null, baseSha: null };
    }
    const [headSha, branch] = await Promise.all([
      runGit(dirPath, ["rev-parse", "--verify", "HEAD^{commit}"]).catch(() => ""),
      runGit(dirPath, ["symbolic-ref", "--short", "HEAD"]).catch(() => ""),
    ]);
    return {
      isGitRepo: true,
      branch: branch || null,
      baseSha: GIT_SHA_PATTERN.test(headSha) ? headSha : null,
    };
  } catch {
    return { isGitRepo: false, branch: null, baseSha: null };
  }
}

type WorkspaceTarget = {
  projectId: string;
  workspaceId: string;
  cwd: string;
  worktreeIsolated: boolean;
  branch: string | null;
};

export async function verifyFactoryWorkspace(
  paseo: WorkspacePrepPaseoApi,
  target: WorkspaceTarget,
  runId: string,
  expectedOwner?: string | null,
  turnOwners?: Map<string, string>,
): Promise<"owned" | "legacy"> {
  const ws = await paseo.workspaces.ref(target.workspaceId).refresh().catch(() => null);
  if (!ws) throw new WorkspacePrepError("WORKSPACE_NOT_FOUND", "无法读取工厂工作区，已阻断派发");
  if (ws.id !== target.workspaceId || ws.archivingAt || ws.projectId !== target.projectId ||
      !ws.workspaceDirectory || await resolveExistingDirectory(ws.workspaceDirectory, "岗位工作区") !== target.cwd) {
    throw new WorkspacePrepError("WORKTREE_VALIDATION_FAILED", "无法核实工厂工作区的项目、目录或状态，已阻断派发");
  }
  const metadata = ws.metadata;
  const owner = metadata?.[FACTORY_WORKSPACE_OWNER_KEY];
  const turnOwner = turnOwners?.get(target.workspaceId);
  if (!target.worktreeIsolated && !expectedOwner && !turnOwner && owner === undefined &&
      metadata?.[FACTORY_WORKSPACE_RUN_KEY] === undefined && metadata?.[FACTORY_WORKSPACE_PROJECT_KEY] === undefined) {
    return "legacy";
  }
  if (typeof owner !== "string" || !owner.trim() || (expectedOwner && owner !== expectedOwner) ||
      (turnOwner && turnOwner !== owner) || metadata?.[FACTORY_WORKSPACE_RUN_KEY] !== runId || metadata?.[FACTORY_WORKSPACE_PROJECT_KEY] !== target.projectId ||
      (ws.workspaceKind === "worktree") !== target.worktreeIsolated) {
    throw new WorkspacePrepError("WORKTREE_VALIDATION_FAILED", "工厂工作区任务归属不匹配，已阻断派发");
  }
  if (target.worktreeIsolated) {
    if (!target.branch || metadata?.[FACTORY_WORKSPACE_BRANCH_KEY] !== target.branch) {
      throw new WorkspacePrepError("WORKTREE_VALIDATION_FAILED", "无法核实工厂工作树分支");
    }
    await verifyIsolatedWorktree({ cwd: target.cwd, projectCwd: ws.projectRootPath, expectedBranch: target.branch });
  }
  turnOwners?.set(target.workspaceId, owner);
  return "owned";
}

function newFactoryWorkspaceId(): string {
  return `wks_${randomBytes(8).toString("hex")}`;
}

async function existingWorkspaceIdsFor(paseo: WorkspacePrepPaseoApi): Promise<Set<string> | null> {
  try {
    const listed = await paseo.workspaces.list?.();
    return listed ? new Set(listed.entries.map(entry => entry.id)) : null;
  } catch {
    return null;
  }
}

function isInvestigationWorkspaceKind(kind: PaseoWorkspace["workspaceKind"]): boolean {
  return kind === "directory" || kind === "local_checkout";
}

async function isSameDirectoryPath(actual: string | null | undefined, expected: string): Promise<boolean> {
  if (!actual) return false;
  if (actual === expected) return true;
  const resolvedActual = await realpath(actual).catch(() => resolve(actual));
  const resolvedExpected = await realpath(expected).catch(() => resolve(expected));
  return resolvedActual === resolvedExpected;
}

async function compensateInvestigation(
  paseo: WorkspacePrepPaseoApi,
  handle: WorkspacePrepHandle,
  target: WorkspaceTarget,
  runId: string,
  owner: string,
): Promise<{ compensated: boolean; note: string }> {
  const retained = { compensated: false, note: "无法确认安全归档，已保留调查工作区" };
  const safe = async (ws: PaseoWorkspace | null) =>
    Boolean(
      ws &&
      ws.id === target.workspaceId && ws.projectId === target.projectId &&
      isInvestigationWorkspaceKind(ws.workspaceKind) &&
      !ws.worktreeSlug && !ws.gitRuntime?.isPaseoOwnedWorktree &&
      !ws.archivingAt && !ws.setupStatus && !ws.pinnedAt &&
      ws.status === "done" && !ws.lastUserMessageAt && !ws.scripts.length &&
      ws.metadata?.[FACTORY_WORKSPACE_OWNER_KEY] === owner &&
      ws.metadata?.[FACTORY_WORKSPACE_RUN_KEY] === runId &&
      ws.metadata?.[FACTORY_WORKSPACE_PROJECT_KEY] === target.projectId &&
      await isSameDirectoryPath(ws.workspaceDirectory, target.cwd),
    );
  try {
    if (!await safe(handle.current()) || !await safe(await paseo.workspaces.ref(target.workspaceId).refresh())) return retained;
    const result = await paseo.workspaces.archive(target.workspaceId);
    if (result.error || result.workspaceId !== target.workspaceId || !result.archivedAt) {
      return { compensated: false, note: "补偿归档失败或结果未确认" };
    }
    return { compensated: true, note: "已补偿归档本次新建的调查工作区" };
  } catch {
    return { compensated: false, note: "补偿核验或归档失败，未确认归档结果" };
  }
}

type FactoryTargetInput = Pick<PrepareInvestigationWorkspaceInput, "paseo" | "projectId" | "workspaceId">;

async function resolveFactoryTarget(input: FactoryTargetInput) {
  const workspaceId = input.workspaceId?.trim() ?? "";
  const projectId = input.projectId?.trim() ?? "";
  if (!workspaceId && !projectId) {
    throw new WorkspacePrepError("INVALID_INPUT", "必须指定项目（projectId）或工作区（workspaceId）");
  }

  const { paseo } = input;
  const source = workspaceId
    ? await paseo.workspaces.ref(workspaceId).refresh()
    : (await paseo.projects.list()).projects.find((entry) => entry.projectId === projectId);
  if (!source || ("id" in source && (source.id !== workspaceId || source.archivingAt)) ||
      (projectId && source.projectId !== projectId)) {
    throw new WorkspacePrepError(workspaceId ? "WORKSPACE_NOT_FOUND" : "PROJECT_NOT_FOUND", "找不到匹配的项目或工作区");
  }
  const projectName = source.projectCustomName?.trim() || source.projectDisplayName || source.projectId;
  const projectCwd = await resolveExistingDirectory(source.projectRootPath, "项目目录");
  const cwd = "workspaceDirectory" in source
    ? await resolveExistingDirectory(source.workspaceDirectory || "", "工作区目录")
    : projectCwd;
  return { source, projectName, projectCwd, cwd };
}

async function probeFactoryDirectory(cwd: string) {
  const [gitProbe, verificationCommands] = await Promise.all([
    probeGitDirectory(cwd),
    detectVerificationCommands(cwd),
  ]);
  return { ...gitProbe, verificationCommands };
}

export async function probeFactoryTarget(input: FactoryTargetInput): Promise<ProbedFactoryTarget> {
  const { source, projectName, projectCwd, cwd } = await resolveFactoryTarget(input);
  return { projectId: source.projectId, projectName, projectCwd, cwd, ...await probeFactoryDirectory(cwd) };
}

export async function prepareInvestigationWorkspace(
  input: PrepareInvestigationWorkspaceInput,
): Promise<PreparedInvestigationWorkspace> {
  const title = input.title.trim();
  if (!title) {
    throw new WorkspacePrepError("INVALID_INPUT", "任务标题不能为空");
  }
  if (!input.runId?.trim()) throw new WorkspacePrepError("INVALID_INPUT", "缺少工厂任务 ID");
  const { paseo } = input;
  const { source, projectName, projectCwd, cwd } = await resolveFactoryTarget(input);
  const directory = await probeFactoryDirectory(cwd);
  const expected = input.expectedTarget;
  if (expected && (source.projectId !== expected.projectId || projectCwd !== expected.projectCwd ||
      cwd !== expected.cwd || directory.isGitRepo !== expected.isGitRepo)) {
    throw new WorkspacePrepError("INVALID_DIRECTORY", "项目目录或 Git 状态在准备期间发生变化，请重新启动任务");
  }
  const id = newFactoryWorkspaceId();
  const existingIds = await existingWorkspaceIdsFor(paseo);
  if (id === input.workspaceId?.trim() || id === input.originWorkspaceId || existingIds?.has(id)) {
    throw new WorkspacePrepError("WORKTREE_VALIDATION_FAILED", "工作区 ID 冲突，已阻断创建");
  }
  const owner = randomUUID();
  const workspaceTitle = formatFactoryWorkspaceTitle(title);
  const handle = await paseo.workspaces.create({
    workspaceId: id,
    title: workspaceTitle,
    idempotencyKey: `factory:${owner}`,
    metadata: {
      [FACTORY_WORKSPACE_OWNER_KEY]: owner,
      [FACTORY_WORKSPACE_PROJECT_KEY]: source.projectId,
      [FACTORY_WORKSPACE_RUN_KEY]: input.runId,
    },
    source: { kind: "directory", path: cwd, projectId: source.projectId },
  });
  if (handle.id !== id) {
    throw new WorkspacePrepError("WORKTREE_VALIDATION_FAILED", "未创建独立工厂工作区，拒绝复用，已保留返回的工作区");
  }
  const target = { workspaceId: id, projectId: source.projectId, cwd, worktreeIsolated: false, branch: null };
  const rollback = existingIds
    ? () => compensateInvestigation(paseo, handle, target, input.runId, owner)
    : undefined;
  try {
    await verifyFactoryWorkspace(paseo, target, input.runId, owner);
  } catch (error) {
    const compensation = error instanceof WorkspacePrepError && error.code === "WORKSPACE_NOT_FOUND" &&
      rollback
      ? await rollback()
      : { compensated: false, note: "无法确认安全归档，已保留调查工作区" };
    const detail = error instanceof Error ? error.message : String(error);
    throw new WorkspacePrepError("WORKTREE_VALIDATION_FAILED", `${detail}（${id}，${compensation.note}）`, {
      compensated: compensation.compensated, cause: error,
    });
  }

  return {
    projectId: source.projectId,
    projectName,
    projectCwd,
    workspaceId: id,
    workspaceName: workspaceTitle,
    workspaceLabel: await applyWorkspaceLabelBestEffort(handle, input.workspaceLabel),
    cwd,
    ...directory,
    worktreeIsolated: false,
    ownershipToken: owner,
    rollback,
  };
}

async function applyWorkspaceLabelBestEffort(
  handle: WorkspacePrepHandle,
  configuredLabel: string | null = DEFAULT_FACTORY_WORKSPACE_LABEL,
): Promise<string | null> {
  const label = normalizeFactoryWorkspaceLabel(configuredLabel ?? "");
  if (!label || typeof handle.setLabel !== "function") {
    return null;
  }
  try {
    await handle.setLabel(label, { assigned: true });
    return label;
  } catch (error) {
    console.warn(
      `[software-factory] failed to assign workspace label "${label}" to ${handle.id}:`,
      error instanceof Error ? error.message : String(error),
    );
    return null;
  }
}

export async function prepareProjectWorktree(input: PrepareProjectWorktreeInput): Promise<PreparedProjectWorktree> {
  const projectId = input.projectId.trim();
  if (!projectId) {
    throw new WorkspacePrepError("INVALID_INPUT", "必须选择有效项目（projectId 不能为空）");
  }
  const title = input.title.trim();
  if (!title) {
    throw new WorkspacePrepError("INVALID_INPUT", "任务标题不能为空");
  }

  const { projects } = await input.paseo.projects.list();
  const project = projects.find((entry) => entry.projectId === projectId);
  if (!project) {
    throw new WorkspacePrepError("PROJECT_NOT_FOUND", `找不到项目：${projectId}`);
  }
  const projectName = project.projectCustomName?.trim() || project.projectDisplayName || project.projectId;
  if (project.projectKind !== "git") {
    throw new WorkspacePrepError(
      "NOT_GIT_PROJECT",
      `项目「${projectName}」不是 Git 仓库（类型：${project.projectKind}），无法创建隔离 Worktree`,
    );
  }

  const projectRepo = await inspectGitRepositoryRoot(project.projectRootPath);
  if (input.expectedProjectCwd && projectRepo.root !== input.expectedProjectCwd) {
    throw new WorkspacePrepError("INVALID_GIT_REPO", "创建工作树前项目目录发生变化");
  }
  const normalizedBaseBranch = input.baseBranch ? await validateBaseBranch(projectRepo.root, input.baseBranch) : "";

  const workspaceTitle = formatFactoryWorkspaceTitle(title);
  const generated = buildFactoryBranchName(title, input.runId);
  const branchName = input.branchNameOverride?.trim() || generated.branchName;
  const worktreeSlug = input.worktreeSlugOverride?.trim() || generated.worktreeSlug;
  const ownershipToken = randomUUID();

  const existingWorkspaceIds = await existingWorkspaceIdsFor(input.paseo);
  const requestedId = newFactoryWorkspaceId();
  if (requestedId === input.originWorkspaceId || existingWorkspaceIds?.has(requestedId)) {
    throw new WorkspacePrepError("WORKTREE_VALIDATION_FAILED", "工作区 ID 冲突，已阻断创建");
  }
  const createdHandle = await input.paseo.workspaces.create({
    workspaceId: requestedId,
    title: workspaceTitle,
    idempotencyKey: `factory:${ownershipToken}`,
    metadata: {
      [FACTORY_WORKSPACE_OWNER_KEY]: ownershipToken,
      [FACTORY_WORKSPACE_PROJECT_KEY]: project.projectId,
      [FACTORY_WORKSPACE_BRANCH_KEY]: branchName,
      ...(input.runId ? { [FACTORY_WORKSPACE_RUN_KEY]: input.runId } : {}),
    },
    source: {
      kind: "worktree",
      projectId: project.projectId,
      cwd: projectRepo.root,
      action: "branch-off",
      ...(normalizedBaseBranch ? { baseBranch: normalizedBaseBranch } : {}),
      branchName,
      worktreeSlug,
    },
  });

  if (createdHandle.id !== requestedId) {
    throw new WorkspacePrepError("WORKTREE_VALIDATION_FAILED", "未创建指定的独立工厂工作树，拒绝复用或归档");
  }
  const initialSnapshot = createdHandle.current() ?? (await createdHandle.refresh().catch(() => null));

  try {
    if (!createdHandle.id) {
      throw new WorkspacePrepError("WORKTREE_VALIDATION_FAILED", "创建工作区返回的 workspaceId 为空");
    }
    if (existingWorkspaceIds?.has(createdHandle.id)) {
      throw new WorkspacePrepError("WORKTREE_VALIDATION_FAILED", `返回了已存在的工作区（${createdHandle.id}），拒绝复用`);
    }
    if (!initialSnapshot) {
      throw new WorkspacePrepError("WORKTREE_VALIDATION_FAILED", `无法读取新建工作区快照（${createdHandle.id}）`);
    }
    if (initialSnapshot.id !== createdHandle.id) {
      throw new WorkspacePrepError("WORKTREE_VALIDATION_FAILED", `工作区 ID 发生漂移（期望 ${createdHandle.id}，实际 ${initialSnapshot.id}）`);
    }
    if (initialSnapshot.projectId !== project.projectId) {
      throw new WorkspacePrepError(
        "WORKTREE_VALIDATION_FAILED",
        `工作区项目不匹配（期望 ${project.projectId}，实际 ${initialSnapshot.projectId}）`,
      );
    }
    if (initialSnapshot.workspaceKind !== "worktree") {
      throw new WorkspacePrepError(
        "WORKTREE_VALIDATION_FAILED",
        `返回的工作区类型不是隔离 worktree（实际：${initialSnapshot.workspaceKind}）`,
      );
    }
    const recordedOwner = initialSnapshot.metadata?.[FACTORY_WORKSPACE_OWNER_KEY];
    if (initialSnapshot.archivingAt || recordedOwner !== ownershipToken ||
        initialSnapshot.metadata?.[FACTORY_WORKSPACE_PROJECT_KEY] !== projectId ||
        (input.runId && initialSnapshot.metadata?.[FACTORY_WORKSPACE_RUN_KEY] !== input.runId) ||
        initialSnapshot.metadata?.[FACTORY_WORKSPACE_BRANCH_KEY] !== branchName) {
      throw new WorkspacePrepError("WORKTREE_VALIDATION_FAILED", "新建工作区所有权标记不匹配，疑似发生漂移");
    }
    const workspaceDir = initialSnapshot.workspaceDirectory ?? createdHandle.directory;
    if (!workspaceDir) {
      throw new WorkspacePrepError("WORKTREE_VALIDATION_FAILED", `新建工作区缺少目录路径（${createdHandle.id}）`);
    }

    const verified = await verifyIsolatedWorktree({
      cwd: workspaceDir,
      projectCwd: projectRepo.root,
      expectedBranch: branchName,
    });

    const warmup: DependencyWarmupResult = input.skipWarmup
      ? {
          status: "skipped",
          symlinkPath: null,
          targetPath: null,
          lockfile: null,
          reason: "调用方已跳过依赖预热",
        }
      : await warmupWorktreeDependencies({
          worktreeCwd: verified.cwd,
          projectCwd: verified.projectCwd,
        });

    const verificationCommands = await detectVerificationCommands(verified.cwd);
    const appliedWorkspaceLabel = await applyWorkspaceLabelBestEffort(createdHandle, input.workspaceLabel);

    return {
      projectId: project.projectId,
      projectName,
      projectCwd: verified.projectCwd,
      workspaceId: initialSnapshot.id,
      workspaceName: initialSnapshot.title?.trim() || initialSnapshot.name || workspaceTitle,
      workspaceLabel: appliedWorkspaceLabel,
      cwd: verified.cwd,
      branch: verified.branch,
      baseSha: verified.headSha,
      ownershipToken,
      verificationCommands,
      warmup,
    };
  } catch (error) {
    const compensation = await compensateCreatedWorkspace({
      runId: input.runId,
      paseo: input.paseo,
      createdHandle,
      initialSnapshot,
      projectId: project.projectId,
      projectRoot: projectRepo.root,
      branchName,
      worktreeSlug,
      ownershipToken,
      existingWorkspaceIds,
    });
    const baseMessage = error instanceof Error ? error.message : String(error);
    throw new WorkspacePrepError(
      "WORKTREE_VALIDATION_FAILED",
      `${baseMessage}（${compensation.note}）`,
      { compensated: compensation.compensated, cause: error },
    );
  }
}

async function unlinkWarmupNodeModulesIfSafe(worktreeCwd: string, projectCwd: string): Promise<boolean> {
  const worktreeNodeModules = join(worktreeCwd, "node_modules");
  let linkStat: Awaited<ReturnType<typeof lstat>>;
  try {
    linkStat = await lstat(worktreeNodeModules);
  } catch {
    return false;
  }
  if (!linkStat.isSymbolicLink()) {
    return false;
  }
  const rawTarget = await readlink(worktreeNodeModules);
  const resolvedTarget = resolve(dirname(worktreeNodeModules), rawTarget);
  const canonicalTarget = await realpath(resolvedTarget).catch(() => resolvedTarget);
  const expectedProjectNodeModules = await realpath(join(projectCwd, "node_modules")).catch(() =>
    resolve(projectCwd, "node_modules"),
  );
  if (canonicalTarget !== expectedProjectNodeModules) {
    return false;
  }
  await unlink(worktreeNodeModules);
  return true;
}

export async function cleanupPreparedWorktree(
  input: CleanupPreparedWorktreeInput,
): Promise<CleanupPreparedWorktreeResult> {
  const workspaceId = input.workspaceId.trim();
  const rawCwd = input.cwd.trim();
  const rawProjectCwd = input.projectCwd.trim();
  if (!workspaceId || !rawCwd || !rawProjectCwd) {
    throw new WorkspacePrepError("CLEANUP_REFUSED", "清理参数不完整（workspaceId、cwd、projectCwd 均为必填）");
  }

  const projectRepo = await inspectGitRepositoryRoot(rawProjectCwd);
  if (resolve(rawCwd) === projectRepo.root || resolve(rawCwd) === resolve(rawProjectCwd)) {
    throw new WorkspacePrepError("CLEANUP_REFUSED", "拒绝清理主仓库目录：只能清理隔离 Worktree");
  }

  const cwdExists = await lstat(rawCwd).then(() => true, () => false);
  let canonicalCwd: string | null = null;
  if (cwdExists) {
    try {
      const verified = await verifyIsolatedWorktree({
        cwd: rawCwd,
        projectCwd: projectRepo.root,
        expectedBranch: input.expectedBranch ?? null,
      });
      canonicalCwd = verified.cwd;
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      throw new WorkspacePrepError("CLEANUP_REFUSED", `拒绝清理非隔离 Worktree：${detail}`, { cause: error });
    }
  }

  const snapshot = await input.paseo.workspaces
    .ref(workspaceId)
    .refresh()
    .catch(() => null);

  if (!snapshot) {
    if (!cwdExists) {
      return {
        cleaned: true,
        alreadyArchived: true,
        archivedAt: null,
        removedSymlink: false,
        reason: "工作区已被归档且目录已不存在",
      };
    }
    throw new WorkspacePrepError("CLEANUP_REFUSED", `无法在 Paseo 中核实工作区（${workspaceId}），已中止清理`);
  }

  if (snapshot.id !== workspaceId) {
    throw new WorkspacePrepError("CLEANUP_REFUSED", `工作区 ID 不匹配（期望 ${workspaceId}，实际 ${snapshot.id}）`);
  }
  if (snapshot.workspaceKind !== "worktree") {
    throw new WorkspacePrepError(
      "CLEANUP_REFUSED",
      `拒绝归档非 worktree 类型工作区（${snapshot.workspaceKind}）`,
    );
  }
  if (snapshot.projectRootPath) {
    const snapshotProjectRoot = await realpath(snapshot.projectRootPath).catch(() => resolve(snapshot.projectRootPath));
    if (snapshotProjectRoot !== projectRepo.root) {
      throw new WorkspacePrepError(
        "CLEANUP_REFUSED",
        `工作区所属项目与目标仓库不匹配（期望 ${projectRepo.root}，实际 ${snapshotProjectRoot}），拒绝清理`,
      );
    }
  }
  const recordedOwner = snapshot.metadata?.[FACTORY_WORKSPACE_OWNER_KEY];
  if (input.ownershipToken && recordedOwner !== undefined && recordedOwner !== input.ownershipToken) {
    throw new WorkspacePrepError("CLEANUP_REFUSED", "工作区所有权标记不匹配，拒绝清理");
  }
  if (snapshot.workspaceDirectory) {
    const snapshotDir = await realpath(snapshot.workspaceDirectory).catch(() => resolve(snapshot.workspaceDirectory!));
    if (snapshotDir === projectRepo.root) {
      throw new WorkspacePrepError("CLEANUP_REFUSED", "工作区目录指向主仓库，拒绝归档");
    }
    if (canonicalCwd && snapshotDir !== canonicalCwd) {
      throw new WorkspacePrepError(
        "CLEANUP_REFUSED",
        `工作区目录发生漂移（期望 ${canonicalCwd}，实际 ${snapshotDir}），拒绝清理`,
      );
    }
  }

  if (snapshot.archivingAt) {
    return {
      cleaned: true,
      alreadyArchived: true,
      archivedAt: snapshot.archivingAt,
      removedSymlink: false,
      reason: "工作区已处于归档状态",
    };
  }

  const removedSymlink = canonicalCwd
    ? await unlinkWarmupNodeModulesIfSafe(canonicalCwd, projectRepo.root).catch(() => false)
    : false;

  const archiveResult = await input.paseo.workspaces.archive(workspaceId);
  if (archiveResult.error) {
    throw new WorkspacePrepError("ARCHIVE_FAILED", `归档 Worktree 工作区失败：${archiveResult.error}`);
  }

  return {
    cleaned: true,
    alreadyArchived: false,
    archivedAt: archiveResult.archivedAt,
    removedSymlink,
  };
}

const MAX_AGENT_LIST_PAGES = 20;

export async function archiveOwnedInvestigationWorkspace(
  input: ArchiveOwnedInvestigationWorkspaceInput,
): Promise<ArchiveOwnedInvestigationWorkspaceResult> {
  const retain = (reason: string): ArchiveOwnedInvestigationWorkspaceResult => ({
    archived: false,
    alreadyArchived: false,
    archivedAt: null,
    reason,
  });
  const workspaceId = input.workspaceId.trim();
  const projectId = input.projectId.trim();
  const runId = input.runId.trim();
  const owner = input.owner.trim();
  if (!workspaceId || !projectId || !runId || !owner) {
    return retain("归档参数不完整");
  }
  const originWorkspaceId = input.originWorkspaceId?.trim() || null;
  if (workspaceId === originWorkspaceId || input.protectedWorkspaceIds?.has(workspaceId)) {
    return retain("工作区受保护，已保留");
  }

  let snapshot: PaseoWorkspace | null;
  try {
    snapshot = await input.paseo.workspaces.ref(workspaceId).refresh();
  } catch {
    return retain("无法读取工作区状态，已保留");
  }
  if (!snapshot) {
    return { archived: true, alreadyArchived: true, archivedAt: null, reason: "工作区已不存在或已归档" };
  }
  if (snapshot.id !== workspaceId) {
    return retain("工作区 ID 不匹配，已保留");
  }
  if (snapshot.archivingAt) {
    return { archived: true, alreadyArchived: true, archivedAt: snapshot.archivingAt, reason: "工作区已处于归档状态" };
  }
  if (!isInvestigationWorkspaceKind(snapshot.workspaceKind)) {
    return retain(`拒绝归档非调查类型工作区（${snapshot.workspaceKind}）`);
  }
  if (snapshot.worktreeSlug || snapshot.gitRuntime?.isPaseoOwnedWorktree) {
    return retain("工作区指向托管 Worktree，已保留");
  }
  if (snapshot.projectId !== projectId) {
    return retain("工作区所属项目不匹配，已保留");
  }
  if (
    snapshot.metadata?.[FACTORY_WORKSPACE_OWNER_KEY] !== owner ||
    snapshot.metadata?.[FACTORY_WORKSPACE_RUN_KEY] !== runId ||
    snapshot.metadata?.[FACTORY_WORKSPACE_PROJECT_KEY] !== projectId
  ) {
    return retain("工作区任务归属或所有权不匹配，已保留");
  }
  if (snapshot.pinnedAt) {
    return retain("工作区已固定，已保留");
  }
  if (snapshot.setupStatus === "running") {
    return retain("工作区仍在初始化，已保留");
  }
  if (snapshot.scripts.some((script) => script.lifecycle === "running")) {
    return retain("工作区存在运行中脚本，已保留");
  }

  const terminalsApi = input.paseo.terminals;
  if (!terminalsApi?.list) {
    return retain("无法核实工作区终端，已保留");
  }
  try {
    const listedTerminals = await terminalsApi.list({ workspaceId });
    if (listedTerminals.entries.some((terminal) => terminal.workspaceId === workspaceId)) {
      return retain("工作区存在打开的终端，已保留");
    }
  } catch {
    return retain("读取工作区终端失败，已保留");
  }

  const agentsApi = input.paseo.agents;
  if (!agentsApi?.list) {
    return retain("无法核实工作区会话，已保留");
  }
  try {
    let cursor: string | undefined;
    for (let page = 0; page < MAX_AGENT_LIST_PAGES; page++) {
      const listedAgents = await agentsApi.list({
        scope: "active",
        includeBackground: true,
        filter: { includeArchived: false, includeInternal: true, includeBackground: true },
        page: { limit: 200, ...(cursor ? { cursor } : {}) },
      });
      for (const { agent } of listedAgents.entries) {
        if (agent.workspaceId !== workspaceId || agent.archivedAt) continue;
        if (agent.labels?.[FACTORY_RUN_LABEL] !== runId) {
          return retain("工作区存在外部会话，已保留");
        }
        if (
          !input.allowRunningOwnAgents &&
          (agent.status === "running" || agent.status === "initializing" || Boolean(agent.activeTurn))
        ) {
          return retain("工作区存在运行中会话，已保留");
        }
      }
      if (!listedAgents.pageInfo.hasMore) break;
      if (!listedAgents.pageInfo.nextCursor || page === MAX_AGENT_LIST_PAGES - 1) {
        return retain("会话列表未完整读取，已保留");
      }
      cursor = listedAgents.pageInfo.nextCursor;
    }
  } catch {
    return retain("读取工作区会话失败，已保留");
  }

  try {
    const archiveResult = await input.paseo.workspaces.archive(workspaceId);
    if (archiveResult.error || archiveResult.workspaceId !== workspaceId || !archiveResult.archivedAt) {
      return retain(archiveResult.error ? `归档调查工作区失败：${archiveResult.error}` : "归档结果未确认，已保留");
    }
    return {
      archived: true,
      alreadyArchived: false,
      archivedAt: archiveResult.archivedAt,
    };
  } catch {
    return retain("归档调查工作区异常，已保留");
  }
}
