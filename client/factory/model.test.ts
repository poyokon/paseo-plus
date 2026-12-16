import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";
import type { FactoryOverviewSnapshot, FactoryGate, FactoryProfileInfo, FactoryRun, FactorySettings, FactoryTimelineData } from "../../shared/factory";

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

const {
  FACTORY_SCREEN_ID, FACTORY_STAGE_IDS, FACTORY_STAGE_META, FactoryRunSchema, FactorySettingsSchema,
  canRejectRework, canResumeGateWorker, isTimeoutGate, manualCompleteTarget,
} = await import("../../shared/factory");
const {
  showStartedFactory, FLOW_MAIN_STAGES, FACTORY_COPY, buildDecisionBrief, buildFlowView, buildRosterCards,
  formatDetailSubtitle, formatElapsed, formatRunElapsed, formatRunProgressSummary, formatRunStageSummary,
  formatStageElapsedLabel, pickWorkspaceRun,
  runProgressFraction, summarizeWorkspaceBadge, navigateFactoryAgent, permissionDisabled, localCheckHint,
  buildFlowGrid, deriveRunStatus, deriveStageStatus, needsUserAttention, runStatusPresentation, factoryPlatformName,
  gateDecision, stageTitle, safeFactoryUrl, runTitle, isWorkspaceArchived, isRunWorkspaceArchived,
  partitionProjectRuns, gateActionKinds, controlActionKinds, historyEventLabel,
} = await import("./model");
const {
  createFactoryStore, openFactoryPanel, factoryPanelRunId, createFactoryClock, createFactoryDrafts,
  createSettingsQueue, patchFactorySettings,
} = await import("./store");
const {
  extractGateChoices, formatGateChoiceNote, parseFormattedBlocks, parseInlineSegments, summarizeDecisionText,
} = await import("./format");
loader.deregister();

const startedAt = "2026-01-01T00:00:00.000Z";
const updatedAt = "2026-01-01T00:01:30.000Z";
const gate: FactoryGate = {
  id: "release", kind: "release", stageId: "release_gate", nextStageId: "review",
  title: "发布确认", summary: "交付验收通过", createdAt: updatedAt, allowCleanupToggle: false,
};

function factoryRun(overrides: Partial<FactoryRun> = {}) {
  return FactoryRunSchema.parse({
    id: "run", workspaceId: "workspace", workspaceName: "Workspace", projectName: "Project", cwd: "project",
    title: "流水线", requirement: "支持软件工厂", templateId: "standard-delivery", gatePolicy: "strict-gates",
    status: "running", currentStageId: "intake", currentRole: "supervisor",
    activeAgentId: null, providerAgentId: "provider-agent", reworkCount: 0, maxAutoRework: 3,
    implementerRole: "developer", skipDesign: false, acceptanceCriteria: [], designNotes: null,
    deliveryReport: null, prTitle: null, prBody: null, prUrl: null, reviewUrl: null,
    pendingGate: null, roleAgents: {}, history: [], createdAt: startedAt, updatedAt: startedAt,
    completedAt: null, cleanupWorktreeOnClose: true,
    stages: FACTORY_STAGE_IDS.map(id => ({
      id, title: FACTORY_STAGE_META[id].title, role: FACTORY_STAGE_META[id].defaultRole,
      status: "pending", attempt: 0, reworkRound: 0, agentId: null, profileName: null,
      startedAt: null, finishedAt: null, summary: null, findings: [], error: null,
      artifacts: { changedFiles: [], verificationCommands: [], commitSha: null, prUrl: null, reviewUrl: null },
    })),
    ...overrides,
  });
}

test("workspace selection prefers live runs and gates, then falls back to the latest record", () => {
  const running = factoryRun();
  const completed = factoryRun({ id: "done", status: "completed", updatedAt });
  const waiting = factoryRun({
    id: "waiting", status: "waiting_gate", currentStageId: "release_gate", pendingGate: gate, updatedAt,
  });
  const other = factoryRun({ id: "other", workspaceId: "another", updatedAt });
  const canceled = factoryRun({ id: "stopped", status: "canceled" });

  assert.equal(pickWorkspaceRun([other, completed, running], "workspace"), running);
  assert.equal(pickWorkspaceRun([running, completed, waiting], "workspace"), waiting);
  assert.equal(pickWorkspaceRun([canceled, completed, other], "workspace"), completed);
  assert.equal(pickWorkspaceRun([other], "workspace"), null);
});

test("main flow shows skipped design, ready connections, active work and mandatory gates", () => {
  const run = factoryRun({ currentStageId: "implement", currentRole: "lead", skipDesign: true });
  run.stages[0].status = "passed";
  run.stages[2].status = "running";
  const flow = buildFlowView(run);
  assert.deepEqual(flow.nodes.map(node => node.id), FLOW_MAIN_STAGES);
  assert.deepEqual(flow.nodes.slice(0, 4).map(node => node.status), ["passed", "skipped", "running", "pending"]);
  assert.equal(flow.nodes[2].role, "lead");
  assert.equal(flow.nodes[2].current, true);
  assert.deepEqual(flow.connections[1], { from: "design", to: "implement", tone: "info" });
  assert.deepEqual(flow.nodes.filter(node => node.gate).map(node => node.id), ["release_gate", "close_gate"]);
  run.currentStageId = "release_gate";
  run.pendingGate = gate;
  assert.equal(buildFlowView(run).nodes.find(node => node.id === "release_gate")?.status, "waiting_gate");
});

test("the main flow fits its measured width with consistent columns and stage order", () => {
  const flow = buildFlowView(factoryRun());
  const cases = [
    { width: 1060, compact: false, rowSizes: [5, 5] },
    { width: 806, compact: false, rowSizes: [5, 5] },
    { width: 799, compact: false, rowSizes: [4, 4, 2] },
    { width: 500, compact: false, rowSizes: [3, 3, 3, 1] },
    { width: 499, compact: false, rowSizes: [2, 2, 2, 2, 2] },
    { width: 806, compact: true, rowSizes: [2, 2, 2, 2, 2] },
    { width: 308, compact: true, rowSizes: [2, 2, 2, 2, 2] },
    { width: 307, compact: true, rowSizes: Array(10).fill(1) },
    { width: 0, compact: false, rowSizes: Array(10).fill(1) },
  ];

  for (const { width, compact, rowSizes } of cases) {
    const { columns, rows, tileWidth, connectorWidth } = buildFlowGrid(flow, width, compact);
    assert.equal(columns, rowSizes[0]);
    assert.deepEqual(rows.map(row => row.items.length), rowSizes);
    const items = rows.flatMap(row => row.items);
    assert.deepEqual(items.map(item => item.node.id), FLOW_MAIN_STAGES);
    assert.deepEqual(items.map(item => item.index), FLOW_MAIN_STAGES.map((_, index) => index));
    assert.equal(tileWidth, width ? (width - (columns - 1) * connectorWidth) / columns : undefined);
  }
});

test("row breaks keep every connection and its original tone", () => {
  const flow = buildFlowView(factoryRun({ currentStageId: "release_gate", pendingGate: gate }));
  for (const width of [880, 740, 500, 360, 280]) {
    const { rows } = buildFlowGrid(flow, width, false);
    const connections = rows.flatMap(row => [
      ...row.items.slice(0, -1).map(item => item.connector),
      row.nextRowConnector,
    ]);
    assert.deepEqual(connections.slice(0, -1), flow.connections);
    assert.equal(connections.at(-1), undefined);
    assert.ok(rows.every(row => row.items.at(-1)?.connector === undefined));
  }
  const [firstRow] = buildFlowGrid(flow, 880, false).rows;
  assert.deepEqual(firstRow.nextRowConnector, { from: "deliver", to: "release_gate", tone: "warning" });
});

test("test and review rework loops keep their evidence after stage records are replaced", () => {
  const run = factoryRun({ currentStageId: "rework", currentRole: "developer", reworkCount: 1 });
  const [testStage, reworkStage, reviewStage] = [run.stages[3], run.stages[4], run.stages[7]];
  testStage.status = "rework";
  reworkStage.status = "running";
  run.history.push({
    id: "1", at: startedAt, event: "rework", detail: "测试未通过", stageId: "test", role: "tester", agentId: null,
  });
  let flow = buildFlowView(run);
  assert.equal(flow.rework.round, "1 / 3");
  assert.equal(flow.rework.status, "rework");
  assert.deepEqual(flow.rework.loops.map(loop => [loop.active, loop.used, loop.to]), [[true, true, "test"], [false, false, "test"]]);

  reviewStage.status = "rework";
  run.reworkCount = 2;
  run.history.push({
    id: "2", at: updatedAt, event: "changes_requested", detail: "评审要求补充验证", stageId: "review", role: "reviewer", agentId: null,
  });
  run.currentStageId = "test";
  reworkStage.status = "passed";
  testStage.status = "running";
  testStage.reworkRound = 2;
  flow = buildFlowView(run);
  assert.equal(flow.rework.round, "2 / 3");
  assert.equal(flow.rework.summary, "评审要求补充验证");
  assert.deepEqual(flow.rework.loops.map(loop => [loop.active, loop.used]), [[false, true], [true, true]]);
});

test("roster shows seven ordered roles and distinguishes automatic and manual bindings", () => {
  const profiles: FactoryProfileInfo[] = [
    { id: "sol", name: "开发", provider: "codex", model: "Sol", modeId: null, thinkingOptionId: null, notes: null },
    { id: "astra", name: "主程", provider: "codex", model: "Astra", modeId: null, thinkingOptionId: null, notes: null },
  ];
  const run = factoryRun({ currentStageId: "implement", currentRole: "developer", activeAgentId: "live", updatedAt });
  Object.assign(run.stages[2], { status: "running", startedAt, agentId: "live" });
  run.roleAgents.developer = {
    role: "developer", agentId: "live", profileId: "sol", profileName: "开发", provider: "codex",
    model: "Sol", status: "running", updatedAt,
  };
  const roster = buildRosterCards(run, profiles, { lead: "astra" }, Date.parse(updatedAt), { architect: "astra" });

  assert.deepEqual(roster.map(card => card.label), ["主管", "架构", "主程", "开发", "测试", "评审", "运维"]);
  assert.deepEqual(roster.filter(card => card.current).map(card => card.role), ["developer"]);
  assert.equal(roster[2].binding, "主程");
  assert.equal(roster[2].model, "Astra");
  assert.equal(roster[1].binding, "自动匹配");
  assert.equal(roster[1].model, "Astra");
  assert.equal(roster[3].binding, "自动匹配");
  assert.equal(roster[3].model, "Sol");
  assert.equal(roster[3].agentId, "live");
  assert.equal(roster[3].stageId, "implement");
  assert.equal(roster[3].elapsed, "1 分 30 秒");
  assert.equal(formatElapsed(null, updatedAt, Date.parse(updatedAt)), "—");
  assert.equal(formatElapsed(updatedAt, startedAt, Date.parse(updatedAt)), "—");
  assert.equal(formatElapsed(startedAt, updatedAt, Date.parse(startedAt)), "1 分 30 秒");
});

