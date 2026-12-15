import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";
import type { FactoryRun } from "../../shared/factory";
import type { OverviewFilterState } from "./overview-model";

const sourceDir = new URL("../../", import.meta.url).href;
const loader = registerHooks({
  resolve(specifier, context, next) {
    if (context.parentURL?.startsWith(sourceDir) && !context.parentURL.includes("/node_modules/") &&
        specifier.startsWith(".") && !specifier.endsWith(".ts")) {
      return next(specifier + ".ts", context);
    }
    return next(specifier, context);
  },
});

const { FactoryRunSchema, FactoryRunStatusSchema } = await import("../../shared/factory");
const {
  DEFAULT_OVERVIEW_FILTER, activeRunningRuns, attentionQueueRuns, deletionSnapshot, deletableRunIds, filterAndSortOverviewRuns, formatOverviewSubtitle,
  groupOverviewRuns, hasActiveOverviewFilters, isDeletableRun, summarizeOverviewCounts, toggleSelectedRunId,
} = await import("./overview-model");
loader.deregister();

const start = "2026-01-01T00:00:00Z";
const middle = "2026-01-02T00:00:00Z";
const recent = "2026-01-03T00:00:00Z";
const latest = "2026-01-04T00:00:00Z";
const activeWorkspaceIds = new Set(["live"]);
const gate = {
  id: "publish", kind: "release", stageId: "release_gate", nextStageId: "review",
  title: "发布确认", summary: "等待发布", createdAt: start, allowCleanupToggle: false,
} satisfies NonNullable<FactoryRun["pendingGate"]>;
const permission = {
  agentId: "agent", permissionId: "permission", role: "developer", name: "run", title: "授权", description: null,
} satisfies NonNullable<FactoryRun["pendingPermission"]>;

function factoryRun(id: string, overrides: Partial<FactoryRun> = {}): FactoryRun {
  return FactoryRunSchema.parse({
    id, workspaceId: "live", workspaceName: "Workspace", projectName: "Project", cwd: "project",
    title: "流水线", requirement: "支持软件工厂", templateId: "standard-delivery", gatePolicy: "strict-gates",
    status: "running", currentStageId: "intake", currentRole: "supervisor",
    activeAgentId: null, providerAgentId: null, reworkCount: 0, maxAutoRework: 3,
    implementerRole: "developer", skipDesign: false, acceptanceCriteria: [], designNotes: null,
    deliveryReport: null, prTitle: null, prBody: null, prUrl: null, reviewUrl: null,
    pendingGate: null, roleAgents: {}, stages: [], history: [], createdAt: start, updatedAt: start,
    completedAt: null, cleanupWorktreeOnClose: true,
    ...overrides,
  });
}

function results(runs: readonly FactoryRun[], overrides: Partial<OverviewFilterState> = {}, hostOnline = true) {
  return filterAndSortOverviewRuns(runs, { ...DEFAULT_OVERVIEW_FILTER, ...overrides }, activeWorkspaceIds, hostOnline)
    .map(run => run.id);
}

test("overview defaults and active filters ignore layout preferences and whitespace queries", () => {
  assert.deepEqual(DEFAULT_OVERVIEW_FILTER, {
    query: "", status: "all", workspaceScope: "all", project: null,
    sortBy: "updated", groupBy: "status", density: "compact",
  });
  assert.equal(hasActiveOverviewFilters(DEFAULT_OVERVIEW_FILTER), false);
  assert.equal(hasActiveOverviewFilters({
    ...DEFAULT_OVERVIEW_FILTER, query: " \t\n", sortBy: "created", groupBy: "project", density: "comfortable",
  }), false);
  const filters: Partial<OverviewFilterState>[] = [
    { query: " archive " }, { status: "active" }, { workspaceScope: "live" }, { project: "Project" }, { project: "" },
  ];
  for (const filter of filters) assert.equal(hasActiveOverviewFilters({ ...DEFAULT_OVERVIEW_FILTER, ...filter }), true);
});

