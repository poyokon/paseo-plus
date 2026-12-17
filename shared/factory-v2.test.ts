import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { after, test } from "node:test";

const sourceDir = new URL("../", import.meta.url).href;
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
after(() => {
  loader.deregister();
});

const {
  DEFAULT_FACTORY_V2_SETTINGS,
  FACTORY_V2_CONTROL_ACTIONS,
  FACTORY_V2_DELIVERY_MODES,
  FACTORY_V2_DELIVERY_MODE_LABELS,
  FACTORY_V2_EXECUTION_KINDS,
  FACTORY_V2_EXECUTION_KIND_LABELS,
  FACTORY_V2_MAX_REWORK,
  FACTORY_V2_PANEL_ID,
  FACTORY_V2_PHASES,
  FACTORY_V2_PHASE_LABELS,
  FACTORY_V2_PROVIDER_ID,
  FACTORY_V2_RISK_LEVELS,
  FACTORY_V2_RISK_LEVEL_LABELS,
  FACTORY_V2_RUN_LABEL,
  FACTORY_V2_SCREEN_ID,
  FACTORY_V2_SETTINGS_ID,
  FACTORY_V2_SLOTS,
  FACTORY_V2_SLOT_LABEL,
  FACTORY_V2_SLOT_LABELS,
  FACTORY_V2_STATUSES,
  FACTORY_V2_STATUS_LABELS,
  FACTORY_V2_TIMELINE_KIND,
  FACTORY_V2_TIMELINE_VERSION,
  FactoryLegacyRunSummarySchema,
  FactoryRunV2Schema,
  FactoryV2BuildReportSchema,
  FactoryV2CheckRunSchema,
  FactoryV2DeliverySchema,
  FactoryV2DiffSchema,
  FactoryV2DockerEnvSchema,
  FactoryV2EventSchema,
  FactoryV2ExecutionKindSchema,
  FactoryV2PlanSchema,
  FactoryV2PreviewSchema,
  FactoryV2ProfileInfoSchema,
  FactoryV2QuestionSchema,
  FactoryV2ReviewReportSchema,
  FactoryV2RiskLevelSchema,
  FactoryV2SessionDetailSchema,
  FactoryV2SettingsSchema,
  FactoryV2SnapshotSchema,
  FactoryV2TimelineDataSchema,
  factoryV2AcceptRunRpc,
  factoryV2ApprovePlanRpc,
  factoryV2ArchiveRunsRpc,
  factoryV2ControlRunRpc,
  factoryV2DeleteRunsRpc,
  factoryV2DeployStagingRpc,
  factoryV2DiscardRunRpc,
  factoryV2GetDiffRpc,
  factoryV2GetSessionDetailRpc,
  factoryV2PhaseIndex,
  factoryV2ProbeDockerRpc,
  factoryV2RequestChangesRpc,
  factoryV2RevisePlanRpc,
  factoryV2RunChecksRpc,
  factoryV2Settings,
  factoryV2SnapshotRpc,
  factoryV2StartRunRpc,
  factoryV2WatchSubscription,
  isFactoryV2ActiveStatus,
  isFactoryV2TerminalPhase,
  migrateFactoryV2Settings,
  resolveDockerEnvByRoleV2,
} = await import("./factory-v2");

