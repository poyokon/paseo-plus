import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { lstat, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { promisify } from "node:util";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import type { FactoryRun } from "../../shared/factory";
import type { RemoteEvidence } from "./git";

const sourceDir = new URL("../../", import.meta.url).href;
const loader = registerHooks({
  resolve(specifier, context, next) {
    if (context.parentURL?.startsWith(sourceDir) && !context.parentURL.includes("/node_modules/") &&
      specifier.startsWith(".") && !specifier.endsWith(".ts")) return next(specifier + ".ts", context);
    return next(specifier, context);
  },
});
const { createWorktreeManager } = await import("./service");
const { createRemoteEvidenceCache, git, remoteEvidence, unknownRemote } = await import("./git");
const { cleanBranches, previewBranches, executeWorktreeCleanup, listWorktrees, prepareWorktreeCleanup } = await import("../../shared/worktrees");
loader.deregister();

type Paseo = PluginHandlerContext["paseo"];
type Workspace = Awaited<ReturnType<Paseo["workspaces"]["list"]>>["entries"][number];
type Agent = Awaited<ReturnType<Paseo["agents"]["list"]>>["entries"][number]["agent"];
const merged: RemoteEvidence = { identity: "github.com/test/example", sourceClear: true, merge: "merged", pr: "https://github.com/test/example/pull/1", protected: false, unpublished: false };
const command = promisify(execFile);

async function fixture(t: TestContext) {
  const base = await realpath(await mkdtemp(join(tmpdir(), "paseo-worktree-tests-")));
  t.after(() => rm(base, { recursive: true }));
  const root = join(base, "main");
  await command("git", ["init", "-q", "--initial-branch=main", root]);
  await git(root, "config", "user.name", "Worktree tests");
  await git(root, "config", "user.email", "worktree@example.test");
  await writeFile(join(root, ".gitignore"), "scratch\n");
  await git(root, "add", ".gitignore");
  await git(root, "commit", "-qm", "initial");
  const records: Workspace[] = [];
  const agents: Agent[] = [];
  const runs: FactoryRun[] = [];
  const archive: string[] = [];
  const terminals: string[] = [];
  let evidence = merged;
  let failPath = "";
  let beforeRemote: undefined | (() => Promise<void>);
  let readWorktreeRoot: () => Promise<string | null> = async () => null;
  const projects = { projects: [{ projectId: "project", projectDisplayName: "Project", projectKind: "git", projectRootPath: root }] };
  const pageInfo = { hasMore: false, nextCursor: null, prevCursor: null };
  const paseo = {
    projects: { list: async () => projects },
    workspaces: {
      list: async () => ({ entries: records.filter(({ id }) => !archive.includes(id)), pageInfo }),
      ref: (id: string) => ({ refresh: async () => records.find((item) => item.id === id) }),
      archive: async (id: string) => {
        assert.equal(archive.includes(id), false);
        archive.push(id);
        return { workspaceId: id, archivedAt: "today", error: null };
      },
    },
    agents: { list: async () => ({ entries: agents.map((agent) => ({ agent })), pageInfo }) },
    terminals: { list: async () => ({ entries: terminals }) },
  } as unknown as Paseo;
  const manager = createWorktreeManager(async () => runs, async () => {
    await beforeRemote?.();
    return evidence;
  }, async (repo, path) => {
    if (path === failPath) throw new Error("simulated deletion failure");
    return git(repo, "worktree", "remove", "--", path);
  }, () => readWorktreeRoot());

  async function add(branch: string, owned = true, parentDir = base) {
    await mkdir(parentDir, { recursive: true });
    const path = join(parentDir, branch.replaceAll("/", "-"));
    await git(root, "worktree", "add", "-qb", branch, path);
    const workspace = {
      id: branch, name: branch, projectId: "project", projectDisplayName: "Project", projectKind: "git",
      projectRootPath: root, workspaceDirectory: path,
      workspaceKind: "worktree", worktreeSlug: branch,
      status: "done", statusEnteredAt: null, scripts: [], archivingAt: null, activityAt: null,
      gitRuntime: { currentBranch: branch, isPaseoOwnedWorktree: owned },
    } as Workspace;
    if (owned) records.push(workspace);
    return { path, branch, workspace };
  }
  const get = async (path: string) => {
    const item = (await manager.list(paseo)).rows.find((entry) => entry.path === path);
    assert.ok(item);
    return item;
  };
  const prepare = (ids: string[], batch = false, deleteBranch = false) => manager.prepare(paseo, { ids, batch, deleteBranch });
  const execute = (id: string) => manager.execute(paseo, id);
  return {
    base, root, paseo, add, get, prepare, execute, agents, records, runs, archive, terminals, manager,
    setEvidence: (next: RemoteEvidence) => { evidence = next; },
    setFailPath: (path: string) => { failPath = path; },
    setBeforeRemote: (fn: () => Promise<void>) => { beforeRemote = fn; },
    setReadWorktreeRoot: (fn: () => Promise<string | null>) => { readWorktreeRoot = fn; },
  };
}

test("cleanup RPC inputs reject caller-provided paths, force, branch and forged confirmation", async (t) => {
  const f = await fixture(t);
  assert.equal(prepareWorktreeCleanup.input.safeParse({ ids: [f.root], force: true, batch: false, deleteBranch: true }).success, false);
  assert.equal(executeWorktreeCleanup.input.safeParse({ token: "forged", branch: "main" }).success, false);
  assert.throws(() => f.execute("3ad53e18-075a-412d-8f78-997885db9ecb"), /确认已失效/);
  assert.equal(previewBranches.input.safeParse({ repositoryId: "a".repeat(64), projectId: "project", cwd: f.root }).success, false);
  assert.equal(cleanBranches.input.safeParse({ token: "3ad53e18-075a-412d-8f78-997885db9ecb", ids: ["b".repeat(64)], branch: "main" }).success, false);
});

test("server refuses protected, external, locked, untracked, ignored, unpublished and occupied trees", async (t) => {
  const f = await fixture(t);
  const external = await f.add("external", false);
  const protectedTree = await f.add("production");
  const topic = await f.add("topic");
  assert.match((await f.prepare([(await f.get(f.root)).id])).items[0].reason!, /主工作区/);
  assert.match((await f.prepare([(await f.get(external.path)).id])).items[0].reason!, /所有权/);
  assert.match((await f.prepare([(await f.get(protectedTree.path)).id])).items[0].reason!, /保护分支/);
  const id = (await f.get(topic.path)).id;
  await git(f.root, "worktree", "lock", topic.path);
  assert.match((await f.prepare([id])).items[0].reason!, /已锁定/);
  await git(f.root, "worktree", "unlock", topic.path);
  for (const file of ["untracked", "scratch"]) {
    await writeFile(join(topic.path, file), "preserve");
    assert.equal((await f.prepare([id])).token, null);
    assert.ok(await lstat(join(topic.path, file)));
    await rm(join(topic.path, file));
  }
  f.setEvidence({ ...merged, unpublished: true });
  assert.match((await f.prepare([id])).items[0].reason!, /未推送/);
  f.setEvidence(merged);
  f.terminals.push("shell");
  assert.match((await f.prepare([id])).items[0].reason!, /终端占用/);
  f.terminals.pop();
  f.agents.push({ workspaceId: "other", cwd: topic.path, status: "idle", id: "other-session" } as Agent);
  assert.match((await f.prepare([id])).items[0].reason!, /会话/);
  f.agents.pop();
  f.runs.push({ id: "run", title: "Build", cwd: topic.path, workspaceId: topic.workspace.id, status: "running", phase: "build", repos: [] } as unknown as FactoryRun);
  assert.match((await f.prepare([id])).items[0].reason!, /工厂任务活跃/);
  assert.deepEqual(f.archive, []);
});

test("confirmation is single-use and invalidated by HEAD drift or a late session", async (t) => {
  const f = await fixture(t);
  const topic = await f.add("topic");
  const id = (await f.get(topic.path)).id;
  const first = await f.prepare([id]);
  assert.ok(first.token);
  await git(topic.path, "commit", "--allow-empty", "-qm", "changed");
  assert.equal((await f.execute(first.token)).results[0].status, "skipped");
  assert.throws(() => f.execute(first.token!), /确认已失效/);
  const second = await f.prepare([id]);
  assert.ok(second.token);
  f.setBeforeRemote(async () => {
    f.agents.push({ workspaceId: "late", cwd: topic.path, status: "running", id: "late" } as Agent);
  });
  assert.equal((await f.execute(second.token)).results[0].status, "skipped");
  f.setBeforeRemote(async () => {});
  f.agents.length = 0;
  const third = await f.prepare([id]);
  assert.ok(third.token);
  await writeFile(join(topic.path, "scratch"), "late ignored data");
  assert.equal((await f.execute(third.token)).results[0].status, "skipped");
  assert.ok(await lstat(join(topic.path, "scratch")));
  assert.deepEqual(f.archive, []);
});

test("unknown and unmerged are single-only, require a server confirmation, and retain branch and history", async (t) => {
  const f = await fixture(t);
  for (const merge of ["unknown", "unmerged"] as const) {
    const topic = await f.add(merge);
    f.agents.push({ workspaceId: topic.workspace.id, cwd: topic.path, status: "closed", archivedAt: "yesterday", id: merge } as Agent);
    f.setEvidence({ ...merged, merge });
    const id = (await f.get(topic.path)).id;
    assert.equal((await f.prepare([id], true)).token, null);
    const plan = await f.prepare([id], false, true);
    assert.ok(plan.token);
    assert.equal(plan.items[0].deleteBranch, false);
    assert.equal((await f.execute(plan.token)).results[0].status, "success");
    assert.ok(await git(f.root, "rev-parse", "refs/heads/" + merge));
    assert.equal(f.agents.find((agent) => agent.id === merge)?.archivedAt, "yesterday");
  }
  assert.deepEqual(f.archive, ["unknown", "unmerged"]);
});

test("batch isolates a Git failure and archives the remaining eligible workspace", async (t) => {
  const f = await fixture(t);
  const first = await f.add("first");
  const second = await f.add("second");
  f.setFailPath(first.path);
  const plan = await f.prepare([(await f.get(first.path)).id, (await f.get(second.path)).id], true, true);
  assert.ok(plan.token);
  assert.deepEqual((await f.execute(plan.token)).results.map(({ status }) => status), ["failed", "success"]);
  assert.ok(await lstat(first.path));
  assert.ok(await git(f.root, "rev-parse", "refs/heads/first"));
  await assert.rejects(git(f.root, "rev-parse", "--verify", "refs/heads/second"));
  assert.deepEqual(f.archive, ["second"]);
});

test("remote evidence recognizes a squash PR only for the exact head and same repository", async (t) => {
  const f = await fixture(t);
  const head = (await git(f.root, "rev-parse", "HEAD")).trim();
  for (const [host, program] of [["github.com", "gh"], ["gitea.example.test", "gt"]] as const) {
    await git(f.root, "config", "remote.origin.url", `https://${host}/test/example.git`);
    const pr = {
      html_url: `https://${host}/test/example/pull/1`, state: "closed", merged_at: "yesterday",
      head: { ref: "topic", sha: head, repo: { full_name: "test/example" } },
      base: { ref: "main", sha: "a".repeat(40), repo: { full_name: "test/example" } },
    };
    const requests: Array<readonly string[]> = [];
    const mock = async (cmd: string, args: readonly string[]) => {
      assert.equal(cmd, program);
      requests.push(args);
      const endpoint = args.at(-1)!;
      if (endpoint.endsWith("/branches/topic") && !endpoint.includes("/rules/")) throw new Error("HTTP 404");
      const body = endpoint.includes("/pulls?")
        ? [[pr]]
        : endpoint.endsWith("/pulls/main/topic")
          ? pr
          : endpoint.endsWith("/example")
            ? { default_branch: "main" }
            : [];
      return { stdout: JSON.stringify(body), stderr: "" };
    };
    const verified = await remoteEvidence(f.root, "topic", head, mock);
    assert.equal(verified.merge, "merged");
    assert.equal(verified.sourceClear, true);
    Object.assign(pr, { state: "open", merged_at: null });
    assert.equal((await remoteEvidence(f.root, "topic", head, mock)).sourceClear, false);
    Object.assign(pr, { state: "closed", merged_at: "yesterday" });
    assert.equal((await remoteEvidence(f.root, "topic", "b".repeat(40), mock)).unpublished, true);
    pr.head.repo.full_name = "other/example";
    assert.equal((await remoteEvidence(f.root, "topic", head, mock)).merge, "unknown");
    const hostArgs = program === "gt" ? ["api", "--host", host, "--no-input"] : ["api", "--hostname", host];
    for (const args of requests) {
      const paginationArgs = program === "gh" && args.at(-1)?.includes("/pulls?") ? ["--paginate", "--slurp"] : [];
      assert.deepEqual(args.slice(0, -1), [...hostArgs, ...paginationArgs]);
    }
    if (program === "gt") {
      assert.equal(requests.some((args) => args.includes("--paginate") || args.includes("--slurp")), false);
    }
    assert.equal((await remoteEvidence(f.root, "topic", head, async () => { throw new Error("offline"); })).protected, unknownRemote.protected);
  }
});

test("execute prunes only empty direct child bucket under worktrees root", async (t) => {
  const f = await fixture(t);
  const worktreesRoot = join(f.base, "worktrees");
  const bucket = join(worktreesRoot, "proj1234");
  const nestedBucket = join(worktreesRoot, "nested12");
  const nestedParent = join(nestedBucket, "deep");
  const keepBucket = join(worktreesRoot, "keep1234");
  const outsideParent = join(f.base, "outside");
  let reads = 0;
  f.setReadWorktreeRoot(async () => {
    reads += 1;
    return worktreesRoot;
  });

  const first = await f.add("first", true, bucket);
  const second = await f.add("second", true, bucket);
  const nested = await f.add("nested", true, nestedParent);
  const keep = await f.add("keep", true, keepBucket);
  await writeFile(join(keepBucket, ".DS_Store"), "finder");
  const outside = await f.add("outside", true, outsideParent);

  const single = await f.prepare([(await f.get(first.path)).id], false, false);
  assert.ok(single.token);
  assert.equal((await f.execute(single.token)).results[0].status, "success");
  assert.equal(reads, 1);
  assert.ok(await lstat(bucket));

  const batch = await f.prepare(
    await Promise.all([second, nested, keep, outside].map(async ({ path }) => (await f.get(path)).id)),
    true,
    false,
  );
  assert.ok(batch.token);
  assert.deepEqual((await f.execute(batch.token)).results.map(({ status }) => status), ["success", "success", "success", "success"]);
  assert.equal(reads, 2);
  await assert.rejects(lstat(bucket), { code: "ENOENT" });
  assert.ok(await lstat(worktreesRoot));
  assert.ok(await lstat(nestedParent));
  assert.ok(await lstat(keepBucket));
  assert.ok(await lstat(outsideParent));
});

test("execute succeeds when reading worktrees root fails", async (t) => {
  const f = await fixture(t);
  const bucket = join(f.base, "worktrees", "proj5678");
  const topic = await f.add("topic", true, bucket);
  f.setReadWorktreeRoot(async () => { throw new Error("cli unavailable"); });

  const plan = await f.prepare([(await f.get(topic.path)).id], false, false);
  assert.ok(plan.token);
  assert.equal((await f.execute(plan.token)).results[0].status, "success");
  assert.ok(await lstat(bucket));
});

test("remote evidence encodes Gitea branch names and shares repo-level cache across branches", async (t) => {
  const f = await fixture(t);
  const head = (await git(f.root, "rev-parse", "HEAD")).trim();
  await git(f.root, "config", "remote.origin.url", "https://gitea.example.test/test/example.git");
  const endpoints: string[] = [];
  const mock = async (_cmd: string, args: readonly string[]) => {
    const endpoint = args.at(-1)!;
    endpoints.push(endpoint);
    if (endpoint === "repos/test/example") return { stdout: JSON.stringify({ default_branch: "main" }), stderr: "" };
    if (endpoint === "repos/test/example/branches/main") return { stdout: JSON.stringify({ protected: true, commit: { id: "a".repeat(40) } }), stderr: "" };
    if (endpoint === "repos/test/example/branch_protections") return { stdout: JSON.stringify([]), stderr: "" };
    throw new Error("HTTP 404");
  };
  const cache = createRemoteEvidenceCache();
  const [first, second] = await Promise.all([
    remoteEvidence(f.root, "feat/one", head, mock, cache),
    remoteEvidence(f.root, "feat/two", head, mock, cache),
  ]);
  assert.equal(first.merge, "unknown");
  assert.equal(second.merge, "unknown");
  assert.equal(endpoints.filter((e) => e === "repos/test/example").length, 1);
  assert.equal(endpoints.filter((e) => e === "repos/test/example/branches/main").length, 1);
  assert.equal(endpoints.filter((e) => e === "repos/test/example/branch_protections").length, 1);
  assert.ok(endpoints.includes("repos/test/example/pulls/main/feat%2Fone"));
  assert.ok(endpoints.includes("repos/test/example/pulls/main/feat%2Ftwo"));
});

test("list supports local-only mode, skips false main-file blockers, and bounds slow remote lookups", async (t) => {
  assert.equal(listWorktrees.input.parse({}).includeRemote, true);
  assert.equal(listWorktrees.input.parse({ includeRemote: false }).includeRemote, false);
  const f = await fixture(t);
  const topic = await f.add("topic");
  let remoteCalls = 0;
  f.setBeforeRemote(async () => {
    remoteCalls += 1;
  });
  const manager = createWorktreeManager(async () => f.runs, async () => {
    remoteCalls += 1;
    await new Promise((resolve) => setTimeout(resolve, 250));
    return merged;
  });
  const local = await manager.list(f.paseo, { includeRemote: false });
  assert.equal(remoteCalls, 0);
  const mainRow = local.rows.find((item) => item.path === f.root);
  const topicRow = local.rows.find((item) => item.path === topic.path);
  assert.ok(mainRow && !mainRow.blockers.includes("无法核验本地文件"));
  assert.equal(topicRow?.merge, "unknown");

  const [timedOut, duplicate] = await Promise.all([
    manager.list(f.paseo, { includeRemote: true, remoteTimeoutMs: 25 }),
    manager.list(f.paseo, { includeRemote: true, remoteTimeoutMs: 25 }),
  ]);
  assert.deepEqual(timedOut, duplicate);
  assert.notEqual(timedOut.rows, duplicate.rows);
  assert.equal(remoteCalls, 1);
  assert.ok(timedOut.warnings.some((warning) => warning.includes("超时")));
  assert.equal(timedOut.rows.find((item) => item.path === topic.path)?.merge, "unknown");
});

test("factory cleanup shares manual protections and confirms removal, archive, and branch separately", async (t) => {
  const f = await fixture(t);
  const makeTarget = async (name: string) => {
    const { path, branch, workspace } = await f.add("factory/" + name);
    workspace.metadata = {
      "paseo-plus.factory.owner": "token",
      "paseo-plus.factory.projectId": "project",
      "paseo-plus.factory.runId": name,
      "paseo-plus.factory.branch": branch,
    };
    f.runs.push({
      id: name, phase: "review", activeSlot: "reviewer", projectId: "project", repos: [],
      workspaceId: workspace.id, cwd: path, branch, preview: { status: "ready" },
    } as unknown as FactoryRun);
    const input = {
      workspaceId: workspace.id, cwd: path, projectCwd: f.root, branch, ownershipToken: "token",
      expectedHeadSha: (await git(path, "rev-parse", "HEAD")).trim(),
    };
    const context = { runId: name, projectId: "project", previewReleased: () => true, assertOpen() {} };
    return { path, workspace, input, context };
  };
  const safe = await makeTarget("ready");
  assert.equal((await f.manager.cleanupFactory(f.paseo, safe.input, { ...safe.context, previewReleased: () => false })).status, "skipped");
  assert.equal((await f.manager.cleanupFactory(f.paseo, { ...safe.input, ownershipToken: undefined }, safe.context)).status, "skipped");
  f.terminals.push("one");
  assert.match((await f.manager.cleanupFactory(f.paseo, safe.input, safe.context)).reason!, /终端/);
  f.terminals.pop();
  const successful = await f.manager.cleanupFactory(f.paseo, safe.input, safe.context);
  assert.deepEqual(successful, {
    workspaceId: safe.workspace.id, status: "completed", directoryRemoved: true,
    archivedAt: "today", localBranchRetained: true, previewReleased: true,
  });
  assert.deepEqual(f.archive, [safe.workspace.id]);

  const local = await makeTarget("retained");
  const retain = { ...local.context, retainBranch: true };
  f.setEvidence({ merge: "unmerged", unpublished: true, protected: false, pr: null });
  assert.match((await f.manager.cleanupFactory(f.paseo, local.input, local.context)).reason!, /未推送/);
  assert.equal((await f.manager.cleanupFactory(f.paseo, { ...local.input, expectedHeadSha: "f".repeat(40) }, retain)).status, "skipped");
  await mkdir(join(f.root, "node_modules"));
  await symlink(join(f.root, "node_modules"), join(local.path, "node_modules"));
  await writeFile(join(local.path, "scratch"), "private");
  assert.equal((await f.manager.cleanupFactory(f.paseo, local.input, retain)).status, "skipped");
  await rm(join(local.path, "scratch"));
  const retained = await f.manager.cleanupFactory(f.paseo, local.input, retain);
  assert.equal(retained.status, "completed", retained.reason);
  assert.equal(retained.localBranchRetained, true);
  assert.equal((await git(f.root, "rev-parse", local.input.branch)).trim(), local.input.expectedHeadSha);
  assert.ok((await lstat(join(f.root, "node_modules"))).isDirectory());
  f.setEvidence({ merge: "merged", unpublished: false, protected: false, pr: null });

  const raced = await makeTarget("drift");
  f.setBeforeRemote(async () => {
    await writeFile(join(raced.path, "scratch"), "changed during probe");
  });
  assert.match((await f.manager.cleanupFactory(f.paseo, raced.input, raced.context)).reason!, /忽略文件/);
  assert.ok(await lstat(raced.path));

  const pending = await makeTarget("archiving");
  pending.workspace.archivingAt = "today";
  assert.equal((await f.manager.cleanupFactory(f.paseo, pending.input, pending.context)).status, "pending");
  assert.ok(await lstat(pending.path));

  const failed = await makeTarget("archive-failure");
  const host = {
    ...f.paseo, workspaces: { ...f.paseo.workspaces, archive: async () => ({
      workspaceId: failed.workspace.id, requestId: "archive", archivedAt: null, error: "denied",
    }) },
  };
  const partial = await f.manager.cleanupFactory(host, failed.input, failed.context);
  assert.equal(partial.status, "failed");
  assert.equal(partial.directoryRemoved, true);
  assert.equal(partial.archivedAt, undefined);
  assert.equal(partial.reason, "denied");
});

test("supervisor archive requires an exact merged PR, unchanged ownership and fresh authorization", async (t) => {
  const f = await fixture(t);
  const { workspace, path, branch } = await f.add("feature/supervised");
  const head = (await git(path, "rev-parse", "HEAD")).trim();
  workspace.metadata = { "paseo-plus.workspaceSource": "supervisor", "paseo-plus.supervisorAgentId": "creator" };
  workspace.parentWorkspaceId = "parent";
  workspace.createdAt = "created";
  workspace.githubRuntime = { pullRequest: {
    headRefName: branch, baseRefName: "main", title: "PR", url: merged.pr!, isMerged: true, state: "MERGED",
  } };
  const created = structuredClone(workspace);
  const run = (authorized = async () => true) =>
    f.manager.archiveSupervisor(f.paseo, created, merged.pr!, authorized);
  assert.equal(await run(), false);
  f.setEvidence({ ...merged, mergedPrHead: head });
  assert.equal(await f.manager.archiveSupervisor(f.paseo, created, merged.pr!, async () => true, async () => true, true), false);
  workspace.pinnedAt = "pinned";
  assert.equal(await run(), false);
  workspace.pinnedAt = null;
  workspace.lastUserMessageAt = "recent";
  assert.equal(await run(), false);
  workspace.lastUserMessageAt = null;
  f.terminals.push("shell");
  assert.equal(await run(), false);
  f.terminals.pop();
  await writeFile(join(path, "scratch"), "ignored but valuable");
  assert.equal(await run(), false);
  await rm(join(path, "scratch"));
  let checks = 0;
  assert.equal(await run(async () => ++checks === 1), false);
  assert.equal(checks, 2);
  f.setBeforeRemote(async () => { workspace.parentWorkspaceId = "other"; });
  assert.equal(await run(), false);
  workspace.parentWorkspaceId = "parent";
  f.setBeforeRemote(async () => {});
  assert.deepEqual(f.archive, []);
  assert.equal(await run(), true);
  assert.deepEqual(f.archive, [workspace.id]);
  assert.equal((await git(f.root, "rev-parse", "refs/heads/" + branch)).trim(), head);
  assert.ok(await lstat(path));
});

test("branch preview is read-only and only confirmed, unoccupied, unchanged heads can be retired", async (t) => {
  const f = await fixture(t);
  const repositoryId = (await f.get(f.root)).id;
  const preview = () => f.manager.previewBranches(f.paseo, { repositoryId, projectId: "project", page: 0 });
  for (const name of ["backup/pre", "protected/topic", "fix/selected", "fix/keep", "review/late", "feat/changed"]) {
    await git(f.root, "branch", name);
  }
  await f.add("fix/already-used");
  const initial = await preview();
  assert.ok(initial.token);
  assert.equal(initial.items.some((item) => item.branch === "fix/already-used"), false);
  const refused = initial.items.filter((item) => item.reason);
  assert.deepEqual(refused.map((item) => item.branch), ["backup/pre", "protected/topic"]);
  await assert.rejects(f.manager.cleanBranches(f.paseo, { token: initial.token, ids: [refused[0].id] }), /失效/);
  const plan = await preview();
  assert.ok(plan.token);
  const head = (await git(f.root, "rev-parse", "fix/selected")).trim();
  await git(f.root, "worktree", "add", "-q", join(f.base, "late"), "review/late");
  await git(f.root, "commit", "--allow-empty", "-qm", "next");
  await git(f.root, "branch", "-f", "feat/changed", "HEAD");
  const ids = plan.items.filter((item) => !item.reason && item.branch !== "fix/keep").map((item) => item.id);
  const request = { token: plan.token, ids };
  const { results } = await f.manager.cleanBranches(f.paseo, request);
  assert.deepEqual(results.map((item) => item.status), ["skipped", "success", "skipped"]);
  await assert.rejects(f.manager.cleanBranches(f.paseo, request), /失效/);
  await assert.rejects(git(f.root, "rev-parse", "--verify", "refs/heads/fix/selected"));
  const recovery = results[1].message.match(/refs\/archive\/\S+/)?.[0];
  assert.ok(recovery);
  assert.equal((await git(f.root, "rev-parse", recovery)).trim(), head);
  for (const branch of ["backup/pre", "fix/keep", "review/late", "feat/changed"]) {
    assert.ok(await git(f.root, "rev-parse", "--verify", "refs/heads/" + branch));
  }
  assert.deepEqual(f.archive, []);
});

test("branch cleanup rejects stale remote evidence, active runs and unknown protection", async (t) => {
  const f = await fixture(t);
  const repositoryId = (await f.get(f.root)).id;
  await git(f.root, "branch", "factory/topic");
  const preview = () => f.manager.previewBranches(f.paseo, { repositoryId, projectId: "project", page: 0 });
  for (const change of [{ identity: "other" }, { sourceClear: false }, { protected: null }, { protected: true },
    { merge: "unknown" as const }, { unpublished: true }, { mergedPrHead: "0".repeat(40) }]) {
    f.setEvidence(merged);
    const plan = await preview();
    assert.ok(plan.token);
    f.setEvidence({ ...merged, ...change });
    const result = await f.manager.cleanBranches(f.paseo, { token: plan.token, ids: [plan.items[0].id] });
    assert.equal(result.results[0].status, "skipped");
    if (!("identity" in change)) assert.equal((await preview()).token, null);
  }
  f.setEvidence(merged);
  f.runs.push({ projectId: "project", phase: "review", branch: "factory/topic", repos: [] } as unknown as FactoryRun);
  assert.equal((await preview()).token, null);
  assert.ok(await git(f.root, "rev-parse", "--verify", "refs/heads/factory/topic"));
});

test("squash cleanup retires the exact PR head only after removal with clear remote evidence", async (t) => {
  const f = await fixture(t);
  const { workspace, path, branch } = await f.add("feat/squashed");
  await git(path, "commit", "--allow-empty", "-qm", "squashed");
  const head = (await git(path, "rev-parse", "HEAD")).trim();
  await assert.rejects(git(f.root, "merge-base", "--is-ancestor", head, "main"));
  f.setEvidence({ ...merged, mergedPrHead: head });
  workspace.metadata = { "paseo-plus.workspaceSource": "supervisor", "paseo-plus.supervisorAgentId": "creator" };
  workspace.parentWorkspaceId = "parent";
  workspace.createdAt = "created";
  workspace.githubRuntime = { pullRequest: {
    headRefName: branch, baseRefName: "main", title: "PR", url: merged.pr!, isMerged: true, state: "MERGED",
  } };
  const host = { ...f.paseo, workspaces: { ...f.paseo.workspaces, archive: async (id: string) => {
    await git(f.root, "worktree", "remove", "--", path);
    return f.paseo.workspaces.archive(id);
  } } };
  const run = () => f.manager.archiveSupervisor(host, structuredClone(workspace), merged.pr!, async () => true, async () => true);
  f.setEvidence({ ...merged, mergedPrHead: head, sourceClear: false });
  assert.equal(await run(), false);
  f.setEvidence({ ...merged, mergedPrHead: head });
  assert.equal(await run(), true);
  assert.deepEqual(f.archive, [workspace.id]);
  await assert.rejects(git(f.root, "rev-parse", "--verify", "refs/heads/" + branch));
  assert.equal((await git(f.root, "for-each-ref", "--format=%(objectname)", "refs/archive")).trim(), head);
});

test("completed task cleanup requires closed sessions and confirmed merge even without a host PR", async (t) => {
  const f = await fixture(t);
  const { workspace, path, branch } = await f.add("review/topic");
  workspace.metadata = { "paseo-plus.workspaceSource": "supervisor", "paseo-plus.supervisorAgentId": "creator" };
  workspace.parentWorkspaceId = "parent";
  workspace.createdAt = "created";
  const run = () => f.manager.archiveSupervisor(f.paseo, structuredClone(workspace), null, async () => true);
  assert.equal(await run(), false);
  f.agents.push({ id: "agent", workspaceId: workspace.id, cwd: path, status: "idle" } as Agent);
  assert.equal(await run(), false);
  f.agents[0].status = "closed";
  f.setEvidence({ ...merged, merge: "unmerged" });
  assert.equal(await run(), false);
  f.setEvidence({ ...merged, pr: null });
  assert.equal(await run(), true);
  assert.ok(await git(f.root, "rev-parse", "--verify", "refs/heads/" + branch));
});

test("archive does not retire a checkout or a branch whose deletion grant was revoked during final verification", async (t) => {
  for (const checkout of [true, false]) {
    const f = await fixture(t);
    const { workspace, branch, path } = await f.add("review/retained");
    const head = (await git(path, "rev-parse", "HEAD")).trim();
    workspace.metadata = { "paseo-plus.workspaceSource": "supervisor", "paseo-plus.supervisorAgentId": "creator" };
    workspace.parentWorkspaceId = "parent";
    workspace.createdAt = "created";
    f.agents.push({ id: "closed", cwd: path, status: "closed", workspaceId: workspace.id } as Agent);
    f.setEvidence({ ...merged, pr: null });
    const host = { ...f.paseo, workspaces: { ...f.paseo.workspaces, archive: async (id: string) => {
      await git(f.root, "worktree", "remove", "--", path);
      return f.paseo.workspaces.archive(id);
    } } };
    let attempts = 0;
    const ok = await f.manager.archiveSupervisor(host, structuredClone(workspace), null, async () => true,
      async () => ++attempts === 1, checkout);
    assert.equal(ok, true);
    assert.equal(attempts, checkout ? 0 : 2);
    assert.equal((await git(f.root, "rev-parse", "refs/heads/" + branch)).trim(), head);
  }
});

for (const operation of ["rebase", "rebase-apply", "bisect"] as const) {
  test(`branch preview and final retirement respect a detached worktree during ${operation}`, async (t) => {
    const f = await fixture(t);
    const name = "fix/topic";
    const repositoryId = (await f.get(f.root)).id;
    const preview = () => f.manager.previewBranches(f.paseo, { repositoryId, projectId: "project", page: 0 });
    const file = join(f.root, "note");
    await git(f.root, "switch", "-qc", name);
    await writeFile(file, "topic\n");
    await git(f.root, "add", "note");
    await git(f.root, "commit", "-qm", "topic");
    await git(f.root, "commit", "--allow-empty", "-qm", "second");
    const head = (await git(f.root, "rev-parse", "HEAD")).trim();
    await git(f.root, "switch", "-q", "main");
    await git(f.root, "merge", "--ff-only", name);
    await git(f.root, "switch", "-qc", "other", "HEAD~2");
    await writeFile(file, "other\n");
    await git(f.root, "add", "note");
    await git(f.root, "commit", "-qm", "other");
    const names = [name];
    if (operation === "rebase") {
      await git(f.root, "branch", "review/stack", head);
      names.push("review/stack");
    }
    await git(f.root, "branch", "fix/unrelated", "main~2");
    const plan = await preview();
    const selected = plan.items.filter((item) => names.includes(item.branch) && !item.reason);
    assert.ok(plan.token);
    assert.equal(selected.length, names.length);
    const cwd = operation === "bisect" ? f.root : join(f.base, "linked");
    if (operation !== "bisect") {
      await git(f.root, "worktree", "add", "-q", cwd, name);
      await assert.rejects(git(cwd, "rebase", operation === "rebase" ? "--update-refs" : "--apply", "other"));
    } else {
      await git(cwd, "switch", "-q", name);
      await git(cwd, "bisect", "start", "HEAD", "HEAD~2");
    }
    assert.equal((await git(cwd, "branch", "--show-current")).trim(), "");
    const during = await preview();
    assert.ok(!during.items.some((item) => names.includes(item.branch) && !item.reason));
    assert.ok(during.items.some((item) => item.branch === "fix/unrelated" && !item.reason));
    const { results } = await f.manager.cleanBranches(f.paseo, { token: plan.token, ids: selected.map((item) => item.id) });
    assert.deepEqual(results.map((result) => result.status), names.map(() => "skipped"));
    for (const branch of names) {
      assert.equal((await git(f.root, "rev-parse", "refs/heads/" + branch)).trim(), head);
    }
    assert.equal((await git(f.root, "for-each-ref", "refs/archive")).trim(), "");
    if (operation !== "bisect") await git(cwd, "rebase", "--abort");
    else await git(cwd, "bisect", "reset");
    assert.equal((await git(cwd, "branch", "--show-current")).trim(), name);
    assert.equal((await git(cwd, "rev-parse", "HEAD")).trim(), head);
  });
}

test("Bot manual cleanup verifies the remote merge and never deletes a branch", async t => {
  const f = await fixture(t);
  const { workspace, path, branch } = await f.add("feature/bot-task");
  Object.assign(workspace, { parentWorkspaceId: "bot-home", createdAt: "today" });
  const run = () => f.manager.cleanBotTask(f.paseo, structuredClone(workspace), false, async () => true);
  f.setEvidence({ ...merged, merge: "unmerged" });
  assert.match(await run(), /未确认/);
  f.setEvidence(merged);
  await writeFile(join(path, "new"), "user data");
  assert.match(await run(), /修改/);
  await rm(join(path, "new"));
  workspace.pinnedAt = "today";
  assert.ok(await run());
  workspace.pinnedAt = null;
  assert.deepEqual(f.archive, []);
  assert.equal(await run(), "");
  assert.deepEqual(f.archive, [workspace.id]);
  assert.equal(await git(f.root, "rev-parse", branch), await git(path, "rev-parse", "HEAD"));
});

test("Bot local checkout stays intact and requires clean default HEAD and closed sessions", async t => {
  const f = await fixture(t);
  const remote = join(f.base, "upstream.git");
  await git(f.root, "clone", "--bare", f.root, remote);
  await git(f.root, "remote", "add", "origin", remote);
  const ws = { id: "task", projectId: "project", parentWorkspaceId: "parent", createdAt: "created",
    workspaceKind: "local_checkout", projectKind: "git", workspaceDirectory: f.root, projectRootPath: f.root,
    status: "done", scripts: [] } as unknown as Workspace;
  f.records.push(ws);
  const run = (auto = true) => f.manager.cleanBotTask(f.paseo, structuredClone(ws), auto, async () => true);
  assert.match(await run(), /尚无/);
  const agent = { workspaceId: ws.id, status: "idle" } as Agent;
  f.agents.push(agent);
  assert.match(await run(), /会话/);
  agent.status = "closed";
  f.terminals.push("terminal");
  assert.match(await run(), /终端/);
  f.terminals.pop();
  await writeFile(join(f.root, "user.txt"), "user data");
  assert.match(await run(), /未提交/);
  await git(f.root, "add", "user.txt");
  await git(f.root, "commit", "-qm", "local only");
  assert.match(await run(), /默认分支/);
  assert.deepEqual(f.archive, []);
  await git(f.root, "push", "origin", "main");
  assert.equal(await run(), "");
  assert.deepEqual(f.archive, [ws.id]);
  assert.ok((await lstat(join(f.root, "user.txt"))).isFile());
});

test("ordinary directories are archive-only and a late takeover cancels cleanup", async t => {
  const f = await fixture(t);
  const path = join(f.base, "local");
  await mkdir(path);
  await writeFile(join(path, "notes"), "retain");
  const ws = { id: "task", projectId: "project", parentWorkspaceId: "parent", createdAt: "now",
    workspaceKind: "directory", projectKind: "non_git", workspaceDirectory: path, projectRootPath: path,
    status: "done", scripts: [] } as unknown as Workspace;
  f.records.push(ws);
  assert.ok(await f.manager.cleanBotTask(f.paseo, structuredClone(ws), false, async () => {
    ws.pinnedAt = "now";
    return true;
  }));
  assert.deepEqual(f.archive, []);
  ws.pinnedAt = null;
  assert.equal(await f.manager.cleanBotTask(f.paseo, ws, false, async () => true), "");
  assert.deepEqual(f.archive, ["task"]);
  assert.ok((await lstat(join(path, "notes"))).isFile());
});