test("workspace badge prioritizes pending gates and handles rework, running and terminal states", () => {
  assert.deepEqual(summarizeWorkspaceBadge(factoryRun({ status: "waiting_gate", pendingGate: gate })), {
    label: "工厂 · 待确认", tone: "warning", icon: "ShieldCheck",
  });
  assert.deepEqual(summarizeWorkspaceBadge(factoryRun({ currentStageId: "rework", reworkCount: 2 })), {
    label: "工厂 · 返工 2/3", tone: "warning", icon: "RotateCcw",
  });
  assert.equal(summarizeWorkspaceBadge(factoryRun())?.label, "工厂 · 需求入场");
  assert.equal(summarizeWorkspaceBadge(factoryRun({ status: "completed" })), null);
  assert.equal(summarizeWorkspaceBadge(null), null);
});

test("the board replaces only its focused, unmodified factory launcher", () => {
  for (const scenario of ["own", "other", "modified", "unfocused", "file"]) {
    const actions: string[] = [];
    const layout = {
      get: () => ({
        focusedTabId: scenario === "unfocused" ? "another" : "launcher",
        tabs: [{ id: "launcher", panelId: scenario === "file" ? "paseo/file" : "paseo/agent",
          params: { agentId: scenario === "other" ? "other" : "provider" }, modified: scenario === "modified" }],
      }),
      open: ({ panelId }: { panelId: string }) => { actions.push(panelId); return { tabId: "board" }; },
      close: (id: string) => actions.push(id),
    };
    showStartedFactory(layout as unknown as Parameters<typeof showStartedFactory>[0], "provider");
    assert.deepEqual(actions, scenario === "own" ? ["software-factory", "launcher"] : ["software-factory"]);
  }
});

test("all surfaces prioritize permissions, gates, pause and failure over rework and distinguish skipped completion", () => {
  const run = factoryRun({
    currentStageId: "rework", status: "paused", pendingGate: gate,
    pendingPermission: {
      agentId: "agent", permissionId: "perm", role: "supervisor", name: "task", title: "allow", description: null,
    },
  });
  assert.equal(deriveRunStatus(run), "permission");
  assert.equal(deriveStageStatus(run, "rework"), "permission");
  assert.equal(buildRosterCards(run, [], {})[0].status, "permission");
  assert.equal(buildFlowView(run).rework.status, "permission");
  assert.ok(needsUserAttention(run));
  assert.match(summarizeWorkspaceBadge(run)!.label, /授权/);
  run.pendingPermission = null;
  assert.equal(deriveRunStatus(run), "waiting_gate");
  run.pendingGate = null;
  assert.equal(deriveRunStatus(run), "paused");
  run.status = "failed";
  assert.equal(deriveRunStatus(run), "failed");
  run.status = "running";
  assert.equal(deriveRunStatus(run), "rework");
  assert.equal(needsUserAttention(run), false);
  run.status = "completed";
  run.currentStageId = "completed";
  run.skippedCoreStages = ["test"];
  assert.equal(runStatusPresentation(run)[1], "warning");
  assert.equal(deriveStageStatus(run, "completed"), "completed_with_skips");
  assert.equal(FACTORY_STAGE_META.review.title, "代码评审");
  assert.equal(factoryPlatformName({ issuePlatform: "gitea", prUrl: null }), "Gitea");
  assert.equal(factoryPlatformName({ issuePlatform: null, prUrl: "https://github.com/a/b/pull/2" }), "GitHub");
  assert.equal(factoryPlatformName({ issuePlatform: null, prUrl: "https://git.example/a/b/pulls/3" }), "Gitea");
});

function snapshot(...runs: FactoryRun[]): FactoryOverviewSnapshot {
  return {
    runs, profiles: [], unfinishedWorkers: [], storageWarning: null, updatedAt,
    roleBindings: { supervisor: null, architect: null, lead: null, developer: null, tester: null, reviewer: null, ops: null },
  };
}

function testStore() {
  const watches: { send: (value: FactoryOverviewSnapshot) => void; close: () => void }[] = [];
  let releases = 0;
  let refreshes = 0;
  const client = {
    subscribe(_contract: unknown, _input: unknown, send: (value: FactoryOverviewSnapshot) => void,
        options: { onClosed(message: { error: Error }): void }) {
      watches.push({ send, close: () => options.onClosed({ error: new Error("offline") }) });
      return { ready: Promise.resolve(), release: async () => { releases++; } };
    },
    async rpc(contract: { name: string }) {
      assert.equal(contract.name, "factory.snapshot");
      if (++refreshes === 1) throw new Error("refresh failed");
      return snapshot(factoryRun({ revision: 4 }));
    },
  };
  const store = createFactoryStore(client as unknown as Parameters<typeof createFactoryStore>[0]);
  return { store, watches, releases: () => releases, refreshes: () => refreshes };
}

test("authoritative writes, snapshots and refreshes merge by revision then timestamp", async () => {
  const { store, watches, refreshes } = testStore();
  const release = store.subscribe(() => {});
  const latest = factoryRun({ status: "paused", revision: 3, updatedAt });
  store.read().applyRun(latest);
  watches[0].send({ ...snapshot(), updatedAt: "2026-01-02" });
  assert.equal(store.read().snapshot?.runs[0].revision, 3);
  watches[0].send(snapshot(factoryRun({ revision: 2, updatedAt: "2027-01-01" })));
  assert.equal(store.read().snapshot?.runs[0].status, "paused");
  store.applyRun(factoryRun({ revision: 3 }));
  assert.equal(store.read().snapshot?.runs[0].status, "paused");
  assert.ok(store.read().lastSyncedAt);
  await store.read().refreshFactoryFeed();
  assert.equal(store.read().connectionState, "error");
  assert.equal(store.read().snapshot?.runs[0].revision, 3);
  await store.refreshFactoryFeed();
  assert.equal(refreshes(), 2);
  assert.equal(store.read().snapshot?.runs[0].revision, 4);
  assert.equal(store.read().error, null);
  release();
});

test("removing history drops it immediately and keeps it out of delayed snapshots", t => {
  const deletedAt = "2026-01-01T00:02:00.000Z";
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse(updatedAt) });
  const { store, watches } = testStore();
  const release = store.subscribe(() => {});
  t.after(release);
  const removed = factoryRun({ id: "deleted", status: "completed" });
  const retained = factoryRun({ id: "retained", status: "completed" });
  watches[0].send(snapshot(removed, retained));

  t.mock.timers.setTime(Date.parse(deletedAt));
  store.read().removeRuns([removed.id, ""]);
  assert.deepEqual(store.read().snapshot?.runs, [retained]);
  assert.equal(store.read().lastSyncedAt, deletedAt);

  watches[0].send({ ...snapshot(retained), updatedAt: "2026-01-01T00:01:45.000Z" });
  watches[0].send({ ...snapshot(removed, retained), updatedAt: "2026-01-01T00:01:50.000Z" });
  assert.deepEqual(store.read().snapshot?.runs, [retained]);
  watches[0].send({ ...snapshot(removed, retained), updatedAt: deletedAt });
  assert.deepEqual(store.read().snapshot?.runs, [retained]);

  const updated = { ...retained, revision: 1 };
  watches[0].send({ ...snapshot(updated), updatedAt: "2026-01-01T00:02:01.000Z" });
  watches[0].send({ ...snapshot(removed, retained), updatedAt: deletedAt });
  assert.deepEqual(store.read().snapshot?.runs, [updated]);
});

test("an authoritative run write can reuse a removed id", t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse(updatedAt) });
  const { store, watches } = testStore();
  t.after(store.subscribe(() => {}));
  const removed = factoryRun({ status: "completed" });
  store.removeRuns([removed.id]);
  watches[0].send(snapshot(removed));
  assert.deepEqual(store.read().snapshot?.runs, []);

  const recreated = factoryRun({ id: removed.id, status: "paused", updatedAt });
  store.applyRun(recreated);
  const confirmed = { ...recreated, revision: 1 };
  watches[0].send(snapshot(confirmed));
  assert.deepEqual(store.read().snapshot?.runs, [confirmed]);
});

test("watch backs off exponentially, ignores old callbacks and stops after last unsubscribe", t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { store, watches, releases } = testStore();
  const first = store.subscribe(() => {});
  const second = store.subscribe(() => {});
  assert.equal(watches.length, 1);
  watches[0].send(snapshot(factoryRun()));
  assert.equal(store.read().connectionState, "connected");
  watches[0].close();
  assert.equal(store.read().connectionState, "reconnecting");
  first();
  t.mock.timers.tick(499);
  assert.equal(watches.length, 1);
  t.mock.timers.tick(1);
  watches[1].close();
  t.mock.timers.tick(999);
  assert.equal(watches.length, 2);
  t.mock.timers.tick(1);
  assert.equal(watches.length, 3);
  watches[0].send(snapshot(factoryRun({ revision: 99 })));
  assert.equal(store.read().snapshot?.runs[0].revision, 0);
  watches[2].send(snapshot(factoryRun({ revision: 1 })));
  assert.equal(store.read().connectionState, "connected");
  watches[2].close();
  second();
  t.mock.timers.tick(60_000);
  assert.equal(watches.length, 3);
  assert.equal(releases(), 3);
});

test("timeline panel navigation carries the selected run identity", () => {
  const layout = { open: () => ({ tabId: "board" }) } as unknown as Parameters<typeof openFactoryPanel>[0];
  openFactoryPanel(layout, "history");
  assert.equal(factoryPanelRunId(layout, "board"), "history");
  assert.equal(factoryPanelRunId(layout, "other"), null);
  openFactoryPanel(layout, "another");
  assert.equal(factoryPanelRunId(layout, "board"), "another");
  openFactoryPanel(layout);
  assert.equal(factoryPanelRunId(layout, "board"), null);
});

test("synchronous subscribe errors and rejected acknowledgements both reconnect", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let calls = 0;
  const client = {
    subscribe() {
      if (++calls === 1) throw new Error("offline");
      return { ready: Promise.reject(new Error("refused")), release: async () => {} };
    },
  };
  const store = createFactoryStore(client as unknown as Parameters<typeof createFactoryStore>[0]);
  const stop = store.subscribe(() => {});
  assert.equal(store.read().connectionState, "reconnecting");
  t.mock.timers.tick(500);
  await Promise.resolve();
  assert.equal(store.read().error, "refused");
  t.mock.timers.tick(1000);
  assert.equal(calls, 3);
  stop();
  await Promise.resolve();
  t.mock.timers.tick(60_000);
  assert.equal(calls, 3);
});

test("workspace drafts survive leaving the form and a late success cannot erase a newer edit", () => {
  const drafts = createFactoryDrafts();
  let changes = 0;
  const stop = drafts.subscribe(() => { changes++; });
  drafts.update("a", { requirement: "alpha", createIssue: false, templateId: "quick-fix" });
  const submitted = drafts.read("a");
  stop();
  drafts.update("b", { requirement: "beta" });
  assert.equal(changes, 1);
  assert.equal(drafts.read("a"), submitted);
  assert.equal(drafts.read("b").createIssue, undefined);
  drafts.update("a", { title: "newer" });
  drafts.clear("a", submitted);
  assert.equal(drafts.read("a").title, "newer");
  assert.equal(drafts.read("a").createIssue, false);
  assert.equal(drafts.read("a").templateId, "quick-fix");
  drafts.clear("a", drafts.read("a"));
  assert.equal(drafts.read("a").requirement, "");
  assert.equal(drafts.read("b").requirement, "beta");
});

