import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { registerLocalTs } from "../../test-support/local-ts.mjs";
import { test } from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import type { SupervisorSettings } from "../../shared/supervisor-workspaces";

const loader = registerLocalTs();
const { taskOwnerLookup, TASK_BOT } = await import("../../shared/bot-workspaces");
const { registerBotCleanup, ownedTask } = await import("./bot-cleanup");
const { upstreamOwnerId } = await import("../../shared/upstream-bots");
const { botCleanupHistory, cleanupBotTask } = await import("../../shared/bot-cleanup");
const { createGrantStore, CREATION_KEY, fingerprint } = await import("./grants");
const { registerSupervisorWorkspaces } = await import("./supervisor");
const {
  isSupervisorSource, showSupervisorInRecent, supervisorSchema, supervisorTitle, WORKSPACE_SOURCE, SUPERVISOR_AGENT,
} = await import("../../shared/supervisor-workspaces");
loader.deregister();

const source = { [WORKSPACE_SOURCE]: "supervisor" };
const defaults = supervisorSchema.parse({});
test("defaults separate naming, visibility, reminders and opt-in cleanup", () => {
  assert.deepEqual(defaults, {
    autoName: true, prefix: "主管｜", label: "主管创建", showInRecent: true, remindAfterMerge: true, autoArchive: false,
    autoArchiveBotLocal: false, autoArchiveBot: false, archiveClosedTasks: false, deleteMergedBranch: false,
  });
  assert.equal(supervisorTitle("主管｜主管｜查找", defaults), "主管｜查找");
  assert.equal(supervisorTitle("主管｜查找", { ...defaults, prefix: "任务｜" }), "任务｜查找");
  assert.equal(supervisorTitle("主管｜查找", { ...defaults, autoName: false }), "查找");
  assert.equal(supervisorSchema.safeParse({ prefix: "   " }).success, false);
  assert.equal(supervisorSchema.parse({ label: "   " }).label, "");
  const row = { kind: "worktree", parentWorkspace: {}, metadata: source };
  assert.equal(showSupervisorInRecent(row, true), true);
  assert.equal(showSupervisorInRecent(row, false), false);
  assert.equal(showSupervisorInRecent({ ...row, parentWorkspace: null }, false), true);
  assert.equal(showSupervisorInRecent({ ...row, kind: "directory" }, false), true);
  assert.equal(showSupervisorInRecent({ ...row, metadata: {} }, false), true);
  for (const key of ["paseo-plus.bot-id", "paseo-plus.bot-topic-workspace", "paseo-plus.factory.owner"]) {
    assert.equal(isSupervisorSource({ ...source, [key]: "id" }), false);
  }
});