test("bulk cleanup only selects completed and canceled runs in input order", () => {
  const runs = FactoryRunStatusSchema.options.map(status => factoryRun(status, { status }));
  const skipped = factoryRun("completed-with-skips", { status: "completed", skippedCoreStages: ["test"] });
  assert.deepEqual(runs.map(run => isDeletableRun({ status: run.status })), [false, false, false, true, false, true]);
  assert.deepEqual(deletableRunIds([skipped, ...runs]), ["completed-with-skips", "completed", "canceled"]);
  assert.deepEqual(deletableRunIds([]), []);
});

test("toggling selection preserves order and the original selection", () => {
  const selected = Object.freeze(["alpha", "beta", "gamma"]);
  assert.deepEqual(toggleSelectedRunId([], "alpha"), ["alpha"]);
  assert.deepEqual(toggleSelectedRunId(selected, "delta"), ["alpha", "beta", "gamma", "delta"]);
  assert.deepEqual(toggleSelectedRunId(selected, "beta"), ["alpha", "gamma"]);
  assert.deepEqual(toggleSelectedRunId(["beta", "beta"], "beta"), []);
  assert.deepEqual(selected, ["alpha", "beta", "gamma"]);
});

test("counts track raw terminal statuses, attention, mutually exclusive workspace scopes and ranked projects", () => {
  const runs = [
    factoryRun("zeta-gate", { projectName: " Zeta ", pendingGate: gate, workspaceId: "archived" }),
    factoryRun("zeta-done", { projectName: "Zeta", status: "completed", workspaceId: "archived" }),
    factoryRun("middle-running", { projectName: "Middle", currentStageId: "rework" }),
    factoryRun("middle-stopped", { projectName: "Middle", status: "canceled" }),
    factoryRun("middle-paused", { projectName: "Middle", status: "paused" }),
    factoryRun("alpha-permission", { projectName: "Alpha", pendingPermission: permission }),
    factoryRun("alpha-done", { projectName: "Alpha", status: "completed", skippedCoreStages: ["test"] }),
    factoryRun("empty-failed", { projectName: " \t", status: "failed" }),
    factoryRun("other-running", { projectName: "Other" }),
  ];
  const counts = {
    total: 9, attention: 4, active: 2, completed: 2, canceled: 1, archived: 2, live: 7, deletable: 3,
    projects: [
      { name: "Middle", count: 3, attention: 1 }, { name: "Alpha", count: 2, attention: 1 },
      { name: "Zeta", count: 2, attention: 1 }, { name: "Other", count: 1, attention: 0 },
    ],
  };
  assert.deepEqual(summarizeOverviewCounts(runs, activeWorkspaceIds, true), counts);
  assert.deepEqual(summarizeOverviewCounts(runs, activeWorkspaceIds, false), { ...counts, archived: 0, live: 9 });
  assert.deepEqual(summarizeOverviewCounts([], activeWorkspaceIds, true), {
    total: 0, attention: 0, active: 0, completed: 0, canceled: 0, archived: 0, live: 0, deletable: 0, projects: [],
  });
});

test("attention outranks project size and terminal counts still use the stored status", () => {
  const terminal = factoryRun("terminal", { projectName: "Zeta", status: "completed", pendingPermission: permission });
  const runs = [factoryRun("work-1", { projectName: "Alpha" }), factoryRun("work-2", { projectName: "Alpha" }), terminal];
  const counts = summarizeOverviewCounts(runs, activeWorkspaceIds, true);
  assert.equal(counts.attention, 1);
  assert.equal(counts.completed, 1);
  assert.deepEqual(counts.projects, [
    { name: "Zeta", count: 1, attention: 1 }, { name: "Alpha", count: 2, attention: 0 },
  ]);
  assert.deepEqual(results(runs, { status: "completed" }), ["terminal"]);
  assert.deepEqual(results(runs, { status: "attention" }), ["terminal"]);
});

