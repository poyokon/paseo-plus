import { execFile } from "node:child_process";
import { lstat, realpath } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import {
  FactoryDeliverySchema,
  type FactoryRun,
  type FactoryDelivery,
  type FactoryDeliveryMode,
  type FactoryPrMergeMethod,
  type FactoryPrPlatform,
} from "../../shared/factory";
import type { ReconciledPrEvidence } from "./state-machine";
import {
  WorkspacePrepError,
  cleanupPreparedWorktree,
  verifyIsolatedWorktree,
  type WorkspacePrepPaseoApi,
} from "./workspace-prep";

const execFileAsync = promisify(execFile);

export type DeliveryCommandRunner = (
  command: string,
  args: readonly string[],
  cwd: string,
) => Promise<{ stdout: string; stderr: string }>;

export type DeliverRunInput = {
  run: Pick<FactoryRun, "id" | "title" | "workspaceId" | "cwd" | "branch" | "baseSha" | "build" | "review"> &
    Partial<Pick<FactoryRun, "executionKind" | "worktreeIsolated" | "checkRuns" | "stopAt" | "originAgentId">>;
  mode: FactoryDeliveryMode;
  projectCwd?: string | null;
  targetBranch?: string | null;
  prTitle?: string | null;
  prBody?: string | null;
  note?: string | null;
  cleanupWorktree?: boolean;
  ownershipToken?: string | null;
  paseo?: WorkspacePrepPaseoApi;
  exec?: DeliveryCommandRunner;
  now?: () => string;
};

export type DiscardDeliveryInput = {
  workspaceId: string;
  cwd: string;
  projectCwd?: string | null;
  branch?: string | null;
  ownershipToken?: string | null;
  paseo?: WorkspacePrepPaseoApi;
  exec?: DeliveryCommandRunner;
};

