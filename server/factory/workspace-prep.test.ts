import assert from "node:assert/strict";
import { WorkspaceCreateRequestSchema } from "@getpaseo/protocol/messages";
import { execFile } from "node:child_process";
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { promisify } from "node:util";
import type {
  PaseoApi,
  PaseoProject,
  PaseoWorkspace,
  PaseoWorkspaceArchiveResult,
  PaseoWorkspaceCreateOptions,
  WorkspacePrepHandle,
  WorkspacePrepPaseoApi,
} from "./workspace-prep";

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
  archiveOwnedInvestigationWorkspace,
  buildFactoryBranchName,
  cleanupPreparedWorktree,
  detectVerificationCommands,
  FACTORY_WORKSPACE_OWNER_KEY,
  prepareInvestigationWorkspace,
  prepareProjectWorktree,
  probeFactoryTarget,
  verifyFactoryWorkspace,
  verifyIsolatedWorktree,
  warmupWorktreeDependencies,
  WorkspacePrepError,
} = await import("./workspace-prep");
const { FACTORY_RUN_LABEL } = await import("../../shared/factory");

const execFileAsync = promisify(execFile);

const tempRoots: string[] = [];

after(async () => {
  await Promise.all(
    tempRoots.map((dir) => rm(dir, { recursive: true, force: true }).catch(() => undefined)),
  );
  loader.deregister();
});

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}

async function git(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", args, {
    cwd,
    env: {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      GIT_AUTHOR_NAME: "Factory Test",
      GIT_AUTHOR_EMAIL: "factory-test@example.invalid",
      GIT_COMMITTER_NAME: "Factory Test",
      GIT_COMMITTER_EMAIL: "factory-test@example.invalid",
      GIT_TERMINAL_PROMPT: "0",
    },
    timeout: 10_000,
  });
  return stdout.trim();
}

async function createGitRepo(
  files: Record<string, string> = { "README.md": "# demo\n" },
  initialBranch = "main",
): Promise<string> {
  const dir = await makeTempDir("factory-repo-");
  await git(dir, "init", "-b", initialBranch);
  for (const [relPath, content] of Object.entries(files)) {
    const abs = join(dir, relPath);
    await mkdir(join(abs, ".."), { recursive: true });
    await writeFile(abs, content, "utf8");
  }
  await git(dir, "add", "-A");
  await git(dir, "commit", "-m", "chore: initial commit");
  return realpath(dir);
}

function makeProject(overrides: Partial<PaseoProject> & Pick<PaseoProject, "projectId" | "projectRootPath">): PaseoProject {
  return {
    projectDisplayName: overrides.projectDisplayName ?? "Demo Project",
    projectKind: overrides.projectKind ?? "git",
    ...overrides,
  };
}

function makeWorkspace(overrides: Partial<PaseoWorkspace> & Pick<PaseoWorkspace, "id" | "projectId" | "projectRootPath">): PaseoWorkspace {
  return {
    projectDisplayName: overrides.projectDisplayName ?? "Demo Project",
    projectKind: overrides.projectKind ?? "git",
    workspaceKind: overrides.workspaceKind ?? "worktree",
    workspaceDirectory: overrides.workspaceDirectory ?? overrides.projectRootPath,
    name: overrides.name ?? overrides.id,
    archivingAt: overrides.archivingAt ?? null,
    status: overrides.status ?? "done",
    statusEnteredAt: overrides.statusEnteredAt ?? null,
    activityAt: overrides.activityAt ?? null,
    scripts: overrides.scripts ?? [],
    gitRuntime: overrides.gitRuntime ?? null,
    githubRuntime: overrides.githubRuntime ?? null,
    ...overrides,
  };
}

function makeHandle(
  workspace: PaseoWorkspace,
  options?: {
    onRefresh?: () => Promise<PaseoWorkspace | null>;
    onArchive?: () => Promise<PaseoWorkspaceArchiveResult>;
    onSetLabel?: (name: string, opts: { assigned: boolean }) => Promise<{ labels: string[] }>;
  },
): WorkspacePrepHandle {
  let currentWorkspace: PaseoWorkspace | null = workspace;
  return {
    id: workspace.id,
    get projectId() {
      return currentWorkspace?.projectId ?? null;
    },
    get directory() {
      return currentWorkspace?.workspaceDirectory ?? null;
    },
    get name() {
      return currentWorkspace?.name ?? null;
    },
    get metadata() {
      return currentWorkspace?.metadata ?? null;
    },
    current() {
      return currentWorkspace;
    },
    async refresh() {
      if (options?.onRefresh) {
        currentWorkspace = await options.onRefresh();
      }
      return currentWorkspace;
    },
    ...(options?.onSetLabel
      ? {
          setLabel(name: string, labelOptions: { assigned: boolean }) {
            return options.onSetLabel!(name, labelOptions);
          },
        }
      : {}),
    async archive() {
      if (options?.onArchive) {
        return options.onArchive();
      }
      return {
        requestId: "req-archive",
        workspaceId: workspace.id,
        archivedAt: new Date().toISOString(),
        error: null,
      };
    },
  };
}

describe("workspace-prep type compatibility", () => {
  test("real PaseoApi is structurally assignable to WorkspacePrepPaseoApi", () => {
    const check = (api: PaseoApi): WorkspacePrepPaseoApi => api;
    assert.equal(typeof check, "function");
  });
});

describe("buildFactoryBranchName", () => {
  test("generates clean slugged factory branch names", () => {
    const res = buildFactoryBranchName("Add OAuth2 Login & Refresh!", "Ab12Cd34");
    assert.equal(res.shortId, "ab12cd34");
    assert.equal(res.worktreeSlug, "add-oauth2-login-refresh-ab12cd34");
    assert.equal(res.branchName, "factory/add-oauth2-login-refresh-ab12cd34");
  });

  test("falls back cleanly for non-ASCII titles", () => {
    const res = buildFactoryBranchName("修复软件工厂工作区隔离问题", "deadbeef");
    assert.equal(res.worktreeSlug, "task-deadbeef");
    assert.equal(res.branchName, "factory/task-deadbeef");
  });
});

