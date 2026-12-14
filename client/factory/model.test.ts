import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";
import type { FactoryGate, FactoryProfileInfo, FactoryRun } from "../../shared/factory";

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

const { FACTORY_STAGE_IDS, FACTORY_STAGE_META, FactoryRunSchema } = await import("../../shared/factory");
const {
  FLOW_MAIN_STAGES, buildFlowView, buildRosterCards, formatElapsed, pickWorkspaceRun, summarizeWorkspaceBadge,
} = await import("./model");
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
  assert.equal(flow.rework.status, "running");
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
    label: "工厂 · 待审门禁", tone: "warning", icon: "ShieldCheck",
  });
  assert.deepEqual(summarizeWorkspaceBadge(factoryRun({ currentStageId: "rework", reworkCount: 2 })), {
    label: "工厂 · 返工 2/3", tone: "warning", icon: "RotateCcw",
  });
  assert.equal(summarizeWorkspaceBadge(factoryRun())?.label, "工厂 · 需求入场");
  assert.equal(summarizeWorkspaceBadge(factoryRun({ status: "completed" })), null);
  assert.equal(summarizeWorkspaceBadge(null), null);
});
