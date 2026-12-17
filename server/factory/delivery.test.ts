import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { access, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { promisify } from "node:util";
import type { DeliveryCommandRunner, DeliverRunInput } from "./delivery";
import type { WorkspacePrepPaseoApi } from "./workspace-prep";

const sourceDir = new URL("../../", import.meta.url).href;
const loader = registerHooks({
  resolve(specifier, context, next) {
    if (
      context.parentURL?.startsWith(sourceDir) &&
      !context.parentURL.includes("/node_modules/") &&
      specifier.startsWith(".") &&
      !specifier.endsWith(".ts")
    ) {
      return next(specifier + ".ts", context);
    }
    return next(specifier, context);
  },
});

const {
  checkPrCiStatus,
  deliverRun,
  discardDelivery,
  mergePrAndCleanup,
  openOrUpdatePr,
  resolveProjectRepoRoot,
} = await import("./delivery");
const { FACTORY_WORKSPACE_OWNER_KEY, WorkspacePrepError } = await import("./workspace-prep");
loader.deregister();

const execFileAsync = promisify(execFile);
const NOW = "2026-04-01T12:00:00.000Z";

async function runGit(cwd: string, args: readonly string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", [...args], {
    cwd,
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: process.env.HOME ?? tmpdir(),
      GIT_TERMINAL_PROMPT: "0",
      GIT_AUTHOR_NAME: "Factory Test",
      GIT_AUTHOR_EMAIL: "factory-test@example.com",
      GIT_COMMITTER_NAME: "Factory Test",
      GIT_COMMITTER_EMAIL: "factory-test@example.com",
    },
  });
  return stdout.trim();
}

async function pathExists(target: string): Promise<boolean> {
  try {
    await access(target);
    return true;
  } catch {
    return false;
  }
}

async function createRepoWithWorktree(
  t: TestContext,
  branch = "factory/demo-feat-1",
): Promise<{ rootDir: string; mainDir: string; worktreeDir: string; baseSha: string; branch: string }> {
  const rawRoot = await mkdtemp(join(tmpdir(), "factory-delivery-"));
  t.after(async () => {
    await rm(rawRoot, { recursive: true, force: true });
  });
  const rootDir = await realpath(rawRoot);
  const mainDir = join(rootDir, "main-repo");
  const worktreeDir = join(rootDir, "worktree-feat");
  await mkdir(mainDir, { recursive: true });

  await runGit(mainDir, ["init", "-b", "main"]);
  await runGit(mainDir, ["config", "user.name", "Factory Test"]);
  await runGit(mainDir, ["config", "user.email", "factory-test@example.com"]);
  await writeFile(join(mainDir, "README.md"), "# Demo\nline 1\n", "utf8");
  await runGit(mainDir, ["add", "README.md"]);
  await runGit(mainDir, ["commit", "-m", "chore: initial commit"]);
  const baseSha = await runGit(mainDir, ["rev-parse", "HEAD"]);

  await runGit(mainDir, ["worktree", "add", "-b", branch, worktreeDir, "main"]);
  return { rootDir, mainDir, worktreeDir, baseSha, branch };
}

function makeDeliverableRun(
  worktreeDir: string,
  branch: string,
  baseSha: string,
): DeliverRunInput["run"] {
  return {
    id: "run-del-1",
    title: "Add feature flag",
    workspaceId: "ws-wt-1",
    cwd: worktreeDir,
    branch,
    baseSha,
    build: {
      summary: "Added feature.txt",
      changedFiles: ["feature.txt"],
      commitSha: null,
      at: NOW,
    },
    review: {
      verdict: "approved",
      summary: "Verified cleanly",
      blockers: [],
      advisories: [],
      unverified: [],
      commitSha: null,
      at: NOW,
    },
  };
}

