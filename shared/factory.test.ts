import assert from "node:assert/strict";
import { registerLocalTs } from "../test-support/local-ts.mjs";
import { after, test } from "node:test";

const loader = registerLocalTs();
after(() => {
  loader.deregister();
});

const {
  DEFAULT_FACTORY_SETTINGS,
  DEFAULT_FACTORY_WORKSPACE_LABEL,
  FACTORY_CONTROL_ACTIONS,
  FACTORY_DEFAULT_REVIEW_CONCURRENCY,
  FACTORY_DELIVERY_MODES,
  FACTORY_DELIVERY_MODE_LABELS,
  FACTORY_EXECUTION_KINDS,
  FACTORY_EXECUTION_KIND_LABELS,
  FACTORY_LOCAL_CHECKS,
  FACTORY_MAX_REVIEW_CONCURRENCY,
  FACTORY_MAX_REWORK,
  FACTORY_PANEL_ID,
  FACTORY_PHASES,
  FACTORY_PHASE_LABELS,
  FACTORY_PLAN_ITEM_STATES,
  FACTORY_PROVIDER_ID,
  FACTORY_REPO_ROLES,
  FACTORY_REPO_ROLE_LABELS,
  FACTORY_REVIEW_SHARD_STATUSES,
  FACTORY_RISK_LEVELS,
  FACTORY_RISK_LEVEL_LABELS,
  FACTORY_RUN_LABEL,
  FACTORY_SCREEN_ID,
  FACTORY_SETTINGS_ID,
  FACTORY_SHARD_LABEL,
  FACTORY_SLOTS,
  FACTORY_SLOT_LABEL,
  FACTORY_SLOT_LABELS,
  FACTORY_STATUSES,
  FACTORY_STATUS_LABELS,
  FACTORY_STOP_ATS,
  FACTORY_STOP_AT_LABELS,
  FACTORY_TIMELINE_KIND,
  FACTORY_TIMELINE_VERSION,
  FACTORY_WORKSPACE_LABEL_MAX_LENGTH,
  FACTORY_WORKSPACE_TITLE_PREFIX,
  FactoryBuildReportSchema,
  FactoryCheckRunSchema,
  FactoryDeliverySchema,
  FactoryDiffSchema,
  FactoryDispatchSchema,
  FactoryDockerEnvSchema,
  FactoryEnvTargetSchema,
  FactoryEventSchema,
  FactoryExecutionKindSchema,
  FactoryPlanItemStateSchema,
  FactoryPlanSchema,
  FactoryPreviewEnvSchema,
  FactoryPreviewModeSchema,
  FactoryPreviewSchema,
  FactoryProfileInfoSchema,
  FactoryProjectGroupMemberSchema,
  FactoryProjectGroupSchema,
  FactoryQuestionSchema,
  FactoryReleaseStatusSchema,
  FactoryRemoteSettingsSchema,
  FactoryRepoRoleSchema,
  FactoryRepoTargetSchema,
  FactoryReviewReportSchema,
  FactoryReviewShardSchema,
  FactoryReviewShardStatusSchema,
  FactoryRiskLevelSchema,
  FactoryRunSchema,
  FactorySessionDetailSchema,
  FactorySettingsSchema,
  FactorySnapshotSchema,
  FactoryStartRepoSpecSchema,
  FactoryStopAtSchema,
  FactoryTestReportSchema,
  FactoryTimelineDataSchema,
  factoryAcceptRunRpc,
  factoryApprovePlanRpc,
  factoryArchiveRunsRpc,
  factoryCloseExternalPrRpc,
  factoryControlRunRpc,
  factoryDeleteRunsRpc,
  factoryDeployStagingRpc,
  factoryDiscardRunRpc,
  factoryGetDiffRpc,
  factoryGetSessionDetailRpc,
  factoryPhaseIndex,
  factoryProbeDockerRpc,
  factoryRequestChangesRpc,
  factoryRevisePlanRpc,
  factoryRunChecksRpc,
  factorySettings,
  factorySnapshotRpc,
  factoryStartRunRpc,
  factorySyncRemoteHeadRpc,
  factoryWatchSubscription,
  findRunRepo,
  formatFactoryWorkspaceTitle,
  getRunRepos,
  interpolateRepoEnvTemplates,
  isFactoryActiveStatus,
  isFactoryPermissionWaiting,
  isFactoryTerminalPhase,
  isMultiRepoRun,
  mergeConfirmation,
  migrateFactorySettings,
  normalizeFactoryWorkspaceLabel,
  normalizeRepoAlias,
  resolveDockerEnvByRole,
  resolveProjectGroup,
} = await import("./factory");

test("contribution IDs, constants, and Chinese labels match locked specification", () => {
  assert.equal(FACTORY_SCREEN_ID, "software-factory-hub");
  assert.equal(FACTORY_PANEL_ID, "software-factory");
  assert.equal(FACTORY_SETTINGS_ID, "software-factory");
  assert.equal(FACTORY_PROVIDER_ID, "software-factory");
  assert.equal(FACTORY_TIMELINE_KIND, "software-factory-run");
  assert.equal(FACTORY_TIMELINE_VERSION, 1);
  assert.equal(FACTORY_RUN_LABEL, "paseo-plus.factory-run");
  assert.equal(FACTORY_SLOT_LABEL, "paseo-plus.factory-slot");
  assert.equal(FACTORY_MAX_REWORK, 2);

  assert.deepEqual(FACTORY_SLOTS, ["planner", "builder", "reviewer"]);
  assert.deepEqual(FACTORY_SLOT_LABELS, {
    planner: "规划",
    builder: "编码",
    reviewer: "独立复核",
  });

  assert.deepEqual(FACTORY_PHASES, ["prepare", "build", "review", "done", "canceled"]);
  assert.deepEqual(FACTORY_PHASE_LABELS, {
    prepare: "立项规划",
    build: "开发自证",
    review: "验收交付",
    done: "已完成",
    canceled: "已放弃",
  });

  assert.deepEqual(FACTORY_STATUSES, [
    "running",
    "needs_input",
    "ready",
    "interrupted",
    "failed",
    "done",
    "canceled",
  ]);
  for (const status of FACTORY_STATUSES) {
    assert.ok(FACTORY_STATUS_LABELS[status].length > 0);
  }
  assert.deepEqual(FACTORY_EXECUTION_KINDS, ["git-code", "ops-local"]);
  assert.deepEqual(FACTORY_EXECUTION_KIND_LABELS, {
    "git-code": "代码改动",
    "ops-local": "运维/调研",
  });
  assert.equal(FactoryExecutionKindSchema.parse("ops-local"), "ops-local");
  assert.throws(() => FactoryExecutionKindSchema.parse("unknown"));

  assert.deepEqual(FACTORY_DELIVERY_MODES, [
    "merge-local",
    "push-pr",
    "keep-branch",
    "complete-report",
  ]);
  assert.equal(FACTORY_DELIVERY_MODE_LABELS["complete-report"], "完成并归档报告");
  for (const mode of FACTORY_DELIVERY_MODES) {
    assert.ok(FACTORY_DELIVERY_MODE_LABELS[mode].length > 0);
  }
  assert.deepEqual(FACTORY_CONTROL_ACTIONS, ["pause", "resume", "retry"]);
});

