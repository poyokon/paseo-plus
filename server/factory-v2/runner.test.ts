import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import type { PluginNotifications } from "@getpaseo/plugin/server";
import type {
  FactoryRunV2,
  FactoryV2CheckRun,
  FactoryV2Delivery,
  FactoryV2Diff,
  FactoryV2Preview,
  FactoryV2Settings,
  FactoryV2Slot,
  FactoryV2Snapshot,
} from "../../shared/factory-v2";
import type { HostChecksManager } from "./host-checks";
import type { PaseoApi } from "./profiles";
import type { FactoryV2ToolHandlers } from "./tools";
import type { PreparedInvestigationWorkspace, PreparedProjectWorktree } from "./workspace-prep";

const sourceDir = new URL("../../", import.meta.url).href;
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

const {
  DEFAULT_FACTORY_V2_SETTINGS,
  FACTORY_V2_RUN_LABEL,
  FACTORY_V2_SLOT_LABEL,
  FactoryRunV2Schema,
  FactoryV2SnapshotSchema,
} = await import("../../shared/factory-v2");
const { FactoryV2Runner } = await import("./runner");
const { NO_CHECK_RUNS_UNVERIFIED_NOTE, approvePlan, createRunV2, recordPlan } = await import("./state-machine");
const { FactoryV2Store } = await import("./store");
const { createFactoryV2Tools } = await import("./tools");
loader.deregister();

type TurnContext = {
  agentId: string;
  slot: FactoryV2Slot;
  prompt: string;
  turnNumber: number;
  reused: boolean;
  handlers: FactoryV2ToolHandlers;
};

type TurnOutcome = { status: string; error?: string };
type TurnScript = (ctx: TurnContext) => Promise<TurnOutcome | void>;

type CreatedAgentRecord = {
  agentId: string;
  slot: FactoryV2Slot;
  labels: Record<string, string>;
  config: {
    provider: string;
    modeId?: string;
    thinkingOptionId?: string;
    options?: Record<string, unknown>;
    systemPrompt?: string;
  };
  prompts: string[];
};

function makeClock(start = "2026-04-01T10:00:00.000Z") {
  let ms = Date.parse(start);
  return () => {
    const iso = new Date(ms).toISOString();
    ms += 1000;
    return iso;
  };
}

function makeFakeProfiles() {
  return [
    {
      id: "prof-planner",
      name: "架构规划师",
      provider: "codex",
      model: "gpt-5-codex",
      modeId: "default",
      thinkingOptionId: "high",
      options: { plan_mode: true, customFlag: "keep" },
    },
    {
      id: "prof-builder",
      name: "主程开发",
      provider: "codex",
      model: "gpt-5-codex",
      modeId: "default",
      thinkingOptionId: "medium",
      options: { plan_mode: true },
    },
    {
      id: "prof-reviewer",
      name: "独立评审 QA",
      provider: "claude",
      model: "claude-opus-4",
      modeId: "default",
      thinkingOptionId: "high",
      options: { plan_mode: true },
    },
  ];
}

function createFakePaseo(
  getHandlers: () => FactoryV2ToolHandlers,
  script: TurnScript,
) {
  const createdAgents: CreatedAgentRecord[] = [];
  const reloadedIds: string[] = [];
  const sentPrompts: Array<{ agentId: string; slot: FactoryV2Slot; prompt: string; turnNumber: number }> = [];

  type FakeAgentState = {
    id: string;
    slot: FactoryV2Slot;
    provider: string;
    model: string;
    turnCount: number;
    pendingTurn: Promise<TurnOutcome>;
    archivedAt: string | null;
    lastError: string | null;
  };

  const agentStates = new Map<string, FakeAgentState>();

  function startTurn(state: FakeAgentState, prompt: string, reused: boolean): void {
    state.turnCount += 1;
    const turnNumber = state.turnCount;
    sentPrompts.push({ agentId: state.id, slot: state.slot, prompt, turnNumber });
    const record = createdAgents.find((item) => item.agentId === state.id);
    record?.prompts.push(prompt);
    state.pendingTurn = setImmediate().then(async () => {
      const outcome = await script({
        agentId: state.id,
        slot: state.slot,
        prompt,
        turnNumber,
        reused,
        handlers: getHandlers(),
      });
      return outcome ?? { status: "idle" };
    });
  }

  function makeHandle(state: FakeAgentState) {
    return {
      id: state.id,
      refresh: async () => ({
        agent: {
          id: state.id,
          provider: state.provider,
          model: state.model,
          status: "idle",
          archivedAt: state.archivedAt,
          lastError: state.lastError,
        },
        pendingPermissions: [],
      }),
      send: async (prompt: string) => {
        startTurn(state, prompt, true);
      },
      waitForFinish: async () => state.pendingTurn,
      reload: async () => {
        reloadedIds.push(state.id);
        return null;
      },
    };
  }

  const paseo = {
    config: {
      get: async () => ({
        config: {
          agentProfiles: makeFakeProfiles(),
        },
      }),
    },
    agents: {
      ref: (agentId: string) => {
        const existing = agentStates.get(agentId);
        if (existing) return makeHandle(existing);
        return {
          id: agentId,
          refresh: async () => null,
          send: async () => {
            throw new Error(`Unknown agent ${agentId}`);
          },
          waitForFinish: async () => ({ status: "error", error: "unknown agent" }),
          reload: async () => {
            reloadedIds.push(agentId);
            return null;
          },
        };
      },
    },
    workspaces: {
      ref: () => ({
        agents: {
          create: async (options: {
            agentId: string;
            config: CreatedAgentRecord["config"];
            labels: Record<string, string>;
            prompt: string;
          }) => {
            const slot = options.labels[FACTORY_V2_SLOT_LABEL] as FactoryV2Slot;
            const [provider, ...modelParts] = options.config.provider.split("/");
            const state: FakeAgentState = {
              id: options.agentId,
              slot,
              provider: provider ?? "",
              model: modelParts.join("/"),
              turnCount: 0,
              pendingTurn: Promise.resolve({ status: "idle" }),
              archivedAt: null,
              lastError: null,
            };
            agentStates.set(state.id, state);
            createdAgents.push({
              agentId: state.id,
              slot,
              labels: { ...options.labels },
              config: structuredClone(options.config),
              prompts: [],
            });
            startTurn(state, options.prompt, false);
            return makeHandle(state);
          },
        },
      }),
    },
  } as unknown as PaseoApi;

  return { paseo, createdAgents, sentPrompts, reloadedIds };
}

function createFakeHostChecks(overrides: {
  runHostCheck?: (opts: { runId: string; cwd: string; command: string }) => Promise<FactoryV2CheckRun>;
  syncHybridPreview?: (opts: { runId: string; cwd: string; settings: FactoryV2Settings }) => Promise<FactoryV2Preview>;
  collectWorktreeDiff?: (opts: { cwd: string; baseSha?: string | null }) => Promise<FactoryV2Diff>;
} = {}) {
  const releasedRunIds: string[] = [];
  let closed = false;
  let checkSeq = 0;

  const manager = {
    runHostCheck: async (opts: { runId: string; cwd: string; command: string }): Promise<FactoryV2CheckRun> => {
      if (overrides.runHostCheck) return overrides.runHostCheck(opts);
      checkSeq += 1;
      return {
        id: `check-${checkSeq}`,
        command: opts.command,
        kind: "test",
        exitCode: 0,
        passed: 8,
        failed: 0,
        skipped: 0,
        durationMs: 120,
        summary: "8 passed, 0 failed",
        logUrl: `http://127.0.0.1:49999/logs/check-${checkSeq}`,
        at: "2026-04-01T10:02:00.000Z",
        source: "local-host",
      };
    },
    syncHybridPreview: async (opts: { runId: string; cwd: string; settings: FactoryV2Settings }): Promise<FactoryV2Preview> => {
      if (overrides.syncHybridPreview) return overrides.syncHybridPreview(opts);
      return {
        status: "unavailable",
        source: "local-host",
        url: null,
        note: "本项目未配置预览服务，已使用本地构建与测试证据",
        updatedAt: "2026-04-01T10:03:00.000Z",
      };
    },
    releaseRunPreview: async (runId: string) => {
      releasedRunIds.push(runId);
    },
    collectWorktreeDiff: async (opts: { cwd: string; baseSha?: string | null }): Promise<FactoryV2Diff> => {
      if (overrides.collectWorktreeDiff) return overrides.collectWorktreeDiff(opts);
      return {
        branch: "factory/demo-1",
        baseSha: opts.baseSha ?? null,
        stat: " 1 file changed, 10 insertions(+)",
        files: [{ path: "src/index.ts", status: "M", insertions: 10, deletions: 0 }],
        patch: "+export const ok = true;\n",
        truncated: false,
      };
    },
    close: async () => {
      closed = true;
    },
  } as unknown as HostChecksManager;

  return { manager, releasedRunIds, isClosed: () => closed };
}

function makeFakePrepareInvestigation(
  dir: string,
  options: { isGitRepo?: boolean } = {},
) {
  const isGitRepo = options.isGitRepo ?? true;
  return async (input: { projectId?: string | null; workspaceId?: string | null; title: string }): Promise<PreparedInvestigationWorkspace> => ({
    projectId: input.projectId ?? "proj-1",
    projectName: "DemoProject",
    projectCwd: join(dir, "main"),
    workspaceId: input.workspaceId ?? `ws-inv-${input.projectId ?? "proj-1"}`,
    workspaceName: `${input.title} (investigation)`,
    cwd: join(dir, "main"),
    isGitRepo,
    branch: isGitRepo ? "main" : null,
    baseSha: isGitRepo ? "a".repeat(40) : null,
    worktreeIsolated: false,
    verificationCommands: isGitRepo ? ["npm run check"] : [],
  });
}

function makeFakePrepareWorktree(dir: string) {
  return async (input: { projectId: string; title: string }): Promise<PreparedProjectWorktree> => ({
    projectId: input.projectId,
    projectName: "DemoProject",
    projectCwd: join(dir, "main"),
    workspaceId: `ws-${input.projectId}`,
    workspaceName: `${input.title} (worktree)`,
    cwd: join(dir, "wt"),
    branch: "factory/demo-task-1",
    baseSha: "a".repeat(40),
    ownershipToken: "tok-123",
    verificationCommands: ["npm run check"],
    warmup: { status: "skipped", reason: "no_node_modules", symlinkPath: null, targetPath: null, lockfile: null },
  });
}

async function makeTempDir(t: TestContext): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "factory-v2-runner-"));
  t.after(async () => {
    await rm(dir, { recursive: true, force: true });
  });
  return dir;
}

