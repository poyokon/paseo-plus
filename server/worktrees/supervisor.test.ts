import assert from "node:assert/strict";
import { registerLocalTs } from "../../test-support/local-ts.mjs";
import { test } from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import type { SupervisorSettings } from "../../shared/supervisor-workspaces";

const loader = registerLocalTs();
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

function harness(options: Partial<SupervisorSettings> = {}) {
  const config = { status: "ready", values: { ...defaults, ...options } };
  const calls = { notices: 0, archives: 0, released: 0, streams: 0, labels: [] as string[] };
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
  const actor = { id: "caller", workspaceId: "parent", metadata: {} as Record<string, string> };
  const pr = { isMerged: false, headRefName: "feature", url: "https://github.com/test/example/pull/1" };
  const ws = {
    id: "child", parentWorkspaceId: "parent", projectId: "project", workspaceDirectory: "tree",
    workspaceKind: "worktree", createdAt: "today", title: "查找", status: "done",
    gitRuntime: { currentBranch: "feature", isPaseoOwnedWorktree: true },
    githubRuntime: { pullRequest: pr }, metadata: request.metadata,
  };
  const paseo = {
    agents: { ref: () => ({ refresh: async () => ({ agent: actor }) }) },
    workspaces: {
      ref: () => ({
        refresh: async () => ws,
        setLabel: async (label: string, options: unknown) => {
          assert.deepEqual(options, { assigned: true });
          calls.labels.push(label);
        },
        setMetadata: async (patch: object) => Object.assign(ws.metadata, patch),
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
  const stop = registerSupervisorWorkspaces(server, async (_p, _w, _url, authorized) => {
    if (!await authorized()) return false;
    calls.archives++;
    return true;
  });
  const call = (name: string, input: unknown) => hooks.get(name)!(input, { paseo });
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
  return { actor, calls, create, call, emit, hooks, pr, request, stop, toggle, ws };
}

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