test("keep-branch commits pending worktree changes and preserves branch without touching main repo", async (t) => {
  const { mainDir, worktreeDir, baseSha, branch } = await createRepoWithWorktree(t, "factory/keep-1");
  await writeFile(join(worktreeDir, "feature.txt"), "hello from worktree\n", "utf8");

  const delivery = await deliverRun({
    run: makeDeliverableRun(worktreeDir, branch, baseSha),
    mode: "keep-branch",
    projectCwd: mainDir,
    note: "ready for manual check",
    cleanupWorktree: false,
    now: () => NOW,
  });

  assert.equal(delivery.mode, "keep-branch");
  assert.equal(delivery.targetBranch, branch);
  assert.equal(delivery.prUrl, null);
  assert.equal(delivery.worktreeCleaned, false);
  assert.equal(delivery.at, NOW);
  assert.match(delivery.summary, /factory\/keep-1/);
  assert.match(delivery.summary, /ready for manual check/);

  const mainHead = await runGit(mainDir, ["rev-parse", "HEAD"]);
  assert.equal(mainHead, baseSha, "main repo HEAD must remain untouched");
  assert.equal(await pathExists(join(mainDir, "feature.txt")), false);

  const branchHead = await runGit(mainDir, ["rev-parse", branch]);
  assert.equal(branchHead, delivery.commitSha);
  assert.notEqual(branchHead, baseSha);
  assert.equal(await runGit(worktreeDir, ["status", "--porcelain"]), "");
  assert.equal(await pathExists(worktreeDir), true);

  const second = await deliverRun({
    run: makeDeliverableRun(worktreeDir, branch, baseSha),
    mode: "keep-branch",
    projectCwd: mainDir,
    cleanupWorktree: true,
    now: () => NOW,
  });
  assert.equal(second.commitSha, branchHead, "clean worktree must not create redundant commits");
  assert.equal(second.worktreeCleaned, true);
  assert.equal(await pathExists(worktreeDir), false, "worktree directory removed after cleanup");
  assert.equal(await runGit(mainDir, ["rev-parse", branch]), branchHead, "branch ref must survive cleanup");
});

test("merge-local succeeds when target main repo is clean and optionally cleans up isolated worktree", async (t) => {
  const { mainDir, worktreeDir, baseSha, branch } = await createRepoWithWorktree(t, "factory/merge-ok");
  await writeFile(join(worktreeDir, "added.ts"), "export const answer = 42;\n", "utf8");

  const delivery = await deliverRun({
    run: makeDeliverableRun(worktreeDir, branch, baseSha),
    mode: "merge-local",
    projectCwd: mainDir,
    cleanupWorktree: true,
    now: () => NOW,
  });

  assert.equal(delivery.mode, "merge-local");
  assert.equal(delivery.targetBranch, "main");
  assert.equal(delivery.prUrl, null);
  assert.equal(delivery.merged, true);
  assert.equal(delivery.worktreeCleaned, true);
  assert.match(delivery.summary, /合并到本地 main/);

  const mainHead = await runGit(mainDir, ["rev-parse", "HEAD"]);
  assert.equal(mainHead, delivery.commitSha);
  assert.notEqual(mainHead, baseSha);
  assert.equal(await readFile(join(mainDir, "added.ts"), "utf8"), "export const answer = 42;\n");
  assert.equal(await pathExists(worktreeDir), false, "isolated worktree should be removed");
  assert.equal(await pathExists(mainDir), true, "main repo must remain intact");
});