describe("prepareProjectWorktree", () => {
  test("creates an isolated worktree, warms up node_modules, and detects verification commands", async () => {
    const lockContent = JSON.stringify({ name: "demo", lockfileVersion: 3 }, null, 2);
    const pkgContent = JSON.stringify(
      {
        name: "demo",
        scripts: {
          typecheck: "tsc --noEmit",
          test: "node --test",
          check: "npm run typecheck && npm test",
        },
      },
      null,
      2,
    );
    const repoDir = await createGitRepo({
      "package.json": pkgContent,
      "package-lock.json": lockContent,
      ".gitignore": "node_modules/\n",
    });
    await mkdir(join(repoDir, "node_modules", "fake-pkg"), { recursive: true });
    await writeFile(join(repoDir, "node_modules", "fake-pkg", "index.js"), "module.exports = 42;\n", "utf8");

    const worktreeParent = await makeTempDir("factory-wt-");
    const workspaces = new Map<string, PaseoWorkspace>();
    const capturedCreates: PaseoWorkspaceCreateOptions[] = [];
    const labelCalls: Array<{ name: string; assigned: boolean }> = [];
    const archivedIds: string[] = [];

    const paseo: WorkspacePrepPaseoApi = {
      projects: {
        async list() {
          return {
            requestId: "req-projects",
            projects: [
              makeProject({
                projectId: "proj-1",
                projectDisplayName: "Demo Repo",
                projectRootPath: repoDir,
                projectKind: "git",
              }),
            ],
          };
        },
      },
      workspaces: {
        async list() {
          return { entries: [...workspaces.values()] };
        },
        async create(options) {
          assert.ok(options.workspaceId);
          WorkspaceCreateRequestSchema.parse({ ...options, type: "workspace.create.request", requestId: "test" });
          capturedCreates.push(options);
          assert.equal(options.source.kind, "worktree");
          const branchName = options.source.branchName!;
          const wtDir = join(worktreeParent, options.source.worktreeSlug ?? "wt-1");
          await git(repoDir, "worktree", "add", "-b", branchName, wtDir, options.source.baseBranch ?? "HEAD");
          const canonicalWtDir = await realpath(wtDir);
          const ws = makeWorkspace({
            id: options.workspaceId!,
            projectId: "proj-1",
            projectDisplayName: "Demo Repo",
            projectRootPath: repoDir,
            workspaceDirectory: canonicalWtDir,
            workspaceKind: "worktree",
            name: options.source.worktreeSlug ?? "wt-1",
            title: options.title ?? null,
            worktreeSlug: options.source.worktreeSlug,
            metadata: options.metadata,
            gitRuntime: { currentBranch: branchName, isPaseoOwnedWorktree: true },
          });
          workspaces.set(ws.id, ws);
          return makeHandle(ws, {
            onSetLabel: async (name, opts) => {
              labelCalls.push({ name, assigned: opts.assigned });
              return { labels: opts.assigned ? [name] : [] };
            },
          });
        },
        ref(workspace) {
          const id = typeof workspace === "string" ? workspace : workspace.id;
          const ws = workspaces.get(id);
          return makeHandle(
            ws ?? makeWorkspace({ id, projectId: "proj-1", projectRootPath: repoDir }),
            { onRefresh: async () => workspaces.get(id) ?? null },
          );
        },
        async archive(workspace) {
          const id = typeof workspace === "string" ? workspace : workspace.id;
          archivedIds.push(id);
          workspaces.delete(id);
          return { requestId: "req-arch", workspaceId: id, archivedAt: new Date().toISOString(), error: null };
        },
      },
    };

    const prepared = await prepareProjectWorktree({
      projectId: "proj-1",
      title: "Fix Payment Retry",
      paseo,
      runId: "run12345",
    });

    assert.equal(capturedCreates.length, 1);
    assert.equal(capturedCreates[0]!.title, "工厂｜Fix Payment Retry");
    const createdSource = capturedCreates[0]!.source;
    assert.equal(createdSource.kind, "worktree");
    assert.equal(createdSource.action, "branch-off");
    assert.equal(createdSource.projectId, "proj-1");
    assert.equal(createdSource.cwd, repoDir);
    assert.equal(prepared.projectId, "proj-1");
    assert.equal(prepared.projectName, "Demo Repo");
    assert.equal(prepared.projectCwd, repoDir);
    assert.ok(prepared.workspaceId);
    assert.equal(prepared.workspaceId, capturedCreates[0]!.workspaceId);
    assert.equal(capturedCreates[0]!.metadata?.["paseo-plus.factory.runId"], "run12345");
    const target = { ...prepared, worktreeIsolated: true };
    assert.equal(await verifyFactoryWorkspace(paseo, target, "run12345", prepared.ownershipToken), "owned");
    await assert.rejects(verifyFactoryWorkspace(paseo, target, "other-run"), /任务归属/);
    await assert.rejects(verifyFactoryWorkspace(paseo, target, "run12345", "other-owner"), /任务归属/);
    assert.equal(prepared.workspaceName, "工厂｜Fix Payment Retry");
    assert.equal(prepared.workspaceLabel, "软件工厂");
    assert.deepEqual(labelCalls, [{ name: "软件工厂", assigned: true }]);
    assert.notEqual(prepared.cwd, repoDir);
    assert.equal(prepared.branch, "factory/fix-payment-retry-run12345");
    assert.equal(prepared.baseSha, await git(repoDir, "rev-parse", "HEAD"));
    assert.deepEqual(prepared.verificationCommands, ["npm run check", "npm run typecheck", "npm test"]);
    assert.equal(prepared.warmup.status, "linked");
    assert.equal(prepared.warmup.lockfile, "package-lock.json");

    const nmStat = await lstat(join(prepared.cwd, "node_modules"));
    assert.equal(nmStat.isSymbolicLink(), true);
    assert.equal(await realpath(join(prepared.cwd, "node_modules")), await realpath(join(repoDir, "node_modules")));
    assert.equal(await readFile(join(prepared.cwd, "package-lock.json"), "utf8"), lockContent);
    assert.equal(await readFile(join(prepared.cwd, "package.json"), "utf8"), pkgContent);
    assert.deepEqual(archivedIds, []);
  });

  test("respects custom workspaceLabel, skips labeling when empty, avoids double title prefix, and ignores setLabel failures without compensating", async () => {
    const repoDir = await createGitRepo({ "README.md": "hello\n" });
    const worktreeParent = await makeTempDir("paseo-wt-labels-");
    const createdTitles: Array<string | undefined> = [];
    const labelCalls: Array<{ id: string; name: string; assigned: boolean }> = [];
    const archivedIds: string[] = [];
    let shouldFailLabel = false;

    const paseo: WorkspacePrepPaseoApi = {
      projects: {
        async list() {
          return {
            requestId: "req-projects",
            projects: [
              makeProject({
                projectId: "proj-1",
                projectDisplayName: "Demo Repo",
                projectRootPath: repoDir,
                projectKind: "git",
              }),
            ],
          };
        },
      },
      workspaces: {
        async create(options) {
          createdTitles.push(options.title);
          assert.equal(options.source.kind, "worktree");
          const id = options.workspaceId!;
          const wtDir = join(worktreeParent, options.source.worktreeSlug ?? id);
          await git(repoDir, "worktree", "add", "-b", options.source.branchName!, wtDir, "HEAD");
          const ws = makeWorkspace({
            id,
            projectId: "proj-1",
            projectDisplayName: "Demo Repo",
            projectRootPath: repoDir,
            workspaceDirectory: await realpath(wtDir),
            workspaceKind: "worktree",
            name: options.source.worktreeSlug ?? id,
            title: options.title ?? null,
            worktreeSlug: options.source.worktreeSlug,
            metadata: options.metadata,
            gitRuntime: { currentBranch: options.source.branchName!, isPaseoOwnedWorktree: true },
          });
          return makeHandle(ws, {
            onSetLabel: async (name, opts) => {
              labelCalls.push({ id, name, assigned: opts.assigned });
              if (shouldFailLabel) {
                throw new Error("Update the host to assign workspace labels.");
              }
              return { labels: [name] };
            },
          });
        },
        ref(workspace) {
          const id = typeof workspace === "string" ? workspace : workspace.id;
          return makeHandle(makeWorkspace({ id, projectId: "proj-1", projectRootPath: repoDir }));
        },
        async archive(workspace) {
          const id = typeof workspace === "string" ? workspace : workspace.id;
          archivedIds.push(id);
          return { requestId: "req-arch", workspaceId: id, archivedAt: new Date().toISOString(), error: null };
        },
      },
    };

    const custom = await prepareProjectWorktree({
      projectId: "proj-1",
      title: "工厂｜Already Prefixed",
      paseo,
      runId: "runlabel1",
      skipWarmup: true,
      workspaceLabel: "  自动流水线  ",
    });
    assert.equal(custom.workspaceName, "工厂｜Already Prefixed");
    assert.equal(custom.workspaceLabel, "自动流水线");

    const disabled = await prepareProjectWorktree({
      projectId: "proj-1",
      title: "No Label Task",
      paseo,
      runId: "runlabel2",
      skipWarmup: true,
      workspaceLabel: "",
    });
    assert.equal(disabled.workspaceName, "工厂｜No Label Task");
    assert.equal(disabled.workspaceLabel, null);

    shouldFailLabel = true;
    const unsupportedHost = await prepareProjectWorktree({
      projectId: "proj-1",
      title: "Legacy Host Task",
      paseo,
      runId: "runlabel3",
      skipWarmup: true,
      workspaceLabel: "软件工厂",
    });
    assert.equal(unsupportedHost.workspaceName, "工厂｜Legacy Host Task");
    assert.equal(unsupportedHost.workspaceLabel, null);

    assert.deepEqual(createdTitles, ["工厂｜Already Prefixed", "工厂｜No Label Task", "工厂｜Legacy Host Task"]);
    assert.deepEqual(labelCalls, [
      { id: custom.workspaceId, name: "自动流水线", assigned: true },
      { id: unsupportedHost.workspaceId, name: "软件工厂", assigned: true },
    ]);
    assert.deepEqual(archivedIds, []);
  });

  test("supports explicit baseBranch and resolves commit from that branch", async () => {
    const repoDir = await createGitRepo({ "README.md": "main\n" });
    await git(repoDir, "checkout", "-b", "release/next");
    await writeFile(join(repoDir, "release.txt"), "next\n", "utf8");
    await git(repoDir, "add", "release.txt");
    await git(repoDir, "commit", "-m", "feat: release branch commit");
    const releaseSha = await git(repoDir, "rev-parse", "HEAD");
    await git(repoDir, "checkout", "main");

    const worktreeParent = await makeTempDir("factory-wt-base-");
    const paseo: WorkspacePrepPaseoApi = {
      projects: {
        async list() {
          return {
            requestId: "req-1",
            projects: [makeProject({ projectId: "proj-rel", projectRootPath: repoDir })],
          };
        },
      },
      workspaces: {
        async list() {
          return { entries: [] };
        },
        async create(options) {
          assert.equal(options.source.kind, "worktree");
          assert.equal(options.source.baseBranch, "release/next");
          const wtDir = join(worktreeParent, "wt-rel");
          await git(repoDir, "worktree", "add", "-b", options.source.branchName!, wtDir, options.source.baseBranch!);
          const ws = makeWorkspace({
            id: options.workspaceId!,
            projectId: "proj-rel",
            projectRootPath: repoDir,
            workspaceDirectory: await realpath(wtDir),
            metadata: options.metadata,
          });
          return makeHandle(ws);
        },
        ref(workspace) {
          const id = typeof workspace === "string" ? workspace : workspace.id;
          return makeHandle(makeWorkspace({ id, projectId: "proj-rel", projectRootPath: repoDir }));
        },
        async archive(workspace) {
          const id = typeof workspace === "string" ? workspace : workspace.id;
          return { requestId: "req-a", workspaceId: id, archivedAt: new Date().toISOString(), error: null };
        },
      },
    };

    const prepared = await prepareProjectWorktree({
      projectId: "proj-rel",
      title: "Release Hotfix",
      baseBranch: "release/next",
      paseo,
    });
    assert.equal(prepared.baseSha, releaseSha);
    assert.equal(await readFile(join(prepared.cwd, "release.txt"), "utf8"), "next\n");
  });

  test("rejects unknown projects, non-git projects, non-git directories, and invalid baseBranch", async () => {
    const nonGitDir = await makeTempDir("factory-nongit-");
    const repoDir = await createGitRepo();
    const emptyGitDir = await makeTempDir("factory-unborn-");
    await git(emptyGitDir, "init", "-b", "main");
    let createCalls = 0;

    const paseo: WorkspacePrepPaseoApi = {
      projects: {
        async list() {
          return {
            requestId: "req-p",
            projects: [
              makeProject({ projectId: "non-git", projectRootPath: nonGitDir, projectKind: "non_git" }),
              makeProject({ projectId: "fake-git", projectRootPath: nonGitDir, projectKind: "git" }),
              makeProject({ projectId: "unborn-git", projectRootPath: emptyGitDir, projectKind: "git" }),
              makeProject({ projectId: "real-git", projectRootPath: repoDir, projectKind: "git" }),
            ],
          };
        },
      },
      workspaces: {
        async create() {
          createCalls += 1;
          throw new Error("should not be called");
        },
        ref(workspace) {
          const id = typeof workspace === "string" ? workspace : workspace.id;
          return makeHandle(makeWorkspace({ id, projectId: "real-git", projectRootPath: repoDir }));
        },
        async archive(workspace) {
          const id = typeof workspace === "string" ? workspace : workspace.id;
          return { requestId: "a", workspaceId: id, archivedAt: null, error: null };
        },
      },
    };

    await assert.rejects(
      () => prepareProjectWorktree({ projectId: "   ", title: "Test", paseo }),
      (err: unknown) => err instanceof WorkspacePrepError && err.code === "INVALID_INPUT",
    );
    await assert.rejects(
      () => prepareProjectWorktree({ projectId: "real-git", title: "  ", paseo }),
      (err: unknown) => err instanceof WorkspacePrepError && err.code === "INVALID_INPUT",
    );
    await assert.rejects(
      () => prepareProjectWorktree({ projectId: "missing", title: "Test", paseo }),
      (err: unknown) => err instanceof WorkspacePrepError && err.code === "PROJECT_NOT_FOUND",
    );
    await assert.rejects(
      () => prepareProjectWorktree({ projectId: "non-git", title: "Test", paseo }),
      (err: unknown) => err instanceof WorkspacePrepError && err.code === "NOT_GIT_PROJECT",
    );
    await assert.rejects(
      () => prepareProjectWorktree({ projectId: "fake-git", title: "Test", paseo }),
      (err: unknown) => err instanceof WorkspacePrepError && err.code === "INVALID_GIT_REPO",
    );
    await assert.rejects(
      () => prepareProjectWorktree({ projectId: "unborn-git", title: "Test", paseo }),
      (err: unknown) => err instanceof WorkspacePrepError && err.code === "INVALID_GIT_REPO",
    );
    await assert.rejects(
      () => prepareProjectWorktree({ projectId: "real-git", title: "Test", baseBranch: "--force", paseo }),
      (err: unknown) => err instanceof WorkspacePrepError && err.code === "INVALID_BASE_BRANCH",
    );
    await assert.rejects(
      () => prepareProjectWorktree({ projectId: "real-git", title: "Test", baseBranch: "does-not-exist", paseo }),
      (err: unknown) => err instanceof WorkspacePrepError && err.code === "INVALID_BASE_BRANCH",
    );
    assert.equal(createCalls, 0);
  });
});