test("factorySettings defines host-scoped version 6 settings with Preview/Staging Docker, projectGroups, and Autopilot merge/cleanup defaults", () => {
  assert.equal(factorySettings.id, FACTORY_SETTINGS_ID);
  assert.equal(factorySettings.scope, "host");
  assert.equal(factorySettings.version, 6);

  const defaults = FactorySettingsSchema.parse({});
  assert.deepEqual(defaults, DEFAULT_FACTORY_SETTINGS);
  assert.deepEqual(defaults.slotProfileIds, {});
  assert.equal(defaults.autoOpenPanel, true);
  assert.equal(defaults.cleanupWorktreeOnFinish, true);
  assert.equal(defaults.autoMergePr, true);
  assert.equal(defaults.prMergeMethod, "squash");
  assert.equal(defaults.deleteRemoteBranchOnMerge, true);
  assert.equal(defaults.releasePreviewOnFinish, true);
  assert.equal(defaults.workspaceLabel, DEFAULT_FACTORY_WORKSPACE_LABEL);
  assert.equal(defaults.workspaceLabel, "软件工厂");
  assert.deepEqual(defaults.dockerEnvironments, []);
  assert.deepEqual(defaults.projectGroups, []);

  assert.equal(FACTORY_WORKSPACE_TITLE_PREFIX, "工厂｜");
  assert.equal(formatFactoryWorkspaceTitle("修复登录刷新"), "工厂｜修复登录刷新");
  assert.equal(formatFactoryWorkspaceTitle("工厂｜修复登录刷新"), "工厂｜修复登录刷新");
  assert.equal(formatFactoryWorkspaceTitle("  修复   登录  "), "工厂｜修复 登录");
  assert.equal(formatFactoryWorkspaceTitle("   "), "工厂｜任务");
  assert.equal(normalizeFactoryWorkspaceLabel("  软件   工厂  "), "软件 工厂");
  assert.equal(normalizeFactoryWorkspaceLabel("   "), "");
  assert.equal(
    normalizeFactoryWorkspaceLabel("x".repeat(FACTORY_WORKSPACE_LABEL_MAX_LENGTH + 10)).length,
    FACTORY_WORKSPACE_LABEL_MAX_LENGTH,
  );
  assert.equal(FactorySettingsSchema.parse({ workspaceLabel: "" }).workspaceLabel, "");
  assert.equal(FactorySettingsSchema.parse({ workspaceLabel: "  自定义工厂  " }).workspaceLabel, "自定义工厂");

  assert.throws(() => FactoryDockerEnvSchema.parse({ id: "bad", name: "Bad", ttlMinutes: 5 }));
  assert.throws(() => FactoryDockerEnvSchema.parse({ id: "bad", name: "Bad", ttlMinutes: 2000 }));

  const previewEnv = FactoryDockerEnvSchema.parse({
    id: "zy-preview",
    name: "zy-preview-vm",
    role: "preview",
    mode: "ssh",
    sshHost: "uc-preview",
    baseDir: "/srv/zy-preview",
    composeFile: "compose.yaml",
    networkName: "nginx-proxy-manager",
  });
  const stagingEnv = FactoryDockerEnvSchema.parse({
    id: "zy-staging",
    name: "zy-staging-vm",
    role: "staging",
    mode: "ssh",
    sshHost: "uc-staging",
    baseDir: "/srv/zy-staging",
    previewDomain: "staging.example.com",
  });

  const sampleGroup = FactoryProjectGroupSchema.parse({
    id: "grp-songjian",
    name: "送检系统",
    description: "前后端联动研发组合",
    previewEnvId: "zy-preview",
    stagingEnvId: "zy-staging",
    members: [
      {
        projectId: "proj-backend",
        alias: "backend",
        role: "backend",
        order: 0,
      },
      {
        projectId: "proj-frontend",
        alias: "frontend",
        role: "frontend",
        order: 1,
        envTemplates: {
          VITE_API_BASE_URL: "{{backend.previewUrl}}",
        },
      },
    ],
  });

  const configured = FactorySettingsSchema.parse({
    dockerEnvironments: [previewEnv, stagingEnv],
    projectGroups: [sampleGroup],
  });

  assert.equal(resolveDockerEnvByRole(configured, "preview")?.id, "zy-preview");
  assert.equal(resolveDockerEnvByRole(configured, "staging")?.id, "zy-staging");
  assert.equal(resolveDockerEnvByRole(configured, "preview", "zy-staging"), null, "Preview lookup must never match a staging env");
  assert.equal(resolveDockerEnvByRole(configured, "staging", ""), null, "Explicit empty string disables role env");

  const migratedFromV5 = migrateFactorySettings({
    slotProfileIds: { planner: "p-1", builder: "p-2", reviewer: "p-3" },
    autoOpenPanel: false,
    cleanupWorktreeOnFinish: false,
    dockerEnvironments: [previewEnv, stagingEnv],
    projectGroups: [sampleGroup, { id: "bad-group", name: "", members: [] }],
  }, 5);
  assert.equal(migratedFromV5.autoOpenPanel, false);
  assert.equal(migratedFromV5.cleanupWorktreeOnFinish, false);
  assert.equal(migratedFromV5.workspaceLabel, "软件工厂");
  assert.equal(migratedFromV5.dockerEnvironments.length, 2);
  assert.equal(migratedFromV5.projectGroups.length, 1);
  assert.equal(migratedFromV5.projectGroups[0]?.id, "grp-songjian");
  assert.equal(migratedFromV5.projectGroups[0]?.members.length, 2);

  const migratedV5WithoutGroups = migrateFactorySettings({
    dockerEnvironments: [previewEnv],
  }, 5);
  assert.equal(migratedV5WithoutGroups.workspaceLabel, "软件工厂");
  assert.equal(migratedV5WithoutGroups.dockerEnvironments.length, 1);
  assert.deepEqual(migratedV5WithoutGroups.projectGroups, []);

  assert.equal(migrateFactorySettings({ workspaceLabel: "" }, 5).workspaceLabel, "");
  assert.equal(migrateFactorySettings({ workspaceLabel: "  Auto   Factory " }, 4).workspaceLabel, "Auto Factory");

  assert.deepEqual(migrateFactorySettings(null, 1), DEFAULT_FACTORY_SETTINGS);
  assert.deepEqual(migrateFactorySettings("corrupt", 1), DEFAULT_FACTORY_SETTINGS);
  assert.equal(factoryProbeDockerRpc.name, "factory.probe-docker");
  assert.equal(factoryDeployStagingRpc.name, "factory.deploy-staging");
});

