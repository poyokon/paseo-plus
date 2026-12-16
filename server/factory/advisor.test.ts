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
const { FactorySettingsSchema } = await import("../../shared/factory");
const { DEFAULT_NEXT_PROMPT_SETTINGS } = await import("../../shared/next-prompt");
const { createFactoryRun, applyGateDecision, applyStageFailure, applyStageResult } = await import("./state-machine");
const {
  advisoryTargetKey,
  buildFallbackAdvisory,
  FactoryAdvisor,
  legalAdvisoryActions,
} = await import("./advisor");
loader.deregister();

const NOW = "2026-12-16T02:30:00.000Z";

function makeRun(): FactoryRun {
  return createFactoryRun({
    id: "run-advisor-1",
    workspaceId: "ws-1",
    workspaceName: "demo",
    projectName: "org/demo",
    cwd: "/tmp/demo",
    title: "界面重构优化",
    requirement: "优化全部界面并补齐前端测试",
    templateId: "standard-delivery",
    gatePolicy: "strict-gates",
    maxAutoRework: 3,
    cleanupWorktreeOnClose: true,
    createIssue: false,
    issueTrackerMode: "none",
    reviewLocalChecks: true,
    reviewStageActions: true,
  }, NOW);
}

function withReworkEnvBlocker(): FactoryRun {
  let run = makeRun();
  run = applyStageResult(run, "intake", {
    decision: "proceed",
    summary: "已拆解需求",
    acceptanceCriteria: ["前端测试通过", "界面一致"],
    skipDesign: true,
  }, NOW);
  run = applyStageResult(run, "implement", {
    decision: "proceed",
    summary: "完成实现",
    changedFiles: ["src/App.tsx"],
    verificationCommands: ["npm test"],
  }, NOW);
  run = applyStageResult(run, "test", {
    decision: "rework",
    summary: "发现 2 处表单与样式问题",
    findings: [
      "src/Settings.tsx: 数字输入框清空时写入 NaN",
      "验证缺口：缺少 Windows 与 Mac 物理多屏实机环境",
    ],
  }, NOW);
  run = applyStageResult(run, "rework", {
    decision: "blocked",
    summary: "返工修复完成，已解决数字草稿与样式问题。npm 四项检查通过，前端测试 17/17、组件渲染检查 5/5、30 张浏览器截图对照通过。阻塞项为缺少 Windows 与 Mac 实机及物理多屏环境，无法完成原生实机验收。",
  }, NOW);
  return run;
}

test("advisor settings default to enabled manual-trigger imperial tone", () => {
  const values = FactorySettingsSchema.parse({});
  assert.equal(values.advisorEnabled, true);
  assert.equal(values.advisorAutoTrigger, false);
  assert.equal(values.advisorTone, "imperial");
});

test("model advisory parses structured JSON, enforces legal actions, redacts secrets, caches and supports force refresh", async () => {
  const run = withReworkEnvBlocker();
  const targetKey = advisoryTargetKey(run)!;
  let calls = 0;
  let lastInstruction = "";
  const advisor = new FactoryAdvisor({
    readBackendSettings: async () => DEFAULT_NEXT_PROMPT_SETTINGS,
    complete: async (instruction) => {
      calls++;
      lastInstruction = instruction;
      return [JSON.stringify({
        verdict: "启奏皇上，代码与 17/17 前端测试已过，仅缺物理多屏实机环境。",
        recommendedAction: "approve",
        recommendedLabel: "豁免实机，重办本阶",
        reason: "阻塞仅为外部实机缺口，token=ghp_123456789012345678901234567890123456 不应泄露。",
        risk: "实机场景需后续真机补验。",
        suggestedNote: "豁免物理多屏与实机验收，按现有 17/17 测试与 30 张截图直接 proceed 进入测试验收。",
        alternatives: [
          { action: "approve", label: "重复项应被过滤", reason: "dup" },
          { action: "allow", label: "非法权限动作应被过滤", reason: "illegal" },
          { action: "reject_rework", label: "发回重议", reason: "若需继续补本地用例可打回。" },
        ],
      })];
    },
  });

  const controller = new AbortController();
  const [first, second] = await Promise.all([
    advisor.advise({ run, tone: "imperial", targetKey, signal: controller.signal }),
    advisor.advise({ run, tone: "imperial", targetKey, signal: controller.signal }),
  ]);
  assert.equal(calls, 1);
  assert.match(lastInstruction, /司礼监秉笔太监/);
  assert.equal(first?.source, "model");
  assert.equal(second?.source, "model");
  assert.equal(first?.recommendedAction, "approve");
  assert.equal(first?.alternatives.length, 1);
  assert.equal(first?.alternatives[0].action, "reject_rework");
  assert.ok(first?.reason.includes("[REDACTED]"));
  assert.ok(!first?.reason.includes("ghp_1234567890"));

  const plain = await advisor.advise({ run, tone: "plain", targetKey, signal: controller.signal });
  assert.equal(calls, 2);
  assert.equal(plain?.tone, "plain");
  assert.match(lastInstruction, /决策参谋助手/);

  await advisor.advise({ run, tone: "imperial", targetKey, force: true, signal: controller.signal });
  assert.equal(calls, 3);
});