export type DiscardDeliveryResult = {
  cleaned: boolean;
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

const defaultExec: DeliveryCommandRunner = async (command, args, cwd) => {
  const result = await execFileAsync(command, [...args], {
    cwd,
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

function parseRemotePlatform(remoteUrl: string): ParsedRemote | null {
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

export type OpenOrUpdatePrInput = {
  run: DeliverRunInput["run"] & Partial<Pick<FactoryRun, "preview" | "prUrl" | "prNumber">>;
  projectCwd?: string | null;
  targetBranch?: string | null;
  prTitle?: string | null;
  prBody?: string | null;
  exec?: DeliveryCommandRunner;
};

export type OpenOrUpdatePrResult = {
  platform: FactoryPrPlatform;
  prUrl: string | null;
  prNumber: number | null;
  branch: string;
  commitSha: string;
};

export type PrCiStatusResult = {
  state: "passed" | "pending" | "failed";
  passedCount: number;
  failedChecks: string[];
  pendingChecks: string[];
  summary: string;
};

export type MergePrAndCleanupInput = {
  run: DeliverRunInput["run"] & Partial<Pick<FactoryRun, "prUrl" | "prNumber" | "prPlatform" | "stopAt">>;
  platform: FactoryPrPlatform;
  prNumber: number | null;
  prUrl: string | null;
  projectCwd?: string | null;
  targetBranch?: string | null;
  mergeMethod?: FactoryPrMergeMethod;
  deleteRemoteBranch?: boolean;
  cleanupWorktree?: boolean;
  releasePreview?: boolean;
  onReleasePreview?: () => Promise<void>;
  ownershipToken?: string | null;
  paseo?: WorkspacePrepPaseoApi;
  exec?: DeliveryCommandRunner;
  now?: () => string;
};

const GIT_FULL_SHA_RE = /^[a-f0-9]{40,64}$/i;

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

const GITHUB_FAILED_CONCLUSIONS = new Set([
  "FAILURE",
  "TIMED_OUT",
  "CANCELLED",
  "ACTION_REQUIRED",
  "STARTUP_FAILURE",
]);
const GITHUB_FAILED_STATES = new Set(["FAILURE", "ERROR"]);
const GITHUB_PENDING_STATUSES = new Set([
  "QUEUED",
  "IN_PROGRESS",
  "PENDING",
  "WAITING",
  "EXPECTED",
  "REQUESTED",
]);
const GITHUB_PENDING_STATES = new Set(["PENDING", "EXPECTED"]);
const GITHUB_PASSED_CONCLUSIONS = new Set(["SUCCESS"]);
const GITHUB_NON_BLOCKING_CONCLUSIONS = new Set(["NEUTRAL", "SKIPPED"]);

const GITEA_HEADER_LINE_RE =
  /^(?:name|check|context|job|status|state)(?:\s+(?:status|state|result|conclusion|url|description|duration|target|details))+$/i;
const GITEA_SEPARATOR_LINE_RE = /^[-=_|+:\s]+$/;
const GITEA_NO_CHECKS_RE =
  /^(?:no\s+(?:ci\s+)?checks?(?:\s+(?:reported|found|configured|available|yet))?\.?|0\s+checks?(?:\s+found)?\.?)$/i;
const GITEA_FAILED_TOKENS = new Set([
  "fail",
  "failed",
  "failure",
  "error",
  "errored",
  "cancelled",
  "canceled",
  "timed_out",
  "timed-out",
  "timeout",
  "aborted",
  "action_required",
  "startup_failure",
]);
const GITEA_PENDING_TOKENS = new Set([
  "pending",
  "running",
  "queued",
  "waiting",
  "in_progress",
  "in-progress",
  "expected",
  "requested",
  "starting",
]);
const GITEA_PASSED_TOKENS = new Set(["pass", "passed", "success", "succeeded", "skipped", "neutral"]);

function normalizeBranchRefName(raw: string): string {
  return raw.trim().replace(/^refs\/heads\//i, "");
}

function isProtectedBranchName(branch: string): boolean {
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

function normalizeStatusToken(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/^[^a-z0-9_-]+|[^a-z0-9_-]+$/g, "");
}

function classifyStatusTokens(tokens: readonly string[]): "failed" | "pending" | "passed" | null {
  let sawPending = false;
  let sawPassed = false;
  for (const token of tokens) {
    if (!token) continue;
    if (GITEA_FAILED_TOKENS.has(token)) return "failed";
    if (GITEA_PENDING_TOKENS.has(token)) sawPending = true;
    else if (GITEA_PASSED_TOKENS.has(token)) sawPassed = true;
  }
  if (sawPending) return "pending";
  if (sawPassed) return "passed";
  return null;
}

function classifyGiteaCheckLine(line: string): "header" | "no_checks" | "failed" | "pending" | "passed" | "unknown" {
  if (GITEA_SEPARATOR_LINE_RE.test(line) || GITEA_HEADER_LINE_RE.test(line)) {
    return "header";
  }
  if (GITEA_NO_CHECKS_RE.test(line)) {
    return "no_checks";
  }

  const wideColumns = line
    .split(/\t+|\s{2,}/)
    .map((part) => part.trim())
    .filter(Boolean);
  if (wideColumns.length >= 2) {
    const trailingTokens = wideColumns
      .slice(1)
      .filter((col) => !/^https?:\/\//i.test(col))
      .map(normalizeStatusToken);
    const trailingMatch = classifyStatusTokens(trailingTokens);
    if (trailingMatch) return trailingMatch;
    const leadingMatch = classifyStatusTokens([normalizeStatusToken(wideColumns[0])]);
    if (leadingMatch) return leadingMatch;
    return "unknown";
  }

  const words = line.split(/\s+/).filter(Boolean);
  if (words.length === 2 || (words.length === 3 && /^https?:\/\//i.test(words[2]))) {
    const trailingMatch = classifyStatusTokens([normalizeStatusToken(words[1])]);
    if (trailingMatch) return trailingMatch;
    const leadingMatch = classifyStatusTokens([normalizeStatusToken(words[0])]);
    if (leadingMatch) return leadingMatch;
    return "unknown";
  }

  if (words.length === 1) {
    const singleToken = normalizeStatusToken(words[0]);
    if (GITEA_FAILED_TOKENS.has(singleToken)) return "failed";
    if (GITEA_PENDING_TOKENS.has(singleToken)) return "pending";
  }
  return "unknown";
}

function parseGiteaCiOutput(stdout: string): {
  passedCount: number;
  failedChecks: string[];
  pendingChecks: string[];
  unknownChecks: string[];
} {
  const lines = stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const failedChecks: string[] = [];
  const pendingChecks: string[] = [];
  const unknownChecks: string[] = [];
  let passedCount = 0;

  for (const line of lines) {
    const kind = classifyGiteaCheckLine(line);
    if (kind === "header" || kind === "no_checks") continue;
    if (kind === "failed") {
      failedChecks.push(line.slice(0, 80));
    } else if (kind === "pending") {
      pendingChecks.push(line.slice(0, 80));
    } else if (kind === "passed") {
      passedCount += 1;
    } else {
      unknownChecks.push(line.slice(0, 80));
    }
  }

  return { passedCount, failedChecks, pendingChecks, unknownChecks };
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
    await git(exec, cwd, ["add", "-A", ...pathspec]);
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
  ownershipToken?: string | null;
  paseo?: WorkspacePrepPaseoApi;
  exec: DeliveryCommandRunner;
}): Promise<{ cleaned: boolean; warning?: string }> {
  if (!input.shouldCleanup) {
    return { cleaned: false };
  }
  try {
    const result = await discardDelivery({
      workspaceId: input.workspaceId,
      cwd: input.cwd,
      projectCwd: input.projectCwd,
      branch: input.branch,
      ownershipToken: input.ownershipToken,
      paseo: input.paseo,
      exec: input.exec,
    });
    return { cleaned: result.cleaned, warning: result.reason };
  } catch (error) {
    return { cleaned: false, warning: errorDetail(error) };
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

  if (input.paseo) {
    const result = await cleanupPreparedWorktree({
      workspaceId: input.workspaceId,
      cwd: resolvedCwd,
      projectCwd,
      expectedBranch: input.branch ?? null,
      ownershipToken: input.ownershipToken ?? null,
      paseo: input.paseo,
    });
    return { cleaned: result.cleaned, reason: result.reason };
  }

  await verifyIsolatedWorktree({
    cwd: resolvedCwd,
    projectCwd,
    expectedBranch: input.branch ?? null,
  });
  await git(exec, projectCwd, ["worktree", "remove", "--force", resolvedCwd]);
  return { cleaned: true };
}

export async function deliverRun(input: DeliverRunInput): Promise<FactoryDelivery> {
  const exec = input.exec ?? defaultExec;
  const nowIso = (input.now ?? (() => new Date().toISOString()))();
  const { run, mode } = input;

  if (mode === "complete-report") {
    const checks = run.checkRuns ?? [];
    const passedCount = checks.filter((check) => check.exitCode === 0).length;
    const summaryParts: string[] = [];
    if (run.build?.summary) summaryParts.push(run.build.summary);
    if (checks.length > 0) summaryParts.push(`自动验证 ${passedCount}/${checks.length} 通过`);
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

  const isConversationRun =
    (run.stopAt !== undefined && run.stopAt !== null) ||
    (typeof run.originAgentId === "string" && run.originAgentId.trim().length > 0);
  const commitTitle = `feat: ${run.title.replace(/\s+/g, " ").trim().slice(0, 72)}`;
  const allowCleanup = input.cleanupWorktree === true && run.worktreeIsolated !== false;

  if (mode === "keep-branch") {
    let projectCwd: string;
    let worktreeCwd: string;
    if (isConversationRun) {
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
      ownershipToken: input.ownershipToken,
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
      summary: `已保留分支 ${branch}（${commitSha.slice(0, 8)}）${cleanSuffix}${noteSuffix}`,
      at: nowIso,
    });
  }

  const projectCwd = input.projectCwd?.trim()
    ? await realpath(input.projectCwd).catch(() => resolve(input.projectCwd!))
    : await resolveProjectRepoRoot(run.cwd, exec);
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

    const { branch } = await ensureWorktreeCommitted(worktreeCwd, commitTitle, exec);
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
      ownershipToken: input.ownershipToken,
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
      workspaceArchived: cleanup.cleaned && Boolean(input.paseo),
      summary: `已将分支 ${branch} 合并到本地 ${targetBranch}（${mergedSha.slice(0, 8)}）${cleanSuffix}`,
      at: nowIso,
    });
  }

  const targetBranch = input.targetBranch?.trim() || null;
  await verifyIsolatedPrPushWorktree({
    run,
    projectCwd,
    targetBranch,
    exec,
    actionLabel: "推送分支并创建 PR",
  });

  const remoteUrl = await git(exec, worktreeCwd, ["remote", "get-url", "origin"]).catch(() => "");
  if (!remoteUrl) {
    throw new Error("未配置 origin 远程仓库，无法推送分支并创建 PR");
  }
  const remote = parseRemotePlatform(remoteUrl);
  if (!remote) {
    throw new Error(`无法解析 origin 远程仓库地址：${remoteUrl}`);
  }

  const { branch, commitSha } = await ensureWorktreeCommitted(worktreeCwd, commitTitle, exec);
  const safeBranch = assertSafePrBranch(branch, targetBranch, "推送分支并创建 PR");
  await git(exec, worktreeCwd, ["push", "-u", "origin", safeBranch]);

  const title = input.prTitle?.trim() || run.title;
  const body = input.prBody?.trim() || buildDefaultPrBody(run, input.note);

  const prArgs =
    remote.platform === "github"
      ? [
          "pr",
          "create",
          "--title",
          title,
          "--body",
          body,
          "--head",
          safeBranch,
          ...(targetBranch ? ["--base", targetBranch] : []),
        ]
      : [
          "pr",
          "create",
          "--title",
          title,
          "--body",
          body,
          "--head",
          safeBranch,
          ...(targetBranch ? ["--base", targetBranch] : []),
        ];
  const prCli = remote.platform === "github" ? "gh" : "gt";
  const prResult = await exec(prCli, prArgs, worktreeCwd);
  const prUrl = extractPrUrl(`${prResult.stdout}\n${prResult.stderr}`);

  const cleanup = await maybeCleanupWorktree({
    shouldCleanup: allowCleanup,
    workspaceId: run.workspaceId,
    cwd: worktreeCwd,
    projectCwd,
    branch: safeBranch,
    ownershipToken: input.ownershipToken,
    paseo: input.paseo,
    exec,
  });
  const cleanSuffix = cleanup.cleaned ? "，已清理隔离 Worktree" : "";
  return FactoryDeliverySchema.parse({
    mode,
    targetBranch,
    prUrl,
    prPlatform: remote.platform,
    prNumber: extractPrNumber(prUrl, `${prResult.stdout}\n${prResult.stderr}`),
    commitSha,
    merged: false,
    remoteBranchDeleted: false,
    worktreeCleaned: cleanup.cleaned,
    workspaceArchived: cleanup.cleaned && Boolean(input.paseo),
    previewReleased: false,
    summary: prUrl
      ? `已推送分支 ${safeBranch} 并创建 PR：${prUrl}${cleanSuffix}`
      : `已推送分支 ${safeBranch} 并创建 PR${cleanSuffix}`,
    at: nowIso,
  });
}

export async function openOrUpdatePr(input: OpenOrUpdatePrInput): Promise<OpenOrUpdatePrResult> {
  const exec = input.exec ?? defaultExec;
  const targetBranch = input.targetBranch?.trim() || null;
  const { worktreeCwd } = await verifyIsolatedPrPushWorktree({
    run: input.run,
    projectCwd: input.projectCwd,
    targetBranch,
    exec,
    actionLabel: "自动推送分支并创建 PR",
  });

  const remoteUrl = await git(exec, worktreeCwd, ["remote", "get-url", "origin"]).catch(() => "");
  if (!remoteUrl) {
    throw new Error("未配置 origin 远程仓库，无法自动推送分支并创建 PR");
  }
  const remote = parseRemotePlatform(remoteUrl);
  if (!remote) {
    throw new Error(`无法解析 origin 远程仓库地址：${remoteUrl}`);
  }

  const commitTitle = `feat: ${input.run.title.replace(/\s+/g, " ").trim().slice(0, 72)}`;
  const { branch, commitSha } = await ensureWorktreeCommitted(worktreeCwd, commitTitle, exec);
  const safeBranch = assertSafePrBranch(branch, targetBranch, "自动推送分支并创建 PR");
  await git(exec, worktreeCwd, ["push", "-u", "origin", safeBranch]);

  if (input.run.prUrl && input.run.prNumber) {
    return {
      platform: remote.platform,
      prUrl: input.run.prUrl,
      prNumber: input.run.prNumber,
      branch: safeBranch,
      commitSha,
    };
  }

  if (remote.platform === "github") {
    const existing = await exec(
      "gh",
      ["pr", "view", safeBranch, "--json", "number,url,state"],
      worktreeCwd,
    ).catch(() => null);
    if (existing?.stdout) {
      try {
        const parsed = JSON.parse(existing.stdout) as { number?: number; url?: string; state?: string };
        if (parsed.url && parsed.state !== "CLOSED" && parsed.state !== "MERGED") {
          return {
            platform: "github",
            prUrl: parsed.url,
            prNumber: typeof parsed.number === "number" ? parsed.number : extractPrNumber(parsed.url),
            branch: safeBranch,
            commitSha,
          };
        }
      } catch {
      }
    }
  }

  const title = input.prTitle?.trim() || input.run.title;
  const previewLine = input.run.preview?.url ? `\n\n## Preview\n${input.run.preview.url}` : "";
  const body = (input.prBody?.trim() || buildDefaultPrBody(input.run)) + previewLine;
  const prCli = remote.platform === "github" ? "gh" : "gt";
  const prArgs = [
    "pr",
    "create",
    "--title",
    title,
    "--body",
    body,
    "--head",
    safeBranch,
    ...(targetBranch ? ["--base", targetBranch] : []),
  ];
  const prResult = await exec(prCli, prArgs, worktreeCwd);
  const combined = `${prResult.stdout}\n${prResult.stderr}`;
  const prUrl = extractPrUrl(combined);
  const prNumber = extractPrNumber(prUrl, combined);
  return {
    platform: remote.platform,
    prUrl,
    prNumber,
    branch: safeBranch,
    commitSha,
  };
}

function evaluateGitHubStatusCheckRollup(items: unknown): PrCiStatusResult {
  if (!Array.isArray(items)) {
    throw new Error("GitHub PR CI 状态缺少有效的 statusCheckRollup 检查列表");
  }
  if (items.length === 0) {
    return {
      state: "pending",
      passedCount: 0,
      failedChecks: [],
      pendingChecks: [],
      summary: "暂未获取到 GitHub CI 检查项，等待上报",
    };
  }
  const failedChecks: string[] = [];
  const pendingChecks: string[] = [];
  const unknownChecks: string[] = [];
  let passedCount = 0;
  for (const rawItem of items) {
    if (typeof rawItem !== "object" || rawItem === null || Array.isArray(rawItem)) {
      throw new Error("GitHub PR CI 状态包含无效检查项");
    }
    const item = rawItem as {
      name?: unknown;
      context?: unknown;
      status?: unknown;
      state?: unknown;
      conclusion?: unknown;
    };
    const name =
      (typeof item.name === "string" && item.name.trim()) ||
      (typeof item.context === "string" && item.context.trim()) ||
      "check";
    const conclusion = typeof item.conclusion === "string" ? item.conclusion.trim().toUpperCase() : "";
    const status = typeof item.status === "string" ? item.status.trim().toUpperCase() : "";
    const state = typeof item.state === "string" ? item.state.trim().toUpperCase() : "";
    if (GITHUB_FAILED_CONCLUSIONS.has(conclusion) || GITHUB_FAILED_STATES.has(state)) {
      failedChecks.push(name);
    } else if (GITHUB_PENDING_STATUSES.has(status) || (!conclusion && GITHUB_PENDING_STATES.has(state))) {
      pendingChecks.push(name);
    } else if (
      (GITHUB_PASSED_CONCLUSIONS.has(conclusion) && (!status || status === "COMPLETED")) ||
      (!conclusion && !status && state === "SUCCESS")
    ) {
      passedCount += 1;
    } else if (GITHUB_NON_BLOCKING_CONCLUSIONS.has(conclusion) && (!status || status === "COMPLETED")) {
      // SKIPPED / NEUTRAL may coexist with valid SUCCESS checks, but do not count as passed.
    } else {
      unknownChecks.push(name);
    }
  }
  if (failedChecks.length > 0) {
    return {
      state: "failed",
      passedCount,
      failedChecks,
      pendingChecks: [...pendingChecks, ...unknownChecks],
      summary: `CI 失败（${failedChecks.join(", ")}）`,
    };
  }
  if (unknownChecks.length > 0) {
    return {
      state: "pending",
      passedCount,
      failedChecks,
      pendingChecks: [...pendingChecks, ...unknownChecks],
      summary: `CI 状态未确认（${unknownChecks.join(", ")}，不会自动合并）`,
    };
  }
  if (pendingChecks.length > 0) {
    return {
      state: "pending",
      passedCount,
      failedChecks,
      pendingChecks,
      summary: `CI 运行中（${pendingChecks.length} 项进行中）`,
    };
  }
  if (passedCount === 0) {
    return {
      state: "pending",
      passedCount: 0,
      failedChecks: [],
      pendingChecks: [],
      summary: "暂未获取到已通过的 GitHub CI 检查项，等待上报",
    };
  }
  return {
    state: "passed",
    passedCount,
    failedChecks,
    pendingChecks,
    summary: `CI 全部通过（${passedCount} 项）`,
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
    if (exitCode === 1 && stdout.trim().length > 0) {
      const parsedFromFailure = parseGiteaCiOutput(stdout);
      if (parsedFromFailure.failedChecks.length > 0) {
        return {
          state: "failed",
          passedCount: parsedFromFailure.passedCount,
          failedChecks: parsedFromFailure.failedChecks,
          pendingChecks: [...parsedFromFailure.pendingChecks, ...parsedFromFailure.unknownChecks],
          summary: `Gitea CI 失败（${parsedFromFailure.failedChecks.length} 项）`,
        };
      }
    }
    if (exitCode === 8) {
      const parsedFromPending = stdout.trim().length > 0 ? parseGiteaCiOutput(stdout) : null;
      if (parsedFromPending && parsedFromPending.failedChecks.length > 0) {
        return {
          state: "failed",
          passedCount: parsedFromPending.passedCount,
          failedChecks: parsedFromPending.failedChecks,
          pendingChecks: [...parsedFromPending.pendingChecks, ...parsedFromPending.unknownChecks],
          summary: `Gitea CI 失败（${parsedFromPending.failedChecks.length} 项）`,
        };
      }
      const pendingChecks = parsedFromPending
        ? [...parsedFromPending.pendingChecks, ...parsedFromPending.unknownChecks]
        : [];
      const passedCount = parsedFromPending?.passedCount ?? 0;
      return {
        state: "pending",
        passedCount,
        failedChecks: [],
        pendingChecks,
        summary:
          pendingChecks.length > 0
            ? `Gitea CI 运行中（${pendingChecks.length} 项）`
            : "Gitea CI 运行中（等待检查完成）",
      };
    }
    throw new Error(`查询 Gitea PR CI 状态失败：${errorDetail(error)}`);
  }

  const parsedGitea = parseGiteaCiOutput(giteaRes.stdout);
  if (parsedGitea.failedChecks.length > 0) {
    return {
      state: "failed",
      passedCount: parsedGitea.passedCount,
      failedChecks: parsedGitea.failedChecks,
      pendingChecks: [...parsedGitea.pendingChecks, ...parsedGitea.unknownChecks],
      summary: `Gitea CI 失败（${parsedGitea.failedChecks.length} 项）`,
    };
  }
  if (parsedGitea.unknownChecks.length > 0) {
    return {
      state: "pending",
      passedCount: parsedGitea.passedCount,
      failedChecks: [],
      pendingChecks: [...parsedGitea.pendingChecks, ...parsedGitea.unknownChecks],
      summary: `Gitea CI 状态未确认（${parsedGitea.unknownChecks.length} 项未知状态，不会自动合并）`,
    };
  }
  if (parsedGitea.pendingChecks.length > 0) {
    return {
      state: "pending",
      passedCount: parsedGitea.passedCount,
      failedChecks: [],
      pendingChecks: parsedGitea.pendingChecks,
      summary: `Gitea CI 运行中（${parsedGitea.pendingChecks.length} 项）`,
    };
  }
  if (parsedGitea.passedCount === 0) {
    return {
      state: "pending",
      passedCount: 0,
      failedChecks: [],
      pendingChecks: [],
      summary: "暂未获取到 Gitea CI 检查项，等待上报",
    };
  }
  return {
    state: "passed",
    passedCount: parsedGitea.passedCount,
    failedChecks: [],
    pendingChecks: [],
    summary: `Gitea CI 通过（${parsedGitea.passedCount} 项）`,
  };
}

export async function mergePrAndCleanup(input: MergePrAndCleanupInput): Promise<FactoryDelivery> {
  const exec = input.exec ?? defaultExec;
  const nowIso = (input.now ?? (() => new Date().toISOString()))();
  if (input.run.executionKind === "ops-local") {
    throw new Error("运维/调研任务不支持自动合并 PR");
  }
  const enforceStrictMergeGate = input.run.stopAt === "merge";
  const worktreeCwd = await realpath(input.run.cwd).catch(() => resolve(input.run.cwd));
  const projectCwd = input.projectCwd?.trim()
    ? await realpath(input.projectCwd).catch(() => resolve(input.projectCwd!))
    : await resolveProjectRepoRoot(worktreeCwd, enforceStrictMergeGate ? defaultExec : exec);
  const rawBranch =
    input.run.branch?.trim() || (await git(exec, worktreeCwd, ["symbolic-ref", "--quiet", "--short", "HEAD"]));
  const normalizedTargetBranch = input.targetBranch?.trim() || null;
  const branch = assertSafePrBranch(rawBranch, normalizedTargetBranch, "自动合并 PR");
  const ref = input.prNumber !== null ? String(input.prNumber) : branch;

  let matchedHeadCommit: string | null = null;
  let commitSha: string | null = null;

  if (enforceStrictMergeGate) {
    if (input.platform === "gitea") {
      throw new Error(
        "Gitea 自动合并无法原子指定预期提交 SHA，已停止新会话（stopAt=merge）自动合并，请人工核对后合并",
      );
    }
    if (input.platform !== "github") {
      throw new Error(`不支持的 PR 平台：${String(input.platform)}`);
    }
    if (input.run.worktreeIsolated === false) {
      throw new Error("拒绝在非隔离工作区执行自动合并 PR（stopAt=merge），请人工处理");
    }
    if (worktreeCwd === projectCwd) {
      throw new Error("当前目录即为目标主仓库，拒绝执行自动合并 PR（stopAt=merge），请人工处理");
    }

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

    const mainRepoBranch = await git(defaultExec, projectCwd, ["symbolic-ref", "--quiet", "--short", "HEAD"]).catch(
      () => "",
    );
    const expectedBaseBranch = normalizedTargetBranch || mainRepoBranch || null;
    if (!expectedBaseBranch) {
      throw new Error("无法确认 PR 预期目标分支，已停止自动合并，请人工处理");
    }

    let viewRes: { stdout: string; stderr: string };
    try {
      viewRes = await exec(
        "gh",
        ["pr", "view", ref, "--json", "headRefOid,headRefName,baseRefName,statusCheckRollup,state"],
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
    const normalizedExpectedBase = normalizeBranchRefName(expectedBaseBranch);
    if (!remoteBaseName || remoteBaseName.toLowerCase() !== normalizedExpectedBase.toLowerCase()) {
      throw new Error(
        `PR 目标分支（${remoteBaseName || "空"}）与预期目标分支（${normalizedExpectedBase}）不一致，已停止自动合并，请人工处理`,
      );
    }

    const latestCi = evaluateGitHubStatusCheckRollup(prSnapshot.statusCheckRollup);
    if (latestCi.state !== "passed" || latestCi.passedCount === 0) {
      throw new Error(`合并前最新 CI 未确切通过（${latestCi.summary}），已停止自动合并，请人工处理`);
    }

    matchedHeadCommit = localHeadSha;
    commitSha = localHeadSha;
  } else {
    commitSha = await git(exec, worktreeCwd, ["rev-parse", "HEAD"]).catch(() => input.run.build?.commitSha ?? null);
  }

  const mergeMethod: FactoryPrMergeMethod = input.mergeMethod ?? "squash";
  const canDeleteBranch =
    !isProtectedBranchName(branch) &&
    (!normalizedTargetBranch || branch.toLowerCase() !== normalizeBranchRefName(normalizedTargetBranch).toLowerCase());
  const deleteRemote = input.deleteRemoteBranch !== false && canDeleteBranch;
  const shouldCleanupWorktree = input.cleanupWorktree !== false && input.run.worktreeIsolated !== false;
  const shouldReleasePreview = input.releasePreview !== false;

  if (input.platform === "github") {
    const mergeArgs = [
      "pr",
      "merge",
      ref,
      `--${mergeMethod}`,
      ...(matchedHeadCommit ? ["--match-head-commit", matchedHeadCommit] : []),
    ];
    await exec("gh", mergeArgs, worktreeCwd);
  } else {
    const mergeArgs = [
      "pr",
      "merge",
      ref,
      "--style",
      mergeMethod,
      ...(deleteRemote ? ["--delete-branch"] : []),
    ];
    await exec("gt", mergeArgs, worktreeCwd);
  }

  let remoteBranchDeleted = false;
  if (deleteRemote) {
    try {
      await git(exec, projectCwd, ["push", "origin", "--delete", branch]);
      remoteBranchDeleted = true;
    } catch (error) {
      const detail = errorDetail(error).toLowerCase();
      if (detail.includes("remote ref does not exist") || detail.includes("not found")) {
        remoteBranchDeleted = true;
      }
    }
  }

  let previewReleased = false;
  if (shouldReleasePreview && input.onReleasePreview) {
    try {
      await input.onReleasePreview();
      previewReleased = true;
    } catch {
      previewReleased = false;
    }
  }

  const cleanup = await maybeCleanupWorktree({
    shouldCleanup: shouldCleanupWorktree,
    workspaceId: input.run.workspaceId,
    cwd: worktreeCwd,
    projectCwd,
    branch,
    ownershipToken: input.ownershipToken,
    paseo: input.paseo,
    exec,
  });

  if (cleanup.cleaned && canDeleteBranch) {
    const mainHead = await git(exec, projectCwd, ["symbolic-ref", "--quiet", "--short", "HEAD"]).catch(() => "");
    if (mainHead !== branch) {
      await git(exec, projectCwd, ["branch", "-D", branch]).catch(() => "");
    }
  }

  const receiptParts = [
    remoteBranchDeleted ? "已删远程分支" : null,
    cleanup.cleaned ? "已清本地 Worktree 与临时分支" : null,
    cleanup.cleaned && Boolean(input.paseo) ? "已归档临时工作区" : null,
    previewReleased ? "已释放 Preview 容器" : null,
  ].filter(Boolean);

  return FactoryDeliverySchema.parse({
    mode: "push-pr",
    targetBranch: input.targetBranch ?? null,
    prUrl: input.prUrl,
    prPlatform: input.platform,
    prNumber: input.prNumber,
    commitSha,
    merged: true,
    remoteBranchDeleted,
    worktreeCleaned: cleanup.cleaned,
    workspaceArchived: cleanup.cleaned && Boolean(input.paseo),
    previewReleased,
    summary: `已自动合并 PR${input.prNumber ? ` #${input.prNumber}` : ""}${receiptParts.length > 0 ? `（${receiptParts.join(" · ")}）` : ""}`,
    at: nowIso,
  });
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