test("search matches every case-insensitive word across title, requirement, project, workspace, stage and role", () => {
  const matching = factoryRun("R42", {
    title: "Release Candidate", factoryName: "Harbor", requirement: "Audit Tokens",
    projectName: "Beacon", workspaceName: "North Dock", currentStageId: "review", currentRole: "architect",
    issuePlatform: "gitea",
  });
  const other = factoryRun("R43", { ...matching, id: "R43", requirement: "Audit Logs" });
  const runs = [matching, other];
  assert.deepEqual(results(runs, { query: "  CANDIDATE\tTOKENS  beacon \n dock HARBOR GITEA 评审 架构 " }), ["R42"]);
  assert.deepEqual(results(runs, { query: "candidate missing" }), []);
  assert.deepEqual(results(runs, { query: " \t " }), ["R42", "R43"]);
  const generated = factoryRun("fallback", { title: "Retry", requirement: "Try again", projectName: "", workspaceName: "" });
  assert.deepEqual(results([generated], { query: "软件工厂 retry" }), ["fallback"]);
});

test("search supports full PR URLs, issue references and run IDs without requiring optional fields", () => {
  const prUrl = "https://github.com/example/tool/pull/815";
  const matches = factoryRun("Run-X9FA", { prUrl, issueNumber: 271 });
  const other = factoryRun("Run-NO");
  const runs = [other, matches];
  for (const query of [prUrl.toUpperCase(), "#271", "x9fa", "pull/815 #271 RUN-X9FA"]) {
    assert.deepEqual(results(runs, { query }), ["Run-X9FA"]);
  }
  assert.deepEqual(results(runs, { query: "#815" }), []);
  assert.deepEqual(results(runs, { query: "#null" }), []);
  assert.deepEqual(results(runs, { query: "#271 run-no" }), []);
});

test("status, workspace, project and query filters compose and handle offline workspaces", () => {
  const runs = [
    factoryRun("gate", { projectName: " Main ", pendingGate: gate, workspaceId: "missing", requirement: "Ship" }),
    factoryRun("waiting", { projectName: "Main", status: "waiting_gate", workspaceId: "missing", requirement: "Hold" }),
    factoryRun("permission", { projectName: "Main", pendingPermission: permission, requirement: "Ship" }),
    factoryRun("paused", { projectName: "Sub", status: "paused", workspaceId: "missing", requirement: "Ship" }),
    factoryRun("failed", { projectName: "main", status: "failed", workspaceId: "missing", requirement: "Ship" }),
    factoryRun("running", { projectName: "Main", requirement: "Ship" }),
    factoryRun("completed", { status: "completed", skippedCoreStages: ["test"], workspaceId: "missing" }),
    factoryRun("canceled", { status: "canceled" }),
  ];
  assert.deepEqual(results(runs, { status: "attention", workspaceScope: "archived", project: " Main ", query: "ship" }), ["gate"]);
  assert.deepEqual(results(runs, { status: "attention" }), ["gate", "waiting", "permission", "paused", "failed"]);
  assert.deepEqual(results(runs, { status: "active", workspaceScope: "live", project: "Main" }), ["running"]);
  assert.deepEqual(results(runs, { status: "completed" }), ["completed"]);
  assert.deepEqual(results(runs, { status: "canceled" }), ["canceled"]);
  assert.deepEqual(results(runs, { workspaceScope: "archived" }, false), []);
  assert.deepEqual(results(runs, { workspaceScope: "live", project: "Main" }, false), ["gate", "waiting", "permission", "running"]);
  assert.deepEqual(results(runs, { project: "" }), runs.map(run => run.id));
  assert.deepEqual(results([], { status: "canceled" }), []);
});