test("end-to-end structured tool flow with double confirmation, plan_mode=false, live subscriptions, and delivery", async (t) => {
  const dir = await makeTempDir(t);
  const store = new FactoryV2Store(join(dir, "factory-runs-v2.json"), join(dir, "factory-runs.json"));
  const hostChecks = createFakeHostChecks();
  const notificationsSent: Array<{ title: string; body: string }> = [];
  const notifications = {
    send: async (payload: { title: string; body: string }) => {
      notificationsSent.push(payload);
    },
  } as unknown as PluginNotifications;

  const deliverCalls: string[] = [];
  let runner!: InstanceType<typeof FactoryV2Runner>;

  const { paseo, createdAgents } = createFakePaseo(
    () => runner.getToolHandlers(),
    async ({ agentId, slot, handlers }) => {
      if (slot === "planner") {
        const ack = await handlers.onSubmitPlan(agentId, {
          summary: "Build feature with unit tests",
          steps: ["Implement feature", "Write tests"],
          acceptance: ["npm run check passes"],
          commands: ["npm run check"],
          affectedAreas: ["src/feature.ts"],
          questions: [{ id: "q1", prompt: "Enable by default?", options: ["Yes", "No"] }],
        });
        assert.ok(typeof ack === "object" && ack !== null);
        assert.equal(ack.ok, true);
        assert.equal(ack.status, "needs_input");
        return;
      }
      if (slot === "builder") {
        const checkResult = await handlers.onRunChecks(agentId, { withPreview: false });
        assert.equal(checkResult.exitCode, 0);
        assert.equal(checkResult.passed, 8);
        const ack = await handlers.onSubmitBuild(agentId, {
          summary: "Implemented feature and verified tests",
          changedFiles: ["src/feature.ts", "src/feature.test.ts"],
          commitSha: "b".repeat(40),
        });
        assert.ok(typeof ack === "object" && ack !== null);
        assert.equal(ack.ok, true);
        assert.equal(ack.activeSlot, "reviewer");
        return;
      }
      if (slot === "reviewer") {
        const checkResult = await handlers.onRunChecks(agentId, { command: "npm run check" });
        assert.equal(checkResult.exitCode, 0);
        const ack = await handlers.onSubmitReview(agentId, {
          verdict: "approved",
          summary: "Clean implementation with passing tests",
          blockers: [],
          advisories: ["P2: consider extracting helper"],
          unverified: [],
          commitSha: "b".repeat(40),
        });
        assert.ok(typeof ack === "object" && ack !== null);
        assert.equal(ack.ok, true);
        assert.equal(ack.phase, "review");
        assert.equal(ack.status, "ready");
      }
    },
  );

  runner = new FactoryV2Runner({
    settings: async () => DEFAULT_FACTORY_V2_SETTINGS,
    notifications,
    store,
    hostChecks: hostChecks.manager,
    prepareInvestigation: makeFakePrepareInvestigation(dir),
    prepareWorktree: makeFakePrepareWorktree(dir),
    deliver: async (input): Promise<FactoryV2Delivery> => {
      deliverCalls.push(input.mode);
      return {
        mode: input.mode,
        targetBranch: input.run.branch,
        prUrl: null,
        commitSha: "b".repeat(40),
        worktreeCleaned: false,
        summary: `Kept branch ${input.run.branch}`,
        at: "2026-04-01T10:10:00.000Z",
      };
    },
    now: makeClock(),
  });
  t.after(async () => {
    await runner.close();
  });

  const snapshots: FactoryV2Snapshot[] = [];
  const abortController = new AbortController();
  await runner.subscribe(
    {},
    async (snap) => {
      snapshots.push(FactoryV2SnapshotSchema.parse(snap));
    },
    abortController.signal,
    paseo,
  );
  assert.equal(snapshots.length, 1);

  const started = await runner.startRun(
    { projectId: "proj-1", title: "Feature X", requirement: "Implement Feature X" },
    paseo,
  );
  await runner.waitForIdle(started.id);

  const afterPlan = await runner.getRun(started.id);
  assert.ok(afterPlan);
  assert.equal(afterPlan.phase, "prepare");
  assert.equal(afterPlan.status, "needs_input");
  assert.equal(afterPlan.plan?.summary, "Build feature with unit tests");

  const approved = await runner.approvePlan(
    { runId: started.id, expectedRevision: afterPlan.revision, answers: { q1: "Yes" } },
    paseo,
  );
  assert.equal(approved.phase, "build");
  await runner.waitForIdle(started.id);

  const ready = await runner.getRun(started.id);
  assert.ok(ready);
  assert.equal(ready.phase, "review");
  assert.equal(ready.status, "ready");
  assert.equal(ready.checkRuns.length, 2);
  assert.equal(ready.preview?.status, "unavailable");
  assert.deepEqual(ready.review?.advisories, ["P2: consider extracting helper"]);

  assert.equal(createdAgents.length, 3);
  for (const agent of createdAgents) {
    assert.equal(agent.labels[FACTORY_V2_RUN_LABEL], started.id);
    if (agent.config.provider.startsWith("codex/")) {
      assert.equal(agent.config.options?.plan_mode, false, `plan_mode must be forced false for codex ${agent.slot}`);
    } else {
      assert.equal(agent.config.options, undefined, `non-codex ${agent.slot} must omit unsupported plan_mode option`);
    }
  }
  const builderAgent = createdAgents.find((a) => a.slot === "builder");
  const reviewerAgent = createdAgents.find((a) => a.slot === "reviewer");
  assert.notEqual(
    builderAgent?.config.provider,
    reviewerAgent?.config.provider,
    "dual-model cross-review should select distinct providers when available",
  );

  const diff = await runner.getDiff({ runId: started.id });
  assert.equal(diff.files.length, 1);

  const delivered = await runner.acceptRun(
    { runId: started.id, expectedRevision: ready.revision, mode: "keep-branch" },
    paseo,
  );
  assert.equal(delivered.phase, "done");
  assert.equal(delivered.status, "done");
  assert.deepEqual(deliverCalls, ["keep-branch"]);
  assert.equal(notificationsSent.length >= 2, true);
  assert.equal(snapshots.length > 1, true);

  abortController.abort();
});

test("automatic 1-time reminder recovers when agent skips tool on turn 1, and fails cleanly after 1 reminder if still omitted", async (t) => {
  const dir = await makeTempDir(t);
  const store = new FactoryV2Store(join(dir, "v2.json"), join(dir, "v1.json"));
  const hostChecks = createFakeHostChecks();

  let runner!: InstanceType<typeof FactoryV2Runner>;
  let mode: "recover-on-reminder" | "ignore-reminder" = "recover-on-reminder";

  const { paseo, sentPrompts } = createFakePaseo(
    () => runner.getToolHandlers(),
    async ({ agentId, slot, turnNumber, handlers }) => {
      if (slot !== "planner") return;
      if (mode === "recover-on-reminder") {
        if (turnNumber === 1) {
          return { status: "idle" };
        }
        await handlers.onSubmitPlan(agentId, {
          summary: "Recovered plan after reminder",
          steps: ["Step 1"],
          acceptance: ["Check 1"],
          commands: ["npm test"],
          affectedAreas: ["src/a.ts"],
          questions: [],
        });
        return { status: "idle" };
      }
      return { status: "idle" };
    },
  );

  runner = new FactoryV2Runner({
    settings: async () => DEFAULT_FACTORY_V2_SETTINGS,
    store,
    hostChecks: hostChecks.manager,
    prepareInvestigation: makeFakePrepareInvestigation(dir),
    prepareWorktree: makeFakePrepareWorktree(dir),
    now: makeClock(),
  });
  t.after(async () => {
    await runner.close();
  });

  const run1 = await runner.startRun(
    { projectId: "proj-1", title: "Recoverable", requirement: "Test reminder recovery", skipPlanConfirm: false },
    paseo,
  );
  await runner.waitForIdle(run1.id);

  const afterRun1 = await runner.getRun(run1.id);
  assert.ok(afterRun1);
  assert.equal(afterRun1.phase, "prepare");
  assert.equal(afterRun1.status, "needs_input");
  assert.equal(afterRun1.plan?.summary, "Recovered plan after reminder");
  assert.equal(sentPrompts.length, 2, "must send initial prompt plus exactly 1 reminder");
  assert.match(sentPrompts[1]!.prompt, /factory_submit_plan/);

  sentPrompts.length = 0;
  mode = "ignore-reminder";
  const run2 = await runner.startRun(
    { projectId: "proj-2", title: "Still ignores tool", requirement: "Test failure after 1 reminder", skipPlanConfirm: false },
    paseo,
  );
  await runner.waitForIdle(run2.id);

  const afterRun2 = await runner.getRun(run2.id);
  assert.ok(afterRun2);
  assert.equal(afterRun2.status, "failed");
  assert.match(afterRun2.lastError ?? "", /factory_submit_plan/);
  assert.equal(sentPrompts.length, 2, "must cap automatic reminders at exactly 1");

  mode = "recover-on-reminder";
  await runner.controlRun(
    { runId: run2.id, expectedRevision: afterRun2.revision, action: "retry" },
    paseo,
  );
  await runner.waitForIdle(run2.id);
  const retriedRun2 = await runner.getRun(run2.id);
  assert.equal(retriedRun2?.status, "needs_input");
  assert.equal(retriedRun2?.plan?.summary, "Recovered plan after reminder");
});

test("auto-rework reuses builder session, enforces hard cap at 2, and requestChanges resets reworkRound to 0", async (t) => {
  const dir = await makeTempDir(t);
  const store = new FactoryV2Store(join(dir, "v2.json"), join(dir, "v1.json"));
  const hostChecks = createFakeHostChecks();

  let runner!: InstanceType<typeof FactoryV2Runner>;
  let reviewCalls = 0;
  let builderCalls = 0;

  const { paseo, createdAgents } = createFakePaseo(
    () => runner.getToolHandlers(),
    async ({ agentId, slot, handlers }) => {
      if (slot === "planner") {
        await handlers.onSubmitPlan(agentId, {
          summary: "Plan",
          steps: ["Do work"],
          acceptance: ["Tests pass"],
          commands: ["npm test"],
          affectedAreas: ["src/x.ts"],
          questions: [],
        });
        return;
      }
      if (slot === "builder") {
        builderCalls += 1;
        await handlers.onSubmitBuild(agentId, {
          summary: `Build attempt #${builderCalls}`,
          changedFiles: ["src/x.ts"],
          commitSha: "d".repeat(40),
        });
        return;
      }
      if (slot === "reviewer") {
        reviewCalls += 1;
        if (reviewCalls <= 3) {
          await handlers.onSubmitReview(agentId, {
            verdict: "rework",
            summary: `Blocker round ${reviewCalls}`,
            blockers: [`P1: defect #${reviewCalls}`],
            advisories: ["P2: polish log line"],
            unverified: [],
            commitSha: "d".repeat(40),
          });
          return;
        }
        await handlers.onSubmitReview(agentId, {
          verdict: "approved",
          summary: "Fixed after human change request",
          blockers: [],
          advisories: [],
          unverified: [],
          commitSha: "e".repeat(40),
        });
      }
    },
  );

  runner = new FactoryV2Runner({
    settings: async () => DEFAULT_FACTORY_V2_SETTINGS,
    store,
    hostChecks: hostChecks.manager,
    prepareInvestigation: makeFakePrepareInvestigation(dir),
    prepareWorktree: makeFakePrepareWorktree(dir),
    now: makeClock(),
  });
  t.after(async () => {
    await runner.close();
  });

  const started = await runner.startRun(
    { projectId: "proj-1", requirement: "Rework test", skipPlanConfirm: true },
    paseo,
  );
  await runner.waitForIdle(started.id);

  const atCap = await runner.getRun(started.id);
  assert.ok(atCap);
  assert.equal(atCap.phase, "review", "3rd review at cap=2 must hand off to human review");
  assert.equal(atCap.status, "ready");
  assert.equal(atCap.reworkRound, 2);
  assert.equal(builderCalls, 3);
  assert.equal(reviewCalls, 3);
  assert.equal(
    createdAgents.filter((a) => a.slot === "builder").length,
    1,
    "builder agent session should be reused across rework rounds",
  );

  await runner.requestChanges(
    {
      runId: started.id,
      expectedRevision: atCap.revision,
      feedback: "Fix defect #3",
      selectedAdvisories: ["P2: polish log line"],
    },
    paseo,
  );
  await runner.waitForIdle(started.id);

  const afterUserChanges = await runner.getRun(started.id);
  assert.ok(afterUserChanges);
  assert.equal(afterUserChanges.phase, "review");
  assert.equal(afterUserChanges.status, "ready");
  assert.equal(afterUserChanges.reworkRound, 0);
  assert.equal(afterUserChanges.review?.verdict, "approved");
});