test("a single clock ticks once per second and stops after the final subscriber", t => {
  t.mock.timers.enable({ apis: ["Date", "setInterval"], now: Date.parse(startedAt) });
  const clock = createFactoryClock();
  let ticks = 0;
  const listener = () => { ticks++; };
  const first = clock.subscribe(listener);
  const second = clock.subscribe(listener);
  t.mock.timers.tick(999);
  assert.equal(ticks, 0);
  t.mock.timers.tick(1);
  assert.equal(ticks, 2);
  assert.equal(formatElapsed(startedAt, null, clock.read()), "1 秒");
  first();
  first();
  t.mock.timers.tick(1000);
  assert.equal(ticks, 3);
  second();
  const frozen = clock.read();
  t.mock.timers.tick(5000);
  assert.equal(clock.read(), frozen);
  assert.equal(ticks, 3);
  const stop = clock.subscribe(listener);
  assert.equal(clock.read(), Date.now());
  t.mock.timers.tick(1000);
  assert.equal(ticks, 4);
  stop();
});

test("review titles, badges and gate status share reader-facing language", () => {
  const run = factoryRun({ factoryName: "流水线", currentStageId: "review" });
  assert.equal(runTitle(run), run.title);
  assert.equal(stageTitle(run, "review"), "代码评审");
  run.issuePlatform = "github";
  assert.equal(buildFlowView(run).nodes.find(item => item.id === "review")?.title, "GitHub 评审");
  run.issuePlatform = "gitea";
  assert.equal(summarizeWorkspaceBadge(run)?.label, "工厂 · Gitea 评审");
  run.pendingGate = gate;
  assert.deepEqual(runStatusPresentation(run), ["待确认", "warning"]);
  assert.equal(needsUserAttention(run), true);
  run.pendingPermission = { permissionId: "p", role: "lead", agentId: "a", title: "test", name: "shell", description: null };
  assert.equal(summarizeWorkspaceBadge(run)?.label, "工厂 · 主程待授权");
  assert.equal(runStatusPresentation(run)[0], "等待授权");
});

test("only an issue approval carries public text and only cleanup approval carries its toggle", () => {
  const issue = { ...gate, kind: "issue_confirm" } as const;
  const decide = (action: "approve" | "skip" | "cancel") => gateDecision("r", issue, action, " local ", " public ", true);
  assert.deepEqual(decide("approve"), { runId: "r", gateId: gate.id, action: "approve", note: "local", publicNote: "public" });
  assert.ok(!("publicNote" in decide("cancel")));
  assert.ok(!("publicNote" in decide("skip")));
  assert.ok(!("publicNote" in gateDecision("r", gate, "approve", "", "public", true)));
  assert.ok(!("publicNote" in gateDecision("r", issue, "approve", "local", " ", true)));
  const close = { ...gate, kind: "close", allowCleanupToggle: true } as const;
  assert.equal(gateDecision("r", close, "approve", "", "", false).cleanupWorktree, false);
  assert.ok(!("cleanupWorktree" in gateDecision("r", close, "cancel", "", "", true)));
  for (const item of [issue, { ...gate, kind: "rework_escalation" }, { ...gate, stageId: "intake" }, { ...gate, stageId: "design" }] as const) {
    assert.equal(canRejectRework(item), false);
  }
  assert.equal(canRejectRework(gate), true);
});

test("external destinations reject credentials, malformed URLs and non-web protocols", () => {
  assert.equal(safeFactoryUrl("https://github.com/a/b/pull/2"), "https://github.com/a/b/pull/2");
  assert.equal(safeFactoryUrl("http://git.example:3000/a/b"), "http://git.example:3000/a/b");
  for (const url of ["file:///tmp/x", "javascript:void(0)", "data:text/plain,x", "https://", "https:///bad",
    "https://user:pass@git.example", "https://a.example\\b", "https://a.example/\nb", "http://a:b", "https://<b>"]) {
    assert.equal(safeFactoryUrl(url), null);
  }
});

test("optimistic writes serialize, drop only failed patches and keep later role edits", async () => {
  let saved = FactorySettingsSchema.parse({ roleProfileIds: { lead: "old" } });
  let shown = saved;
  let active = 0;
  let peak = 0;
  let calls = 0;
  const errors: string[] = [];
  let successes = 0;
  const states: FactorySettings[] = [];
  const enqueue = createSettingsQueue(patches => {
    shown = patches.reduce<FactorySettings>(patchFactorySettings, saved);
    states.push(shown);
  }, { success() { successes++; }, error(message) { errors.push(message); } });
  async function save(patch: Partial<FactorySettings>) {
    peak = Math.max(peak, ++active);
    const index = ++calls;
    await Promise.resolve();
    active--;
    if (index === 1) return false;
    if (index === 3) throw new Error("offline");
    saved = patchFactorySettings(saved, patch);
    return true;
  }
  const done = enqueue({ autoOpenPanel: false }, save);
  enqueue({ roleProfileIds: { lead: "new" } }, save);
  enqueue({ maxAutoRework: 4 }, save);
  enqueue({ roleProfileIds: { tester: "qa" } }, save);
  enqueue({ maxAutoRework: 5 }, save);
  assert.equal(calls, 1);
  assert.equal(shown.autoOpenPanel, false);
  assert.equal(shown.maxAutoRework, 5);
  assert.deepEqual(shown.roleProfileIds, { lead: "new", tester: "qa" });
  await done;
  assert.equal(peak, 1);
  assert.equal(states[5].autoOpenPanel, true);
  assert.equal(states[7].maxAutoRework, 5);
  assert.equal(successes, 3);
  assert.equal(errors.length, 2);
  assert.equal(errors[1], "offline");
  assert.equal(saved.autoOpenPanel, true);
  assert.equal(saved.maxAutoRework, 5);
  assert.deepEqual(saved.roleProfileIds, { lead: "new", tester: "qa" });
  assert.deepEqual(shown, saved);
});

test("a silent watch times out, recovers on the next stream and cancels its first-frame timer", t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { store, watches, releases } = testStore();
  const stop = store.subscribe(() => {});
  t.mock.timers.tick(15_000);
  assert.match(store.read().error ?? "", /首帧/);
  assert.equal(store.read().connectionState, "reconnecting");
  assert.equal(releases(), 1);
  t.mock.timers.tick(500);
  watches[1].send(snapshot(factoryRun()));
  t.mock.timers.tick(60_000);
  assert.equal(store.read().connectionState, "connected");
  assert.equal(store.read().error, null);
  assert.equal(watches.length, 2);
  stop();
  assert.equal(releases(), 2);
});

test("gate choice extraction separates inline parenthesized and multiline options cleanly", () => {
  const summaryWithOptions = "已完成软件工厂模式全链路排查（核对源码、历史运行与本次运行的差异）并制定 4 阶段开发计划（含 4 项 P0 止血、6 项 P1 体验与结构优化、2 项 P2 可观测性升级）。本次需求仅要求排查问题并列出下阶段开发功能计划，尚未确认本轮交付动作（选项 A：仅采纳计划并终止流水线；选项 B：确认以阶段 1 P0 止血进入研发实现，建议 implementerRole=lead、skipDesign=false；选项 C：确认目标路径后将计划落盘为文档）。为避免误触发公开仓库建单与未授权代码改动，返回 blocked 等待人工明确范围。";
  const parsed = extractGateChoices(summaryWithOptions);
  assert.equal(parsed.choices.length, 3);
  assert.deepEqual(parsed.choices.map(c => c.label), ["选项 A", "选项 B", "选项 C"]);
  assert.match(parsed.choices[1].detail, /implementerRole=lead/);
  assert.ok(parsed.lead.endsWith("尚未确认本轮交付动作。"));
  assert.equal(parsed.tail, "为避免误触发公开仓库建单与未授权代码改动，返回 blocked 等待人工明确范围。");
  assert.equal(formatGateChoiceNote(parsed.choices[0]), "采用选项 A：仅采纳计划并终止流水线");

  const multi = extractGateChoices("请选择处理方式：\n- 方案 1：继续修复\n- 方案 2：仅保留分析\n\n确认后再推进。");
  assert.deepEqual(multi.choices, [
    { id: "方案 1", label: "方案 1", detail: "继续修复" },
    { id: "方案 2", label: "方案 2", detail: "仅保留分析" },
  ]);
  assert.equal(multi.lead, "请选择处理方式：");
  assert.equal(multi.tail, "确认后再推进。");

  const english = extractGateChoices("Choose:\nOption A: Ship now\nOption B: Defer");
  assert.equal(formatGateChoiceNote(english.choices[0]), "采用 Option A：Ship now");

  const plain = extractGateChoices("仅包含普通括号说明（含 4 项 P0 止血、6 项 P1 优化），无选项列表。");
  assert.deepEqual(plain.choices, []);
  assert.equal(plain.lead, "仅包含普通括号说明（含 4 项 P0 止血、6 项 P1 优化），无选项列表。");
});

test("formatted blocks and inline segments handle markdown, findings, long Chinese prose and code tokens", () => {
  const blocks = parseFormattedBlocks([
    "## 排查结论",
    "目标仓库：poyokon/paseo-plus",
    "P0 server/factory/provider.ts:116：硬编码 pluginId",
    "- 普通条目",
    "1. 第一步",
    "```ts",
    "const ok = true;",
    "```",
  ].join("\n"));
  assert.deepEqual(blocks.map(b => b.kind), ["heading", "kv", "bullet", "bullet", "bullet", "code"]);
  assert.equal(blocks[2].kind === "bullet" ? blocks[2].badgeTone : null, "danger");

  const split = parseFormattedBlocks("已完成软件工厂模式全链路排查（核对源码、历史运行与本次运行的差异）并制定 4 阶段开发计划（含 4 项 P0 止血）。本次需求仅要求排查问题并列出下阶段开发功能计划，尚未确认本轮交付动作。");
  assert.equal(split.length, 2);
  assert.equal(split[0].kind, "paragraph");
  assert.equal(split[1].kind, "paragraph");

  const inline = parseInlineSegments("建议 **优先** 修改 server/factory/provider.ts:116，设置 implementerRole=lead 并参考 https://github.com/poyokon/paseo-plus/pull/10 与 `npm test`。");
  assert.ok(inline.some(s => s.kind === "bold" && s.text === "优先"));
  assert.ok(inline.some(s => s.kind === "code" && s.text === "server/factory/provider.ts:116"));
  assert.ok(inline.some(s => s.kind === "code" && s.text === "implementerRole=lead"));
  assert.ok(inline.some(s => s.kind === "code" && s.text === "npm test"));
  assert.ok(inline.some(s => s.kind === "text" && s.text.includes("https://github.com/poyokon/paseo-plus/pull/10")));
});

test("legacy factory defaults are compact and deduplicated without rewriting stored names", () => {
  const title = "客户任务".repeat(24);
  const run = factoryRun({ id: "abcdef11", workspaceName: title, factoryName: title + " · abcdef", title });
  assert.equal(runTitle(run), "Project · abcdef · " + title);
  assert.equal(run.factoryName, title + " · abcdef");
  assert.equal(runTitle({ ...run, projectName: title }), "软件工厂 · abcdef · " + title);
  assert.equal(runTitle({ ...run, factoryName: "自定义" }), "自定义 · " + title);
  const label = runTitle({ ...run, title: "短标题" });
  assert.equal(label.split(" · 短标题")[0].length, 48);
  assert.ok(label.endsWith(" · abcdef · 短标题"));
});