function harness(options: Partial<SupervisorSettings> = {}, grants = createGrantStore(), resolver?: Parameters<typeof registerSupervisorWorkspaces>[3],
  cleanup?: Parameters<typeof registerSupervisorWorkspaces>[4], upstream?: Parameters<typeof registerSupervisorWorkspaces>[5]) {
  const config = { status: "ready", revision: "v1", values: { ...defaults, ...options } };
  const calls = { writes: 0, deleteBranch: false, notices: 0, archives: 0, released: 0, streams: 0, labels: [] as string[] };
  let onWrite = () => {};
  const hooks = new Map<string, (payload: unknown, context: unknown) => Promise<typeof request | undefined>>();
  let change = (_state: unknown) => {};
  let update = (_message: unknown) => {};
  const server = {
    registerSettings: () => ({
      read: async () => config,
      subscribe: (listener: typeof change) => { change = listener; return () => {}; },
    }),
    addHook(name: string, hook: never) {
      hooks.set(name, hook);
      return () => hooks.delete(name);
    },
    notifications: { send: async () => { calls.notices++; return { status: "sent" }; } },
  } as unknown as PluginServerContext;
  const request = {
    title: "主管｜查找", callerAgentId: "caller", metadata: { ...source, keep: "unchanged" } as Record<string, unknown>,
    source: { kind: "worktree", action: "branch-off", branchName: "feature" },
  };
  const actor = { id: "caller", workspaceId: "parent", metadata: {} as Record<string, string>, labels: {} as Record<string, string> };
  const pr = { isMerged: false, headRefName: "feature", url: "https://github.com/test/example/pull/1" };
  const ws = {
    id: "child", parentWorkspaceId: "parent", projectId: "project", projectRootPath: "root", workspaceDirectory: "tree",
    workspaceKind: "worktree", createdAt: "today", title: "查找", status: "done",
    gitRuntime: { currentBranch: "feature", isPaseoOwnedWorktree: true },
    githubRuntime: { pullRequest: pr }, metadata: request.metadata,
  };
  const paseo = {
    agents: { ref: () => ({ refresh: async () => ({ agent: actor }) }) },
    workspaces: {
      ref: (id: string) => ({
        refresh: async () => id === "parent" ? { id, background: true } : ws,
        setLabel: async (label: string, options: unknown) => {
          assert.deepEqual(options, { assigned: true });
          calls.labels.push(label);
        },
        setMetadata: async (patch: object) => {
          calls.writes++;
          Object.assign(ws.metadata, patch);
          onWrite();
        },
      }),
      list: async () => {
        calls.streams++;
        return { entries: [ws], pageInfo: { hasMore: false }, subscription: {
          subscribe: (observer: { update: typeof update }) => { update = observer.update; return () => {}; },
          release: async () => { calls.released++; },
        } };
      },
    },
  };
  let blocked = false;
  const stop = registerSupervisorWorkspaces(server, async (_p, _w, _url, authorized, remove) => {
    if (!await authorized()) return false;
    if (blocked) return false;
    calls.deleteBranch = !!await remove?.();
    calls.archives++;
    return true;
  }, grants, resolver, cleanup, upstream);
  const call = (name: string, input: unknown, origin?: unknown) => hooks.get(name)!(input, { paseo, origin });
  const after = (agentId: unknown = "caller") =>
    call("workspace.create.after", { workspace: { ...ws, metadata: { ...ws.metadata }, cwd: "tree" } }, { agentId });
  const emit = () => update({ type: "workspace_update", payload: { kind: "upsert", workspace: ws } });
  async function create() {
    const prepared = await call("workspace.create.before", { request });
    ws.metadata = prepared?.metadata ?? request.metadata;
    await call("workspace.create.after", { workspace: { ...ws, cwd: "tree" } });
    await tick();
    return prepared;
  }
  function toggle(enabled: boolean) {
    config.values.autoArchive = enabled;
    change(config);
  }
  return { actor, calls, create, call, after, emit, hooks, pr, request, stop, toggle, ws, config, grants, paseo,
    onWrite(callback: () => void) { onWrite = callback; },
    block(value: boolean) { blocked = value; },
    async restore() { await grants.ready; stop.observe(paseo as never); await tick(); },
  };
}

test("MCP creation persists a merge-only grant and retains the branch after restart", async t => {
  const dir = await mkdtemp(join(tmpdir(), "mcp-grants-"));
  t.after(() => rm(dir, { recursive: true }));
  const file = join(dir, "grants.json");
  const options = { autoArchive: true, deleteMergedBranch: true, archiveClosedTasks: true };
  const h = harness(options, createGrantStore(file));
  await h.after();
  assert.equal(h.ws.metadata[SUPERVISOR_AGENT], "caller");
  assert.ok(h.ws.metadata[CREATION_KEY]);
  assert.equal(h.ws.metadata.keep, "unchanged");
  assert.deepEqual(h.grants.get(h.ws.id), { id: h.ws.id, revision: "v1", proof: fingerprint(h.ws as never),
    checkout: false, closedTasks: false, deleteBranch: false });
  assert.equal(h.calls.archives, 0);
  await h.stop();
  const restored = harness(options, createGrantStore(file));
  restored.ws.metadata = h.ws.metadata;
  restored.pr.isMerged = true;
  await restored.restore();
  await restored.stop();
  assert.equal(restored.calls.archives, 1);
  assert.equal(restored.calls.deleteBranch, false);
  assert.deepEqual(JSON.parse(await readFile(file, "utf8")), []);
});