test("contribution IDs, constants, and Chinese labels match locked v2 specification", () => {
  assert.equal(FACTORY_V2_SCREEN_ID, "software-factory-hub");
  assert.equal(FACTORY_V2_PANEL_ID, "software-factory");
  assert.equal(FACTORY_V2_SETTINGS_ID, "software-factory");
  assert.equal(FACTORY_V2_PROVIDER_ID, "software-factory");
  assert.equal(FACTORY_V2_TIMELINE_KIND, "software-factory-run");
  assert.equal(FACTORY_V2_TIMELINE_VERSION, 1);
  assert.equal(FACTORY_V2_RUN_LABEL, "paseo-plus.factory-v2-run");
  assert.equal(FACTORY_V2_SLOT_LABEL, "paseo-plus.factory-v2-slot");
  assert.equal(FACTORY_V2_MAX_REWORK, 2);

  assert.deepEqual(FACTORY_V2_SLOTS, ["planner", "builder", "reviewer"]);
  assert.deepEqual(FACTORY_V2_SLOT_LABELS, {
    planner: "规划",
    builder: "编码",
    reviewer: "独立复核",
  });

  assert.deepEqual(FACTORY_V2_PHASES, ["prepare", "build", "review", "done", "canceled"]);
  assert.deepEqual(FACTORY_V2_PHASE_LABELS, {
    prepare: "立项规划",
    build: "开发自证",
    review: "验收交付",
    done: "已完成",
    canceled: "已放弃",
  });

  assert.deepEqual(FACTORY_V2_STATUSES, [
    "running",
    "needs_input",
    "ready",
    "interrupted",
    "failed",
    "done",
    "canceled",
  ]);
  for (const status of FACTORY_V2_STATUSES) {
    assert.ok(FACTORY_V2_STATUS_LABELS[status].length > 0);
  }
  assert.deepEqual(FACTORY_V2_EXECUTION_KINDS, ["git-code", "ops-local"]);
  assert.deepEqual(FACTORY_V2_EXECUTION_KIND_LABELS, {
    "git-code": "代码改动",
    "ops-local": "运维/调研",
  });
  assert.equal(FactoryV2ExecutionKindSchema.parse("ops-local"), "ops-local");
  assert.throws(() => FactoryV2ExecutionKindSchema.parse("unknown"));

  assert.deepEqual(FACTORY_V2_DELIVERY_MODES, [
    "merge-local",
    "push-pr",
    "keep-branch",
    "complete-report",
  ]);
  assert.equal(FACTORY_V2_DELIVERY_MODE_LABELS["complete-report"], "完成并归档报告");
  for (const mode of FACTORY_V2_DELIVERY_MODES) {
    assert.ok(FACTORY_V2_DELIVERY_MODE_LABELS[mode].length > 0);
  }
  assert.deepEqual(FACTORY_V2_CONTROL_ACTIONS, ["pause", "resume", "retry"]);
});

test("factoryV2Settings defines host-scoped v5 settings with Preview/Staging Docker and Autopilot merge/cleanup defaults", () => {
  assert.equal(factoryV2Settings.id, FACTORY_V2_SETTINGS_ID);
  assert.equal(factoryV2Settings.scope, "host");
  assert.equal(factoryV2Settings.version, 5);

  const defaults = FactoryV2SettingsSchema.parse({});
  assert.deepEqual(defaults, DEFAULT_FACTORY_V2_SETTINGS);
  assert.deepEqual(defaults.slotProfileIds, {});
  assert.equal(defaults.autoOpenPanel, true);
  assert.equal(defaults.cleanupWorktreeOnFinish, true);
  assert.equal(defaults.autoMergePr, true);
  assert.equal(defaults.prMergeMethod, "squash");
  assert.equal(defaults.deleteRemoteBranchOnMerge, true);
  assert.equal(defaults.releasePreviewOnFinish, true);
  assert.deepEqual(defaults.dockerEnvironments, []);

  assert.throws(() => FactoryV2DockerEnvSchema.parse({ id: "bad", name: "Bad", ttlMinutes: 5 }));
  assert.throws(() => FactoryV2DockerEnvSchema.parse({ id: "bad", name: "Bad", ttlMinutes: 2000 }));

  const previewEnv = FactoryV2DockerEnvSchema.parse({
    id: "zy-preview",
    name: "zy-preview-vm",
    role: "preview",
    mode: "ssh",
    sshHost: "uc-preview",
    baseDir: "/srv/zy-preview",
    composeFile: "compose.yaml",
    networkName: "nginx-proxy-manager",
  });
  const stagingEnv = FactoryV2DockerEnvSchema.parse({
    id: "zy-staging",
    name: "zy-staging-vm",
    role: "staging",
    mode: "ssh",
    sshHost: "uc-staging",
    baseDir: "/srv/zy-staging",
    previewDomain: "staging.example.com",
  });

  const configured = FactoryV2SettingsSchema.parse({
    dockerEnvironments: [previewEnv, stagingEnv],
  });

  assert.equal(resolveDockerEnvByRoleV2(configured, "preview")?.id, "zy-preview");
  assert.equal(resolveDockerEnvByRoleV2(configured, "staging")?.id, "zy-staging");
  assert.equal(resolveDockerEnvByRoleV2(configured, "preview", "zy-staging"), null, "Preview lookup must never match a staging env");
  assert.equal(resolveDockerEnvByRoleV2(configured, "staging", ""), null, "Explicit empty string disables role env");

  const migratedClean = migrateFactoryV2Settings({
    slotProfileIds: { planner: "p-1", builder: "p-2", reviewer: "p-3" },
    autoOpenPanel: false,
    cleanupWorktreeOnFinish: false,
    dockerEnvironments: [previewEnv, stagingEnv],
  }, 3);
  assert.equal(migratedClean.autoOpenPanel, false);
  assert.equal(migratedClean.cleanupWorktreeOnFinish, false);
  assert.equal(migratedClean.dockerEnvironments.length, 2);

  assert.deepEqual(migrateFactoryV2Settings(null, 1), DEFAULT_FACTORY_V2_SETTINGS);
  assert.deepEqual(migrateFactoryV2Settings("corrupt", 1), DEFAULT_FACTORY_V2_SETTINGS);
  assert.equal(factoryV2ProbeDockerRpc.name, "factory-v2.probe-docker");
  assert.equal(factoryV2DeployStagingRpc.name, "factory-v2.deploy-staging");
});