test("merge-local refuses safely when main repo has uncommitted tracked or untracked changes", async (t) => {
  const { mainDir, worktreeDir, baseSha, branch } = await createRepoWithWorktree(t, "factory/merge-dirty");
  await writeFile(join(worktreeDir, "feature.txt"), "worktree change\n", "utf8");

  const dirtyReadme = "# Demo\nline 1\nuser local uncommitted edit\n";
  await writeFile(join(mainDir, "README.md"), dirtyReadme, "utf8");

  await assert.rejects(
    () =>
      deliverRun({
        run: makeDeliverableRun(worktreeDir, branch, baseSha),
        mode: "merge-local",
        projectCwd: mainDir,
        cleanupWorktree: true,
        now: () => NOW,
      }),
    /主仓库存在未提交改动/,
  );

  assert.equal(await runGit(mainDir, ["rev-parse", "HEAD"]), baseSha, "main HEAD must not advance");
  assert.equal(await readFile(join(mainDir, "README.md"), "utf8"), dirtyReadme, "dirty user file must stay intact");
  assert.equal(await pathExists(join(mainDir, "feature.txt")), false);
  assert.equal(await pathExists(worktreeDir), true, "worktree must not be cleaned up on refused merge");

  await runGit(mainDir, ["checkout", "--", "README.md"]);
  await writeFile(join(mainDir, "untracked.tmp"), "do not touch\n", "utf8");

  await assert.rejects(
    () =>
      deliverRun({
        run: makeDeliverableRun(worktreeDir, branch, baseSha),
        mode: "merge-local",
        projectCwd: mainDir,
        now: () => NOW,
      }),
    /主仓库存在未提交改动/,
  );
  assert.equal(await readFile(join(mainDir, "untracked.tmp"), "utf8"), "do not touch\n");
});

test("merge-local aborts cleanly on merge conflict and refuses merging main repo into itself", async (t) => {
  const { mainDir, worktreeDir, baseSha, branch } = await createRepoWithWorktree(t, "factory/merge-conflict");
  await writeFile(join(worktreeDir, "README.md"), "# Demo\nfrom worktree\n", "utf8");
  await runGit(worktreeDir, ["add", "README.md"]);
  await runGit(worktreeDir, ["commit", "-m", "feat: edit readme in worktree"]);

  await writeFile(join(mainDir, "README.md"), "# Demo\nfrom main\n", "utf8");
  await runGit(mainDir, ["add", "README.md"]);
  await runGit(mainDir, ["commit", "-m", "feat: conflicting edit on main"]);
  const mainBefore = await runGit(mainDir, ["rev-parse", "HEAD"]);

  await assert.rejects(
    () =>
      deliverRun({
        run: makeDeliverableRun(worktreeDir, branch, baseSha),
        mode: "merge-local",
        projectCwd: mainDir,
        now: () => NOW,
      }),
    /冲突/,
  );

  assert.equal(await runGit(mainDir, ["rev-parse", "HEAD"]), mainBefore);
  assert.equal(await runGit(mainDir, ["status", "--porcelain"]), "", "conflict merge must be cleanly aborted");
  assert.equal(await pathExists(join(mainDir, ".git", "MERGE_HEAD")), false);

  await writeFile(join(mainDir, "dirty-main.txt"), "must not be auto-committed\n", "utf8");
  await assert.rejects(
    () =>
      deliverRun({
        run: makeDeliverableRun(mainDir, "main", baseSha),
        mode: "merge-local",
        projectCwd: mainDir,
        now: () => NOW,
      }),
    /目标主仓库/,
  );
  assert.equal(
    await runGit(mainDir, ["rev-parse", "HEAD"]),
    mainBefore,
    "refused merge-local on main repo must NEVER auto-commit user's dirty files",
  );
  assert.match(await runGit(mainDir, ["status", "--porcelain"]), /dirty-main\.txt/);
});