test("unwarmed gitRuntime at create.after signs from persisted worktreeSlug and branch, then archives once warmed", async t => {
  for (const mode of ["supervisor", "upstream-bot", "before-after", "missing-slug", "missing-branch", "detached-later", "unowned-later"]) {
    const dir = await mkdtemp(join(tmpdir(), "unwarmed-grants-"));
    t.after(() => rm(dir, { recursive: true }));
    const file = join(dir, "grants.json");
    const isBot = mode === "upstream-bot";
    const botId = upstreamOwnerId("bot");
    const h = harness(
      { autoArchive: !isBot, autoArchiveBot: isBot, deleteMergedBranch: true },
      createGrantStore(file),
      undefined,
      undefined,
      { findOwner: async id => id === botId ? { id, name: "Bot" } : undefined },
    );
    if (isBot) {
      h.actor.labels["paseo-bots.bot"] = "bot";
      h.ws.metadata = { [`"${WORKSPACE_SOURCE}"`]: "supervisor" };
    }
    const warmRuntime = h.ws.gitRuntime;
    Object.assign(h.ws, {
      gitRuntime: undefined,
      branch: mode === "missing-branch" ? null : "feature",
      worktreeSlug: mode === "missing-slug" ? undefined : "feature",
    });
    if (mode === "before-after") await h.create();
    else await h.after();
    const shouldIssue = mode !== "missing-slug" && mode !== "missing-branch";
    assert.equal(Boolean(h.grants.get(h.ws.id)), shouldIssue, mode);
    if (!shouldIssue) {
      assert.equal(h.calls.writes, 0, mode);
      await h.stop();
      continue;
    }
    if (isBot) {
      assert.equal(h.ws.metadata[TASK_BOT], botId);
      assert.deepEqual(h.calls.labels, []);
    }
    Object.assign(h.ws, {
      gitRuntime: mode === "detached-later"
        ? { currentBranch: null, isPaseoOwnedWorktree: true }
        : mode === "unowned-later"
          ? { currentBranch: "feature", isPaseoOwnedWorktree: false }
          : warmRuntime,
    });
    h.pr.isMerged = true;
    h.emit();
    await tick();
    const shouldArchive = mode === "supervisor" || mode === "upstream-bot" || mode === "before-after";
    assert.equal(h.calls.archives, shouldArchive ? 1 : 0, mode);
    assert.equal(h.calls.deleteBranch, mode === "before-after", mode);
    await h.stop();
  }
});

test("marked MCP worktrees keep labels and reminders when supervisor signing is skipped", async () => {
  for (const scenario of ["bot-only", "unavailable", "mismatched"]) {
    const h = harness({ autoArchive: scenario !== "bot-only", autoArchiveBot: true });
    if (scenario === "unavailable") h.paseo.agents.ref = () => ({ refresh: async () => { throw new Error("offline"); } });
    if (scenario === "mismatched") h.actor.workspaceId = "other";
    await h.after();
    await tick();
    assert.equal(h.calls.streams, 1, scenario);
    assert.deepEqual(h.calls.labels, ["主管创建"], scenario);
    assert.equal(h.calls.writes, 0);
    assert.equal(h.grants.get(h.ws.id), undefined);
    h.pr.isMerged = true;
    h.emit();
    await tick();
    assert.equal(h.calls.notices, 1);
    assert.equal(h.calls.archives, 0);
    await h.stop();
  }
});

test("after refuses forged authority, unsafe worktrees and excluded callers", async () => {
  for (const scenario of ["missing", "forged", "wrong-id", "parent", "archived", "internal", "excluded",
    "disabled", "untrusted", "archivedAt", "background", "pinnedAt", "archivingAt", "internal-tree",
    "factory", "task", "unknown-key", "not-owned", "unmarked", "wrong-path", "wrong-project", "directory"]) {
    const h = harness({ autoArchive: scenario !== "disabled", autoArchiveBot: true });
    if (scenario === "forged") h.ws.metadata[SUPERVISOR_AGENT] = "caller";
    if (scenario === "wrong-id") h.actor.id = "other";
    if (scenario === "parent") h.actor.workspaceId = "other";
    if (scenario === "archived") Object.assign(h.actor, { archivedAt: "now" });
    if (scenario === "internal") Object.assign(h.actor, { internal: true });
    if (scenario === "excluded") h.actor.labels["paseo.parent-agent-id"] = "parent-agent";
    if (["untrusted", "archivedAt", "background", "pinnedAt", "archivingAt"].includes(scenario)) {
      Object.assign(h.ws, { [scenario]: true });
    }
    if (scenario === "internal-tree") Object.assign(h.ws, { internal: true });
    if (scenario === "factory") h.ws.metadata["paseo-plus.factory.owner"] = "factory";
    if (scenario === "task") h.ws.metadata[TASK_BOT] = "bot";
    if (scenario === "unknown-key") h.ws.metadata[CREATION_KEY] = "invented";
    if (scenario === "not-owned") h.ws.gitRuntime.isPaseoOwnedWorktree = false;
    if (scenario === "unmarked") h.ws.metadata = {};
    if (scenario === "wrong-path") h.ws.workspaceDirectory = "other";
    if (scenario === "directory") h.ws.workspaceKind = "directory";
    const workspace = { ...h.ws, cwd: "tree", projectId: scenario === "wrong-project" ? "other" : h.ws.projectId };
    await h.call("workspace.create.after", { workspace }, scenario === "missing" ? undefined :
      { agentId: scenario === "forged" ? "impostor" : "caller" });
    assert.equal(h.grants.get(h.ws.id), undefined, scenario);
    assert.equal(h.calls.writes, 0, scenario);
    await h.stop();
  }
});