test("daemon restart recovery marks persisted running runs as interrupted and cleanly resumes them", async (t) => {
  const dir = await makeTempDir(t);
  const v2Path = join(dir, "factory-runs-v2.json");
  const v1Path = join(dir, "factory-runs.json");
  const preStore = new FactoryV2Store(v2Path, v1Path);

  const created = createRunV2(
    {
      id: "persisted-run",
      projectId: "proj-1",
      projectName: "Demo",
      workspaceId: "ws-1",
      workspaceName: "Demo-wt",
      cwd: join(dir, "wt"),
      branch: "factory/recover-1",
      baseSha: "a".repeat(40),
      worktreeIsolated: true,
      title: "Recoverable Task",
      requirement: "Resume after restart",
    },
    "2026-04-01T09:00:00.000Z",
  );
  const planned = recordPlan(
    created,
    {
      summary: "Plan",
      steps: ["Implement"],
      acceptance: ["Tests pass"],
      commands: ["npm test"],
      affectedAreas: ["src/a.ts"],
      questions: [],
    },
    "2026-04-01T09:01:00.000Z",
  );
  const runningInBuild = approvePlan(planned, planned.revision, undefined, "2026-04-01T09:02:00.000Z");
  assert.equal(runningInBuild.status, "running");
  assert.equal(runningInBuild.activeSlot, "builder");
  await preStore.save([runningInBuild]);

  const hostChecks = createFakeHostChecks();
  let runner!: InstanceType<typeof FactoryV2Runner>;
  const { paseo } = createFakePaseo(
    () => runner.getToolHandlers(),
    async ({ agentId, slot, handlers }) => {
      if (slot === "builder") {
        await handlers.onSubmitBuild(agentId, {
          summary: "Finished build after restart",
          changedFiles: ["src/a.ts"],
          commitSha: "f".repeat(40),
        });
        return;
      }
      if (slot === "reviewer") {
        await handlers.onSubmitReview(agentId, {
          verdict: "approved",
          summary: "Approved after restart",
          blockers: [],
          advisories: [],
          unverified: [],
          commitSha: "f".repeat(40),
        });
      }
    },
  );

  runner = new FactoryV2Runner({
    settings: async () => DEFAULT_FACTORY_V2_SETTINGS,
    store: new FactoryV2Store(v2Path, v1Path),
    hostChecks: hostChecks.manager,
    now: makeClock("2026-04-01T11:00:00.000Z"),
  });
  t.after(async () => {
    await runner.close();
  });

  const recovered = await runner.getRun("persisted-run");
  assert.ok(recovered);
  assert.equal(recovered.status, "interrupted");
  assert.equal(recovered.phase, "build");
  assert.equal(recovered.activeSlot, "builder");
  assert.match(recovered.lastError ?? "", /重启/);

  const persistedAfterBoot = await new FactoryV2Store(v2Path, v1Path).load();
  assert.equal(persistedAfterBoot[0]?.status, "interrupted");

  await runner.controlRun(
    { runId: "persisted-run", expectedRevision: recovered.revision, action: "resume" },
    paseo,
  );
  await runner.waitForIdle("persisted-run");

  const finalRun = await runner.getRun("persisted-run");
  assert.ok(finalRun);
  assert.equal(finalRun.phase, "review");
  assert.equal(finalRun.status, "ready");
  assert.equal(finalRun.build?.summary, "Finished build after restart");
  assert.equal(finalRun.review?.verdict, "approved");
});

test("legacy v1 read-only coexistence exposes legacyRuns in snapshot without ever modifying factory-runs.json", async (t) => {
  const dir = await makeTempDir(t);
  const v2Path = join(dir, "factory-runs-v2.json");
  const legacyPath = join(dir, "factory-runs.json");
  const legacyContent = JSON.stringify(
    [
      {
        id: "legacy-run-1",
        title: "Old v1 PR task",
        projectName: "LegacyRepo",
        status: "paused",
        currentStageId: "deliver",
        updatedAt: "2026-03-15T08:00:00.000Z",
        stages: [
          { id: "deliver", summary: "Paused at deliver", artifacts: { prUrl: "https://example.com/pr/99" } },
        ],
      },
    ],
    null,
    2,
  );
  await writeFile(legacyPath, legacyContent, "utf8");
  const beforeHash = createHash("sha256").update(await readFile(legacyPath)).digest("hex");
  const beforeStat = await stat(legacyPath);

  const hostChecks = createFakeHostChecks();
  let runner!: InstanceType<typeof FactoryV2Runner>;
  const { paseo } = createFakePaseo(
    () => runner.getToolHandlers(),
    async ({ agentId, slot, handlers }) => {
      if (slot === "planner") {
        await handlers.onSubmitPlan(agentId, {
          summary: "v2 plan",
          steps: ["Step 1"],
          acceptance: ["Pass"],
          commands: ["npm test"],
          affectedAreas: [],
          questions: [],
        });
      }
    },
  );

  runner = new FactoryV2Runner({
    settings: async () => DEFAULT_FACTORY_V2_SETTINGS,
    store: new FactoryV2Store(v2Path, legacyPath),
    hostChecks: hostChecks.manager,
    prepareInvestigation: makeFakePrepareInvestigation(dir),
    prepareWorktree: makeFakePrepareWorktree(dir),
    now: makeClock(),
  });
  t.after(async () => {
    await runner.close();
  });

  const started = await runner.startRun(
    { projectId: "proj-1", requirement: "Run v2 beside v1" },
    paseo,
  );
  await runner.waitForIdle(started.id);

  const snap = await runner.snapshot({}, paseo);
  assert.equal(snap.runs.length, 1);
  assert.equal(snap.legacyRuns.length, 1);
  assert.equal(snap.legacyRuns[0]?.id, "legacy-run-1");
  assert.equal(snap.legacyRuns[0]?.prUrl, "https://example.com/pr/99");
  assert.equal(snap.legacyRuns[0]?.summary, "Paused at deliver");

  const afterHash = createHash("sha256").update(await readFile(legacyPath)).digest("hex");
  const afterStat = await stat(legacyPath);
  assert.equal(afterHash, beforeHash, "factory-runs.json bytes must never be modified");
  assert.equal(afterStat.mtimeMs, beforeStat.mtimeMs, "factory-runs.json mtime must never be modified");
});

test("preview unavailable or throwing syncHybridPreview degrades gracefully and never blocks review/ready or acceptance", async (t) => {
  const dir = await makeTempDir(t);
  const store = new FactoryV2Store(join(dir, "v2.json"), join(dir, "v1.json"));
  const hostChecks = createFakeHostChecks({
    syncHybridPreview: async () => {
      throw new Error("remote docker host unreachable");
    },
  });

  let runner!: InstanceType<typeof FactoryV2Runner>;
  const { paseo } = createFakePaseo(
    () => runner.getToolHandlers(),
    async ({ agentId, slot, handlers }) => {
      if (slot === "planner") {
        await handlers.onSubmitPlan(agentId, {
          summary: "Plan",
          steps: ["Implement"],
          acceptance: ["Checks pass"],
          commands: ["npm test"],
          affectedAreas: ["src/a.ts"],
          questions: [],
        });
        return;
      }
      if (slot === "builder") {
        await handlers.onSubmitBuild(agentId, {
          summary: "Built",
          changedFiles: ["src/a.ts"],
          commitSha: "b".repeat(40),
        });
        return;
      }
      if (slot === "reviewer") {
        await handlers.onSubmitReview(agentId, {
          verdict: "approved",
          summary: "Approved",
          blockers: [],
          advisories: [],
          unverified: [],
          commitSha: "b".repeat(40),
        });
      }
    },
  );

  runner = new FactoryV2Runner({
    settings: async () => DEFAULT_FACTORY_V2_SETTINGS,
    store,
    hostChecks: hostChecks.manager,
    prepareInvestigation: makeFakePrepareInvestigation(dir),
    prepareWorktree: makeFakePrepareWorktree(dir),
    deliver: async (input): Promise<FactoryV2Delivery> => ({
      mode: input.mode,
      targetBranch: input.run.branch,
      prUrl: null,
      commitSha: "b".repeat(40),
      worktreeCleaned: false,
      summary: "Delivered despite failed preview",
      at: "2026-04-01T10:20:00.000Z",
    }),
    now: makeClock(),
  });
  t.after(async () => {
    await runner.close();
  });

  const started = await runner.startRun(
    { projectId: "proj-1", requirement: "Preview failure resilience", skipPlanConfirm: true },
    paseo,
  );
  await runner.waitForIdle(started.id);

  const ready = await runner.getRun(started.id);
  assert.ok(ready);
  assert.equal(ready.phase, "review", "preview error must NEVER block transition to review");
  assert.equal(ready.status, "ready", "preview error must NEVER turn status into failed");
  assert.equal(ready.preview?.status, "failed");
  assert.match(ready.preview?.note ?? "", /remote docker host unreachable/);

  const done = await runner.acceptRun(
    { runId: started.id, expectedRevision: ready.revision, mode: "keep-branch" },
    paseo,
  );
  assert.equal(done.phase, "done");
  assert.equal(done.status, "done");
});

test("pause followed immediately by resume while agent turn is still blocked does not deadlock", async (t) => {
  const dir = await makeTempDir(t);
  const store = new FactoryV2Store(join(dir, "v2.json"), join(dir, "v1.json"));
  const hostChecks = createFakeHostChecks();

  let releaseBlockedTurn!: () => void;
  let markTurn1Started!: () => void;
  const turn1Started = new Promise<void>((resolve) => {
    markTurn1Started = resolve;
  });
  const blockedTurn = new Promise<void>((resolve) => {
    releaseBlockedTurn = resolve;
  });

  let runner!: InstanceType<typeof FactoryV2Runner>;
  const { paseo, reloadedIds } = createFakePaseo(
    () => runner.getToolHandlers(),
    async ({ agentId, slot, turnNumber, handlers }) => {
      if (slot !== "planner") return;
      if (turnNumber === 1) {
        markTurn1Started();
        await blockedTurn;
        return { status: "idle" };
      }
      await handlers.onSubmitPlan(agentId, {
        summary: "Resumed cleanly without deadlock",
        steps: ["Step 1"],
        acceptance: ["Pass"],
        commands: ["npm test"],
        affectedAreas: [],
        questions: [],
      });
      return { status: "idle" };
    },
  );

  runner = new FactoryV2Runner({
    settings: async () => DEFAULT_FACTORY_V2_SETTINGS,
    store,
    hostChecks: hostChecks.manager,
    prepareInvestigation: makeFakePrepareInvestigation(dir),
    prepareWorktree: makeFakePrepareWorktree(dir),
    now: makeClock(),
  });
  t.after(async () => {
    releaseBlockedTurn();
    await runner.close();
  });

  const started = await runner.startRun(
    { projectId: "proj-1", requirement: "Pause and immediate resume race", skipPlanConfirm: false },
    paseo,
  );
  await turn1Started;
  let current = await runner.getRun(started.id);
  while (current && !current.activeAgentId) {
    await setImmediate();
    current = await runner.getRun(started.id);
  }
  assert.ok(current);

  const paused = await runner.controlRun(
    { runId: started.id, expectedRevision: current.revision, action: "pause", note: "brief hold" },
    paseo,
  );
  assert.equal(paused.status, "interrupted");
  assert.equal(reloadedIds.length >= 1, true);

  const resumed = await runner.controlRun(
    { runId: started.id, expectedRevision: paused.revision, action: "resume", note: "continue now" },
    paseo,
  );
  assert.equal(resumed.status, "running");

  await runner.waitForIdle();
  releaseBlockedTurn();

  const afterResume = await runner.getRun(started.id);
  assert.ok(afterResume);
  assert.equal(afterResume.phase, "prepare");
  assert.equal(afterResume.status, "needs_input");
  assert.equal(afterResume.plan?.summary, "Resumed cleanly without deadlock");
});