test("discardDelivery removes isolated worktree safely and refuses to delete main repo or symlinks to it", async (t) => {
  const { rootDir, mainDir, worktreeDir, branch } = await createRepoWithWorktree(t, "factory/discard-1");
  assert.equal(await resolveProjectRepoRoot(worktreeDir), mainDir);

  await assert.rejects(
    () =>
      discardDelivery({
        workspaceId: "ws-main",
        cwd: mainDir,
        projectCwd: mainDir,
        branch: "main",
      }),
    (error: unknown) => error instanceof WorkspacePrepError && error.code === "CLEANUP_REFUSED",
  );
  assert.equal(await pathExists(mainDir), true, "main repo must survive explicit discard attempt");

  await assert.rejects(
    () =>
      discardDelivery({
        workspaceId: "ws-main-inferred",
        cwd: mainDir,
      }),
    (error: unknown) => error instanceof WorkspacePrepError && error.code === "CLEANUP_REFUSED",
  );

  const mainSymlink = join(rootDir, "symlink-to-main");
  await symlink(mainDir, mainSymlink);
  await assert.rejects(
    () =>
      discardDelivery({
        workspaceId: "ws-symlink",
        cwd: mainSymlink,
        projectCwd: mainDir,
      }),
    (error: unknown) => error instanceof WorkspacePrepError && error.code === "CLEANUP_REFUSED",
  );
  assert.equal(await pathExists(mainDir), true);

  const subDir = join(mainDir, "nested");
  await mkdir(subDir, { recursive: true });
  await assert.rejects(
    () =>
      discardDelivery({
        workspaceId: "ws-subdir",
        cwd: subDir,
        projectCwd: mainDir,
      }),
    (error: unknown) => error instanceof WorkspacePrepError,
  );
  assert.equal(await pathExists(subDir), true);

  const removed = await discardDelivery({
    workspaceId: "ws-wt-1",
    cwd: worktreeDir,
    projectCwd: mainDir,
    branch,
  });
  assert.equal(removed.cleaned, true);
  assert.equal(await pathExists(worktreeDir), false, "isolated worktree must be removed");
  assert.equal(await pathExists(mainDir), true, "main repo must remain intact");
});

test("discardDelivery delegates to cleanupPreparedWorktree with ownership verification when paseo is provided", async (t) => {
  const { mainDir, worktreeDir, branch } = await createRepoWithWorktree(t, "factory/discard-paseo");
  const archived: string[] = [];
  const token = "owner-token-123";

  const fakePaseo = {
    projects: { list: async () => [] },
    workspaces: {
      create: async () => {
        throw new Error("not used");
      },
      ref: (id: string) => ({
        id,
        refresh: async () => ({
          id,
          workspaceDirectory: worktreeDir,
          projectRootPath: mainDir,
          workspaceKind: "worktree",
          metadata: { [FACTORY_WORKSPACE_OWNER_KEY]: token },
        }),
      }),
      archive: async (id: string) => {
        archived.push(id);
        return { archived: true };
      },
    },
  } as unknown as WorkspacePrepPaseoApi;

  const result = await discardDelivery({
    workspaceId: "ws-owned",
    cwd: worktreeDir,
    projectCwd: mainDir,
    branch,
    ownershipToken: token,
    paseo: fakePaseo,
  });
  assert.equal(result.cleaned, true);
  assert.deepEqual(archived, ["ws-owned"]);
});