test("after rechecks metadata, identity and continuous consent following the write", async () => {
  for (const scenario of ["key", "caller", "branch", "parent", "pinned", "revoked"]) {
    const h = harness({ autoArchive: true });
    h.onWrite(() => {
      if (scenario === "key") delete h.ws.metadata[CREATION_KEY];
      if (scenario === "caller") h.ws.metadata[SUPERVISOR_AGENT] = "other";
      if (scenario === "branch") h.ws.gitRuntime.currentBranch = "other";
      if (scenario === "parent") h.ws.parentWorkspaceId = "other";
      if (scenario === "pinned") Object.assign(h.ws, { pinnedAt: "now" });
      if (scenario === "revoked") { h.toggle(false); h.toggle(true); }
    });
    await h.after();
    assert.equal(h.calls.writes, 1);
    assert.equal(h.grants.get(h.ws.id), undefined, scenario);
    await h.stop();
  }
});

test("concurrent after events and replays issue only once", async () => {
  const h = harness({ autoArchive: true });
  await Promise.all([h.after(), h.after()]);
  const grant = h.grants.get(h.ws.id);
  assert.ok(grant);
  await h.after();
  assert.equal(h.grants.get(h.ws.id), grant);
  assert.equal(h.calls.writes, 1);
  await h.stop();
});

test("verified quoted supervisor source keeps labels and reminders without archive permission", async () => {
  const h = harness();
  h.ws.metadata = { [`"${WORKSPACE_SOURCE}"`]: "supervisor" };
  await h.after();
  await tick();
  assert.equal(h.ws.metadata[WORKSPACE_SOURCE], "supervisor");
  assert.equal(h.ws.metadata[CREATION_KEY], undefined);
  assert.equal(h.grants.get(h.ws.id), undefined);
  assert.deepEqual(h.calls.labels, ["主管创建"]);
  h.pr.isMerged = true;
  h.emit();
  await tick();
  assert.equal(h.calls.notices, 1);
  assert.equal(h.calls.archives, 0);
  await h.stop();
});

test("only a non-conflicting quoted source can be normalized on verified MCP creation", async () => {
  for (const mode of ["quoted", "conflicting", "factory", "wrong-value"]) {
    const h = harness({ autoArchive: true, deleteMergedBranch: true });
    h.ws.metadata = { [`"${WORKSPACE_SOURCE}"`]: mode === "wrong-value" ? "other" : "supervisor" };
    if (mode === "conflicting") h.ws.metadata[WORKSPACE_SOURCE] = "other";
    if (mode === "factory") h.ws.metadata["paseo-plus.factory.runId"] = "run";
    await h.after();
    if (mode === "quoted") {
      assert.equal(h.ws.metadata[WORKSPACE_SOURCE], "supervisor");
      assert.equal(h.ws.metadata[SUPERVISOR_AGENT], h.actor.id);
      assert.deepEqual(h.calls.labels, ["主管创建"]);
    } else {
      assert.equal(h.calls.writes, 0);
      assert.equal(h.grants.get(h.ws.id), undefined);
    }
    h.pr.isMerged = true;
    h.emit();
    await tick();
    assert.equal(h.calls.archives, mode === "quoted" ? 1 : 0);
    assert.equal(h.calls.deleteBranch, false);
    await h.stop();
  }
});

test("an origin never replaces before decisions or overrides checkout consent", async () => {
  for (const action of ["branch-off", "checkout", "mismatch"]) {
    const h = harness({ autoArchive: true, deleteMergedBranch: true });
    if (action === "checkout") Object.assign(h.request.source, { action, refName: "feature" });
    const prepared = await h.call("workspace.create.before", { request: h.request });
    assert.ok(prepared);
    h.ws.metadata = prepared.metadata;
    if (action === "mismatch") h.ws.gitRuntime.currentBranch = "other";
    await h.after();
    await h.after();
    assert.equal(h.calls.writes, 0);
    assert.equal(h.grants.get(h.ws.id)?.deleteBranch, action === "branch-off" ? true : undefined);
    h.pr.isMerged = true;
    h.emit();
    await tick();
    assert.equal(h.calls.archives, action === "branch-off" ? 1 : 0);
    assert.equal(h.calls.deleteBranch, action === "branch-off");
    await h.stop();
  }
});