test("discardRun cleans up and cancels run, and deleteRuns skips running runs while deleting terminal ones", async (t) => {
  const dir = await makeTempDir(t);
  const store = new FactoryV2Store(join(dir, "v2.json"), join(dir, "v1.json"));
  const hostChecks = createFakeHostChecks();
  const discardedWorkspaces: string[] = [];

  let releaseSlow!: () => void;
  let markSlowStarted!: () => void;
  const slowStarted = new Promise<void>((resolve) => {
    markSlowStarted = resolve;
  });
  const slowGate = new Promise<void>((resolve) => {
    releaseSlow = resolve;
  });

  let runner!: InstanceType<typeof FactoryV2Runner>;
  const { paseo } = createFakePaseo(
    () => runner.getToolHandlers(),
    async () => {
      markSlowStarted();
      await slowGate;
      return { status: "idle" };
    },
  );

  runner = new FactoryV2Runner({
    settings: async () => DEFAULT_FACTORY_V2_SETTINGS,
    store,
    hostChecks: hostChecks.manager,
    prepareInvestigation: makeFakePrepareInvestigation(dir),
    prepareWorktree: makeFakePrepareWorktree(dir),
    discard: async (input) => {
      discardedWorkspaces.push(input.workspaceId);
      return { cleaned: true };
    },
    now: makeClock(),
  });
  t.after(async () => {
    releaseSlow();
    await runner.close();
  });

  const started = await runner.startRun(
    { projectId: "proj-1", requirement: "Discard me" },
    paseo,
  );
  await slowStarted;

  const skipRunning = await runner.deleteRuns({ runIds: [started.id, "non-existent"] });
  assert.deepEqual(skipRunning.deletedIds, []);
  assert.deepEqual(skipRunning.skippedIds, [started.id, "non-existent"]);

  const skipArchiveRunning = await runner.archiveRuns({ runIds: [started.id, "non-existent"], archived: true });
  assert.deepEqual(skipArchiveRunning.archivedIds, []);
  assert.deepEqual(skipArchiveRunning.skippedIds, [started.id, "non-existent"]);

  const runningNow = await runner.getRun(started.id);
  assert.ok(runningNow);
  const canceled = await runner.discardRun(
    { runId: started.id, expectedRevision: runningNow.revision, reason: "No longer needed" },
    paseo,
  );
  assert.equal(canceled.phase, "canceled");
  assert.equal(canceled.status, "canceled");
  assert.deepEqual(discardedWorkspaces, [], "non-isolated Stage 1 workspace must never be deleted/archived on discard");
  assert.equal(hostChecks.releasedRunIds.includes(started.id), true);

  const archivedRes = await runner.archiveRuns({ runIds: [started.id], archived: true });
  assert.deepEqual(archivedRes.archivedIds, [started.id]);
  assert.equal(archivedRes.runs.length, 1);
  assert.ok(archivedRes.runs[0]!.archivedAt);
  const reloadedStore = new FactoryV2Store(join(dir, "v2.json"), join(dir, "v1.json"));
  const persisted = await reloadedStore.load();
  assert.ok(persisted.find((item) => item.id === started.id)?.archivedAt);

  const duplicateArchive = await runner.archiveRuns({ runIds: [started.id], archived: true });
  assert.deepEqual(duplicateArchive.archivedIds, []);
  assert.deepEqual(duplicateArchive.skippedIds, [started.id]);

  const restoredRes = await runner.archiveRuns({ runIds: [started.id], archived: false });
  assert.deepEqual(restoredRes.archivedIds, [started.id]);
  assert.equal(restoredRes.runs[0]!.archivedAt, null);

  const deleted = await runner.deleteRuns({ runIds: [started.id] });
  assert.deepEqual(deleted.deletedIds, [started.id]);
  assert.equal(await runner.getRun(started.id), null);
  releaseSlow();
});

test("revisePlan loops back to planner with user feedback and real createFactoryV2Tools execution", async (t) => {
  const dir = await makeTempDir(t);
  const store = new FactoryV2Store(join(dir, "v2.json"), join(dir, "v1.json"));
  const hostChecks = createFakeHostChecks();

  let runner!: InstanceType<typeof FactoryV2Runner>;
  let planAttempt = 0;

  const { paseo, createdAgents, sentPrompts } = createFakePaseo(
    () => runner.getToolHandlers(),
    async ({ agentId, slot }) => {
      if (slot !== "planner") return;
      planAttempt += 1;
      const tools = createFactoryV2Tools(runner.getToolHandlers());
      const toolOutput = await tools.submitPlan.execute(
        {
          summary: planAttempt === 1 ? "Initial draft plan" : "Revised streaming plan",
          steps: [planAttempt === 1 ? "Buffer rows" : "Stream rows incrementally"],
          acceptance: ["Handles 100k rows cleanly"],
          commands: ["npm run check"],
          affectedAreas: ["src/export.ts"],
          questions: [],
        },
        { agent: { id: agentId }, cwd: join(dir, "wt"), workspaceId: "ws-proj-1" } as never,
      );
      assert.match(JSON.stringify(toolOutput), /needs_input/);
    },
  );

  runner = new FactoryV2Runner({
    settings: async () => DEFAULT_FACTORY_V2_SETTINGS,
    store,
    hostChecks: hostChecks.manager,
    prepareInvestigation: makeFakePrepareInvestigation(dir),
    prepareWorktree: makeFakePrepareWorktree(dir),
    now: makeClock(),
  });
  t.after(async () => {
    await runner.close();
  });

  const started = await runner.startRun(
    { projectId: "proj-1", requirement: "Export CSV", skipPlanConfirm: false },
    paseo,
  );
  await runner.waitForIdle(started.id);

  const draft = await runner.getRun(started.id);
  assert.ok(draft);
  assert.equal(draft.status, "needs_input");
  assert.equal(draft.plan?.summary, "Initial draft plan");

  await runner.revisePlan(
    { runId: started.id, expectedRevision: draft.revision, feedback: "Please stream rows instead of buffering" },
    paseo,
  );
  await runner.waitForIdle(started.id);

  const revised = await runner.getRun(started.id);
  assert.ok(revised);
  assert.equal(revised.status, "needs_input");
  assert.equal(revised.plan?.summary, "Revised streaming plan");
  assert.equal(createdAgents.filter((a) => a.slot === "planner").length, 1, "planner session should be reused");
  assert.match(sentPrompts[1]!.prompt, /Please stream rows instead of buffering/);
});

test("status=permission from waitForFinish waits cleanly without failing, and retry after Stage 1 failure reuses existing worktree", async (t) => {
  const dir = await makeTempDir(t);
  const store = new FactoryV2Store(join(dir, "v2.json"), join(dir, "v1.json"));
  const hostChecks = createFakeHostChecks();

  let prepareCalls = 0;
  let createCalls = 0;
  let waitCalls = 0;
  let runner!: InstanceType<typeof FactoryV2Runner>;

  const fakePaseo = {
    config: {
      get: async () => ({
        config: {
          agentProfiles: [
            {
              id: "prof-antigravity",
              name: "主管规划",
              provider: "antigravity",
              model: "gemini-4-neon",
              modeId: "plan",
            },
            {
              id: "prof-codex",
              name: "主程开发",
              provider: "codex",
              model: "gpt-5-codex",
              options: { plan_mode: true },
            },
          ],
        },
      }),
    },
    agents: {
      ref: () => ({
        id: "ag-perm",
        refresh: async () => ({
          agent: { id: "ag-perm", provider: "antigravity", model: "gemini-4-neon", status: "idle", archivedAt: null, lastError: null },
          pendingPermissions: [],
        }),
        send: async () => {},
        waitForFinish: async () => ({ status: "idle" }),
        reload: async () => null,
      }),
    },
    workspaces: {
      ref: () => ({
        agents: {
          create: async (options: { agentId: string; config: { modeId?: string; options?: Record<string, unknown> } }) => {
            createCalls += 1;
            assert.equal(options.config.modeId, "auto", "plan modeId must be overridden to auto");
            assert.equal(options.config.options, undefined, "antigravity must never receive bool plan_mode option");
            if (createCalls === 1) {
              throw new Error("transient startup failure");
            }
            return {
              id: options.agentId,
              refresh: async () => ({
                agent: { id: options.agentId, provider: "antigravity", model: "gemini-4-neon", status: "idle", archivedAt: null, lastError: null },
                pendingPermissions: [],
              }),
              send: async () => {},
              waitForFinish: async () => {
                waitCalls += 1;
                if (waitCalls === 1) {
                  return { status: "permission" };
                }
                await runner.getToolHandlers().onSubmitPlan(options.agentId, {
                  summary: "Recovered after permission and retry",
                  steps: ["Step 1"],
                  acceptance: ["Pass"],
                  commands: ["npm test"],
                  affectedAreas: [],
                  questions: [],
                });
                return { status: "idle" };
              },
              reload: async () => null,
            };
          },
        },
      }),
    },
  } as unknown as PaseoApi;

  const baseInvestigation = makeFakePrepareInvestigation(dir);
  const basePrepare = makeFakePrepareWorktree(dir);
  runner = new FactoryV2Runner({
    settings: async () => DEFAULT_FACTORY_V2_SETTINGS,
    store,
    hostChecks: hostChecks.manager,
    prepareInvestigation: async (input) => {
      prepareCalls += 1;
      return baseInvestigation(input);
    },
    prepareWorktree: async (input) => {
      prepareCalls += 1;
      return basePrepare(input);
    },
    now: makeClock(),
  });
  t.after(async () => {
    await runner.close();
  });

  const started = await runner.startRun(
    { projectId: "proj-1", requirement: "Handle permission and retry cleanly", skipPlanConfirm: false },
    fakePaseo,
  );
  await runner.waitForIdle(started.id);

  const failedRun = await runner.getRun(started.id);
  assert.ok(failedRun);
  assert.equal(failedRun.status, "failed");
  assert.equal(failedRun.activeAgentId, null);
  assert.equal(prepareCalls, 1);

  await runner.controlRun(
    { runId: started.id, expectedRevision: failedRun.revision, action: "retry" },
    fakePaseo,
  );
  await runner.waitForIdle(started.id);

  const recovered = await runner.getRun(started.id);
  assert.ok(recovered);
  assert.equal(recovered.status, "needs_input");
  assert.equal(recovered.plan?.summary, "Recovered after permission and retry");
  assert.equal(prepareCalls, 1, "retry must reuse existing worktree without recreating it");
  assert.equal(waitCalls, 2, "must loop back to waitForFinish after permission clears");
});