test("overview and board only enable an actionable permission and disclose Plan restrictions", () => {
  const pendingPermission = { permissionId: "p", agentId: "worker", role: "tester", name: "shell", title: "check", description: null } as const;
  const run = factoryRun({ activeAgentId: "worker", currentRole: "tester", pendingPermission });
  assert.equal(permissionDisabled(run, false, false), false);
  assert.equal(permissionDisabled(run, true, false), true);
  assert.equal(permissionDisabled(run, false, true), true);
  assert.equal(permissionDisabled({ ...run, activeAgentId: "other" }, false, false), true);
  assert.equal(permissionDisabled({ ...run, status: "paused" }, false, false), true);
  assert.match(localCheckHint({
    id: "qa", name: "测试", provider: "antigravity", model: "gemini", modeId: "plan", thinkingOptionId: null, notes: null,
  }), /Plan 模式，需人工授权/);
  assert.match(localCheckHint(), /执行仓库代码/);
});

test("permission navigation opens the correct server from overview and keeps board split view", () => {
  const calls: unknown[] = [];
  const navigation = {
    openAgent: (ref: unknown) => { calls.push(["agent", ref]); },
    openWorkspace: (ref: unknown) => { calls.push(["workspace", ref]); },
  };
  const openPanel = () => { calls.push("panel"); };
  const ref = { agentId: "worker", workspaceId: "project", serverId: "remote" };
  navigateFactoryAgent(ref, navigation, openPanel, true);
  assert.deepEqual(calls.splice(0), [["agent", { agentId: "worker", serverId: "remote" }]]);
  navigateFactoryAgent(ref, { ...navigation, openAgent() { throw new Error("unavailable"); } }, openPanel, true);
  assert.deepEqual(calls.splice(0), ["panel", ["workspace", { workspaceId: "project", serverId: "remote" }]]);
  navigateFactoryAgent(ref, navigation, openPanel, false);
  assert.deepEqual(calls.splice(0), ["panel"]);
  navigateFactoryAgent(ref, navigation, () => { throw new Error("unavailable"); }, false);
  assert.deepEqual(calls.splice(0), [["agent", { agentId: "worker", serverId: "remote" }]]);
  assert.throws(() => navigateFactoryAgent(ref, undefined, openPanel, true));
  assert.deepEqual(calls, []);
});

test("archived workspace detection avoids offline false positives and handles archiving state", () => {
  assert.equal(isWorkspaceArchived(true, true), false);
  assert.equal(isWorkspaceArchived(true, false), false);
  assert.equal(isWorkspaceArchived(false, true), true);
  assert.equal(isWorkspaceArchived(false, false), true);
  assert.equal(isWorkspaceArchived(null, true), true);
  assert.equal(isWorkspaceArchived(null, false), false);

  const live = new Set(["wks-live"]);
  assert.equal(isRunWorkspaceArchived("wks-live", live, true), false);
  assert.equal(isRunWorkspaceArchived("wks-archived", live, true), true);
  assert.equal(isRunWorkspaceArchived("wks-archived", live, false), false);
});

test("project run partitioning exposes archived sibling worktree runs while isolating other projects", () => {
  const older = "2026-01-01T00:00:30.000Z";
  const newer = "2026-01-01T00:02:00.000Z";
  const currentRun = factoryRun({ id: "cur", workspaceId: "wks-cur", projectName: "poyokon/dev/paseo-plus", updatedAt: older });
  const archivedA = factoryRun({ id: "arch-a", workspaceId: "wks-old-a", projectName: "poyokon/dev/paseo-plus", status: "completed", updatedAt: newer });
  const archivedB = factoryRun({ id: "arch-b", workspaceId: "wks-old-b", projectName: "poyokon/dev/paseo-plus", status: "canceled", updatedAt });
  const otherProj = factoryRun({ id: "other", workspaceId: "wks-other", projectName: "poyokon/dev/other", updatedAt: newer });
  const emptyProj = factoryRun({ id: "empty", workspaceId: "wks-empty", projectName: "", updatedAt: newer });

  const fromNewWorktree = partitionProjectRuns([archivedB, otherProj, archivedA, emptyProj], "wks-fresh", ["poyokon/dev/paseo-plus"]);
  assert.deepEqual(fromNewWorktree.workspaceRuns, []);
  assert.deepEqual(fromNewWorktree.projectRuns.map(run => run.id), ["arch-a", "arch-b"]);

  const fromExisting = partitionProjectRuns([archivedB, currentRun, otherProj, archivedA], "wks-cur");
  assert.deepEqual(fromExisting.workspaceRuns.map(run => run.id), ["cur"]);
  assert.deepEqual(fromExisting.projectRuns.map(run => run.id), ["arch-a", "arch-b"]);

  const unmatchedEmpty = partitionProjectRuns([emptyProj, archivedA], "wks-blank", [""]);
  assert.deepEqual(unmatchedEmpty.workspaceRuns, []);
  assert.deepEqual(unmatchedEmpty.projectRuns, []);
});

test("archived workspaces restrict gate, control and permission mutations to safe termination", () => {
  const issueGate: FactoryGate = { ...gate, kind: "issue_confirm", stageId: "intake", nextStageId: "design" };
  const closeGate: FactoryGate = { ...gate, kind: "close", stageId: "close_gate", nextStageId: "closing", allowCleanupToggle: true };
  const manualGate: FactoryGate = { ...gate, kind: "manual_intervention", stageId: "closing", nextStageId: "closing" };

  assert.deepEqual(gateActionKinds(gate, false), ["approve", "reject_rework", "cancel"]);
  assert.deepEqual(gateActionKinds(issueGate, false), ["approve", "skip", "cancel"]);
  assert.deepEqual(gateActionKinds(closeGate, false), ["approve", "reject_rework", "cancel"]);
  assert.deepEqual(gateActionKinds({ ...manualGate, reviewState: "merged" }, false), ["reject_rework", "cancel"]);
  for (const item of [gate, issueGate, closeGate, manualGate]) {
    assert.deepEqual(gateActionKinds(item, true), ["cancel"]);
  }

  const running = factoryRun({ status: "running", currentStageId: "implement" });
  const paused = factoryRun({ status: "paused", currentStageId: "closing" });
  const completed = factoryRun({ status: "completed", currentStageId: "completed" });
  assert.deepEqual(controlActionKinds(running, false), ["pause", "retry_stage", "skip_stage", "cancel"]);
  assert.deepEqual(controlActionKinds(paused, false), ["resume", "retry_stage", "cancel"]);
  assert.deepEqual(controlActionKinds(running, true), ["cancel"]);
  assert.deepEqual(controlActionKinds(paused, true), ["cancel"]);
  assert.deepEqual(controlActionKinds(completed, true), []);

  const pendingPermission = { permissionId: "p", agentId: "worker", role: "tester", name: "shell", title: "check", description: null } as const;
  const waitingPerm = factoryRun({ activeAgentId: "worker", currentRole: "tester", pendingPermission });
  assert.equal(permissionDisabled(waitingPerm, false, false, false), false);
  assert.equal(permissionDisabled(waitingPerm, false, false, true), true);
});

test("archived workspace agent navigation does not fall back to opening an archived workspace", () => {
  const calls: unknown[] = [];
  const openPanel = () => { calls.push("panel"); };
  const navigation = {
    openAgent: (ref: unknown) => { calls.push(["agent", ref]); },
    openWorkspace: (ref: unknown) => { calls.push(["workspace", ref]); },
  };
  const ref = { agentId: "worker", workspaceId: "wks-archived", serverId: "local" };
  navigateFactoryAgent(ref, navigation, openPanel, false, true);
  assert.deepEqual(calls.splice(0), [["agent", { agentId: "worker", serverId: "local" }]]);

  assert.throws(() => navigateFactoryAgent(ref, {
    ...navigation,
    openAgent() { throw new Error("archived"); },
  }, openPanel, false, true));
  assert.deepEqual(calls, []);
});

test("factory store openOverview routes to the overview screen with optional runId and handles fallbacks", () => {
  const opened: unknown[] = [];
  const client = {
    subscribe: () => ({ ready: Promise.resolve(), release: async () => {} }),
    rpc: async () => snapshot(),
    openScreen: (input: unknown) => { opened.push(input); },
  };
  const store = createFactoryStore(client as unknown as Parameters<typeof createFactoryStore>[0]);
  assert.equal(store.openOverview("run-123"), true);
  assert.equal(store.openOverview(), true);
  assert.deepEqual(opened, [
    { screenId: FACTORY_SCREEN_ID, params: { runId: "run-123" } },
    { screenId: FACTORY_SCREEN_ID },
  ]);

  const legacyStore = createFactoryStore({
    subscribe: () => ({ ready: Promise.resolve(), release: async () => {} }),
    rpc: async () => snapshot(),
  } as unknown as Parameters<typeof createFactoryStore>[0]);
  assert.equal(legacyStore.openOverview("run-123"), false);

  const throwingStore = createFactoryStore({
    subscribe: () => ({ ready: Promise.resolve(), release: async () => {} }),
    rpc: async () => snapshot(),
    openScreen() { throw new Error("unavailable"); },
  } as unknown as Parameters<typeof createFactoryStore>[0]);
  assert.equal(throwingStore.openOverview("run-123"), false);
});

test("history event labels map known lifecycle events and preserve unknown names", () => {
  assert.equal(historyEventLabel("stage_started"), "开始阶段");
  assert.equal(historyEventLabel("waiting_gate"), "等待确认");
  assert.equal(historyEventLabel("completed"), "已完成");
  assert.equal(historyEventLabel("workspace_archived"), "已归档工作区");
  assert.equal(historyEventLabel("workspace_archive_skipped"), "已保留工作区");
  assert.equal(historyEventLabel("workspace_archive_failed"), "归档工作区失败");
  assert.equal(historyEventLabel("custom_event"), "custom_event");
});

test("gate choices ignore fenced examples and preserve them around real choices", () => {
  for (const fence of ["```", "~~~~", "````"]) {
    const example = [fence + "text", "选项 A：例一", "选项 B：例二", "（A: fake; B: example）", fence].join("\n");
    assert.deepEqual(extractGateChoices(example), { lead: example, choices: [], tail: "" });
    const parsed = extractGateChoices(example + "\n选项 A：继续\n选项 B：停止\n" + example);
    assert.deepEqual(parsed.choices.map(item => item.detail), ["继续", "停止"]);
    assert.equal(parsed.lead, example);
    assert.equal(parsed.tail, example);
    assert.equal(extractGateChoices(example + "\n（A: yes; B: no）").choices[0]?.detail, "yes");
  }
  assert.deepEqual(extractGateChoices("````text\n```\n选项 A：示例\n选项 B：示例").choices, []);
});

test("fenced examples inside list and quote containers stay verbatim around real choices", () => {
  for (const prefix of ["- ", "* ", "1. ", "> ", "> - ", "1. > ", "> > "]) {
    const example = [prefix + "```text", "选项 A：示例", "选项 B：样本", "> （A: fake; B: example）",
      prefix.replace(/[-*]|\d\./g, token => " ".repeat(token.length)) + "```"].join("\n");
    assert.deepEqual(extractGateChoices(example).choices, []);
    const parsed = extractGateChoices(example + "\n选项 A：继续\n选项 B：停止\n" + example);
    assert.equal(parsed.lead, example);
    assert.equal(parsed.tail, example);
    assert.deepEqual(parsed.choices.map(choice => choice.detail), ["继续", "停止"]);
  }
});