test("FactoryPlanSchema and FactoryQuestionSchema validate structure, decision fields, and backward compatibility", () => {
  assert.deepEqual(FACTORY_RISK_LEVELS, ["low", "medium", "high"]);
  assert.deepEqual(FACTORY_RISK_LEVEL_LABELS, {
    low: "低风险",
    medium: "中风险",
    high: "高风险",
  });
  assert.equal(FactoryRiskLevelSchema.parse("medium"), "medium");
  assert.throws(() => FactoryRiskLevelSchema.parse("critical"));

  const questionWithRec = FactoryQuestionSchema.parse({
    id: "q-1",
    prompt: "是否需要兼容旧接口？",
    options: ["保留兼容", "直接切换"],
    recommended: "保留兼容",
    tradeoff: "保留兼容改动略多但零破坏风险",
  });
  assert.equal(questionWithRec.options.length, 2);
  assert.equal(questionWithRec.recommended, "保留兼容");
  assert.equal(questionWithRec.tradeoff, "保留兼容改动略多但零破坏风险");

  const minimalQuestion = FactoryQuestionSchema.parse({
    id: "q-minimal",
    prompt: "不含推荐字段的问题",
    options: ["A", "B"],
  });
  assert.equal(minimalQuestion.recommended, undefined);
  assert.equal(minimalQuestion.tradeoff, undefined);

  const plan = FactoryPlanSchema.parse({
    summary: "实现三阶段软件工厂契约",
    executionKind: "git-code",
    impact: "仅影响共享类型与单测",
    riskLevel: "low",
    steps: ["定义共享 Schema", "编写单元测试"],
    acceptance: ["类型检查通过", "所有单测通过"],
    commands: ["npm run typecheck", "node --test shared/factory.test.ts"],
    affectedAreas: ["shared/factory.ts", "shared/factory.test.ts"],
    questions: [questionWithRec],
  });
  assert.equal(plan.executionKind, "git-code");
  assert.equal(plan.impact, "仅影响共享类型与单测");
  assert.equal(plan.riskLevel, "low");
  assert.equal(plan.steps.length, 2);
  assert.equal(plan.questions.length, 1);

  const persistedPlan = FactoryPlanSchema.parse({
    summary: "精简持久化方案（无 impact、riskLevel、recommended）",
    steps: ["步骤 1", "步骤 2", "步骤 3", "步骤 4", "步骤 5", "步骤 6", "步骤 7"],
    acceptance: ["验收 1", "验收 2", "验收 3", "验收 4", "验收 5", "验收 6"],
    commands: ["c1", "c2", "c3", "c4", "c5", "c6"],
    affectedAreas: ["a.ts", "b.ts"],
    questions: [minimalQuestion],
  });
  assert.equal(persistedPlan.executionKind, undefined);
  assert.equal(persistedPlan.impact, undefined);
  assert.equal(persistedPlan.riskLevel, undefined);
  assert.equal(persistedPlan.questions[0]?.recommended, undefined);
  assert.equal(persistedPlan.questions[0]?.tradeoff, undefined);

  assert.throws(() => FactoryPlanSchema.parse({
    summary: "非法风险等级",
    riskLevel: "severe",
    steps: ["s1"],
    acceptance: ["a1"],
  }));
  assert.throws(() => FactoryPlanSchema.parse({
    summary: "空步骤非法",
    steps: [],
    acceptance: ["通过"],
  }));
  assert.throws(() => FactoryPlanSchema.parse({
    summary: "超过上限",
    steps: Array.from({ length: 9 }, (_, i) => `step-${i}`),
    acceptance: ["通过"],
  }));
  assert.throws(() => FactoryPlanSchema.parse({
    summary: "问题超过上限",
    steps: ["s1"],
    acceptance: ["a1"],
    questions: Array.from({ length: 4 }, (_, i) => ({ id: `q-${i}`, prompt: `p-${i}`, options: [] })),
  }));
});