test("updated and created sorting use the other timestamp to resolve ties and preserve input order", () => {
  const earlier = factoryRun("earlier", { updatedAt: recent });
  const sameUpdate = factoryRun("same-update", { updatedAt: recent, createdAt: middle });
  const sameCreation = factoryRun("same-creation", { updatedAt: latest, createdAt: middle });
  const sameDates = factoryRun("same-dates", { updatedAt: latest, createdAt: middle });
  const newestCreated = factoryRun("newest-created", { updatedAt: recent, createdAt: recent });
  const runs = Object.freeze([earlier, sameUpdate, sameCreation, sameDates, newestCreated]);
  assert.deepEqual(results(runs), ["same-creation", "same-dates", "newest-created", "same-update", "earlier"]);
  assert.deepEqual(results(runs, { sortBy: "created" }), ["newest-created", "same-creation", "same-dates", "same-update", "earlier"]);
  assert.deepEqual(runs.map(run => run.id), ["earlier", "same-update", "same-creation", "same-dates", "newest-created"]);
});

test("status sorting orders attention, active work and each terminal status, then sorts by recency", () => {
  const runs = [
    factoryRun("canceled", { status: "canceled", updatedAt: latest }),
    factoryRun("permissions", { pendingPermission: permission }),
    factoryRun("completed", { status: "completed", updatedAt: latest }),
    factoryRun("failed", { status: "failed", updatedAt: middle }),
    factoryRun("rework", { currentStageId: "rework", updatedAt: latest }),
    factoryRun("running", { updatedAt: recent }),
  ];
  assert.deepEqual(results(runs, { sortBy: "status" }), ["failed", "permissions", "rework", "running", "completed", "canceled"]);
});

test("status groups preserve incoming order, omit empty groups and use the specified presentation", () => {
  const canceled = factoryRun("canceled", { status: "canceled" });
  const active = factoryRun("active");
  const attention = factoryRun("gate", { pendingGate: gate });
  const attentionLater = factoryRun("paused", { status: "paused", updatedAt: recent });
  const completed = factoryRun("completed", { status: "completed", skippedCoreStages: ["implement"] });
  const runs = Object.freeze([canceled, active, attention, completed, attentionLater]);
  assert.deepEqual(groupOverviewRuns(runs, "status"), [
    { key: "attention", title: "待处理", tone: "warning", defaultCollapsed: false, runs: [attention, attentionLater] },
    { key: "active", title: "进行中", tone: "info", defaultCollapsed: false, runs: [active] },
    { key: "completed", title: "已完成", tone: "success", defaultCollapsed: false, runs: [completed] },
    { key: "canceled", title: "已终止", tone: "muted", defaultCollapsed: false, runs: [canceled] },
  ]);
  assert.deepEqual(groupOverviewRuns([active], "status").map(group => group.key), ["active"]);
});

test("the canceled group collapses only above five with at least one active or attention run", () => {
  const canceled = Array.from({ length: 6 }, (_, index) => factoryRun(`canceled-${index}`, { status: "canceled" }));
  const active = factoryRun("active");
  const failed = factoryRun("failed", { status: "failed" });
  const completed = factoryRun("completed", { status: "completed" });
  assert.equal(groupOverviewRuns([...canceled, active], "status").at(-1)?.defaultCollapsed, true);
  assert.equal(groupOverviewRuns([...canceled, failed], "status").at(-1)?.defaultCollapsed, true);
  assert.equal(groupOverviewRuns([...canceled.slice(1), active], "status").at(-1)?.defaultCollapsed, false);
  assert.equal(groupOverviewRuns([...canceled, completed], "status").at(-1)?.defaultCollapsed, false);
});

