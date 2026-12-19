import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { access, mkdir, mkdtemp, readFile, readlink, realpath, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { registerLocalTs } from "../../test-support/local-ts.mjs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { promisify } from "node:util";
import type { DeliveryCommandRunner, DeliverRunInput } from "./delivery";
import type { WorkspacePrepPaseoApi } from "./workspace-prep";

const loader = registerLocalTs();

const {
  checkMergedLocalBranch,
  checkPrCiStatus,
  deliverRun,
  discardDelivery,
  inspectRemotePr,
  inspectRemotePrStatus,
  isCommitAncestor,
  mergePrAndCleanup,
  openOrUpdatePr,
  preflightPrMerge,
  reconcileInterruptedGitRun,
  reconcileRemoteDelivery,
  RemoteDeliveryDriftError,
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
  assert.equal(second.worktreeCleaned, false);
  assert.equal(second.cleanup?.status, "skipped");
  assert.equal(await pathExists(worktreeDir), true);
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
  assert.equal(delivery.worktreeCleaned, false);
  assert.match(delivery.summary, /合并到本地 main/);

  const mainHead = await runGit(mainDir, ["rev-parse", "HEAD"]);
  assert.equal(mainHead, delivery.commitSha);
  assert.notEqual(mainHead, baseSha);
  assert.equal(await readFile(join(mainDir, "added.ts"), "utf8"), "export const answer = 42;\n");
  assert.equal(await pathExists(worktreeDir), true);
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

test("discardDelivery requires host ownership and preserves main and isolated directories without it", async (t) => {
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

  await assert.rejects(discardDelivery({
    workspaceId: "ws-wt-1", cwd: worktreeDir, projectCwd: mainDir, branch,
  }), /无法核实 Paseo/);
  assert.equal(await pathExists(worktreeDir), true);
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
    workspaceId: "ws-owned", cwd: worktreeDir, projectCwd: mainDir, branch,
    ownershipToken: token, paseo: fakePaseo,
    cleanup: async (target) => {
      assert.equal(target.ownershipToken, token);
      assert.equal(target.expectedHeadSha, await runGit(worktreeDir, ["rev-parse", "HEAD"]));
      await fakePaseo.workspaces.archive(target.workspaceId);
      return { workspaceId: target.workspaceId, status: "pending", reason: "归档结果待核实" };
    },
  });
  assert.equal(result.cleaned, false);
  assert.equal(result.receipt?.status, "pending");
  assert.deepEqual(archived, ["ws-owned"]);
});