test("only marked child worktrees get native labels and a single merged-PR reminder", async () => {
  const h = harness({ prefix: "任务｜" });
  const prepared = await h.create();
  assert.equal(prepared?.title, "任务｜查找");
  assert.equal(prepared?.metadata.keep, "unchanged");
  assert.equal(prepared?.metadata[SUPERVISOR_AGENT], "caller");
  assert.deepEqual(h.calls.labels, ["主管创建"]);
  await h.call("agent.turn.after", {});
  assert.equal(h.calls.streams, 1);
  h.pr.isMerged = true;
  h.pr.headRefName = "other";
  h.emit();
  await tick();
  assert.equal(h.calls.notices, 0);
  h.pr.headRefName = "feature";
  h.emit();
  h.emit();
  await tick();
  h.emit();
  await tick();
  assert.equal(h.calls.notices, 1);
  assert.equal(h.calls.archives, 0);
  await h.stop();
  assert.equal(h.hooks.size, 0);
  assert.equal(h.calls.released, 1);
});

test("ordinary workspaces, Bot callers, disabled labels and disabled reminders stay untouched", async () => {
  const h = harness();
  assert.equal(await h.call("workspace.create.before", { request: { ...h.request, metadata: {} } }), undefined);
  assert.equal(await h.call("workspace.create.before", { request: { ...h.request, source: { kind: "directory" } } }), undefined);
  h.actor.metadata["paseo-plus.bot-id"] = "bot";
  await h.create();
  assert.deepEqual(h.calls.labels, []);
  await h.stop();
  const silent = harness({ label: "", remindAfterMerge: false });
  await silent.create();
  silent.pr.isMerged = true;
  silent.emit();
  await tick();
  assert.deepEqual(silent.calls.labels, []);
  assert.equal(silent.calls.notices, 0);
  await silent.stop();
});

test("cleanup requires opt-in at creation, verified caller, new branch and continuous permission", async () => {
  for (const scenario of ["new", "late", "revoked", "other", "checkout", "no-caller"]) {
    const h = harness({ autoArchive: scenario !== "late" });
    if (scenario === "other") h.actor.workspaceId = "other";
    if (scenario === "checkout") h.request.source.action = "checkout";
    if (scenario === "no-caller") h.request.callerAgentId = "";
    await h.create();
    if (scenario === "revoked") h.toggle(false);
    h.toggle(true);
    h.pr.isMerged = true;
    h.emit();
    await tick();
    assert.equal(h.calls.archives, scenario === "new" ? 1 : 0, scenario);
    assert.equal(h.calls.notices, scenario === "new" ? 0 : 1, scenario);
    await h.stop();
  }
});

test("restores only verified creation records across reloads and persists revocation", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "worktree-grants-"));
  t.after(() => rm(dir, { recursive: true }));
  const file = join(dir, "grants.json");
  const options = { autoArchive: true, deleteMergedBranch: true };
  const first = harness(options, createGrantStore(file));
  await first.create();
  await first.stop();
  const data = await readFile(file, "utf8");
  assert.doesNotMatch(data, /caller|feature|github|supervisorCreation/);
  for (const scenario of ["changed-parent", "missing-key", "disabled", "different-settings", "corrupt", "valid"]) {
    await writeFile(file, scenario === "corrupt" ? "{" : data);
    const next = harness(options, createGrantStore(file));
    next.ws.metadata = structuredClone(first.ws.metadata);
    if (scenario === "changed-parent") next.ws.parentWorkspaceId = "other";
    if (scenario === "missing-key") delete next.ws.metadata["paseo-plus.supervisorCreation"];
    if (scenario === "different-settings") next.config.revision = "v2";
    if (scenario === "disabled") next.toggle(false);
    next.pr.isMerged = true;
    await next.restore();
    await next.stop();
    assert.equal(next.calls.archives, scenario === "valid" ? 1 : 0, scenario);
    assert.equal(next.calls.deleteBranch, scenario === "valid");
    if (["disabled", "valid", "different-settings"].includes(scenario)) {
      assert.deepEqual(JSON.parse(await readFile(file, "utf8")), []);
    }
  }
});