test("switching slot profile in settings spawns a fresh agent session on next dispatch instead of reusing old model", async (t) => {
  const dir = await makeTempDir(t);
  const store = new FactoryV2Store(join(dir, "v2.json"), join(dir, "v1.json"));
  const hostChecks = createFakeHostChecks();

  let runner!: InstanceType<typeof FactoryV2Runner>;
  let planCall = 0;

  const { paseo, createdAgents } = createFakePaseo(
    () => runner.getToolHandlers(),
    async ({ agentId, slot, handlers }) => {
      if (slot !== "planner") return;
      planCall += 1;
      await handlers.onSubmitPlan(agentId, {
        summary: `Plan v${planCall}`,
        steps: ["Step 1"],
        acceptance: ["Pass"],
        commands: ["npm test"],
        affectedAreas: [],
        questions: [],
      });
    },
  );

  runner = new FactoryV2Runner({
    settings: async () => DEFAULT_FACTORY_V2_SETTINGS,
    store,
    hostChecks: hostChecks.manager,
    prepareInvestigation: makeFakePrepareInvestigation(dir),
    prepareWorktree: makeFakePrepareWorktree(dir),
    now: makeClock(),
  });
  t.after(async () => {
    await runner.close();
  });

  const started = await runner.startRun(
    { projectId: "proj-1", requirement: "Model switch test", skipPlanConfirm: false },
    paseo,
  );
  await runner.waitForIdle(started.id);

  const afterFirst = await runner.getRun(started.id);
  assert.ok(afterFirst);
  assert.equal(createdAgents.length, 1);
  assert.equal(createdAgents[0]?.config.provider, "codex/gpt-5-codex");

  runner.updateSettings({
    ...DEFAULT_FACTORY_V2_SETTINGS,
    slotProfileIds: { planner: "prof-reviewer" },
  });

  await runner.revisePlan(
    { runId: started.id, expectedRevision: afterFirst.revision, feedback: "Re-plan with Claude" },
    paseo,
  );
  await runner.waitForIdle(started.id);

  assert.equal(createdAgents.length, 2, "must spawn fresh session when slot profile changes");
  assert.equal(createdAgents[1]?.config.provider, "claude/claude-opus-4");
});

test("emits live slot_started and check_started progress events across phases and flags unchecked reviews (#4/#9/#12)", async (t) => {
  const dir = await makeTempDir(t);
  const store = new FactoryV2Store(join(dir, "v2.json"), join(dir, "v1.json"));
  const hostChecks = createFakeHostChecks();

  let runner!: InstanceType<typeof FactoryV2Runner>;
  let reviewRound = 0;

  const { paseo } = createFakePaseo(
    () => runner.getToolHandlers(),
    async ({ agentId, slot, handlers }) => {
      if (slot === "planner") {
        await handlers.onSubmitPlan(agentId, {
          summary: "Plan with progress tracking",
          steps: ["Implement"],
          acceptance: ["Tests pass"],
          commands: ["npm run check"],
          affectedAreas: ["src/a.ts"],
          questions: [],
        });
        return;
      }
      if (slot === "builder") {
        if (reviewRound === 0) {
          await handlers.onRunChecks(agentId, { command: "npm run check" });
        }
        await handlers.onSubmitBuild(agentId, {
          summary: `Build round ${reviewRound}`,
          changedFiles: ["src/a.ts"],
          commitSha: "b".repeat(40),
        });
        return;
      }
      if (slot === "reviewer") {
        reviewRound += 1;
        if (reviewRound === 1) {
          await handlers.onSubmitReview(agentId, {
            verdict: "rework",
            summary: "Fix edge case",
            blockers: ["P1: missing edge check"],
            advisories: [],
            unverified: [],
            commitSha: "b".repeat(40),
          });
          return;
        }
        await handlers.onSubmitReview(agentId, {
          verdict: "approved",
          summary: "Looks clean",
          blockers: [],
          advisories: [],
          unverified: [],
          commitSha: "b".repeat(40),
        });
      }
    },
  );

  runner = new FactoryV2Runner({
    settings: async () => DEFAULT_FACTORY_V2_SETTINGS,
    store,
    hostChecks: hostChecks.manager,
    prepareInvestigation: makeFakePrepareInvestigation(dir),
    prepareWorktree: makeFakePrepareWorktree(dir),
    now: makeClock(),
  });
  t.after(async () => {
    await runner.close();
  });

  const started = await runner.startRun(
    { projectId: "proj-1", requirement: "Track live progress", skipPlanConfirm: true },
    paseo,
  );
  await runner.waitForIdle(started.id);

  const finished = await runner.getRun(started.id);
  assert.ok(finished);
  assert.equal(finished.phase, "review");
  const progressEvents = finished.events
    .filter((event) => event.kind === "slot_started" || event.kind === "check_started")
    .map((event) => `${event.kind}:${event.slot}:${event.detail}`);
  assert.deepEqual(progressEvents, [
    "slot_started:planner:正在了解项目",
    "slot_started:builder:正在实现改动",
    "check_started:host:正在运行验证检查：npm run check",
    "slot_started:reviewer:正在做独立复核",
    "slot_started:builder:正在实现返工改动（第 1 轮）",
    "slot_started:reviewer:正在做独立复核",
  ]);
  assert.deepEqual(finished.review?.unverified, [], "checked run must not have empty-check warning");

  let uncheckedRunner!: InstanceType<typeof FactoryV2Runner>;
  const uncheckedMock = createFakePaseo(
    () => uncheckedRunner.getToolHandlers(),
    async ({ agentId, slot, handlers }) => {
      if (slot === "planner") {
        await handlers.onSubmitPlan(agentId, {
          summary: "Unchecked plan",
          steps: ["Step 1"],
          acceptance: ["Check"],
          commands: [],
          affectedAreas: [],
          questions: [],
        });
      } else if (slot === "builder") {
        await handlers.onSubmitBuild(agentId, {
          summary: "Skipped checks",
          changedFiles: ["src/a.ts"],
          commitSha: "c".repeat(40),
        });
      } else if (slot === "reviewer") {
        await handlers.onSubmitReview(agentId, {
          verdict: "approved",
          summary: "Code looks ok",
          blockers: [],
          advisories: [],
          unverified: [],
          commitSha: "c".repeat(40),
        });
      }
    },
  );
  uncheckedRunner = new FactoryV2Runner({
    settings: async () => DEFAULT_FACTORY_V2_SETTINGS,
    store: new FactoryV2Store(join(dir, "v2-unchecked.json"), join(dir, "v1.json")),
    hostChecks: createFakeHostChecks().manager,
    prepareInvestigation: makeFakePrepareInvestigation(dir),
    prepareWorktree: makeFakePrepareWorktree(dir),
    now: makeClock(),
  });
  t.after(async () => {
    await uncheckedRunner.close();
  });

  const uncheckedStarted = await uncheckedRunner.startRun(
    { projectId: "proj-2", requirement: "No checks run", skipPlanConfirm: true },
    uncheckedMock.paseo,
  );
  await uncheckedRunner.waitForIdle(uncheckedStarted.id);
  const uncheckedFinal = await uncheckedRunner.getRun(uncheckedStarted.id);
  assert.ok(uncheckedFinal);
  assert.equal(uncheckedFinal.phase, "review");
  assert.equal(uncheckedFinal.checkRuns.length, 0);
  assert.deepEqual(uncheckedFinal.review?.unverified, [NO_CHECK_RUNS_UNVERIFIED_NOTE]);
});

test("permission wait emits permission_waiting progress and breaks cleanly on pause or discard without deadlock (#10)", async (t) => {
  const dir = await makeTempDir(t);
  const store = new FactoryV2Store(join(dir, "v2.json"), join(dir, "v1.json"));
  const hostChecks = createFakeHostChecks();

  let unsubscribedCount = 0;
  let permissionPending = true;
  let markWaiting!: () => void;
  let waitEntered = new Promise<void>((resolve) => {
    markWaiting = resolve;
  });

  let runner!: InstanceType<typeof FactoryV2Runner>;
  const makeAgentObj = (id: string) => ({
    id,
    refresh: async () => ({
      agent: {
        id,
        provider: "codex",
        model: "gpt-5-codex",
        status: "running",
        archivedAt: null,
        lastError: null,
        pendingPermissions: permissionPending ? [{ id: "perm-1", name: "shell", title: "Run npm test" }] : [],
      },
    }),
    send: async () => {},
    waitForFinish: async () => {
      if (permissionPending) return { status: "permission" };
      await runner.getToolHandlers().onSubmitPlan(id, {
        summary: "Resumed after permission pause",
        steps: ["Step 1"],
        acceptance: ["Pass"],
        commands: ["npm test"],
        affectedAreas: [],
        questions: [],
      });
      return { status: "idle" };
    },
    subscribe: () => {
      markWaiting();
      return () => {
        unsubscribedCount += 1;
      };
    },
    reload: async () => null,
  });

  const makePermissionPaseo = () =>
    ({
      config: {
        get: async () => ({
          config: { agentProfiles: makeFakeProfiles() },
        }),
      },
      agents: {
        ref: (id: string) => makeAgentObj(id),
      },
      workspaces: {
        ref: () => ({
          agents: {
            create: async (options: { agentId: string }) => makeAgentObj(options.agentId),
          },
        }),
      },
    }) as unknown as PaseoApi;

  const fakePaseo = makePermissionPaseo();
  runner = new FactoryV2Runner({
    settings: async () => DEFAULT_FACTORY_V2_SETTINGS,
    store,
    hostChecks: hostChecks.manager,
    prepareInvestigation: makeFakePrepareInvestigation(dir),
    prepareWorktree: makeFakePrepareWorktree(dir),
    discard: async () => ({ cleaned: true }),
    now: makeClock(),
  });
  t.after(async () => {
    await runner.close();
  });

  const started = await runner.startRun(
    { projectId: "proj-1", requirement: "Permission deadlock test" },
    fakePaseo,
  );
  await waitEntered;

  const whileWaiting = await runner.getRun(started.id);
  assert.ok(whileWaiting);
  const permEvent = whileWaiting.events.find((e) => e.kind === "permission_waiting");
  assert.ok(permEvent, "must emit permission_waiting progress event immediately");
  assert.match(permEvent.detail, /Run npm test/);

  const paused = await runner.controlRun(
    { runId: started.id, expectedRevision: whileWaiting.revision, action: "pause", note: "stop waiting" },
    fakePaseo,
  );
  assert.equal(paused.status, "interrupted");
  await runner.waitForIdle(started.id);
  assert.equal(unsubscribedCount >= 1, true, "pausing must abort and unsubscribe permission listener immediately");

  waitEntered = new Promise<void>((resolve) => {
    markWaiting = resolve;
  });
  await runner.controlRun(
    { runId: started.id, expectedRevision: paused.revision, action: "resume" },
    fakePaseo,
  );
  await waitEntered;

  const waitingAgain = await runner.getRun(started.id);
  assert.ok(waitingAgain);
  const canceled = await runner.discardRun(
    { runId: started.id, expectedRevision: waitingAgain.revision, reason: "abort stuck permission" },
    fakePaseo,
  );
  assert.equal(canceled.phase, "canceled");
  await runner.waitForIdle(started.id);
  assert.equal(unsubscribedCount >= 2, true, "discarding must cleanly break permission wait without deadlock");
  permissionPending = false;
});