test("FactoryV2PlanSchema and FactoryV2QuestionSchema validate structure, decision fields, and backward compatibility", () => {
  assert.deepEqual(FACTORY_V2_RISK_LEVELS, ["low", "medium", "high"]);
  assert.deepEqual(FACTORY_V2_RISK_LEVEL_LABELS, {
    low: "低风险",
    medium: "中风险",
    high: "高风险",
  });
  assert.equal(FactoryV2RiskLevelSchema.parse("medium"), "medium");
  assert.throws(() => FactoryV2RiskLevelSchema.parse("critical"));

  const questionWithRec = FactoryV2QuestionSchema.parse({
    id: "q-1",
    prompt: "是否需要兼容旧接口？",
    options: ["保留兼容", "直接切换"],
    recommended: "保留兼容",
    tradeoff: "保留兼容改动略多但零破坏风险",
  });
  assert.equal(questionWithRec.options.length, 2);
  assert.equal(questionWithRec.recommended, "保留兼容");
  assert.equal(questionWithRec.tradeoff, "保留兼容改动略多但零破坏风险");

  const legacyQuestion = FactoryV2QuestionSchema.parse({
    id: "q-legacy",
    prompt: "旧版问题不含推荐字段",
    options: ["A", "B"],
  });
  assert.equal(legacyQuestion.recommended, undefined);
  assert.equal(legacyQuestion.tradeoff, undefined);

  const plan = FactoryV2PlanSchema.parse({
    summary: "实现三阶段软件工厂契约",
    executionKind: "git-code",
    impact: "仅影响共享类型与单测",
    riskLevel: "low",
    steps: ["定义共享 Schema", "编写单元测试"],
    acceptance: ["类型检查通过", "所有单测通过"],
    commands: ["npm run typecheck", "node --test shared/factory-v2.test.ts"],
    affectedAreas: ["shared/factory-v2.ts", "shared/factory-v2.test.ts"],
    questions: [questionWithRec],
  });
  assert.equal(plan.executionKind, "git-code");
  assert.equal(plan.impact, "仅影响共享类型与单测");
  assert.equal(plan.riskLevel, "low");
  assert.equal(plan.steps.length, 2);
  assert.equal(plan.questions.length, 1);

  const legacyPersistedPlan = FactoryV2PlanSchema.parse({
    summary: "旧版持久化方案（无 impact、riskLevel、recommended）",
    steps: ["步骤 1", "步骤 2", "步骤 3", "步骤 4", "步骤 5", "步骤 6", "步骤 7"],
    acceptance: ["验收 1", "验收 2", "验收 3", "验收 4", "验收 5", "验收 6"],
    commands: ["c1", "c2", "c3", "c4", "c5", "c6"],
    affectedAreas: ["a.ts", "b.ts"],
    questions: [legacyQuestion],
  });
  assert.equal(legacyPersistedPlan.executionKind, undefined);
  assert.equal(legacyPersistedPlan.impact, undefined);
  assert.equal(legacyPersistedPlan.riskLevel, undefined);
  assert.equal(legacyPersistedPlan.questions[0]?.recommended, undefined);
  assert.equal(legacyPersistedPlan.questions[0]?.tradeoff, undefined);

  assert.throws(() => FactoryV2PlanSchema.parse({
    summary: "非法风险等级",
    riskLevel: "severe",
    steps: ["s1"],
    acceptance: ["a1"],
  }));
  assert.throws(() => FactoryV2PlanSchema.parse({
    summary: "空步骤非法",
    steps: [],
    acceptance: ["通过"],
  }));
  assert.throws(() => FactoryV2PlanSchema.parse({
    summary: "超过上限",
    steps: Array.from({ length: 9 }, (_, i) => `step-${i}`),
    acceptance: ["通过"],
  }));
  assert.throws(() => FactoryV2PlanSchema.parse({
    summary: "问题超过上限",
    steps: ["s1"],
    acceptance: ["a1"],
    questions: Array.from({ length: 4 }, (_, i) => ({ id: `q-${i}`, prompt: `p-${i}`, options: [] })),
  }));
});

