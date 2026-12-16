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
  manualReasons, managementGroups, deliveryEvidence, managementQueue, roleAssignment,
  DEFAULT_OVERVIEW_FILTER, activeRunningRuns, attentionQueueRuns, cleanProjectLabel, deletionSnapshot, deletableRunIds,
  filterAndSortOverviewRuns, formatCompactTime, formatOverviewSubtitle,
  groupOverviewRuns, hasActiveOverviewFilters, isDeletableRun, summarizeOverviewCounts, toggleSelectedRunId,
  workbenchActiveRuns,
} = await import("./overview-model");
const { issueReport } = await import("../../shared/factory-report");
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
  assert.deepEqual(runs.map(run => isDeletableRun({ status: run.status })), runs.map(run => run.status === "completed" || run.status === "canceled"));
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
    { key: "completed", title: "已完成", tone: "success", defaultCollapsed: true, runs: [completed] },
    { key: "canceled", title: "已终止", tone: "muted", defaultCollapsed: true, runs: [canceled] },
  ]);
  assert.deepEqual(groupOverviewRuns([active], "status").map(group => group.key), ["active"]);
});

test("terminal groups default-collapse whenever open work exists and expand when only terminal runs exist", () => {
  const canceled = Array.from({ length: 2 }, (_, index) => factoryRun(`canceled-${index}`, { status: "canceled" }));
  const active = factoryRun("active");
  const failed = factoryRun("failed", { status: "failed" });
  const completed = factoryRun("completed", { status: "completed" });
  assert.equal(groupOverviewRuns([completed, active], "status").find(g => g.key === "completed")?.defaultCollapsed, true);
  assert.equal(groupOverviewRuns([...canceled, active], "status").find(g => g.key === "canceled")?.defaultCollapsed, true);
  assert.equal(groupOverviewRuns([completed, failed], "status").find(g => g.key === "completed")?.defaultCollapsed, true);
  assert.equal(groupOverviewRuns([...canceled, completed], "status").find(g => g.key === "completed")?.defaultCollapsed, false);
  assert.equal(groupOverviewRuns([...canceled, completed], "status").find(g => g.key === "canceled")?.defaultCollapsed, false);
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

test("M8 overview keeps blocked and busy work ahead of terminal history without double counting", () => {
  const done = factoryRun("done", { status: "completed", completedAt: latest, updatedAt: latest });
  const busy = factoryRun("busy", { updatedAt: recent });
  const permissionRun = factoryRun("permission", { pendingPermission: permission });
  const detached = factoryRun("detached", { status: "paused", detached: true });
  const runs = [done, busy, permissionRun, detached];
  assert.deepEqual(managementQueue(runs).map(r => r.id), ["permission", "detached", "busy"]);
  assert.deepEqual(managementQueue([done]), []);
  assert.equal(runs[0].id, "done");
});

test("M8 equal project names and legacy workspaces never share permission cohorts", () => {
  const a = factoryRun("a", { projectId: "p" });
  const b = factoryRun("b", { projectId: "q" });
  const groups = managementGroups([a, b, factoryRun("old"), factoryRun("old2", { workspaceId: "else" }),
    factoryRun("other", { projectId: "p", workspaceId: "else" })]);
  assert.deepEqual(groups.map(g => g.runs.length), [2, 1, 1, 1]);
  assert.equal(new Set(groups.map(g => g.key)).size, 4);
});

test("M8 evidence keeps artifacts after cancellation and never promotes missing proof or a waiver to acceptance", () => {
  const run = factoryRun("done", { status: "canceled", deliveryReport: "保留报告", acceptanceCriteria: ["交互正常"] });
  const stage = {
    id: "test", role: "tester", title: "测试", status: "passed", summary: "验证完成", attempt: 1, reworkRound: 0,
    startedAt: start, finishedAt: recent, findings: [], agentId: null, profileName: null, error: null,
    artifacts: { changedFiles: ["a.ts", "a.ts"], verificationCommands: [], commitSha: null, prUrl: null, reviewUrl: null },
  } as FactoryRun["stages"][number];
  run.stages = [stage];
  assert.deepEqual(deliveryEvidence(run).files, ["a.ts"]);
  assert.equal("commits" in deliveryEvidence(run), false);
  assert.equal(deliveryEvidence(run).verified, false);
  stage.artifacts.verificationCommands.push("npm test");
  assert.equal(deliveryEvidence(run).verified, true);
  assert.equal(deliveryEvidence(run).conclusion, "已取消 · 保留阶段成果");
  stage.summary = "部分通过，实机豁免";
  assert.equal(deliveryEvidence(run).verified, false);
  stage.summary = "验证完成";
  stage.status = "failed";
  assert.equal(deliveryEvidence(run).verified, false);
  stage.status = "skipped";
  assert.equal(deliveryEvidence(run).verified, false);
  assert.deepEqual(results([run], { query: "a.ts" }), ["done"]);
});

test("M8 rework guidance distinguishes repeated blockers from a single scoped repair and preserves legacy uncertainty", () => {
  const run = factoryRun("repeat", { reworkCount: 3, currentStageId: "rework" });
  assert.match(issueReport(run).summary, /架构/);
  assert.doesNotMatch(issueReport(run).summary, /待核验 0/);
  const round = { at: recent, stage: "test" as const, found: ["滚动失效"], closed: [], evidence: [] };
  run.issueRounds = [round];
  assert.match(issueReport(run).summary, /第1项/);
  run.issueRounds.push(round);
  assert.match(issueReport(run).summary, /架构/);
});

test("M8 explicit vacancy never displays a previous model as the next assignment", () => {
  const run = factoryRun("task", { projectId: "p" });
  const snapshot = {
    appointments: [{ id: "end", role: "tester", scope: "project", target: "p", action: "dismiss", bot: null }],
    profiles: [{ id: "test", name: "QA", model: "old" }], roleBindings: { tester: "test" },
  } as unknown as Parameters<typeof roleAssignment>[0];
  assert.equal(roleAssignment(snapshot, "tester", run).vacant, true);
  assert.equal(roleAssignment(snapshot, "tester", run).profile, undefined);
  assert.equal(roleAssignment(snapshot, "tester").profile?.name, "QA");
});

test("M8 permission analysis counts manual requests once without echoing raw inputs or decision data", () => {
  const base = { key: "a".repeat(64), stage: "test" as const, role: "tester" as const, observedAt: recent };
  const run = factoryRun("perm", { permissionEvents: [
    { ...base, review: "manual", reason: "test_scope", manualAt: recent, panelAt: recent, timelineAt: recent },
    { ...base, key: "b".repeat(64), review: "allow", reason: "explicit" },
    { ...base, key: "c".repeat(64), review: "skipped", reason: "unrecognized", manualAt: recent },
  ] });
  assert.equal(manualReasons([run]), "超出测试授权范围 1 次 · 其他或未知 1 次");
});

test("P1-02 delivery evidence distinguishes partial and complete retests", () => {
  const run = factoryRun("partial");
  run.stages = [{
    id: "test", role: "tester", title: "测试", status: "passed", summary: "ok", attempt: 1, reworkRound: 1,
    startedAt: start, finishedAt: recent, findings: [], agentId: null, profileName: null, error: null,
    artifacts: { changedFiles: [], verificationCommands: ["test A"], commitSha: null, prUrl: null, reviewUrl: null },
  }];
  run.issueRounds = [
    { stage: "test", at: start, found: ["A", "B"], closed: [], evidence: [] },
    { stage: "test", at: middle, found: [], closed: ["A"], evidence: ["test A"] },
  ];
  assert.equal(deliveryEvidence(run).verified, false);
  assert.match(deliveryEvidence(run).verification, /待核验/);
  run.issueRounds.push({ stage: "test", at: recent, found: [], closed: ["B"], evidence: ["test B"] });
  assert.equal(deliveryEvidence(run).verified, true);
});

test("formatCompactTime, cleanProjectLabel and workbenchActiveRuns support the Linear workbench queue", () => {
  const now = Date.parse("2026-01-04T12:00:00.000Z");
  assert.equal(formatCompactTime("2026-01-04T11:59:30.000Z", now), "刚刚");
  assert.equal(formatCompactTime("2026-01-04T12:01:00.000Z", now), "刚刚");
  assert.equal(formatCompactTime("2026-01-04T11:54:00.000Z", now), "6m");
  assert.equal(formatCompactTime("2026-01-04T10:00:00.000Z", now), "2h");
  assert.equal(formatCompactTime("2026-01-01T12:00:00.000Z", now), "3d");
  assert.equal(formatCompactTime("not-a-timestamp", now), "");

  assert.equal(cleanProjectLabel({ projectName: " paseo-plus ", workspaceName: "ws-raw" }), "paseo-plus");
  assert.equal(cleanProjectLabel({ projectName: "  ", workspaceName: " web-app " }), "web-app");
  assert.equal(cleanProjectLabel({ projectName: "", workspaceName: "" }), "");

  const plainNewest = factoryRun("plain-newest", { updatedAt: latest });
  const previewReady = factoryRun("preview-ready", {
    updatedAt: middle,
    previewEnv: {
      target: "remote-docker", kind: "url", status: "ready", leaseId: "l1",
      previewUrl: "http://192.168.48.50:32770", localLaunchTarget: null, cleanVmId: null,
      cleanVncUrl: null, hotReload: true, remoteHost: null, remoteBaseDir: null,
      composeFile: null, durationMs: 1200, syncedAt: middle, expiresAt: null, lastError: null,
    },
  });
  const promoting = factoryRun("promoting", {
    updatedAt: recent,
    releaseStatus: {
      kind: "demo-url", url: "https://demo.lan", status: "promoting",
      deployedSha: null, targetSha: "abc1234", versionLabel: null, pendingReleaseId: "rel-1",
      releaseHost: null, releaseBaseDir: null, releaseProjectSlug: null, healthUrl: null,
      shaField: null, durationMs: null, checkedAt: recent, lastError: null,
    },
  });
  const stopping = factoryRun("stopping", { status: "stopping", updatedAt: start });
  const attention = factoryRun("attention", { pendingGate: gate, updatedAt: latest });
  const done = factoryRun("done", { status: "completed", updatedAt: latest });

  assert.deepEqual(
    workbenchActiveRuns([plainNewest, stopping, previewReady, attention, promoting, done]).map(run => run.id),
    ["promoting", "preview-ready", "plain-newest", "stopping"],
  );
});