test("checkout review requires opt-in and only archives the worktree after the last session closes", async () => {
  const h = harness({ autoArchive: true, archiveClosedTasks: true, deleteMergedBranch: true });
  Object.assign(h.request.source, { action: "checkout", refName: "feature" });
  h.block(true);
  await h.create();
  h.pr.isMerged = true;
  h.emit();
  await tick();
  assert.equal(h.calls.archives, 0);
  assert.equal(h.calls.notices, 1);
  h.block(false);
  await h.call("agent.close.after", { agent: { workspaceId: h.ws.id } });
  await tick();
  assert.equal(h.calls.archives, 1);
  assert.equal(h.calls.deleteBranch, false);
  await h.stop();
});

test("completed tasks without PRs require opt-in at creation and ignore a pending or mismatched PR", async () => {
  for (const scenario of ["default", "closed", "open", "different-pr"]) {
    const h = harness({ autoArchive: true, archiveClosedTasks: scenario !== "default" });
    if (scenario === "different-pr") {
      Object.assign(h.request.source, { action: "checkout", githubPrNumber: 12 });
      Object.assign(h.pr, { number: 14, isMerged: true });
    } else if (scenario !== "open") Object.assign(h.ws, { githubRuntime: null });
    await h.create();
    assert.equal(h.calls.archives, scenario === "closed" ? 1 : 0, scenario);
    await h.stop();
  }
});

const taskBot = { id: "bot", threads: [{ agentId: "caller", workspaceId: "parent" }] } as import("../../shared/bots").BotRecord;
test("MCP Bot ownership and observation survive disabled cleanup without supervisor labels or reminders", async () => {
  for (const original of [false, true]) for (const autoArchive of [false, true]) for (const marked of [false, true]) {
    const botId = original ? upstreamOwnerId("bot") : "bot";
    const h = harness({ autoArchive }, createGrantStore(), async () => original ? undefined : taskBot,
      undefined, { findOwner: async id => id === botId ? { id, name: "Bot" } : undefined });
    if (original) h.actor.labels["paseo-bots.bot"] = "bot";
    else h.actor.metadata["paseo-plus.bot-id"] = "bot";
    h.ws.metadata = marked ? { ...source } : {};
    await Promise.all([h.after(), h.after()]);
    await tick();
    assert.deepEqual(h.ws.metadata, { ...source, [SUPERVISOR_AGENT]: h.actor.id, [TASK_BOT]: botId });
    assert.equal(h.calls.writes, 1);
    assert.equal(h.calls.streams, 1);
    assert.equal(h.grants.get(h.ws.id), undefined);
    assert.deepEqual(h.calls.labels, []);
    h.pr.isMerged = true;
    h.emit();
    await tick();
    assert.equal(h.calls.archives, 0);
    assert.equal(h.calls.notices, 0);
    assert.equal(h.calls.writes, 1);
    await h.stop();
  }
});

test("MCP Bot tasks need independent permission and live ownership at creation and merge", async () => {
  for (const original of [false, true]) for (const scenario of ["disabled", "missing", "lost", "merged"]) {
    let known = scenario !== "missing";
    const botId = original ? upstreamOwnerId("bot") : "bot";
    const upstream = { findOwner: async (id: string) => known && id === upstreamOwnerId("bot") ? { id, name: "Bot" } : undefined };
    const h = harness({ autoArchiveBot: scenario !== "disabled", autoArchive: scenario === "disabled", deleteMergedBranch: true },
      createGrantStore(), async () => !original && known ? taskBot : undefined, undefined, upstream);
    if (original) h.actor.labels["paseo-bots.bot"] = "bot";
    else h.actor.metadata["paseo-plus.bot-id"] = "bot";
    if (scenario !== "disabled") h.ws.metadata = {};
    await h.after();
    const issued = scenario === "lost" || scenario === "merged";
    assert.equal(h.grants.get(h.ws.id)?.botId, issued ? botId : undefined);
    if (issued) {
      assert.equal(h.ws.metadata[TASK_BOT], botId);
      assert.equal(h.ws.metadata[SUPERVISOR_AGENT], h.actor.id);
      assert.equal(h.ws.metadata[WORKSPACE_SOURCE], "supervisor");
      assert.equal(h.grants.get(h.ws.id)?.deleteBranch, false);
      assert.deepEqual(h.calls.labels, []);
    }
    if (scenario === "lost") known = false;
    if (original && issued) {
      assert.ok(botCleanupHistory.input.safeParse({ botId }).success);
      assert.equal(await ownedTask(h.paseo as never, h.ws as never, botId, async () => undefined, upstream), known);
    }
    h.pr.isMerged = true;
    h.emit();
    await tick();
    assert.equal(h.calls.archives, scenario === "merged" ? 1 : 0, scenario);
    assert.equal(h.calls.deleteBranch, false);
    await h.stop();
  }
});