test("FactoryV2ReviewReportSchema enforces dual-model P0/P1 blocker invariant", () => {
  const approved = FactoryV2ReviewReportSchema.parse({
    verdict: "approved",
    summary: "代码清晰且全部检查通过",
    blockers: [],
    advisories: ["可进一步提取格式化函数"],
    unverified: [],
    commitSha: "0123456789abcdef0123456789abcdef01234567",
    at: "2026-12-16T15:35:00.000Z",
  });
  assert.equal(approved.verdict, "approved");
  assert.equal(approved.advisories.length, 1);

  const rework = FactoryV2ReviewReportSchema.parse({
    verdict: "rework",
    summary: "发现一处竞态条件需要修复",
    blockers: ["P0: 并发调用 acceptRun 时未校验 expectedRevision"],
    advisories: ["P2: 日志措辞可更简洁"],
    unverified: ["远端 Docker 预览未启用"],
    commitSha: null,
    at: "2026-12-16T15:36:00.000Z",
  });
  assert.equal(rework.verdict, "rework");

  assert.throws(() => FactoryV2ReviewReportSchema.parse({
    verdict: "rework",
    summary: "缺少阻断项的返工必须被拒绝",
    blockers: [],
    advisories: ["只是 P2 建议"],
    unverified: [],
    commitSha: null,
    at: "2026-12-16T15:36:00.000Z",
  }));

  assert.throws(() => FactoryV2ReviewReportSchema.parse({
    verdict: "approved",
    summary: "带有阻断项却放行必须被拒绝",
    blockers: ["P1: 遗漏边界检查"],
    advisories: [],
    unverified: [],
    commitSha: null,
    at: "2026-12-16T15:36:00.000Z",
  }));
});

