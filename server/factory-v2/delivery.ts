import { execFile } from "node:child_process";
import { lstat, realpath } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import {
  FactoryV2DeliverySchema,
  type FactoryRunV2,
  type FactoryV2Delivery,
  type FactoryV2DeliveryMode,
} from "../../shared/factory-v2";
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
  run: Pick<FactoryRunV2, "id" | "title" | "workspaceId" | "cwd" | "branch" | "baseSha" | "build" | "review"> &
    Partial<Pick<FactoryRunV2, "executionKind" | "worktreeIsolated" | "checkRuns">>;
  mode: FactoryV2DeliveryMode;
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

export async function deliverRun(input: DeliverRunInput): Promise<FactoryV2Delivery> {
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
    return FactoryV2DeliverySchema.parse({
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
    return FactoryV2DeliverySchema.parse({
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
    return FactoryV2DeliverySchema.parse({
      mode,
      targetBranch,
      prUrl: null,
      commitSha: mergedSha,
      worktreeCleaned: cleanup.cleaned,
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
  return FactoryV2DeliverySchema.parse({
    mode,
    targetBranch,
    prUrl,
    commitSha,
    worktreeCleaned: cleanup.cleaned,
    summary: prUrl
      ? `已推送分支 ${branch} 并创建 PR：${prUrl}${cleanSuffix}`
      : `已推送分支 ${branch} 并创建 PR${cleanSuffix}`,
    at: nowIso,
  });
}
