import { EMPTY_TEST_EVIDENCE, getCheckIssue, latestCheckRunsByCommand } from "../../shared/factory-evidence";
import { execFile } from "node:child_process";
import { access, lstat, realpath } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import {
  FactoryDeliverySchema,
  FactoryPrTitleSchema,
  type FactoryRun,
  type FactoryCleanupReceipt,
  type FactoryRemoteDeliveryIntent,
  type FactoryDelivery,
  type FactoryDeliveryMode,
  type FactoryPrMergeMethod,
  type FactoryPrPlatform,
} from "../../shared/factory";
import { assertConversationDelivery, canAutoMerge, isConversationRun } from "./conversation-policy";
import { GITHUB_REVIEW_QUERY, evaluateGitHubReview } from "./github-review";
import { evaluateGiteaChecks, evaluateGitHubStatusCheckRollup, type PrCiStatusResult } from "./pr-ci";
import type { ReconciledPrEvidence } from "./state-machine";
import {
  WorkspacePrepError,
  cleanupPreparedWorktree,
  verifyIsolatedWorktree,
  type WorkspacePrepPaseoApi,
  type CleanupPreparedWorktreeInput,
} from "./workspace-prep";

export type { PrCiStatusResult } from "./pr-ci";

export class RemoteDeliveryDriftError extends Error {
  readonly code = "REMOTE_HEAD_DRIFT" as const;
  readonly prNumber: number;
  readonly expectedHeadSha: string;
  readonly actualHeadSha: string | undefined;

  constructor(prNumber: number, expectedHeadSha: string, actualHeadSha: string | undefined) {
    const expectedShort = expectedHeadSha.slice(0, 8);
    const actualShort = actualHeadSha ? actualHeadSha.slice(0, 8) : "未知";
    super(`PR #${prNumber} 远端 HEAD 已变化，提交无法核实（期望 ${expectedShort}，实际 ${actualShort}），请人工核对`);
    this.name = "RemoteDeliveryDriftError";
    this.prNumber = prNumber;
    this.expectedHeadSha = expectedHeadSha;
    this.actualHeadSha = actualHeadSha;
  }
}

const execFileAsync = promisify(execFile);

export type DeliveryCommandRunner = (
  command: string,
  args: readonly string[],
  cwd: string,
  signal?: AbortSignal,
) => Promise<{ stdout: string; stderr: string }>;

type RemoteDeliveryOptions = {
  remoteIntent?: FactoryRemoteDeliveryIntent;
  recoverLegacyPr?: boolean;
  onRemoteIntent?: (intent: FactoryRemoteDeliveryIntent) => Promise<void>;
};

export type DeliverRunInput = RemoteDeliveryOptions & {
  run: Pick<FactoryRun, "id" | "title" | "workspaceId" | "cwd" | "branch" | "baseSha" | "build" | "review"> &
    Partial<Pick<FactoryRun, "executionKind" | "worktreeIsolated" | "checkRuns" | "stopAt" | "autoMergePr" | "originAgentId" | "originWorkspaceId" | "prUrl" | "prNumber" | "prPlatform" | "projectId" | "prTitle" | "requirementRevision">>;
  mode: FactoryDeliveryMode;
  projectCwd?: string | null;
  targetBranch?: string | null;
  prTitle?: string | null;
  prBody?: string | null;
  note?: string | null;
  cleanupWorktree?: boolean;
  priorPrDelivery?: Pick<FactoryDelivery, "prUrl" | "prNumber" | "prPlatform" | "targetBranch" | "commitSha" | "worktreeCleaned" | "workspaceArchived" | "cleanup" | "previewReleased">;
  onConfirmed?: (receipt: FactoryDelivery) => Promise<void>;
  onCleanup?: (execute: () => Promise<FactoryDelivery>) => Promise<FactoryDelivery>;
  onReleasePreview?: () => Promise<void>;
  assertOpen?: () => void;
  ownershipToken?: string | null;
  cleanup?: CleanupPreparedWorktreeInput["cleanup"];
  paseo?: WorkspacePrepPaseoApi;
  exec?: DeliveryCommandRunner;
  now?: () => string;
};

export type DiscardDeliveryInput = {
  workspaceId: string;
  cwd: string;
  projectCwd?: string | null;
  expectedHeadSha?: string;
  branch?: string | null;
  ownershipToken?: string | null;
  cleanup?: CleanupPreparedWorktreeInput["cleanup"];
  paseo?: WorkspacePrepPaseoApi;
  exec?: DeliveryCommandRunner;
};

export type DiscardDeliveryResult = {
  cleaned: boolean;
  receipt?: FactoryCleanupReceipt;
  reason?: string;
};

type ParsedRemote = {
  platform: "github" | "gitea";
  host: string;
  slug: string;
};

function sanitizeGitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    GIT_TERMINAL_PROMPT: "0",
    GIT_NO_REPLACE_OBJECTS: "1",
  };
  for (const key of ["PATH", "HOME", "USER", "LOGNAME", "TMPDIR", "LANG", "LC_ALL", "SSH_AUTH_SOCK"]) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  return env;
}

const defaultExec: DeliveryCommandRunner = async (command, args, cwd, signal) => {
  const result = await execFileAsync(command, [...args], {
    cwd,
    signal,
    env: sanitizeGitEnv(),
    timeout: 60_000,
    maxBuffer: 4 * 1024 * 1024,
    windowsHide: true,
  });
  return { stdout: result.stdout, stderr: result.stderr };
};

async function git(exec: DeliveryCommandRunner, cwd: string, args: readonly string[]): Promise<string> {
  const result = await exec("git", ["--no-pager", ...args], cwd);
  return result.stdout.trim();
}

export async function readCleanDeliveryHead(exec: DeliveryCommandRunner = defaultExec, cwd: string): Promise<string | null> {
  const pathspec = await hasSymlinkedNodeModules(cwd) ? ["--", ".", ":!node_modules"] : [];
  if (await git(exec, cwd, ["status", "--porcelain", ...pathspec])) return null;
  const head = await git(exec, cwd, ["rev-parse", "HEAD"]);
  return GIT_FULL_SHA_RE.test(head) ? head : null;
}

export async function isCommitAncestor(
  cwd: string,
  ancestorSha: string,
  exec: DeliveryCommandRunner = defaultExec,
): Promise<boolean> {
  if (!GIT_FULL_SHA_RE.test(ancestorSha)) return false;
  try {
    await git(exec, cwd, ["merge-base", "--is-ancestor", ancestorSha, "HEAD"]);
    return true;
  } catch {
    return false;
  }
}

export async function inspectRecoveryWorktree(
  cwd: string, baseSha: string | null, exec: DeliveryCommandRunner = defaultExec,
): Promise<{ dirty: boolean; advanced: boolean; head: string }> {
  if (!baseSha || !GIT_FULL_SHA_RE.test(baseSha)) throw new Error("无法核实工作树基线");
  const head = await git(exec, cwd, ["rev-parse", "HEAD"]);
  if (!GIT_FULL_SHA_RE.test(head)) throw new Error("无法核实工作树 HEAD");
  await git(exec, cwd, ["merge-base", "--is-ancestor", baseSha, head]).catch(() => {
    throw new Error("当前 HEAD 无法核实为原基线的后代，请核对工作树历史");
  });
  const pathspec = await hasSymlinkedNodeModules(cwd) ? ["--", ".", ":!node_modules"] : [];
  return {
    dirty: Boolean(await git(exec, cwd, ["--no-optional-locks", "status", "--porcelain", "--untracked-files=normal", ...pathspec])),
    head,
    advanced: head.toLowerCase() !== baseSha.toLowerCase(),
  };
}

function errorDetail(error: unknown): string {
  if (error instanceof Error) {
    const stderr = (error as { stderr?: unknown }).stderr;
    if (typeof stderr === "string" && stderr.trim().length > 0) {
      return stderr.trim().slice(0, 400);
    }
    return error.message;
  }
  return String(error);
}

export function parseRemotePlatform(remoteUrl: string): ParsedRemote | null {
  const trimmed = remoteUrl.trim();
  if (!trimmed) return null;
  let host = "";
  let path = "";
  const scp = /^(?:[^@/\s]+@)?([^:/\s]+):(.+)$/.exec(trimmed);
  if (scp && !trimmed.includes("://")) {
    host = scp[1];
    path = scp[2];
  } else {
    try {
      const parsed = new URL(trimmed);
      host = parsed.hostname;
      path = parsed.pathname;
    } catch {
      return null;
    }
  }
  const slug = path.replace(/^\/+/, "").replace(/\.git$/i, "").replace(/\/+$/, "");
  if (!host || !slug.includes("/")) return null;
  const platform = host.toLowerCase() === "github.com" ? "github" : "gitea";
  return { platform, host, slug };
}