test("fence closing respects the opening container context", () => {
  for (const [open, inner, close] of [
    ["```", "> ```", "```"], ["```", "- ```", "```"], ["> ~~~", "> > ~~~", "> ~~~"],
    ["- ```", "  > ```", "  ```"], ["> 1. ```", "> ```", ">    ```"],
  ]) {
    const example = [open + "text", inner, "选项 A：示例", "选项 B：样本", close].join("\n");
    const result = extractGateChoices(example + "\n选项 A：继续\n选项 B：停止");
    assert.deepEqual(result.choices.map(c => c.detail), ["继续", "停止"]);
    assert.equal(result.lead, example);
  }
});

test("gate choice fences preserve content indentation after matching each container", () => {
  for (const marker of ["```", "~~~~"]) {
    for (const [open, prefix] of [["", ""], ["> ", "> "], ["- ", "  "], ["> 1. ", ">    "]]) {
      const example = [open + marker + "text", prefix + "    " + marker, prefix + "\t" + marker,
        prefix + marker + " tail", prefix + marker.slice(1), "选项 A：示例", "选项 B：样本",
        prefix + "   " + marker + marker[0] + "\t"].join("\n");
      const result = extractGateChoices(example + "\n选项 A：继续\n选项 B：停止");
      assert.deepEqual(result.choices.map(choice => choice.detail), ["继续", "停止"]);
      assert.equal(result.lead, example.trimEnd());
    }
  }
});

test("manualCompleteTarget, gateActionKinds and controlActionKinds expose manual verified completion only when eligible", () => {
  const ghPrUrl = "https://github.com/org/repo/pull/16";
  const ghReviewUrl = ghPrUrl + "#pullrequestreview-99";
  const sha = "c".repeat(40);
  const manualGate: FactoryGate = {
    id: "g-close", kind: "manual_intervention", stageId: "closing", nextStageId: "closing",
    title: "阶段失败", summary: "原工作区已归档", createdAt: updatedAt, allowCleanupToggle: false,
  };
  const closeGate: FactoryGate = {
    id: "g-close-gate", kind: "close", stageId: "close_gate", nextStageId: "closing",
    title: "合并与收尾", summary: "评审通过", createdAt: updatedAt, allowCleanupToggle: true,
  };
  const legacyClosing = factoryRun({
    status: "waiting_gate", currentStageId: "closing", pendingGate: manualGate,
    prUrl: ghPrUrl, reviewUrl: ghReviewUrl,
  });
  legacyClosing.stages.find(s => s.id === "review")!.status = "passed";
  legacyClosing.stages.find(s => s.id === "review")!.artifacts = {
    changedFiles: [], verificationCommands: [], commitSha: sha, prUrl: ghPrUrl, reviewUrl: ghReviewUrl,
  };
  legacyClosing.stages.find(s => s.id === "close_gate")!.status = "passed";

  const expected = {
    platform: "github", origin: "https://github.com", repo: "org/repo",
    number: 16, sha, reviewId: "99", reviewUrl: ghReviewUrl, issue: null,
  } as const;
  assert.deepEqual(manualCompleteTarget(legacyClosing), expected);

  const newerClosing = structuredClone(legacyClosing);
  newerClosing.stages.find(s => s.id === "close_gate")!.confirmedMerge = { ...expected };
  assert.deepEqual(manualCompleteTarget(newerClosing), expected);

  const mismatchedClosing = structuredClone(legacyClosing);
  mismatchedClosing.stages.find(s => s.id === "close_gate")!.confirmedMerge = { ...expected, sha: "d".repeat(40) };
  assert.equal(manualCompleteTarget(mismatchedClosing), undefined);

  const onCloseGate = factoryRun({
    status: "waiting_gate", currentStageId: "close_gate", pendingGate: closeGate,
    prUrl: ghPrUrl, reviewUrl: ghReviewUrl,
  });
  onCloseGate.stages.find(s => s.id === "review")!.status = "passed";
  onCloseGate.stages.find(s => s.id === "review")!.artifacts = {
    changedFiles: [], verificationCommands: [], commitSha: sha, prUrl: ghPrUrl, reviewUrl: ghReviewUrl,
  };
  assert.deepEqual(manualCompleteTarget(onCloseGate), expected);
  assert.equal(manualCompleteTarget({ ...legacyClosing, status: "completed" }), undefined);
  assert.equal(manualCompleteTarget({ ...legacyClosing, currentStageId: "review" }), undefined);

  assert.deepEqual(gateActionKinds(manualGate, true, true), ["complete_verified", "cancel"]);
  assert.deepEqual(gateActionKinds(closeGate, true, true), ["complete_verified", "cancel"]);
  assert.deepEqual(gateActionKinds(gate, true, true), ["cancel"]);
  assert.deepEqual(gateActionKinds(manualGate, false, true), ["approve", "complete_verified", "reject_rework", "cancel"]);
  assert.deepEqual(gateActionKinds(closeGate, false, true), ["approve", "reject_rework", "cancel"]);

  const pausedClosing = factoryRun({ status: "paused", currentStageId: "closing" });
  const failedClosing = factoryRun({ status: "failed", currentStageId: "closing" });
  const runningClosing = factoryRun({ status: "running", currentStageId: "closing" });
  assert.deepEqual(controlActionKinds(pausedClosing, true, true), ["complete_verified", "cancel"]);
  assert.deepEqual(controlActionKinds(failedClosing, true, true), ["complete_verified", "cancel"]);
  assert.deepEqual(controlActionKinds(runningClosing, true, true), ["complete_verified", "cancel"]);
  assert.deepEqual(controlActionKinds(pausedClosing, false, true), ["resume", "retry_stage", "complete_verified", "cancel"]);
  assert.deepEqual(controlActionKinds(failedClosing, false, true), ["retry_stage", "complete_verified", "cancel"]);
  assert.deepEqual(controlActionKinds(runningClosing, false, true), ["pause", "retry_stage", "cancel"]);
  assert.deepEqual(controlActionKinds(factoryRun({ status: "paused", currentStageId: "implement" }), true, true), ["cancel"]);

  assert.equal(historyEventLabel("manual_complete"), "人工核验完成");
  assert.equal(gateDecision("r", closeGate, "complete_verified", " ok ", "", false).cleanupWorktree, false);
});

test("summarizeDecisionText strips markdown structures, preserves crisp sentences and caps length", () => {
  assert.deepEqual(summarizeDecisionText(null), { brief: "", truncated: false });
  assert.deepEqual(summarizeDecisionText("   \n\t  "), { brief: "", truncated: false });
  assert.deepEqual(summarizeDecisionText("  交付验收通过，可呈送评审。 "), {
    brief: "交付验收通过，可呈送评审。",
    truncated: false,
  });

  const threeSentences = summarizeDecisionText("第一句完成检查。第二句测试通过。第三句补充日志。");
  assert.deepEqual(threeSentences, { brief: "第一句完成检查。第二句测试通过。", truncated: true });

  const withMarkdown = summarizeDecisionText([
    "## 交付摘要",
    "- 修改 `client/factory/model.ts` 并补充 **单测**。",
    "1. 运行 npm test 全部通过。",
    "```ts",
    "const hidden = 1;",
    "```",
  ].join("\n"));
  assert.equal(withMarkdown.truncated, true);
  assert.ok(!withMarkdown.brief.includes("##"));
  assert.ok(!withMarkdown.brief.includes("hidden"));
  assert.match(withMarkdown.brief, /client\/factory\/model\.ts/);
  assert.match(withMarkdown.brief, /单测/);

  const multiParagraph = summarizeDecisionText("第一段结论。\n\n第二段说明。");
  assert.equal(multiParagraph.brief, "第一段结论。第二段说明。");
  assert.equal(multiParagraph.truncated, true);

  const codeOnly = summarizeDecisionText("```sh\nnpm run check\n```");
  assert.equal(codeOnly.brief, "npm run check");
  assert.equal(codeOnly.truncated, true);

  const long = summarizeDecisionText("甲".repeat(200), 20);
  assert.equal(long.truncated, true);
  assert.equal(long.brief.length, 20);
  assert.ok(long.brief.endsWith("…"));

  const withDottedPath = summarizeDecisionText("Updated client/factory/model.ts for v1.2 release. All tests pass.");
  assert.equal(withDottedPath.brief, "Updated client/factory/model.ts for v1.2 release. All tests pass.");
  assert.equal(withDottedPath.truncated, false);
});