test("invalid model action falls back to smart deterministic advisory for environment blocker, closed worker and timeout", async () => {
  const envRun = withReworkEnvBlocker();
  const advisor = new FactoryAdvisor({
    readBackendSettings: async () => DEFAULT_NEXT_PROMPT_SETTINGS,
    complete: async () => [JSON.stringify({
      verdict: "bad action",
      recommendedAction: "skip",
      recommendedLabel: "非法动作",
      reason: "manual_intervention gate cannot use skip",
    })],
  });
  const envResult = await advisor.advise({
    run: envRun,
    tone: "imperial",
    signal: new AbortController().signal,
  });
  assert.equal(envResult?.source, "fallback");
  assert.equal(envResult?.recommendedAction, "approve");
  assert.match(envResult?.suggestedNote ?? "", /豁免.*proceed/);

  const closedBase = makeRun();
  const closedRun = applyStageFailure(closedBase, "intake", "原岗位状态异常（closed），请核对会话后处理", NOW);
  const closedActions = legalAdvisoryActions(closedRun, false);
  assert.ok(!closedActions.includes("resume"));
  const closedFallback = buildFallbackAdvisory(closedRun, advisoryTargetKey(closedRun)!, closedActions, "imperial", false);
  assert.equal(closedFallback.recommendedAction, "approve");
  assert.match(closedFallback.verdict, /closed/);

  const timeoutBase = makeRun();
  timeoutBase.stages[0].agentId = "agent-1";
  timeoutBase.stages[0].clientMessageId = "msg-1";
  timeoutBase.roleAgents.supervisor = {
    role: "supervisor",
    agentId: "agent-1",
    profileId: "p1",
    profileName: "主管",
    provider: "codex",
    model: "gpt",
    status: "running",
    updatedAt: NOW,
  };
  const timeoutRun = applyStageFailure(timeoutBase, "intake", "岗位未完成：timeout", NOW);
  const timeoutActions = legalAdvisoryActions(timeoutRun, false);
  assert.equal(timeoutActions[0], "resume");
  const timeoutFallback = buildFallbackAdvisory(timeoutRun, advisoryTargetKey(timeoutRun)!, timeoutActions, "plain", false);
  assert.equal(timeoutFallback.recommendedAction, "resume");
});

test("pending permission advisory supports read_file allow recommendation and returns null when workspace archived", async () => {
  const run = makeRun();
  run.pendingPermission = {
    permissionId: "perm-1",
    agentId: "agent-1",
    role: "tester",
    name: "read_file",
    title: "File /tmp/demo/report.json",
    description: null,
  };
  const advisor = new FactoryAdvisor({
    readBackendSettings: async () => DEFAULT_NEXT_PROMPT_SETTINGS,
    complete: async () => {
      throw new Error("offline");
    },
  });
  const live = await advisor.advise({ run, tone: "imperial", signal: new AbortController().signal });
  assert.equal(live?.source, "fallback");
  assert.equal(live?.recommendedAction, "allow");
  assert.equal(live?.alternatives[0]?.action, "deny");

  const archived = await advisor.advise({
    run,
    tone: "imperial",
    workspaceArchived: true,
    signal: new AbortController().signal,
  });
  assert.equal(archived, null);

  let permInstruction = "";
  const normalizingAdvisor = new FactoryAdvisor({
    readBackendSettings: async () => DEFAULT_NEXT_PROMPT_SETTINGS,
    complete: async (instruction) => {
      permInstruction = instruction;
      return [JSON.stringify({
        verdict: "启奏皇上，主管欲将已修毕的 PR 评审讨论标为已解决。",
        recommendedAction: "approve",
        recommendedLabel: "准行标记已解决",
        reason: "此属正常收尾动作，无损代码与分支。",
        risk: null,
        suggestedNote: null,
        alternatives: [{ action: "reject_rework", label: "驳回", reason: "暂不标为已解决。" }],
      })];
    },
  });
  const normalized = await normalizingAdvisor.advise({ run, tone: "imperial", signal: new AbortController().signal });
  assert.match(permInstruction, /allow 或 deny/);
  assert.equal(normalized?.source, "model");
  assert.equal(normalized?.recommendedAction, "allow");
  assert.equal(normalized?.alternatives[0]?.action, "deny");
});

