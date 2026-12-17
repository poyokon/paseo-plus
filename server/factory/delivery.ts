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
    Partial<Pick<FactoryRun, "executionKind" | "worktreeIsolated" | "checkRuns">>;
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

export type OpenOrUpdatePrInput = {
  run: DeliverRunInput["run"] & Partial<Pick<FactoryRun, "preview" | "prUrl" | "prNumber">>;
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
  run: DeliverRunInput["run"] & Partial<Pick<FactoryRun, "prUrl" | "prNumber" | "prPlatform">>;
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

export const PROTECTED_BRANCH_NAMES = new Set(["main", "master", "develop", "dev", "release", "production"]);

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

  const projectCwd = input.projectCwd?.trim()
    ? await realpath(input.projectCwd).catch(() => resolve(input.projectCwd!))
    : await resolveProjectRepoRoot(run.cwd, exec);
  const worktreeCwd = await realpath(run.cwd).catch(() => resolve(run.cwd));
  const commitTitle = `feat: ${run.title.replace(/\s+/g, " ").trim().slice(0, 72)}`;
  const allowCleanup = input.cleanupWorktree === true && run.worktreeIsolated !== false;

  if (mode === "keep-branch") {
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

  const remoteUrl = await git(exec, worktreeCwd, ["remote", "get-url", "origin"]).catch(() => "");
  if (!remoteUrl) {
    throw new Error("未配置 origin 远程仓库，无法推送分支并创建 PR");
  }
  const remote = parseRemotePlatform(remoteUrl);
  if (!remote) {
    throw new Error(`无法解析 origin 远程仓库地址：${remoteUrl}`);
  }

  const { branch, commitSha } = await ensureWorktreeCommitted(worktreeCwd, commitTitle, exec);
  await git(exec, worktreeCwd, ["push", "-u", "origin", branch]);

  const title = input.prTitle?.trim() || run.title;
  const body = input.prBody?.trim() || buildDefaultPrBody(run, input.note);
  const targetBranch = input.targetBranch?.trim() || null;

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
          branch,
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
          branch,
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
    branch,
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
      ? `已推送分支 ${branch} 并创建 PR：${prUrl}${cleanSuffix}`
      : `已推送分支 ${branch} 并创建 PR${cleanSuffix}`,
    at: nowIso,
  });
}