test("push-pr invokes push and gh/gt CLI only when explicitly requested and rejects missing origin", async (t) => {
  const { mainDir, worktreeDir, baseSha, branch } = await createRepoWithWorktree(t, "factory/pr-1");
  await writeFile(join(worktreeDir, "pr.txt"), "pr change\n", "utf8");

  await assert.rejects(
    () =>
      deliverRun({
        run: makeDeliverableRun(worktreeDir, branch, baseSha),
        mode: "push-pr",
        projectCwd: mainDir,
        now: () => NOW,
      }),
    /origin/,
  );

  const calls: Array<{ command: string; args: readonly string[] }> = [];
  const makeMockExec = (remoteUrl: string, prOutput: string): DeliveryCommandRunner => {
    return async (command, args) => {
      calls.push({ command, args });
      if (command === "git" && args.includes("status")) return { stdout: "", stderr: "" };
      if (command === "git" && args.includes("symbolic-ref")) return { stdout: `${branch}\n`, stderr: "" };
      if (command === "git" && args.includes("rev-parse")) return { stdout: `${"c".repeat(40)}\n`, stderr: "" };
      if (command === "git" && args.includes("get-url")) return { stdout: `${remoteUrl}\n`, stderr: "" };
      if (command === "git" && args.includes("push")) return { stdout: "pushed\n", stderr: "" };
      if (command === "gh" || command === "gt") return { stdout: `${prOutput}\n`, stderr: "" };
      throw new Error(`Unexpected command: ${command} ${args.join(" ")}`);
    };
  };

  const ghDelivery = await deliverRun({
    run: makeDeliverableRun(worktreeDir, branch, baseSha),
    mode: "push-pr",
    projectCwd: mainDir,
    targetBranch: "main",
    prTitle: "feat: add flag",
    cleanupWorktree: false,
    exec: makeMockExec("git@github.com:org/demo.git", "https://github.com/org/demo/pull/42"),
    now: () => NOW,
  });
  assert.equal(ghDelivery.mode, "push-pr");
  assert.equal(ghDelivery.prUrl, "https://github.com/org/demo/pull/42");
  assert.equal(calls.some((c) => c.command === "gh" && c.args[0] === "pr" && c.args[1] === "create"), true);

  calls.length = 0;
  const gtDelivery = await deliverRun({
    run: makeDeliverableRun(worktreeDir, branch, baseSha),
    mode: "push-pr",
    projectCwd: mainDir,
    cleanupWorktree: false,
    exec: makeMockExec("https://git.example.com/team/demo.git", "Created PR https://git.example.com/team/demo/pulls/7"),
    now: () => NOW,
  });
  assert.equal(gtDelivery.prUrl, "https://git.example.com/team/demo/pulls/7");
  assert.equal(calls.some((c) => c.command === "gt" && c.args[0] === "pr" && c.args[1] === "create"), true);
});

test("ensureWorktreeCommitted excludes warmup node_modules symlink and merge-local handles detached HEAD cleanly", async (t) => {
  const { mainDir, worktreeDir, baseSha, branch } = await createRepoWithWorktree(t, "factory/symlink-and-detached");
  const fakeNodeModules = join(mainDir, "node_modules");
  await mkdir(fakeNodeModules, { recursive: true });
  await writeFile(join(fakeNodeModules, "pkg.txt"), "dep\n", "utf8");
  await symlink(fakeNodeModules, join(worktreeDir, "node_modules"));
  await writeFile(join(worktreeDir, "src-change.ts"), "export const v = 1;\n", "utf8");

  const kept = await deliverRun({
    run: makeDeliverableRun(worktreeDir, branch, baseSha),
    mode: "keep-branch",
    projectCwd: mainDir,
    cleanupWorktree: false,
    now: () => NOW,
  });
  const committedFiles = (await runGit(worktreeDir, ["show", "--name-only", "--format=", kept.commitSha!]))
    .split("\n")
    .filter(Boolean);
  assert.deepEqual(committedFiles, ["src-change.ts"], "symlinked node_modules must never be committed");

  await rm(fakeNodeModules, { recursive: true, force: true });
  await runGit(mainDir, ["checkout", "--detach", "HEAD"]);

  await assert.rejects(
    () =>
      deliverRun({
        run: makeDeliverableRun(worktreeDir, branch, baseSha),
        mode: "merge-local",
        projectCwd: mainDir,
        now: () => NOW,
      }),
    /detached HEAD/,
  );

  const mergedWithExplicitTarget = await deliverRun({
    run: makeDeliverableRun(worktreeDir, branch, baseSha),
    mode: "merge-local",
    projectCwd: mainDir,
    targetBranch: "main",
    cleanupWorktree: false,
    now: () => NOW,
  });
  assert.equal(mergedWithExplicitTarget.targetBranch, "main");
  assert.equal(await readFile(join(mainDir, "src-change.ts"), "utf8"), "export const v = 1;\n");
});