function extractPrUrl(text: string): string | null {
  const match = /https?:\/\/[^\s"'<>]+/i.exec(text);
  return match ? match[0] : null;
}

function extractPrNumber(url: string | null, fallbackText?: string): number | null {
  if (url) {
    const match = /\/pulls?\/(\d+)(?:[/?#]|$)/i.exec(url);
    if (match) return Number(match[1]);
  }
  if (fallbackText) {
    const match = /#(\d+)\b/.exec(fallbackText);
    if (match) return Number(match[1]);
  }
  return null;
}

export type OpenOrUpdatePrInput = RemoteDeliveryOptions & {
  priorPrDelivery?: DeliverRunInput["priorPrDelivery"];
  run: DeliverRunInput["run"] & Partial<Pick<FactoryRun, "preview" | "prUrl" | "prNumber">>;
  projectCwd?: string | null;
  targetBranch?: string | null;
  prTitle?: string | null;
  prBody?: string | null;
  assertOpen?: () => void;
  exec?: DeliveryCommandRunner;
};

export type OpenOrUpdatePrResult = {
  platform: FactoryPrPlatform;
  prUrl: string | null;
  prNumber: number | null;
  branch: string;
  commitSha: string;
  targetBranch?: string | null;
  merged?: boolean;
  mergeCommitSha?: string;
};

export type MergePrAndCleanupInput = {
  run: DeliverRunInput["run"] & Partial<Pick<FactoryRun, "prUrl" | "prNumber" | "prPlatform" | "stopAt">>;
  platform: FactoryPrPlatform;
  prNumber: number | null;
  prUrl: string | null;
  projectCwd?: string | null;
  targetBranch?: string | null;
  expectedHeadSha: string;
  onMergeIntent?: () => Promise<void>;
  autoMergeEnabled: boolean;
  mergeMethod?: FactoryPrMergeMethod;
  deleteRemoteBranch?: boolean;
  cleanupWorktree?: boolean;
  releasePreview?: boolean;
  onReleasePreview?: () => Promise<void>;
  onConfirmed?: (receipt: FactoryDelivery) => Promise<void>;
  onCleanup?: DeliverRunInput["onCleanup"];
  assertOpen?: () => void;
  ownershipToken?: string | null;
  cleanup?: CleanupPreparedWorktreeInput["cleanup"];
  paseo?: WorkspacePrepPaseoApi;
  exec?: DeliveryCommandRunner;
  now?: () => string;
};

export const GIT_FULL_SHA_RE = /^[a-f0-9]{40,64}$/i;

const PROTECTED_BRANCH_NAMES = new Set([
  "main",
  "master",
  "develop",
  "dev",
  "release",
  "production",
  "prod",
  "trunk",
]);

function normalizeBranchRefName(raw: string): string {
  return raw.trim().replace(/^refs\/heads\//i, "");
}

export function isProtectedBranchName(branch: string): boolean {
  const normalized = normalizeBranchRefName(branch).toLowerCase();
  if (!normalized) return false;
  if (PROTECTED_BRANCH_NAMES.has(normalized)) return true;
  if (normalized.startsWith("release/")) return true;
  return false;
}

function assertSafePrBranch(
  branch: string,
  targetBranch: string | null | undefined,
  actionLabel: string,
): string {
  const normalized = normalizeBranchRefName(branch);
  if (!normalized || normalized === "HEAD" || normalized.startsWith("-") || /\s/.test(normalized)) {
    throw new Error(`无效的开发分支名（${branch || "空"}），拒绝${actionLabel}`);
  }
  if (isProtectedBranchName(normalized)) {
    throw new Error(`拒绝针对保护分支 ${normalized} 执行${actionLabel}，请使用独立的隔离开发分支`);
  }
  const normalizedTarget = targetBranch ? normalizeBranchRefName(targetBranch) : "";
  if (normalizedTarget && normalized.toLowerCase() === normalizedTarget.toLowerCase()) {
    throw new Error(`开发分支 ${normalized} 与目标分支 ${normalizedTarget} 相同，拒绝${actionLabel}`);
  }
  return normalized;
}

async function verifyIsolatedPrPushWorktree(input: {
  run: Pick<DeliverRunInput["run"], "cwd" | "branch" | "executionKind" | "worktreeIsolated">;
  projectCwd?: string | null;
  targetBranch?: string | null;
  exec: DeliveryCommandRunner;
  actionLabel: string;
}): Promise<{ worktreeCwd: string; projectCwd: string; branch: string }> {
  if (input.run.executionKind === "ops-local") {
    throw new Error(`运维/调研任务不支持${input.actionLabel}`);
  }
  if (input.run.worktreeIsolated === false) {
    throw new Error(`拒绝在非隔离工作区执行${input.actionLabel}，必须使用独立隔离 Worktree`);
  }

  const worktreeCwd = await realpath(input.run.cwd).catch(() => resolve(input.run.cwd));
  let projectCwd: string;
  if (input.projectCwd?.trim()) {
    projectCwd = await realpath(input.projectCwd).catch(() => resolve(input.projectCwd!));
  } else {
    try {
      projectCwd = await resolveProjectRepoRoot(worktreeCwd, defaultExec);
    } catch (error) {
      throw new Error(`无法确认隔离 Worktree 所属主仓库，拒绝${input.actionLabel}：${errorDetail(error)}`);
    }
  }

  if (worktreeCwd === projectCwd) {
    throw new Error(`当前目录即为目标主仓库，拒绝在主仓库直接执行${input.actionLabel}`);
  }

  const expectedBranch = input.run.branch?.trim() ? normalizeBranchRefName(input.run.branch) : null;
  const verifiedWorktree = await verifyIsolatedWorktree({
    cwd: worktreeCwd,
    projectCwd,
    expectedBranch,
  });

  const normalizedTarget = input.targetBranch?.trim() || null;
  const mainRepoBranch = await git(defaultExec, projectCwd, ["symbolic-ref", "--quiet", "--short", "HEAD"]).catch(
    () => "",
  );

  const verifiedBranch = assertSafePrBranch(verifiedWorktree.branch, normalizedTarget, input.actionLabel);
  if (mainRepoBranch && verifiedBranch.toLowerCase() === normalizeBranchRefName(mainRepoBranch).toLowerCase()) {
    throw new Error(`开发分支 ${verifiedBranch} 与主仓库当前分支 ${mainRepoBranch} 相同，拒绝${input.actionLabel}`);
  }

  const execBranchRaw = await git(input.exec, worktreeCwd, ["symbolic-ref", "--quiet", "--short", "HEAD"]).catch(
    (error) => {
      throw new Error(
        `无法读取当前工作区分支（可能处于 detached HEAD），拒绝${input.actionLabel}：${errorDetail(error)}`,
      );
    },
  );
  const execBranch = assertSafePrBranch(execBranchRaw, normalizedTarget, input.actionLabel);
  if (expectedBranch && execBranch !== expectedBranch) {
    throw new Error(`工作区分支不匹配（期望 ${expectedBranch}，实际 ${execBranch}），拒绝${input.actionLabel}`);
  }
  if (mainRepoBranch && execBranch.toLowerCase() === normalizeBranchRefName(mainRepoBranch).toLowerCase()) {
    throw new Error(`开发分支 ${execBranch} 与主仓库当前分支 ${mainRepoBranch} 相同，拒绝${input.actionLabel}`);
  }

  return { worktreeCwd, projectCwd, branch: execBranch };
}

function buildDefaultPrBody(run: DeliverRunInput["run"], note?: string | null): string {
  const lines: string[] = [];
  if (run.build?.summary) {
    lines.push("## Summary", run.build.summary);
  }
  if (run.review?.summary) {
    lines.push("", "## Review", run.review.summary);
  }
  if (note?.trim()) {
    lines.push("", "## Notes", note.trim());
  }
  return lines.join("\n").trim() || run.title;
}

export async function hasRepoGitChanges(
  cwd: string,
  baseSha?: string | null,
  exec: DeliveryCommandRunner = defaultExec,
): Promise<boolean> {
  const excludeNodeModules = await hasSymlinkedNodeModules(cwd);
  const pathspec = excludeNodeModules ? ["--", ".", ":!node_modules"] : [];
  const status = await git(exec, cwd, ["status", "--porcelain", ...pathspec]).catch(() => "");
  if (status.trim().length > 0) return true;
  const candidateBase = baseSha?.trim();
  if (candidateBase && /^[a-f0-9]{7,64}$/i.test(candidateBase)) {
    const headSha = await git(exec, cwd, ["rev-parse", "HEAD"]).catch(() => "");
    if (headSha && headSha !== candidateBase) {
      const diffNames = await git(exec, cwd, ["diff", "--name-only", candidateBase, "HEAD"]).catch(() => "");
      if (diffNames.trim().length > 0) return true;
    }
  }
  return false;
}

export async function resolveProjectRepoRoot(
  cwd: string,
  exec: DeliveryCommandRunner = defaultExec,
): Promise<string> {
  const commonDirRaw = await git(exec, cwd, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
  const commonDir = await realpath(commonDirRaw).catch(() => resolve(cwd, commonDirRaw));
  const candidate = dirname(commonDir);
  const topLevelRaw = await git(exec, candidate, ["rev-parse", "--show-toplevel"]);
  return realpath(topLevelRaw).catch(() => resolve(topLevelRaw));
}

async function hasSymlinkedNodeModules(cwd: string): Promise<boolean> {
  try {
    const info = await lstat(join(cwd, "node_modules"));
    return info.isSymbolicLink();
  } catch {
    return false;
  }
}

async function ensureWorktreeCommitted(
  cwd: string,
  commitMessage: string,
  exec: DeliveryCommandRunner,
): Promise<{ branch: string; commitSha: string; autoCommitted: boolean }> {
  const excludeNodeModules = await hasSymlinkedNodeModules(cwd);
  const pathspec = excludeNodeModules ? ["--", ".", ":!node_modules"] : [];
  const status = await git(exec, cwd, ["status", "--porcelain", ...pathspec]);
  let autoCommitted = false;
  if (status.length > 0) {
    if (excludeNodeModules) {
      const stagedDependency = await git(exec, cwd, ["diff", "--cached", "--name-only", "--", "node_modules"]);
      if (stagedDependency) {
        throw new Error("node_modules 软链路径已有暂存改动，拒绝自动提交");
      }
    }
    const addPathspec = excludeNodeModules ? ["--", ".", ":(top,exclude,glob)node_module[s]"] : [];
    await git(exec, cwd, ["add", "-A", ...addPathspec]);
    const staged = await git(exec, cwd, ["diff", "--cached", "--name-only"]);
    if (staged.length > 0) {
      await git(exec, cwd, ["commit", "-m", commitMessage]);
      autoCommitted = true;
    }
  }
  const branch = await git(exec, cwd, ["symbolic-ref", "--quiet", "--short", "HEAD"]);
  const commitSha = await git(exec, cwd, ["rev-parse", "HEAD"]);
  return { branch, commitSha, autoCommitted };
}

async function maybeCleanupWorktree(input: {
  shouldCleanup: boolean;
  workspaceId: string;
  cwd: string;
  projectCwd: string;
  branch: string;
  expectedHeadSha?: string;
  ownershipToken?: string | null;
  cleanup?: CleanupPreparedWorktreeInput["cleanup"];
  paseo?: WorkspacePrepPaseoApi;
  exec: DeliveryCommandRunner;
}): Promise<{ cleaned: boolean; warning?: string; receipt: FactoryCleanupReceipt }> {
  if (!input.shouldCleanup) {
    return { cleaned: false, receipt: { workspaceId: input.workspaceId, status: "skipped", reason: "未启用工作树清理" } };
  }
  try {
    const result = await discardDelivery({
      workspaceId: input.workspaceId,
      cwd: input.cwd,
      projectCwd: input.projectCwd,
      branch: input.branch,
      expectedHeadSha: input.expectedHeadSha,
      ownershipToken: input.ownershipToken,
      cleanup: input.cleanup,
      paseo: input.paseo,
      exec: input.exec,
    });
    return { cleaned: result.cleaned, warning: result.reason, receipt: result.receipt! };
  } catch (error) {
    const reason = errorDetail(error);
    return { cleaned: false, warning: reason, receipt: { workspaceId: input.workspaceId, status: "skipped", reason } };
  }
}

export async function discardDelivery(input: DiscardDeliveryInput): Promise<DiscardDeliveryResult> {
  const exec = input.exec ?? defaultExec;
  const projectCwd = input.projectCwd?.trim()
    ? await realpath(input.projectCwd).catch(() => resolve(input.projectCwd!))
    : await resolveProjectRepoRoot(input.cwd, exec);
  const resolvedCwd = await realpath(input.cwd).catch(() => resolve(input.cwd));

  if (resolvedCwd === projectCwd) {
    throw new WorkspacePrepError("CLEANUP_REFUSED", "拒绝清理主仓库目录：只能清理隔离 Worktree");
  }

  if (!input.paseo) throw new WorkspacePrepError("CLEANUP_REFUSED", "无法核实 Paseo 工作区及占用状态");
  const result = await cleanupPreparedWorktree({
    workspaceId: input.workspaceId,
    cwd: input.cwd,
    projectCwd,
    expectedBranch: input.branch,
    expectedHeadSha: input.expectedHeadSha,
    ownershipToken: input.ownershipToken,
    cleanup: input.cleanup,
    paseo: input.paseo,
  });
  return { cleaned: result.cleaned, reason: result.reason, receipt: result.receipt };
}

function matchesPrUrl(url: string, remote: ParsedRemote, number: number): boolean {
  try {
    const parsed = new URL(url);
    const segment = remote.platform === "github" ? "pull" : "pulls";
    return parsed.protocol === "https:" && parsed.host.toLowerCase() === remote.host.toLowerCase() &&
      !parsed.username && !parsed.password && !parsed.search && !parsed.hash &&
      parsed.pathname.replace(/\/+$/, "").toLowerCase() === `/${remote.slug.toLowerCase()}/${segment}/${number}`;
  } catch {
    return false;
  }
}

type RemotePrRef = { ref?: string; sha?: string; repo?: { full_name?: string; default_branch?: string } };
type RemotePr = {
  html_url?: string; number?: number; state?: string; draft?: boolean; merged?: boolean; merged_at?: string | null;
  merge_commit_sha?: string | null;
  head?: RemotePrRef; base?: RemotePrRef;
};

async function readRemotePr(
  exec: DeliveryCommandRunner,
  cwd: string,
  remote: ParsedRemote,
  endpoint: string,
): Promise<unknown> {
  const github = remote.platform === "github";
  const result = await exec(github ? "gh" : "gt", [
    "api", github ? "--hostname" : "--host", remote.host,
    ...(github ? [] : ["--no-input"]), `repos/${remote.slug}/pulls${endpoint}`,
  ], cwd);
  return JSON.parse(result.stdout);
}

export async function checkMergedLocalBranch(input: {
  projectCwd: string;
  branch: string | null;
  targetBranch: string | null;
  expectedHeadSha: string;
  worktreeCwd: string;
  exec?: DeliveryCommandRunner;
  signal?: AbortSignal;
}, deleteBranch = false): Promise<{ localBranchDeleted: boolean; localBranchRetained?: boolean; localBranchCleanupReason?: string }> {
  const { branch, targetBranch, projectCwd, expectedHeadSha, worktreeCwd, signal } = input;
  const skip = (localBranchCleanupReason: string) => ({ localBranchDeleted: false, localBranchCleanupReason });
  if (!branch?.startsWith("factory/") || isProtectedBranchName(branch) || !targetBranch || branch === targetBranch) {
    return skip("源分支不符合工厂分支清理规则");
  }
  if (!GIT_FULL_SHA_RE.test(expectedHeadSha)) return skip("缺少已核实的完整 PR HEAD");
  const execute = input.exec ?? defaultExec;
  const gitHere = (args: readonly string[]) => {
    signal?.throwIfAborted();
    return git((command, args, cwd) => execute(command, args, cwd, signal), projectCwd, args);
  };
  try {
    const ref = `refs/heads/${branch}`;
    await gitHere(["check-ref-format", ref]);
    const head = await gitHere(["rev-parse", "--verify", ref]).catch(async (error) => {
      if (await gitHere(["for-each-ref", "--format=%(refname)", ref]) === "") return null;
      throw error;
    });
    if (head === null) return { ...skip("本地分支已不存在"), localBranchRetained: false };
    if (head.toLowerCase() !== expectedHeadSha.toLowerCase()) return skip("本地分支 HEAD 与已合并 PR 不一致，可能有额外提交");
    const worktrees = await gitHere(["worktree", "list", "--porcelain", "-z"]);
    for (const entry of worktrees.split("\0\0")) {
      const fields = entry.split("\0");
      if (fields.includes(`branch ${ref}`) && (deleteBranch || fields[0] !== `worktree ${worktreeCwd}`)) {
        return skip("本地分支仍在其他 Worktree 中检出");
      }
    }
    if (!deleteBranch) return { localBranchDeleted: false };
    const absent = await lstat(worktreeCwd).then(() => false, (error) => {
      if (error?.code === "ENOENT") return true;
      throw error;
    });
    if (!absent) return skip("工作树目录仍在或已重新出现");
    await gitHere(["update-ref", "--no-deref", "-d", ref, expectedHeadSha.toLowerCase()]);
    return { localBranchDeleted: true };
  } catch {
    return skip("无法核实或删除本地分支，已保留");
  }
}

export type RemotePrInspection = {
  prUrl: string;
  prNumber: number;
  state: "open" | "closed";
  merged: boolean;
  headSha: string | undefined;
  mergeCommitSha: string | undefined;
  tipSha?: string;
};

export type RemotePrStatusTarget = {
  projectId: string;
  prNumber: number;
  prUrl?: string | null;
  platform?: FactoryPrPlatform | null;
  host?: string | null;
  slug?: string | null;
  branch?: string | null;
  targetBranch?: string | null;
  expectedHeadSha?: string | null;
  cwd: string;
};

export type RemotePrStatusCheck =
  | {
      ok: true;
      projectId: string;
      status: "draft" | "open" | "merged" | "closed_unmerged";
      prUrl: string;
      prNumber: number;
      platform: FactoryPrPlatform;
      headSha: string | undefined;
      mergeCommitSha: string | undefined;
      headShaMismatch: boolean;
    }
  | {
      ok: false;
      projectId: string;
      status: "mismatch" | "unavailable";
      reason: string;
    };

export async function inspectRemotePrStatus(
  target: RemotePrStatusTarget,
  execute: DeliveryCommandRunner = defaultExec,
  signal?: AbortSignal,
): Promise<RemotePrStatusCheck> {
  if (!Number.isSafeInteger(target.prNumber) || target.prNumber < 1) {
    return { ok: false, projectId: target.projectId, status: "unavailable", reason: "缺少有效的 PR 编号" };
  }
  const exec: DeliveryCommandRunner = (command, args, directory) => {
    signal?.throwIfAborted();
    return execute(command, args, directory, signal);
  };
  try {
    await access(target.cwd);
  } catch {
    return { ok: false, projectId: target.projectId, status: "unavailable", reason: "仓库目录不存在" };
  }
  try {
    const remote = parseRemotePlatform(await git(exec, target.cwd, ["remote", "get-url", "origin"]));
    if (!remote || !SAFE_REPO_SLUG_RE.test(remote.slug)) {
      return { ok: false, projectId: target.projectId, status: "unavailable", reason: "无法解析 origin 远端仓库" };
    }
    if ((target.platform && remote.platform !== target.platform) ||
        (target.host && remote.host.toLowerCase() !== target.host.toLowerCase()) ||
        (target.slug && remote.slug.toLowerCase() !== target.slug.toLowerCase()) ||
        (target.prUrl && !matchesPrUrl(target.prUrl, remote, target.prNumber))) {
      return { ok: false, projectId: target.projectId, status: "mismatch", reason: "origin 与记录的 PR 仓库不一致" };
    }
    const pr = await readRemotePr(exec, target.cwd, remote, `/${target.prNumber}`) as RemotePr | null;
    const number = pr?.number;
    const url = pr?.html_url;
    if (!pr || !number || number !== target.prNumber || !url || !matchesPrUrl(url, remote, number) ||
        pr.head?.repo?.full_name?.toLowerCase() !== remote.slug.toLowerCase() ||
        pr.base?.repo?.full_name?.toLowerCase() !== remote.slug.toLowerCase() ||
        (target.branch && pr.head?.ref !== target.branch) ||
        (target.targetBranch && pr.base?.ref !== target.targetBranch)) {
      return { ok: false, projectId: target.projectId, status: "mismatch", reason: "PR 的仓库、源分支或目标分支不匹配" };
    }
    const rawState = pr.state?.toLowerCase();
    const merged = pr.merged === true || Boolean(pr.merged_at);
    const headSha = pr.head?.sha && GIT_FULL_SHA_RE.test(pr.head.sha) ? pr.head.sha.toLowerCase() : undefined;
    const mergeCommitSha = pr.merge_commit_sha && GIT_FULL_SHA_RE.test(pr.merge_commit_sha)
      ? pr.merge_commit_sha.toLowerCase()
      : undefined;
    const headShaMismatch = Boolean(
      target.expectedHeadSha && GIT_FULL_SHA_RE.test(target.expectedHeadSha) &&
      headSha !== target.expectedHeadSha.toLowerCase(),
    );
    if (rawState === "closed" && merged) {
      if (!mergeCommitSha) {
        return { ok: false, projectId: target.projectId, status: "unavailable", reason: "远端 PR 缺少有效的 merge_commit_sha" };
      }
      return {
        ok: true, projectId: target.projectId, status: "merged", prUrl: url, prNumber: number,
        platform: remote.platform, headSha, mergeCommitSha, headShaMismatch,
      };
    }
    if (rawState === "closed") {
      return {
        ok: true, projectId: target.projectId, status: "closed_unmerged", prUrl: url, prNumber: number,
        platform: remote.platform, headSha, mergeCommitSha, headShaMismatch,
      };
    }
    if (rawState === "open") {
      return {
        ok: true, projectId: target.projectId, status: pr.draft === true ? "draft" : "open",
        prUrl: url, prNumber: number, platform: remote.platform, headSha, mergeCommitSha, headShaMismatch,
      };
    }
    return { ok: false, projectId: target.projectId, status: "unavailable", reason: `未知 PR 状态：${pr.state ?? "empty"}` };
  } catch (error) {
    return { ok: false, projectId: target.projectId, status: "unavailable", reason: errorDetail(error) };
  }
}

export async function inspectRemotePr(
  intent: FactoryRemoteDeliveryIntent,
  execute: DeliveryCommandRunner = defaultExec,
  cwd = intent.projectCwd,
  signal?: AbortSignal,
): Promise<RemotePrInspection> {
  const exec: DeliveryCommandRunner = (command, args, directory) => {
    signal?.throwIfAborted();
    return execute(command, args, directory, signal);
  };
  if (!intent.prNumber || !Number.isSafeInteger(intent.prNumber) || intent.prNumber < 1) {
    throw new Error("缺少远端 PR 编号，无法核验");
  }
  const remote = parseRemotePlatform(await git(exec, cwd, ["remote", "get-url", "origin"]));
  if (!remote || remote.platform !== intent.platform || remote.host !== intent.host ||
      remote.slug !== intent.slug || !SAFE_REPO_SLUG_RE.test(remote.slug)) {
    throw new Error("origin 与已保存的交付仓库不一致");
  }
  const pr = await readRemotePr(exec, cwd, remote, `/${intent.prNumber}`) as RemotePr | null;
  const number = pr?.number;
  const url = pr?.html_url;
  if (!pr || !number || !Number.isSafeInteger(number) || number < 1 || intent.prNumber !== number ||
      !url || !matchesPrUrl(url, remote, number) ||
      pr.head?.repo?.full_name?.toLowerCase() !== remote.slug.toLowerCase() ||
      pr.base?.repo?.full_name?.toLowerCase() !== remote.slug.toLowerCase() ||
      pr.head?.ref !== intent.branch || pr.base?.ref !== intent.targetBranch) {
    throw new Error("已有 PR 的仓库、源分支、目标或提交无法核实，请人工核对");
  }
  const rawState = pr.state?.toLowerCase();
  if (rawState !== "open" && rawState !== "closed") {
    throw new Error("已有 PR 状态无法核实，请人工核对");
  }
  const merged = pr.merged === true || Boolean(pr.merged_at);
  const headSha = pr.head?.sha && GIT_FULL_SHA_RE.test(pr.head.sha)
    ? pr.head.sha.toLowerCase()
    : undefined;
  const mergeCommitSha = pr.merge_commit_sha && GIT_FULL_SHA_RE.test(pr.merge_commit_sha)
    ? pr.merge_commit_sha.toLowerCase()
    : undefined;
  if (rawState === "open" && !merged) {
    const ref = `refs/heads/${intent.branch}`;
    const tipLine = await git(exec, cwd, ["ls-remote", "--refs", "origin", ref]);
    const [tipSha, tipRef] = tipLine.split("\t");
    if (!headSha || !tipSha || tipRef !== ref || tipSha.toLowerCase() !== headSha) {
      throw new Error("远端源分支 HEAD 已变化");
    }
    return { prUrl: url, prNumber: number, state: "open", merged: false, headSha, mergeCommitSha, tipSha: tipSha.toLowerCase() };
  }
  return { prUrl: url, prNumber: number, state: rawState, merged, headSha, mergeCommitSha };
}

export async function reconcileRemoteDelivery(
  intent: FactoryRemoteDeliveryIntent,
  execute: DeliveryCommandRunner = defaultExec,
  cwd = intent.projectCwd,
  signal?: AbortSignal,
): Promise<{ prUrl: string; prNumber: number; merged: boolean; mergeCommitSha?: string; previousHead?: boolean } | null> {
  const exec: DeliveryCommandRunner = (command, args, directory) => {
    signal?.throwIfAborted();
    return execute(command, args, directory, signal);
  };
  const remote = parseRemotePlatform(await git(exec, cwd, ["remote", "get-url", "origin"]));
  if (!remote || remote.platform !== intent.platform || remote.host !== intent.host ||
      remote.slug !== intent.slug || !SAFE_REPO_SLUG_RE.test(remote.slug)) {
    throw new Error("origin 与已保存的交付仓库不一致");
  }
  let pr: RemotePr | null;
  if (intent.prNumber) {
    pr = await readRemotePr(exec, cwd, remote, `/${intent.prNumber}`) as RemotePr | null;
  } else {
    const matches: RemotePr[] = [];
    const headFilter = remote.platform === "github"
      ? `&head=${encodeURIComponent(`${remote.slug.split("/")[0]}:${intent.branch}`)}`
      : "";
    for (let page = 1; ; page += 1) {
      const limit = 50;
      const pagination = remote.platform === "github" ? "per_page" : "limit";
      const items = await readRemotePr(exec, cwd, remote, `?state=all&${pagination}=${limit}&page=${page}${headFilter}`);
      if (!Array.isArray(items) || items.some((item) => !item?.head?.ref)) {
        throw new Error("无法核实远端 PR 列表");
      }
      matches.push(...items.filter((item: RemotePr) => item.head?.ref === intent.branch));
      if (items.length < limit) break;
      if (page === 20) throw new Error("远端 PR 查询超出安全范围，请人工核对");
    }
    if (matches.length === 0) return null;
    if (matches.length !== 1) throw new Error("存在多个同名源分支 PR，请人工核对");
    pr = matches[0]!;
  }
  const number = pr?.number;
  const url = pr?.html_url;
  const prHead = pr?.head?.sha?.toLowerCase();
  const previousHead = intent.step === "update" && Boolean(prHead) && prHead === intent.previousHeadSha?.toLowerCase();
  if (!pr || !number || !Number.isSafeInteger(number) || number < 1 || (intent.prNumber && intent.prNumber !== number) ||
      !url || !matchesPrUrl(url, remote, number) ||
      pr.head?.repo?.full_name?.toLowerCase() !== remote.slug.toLowerCase() ||
      pr.base?.repo?.full_name?.toLowerCase() !== remote.slug.toLowerCase() ||
      pr.head?.ref !== intent.branch || pr.base?.ref !== intent.targetBranch) {
    throw new Error("已有 PR 的仓库、源分支、目标或提交无法核实，请人工核对");
  }
  const expectedHead = intent.headSha.toLowerCase();
  if (!previousHead && prHead !== expectedHead) {
    throw new RemoteDeliveryDriftError(number, expectedHead, prHead || undefined);
  }
  if (!previousHead && (pr.merged === true || pr.merged_at) && pr.state?.toLowerCase() === "closed" &&
      pr.merge_commit_sha && GIT_FULL_SHA_RE.test(pr.merge_commit_sha)) {
    return { prUrl: url, prNumber: number, merged: true, mergeCommitSha: pr.merge_commit_sha };
  }
  if (pr.state?.toLowerCase() !== "open" || pr.merged || pr.merged_at) {
    throw new Error("已有 PR 已关闭或合并证据不足，请人工核对");
  }
  const ref = `refs/heads/${intent.branch}`;
  const tip = await git(exec, cwd, ["ls-remote", "--refs", "origin", ref]);
  if (tip !== `${prHead}\t${ref}`) throw new Error("远端源分支 HEAD 已变化");
  return { prUrl: url, prNumber: number, merged: false, previousHead };
}

async function verifyManualPrRetry(
  input: DeliverRunInput,
  exec: DeliveryCommandRunner,
  cwd: string,
  remote: ParsedRemote,
  branch: string,
  commitSha: string,
): Promise<string> {
  const { run, priorPrDelivery } = input;
  const { prUrl, prNumber, prPlatform } = run;
  if (!prUrl || !prNumber || !Number.isSafeInteger(prNumber) || prNumber <= 0 ||
      prPlatform !== remote.platform || !SAFE_REPO_SLUG_RE.test(remote.slug) ||
      !matchesPrUrl(prUrl, remote, prNumber) || !GIT_FULL_SHA_RE.test(commitSha) ||
      (priorPrDelivery && (priorPrDelivery.prNumber !== prNumber || priorPrDelivery.prPlatform !== prPlatform ||
        !priorPrDelivery.prUrl || !matchesPrUrl(priorPrDelivery.prUrl, remote, prNumber)))) {
    throw new Error("无法核实已有 PR 的平台、仓库、编号或提交，请人工核对");
  }
  input.assertOpen?.();
  const pr = await readRemotePr(exec, cwd, remote, `/${prNumber}`) as RemotePr | null;
  const target = input.targetBranch?.trim() || priorPrDelivery?.targetBranch || pr?.base?.repo?.default_branch;
  if (!target || (priorPrDelivery?.targetBranch && priorPrDelivery.targetBranch !== target) ||
      pr?.state?.toUpperCase() !== "OPEN" || pr.merged || pr.merged_at || pr.number !== prNumber ||
      typeof pr.html_url !== "string" || !matchesPrUrl(pr.html_url, remote, prNumber) ||
      pr.head?.repo?.full_name?.toLowerCase() !== remote.slug.toLowerCase() ||
      pr.base?.repo?.full_name?.toLowerCase() !== remote.slug.toLowerCase() ||
      pr.head?.ref !== branch || pr.base?.ref !== target || pr.head?.sha?.toLowerCase() !== commitSha.toLowerCase()) {
    throw new Error("已有 PR 的 OPEN 状态、同仓分支、目标或提交无法核实，请人工核对");
  }
  assertSafePrBranch(branch, target, "复用已有 PR");
  return target;
}

function deliveryTitles(run: DeliverRunInput["run"], override?: string | null) {
  const explicit = FactoryPrTitleSchema.optional().parse(override ?? run.prTitle);
  const fallback = run.title.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ").replace(/\s+/g, " ").trim();
  const title = explicit ?? (fallback || "工厂任务");
  const conventional = /^[a-z][a-z0-9-]*(?:\([^()]+\))?!?: \S/i.test(title);
  const commitTitle = conventional ? title : `feat: ${explicit ?? Array.from(title).slice(0, 72).join("")}`;
  return { prTitle: title.startsWith("-") ? commitTitle : title, commitTitle };
}

export async function deliverRun(input: DeliverRunInput): Promise<FactoryDelivery> {
  const exec = input.exec ?? defaultExec;
  const nowIso = (input.now ?? (() => new Date().toISOString()))();
  const { run, mode } = input;

  if (mode === "complete-report") {
    const checks = latestCheckRunsByCommand(run.checkRuns ?? []);
    const issues = checks.map(getCheckIssue);
    const passedCount = issues.filter((issue) => issue === null).length;
    const summaryParts: string[] = [];
    if (run.build?.summary) summaryParts.push(run.build.summary);
    if (checks.length > 0) summaryParts.push(`自动验证 ${passedCount}/${checks.length} 通过`);
    if (issues.includes(EMPTY_TEST_EVIDENCE)) summaryParts.push(EMPTY_TEST_EVIDENCE);
    if (run.review?.summary) summaryParts.push(`复核：${run.review.summary}`);
    if (input.note?.trim()) summaryParts.push(input.note.trim());
    return FactoryDeliverySchema.parse({
      mode,
      targetBranch: null,
      prUrl: null,
      commitSha: null,
      worktreeCleaned: false,
      summary: summaryParts.length > 0 ? `已归档报告：${summaryParts.join("；")}` : `已归档报告：${run.title}`,
      at: nowIso,
    });
  }

  if (run.executionKind === "ops-local") {
    throw new Error(`运维/调研任务不支持 Git 交付方式（${mode}），请使用「完成并归档报告」`);
  }

  assertConversationDelivery(run, mode);
  const { prTitle, commitTitle } = deliveryTitles(run, input.prTitle);
  const allowCleanup = input.cleanupWorktree === true && run.worktreeIsolated !== false;

  if (mode === "keep-branch") {
    let projectCwd: string;
    let worktreeCwd: string;
    if (isConversationRun(run)) {
      const verified = await verifyIsolatedPrPushWorktree({
        run,
        projectCwd: input.projectCwd,
        targetBranch: input.targetBranch?.trim() || null,
        exec,
        actionLabel: "保留分支",
      });
      projectCwd = verified.projectCwd;
      worktreeCwd = verified.worktreeCwd;
    } else {
      projectCwd = input.projectCwd?.trim()
        ? await realpath(input.projectCwd).catch(() => resolve(input.projectCwd!))
        : await resolveProjectRepoRoot(run.cwd, exec);
      worktreeCwd = await realpath(run.cwd).catch(() => resolve(run.cwd));
    }
    const { branch, commitSha } = await ensureWorktreeCommitted(worktreeCwd, commitTitle, exec);
    const cleanup = await maybeCleanupWorktree({
      shouldCleanup: allowCleanup,
      workspaceId: run.workspaceId,
      cwd: worktreeCwd,
      projectCwd,
      branch,
      expectedHeadSha: commitSha,
      ownershipToken: input.ownershipToken,
      cleanup: input.cleanup,
      paseo: input.paseo,
      exec,
    });
    const noteSuffix = input.note?.trim() ? `（${input.note.trim()}）` : "";
    const cleanSuffix = cleanup.cleaned ? "，已清理隔离 Worktree" : "";
    return FactoryDeliverySchema.parse({
      mode,
      targetBranch: branch,
      prUrl: null,
      commitSha,
      worktreeCleaned: cleanup.cleaned,
      cleanup: cleanup.receipt,
      workspaceArchived: Boolean(cleanup.receipt.archivedAt),
      summary: `已保留分支 ${branch}（${commitSha.slice(0, 8)}）${cleanSuffix}${noteSuffix}`,
      at: nowIso,
    });
  }

  const retryPr = Boolean(run.prUrl || run.prNumber || run.prPlatform || input.priorPrDelivery || input.remoteIntent);
  const missingWorktree = mode === "push-pr" && retryPr && await lstat(run.cwd).then(() => false, (error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    return true;
  });
  let retryProjectCwd = input.projectCwd ?? input.remoteIntent?.projectCwd;
  if (missingWorktree && !retryProjectCwd && run.projectId && input.paseo) {
    const { projects } = await input.paseo.projects.list();
    retryProjectCwd = projects.find((project) => project.projectId === run.projectId && project.projectKind === "git")
      ?.projectRootPath;
  }
  if (missingWorktree && (!retryProjectCwd || run.worktreeIsolated !== true || !input.priorPrDelivery?.commitSha)) {
    throw new Error("隔离 Worktree 已缺失，无法核实已有 PR 的原始仓库和提交，请人工核对");
  }
  const projectCwd = retryProjectCwd?.trim()
    ? await realpath(retryProjectCwd).catch(() => resolve(retryProjectCwd!))
    : await resolveProjectRepoRoot(run.cwd, mode === "push-pr" ? defaultExec : exec);
  const worktreeCwd = await realpath(run.cwd).catch(() => resolve(run.cwd));

  if (mode === "merge-local") {
    if (worktreeCwd === projectCwd) {
      throw new Error("当前目录即为目标主仓库，无法执行隔离 Worktree 本地合并");
    }
    const verifiedWorktree = await verifyIsolatedWorktree({
      cwd: worktreeCwd,
      projectCwd,
      expectedBranch: run.branch,
    });

    const mainStatus = await git(exec, projectCwd, ["status", "--porcelain"]);
    if (mainStatus.length > 0) {
      throw new Error(
        "主仓库存在未提交改动，已安全中止本地合并以避免覆盖文件。请先在主仓库提交或暂存（git stash）后再试。",
      );
    }

    const currentMainBranch = await git(exec, projectCwd, ["symbolic-ref", "--quiet", "--short", "HEAD"]).catch(
      () => "",
    );
    const targetBranch = input.targetBranch?.trim() || currentMainBranch;
    if (!targetBranch) {
      throw new Error("无法确定主仓库目标分支（当前处于 detached HEAD），请指定 targetBranch");
    }
    if (targetBranch === verifiedWorktree.branch) {
      throw new Error(`目标分支与开发分支相同（${verifiedWorktree.branch}），无法合并到自身`);
    }

    const { branch, commitSha } = await ensureWorktreeCommitted(worktreeCwd, commitTitle, exec);
    if (targetBranch !== currentMainBranch) {
      await git(exec, projectCwd, ["checkout", targetBranch]);
    }

    try {
      await git(exec, projectCwd, ["merge", "--no-edit", branch]);
    } catch (error) {
      await git(exec, projectCwd, ["merge", "--abort"]).catch(() => "");
      throw new Error(`合并分支 ${branch} 到 ${targetBranch} 时发生冲突，已自动回滚合并：${errorDetail(error)}`);
    }

    const mergedSha = await git(exec, projectCwd, ["rev-parse", "HEAD"]);
    const cleanup = await maybeCleanupWorktree({
      shouldCleanup: allowCleanup,
      workspaceId: run.workspaceId,
      cwd: worktreeCwd,
      projectCwd,
      branch,
      expectedHeadSha: commitSha,
      ownershipToken: input.ownershipToken,
      cleanup: input.cleanup,
      paseo: input.paseo,
      exec,
    });
    const cleanSuffix = cleanup.cleaned
      ? "，已清理隔离 Worktree"
      : cleanup.warning
        ? `（Worktree 未清理：${cleanup.warning}）`
        : "";
    return FactoryDeliverySchema.parse({
      mode,
      targetBranch,
      prUrl: null,
      commitSha: mergedSha,
      merged: true,
      worktreeCleaned: cleanup.cleaned,
      cleanup: cleanup.receipt,
      workspaceArchived: Boolean(cleanup.receipt.archivedAt),
      summary: `已将分支 ${branch} 合并到本地 ${targetBranch}（${mergedSha.slice(0, 8)}）${cleanSuffix}`,
      at: nowIso,
    });
  }

  let targetBranch = input.targetBranch?.trim() || null;
  const actionLabel = "推送分支并创建 PR";
  const verified = missingWorktree ? null : await verifyIsolatedPrPushWorktree({
    run, projectCwd, targetBranch, exec, actionLabel,
  });
  const commandCwd = missingWorktree ? projectCwd : worktreeCwd;
  const remoteUrl = await git(exec, commandCwd, ["remote", "get-url", "origin"]).catch(() => "");
  if (!remoteUrl) {
    throw new Error("未配置 origin 远程仓库，无法推送分支并创建 PR");
  }
  const remote = parseRemotePlatform(remoteUrl);
  if (!remote || !SAFE_REPO_SLUG_RE.test(remote.slug)) {
    throw new Error("无法解析有效的 origin 远程仓库地址");
  }

  let prUrl = run.prUrl ?? null;
  let prNumber = run.prNumber ?? null;
  let safeBranch: string;
  let commitSha: string;
  let merged = false;
  let mergeCommitSha: string | undefined;
  if (input.recoverLegacyPr && !input.remoteIntent) {
    const prior = input.priorPrDelivery;
    if (!verified || !run.projectId || !run.baseSha || !prior?.commitSha || !prior.targetBranch ||
        !prior.prNumber || !prior.prUrl || prior.prNumber !== prNumber || prior.prUrl !== prUrl ||
        prior.prPlatform !== remote.platform || run.prPlatform !== remote.platform ||
        (targetBranch && targetBranch !== prior.targetBranch)) {
      throw new Error("旧任务缺少可核实的 PR 编号、目标分支、提交或工作区；请在原仓核对原始交付记录");
    }
    const localHead = await readCleanDeliveryHead(exec, worktreeCwd);
    if (localHead !== prior.commitSha) throw new Error("旧任务的当前提交与原始 PR 回执不符，请核对隔离工作树");
    targetBranch = prior.targetBranch;
    safeBranch = assertSafePrBranch(verified.branch, targetBranch, "恢复已有 PR");
    commitSha = prior.commitSha;
    await git(exec, worktreeCwd, ["merge-base", "--is-ancestor", run.baseSha, commitSha]);
    const projectOrigin = parseRemotePlatform(await git(exec, projectCwd, ["remote", "get-url", "origin"]));
    if (!projectOrigin || projectOrigin.host !== remote.host || projectOrigin.slug !== remote.slug ||
        projectOrigin.platform !== remote.platform) {
      throw new Error("工作树与项目仓库的 origin 不一致");
    }
    const intent: FactoryRemoteDeliveryIntent = {
      ...remote, projectId: run.projectId, workspaceId: run.workspaceId, cwd: run.cwd, projectCwd,
      branch: safeBranch, baseSha: run.baseSha, targetBranch, headSha: commitSha, step: "create", prNumber,
      requirementRevision: run.requirementRevision,
    };
    const match = await reconcileRemoteDelivery(intent, exec, commandCwd);
    if (!match || match.prUrl !== prUrl) throw new Error("无法核实旧任务的原始 PR");
    await input.onRemoteIntent?.(intent);
    ({ merged, mergeCommitSha } = match);
  } else if (retryPr && !input.remoteIntent) {
    safeBranch = assertSafePrBranch(verified?.branch ?? run.branch ?? "", targetBranch, "复用已有 PR");
    if (missingWorktree) {
      commitSha = input.priorPrDelivery!.commitSha!;
    } else {
      const pathspec = await hasSymlinkedNodeModules(worktreeCwd) ? ["--", ".", ":!node_modules"] : [];
      if (await git(exec, worktreeCwd, ["status", "--porcelain", ...pathspec])) {
        throw new Error("隔离 Worktree 含未提交变更，无法复用已有 PR");
      }
      commitSha = await git(exec, worktreeCwd, ["rev-parse", "HEAD"]);
      if (input.priorPrDelivery?.commitSha && input.priorPrDelivery.commitSha.toLowerCase() !== commitSha.toLowerCase()) {
        throw new Error("隔离 Worktree 的 HEAD 已变化，无法复用已有 PR");
      }
    }
    targetBranch = await verifyManualPrRetry(input, exec, commandCwd, remote, safeBranch, commitSha);
  } else {
    const prior = input.remoteIntent;
    let reviewedUpdate = false;
    targetBranch = targetBranch || prior?.targetBranch || await git(exec, commandCwd, [
      "ls-remote", "--symref", "--exit-code", "origin", "HEAD",
    ]).then((value) => /^ref: refs\/heads\/([^\t\n]+)\tHEAD$/m.exec(value)?.[1] ?? null);
    if (!targetBranch) throw new Error("无法确定远端目标分支");
    safeBranch = assertSafePrBranch(verified?.branch ?? run.branch ?? "", targetBranch, actionLabel);
    if (prior) {
      if (prior.targetBranch !== targetBranch || prior.branch !== safeBranch || prior.projectCwd !== projectCwd ||
          prior.workspaceId !== run.workspaceId || prior.cwd !== run.cwd || prior.projectId !== (run.projectId ?? "") ||
          prior.baseSha !== run.baseSha || (prNumber && prNumber !== prior.prNumber) ||
          (prUrl && (!prior.prNumber || !matchesPrUrl(prUrl, remote, prior.prNumber))) ||
          (run.prPlatform && run.prPlatform !== remote.platform)) {
        throw new Error("交付的仓库、工作区或目标分支已变化，请人工核对");
      }
      commitSha = prior.headSha;
      if (!missingWorktree) {
        const head = await readCleanDeliveryHead(exec, worktreeCwd);
        if (!head) throw new Error("隔离 Worktree 未提交或 HEAD 无法核实，请人工核对");
        const priorHead = prior.step === "update" ? prior.previousHeadSha : prior.headSha;
        const revision = run.requirementRevision;
        const build = run.build?.commitEvidence?.[prior.projectId];
        const review = run.review?.commitEvidence?.[prior.projectId];
        const matchesEvidence = Boolean(prior.prNumber && priorHead && revision &&
          revision >= (prior.requirementRevision ?? 1) &&
          run.review?.verdict === "approved" && !run.review.blockers.length &&
          [build, review].every((evidence) => evidence?.requirementRevision === revision &&
            evidence?.headSha === head && evidence?.prNumber === prior.prNumber &&
            evidence?.priorHeadSha === priorHead));
        const supersedesUpdate = prior.step === "update" && revision !== undefined && prior.requirementRevision !== undefined &&
          revision > prior.requirementRevision;
        if (prior.step === "update" && (!matchesEvidence ||
            (!supersedesUpdate && (head !== commitSha || revision !== prior.requirementRevision)))) {
          throw new Error("待续跑的 PR 更新缺少当前需求版本的精确构建与复核证据");
        }
        if (head !== commitSha || supersedesUpdate) {
          reviewedUpdate = (prior.step === "create" || supersedesUpdate) && matchesEvidence && Boolean(priorHead);
          if (!reviewedUpdate) throw new Error("隔离 Worktree 的 HEAD 已变化，请人工核对");
          await git(exec, worktreeCwd, ["merge-base", "--is-ancestor", priorHead!, head]);
          commitSha = head;
        }
      }
    } else {
      input.assertOpen?.();
      const committed = await ensureWorktreeCommitted(worktreeCwd, commitTitle, exec);
      if (committed.branch !== safeBranch) throw new Error("交付前隔离工作树分支已变化");
      commitSha = committed.commitSha;
    }
    if (!GIT_FULL_SHA_RE.test(commitSha)) throw new Error("无法确定交付提交");
    const intent: FactoryRemoteDeliveryIntent = prior ?? {
      ...remote, projectId: run.projectId ?? "", workspaceId: run.workspaceId, cwd: run.cwd, projectCwd,
      branch: safeBranch, baseSha: run.baseSha, targetBranch, headSha: commitSha, step: "push",
      requirementRevision: run.requirementRevision,
    };
    const operationIntent: FactoryRemoteDeliveryIntent = reviewedUpdate ? {
      ...intent, step: "update", previousHeadSha: intent.step === "update" ? intent.previousHeadSha : intent.headSha,
      headSha: commitSha, requirementRevision: run.requirementRevision,
    } : intent;
    let remotePr = await reconcileRemoteDelivery(operationIntent, exec, commandCwd);
    if (reviewedUpdate && !remotePr?.previousHead) throw new Error("返工前 PR 的远端 HEAD 已变化");
    if (remotePr?.previousHead) {
      if (missingWorktree) throw new Error("隔离 Worktree 已缺失，无法恢复 PR 更新");
      const ref = `refs/heads/${safeBranch}`;
      const pushUrl = await git(exec, worktreeCwd, ["remote", "get-url", "--push", "--all", "origin"]);
      if (pushUrl !== remoteUrl) throw new Error("origin 推送地址与已验证地址不一致");
      await input.onRemoteIntent?.(operationIntent);
      input.assertOpen?.();
      await git(exec, worktreeCwd, ["push", "--no-follow-tags", `--force-with-lease=${ref}:${operationIntent.previousHeadSha}`,
        "--", pushUrl, `${commitSha}:${ref}`]);
      remotePr = await reconcileRemoteDelivery(operationIntent, exec, commandCwd);
      if (!remotePr || remotePr.previousHead) throw new Error("返工提交尚未获远端确认");
    }
    if (remotePr) {
      if (!prior) throw new Error("已有同名源分支 PR，缺少原始交付意图，请人工核对");
      ({ prNumber, prUrl, merged, mergeCommitSha } = remotePr);
    } else {
      if (prior && prior.step !== "push") throw new Error("PR 创建结果未确认，请人工核对远端后重试");
      const ref = `refs/heads/${safeBranch}`;
      const targetRef = `refs/heads/${targetBranch}`;
      const targetTip = await git(exec, worktreeCwd, ["ls-remote", "--exit-code", "--refs", "origin", targetRef]);
      const [targetSha, foundTargetRef] = targetTip.split("\t");
      if (foundTargetRef !== targetRef || !targetSha || !GIT_FULL_SHA_RE.test(targetSha)) {
        throw new Error("远端目标分支不存在或无法核实");
      }
      const tip = await git(exec, worktreeCwd, ["ls-remote", "--refs", "origin", ref]);
      if (tip && (!prior || tip !== `${commitSha}\t${ref}`)) {
        throw new Error("远端源分支已存在且归属或 HEAD 无法核实");
      }
      if (intent.targetSha && intent.targetSha !== targetSha) {
        throw new Error("远端目标分支提交已变化，请重新核对交付基线");
      }
      const pushIntent = { ...intent, targetSha: intent.targetSha ?? targetSha };
      if (!tip) {
        await input.onRemoteIntent?.(pushIntent);
        const pushUrl = await git(exec, worktreeCwd, ["remote", "get-url", "--push", "--all", "origin"]);
        if (pushUrl !== remoteUrl) throw new Error("origin 推送地址与已验证地址不一致");
        input.assertOpen?.();
        await git(exec, worktreeCwd, ["push", "--no-follow-tags", `--force-with-lease=${ref}:`,
          "--", pushUrl, `${commitSha}:${ref}`]);
      }
      await input.onRemoteIntent?.({ ...pushIntent, step: "create" });
      input.assertOpen?.();
      const prResult = await exec(remote.platform === "github" ? "gh" : "gt", [
        "pr", "create",
        "--title", prTitle,
        "--body", input.prBody?.trim() || buildDefaultPrBody(run, input.note),
        "--head", safeBranch,
        "--base", targetBranch,
        ...(remote.platform === "github" ? ["--repo", `${remote.host}/${remote.slug}`] : []),
      ], worktreeCwd);
      const output = `${prResult.stdout}\n${prResult.stderr}`;
      prUrl = extractPrUrl(output);
      prNumber = extractPrNumber(prUrl, output);
      if (!prUrl || !prNumber || !Number.isSafeInteger(prNumber) || prNumber <= 0 || !matchesPrUrl(prUrl, remote, prNumber)) {
        throw new Error("创建 PR 后未获得有效的同仓 PR 回执，请人工核对");
      }
      const confirmed = await reconcileRemoteDelivery({ ...intent, prNumber }, exec, commandCwd);
      if (!confirmed) throw new Error("创建后无法核实 PR");
      ({ merged, mergeCommitSha } = confirmed);
    }
  }

  const receipt = FactoryDeliverySchema.parse({
    mode,
    targetBranch,
    prUrl,
    prPlatform: remote.platform,
    prNumber,
    commitSha,
    merged,
    mergeCommitSha,
    remoteBranchDeleted: false,
    worktreeCleaned: missingWorktree && Boolean(input.priorPrDelivery?.worktreeCleaned),
    workspaceArchived: missingWorktree && Boolean(input.priorPrDelivery?.workspaceArchived),
    cleanup: input.priorPrDelivery?.cleanup ?? (!allowCleanup ? { workspaceId: run.workspaceId, status: "skipped", reason: "未启用工作树清理" } : undefined),
    previewReleased: input.priorPrDelivery?.previewReleased ?? false,
    summary: merged ? `已核实 PR 已合并：${prUrl}` : retryPr ? `已核实已有 PR：${prUrl}` : `已推送分支 ${safeBranch} 并创建 PR：${prUrl}`,
    at: nowIso,
  });
  await input.onConfirmed?.(receipt);
  if (!allowCleanup || missingWorktree || merged || input.recoverLegacyPr) return receipt;
  input.assertOpen?.();
  let previewCleanupNote: string | undefined;
  const previewReleased = await input.onReleasePreview?.().then(() => true, (error) => {
    previewCleanupNote = `Preview 释放未确认：${errorDetail(error)}`;
    return false;
  }) ?? false;
  input.assertOpen?.();
  const cleanupDelivery = async () => {
    const cleanup = await maybeCleanupWorktree({
      shouldCleanup: true,
      workspaceId: run.workspaceId,
      cwd: worktreeCwd,
      projectCwd,
      branch: safeBranch,
      expectedHeadSha: commitSha,
      ownershipToken: input.ownershipToken,
      cleanup: input.cleanup,
      paseo: input.paseo,
      exec,
    });
    return {
      ...receipt,
      worktreeCleaned: cleanup.cleaned,
      cleanup: cleanup.receipt,
      workspaceArchived: Boolean(cleanup.receipt.archivedAt),
      previewReleased,
      summary: [
        receipt.summary,
        cleanup.cleaned ? "已清理隔离 Worktree" : cleanup.warning ? `Worktree 未清理：${cleanup.warning}` : null,
        previewCleanupNote,
      ].filter(Boolean).join("，"),
    };
  };
  return input.onCleanup ? input.onCleanup(cleanupDelivery) : cleanupDelivery();
}

export async function openOrUpdatePr(input: OpenOrUpdatePrInput): Promise<OpenOrUpdatePrResult> {
  if ((input.run.prUrl || input.run.prNumber || input.run.prPlatform) &&
      (!input.remoteIntent || input.remoteIntent.prNumber !== input.run.prNumber)) {
    throw new Error("已有 PR 缺少原始交付意图，请人工核对");
  }
  const previewLine = input.run.preview?.url ? `\n\n## Preview\n${input.run.preview.url}` : "";
  const delivery = await deliverRun({
    ...input,
    mode: "push-pr",
    prBody: (input.prBody?.trim() || buildDefaultPrBody(input.run)) + previewLine,
  });
  return {
    platform: delivery.prPlatform!,
    prUrl: delivery.prUrl,
    prNumber: delivery.prNumber ?? null,
    branch: normalizeBranchRefName(input.run.branch ?? input.remoteIntent?.branch ?? ""),
    commitSha: delivery.commitSha!,
    targetBranch: delivery.targetBranch,
    merged: delivery.merged,
    mergeCommitSha: delivery.mergeCommitSha,
  };
}

export async function checkPrCiStatus(input: {
  platform: FactoryPrPlatform;
  cwd: string;
  prNumber: number | null;
  branch: string;
  exec?: DeliveryCommandRunner;
}): Promise<PrCiStatusResult> {
  const exec = input.exec ?? defaultExec;
  const ref = input.prNumber !== null ? String(input.prNumber) : input.branch.trim();
  if (!ref) {
    throw new Error("缺少有效的 PR 编号或分支名，无法查询 CI 状态");
  }

  if (input.platform === "github") {
    let res: { stdout: string; stderr: string };
    try {
      res = await exec("gh", ["pr", "view", ref, "--json", "statusCheckRollup"], input.cwd);
    } catch (error) {
      throw new Error(`查询 GitHub PR CI 状态失败：${errorDetail(error)}`);
    }
    const rawStdout = res.stdout.trim();
    if (!rawStdout) {
      throw new Error("GitHub PR CI 查询返回空输出，无法确认 CI 状态");
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawStdout);
    } catch (error) {
      throw new Error(`无法解析 GitHub PR CI 状态输出：${errorDetail(error)}`);
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      throw new Error("GitHub PR CI 状态输出格式异常，预期 JSON 对象");
    }
    return evaluateGitHubStatusCheckRollup((parsed as { statusCheckRollup?: unknown }).statusCheckRollup);
  }

  if (input.platform !== "gitea") {
    throw new Error(`不支持的 PR 平台：${String(input.platform)}`);
  }

  let giteaRes: { stdout: string; stderr: string };
  try {
    giteaRes = await exec("gt", ["pr", "checks", ref], input.cwd);
  } catch (error) {
    const errObj = error as { code?: unknown; stdout?: unknown };
    const exitCode = typeof errObj?.code === "number" ? errObj.code : null;
    const stdout = typeof errObj?.stdout === "string" ? errObj.stdout : "";
    if (exitCode === 8) return evaluateGiteaChecks(stdout, true);
    if (exitCode === 1) {
      const result = evaluateGiteaChecks(stdout);
      if (result.state === "failed") return result;
    }
    throw new Error(`查询 Gitea PR CI 状态失败：${errorDetail(error)}`);
  }
  return evaluateGiteaChecks(giteaRes.stdout);
}

async function resolvePrMergeReadiness(input: MergePrAndCleanupInput) {
  const exec = input.exec ?? defaultExec;
  if (input.run.executionKind === "ops-local") {
    throw new Error("运维/调研任务不支持自动合并 PR");
  }
  if (!canAutoMerge(input.run, input.autoMergeEnabled)) {
    throw new Error("任务缺少明确自动合并授权，已停止自动合并");
  }
  if (input.platform !== "github") {
    throw new Error("Gitea 自动合并无法原子指定预期提交 SHA，已停止自动合并，请人工处理");
  }
  if (input.run.worktreeIsolated === false) {
    throw new Error("拒绝在非隔离工作区执行自动合并 PR");
  }
  const worktreeCwd = await realpath(input.run.cwd);
  const projectCwd = input.projectCwd?.trim()
    ? await realpath(input.projectCwd)
    : await resolveProjectRepoRoot(worktreeCwd);
  if (worktreeCwd === projectCwd) {
    throw new Error("当前目录即为目标主仓库，拒绝执行自动合并 PR");
  }
  const configuredTarget = normalizeBranchRefName(input.targetBranch ?? "");
  const branch = assertSafePrBranch(input.run.branch ?? "", configuredTarget, "自动合并 PR");
  const prNumber = input.prNumber;
  const ref = String(prNumber);
  const verifiedWorktree = await verifyIsolatedWorktree({
    cwd: worktreeCwd,
    projectCwd,
    expectedBranch: branch,
  });
  const localHeadSha = (
    await git(exec, worktreeCwd, ["rev-parse", "HEAD"]).catch((error) => {
      throw new Error(`无法读取当前隔离工作树 HEAD，已停止自动合并：${errorDetail(error)}`);
    })
  ).trim();
  if (!GIT_FULL_SHA_RE.test(localHeadSha)) {
    throw new Error(`当前隔离工作树 HEAD 无效（${localHeadSha || "空"}），已停止自动合并，请人工处理`);
  }
  if (localHeadSha.toLowerCase() !== verifiedWorktree.headSha.toLowerCase()) {
    throw new Error(
      `隔离工作树 HEAD 校验不一致（期望 ${verifiedWorktree.headSha}，实际 ${localHeadSha}），已停止自动合并，请人工处理`,
    );
  }

  if (!GIT_FULL_SHA_RE.test(input.expectedHeadSha) || localHeadSha.toLowerCase() !== input.expectedHeadSha.toLowerCase()) {
    throw new Error("隔离工作树 HEAD 与已推送的提交不一致，已停止自动合并");
  }
  const origin = await git(defaultExec, worktreeCwd, ["remote", "get-url", "origin"]);
  const remote = parseRemotePlatform(origin);
  if (!remote || remote.platform !== "github" || !SAFE_REPO_SLUG_RE.test(remote.slug) ||
      prNumber === null || !Number.isSafeInteger(prNumber) || prNumber <= 0 ||
      !input.prUrl || !matchesPrUrl(input.prUrl, remote, prNumber)) {
    throw new Error("无法确认 GitHub PR 编号与 origin 仓库一致，已保留现场，请核对 PR 后重试");
  }
  const repoArgs = ["--repo", `${remote.host}/${remote.slug}`];
  const branchRef = `refs/heads/${branch}`;
  let target = configuredTarget;
  if (!target) {
    const symref = await git(exec, worktreeCwd, ["ls-remote", "--symref", "--exit-code", "origin", "HEAD"]);
    target = /^ref: refs\/heads\/([^\t\n]+)\tHEAD$/m.exec(symref)?.[1] ?? "";
    if (!target) throw new Error("无法确认远端默认目标分支，已停止自动合并");
    assertSafePrBranch(branch, target, "自动合并 PR");
  }
  const remoteTip = await git(exec, worktreeCwd, ["ls-remote", "--exit-code", "--refs", "origin", branchRef]);
  if (remoteTip !== `${localHeadSha}\t${branchRef}`) {
    throw new Error("origin 源分支与已验证提交不一致，已停止自动合并");
  }

  let viewRes: { stdout: string; stderr: string };
  try {
    viewRes = await exec(
      "gh",
      ["pr", "view", ref, ...repoArgs, "--json", "headRefOid,headRefName,baseRefName,statusCheckRollup,state"],
      worktreeCwd,
    );
  } catch (error) {
    throw new Error(`合并前查询 GitHub PR 状态失败，已停止自动合并：${errorDetail(error)}`);
  }

  const rawViewStdout = viewRes.stdout.trim();
  if (!rawViewStdout) {
    throw new Error("合并前 GitHub PR 状态查询返回空输出，已停止自动合并，请人工处理");
  }
  let parsedView: unknown;
  try {
    parsedView = JSON.parse(rawViewStdout);
  } catch (error) {
    throw new Error(`合并前无法解析 GitHub PR 状态输出，已停止自动合并：${errorDetail(error)}`);
  }
  if (typeof parsedView !== "object" || parsedView === null || Array.isArray(parsedView)) {
    throw new Error("合并前 GitHub PR 状态输出格式异常，已停止自动合并，请人工处理");
  }

  const prSnapshot = parsedView as {
    headRefOid?: unknown;
    headRefName?: unknown;
    baseRefName?: unknown;
    statusCheckRollup?: unknown;
    state?: unknown;
  };

  const prState = typeof prSnapshot.state === "string" ? prSnapshot.state.trim().toUpperCase() : "";
  if (prState !== "OPEN") {
    throw new Error(`PR 当前状态为 ${prState || "未知/缺失"}（非 OPEN），已停止自动合并，请人工处理`);
  }

  const remoteHeadOid = typeof prSnapshot.headRefOid === "string" ? prSnapshot.headRefOid.trim() : "";
  if (!GIT_FULL_SHA_RE.test(remoteHeadOid)) {
    throw new Error("PR 缺少有效的 headRefOid，已停止自动合并，请人工处理");
  }
  if (remoteHeadOid.toLowerCase() !== localHeadSha.toLowerCase()) {
    throw new Error(
      `PR 远端提交（${remoteHeadOid}）与当前隔离工作树 HEAD（${localHeadSha}）不一致，已停止自动合并，请人工处理`,
    );
  }

  const remoteHeadName = typeof prSnapshot.headRefName === "string" ? normalizeBranchRefName(prSnapshot.headRefName) : "";
  if (!remoteHeadName || remoteHeadName !== branch) {
    throw new Error(
      `PR 源分支（${remoteHeadName || "空"}）与当前隔离工作树分支（${branch}）不一致，已停止自动合并，请人工处理`,
    );
  }

  const remoteBaseName = typeof prSnapshot.baseRefName === "string" ? normalizeBranchRefName(prSnapshot.baseRefName) : "";
  if (!remoteBaseName || remoteBaseName !== target) {
    throw new Error(
      `PR 目标分支（${remoteBaseName || "空"}）与预期目标分支（${target}）不一致，已停止自动合并，请人工处理`,
    );
  }

  const latestCi = evaluateGitHubStatusCheckRollup(prSnapshot.statusCheckRollup);
  if (latestCi.state !== "passed" || latestCi.passedCount === 0) {
    throw new Error(`合并前最新 CI 未确切通过（${latestCi.summary}），已停止自动合并，请人工处理`);
  }

  const [owner, name] = remote.slug.split("/");
  const retry = "已保留现场，请核对 GitHub 权限与讨论，并取得当前 HEAD 的独立批准后重试";
  let reviewPayload: unknown;
  try {
    const result = await exec(
      "gh",
      ["api", "graphql", "--hostname", remote.host, "-f", `query=${GITHUB_REVIEW_QUERY}`,
        "-f", `owner=${owner}`, "-f", `name=${name}`, "-F", `number=${prNumber}`],
      worktreeCwd,
    );
    reviewPayload = JSON.parse(result.stdout);
  } catch (error) {
    throw new Error(`GitHub 评审与讨论查询失败，${retry}（${errorDetail(error)}）`);
  }
  const review = evaluateGitHubReview(reviewPayload, {
    slug: remote.slug,
    number: prNumber,
    head: localHeadSha,
    branch,
    base: target,
  });
  if (typeof review === "string") throw new Error(`${review}，${retry}`);
  if (review) {
    const variableName = "PASEO_TRUSTED_REVIEWER_ID";
    let variable: { name?: unknown; value?: unknown } | null;
    try {
      const result = await exec(
        "gh",
        ["api", `repos/${remote.slug}/actions/variables/${variableName}`, "--hostname", remote.host],
        worktreeCwd,
      );
      variable = JSON.parse(result.stdout);
    } catch (error) {
      throw new Error(`GitHub 评审 App 信任变量查询失败，${retry}（${errorDetail(error)}）`);
    }
    const trustedId = variable?.value;
    if (variable?.name !== variableName || typeof trustedId !== "string" ||
        !/^[A-Za-z0-9_+/=-]+$/.test(trustedId) || !review.candidateBotIds.includes(trustedId)) {
      throw new Error(`当前 HEAD 缺少仓库信任的评审 App 正式批准，${retry}`);
    }
  }

  return { worktreeCwd, projectCwd, branch, branchRef, target, commitSha: localHeadSha, remote, origin };
}

export async function preflightPrMerge(input: MergePrAndCleanupInput): Promise<void> {
  await resolvePrMergeReadiness(input);
}

export async function mergePrAndCleanup(input: MergePrAndCleanupInput): Promise<FactoryDelivery> {
  const exec = input.exec ?? defaultExec;
  const nowIso = (input.now ?? (() => new Date().toISOString()))();
  const { worktreeCwd, projectCwd, branch, branchRef, target, commitSha, remote, origin } =
    await resolvePrMergeReadiness(input);
  const shouldCleanupWorktree = input.cleanupWorktree !== false;

  const current = await verifyIsolatedWorktree({ cwd: worktreeCwd, projectCwd, expectedBranch: branch });
  if (current.headSha !== commitSha) throw new Error("合并前隔离工作树 HEAD 已变化");
  await input.onMergeIntent?.();
  input.assertOpen?.();
  const result = await exec("gh", [
    "api", "--hostname", remote.host, "--method", "PUT",
    `repos/${remote.slug}/pulls/${input.prNumber}/merge`,
    "-f", `sha=${commitSha}`, "-f", `merge_method=${input.mergeMethod ?? "squash"}`,
  ], worktreeCwd);
  const merged = JSON.parse(result.stdout) as { merged?: unknown; sha?: unknown } | null;
  if (merged?.merged !== true || typeof merged.sha !== "string" || !GIT_FULL_SHA_RE.test(merged.sha)) {
    throw new Error("GitHub 未确认 PR 已合并，已保留现场");
  }

  const receipt = FactoryDeliverySchema.parse({
    mode: "push-pr",
    targetBranch: target,
    prUrl: input.prUrl,
    prPlatform: input.platform,
    prNumber: input.prNumber,
    commitSha,
    merged: true,
    mergeCommitSha: merged.sha,
    remoteBranchDeleted: false,
    worktreeCleaned: false,
    workspaceArchived: false,
    previewReleased: false,
    summary: `已自动合并 PR${input.prNumber ? ` #${input.prNumber}` : ""}`,
    at: nowIso,
  });
  await input.onConfirmed?.(receipt);
  input.assertOpen?.();

  const cleanupDelivery = async (): Promise<FactoryDelivery> => {
    let remoteBranchDeleted = false;
    let remoteCleanupNote: string | null = null;
    if (input.deleteRemoteBranch !== false) {
      try {
        const pushUrl = await git(exec, worktreeCwd, ["remote", "get-url", "--push", "--all", "origin"]);
        if (pushUrl !== origin) throw new Error("origin 推送地址与已验证地址不一致");
        input.assertOpen?.();
        const output = await git(exec, worktreeCwd, [
          "push", "--porcelain", "--no-follow-tags", `--force-with-lease=${branchRef}:${commitSha}`,
          "--", pushUrl, `:${branchRef}`,
        ]);
        remoteBranchDeleted = output.split("\n").some((line) => line.startsWith(`-\t:${branchRef}\t`));
        if (!remoteBranchDeleted) remoteCleanupNote = "远程分支删除结果未获确认";
      } catch (error) {
        remoteCleanupNote = `远程分支删除未完成：${errorDetail(error)}`;
      }
    }

    input.assertOpen?.();
    let previewReleased = false;
    let previewCleanupNote: string | null = null;
    if (input.releasePreview !== false && input.onReleasePreview) {
      try {
        await input.onReleasePreview();
        previewReleased = true;
      } catch (error) {
        previewCleanupNote = `Preview 未释放：${errorDetail(error)}`;
      }
    }

    input.assertOpen?.();
    const cleanup = await maybeCleanupWorktree({
      shouldCleanup: shouldCleanupWorktree,
      workspaceId: input.run.workspaceId,
      cwd: worktreeCwd,
      projectCwd,
      branch,
      expectedHeadSha: commitSha,
      ownershipToken: input.ownershipToken,
      cleanup: input.cleanup,
      paseo: input.paseo,
      exec,
    });

    const localBranchRetained = cleanup.receipt.localBranchRetained ??
      await git(exec, projectCwd, ["show-ref", "--verify", "--quiet", branchRef])
        .then(() => true, (error) => error?.code === 1 ? false : undefined);
    if (localBranchRetained !== undefined) cleanup.receipt.localBranchRetained = localBranchRetained;
    const localBranchNote = localBranchRetained === undefined ? "本地分支状态待核实"
      : localBranchRetained ? "已保留本地分支" : "本地分支已不存在";
    const receiptParts = [
      remoteBranchDeleted ? "已删远程分支" : remoteCleanupNote,
      cleanup.cleaned ? "已清理本地 Worktree" : cleanup.warning ? `Worktree 未清理：${cleanup.warning}` : null,
      localBranchNote,
      Boolean(cleanup.receipt.archivedAt) ? "已归档临时工作区" : null,
      previewReleased ? "已释放 Preview 容器" : previewCleanupNote,
    ].filter(Boolean);

    return {
      ...receipt,
      remoteBranchDeleted,
      worktreeCleaned: cleanup.cleaned,
      cleanup: cleanup.receipt,
      workspaceArchived: Boolean(cleanup.receipt.archivedAt),
      previewReleased,
      summary: receiptParts.length > 0 ? `${receipt.summary}（${receiptParts.join(" · ")}）` : receipt.summary,
    };
  };
  return input.onCleanup ? input.onCleanup(cleanupDelivery) : cleanupDelivery();
}

const DEFAULT_RECONCILE_TIMEOUT_MS = 10_000;
const HEX_SHA_SHORT_RE = /^[a-f0-9]{7,64}$/i;
const HEX_SHA_FULL_RE = /^[a-f0-9]{40,64}$/i;
const SAFE_REPO_SLUG_RE = /^[A-Za-z0-9_][A-Za-z0-9_.-]*\/[A-Za-z0-9_][A-Za-z0-9_.-]*$/;

export type ReconcileInterruptedGitRunInput = {
  run: Pick<
    FactoryRun,
    "id" | "cwd" | "branch" | "baseSha" | "executionKind" | "worktreeIsolated" | "build" | "review" | "prNumber" | "prUrl" | "repos"
  >;
  projectCwd?: string | null;
  expectedProjectCwd?: string | null;
  targetBranch?: string | null;
  exec?: DeliveryCommandRunner;
  timeoutMs?: number;
  signal?: AbortSignal;
};

export type ReconcileInterruptedGitRunResult =
  | {
      outcome: "no_op";
      reason: "worktree_missing" | "no_new_commits" | "not_git_code" | "aborted";
    }
  | {
      outcome: "hold";
      reason:
        | "multi_repo"
        | "non_isolated"
        | "ownership_invalid"
        | "ownership_mismatch"
        | "branch_mismatch"
        | "dirty_worktree"
        | "missing_base_sha"
        | "base_unreachable"
        | "base_not_ancestor"
        | "remote_invalid"
        | "target_branch_unknown"
        | "platform_unsupported"
        | "pr_query_failed"
        | "pr_number_mismatch"
        | "pr_not_open"
        | "pr_mismatch"
        | "ambiguous_pr"
        | "commits_without_pr"
        | "timeout";
      summary: string;
    }
  | {
      outcome: "matched_open_pr";
      evidence: ReconciledPrEvidence;
    };

type ParsedGitHubPrItem = {
  number: number;
  url: string;
  state: string;
  headRefName: string;
  headRefOid: string;
  baseRefName: string;
  mergeStateStatus: string | null;
  isCrossRepository: boolean;
  headRepoSlug: string | null;
  reviewDecision: string | null;
};

function isSameGitHubPrUrl(
  rawUrl: string,
  expectedHost: string,
  expectedSlug: string,
  expectedNumber: number,
): boolean {
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== "https:") return false;
    if (parsed.hostname.toLowerCase() !== expectedHost.toLowerCase()) return false;
    const normalizedPath = parsed.pathname.replace(/\/+$/, "").toLowerCase();
    return normalizedPath === `/${expectedSlug.toLowerCase()}/pull/${expectedNumber}`;
  } catch {
    return false;
  }
}

function parseGitHubPrItem(raw: unknown): ParsedGitHubPrItem | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  const num = record.number;
  const url = record.url;
  const state = record.state;
  const headRefName = record.headRefName;
  const headRefOid = record.headRefOid;
  const baseRefName = record.baseRefName;
  if (typeof num !== "number" || !Number.isInteger(num) || num <= 0) return null;
  if (typeof url !== "string" || !url.trim()) return null;
  if (typeof state !== "string" || !state.trim()) return null;
  if (typeof headRefName !== "string" || !headRefName.trim()) return null;
  if (typeof headRefOid !== "string" || !HEX_SHA_FULL_RE.test(headRefOid.trim())) return null;
  if (typeof baseRefName !== "string" || !baseRefName.trim()) return null;
  const mergeStateStatus =
    typeof record.mergeStateStatus === "string" && record.mergeStateStatus.trim()
      ? record.mergeStateStatus.trim().toUpperCase().slice(0, 40)
      : null;
  const isCrossRepository = record.isCrossRepository === true;
  let headRepoSlug: string | null = null;
  const ownerObj =
    typeof record.headRepositoryOwner === "object" && record.headRepositoryOwner !== null
      ? (record.headRepositoryOwner as Record<string, unknown>)
      : null;
  const repoObj =
    typeof record.headRepository === "object" && record.headRepository !== null
      ? (record.headRepository as Record<string, unknown>)
      : null;
  if (typeof ownerObj?.login === "string" && typeof repoObj?.name === "string") {
    const owner = ownerObj.login.trim();
    const name = repoObj.name.trim();
    if (owner && name) {
      headRepoSlug = `${owner}/${name}`;
    }
  }
  const reviewDecision =
    typeof record.reviewDecision === "string" && record.reviewDecision.trim()
      ? record.reviewDecision.trim().toUpperCase().slice(0, 40)
      : null;
  return {
    number: num,
    url: url.trim(),
    state: state.trim().toUpperCase(),
    headRefName: normalizeBranchRefName(headRefName),
    headRefOid: headRefOid.trim().toLowerCase(),
    baseRefName: normalizeBranchRefName(baseRefName),
    mergeStateStatus,
    isCrossRepository,
    headRepoSlug,
    reviewDecision,
  };
}

function makeTimedExec(deadline: number, signal: AbortSignal): DeliveryCommandRunner {
  return async (command, args, cwd) => {
    const remaining = Math.max(200, deadline - Date.now());
    const result = await execFileAsync(command, [...args], {
      cwd,
      env: sanitizeGitEnv(),
      timeout: remaining,
      maxBuffer: 4 * 1024 * 1024,
      windowsHide: true,
      signal,
    });
    return { stdout: result.stdout, stderr: result.stderr };
  };
}

function sanitizeInline(text: string, maxLen = 180): string {
  return text.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, maxLen);
}