test("FactoryRunV2Schema, CheckRun, Preview, Delivery, Event, Snapshot, Diff, and Timeline parse cleanly", () => {
  const checkRun = FactoryV2CheckRunSchema.parse({
    id: "chk-1",
    command: "npm test",
    kind: "test",
    exitCode: 0,
    passed: 12,
    failed: 0,
    skipped: 0,
    durationMs: 840,
    summary: "12 passed",
    logUrl: "http://127.0.0.1:43123/logs/chk-1.txt",
    at: "2026-12-16T15:37:00.000Z",
    source: "local-host",
  });

  const preview = FactoryV2PreviewSchema.parse({
    status: "unavailable",
    source: "local-host",
    url: null,
    note: "本项目未配置预览服务，已使用本地构建与测试证据",
    updatedAt: "2026-12-16T15:37:01.000Z",
  });

  const build = FactoryV2BuildReportSchema.parse({
    summary: "完成核心实现与单测",
    changedFiles: ["shared/factory-v2.ts", "shared/factory-v2.test.ts"],
    commitSha: "abcdef0123456789abcdef0123456789abcdef01",
    at: "2026-12-16T15:37:05.000Z",
  });

  const delivery = FactoryV2DeliverySchema.parse({
    mode: "keep-branch",
    targetBranch: "main",
    prUrl: null,
    commitSha: "abcdef0123456789abcdef0123456789abcdef01",
    worktreeCleaned: false,
    summary: "已保留隔离分支 factory/v2-demo",
    at: "2026-12-16T15:38:00.000Z",
  });

  const event = FactoryV2EventSchema.parse({
    id: "evt-1",
    at: "2026-12-16T15:37:00.000Z",
    phase: "build",
    slot: "host",
    kind: "check_completed",
    detail: "npm test passed (12/12)",
  });

  const run = FactoryRunV2Schema.parse({
    id: "run-v2-1",
    revision: 3,
    projectId: "proj-1",
    projectName: "paseo-plus",
    workspaceId: "ws-1",
    workspaceName: "factory-v2-demo",
    cwd: "/tmp/example-worktree/factory-v2-demo",
    branch: "factory/v2-demo",
    baseSha: "1111111111111111111111111111111111111111",
    title: "新增 v2 共享契约",
    requirement: "落地 3 阶段软件工厂共享契约",
    phase: "review",
    status: "ready",
    plan: {
      summary: "落地共享契约",
      steps: ["创建 shared/factory-v2.ts"],
      acceptance: ["通过 typecheck 和 node --test"],
    },
    planAnswers: { "q-1": "直接切换" },
    build,
    checkRuns: [checkRun],
    preview,
    review: {
      verdict: "approved",
      summary: "复核通过",
      blockers: [],
      advisories: [],
      unverified: [],
      commitSha: build.commitSha,
      at: "2026-12-16T15:37:30.000Z",
    },
    reworkRound: 0,
    maxRework: FACTORY_V2_MAX_REWORK,
    activeSlot: null,
    activeAgentId: null,
    lastError: null,
    delivery,
    events: [event],
    createdAt: "2026-12-16T15:35:00.000Z",
    updatedAt: "2026-12-16T15:38:00.000Z",
    completedAt: null,
  });
  assert.equal(run.plan?.commands.length, 0);
  assert.equal(run.checkRuns[0]?.source, "local-host");
  assert.equal(run.executionKind, "git-code");
  assert.equal(run.worktreeIsolated, true);
  assert.equal(run.leadAgentId, null);
  assert.deepEqual(run.confirmedConstraints, []);
  assert.equal(run.planNote, null);

  const opsRun = FactoryRunV2Schema.parse({
    id: "run-v2-ops",
    projectId: "proj-ops",
    projectName: "ops-scripts",
    workspaceId: "ws-ops",
    workspaceName: "ops-scripts",
    cwd: "/tmp/ops-workspace",
    executionKind: "ops-local",
    worktreeIsolated: false,
    branch: null,
    baseSha: null,
    title: "排查线上延迟问题",
    requirement: "收集只读指标并输出分析报告",
    phase: "prepare",
    status: "needs_input",
    leadAgentId: "agent-lead-1",
    planNote: "禁止重启服务",
    confirmedConstraints: ["仅执行只读检查", "禁止重启服务"],
    createdAt: "2026-12-17T01:15:00.000Z",
    updatedAt: "2026-12-17T01:16:00.000Z",
  });
  assert.equal(opsRun.executionKind, "ops-local");
  assert.equal(opsRun.worktreeIsolated, false);
  assert.equal(opsRun.branch, null);
  assert.equal(opsRun.baseSha, null);
  assert.equal(opsRun.leadAgentId, "agent-lead-1");
  assert.equal(opsRun.planNote, "禁止重启服务");
  assert.deepEqual(opsRun.confirmedConstraints, ["仅执行只读检查", "禁止重启服务"]);

  const opsDelivery = FactoryV2DeliverySchema.parse({
    mode: "complete-report",
    targetBranch: null,
    prUrl: null,
    commitSha: null,
    worktreeCleaned: false,
    summary: "已完成只读排查并归档报告",
    at: "2026-12-17T01:20:00.000Z",
  });
  assert.equal(opsDelivery.mode, "complete-report");

  const autopilotDelivery = FactoryV2DeliverySchema.parse({
    mode: "push-pr",
    targetBranch: "main",
    prUrl: "https://github.com/org/repo/pull/88",
    prPlatform: "github",
    prNumber: 88,
    commitSha: "abcdef0123456789abcdef0123456789abcdef01",
    merged: true,
    remoteBranchDeleted: true,
    worktreeCleaned: true,
    workspaceArchived: true,
    previewReleased: true,
    summary: "已自动合并 PR #88",
    at: "2026-12-17T05:00:00.000Z",
  });
  assert.equal(autopilotDelivery.prPlatform, "github");
  assert.equal(autopilotDelivery.prNumber, 88);
  assert.equal(autopilotDelivery.merged, true);
  assert.equal(autopilotDelivery.remoteBranchDeleted, true);
  assert.equal(autopilotDelivery.workspaceArchived, true);
  assert.equal(autopilotDelivery.previewReleased, true);

  const legacy = FactoryLegacyRunSummarySchema.parse({
    id: "legacy-1",
    title: "旧版工厂任务",
    projectName: "paseo-plus",
    status: "paused",
    currentStageId: "deliver",
    updatedAt: "2026-12-15T10:00:00.000Z",
    prUrl: null,
    summary: "只读归档记录",
  });

  const profile = FactoryV2ProfileInfoSchema.parse({
    id: "prof-1",
    name: "Claude Code",
    provider: "claude",
    model: "claude-sonnet-4-5",
    modeId: null,
    thinkingOptionId: "high",
    notes: null,
  });

  const snapshot = FactoryV2SnapshotSchema.parse({
    runs: [run],
    legacyRuns: [legacy],
    profiles: [profile],
    slotBindings: {
      planner: "prof-1",
      builder: "prof-1",
      reviewer: null,
    },
    settings: DEFAULT_FACTORY_V2_SETTINGS,
  });
  assert.equal(snapshot.runs.length, 1);
  assert.equal(snapshot.legacyRuns.length, 1);

  const diff = FactoryV2DiffSchema.parse({
    branch: "factory/v2-demo",
    baseSha: "1111111111111111111111111111111111111111",
    stat: "2 files changed, 120 insertions(+)",
    files: [
      { path: "shared/factory-v2.ts", status: "A", insertions: 90, deletions: 0 },
      { path: "shared/factory-v2.test.ts", status: "A", insertions: 30, deletions: 0 },
    ],
    patch: "diff --git a/shared/factory-v2.ts b/shared/factory-v2.ts",
  });
  assert.equal(diff.files.length, 2);

  const timeline = FactoryV2TimelineDataSchema.parse({
    runId: run.id,
    workspaceId: run.workspaceId,
    title: run.title,
    phase: run.phase,
    status: run.status,
    activeSlot: null,
    reworkRound: 0,
    maxRework: 2,
    summary: "复核通过，等待最终验收交付",
  });
  assert.equal(timeline.phase, "review");
});