test("FactoryReviewReportSchema enforces dual-model P0/P1 blocker invariant", () => {
  const approved = FactoryReviewReportSchema.parse({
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

  const rework = FactoryReviewReportSchema.parse({
    verdict: "rework",
    summary: "发现一处竞态条件需要修复",
    blockers: ["P0: 并发调用 acceptRun 时未校验 expectedRevision"],
    advisories: ["P2: 日志措辞可更简洁"],
    unverified: ["远端 Docker 预览未启用"],
    commitSha: null,
    at: "2026-12-16T15:36:00.000Z",
  });
  assert.equal(rework.verdict, "rework");

  assert.throws(() => FactoryReviewReportSchema.parse({
    verdict: "rework",
    summary: "缺少阻断项的返工必须被拒绝",
    blockers: [],
    advisories: ["只是 P2 建议"],
    unverified: [],
    commitSha: null,
    at: "2026-12-16T15:36:00.000Z",
  }));

  assert.throws(() => FactoryReviewReportSchema.parse({
    verdict: "approved",
    summary: "带有阻断项却放行必须被拒绝",
    blockers: ["P1: 遗漏边界检查"],
    advisories: [],
    unverified: [],
    commitSha: null,
    at: "2026-12-16T15:36:00.000Z",
  }));
});

test("FactoryRunSchema, CheckRun, Preview, Delivery, Event, Snapshot, Diff, and Timeline parse cleanly", () => {
  const checkRun = FactoryCheckRunSchema.parse({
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

  const preview = FactoryPreviewSchema.parse({
    status: "unavailable",
    source: "local-host",
    url: null,
    note: "本项目未配置预览服务，已使用本地构建与测试证据",
    updatedAt: "2026-12-16T15:37:01.000Z",
  });

  const build = FactoryBuildReportSchema.parse({
    summary: "完成核心实现与单测",
    changedFiles: ["shared/factory.ts", "shared/factory.test.ts"],
    commitSha: "abcdef0123456789abcdef0123456789abcdef01",
    at: "2026-12-16T15:37:05.000Z",
  });

  const delivery = FactoryDeliverySchema.parse({
    mode: "keep-branch",
    targetBranch: "main",
    prUrl: null,
    commitSha: "abcdef0123456789abcdef0123456789abcdef01",
    worktreeCleaned: false,
    summary: "已保留隔离分支 factory/demo",
    at: "2026-12-16T15:38:00.000Z",
  });

  const event = FactoryEventSchema.parse({
    id: "evt-1",
    at: "2026-12-16T15:37:00.000Z",
    phase: "build",
    slot: "host",
    kind: "check_completed",
    detail: "npm test passed (12/12)",
  });

  const run = FactoryRunSchema.parse({
    id: "run-1",
    revision: 3,
    projectId: "proj-1",
    projectName: "paseo-plus",
    workspaceId: "ws-1",
    workspaceName: "factory-demo",
    cwd: "/tmp/example-worktree/factory-demo",
    branch: "factory/demo",
    baseSha: "1111111111111111111111111111111111111111",
    title: "新增共享契约",
    requirement: "落地 3 阶段软件工厂共享契约",
    phase: "review",
    status: "ready",
    plan: {
      summary: "落地共享契约",
      steps: ["创建 shared/factory.ts"],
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
    maxRework: FACTORY_MAX_REWORK,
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

  const opsRun = FactoryRunSchema.parse({
    id: "run-ops",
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

  const opsDelivery = FactoryDeliverySchema.parse({
    mode: "complete-report",
    targetBranch: null,
    prUrl: null,
    commitSha: null,
    worktreeCleaned: false,
    summary: "已完成只读排查并归档报告",
    at: "2026-12-17T01:20:00.000Z",
  });
  assert.equal(opsDelivery.mode, "complete-report");

  const autopilotDelivery = FactoryDeliverySchema.parse({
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

  const profile = FactoryProfileInfoSchema.parse({
    id: "prof-1",
    name: "Claude Code",
    provider: "claude",
    model: "claude-sonnet-4-5",
    modeId: null,
    thinkingOptionId: "high",
    notes: null,
  });

  const snapshot = FactorySnapshotSchema.parse({
    runs: [run],
    profiles: [profile],
    slotBindings: {
      planner: "prof-1",
      builder: "prof-1",
      reviewer: null,
    },
    settings: DEFAULT_FACTORY_SETTINGS,
  });
  assert.equal(snapshot.runs.length, 1);
  assert.equal(snapshot.hostId, undefined);
  assert.equal(FactorySnapshotSchema.parse({ ...snapshot, hostId: "host-a" }).hostId, "host-a");
  assert.equal(FactorySnapshotSchema.parse({ ...snapshot, hostId: null }).hostId, null);

  const diff = FactoryDiffSchema.parse({
    branch: "factory/demo",
    baseSha: "1111111111111111111111111111111111111111",
    stat: "2 files changed, 120 insertions(+)",
    files: [
      { path: "shared/factory.ts", status: "A", insertions: 90, deletions: 0 },
      { path: "shared/factory.test.ts", status: "A", insertions: 30, deletions: 0 },
    ],
    patch: "diff --git a/shared/factory.ts b/shared/factory.ts",
  });
  assert.equal(diff.files.length, 2);

  const timeline = FactoryTimelineDataSchema.parse({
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
  assert.equal(isFactoryTerminalPhase("prepare"), false);
  assert.equal(isFactoryTerminalPhase("build"), false);
  assert.equal(isFactoryTerminalPhase("review"), false);
  assert.equal(isFactoryTerminalPhase("done"), true);
  assert.equal(isFactoryTerminalPhase("canceled"), true);

  assert.equal(isFactoryActiveStatus("running"), true);
  assert.equal(isFactoryActiveStatus("needs_input"), true);
  assert.equal(isFactoryActiveStatus("ready"), true);
  assert.equal(isFactoryActiveStatus("interrupted"), true);
  assert.equal(isFactoryActiveStatus("failed"), true);
  assert.equal(isFactoryActiveStatus("done"), false);
  assert.equal(isFactoryActiveStatus("canceled"), false);

  assert.equal(factoryPhaseIndex("prepare"), 0);
  assert.equal(factoryPhaseIndex("build"), 1);
  assert.equal(factoryPhaseIndex("review"), 2);
  assert.equal(factoryPhaseIndex("done"), 3);
  assert.equal(factoryPhaseIndex("canceled"), -1);
});

test("all factory RPC and subscription names use factory. prefix and validate inputs", () => {
  const contracts = [
    factorySnapshotRpc,
    factoryWatchSubscription,
    factoryStartRunRpc,
    factoryApprovePlanRpc,
    factoryRevisePlanRpc,
    factoryAcceptRunRpc,
    factoryRequestChangesRpc,
    factoryDiscardRunRpc,
    factoryControlRunRpc,
    factorySyncRemoteHeadRpc,
    factoryCloseExternalPrRpc,
    factoryRunChecksRpc,
    factoryDeleteRunsRpc,
    factoryArchiveRunsRpc,
    factoryGetDiffRpc,
    factoryGetSessionDetailRpc,
    factoryProbeDockerRpc,
    factoryDeployStagingRpc,
  ];

  const names = contracts.map((item) => item.name);
  assert.equal(new Set(names).size, contracts.length);
  for (const name of names) {
    assert.ok(name.startsWith("factory."), `Expected factory. prefix, got ${name}`);
    assert.match(name, /^[a-z][a-z0-9._-]*$/);
  }

  assert.throws(() => factoryStartRunRpc.input.parse({
    projectId: "proj-1",
    requirement: "   ",
  }));
  assert.throws(() => factoryStartRunRpc.input.parse({
    requirement: "缺少项目与工作区",
  }));
  const validStart = factoryStartRunRpc.input.parse({
    projectId: "proj-1",
    requirement: "新增登录页面",
    skipPlanConfirm: false,
  });
  assert.equal(validStart.projectId, "proj-1");

  const validWorkspaceStart = factoryStartRunRpc.input.parse({
    workspaceId: "ws-active",
    sourceAgentId: "agent-chat-1",
    executionKindHint: "ops-local",
    requirement: "分析容器启动慢的原因",
  });
  assert.equal(validWorkspaceStart.workspaceId, "ws-active");
  assert.equal(validWorkspaceStart.sourceAgentId, "agent-chat-1");
  assert.equal(validWorkspaceStart.executionKindHint, "ops-local");

  assert.throws(() => factoryRevisePlanRpc.input.parse({
    runId: "run-1",
    expectedRevision: 1,
    feedback: "   ",
  }));

  assert.throws(() => factoryRequestChangesRpc.input.parse({
    runId: "run-1",
    expectedRevision: 2,
    feedback: "  ",
    selectedAdvisories: [],
  }));
  const advisoriesOnly = factoryRequestChangesRpc.input.parse({
    runId: "run-1",
    expectedRevision: 2,
    selectedAdvisories: ["P2: 补一个空列表测试"],
  });
  assert.equal(advisoriesOnly.feedback, "");
  assert.equal(advisoriesOnly.selectedAdvisories.length, 1);

  const feedbackOnly = factoryRequestChangesRpc.input.parse({
    runId: "run-1",
    expectedRevision: 2,
    feedback: "把按钮文案改成确认交付",
  });
  assert.equal(feedbackOnly.selectedAdvisories.length, 0);

  const accepted = factoryAcceptRunRpc.input.parse({
    runId: "run-1",
    expectedRevision: 2,
    mode: "merge-local",
    targetBranch: "main",
    cleanupWorktree: true,
    allowBlockedAccept: true,
  });
  assert.equal(accepted.mode, "merge-local");
  assert.equal(accepted.allowBlockedAccept, true);

  const acceptedReport = factoryAcceptRunRpc.input.parse({
    runId: "run-ops",
    expectedRevision: 3,
    mode: "complete-report",
  });
  assert.equal(acceptedReport.mode, "complete-report");

  const controlled = factoryControlRunRpc.input.parse({
    runId: "run-1",
    expectedRevision: 2,
    action: "resume",
  });
  assert.equal(controlled.action, "resume");

  assert.throws(() => factoryDeleteRunsRpc.input.parse({ runIds: [] }));
  const deleted = factoryDeleteRunsRpc.input.parse({ runIds: ["run-1"] });
  assert.deepEqual(deleted.runIds, ["run-1"]);

  const archived = factoryArchiveRunsRpc.input.parse({ runIds: ["run-1", "run-2"] });
  assert.equal(factoryArchiveRunsRpc.name, "factory.archive-runs");
  assert.deepEqual(archived.runIds, ["run-1", "run-2"]);
  assert.equal(archived.archived, true);
  const restored = factoryArchiveRunsRpc.input.parse({ runIds: ["run-1"], archived: false });
  assert.equal(restored.archived, false);

  const checkInput = factoryRunChecksRpc.input.parse({
    runId: "run-1",
    command: "npm test",
    withPreview: true,
  });
  assert.equal(checkInput.withPreview, true);

  const diffInput = factoryGetDiffRpc.input.parse({ runId: "run-1" });
  assert.equal(diffInput.runId, "run-1");

  const validSessionReq = factoryGetSessionDetailRpc.input.parse({
    runId: "run-1",
    agentId: "agent-builder-1",
    limit: 50,
  });
  assert.equal(validSessionReq.limit, 50);
  assert.throws(() => factoryGetSessionDetailRpc.input.parse({
    runId: "",
    agentId: "agent-1",
  }));
  const parsedDetail = FactorySessionDetailSchema.parse({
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

test("preview, remote runtime, and local-check contracts parse cleanly", () => {
  assert.ok(FACTORY_LOCAL_CHECKS.includes("npm test"));
  assert.equal(FactoryEnvTargetSchema.parse("remote-docker"), "remote-docker");
  assert.equal(FactoryPreviewModeSchema.parse("local"), "local");

  const remoteSettings = FactoryRemoteSettingsSchema.parse({
    remoteDockerHost: "preview-host",
    remotePreviewDomain: "preview.example.local",
  });
  assert.equal(remoteSettings.previewEnabled, true);
  assert.equal(remoteSettings.previewRuntimeMode, "local");
  assert.equal(remoteSettings.previewTtlMinutes, 120);

  const previewEnv = FactoryPreviewEnvSchema.parse({
    target: "remote-docker",
    status: "ready",
    previewUrl: "http://demo.preview.example.local",
  });
  assert.equal(previewEnv.kind, "url");

  const testReport = FactoryTestReportSchema.parse({
    status: "passed",
    passed: 5,
    updatedAt: "2026-12-17T08:00:00.000Z",
  });
  assert.equal(testReport.tier, "fast");

  const releaseStatus = FactoryReleaseStatusSchema.parse({
    status: "live",
    url: "https://demo.example.com",
  });
  assert.equal(releaseStatus.kind, "demo-url");

  assert.match(mergeConfirmation(), /未核实合并目标/);
});

test("multi-repo schemas, project groups, alias normalization, run repo helpers, env template interpolation, and RPC inputs", () => {
  assert.deepEqual(FACTORY_REPO_ROLES, ["backend", "frontend", "shared", "service"]);
  for (const role of FACTORY_REPO_ROLES) {
    assert.equal(FactoryRepoRoleSchema.parse(role), role);
    assert.ok(FACTORY_REPO_ROLE_LABELS[role].length > 0);
  }

  const member = FactoryProjectGroupMemberSchema.parse({
    projectId: "proj-be",
    alias: "backend",
    role: "backend",
  });
  assert.equal(member.order, 0);
  assert.deepEqual(member.envTemplates, {});

  const group = FactoryProjectGroupSchema.parse({
    id: "grp-1",
    name: "前后端联调组合",
    members: [
      { projectId: "proj-be", alias: "backend", role: "backend", order: 0 },
      {
        projectId: "proj-fe",
        alias: "frontend",
        role: "frontend",
        order: 1,
        envTemplates: { VITE_API_BASE_URL: "{{backend.previewUrl}}" },
      },
    ],
    previewEnvId: "env-prev",
    stagingEnvId: "env-stage",
  });
  assert.equal(group.description, "");
  assert.equal(group.notes, "");
  assert.equal(group.members.length, 2);
  assert.throws(() => FactoryProjectGroupSchema.parse({ id: "empty", name: "Empty", members: [] }));
  assert.throws(() =>
    FactoryProjectGroupSchema.parse({
      id: "too-many",
      name: "Too Many",
      members: Array.from({ length: 9 }, (_, i) => ({
        projectId: `p-${i}`,
        alias: `r-${i}`,
      })),
    }),
  );

  assert.equal(resolveProjectGroup({ projectGroups: [group] }, "grp-1")?.name, "前后端联调组合");
  assert.equal(resolveProjectGroup({ projectGroups: [group] }, "  grp-1  ")?.id, "grp-1");
  assert.equal(resolveProjectGroup({ projectGroups: [group] }, "missing"), null);
  assert.equal(resolveProjectGroup({ projectGroups: [group] }, null), null);
  assert.equal(resolveProjectGroup({ projectGroups: [group] }, "   "), null);

  assert.equal(normalizeRepoAlias("My Backend API!"), "my-backend-api");
  assert.equal(normalizeRepoAlias("Backend", ["backend"]), "backend-2");
  assert.equal(normalizeRepoAlias("Backend", ["backend", "backend-2"]), "backend-3");
  assert.equal(normalizeRepoAlias("   "), "repo");
  assert.equal(normalizeRepoAlias("中文项目"), "repo");
  assert.equal(normalizeRepoAlias("中文项目", ["repo"]), "repo-2");

  const repoTarget = FactoryRepoTargetSchema.parse({
    projectId: "proj-be",
    projectName: "songjian-api",
    alias: "backend",
    role: "backend",
    order: 0,
    workspaceId: "ws-be",
    workspaceName: "songjian-api-wt",
    cwd: "/tmp/wt/be",
  });
  assert.equal(repoTarget.isGitRepo, true);
  assert.equal(repoTarget.worktreeIsolated, false);
  assert.equal(repoTarget.branch, null);
  assert.equal(repoTarget.merged, false);
  assert.deepEqual(repoTarget.envTemplates, {});

  const singleRepoRun = FactoryRunSchema.parse({
    id: "run-single",
    projectId: "proj-1",
    projectName: "SingleRepo",
    workspaceId: "ws-1",
    workspaceName: "ws-1",
    cwd: "/tmp/single",
    branch: "factory/single",
    baseSha: "a".repeat(40),
    title: "Single",
    requirement: "Single repo run",
    phase: "build",
    status: "running",
    createdAt: "2026-12-17T08:00:00.000Z",
    updatedAt: "2026-12-17T08:00:00.000Z",
  });
  assert.equal(isMultiRepoRun(singleRepoRun), false);
  const synthesized = getRunRepos(singleRepoRun);
  assert.equal(synthesized.length, 1);
  assert.equal(synthesized[0]?.projectId, "proj-1");
  assert.equal(synthesized[0]?.alias, "singlerepo");
  assert.equal(synthesized[0]?.branch, "factory/single");
  assert.equal(findRunRepo(singleRepoRun)?.projectId, "proj-1");

  const multiRepoRun = FactoryRunSchema.parse({
    ...singleRepoRun,
    id: "run-multi",
    projectId: "proj-be",
    projectName: "songjian-api",
    projectGroupId: "grp-1",
    projectGroupName: "前后端联调组合",
    repos: [
      {
        projectId: "proj-fe",
        projectName: "songjian-web",
        alias: "frontend",
        role: "frontend",
        order: 2,
        workspaceId: "ws-fe",
        workspaceName: "ws-fe",
        cwd: "/tmp/wt/fe",
      },
      {
        projectId: "proj-be",
        projectName: "songjian-api",
        alias: "backend",
        role: "backend",
        order: 0,
        workspaceId: "ws-be",
        workspaceName: "ws-be",
        cwd: "/tmp/wt/be",
      },
    ],
  });
  assert.equal(isMultiRepoRun(multiRepoRun), true);
  const ordered = getRunRepos(multiRepoRun);
  assert.deepEqual(
    ordered.map((r) => r.alias),
    ["backend", "frontend"],
    "getRunRepos must sort repos by ascending order",
  );
  assert.equal(findRunRepo(multiRepoRun)?.projectId, "proj-be");
  assert.equal(findRunRepo(multiRepoRun, "proj-fe")?.alias, "frontend");
  assert.equal(findRunRepo(multiRepoRun, "FRONTEND")?.projectId, "proj-fe");
  assert.equal(findRunRepo(multiRepoRun, "songjian-web")?.projectId, "proj-fe");
  assert.equal(findRunRepo(multiRepoRun, "ws-fe")?.projectId, "proj-fe");
  assert.equal(findRunRepo(multiRepoRun, "unknown-repo"), null);

  const interpolated = interpolateRepoEnvTemplates(
    {
      VITE_API_BASE_URL: "{{backend.previewUrl}}/api",
      VITE_API_ALT_URL: "{{backend.url}}",
      VITE_API_HOST: "{{backend.host}}",
      INTERNAL_API_HOST: "http://{{backend.serviceHost}}:8000",
      STATIC_FLAG: "enabled",
      UNRESOLVED_PEER: "{{missing.previewUrl}}",
      PARTIAL_UNRESOLVED: "{{backend.previewUrl}}?peer={{missing.host}}",
      PATH: "/evil/bin",
      LD_PRELOAD: "/evil.so",
      DYLD_INSERT_LIBRARIES: "/evil.dylib",
      NODE_OPTIONS: "--require=/evil.js",
      GIT_DIR: "/evil/.git",
      SSH_AUTH_SOCK: "/evil.sock",
      "123_INVALID": "bad",
    },
    [
      {
        alias: "backend",
        projectId: "proj-be",
        projectName: "songjian-api",
        previewUrl: "http://be-123.preview.example.local:8080",
        serviceHost: "paseo-run-1-backend",
      },
    ],
  );
  assert.deepEqual(interpolated, {
    PASEO_PEER_BACKEND_URL: "http://be-123.preview.example.local:8080",
    PASEO_PEER_BACKEND_HOST: "paseo-run-1-backend",
    VITE_API_BASE_URL: "http://be-123.preview.example.local:8080/api",
    VITE_API_ALT_URL: "http://be-123.preview.example.local:8080",
    VITE_API_HOST: "be-123.preview.example.local:8080",
    INTERNAL_API_HOST: "http://paseo-run-1-backend:8000",
    STATIC_FLAG: "enabled",
  });
  assert.equal("UNRESOLVED_PEER" in interpolated, false);
  assert.equal("PARTIAL_UNRESOLVED" in interpolated, false);
  assert.equal("PATH" in interpolated, false);
  assert.equal("LD_PRELOAD" in interpolated, false);
  assert.equal("NODE_OPTIONS" in interpolated, false);

  const startByGroup = factoryStartRunRpc.input.parse({
    projectGroupId: "grp-1",
    requirement: "联动新增送检导出功能",
  });
  assert.equal(startByGroup.projectGroupId, "grp-1");

  const startByProjectIds = factoryStartRunRpc.input.parse({
    projectIds: ["proj-be", "proj-fe"],
    requirement: "临时多仓联调",
  });
  assert.deepEqual(startByProjectIds.projectIds, ["proj-be", "proj-fe"]);

  const repoSpec = FactoryStartRepoSpecSchema.parse({
    projectId: "proj-be",
    alias: "backend",
    role: "backend",
    order: 0,
    baseBranch: "main",
    envTemplates: { PORT: "8000" },
  });
  const startByRepoTargets = factoryStartRunRpc.input.parse({
    repoTargets: [repoSpec],
    requirement: "按自定义 repoTargets 启动",
  });
  assert.equal(startByRepoTargets.repoTargets?.length, 1);

  const multiCheckInput = factoryRunChecksRpc.input.parse({
    runId: "run-multi",
    repoId: "frontend",
    command: "npm run build",
    withPreview: true,
  });
  assert.equal(multiCheckInput.repoId, "frontend");

  const multiDiffInput = factoryGetDiffRpc.input.parse({
    runId: "run-multi",
    repoId: "proj-be",
  });
  assert.equal(multiDiffInput.repoId, "proj-be");

  const multiStagingInput = factoryDeployStagingRpc.input.parse({
    runId: "run-multi",
    repoId: "frontend",
    stagingEnvId: "zy-staging",
  });
  assert.equal(multiStagingInput.repoId, "frontend");
  assert.equal(multiStagingInput.stagingEnvId, "zy-staging");
});

test("supervisor conversation closed-loop fields (originAgentId, originWorkspaceId, stopAt, requirementRevision) preserve backward compatibility", () => {
  assert.deepEqual(FACTORY_STOP_ATS, ["preview", "pr", "merge"]);
  for (const stopAt of FACTORY_STOP_ATS) {
    assert.equal(FactoryStopAtSchema.parse(stopAt), stopAt);
    assert.ok(FACTORY_STOP_AT_LABELS[stopAt].length > 0);
  }
  assert.throws(() => FactoryStopAtSchema.parse("deploy"));

  // Historical persisted FactoryRun lacking the new fields must still parse with defaults
  const legacyRun = FactoryRunSchema.parse({
    id: "run-legacy",
    projectId: "proj-1",
    projectName: "LegacyRepo",
    workspaceId: "ws-1",
    workspaceName: "LegacyRepo",
    cwd: "/tmp/legacy",
    title: "历史任务",
    requirement: "兼容旧数据",
    phase: "build",
    status: "running",
    createdAt: "2026-12-17T08:00:00.000Z",
    updatedAt: "2026-12-17T08:00:00.000Z",
  });
  assert.equal(legacyRun.originAgentId, null);
  assert.equal(legacyRun.originWorkspaceId, null);
  assert.equal(legacyRun.stopAt, null);
  assert.equal(legacyRun.requirementRevision, 1);
  assert.equal(legacyRun.conversationLaunchKey, null);

  const launchKey = "0123456789abcdef".repeat(4);
  const supervisorRun = FactoryRunSchema.parse({
    ...legacyRun,
    id: "run-supervisor",
    originAgentId: "agent-supervisor-1",
    originWorkspaceId: "ws-supervisor-1",
    stopAt: "pr",
    requirementRevision: 3,
    conversationLaunchKey: launchKey,
  });
  assert.equal(supervisorRun.originAgentId, "agent-supervisor-1");
  assert.equal(supervisorRun.originWorkspaceId, "ws-supervisor-1");
  assert.equal(supervisorRun.stopAt, "pr");
  assert.equal(supervisorRun.requirementRevision, 3);
  assert.equal(supervisorRun.conversationLaunchKey, launchKey);
  assert.equal(
    FactoryRunSchema.parse({ ...supervisorRun, conversationLaunchKey: null }).conversationLaunchKey,
    null,
  );

  for (const invalidKey of [
    "",
    "a".repeat(63),
    "a".repeat(65),
    "A".repeat(64),
    "g".repeat(64),
    ` ${launchKey}`,
  ]) {
    assert.throws(() =>
      FactoryRunSchema.parse({
        ...legacyRun,
        conversationLaunchKey: invalidKey,
      }),
    );
  }

  assert.throws(() =>
    FactoryRunSchema.parse({
      ...legacyRun,
      stopAt: "staging",
    }),
  );
  assert.throws(() =>
    FactoryRunSchema.parse({
      ...legacyRun,
      requirementRevision: 0,
    }),
  );
  assert.throws(() =>
    FactoryRunSchema.parse({
      ...legacyRun,
      requirementRevision: -2,
    }),
  );

  const startWithOrigin = factoryStartRunRpc.input.parse({
    projectId: "proj-1",
    requirement: "按方案A启动后台工厂",
    originAgentId: "  agent-sup-1  ",
    originWorkspaceId: "  ws-sup-1  ",
    stopAt: "preview",
  });
  assert.equal(startWithOrigin.originAgentId, "agent-sup-1");
  assert.equal(startWithOrigin.originWorkspaceId, "ws-sup-1");
  assert.equal(startWithOrigin.stopAt, "preview");

  const startStopAtMerge = factoryStartRunRpc.input.parse({
    projectId: "proj-1",
    requirement: "自动合并并清理",
    stopAt: "merge",
  });
  assert.equal(startStopAtMerge.stopAt, "merge");
  assert.equal(startStopAtMerge.originAgentId, undefined);
  assert.equal(startStopAtMerge.originWorkspaceId, undefined);

  assert.throws(() =>
    factoryStartRunRpc.input.parse({
      projectId: "proj-1",
      requirement: "非法 stopAt",
      stopAt: "invalid",
    }),
  );
  assert.throws(() =>
    factoryStartRunRpc.input.parse({
      projectId: "proj-1",
      requirement: "空白 originAgentId",
      originAgentId: "   ",
    }),
  );
  assert.throws(() =>
    factoryStartRunRpc.input.parse({
      projectId: "proj-1",
      requirement: "空白 originWorkspaceId",
      originWorkspaceId: "",
    }),
  );

  // conversationLaunchKey must never be exposed on client startRun input
  assert.equal("conversationLaunchKey" in factoryStartRunRpc.input.shape, false);
  const startStripped = factoryStartRunRpc.input.parse({
    projectId: "proj-1",
    requirement: "不暴露启动防重键",
    conversationLaunchKey: launchKey,
  } as Record<string, unknown>);
  assert.equal("conversationLaunchKey" in startStripped, false);
});

test("parallel review schemas, reviewConcurrency setting migration, and legacy run compatibility", () => {
  assert.equal(FACTORY_SHARD_LABEL, "paseo-plus.factory-shard");
  assert.equal(FACTORY_DEFAULT_REVIEW_CONCURRENCY, 3);
  assert.equal(FACTORY_MAX_REVIEW_CONCURRENCY, 6);
  assert.deepEqual(FACTORY_PLAN_ITEM_STATES, ["pending", "ready", "reviewing", "verified", "failed"]);
  assert.deepEqual(FACTORY_REVIEW_SHARD_STATUSES, [
    "queued",
    "running",
    "approved",
    "rework",
    "failed",
    "canceled",
  ]);
  for (const state of FACTORY_PLAN_ITEM_STATES) {
    assert.equal(FactoryPlanItemStateSchema.parse(state), state);
  }
  for (const status of FACTORY_REVIEW_SHARD_STATUSES) {
    assert.equal(FactoryReviewShardStatusSchema.parse(status), status);
  }

  assert.equal(DEFAULT_FACTORY_SETTINGS.reviewConcurrency, 3);
  assert.equal(FactorySettingsSchema.parse({ reviewConcurrency: 1 }).reviewConcurrency, 1);
  assert.equal(FactorySettingsSchema.parse({ reviewConcurrency: 6 }).reviewConcurrency, 6);
  assert.throws(() => FactorySettingsSchema.parse({ reviewConcurrency: 0 }));
  assert.throws(() => FactorySettingsSchema.parse({ reviewConcurrency: 7 }));
  assert.equal(migrateFactorySettings({ reviewConcurrency: 4 }, 5).reviewConcurrency, 4);
  assert.equal(migrateFactorySettings({ reviewConcurrency: 2 }, 6).reviewConcurrency, 2);
  assert.equal(migrateFactorySettings({ reviewConcurrency: 99 }, 5).reviewConcurrency, 3);
  assert.equal(migrateFactorySettings({}, 4).reviewConcurrency, 3);

  const plan = FactoryPlanSchema.parse({
    summary: "Parallel review plan",
    steps: ["Step 1", "Step 2"],
    acceptance: ["Crit 1", "Crit 2"],
    items: [
      { id: "M1", criterion: "Crit 1", state: "reviewing" },
      { id: "M2", criterion: "Crit 2", state: "failed", detail: "P1 bug" },
    ],
  });
  assert.deepEqual(plan.items?.map((item) => item.state), ["reviewing", "failed"]);

  const shard = FactoryReviewShardSchema.parse({
    id: "shard-1",
    executionId: "11111111-1111-4111-8111-111111111111",
    requirementRevision: 1,
    reworkRound: 0,
    itemIds: ["M1"],
    status: "queued",
  });
  assert.equal(shard.agentId, null);
  assert.equal(shard.received, false);
  assert.deepEqual(shard.blockers, []);

  const dispatch = FactoryDispatchSchema.parse({
    executionId: shard.executionId,
    agentId: "ag-shard-1",
    slot: "reviewer",
    shardId: "shard-1",
    itemIds: ["M1"],
    requirementRevision: 1,
    reworkRound: 0,
    profileId: "prof-rev",
    role: "评审",
    provider: "claude",
    model: "claude-opus-4",
    modeId: "plan",
    effort: "high",
    observedModel: "claude-opus-4",
    observedEffort: "high",
    reason: "独立复核",
    complexity: "complex",
    quotaPct: 80,
    startedAt: "2026-12-20T00:00:00.000Z",
  });
  assert.equal(dispatch.shardId, "shard-1");
  assert.deepEqual(dispatch.itemIds, ["M1"]);

  const runWithShards = FactoryRunSchema.parse({
    id: "run-sharded",
    projectId: "proj-1",
    projectName: "Demo",
    workspaceId: "ws-1",
    workspaceName: "Demo",
    cwd: "/tmp/demo",
    title: "Sharded review",
    requirement: "Run parallel review",
    phase: "build",
    status: "running",
    activeSlot: "reviewer",
    reviewShards: [shard],
    createdAt: "2026-12-20T00:00:00.000Z",
    updatedAt: "2026-12-20T00:00:00.000Z",
  });
  assert.equal(runWithShards.reviewShards?.length, 1);

  const legacyRun = FactoryRunSchema.parse({
    id: "run-legacy",
    projectId: "proj-1",
    projectName: "Demo",
    workspaceId: "ws-1",
    workspaceName: "Demo",
    cwd: "/tmp/demo",
    title: "Legacy run",
    requirement: "No reviewShards field",
    phase: "review",
    status: "ready",
    createdAt: "2026-12-20T00:00:00.000Z",
    updatedAt: "2026-12-20T00:00:00.000Z",
  });
  assert.equal(legacyRun.reviewShards, undefined);
  assert.equal(legacyRun.reviewBaselineFingerprints, undefined);
  assert.equal(legacyRun.permissionWaitingAgentIds, undefined);
});

test("reviewBaselineFingerprints, permissionWaitingAgentIds, and isFactoryPermissionWaiting support multi-shard and legacy runs", () => {
  const baseRun = {
    id: "run-perm-fp",
    projectId: "proj-1",
    projectName: "Demo",
    workspaceId: "ws-1",
    workspaceName: "Demo",
    cwd: "/tmp/demo",
    title: "Permission and fingerprint checks",
    requirement: "Verify schemas",
    phase: "build" as const,
    status: "running" as const,
    activeSlot: "reviewer" as const,
    createdAt: "2026-12-20T00:00:00.000Z",
    updatedAt: "2026-12-20T00:00:00.000Z",
  };

  const parsed = FactoryRunSchema.parse({
    ...baseRun,
    reviewBaselineFingerprints: {
      "proj-1": "a".repeat(64),
      "proj-2": "b".repeat(64),
    },
    permissionWaitingAgentIds: ["ag-shard-1", "ag-shard-2"],
  });
  assert.deepEqual(parsed.reviewBaselineFingerprints, {
    "proj-1": "a".repeat(64),
    "proj-2": "b".repeat(64),
  });
  assert.deepEqual(parsed.permissionWaitingAgentIds, ["ag-shard-1", "ag-shard-2"]);

  assert.throws(() =>
    FactoryRunSchema.parse({
      ...baseRun,
      permissionWaitingAgentIds: [""],
    }),
  );
  assert.throws(() =>
    FactoryRunSchema.parse({
      ...baseRun,
      reviewBaselineFingerprints: { "proj-1": 123 },
    }),
  );

  // Explicit permissionWaitingAgentIds takes precedence over trailing non-permission events
  assert.equal(
    isFactoryPermissionWaiting({
      phase: "build",
      status: "running",
      permissionWaitingAgentIds: ["ag-shard-1"],
      events: [
        {
          id: "e1",
          at: "2026-12-20T00:00:01.000Z",
          phase: "build",
          slot: "reviewer",
          kind: "review_shard_completed",
          detail: "sibling finished",
        },
      ],
    }),
    true,
  );
  // Explicit empty array returns false even if trailing event is permission_waiting
  assert.equal(
    isFactoryPermissionWaiting({
      phase: "build",
      status: "running",
      permissionWaitingAgentIds: [],
      events: [
        {
          id: "e1",
          at: "2026-12-20T00:00:01.000Z",
          phase: "build",
          slot: "reviewer",
          kind: "permission_waiting",
          detail: "stale event",
        },
      ],
    }),
    false,
  );
  // Non-running or terminal runs never report permission waiting
  assert.equal(
    isFactoryPermissionWaiting({
      phase: "build",
      status: "interrupted",
      permissionWaitingAgentIds: ["ag-shard-1"],
    }),
    false,
  );
  assert.equal(
    isFactoryPermissionWaiting({
      phase: "done",
      status: "running",
      permissionWaitingAgentIds: ["ag-shard-1"],
    }),
    false,
  );
  // Legacy fallback when permissionWaitingAgentIds is undefined
  assert.equal(
    isFactoryPermissionWaiting({
      phase: "build",
      status: "running",
      events: [
        {
          id: "e1",
          at: "2026-12-20T00:00:01.000Z",
          phase: "build",
          slot: "builder",
          kind: "permission_waiting",
          detail: "legacy wait",
        },
      ],
    }),
    true,
  );
  assert.equal(
    isFactoryPermissionWaiting({
      phase: "build",
      status: "running",
      events: [
        {
          id: "e1",
          at: "2026-12-20T00:00:01.000Z",
          phase: "prepare",
          slot: "planner",
          kind: "permission_waiting",
          detail: "wrong phase",
        },
      ],
    }),
    false,
  );

  // FactoryCheckRunSchema supports optional worktreeFingerprint while preserving legacy compatibility
  const legacyCheck = FactoryCheckRunSchema.parse({
    id: "chk-legacy",
    command: "npm test",
    kind: "test",
    exitCode: 0,
    durationMs: 120,
    summary: "1 passed",
    logUrl: null,
    at: "2026-12-20T00:00:01.000Z",
    source: "local-host",
  });
  assert.equal(legacyCheck.worktreeFingerprint, undefined);

  const boundCheck = FactoryCheckRunSchema.parse({
    ...legacyCheck,
    id: "chk-bound",
    worktreeFingerprint: "c".repeat(64),
  });
  assert.equal(boundCheck.worktreeFingerprint, "c".repeat(64));

  const nullFpCheck = FactoryCheckRunSchema.parse({
    ...legacyCheck,
    id: "chk-null-fp",
    worktreeFingerprint: null,
  });
  assert.equal(nullFpCheck.worktreeFingerprint, null);
});