test("complete-report delivers ops-local runs without Git commands or deleting local directory, and ops-local rejects Git modes", async (t) => {
  const plainDir = await mkdtemp(join(tmpdir(), "factory-ops-local-"));
  t.after(async () => {
    await rm(plainDir, { recursive: true, force: true });
  });
  await writeFile(join(plainDir, "report.md"), "# Ops audit\n", "utf8");

  let execCalled = false;
  const failIfGitCalled: DeliveryCommandRunner = async (command, args) => {
    execCalled = true;
    throw new Error(`Should not execute ${command} ${args.join(" ")}`);
  };

  const opsRun: DeliverRunInput["run"] = {
    id: "run-ops-1",
    title: "Inspect staging cluster",
    workspaceId: "ws-ops-1",
    cwd: plainDir,
    branch: null,
    baseSha: null,
    executionKind: "ops-local",
    worktreeIsolated: false,
    build: {
      summary: "Collected cluster metrics",
      changedFiles: [],
      commitSha: null,
      at: NOW,
    },
    review: {
      verdict: "approved",
      summary: "Findings verified",
      blockers: [],
      advisories: [],
      unverified: [],
      commitSha: null,
      at: NOW,
    },
    checkRuns: [
      {
        id: "chk-ops-1",
        command: "node --version",
        kind: "check",
        exitCode: 0,
        durationMs: 12,
        summary: "ok",
        logUrl: null,
        at: NOW,
        source: "local-host",
      },
    ],
  };

  const reportDelivery = await deliverRun({
    run: opsRun,
    mode: "complete-report",
    cleanupWorktree: true,
    note: "Archived for team",
    exec: failIfGitCalled,
    now: () => NOW,
  });

  assert.equal(execCalled, false, "complete-report must not execute git commands");
  assert.equal(reportDelivery.mode, "complete-report");
  assert.equal(reportDelivery.targetBranch, null);
  assert.equal(reportDelivery.prUrl, null);
  assert.equal(reportDelivery.commitSha, null);
  assert.equal(reportDelivery.worktreeCleaned, false);
  assert.match(reportDelivery.summary, /Collected cluster metrics/);
  assert.match(reportDelivery.summary, /自动验证 1\/1 通过/);
  assert.match(reportDelivery.summary, /Archived for team/);
  assert.equal(await pathExists(join(plainDir, "report.md")), true, "local project directory must stay untouched");

  for (const gitMode of ["keep-branch", "merge-local", "push-pr"] as const) {
    await assert.rejects(
      () =>
        deliverRun({
          run: opsRun,
          mode: gitMode,
          exec: failIfGitCalled,
          now: () => NOW,
        }),
      /运维\/调研任务不支持 Git 交付方式/,
    );
  }
});