export async function reconcileInterruptedGitRun(
  input: ReconcileInterruptedGitRunInput,
): Promise<ReconcileInterruptedGitRunResult> {
  const { run } = input;
  if (run.executionKind !== "git-code") {
    return { outcome: "no_op", reason: "not_git_code" };
  }
  if ((run.repos?.length ?? 0) > 1) {
    return {
      outcome: "hold",
      reason: "multi_repo",
      summary: "多仓任务服务中断暂不支持自动对账，已保留现场请人工核对，未触发重复编码或远端操作",
    };
  }
  if (input.signal?.aborted) {
    return { outcome: "no_op", reason: "aborted" };
  }

  const timeoutMs =
    typeof input.timeoutMs === "number" && Number.isFinite(input.timeoutMs) && input.timeoutMs > 0
      ? Math.floor(input.timeoutMs)
      : DEFAULT_RECONCILE_TIMEOUT_MS;
  const deadline = Date.now() + timeoutMs;
  const controller = new AbortController();
  const onParentAbort = () => controller.abort();
  if (input.signal) {
    if (input.signal.aborted) {
      return { outcome: "no_op", reason: "aborted" };
    }
    input.signal.addEventListener("abort", onParentAbort, { once: true });
  }

  const exec: DeliveryCommandRunner = input.exec ?? makeTimedExec(deadline, controller.signal);

  const missingWorktree: ReconcileInterruptedGitRunResult = run.branch || run.baseSha || run.prNumber || run.build
    ? { outcome: "hold", reason: "ownership_invalid", summary: "任务原工作树缺失，请核对已有分支和 PR 后再恢复" }
    : { outcome: "no_op", reason: "worktree_missing" };

  const runCheck = async (): Promise<ReconcileInterruptedGitRunResult> => {
    const rawCwd = run.cwd?.trim();
    if (!rawCwd) {
      return missingWorktree;
    }
    let cwdStat: Awaited<ReturnType<typeof lstat>>;
    try {
      cwdStat = await lstat(rawCwd);
    } catch (error) {
      const code = (error as { code?: unknown })?.code;
      if (code === "ENOENT" || code === "ENOTDIR") {
        return missingWorktree;
      }
      return {
        outcome: "hold",
        reason: "ownership_invalid",
        summary: `无法访问工作树目录，已保留现场请人工核对：${sanitizeInline(errorDetail(error))}`,
      };
    }
    if (!cwdStat.isDirectory() || cwdStat.isSymbolicLink()) {
      return {
        outcome: "hold",
        reason: "ownership_invalid",
        summary: "工作树路径不是有效目录，拒绝自动对账，已保留现场请人工核对",
      };
    }
    if (run.worktreeIsolated === false) {
      return {
        outcome: "hold",
        reason: "non_isolated",
        summary: "任务未使用隔离工作树，拒绝自动对账，已保留现场请人工核对",
      };
    }

    const expectedBranchRaw = run.branch?.trim() ?? "";
    let expectedBranch: string;
    try {
      expectedBranch = assertSafePrBranch(expectedBranchRaw, null, "中断只读对账");
    } catch (error) {
      return {
        outcome: "hold",
        reason: "branch_mismatch",
        summary: sanitizeInline(errorDetail(error)),
      };
    }

    const worktreeCwd = await realpath(rawCwd).catch(() => resolve(rawCwd));
    let projectCwd: string;
    if (input.projectCwd?.trim()) {
      projectCwd = await realpath(input.projectCwd).catch(() => resolve(input.projectCwd!));
    } else {
      try {
        projectCwd = await resolveProjectRepoRoot(worktreeCwd, makeTimedExec(deadline, controller.signal));
      } catch (error) {
        return {
          outcome: "hold",
          reason: "ownership_invalid",
          summary: `无法确认工作树所属主仓库，已保留现场请人工核对：${sanitizeInline(errorDetail(error))}`,
        };
      }
    }

    if (input.expectedProjectCwd?.trim()) {
      const canonicalExpected = await realpath(input.expectedProjectCwd).catch(() =>
        resolve(input.expectedProjectCwd!),
      );
      if (canonicalExpected !== projectCwd) {
        return {
          outcome: "hold",
          reason: "ownership_mismatch",
          summary: "工作树所属主仓库与任务绑定项目不一致，拒绝自动对账，已保留现场请人工核对",
        };
      }
    }

    let verified: Awaited<ReturnType<typeof verifyIsolatedWorktree>>;
    try {
      verified = await verifyIsolatedWorktree({
        cwd: worktreeCwd,
        projectCwd,
        expectedBranch,
      });
    } catch (error) {
      return {
        outcome: "hold",
        reason: "ownership_invalid",
        summary: `隔离工作树归属或分支校验失败，已保留现场请人工核对：${sanitizeInline(errorDetail(error))}`,
      };
    }

    const mainRepoBranch = await git(
      makeTimedExec(deadline, controller.signal),
      projectCwd,
      ["symbolic-ref", "--quiet", "--short", "HEAD"],
    ).catch(() => "");
    if (mainRepoBranch && verified.branch.toLowerCase() === normalizeBranchRefName(mainRepoBranch).toLowerCase()) {
      return {
        outcome: "hold",
        reason: "branch_mismatch",
        summary: `工作树分支 ${verified.branch} 与主仓库当前分支相同，已保留现场请人工核对`,
      };
    }

    const excludeNodeModules = await hasSymlinkedNodeModules(worktreeCwd);
    const statusPathspec = excludeNodeModules ? ["--", ".", ":!node_modules"] : [];
    const porcelain = await git(exec, worktreeCwd, ["status", "--porcelain", ...statusPathspec]);
    if (porcelain.trim().length > 0) {
      return {
        outcome: "hold",
        reason: "dirty_worktree",
        summary: "工作树存在未提交改动，已保留现场请人工核对，未触发重复编码或远端操作",
      };
    }

    const baseShaRaw = run.baseSha?.trim() ?? "";
    if (!HEX_SHA_SHORT_RE.test(baseShaRaw)) {
      return {
        outcome: "hold",
        reason: "missing_base_sha",
        summary: "任务缺少有效的基线提交 SHA（baseSha），无法安全对账，已保留现场请人工核对",
      };
    }

    const headSha = (await git(exec, worktreeCwd, ["rev-parse", "HEAD"])).trim().toLowerCase();
    if (!HEX_SHA_FULL_RE.test(headSha)) {
      return {
        outcome: "hold",
        reason: "ownership_invalid",
        summary: "无法解析工作树有效 HEAD 提交，已保留现场请人工核对",
      };
    }

    const resolvedBaseSha = (
      await git(exec, worktreeCwd, ["rev-parse", "--verify", `${baseShaRaw}^{commit}`]).catch(() => "")
    )
      .trim()
      .toLowerCase();
    if (!HEX_SHA_FULL_RE.test(resolvedBaseSha)) {
      return {
        outcome: "hold",
        reason: "base_unreachable",
        summary: `记录的基线提交 ${baseShaRaw.slice(0, 7)} 在当前仓库不可达，已保留现场请人工核对`,
      };
    }

    if (headSha === resolvedBaseSha) {
      return { outcome: "no_op", reason: "no_new_commits" };
    }

    const isAncestor = await git(exec, worktreeCwd, ["merge-base", "--is-ancestor", resolvedBaseSha, headSha])
      .then(() => true)
      .catch(() => false);
    if (!isAncestor) {
      return {
        outcome: "hold",
        reason: "base_not_ancestor",
        summary: `当前 HEAD（${headSha.slice(0, 7)}）不是记录基线（${resolvedBaseSha.slice(0, 7)}）的后代，疑似历史改写，已保留现场请人工核对`,
      };
    }

    const countRaw = await git(exec, worktreeCwd, ["rev-list", "--count", `${resolvedBaseSha}..${headSha}`]);
    const commitCount = Number.parseInt(countRaw.trim(), 10);
    if (!Number.isInteger(commitCount) || commitCount <= 0) {
      return { outcome: "no_op", reason: "no_new_commits" };
    }

    const changedFilesRaw = await git(exec, worktreeCwd, [
      "diff",
      "--name-only",
      `${resolvedBaseSha}..${headSha}`,
    ]);
    const changedFiles = changedFilesRaw
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0)
      .slice(0, 200);

    const remoteUrl = await git(exec, worktreeCwd, ["remote", "get-url", "origin"]).catch(() => "");
    const remote = parseRemotePlatform(remoteUrl);
    if (!remote || !SAFE_REPO_SLUG_RE.test(remote.slug)) {
      return {
        outcome: "hold",
        reason: "remote_invalid",
        summary: "无法解析有效的 origin 远程仓库地址，已保留现场请人工核对",
      };
    }

    let expectedTargetBranch = input.targetBranch?.trim()
      ? normalizeBranchRefName(input.targetBranch)
      : "";
    if (!expectedTargetBranch) {
      const originHead = await git(exec, worktreeCwd, [
        "symbolic-ref",
        "--quiet",
        "--short",
        "refs/remotes/origin/HEAD",
      ]).catch(() => "");
      if (originHead.startsWith("origin/")) {
        expectedTargetBranch = normalizeBranchRefName(originHead.slice("origin/".length));
      }
    }
    if (!expectedTargetBranch && mainRepoBranch) {
      const candidate = normalizeBranchRefName(mainRepoBranch);
      if (candidate && candidate.toLowerCase() !== verified.branch.toLowerCase()) {
        expectedTargetBranch = candidate;
      }
    }
    if (!expectedTargetBranch || expectedTargetBranch.toLowerCase() === verified.branch.toLowerCase()) {
      return {
        outcome: "hold",
        reason: "target_branch_unknown",
        summary: "无法确定预期目标分支，已保留现场请人工核对",
      };
    }

    if (remote.platform !== "github") {
      return {
        outcome: "hold",
        reason: "platform_unsupported",
        summary: `检测到 ${commitCount} 个新提交（HEAD ${headSha.slice(0, 7)}），但当前平台 ${remote.platform} 暂不支持只读对账精确校验 PR head SHA，已保留现场请人工核对`,
      };
    }

    let prListStdout: string;
    try {
      const res = await exec(
        "gh",
        [
          "pr",
          "list",
          "--repo",
          remote.slug,
          "--head",
          verified.branch,
          "--state",
          "all",
          "--limit",
          "10",
          "--json",
          "number,url,state,headRefName,headRefOid,baseRefName,mergeStateStatus,isCrossRepository,headRepository,headRepositoryOwner,reviewDecision",
        ],
        worktreeCwd,
      );
      prListStdout = res.stdout.trim();
    } catch (error) {
      return {
        outcome: "hold",
        reason: "pr_query_failed",
        summary: `检测到 ${commitCount} 个新提交（HEAD ${headSha.slice(0, 7)}），但查询 GitHub PR 失败，已保留现场请人工核对：${sanitizeInline(errorDetail(error))}`,
      };
    }

    let parsedRaw: unknown;
    try {
      parsedRaw = prListStdout ? JSON.parse(prListStdout) : [];
    } catch {
      return {
        outcome: "hold",
        reason: "pr_query_failed",
        summary: "GitHub PR 查询输出不是有效 JSON，已保留现场请人工核对",
      };
    }
    if (!Array.isArray(parsedRaw)) {
      return {
        outcome: "hold",
        reason: "pr_query_failed",
        summary: "GitHub PR 查询输出格式异常（预期数组），已保留现场请人工核对",
      };
    }

    const candidates = parsedRaw
      .map((item) => parseGitHubPrItem(item))
      .filter((item): item is ParsedGitHubPrItem => item !== null)
      .filter((item) => {
        if (item.isCrossRepository) return false;
        if (!isSameGitHubPrUrl(item.url, remote.host, remote.slug, item.number)) return false;
        if (item.headRepoSlug && item.headRepoSlug.toLowerCase() !== remote.slug.toLowerCase()) return false;
        return item.headRefName === verified.branch;
      });

    const exactMatches = candidates.filter(
      (item) => item.headRefOid === headSha && item.baseRefName === expectedTargetBranch,
    );
    const openExact = exactMatches.filter((item) => item.state === "OPEN");
    const nonOpenExact = exactMatches.filter((item) => item.state !== "OPEN");

    if (openExact.length > 1) {
      return {
        outcome: "hold",
        reason: "ambiguous_pr",
        summary: `同仓同分支同 HEAD 存在多个 OPEN PR（${openExact.map((item) => `#${item.number}`).join("、")}），已保留现场请人工核对`,
      };
    }

    if (openExact.length === 1) {
      const matched = openExact[0]!;
      if (run.prNumber !== null && run.prNumber !== undefined && run.prNumber !== matched.number) {
        return {
          outcome: "hold",
          reason: "pr_number_mismatch",
          summary: `任务已记录 PR #${run.prNumber}，但远端匹配 PR 为 #${matched.number}，已保留现场请人工核对`,
        };
      }

      let ciState: ReconciledPrEvidence["ciState"] = "unknown";
      let ciSummary = "CI 状态查询失败（未确认）";
      try {
        const ci = await checkPrCiStatus({
          platform: "github",
          cwd: worktreeCwd,
          prNumber: matched.number,
          branch: verified.branch,
          exec,
        });
        ciState = ci.state;
        ciSummary = ci.summary;
      } catch (error) {
        ciState = "unknown";
        ciSummary = `CI 状态未确认（${sanitizeInline(errorDetail(error), 80)}）`;
      }

      const gaps: string[] = [];
      if (!run.build || run.build.commitSha?.toLowerCase() !== headSha) {
        gaps.push("缺失 builder 结构化 submitBuild 回执");
      }
      gaps.push("缺失独立 reviewer 复核结论（未虚构通过）");
      if (matched.reviewDecision !== "APPROVED") {
        gaps.push("PR 暂无正式评审批准");
      }
      if (matched.mergeStateStatus && matched.mergeStateStatus !== "CLEAN") {
        gaps.push(`PR 合并状态为 ${matched.mergeStateStatus}（需人工核查）`);
      }
      if (ciState !== "passed") {
        gaps.push(`CI 未确认通过（${ciSummary}）`);
      }
      gaps.push("PR 尚未合并，已停在人工复核状态");

      return {
        outcome: "matched_open_pr",
        evidence: {
          platform: "github",
          prNumber: matched.number,
          prUrl: matched.url,
          branch: verified.branch,
          targetBranch: expectedTargetBranch,
          baseSha: resolvedBaseSha,
          headSha,
          commitCount,
          changedFiles,
          mergeStateStatus: matched.mergeStateStatus,
          ciState,
          ciSummary,
          reviewDecision: matched.reviewDecision,
          gaps,
        },
      };
    }

    if (nonOpenExact.length > 0) {
      const sample = nonOpenExact[0]!;
      return {
        outcome: "hold",
        reason: "pr_not_open",
        summary: `检测到匹配分支与 HEAD 的 PR #${sample.number} 状态为 ${sample.state}（非 OPEN），已保留现场请人工核对，未标记为已合并`,
      };
    }

    const openSameBranch = candidates.find((item) => item.state === "OPEN");
    if (openSameBranch) {
      const reasons: string[] = [];
      if (openSameBranch.headRefOid !== headSha) {
        reasons.push(`HEAD 不一致（本地 ${headSha.slice(0, 7)}，PR ${openSameBranch.headRefOid.slice(0, 7)}）`);
      }
      if (openSameBranch.baseRefName !== expectedTargetBranch) {
        reasons.push(`目标分支不一致（预期 ${expectedTargetBranch}，PR ${openSameBranch.baseRefName}）`);
      }
      return {
        outcome: "hold",
        reason: "pr_mismatch",
        summary: `检测到同分支 OPEN PR #${openSameBranch.number}，但${reasons.join("、")}，已保留现场请人工核对`,
      };
    }

    return {
      outcome: "hold",
      reason: "commits_without_pr",
      summary: `检测到工作树已有 ${commitCount} 个新提交（HEAD ${headSha.slice(0, 7)}），但未找到匹配的 OPEN PR，已保留现场请人工核对（避免重复编码或重复推送）`,
    };
  };

  let timer: ReturnType<typeof setTimeout> | null = null;
  const timeoutPromise = new Promise<ReconcileInterruptedGitRunResult>((resolveResult) => {
    timer = setTimeout(() => {
      controller.abort();
      resolveResult({
        outcome: "hold",
        reason: "timeout",
        summary: `中断只读对账超时（>${timeoutMs}ms），已保留现场请人工核对`,
      });
    }, timeoutMs);
    const maybeUnref = timer as unknown as { unref?: () => void };
    if (typeof maybeUnref.unref === "function") {
      maybeUnref.unref();
    }
  });

  const abortPromise = new Promise<ReconcileInterruptedGitRunResult>((resolveResult) => {
    if (!input.signal) return;
    input.signal.addEventListener(
      "abort",
      () => resolveResult({ outcome: "no_op", reason: "aborted" }),
      { once: true },
    );
  });

  const workPromise = runCheck().catch(
    (error): ReconcileInterruptedGitRunResult => {
      if (input.signal?.aborted) {
        return { outcome: "no_op", reason: "aborted" };
      }
      if (controller.signal.aborted) {
        return {
          outcome: "hold",
          reason: "timeout",
          summary: `中断只读对账超时（>${timeoutMs}ms），已保留现场请人工核对`,
        };
      }
      return {
        outcome: "hold",
        reason: "pr_query_failed",
        summary: `中断只读对账异常，已保留现场请人工核对：${sanitizeInline(errorDetail(error))}`,
      };
    },
  );

  try {
    return await Promise.race(
      input.signal ? [workPromise, timeoutPromise, abortPromise] : [workPromise, timeoutPromise],
    );
  } finally {
    if (timer) clearTimeout(timer);
    if (input.signal) {
      input.signal.removeEventListener("abort", onParentAbort);
    }
    void workPromise.catch(() => {});
  }
}