test("project groups rank by attention count and latest update while preserving member order", () => {
  const oakFirst = factoryRun("oak-first", { projectName: " Oak ", status: "failed" });
  const oakLast = factoryRun("oak-last", { projectName: "Oak", pendingGate: gate, updatedAt: middle });
  const ash = factoryRun("ash", { projectName: "Ash", status: "paused", updatedAt: recent });
  const elm = factoryRun("elm", { projectName: "Elm", status: "paused", updatedAt: middle });
  const blank = factoryRun("blank", { projectName: " \n ", updatedAt: latest });
  const otherBlank = factoryRun("other-blank", { projectName: "" });
  const pine = factoryRun("pine", { projectName: "Pine" });
  const runs = Object.freeze([elm, oakFirst, pine, otherBlank, blank, ash, oakLast]);
  assert.deepEqual(groupOverviewRuns(runs, "project"), [
    { key: "Oak", title: "Oak", tone: "warning", defaultCollapsed: false, runs: [oakFirst, oakLast] },
    { key: "Ash", title: "Ash", tone: "warning", defaultCollapsed: false, runs: [ash] },
    { key: "Elm", title: "Elm", tone: "warning", defaultCollapsed: false, runs: [elm] },
    { key: "未分类项目", title: "未分类项目", tone: "muted", defaultCollapsed: false, runs: [otherBlank, blank] },
    { key: "Pine", title: "Pine", tone: "muted", defaultCollapsed: false, runs: [pine] },
  ]);
});

test("ungrouped overview returns a copied list and every grouping handles an empty list", () => {
  const runs = Object.freeze([factoryRun("first"), factoryRun("second", { updatedAt: recent })]);
  const groups = groupOverviewRuns(runs, "none");
  assert.deepEqual(groups, [{ key: "all", title: "全部任务", tone: "muted", defaultCollapsed: false, runs }]);
  assert.notEqual(groups[0].runs, runs);
  for (const grouping of ["none", "status", "project"] as const) assert.deepEqual(groupOverviewRuns([], grouping), []);
});

test("subtitle omits title matches, duplicate metadata and blank names", () => {
  assert.equal(formatOverviewSubtitle(factoryRun("abc123")), "Project");
  assert.equal(formatOverviewSubtitle(factoryRun("abc123", { title: "Project release" })), "");
  assert.equal(formatOverviewSubtitle(factoryRun("abc123", { factoryName: " Project Factory " })), "Workspace");
  assert.equal(formatOverviewSubtitle(factoryRun("abc123", {
    factoryName: "Custom Factory", projectName: " Project ", workspaceName: " Workspace ",
  })), "Project / Workspace");
  assert.equal(formatOverviewSubtitle(factoryRun("abc123", {
    factoryName: "Custom Factory", projectName: "Shared", workspaceName: " Shared ",
  })), "Shared");
  assert.equal(formatOverviewSubtitle(factoryRun("abc123", { projectName: " ", workspaceName: "\t" })), "");
  assert.equal(formatOverviewSubtitle(factoryRun("abc123", { title: "Workspace", factoryName: "Workspace · abc123" })), "");
  assert.equal(formatOverviewSubtitle(factoryRun("abc123", {
    projectName: "poyokon/dev/paseo-plus",
    workspaceName: "审查软件工厂列表页并优化重复标题和副标题去重展示",
    title: "审查软件工厂列表页并优化…",
  })), "poyokon/dev/paseo-plus");
  assert.equal(formatOverviewSubtitle(factoryRun("abc123", {
    projectName: "poyokon/dev/paseo-plus",
    workspaceName: "这是一个超过三十九个字符的超长工作区名称用来验证总览副标题也复用前缀截断去重逻辑",
    title: "短标题",
  })), "poyokon/dev/paseo-plus");
});