test("openOrUpdatePr creates or reuses PRs across GitHub (gh) and Gitea (gt) and extracts PR number", async (t) => {
  const { worktreeDir, baseSha, branch } = await createRepoWithWorktree(t, "factory/autopilot-pr");
  const calls: Array<{ command: string; args: readonly string[] }> = [];

  const ghReuseExec: DeliveryCommandRunner = async (command, args) => {
    calls.push({ command, args });
    if (command === "git" && args.includes("get-url")) return { stdout: "git@github.com:org/app.git\n", stderr: "" };
    if (command === "git" && args.includes("status")) return { stdout: "", stderr: "" };
    if (command === "git" && args.includes("symbolic-ref")) return { stdout: `${branch}\n`, stderr: "" };
    if (command === "git" && args.includes("rev-parse")) return { stdout: `${"a".repeat(40)}\n`, stderr: "" };
    if (command === "git" && args.includes("push")) return { stdout: "", stderr: "" };
    if (command === "gh" && args[0] === "pr" && args[1] === "view") {
      return {
        stdout: JSON.stringify({ number: 52, url: "https://github.com/org/app/pull/52", state: "OPEN" }),
        stderr: "",
      };
    }
    throw new Error(`Unexpected command: ${command} ${args.join(" ")}`);
  };

  const reused = await openOrUpdatePr({
    run: makeDeliverableRun(worktreeDir, branch, baseSha),
    exec: ghReuseExec,
  });
  assert.equal(reused.platform, "github");
  assert.equal(reused.prNumber, 52);
  assert.equal(reused.prUrl, "https://github.com/org/app/pull/52");
  assert.equal(calls.some((c) => c.command === "gh" && c.args[1] === "create"), false);

  calls.length = 0;
  const gtCreateExec: DeliveryCommandRunner = async (command, args) => {
    calls.push({ command, args });
    if (command === "git" && args.includes("get-url")) return { stdout: "https://git.internal.example/team/app.git\n", stderr: "" };
    if (command === "git" && args.includes("status")) return { stdout: "", stderr: "" };
    if (command === "git" && args.includes("symbolic-ref")) return { stdout: `${branch}\n`, stderr: "" };
    if (command === "git" && args.includes("rev-parse")) return { stdout: `${"b".repeat(40)}\n`, stderr: "" };
    if (command === "git" && args.includes("push")) return { stdout: "", stderr: "" };
    if (command === "gt" && args[0] === "pr" && args[1] === "create") {
      return { stdout: "Created pull request https://git.internal.example/team/app/pulls/19\n", stderr: "" };
    }
    throw new Error(`Unexpected command: ${command} ${args.join(" ")}`);
  };

  const createdGitea = await openOrUpdatePr({
    run: {
      ...makeDeliverableRun(worktreeDir, branch, baseSha),
      preview: { status: "ready", source: "remote-docker", url: "https://preview.example.com", note: "ok", updatedAt: NOW },
    },
    targetBranch: "main",
    exec: gtCreateExec,
  });
  assert.equal(createdGitea.platform, "gitea");
  assert.equal(createdGitea.prNumber, 19);
  assert.equal(createdGitea.prUrl, "https://git.internal.example/team/app/pulls/19");
  const createCall = calls.find((c) => c.command === "gt" && c.args[1] === "create");
  assert.ok(createCall);
  assert.ok(createCall.args.some((arg) => arg.includes("https://preview.example.com")));
});

test("checkPrCiStatus parses passed, pending, and failed CI checks for both GitHub and Gitea", async () => {
  const ghPassed = await checkPrCiStatus({
    platform: "github",
    cwd: "/tmp",
    prNumber: 12,
    branch: "factory/ci",
    exec: async () => ({
      stdout: JSON.stringify({
        statusCheckRollup: [
          { name: "typecheck", status: "COMPLETED", conclusion: "SUCCESS" },
          { name: "unit-tests", status: "COMPLETED", conclusion: "SUCCESS" },
        ],
      }),
      stderr: "",
    }),
  });
  assert.equal(ghPassed.state, "passed");
  assert.equal(ghPassed.passedCount, 2);

  const ghPending = await checkPrCiStatus({
    platform: "github",
    cwd: "/tmp",
    prNumber: 12,
    branch: "factory/ci",
    exec: async () => ({
      stdout: JSON.stringify({
        statusCheckRollup: [
          { name: "typecheck", status: "COMPLETED", conclusion: "SUCCESS" },
          { name: "e2e", status: "IN_PROGRESS", conclusion: null },
        ],
      }),
      stderr: "",
    }),
  });
  assert.equal(ghPending.state, "pending");
  assert.deepEqual(ghPending.pendingChecks, ["e2e"]);

  const ghFailed = await checkPrCiStatus({
    platform: "github",
    cwd: "/tmp",
    prNumber: 12,
    branch: "factory/ci",
    exec: async () => ({
      stdout: JSON.stringify({
        statusCheckRollup: [{ name: "lint", status: "COMPLETED", conclusion: "FAILURE" }],
      }),
      stderr: "",
    }),
  });
  assert.equal(ghFailed.state, "failed");
  assert.deepEqual(ghFailed.failedChecks, ["lint"]);

  const gtFailed = await checkPrCiStatus({
    platform: "gitea",
    cwd: "/tmp",
    prNumber: 7,
    branch: "factory/ci",
    exec: async () => ({
      stdout: "build   pass\nlint    fail\n",
      stderr: "",
    }),
  });
  assert.equal(gtFailed.state, "failed");
  assert.equal(gtFailed.passedCount, 1);
  assert.equal(gtFailed.failedChecks.length, 1);

  const gtPassed = await checkPrCiStatus({
    platform: "gitea",
    cwd: "/tmp",
    prNumber: 7,
    branch: "factory/ci",
    exec: async () => ({
      stdout: "build   success\ntest    pass\n",
      stderr: "",
    }),
  });
  assert.equal(gtPassed.state, "passed");
  assert.equal(gtPassed.passedCount, 2);
});