test("buildDecisionBrief summarizes permissions, all gate kinds, paused and failed runs", () => {
  const sha = "a1b2c3d4" + "0".repeat(32);
  const ghPrUrl = "https://github.com/org/repo/pull/28";
  const ghReviewUrl = ghPrUrl + "#pullrequestreview-77";

  const permRun = factoryRun({
    pendingPermission: {
      permissionId: "p1", agentId: "a1", role: "tester", name: "shell",
      title: "运行本地测试", description: "执行 `npm test` 验证改动。",
    },
  });
  const permBrief = buildDecisionBrief(permRun, true);
  assert.equal(permBrief.headline, "运行本地测试");
  assert.deepEqual(permBrief.facts, [
    { label: "shell", tone: "muted" },
  ]);
  assert.equal(permBrief.summary, "执行 npm test 验证改动。");
  assert.equal(permBrief.hasMoreDetails, true);
  assert.deepEqual(permBrief.detailLines, ["shell", "执行 `npm test` 验证改动。"]);

  const sameNamePerm = buildDecisionBrief(factoryRun({
    pendingPermission: {
      permissionId: "p2", agentId: "a1", role: "developer", name: "edit", title: "edit", description: null,
    },
  }), true);
  assert.deepEqual(sameNamePerm.facts, []);
  assert.equal(sameNamePerm.summary, "");
  assert.equal(sameNamePerm.hasMoreDetails, false);

  const issueGate: FactoryGate = {
    id: "g-issue", kind: "issue_confirm", stageId: "intake", nextStageId: "design",
    title: "立项建单确认", summary: "自动建单失败：缺少权限", createdAt: updatedAt, allowCleanupToggle: false,
    issueTarget: {
      issuePlatform: "github", host: "github.com", slug: "org/repo",
      repoVisibility: "public", title: "feat: 决策案头", body: "## 需求\n优化界面",
    },
  };
  const issueBrief = buildDecisionBrief(factoryRun({ status: "waiting_gate", pendingGate: issueGate }), true);
  assert.equal(issueBrief.headline, "feat: 决策案头");
  assert.deepEqual(issueBrief.facts, [
    { label: "GitHub", tone: "info" },
    { label: "github.com/org/repo", tone: "muted" },
    { label: "公开仓库", tone: "danger" },
    { label: "自动建单失败", tone: "danger" },
  ]);
  assert.equal(issueBrief.summary, "自动建单失败：缺少权限");
  assert.deepEqual(issueBrief.detailLines, ["## 需求\n优化界面"]);
  assert.equal(issueBrief.hasMoreDetails, true);

  const privateIssue = buildDecisionBrief(factoryRun({
    status: "waiting_gate",
    pendingGate: {
      ...issueGate,
      summary: "等待确认",
      issueTarget: { ...issueGate.issueTarget!, issuePlatform: "gitea", repoVisibility: "private" },
    },
  }));
  assert.deepEqual(privateIssue.facts[2], { label: "私有仓库", tone: "warning" });
  assert.match(privateIssue.summary, /私有仓库/);

  const releaseRun = factoryRun({
    status: "waiting_gate", currentStageId: "release_gate",
    prTitle: "feat(factory): decision-first desk", issueNumber: 42,
    pendingGate: { ...gate, summary: "实现与测试已就绪。" },
  });
  releaseRun.stages.find(s => s.id === "implement")!.artifacts.changedFiles = ["a.ts", "b.ts"];
  releaseRun.stages.find(s => s.id === "deliver")!.artifacts.changedFiles = ["b.ts", "c.ts"];
  const testStage = releaseRun.stages.find(s => s.id === "test")!;
  testStage.status = "passed";
  testStage.artifacts.verificationCommands = ["npm run typecheck", "npm test"];
  const releaseBrief = buildDecisionBrief(releaseRun, true);
  assert.equal(releaseBrief.headline, "feat(factory): decision-first desk");
  assert.deepEqual(releaseBrief.facts, [
    { label: "改动 3 文件", tone: "info" },
    { label: "测试通过 · 2 条验证", tone: "success" },
    { label: "Issue #42", tone: "info" },
  ]);
  assert.equal(releaseBrief.summary, "实现与测试已就绪。");

  const releaseWarnRun = factoryRun({
    status: "waiting_gate", currentStageId: "release_gate",
    skippedCoreStages: ["test"],
    pendingGate: { ...gate, summary: "已跳过测试。" },
  });
  releaseWarnRun.stages.find(s => s.id === "test")!.status = "passed";
  const releaseWarnBrief = buildDecisionBrief(releaseWarnRun);
  assert.ok(releaseWarnBrief.facts.some(f => f.label === "已跳过关键阶段" && f.tone === "warning"));
  assert.ok(releaseWarnBrief.facts.some(f => f.label === "未附验证命令" && f.tone === "warning"));

  const closeGate: FactoryGate = {
    id: "g-close", kind: "close", stageId: "close_gate", nextStageId: "closing",
    title: "合并与收尾", summary: "评审通过", createdAt: updatedAt, allowCleanupToggle: true,
    mergeTarget: {
      platform: "github", origin: "https://github.com", repo: "org/repo",
      number: 28, sha, reviewId: "77",
      issue: { platform: "github", repo: "org/repo", number: 42, url: "https://github.com/org/repo/issues/42" },
    },
  };
  const closeBrief = buildDecisionBrief(factoryRun({ status: "waiting_gate", currentStageId: "close_gate", pendingGate: closeGate }), true);
  assert.equal(closeBrief.headline, "PR #28 · org/repo");
  assert.deepEqual(closeBrief.facts, [
    { label: "GitHub", tone: "info" },
    { label: "SHA a1b2c3d4", tone: "muted" },
    { label: "评审 #77", tone: "success" },
    { label: "关联 #42", tone: "info" },
  ]);

  const giteaClose = buildDecisionBrief(factoryRun({
    status: "waiting_gate", currentStageId: "close_gate",
    pendingGate: { ...closeGate, mergeTarget: { ...closeGate.mergeTarget!, platform: "gitea", issue: null } },
  }));
  assert.ok(giteaClose.facts.some(f => f.label === "无关联 Issue"));
  assert.match(giteaClose.summary, /Gitea 仅回读合并状态/);

  const unverifiedClose = buildDecisionBrief(factoryRun({
    status: "waiting_gate", currentStageId: "close_gate",
    pendingGate: { ...closeGate, mergeTarget: undefined },
  }));
  assert.deepEqual(unverifiedClose.facts, [{ label: "未核实合并目标", tone: "danger" }]);
  assert.match(unverifiedClose.summary, /未核实合并目标/);

  const reworkGate: FactoryGate = {
    id: "g-rework", kind: "rework_escalation", stageId: "test", nextStageId: "rework",
    title: "返工次数超限，确认继续一次", summary: "测试连续失败", createdAt: updatedAt, allowCleanupToggle: false,
  };
  const reworkBrief = buildDecisionBrief(factoryRun({
    status: "waiting_gate", reworkCount: 3, maxAutoRework: 3, pendingGate: reworkGate,
  }), true);
  assert.equal(reworkBrief.headline, "返工次数超限，确认继续一次");
  assert.deepEqual(reworkBrief.facts, [{ label: "返工 3 / 3", tone: "warning" }]);

  const stageApprovalRun = factoryRun({
    status: "waiting_gate", currentStageId: "deliver", currentRole: "supervisor", reworkCount: 1,
    pendingGate: {
      id: "g-stage", kind: "stage_approval", stageId: "deliver", nextStageId: "deliver",
      title: "确认进入内部交付", summary: "验收完成", createdAt: updatedAt, allowCleanupToggle: false,
    },
  });
  stageApprovalRun.stages.find(s => s.id === "test")!.status = "passed";
  stageApprovalRun.stages.find(s => s.id === "test")!.artifacts.changedFiles = ["x.ts"];
  stageApprovalRun.stages.find(s => s.id === "test")!.artifacts.verificationCommands = ["npm test"];
  const stageBrief = buildDecisionBrief(stageApprovalRun, true);
  assert.equal(stageBrief.headline, "确认进入内部交付");
  assert.deepEqual(stageBrief.facts, [
    { label: "主管", tone: "muted" },
    { label: "改动 1 文件", tone: "info" },
    { label: "1 条验证", tone: "success" },
    { label: "返工 1 / 3", tone: "warning" },
  ]);

  const manualRun = factoryRun({
    status: "waiting_gate", currentStageId: "closing", prUrl: ghPrUrl, reviewUrl: ghReviewUrl,
    pendingGate: {
      id: "g-manual", kind: "manual_intervention", stageId: "closing", nextStageId: "closing",
      title: "阶段失败，请人工处理", summary: "合并受阻（选项 A：重试；选项 B：终止）。",
      createdAt: updatedAt, allowCleanupToggle: false, reviewState: "merged",
    },
  });
  manualRun.stages.find(s => s.id === "review")!.status = "passed";
  manualRun.stages.find(s => s.id === "review")!.artifacts = {
    changedFiles: [], verificationCommands: [], commitSha: sha, prUrl: ghPrUrl, reviewUrl: ghReviewUrl,
  };
  manualRun.stages.find(s => s.id === "close_gate")!.status = "passed";
  manualRun.stages.find(s => s.id === "closing")!.attempt = 2;
  const manualBrief = buildDecisionBrief(manualRun, true);
  assert.equal(manualBrief.headline, "阶段失败，请人工处理");
  assert.deepEqual(manualBrief.facts, [
    { label: "执行合并清理", tone: "muted" },
    { label: "PR 已关闭或合并", tone: "danger" },
    { label: "第 2 次", tone: "warning" },
    { label: "PR #28", tone: "info" },
    { label: "SHA a1b2c3d4", tone: "muted" },
  ]);
  assert.equal(manualBrief.summary, "合并受阻。");
  assert.equal(manualBrief.hasMoreDetails, true);

  const pausedRun = factoryRun({ status: "paused", currentStageId: "implement", currentRole: "developer" });
  pausedRun.stages.find(s => s.id === "implement")!.summary = "等待上游接口确认";
  const pausedBrief = buildDecisionBrief(pausedRun, true);
  assert.equal(pausedBrief.headline, "研发实现 · 开发");
  assert.deepEqual(pausedBrief.facts, []);
  assert.equal(pausedBrief.summary, "等待上游接口确认");

  const failedRun = factoryRun({
    status: "failed", currentStageId: "closing", currentRole: "supervisor",
    prUrl: ghPrUrl, reviewUrl: ghReviewUrl,
  });
  failedRun.stages.find(s => s.id === "review")!.status = "passed";
  failedRun.stages.find(s => s.id === "review")!.artifacts = {
    changedFiles: [], verificationCommands: [], commitSha: sha, prUrl: ghPrUrl, reviewUrl: ghReviewUrl,
  };
  failedRun.stages.find(s => s.id === "close_gate")!.status = "passed";
  failedRun.stages.find(s => s.id === "closing")!.error = "远端分支保护拒绝推送";
  const failedBrief = buildDecisionBrief(failedRun, true);
  assert.equal(failedBrief.headline, "执行合并清理 · 主管");
  assert.deepEqual(failedBrief.facts, [
    { label: "PR #28", tone: "info" },
  ]);
  assert.equal(failedBrief.summary, "远端分支保护拒绝推送");
  for (const brief of [permBrief, sameNamePerm, issueBrief, releaseBrief, closeBrief, reworkBrief, stageBrief, manualBrief, pausedBrief, failedBrief]) {
    assert.ok(!brief.facts.some(fact => fact.label === "工作区已归档"));
  }
});

test("runProgressFraction tracks completed, skipped and current stages cleanly and FACTORY_COPY is populated", () => {
  const fresh = factoryRun();
  assert.deepEqual(runProgressFraction(fresh), { completed: 0, total: 10, ratio: 0 });

  const quickFix = factoryRun({ skipDesign: true, currentStageId: "implement" });
  quickFix.stages.find(s => s.id === "intake")!.status = "passed";
  assert.deepEqual(runProgressFraction(quickFix), { completed: 1, total: 9, ratio: 1 / 9 });

  const inRework = factoryRun({ currentStageId: "rework", reworkCount: 1 });
  for (const id of ["intake", "design", "implement"] as const) {
    inRework.stages.find(s => s.id === id)!.status = "passed";
  }
  inRework.stages.find(s => s.id === "test")!.status = "rework";
  assert.deepEqual(runProgressFraction(inRework), { completed: 3, total: 10, ratio: 3 / 10 });

  const doneStandard = factoryRun({ status: "completed", currentStageId: "completed" });
  assert.deepEqual(runProgressFraction(doneStandard), { completed: 10, total: 10, ratio: 1 });

  const done = factoryRun({ status: "completed", currentStageId: "completed", skipDesign: true, stages: [] });
  assert.deepEqual(runProgressFraction(done), { completed: 9, total: 9, ratio: 1 });

  const sparseMid = factoryRun({ currentStageId: "deliver", stages: [] });
  assert.deepEqual(runProgressFraction(sparseMid), { completed: 4, total: 10, ratio: 4 / 10 });

  assert.equal(FACTORY_COPY.desk, "待处理");
  assert.equal(FACTORY_COPY.approveIssue, "创建 Issue 并继续");
  assert.equal(FACTORY_COPY.approveRelease, "推送并创建 PR");
  assert.equal(FACTORY_COPY.note, "添加处理意见");
  assert.equal(FACTORY_COPY.publicNote, "添加公开说明");
  assert.equal(FACTORY_COPY.cancel, "终止任务");
  assert.equal(FACTORY_COPY.openWorkspace, "打开工作区");
  assert.equal(FACTORY_COPY.approveClose, "合并 PR 并完成");
  assert.equal(FACTORY_COPY.completeVerified, "核验合并并完成");
  assert.ok(Object.values(FACTORY_COPY).every(value => value.trim().length > 0));
  assert.deepEqual(runStatusPresentation(factoryRun({ status: "canceled" })), ["已终止", "muted"]);
});