test("advisor recommends complete_local for no-remote review gates and offers it as a release_gate alternative", () => {
  let run = makeRun();
  run = applyStageResult(run, "intake", { decision: "proceed", summary: "done", acceptanceCriteria: ["ok"], skipDesign: true }, NOW);
  run = applyStageResult(run, "implement", { decision: "proceed", summary: "done", changedFiles: ["a.ts"], verificationCommands: ["npm test"] }, NOW);
  run = applyStageResult(run, "test", { decision: "pass", summary: "pass", verificationCommands: ["npm test"] }, NOW);
  run = applyStageResult(run, "deliver", { decision: "ready", summary: "ready", deliveryReport: "report" }, NOW);

  const releaseActions = legalAdvisoryActions(run, false);
  assert.ok(releaseActions.includes("complete_local"));
  const releaseFallback = buildFallbackAdvisory(run, advisoryTargetKey(run)!, releaseActions, "imperial", false);
  assert.equal(releaseFallback.recommendedAction, "approve");
  const local = { ...run, localDelivery: "local" as const };
  assert.equal(buildFallbackAdvisory(local, advisoryTargetKey(local)!, releaseActions, "plain").recommendedAction, "complete_local");
  assert.ok(releaseFallback.alternatives.some(item => item.action === "complete_local"));

  const inReview = applyGateDecision(run, { runId: run.id, gateId: run.pendingGate!.id, action: "approve" }, NOW);
  const blockedNoRemote = applyStageResult(inReview, "review", {
    decision: "blocked",
    summary: "本地未配置 Git 远端，无法创建 PR",
  }, NOW);
  const reviewActions = legalAdvisoryActions(blockedNoRemote, false);
  assert.ok(reviewActions.includes("complete_local"));
  assert.notEqual(buildFallbackAdvisory(blockedNoRemote, advisoryTargetKey(blockedNoRemote)!, reviewActions, "plain").recommendedAction, "complete_local");
  blockedNoRemote.localDelivery = "local";
  const reviewFallback = buildFallbackAdvisory(blockedNoRemote, advisoryTargetKey(blockedNoRemote)!, reviewActions, "imperial", false);
  assert.equal(reviewFallback.recommendedAction, "complete_local");

  const withPr: FactoryRun = { ...blockedNoRemote, prUrl: "https://github.com/org/demo/pull/1" };
  assert.ok(!legalAdvisoryActions(withPr, false).includes("complete_local"));
  assert.ok(!legalAdvisoryActions(blockedNoRemote, true).includes("complete_local"));
});

test("M2 failed or missing checks cannot be waived by advisor or model", async () => {
  let calls = 0;
  const advisor = new FactoryAdvisor({
    readBackendSettings: async () => DEFAULT_NEXT_PROMPT_SETTINGS,
    complete: async () => { calls++; return []; },
  });
  for (const result of ["测试未通过", "构建未完成", "检查通过，隔离验证失败", "检查通过，仍可重复请求", "修复完成"]) {
    const run = withReworkEnvBlocker();
    run.pendingGate!.summary = result + "，缺少实机环境";
    const advisory = await advisor.advise({ run, tone: "plain", signal: new AbortController().signal });
    assert.equal(advisory?.suggestedNote, null);
    assert.match(advisory!.verdict, /不能放行/);
  }
  assert.equal(calls, 0);
});

test("P1-02 partial retest cannot recommend release via model or fallback", async () => {
  let run = makeRun();
  run = applyStageResult(run, "intake", { decision: "proceed", summary: "ok", skipDesign: true }, NOW);
  run = applyStageResult(run, "implement", { decision: "proceed", summary: "ok" }, NOW);
  run = applyStageResult(run, "test", { decision: "rework", summary: "fix", findings: ["A", "B"] }, NOW);
  run = applyStageResult(run, "rework", { decision: "proceed", summary: "fixed A" }, NOW);
  run = applyStageResult(run, "test", { decision: "pass", summary: "ok", verificationCommands: ["test A"], resolvedFindings: ["A"] }, NOW);
  run = applyStageResult(run, "deliver", { decision: "ready", summary: "ready" }, NOW);
  let calls = 0;
  const advisor = new FactoryAdvisor({
    readBackendSettings: async () => DEFAULT_NEXT_PROMPT_SETTINGS,
    complete: async () => { calls++; return []; },
  });
  const fallback = buildFallbackAdvisory(run, advisoryTargetKey(run)!, legalAdvisoryActions(run), "plain", false);
  const actual = await advisor.advise({ run, tone: "plain", force: true, signal: new AbortController().signal });
  for (const advice of [fallback, actual]) {
    assert.equal(advice?.recommendedAction, "reject_rework");
    assert.match(advice!.verdict, /1 项/);
  }
  assert.equal(calls, 0);
});