describe("ownership & drift compensation", () => {
  test("compensates by archiving ONLY newly created workspace when branch validation fails and ownership matches", async () => {
    const repoDir = await createGitRepo();
    const worktreeParent = await makeTempDir("factory-comp-");
    const workspaces = new Map<string, PaseoWorkspace>();
    const archivedIds: string[] = [];

    const paseo: WorkspacePrepPaseoApi = {
      projects: {
        async list() {
          return {
            requestId: "req-1",
            projects: [makeProject({ projectId: "proj-1", projectRootPath: repoDir })],
          };
        },
      },
      workspaces: {
        async list() {
          return { entries: [...workspaces.values()] };
        },
        async create(options) {
          const wtDir = join(worktreeParent, "wrong-branch-wt");
          await git(repoDir, "worktree", "add", "-b", "wrong/branch-name", wtDir, "HEAD");
          const ws = makeWorkspace({
            id: options.workspaceId!,
            projectId: "proj-1",
            projectRootPath: repoDir,
            workspaceDirectory: await realpath(wtDir),
            workspaceKind: "worktree",
            metadata: options.metadata,
          });
          workspaces.set(ws.id, ws);
          return makeHandle(ws);
        },
        ref(workspace) {
          const id = typeof workspace === "string" ? workspace : workspace.id;
          return makeHandle(
            workspaces.get(id) ?? makeWorkspace({ id, projectId: "proj-1", projectRootPath: repoDir }),
            { onRefresh: async () => workspaces.get(id) ?? null },
          );
        },
        async archive(workspace) {
          const id = typeof workspace === "string" ? workspace : workspace.id;
          archivedIds.push(id);
          workspaces.delete(id);
          return { requestId: "req-a", workspaceId: id, archivedAt: new Date().toISOString(), error: null };
        },
      },
    };

    await assert.rejects(
      () => prepareProjectWorktree({ projectId: "proj-1", title: "Mismatch Test", paseo }),
      (err: unknown) =>
        err instanceof WorkspacePrepError &&
        err.code === "WORKTREE_VALIDATION_FAILED" &&
        err.compensated === true,
    );
    assert.equal(archivedIds.length, 1);
    assert.match(archivedIds[0]!, /^wks_[a-f0-9]{16}$/);
  });

  test("NEVER archives an already-existing workspace returned by daemon", async () => {
    const repoDir = await createGitRepo();
    const worktreeParent = await makeTempDir("factory-existing-");
    const existingWt = join(worktreeParent, "existing-wt");
    await git(repoDir, "worktree", "add", "-b", "feat/user-work", existingWt, "HEAD");
    const existingWs = makeWorkspace({
      id: "ws-existing",
      projectId: "proj-1",
      projectRootPath: repoDir,
      workspaceDirectory: await realpath(existingWt),
      workspaceKind: "worktree",
    });
    const archivedIds: string[] = [];

    const paseo: WorkspacePrepPaseoApi = {
      projects: {
        async list() {
          return {
            requestId: "req-1",
            projects: [makeProject({ projectId: "proj-1", projectRootPath: repoDir })],
          };
        },
      },
      workspaces: {
        async list() {
          return { entries: [existingWs] };
        },
        async create() {
          return makeHandle(existingWs);
        },
        ref() {
          return makeHandle(existingWs);
        },
        async archive(workspace) {
          const id = typeof workspace === "string" ? workspace : workspace.id;
          archivedIds.push(id);
          return { requestId: "req-a", workspaceId: id, archivedAt: new Date().toISOString(), error: null };
        },
      },
    };

    await assert.rejects(
      () => prepareProjectWorktree({ projectId: "proj-1", title: "Do Not Steal", paseo }),
      (err: unknown) =>
        err instanceof WorkspacePrepError &&
        err.code === "WORKTREE_VALIDATION_FAILED" &&
        err.compensated === false,
    );
    assert.deepEqual(archivedIds, []);
  });

  test("NEVER archives workspace when ownership metadata mismatches or workspace points to main repo", async () => {
    const repoDir = await createGitRepo();
    const worktreeParent = await makeTempDir("factory-drift-");
    const foreignWt = join(worktreeParent, "foreign-wt");
    await git(repoDir, "worktree", "add", "-b", "feat/other", foreignWt, "HEAD");
    const archivedIds: string[] = [];

    const driftedWs = makeWorkspace({
      id: "ws-drifted",
      projectId: "proj-1",
      projectRootPath: repoDir,
      workspaceDirectory: await realpath(foreignWt),
      workspaceKind: "worktree",
      metadata: { [FACTORY_WORKSPACE_OWNER_KEY]: "some-other-owner-token" },
    });

    const paseoDrifted: WorkspacePrepPaseoApi = {
      projects: {
        async list() {
          return {
            requestId: "req-1",
            projects: [makeProject({ projectId: "proj-1", projectRootPath: repoDir })],
          };
        },
      },
      workspaces: {
        async list() {
          return { entries: [] };
        },
        async create(options) {
          driftedWs.id = options.workspaceId!;
          return makeHandle(driftedWs);
        },
        ref() {
          return makeHandle(driftedWs);
        },
        async archive(workspace) {
          const id = typeof workspace === "string" ? workspace : workspace.id;
          archivedIds.push(id);
          return { requestId: "req-a", workspaceId: id, archivedAt: new Date().toISOString(), error: null };
        },
      },
    };

    await assert.rejects(
      () => prepareProjectWorktree({ projectId: "proj-1", title: "Drift Check", paseo: paseoDrifted }),
      (err: unknown) =>
        err instanceof WorkspacePrepError &&
        err.code === "WORKTREE_VALIDATION_FAILED" &&
        err.compensated === false,
    );
    assert.deepEqual(archivedIds, []);

    const mainArchivedIds: string[] = [];
    const mainWs = makeWorkspace({
      id: "ws-main-returned",
      projectId: "proj-1",
      projectRootPath: repoDir,
      workspaceDirectory: repoDir,
      workspaceKind: "local_checkout",
    });

    const paseoMain: WorkspacePrepPaseoApi = {
      projects: {
        async list() {
          return {
            requestId: "req-1",
            projects: [makeProject({ projectId: "proj-1", projectRootPath: repoDir })],
          };
        },
      },
      workspaces: {
        async list() {
          return { entries: [] };
        },
        async create(options) {
          mainWs.id = options.workspaceId!;
          return makeHandle({ ...mainWs, metadata: options.metadata });
        },
        ref() {
          return makeHandle(mainWs);
        },
        async archive(workspace) {
          const id = typeof workspace === "string" ? workspace : workspace.id;
          mainArchivedIds.push(id);
          return { requestId: "req-a", workspaceId: id, archivedAt: new Date().toISOString(), error: null };
        },
      },
    };

    await assert.rejects(
      () => prepareProjectWorktree({ projectId: "proj-1", title: "Main Guard", paseo: paseoMain }),
      (err: unknown) =>
        err instanceof WorkspacePrepError &&
        err.code === "WORKTREE_VALIDATION_FAILED" &&
        err.compensated === false,
    );
    assert.deepEqual(mainArchivedIds, []);
  });

  test("compensates older daemon worktree without metadata echo when new ID + slug prove ownership, and skips if refresh drifts", async () => {
    const repoDir = await createGitRepo();
    const worktreeParent = await makeTempDir("factory-older-comp-");
    const archivedIds: string[] = [];

    const olderWsById = new Map<string, PaseoWorkspace>();
    const paseoOlder: WorkspacePrepPaseoApi = {
      projects: {
        async list() {
          return {
            requestId: "req-1",
            projects: [makeProject({ projectId: "proj-1", projectRootPath: repoDir })],
          };
        },
      },
      workspaces: {
        async list() {
          return { entries: [] };
        },
        async create(options) {
          assert.equal(options.source.kind, "worktree");
          const wtDir = join(worktreeParent, "older-wrong-branch");
          await git(repoDir, "worktree", "add", "-b", "wrong/older", wtDir, "HEAD");
          const ws = makeWorkspace({
            id: options.workspaceId!,
            projectId: "proj-1",
            projectRootPath: repoDir,
            workspaceDirectory: await realpath(wtDir),
            workspaceKind: "worktree",
            worktreeSlug: options.source.worktreeSlug,
            gitRuntime: { currentBranch: "wrong/older", isPaseoOwnedWorktree: true },
          });
          olderWsById.set(ws.id, ws);
          return makeHandle(ws);
        },
        ref(workspace) {
          const id = typeof workspace === "string" ? workspace : workspace.id;
          return makeHandle(olderWsById.get(id)!);
        },
        async archive(workspace) {
          const id = typeof workspace === "string" ? workspace : workspace.id;
          archivedIds.push(id);
          return { requestId: "req-a", workspaceId: id, archivedAt: new Date().toISOString(), error: null };
        },
      },
    };

    await assert.rejects(
      () => prepareProjectWorktree({ projectId: "proj-1", title: "Older Comp", paseo: paseoOlder }),
      (err: unknown) =>
        err instanceof WorkspacePrepError &&
        err.code === "WORKTREE_VALIDATION_FAILED" &&
        err.compensated === true,
    );
    assert.deepEqual(archivedIds, [...olderWsById.keys()]);

    const driftArchived: string[] = [];
    const paseoRefreshDrift: WorkspacePrepPaseoApi = {
      projects: {
        async list() {
          return {
            requestId: "req-1",
            projects: [makeProject({ projectId: "proj-1", projectRootPath: repoDir })],
          };
        },
      },
      workspaces: {
        async list() {
          return { entries: [] };
        },
        async create(options) {
          const wtDir = join(worktreeParent, "refresh-drift");
          await git(repoDir, "worktree", "add", "-b", "wrong/drift", wtDir, "HEAD");
          const ws = makeWorkspace({
            id: options.workspaceId!,
            projectId: "proj-1",
            projectRootPath: repoDir,
            workspaceDirectory: await realpath(wtDir),
            workspaceKind: "worktree",
            metadata: options.metadata,
          });
          return makeHandle(ws);
        },
        ref(workspace) {
          const id = typeof workspace === "string" ? workspace : workspace.id;
          const drifted = makeWorkspace({
            id,
            projectId: "proj-1",
            projectRootPath: repoDir,
            workspaceDirectory: repoDir,
            workspaceKind: "worktree",
            metadata: { [FACTORY_WORKSPACE_OWNER_KEY]: "different-owner" },
          });
          return makeHandle(drifted, { onRefresh: async () => drifted });
        },
        async archive(workspace) {
          const id = typeof workspace === "string" ? workspace : workspace.id;
          driftArchived.push(id);
          return { requestId: "req-a", workspaceId: id, archivedAt: new Date().toISOString(), error: null };
        },
      },
    };

    await assert.rejects(
      () => prepareProjectWorktree({ projectId: "proj-1", title: "Refresh Drift", paseo: paseoRefreshDrift }),
      (err: unknown) =>
        err instanceof WorkspacePrepError &&
        err.code === "WORKTREE_VALIDATION_FAILED" &&
        err.compensated === false,
    );
    assert.deepEqual(driftArchived, []);
  });
});