test("formatDetailSubtitle omits project and workspace names already present in runTitle or run.title", () => {
  const longPrompt = "审查软件工厂详情页并优化重复标题和返工提示展示";
  const sameAsTitle = factoryRun({
    id: "683dfd99",
    projectName: "poyokon/dev/paseo-plus",
    workspaceName: longPrompt,
    title: longPrompt,
  });
  assert.equal(formatDetailSubtitle(sameAsTitle), "");

  const ellipsizedTitle = factoryRun({
    id: "683dfd99",
    projectName: "poyokon/dev/paseo-plus",
    workspaceName: longPrompt,
    title: "审查软件工厂详情页并优化…",
  });
  assert.equal(formatDetailSubtitle(ellipsizedTitle), "poyokon/dev/paseo-plus");

  const ellipsizedWithProjectPrefix = factoryRun({
    id: "683dfd99",
    factoryName: "poyokon/dev/paseo-plus · 683dfd",
    projectName: "poyokon/dev/paseo-plus",
    workspaceName: longPrompt,
    title: "审查软件工厂详情页并优化…",
  });
  assert.equal(formatDetailSubtitle(ellipsizedWithProjectPrefix), "");

  const distinctWorkspace = factoryRun({
    id: "683dfd99",
    projectName: "poyokon/dev/paseo-plus",
    workspaceName: "feat-detail-ux",
    title: "优化详情页",
  });
  assert.equal(formatDetailSubtitle(distinctWorkspace), "poyokon/dev/paseo-plus");

  const customFactory = factoryRun({
    id: "683dfd99",
    factoryName: "自定义流水线",
    projectName: "poyokon/dev/paseo-plus",
    workspaceName: "feat-detail-ux",
    title: "优化详情页",
  });
  assert.equal(formatDetailSubtitle(customFactory), "poyokon/dev/paseo-plus / feat-detail-ux");

  const sameProjectAndWorkspace = factoryRun({
    id: "683dfd99",
    factoryName: "自定义流水线",
    projectName: "poyokon/dev/paseo-plus",
    workspaceName: "poyokon/dev/paseo-plus",
    title: "优化详情页",
  });
  assert.equal(formatDetailSubtitle(sameProjectAndWorkspace), "poyokon/dev/paseo-plus");

  const longWorkspace = "这是一个超过三十九个字符的超长工作区名称用来验证默认流水线前缀截断后仍可去重";
  const truncatedWorkspace = factoryRun({
    id: "683dfd99",
    projectName: "poyokon/dev/paseo-plus",
    workspaceName: longWorkspace,
    title: "短标题",
  });
  assert.equal(formatDetailSubtitle(truncatedWorkspace), "poyokon/dev/paseo-plus");

  const longProject = "very-long-organization-name/very-long-repository-name-exceeding-39-chars";
  const truncatedProject = factoryRun({
    id: "683dfd99",
    projectName: longProject,
    workspaceName: "短标题",
    title: "短标题",
  });
  assert.equal(formatDetailSubtitle(truncatedProject), "");

  const shortWorkspacePrefixOfProject = factoryRun({
    id: "683dfd99",
    projectName: "app-server",
    workspaceName: "app",
    title: "修复接口",
  });
  assert.equal(formatDetailSubtitle(shortWorkspacePrefixOfProject), "app-server");
});

test("formatRunProgressSummary and formatRunElapsed stay consistent with 10 flowchart tiles and show total elapsed on terminal runs", () => {
  const completedAt = "2026-01-01T22:36:15.000Z";
  const completedRun = factoryRun({
    status: "completed",
    currentStageId: "completed",
    createdAt: startedAt,
    updatedAt: completedAt,
    completedAt,
  });
  completedRun.stages.find(s => s.id === "completed")!.startedAt = completedAt;
  completedRun.stages.find(s => s.id === "completed")!.finishedAt = completedAt;
  assert.equal(formatRunProgressSummary(completedRun), "已完成 · 共历经 10 阶段");
  assert.equal(formatRunElapsed(completedRun, Date.parse(completedAt)), "总耗时 22 小时 36 分 15 秒");

  const skippedDone = factoryRun({
    status: "completed",
    currentStageId: "completed",
    skipDesign: true,
    createdAt: startedAt,
    updatedAt,
    completedAt: updatedAt,
  });
  assert.equal(formatRunProgressSummary(skippedDone), "已完成 · 共通过 9 / 9 阶段（跳过 1 阶）");

  const canceledRun = factoryRun({
    status: "canceled",
    currentStageId: "implement",
    createdAt: startedAt,
    updatedAt,
    completedAt: null,
  });
  canceledRun.stages.find(s => s.id === "intake")!.status = "passed";
  canceledRun.stages.find(s => s.id === "design")!.status = "passed";
  assert.equal(formatRunProgressSummary(canceledRun), "已终止于 研发实现 · 2 / 10 阶段");
  assert.equal(formatRunElapsed(canceledRun, Date.parse(updatedAt)), "总耗时 1 分 30 秒");

  const activeRun = factoryRun({
    status: "running",
    currentStageId: "test",
    currentRole: "tester",
    createdAt: startedAt,
    updatedAt,
  });
  for (const id of ["intake", "design", "implement"] as const) {
    activeRun.stages.find(s => s.id === id)!.status = "passed";
  }
  activeRun.stages.find(s => s.id === "test")!.startedAt = startedAt;
  assert.equal(formatRunProgressSummary(activeRun), "3 / 10 阶段 · 测试验收 · 测试");
  assert.equal(formatRunElapsed(activeRun, Date.parse(updatedAt)), "耗时 1 分 30 秒");
  assert.equal(formatRunElapsed(factoryRun(), Date.parse(updatedAt)), null);
});

test("buildFlowView marks rework active only while rework is live, paused, waiting or failed on rework", () => {
  const completedWithRework = factoryRun({
    status: "completed",
    currentStageId: "completed",
    reworkCount: 3,
  });
  completedWithRework.history.push({
    id: "r1", at: updatedAt, event: "changes_requested", detail: "状态 CHANGES_REQUESTED", stageId: "review", role: "reviewer", agentId: null,
  });
  const completedFlow = buildFlowView(completedWithRework);
  assert.equal(completedFlow.rework.active, false);
  assert.equal(completedFlow.rework.summary, "状态 CHANGES_REQUESTED");
  assert.ok(completedFlow.rework.loops.every(loop => !loop.active));

  const canceledOnRework = factoryRun({ status: "canceled", currentStageId: "rework", reworkCount: 1 });
  assert.equal(buildFlowView(canceledOnRework).rework.active, false);

  const pastRework = factoryRun({ status: "running", currentStageId: "closing", reworkCount: 2 });
  assert.equal(buildFlowView(pastRework).rework.active, false);

  const failedOnRework = factoryRun({ status: "failed", currentStageId: "rework", reworkCount: 1 });
  assert.equal(buildFlowView(failedOnRework).rework.active, true);

  const pausedOnRework = factoryRun({ status: "paused", currentStageId: "rework", reworkCount: 1 });
  assert.equal(buildFlowView(pausedOnRework).rework.active, true);

  const escalatedRework = factoryRun({
    status: "waiting_gate",
    currentStageId: "review",
    reworkCount: 3,
    pendingGate: {
      id: "esc", kind: "rework_escalation", stageId: "review", nextStageId: "rework",
      title: "返工超限", summary: "确认是否继续", createdAt: updatedAt, allowCleanupToggle: false,
    },
  });
  assert.equal(buildFlowView(escalatedRework).rework.active, true);
});

test("formatRunStageSummary omits terminal role noise and formats rework concisely across runs and timeline cards", () => {
  const completedClean = factoryRun({
    status: "completed", currentStageId: "completed", currentRole: "supervisor",
    createdAt: startedAt, updatedAt, completedAt: updatedAt, reworkCount: 0,
  });
  assert.equal(formatRunStageSummary(completedClean), "总耗时 1 分 30 秒 · 一次通过");

  const completedWithRework = factoryRun({
    status: "completed", currentStageId: "completed", currentRole: "supervisor",
    createdAt: startedAt, updatedAt, completedAt: updatedAt, reworkCount: 3, maxAutoRework: 3,
  });
  assert.equal(formatRunStageSummary(completedWithRework), "总耗时 1 分 30 秒 · 历史返工 3 轮");

  const completedInvalidElapsed = factoryRun({
    status: "completed", currentStageId: "completed",
    createdAt: updatedAt, updatedAt: startedAt, completedAt: startedAt, reworkCount: 2,
  });
  assert.equal(formatRunStageSummary(completedInvalidElapsed), "已完成 · 历史返工 2 轮");
  assert.equal(formatRunStageSummary({ ...completedInvalidElapsed, reworkCount: 0 }), "已完成");

  const timelineBase: FactoryTimelineData = {
    runId: "r1", workspaceId: "w1", title: "测试任务", status: "completed",
    currentStageId: "completed", currentRole: "supervisor", reworkCount: 0, maxAutoRework: 3,
    summary: "", pendingPermission: null, skippedCoreStages: [], pendingGateTitle: null,
  };
  assert.equal(formatRunStageSummary(timelineBase), "已完成");
  assert.equal(formatRunStageSummary({ ...timelineBase, reworkCount: 3 }), "已完成 · 历史返工 3 轮");
  assert.equal(formatRunStageSummary({ ...timelineBase, status: "canceled", currentStageId: "review", reworkCount: 0 }), "终止于 代码评审");
  assert.equal(formatRunStageSummary({ ...timelineBase, status: "canceled", currentStageId: "review", reworkCount: 2 }), "终止于 代码评审 · 返工 2 轮");
  assert.equal(formatRunStageSummary({ ...timelineBase, status: "running", currentStageId: "implement", currentRole: "developer", reworkCount: 1 }), "研发实现 · 开发 · 返工 1/3");

  const canceledGithub = factoryRun({
    status: "canceled", currentStageId: "review", currentRole: "reviewer",
    issuePlatform: "github", reworkCount: 2, maxAutoRework: 3,
  });
  assert.equal(formatRunStageSummary(canceledGithub), "终止于 GitHub 评审 · 返工 2 轮");
  assert.equal(formatRunStageSummary({ ...canceledGithub, reworkCount: 0 }), "终止于 GitHub 评审");

  const activeRun = factoryRun({
    status: "waiting_gate", currentStageId: "release_gate", currentRole: "supervisor", reworkCount: 1, maxAutoRework: 3,
  });
  assert.equal(formatRunStageSummary(activeRun), "确认发布 · 主管 · 返工 1/3");
  assert.equal(formatRunStageSummary({ ...activeRun, reworkCount: 0 }), "确认发布 · 主管");
});