test("mergePrAndCleanup merges worktree-safely on GitHub and Gitea and performs full 4-way cleanup", async (t) => {
  const { mainDir, worktreeDir, baseSha, branch } = await createRepoWithWorktree(t, "factory/auto-merge-clean");
  const calls: Array<{ command: string; args: readonly string[] }> = [];
  const archived: string[] = [];
  let previewReleasedCalls = 0;
  const token = "own-merge-token";

  const fakePaseo = {
    projects: { list: async () => [] },
    workspaces: {
      create: async () => {
        throw new Error("not used");
      },
      ref: (id: string) => ({
        id,
        refresh: async () => ({
          id,
          workspaceDirectory: worktreeDir,
          projectRootPath: mainDir,
          workspaceKind: "worktree",
          metadata: { [FACTORY_WORKSPACE_OWNER_KEY]: token },
        }),
      }),
      archive: async (id: string) => {
        archived.push(id);
        return { archived: true };
      },
    },
  } as unknown as WorkspacePrepPaseoApi;

  const mockExec: DeliveryCommandRunner = async (command, args, cwd) => {
    calls.push({ command, args });
    if (command === "gh") {
      assert.equal(args.includes("--delete-branch"), false, "gh pr merge must omit --delete-branch to avoid linked-worktree checkout failure");
      assert.deepEqual(args, ["pr", "merge", "88", "--squash"]);
      return { stdout: "Merged\n", stderr: "" };
    }
    if (command === "git" && args.includes("push") && args.includes("--delete")) {
      return { stdout: "deleted\n", stderr: "" };
    }
    return {
      stdout: `${await runGit(cwd, args)}\n`,
      stderr: "",
    };
  };

  const delivery = await mergePrAndCleanup({
    run: {
      ...makeDeliverableRun(worktreeDir, branch, baseSha),
      worktreeIsolated: true,
    },
    platform: "github",
    prUrl: "https://github.com/org/repo/pull/88",
    prNumber: 88,
    targetBranch: "main",
    mergeMethod: "squash",
    deleteRemoteBranch: true,
    cleanupWorktree: true,
    releasePreview: true,
    projectCwd: mainDir,
    ownershipToken: token,
    paseo: fakePaseo,
    onReleasePreview: async () => {
      previewReleasedCalls += 1;
    },
    exec: mockExec,
    now: () => NOW,
  });

  assert.equal(delivery.merged, true);
  assert.equal(delivery.prPlatform, "github");
  assert.equal(delivery.prNumber, 88);
  assert.equal(delivery.remoteBranchDeleted, true);
  assert.equal(delivery.worktreeCleaned, true);
  assert.equal(delivery.workspaceArchived, true);
  assert.equal(delivery.previewReleased, true);
  assert.equal(previewReleasedCalls, 1);
  assert.deepEqual(archived, ["ws-wt-1"]);
  assert.equal(calls.some((c) => c.command === "git" && c.args.join(" ").includes(`push origin --delete ${branch}`)), true);
  assert.equal(calls.some((c) => c.command === "git" && c.args.join(" ").includes(`branch -D ${branch}`)), true);
  assert.match(delivery.summary, /已自动合并 PR #88/);
});