describe("warmupWorktreeDependencies", () => {
  test("symlinks node_modules when lockfile hashes match (pnpm-lock.yaml)", async () => {
    const sourceDir = await makeTempDir("factory-warm-src-");
    const wtDir = await makeTempDir("factory-warm-wt-");
    await mkdir(join(sourceDir, "node_modules", "pkg-a"), { recursive: true });
    await writeFile(join(sourceDir, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n", "utf8");
    await writeFile(join(wtDir, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n", "utf8");

    const result = await warmupWorktreeDependencies({ worktreeCwd: wtDir, projectCwd: sourceDir });
    assert.equal(result.status, "linked");
    assert.equal(result.lockfile, "pnpm-lock.yaml");
    assert.equal((await lstat(join(wtDir, "node_modules"))).isSymbolicLink(), true);
    assert.equal(await realpath(join(wtDir, "node_modules")), await realpath(join(sourceDir, "node_modules")));
  });

  test("skips warmup when lockfile hashes differ", async () => {
    const sourceDir = await makeTempDir("factory-warm-diff-src-");
    const wtDir = await makeTempDir("factory-warm-diff-wt-");
    await mkdir(join(sourceDir, "node_modules"), { recursive: true });
    await writeFile(join(sourceDir, "package-lock.json"), '{"lockfileVersion":3,"a":1}\n', "utf8");
    await writeFile(join(wtDir, "package-lock.json"), '{"lockfileVersion":3,"a":2}\n', "utf8");

    const result = await warmupWorktreeDependencies({ worktreeCwd: wtDir, projectCwd: sourceDir });
    assert.equal(result.status, "skipped");
    await assert.rejects(() => lstat(join(wtDir, "node_modules")));
  });

  test("skips warmup when lockfile is missing or is a symlink, and preserves existing node_modules", async () => {
    const sourceDir = await makeTempDir("factory-warm-nolock-src-");
    const wtDir = await makeTempDir("factory-warm-nolock-wt-");
    await mkdir(join(sourceDir, "node_modules"), { recursive: true });

    const noLockResult = await warmupWorktreeDependencies({ worktreeCwd: wtDir, projectCwd: sourceDir });
    assert.equal(noLockResult.status, "skipped");

    const realLock = join(sourceDir, "real-lock.json");
    await writeFile(realLock, '{"lockfileVersion":3}\n', "utf8");
    await symlink(realLock, join(sourceDir, "package-lock.json"));
    await writeFile(join(wtDir, "package-lock.json"), '{"lockfileVersion":3}\n', "utf8");
    const symlinkLockResult = await warmupWorktreeDependencies({ worktreeCwd: wtDir, projectCwd: sourceDir });
    assert.equal(symlinkLockResult.status, "skipped");

    await mkdir(join(wtDir, "node_modules"), { recursive: true });
    const presentResult = await warmupWorktreeDependencies({ worktreeCwd: wtDir, projectCwd: sourceDir });
    assert.equal(presentResult.status, "already_present");
  });
});

describe("detectVerificationCommands", () => {
  test("prioritizes .paseo-factory.json then package.json then language markers and deduplicates", async () => {
    const dir = await makeTempDir("factory-detect-");
    await writeFile(
      join(dir, ".paseo-factory.json"),
      JSON.stringify({
        version: 1,
        verify: {
          fastCommand: "pnpm run check",
          e2eCommand: "pnpm run e2e",
        },
        preview: {
          mode: "local-app",
          buildCommand: "pnpm run build",
        },
      }),
      "utf8",
    );
    await writeFile(join(dir, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n", "utf8");
    await writeFile(
      join(dir, "package.json"),
      JSON.stringify({
        scripts: {
          build: "vite build",
          test: "vitest run",
          typecheck: "tsc --noEmit",
          check: "pnpm run typecheck && pnpm run test",
        },
      }),
      "utf8",
    );
    await writeFile(join(dir, "pyproject.toml"), "[project]\nname = 'demo'\n", "utf8");
    await writeFile(join(dir, "go.mod"), "module example.com/demo\n", "utf8");
    await writeFile(join(dir, "Cargo.toml"), "[package]\nname = 'demo'\n", "utf8");

    const commands = await detectVerificationCommands(dir);
    assert.deepEqual(commands, [
      "pnpm run check",
      "pnpm run e2e",
      "pnpm run build",
      "pnpm run typecheck",
      "pnpm run test",
      "pytest",
      "go test ./...",
      "cargo test",
    ]);
  });

  test("ignores default npm init test placeholder and handles invalid .paseo-factory.json gracefully", async () => {
    const dir = await makeTempDir("factory-detect-fallback-");
    await writeFile(join(dir, ".paseo-factory.json"), "{ invalid json", "utf8");
    await writeFile(
      join(dir, "package.json"),
      JSON.stringify({
        scripts: {
          test: 'echo "Error: no test specified" && exit 1',
          typecheck: "tsc --noEmit",
          build: "tsc -b",
        },
      }),
      "utf8",
    );

    const commands = await detectVerificationCommands(dir);
    assert.deepEqual(commands, ["npm run typecheck", "npm run build"]);
  });

  test("returns empty list for bare directory", async () => {
    const dir = await makeTempDir("factory-detect-empty-");
    assert.deepEqual(await detectVerificationCommands(dir), []);
  });
});

describe("cleanupPreparedWorktree", () => {
  test("unlinks warmup node_modules symlink and archives verified isolated worktree without touching source node_modules", async () => {
    const repoDir = await createGitRepo({
      "package-lock.json": '{"lockfileVersion":3}\n',
      ".gitignore": "node_modules/\n",
    });
    const sourceSentinel = join(repoDir, "node_modules", "sentinel.txt");
    await mkdir(join(repoDir, "node_modules"), { recursive: true });
    await writeFile(sourceSentinel, "keep-me\n", "utf8");

    const wtParent = await makeTempDir("factory-clean-wt-");
    const wtDirRaw = join(wtParent, "isolated");
    await git(repoDir, "worktree", "add", "-b", "factory/clean-1234", wtDirRaw, "HEAD");
    const wtDir = await realpath(wtDirRaw);

    const warmup = await warmupWorktreeDependencies({ worktreeCwd: wtDir, projectCwd: repoDir });
    assert.equal(warmup.status, "linked");

    const token = "owner-token-xyz";
    const archivedIds: string[] = [];
    const ws = makeWorkspace({
      id: "ws-clean-1",
      projectId: "proj-clean",
      projectRootPath: repoDir,
      workspaceDirectory: wtDir,
      workspaceKind: "worktree",
      metadata: { [FACTORY_WORKSPACE_OWNER_KEY]: token },
    });

    const paseo: WorkspacePrepPaseoApi = {
      projects: { async list() { return { requestId: "p", projects: [] }; } },
      workspaces: {
        async create() { throw new Error("unused"); },
        ref() { return makeHandle(ws); },
        async archive(workspace) {
          const id = typeof workspace === "string" ? workspace : workspace.id;
          archivedIds.push(id);
          return { requestId: "a", workspaceId: id, archivedAt: "2026-12-16T00:00:00Z", error: null };
        },
      },
    };

    const result = await cleanupPreparedWorktree({
      workspaceId: "ws-clean-1",
      cwd: wtDir,
      projectCwd: repoDir,
      paseo,
      expectedBranch: "factory/clean-1234",
      ownershipToken: token,
    });

    assert.equal(result.cleaned, true);
    assert.equal(result.alreadyArchived, false);
    assert.equal(result.removedSymlink, true);
    assert.deepEqual(archivedIds, ["ws-clean-1"]);
    await assert.rejects(() => lstat(join(wtDir, "node_modules")));
    assert.equal(await readFile(sourceSentinel, "utf8"), "keep-me\n");
  });

  test("REFUSES to clean main repository, symlink to main repo, unrelated git repo, or non-worktree workspace", async () => {
    const repoDir = await createGitRepo();
    const otherRepoDir = await createGitRepo();
    const symlinkDirParent = await makeTempDir("factory-symlink-");
    const symlinkToMain = join(symlinkDirParent, "alias-main");
    await symlink(repoDir, symlinkToMain);

    const wtParent = await makeTempDir("factory-refuse-wt-");
    const realWtRaw = join(wtParent, "real-wt");
    await git(repoDir, "worktree", "add", "-b", "factory/real-wt", realWtRaw, "HEAD");
    const realWt = await realpath(realWtRaw);

    const archivedIds: string[] = [];
    let currentWs = makeWorkspace({
      id: "ws-refuse",
      projectId: "proj-1",
      projectRootPath: repoDir,
      workspaceDirectory: realWt,
      workspaceKind: "worktree",
      metadata: { [FACTORY_WORKSPACE_OWNER_KEY]: "token-a" },
    });

    const paseo: WorkspacePrepPaseoApi = {
      projects: { async list() { return { requestId: "p", projects: [] }; } },
      workspaces: {
        async create() { throw new Error("unused"); },
        ref() { return makeHandle(currentWs); },
        async archive(workspace) {
          const id = typeof workspace === "string" ? workspace : workspace.id;
          archivedIds.push(id);
          return { requestId: "a", workspaceId: id, archivedAt: new Date().toISOString(), error: null };
        },
      },
    };

    await assert.rejects(
      () => cleanupPreparedWorktree({ workspaceId: "ws-refuse", cwd: repoDir, projectCwd: repoDir, paseo }),
      (err: unknown) => err instanceof WorkspacePrepError && err.code === "CLEANUP_REFUSED",
    );
    await assert.rejects(
      () => cleanupPreparedWorktree({ workspaceId: "ws-refuse", cwd: symlinkToMain, projectCwd: repoDir, paseo }),
      (err: unknown) => err instanceof WorkspacePrepError && err.code === "CLEANUP_REFUSED",
    );
    await assert.rejects(
      () => cleanupPreparedWorktree({ workspaceId: "ws-refuse", cwd: otherRepoDir, projectCwd: repoDir, paseo }),
      (err: unknown) => err instanceof WorkspacePrepError && err.code === "CLEANUP_REFUSED",
    );
    await assert.rejects(
      () =>
        cleanupPreparedWorktree({
          workspaceId: "ws-refuse",
          cwd: realWt,
          projectCwd: repoDir,
          paseo,
          ownershipToken: "wrong-token",
        }),
      (err: unknown) => err instanceof WorkspacePrepError && err.code === "CLEANUP_REFUSED",
    );
    await assert.rejects(
      () =>
        cleanupPreparedWorktree({
          workspaceId: "ws-refuse",
          cwd: realWt,
          projectCwd: repoDir,
          paseo,
          expectedBranch: "factory/other-branch",
        }),
      (err: unknown) => err instanceof WorkspacePrepError && err.code === "CLEANUP_REFUSED",
    );

    currentWs = makeWorkspace({
      id: "ws-refuse",
      projectId: "proj-1",
      projectRootPath: repoDir,
      workspaceDirectory: realWt,
      workspaceKind: "local_checkout",
    });
    await assert.rejects(
      () => cleanupPreparedWorktree({ workspaceId: "ws-refuse", cwd: realWt, projectCwd: repoDir, paseo }),
      (err: unknown) => err instanceof WorkspacePrepError && err.code === "CLEANUP_REFUSED",
    );

    assert.deepEqual(archivedIds, []);
  });

  test("returns alreadyArchived cleanly when workspace is already gone from Paseo and disk", async () => {
    const repoDir = await createGitRepo();
    const missingWt = join(tmpdir(), `factory-missing-${Date.now()}`);
    const paseo: WorkspacePrepPaseoApi = {
      projects: { async list() { return { requestId: "p", projects: [] }; } },
      workspaces: {
        async create() { throw new Error("unused"); },
        ref(workspace) {
          const id = typeof workspace === "string" ? workspace : workspace.id;
          return makeHandle(
            makeWorkspace({ id, projectId: "proj-1", projectRootPath: repoDir }),
            { onRefresh: async () => null },
          );
        },
        async archive() {
          throw new Error("should not archive already-missing workspace");
        },
      },
    };

    const result = await cleanupPreparedWorktree({
      workspaceId: "ws-gone",
      cwd: missingWt,
      projectCwd: repoDir,
      paseo,
    });
    assert.equal(result.cleaned, true);
    assert.equal(result.alreadyArchived, true);
  });

  test("verifyIsolatedWorktree validates real linked worktree and rejects main repo", async () => {
    const repoDir = await createGitRepo();
    const wtParent = await makeTempDir("factory-verify-");
    const wtRaw = join(wtParent, "wt-check");
    await git(repoDir, "worktree", "add", "-b", "factory/check-1", wtRaw, "HEAD");
    const wtDir = await realpath(wtRaw);

    const verified = await verifyIsolatedWorktree({
      cwd: wtDir,
      projectCwd: repoDir,
      expectedBranch: "factory/check-1",
    });
    assert.equal(verified.cwd, wtDir);
    assert.equal(verified.projectCwd, repoDir);
    assert.equal(verified.branch, "factory/check-1");

    await assert.rejects(
      () => verifyIsolatedWorktree({ cwd: repoDir, projectCwd: repoDir }),
      (err: unknown) => err instanceof WorkspacePrepError && err.code === "WORKTREE_VALIDATION_FAILED",
    );
  });
});

describe("prepareInvestigationWorkspace", () => {
  test("compensates only a proven fresh idle directory after transient validation failure", async () => {
    const cwd = await realpath(await makeTempDir("factory-compensation-"));
    await writeFile(join(cwd, "keep.txt"), "untouched");
    for (const scenario of ["safe", "foreign", "managed", "busy", "unknown", "archive-error", "conflict", "unlisted"]) {
      let created!: PaseoWorkspace;
      let reads = 0;
      const archived: string[] = [];
      const paseo: WorkspacePrepPaseoApi = {
        projects: { async list() {
          return { requestId: "p", projects: [makeProject({ projectId: "ops", projectRootPath: cwd, projectKind: "directory" })] };
        } },
        workspaces: {
          async list() {
            if (scenario === "unlisted") throw new Error("list unavailable");
            return { entries: [] };
          },
          async create(options) {
            created = makeWorkspace({
              id: options.workspaceId!, metadata: options.metadata, projectId: "ops", projectRootPath: cwd,
              projectKind: "directory", workspaceKind: "directory",
            });
            return makeHandle(created);
          },
          ref() {
            return makeHandle(created, { onRefresh: async () => {
              reads++;
              if (reads === 1 && scenario === "conflict") return { ...created, metadata: {} };
              if (reads === 1 || scenario === "unknown") return null;
              if (scenario === "foreign") return { ...created, metadata: { ...created.metadata, [FACTORY_WORKSPACE_OWNER_KEY]: "other" } };
              if (scenario === "managed") return { ...created, workspaceKind: "worktree" };
              if (scenario === "busy") return { ...created, status: "running" };
              return created;
            } });
          },
          async archive(workspace) {
            const id = typeof workspace === "string" ? workspace : workspace.id;
            archived.push(id);
            return { workspaceId: id, requestId: "a", archivedAt: new Date().toISOString(),
              error: scenario === "archive-error" ? "refused" : null };
          },
        },
      };
      await assert.rejects(prepareInvestigationWorkspace({ projectId: "ops", title: "Inspect", runId: "run", paseo }),
        (err: unknown) => {
          assert.ok(err instanceof WorkspacePrepError);
          assert.equal(err.compensated, scenario === "safe", scenario);
          assert.match(err.message, scenario === "safe" ? /已补偿归档/ : /保留|归档失败/);
          return true;
        });
      assert.deepEqual(archived, ["safe", "archive-error"].includes(scenario) ? [created.id] : []);
      assert.equal(await readFile(join(cwd, "keep.txt"), "utf8"), "untouched");
    }
  });

  test("creates distinct same-directory workspaces for concurrent tasks from a Git workspaceId without creating any worktree", async () => {
    const repoDir = await createGitRepo({
      "package.json": JSON.stringify({ scripts: { test: "node --test" } }),
    });
    const headSha = await git(repoDir, "rev-parse", "HEAD");
    let createCalls = 0;

    const created = new Map<string, PaseoWorkspace>();
    const labeled: string[] = [];
    const handleFor = (ws: PaseoWorkspace) => makeHandle(ws, {
      onSetLabel: async (name, options) => {
        labeled.push(ws.id);
        assert.equal(name, "软件工厂");
        assert.equal(options.assigned, true);
        return { labels: [name] };
      },
    });
    const existingWs = makeWorkspace({
      id: "ws-active-1",
      projectId: "proj-git",
      projectDisplayName: "Active Git Project",
      projectRootPath: repoDir,
      workspaceDirectory: repoDir,
      workspaceKind: "local_checkout",
      name: "main-checkout",
    });

    const paseo: WorkspacePrepPaseoApi = {
      projects: {
        async list() {
          return { requestId: "p", projects: [] };
        },
      },
      workspaces: {
        async create(options) {
          createCalls += 1;
          assert.ok(options.workspaceId);
          WorkspaceCreateRequestSchema.parse({ ...options, type: "workspace.create.request", requestId: "test" });
          assert.deepEqual(options.source, { kind: "directory", path: repoDir, projectId: "proj-git" });
          const ws = { ...existingWs, id: options.workspaceId!, metadata: options.metadata };
          created.set(ws.id, ws);
          return handleFor(ws);
        },
        ref(id) {
          return handleFor(created.get(String(id)) ?? existingWs);
        },
        async archive(workspace) {
          const id = typeof workspace === "string" ? workspace : workspace.id;
          return { requestId: "a", workspaceId: id, archivedAt: null, error: null };
        },
      },
    };

    const probe = await probeFactoryTarget({ workspaceId: existingWs.id, paseo });
    assert.deepEqual(probe, {
      projectId: "proj-git", projectName: "Active Git Project", projectCwd: repoDir, cwd: repoDir,
      isGitRepo: true, branch: "main", baseSha: headSha, verificationCommands: ["npm test"],
    });
    await assert.rejects(probeFactoryTarget({ workspaceId: existingWs.id, projectId: "other", paseo }), {
      code: "WORKSPACE_NOT_FOUND",
    });
    await assert.rejects(prepareInvestigationWorkspace({
      workspaceId: existingWs.id, paseo, runId: "drifted-run", title: "Drift",
      expectedTarget: { ...probe, isGitRepo: false },
    }), { code: "INVALID_DIRECTORY" });
    assert.equal(createCalls, 0);
    assert.deepEqual(labeled, []);
    assert.equal(await git(repoDir, "branch", "--list"), "* main");

    const [result, other] = await Promise.all(["run-a", "run-b"].map(runId =>
      prepareInvestigationWorkspace({ runId, workspaceId: existingWs.id, title: "Investigate latency spike", paseo }),
    ));
    assert.equal(createCalls, 2);
    assert.equal(result.workspaceLabel, "软件工厂");
    assert.equal(other.workspaceLabel, "软件工厂");
    assert.deepEqual(labeled.sort(), [result.workspaceId, other.workspaceId].sort());
    assert.notEqual(result.workspaceId, other.workspaceId);
    assert.notEqual(result.workspaceId, existingWs.id);
    assert.equal(created.get(result.workspaceId)?.metadata?.["paseo-plus.factory.runId"], "run-a");
    assert.equal(created.get(other.workspaceId)?.metadata?.["paseo-plus.factory.runId"], "run-b");
    assert.equal(await git(repoDir, "branch", "--list"), "* main");
    assert.equal(result.projectId, "proj-git");
    assert.equal(result.projectName, "Active Git Project");
    assert.equal(result.projectCwd, repoDir);
    assert.equal(result.cwd, repoDir);
    assert.equal(result.isGitRepo, true);
    assert.equal(result.branch, "main");
    assert.equal(result.baseSha, headSha);
    assert.equal(result.worktreeIsolated, false);
    assert.deepEqual(result.verificationCommands, ["npm test"]);
  });

  test("supports non-Git directory projects via projectId and refuses reused or unverified workspaces", async () => {
    const opsDir = await makeTempDir("factory-ops-");
    await writeFile(join(opsDir, "pyproject.toml"), "[project]\nname = 'ops-tools'\n", "utf8");
    const canonicalOpsDir = await realpath(opsDir);
    const createdOptions: PaseoWorkspaceCreateOptions[] = [];

    const labeled: Array<[string, string]> = [];
    const handleFor = (ws: PaseoWorkspace) => makeHandle(ws, {
      onSetLabel: async name => {
        labeled.push([ws.id, name]);
        return { labels: [name] };
      },
    });
    let saved: PaseoWorkspace;
    const paseoCreateDir: WorkspacePrepPaseoApi = {
      projects: {
        async list() {
          return {
            requestId: "p",
            projects: [
              makeProject({
                projectId: "proj-ops",
                projectDisplayName: "Ops Runbooks",
                projectRootPath: canonicalOpsDir,
                projectKind: "non_git",
              }),
            ],
          };
        },
      },
      workspaces: {
        async list() {
          return { entries: [] };
        },
        async create(options) {
          createdOptions.push(options);
          const ws = makeWorkspace({
            id: options.workspaceId!,
            metadata: options.metadata,
            projectId: "proj-ops",
            projectDisplayName: "Ops Runbooks",
            projectRootPath: canonicalOpsDir,
            workspaceDirectory: canonicalOpsDir,
            workspaceKind: "directory",
            projectKind: "non_git",
            name: "ops-runbooks",
          });
          saved = ws;
          return handleFor(ws);
        },
        ref() { return makeHandle(saved); },
        async archive(workspace) {
          const id = typeof workspace === "string" ? workspace : workspace.id;
          return { requestId: "a", workspaceId: id, archivedAt: null, error: null };
        },
      },
    };

    const created = await prepareInvestigationWorkspace({
      runId: "test",
      projectId: "proj-ops",
      workspaceLabel: "  运维  调查  ",
      title: "Check remote staging health",
      paseo: paseoCreateDir,
    });

    assert.equal(createdOptions.length, 1);
    assert.equal(createdOptions[0]!.source.kind, "directory");
    assert.equal(created.workspaceId, createdOptions[0]!.workspaceId);
    assert.equal(created.cwd, canonicalOpsDir);
    assert.equal(created.isGitRepo, false);
    assert.equal(created.branch, null);
    assert.equal(created.baseSha, null);
    assert.equal(created.worktreeIsolated, false);
    assert.deepEqual(created.verificationCommands, ["pytest"]);
    assert.equal(created.workspaceLabel, "运维 调查");
    for (const workspaceLabel of ["", null]) {
      const disabled = await prepareInvestigationWorkspace({
        runId: "disabled", projectId: "proj-ops", title: "No label", workspaceLabel, paseo: paseoCreateDir,
      });
      assert.equal(disabled.workspaceLabel, null);
    }

    let openCalls = 0;
    const reusableRootWs = makeWorkspace({
      id: "ws-ops-existing",
      projectId: "proj-ops",
      projectDisplayName: "Ops Runbooks",
      projectRootPath: canonicalOpsDir,
      workspaceDirectory: canonicalOpsDir,
      workspaceKind: "directory",
      projectKind: "non_git",
      name: "ops-existing",
    });

    const paseoReuse: WorkspacePrepPaseoApi = {
      projects: paseoCreateDir.projects,
      workspaces: {
        async list() {
          return { entries: [reusableRootWs] };
        },
        async open() {
          openCalls += 1;
          throw new Error("unexpected open");
        },
        async create() {
          return handleFor(reusableRootWs);
        },
        ref() {
          return handleFor(reusableRootWs);
        },
        async archive(workspace) {
          const id = typeof workspace === "string" ? workspace : workspace.id;
          return { requestId: "a", workspaceId: id, archivedAt: null, error: null };
        },
      },
    };

    const attempt = () => prepareInvestigationWorkspace({
      runId: "other", projectId: "proj-ops", title: "New task", paseo: paseoReuse,
    });
    await assert.rejects(attempt, /拒绝复用/);
    paseoReuse.workspaces.create = async options => {
      saved = { ...reusableRootWs, id: options.workspaceId!, metadata: options.metadata };
      return handleFor(saved);
    };
    paseoReuse.workspaces.ref = () => makeHandle({ ...saved, metadata: {} });
    await assert.rejects(attempt, /任务归属/);
    paseoReuse.workspaces.ref = () => makeHandle({ ...saved, metadata: {
      ...saved.metadata, "paseo-plus.factory.runId": "different",
    } });
    await assert.rejects(attempt, /任务归属/);
    assert.deepEqual(labeled, [[created.workspaceId, "运维 调查"]]);
    assert.equal(openCalls, 0);
  });

  test("creates a directory workspace for Git projects and nested sources and rejects invalid inputs", async () => {
    const created = new Map<string, PaseoWorkspace>();
    const repoDir = await createGitRepo({ "go.mod": "module example.com/app\n" });
    const nestedNonGit = join(repoDir, "docs-only");
    await mkdir(nestedNonGit, { recursive: true });
    let createCalls = 0;
    let openCalls = 0;

    const openedWs = makeWorkspace({
      id: "ws-opened-root",
      projectId: "proj-git",
      projectDisplayName: "Go App",
      projectRootPath: repoDir,
      workspaceDirectory: repoDir,
      workspaceKind: "local_checkout",
      name: "go-app",
    });

    const archivedWs = makeWorkspace({
      id: "ws-archived",
      projectId: "proj-git",
      projectRootPath: repoDir,
      workspaceDirectory: repoDir,
      archivingAt: "2026-12-16T00:00:00Z",
    });

    const nestedWs = makeWorkspace({
      id: "ws-nested",
      projectId: "proj-nested",
      projectDisplayName: "Docs Subdir",
      projectRootPath: nestedNonGit,
      workspaceDirectory: nestedNonGit,
      workspaceKind: "directory",
      projectKind: "directory",
    });

    const paseo: WorkspacePrepPaseoApi = {
      projects: {
        async list() {
          return {
            requestId: "p",
            projects: [
              makeProject({
                projectId: "proj-git",
                projectDisplayName: "Go App",
                projectRootPath: repoDir,
                projectKind: "git",
              }),
              makeProject({
                projectId: "proj-missing-dir",
                projectDisplayName: "Missing",
                projectRootPath: join(tmpdir(), `factory-nope-${Date.now()}`),
                projectKind: "directory",
              }),
            ],
          };
        },
      },
      workspaces: {
        async list() {
          return { entries: [] };
        },
        async open(input) {
          openCalls += 1;
          const cwd = typeof input === "string" ? input : input.cwd;
          assert.equal(cwd, repoDir);
          return makeHandle(openedWs);
        },
        async create(options) {
          createCalls += 1;
          assert.equal(options.source.kind, "directory");
          const source = options.source.path === repoDir ? openedWs : nestedWs;
          const ws = { ...source, id: options.workspaceId!, metadata: options.metadata };
          created.set(ws.id, ws);
          return makeHandle(ws);
        },
        ref(workspace) {
          const id = typeof workspace === "string" ? workspace : workspace.id;
          if (created.has(id)) return makeHandle(created.get(id)!);
          if (id === "ws-archived") return makeHandle(archivedWs);
          if (id === "ws-nested") return makeHandle(nestedWs);
          return makeHandle(openedWs, { onRefresh: async () => null });
        },
        async archive(workspace) {
          const id = typeof workspace === "string" ? workspace : workspace.id;
          return { requestId: "a", workspaceId: id, archivedAt: null, error: null };
        },
      },
    };

    const opened = await prepareInvestigationWorkspace({
      runId: "test",
      projectId: "proj-git",
      title: "Plan Go refactor",
      paseo,
    });
    assert.equal(openCalls, 0);
    assert.equal(createCalls, 1);
    assert.notEqual(opened.workspaceId, "ws-opened-root");
    assert.equal(opened.isGitRepo, true);
    assert.equal(opened.worktreeIsolated, false);
    assert.deepEqual(opened.verificationCommands, ["go test ./..."]);

    const nested = await prepareInvestigationWorkspace({
      runId: "test",
      workspaceId: "ws-nested",
      title: "Read docs subdir",
      paseo,
    });
    assert.equal(nested.isGitRepo, false);
    assert.equal(nested.baseSha, null);
    assert.equal(nested.worktreeIsolated, false);

    await assert.rejects(
      () => prepareInvestigationWorkspace({ runId: "test", title: "No target", paseo }),
      (err: unknown) => err instanceof WorkspacePrepError && err.code === "INVALID_INPUT",
    );
    await assert.rejects(
      () => prepareInvestigationWorkspace({ runId: "test", projectId: "proj-git", title: "  ", paseo }),
      (err: unknown) => err instanceof WorkspacePrepError && err.code === "INVALID_INPUT",
    );
    await assert.rejects(
      () => prepareInvestigationWorkspace({ runId: "test", workspaceId: "ws-missing", title: "Test", paseo }),
      (err: unknown) => err instanceof WorkspacePrepError && err.code === "WORKSPACE_NOT_FOUND",
    );
    await assert.rejects(
      () => prepareInvestigationWorkspace({ runId: "test", workspaceId: "ws-archived", title: "Test", paseo }),
      (err: unknown) => err instanceof WorkspacePrepError && err.code === "WORKSPACE_NOT_FOUND",
    );
    await assert.rejects(
      () => prepareInvestigationWorkspace({ runId: "test", projectId: "proj-unknown", title: "Test", paseo }),
      (err: unknown) => err instanceof WorkspacePrepError && err.code === "PROJECT_NOT_FOUND",
    );
    await assert.rejects(
      () => prepareInvestigationWorkspace({ runId: "test", projectId: "proj-missing-dir", title: "Test", paseo }),
      (err: unknown) => err instanceof WorkspacePrepError && err.code === "INVALID_DIRECTORY",
    );
  });

  test("returns ownershipToken and compensates Git local_checkout and subdirectory workspaces", async () => {
    const repoDir = await realpath(await makeTempDir("factory-git-comp-"));
    const subDir = join(repoDir, "packages", "web");
    await mkdir(subDir, { recursive: true });
    await writeFile(join(subDir, "keep.txt"), "untouched");
    const archived: string[] = [];
    const createdById = new Map<string, PaseoWorkspace>();
    const paseo: WorkspacePrepPaseoApi = {
      projects: {
        async list() {
          return {
            requestId: "p",
            projects: [makeProject({ projectId: "proj-git", projectRootPath: repoDir, projectKind: "git" })],
          };
        },
      },
      workspaces: {
        async list() {
          return { entries: [] };
        },
        async create(options) {
          const ws = makeWorkspace({
            id: options.workspaceId!,
            metadata: options.metadata,
            projectId: "proj-git",
            projectRootPath: repoDir,
            workspaceDirectory: options.source.kind === "directory" ? options.source.path : repoDir,
            projectKind: "git",
            workspaceKind: "local_checkout",
            gitRuntime: { currentBranch: "main", isPaseoOwnedWorktree: false },
          });
          createdById.set(ws.id, ws);
          return makeHandle(ws);
        },
        ref(target) {
          const id = typeof target === "string" ? target : target.id;
          const ws = id === "ws-sub"
            ? makeWorkspace({
                id: "ws-sub",
                projectId: "proj-git",
                projectRootPath: repoDir,
                workspaceDirectory: subDir,
                projectKind: "git",
                workspaceKind: "directory",
              })
            : createdById.get(id) ?? null;
          return makeHandle(ws ?? makeWorkspace({ id, projectId: "proj-git", projectRootPath: repoDir }), {
            onRefresh: async () => ws,
          });
        },
        async archive(workspace) {
          const id = typeof workspace === "string" ? workspace : workspace.id;
          archived.push(id);
          return { workspaceId: id, requestId: "a", archivedAt: "2026-12-18T00:00:00.000Z", error: null };
        },
      },
    };

    const gitPrepared = await prepareInvestigationWorkspace({
      projectId: "proj-git",
      title: "Inspect git",
      runId: "run-git",
      paseo,
    });
    assert.ok(gitPrepared.ownershipToken && gitPrepared.ownershipToken.length > 0);
    assert.ok(gitPrepared.rollback);
    const gitComp = await gitPrepared.rollback();
    assert.equal(gitComp.compensated, true);

    const subPrepared = await prepareInvestigationWorkspace({
      workspaceId: "ws-sub",
      title: "Inspect subdir",
      runId: "run-sub",
      paseo,
    });
    assert.ok(subPrepared.ownershipToken && subPrepared.ownershipToken.length > 0);
    assert.ok(subPrepared.rollback);
    const subComp = await subPrepared.rollback();
    assert.equal(subComp.compensated, true);
    assert.deepEqual(archived, [gitPrepared.workspaceId, subPrepared.workspaceId]);
    assert.equal(await readFile(join(subDir, "keep.txt"), "utf8"), "untouched");
  });
});

describe("archiveOwnedInvestigationWorkspace", () => {
  test("archives only verified idle investigation workspaces and fails closed on every guard", async () => {
    const cwd = await realpath(await makeTempDir("factory-archive-inv-"));
    const baseMeta = {
      [FACTORY_WORKSPACE_OWNER_KEY]: "owner-1",
      "paseo-plus.factory.runId": "run-1",
      "paseo-plus.factory.projectId": "proj-1",
    };
    const cases: Array<{
      name: string;
      expectedArchived: boolean;
      expectedAlready?: boolean;
      mutate?: (ws: PaseoWorkspace) => PaseoWorkspace;
      missing?: boolean;
      refreshThrows?: boolean;
      noTerminals?: boolean;
      terminals?: Array<{ id: string; workspaceId: string; cwd: string; name: string }>;
      noAgents?: boolean;
      agents?: Array<Record<string, unknown>>;
      hasMore?: boolean;
      archiveError?: string | null;
      originWorkspaceId?: string;
      protectedIds?: string[];
      allowRunningOwnAgents?: boolean;
    }> = [
      { name: "directory-ok", expectedArchived: true },
      {
        name: "local-checkout-with-idle-own-agent-and-lastUserMessageAt",
        expectedArchived: true,
        mutate: (ws) => ({
          ...ws,
          projectKind: "git",
          workspaceKind: "local_checkout",
          lastUserMessageAt: "2026-12-18T00:00:00.000Z",
          gitRuntime: { currentBranch: "main", isPaseoOwnedWorktree: false },
        }),
        agents: [{ id: "a1", workspaceId: "ws-inv", status: "idle", labels: { [FACTORY_RUN_LABEL]: "run-1" } }],
      },
      { name: "missing-idempotent", expectedArchived: true, expectedAlready: true, missing: true },
      {
        name: "already-archiving",
        expectedArchived: true,
        expectedAlready: true,
        mutate: (ws) => ({ ...ws, archivingAt: "2026-12-18T00:00:00.000Z" }),
      },
      { name: "origin-protected", expectedArchived: false, originWorkspaceId: "ws-inv" },
      { name: "explicit-protected", expectedArchived: false, protectedIds: ["ws-inv"] },
      { name: "refresh-throws", expectedArchived: false, refreshThrows: true },
      { name: "worktree-refused", expectedArchived: false, mutate: (ws) => ({ ...ws, workspaceKind: "worktree" }) },
      { name: "checkout-refused", expectedArchived: false, mutate: (ws) => ({ ...ws, workspaceKind: "checkout" }) },
      { name: "slug-refused", expectedArchived: false, mutate: (ws) => ({ ...ws, worktreeSlug: "wt-1" }) },
      {
        name: "owned-worktree-runtime-refused",
        expectedArchived: false,
        mutate: (ws) => ({ ...ws, workspaceKind: "local_checkout", gitRuntime: { isPaseoOwnedWorktree: true } }),
      },
      { name: "wrong-project", expectedArchived: false, mutate: (ws) => ({ ...ws, projectId: "proj-2" }) },
      {
        name: "wrong-owner",
        expectedArchived: false,
        mutate: (ws) => ({ ...ws, metadata: { ...baseMeta, [FACTORY_WORKSPACE_OWNER_KEY]: "other" } }),
      },
      {
        name: "wrong-run",
        expectedArchived: false,
        mutate: (ws) => ({ ...ws, metadata: { ...baseMeta, "paseo-plus.factory.runId": "run-2" } }),
      },
      {
        name: "pinned-refused",
        expectedArchived: false,
        mutate: (ws) => ({ ...ws, pinnedAt: "2026-12-18T00:00:00.000Z" }),
      },
      { name: "setup-running", expectedArchived: false, mutate: (ws) => ({ ...ws, setupStatus: "running" }) },
      {
        name: "script-running",
        expectedArchived: false,
        mutate: (ws) => ({
          ...ws,
          scripts: [{ scriptName: "dev", type: "service", hostname: "localhost", port: 3000, proxyUrl: null, lifecycle: "running", health: null, exitCode: null, terminalId: null }],
        }),
      },
      { name: "no-terminals-api", expectedArchived: false, noTerminals: true },
      { name: "terminal-open", expectedArchived: false, terminals: [{ id: "t1", workspaceId: "ws-inv", cwd, name: "zsh" }] },
      { name: "no-agents-api", expectedArchived: false, noAgents: true },
      {
        name: "foreign-agent",
        expectedArchived: false,
        agents: [{ id: "a1", workspaceId: "ws-inv", status: "idle", labels: { [FACTORY_RUN_LABEL]: "run-other" } }],
      },
      {
        name: "running-own-agent",
        expectedArchived: false,
        agents: [{ id: "a1", workspaceId: "ws-inv", status: "running", labels: { [FACTORY_RUN_LABEL]: "run-1" } }],
      },
      {
        name: "running-own-agent-allowed",
        expectedArchived: true,
        allowRunningOwnAgents: true,
        agents: [{ id: "a1", workspaceId: "ws-inv", status: "running", activeTurn: { id: "t1" }, labels: { [FACTORY_RUN_LABEL]: "run-1" } }],
      },
      {
        name: "foreign-agent-still-refused-when-allow-running-own",
        expectedArchived: false,
        allowRunningOwnAgents: true,
        agents: [{ id: "a1", workspaceId: "ws-inv", status: "idle", labels: { [FACTORY_RUN_LABEL]: "run-other" } }],
      },
      { name: "agents-truncated", expectedArchived: false, hasMore: true },
      { name: "archive-error", expectedArchived: false, archiveError: "denied" },
    ];

    for (const scenario of cases) {
      const archived: string[] = [];
      const baseWs = makeWorkspace({
        id: "ws-inv",
        projectId: "proj-1",
        projectRootPath: cwd,
        workspaceDirectory: cwd,
        projectKind: "directory",
        workspaceKind: "directory",
        metadata: baseMeta,
      });
      const ws = scenario.mutate ? scenario.mutate(baseWs) : baseWs;
      const paseo: WorkspacePrepPaseoApi = {
        projects: { async list() { return { requestId: "p", projects: [] }; } },
        workspaces: {
          async create() { throw new Error("unexpected"); },
          ref() {
            return makeHandle(ws, {
              onRefresh: async () => {
                if (scenario.refreshThrows) throw new Error("boom");
                return scenario.missing ? null : ws;
              },
            });
          },
          async archive(workspace) {
            const id = typeof workspace === "string" ? workspace : workspace.id;
            archived.push(id);
            return {
              workspaceId: id,
              requestId: "a",
              archivedAt: scenario.archiveError ? null : "2026-12-18T00:00:00.000Z",
              error: scenario.archiveError ?? null,
            };
          },
        },
        ...(scenario.noTerminals ? {} : {
          terminals: {
            async list() { return { requestId: "t", entries: scenario.terminals ?? [] }; },
          },
        }),
        ...(scenario.noAgents ? {} : {
          agents: {
            list: (async () => ({
              requestId: "g",
              entries: (scenario.agents ?? []).map((agent) => ({ agent, project: null })),
              pageInfo: { hasMore: Boolean(scenario.hasMore), nextCursor: null, prevCursor: null },
            })) as unknown as NonNullable<NonNullable<WorkspacePrepPaseoApi["agents"]>["list"]>,
          },
        }),
      };

      const res = await archiveOwnedInvestigationWorkspace({
        workspaceId: "ws-inv",
        projectId: "proj-1",
        runId: "run-1",
        owner: "owner-1",
        paseo,
        originWorkspaceId: scenario.originWorkspaceId,
        protectedWorkspaceIds: scenario.protectedIds ? new Set(scenario.protectedIds) : undefined,
        allowRunningOwnAgents: scenario.allowRunningOwnAgents,
      });
      assert.equal(res.archived, scenario.expectedArchived, scenario.name);
      if (scenario.expectedAlready !== undefined) {
        assert.equal(res.alreadyArchived, scenario.expectedAlready, scenario.name);
      }
      const shouldCallArchive = scenario.expectedArchived && !scenario.expectedAlready || Boolean(scenario.archiveError);
      assert.deepEqual(archived, shouldCallArchive ? ["ws-inv"] : [], scenario.name);
    }
  });
});