test("waiting gate elapsed ticks live, instant gates stay silent, and roster filters out terminal completed stage", () => {
  const gateOpenedAt = "2026-01-01T00:01:30.000Z";
  const twoMinutesLater = Date.parse("2026-01-01T00:03:30.000Z");
  const waitingRelease = factoryRun({
    status: "waiting_gate",
    currentStageId: "release_gate",
    currentRole: "supervisor",
    createdAt: startedAt,
    updatedAt: gateOpenedAt,
    pendingGate: { ...gate, createdAt: gateOpenedAt },
  });
  waitingRelease.stages.find(s => s.id === "release_gate")!.startedAt = gateOpenedAt;
  assert.equal(formatRunElapsed(waitingRelease, twoMinutesLater), "已等待 2 分 0 秒");
  assert.equal(formatStageElapsedLabel(waitingRelease, "release_gate", twoMinutesLater), "已等待 2 分 0 秒");
  assert.equal(formatStageElapsedLabel(waitingRelease, "completed", twoMinutesLater), null);

  const waitingWithoutGateObject = factoryRun({
    status: "waiting_gate",
    currentStageId: "close_gate",
    createdAt: startedAt,
    updatedAt: gateOpenedAt,
    pendingGate: null,
  });
  waitingWithoutGateObject.stages.find(s => s.id === "close_gate")!.startedAt = gateOpenedAt;
  assert.equal(formatRunElapsed(waitingWithoutGateObject, twoMinutesLater), "已等待 2 分 0 秒");
  assert.equal(formatStageElapsedLabel(waitingWithoutGateObject, "close_gate", twoMinutesLater), "已等待 2 分 0 秒");

  const completedAt = "2026-01-01T00:05:00.000Z";
  const finishedRun = factoryRun({
    status: "completed",
    currentStageId: "completed",
    currentRole: "supervisor",
    createdAt: startedAt,
    updatedAt: completedAt,
    completedAt,
  });
  const releaseStage = finishedRun.stages.find(s => s.id === "release_gate")!;
  releaseStage.startedAt = gateOpenedAt;
  releaseStage.finishedAt = gateOpenedAt;
  releaseStage.status = "passed";
  const closeGateStage = finishedRun.stages.find(s => s.id === "close_gate")!;
  closeGateStage.startedAt = "2026-01-01T00:02:00.000Z";
  closeGateStage.finishedAt = "2026-01-01T00:02:45.000Z";
  closeGateStage.status = "passed";
  const closingStage = finishedRun.stages.find(s => s.id === "closing")!;
  closingStage.startedAt = "2026-01-01T00:03:00.000Z";
  closingStage.finishedAt = "2026-01-01T00:04:10.000Z";
  closingStage.status = "passed";
  const completedStage = finishedRun.stages.find(s => s.id === "completed")!;
  completedStage.startedAt = completedAt;
  completedStage.finishedAt = completedAt;
  completedStage.status = "passed";
  finishedRun.history.push({
    id: "h-term", at: completedAt, stageId: "completed", role: "supervisor", event: "completed", detail: "完成", agentId: "sup-agent",
  });

  assert.equal(formatStageElapsedLabel(finishedRun, "release_gate", Date.parse(completedAt)), null);
  assert.equal(formatStageElapsedLabel(finishedRun, "close_gate", Date.parse(completedAt)), "耗时 45 秒");
  assert.equal(formatStageElapsedLabel(finishedRun, "closing", Date.parse(completedAt)), "耗时 1 分 10 秒");
  assert.equal(formatStageElapsedLabel(finishedRun, "completed", Date.parse(completedAt)), "总耗时 5 分 0 秒");
  assert.equal(formatStageElapsedLabel(finishedRun, "design", Date.parse(completedAt)), null);

  const roster = buildRosterCards(finishedRun, [], {}, Date.parse(completedAt));
  const supervisor = roster.find(card => card.role === "supervisor")!;
  assert.equal(supervisor.stageId, "closing");
  assert.equal(supervisor.elapsed, "1 分 10 秒");

  const terminalOnlyRun = factoryRun({
    status: "completed",
    currentStageId: "completed",
    currentRole: "supervisor",
    createdAt: startedAt,
    updatedAt: completedAt,
    completedAt,
  });
  terminalOnlyRun.stages.find(s => s.id === "completed")!.startedAt = completedAt;
  terminalOnlyRun.stages.find(s => s.id === "completed")!.finishedAt = completedAt;
  terminalOnlyRun.history.push({
    id: "h-term-only", at: completedAt, stageId: "completed", role: "supervisor", event: "completed", detail: "完成", agentId: "sup-agent",
  });
  const supervisorOnly = buildRosterCards(terminalOnlyRun, [], {}, Date.parse(completedAt)).find(card => card.role === "supervisor")!;
  assert.equal(supervisorOnly.stageId, null);
  assert.equal(supervisorOnly.elapsed, "—");
});

test("gateActionKinds prioritizes resume on timeout manual_intervention gates", () => {
  const timeoutGate: FactoryGate = {
    id: "g-timeout",
    kind: "manual_intervention",
    stageId: "implement",
    nextStageId: "implement",
    title: "阶段失败，请人工处理",
    summary: "岗位未完成：timeout",
    createdAt: "2026-12-15T13:40:02.638Z",
    allowCleanupToggle: false,
  };
  const normalManual: FactoryGate = { ...timeoutGate, id: "g-err", summary: "构建失败" };
  assert.equal(isTimeoutGate(timeoutGate), true);
  assert.equal(isTimeoutGate(normalManual), false);
  assert.deepEqual(gateActionKinds(timeoutGate, false, false, true), ["resume", "approve", "reject_rework", "cancel"]);
  assert.deepEqual(gateActionKinds(normalManual, false, false, true), ["approve", "resume", "reject_rework", "cancel"]);
  assert.deepEqual(gateActionKinds(timeoutGate, true, false, true), ["cancel"]);
  assert.deepEqual(gateActionKinds({ ...timeoutGate, reviewState: "merged" }, false, false, true), ["reject_rework", "cancel"]);

  const run = factoryRun({
    status: "waiting_gate",
    currentStageId: "implement",
    currentRole: "lead",
    pendingGate: timeoutGate,
    roleAgents: {
      lead: {
        role: "lead", agentId: "lead-1", profileId: "p-lead", profileName: "主程",
        provider: "codex", model: "gpt", status: "failed", updatedAt: "2026-12-15T13:40:02.638Z",
      },
    },
  });
  const impl = run.stages.find(s => s.id === "implement")!;
  impl.role = "lead";
  impl.status = "failed";
  impl.error = "岗位未完成：timeout";
  impl.agentId = "lead-1";
  impl.clientMessageId = "msg-1";
  assert.equal(canResumeGateWorker(run), true);
  impl.status = "waiting_gate";
  impl.error = null;
  assert.equal(canResumeGateWorker(run), false);
  impl.status = "failed";
  impl.error = "岗位未完成：timeout";
  impl.clientMessageId = undefined;
  assert.equal(canResumeGateWorker(run), false);
});

test("gateActionKinds exposes complete_local on release and no-remote review gates only when workspace is active", () => {
  const releaseGate: FactoryGate = {
    id: "g-release",
    kind: "release",
    stageId: "release_gate",
    nextStageId: "review",
    title: "确认发布",
    summary: "ready",
    createdAt: "2026-12-16T00:00:00.000Z",
    allowCleanupToggle: false,
  };
  const reviewGate: FactoryGate = {
    id: "g-review",
    kind: "manual_intervention",
    stageId: "review",
    nextStageId: "review",
    title: "需要人工介入",
    summary: "本地未配置 Git 远端",
    createdAt: "2026-12-16T00:00:00.000Z",
    allowCleanupToggle: false,
  };
  const implGate: FactoryGate = { ...reviewGate, id: "g-impl", stageId: "implement", nextStageId: "implement" };
  assert.deepEqual(gateActionKinds(releaseGate, false, false, false, true), ["approve", "complete_local", "reject_rework", "cancel"]);
  assert.deepEqual(gateActionKinds(releaseGate, false, false, false, false), ["approve", "reject_rework", "cancel"]);
  assert.deepEqual(gateActionKinds(releaseGate, true, false, false, true), ["cancel"]);
  assert.deepEqual(gateActionKinds(reviewGate, false, false, false, true), ["approve", "complete_local", "reject_rework", "cancel"]);
  assert.deepEqual(gateActionKinds(implGate, false, false, false, true), ["approve", "reject_rework", "cancel"]);
  assert.equal(historyEventLabel("local_complete"), "本地交付结案");
});

test("M4 controls restrict unconfirmed stops to their original intent", () => {
  const stopping = factoryRun({ status: "stopping", stopIntent: "pause" });
  assert.deepEqual(controlActionKinds(stopping), []);
  assert.equal(deriveStageStatus(stopping, "intake"), "stopping");
  assert.equal(needsUserAttention(stopping), false);
  for (const stopIntent of ["pause", "cancel"] as const) {
    const blocked = factoryRun({ status: "stop_unconfirmed", stopIntent });
    assert.equal(needsUserAttention(blocked), true);
    assert.deepEqual(controlActionKinds(blocked), [stopIntent]);
    assert.equal(deriveRunStatus(blocked), "stop_unconfirmed");
  }
  assert.ok(!controlActionKinds(factoryRun({ status: "paused", stoppedAttempt: true })).includes("resume"));
});

test("M7 project test settings preserve neighboring policies and default to simulation", () => {
  const defaults = FactorySettingsSchema.parse({});
  assert.equal(defaults.projectTestModes, undefined);
  const first = patchFactorySettings(defaults, { projectTestModes: { A: "reads" } });
  const second = patchFactorySettings(first, { projectTestModes: { B: "verify" } });
  assert.deepEqual(patchFactorySettings(second, { projectTestModes: { A: "off" } }).projectTestModes, { A: "off", B: "verify" });
  assert.equal(FactorySettingsSchema.safeParse({ projectTestModes: { A: "all" } }).success, false);
});

test("M8 two feeds converge on appointment, intervention and permission receipts even after a delayed snapshot", t => {
  const desktop = testStore();
  const mobile = testStore();
  for (const client of [desktop, mobile]) t.after(client.store.subscribe(() => {}));
  const initial = { ...snapshot(factoryRun()), appointments: [] };
  const updated = snapshot(factoryRun({ revision: 2, status: "paused", stoppedAttempt: true, permissionVersion: 1 }));
  updated.appointments = [{ id: "vacant", role: "supervisor", scope: "factory", target: "*", action: "dismiss",
    timing: "next", at: updatedAt, automatic: false, bot: null }];
  updated.updatedAt = "2026-01-01T00:02:00.000Z";
  const receipt = structuredClone(updated);
  receipt.runs[0].permissionVersion = 2;
  receipt.runs[0].permissionEvents = [{ key: "b".repeat(64), stage: "test", role: "tester", observedAt: updatedAt, panelAt: updatedAt }];
  for (const event of [initial, updated, receipt]) desktop.watches[0].send(event);
  for (const event of [receipt, initial, updated]) mobile.watches[0].send(event);
  assert.deepEqual(desktop.store.read().snapshot, receipt);
  assert.deepEqual(mobile.store.read().snapshot, receipt);
  mobile.watches[0].close();
  assert.equal(mobile.store.read().connectionState, "reconnecting");
  assert.deepEqual(mobile.store.read().snapshot, receipt);
});

test("P1-02 release brief and stage flag unresolved defects until verified", () => {
  const run = factoryRun({ status: "waiting_gate", currentStageId: "release_gate", pendingGate: gate });
  const stage = run.stages.find(s => s.id === "test")!;
  stage.status = "passed";
  stage.artifacts.verificationCommands = ["test A"];
  run.issueRounds = [{ stage: "test", at: run.updatedAt, found: ["B"], closed: [], evidence: [] }];
  assert.notEqual(deriveStageStatus(run, "test"), "passed");
  assert.ok(buildDecisionBrief(run).facts.some(f => f.tone === "warning" && f.label.includes("待核验")));
  assert.ok(!buildDecisionBrief(run).facts.some(f => f.label.includes("测试通过")));
  run.issueRounds.push({ stage: "test", at: run.updatedAt, found: [], closed: ["B"], evidence: ["test B"] });
  assert.equal(deriveStageStatus(run, "test"), "passed");
});

test("P2-03 handoff controls only permit recovery after stop confirmation", () => {
  const run = factoryRun({ status: "paused", stoppedAttempt: true, pendingHandoff: {
    id: "replacement", role: "supervisor", version: 1, action: "dismiss",
  } });
  assert.deepEqual(controlActionKinds(run), ["finish_handoff", "abandon_handoff"]);
  assert.deepEqual(controlActionKinds({ ...run, status: "stop_unconfirmed", stopIntent: "pause" }), ["pause"]);
});