export async function openOrUpdatePr(input: OpenOrUpdatePrInput): Promise<OpenOrUpdatePrResult> {
  const exec = input.exec ?? defaultExec;
  const worktreeCwd = await realpath(input.run.cwd).catch(() => resolve(input.run.cwd));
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
  await git(exec, worktreeCwd, ["push", "-u", "origin", branch]);

  if (input.run.prUrl && input.run.prNumber) {
    return {
      platform: remote.platform,
      prUrl: input.run.prUrl,
      prNumber: input.run.prNumber,
      branch,
      commitSha,
    };
  }

  if (remote.platform === "github") {
    const existing = await exec(
      "gh",
      ["pr", "view", branch, "--json", "number,url,state"],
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
            branch,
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
  const targetBranch = input.targetBranch?.trim() || null;
  const prCli = remote.platform === "github" ? "gh" : "gt";
  const prArgs = [
    "pr",
    "create",
    "--title",
    title,
    "--body",
    body,
    "--head",
    branch,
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
    branch,
    commitSha,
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
  const ref = input.prNumber !== null ? String(input.prNumber) : input.branch;

  if (input.platform === "github") {
    const res = await exec(
      "gh",
      ["pr", "view", ref, "--json", "statusCheckRollup"],
      input.cwd,
    );
    const parsed = JSON.parse(res.stdout || "{}") as {
      statusCheckRollup?: Array<{
        name?: string;
        context?: string;
        status?: string;
        state?: string;
        conclusion?: string | null;
      }>;
    };
    const items = parsed.statusCheckRollup ?? [];
    if (items.length === 0) {
      return { state: "passed", passedCount: 0, failedChecks: [], pendingChecks: [], summary: "无必需 CI 检查项" };
    }
    const failedChecks: string[] = [];
    const pendingChecks: string[] = [];
    let passedCount = 0;
    for (const item of items) {
      const name = item.name || item.context || "check";
      const conclusion = (item.conclusion ?? "").toUpperCase();
      const status = (item.status ?? "").toUpperCase();
      const state = (item.state ?? "").toUpperCase();
      if (
        conclusion === "FAILURE" ||
        conclusion === "TIMED_OUT" ||
        conclusion === "CANCELLED" ||
        conclusion === "ACTION_REQUIRED" ||
        conclusion === "STARTUP_FAILURE" ||
        state === "FAILURE" ||
        state === "ERROR"
      ) {
        failedChecks.push(name);
      } else if (
        status === "QUEUED" ||
        status === "IN_PROGRESS" ||
        status === "PENDING" ||
        status === "WAITING" ||
        status === "EXPECTED" ||
        (!conclusion && state === "PENDING")
      ) {
        pendingChecks.push(name);
      } else {
        passedCount += 1;
      }
    }
    if (failedChecks.length > 0) {
      return {
        state: "failed",
        passedCount,
        failedChecks,
        pendingChecks,
        summary: `CI 失败（${failedChecks.join(", ")}）`,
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
    return {
      state: "passed",
      passedCount,
      failedChecks,
      pendingChecks,
      summary: `CI 全部通过（${passedCount} 项）`,
    };
  }

  const giteaRes = await exec("gt", ["pr", "checks", ref], input.cwd).catch(() => null);
  if (!giteaRes) {
    return { state: "passed", passedCount: 0, failedChecks: [], pendingChecks: [], summary: "Gitea 无 CI 检查或已就绪" };
  }
  const lines = giteaRes.stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const failedChecks: string[] = [];
  const pendingChecks: string[] = [];
  let passedCount = 0;
  for (const line of lines) {
    const lower = line.toLowerCase();
    if (lower.includes("fail") || lower.includes("error")) {
      failedChecks.push(line.slice(0, 80));
    } else if (lower.includes("pending") || lower.includes("running") || lower.includes("queued") || lower.includes("waiting")) {
      pendingChecks.push(line.slice(0, 80));
    } else if (lower.includes("pass") || lower.includes("success")) {
      passedCount += 1;
    }
  }
  if (failedChecks.length > 0) {
    return { state: "failed", passedCount, failedChecks, pendingChecks, summary: `Gitea CI 失败（${failedChecks.length} 项）` };
  }
  if (pendingChecks.length > 0) {
    return { state: "pending", passedCount, failedChecks, pendingChecks, summary: `Gitea CI 运行中（${pendingChecks.length} 项）` };
  }
  return { state: "passed", passedCount, failedChecks, pendingChecks, summary: passedCount > 0 ? `Gitea CI 通过（${passedCount} 项）` : "Gitea CI 已通过" };
}

export async function mergePrAndCleanup(input: MergePrAndCleanupInput): Promise<FactoryDelivery> {
  const exec = input.exec ?? defaultExec;
  const nowIso = (input.now ?? (() => new Date().toISOString()))();
  const worktreeCwd = await realpath(input.run.cwd).catch(() => resolve(input.run.cwd));
  const projectCwd = input.projectCwd?.trim()
    ? await realpath(input.projectCwd).catch(() => resolve(input.projectCwd!))
    : await resolveProjectRepoRoot(worktreeCwd, exec);
  const branch = input.run.branch?.trim() || (await git(exec, worktreeCwd, ["symbolic-ref", "--quiet", "--short", "HEAD"]));
  const commitSha = await git(exec, worktreeCwd, ["rev-parse", "HEAD"]).catch(() => input.run.build?.commitSha ?? null);
  const mergeMethod: FactoryPrMergeMethod = input.mergeMethod ?? "squash";
  const deleteRemote = input.deleteRemoteBranch !== false;
  const shouldCleanupWorktree = input.cleanupWorktree !== false && input.run.worktreeIsolated !== false;
  const shouldReleasePreview = input.releasePreview !== false;
  const ref = input.prNumber !== null ? String(input.prNumber) : branch;

  if (input.platform === "github") {
    const mergeArgs = [
      "pr",
      "merge",
      ref,
      `--${mergeMethod}`,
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

  if (cleanup.cleaned && branch && !PROTECTED_BRANCH_NAMES.has(branch.toLowerCase())) {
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