test("upstream helpers, routines and ambiguous identities cannot use either opt-in", async () => {
  for (const label of ["paseo-bots.helper", "paseo-bots.routine", "paseo-plus.bot-id", "invalid", "missing", "ended-legacy"]) {
    const h = harness({ autoArchive: true, autoArchiveBot: true }, createGrantStore(),
      async () => label === "ended-legacy" ? { ...taskBot, threads: [{ ...taskBot.threads[0], endedAt: "now" }] } : taskBot,
      undefined, { findOwner: async id => label === "missing" ? undefined : { id, name: "Bot" } });
    if (label === "ended-legacy") {
      h.actor.metadata["paseo-plus.bot-id"] = "bot";
    } else {
      h.actor.labels["paseo-bots.bot"] = label === "invalid" ? "bad id" : "bot";
      if (label !== "missing" && label !== "invalid") h.actor.labels[label] = "bot";
    }
    await h.after();
    await h.restore();
    h.pr.isMerged = true;
    h.emit();
    await tick();
    assert.equal(h.grants.get(h.ws.id), undefined, label);
    assert.equal(h.ws.metadata[CREATION_KEY], undefined, label);
    assert.deepEqual(h.calls.labels, [], label);
    assert.equal(h.calls.notices, 0, label);
    assert.equal(h.calls.archives, 0, label);
    await h.stop();
  }
});

test("aborted Bot post-write verification never falls back to supervisor labels or reminders", async () => {
  for (const original of [false, true]) for (const cause of ["pinned", "revoked", "proof"]) {
    const botId = original ? upstreamOwnerId("bot") : "bot";
    const h = harness({ autoArchive: true, autoArchiveBot: true }, createGrantStore(),
      async () => original ? undefined : taskBot, undefined,
      { findOwner: async id => id === botId ? { id, name: "Bot" } : undefined });
    if (original) h.actor.labels["paseo-bots.bot"] = "bot";
    else h.actor.metadata["paseo-plus.bot-id"] = "bot";
    h.onWrite(() => {
      if (cause === "pinned") Object.assign(h.ws, { pinnedAt: "now" });
      if (cause === "revoked") { h.toggle(false); h.toggle(true); }
      if (cause === "proof") h.ws.gitRuntime.currentBranch = "other";
    });
    await h.after();
    await h.restore();
    h.pr.isMerged = true;
    h.emit();
    await tick();
    assert.equal(h.grants.get(h.ws.id), undefined, `${original}:${cause}`);
    assert.deepEqual(h.calls.labels, [], `${original}:${cause}`);
    assert.equal(h.calls.notices, 0, `${original}:${cause}`);
    assert.equal(h.calls.archives, 0, `${original}:${cause}`);
    await h.stop();
  }
});

test("before strips supervisor source for upstream bots and routines", async () => {
  for (const label of ["paseo-bots.bot", "paseo-bots.routine"]) {
    const h = harness({ autoArchive: true, deleteMergedBranch: true });
    h.actor.labels[label] = "bot";
    await h.create();
    assert.equal(h.ws.metadata[WORKSPACE_SOURCE], undefined, label);
    assert.equal(h.grants.get(h.ws.id), undefined, label);
    assert.deepEqual(h.calls.labels, [], label);
    await h.stop();
  }
});
test("historical Bot tasks require matching host, parent and a unique registered topic", () => {
  const home = new Map([["parent", "bot"]]);
  const lookup = taskOwnerLookup([taskBot], "host", home);
  const ws = { hostId: "host", parentWorkspace: { id: "parent", hostId: "host" }, parentAgent: null,
    metadata: { ['"' + WORKSPACE_SOURCE + '"']: "supervisor" }, background: false } as unknown as Parameters<typeof lookup>[0];
  assert.equal(lookup(ws)?.bot.id, "bot");
  assert.equal(lookup({ ...ws, hostId: "remote" }), null);
  assert.equal(lookup({ ...ws, metadata: {} }), null);
  assert.equal(lookup({ ...ws, metadata: { ...source, "paseo-plus.factory.owner": "factory" } }), null);
  assert.equal(taskOwnerLookup([taskBot], "host")(ws), null);
  const other = { ...taskBot, threads: [{ ...taskBot.threads[0], agentId: "other" }] };
  assert.equal(taskOwnerLookup([taskBot, other], "host", home)(ws), null);
  assert.equal(lookup({ ...ws, metadata: { ...source, [TASK_BOT]: "other" } }), null);
});