test("propagates planNote/confirmedConstraints/planAnswers to builder and reviewer, keeps leadAgentId, and defers worktree until Stage 2 (#60)", async (t) => {
  const dir = await makeTempDir(t);
  const store = new FactoryV2Store(join(dir, "v2.json"), join(dir, "v1.json"));
  const hostChecks = createFakeHostChecks();

  let investigationCalls = 0;
  let worktreeCalls = 0;
  const baseInvestigation = makeFakePrepareInvestigation(dir);
  const baseWorktree = makeFakePrepareWorktree(dir);

  let runner!: InstanceType<typeof FactoryV2Runner>;
  const { paseo, sentPrompts } = createFakePaseo(
    () => runner.getToolHandlers(),
    async ({ agentId, slot, handlers }) => {
      if (slot === "planner") {
        await handlers.onSubmitPlan(agentId, {
          summary: "Refactor parser cleanly",
          steps: ["Update parser", "Add tests"],
          acceptance: ["All tests pass"],
          commands: ["npm run check"],
          affectedAreas: ["src/parser.ts"],
          executionKind: "git-code",
          questions: [
            {
              id: "q_confirmed",
              prompt: "Target output format?",
              options: ["JSON", "YAML"],
              recommended: "JSON",
            },
            {
              id: "q_unanswered",
              prompt: "Include debug field?",
              options: ["No", "Yes"],
              recommended: "No",
            },
          ],
        });
        return;
      }
      if (slot === "builder") {
        await handlers.onRunChecks(agentId, { command: "npm run check" });
        await handlers.onSubmitBuild(agentId, {
          summary: "Refactored parser",
          changedFiles: ["src/parser.ts"],
          commitSha: "b".repeat(40),
        });
        return;
      }
      if (slot === "reviewer") {
        await handlers.onSubmitReview(agentId, {
          verdict: "approved",
          summary: "Verified constraints",
          blockers: [],
          advisories: [],
          unverified: [],
          commitSha: "b".repeat(40),
        });
      }
    },
  );

  runner = new FactoryV2Runner({
    settings: async () => DEFAULT_FACTORY_V2_SETTINGS,
    store,
    hostChecks: hostChecks.manager,
    prepareInvestigation: async (input) => {
      investigationCalls += 1;
      return baseInvestigation(input);
    },
    prepareWorktree: async (input) => {
      worktreeCalls += 1;
      return baseWorktree(input);
    },
    now: makeClock(),
  });
  t.after(async () => {
    await runner.close();
  });

  const started = await runner.startRun(
    { projectId: "proj-1", requirement: "Refactor parser" },
    paseo,
  );
  await runner.waitForIdle(started.id);

  assert.equal(investigationCalls, 1);
  assert.equal(worktreeCalls, 0, "git-code run must defer prepareProjectWorktree until approvePlan -> build");

  const atStage1 = await runner.getRun(started.id);
  assert.ok(atStage1);
  assert.equal(atStage1.phase, "prepare");
  assert.equal(atStage1.status, "needs_input");
  assert.equal(atStage1.worktreeIsolated, false);
  assert.ok(atStage1.leadAgentId, "leadAgentId must remain non-null at prepare/needs_input");
  const leadId = atStage1.leadAgentId;

  await runner.approvePlan(
    {
      runId: started.id,
      expectedRevision: atStage1.revision,
      answers: { q_confirmed: "YAML" },
      note: "Do not alter public CLI flags",
    },
    paseo,
  );
  await runner.waitForIdle(started.id);

  assert.equal(worktreeCalls, 1, "prepareProjectWorktree must run once when entering build for git-code");

  const atStage3 = await runner.getRun(started.id);
  assert.ok(atStage3);
  assert.equal(atStage3.phase, "review");
  assert.equal(atStage3.status, "ready");
  assert.equal(atStage3.worktreeIsolated, true);
  assert.equal(atStage3.branch, "factory/demo-task-1");
  assert.equal(atStage3.leadAgentId, leadId, "leadAgentId must remain non-null at review/ready");
  assert.equal(atStage3.planNote, "Do not alter public CLI flags");
  assert.equal(atStage3.confirmedConstraints.includes("Do not alter public CLI flags"), true);
  assert.equal(atStage3.confirmedConstraints.includes("Target output format?：YAML"), true);

  const builderPrompt = sentPrompts.find((entry) => entry.slot === "builder")?.prompt ?? "";
  const reviewerPrompt = sentPrompts.find((entry) => entry.slot === "reviewer")?.prompt ?? "";
  for (const [label, prompt] of [["builder", builderPrompt], ["reviewer", reviewerPrompt]] as const) {
    assert.match(prompt, /Do not alter public CLI flags/, `${label} prompt must include planNote`);
    assert.match(prompt, /Target output format\?：YAML/, `${label} prompt must include explicit answer`);
    assert.doesNotMatch(
      prompt,
      /Include debug field\?.*No/,
      `${label} prompt must NEVER fabricate unconfirmed recommended answer as user decision`,
    );
  }
});

test("ops-local non-Git run never creates worktree, completes via complete-report, and discard never deletes user workspace (#60)", async (t) => {
  const dir = await makeTempDir(t);
  const store = new FactoryV2Store(join(dir, "v2.json"), join(dir, "v1.json"));
  const hostChecks = createFakeHostChecks();

  let worktreeCalls = 0;
  let discardCalls = 0;
  const baseInvestigation = makeFakePrepareInvestigation(dir, { isGitRepo: false });

  let runner!: InstanceType<typeof FactoryV2Runner>;
  const { paseo } = createFakePaseo(
    () => runner.getToolHandlers(),
    async ({ agentId, slot, handlers }) => {
      if (slot === "planner") {
        await handlers.onSubmitPlan(agentId, {
          summary: "Audit server config",
          steps: ["Inspect config", "Summarize findings"],
          acceptance: ["Report verified"],
          commands: [],
          affectedAreas: ["config/"],
          executionKind: "ops-local",
          questions: [],
        });
        return;
      }
      if (slot === "builder") {
        await handlers.onSubmitBuild(agentId, {
          summary: "Audited server config",
          changedFiles: [],
          commitSha: null,
        });
        return;
      }
      if (slot === "reviewer") {
        await handlers.onSubmitReview(agentId, {
          verdict: "approved",
          summary: "Report complete",
          blockers: [],
          advisories: [],
          unverified: [],
          commitSha: null,
        });
      }
    },
  );

  runner = new FactoryV2Runner({
    settings: async () => DEFAULT_FACTORY_V2_SETTINGS,
    store,
    hostChecks: hostChecks.manager,
    prepareInvestigation: baseInvestigation,
    prepareWorktree: async (input) => {
      worktreeCalls += 1;
      return makeFakePrepareWorktree(dir)(input);
    },
    discard: async () => {
      discardCalls += 1;
      return { cleaned: true };
    },
    now: makeClock(),
  });
  t.after(async () => {
    await runner.close();
  });

  const started = await runner.startRun(
    { projectId: "proj-ops", requirement: "Audit local ops directory", skipPlanConfirm: true },
    paseo,
  );
  await runner.waitForIdle(started.id);

  assert.equal(worktreeCalls, 0, "ops-local run must NEVER call prepareWorktree");
  const ready = await runner.getRun(started.id);
  assert.ok(ready);
  assert.equal(ready.executionKind, "ops-local");
  assert.equal(ready.worktreeIsolated, false);
  assert.equal(ready.branch, null);
  assert.equal(ready.phase, "review");
  assert.equal(ready.status, "ready");

  const diff = await runner.getDiff({ runId: started.id });
  assert.deepEqual(diff.files, []);
  assert.equal(diff.patch, "");

  const done = await runner.acceptRun(
    { runId: started.id, expectedRevision: ready.revision, mode: "complete-report", note: "Archived cleanly" },
    paseo,
  );
  assert.equal(done.phase, "done");
  assert.equal(done.delivery?.mode, "complete-report");
  assert.equal(done.delivery?.worktreeCleaned, false);
  assert.equal(discardCalls, 0);

  const startedToDiscard = await runner.startRun(
    { projectId: "proj-ops-2", requirement: "Cancel ops run", skipPlanConfirm: true },
    paseo,
  );
  await runner.waitForIdle(startedToDiscard.id);
  const ready2 = await runner.getRun(startedToDiscard.id);
  assert.ok(ready2);
  const canceled = await runner.discardRun(
    { runId: startedToDiscard.id, expectedRevision: ready2.revision, cleanupWorktree: true },
    paseo,
  );
  assert.equal(canceled.phase, "canceled");
  assert.equal(discardCalls, 0, "discardRun on non-isolated ops-local run must NEVER archive/delete user workspace");
});

test("blocked review refuses merge-local unless allowBlockedAccept=true, and discardRun cleans isolated Stage 2 worktree (#60)", async (t) => {
  const dir = await makeTempDir(t);
  const store = new FactoryV2Store(join(dir, "v2.json"), join(dir, "v1.json"));
  const hostChecks = createFakeHostChecks();

  const discardedWorkspaces: string[] = [];
  const deliveredModes: string[] = [];
  let runner!: InstanceType<typeof FactoryV2Runner>;

  const { paseo } = createFakePaseo(
    () => runner.getToolHandlers(),
    async ({ agentId, slot, handlers }) => {
      if (slot === "planner") {
        await handlers.onSubmitPlan(agentId, {
          summary: "Risky refactor",
          steps: ["Refactor"],
          acceptance: ["Tests pass"],
          commands: ["npm test"],
          affectedAreas: ["src/core.ts"],
          executionKind: "git-code",
          questions: [],
        });
        return;
      }
      if (slot === "builder") {
        await handlers.onSubmitBuild(agentId, {
          summary: "Attempted refactor",
          changedFiles: ["src/core.ts"],
          commitSha: "b".repeat(40),
        });
        return;
      }
      if (slot === "reviewer") {
        await handlers.onSubmitReview(agentId, {
          verdict: "rework",
          summary: "Unresolved P0 blocker",
          blockers: ["P0: regression in auth guard"],
          advisories: [],
          unverified: [],
          commitSha: "b".repeat(40),
        });
      }
    },
  );

  runner = new FactoryV2Runner({
    settings: async () => DEFAULT_FACTORY_V2_SETTINGS,
    store,
    hostChecks: hostChecks.manager,
    prepareInvestigation: makeFakePrepareInvestigation(dir),
    prepareWorktree: makeFakePrepareWorktree(dir),
    deliver: async (input): Promise<FactoryV2Delivery> => {
      deliveredModes.push(input.mode);
      return {
        mode: input.mode,
        targetBranch: "main",
        prUrl: null,
        commitSha: "b".repeat(40),
        worktreeCleaned: false,
        summary: "Merged with explicit override",
        at: "2026-04-01T12:00:00.000Z",
      };
    },
    discard: async (input) => {
      discardedWorkspaces.push(input.workspaceId);
      return { cleaned: true };
    },
    now: makeClock(),
  });
  t.after(async () => {
    await runner.close();
  });

  const started = await runner.startRun(
    { projectId: "proj-1", requirement: "Blocked merge guard", skipPlanConfirm: true },
    paseo,
  );
  await runner.waitForIdle(started.id);

  const blocked = await runner.getRun(started.id);
  assert.ok(blocked);
  assert.equal(blocked.phase, "review");
  assert.equal(blocked.status, "ready");
  assert.equal(blocked.worktreeIsolated, true);
  assert.equal(blocked.review?.blockers.length, 1);

  await assert.rejects(
    () =>
      runner.acceptRun(
        { runId: started.id, expectedRevision: blocked.revision, mode: "merge-local" },
        paseo,
      ),
    /未解决阻断问题/,
  );
  assert.deepEqual(deliveredModes, [], "deliver must not run when blocked accept lacks allowBlockedAccept");

  const forced = await runner.acceptRun(
    {
      runId: started.id,
      expectedRevision: blocked.revision,
      mode: "merge-local",
      allowBlockedAccept: true,
    },
    paseo,
  );
  assert.equal(forced.phase, "done");
  assert.deepEqual(deliveredModes, ["merge-local"]);

  const started2 = await runner.startRun(
    { projectId: "proj-2", requirement: "Discard isolated worktree", skipPlanConfirm: true },
    paseo,
  );
  await runner.waitForIdle(started2.id);
  const isolatedReady = await runner.getRun(started2.id);
  assert.ok(isolatedReady);
  assert.equal(isolatedReady.worktreeIsolated, true);
  await runner.discardRun(
    { runId: started2.id, expectedRevision: isolatedReady.revision, cleanupWorktree: true },
    paseo,
  );
  assert.deepEqual(discardedWorkspaces, ["ws-proj-2"], "isolated Stage 2 worktree should be cleaned on discard");
});

