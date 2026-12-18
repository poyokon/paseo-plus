import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { updatePaseoPlus } from "./update-paseo-plus.mjs";

const previous = "a".repeat(40);
const target = "b".repeat(40);
const commands = {
  list: ["plugin", "ls", "paseo-plus"],
  update: ["plugin", "update", "paseo-plus", "--ref", target],
  rollback: ["plugin", "update", "paseo-plus", "--ref", previous],
};

function reviewRun(workspaceId, kinds, status = "ready") {
  return {
    id: workspaceId, projectId: "repo", projectName: "repo", workspaceId, workspaceName: workspaceId,
    cwd: "/fake", title: "task", requirement: "task", phase: "review", status,
    createdAt: "2026-12-18", updatedAt: "2026-12-18",
    events: kinds.map((kind, index) => ({
      id: String(index), at: "2026-12-18", phase: "review", slot: "host", kind, detail: kind,
    })),
  };
}

async function setup(t) {
  const directory = await mkdtemp(join(tmpdir(), "paseo-update-test-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const stores = ["a", "b"].map((name) => join(directory, name, "factory-runs.json"));
  const paseoHome = join(directory, "daemon");
  for (const name of ["a", "b"]) await mkdir(join(directory, name));
  await Promise.all(stores.map((path) => writeFile(path, "[]")));
  await writeFile(join(directory, "inventory.json"), JSON.stringify({ paseoHome, stores }));
  const journal = () => readFile(join(directory, "journal.json"), "utf8").then(JSON.parse);
  const setRuns = (index, runs) => writeFile(stores[index], JSON.stringify(runs));
  const calls = [];
  let revision = previous;
  const host = {
    onList: async () => {},
    onUpdate: async () => [{ id: "paseo-plus", outcome: "updated" }],
    remote: "https://github.com/poyokon/paseo-plus.git",
  };
  async function runPaseo(args) {
    assert.deepEqual(args.slice(-3), ["--home", paseoHome, "--json"]);
    const command = args.slice(0, -3);
    calls.push(command);
    if (command[1] === "ls") {
      assert.deepEqual(command, commands.list);
      await host.onList();
      return [{
        id: "paseo-plus", status: "running", enabled: true,
        installation: { currentRevision: revision, identity: { kind: "git", remote: host.remote, pluginPath: "." } },
      }];
    }
    assert.deepEqual(command.slice(0, -1), commands.update.slice(0, -1));
    revision = command.at(-1);
    return host.onUpdate();
  }
  const run = (action, selected = target, waitSeconds) =>
    updatePaseoPlus({ directory, action, target: selected, runPaseo, waitSeconds });
  return { calls, host, journal, stores, setRuns, run, setRevision: (value) => { revision = value; } };
}

test("有界等待空闲后复核并应用，期间拒绝并发应用", async (t) => {
  const h = await setup(t);
  await h.setRuns(1, [reviewRun("merge", ["pr_merging"])]);
  const listed = Promise.withResolvers();
  h.host.onList = async () => listed.resolve();
  const applying = h.run("apply", target, 5);
  await Promise.race([listed.promise, applying]);
  await assert.rejects(h.run("apply"), /已锁定/);
  assert.deepEqual(h.calls, [commands.list]);
  await h.setRuns(1, []);
  assert.equal((await applying).outcome, "updated");
  assert.deepEqual(h.calls, [commands.list, commands.list, commands.update, commands.list]);
  assert.equal((await h.run("apply", target, 5)).outcome, "current");
});

test("重启中断的 builder 即使没有交付或检查事件也阻止更新", async (t) => {
  const h = await setup(t);
  await h.setRuns(0, [{
    ...reviewRun("restarted", ["run_interrupted"], "interrupted"),
    phase: "build",
    activeSlot: "builder",
    activeAgentId: null,
    slotAgentIds: { builder: "possibly-still-writing" },
    lastError: "服务重启导致任务中断，可一键续跑",
  }]);
  assert.deepEqual((await h.run()).busy, ["restarted"]);
  assert.equal((await h.run("apply")).outcome, "deferred");
  assert.equal((await h.journal()).stage, "pending");
  assert.deepEqual(h.calls, [commands.list, commands.list]);
});

test("岗位回执已保存但原会话仍未结束时推迟更新", async (t) => {
  const h = await setup(t);
  const ready = reviewRun("reviewer-draining", []);
  const slotExecution = {
    id: "eba879cb-77df-44f4-ab8c-20e3ccd92cd8", agentId: "original-reviewer",
    workspaceId: ready.workspaceId, slot: "reviewer", requirementRevision: 1,
    reworkRound: 0, received: true,
  };
  await h.setRuns(0, [{ ...ready, slotExecution }]);
  assert.deepEqual((await h.run("apply")).busy, [ready.id]);
  await h.setRuns(0, [{ ...ready, slotExecution, recoveryPending: true }]);
  assert.deepEqual((await h.run("apply")).busy, [ready.id]);
  await h.setRuns(0, [{ ...ready, slotExecution: null, recoveryPending: false }]);
  assert.equal((await h.run("apply")).outcome, "updated");
  assert.deepEqual(h.calls.filter((call) => call[1] !== "ls"), [commands.update]);
});

test("其他工作区转为空闲后仍等待中断任务，超时保留待办，安全后仅更新一次", async (t) => {
  const h = await setup(t);
  const dirty = {
    ...reviewRun("dirty", ["run_interrupted", "reconcile_held"], "interrupted"),
    phase: "build",
    lastError: "中断对账保留（dirty_worktree）：工作树存在未提交改动",
  };
  const paused = {
    ...reviewRun("paused", ["run_paused"], "interrupted"),
    phase: "build",
    slotAgentIds: { builder: "unconfirmed" },
  };
  paused.events[0].slot = "user";
  await h.setRuns(0, [dirty, paused]);
  await h.setRuns(1, [reviewRun("merge", ["pr_merging"])]);
  h.host.onList = async () => h.setRuns(1, [reviewRun("merge", ["pr_merging", "delivery_completed"], "done")]);
  assert.deepEqual(await h.run("apply", target, 1), {
    outcome: "deferred", reason: "timeout", current: previous, target, busy: ["dirty", "paused"],
  });
  assert.equal((await h.journal()).stage, "pending");
  assert.deepEqual(h.calls, [commands.list]);

  h.host.onList = async () => h.setRuns(0, [reviewRun("dirty", [], "done"), reviewRun("paused", [], "canceled")]);
  assert.equal((await h.run("apply", target, 5)).outcome, "updated");
  assert.equal((await h.run("apply", target, 5)).outcome, "current");
  assert.deepEqual(h.calls.filter((call) => call[1] !== "ls"), [commands.update]);
});

test("等待超时保留待办，状态未知拒绝，等待期间版本变化不再应用", async (t) => {
  const h = await setup(t);
  await h.setRuns(1, [reviewRun("merge", ["pr_merging"])]);
  await assert.rejects(h.run("check", target, 1), /有界等待/);
  await assert.rejects(h.run("apply", target, 0), /有界等待/);
  assert.deepEqual(await h.run("apply", target, 1), {
    outcome: "deferred", reason: "timeout", current: previous, target, busy: ["merge"],
  });
  assert.equal((await h.journal()).stage, "pending");

  h.host.onList = () => rm(h.stores[1]);
  await assert.rejects(h.run("apply", target, 5), /无法确认工厂状态/);
  assert.equal((await h.journal()).target, target);

  await h.setRuns(1, [reviewRun("merge", ["pr_merging"])]);
  h.host.onList = async () => {
    h.setRevision("c".repeat(40));
    await h.setRuns(1, []);
  };
  await assert.rejects(h.run("apply", target, 5), /当前版本已变化/);
  assert.equal((await h.journal()).stage, "pending");
  assert.ok(h.calls.every((call) => call[1] === "ls"));
});

test("只读检查，另一个工作区合并期间推迟，静止后仅更新一次且无需重载", async (t) => {
  const h = await setup(t);
  await h.setRuns(0, [reviewRun("idle", [])]);
  await h.setRuns(1, [reviewRun("merge", ["pr_merging", "repo_pr_merged"])]);
  assert.equal((await h.run()).outcome, "deferred");
  await assert.rejects(h.journal(), { code: "ENOENT" });
  assert.deepEqual(await h.run("apply"), { outcome: "deferred", current: previous, target, busy: ["merge"] });
  assert.equal((await h.journal()).target, target);
  assert.ok(h.calls.every((call) => call[1] === "ls"));
  await h.setRuns(1, [reviewRun("merge", ["pr_merging", "delivery_completed"], "done")]);
  await assert.rejects(h.run("apply", "c".repeat(40)), /目标或当前版本已变化/);
  assert.equal((await h.run("apply")).outcome, "updated");
  assert.equal((await h.run("apply")).outcome, "current");
  assert.deepEqual(h.calls.filter((call) => call[1] !== "ls"), [commands.update]);
});

test("终态保留的未闭合交付和合并事件不阻塞应用或回退", async (t) => {
  const h = await setup(t);
  await h.setRuns(0, [
    { ...reviewRun("discarded-ci", ["ci_waiting", "run_discarded"], "canceled"), phase: "canceled" },
    { ...reviewRun("discarded-merge", ["pr_merging", "run_interrupted", "run_discarded"], "canceled"), phase: "canceled" },
  ]);
  await h.setRuns(1, [
    { ...reviewRun("discarded-delivery", ["delivery_started", "run_interrupted", "run_discarded"], "canceled"), phase: "canceled" },
    { ...reviewRun("done", ["delivery_started", "pr_merging"], "done"), phase: "done" },
  ]);
  assert.deepEqual((await h.run()).busy, []);
  assert.equal((await h.run("apply", target, 1)).outcome, "updated");
  assert.equal((await h.run("rollback")).outcome, "rolled-back");
  assert.deepEqual(h.calls.filter((call) => call[1] !== "ls"), [commands.update, commands.rollback]);
});

test("CI 返工和请求改动结束旧自动交付，新自动交付仍会阻塞", async (t) => {
  const h = await setup(t);
  const rework = ["delivery_started", "pr_opening", "ci_waiting", "ci_rework"];
  await h.setRuns(0, [{ ...reviewRun("rework", rework, "failed"), phase: "build" }]);
  await h.setRuns(1, [reviewRun("changes", ["delivery_started", "pr_merging", "changes_requested"])]);
  assert.deepEqual((await h.run()).busy, []);

  await h.setRuns(0, [reviewRun("new-ci", [...rework, "pr_opening", "ci_waiting"])]);
  assert.deepEqual((await h.run("apply")).busy, ["new-ci"]);
  assert.equal((await h.journal()).stage, "pending");
  assert.deepEqual(h.calls, [commands.list, commands.list]);
});

test("默认需求变更结束旧交付，新交付仍阻止回退直至结算", async (t) => {
  const h = await setup(t);
  const manual = ["delivery_started", "remote_delivery_paused", "requirement_changed"];
  const automatic = ["pr_opening", "ci_waiting", "pr_merging", "remote_delivery_paused", "requirement_changed"];
  await h.setRuns(0, [{ ...reviewRun("manual", manual, "failed"), phase: "build" }]);
  await h.setRuns(1, [reviewRun("automatic", automatic)]);
  assert.deepEqual((await h.run()).busy, []);
  assert.equal((await h.run("apply")).outcome, "updated");

  await h.setRuns(0, [reviewRun("manual", [...manual, "delivery_started"])]);
  await h.setRuns(1, [reviewRun("automatic", [...automatic, "pr_opening", "ci_waiting"])]);
  assert.deepEqual((await h.run("rollback")).busy, ["manual", "automatic"]);
  assert.deepEqual(h.calls.filter((call) => call[1] !== "ls"), [commands.update]);

  await h.setRuns(0, [reviewRun("manual", [...manual, "pr_ready"])]);
  await h.setRuns(1, [reviewRun("automatic", [...automatic, "pr_opening", "ci_waiting", "pr_ready"])]);
  assert.equal((await h.run("rollback")).outcome, "rolled-back");
  assert.deepEqual(h.calls.filter((call) => call[1] !== "ls"), [commands.update, commands.rollback]);
});

test("#91 在途标记阻止应用，结算后保留的交付意图不阻塞更新或回退", async (t) => {
  const h = await setup(t);
  const intent = {
    projectId: "repo", workspaceId: "automatic", cwd: "/fake", projectCwd: "/fake-project",
    branch: "factory/task", baseSha: previous, targetBranch: "main",
    host: "github.com", slug: "example/repo", platform: "github", headSha: target,
    step: "merge", prNumber: 7,
  };
  const automatic = {
    ...reviewRun("automatic", ["pr_merging", "pr_ready"]),
    remoteActivity: "automatic", remoteDelivery: [intent],
  };
  const manual = {
    ...reviewRun("manual", []), remoteActivity: "manual",
  };
  await h.setRuns(0, [manual]);
  await h.setRuns(1, [automatic]);
  assert.deepEqual((await h.run("apply")).busy, ["manual", "automatic"]);
  assert.equal((await h.journal()).stage, "pending");
  assert.deepEqual(h.calls, [commands.list]);

  await h.setRuns(0, [{ ...manual, remoteActivity: undefined, phase: "done", status: "done" }]);
  await h.setRuns(1, [{ ...automatic, remoteActivity: undefined }]);
  assert.equal((await h.run("apply")).outcome, "updated");
  assert.equal((await h.run("rollback")).outcome, "rolled-back");
  assert.deepEqual(h.calls.filter((call) => call[1] !== "ls"), [commands.update, commands.rollback]);
});

test("应用前复核所有工厂状态，拒绝新开始的交付及读取失败", async (t) => {
  const h = await setup(t);
  h.host.onList = async () => {
    if (h.calls.length === 2) await h.setRuns(1, [reviewRun("delivery", ["delivery_started"])]);
  };
  assert.equal((await h.run("apply")).outcome, "deferred");
  h.host.onList = async () => rm(h.stores[1], { force: true });
  await h.setRuns(1, []);
  await assert.rejects(h.run("apply"), /无法确认工厂状态/);
  assert.equal((await h.journal()).stage, "pending");
  await assert.rejects(h.run("apply"), /无法确认工厂状态/);
  await h.setRuns(1, [reviewRun("unknown", [], "unknown")]);
  await assert.rejects(h.run("apply"), /无法确认工厂状态/);
  assert.ok(h.calls.every((call) => call[1] === "ls"));
});

test("并发立即拒绝，主机回执出错后保留原版本供显式回退", async (t) => {
  const h = await setup(t);
  const entered = Promise.withResolvers();
  const finish = Promise.withResolvers();
  h.host.onUpdate = () => {
    entered.resolve();
    return finish.promise;
  };
  const updating = h.run("apply");
  await entered.promise;
  await assert.rejects(h.run("apply"), /已锁定/);
  finish.resolve([{ id: "paseo-plus", outcome: "error" }]);
  await assert.rejects(updating, /更新结果待核对/);
  assert.equal((await h.journal()).previous, previous);
  await assert.rejects(h.run("apply"), /上一次结果待核对/);
  h.host.onUpdate = async () => [{ id: "paseo-plus", outcome: "updated" }];
  await h.setRuns(1, [reviewRun("busy", [], "running")]);
  assert.equal((await h.run("rollback")).outcome, "deferred");
  await h.setRuns(1, []);
  assert.deepEqual(await h.run("rollback"), { outcome: "rolled-back", current: previous });
  assert.deepEqual(h.calls.filter((call) => call[1] !== "ls"), [commands.update, commands.rollback]);
});

test("拒绝非固定 SHA 与非 GitHub 来源", async (t) => {
  const h = await setup(t);
  await assert.rejects(h.run("apply", "main"), /完整 Git SHA/);
  h.host.remote = "file:///fake/paseo-plus";
  await assert.rejects(h.run("apply"), /无法确认同一运行中的 GitHub 安装/);
  assert.deepEqual(h.calls, [commands.list]);
});