test("push-pr invokes push and gh/gt CLI only when explicitly requested and rejects missing origin", async (t) => {
  const { rootDir, mainDir, worktreeDir, baseSha, branch } = await createRepoWithWorktree(t, "factory/pr-1");
  const deps = join(rootDir, "dependencies");
  await mkdir(deps);
  await symlink(deps, join(worktreeDir, "node_modules"));
  await writeFile(join(worktreeDir, ".gitignore"), "/node_modules\n");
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
  assert.equal(await runGit(worktreeDir, ["rev-parse", "HEAD"]), baseSha);

  const calls: Array<{ command: string; args: readonly string[] }> = [];
  const makeMockExec = (remoteUrl: string, prOutput: string): DeliveryCommandRunner => {
    let pushedSha = "";
    const github = remoteUrl.includes("github.com");
    const host = github ? "github.com" : "git.example.com";
    const slug = github ? "org/demo" : "team/demo";
    return async (command, args, cwd) => {
      calls.push({ command, args });
      if (command === "git" && args.includes("ls-remote")) {
        const ref = args.at(-1);
        const stdout = ref === "HEAD" ? "ref: refs/heads/main\tHEAD"
          : ref === "refs/heads/main" ? `${baseSha}\t${ref}`
          : pushedSha ? `${pushedSha}\t${ref}` : "";
        return { stdout, stderr: "" };
      }
      if (args[0] === "api") {
        const number = github ? 42 : 7;
        const repo = { full_name: slug };
        return { stdout: JSON.stringify(args.at(-1)?.includes("?") ? [] : {
          html_url: `https://${host}/${slug}/${github ? "pull" : "pulls"}/${number}`,
          number, state: "open", head: { ref: branch, sha: pushedSha, repo }, base: { ref: "main", repo },
        }), stderr: "" };
      }
      if (command === "git" && args.includes("get-url")) return { stdout: `${remoteUrl}\n`, stderr: "" };
      if (command === "git" && args.includes("push")) {
        pushedSha = await runGit(cwd, ["rev-parse", "HEAD"]);
        assert.ok(args.includes(`--force-with-lease=refs/heads/${branch}:`));
        assert.equal(args.at(-1), `${pushedSha}:refs/heads/${branch}`);
        assert.equal(await runGit(cwd, ["diff", "--name-only", baseSha, "HEAD"]), ".gitignore\npr.txt");
        return { stdout: "pushed\n", stderr: "" };
      }
      if (command === "gh" || command === "gt") return { stdout: `${prOutput}\n`, stderr: "" };
      if (command === "git") return { stdout: await runGit(cwd, args), stderr: "" };
      throw new Error(`Unexpected command: ${command} ${args.join(" ")}`);
    };
  };

  const ghDelivery = await deliverRun({
    run: { ...makeDeliverableRun(worktreeDir, branch, baseSha), prTitle: "fix: stored title" },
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
  assert.equal(await runGit(worktreeDir, ["log", "-1", "--format=%s"]), "feat: add flag");
  assert.equal(calls.find((call) => call.command === "gh" && call.args[1] === "create")?.args[3], "feat: add flag");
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
  assert.equal(gtDelivery.commitSha, ghDelivery.commitSha);
  assert.equal(await readlink(join(worktreeDir, "node_modules")), deps);
});

for (const platform of ["github", "gitea"] as const) {
  test(`manual PR retry checks ${platform} identity and commit before reuse`, async (t) => {
    const { mainDir, worktreeDir, baseSha, branch } = await createRepoWithWorktree(t);
    const host = platform === "github" ? "github.com" : "git.example.invalid";
    const segment = platform === "github" ? "pull" : "pulls";
    const prUrl = `https://${host}/team/demo/${segment}/42`;
    const run = {
      ...makeDeliverableRun(worktreeDir, branch, baseSha),
      projectId: "demo", worktreeIsolated: true, prUrl, prNumber: 42, prPlatform: platform,
    };
    const repo = { full_name: "team/demo", default_branch: "main" };
    const pr = {
      html_url: prUrl, number: 42, state: "open", merged: false,
      head: { ref: branch, sha: baseSha, repo },
      base: { ref: "main", repo },
    };
    let evidence: unknown = pr;
    let reads = 0;
    const exec: DeliveryCommandRunner = async (command, args, cwd) => {
      if (command === "git" && args.includes("get-url")) {
        return { stdout: `https://${host}/team/demo.git`, stderr: "" };
      }
      assert.equal(args.some((arg) => ["push", "create", "add", "commit"].includes(arg)), false);
      if (command === "git") return { stdout: await runGit(cwd, args), stderr: "" };
      assert.equal(command, platform === "github" ? "gh" : "gt");
      assert.ok(args.includes(host));
      assert.equal(args.at(-1), "repos/team/demo/pulls/42");
      reads++;
      return { stdout: JSON.stringify(evidence), stderr: "" };
    };
    const retry = { mode: "push-pr" as const, run, projectCwd: mainDir, exec };
    const active = await deliverRun(retry);
    assert.equal(active.prUrl, prUrl);
    assert.equal(active.commitSha, baseSha);
    assert.equal(reads, 1);
    for (const patch of [
      { state: "closed" }, { state: "merged" }, { merged: true }, { number: 43 },
      { html_url: prUrl.replace(host, "other.invalid") },
      { head: { ...pr.head, ref: "other-branch" } },
      { head: { ...pr.head, repo: { full_name: "fork/demo" } } },
      { head: { ...pr.head, sha: "b".repeat(40) } },
      { base: { ...pr.base, ref: "other-target" } },
      { base: { ...pr.base, repo: { ...repo, full_name: "elsewhere/demo" } } },
      { head: null },
    ]) {
      evidence = { ...pr, ...patch };
      await assert.rejects(deliverRun(retry), /已有 PR/);
    }
    evidence = pr;
    const readsBeforeInvalidUrl = reads;
    await assert.rejects(deliverRun({ ...retry, run: { ...run, prUrl: prUrl.replace("/team/", "/other/") } }), /已有 PR/);
    await assert.rejects(deliverRun({ ...retry, run: { ...run, prUrl: prUrl.replace(host, "other.invalid") } }), /已有 PR/);
    await assert.rejects(deliverRun({ ...retry, run: { ...run, prPlatform: platform === "github" ? "gitea" : "github" } }), /已有 PR/);
    assert.equal(reads, readsBeforeInvalidUrl);
    await assert.rejects(deliverRun({ ...retry, targetBranch: "release" }), /已有 PR/);
    await writeFile(join(worktreeDir, "uncommitted.txt"), "changed");
    await assert.rejects(deliverRun(retry), /未提交变更/);
    await unlink(join(worktreeDir, "uncommitted.txt"));

    await runGit(mainDir, ["worktree", "remove", worktreeDir]);
    await assert.rejects(deliverRun(retry), /原始仓库和提交/);
    const priorPrDelivery = { ...active, worktreeCleaned: true, workspaceArchived: true };
    const paseo = {
      projects: { list: async () => ({ projects: [{ projectId: "demo", projectKind: "git", projectRootPath: mainDir }] }) },
    } as WorkspacePrepPaseoApi;
    const cleaned = await deliverRun({ ...retry, projectCwd: undefined, paseo, priorPrDelivery });
    assert.equal(cleaned.prUrl, prUrl);
    assert.equal(cleaned.commitSha, baseSha);
    assert.equal(cleaned.worktreeCleaned, true);
    assert.equal(cleaned.workspaceArchived, true);
    evidence = { ...pr, head: { ...pr.head, sha: "b".repeat(40) } };
    await assert.rejects(deliverRun({ ...retry, priorPrDelivery }), /已有 PR/);
  });
}

test("keep-branch commits exactly the expected changes alongside an ignored dependency symlink", async (t) => {
  const { rootDir, mainDir, worktreeDir, baseSha, branch } = await createRepoWithWorktree(t);
  const deps = join(rootDir, "dependencies");
  const link = join(worktreeDir, "node_modules");
  await mkdir(deps);
  await symlink(deps, link);
  await writeFile(join(worktreeDir, ".gitignore"), "/node_modules\n");
  await runGit(worktreeDir, ["add", ".gitignore"]);
  await runGit(worktreeDir, ["commit", "-m", "chore: ignore dependencies"]);
  assert.equal(await runGit(worktreeDir, ["check-ignore", "node_modules"]), "node_modules");
  const keepBranch = () => deliverRun({
    run: makeDeliverableRun(worktreeDir, branch, baseSha),
    mode: "keep-branch",
    projectCwd: mainDir,
    cleanupWorktree: false,
  });

  const ignoredHead = await runGit(worktreeDir, ["rev-parse", "HEAD"]);
  assert.equal((await keepBranch()).commitSha, ignoredHead, "dependency-only worktree keeps its HEAD");

  const cases = [
    { names: ["new file.txt", "edit file.txt", "old file.txt"], staged: [] },
    { names: ["新增.txt", "修改.txt", "删除.txt"], staged: [0, 2] },
    { names: ["node_modules.test", "node_modules 修改.txt", "node_modules-old.txt"], staged: [1] },
    { names: ["staged new.txt", "staged 编辑.txt", "node_modules-gone.txt"], staged: [0, 1, 2] },
  ];
  for (const { names, staged } of cases) {
    await t.test(names[0], async () => {
      const [added, modified, deleted] = names;
      await writeFile(join(worktreeDir, modified), "original\n");
      await writeFile(join(worktreeDir, deleted), "original\n");
      await runGit(worktreeDir, ["add", "--", modified, deleted]);
      await runGit(worktreeDir, ["commit", "-m", "test: seed tracked files"]);
      const before = await runGit(worktreeDir, ["rev-parse", "HEAD"]);

      await writeFile(join(worktreeDir, added), "new\n");
      await writeFile(join(worktreeDir, modified), "updated\n");
      await unlink(join(worktreeDir, deleted));
      if (staged.length > 0) {
        await runGit(worktreeDir, ["add", "-A", "--", ...staged.map((index) => names[index])]);
      }

      const { commitSha } = await keepBranch();
      assert.ok(commitSha);
      const changes = await runGit(worktreeDir, ["diff", "--name-status", "--no-renames", "-z", before, commitSha]);
      const entries = changes.split("\0");
      assert.equal(entries.pop(), "");
      const actual = new Map<string, string>();
      for (let index = 0; index < entries.length; index += 2) {
        actual.set(entries[index + 1], entries[index]);
      }
      assert.deepEqual(actual, new Map([[added, "A"], [modified, "M"], [deleted, "D"]]));
      assert.equal(await runGit(worktreeDir, ["show", `HEAD:${added}`]), "new");
      assert.equal(await runGit(worktreeDir, ["show", `HEAD:${modified}`]), "updated");
      assert.equal(await runGit(worktreeDir, ["ls-files", "--", "node_modules"]), "");
      assert.equal(await readlink(link), deps);
      assert.equal(await runGit(mainDir, ["rev-parse", "HEAD"]), baseSha);
      assert.equal((await keepBranch()).commitSha, commitSha, "repeat delivery keeps its HEAD");
    });
  }

  const before = await runGit(worktreeDir, ["rev-parse", "HEAD"]);
  await runGit(worktreeDir, ["add", "-f", "node_modules"]);
  await writeFile(join(worktreeDir, "later.txt"), "another change\n");
  await assert.rejects(keepBranch, /node_modules/);
  assert.equal(await runGit(worktreeDir, ["rev-parse", "HEAD"]), before);
  assert.equal(await runGit(worktreeDir, ["diff", "--cached", "--name-only"]), "node_modules");
  assert.equal(await readlink(link), deps);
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

  const emptyReport = await deliverRun({
    run: {
      ...opsRun,
      checkRuns: [
        ...opsRun.checkRuns!,
        { ...opsRun.checkRuns![0]!, id: "latest", passed: 0, failed: 0, skipped: 1 },
      ],
    },
    mode: "complete-report",
    exec: failIfGitCalled,
    now: () => NOW,
  });
  assert.match(emptyReport.summary, /自动验证 0\/1 通过.*未执行有效测试/);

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
  const { mainDir, worktreeDir, baseSha, branch } = await createRepoWithWorktree(t, "factory/autopilot-pr");
  const calls: Array<{ command: string; args: readonly string[] }> = [];
  let created = false;

  const gtCreateExec: DeliveryCommandRunner = async (command, args) => {
    calls.push({ command, args });
    if (command === "git" && args.includes("get-url")) return { stdout: "https://git.internal.example/team/app.git\n", stderr: "" };
    if (command === "git" && args.includes("ls-remote")) {
      const ref = args.at(-1);
      return { stdout: ref === "refs/heads/main" || created ? `${"b".repeat(40)}\t${ref}` : "", stderr: "" };
    }
    if (command === "gt" && args[0] === "api") {
      const repo = { full_name: "team/app" };
      return { stdout: JSON.stringify(args.at(-1)?.includes("?") ? [] : {
        html_url: "https://git.internal.example/team/app/pulls/19", number: 19, state: "open",
        head: { ref: branch, sha: "b".repeat(40), repo }, base: { ref: "main", repo },
      }), stderr: "" };
    }
    if (command === "git" && args.includes("status")) return { stdout: " M app.ts", stderr: "" };
    if (command === "git" && args.includes("--cached")) return { stdout: "app.ts", stderr: "" };
    if (command === "git" && (args.includes("add") || args.includes("commit"))) return { stdout: "", stderr: "" };
    if (command === "git" && args.includes("symbolic-ref")) return { stdout: `${branch}\n`, stderr: "" };
    if (command === "git" && args.includes("rev-parse")) return { stdout: `${"b".repeat(40)}\n`, stderr: "" };
    if (command === "git" && args.includes("push")) return { stdout: "", stderr: "" };
    if (command === "gt" && args[0] === "pr" && args[1] === "create") {
      created = true;
      return { stdout: "Created pull request https://git.internal.example/team/app/pulls/19\n", stderr: "" };
    }
    throw new Error(`Unexpected command: ${command} ${args.join(" ")}`);
  };

  const longTitle = "feat(api)!: " + "a".repeat(188);
  for (const { title, prTitle, expectedPr, expectedCommit } of [
    { title: "添加接口", prTitle: longTitle, expectedPr: longTitle, expectedCommit: longTitle },
    { title: "fix(api)!: old title", expectedPr: "fix(api)!: old title", expectedCommit: "fix(api)!: old title" },
    { title: "添加接口", expectedPr: "添加接口", expectedCommit: "feat: 添加接口" },
    { title: " --body\n", expectedPr: "feat: --body", expectedCommit: "feat: --body" },
  ]) {
    calls.length = 0;
    created = false;
    const createdGitea = await openOrUpdatePr({
      run: {
        ...makeDeliverableRun(worktreeDir, branch, baseSha),
        title,
        prTitle,
        preview: { status: "ready", source: "remote-docker", url: "https://preview.example.com", note: "ok", updatedAt: NOW },
      },
      projectCwd: mainDir,
      targetBranch: "main",
      exec: gtCreateExec,
    });
    assert.equal(createdGitea.platform, "gitea");
    assert.equal(createdGitea.prNumber, 19);
    assert.equal(createdGitea.prUrl, "https://git.internal.example/team/app/pulls/19");
    const createCall = calls.find((c) => c.command === "gt" && c.args[1] === "create");
    assert.equal(createCall?.args[3], expectedPr);
    assert.ok(createCall?.args.some((arg) => arg.includes("https://preview.example.com")));
    assert.equal(calls.find((c) => c.command === "git" && c.args.includes("commit"))?.args.at(-1), expectedCommit);
  }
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

test("checkPrCiStatus fails closed for empty, unknown, malformed, and failed GitHub CI responses", async () => {
  const emptyRollup = await checkPrCiStatus({
    platform: "github",
    cwd: "/tmp",
    prNumber: 12,
    branch: "factory/ci-empty",
    exec: async () => ({
      stdout: JSON.stringify({ statusCheckRollup: [] }),
      stderr: "",
    }),
  });
  assert.equal(emptyRollup.state, "pending", "empty GitHub statusCheckRollup must never be treated as passed");
  assert.equal(emptyRollup.passedCount, 0);

  const unknownCheckStates = await checkPrCiStatus({
    platform: "github",
    cwd: "/tmp",
    prNumber: 12,
    branch: "factory/ci-unknown",
    exec: async () => ({
      stdout: JSON.stringify({
        statusCheckRollup: [
          { name: "unit-tests", status: "COMPLETED", conclusion: "SUCCESS" },
          { name: "stale-check", status: "COMPLETED", conclusion: "STALE" },
          { name: "null-conclusion", status: "COMPLETED", conclusion: null },
          { name: "requested-check", status: "REQUESTED", conclusion: null },
          {},
        ],
      }),
      stderr: "",
    }),
  });
  assert.equal(unknownCheckStates.state, "pending", "unknown or incomplete GitHub checks must never pass");
  assert.equal(unknownCheckStates.passedCount, 1);
  assert.deepEqual(unknownCheckStates.pendingChecks, [
    "requested-check",
    "stale-check",
    "null-conclusion",
    "check",
  ]);

  const legacyAndSkippedPassed = await checkPrCiStatus({
    platform: "github",
    cwd: "/tmp",
    prNumber: 12,
    branch: "factory/ci-valid",
    exec: async () => ({
      stdout: JSON.stringify({
        statusCheckRollup: [
          { name: "unit-tests", status: "COMPLETED", conclusion: "SUCCESS" },
          { name: "docs-only", status: "COMPLETED", conclusion: "SKIPPED" },
          { name: "advisory", status: "COMPLETED", conclusion: "NEUTRAL" },
          { context: "ci/external", state: "SUCCESS" },
        ],
      }),
      stderr: "",
    }),
  });
  assert.equal(legacyAndSkippedPassed.state, "passed");
  assert.equal(legacyAndSkippedPassed.passedCount, 2, "SKIPPED/NEUTRAL must not increment passedCount");

  for (const nonPassingRollup of [
    [{ name: "docs-only", status: "COMPLETED", conclusion: "SKIPPED" }],
    [{ name: "advisory", status: "COMPLETED", conclusion: "NEUTRAL" }],
    [
      { name: "docs-only", status: "COMPLETED", conclusion: "SKIPPED" },
      { name: "advisory", status: "COMPLETED", conclusion: "NEUTRAL" },
    ],
  ]) {
    const res = await checkPrCiStatus({
      platform: "github",
      cwd: "/tmp",
      prNumber: 12,
      branch: "factory/ci-skipped-only",
      exec: async () => ({
        stdout: JSON.stringify({ statusCheckRollup: nonPassingRollup }),
        stderr: "",
      }),
    });
    assert.equal(res.state, "pending", "SKIPPED/NEUTRAL without any SUCCESS check must remain pending");
    assert.equal(res.passedCount, 0);
  }

  const malformedOutputs = [
    "",
    "   \n",
    "not-json",
    "null",
    "[]",
    JSON.stringify({}),
    JSON.stringify({ statusCheckRollup: null }),
    JSON.stringify({ statusCheckRollup: [null] }),
  ];
  for (const stdout of malformedOutputs) {
    await assert.rejects(
      () =>
        checkPrCiStatus({
          platform: "github",
          cwd: "/tmp",
          prNumber: 12,
          branch: "factory/ci-malformed",
          exec: async () => ({ stdout, stderr: "" }),
        }),
      /GitHub PR CI/,
    );
  }

  await assert.rejects(
    () =>
      checkPrCiStatus({
        platform: "github",
        cwd: "/tmp",
        prNumber: 12,
        branch: "factory/ci-err",
        exec: async () => {
          throw Object.assign(new Error("gh failed"), { stderr: "HTTP 401: Bad credentials" });
        },
      }),
    /查询 GitHub PR CI 状态失败.*Bad credentials/,
  );

  await assert.rejects(
    () =>
      checkPrCiStatus({
        platform: "github",
        cwd: "/tmp",
        prNumber: null,
        branch: "   ",
        exec: async () => {
          throw new Error("should not invoke exec");
        },
      }),
    /缺少有效的 PR 编号或分支名/,
  );
});

test("checkPrCiStatus fails closed for empty, unknown, and failed Gitea CI responses and respects gt exit codes", async () => {
  await assert.rejects(
    () =>
      checkPrCiStatus({
        platform: "gitea",
        cwd: "/tmp",
        prNumber: 7,
        branch: "factory/gt-err",
        exec: async () => {
          throw Object.assign(new Error("spawn gt ENOENT"), { code: "ENOENT" });
        },
      }),
    /查询 Gitea PR CI 状态失败/,
  );

  await assert.rejects(
    () =>
      checkPrCiStatus({
        platform: "gitea",
        cwd: "/tmp",
        prNumber: 7,
        branch: "factory/gt-auth",
        exec: async () => {
          throw Object.assign(new Error("auth failed"), {
            code: 4,
            stdout: "build   pass\n",
            stderr: "authentication required",
          });
        },
      }),
    /查询 Gitea PR CI 状态失败.*authentication required/,
  );

  await assert.rejects(
    () =>
      checkPrCiStatus({
        platform: "gitea",
        cwd: "/tmp",
        prNumber: 7,
        branch: "factory/gt-exit1-no-fail",
        exec: async () => {
          throw Object.assign(new Error("http timeout"), {
            code: 1,
            stdout: "build   pass\n",
            stderr: "request timed out",
          });
        },
      }),
    /查询 Gitea PR CI 状态失败.*request timed out/,
  );

  const gtExit1Failed = await checkPrCiStatus({
    platform: "gitea",
    cwd: "/tmp",
    prNumber: 7,
    branch: "factory/gt-exit1-fail",
    exec: async () => {
      throw Object.assign(new Error("checks failed"), {
        code: 1,
        stdout: "build   pass\nlint    fail\n",
        stderr: "",
      });
    },
  });
  assert.equal(gtExit1Failed.state, "failed");
  assert.equal(gtExit1Failed.passedCount, 1);
  assert.equal(gtExit1Failed.failedChecks.length, 1);

  const gtExit8Pending = await checkPrCiStatus({
    platform: "gitea",
    cwd: "/tmp",
    prNumber: 7,
    branch: "factory/gt-exit8-pending",
    exec: async () => {
      throw Object.assign(new Error("checks pending"), {
        code: 8,
        stdout: "build   running\n",
        stderr: "",
      });
    },
  });
  assert.equal(gtExit8Pending.state, "pending");
  assert.equal(gtExit8Pending.pendingChecks.length, 1);

  const gtExit8Empty = await checkPrCiStatus({
    platform: "gitea",
    cwd: "/tmp",
    prNumber: 7,
    branch: "factory/gt-exit8-empty",
    exec: async () => {
      throw Object.assign(new Error("checks pending"), { code: 8, stdout: "", stderr: "" });
    },
  });
  assert.equal(gtExit8Empty.state, "pending");

  for (const emptyStdout of ["", "  \n\t\n", "NAME   STATUS   URL\n----   ------", "No checks reported"]) {
    const res = await checkPrCiStatus({
      platform: "gitea",
      cwd: "/tmp",
      prNumber: 7,
      branch: "factory/gt-empty",
      exec: async () => ({ stdout: emptyStdout, stderr: "" }),
    });
    assert.equal(res.state, "pending", `empty Gitea output ${JSON.stringify(emptyStdout)} must never pass`);
    assert.equal(res.passedCount, 0);
  }

  for (const unknownStdout of [
    "deploy   unknown_state\n",
    "build   pass\ndeploy   mystery_status\n",
    "Warning: please pass a valid token\n",
    "<html>502 Bad Gateway</html>\n",
  ]) {
    const res = await checkPrCiStatus({
      platform: "gitea",
      cwd: "/tmp",
      prNumber: 7,
      branch: "factory/gt-unknown",
      exec: async () => ({ stdout: unknownStdout, stderr: "" }),
    });
    assert.equal(res.state, "pending", `unrecognized Gitea output ${JSON.stringify(unknownStdout)} must never pass`);
  }

  const gtCancelled = await checkPrCiStatus({
    platform: "gitea",
    cwd: "/tmp",
    prNumber: 7,
    branch: "factory/gt-cancelled",
    exec: async () => ({
      stdout: "build   pass\ndeploy   cancelled\n",
      stderr: "",
    }),
  });
  assert.equal(gtCancelled.state, "failed");
  assert.equal(gtCancelled.failedChecks.length, 1);

  const gtPassedWithErrorInName = await checkPrCiStatus({
    platform: "gitea",
    cwd: "/tmp",
    prNumber: 7,
    branch: "factory/gt-error-name",
    exec: async () => ({
      stdout: "NAME   STATE   URL\nerror-handler-test   pass   https://git.example/1\nci / build\tsuccess\thttps://git.example/2\n",
      stderr: "",
    }),
  });
  assert.equal(gtPassedWithErrorInName.state, "passed");
  assert.equal(gtPassedWithErrorInName.passedCount, 2);
});

test("openOrUpdatePr and push-pr enforce isolated worktree and protected branch guards with zero side effects", async (t) => {
  const { rootDir, mainDir, worktreeDir, baseSha, branch } = await createRepoWithWorktree(t, "factory/pr-guard-1");
  await writeFile(join(mainDir, "main-dirty.txt"), "must never be committed or pushed\n", "utf8");
  const mainHeadBefore = await runGit(mainDir, ["rev-parse", "HEAD"]);

  let unexpectedExecCalls = 0;
  const failIfExecCalled: DeliveryCommandRunner = async (command, args) => {
    unexpectedExecCalls += 1;
    throw new Error(`Should not invoke ${command} ${args.join(" ")}`);
  };

  await assert.rejects(
    () =>
      openOrUpdatePr({
        run: makeDeliverableRun(mainDir, "main", baseSha),
        targetBranch: "main",
        exec: failIfExecCalled,
      }),
    /主仓库/,
  );
  assert.equal(unexpectedExecCalls, 0);
  assert.equal(await runGit(mainDir, ["rev-parse", "HEAD"]), mainHeadBefore);

  const mainSymlink = join(rootDir, "symlink-main-pr");
  await symlink(mainDir, mainSymlink);
  await assert.rejects(
    () =>
      openOrUpdatePr({
        run: makeDeliverableRun(mainSymlink, "main", baseSha),
        exec: failIfExecCalled,
      }),
    /主仓库/,
  );

  const nestedDir = join(mainDir, "nested-pr");
  await mkdir(nestedDir, { recursive: true });
  await assert.rejects(
    () =>
      openOrUpdatePr({
        run: makeDeliverableRun(nestedDir, branch, baseSha),
        projectCwd: mainDir,
        exec: failIfExecCalled,
      }),
    (error: unknown) => error instanceof WorkspacePrepError,
  );

  await assert.rejects(
    () =>
      openOrUpdatePr({
        run: { ...makeDeliverableRun(worktreeDir, branch, baseSha), worktreeIsolated: false },
        projectCwd: mainDir,
        exec: failIfExecCalled,
      }),
    /非隔离工作区/,
  );

  await assert.rejects(
    () =>
      openOrUpdatePr({
        run: { ...makeDeliverableRun(worktreeDir, branch, baseSha), executionKind: "ops-local" },
        projectCwd: mainDir,
        exec: failIfExecCalled,
      }),
    /运维\/调研任务/,
  );

  await assert.rejects(
    () =>
      deliverRun({
        run: makeDeliverableRun(mainDir, "main", baseSha),
        mode: "push-pr",
        projectCwd: mainDir,
        exec: failIfExecCalled,
        now: () => NOW,
      }),
    /主仓库/,
  );

  await assert.rejects(
    () =>
      deliverRun({
        run: { ...makeDeliverableRun(worktreeDir, branch, baseSha), worktreeIsolated: false },
        mode: "push-pr",
        projectCwd: mainDir,
        exec: failIfExecCalled,
        now: () => NOW,
      }),
    /非隔离工作区/,
  );
  assert.equal(unexpectedExecCalls, 0);

  // Branch mismatch against worktree HEAD
  await assert.rejects(
    () =>
      openOrUpdatePr({
        run: makeDeliverableRun(worktreeDir, "factory/other-branch", baseSha),
        projectCwd: mainDir,
        exec: failIfExecCalled,
      }),
    /分支不匹配/,
  );

  // Same branch as targetBranch
  await assert.rejects(
    () =>
      openOrUpdatePr({
        run: makeDeliverableRun(worktreeDir, branch, baseSha),
        projectCwd: mainDir,
        targetBranch: branch,
        exec: failIfExecCalled,
      }),
    /目标分支.*相同/,
  );

  // Protected branches checked out in isolated linked worktrees
  for (const protectedBranch of ["develop", "release/1.0"]) {
    const protectedWt = join(rootDir, `wt-${protectedBranch.replace(/\W+/g, "-")}`);
    await runGit(mainDir, ["worktree", "add", "-b", protectedBranch, protectedWt, "main"]);
    await writeFile(join(protectedWt, "dirty.txt"), "do not commit on protected branch\n", "utf8");
    const wtHeadBefore = await runGit(protectedWt, ["rev-parse", "HEAD"]);

    await assert.rejects(
      () =>
        openOrUpdatePr({
          run: makeDeliverableRun(protectedWt, protectedBranch, baseSha),
          projectCwd: mainDir,
          targetBranch: "main",
          exec: failIfExecCalled,
        }),
      /保护分支/,
    );
    await assert.rejects(
      () =>
        deliverRun({
          run: makeDeliverableRun(protectedWt, protectedBranch, baseSha),
          mode: "push-pr",
          projectCwd: mainDir,
          targetBranch: "main",
          exec: failIfExecCalled,
          now: () => NOW,
        }),
      /保护分支/,
    );
    assert.equal(await runGit(protectedWt, ["rev-parse", "HEAD"]), wtHeadBefore);
  }

  // Mock exec returning a protected branch or invalid option-like branch before commit/push
  for (const spoofedBranch of ["main", "--delete"]) {
    const mockCalls: string[] = [];
    const spoofExec: DeliveryCommandRunner = async (command, args) => {
      mockCalls.push(`${command} ${args.join(" ")}`);
      if (command === "git" && args.includes("symbolic-ref")) {
        return { stdout: `${spoofedBranch}\n`, stderr: "" };
      }
      throw new Error(`Must not run ${command} ${args.join(" ")}`);
    };
    await assert.rejects(
      () =>
        openOrUpdatePr({
          run: makeDeliverableRun(worktreeDir, branch, baseSha),
          projectCwd: mainDir,
          targetBranch: "main",
          exec: spoofExec,
        }),
      /保护分支|无效的开发分支名/,
    );
    assert.equal(mockCalls.length, 1, "must abort immediately after symbolic-ref without committing or pushing");
  }

  // Detached HEAD in worktree
  await runGit(worktreeDir, ["checkout", "--detach", "HEAD"]);
  await assert.rejects(
    () =>
      openOrUpdatePr({
        run: { ...makeDeliverableRun(worktreeDir, branch, baseSha), branch: null },
        projectCwd: mainDir,
        exec: failIfExecCalled,
      }),
    /游离 HEAD|detached HEAD/,
  );
  assert.equal(unexpectedExecCalls, 0);
});

test("mergePrAndCleanup refuses protected branches, target-branch collisions, and ops-local runs", async (t) => {
  const { mainDir, worktreeDir, baseSha, branch } = await createRepoWithWorktree(t, "factory/merge-guard");
  let execCalls = 0;
  const failIfExecCalled: DeliveryCommandRunner = async (command, args) => {
    execCalls += 1;
    throw new Error(`Should not execute ${command} ${args.join(" ")}`);
  };

  for (const badBranch of ["main", "release/2.0"]) {
    await assert.rejects(
      () =>
        mergePrAndCleanup({
        expectedHeadSha: baseSha, autoMergeEnabled: true,
          run: { ...makeDeliverableRun(worktreeDir, badBranch, baseSha), stopAt: "merge" },
          platform: "github",
          prNumber: 99,
          prUrl: "https://github.com/org/repo/pull/99",
          projectCwd: mainDir,
          targetBranch: "main",
          exec: failIfExecCalled,
          now: () => NOW,
        }),
      /保护分支/,
    );
  }

  await assert.rejects(
    () =>
      mergePrAndCleanup({
        expectedHeadSha: baseSha, autoMergeEnabled: true,
        run: { ...makeDeliverableRun(worktreeDir, branch, baseSha), stopAt: "merge" },
        platform: "github",
        prNumber: 99,
        prUrl: "https://github.com/org/repo/pull/99",
        projectCwd: mainDir,
        targetBranch: branch,
        exec: failIfExecCalled,
        now: () => NOW,
      }),
    /目标分支.*相同/,
  );

  await assert.rejects(
    () =>
      mergePrAndCleanup({
        expectedHeadSha: baseSha, autoMergeEnabled: true,
        run: { ...makeDeliverableRun(worktreeDir, branch, baseSha), executionKind: "ops-local" },
        platform: "github",
        prNumber: 99,
        prUrl: "https://github.com/org/repo/pull/99",
        projectCwd: mainDir,
        targetBranch: "main",
        exec: failIfExecCalled,
        now: () => NOW,
      }),
    /运维\/调研任务/,
  );

  assert.equal(execCalls, 0, "refused mergePrAndCleanup must never invoke gh, gt, or git delete");
});

test("mergePrAndCleanup enforces strict pre-merge SHA/branch/target/CI gate and binds the merge request to the reviewed SHA on GitHub", async (t) => {
  const { mainDir, worktreeDir, baseSha, branch } = await createRepoWithWorktree(t, "factory/stop-at-merge-gh");
  await writeFile(join(worktreeDir, "feat.ts"), "export const ok = true;\n", "utf8");
  await runGit(worktreeDir, ["add", "feat.ts"]);
  await runGit(worktreeDir, ["commit", "-m", "feat: stopAt merge commit"]);
  const headSha = await runGit(worktreeDir, ["rev-parse", "HEAD"]);
  const otherSha = "f".repeat(40);

  await runGit(mainDir, ["remote", "add", "origin", "https://github.com/org/repo.git"]);
  const connection = (nodes: unknown[]) => ({
    nodes,
    totalCount: nodes.length,
    pageInfo: { hasNextPage: false },
  });

  const reviewer = { id: "reviewer", __typename: "User" };
  const author = { id: "author", __typename: "User" };
  const approval = {
    id: "approval",
    state: "APPROVED",
    authorCanPushToRepository: true,
    author: reviewer,
    submittedAt: "2026-12-18T02:00:00Z",
    commit: { oid: headSha },
  };
  const objection = {
    ...approval,
    id: "objection",
    state: "CHANGES_REQUESTED",
    submittedAt: "2026-12-18T01:00:00Z",
    commit: { oid: baseSha },
  };
  const comment = {
    ...approval,
    id: "comment",
    state: "COMMENTED",
    submittedAt: "2026-12-18T03:00:00Z",
  };

  const makeGateExec = (
    viewPayload: unknown | Error,
    mergeError?: Error,
    evidence?: Record<string, unknown> | Error,
    trustedVariable?: unknown,
    autoDelete = false,
  ): { calls: Array<{ command: string; args: readonly string[] }>; exec: DeliveryCommandRunner } => {
    const calls: Array<{ command: string; args: readonly string[] }> = [];
    const exec: DeliveryCommandRunner = async (command, args, cwd) => {
      calls.push({ command, args });
      if (command === "gh" && args[0] === "api" && args[1]?.includes("/actions/variables/")) {
        assert.deepEqual(args, [
          "api", "repos/org/repo/actions/variables/PASEO_TRUSTED_REVIEWER_ID", "--hostname", "github.com",
        ]);
        if (trustedVariable instanceof Error) throw trustedVariable;
        return { stdout: JSON.stringify(trustedVariable), stderr: "" };
      }
      if (command === "gh" && args[0] === "pr" && args[1] === "view") {
        assert.deepEqual(args, [
          "pr",
          "view",
          "101",
          "--repo",
          "github.com/org/repo",
          "--json",
          "headRefOid,headRefName,baseRefName,statusCheckRollup,state",
        ]);
        if (viewPayload instanceof Error) throw viewPayload;
        return { stdout: typeof viewPayload === "string" ? viewPayload : JSON.stringify(viewPayload), stderr: "" };
      }
      if (command === "gh" && args[0] === "api" && args[1] === "graphql") {
        assert.deepEqual(args.slice(2, 4), ["--hostname", "github.com"]);
        assert.deepEqual(args.slice(-6), ["-f", "owner=org", "-f", "name=repo", "-F", "number=101"]);
        if (evidence instanceof Error) throw evidence;
        return { stdout: JSON.stringify({ data: { repository: {
          nameWithOwner: "org/repo",
          deleteBranchOnMerge: autoDelete,
          pullRequest: {
            ...validSnapshot,
            isDraft: false,
            reviewDecision: null,
            number: 101,
            headRepository: { nameWithOwner: "org/repo" },
            author,
            reviews: connection([approval]),
            reviewThreads: connection([]),
            ...evidence,
          },
        } } }), stderr: "" };
      }
      if (command === "gh" && args.includes("PUT")) {
        if (mergeError) throw mergeError;
        return { stdout: JSON.stringify({ merged: true, sha: headSha }), stderr: "" };
      }
      if (command === "git" && args.includes("ls-remote")) {
        return { stdout: `${headSha}\trefs/heads/${branch}\n`, stderr: "" };
      }
      return { stdout: `${await runGit(cwd, args)}\n`, stderr: "" };
    };
    return { calls, exec };
  };

  const validSnapshot = {
    headRefOid: headSha,
    headRefName: branch,
    baseRefName: "main",
    state: "OPEN",
    statusCheckRollup: [
      { name: "typecheck", status: "COMPLETED", conclusion: "SUCCESS" },
      { name: "docs-only", status: "COMPLETED", conclusion: "SKIPPED" },
    ],
  };

  for (const reviewDecision of [null, "APPROVED", "CHANGES_REQUESTED", "REVIEW_REQUIRED"]) {
    for (const isResolved of [true, false]) {
      await t.test(`no formal reviews with decision=${reviewDecision}, resolved=${isResolved}`, async () => {
        const { calls, exec } = makeGateExec(validSnapshot, undefined, {
          reviewDecision,
          reviews: connection([]),
          reviewThreads: connection([{ id: "thread", isResolved }]),
        });
        await assert.rejects(() => mergePrAndCleanup({
          expectedHeadSha: headSha, autoMergeEnabled: true,
          run: { ...makeDeliverableRun(worktreeDir, branch, baseSha), stopAt: "merge", worktreeIsolated: true },
          platform: "github",
          prNumber: 101,
          prUrl: "https://github.com/org/repo/pull/101",
          projectCwd: mainDir,
          targetBranch: "main",
          cleanupWorktree: false,
          exec,
        }), /评审|讨论/);
        assert.equal(calls.some((c) => c.args.includes("PUT") || c.args.some((arg) => arg.startsWith("--force-with-lease="))), false);
        assert.equal(await pathExists(worktreeDir), true);
      });
    }
  }

  const bot = { id: "BOT_trusted", __typename: "Bot", login: "review-app" };
  const botApproval = { ...approval, author: bot, authorCanPushToRepository: false };
  const trustedVariable = { name: "PASEO_TRUSTED_REVIEWER_ID", value: bot.id };
  const botCases: Array<{
    label: string;
    approved?: boolean;
    variable?: unknown;
    reviews?: (typeof approval)[];
    decision?: string | null;
    prAuthor?: typeof author;
    skipLookup?: boolean;
  }> = [
    { label: "same trusted Bot replaces old objection on new SHA", approved: true, variable: trustedVariable,
      reviews: [botApproval, { ...objection, author: bot }], decision: null },
    { label: "repository trust missing", variable: new Error("HTTP 404") },
    { label: "repository trust not readable", variable: new Error("HTTP 403") },
    { label: "invalid repository trust", variable: { ...trustedVariable, value: [bot.id] } },
    { label: "multiple IDs", variable: { ...trustedVariable, value: `${bot.id},BOT_other` } },
    { label: "non-exact repository trust", variable: { ...trustedVariable, value: `${bot.id} ` } },
    { label: "same display name with different ID", variable: trustedVariable,
      reviews: [{ ...botApproval, author: { ...bot, id: "BOT_untrusted" } }] },
    { label: "trusted Bot is the PR author", variable: trustedVariable, prAuthor: bot, skipLookup: true },
    ...["CHANGES_REQUESTED", "REVIEW_REQUIRED", "UNKNOWN"].map((decision) => ({
      label: `platform decision ${decision} overrides approval`, decision, variable: trustedVariable, skipLookup: true,
    })),
    { label: "independent User needs no App trust", approved: true, reviews: [approval, objection], skipLookup: true },
    { label: "User without push permission cannot short-circuit trusted Bot", approved: true, variable: trustedVariable,
      reviews: [{ ...approval, authorCanPushToRepository: false }, { ...botApproval, id: "bot-approval" }] },
    { label: "User with push permission short-circuits Bot lookup", approved: true, skipLookup: true,
      reviews: [approval, { ...botApproval, id: "bot-approval" }] },
    { label: "Bot with push permission still needs repository trust",
      reviews: [{ ...botApproval, authorCanPushToRepository: true }] },
  ];
  for (const item of botCases) {
    await t.test(item.label, async () => {
      const { calls, exec } = makeGateExec(validSnapshot, undefined, {
        reviewDecision: item.decision ?? null,
        reviews: connection(item.reviews ?? [botApproval]),
        author: item.prAuthor ?? author,
      }, item.variable);
      const result = mergePrAndCleanup({
        expectedHeadSha: headSha, autoMergeEnabled: true,
        run: { ...makeDeliverableRun(worktreeDir, branch, baseSha), stopAt: "merge", worktreeIsolated: true },
        platform: "github",
        prNumber: 101,
        prUrl: "https://github.com/org/repo/pull/101",
        projectCwd: mainDir,
        targetBranch: "main",
        cleanupWorktree: false,
        deleteRemoteBranch: false,
        exec,
      });
      if (item.approved) {
        assert.equal((await result).merged, true);
        const query = calls.find(({ command, args }) => command === "gh" && args[1] === "graphql")?.args[5] ?? "";
        assert.match(query, /\bauthorCanPushToRepository\b/);
        assert.match(query, /\bisDraft\b/);
      } else {
        await assert.rejects(result, /评审.*重试/);
      }
      assert.equal(calls.filter(({ command, args }) => command === "gh" && args[1]?.includes("/actions/variables/")).length,
        item.skipLookup ? 0 : 1);
      assert.equal(calls.some(({ command, args }) => command === "gh" && args.includes("PUT")), !!item.approved);
      assert.equal(await pathExists(worktreeDir), true);
    });
  }

  const evidenceCases: Array<[string, Record<string, unknown> | Error, RegExp]> = [
    ["draft PR", { isDraft: true }, /草稿/],
    ["unknown draft status", { isDraft: undefined }, /草稿/],
    ["non-boolean draft status", { isDraft: "false" }, /草稿/],
    ...[false, undefined, "true"].map((permission): [string, Record<string, unknown>, RegExp] =>
      [`reject User approval with permission=${String(permission)} (${typeof permission})`,
        { reviews: connection([{ ...approval, authorCanPushToRepository: permission }]) }, /缺少独立评审/]),
    ["conflicting User permissions at the same second", {
      reviews: connection([approval, { ...approval, id: "permission-conflict", authorCanPushToRepository: false }]),
    }, /最新正式意见/],
    ["conflicting formal states at the same second", {
      reviews: connection([approval, { ...objection, submittedAt: approval.submittedAt }]),
    }, /最新正式意见/],
    ["other PR", { number: 102 }, /不一致/],
    ["fork", { headRepository: { nameWithOwner: "fork/repo" } }, /不一致/],
    ["head changed after CI lookup", { headRefOid: otherSha }, /不一致/],
    ["old approval", { reviews: connection([{ ...approval, commit: { oid: baseSha } }]) }, /缺少独立评审/],
    ["unknown approval commit", { reviews: connection([{ ...approval, commit: null }]) }, /缺少独立评审/],
    ["same author ID despite changed login", { reviews: connection([{ ...approval, author: { ...author, login: "different" } }]) }, /缺少独立评审/],
    ["dismissed latest approval", {
      reviews: connection([{ ...approval, id: "revoked", state: "DISMISSED", submittedAt: comment.submittedAt }, approval]),
    }, /撤销/],
    ["comment after objection", { reviews: connection([comment, objection]) }, /要求修改/],
    ["approval from another reviewer cannot override objection", {
      reviews: connection([objection, { ...approval, author: { ...reviewer, id: "second-reviewer" } }]),
    }, /要求修改/],
    ["unresolved outdated thread", {
      reviewThreads: connection([{ id: "thread", isResolved: false, isOutdated: true }]),
    }, /未解决/],
    ["unknown discussion status", { reviewThreads: connection([{ id: "thread" }]) }, /未知/],
    ["truncated reviews", {
      reviews: { ...connection([approval]), pageInfo: { hasNextPage: true } },
    }, /分页/],
    ["truncated discussion", { reviewThreads: { ...connection([]), totalCount: 1 } }, /分页/],
    ["missing permissions", new Error("Resource not accessible by integration"), /查询失败.*Resource not accessible/],
  ];
  for (const [label, evidence, pattern] of evidenceCases) {
    await t.test(label, async () => {
      const { calls, exec } = makeGateExec(validSnapshot, new Error("unexpected simulated merge"), evidence);
      await assert.rejects(() => mergePrAndCleanup({
        expectedHeadSha: headSha, autoMergeEnabled: true,
        run: { ...makeDeliverableRun(worktreeDir, branch, baseSha), stopAt: "merge", worktreeIsolated: true },
        platform: "github",
        prNumber: 101,
        prUrl: "https://github.com/org/repo/pull/101",
        projectCwd: mainDir,
        targetBranch: "main",
        onReleasePreview: async () => assert.fail("must keep preview"),
        exec,
      }), pattern);
      assert.equal(calls.some((c) => c.args.includes("PUT") || c.args.some((arg) => arg.startsWith("--force-with-lease="))), false);
      assert.equal(await pathExists(worktreeDir), true);
    });
  }

  await t.test("a new unresolved discussion invalidates a successful preflight", async () => {
    const before = makeGateExec(validSnapshot);
    const after = makeGateExec(validSnapshot, undefined, {
      reviewThreads: connection([{ id: "new-thread", isResolved: false }]),
    });
    const input = {
      expectedHeadSha: headSha, autoMergeEnabled: true,
      run: { ...makeDeliverableRun(worktreeDir, branch, baseSha), stopAt: "merge" as const, worktreeIsolated: true },
      platform: "github" as const,
      prNumber: 101,
      prUrl: "https://github.com/org/repo/pull/101",
      projectCwd: mainDir,
      targetBranch: "main",
      onReleasePreview: async () => assert.fail("must keep preview"),
    };
    await preflightPrMerge({ ...input, exec: before.exec });
    await assert.rejects(mergePrAndCleanup({ ...input, exec: after.exec }), /未解决.*重试/);
    for (const { calls } of [before, after]) {
      assert.equal(calls.some(({ args }) => args.includes("PUT") || args.some((arg) => arg.startsWith("--force-with-lease="))), false);
    }
    assert.equal(await pathExists(worktreeDir), true);
  });

  // Mismatches & unverified CI must block BEFORE merge request and keep worktree intact
  const blockedCases: Array<{ label: string; payload: unknown | Error; pattern: RegExp }> = [
    {
      label: "missing PR state",
      payload: {
        headRefOid: headSha,
        headRefName: branch,
        baseRefName: "main",
        statusCheckRollup: validSnapshot.statusCheckRollup,
      },
      pattern: /非 OPEN/,
    },
    {
      label: "blank PR state",
      payload: { ...validSnapshot, state: "  " },
      pattern: /非 OPEN/,
    },
    {
      label: "closed PR state",
      payload: { ...validSnapshot, state: "CLOSED" },
      pattern: /CLOSED.*非 OPEN/,
    },
    {
      label: "merged PR state",
      payload: { ...validSnapshot, state: "MERGED" },
      pattern: /MERGED.*非 OPEN/,
    },
    {
      label: "headRefOid mismatch",
      payload: { ...validSnapshot, headRefOid: otherSha },
      pattern: /远端提交.*不一致/,
    },
    {
      label: "headRefName mismatch",
      payload: { ...validSnapshot, headRefName: "factory/other" },
      pattern: /源分支.*不一致/,
    },
    {
      label: "baseRefName mismatch",
      payload: { ...validSnapshot, baseRefName: "release" },
      pattern: /目标分支.*不一致/,
    },
    {
      label: "empty CI rollup",
      payload: { ...validSnapshot, statusCheckRollup: [] },
      pattern: /最新 CI 未确切通过/,
    },
    {
      label: "only SKIPPED/NEUTRAL checks",
      payload: {
        ...validSnapshot,
        statusCheckRollup: [
          { name: "docs-only", status: "COMPLETED", conclusion: "SKIPPED" },
          { name: "advisory", status: "COMPLETED", conclusion: "NEUTRAL" },
        ],
      },
      pattern: /最新 CI 未确切通过/,
    },
    {
      label: "pending CI check",
      payload: {
        ...validSnapshot,
        statusCheckRollup: [{ name: "e2e", status: "IN_PROGRESS", conclusion: null }],
      },
      pattern: /最新 CI 未确切通过/,
    },
    {
      label: "failed CI check",
      payload: {
        ...validSnapshot,
        statusCheckRollup: [{ name: "lint", status: "COMPLETED", conclusion: "FAILURE" }],
      },
      pattern: /最新 CI 未确切通过/,
    },
    {
      label: "gh pr view error",
      payload: new Error("gh api error"),
      pattern: /合并前查询 GitHub PR 状态失败/,
    },
    {
      label: "malformed JSON",
      payload: "not-json",
      pattern: /无法解析 GitHub PR 状态输出/,
    },
  ];

  for (const item of blockedCases) {
    const { calls, exec } = makeGateExec(item.payload);
    await assert.rejects(
      () =>
        mergePrAndCleanup({
          expectedHeadSha: headSha, autoMergeEnabled: true,
          run: { ...makeDeliverableRun(worktreeDir, branch, baseSha), stopAt: "merge", worktreeIsolated: true },
          platform: "github",
          prNumber: 101,
          prUrl: "https://github.com/org/repo/pull/101",
          projectCwd: mainDir,
          targetBranch: "main",
          exec,
          now: () => NOW,
        }),
      item.pattern,
      `stopAt=merge must block on ${item.label}`,
    );
    assert.equal(
      calls.some((c) => c.command === "gh" && c.args.includes("PUT")),
      false,
      `merge request must not run on ${item.label}`,
    );
    assert.equal(await pathExists(worktreeDir), true, `worktree must survive blocked merge (${item.label})`);
  }

  // Non-isolated worktree must also be blocked under stopAt=merge
  {
    const { calls, exec } = makeGateExec(validSnapshot);
    await assert.rejects(
      () =>
        mergePrAndCleanup({
          expectedHeadSha: headSha, autoMergeEnabled: true,
          run: { ...makeDeliverableRun(worktreeDir, branch, baseSha), stopAt: "merge", worktreeIsolated: false },
          platform: "github",
          prNumber: 101,
          prUrl: "https://github.com/org/repo/pull/101",
          projectCwd: mainDir,
          targetBranch: "main",
          exec,
          now: () => NOW,
        }),
      /非隔离工作区/,
    );
    assert.equal(calls.length, 0);
  }

  // Concurrent head push rejection from GitHub aborts before cleanup
  {
    const { calls, exec } = makeGateExec(validSnapshot, new Error("Head branch was modified"));
    await assert.rejects(
      () =>
        mergePrAndCleanup({
          expectedHeadSha: headSha, autoMergeEnabled: true,
          run: { ...makeDeliverableRun(worktreeDir, branch, baseSha), stopAt: "merge", worktreeIsolated: true },
          platform: "github",
          prNumber: 101,
          prUrl: "https://github.com/org/repo/pull/101",
          projectCwd: mainDir,
          targetBranch: "main",
          exec,
          now: () => NOW,
        }),
      /Head branch was modified/,
    );
    assert.equal(calls.some((c) => c.command === "git" && c.args.some((arg) => arg.startsWith("--force-with-lease="))), false);
    assert.equal(await pathExists(worktreeDir), true);
  }

  // Authorized merge binds the exact commit
  {
    const { calls, exec } = makeGateExec(validSnapshot, undefined, {
      reviews: connection([comment, approval, objection]),
      reviewThreads: connection([{ id: "thread", isResolved: true }]),
    });
    const delivery = await mergePrAndCleanup({
      expectedHeadSha: headSha, autoMergeEnabled: true,
      run: { ...makeDeliverableRun(worktreeDir, branch, baseSha), stopAt: "merge", worktreeIsolated: true },
      platform: "github",
      prNumber: 101,
      prUrl: "https://github.com/org/repo/pull/101",
      projectCwd: mainDir,
      targetBranch: "main",
      mergeMethod: "squash",
      deleteRemoteBranch: false,
      cleanupWorktree: false,
      exec,
      now: () => NOW,
    });
    assert.equal(delivery.merged, true);
    assert.equal(delivery.commitSha, headSha);
    const viewIndex = calls.findIndex((c) => c.command === "gh" && c.args[1] === "view");
    const mergeIndex = calls.findIndex((c) => c.command === "gh" && c.args.includes("PUT"));
    assert.ok(viewIndex >= 0 && mergeIndex > viewIndex, "gh pr view must execute before merge request");
    assert.deepEqual(calls[mergeIndex]?.args, ["api", "--hostname", "github.com", "--method", "PUT", "repos/org/repo/pulls/101/merge", "-f", `sha=${headSha}`, "-f", "merge_method=squash"]);
  }

  const mergeInput = {
    run: { ...makeDeliverableRun(worktreeDir, branch, baseSha), stopAt: "merge" as const, worktreeIsolated: true },
    platform: "github" as const,
    expectedHeadSha: headSha,
    autoMergeEnabled: true,
    prNumber: 101,
    prUrl: "https://github.com/org/repo/pull/101",
    projectCwd: mainDir,
    targetBranch: "main",
  };
  for (const stopAt of [null, undefined, "preview", "pr"] as const) {
    const { calls, exec } = makeGateExec(validSnapshot);
    await assert.rejects(mergePrAndCleanup({
      ...mergeInput, run: { ...mergeInput.run, stopAt, autoMergePr: true }, exec,
    }), /缺少明确自动合并授权/);
    assert.deepEqual(calls, []);
  }
  for (const override of [{ autoMergeEnabled: false }, { run: { ...mergeInput.run, autoMergePr: false } }]) {
    const { calls, exec } = makeGateExec(validSnapshot);
    await assert.rejects(mergePrAndCleanup({ ...mergeInput, ...override, exec }), /缺少明确自动合并授权/);
    assert.deepEqual(calls, []);
  }
  await assert.rejects(mergePrAndCleanup({
    ...mergeInput, expectedHeadSha: baseSha, exec: makeGateExec(validSnapshot).exec,
  }), /与已推送的提交不一致/);
  await assert.rejects(mergePrAndCleanup({
    ...mergeInput, exec: makeGateExec(validSnapshot, undefined, undefined, undefined, true).exec,
  }), /合并后自动删分支/);

  await t.test("uses the verified remote default when no target was configured", async () => {
    const { exec } = makeGateExec(validSnapshot);
    const result = await mergePrAndCleanup({
      ...mergeInput, targetBranch: null, deleteRemoteBranch: false, cleanupWorktree: false,
      exec: (command, args, cwd) => args.includes("--symref")
        ? Promise.resolve({ stdout: `ref: refs/heads/main\tHEAD\n${baseSha}\tHEAD`, stderr: "" })
        : exec(command, args, cwd),
    });
    assert.equal(result.targetBranch, "main");
    assert.equal(result.merged, true);
  });

  await t.test("unconfirmed merge leaves cleanup untouched", async () => {
    const { exec } = makeGateExec(validSnapshot);
    await assert.rejects(mergePrAndCleanup({
      ...mergeInput,
      onConfirmed: async () => assert.fail("must not confirm"),
      onReleasePreview: async () => assert.fail("must keep preview"),
      exec: (command, args, cwd) => args.includes("PUT")
        ? Promise.resolve({ stdout: '{"merged":false}', stderr: "" })
        : exec(command, args, cwd),
    }), /未确认 PR 已合并/);
    assert.equal(await pathExists(worktreeDir), true);
  });

  await t.test("preserves merge evidence when the local branch cannot be verified", async () => {
    const { exec } = makeGateExec(validSnapshot);
    const result = await mergePrAndCleanup({
      ...mergeInput, deleteRemoteBranch: false, cleanupWorktree: false,
      exec: (command, args, cwd) => args.includes("show-ref")
        ? Promise.reject(new Error("local Git query unavailable"))
        : exec(command, args, cwd),
    });
    assert.equal(result.mergeCommitSha, headSha);
    assert.equal(result.cleanup?.localBranchRetained, undefined);
    assert.match(result.summary, /本地分支状态待核实/);
  });

  for (const drift of ["remote", "local", "none"] as const) {
    await t.test(`lease-protected cleanup with ${drift} drift`, async () => {
      const remoteDir = join(mainDir, `../remote-${drift}.git`);
      await runGit(mainDir, ["init", "--bare", remoteDir]);
      const ref = `refs/heads/${branch}`;
      await runGit(worktreeDir, ["push", remoteDir, `HEAD:${ref}`]);
      const next = await runGit(worktreeDir, ["commit-tree", "HEAD^{tree}", "-p", headSha, "-m", "concurrent commit"]);
      let confirmed = false;
      const { exec } = makeGateExec(validSnapshot);
      const delivery = await mergePrAndCleanup({
        ...mergeInput,
        onConfirmed: async (receipt) => {
          assert.equal(receipt.merged, true);
          assert.equal(receipt.remoteBranchDeleted, false);
          confirmed = true;
          if (drift === "local") await runGit(worktreeDir, ["update-ref", ref, next, headSha]);
        },
        onReleasePreview: async () => assert.equal(confirmed, true),
        exec: async (command, args, cwd) => {
          if (command === "git" && args.includes("ls-remote")) {
            return { stdout: await runGit(cwd, ["ls-remote", "--refs", remoteDir, ref]), stderr: "" };
          }
          if (command === "git" && args.includes("push")) {
            assert.equal(confirmed, true);
            assert.ok(args.includes(`--force-with-lease=${ref}:${headSha}`));
            if (drift === "remote") await runGit(cwd, ["push", remoteDir, `${next}:${ref}`]);
            return { stdout: await runGit(cwd, args.map((arg) => arg === "https://github.com/org/repo.git" ? remoteDir : arg)), stderr: "" };
          }
          return exec(command, args, cwd);
        },
      });
      assert.equal(delivery.remoteBranchDeleted, drift !== "remote");
      assert.equal(delivery.worktreeCleaned, false);
      assert.equal(await pathExists(worktreeDir), true);
      assert.equal(delivery.previewReleased, true);
      assert.equal(await runGit(mainDir, ["rev-parse", ref]), drift === "local" ? next : headSha);
      assert.match(delivery.summary, /已保留本地分支/);
      if (drift === "local") {
        assert.match(delivery.summary, /Worktree 未清理/);
        await runGit(worktreeDir, ["update-ref", ref, headSha, next]);
      }
      if (drift === "remote") {
        assert.match(delivery.summary, /远程分支删除未完成/);
        assert.equal(await runGit(mainDir, ["--git-dir", remoteDir, "rev-parse", ref]), next);
      } else {
        await assert.rejects(runGit(mainDir, ["--git-dir", remoteDir, "show-ref", "--verify", ref]));
      }
    });
  }
});
test("mergePrAndCleanup rejects Gitea before invoking any command", async () => {
  await assert.rejects(mergePrAndCleanup({
    run: { ...makeDeliverableRun("/unused", "factory/topic", "f".repeat(40)), stopAt: "merge" },
    autoMergeEnabled: true,
    expectedHeadSha: "f".repeat(40),
    platform: "gitea",
    prNumber: 19,
    prUrl: "https://git.example.com/org/repo/pulls/19",
    exec: async () => assert.fail("must not invoke platform or Git commands"),
    onReleasePreview: async () => assert.fail("must keep preview"),
  }), /Gitea.*SHA.*人工/);
});

test("keep-branch enforces isolated worktree, branch ownership, protected branch, and drift guards for conversation runs without touching legacy runs", async (t) => {
  const { rootDir, mainDir, worktreeDir, baseSha, branch } = await createRepoWithWorktree(t, "factory/keep-conv-ok");
  await writeFile(join(mainDir, "main-untracked.txt"), "must not be staged or committed\n", "utf8");
  const mainHeadBefore = await runGit(mainDir, ["rev-parse", "HEAD"]);

  let unexpectedExecCalls = 0;
  const failIfExecCalled: DeliveryCommandRunner = async (command, args) => {
    unexpectedExecCalls += 1;
    throw new Error(`Should not execute ${command} ${args.join(" ")}`);
  };

  // Triggered by stopAt non-null: reject main repo with zero git add/commit side effects
  await assert.rejects(
    () =>
      deliverRun({
        run: { ...makeDeliverableRun(mainDir, "main", baseSha), stopAt: "preview" },
        mode: "keep-branch",
        exec: failIfExecCalled,
        now: () => NOW,
      }),
    /主仓库/,
  );

  // Triggered by originAgentId non-empty (even when stopAt is null): reject main repo & non-isolated flag
  await assert.rejects(
    () =>
      deliverRun({
        run: { ...makeDeliverableRun(mainDir, "main", baseSha), stopAt: null, originAgentId: "agent-lead-1" },
        mode: "keep-branch",
        projectCwd: mainDir,
        exec: failIfExecCalled,
        now: () => NOW,
      }),
    /主仓库/,
  );

  await assert.rejects(
    () =>
      deliverRun({
        run: {
          ...makeDeliverableRun(worktreeDir, branch, baseSha),
          stopAt: "pr",
          worktreeIsolated: false,
        },
        mode: "keep-branch",
        projectCwd: mainDir,
        exec: failIfExecCalled,
        now: () => NOW,
      }),
    /非隔离工作区/,
  );

  // Reject branch drift (expected run.branch differs from worktree HEAD branch) before git add
  await writeFile(join(worktreeDir, "drifted-edit.txt"), "uncommitted change\n", "utf8");
  const wtHeadBefore = await runGit(worktreeDir, ["rev-parse", "HEAD"]);
  await assert.rejects(
    () =>
      deliverRun({
        run: { ...makeDeliverableRun(worktreeDir, "factory/other-branch", baseSha), stopAt: "preview" },
        mode: "keep-branch",
        projectCwd: mainDir,
        exec: failIfExecCalled,
        now: () => NOW,
      }),
    /分支不匹配/,
  );
  assert.equal(await runGit(worktreeDir, ["rev-parse", "HEAD"]), wtHeadBefore);
  assert.equal(await runGit(worktreeDir, ["diff", "--cached", "--name-only"]), "");

  // Reject protected branch in isolated worktree before git add
  const protectedWt = join(rootDir, "wt-keep-develop");
  await runGit(mainDir, ["worktree", "add", "-b", "develop", protectedWt, "main"]);
  await writeFile(join(protectedWt, "protected-edit.txt"), "do not commit on develop\n", "utf8");
  const protectedHeadBefore = await runGit(protectedWt, ["rev-parse", "HEAD"]);
  await assert.rejects(
    () =>
      deliverRun({
        run: { ...makeDeliverableRun(protectedWt, "develop", baseSha), originAgentId: "agent-lead-1" },
        mode: "keep-branch",
        projectCwd: mainDir,
        exec: failIfExecCalled,
        now: () => NOW,
      }),
    /保护分支/,
  );
  assert.equal(await runGit(protectedWt, ["rev-parse", "HEAD"]), protectedHeadBefore);
  assert.equal(await runGit(protectedWt, ["diff", "--cached", "--name-only"]), "");

  // Verify main repo had zero side effects across all rejections
  assert.equal(unexpectedExecCalls, 0);
  assert.equal(await runGit(mainDir, ["rev-parse", "HEAD"]), mainHeadBefore);
  assert.equal(await runGit(mainDir, ["diff", "--cached", "--name-only"]), "");
  assert.match(await runGit(mainDir, ["status", "--porcelain"]), /main-untracked\.txt/);

  // Happy path for conversation run (stopAt + originAgentId) on valid isolated worktree
  const kept = await deliverRun({
    run: {
      ...makeDeliverableRun(worktreeDir, branch, baseSha),
      stopAt: "preview",
      originAgentId: "agent-lead-1",
      worktreeIsolated: true,
    },
    mode: "keep-branch",
    projectCwd: mainDir,
    cleanupWorktree: false,
    now: () => NOW,
  });
  assert.equal(kept.mode, "keep-branch");
  assert.equal(kept.targetBranch, branch);
  assert.notEqual(kept.commitSha, wtHeadBefore);
  assert.equal(await runGit(mainDir, ["rev-parse", "HEAD"]), mainHeadBefore, "main repo HEAD must remain untouched");
  assert.equal(await runGit(worktreeDir, ["status", "--porcelain"]), "");

  // Detached HEAD in worktree is also rejected for conversation runs
  await runGit(worktreeDir, ["checkout", "--detach", "HEAD"]);
  await assert.rejects(
    () =>
      deliverRun({
        run: { ...makeDeliverableRun(worktreeDir, branch, baseSha), branch: null, stopAt: "preview" },
        mode: "keep-branch",
        projectCwd: mainDir,
        exec: failIfExecCalled,
        now: () => NOW,
      }),
    /游离 HEAD|detached HEAD/,
  );
});

test("reconcileInterruptedGitRun matches verified same-repo OPEN PR and safely holds on negative/untrusted conditions", { timeout: 10_000 }, async (t) => {
  const { rootDir, mainDir, worktreeDir, baseSha, branch } = await createRepoWithWorktree(t, "factory/reconcile-58");
  await runGit(mainDir, ["remote", "add", "origin", "https://github.com/poyokon/paseo-plus.git"]);

  const makeRun = (overrides: Record<string, unknown> = {}) => ({
    id: "81316979-test-run",
    cwd: worktreeDir,
    branch,
    baseSha,
    executionKind: "git-code" as const,
    worktreeIsolated: true,
    build: null,
    review: null,
    prNumber: null,
    prUrl: null,
    repos: [],
    ...overrides,
  });

  const makeRealGitExec = (ghHandler: (args: readonly string[]) => Promise<{ stdout: string; stderr: string }>): DeliveryCommandRunner => {
    return async (command, args, cwd) => {
      if (command === "git") {
        const res = await execFileAsync("git", [...args], {
          cwd,
          env: {
            PATH: process.env.PATH ?? "/usr/bin:/bin",
            HOME: process.env.HOME ?? tmpdir(),
            GIT_TERMINAL_PROMPT: "0",
          },
        });
        return { stdout: res.stdout, stderr: res.stderr };
      }
      if (command === "gh") {
        return ghHandler(args);
      }
      throw new Error(`Unexpected command ${command}`);
    };
  };

  const missingRes = await reconcileInterruptedGitRun({
    run: makeRun({ cwd: join(rootDir, "does-not-exist") }),
  });
  assert.equal(missingRes.outcome, "hold");

  // 2. Clean worktree at exact baseSha (no new commits) -> no_op
  const noCommitsRes = await reconcileInterruptedGitRun({
    run: makeRun(),
    expectedProjectCwd: mainDir,
    exec: makeRealGitExec(async () => {
      throw new Error("gh must not be called when there are no new commits");
    }),
  });
  assert.deepEqual(noCommitsRes, { outcome: "no_op", reason: "no_new_commits" });

  // 3. Multi-repo -> hold/multi_repo
  const multiRes = await reconcileInterruptedGitRun({
    run: makeRun({ repos: [{ projectId: "a" } as never, { projectId: "b" } as never] }),
  });
  assert.equal(multiRes.outcome, "hold");
  assert.equal(multiRes.reason, "multi_repo");

  // 4. Non-isolated -> hold/non_isolated
  const nonIsoRes = await reconcileInterruptedGitRun({
    run: makeRun({ worktreeIsolated: false }),
  });
  assert.equal(nonIsoRes.outcome, "hold");
  assert.equal(nonIsoRes.reason, "non_isolated");

  // 5. Ownership mismatch (expectedProjectCwd differs) -> hold/ownership_mismatch
  const wrongOwnerRes = await reconcileInterruptedGitRun({
    run: makeRun(),
    expectedProjectCwd: join(rootDir, "other-repo"),
  });
  assert.equal(wrongOwnerRes.outcome, "hold");
  assert.equal(wrongOwnerRes.reason, "ownership_mismatch");

  // 6. Main repo path directly (not linked worktree) -> hold/ownership_invalid
  const mainRepoRes = await reconcileInterruptedGitRun({
    run: makeRun({ cwd: mainDir, branch: "factory/other" }),
    projectCwd: mainDir,
  });
  assert.equal(mainRepoRes.outcome, "hold");
  assert.equal(mainRepoRes.reason, "ownership_invalid");

  // 7. Dirty worktree -> hold/dirty_worktree
  await writeFile(join(worktreeDir, "uncommitted.txt"), "wip\n", "utf8");
  const dirtyRes = await reconcileInterruptedGitRun({
    run: makeRun(),
    expectedProjectCwd: mainDir,
  });
  assert.equal(dirtyRes.outcome, "hold");
  assert.equal(dirtyRes.reason, "dirty_worktree");

  // Commit the file -> now clean with 1 new commit
  await runGit(worktreeDir, ["add", "uncommitted.txt"]);
  await runGit(worktreeDir, ["commit", "-m", "feat: add change"]);
  const headSha = await runGit(worktreeDir, ["rev-parse", "HEAD"]);

  // 8. Positive: exact sample PR #58 (OPEN, BEHIND, CI passed, no reviewDecision)
  let ghCalls: string[][] = [];
  const matchedRes = await reconcileInterruptedGitRun({
    run: makeRun(),
    expectedProjectCwd: mainDir,
    exec: makeRealGitExec(async (args) => {
      ghCalls.push([...args]);
      if (args[1] === "list") {
        return {
          stdout: JSON.stringify([
            {
              number: 58,
              url: "https://github.com/poyokon/paseo-plus/pull/58",
              state: "OPEN",
              headRefName: branch,
              headRefOid: headSha,
              baseRefName: "main",
              mergeStateStatus: "BEHIND",
              isCrossRepository: false,
              headRepositoryOwner: { login: "poyokon" },
              headRepository: { name: "paseo-plus" },
              reviewDecision: null,
            },
          ]),
          stderr: "",
        };
      }
      return {
        stdout: JSON.stringify({
          statusCheckRollup: [
            { name: "typecheck", status: "COMPLETED", conclusion: "SUCCESS" },
            { name: "test", status: "COMPLETED", conclusion: "SUCCESS" },
          ],
        }),
        stderr: "",
      };
    }),
  });
  assert.equal(matchedRes.outcome, "matched_open_pr");
  assert.equal(matchedRes.evidence.prNumber, 58);
  assert.equal(matchedRes.evidence.headSha, headSha);
  assert.equal(matchedRes.evidence.baseSha, baseSha);
  assert.equal(matchedRes.evidence.targetBranch, "main");
  assert.equal(matchedRes.evidence.mergeStateStatus, "BEHIND");
  assert.equal(matchedRes.evidence.ciState, "passed");
  assert.equal(matchedRes.evidence.reviewDecision, null);
  assert.ok(matchedRes.evidence.gaps.some((g) => g.includes("submitBuild")));
  assert.ok(matchedRes.evidence.gaps.some((g) => g.includes("reviewer")));
  assert.ok(matchedRes.evidence.gaps.some((g) => g.includes("BEHIND")));
  assert.ok(matchedRes.evidence.gaps.some((g) => g.includes("尚未合并")));
  assert.deepEqual(matchedRes.evidence.changedFiles, ["uncommitted.txt"]);
  assert.equal(ghCalls.some((c) => c.includes("--repo") && c.includes("poyokon/paseo-plus")), true);

  // 9. CI query failure -> still matches PR with ciState="unknown" (never fabricates "passed")
  const ciFailRes = await reconcileInterruptedGitRun({
    run: makeRun(),
    expectedProjectCwd: mainDir,
    exec: makeRealGitExec(async (args) => {
      if (args[1] === "list") {
        return {
          stdout: JSON.stringify([
            {
              number: 58,
              url: "https://github.com/poyokon/paseo-plus/pull/58",
              state: "OPEN",
              headRefName: branch,
              headRefOid: headSha,
              baseRefName: "main",
              mergeStateStatus: "CLEAN",
              isCrossRepository: false,
              reviewDecision: "APPROVED",
            },
          ]),
          stderr: "",
        };
      }
      throw new Error("gh rate limited");
    }),
  });
  assert.equal(ciFailRes.outcome, "matched_open_pr");
  assert.equal(ciFailRes.evidence.ciState, "unknown");
  assert.ok(ciFailRes.evidence.gaps.some((g) => g.includes("CI 未确认通过")));

  // 10. Cross-repo fork PR / foreign URL ignored -> hold/commits_without_pr
  const forkRes = await reconcileInterruptedGitRun({
    run: makeRun(),
    expectedProjectCwd: mainDir,
    exec: makeRealGitExec(async () => ({
      stdout: JSON.stringify([
        {
          number: 99,
          url: "https://github.com/evil/paseo-plus/pull/99",
          state: "OPEN",
          headRefName: branch,
          headRefOid: headSha,
          baseRefName: "main",
          isCrossRepository: true,
        },
      ]),
      stderr: "",
    })),
  });
  assert.equal(forkRes.outcome, "hold");
  assert.equal(forkRes.reason, "commits_without_pr");

  // 11. Wrong headRefOid or target branch -> hold/pr_mismatch
  const headMismatchRes = await reconcileInterruptedGitRun({
    run: makeRun(),
    expectedProjectCwd: mainDir,
    exec: makeRealGitExec(async () => ({
      stdout: JSON.stringify([
        {
          number: 58,
          url: "https://github.com/poyokon/paseo-plus/pull/58",
          state: "OPEN",
          headRefName: branch,
          headRefOid: "0".repeat(40),
          baseRefName: "develop",
          isCrossRepository: false,
        },
      ]),
      stderr: "",
    })),
  });
  assert.equal(headMismatchRes.outcome, "hold");
  assert.equal(headMismatchRes.reason, "pr_mismatch");
  assert.match(headMismatchRes.summary, /HEAD 不一致.*目标分支不一致/);

  // 12. MERGED PR -> hold/pr_not_open (never fabricates merged!)
  const mergedPrRes = await reconcileInterruptedGitRun({
    run: makeRun(),
    expectedProjectCwd: mainDir,
    exec: makeRealGitExec(async () => ({
      stdout: JSON.stringify([
        {
          number: 58,
          url: "https://github.com/poyokon/paseo-plus/pull/58",
          state: "MERGED",
          headRefName: branch,
          headRefOid: headSha,
          baseRefName: "main",
          isCrossRepository: false,
        },
      ]),
      stderr: "",
    })),
  });
  assert.equal(mergedPrRes.outcome, "hold");
  assert.equal(mergedPrRes.reason, "pr_not_open");
  assert.match(mergedPrRes.summary, /MERGED/);

  // 13. Invalid JSON from gh -> hold/pr_query_failed
  const badJsonRes = await reconcileInterruptedGitRun({
    run: makeRun(),
    expectedProjectCwd: mainDir,
    exec: makeRealGitExec(async () => ({ stdout: "not-json{", stderr: "" })),
  });
  assert.equal(badJsonRes.outcome, "hold");
  assert.equal(badJsonRes.reason, "pr_query_failed");

  // 14. Timeout on hung gh -> hold/timeout without hanging
  const timeoutRes = await reconcileInterruptedGitRun({
    run: makeRun(),
    expectedProjectCwd: mainDir,
    timeoutMs: 40,
    exec: makeRealGitExec(async () => new Promise(() => {})),
  });
  assert.equal(timeoutRes.outcome, "hold");
  assert.equal(timeoutRes.reason, "timeout");

  // 15. Gitea remote -> hold/platform_unsupported
  await runGit(mainDir, ["remote", "set-url", "origin", "https://gitea.local/org/repo.git"]);
  const giteaRes = await reconcileInterruptedGitRun({
    run: makeRun(),
    expectedProjectCwd: mainDir,
  });
  assert.equal(giteaRes.outcome, "hold");
  assert.equal(giteaRes.reason, "platform_unsupported");
  await runGit(mainDir, ["remote", "set-url", "origin", "https://github.com/poyokon/paseo-plus.git"]);

  // 16. baseSha not ancestor of HEAD (orphan commit) -> hold/base_not_ancestor
  await runGit(worktreeDir, ["checkout", "--orphan", "temp-orphan"]);
  await runGit(worktreeDir, ["commit", "-m", "orphan"]);
  await runGit(worktreeDir, ["branch", "-f", branch, "HEAD"]);
  await runGit(worktreeDir, ["checkout", branch]);
  await runGit(worktreeDir, ["branch", "-D", "temp-orphan"]);
  const nonAncestorRes = await reconcileInterruptedGitRun({
    run: makeRun(),
    expectedProjectCwd: mainDir,
  });
  assert.equal(nonAncestorRes.outcome, "hold");
  assert.equal(nonAncestorRes.reason, "base_not_ancestor");
});

test("Gitea skipped and neutral checks cannot establish CI success", async () => {
  for (const [stdout, state, passedCount] of [
    ["docs  skipped", "pending", 0],
    ["lint  neutral", "pending", 0],
    ["docs  skipped\nlint  neutral", "pending", 0],
    ["docs  skipped\nbuild  pass\nlint  neutral", "passed", 1],
    ["docs  skipped\nbuild  fail", "failed", 0],
    ["build  pass\nlint  unknown", "pending", 1],
  ] as const) {
    const result = await checkPrCiStatus({
      platform: "gitea", cwd: ".", prNumber: 7, branch: "factory/checks",
      exec: async () => ({ stdout, stderr: "" }),
    });
    assert.deepEqual([result.state, result.passedCount], [state, passedCount], stdout);
  }
});

test("non-default target survives lost push and PR receipts without repeating remote writes", async (t) => {
  const { mainDir, worktreeDir, baseSha, branch } = await createRepoWithWorktree(t, "factory/replay");
  const ref = `refs/heads/${branch}`;
  const repo = { full_name: "org/app" };
  const pr = {
    number: 52, html_url: "https://github.com/org/app/pull/52", state: "open",
    base: { ref: "integration", repo }, head: { ref: branch, sha: baseSha, repo },
  };
  let intent: Parameters<NonNullable<Parameters<typeof openOrUpdatePr>[0]["onRemoteIntent"]>>[0] | undefined;
  let remoteTip = "";
  let remotePr: typeof pr | undefined;
  let pushes = 0;
  let creates = 0;
  const exec: DeliveryCommandRunner = async (command, args, cwd) => {
    if (command === "git" && args.includes("get-url")) return { stdout: "git@github.com:org/app.git", stderr: "" };
    if (command === "git" && args.includes("ls-remote")) {
      const remoteRef = args.at(-1);
      assert.notEqual(remoteRef, "HEAD", "must use the original non-default base");
      return { stdout: remoteRef === ref ? remoteTip : `${baseSha}\t${remoteRef}`, stderr: "" };
    }
    if (command === "git" && args.includes("push")) {
      const updated = intent?.step === "update";
      assert.equal(intent?.step, updated ? "update" : "push");
      assert.ok(args.includes(`--force-with-lease=${ref}:${updated ? baseSha : ""}`));
      pushes++;
      remoteTip = `${intent.headSha}\t${ref}`;
      if (updated && remotePr) remotePr = { ...remotePr, head: { ...remotePr.head, sha: intent.headSha } };
      throw new Error("push response lost");
    }
    if (command === "git") return { stdout: await runGit(cwd, args), stderr: "" };
    if (command === "gh" && args[0] === "api") return {
      stdout: JSON.stringify(args.at(-1)?.includes("?") ? (remotePr ? [remotePr] : []) : remotePr), stderr: "",
    };
    assert.deepEqual(args.slice(0, 2), ["pr", "create"]);
    assert.equal(args[args.indexOf("--base") + 1], "integration");
    assert.equal(intent?.step, "create");
    creates++;
    remotePr = pr;
    throw new Error("PR response lost");
  };
  const input = {
    run: { ...makeDeliverableRun(worktreeDir, branch, baseSha), projectId: "app" },
    projectCwd: mainDir, exec,
    onRemoteIntent: async (value: NonNullable<typeof intent>) => { intent = structuredClone(value); },
  };
  await assert.rejects(openOrUpdatePr({ ...input, targetBranch: "integration", onRemoteIntent: async () => {
    throw new Error("disk unavailable");
  } }), /disk unavailable/);
  assert.equal(pushes, 0);
  await assert.rejects(openOrUpdatePr({ ...input, targetBranch: "integration" }), /push response lost/);
  await assert.rejects(openOrUpdatePr({ ...input, remoteIntent: intent }), /PR response lost/);
  const recovered = await openOrUpdatePr({ ...input, remoteIntent: intent });
  assert.equal(recovered.prNumber, 52);
  assert.equal(recovered.targetBranch, "integration");
  await assert.rejects(openOrUpdatePr({ ...input, remoteIntent: intent, targetBranch: "main" }), /目标分支已变化/);
  remotePr = { ...pr, state: "closed" };
  await assert.rejects(openOrUpdatePr({ ...input, remoteIntent: intent }), /已关闭/);
  remotePr = undefined;
  await assert.rejects(openOrUpdatePr({ ...input, remoteIntent: intent }), /创建结果未确认/);
  assert.deepEqual({ pushes, creates }, { pushes: 1, creates: 1 });

  remotePr = pr;
  const priorPrDelivery = { ...recovered, targetBranch: "integration", prPlatform: "github" as const, worktreeCleaned: false };
  const legacy = {
    ...input,
    run: { ...input.run, prNumber: 52, prUrl: pr.html_url, prPlatform: "github" as const },
    mode: "push-pr" as const,
    recoverLegacyPr: true,
    priorPrDelivery,
  };
  await assert.rejects(deliverRun({ ...legacy, priorPrDelivery: { ...priorPrDelivery, targetBranch: null } }), /旧任务缺少/);
  remoteTip = `${"f".repeat(40)}\t${ref}`;
  await assert.rejects(deliverRun(legacy), /远端源分支 HEAD 已变化/);
  remoteTip = `${baseSha}\t${ref}`;
  const legacyReceipt = await deliverRun(legacy);
  assert.equal(legacyReceipt.targetBranch, "integration");
  assert.equal(legacyReceipt.commitSha, baseSha);
  assert.deepEqual({ pushes, creates }, { pushes: 1, creates: 1 });

  assert.ok(intent);
  intent = { ...intent, prNumber: recovered.prNumber!, requirementRevision: 1 };
  await writeFile(join(worktreeDir, "ci.txt"), "fixed");
  await runGit(worktreeDir, ["add", "ci.txt"]);
  await runGit(worktreeDir, ["commit", "-m", "fix: address CI failure"]);
  const head = await runGit(worktreeDir, ["rev-parse", "HEAD"]);
  await assert.rejects(openOrUpdatePr({ ...input, remoteIntent: intent }), /HEAD 已变化/);
  const proof = { app: { requirementRevision: 2, headSha: head, prNumber: 52, priorHeadSha: baseSha } };
  const reworked = {
    ...input,
    run: {
      ...input.run,
      requirementRevision: 2,
      build: { summary: "Fixed CI", changedFiles: ["ci.txt"], commitSha: head, commitEvidence: proof, at: NOW },
      review: { verdict: "approved" as const, summary: "Verified", blockers: [], advisories: [], unverified: [],
        commitSha: head, commitEvidence: proof, at: NOW },
    },
  };
  await assert.rejects(openOrUpdatePr({ ...reworked, remoteIntent: intent, run: {
    ...reworked.run, review: { ...reworked.run.review, commitEvidence: { web: proof.app } },
  } }), /HEAD 已变化/);
  await assert.rejects(openOrUpdatePr({ ...reworked, remoteIntent: intent, run: {
    ...reworked.run, requirementRevision: 3,
  } }), /HEAD 已变化/);
  await assert.rejects(openOrUpdatePr({ ...reworked, remoteIntent: intent }), /push response lost/);
  const updated = await openOrUpdatePr({ ...reworked, remoteIntent: intent });
  assert.equal(updated.prNumber, recovered.prNumber);
  assert.equal(updated.commitSha, head);
  assert.deepEqual({ pushes, creates }, { pushes: 2, creates: 1 });
});

test("reviewed PR updates use each repository's evidence and leave an unchanged repository alone", async (t) => {
  const repos = await Promise.all(["api", "web"].map(async (projectId, index) => {
    const local = await createRepoWithWorktree(t, `factory/${projectId}`);
    const prNumber = 70 + index;
    const slug = `org/${projectId}`;
    const prUrl = `https://github.com/${slug}/pull/${prNumber}`;
    const targetBranch = `integration-${projectId}`;
    const ref = `refs/heads/${local.branch}`;
    let remoteHead = local.baseSha;
    let pushes = 0;
    let failPush = false;
    const run = { ...makeDeliverableRun(local.worktreeDir, local.branch, local.baseSha),
      projectId, prNumber, prUrl, prPlatform: "github" as const };
    let intent: import("../../shared/factory").FactoryRemoteDeliveryIntent = {
      projectId, prNumber, cwd: run.cwd, workspaceId: run.workspaceId,
      branch: local.branch, baseSha: local.baseSha, projectCwd: local.mainDir, targetBranch,
      headSha: remoteHead, step: "create", requirementRevision: 1, host: "github.com", slug, platform: "github",
    };
    const exec: DeliveryCommandRunner = async (command, args, cwd) => {
      if (command === "git" && args.includes("get-url")) return { stdout: `https://github.com/${slug}.git`, stderr: "" };
      if (command === "git" && args.includes("ls-remote")) return { stdout: `${remoteHead}\t${ref}`, stderr: "" };
      if (command === "git" && args.includes("push")) {
        assert.ok(args.includes(`--force-with-lease=${ref}:${remoteHead}`));
        assert.equal(intent.step, "update");
        if (failPush) {
          failPush = false;
          throw new Error("simulated push failure");
        }
        remoteHead = intent.headSha;
        pushes++;
        return { stdout: "", stderr: "" };
      }
      if (command === "git") return { stdout: await runGit(cwd, args), stderr: "" };
      assert.equal(args.at(-1), `repos/${slug}/pulls/${prNumber}`);
      const repo = { full_name: slug };
      return { stdout: JSON.stringify({ html_url: prUrl, number: prNumber, state: "open",
        head: { sha: remoteHead, ref: local.branch, repo }, base: { ref: targetBranch, repo } }), stderr: "" };
    };
    return {
      projectId,
      readPushes: () => pushes,
      failNextPush: () => { failPush = true; },
      async commit(content: string) {
        await writeFile(join(local.worktreeDir, "change.txt"), content);
        await runGit(local.worktreeDir, ["add", "change.txt"]);
        await runGit(local.worktreeDir, ["commit", "-m", "fix: update worktree"]);
      },
      async evidence(requirementRevision: number) {
        return { requirementRevision, prNumber, priorHeadSha: remoteHead,
          headSha: await runGit(local.worktreeDir, ["rev-parse", "HEAD"]) };
      },
      async deliver(requirementRevision: number, commitEvidence: import("../../shared/factory").FactoryCommitEvidence) {
        const result = await openOrUpdatePr({ run: { ...run, requirementRevision,
          build: { summary: "Built", changedFiles: ["change.txt"], commitSha: null, commitEvidence, at: NOW },
          review: { verdict: "approved", summary: "Reviewed", blockers: [], advisories: [], unverified: [],
            commitSha: null, commitEvidence, at: NOW },
        }, remoteIntent: intent, exec, onRemoteIntent: async (saved) => { intent = saved; } });
        intent = { ...intent, step: "create", previousHeadSha: undefined };
        return result;
      },
    };
  }));
  const [api, web] = repos as [typeof repos[number], typeof repos[number]];
  await Promise.all([api.commit("api v2"), web.commit("web v2")]);
  const first = { api: await api.evidence(2), web: await web.evidence(2) };
  assert.notEqual(first.api.headSha, first.web.headSha);
  await assert.rejects(api.deliver(2, { ...first, api: { ...first.api, headSha: first.web.headSha } }), /HEAD 已变化/);
  const [apiResult, webResult] = await Promise.all([api.deliver(2, first), web.deliver(2, first)]);
  assert.equal(apiResult.commitSha, first.api.headSha);
  assert.equal(webResult.commitSha, first.web.headSha);

  await api.commit("api v3");
  const second = { api: await api.evidence(3) };
  await Promise.all([api.deliver(3, second), web.deliver(3, second)]);
  assert.deepEqual(repos.map((repo) => repo.readPushes()), [2, 1]);

  await api.commit("api v4");
  api.failNextPush();
  await assert.rejects(api.deliver(4, { api: await api.evidence(4) }), /simulated push failure/);
  await api.commit("api v5");
  const latest = await api.evidence(5);
  await assert.rejects(api.deliver(5, { api: { ...latest, requirementRevision: 4 } }), /精确构建与复核证据/);
  assert.equal((await api.deliver(5, { api: latest })).commitSha, latest.headSha);
  assert.deepEqual(repos.map((repo) => repo.readPushes()), [3, 1]);
});

test("reconcileRemoteDelivery classifies head SHA drift as RemoteDeliveryDriftError without relaxing other checks", async () => {
  const expectedSha = "49376d0a" + "1".repeat(32);
  const actualSha = "7e611764" + "2".repeat(32);
  const priorSha = "12345678" + "3".repeat(32);
  const mergeSha = "9abcdef0" + "4".repeat(32);
  const intent: import("../../shared/factory").FactoryRemoteDeliveryIntent = {
    projectId: "api",
    workspaceId: "ws-api",
    cwd: "/tmp/ws-api",
    projectCwd: "/tmp/repo-api",
    branch: "factory/api",
    baseSha: "a".repeat(40),
    targetBranch: "main",
    headSha: expectedSha,
    step: "create",
    requirementRevision: 1,
    platform: "github",
    host: "github.com",
    slug: "org/api",
    prNumber: 99,
  };
  const validPr = () => ({
    number: 99,
    html_url: "https://github.com/org/api/pull/99",
    state: "open",
    merged: false,
    merged_at: null,
    merge_commit_sha: null,
    head: { ref: "factory/api", sha: expectedSha, repo: { full_name: "org/api" } },
    base: { ref: "main", sha: "a".repeat(40), repo: { full_name: "org/api" } },
  });
  const makeExec = (pr: unknown, tip = `${expectedSha}\trefs/heads/factory/api`): DeliveryCommandRunner =>
    async (command, args) => {
      if (command === "git" && args.includes("get-url")) {
        return { stdout: "https://github.com/org/api.git", stderr: "" };
      }
      if (command === "git" && args.includes("ls-remote")) {
        return { stdout: tip, stderr: "" };
      }
      assert.equal(command, "gh");
      return { stdout: JSON.stringify(pr), stderr: "" };
    };

  await assert.rejects(
    reconcileRemoteDelivery(intent, makeExec({ ...validPr(), head: { ...validPr().head, sha: actualSha } })),
    (error: unknown) => {
      assert.ok(error instanceof RemoteDeliveryDriftError);
      assert.equal(error.code, "REMOTE_HEAD_DRIFT");
      assert.equal(error.prNumber, 99);
      assert.equal(error.expectedHeadSha, expectedSha);
      assert.equal(error.actualHeadSha, actualSha);
      assert.match(error.message, /提交无法核实/);
      assert.match(error.message, /#99/);
      assert.match(error.message, /49376d0a/);
      assert.match(error.message, /7e611764/);
      return true;
    },
  );

  await assert.rejects(
    reconcileRemoteDelivery(intent, makeExec({ ...validPr(), head: { ...validPr().head, sha: undefined } })),
    (error: unknown) => {
      assert.ok(error instanceof RemoteDeliveryDriftError);
      assert.equal(error.actualHeadSha, undefined);
      assert.match(error.message, /提交无法核实/);
      assert.match(error.message, /未知/);
      return true;
    },
  );

  await assert.rejects(
    reconcileRemoteDelivery(
      intent,
      makeExec({
        ...validPr(),
        state: "closed",
        merged: true,
        merged_at: NOW,
        merge_commit_sha: mergeSha,
        head: { ...validPr().head, sha: actualSha },
      }),
    ),
    (error: unknown) => {
      assert.ok(error instanceof RemoteDeliveryDriftError);
      assert.equal(error.code, "REMOTE_HEAD_DRIFT");
      return true;
    },
  );

  const prevResult = await reconcileRemoteDelivery(
    { ...intent, step: "update", previousHeadSha: priorSha },
    makeExec({ ...validPr(), head: { ...validPr().head, sha: priorSha } }, `${priorSha}\trefs/heads/factory/api`),
  );
  assert.equal(prevResult?.previousHead, true);

  const nonDriftPrChecks: Array<[string, unknown]> = [
    ["null PR", null],
    ["number mismatch", { ...validPr(), number: 100 }],
    ["url mismatch", { ...validPr(), html_url: "https://github.com/org/other/pull/99" }],
    ["head repo mismatch", { ...validPr(), head: { ...validPr().head, repo: { full_name: "fork/api" } } }],
    ["base repo mismatch", { ...validPr(), base: { ...validPr().base, repo: { full_name: "fork/api" } } }],
    ["head ref mismatch", { ...validPr(), head: { ...validPr().head, ref: "factory/other" } }],
    ["base ref mismatch", { ...validPr(), base: { ...validPr().base, ref: "develop" } }],
  ];
  for (const [label, badPr] of nonDriftPrChecks) {
    await assert.rejects(
      reconcileRemoteDelivery(intent, makeExec(badPr)),
      (error: unknown) => {
        assert.equal(error instanceof RemoteDeliveryDriftError, false, label);
        assert.match((error as Error).message, /^已有 PR 的仓库、源分支、目标或提交无法核实，请人工核对$/, label);
        return true;
      },
    );
  }

  await assert.rejects(
    reconcileRemoteDelivery(intent, makeExec({ ...validPr(), state: "closed", merged: false })),
    (error: unknown) => {
      assert.equal(error instanceof RemoteDeliveryDriftError, false);
      assert.match((error as Error).message, /已关闭或合并证据不足/);
      return true;
    },
  );

  await assert.rejects(
    reconcileRemoteDelivery(intent, makeExec({ ...validPr(), state: "closed", merged: true, merge_commit_sha: null })),
    (error: unknown) => {
      assert.equal(error instanceof RemoteDeliveryDriftError, false);
      assert.match((error as Error).message, /已关闭或合并证据不足/);
      return true;
    },
  );

  await assert.rejects(
    reconcileRemoteDelivery(intent, makeExec(validPr(), `${actualSha}\trefs/heads/factory/api`)),
    (error: unknown) => {
      assert.equal(error instanceof RemoteDeliveryDriftError, false);
      assert.match((error as Error).message, /远端源分支 HEAD 已变化/);
      return true;
    },
  );
});

test("inspectRemotePr verifies identity and ls-remote while allowing head SHA drift and reading merged/closed states", async () => {
  const expectedSha = "49376d0a" + "1".repeat(32);
  const driftedSha = "7e611764" + "2".repeat(32);
  const mergeSha = "9abcdef0" + "4".repeat(32);
  const intent: import("../../shared/factory").FactoryRemoteDeliveryIntent = {
    projectId: "api",
    workspaceId: "ws-api",
    cwd: "/tmp/ws-api",
    projectCwd: "/tmp/repo-api",
    branch: "factory/api",
    baseSha: "a".repeat(40),
    targetBranch: "main",
    headSha: expectedSha,
    step: "create",
    requirementRevision: 1,
    platform: "github",
    host: "github.com",
    slug: "org/api",
    prNumber: 99,
  };
  const basePr = () => ({
    number: 99,
    html_url: "https://github.com/org/api/pull/99",
    state: "open",
    merged: false,
    merged_at: null,
    merge_commit_sha: null,
    head: { ref: "factory/api", sha: driftedSha, repo: { full_name: "org/api" } },
    base: { ref: "main", sha: "a".repeat(40), repo: { full_name: "org/api" } },
  });
  const makeExec = (pr: unknown, tip = `${driftedSha}\trefs/heads/factory/api`): DeliveryCommandRunner =>
    async (command, args) => {
      if (command === "git" && args.includes("get-url")) {
        return { stdout: "https://github.com/org/api.git", stderr: "" };
      }
      if (command === "git" && args.includes("ls-remote")) {
        return { stdout: tip, stderr: "" };
      }
      return { stdout: JSON.stringify(pr), stderr: "" };
    };

  const openDrifted = await inspectRemotePr(intent, makeExec(basePr()));
  assert.deepEqual(openDrifted, {
    prUrl: "https://github.com/org/api/pull/99",
    prNumber: 99,
    state: "open",
    merged: false,
    headSha: driftedSha,
    mergeCommitSha: undefined,
    tipSha: driftedSha,
  });

  await assert.rejects(
    inspectRemotePr(intent, makeExec(basePr(), `${expectedSha}\trefs/heads/factory/api`)),
    /远端源分支 HEAD 已变化/,
  );

  await assert.rejects(
    inspectRemotePr({ ...intent, prNumber: undefined }, makeExec(basePr())),
    /缺少远端 PR 编号/,
  );

  await assert.rejects(
    inspectRemotePr(intent, makeExec({ ...basePr(), head: { ...basePr().head, repo: { full_name: "fork/api" } } })),
    /无法核实/,
  );
  await assert.rejects(
    inspectRemotePr(intent, makeExec({ ...basePr(), base: { ...basePr().base, ref: "develop" } })),
    /无法核实/,
  );
  await assert.rejects(
    inspectRemotePr(intent, makeExec({ ...basePr(), html_url: "https://github.com/org/other/pull/99" })),
    /无法核实/,
  );

  const mergedPr = await inspectRemotePr(
    intent,
    makeExec({ ...basePr(), state: "closed", merged: true, merge_commit_sha: mergeSha }),
  );
  assert.equal(mergedPr.state, "closed");
  assert.equal(mergedPr.merged, true);
  assert.equal(mergedPr.headSha, driftedSha);
  assert.equal(mergedPr.mergeCommitSha, mergeSha);
  assert.equal(mergedPr.tipSha, undefined);

  const closedPr = await inspectRemotePr(
    intent,
    makeExec({ ...basePr(), state: "closed", merged: false, merge_commit_sha: null }),
  );
  assert.equal(closedPr.state, "closed");
  assert.equal(closedPr.merged, false);
  assert.equal(closedPr.mergeCommitSha, undefined);

  const invalidShaClosed = await inspectRemotePr(
    intent,
    makeExec({ ...basePr(), state: "closed", merged: false, head: { ...basePr().head, sha: "not-a-sha" } }),
  );
  assert.equal(invalidShaClosed.headSha, undefined);

  assert.equal(
    await isCommitAncestor("/tmp", "--flag", async () => assert.fail("must not exec git for non-SHA input")),
    false,
  );
});

test("checkMergedLocalBranch deletes the exact mixed-case SHA once the worktree is gone", async (t) => {
  const { mainDir, worktreeDir, baseSha, branch } = await createRepoWithWorktree(t);
  const input = {
    projectCwd: mainDir, branch, targetBranch: "main", expectedHeadSha: baseSha.toUpperCase(), worktreeCwd: worktreeDir,
  };
  assert.equal((await checkMergedLocalBranch(input, true)).localBranchDeleted, false);
  await runGit(mainDir, ["worktree", "remove", worktreeDir]);
  assert.equal((await checkMergedLocalBranch(input, true)).localBranchDeleted, true);
  const absent = await checkMergedLocalBranch(input, true);
  assert.equal(absent.localBranchDeleted, false);
  assert.equal(absent.localBranchRetained, false);
});

test("inspectRemotePrStatus returns structured states without throwing and skips pagination", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "factory-pr-status-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const headSha = "a".repeat(40);
  const driftedSha = "2".repeat(40);
  const mergeSha = "3".repeat(40);
  const endpoints: string[] = [];
  const makeExec = (payload: Record<string, unknown> | Error): DeliveryCommandRunner => async (command, args) => {
    if (command === "git" && args.includes("get-url")) {
      return { stdout: "https://github.com/org/repo.git", stderr: "" };
    }
    if (command === "gh" || command === "gt") {
      endpoints.push(args[args.length - 1] ?? "");
      if (payload instanceof Error) throw payload;
      return { stdout: JSON.stringify(payload), stderr: "" };
    }
    throw new Error(`unexpected command: ${command} ${args.join(" ")}`);
  };
  const base = () => ({
    number: 79,
    html_url: "https://github.com/org/repo/pull/79",
    state: "open",
    draft: false,
    merged: false,
    merge_commit_sha: null,
    head: { ref: "factory/1-4", sha: headSha, repo: { full_name: "org/repo" } },
    base: { ref: "main", repo: { full_name: "org/repo" } },
  });

  const missingDir = await inspectRemotePrStatus({ projectId: "p1", prNumber: 79, cwd: join(dir, "nope") }, makeExec(base()));
  assert.equal(missingDir.ok, false);
  assert.equal(missingDir.status, "unavailable");

  const draft = await inspectRemotePrStatus(
    { projectId: "p1", prNumber: 79, branch: "factory/1-4", cwd: dir },
    makeExec({ ...base(), draft: true }),
  );
  assert.equal(draft.ok, true);
  assert.equal(draft.status, "draft");
  assert.deepEqual(endpoints, ["repos/org/repo/pulls/79"]);

  const mergedNoSha = await inspectRemotePrStatus(
    { projectId: "p1", prNumber: 79, branch: "factory/1-4", cwd: dir },
    makeExec({ ...base(), state: "closed", merged: true, merge_commit_sha: null }),
  );
  assert.equal(mergedNoSha.ok, false);
  assert.equal(mergedNoSha.status, "unavailable");

  for (const [sha, mismatch] of [[headSha, false], ["", true]] as const) {
    const result = await inspectRemotePrStatus(
      { projectId: "p1", prNumber: 79, expectedHeadSha: headSha.toUpperCase(), cwd: dir },
      makeExec({ ...base(), state: "closed", merged: true, merge_commit_sha: mergeSha, head: { ...base().head, sha } }),
    );
    assert.ok(result.ok);
    assert.equal(result.headShaMismatch, mismatch);
  }

  const mergedDrifted = await inspectRemotePrStatus(
    { projectId: "p1", prNumber: 79, branch: "factory/1-4", expectedHeadSha: headSha, cwd: dir },
    makeExec({ ...base(), state: "closed", merged: true, merge_commit_sha: mergeSha, head: { ...base().head, sha: driftedSha } }),
  );
  assert.equal(mergedDrifted.ok, true);
  assert.equal(mergedDrifted.status, "merged");
  assert.equal(mergedDrifted.headShaMismatch, true);
  assert.equal(mergedDrifted.mergeCommitSha, mergeSha);

  const closed = await inspectRemotePrStatus(
    { projectId: "p1", prNumber: 79, branch: "factory/1-4", cwd: dir },
    makeExec({ ...base(), state: "closed", merged: false }),
  );
  assert.equal(closed.ok, true);
  assert.equal(closed.status, "closed_unmerged");

  const mismatch = await inspectRemotePrStatus(
    { projectId: "p1", prNumber: 79, branch: "factory/other", cwd: dir },
    makeExec(base()),
  );
  assert.equal(mismatch.ok, false);
  assert.equal(mismatch.status, "mismatch");

  const offline = await inspectRemotePrStatus(
    { projectId: "p1", prNumber: 79, cwd: dir },
    makeExec(new Error("ENOTFOUND")),
  );
  assert.equal(offline.ok, false);
  assert.equal(offline.status, "unavailable");
});