test("Bot cleanup requires independent consent, live ownership and no takeover", async () => {
  for (const scenario of ["disabled", "taken", "changed", "merged"]) {
    let connected = true;
    const h = harness({ autoArchiveBot: scenario !== "disabled", autoArchive: true, deleteMergedBranch: true },
      createGrantStore(), async () => connected ? taskBot : undefined);
    h.actor.metadata["paseo-plus.bot-id"] = "bot";
    h.request.metadata = {};
    await h.create();
    assert.equal(h.ws.metadata[TASK_BOT], "bot");
    assert.deepEqual(h.calls.labels, []);
    h.ws.status = "needs_input";
    h.emit();
    h.emit();
    await tick();
    assert.equal(h.calls.notices, 1);
    if (scenario === "taken") Object.assign(h.ws, { pinnedAt: "now" });
    if (scenario === "changed") connected = false;
    h.ws.status = "done";
    h.pr.isMerged = true;
    h.emit();
    await tick();
    assert.equal(h.calls.archives, scenario === "merged" ? 1 : 0);
    assert.equal(h.calls.deleteBranch, false);
    await h.stop();
  }
});

test("Bot local automatic cleanup uses separate consent, creation proof and a live topic", async () => {
  for (const mode of ["disabled", "reassigned", "pinned", "enabled"]) {
    const calls: string[] = [];
    const cleanup: NonNullable<Parameters<typeof registerSupervisorWorkspaces>[4]> = {
      clean: async (_p, ws, automatic, authorize) => {
        assert.equal(automatic, true);
        if (await authorize(ws)) calls.push(ws.id);
        return "";
      },
      record: async () => { calls.push("log"); return {} as never; },
      flush: async () => {},
    };
    const h = harness({ autoArchiveBot: true, autoArchiveBotLocal: mode !== "disabled" },
      createGrantStore(), async () => taskBot, cleanup);
    h.actor.metadata["paseo-plus.bot-id"] = "bot";
    Object.assign(h.request, { source: { kind: "directory" }, metadata: {} });
    Object.assign(h.ws, { workspaceKind: "directory", gitRuntime: undefined, status: "running" });
    await h.create();
    if (mode === "reassigned") h.ws.parentWorkspaceId = "other";
    if (mode === "pinned") Object.assign(h.ws, { pinnedAt: "now" });
    h.ws.status = "done";
    h.emit();
    await tick();
    assert.deepEqual(calls, mode === "enabled" ? ["child", "log"] : []);
    await h.stop();
  }
});

test("manual cleanup validates legacy parent ownership and creation time, persists and filters history", async t => {
  const dir = await mkdtemp(join(tmpdir(), "task-history-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, "history.json");
  const handlers = new Map<string, (input: unknown, context: unknown) => Promise<unknown>>();
  const server = { handle(contract: { name: string }, fn: never) { handlers.set(contract.name, fn); } } as unknown as PluginServerContext;
  const parent = { id: "parent", metadata: { "paseo-plus.bot-id": "different" } };
  const ws = { id: "task", createdAt: "now", name: "sample", status: "done", workspaceKind: "directory",
    parentWorkspaceId: "parent", projectId: "project", metadata: source, pinnedAt: null as string | null };
  const context = { paseo: { workspaces: { ref: (id: string) => ({ refresh: async () => id === ws.id ? ws : parent }) } } };
  let calls = 0;
  const start = () => registerBotCleanup(server, async () => ({ ...taskBot, scope: { ...taskBot.scope } }),
    async (_p, fresh, auto, authorize) => {
      assert.equal(auto, false);
      assert.ok(await authorize(fresh));
      calls++;
      return "";
    }, file);
  const first = start();
  const input = { id: "task", createdAt: "now", projectId: "project", kind: "directory", botId: "bot" };
  const clean = (body = input) => handlers.get(cleanupBotTask.name)!(body, context);
  await assert.rejects(clean(), /归属/);
  parent.metadata["paseo-plus.bot-id"] = "bot";
  await assert.rejects(clean({ ...input, createdAt: "old" }), /归属/);
  ws.pinnedAt = "now";
  await assert.rejects(clean(), /归属/);
  ws.pinnedAt = null;
  assert.equal(calls, 0);
  const result = await clean();
  assert.ok(cleanupBotTask.output.parse(result).archived);
  await first.flush();
  start();
  const history = handlers.get(botCleanupHistory.name)!;
  assert.deepEqual(await history({ botId: "other" }, context), []);
  assert.deepEqual(await history({ botId: "bot" }, context), [result]);
  assert.equal(calls, 1);
});