test("default startRun skips static plan card when questions are empty, pauses when questions exist, and populates diffStats", async (t) => {
  const dir = await makeTempDir(t);
  const store = new FactoryV2Store(join(dir, "v2.json"), join(dir, "v1.json"));
  const hostChecks = createFakeHostChecks({
    collectWorktreeDiff: async ({ baseSha }) => ({
      branch: "factory/direct-1",
      baseSha: baseSha ?? null,
      stat: " 2 files changed, 84 insertions(+), 12 deletions(-)",
      files: [
        { path: "client/factory-v2/screen.tsx", status: "M", insertions: 50, deletions: 12 },
        { path: "client/factory-v2/artifact-bench.tsx", status: "A", insertions: 34, deletions: 0 },
      ],
      patch: "+export const ok = true;\n",
      truncated: false,
    }),
  });

  let runner!: InstanceType<typeof FactoryV2Runner>;
  let askQuestion = false;

  const { paseo } = createFakePaseo(
    () => runner.getToolHandlers(),
    async ({ agentId, slot, handlers }) => {
      if (slot === "planner") {
        await handlers.onSubmitPlan(agentId, {
          summary: "Direct execution plan",
          steps: ["Implement Kanban and Artifact Bench"],
          acceptance: ["Checks pass"],
          commands: ["npm test"],
          affectedAreas: ["client/factory-v2/screen.tsx"],
          questions: askQuestion
            ? [{ id: "q1", prompt: "是否迁移现有数据库？", options: ["保留现有库", "迁到新库"], recommended: "保留现有库" }]
            : [],
        });
      } else if (slot === "builder") {
        await handlers.onRunChecks(agentId, { command: "npm test", withPreview: false });
        await handlers.onSubmitBuild(agentId, {
          summary: "Built Kanban and Artifact Bench",
          changedFiles: ["client/factory-v2/screen.tsx", "client/factory-v2/artifact-bench.tsx"],
          commitSha: "c".repeat(40),
        });
      } else if (slot === "reviewer") {
        await handlers.onSubmitReview(agentId, {
          verdict: "approved",
          summary: "Looks solid",
          blockers: [],
          advisories: [],
          unverified: [],
          commitSha: "c".repeat(40),
        });
      }
    },
  );

  runner = new FactoryV2Runner({
    settings: async () => DEFAULT_FACTORY_V2_SETTINGS,
    store,
    hostChecks: hostChecks.manager,
    prepareInvestigation: makeFakePrepareInvestigation(dir),
    prepareWorktree: makeFakePrepareWorktree(dir),
    now: makeClock(),
  });
  t.after(async () => {
    await runner.close();
  });

  const direct = await runner.startRun(
    { projectId: "proj-1", requirement: "Build zero-paragraph bench" },
    paseo,
  );
  assert.equal(direct.skipPlanConfirm, true, "default startRun should skip Stage 1 static plan confirmation");
  await runner.waitForIdle(direct.id);

  const ready = await runner.getRun(direct.id);
  assert.ok(ready);
  assert.equal(ready.phase, "review");
  assert.equal(ready.status, "ready");
  assert.equal(ready.diffStats?.fileCount, 2);
  assert.equal(ready.diffStats?.insertions, 84);
  assert.equal(ready.diffStats?.deletions, 12);
  assert.equal(ready.diffStats?.files.length, 2);

  askQuestion = true;
  const withQuestion = await runner.startRun(
    { projectId: "proj-2", requirement: "Ambiguous migration task" },
    paseo,
  );
  await runner.waitForIdle(withQuestion.id);

  const paused = await runner.getRun(withQuestion.id);
  assert.ok(paused);
  assert.equal(paused.phase, "prepare");
  assert.equal(paused.status, "needs_input", "planner questions must still pause for user input even when skipPlanConfirm=true");
});

test("Preview and Staging Docker environments bind separately, propagate to prompts, and deployStaging only publishes stable runs", async (t) => {
  const dir = await makeTempDir(t);
  const store = new FactoryV2Store(join(dir, "v2.json"), join(dir, "v1.json"));
  const deployedStagingIds: string[] = [];
  const hostChecks = createFakeHostChecks();
  (hostChecks.manager as unknown as {
    deployStagingEnvironment: (opts: { runId: string; cwd: string; stagingEnv: { id: string; name: string } }) => Promise<FactoryV2Preview>;
  }).deployStagingEnvironment = async (opts) => {
    deployedStagingIds.push(opts.stagingEnv.id);
    return {
      status: "ready",
      source: "remote-docker",
      url: "https://staging.example.local",
      note: `Staging（${opts.stagingEnv.name}）已发布就绪`,
      updatedAt: "2026-12-17T04:10:00.000Z",
    };
  };

  let runner!: InstanceType<typeof FactoryV2Runner>;
  const { paseo, sentPrompts } = createFakePaseo(
    () => runner.getToolHandlers(),
    async ({ agentId, slot, handlers }) => {
      if (slot === "planner") {
        await handlers.onSubmitPlan(agentId, {
          summary: "Verify on zy-preview without touching zy-staging",
          steps: ["Sync and verify on zy-preview"],
          acceptance: ["Healthcheck returns 204"],
          commands: ["npm test"],
          affectedAreas: ["compose.yaml"],
          questions: [],
        });
      } else if (slot === "builder") {
        await handlers.onRunChecks(agentId, { command: "npm test", withPreview: false });
        await handlers.onSubmitBuild(agentId, {
          summary: "Verified on zy-preview",
          changedFiles: ["compose.yaml"],
          commitSha: "d".repeat(40),
        });
      } else if (slot === "reviewer") {
        await handlers.onSubmitReview(agentId, {
          verdict: "approved",
          summary: "Ready for staging release",
          blockers: [],
          advisories: [],
          unverified: [],
          commitSha: "d".repeat(40),
        });
      }
    },
  );

  runner = new FactoryV2Runner({
    settings: async () => ({
      ...DEFAULT_FACTORY_V2_SETTINGS,
      dockerEnvironments: [
        {
          id: "zy-preview",
          name: "zy-preview-vm",
          role: "preview",
          mode: "ssh",
          sshHost: "uc-preview-vm",
          baseDir: "/srv/zy-preview",
          previewDomain: "preview.example.local",
          composeFile: "compose.yaml",
          networkName: "nginx-proxy-manager",
          notes: "开发实时预览",
          ttlMinutes: 120,
        },
        {
          id: "zy-staging",
          name: "zy-staging-vm",
          role: "staging",
          mode: "ssh",
          sshHost: "uc-staging-vm",
          baseDir: "/srv/zy-staging",
          previewDomain: "staging.example.local",
          composeFile: "compose.yaml",
          networkName: "nginx-proxy-manager",
          notes: "对外稳定测试环境",
          ttlMinutes: 240,
        },
      ],
    }),
    store,
    hostChecks: hostChecks.manager,
    prepareInvestigation: makeFakePrepareInvestigation(dir),
    prepareWorktree: makeFakePrepareWorktree(dir),
    now: makeClock(),
  });
  t.after(async () => {
    await runner.close();
  });

  const started = await runner.startRun(
    {
      projectId: "proj-1",
      requirement: "Ship verified feature",
      previewEnvId: "zy-preview",
      stagingEnvId: "zy-staging",
    },
    paseo,
  );
  assert.equal(started.previewEnvId, "zy-preview");
  assert.equal(started.previewEnvName, "zy-preview-vm");
  assert.equal(started.stagingEnvId, "zy-staging");
  assert.equal(started.stagingEnvName, "zy-staging-vm");
  await runner.waitForIdle(started.id);

  assert.equal(sentPrompts.length, 3);
  for (const sent of sentPrompts) {
    assert.match(sent.prompt, /zy-preview-vm/);
    assert.match(sent.prompt, /uc-preview-vm/);
    assert.match(sent.prompt, /zy-staging-vm/);
    assert.match(sent.prompt, /开发\/返工阶段严禁覆盖此环境/);
  }
  assert.deepEqual(deployedStagingIds, [], "Staging must never be auto-deployed during dev/review");

  const deployed = await runner.deployStaging({ runId: started.id });
  assert.deepEqual(deployedStagingIds, ["zy-staging"]);
  assert.equal(deployed.deployment.status, "ready");
  assert.equal(deployed.deployment.url, "https://staging.example.local");
  assert.equal(deployed.run.stagingDeployment?.url, "https://staging.example.local");
});