test("attentionQueueRuns orders permission and gate first, then failed, then paused, breaking ties by recency", () => {
  const pausedNewest = factoryRun("paused-new", { status: "paused", updatedAt: latest });
  const failedOlder = factoryRun("failed-old", { status: "failed", updatedAt: start });
  const failedNewer = factoryRun("failed-new", { status: "failed", updatedAt: recent });
  const gateOlder = factoryRun("gate-old", { status: "waiting_gate", pendingGate: gate, updatedAt: middle });
  const permNewer = factoryRun("perm-new", { pendingPermission: permission, updatedAt: recent });
  const running = factoryRun("running", { updatedAt: latest });
  const rework = factoryRun("rework", { currentStageId: "rework", updatedAt: latest });
  const completed = factoryRun("completed", { status: "completed", updatedAt: latest });
  const canceled = factoryRun("canceled", { status: "canceled", updatedAt: latest });

  const input = Object.freeze([
    pausedNewest, failedOlder, running, gateOlder, completed, failedNewer, permNewer, rework, canceled,
  ]);
  assert.deepEqual(
    attentionQueueRuns(input).map(run => run.id),
    ["perm-new", "gate-old", "failed-new", "failed-old", "paused-new"],
  );
  assert.deepEqual(input.map(run => run.id), [
    "paused-new", "failed-old", "running", "gate-old", "completed", "failed-new", "perm-new", "rework", "canceled",
  ]);
  assert.deepEqual(attentionQueueRuns([running, completed, canceled]), []);
});

test("activeRunningRuns returns non-attention active runs sorted newest first without mutating input", () => {
  const runningOld = factoryRun("run-old", { updatedAt: start });
  const runningNew = factoryRun("run-new", { updatedAt: latest });
  const reworkMid = factoryRun("rework-mid", { currentStageId: "rework", updatedAt: recent });
  const gateRun = factoryRun("gate", { pendingGate: gate, updatedAt: latest });
  const permRun = factoryRun("perm", { pendingPermission: permission, updatedAt: latest });
  const pausedRun = factoryRun("paused", { status: "paused", updatedAt: latest });
  const failedRun = factoryRun("failed", { status: "failed", updatedAt: latest });
  const completedRun = factoryRun("completed", { status: "completed", updatedAt: latest });
  const canceledRun = factoryRun("canceled", { status: "canceled", updatedAt: latest });

  const input = Object.freeze([
    runningOld, gateRun, reworkMid, permRun, pausedRun, runningNew, failedRun, completedRun, canceledRun,
  ]);
  assert.deepEqual(activeRunningRuns(input).map(run => run.id), ["run-new", "rework-mid", "run-old"]);
  assert.deepEqual(activeRunningRuns([gateRun, pausedRun, failedRun, completedRun, canceledRun]), []);
});

test("delete confirmation is bound to exact eligible records and revisions", () => {
  const a = factoryRun("a", { status: "completed" });
  const b = factoryRun("b", { status: "canceled" });
  const runs = [a, b];
  const key = deletionSnapshot(runs, ["a"], false);
  assert.ok(key);
  assert.equal(deletionSnapshot(runs, [], false), null);
  assert.equal(deletionSnapshot(runs, ["a", "a"], false), null);
  assert.notEqual(key, deletionSnapshot(runs, ["b"], false));
  assert.notEqual(key, deletionSnapshot([{ ...a, revision: a.revision + 1 }], ["a"], false));
  assert.equal(deletionSnapshot(runs, ["a"], true), null);
  assert.equal(deletionSnapshot([factoryRun("a")], ["a"], false), null);
  assert.equal(deletionSnapshot(runs, ["a", "missing"], false), null);
  assert.equal(deletionSnapshot(runs, ["a", "b"], false), deletionSnapshot(runs, ["b", "a"], false));
});

test("a feed update before cleanup invalidates only affected confirmations", () => {
  const a = factoryRun("a", { status: "completed" });
  const b = factoryRun("b", { status: "canceled" });
  const other = factoryRun("other");
  const ids = ["a", "b"];
  const confirmed = deletionSnapshot([a, b], ids, false);
  assert.ok(confirmed);
  assert.equal(deletionSnapshot([other, b, a], ids, false), confirmed);
  assert.notEqual(deletionSnapshot([a, { ...b, revision: b.revision + 1 }], ids, false), confirmed);
  assert.equal(deletionSnapshot([a, factoryRun("b", { status: "running" })], ids, false), null);
  assert.equal(deletionSnapshot([a, other], ids, false), null);
  assert.equal(deletionSnapshot([a, b], ids, true), null);
});
