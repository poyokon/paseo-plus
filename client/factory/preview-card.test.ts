import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";
import type { FactoryRun } from "../../shared/factory";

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
const { buildDecisionBrief, historyEventLabel } = await import("./model");
const {
  describePreviewEnv,
  describeReleaseStatus,
  describeTestReport,
  formatDurationCompact,
  hasPreviewDecisionContent,
  hasRealPreviewData,
  isPreviewReady,
  isReleasePromoting,
  safeVncEndpoint,
} = await import("./preview-model");

test.after(() => loader.deregister());

function makeRun(overrides: Partial<FactoryRun> = {}): FactoryRun {
  const stages = FACTORY_STAGE_IDS.map(id => ({
    id,
    title: FACTORY_STAGE_META[id].title,
    role: FACTORY_STAGE_META[id].defaultRole,
    status: id === "release_gate" ? "waiting_gate" as const : ["intake", "implement", "test", "deliver"].includes(id) ? "passed" as const : "pending" as const,
    attempt: ["intake", "implement", "test", "deliver", "release_gate"].includes(id) ? 1 : 0,
    reworkRound: 0,
    agentId: null,
    profileName: null,
    startedAt: "2026-12-16T12:00:00.000Z",
    finishedAt: id === "release_gate" ? null : "2026-12-16T12:02:00.000Z",
    summary: null,
    findings: [],
    artifacts: {
      changedFiles: id === "implement" ? ["src/app.tsx"] : [],
      verificationCommands: id === "test" ? ["npm test"] : [],
      commitSha: null,
      prUrl: null,
      reviewUrl: null,
    },
    error: null,
  }));
  return FactoryRunSchema.parse({
    id: "run-ui-1",
    revision: 5,
    workspaceId: "ws-1",
    workspaceName: "web",
    projectName: "web",
    cwd: "/tmp/web",
    title: "fast preview",
    requirement: "fast preview",
    templateId: "quick-fix",
    gatePolicy: "strict-gates",
    status: "waiting_gate",
    currentStageId: "release_gate",
    currentRole: "supervisor",
    activeAgentId: null,
    providerAgentId: null,
    reworkCount: 0,
    maxAutoRework: 3,
    implementerRole: "developer",
    skipDesign: true,
    acceptanceCriteria: ["a"],
    designNotes: null,
    deliveryReport: "done",
    prTitle: "feat: fast preview",
    prBody: "body",
    prUrl: null,
    reviewUrl: null,
    pendingGate: {
      id: "gate-1",
      kind: "release",
      stageId: "release_gate",
      nextStageId: "review",
      title: "确认发布",
      summary: "ready to release",
      createdAt: "2026-12-16T12:04:00.000Z",
      allowCleanupToggle: false,
    },
    stages,
    roleAgents: {},
    history: [],
    createdAt: "2026-12-16T12:00:00.000Z",
    updatedAt: "2026-12-16T12:04:00.000Z",
    completedAt: null,
    cleanupWorktreeOnClose: true,
    ...overrides,
  });
}

test("preview card formatting and status helpers summarize speed and outcomes", () => {
  assert.equal(formatDurationCompact(420), "420ms");
  assert.equal(formatDurationCompact(1850), "1.9s");
  assert.equal(formatDurationCompact(14200), "14s");
  assert.equal(formatDurationCompact(75000), "1m15s");

  assert.deepEqual(
    describePreviewEnv({
      target: "remote-docker",
      kind: "url",
      status: "ready",
      leaseId: "run-1",
      previewUrl: "https://run-1.preview.lan",
      localLaunchTarget: null,
      cleanVmId: null,
      cleanVncUrl: null,
      hotReload: true,
      remoteHost: null,
      remoteBaseDir: null,
      composeFile: null,
      durationMs: 1800,
      syncedAt: "2026-12-16T12:00:00.000Z",
      expiresAt: null,
      lastError: null,
    }),
    { label: "热预览就绪 · 1.8s", tone: "success" },
  );

  assert.deepEqual(
    describeTestReport({
      status: "passed",
      tier: "e2e",
      passed: 24,
      failed: 0,
      skipped: 0,
      durationMs: 9200,
      summary: "ok",
      failedCases: [],
      consoleErrors: 1,
      http5xxCount: 0,
      reportUrl: null,
      videoUrl: null,
      updatedAt: "2026-12-16T12:00:00.000Z",
    }),
    { label: "测试通过 24 · 9.2s", tone: "warning" },
  );

  assert.deepEqual(
    describeTestReport({
      status: "failed",
      tier: "fast",
      passed: 10,
      failed: 2,
      skipped: 0,
      durationMs: 4100,
      summary: "2 failed",
      failedCases: ["login.spec.ts"],
      consoleErrors: 0,
      http5xxCount: 0,
      reportUrl: null,
      videoUrl: null,
      updatedAt: "2026-12-16T12:00:00.000Z",
    }),
    { label: "测试失败 2 / 通过 10 · 4.1s", tone: "danger" },
  );

  assert.deepEqual(
    describeReleaseStatus({
      kind: "demo-url",
      url: "https://demo.lan",
      status: "live",
      deployedSha: "abcdef1234567890",
      targetSha: "abcdef1234567890",
      versionLabel: "abcdef1",
      pendingReleaseId: null,
      releaseHost: null,
      releaseBaseDir: null,
      releaseProjectSlug: null,
      healthUrl: null,
      shaField: null,
      durationMs: 6500,
      checkedAt: "2026-12-16T12:00:00.000Z",
      lastError: null,
    }),
    { label: "main 已上线 · abcdef1", tone: "success" },
  );
});