test("headless Autopilot launched from chat skips Stage 1, auto-reworks on CI failure, auto-merges PR, runs 4-way cleanup, and notifies lead chat", async (t) => {
  const dir = await makeTempDir(t);
  const store = new FactoryV2Store(join(dir, "v2.json"), join(dir, "v1.json"));
  const hostChecks = createFakeHostChecks();
  const leadMessages: string[] = [];
  const prOpenCalls: number[] = [];
  let ciAttempts = 0;
  let mergeCalls = 0;
  let builderAttempts = 0;
  let reviewerAttempts = 0;

  let runner!: InstanceType<typeof FactoryV2Runner>;
  const { paseo, createdAgents } = createFakePaseo(
    () => runner.getToolHandlers(),
    async ({ agentId, slot, handlers }) => {
      if (slot === "builder") {
        builderAttempts += 1;
        await handlers.onRunChecks(agentId, { command: "npm test", withPreview: true });
        await handlers.onSubmitBuild(agentId, {
          summary: `Autopilot build #${builderAttempts}`,
          changedFiles: ["src/health.ts"],
          commitSha: builderAttempts === 1 ? "1".repeat(40) : "2".repeat(40),
        });
        return;
      }
      if (slot === "reviewer") {
        reviewerAttempts += 1;
        await handlers.onSubmitReview(agentId, {
          verdict: "approved",
          summary: `Review pass #${reviewerAttempts}`,
          blockers: [],
          advisories: [],
          unverified: [],
          commitSha: builderAttempts === 1 ? "1".repeat(40) : "2".repeat(40),
        });
      }
    },
  );

  const originalRef = paseo.agents.ref.bind(paseo.agents);
  (paseo.agents as unknown as { ref: (id: string) => unknown }).ref = (agentId: string) => {
    if (agentId === "lead-chat-user-1") {
      return {
        id: agentId,
        refresh: async () => ({ agent: { id: agentId, status: "idle", archivedAt: null } }),
        send: async (msg: string) => {
          leadMessages.push(msg);
        },
        waitForFinish: async () => ({ status: "idle" }),
        reload: async () => null,
      };
    }
    return originalRef(agentId);
  };

  runner = new FactoryV2Runner({
    settings: async () => ({
      ...DEFAULT_FACTORY_V2_SETTINGS,
      autoMergePr: true,
      prMergeMethod: "squash",
      deleteRemoteBranchOnMerge: true,
      cleanupWorktreeOnFinish: true,
      releasePreviewOnFinish: true,
      dockerEnvironments: [
        {
          id: "zy-staging",
          name: "zy-staging-vm",
          role: "staging",
          mode: "ssh",
          sshHost: "uc-staging",
          baseDir: "/srv/zy-staging",
          composeFile: "",
          networkName: "",
          previewDomain: "staging.example.local",
          notes: "",
          ttlMinutes: 120,
        },
      ],
    }),
    store,
    hostChecks: hostChecks.manager,
    prepareInvestigation: makeFakePrepareInvestigation(dir),
    prepareWorktree: makeFakePrepareWorktree(dir),
    openOrUpdatePr: async ({ run }) => {
      prOpenCalls.push(prOpenCalls.length + 1);
      return {
        platform: "github",
        prUrl: "https://github.com/org/repo/pull/88",
        prNumber: 88,
        branch: run.branch ?? "factory/autopilot-health",
        commitSha: run.build?.commitSha ?? "2".repeat(40),
      };
    },
    checkPrCiStatus: async () => {
      ciAttempts += 1;
      if (ciAttempts === 1) {
        return {
          state: "failed",
          passedCount: 1,
          failedChecks: ["ci-lint"],
          pendingChecks: [],
          summary: "CI 失败（ci-lint）",
        };
      }
      return {
        state: "passed",
        passedCount: 2,
        failedChecks: [],
        pendingChecks: [],
        summary: "CI 全部通过（2 项）",
      };
    },
    mergePrAndCleanup: async (input) => {
      mergeCalls += 1;
      assert.equal(input.platform, "github");
      assert.equal(input.prNumber, 88);
      assert.equal(input.mergeMethod, "squash");
      assert.equal(input.deleteRemoteBranch, true);
      assert.equal(input.cleanupWorktree, true);
      assert.equal(input.releasePreview, true);
      await input.onReleasePreview?.();
      return {
        mode: "push-pr",
        targetBranch: "main",
        prUrl: input.prUrl,
        prPlatform: "github",
        prNumber: 88,
        commitSha: "2".repeat(40),
        merged: true,
        remoteBranchDeleted: true,
        worktreeCleaned: true,
        workspaceArchived: true,
        previewReleased: true,
        summary: "已自动合并 PR #88（已删远程分支 · 已清本地 Worktree 与临时分支 · 已归档临时工作区 · 已释放 Preview 容器）",
        at: "2026-12-17T05:30:00.000Z",
      };
    },
    ciPollIntervalMs: 5,
    ciPollMaxAttempts: 3,
    now: makeClock(),
  });
  t.after(async () => {
    await runner.close();
  });

  const autopilotHandlers = runner.getToolHandlers().autopilot;
  assert.ok(autopilotHandlers, "Runner must expose chat-level autopilot tool handlers");

  const launched = await autopilotHandlers.onLaunchAutopilot(
    {
      sourceAgentId: "lead-chat-user-1",
      workspaceId: "ws-user-chat",
      title: "Add /healthz endpoint",
      requirement: "Add health check route and tests",
      approvedPlan: {
        summary: "Implement /healthz with unit test",
        executionKind: "git-code",
        steps: ["Add /healthz route", "Add unit tests"],
        acceptance: ["GET /healthz returns 200", "CI passes"],
        commands: ["npm test"],
        affectedAreas: ["src/health.ts"],
        questions: [],
      },
      autoMergePr: true,
    },
    paseo,
  );
  assert.equal(launched.phase, "build", "Approved plan from chat must skip Stage 1 and enter build immediately");
  assert.equal(launched.autopilot, true);
  assert.equal(launched.autoMergePr, true);
  assert.equal(launched.leadAgentId, "lead-chat-user-1");

  await runner.waitForIdle(launched.id);
  await new Promise((resolve) => setTimeout(resolve, 15));

  const finished = await runner.getRun(launched.id);
  assert.ok(finished);
  assert.equal(finished.phase, "done");
  assert.equal(finished.status, "done");
  assert.equal(createdAgents.filter((a) => a.slot === "planner").length, 0, "Planner must NEVER run when chat already approved plan");
  assert.equal(builderAttempts, 2, "Builder must run once initially + once for CI auto-rework");
  assert.equal(reviewerAttempts, 2, "Reviewer must verify both initial build and CI fix");
  assert.equal(prOpenCalls.length, 2);
  assert.equal(ciAttempts, 2);
  assert.equal(mergeCalls, 1);
  assert.equal(finished.delivery?.merged, true);
  assert.equal(finished.delivery?.prNumber, 88);
  assert.equal(finished.delivery?.remoteBranchDeleted, true);
  assert.equal(finished.delivery?.worktreeCleaned, true);
  assert.equal(finished.delivery?.workspaceArchived, true);
  assert.equal(finished.delivery?.previewReleased, true);
  assert.equal(leadMessages.length, 1, "Original user chat must receive completion receipt");
  assert.match(leadMessages[0]!, /全自动交付完成/);
  assert.match(leadMessages[0]!, /https:\/\/github\.com\/org\/repo\/pull\/88/);
  assert.match(leadMessages[0]!, /factory_deploy_staging/);
});

test("getSessionDetail normalizes Paseo timeline entries, enforces run ownership, and degrades gracefully on fetch failure", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "factory-v2-session-detail-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const store = new FactoryV2Store(join(dir, "v2.json"), join(dir, "v1.json"));
  const run = FactoryRunV2Schema.parse({
    id: "run-sess-1",
    revision: 4,
    projectId: "proj-1",
    projectName: "sample-api",
    workspaceId: "ws-sess-1",
    workspaceName: "ws-sess-1",
    cwd: dir,
    branch: "factory/sess-1",
    baseSha: "a".repeat(40),
    title: "双 VM 环境迁移",
    requirement: "迁移到 preview 和 staging",
    phase: "review",
    status: "ready",
    slotAgentIds: {
      planner: "ag-plan-1",
      builder: "ag-build-1",
      reviewer: "ag-rev-1",
    },
    leadAgentId: "ag-build-1",
    createdAt: "2026-12-17T04:00:00.000Z",
    updatedAt: "2026-12-17T05:00:00.000Z",
  });
  await store.save([run]);

  const runner = new FactoryV2Runner({
    settings: async () => DEFAULT_FACTORY_V2_SETTINGS,
    store,
    hostChecks: createFakeHostChecks().manager,
    prepareInvestigation: makeFakePrepareInvestigation(dir),
    prepareWorktree: makeFakePrepareWorktree(dir),
    now: makeClock(),
  });
  t.after(async () => {
    await runner.close();
  });

  const fakePaseo = {
    agents: {
      ref(agentId: string) {
        return {
          async refresh() {
            if (agentId === "ag-foreign") {
              return { agent: { id: "ag-foreign", workspaceId: "ws-other", labels: {} } };
            }
            return { agent: { id: agentId, workspaceId: "ws-sess-1", labels: {} } };
          },
          timeline: {
            async refetch() {
              if (agentId === "ag-rev-1") {
                throw new Error("daemon offline");
              }
              return {
                agent: {
                  id: agentId,
                  status: "idle",
                  provider: "codex",
                  model: "gpt-6.3-astra",
                  title: "编码｜双 VM 迁移",
                  updatedAt: "2026-12-17T05:00:00.000Z",
                  lastActivityAt: "2026-12-17T05:00:00.000Z",
                  requiresAttention: false,
                  attentionReason: null,
                  lastError: null,
                },
                hasOlder: true,
                error: null,
                entries: [
                  {
                    seqStart: 1,
                    timestamp: "2026-12-17T04:10:00.000Z",
                    item: { type: "reasoning", text: "hidden internal reasoning" },
                  },
                  {
                    seqStart: 2,
                    timestamp: "2026-12-17T04:12:00.000Z",
                    item: {
                      type: "tool_call",
                      callId: "c1",
                      name: "shell",
                      status: "completed",
                      error: null,
                      detail: { type: "shell", command: "docker compose ps", output: "backend Up", exitCode: 0 },
                    },
                  },
                  {
                    seqStart: 3,
                    timestamp: "2026-12-17T04:13:00.000Z",
                    item: {
                      type: "tool_call",
                      callId: "c2",
                      name: "edit",
                      status: "completed",
                      error: null,
                      detail: { type: "edit", filePath: ".env.development.local", unifiedDiff: "+DEV_INSTANCE=preview" },
                    },
                  },
                  {
                    seqStart: 4,
                    timestamp: "2026-12-17T04:15:00.000Z",
                    item: {
                      type: "todo",
                      items: [
                        { text: "部署 preview-host", completed: true },
                        { text: "验证健康探针", completed: false, status: "in_progress" },
                      ],
                    },
                  },
                  {
                    seqStart: 5,
                    timestamp: "2026-12-17T04:16:00.000Z",
                    item: { type: "assistant_message", text: "双 VM 已完成部署并通过健康探活。" },
                  },
                ],
              };
            },
          },
        };
      },
    },
  } as unknown as PaseoApi;

  const detail = await runner.getSessionDetail(
    { runId: "run-sess-1", agentId: "ag-build-1", limit: 40 },
    fakePaseo,
  );
  assert.equal(detail.slot, "builder");
  assert.equal(detail.model, "gpt-6.3-astra");
  assert.equal(detail.hasOlder, true);
  assert.equal(detail.entries.length, 4, "reasoning must be filtered out while shell/edit/todo/assistant stay");
  assert.equal(detail.stats.shellCommands, 1);
  assert.equal(detail.stats.fileEdits, 1);
  assert.equal(detail.stats.assistantMessages, 1);
  assert.equal(detail.stats.toolCalls, 2);
  assert.equal(detail.entries[0]!.kind, "shell");
  assert.equal(detail.entries[0]!.exitCode, 0);
  assert.equal(detail.entries[1]!.filePath, ".env.development.local");

  await assert.rejects(
    () => runner.getSessionDetail({ runId: "run-sess-1", agentId: "ag-foreign" }, fakePaseo),
    /不属于当前软件工厂任务/,
  );

  const degraded = await runner.getSessionDetail(
    { runId: "run-sess-1", agentId: "ag-rev-1" },
    fakePaseo,
  );
  assert.equal(degraded.slot, "reviewer");
  assert.equal(degraded.entries.length, 0);
  assert.equal(degraded.error, "daemon offline");
});