test("phase and status helper functions behave consistently", () => {
  assert.equal(isFactoryV2TerminalPhase("prepare"), false);
  assert.equal(isFactoryV2TerminalPhase("build"), false);
  assert.equal(isFactoryV2TerminalPhase("review"), false);
  assert.equal(isFactoryV2TerminalPhase("done"), true);
  assert.equal(isFactoryV2TerminalPhase("canceled"), true);

  assert.equal(isFactoryV2ActiveStatus("running"), true);
  assert.equal(isFactoryV2ActiveStatus("needs_input"), true);
  assert.equal(isFactoryV2ActiveStatus("ready"), true);
  assert.equal(isFactoryV2ActiveStatus("interrupted"), true);
  assert.equal(isFactoryV2ActiveStatus("failed"), true);
  assert.equal(isFactoryV2ActiveStatus("done"), false);
  assert.equal(isFactoryV2ActiveStatus("canceled"), false);

  assert.equal(factoryV2PhaseIndex("prepare"), 0);
  assert.equal(factoryV2PhaseIndex("build"), 1);
  assert.equal(factoryV2PhaseIndex("review"), 2);
  assert.equal(factoryV2PhaseIndex("done"), 3);
  assert.equal(factoryV2PhaseIndex("canceled"), -1);
});

test("all v2 RPC and subscription names use factory-v2. prefix and validate inputs", () => {
  const contracts = [
    factoryV2SnapshotRpc,
    factoryV2WatchSubscription,
    factoryV2StartRunRpc,
    factoryV2ApprovePlanRpc,
    factoryV2RevisePlanRpc,
    factoryV2AcceptRunRpc,
    factoryV2RequestChangesRpc,
    factoryV2DiscardRunRpc,
    factoryV2ControlRunRpc,
    factoryV2RunChecksRpc,
    factoryV2DeleteRunsRpc,
    factoryV2GetDiffRpc,
    factoryV2GetSessionDetailRpc,
  ];

  const names = contracts.map((item) => item.name);
  assert.equal(new Set(names).size, contracts.length);
  for (const name of names) {
    assert.ok(name.startsWith("factory-v2."), `Expected factory-v2. prefix, got ${name}`);
    assert.match(name, /^[a-z][a-z0-9._-]*$/);
  }

  assert.throws(() => factoryV2StartRunRpc.input.parse({
    projectId: "proj-1",
    requirement: "   ",
  }));
  assert.throws(() => factoryV2StartRunRpc.input.parse({
    requirement: "缺少项目与工作区",
  }));
  const validStart = factoryV2StartRunRpc.input.parse({
    projectId: "proj-1",
    requirement: "新增登录页面",
    skipPlanConfirm: false,
  });
  assert.equal(validStart.projectId, "proj-1");

  const validWorkspaceStart = factoryV2StartRunRpc.input.parse({
    workspaceId: "ws-active",
    sourceAgentId: "agent-chat-1",
    executionKindHint: "ops-local",
    requirement: "分析容器启动慢的原因",
  });
  assert.equal(validWorkspaceStart.workspaceId, "ws-active");
  assert.equal(validWorkspaceStart.sourceAgentId, "agent-chat-1");
  assert.equal(validWorkspaceStart.executionKindHint, "ops-local");

  assert.throws(() => factoryV2RevisePlanRpc.input.parse({
    runId: "run-1",
    expectedRevision: 1,
    feedback: "   ",
  }));

  assert.throws(() => factoryV2RequestChangesRpc.input.parse({
    runId: "run-1",
    expectedRevision: 2,
    feedback: "  ",
    selectedAdvisories: [],
  }));
  const advisoriesOnly = factoryV2RequestChangesRpc.input.parse({
    runId: "run-1",
    expectedRevision: 2,
    selectedAdvisories: ["P2: 补一个空列表测试"],
  });
  assert.equal(advisoriesOnly.feedback, "");
  assert.equal(advisoriesOnly.selectedAdvisories.length, 1);

  const feedbackOnly = factoryV2RequestChangesRpc.input.parse({
    runId: "run-1",
    expectedRevision: 2,
    feedback: "把按钮文案改成确认交付",
  });
  assert.equal(feedbackOnly.selectedAdvisories.length, 0);

  const accepted = factoryV2AcceptRunRpc.input.parse({
    runId: "run-1",
    expectedRevision: 2,
    mode: "merge-local",
    targetBranch: "main",
    cleanupWorktree: true,
    allowBlockedAccept: true,
  });
  assert.equal(accepted.mode, "merge-local");
  assert.equal(accepted.allowBlockedAccept, true);

  const acceptedReport = factoryV2AcceptRunRpc.input.parse({
    runId: "run-ops",
    expectedRevision: 3,
    mode: "complete-report",
  });
  assert.equal(acceptedReport.mode, "complete-report");

  const controlled = factoryV2ControlRunRpc.input.parse({
    runId: "run-1",
    expectedRevision: 2,
    action: "resume",
  });
  assert.equal(controlled.action, "resume");

  assert.throws(() => factoryV2DeleteRunsRpc.input.parse({ runIds: [] }));
  const deleted = factoryV2DeleteRunsRpc.input.parse({ runIds: ["run-1"] });
  assert.deepEqual(deleted.runIds, ["run-1"]);

  const archived = factoryV2ArchiveRunsRpc.input.parse({ runIds: ["run-1", "run-2"] });
  assert.equal(factoryV2ArchiveRunsRpc.name, "factory-v2.archive-runs");
  assert.deepEqual(archived.runIds, ["run-1", "run-2"]);
  assert.equal(archived.archived, true);
  const restored = factoryV2ArchiveRunsRpc.input.parse({ runIds: ["run-1"], archived: false });
  assert.equal(restored.archived, false);

  const checkInput = factoryV2RunChecksRpc.input.parse({
    runId: "run-1",
    command: "npm test",
    withPreview: true,
  });
  assert.equal(checkInput.withPreview, true);

  const diffInput = factoryV2GetDiffRpc.input.parse({ runId: "run-1" });
  assert.equal(diffInput.runId, "run-1");

  const validSessionReq = factoryV2GetSessionDetailRpc.input.parse({
    runId: "run-1",
    agentId: "agent-builder-1",
    limit: 50,
  });
  assert.equal(validSessionReq.limit, 50);
  assert.throws(() => factoryV2GetSessionDetailRpc.input.parse({
    runId: "",
    agentId: "agent-1",
  }));
  const parsedDetail = FactoryV2SessionDetailSchema.parse({
    runId: "run-1",
    agentId: "agent-builder-1",
    slot: "builder",
    status: "running",
    stats: {
      totalEntries: 2,
      toolCalls: 1,
      shellCommands: 1,
      fileEdits: 0,
      assistantMessages: 1,
      errors: 0,
    },
    entries: [
      {
        id: "e1",
        kind: "shell",
        title: "npm test",
        detail: "ok",
        status: "completed",
        exitCode: 0,
      },
    ],
  });
  assert.equal(parsedDetail.entries.length, 1);
  assert.equal(parsedDetail.stats.shellCommands, 1);
});