test("preview readiness helpers separate real preview data from Tab 2 console visibility and avoid duplicating release facts", () => {
  const emptyRun = makeRun();
  assert.equal(hasPreviewDecisionContent(emptyRun, false), false);
  assert.equal(hasPreviewDecisionContent(emptyRun, true), true);
  assert.equal(hasRealPreviewData(emptyRun), false);
  assert.equal(isPreviewReady(emptyRun), false);
  assert.equal(isReleasePromoting(emptyRun), false);

  const run = makeRun({
    previewEnv: {
      target: "remote-docker",
      kind: "url",
      status: "ready",
      leaseId: "run-ui-1",
      previewUrl: "https://run-ui-1.preview.lan",
      localLaunchTarget: null,
      cleanVmId: null,
      cleanVncUrl: null,
      hotReload: true,
      remoteHost: null,
      remoteBaseDir: null,
      composeFile: null,
      durationMs: 2100,
      syncedAt: "2026-12-16T12:02:30.000Z",
      expiresAt: null,
      lastError: null,
    },
    testReport: {
      status: "passed",
      tier: "e2e",
      passed: 16,
      failed: 0,
      skipped: 0,
      durationMs: 8000,
      summary: "all passed",
      failedCases: [],
      consoleErrors: 0,
      http5xxCount: 0,
      reportUrl: "https://run-ui-1.preview.lan/__report",
      videoUrl: null,
      updatedAt: "2026-12-16T12:03:00.000Z",
    },
  });

  assert.equal(hasRealPreviewData(run), true);
  assert.equal(isPreviewReady(run), true);
  assert.equal(isReleasePromoting(run), false);

  const localReady = makeRun({
    previewEnv: {
      ...run.previewEnv!,
      previewUrl: null,
      localLaunchTarget: "/Applications/Demo.app",
    },
  });
  assert.equal(isPreviewReady(localReady), true);

  const readyWithoutTarget = makeRun({
    previewEnv: {
      ...run.previewEnv!,
      previewUrl: null,
      localLaunchTarget: null,
    },
  });
  assert.equal(isPreviewReady(readyWithoutTarget), false);

  const promotingRun = makeRun({
    releaseStatus: {
      kind: "demo-url",
      url: "https://demo.lan",
      status: "promoting",
      deployedSha: null,
      targetSha: "abcdef1234567890",
      versionLabel: "abcdef1",
      pendingReleaseId: "rel-1",
      releaseHost: null,
      releaseBaseDir: null,
      releaseProjectSlug: null,
      healthUrl: null,
      shaField: null,
      durationMs: null,
      checkedAt: "2026-12-16T12:03:00.000Z",
      lastError: null,
    },
  });
  assert.equal(hasRealPreviewData(promotingRun), true);
  assert.equal(isReleasePromoting(promotingRun), true);

  const brief = buildDecisionBrief(run, false);
  const labels = brief.facts.map(item => item.label);
  assert.ok(labels.includes("改动 1 文件"));
  assert.ok(labels.includes("测试通过 · 1 条验证"));
  assert.ok(!labels.includes("热预览已就绪"));
  assert.ok(!labels.some(item => item.includes("测试通过 16")));
  assert.equal(historyEventLabel("preview_synced"), "开发预览已同步");
  assert.equal(historyEventLabel("demo_deployed"), "主干演示已更新");

  const skippedRun = makeRun({
    testReport: {
      status: "skipped",
      tier: "fast",
      passed: 0,
      failed: 0,
      skipped: 0,
      durationMs: 0,
      summary: "no test command",
      failedCases: [],
      consoleErrors: 0,
      http5xxCount: 0,
      reportUrl: null,
      videoUrl: null,
      updatedAt: "2026-12-16T12:03:00.000Z",
    },
  });
  assert.equal(hasRealPreviewData(skippedRun), true);
  const skippedBrief = buildDecisionBrief(skippedRun, false);
  assert.ok(!skippedBrief.facts.some(item => item.label === "未执行验证"));
  assert.ok(!skippedBrief.facts.some(item => item.label.includes("验证通过 0")));

  assert.equal(safeVncEndpoint("vnc://127.0.0.1:5901"), "vnc://127.0.0.1:5901");
  assert.equal(safeVncEndpoint("vnc://user:pass@127.0.0.1:5901"), null);
  assert.equal(safeVncEndpoint("https://127.0.0.1:5901"), null);
  assert.equal(safeVncEndpoint("javascript:alert(1)"), null);
});
