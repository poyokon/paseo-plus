import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setImmediate, setTimeout as delay } from "node:timers/promises";
import { registerLocalTs } from "../../test-support/local-ts.mjs";
import type {
  FactoryCheckRun,
  FactoryDiff,
  FactoryPreview,
  FactoryRun,
  FactorySettings,
  FactorySlot,
  FactorySnapshot,
} from "../../shared/factory";
import type { HostChecksManager } from "./host-checks";
import type { PaseoApi } from "./profiles";
import type { FactoryToolHandlers, SlotToolCaller } from "./tools";
import type { PreparedInvestigationWorkspace, PreparedProjectWorktree } from "./workspace-prep";

const loader = registerLocalTs();

const {
  DEFAULT_FACTORY_SETTINGS,
  FACTORY_RUN_LABEL,
  FACTORY_SHARD_LABEL,
  FACTORY_SLOT_LABEL,
  FactoryRunSchema,
} = await import("../../shared/factory");
const { FactoryRunner: ProductionRunner } = await import("./runner");
const { FactoryStore } = await import("./store");
const { createRun, recordBuild, initParallelReviewShards, startReviewShard, recordReviewShard } = await import("./state-machine");
loader.deregister();

class TestFactoryRunner extends ProductionRunner {
  constructor(options: import("./runner").FactoryRunnerOptions) {
    super({
      verifyWorkspace: async () => "owned",
      probeTarget: async (input) => {
        const projectId = input.projectId ?? "proj-1";
        return {
          projectId,
          projectName: projectId,
          projectCwd: `/tmp/proj-${projectId}`,
          cwd: `/tmp/proj-${projectId}`,
          isGitRepo: true,
          branch: "main",
          baseSha: "a".repeat(40),
          verificationCommands: ["npm test"],
        };
      },
      ...options,
    });
  }
}

function makeClock(start = "2026-04-10T10:00:00.000Z") {
  let ms = Date.parse(start);
  return () => {
    const iso = new Date(ms).toISOString();
    ms += 1000;
    return iso;
  };
}

function executionIdFromPrompt(prompt: string): string {
  const match = /executionId: "([^"]+)"/.exec(prompt);
  assert.ok(match?.[1], `prompt missing executionId: ${prompt.slice(0, 200)}`);
  return match[1];
}

function makeProfiles(reviewerReadOnly = false) {
  return [
    {
      id: "prof-planner",
      name: "架构规划师",
      provider: "codex",
      model: "gpt-5-codex",
      modeId: "default",
      thinkingOptionId: "high",
      options: { plan_mode: true },
    },
    {
      id: "prof-builder",
      name: "主程开发",
      provider: "codex",
      model: "gpt-5-codex",
      modeId: "default",
      thinkingOptionId: "medium",
      options: { plan_mode: false },
    },
    {
      id: "prof-reviewer",
      name: "独立评审 QA",
      provider: "claude",
      model: "claude-opus-4",
      modeId: reviewerReadOnly ? "plan" : "default",
      thinkingOptionId: "high",
      options: reviewerReadOnly ? { plan_mode: true } : {},
    },
  ];
}

type FakeAgentState = {
  id: string;
  workspaceId: string;
  cwd: string;
  title?: string;
  labels: Record<string, string>;
  slot: FactorySlot;
  shardId?: string;
  provider: string;
  model: string;
  currentModeId?: string;
  thinkingOptionId?: string;
  status: string;
  activeTurn: boolean;
  pendingPermissions: Array<{ id: string; name: string; title?: string }>;
  turnCount: number;
  pendingTurn: Promise<{ status: string; error?: string | null }>;
  archivedAt: string | null;
  lastError: string | null;
  prompts: string[];
  listeners: Set<(update: { kind: string; agent: FakeAgentState }) => void>;
};

type ShardTurnContext = {
  agentId: string;
  slot: FactorySlot;
  shardId?: string;
  executionId: string;
  prompt: string;
  turnNumber: number;
  state: FakeAgentState;
  caller: SlotToolCaller;
  handlers: FactoryToolHandlers;
};

function createFakePaseoHarness(options: {
  getHandlers: () => FactoryToolHandlers;
  cwd?: string;
  reviewerReadOnly?: boolean;
  script: (ctx: ShardTurnContext) => Promise<{ status: string; error?: string | null } | void>;
  onWait?: (
    state: FakeAgentState,
    timeoutMs: number,
    turn: Promise<{ status: string; error?: string | null }>,
  ) => Promise<{ status: string; error?: string | null }>;
}) {
  const defaultCwd = options.cwd ?? "/tmp/factory-wt-1";
  const agentStates = new Map<string, FakeAgentState>();
  const createdAgents: FakeAgentState[] = [];
  const archivedIds: string[] = [];

  function makeHandle(state: FakeAgentState) {
    return {
      id: state.id,
      current: () => ({ ...state }),
      refresh: async () => ({
        agent: {
          id: state.id,
          workspaceId: state.workspaceId,
          cwd: state.cwd,
          title: state.title,
          labels: { ...state.labels },
          provider: state.provider,
          model: state.model,
          currentModeId: state.currentModeId,
          thinkingOptionId: state.thinkingOptionId,
          status: state.status,
          activeTurn: state.activeTurn,
          pendingPermissions: [...state.pendingPermissions],
          archivedAt: state.archivedAt,
          lastError: state.lastError,
        },
        pendingPermissions: [...state.pendingPermissions],
      }),
      queue: { list: async () => ({ held: false, items: [] }) },
      timeline: {
        refetch: async () => ({
          agent: {
            id: state.id,
            title: state.title ?? null,
            status: state.archivedAt ? "closed" : state.status,
            provider: state.provider,
            model: state.model,
          },
          entries: [
            { seqStart: 1, item: { type: "assistant_message", text: `Shard ${state.shardId ?? state.slot} timeline` } },
          ],
        }),
      },
      subscribe: (cb: (update: { kind: string; agent: FakeAgentState }) => void) => {
        state.listeners.add(cb);
        return () => state.listeners.delete(cb);
      },
      send: async (prompt: string) => {
        state.turnCount += 1;
        state.prompts.push(prompt);
        const turnNumber = state.turnCount;
        const executionId = executionIdFromPrompt(prompt);
        state.pendingTurn = setImmediate().then(async () => {
          const caller: SlotToolCaller = {
            workspaceId: state.workspaceId,
            cwd: state.cwd,
            executionId,
            paseo,
          };
          const outcome = await options.script({
            agentId: state.id,
            slot: state.slot,
            shardId: state.shardId,
            executionId,
            prompt,
            turnNumber,
            state,
            caller,
            handlers: options.getHandlers(),
          });
          return outcome ?? { status: "idle" };
        });
      },
      waitForFinish: async (timeoutMs: number) =>
        options.onWait
          ? options.onWait(state, timeoutMs, state.pendingTurn)
          : state.pendingTurn,
      archive: async () => {
        state.archivedAt = "2026-04-10T10:59:00.000Z";
        state.status = "closed";
        archivedIds.push(state.id);
        return { archivedAt: state.archivedAt };
      },
      reload: async () => null,
    };
  }

  const paseo = {
    hosts: {
      list: async () => ({ self: { serverId: "factory-host" } }),
    },
    config: {
      get: async () => ({
        config: {
          agentProfiles: makeProfiles(options.reviewerReadOnly ?? false),
        },
      }),
    },
    providers: {
      listUsage: async () => ({ providers: [] }),
      listModels: async () => ({ models: [] }),
    },
    agents: {
      list: async () => ({
        entries: await Promise.all([...agentStates.values()].map((state) => makeHandle(state).refresh())),
        pageInfo: { hasMore: false },
      }),
      ref: (agentId: string) => {
        const existing = agentStates.get(agentId);
        if (existing) return makeHandle(existing);
        return {
          id: agentId,
          refresh: async () => null,
          queue: { list: async () => ({ held: false, items: [] }) },
          timeline: { refetch: async () => ({ entries: [] }) },
          send: async () => {
            throw new Error(`Unknown agent ${agentId}`);
          },
          waitForFinish: async () => ({ status: "error", error: "unknown agent" }),
          archive: async () => ({ archivedAt: "2026-04-10T10:59:00.000Z" }),
        };
      },
    },
    workspaces: {
      ref: (workspaceId: string) => ({
        agents: {
          create: async (req: {
            title?: string;
            agentId: string;
            background: boolean;
            config: {
              provider: string;
              modeId?: string;
              thinkingOptionId?: string;
            };
            labels: Record<string, string>;
          }) => {
            const slot = req.labels[FACTORY_SLOT_LABEL] as FactorySlot;
            const shardId = req.labels[FACTORY_SHARD_LABEL];
            const [provider, ...modelParts] = req.config.provider.split("/");
            const state: FakeAgentState = {
              id: req.agentId,
              workspaceId,
              cwd: defaultCwd,
              title: req.title,
              labels: { ...req.labels },
              slot,
              shardId,
              provider: provider ?? "",
              model: modelParts.join("/"),
              currentModeId: req.config.modeId,
              thinkingOptionId: req.config.thinkingOptionId,
              status: "idle",
              activeTurn: false,
              pendingPermissions: [],
              turnCount: 0,
              pendingTurn: Promise.resolve({ status: "idle" }),
              archivedAt: null,
              lastError: null,
              prompts: [],
              listeners: new Set(),
            };
            agentStates.set(state.id, state);
            createdAgents.push(state);
            return makeHandle(state);
          },
        },
      }),
    },
  } as unknown as PaseoApi;

  function registerExternalAgent(partial: Partial<FakeAgentState> & { id: string; workspaceId: string; cwd: string }) {
    const state: FakeAgentState = {
      labels: {},
      slot: "reviewer",
      provider: "claude",
      model: "claude-opus-4",
      currentModeId: "default",
      thinkingOptionId: "high",
      status: "idle",
      activeTurn: false,
      pendingPermissions: [],
      turnCount: 1,
      pendingTurn: Promise.resolve({ status: "idle" }),
      archivedAt: null,
      lastError: null,
      prompts: [],
      listeners: new Set(),
      ...partial,
    };
    agentStates.set(state.id, state);
    return { state, handle: makeHandle(state) };
  }

  return { paseo, agentStates, createdAgents, archivedIds, registerExternalAgent };
}

function createFakeHostChecks(overrides: {
  runHostCheck?: (opts: {
    runId: string;
    cwd: string;
    command: string;
    repoId?: string;
    repoName?: string;
    signal?: AbortSignal;
  }) => Promise<FactoryCheckRun>;
  collectWorktreeDiff?: (opts: { cwd: string; baseSha?: string | null }) => Promise<FactoryDiff>;
} = {}) {
  let checkSeq = 0;
  let evidenceIndexCalls = 0;
  const hostCheckCalls: Array<{ runId: string; cwd: string; command: string; repoId?: string }> = [];

  const manager = {
    reports: {
      writeEvidenceIndex: async (run: FactoryRun) => {
        evidenceIndexCalls += 1;
        return `http://127.0.0.1:43123/evidence/${run.id}-${evidenceIndexCalls}.md`;
      },
    },
    runHostCheck: async (opts: {
      runId: string;
      cwd: string;
      command: string;
      repoId?: string;
      repoName?: string;
      signal?: AbortSignal;
    }): Promise<FactoryCheckRun> => {
      hostCheckCalls.push({
        runId: opts.runId,
        cwd: opts.cwd,
        command: opts.command,
        repoId: opts.repoId,
      });
      if (overrides.runHostCheck) return overrides.runHostCheck(opts);
      checkSeq += 1;
      return {
        id: `check-${checkSeq}`,
        command: opts.command,
        kind: "test",
        source: "local-host",
        exitCode: 0,
        passed: 5,
        failed: 0,
        skipped: 0,
        durationMs: 12,
        summary: "5 passed",
        logUrl: `http://127.0.0.1:43123/logs/check-${checkSeq}.log`,
        at: "2026-04-10T10:01:00.000Z",
        ...(opts.repoId ? { repoId: opts.repoId, repoName: opts.repoName } : {}),
      };
    },
    syncHybridPreview: async (): Promise<FactoryPreview> => ({
      status: "unavailable",
      source: "local-host",
      url: null,
      note: "no preview",
      updatedAt: "2026-04-10T10:02:00.000Z",
    }),
    collectWorktreeDiff: async (opts: { cwd: string; baseSha?: string | null }): Promise<FactoryDiff> => {
      if (overrides.collectWorktreeDiff) return overrides.collectWorktreeDiff(opts);
      return {
        branch: "factory/test",
        baseSha: "a".repeat(40),
        stat: "2 files changed",
        files: [
          { path: "src/m1.ts", status: "M", insertions: 10, deletions: 0 },
          { path: "src/m2.ts", status: "M", insertions: 10, deletions: 0 },
        ],
        patch: "",
        truncated: false,
      };
    },
    releaseRunPreview: async () => {},
    close: async () => {},
  } as unknown as HostChecksManager;

  return {
    manager,
    hostCheckCalls,
    getEvidenceIndexCalls: () => evidenceIndexCalls,
  };
}

async function makeTempDir(t: TestContext): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "factory-parallel-review-"));
  t.after(async () => {
    await rm(dir, { recursive: true, force: true });
  });
  return dir;
}

function makePreparedWorktree(overrides: Partial<PreparedProjectWorktree> = {}): PreparedProjectWorktree {
  return {
    projectId: "proj-1",
    projectName: "proj-1",
    projectCwd: "/tmp/proj-1",
    workspaceId: "ws-wt-1",
    workspaceName: "工厂｜wt-1",
    cwd: "/tmp/factory-wt-1",
    branch: "factory/test-branch",
    baseSha: "a".repeat(40),
    ownershipToken: "owner-1",
    verificationCommands: ["npm test"],
    warmup: { status: "skipped", symlinkPath: null, targetPath: null, lockfile: null, reason: "test" },
    ...overrides,
  };
}

function makePreparedInvestigation(overrides: Partial<PreparedInvestigationWorkspace> = {}): PreparedInvestigationWorkspace {
  return {
    projectId: "proj-1",
    projectName: "proj-1",
    projectCwd: "/tmp/proj-1",
    workspaceId: "ws-inv-1",
    workspaceName: "工厂｜inv-1",
    cwd: "/tmp/factory-wt-1",
    isGitRepo: false,
    worktreeIsolated: false,
    branch: null,
    baseSha: null,
    ownershipToken: "inv-owner-1",
    verificationCommands: [],
    ...overrides,
  };
}

function makeSettings(overrides: Partial<FactorySettings> = {}): FactorySettings {
  return {
    ...DEFAULT_FACTORY_SETTINGS,
    slotProfileIds: {
      planner: "prof-planner",
      builder: "prof-builder",
      reviewer: "prof-reviewer",
    },
    reviewConcurrency: 3,
    ...overrides,
  };
}

function makePlanItems(count: number) {
  return Array.from({ length: count }, (_, idx) => ({
    id: `M${idx + 1}`,
    criterion: `验收条件 ${idx + 1}`,
  }));
}

function makeApprovedPlan(count: number, executionKind: "git-code" | "ops-local" = "git-code") {
  const items = makePlanItems(count);
  return {
    goal: "实现并行复核测试功能",
    summary: "多验收项测试方案",
    riskLevel: "low" as const,
    executionKind,
    steps: items.map((item) => `实现 ${item.id}`),
    acceptance: items.map((item) => item.criterion),
    nonGoals: ["不要改动无关模块"],
    stopConditions: ["全部必做项通过即停止"],
    commands: ["npm test"],
    affectedAreas: ["src"],
    questions: [],
  };
}

async function waitForCondition(
  label: string,
  check: () => Promise<boolean> | boolean,
  timeoutMs = 4000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await delay(10);
  }
  throw new Error(`Timed out waiting for ${label}`);
}

test("bounded parallel review (6 items, concurrency 3): enforces cap, streams live item progress, authorizes session-detail, and retires all shard agents", async (t) => {
  const dir = await makeTempDir(t);
  const store = new FactoryStore(join(dir, "runs.json"));
  const files = makePlanItems(6).map((_, idx) => ({
    path: `src/m${idx + 1}.ts`,
    status: "M",
    insertions: 5,
    deletions: 0,
  }));
  const hostChecks = createFakeHostChecks({
    collectWorktreeDiff: async () => ({
      branch: "factory/test-branch",
      baseSha: "a".repeat(40),
      stat: "6 files changed",
      files,
      patch: "",
      truncated: false,
    }),
  });

  let activeShards = 0;
  let peakActiveShards = 0;
  const startedShardIds: string[] = [];
  const gates = new Map<string, () => void>();
  t.after(() => {
    for (const release of gates.values()) release();
  });

  let runner!: InstanceType<typeof TestFactoryRunner>;
  const harness = createFakePaseoHarness({
    getHandlers: () => runner.getToolHandlers(),
    script: async (ctx) => {
      if (ctx.slot === "builder") {
        await ctx.handlers.onRunChecks(ctx.agentId, { command: "npm test" }, ctx.caller);
        await ctx.handlers.onSubmitBuild(
          ctx.agentId,
          {
            summary: "完成 M1-M6",
            changedFiles: files.map((f) => f.path),
            commitSha: null,
          },
          ctx.caller,
        );
        return { status: "idle" };
      }
      if (ctx.slot === "reviewer") {
        assert.ok(ctx.shardId, "expected shardId on parallel reviewer agent");
        startedShardIds.push(ctx.shardId);
        activeShards += 1;
        peakActiveShards = Math.max(peakActiveShards, activeShards);
        try {
          await new Promise<void>((resolve) => {
            gates.set(ctx.shardId!, resolve);
          });
          const idx = Number(ctx.shardId.replace("shard-", ""));
          const itemId = `M${idx}`;
          await ctx.handlers.onSubmitReview(
            ctx.agentId,
            {
              verdict: "approved",
              summary: `${itemId} 验证通过`,
              blockers: [],
              advisories: [],
              unverified: [],
              commitSha: null,
              coverage: {
                items: [{ id: itemId, passed: true, evidence: `${itemId} checked`, files: [`src/m${idx}.ts`] }],
                outsideScope: [],
              },
            },
            ctx.caller,
          );
          return { status: "idle" };
        } finally {
          activeShards -= 1;
        }
      }
    },
  });

  runner = new TestFactoryRunner({
    store,
    hostChecks: hostChecks.manager,
    settings: async () => makeSettings({ reviewConcurrency: 3 }),
    prepareWorktree: async () => makePreparedWorktree(),
    now: makeClock(),
  });
  t.after(() => runner.close());

  const snapshots: FactorySnapshot[] = [];
  const subAbort = new AbortController();
  t.after(() => subAbort.abort());
  await runner.subscribe({}, async (snap) => {
    snapshots.push(structuredClone(snap));
  }, subAbort.signal, harness.paseo);

  const started = await runner.startRun(
    {
      projectId: "proj-1",
      title: "并行复核 6 项测试",
      requirement: "实现 M1-M6",
      approvedPlan: makeApprovedPlan(6),
      originAgentId: "origin-supervisor-1",
      originWorkspaceId: "origin-ws-1",
      stopAt: "preview",
    },
    harness.paseo,
  );

  await waitForCondition("first 3 shards running", () => gates.size === 3);
  assert.equal(peakActiveShards, 3);
  assert.equal(activeShards, 3);

  const midRun = (await runner.getRun(started.id))!;
  assert.equal(midRun.reviewShards?.length, 6);
  assert.equal(midRun.reviewShards?.filter((s) => s.status === "running").length, 3);
  assert.equal(midRun.reviewShards?.filter((s) => s.status === "queued").length, 3);
  assert.equal(midRun.plan?.items?.filter((i) => i.state === "reviewing").length, 3);

  gates.get("shard-1")!();
  await waitForCondition("shard-1 verified live and shard-4 started", async () => {
    const r = await runner.getRun(started.id);
    return (
      r?.plan?.items?.find((i) => i.id === "M1")?.state === "verified" &&
      gates.has("shard-4")
    );
  });

  const afterFirst = (await runner.getRun(started.id))!;
  assert.equal(afterFirst.phase, "build");
  assert.equal(afterFirst.plan?.items?.filter((i) => i.state === "verified").length, 1);
  assert.equal(peakActiveShards, 3);

  for (const id of ["shard-2", "shard-3", "shard-4"]) {
    await waitForCondition(`gate ${id}`, () => gates.has(id));
    gates.get(id)!();
  }
  for (const id of ["shard-5", "shard-6"]) {
    await waitForCondition(`gate ${id}`, () => gates.has(id));
    gates.get(id)!();
  }

  await runner.waitForIdle(started.id);
  const finalRun = (await runner.getRun(started.id))!;
  assert.equal(finalRun.phase, "review");
  assert.equal(finalRun.status, "ready");
  assert.equal(finalRun.review?.verdict, "approved");
  assert.equal(peakActiveShards, 3);
  assert.equal(startedShardIds.length, 6);
  assert.deepEqual(
    finalRun.plan?.items?.map((i) => i.state),
    ["verified", "verified", "verified", "verified", "verified", "verified"],
  );

  const runSnapshots = snapshots
    .map((s) => s.runs.find((r) => r.id === started.id))
    .filter((r): r is FactoryRun => Boolean(r));
  for (let i = 1; i < runSnapshots.length; i += 1) {
    assert.ok(runSnapshots[i]!.revision >= runSnapshots[i - 1]!.revision, "revisions must be monotonic");
  }
  const eventIds = finalRun.events.map((e) => e.id);
  assert.equal(new Set(eventIds).size, eventIds.length, "events[].id must be unique");

  const intermediateVerifiedCounts = new Set(
    runSnapshots
      .filter((r) => r.phase === "build")
      .map((r) => r.plan?.items?.filter((item) => item.state === "verified").length ?? 0),
  );
  assert.ok(intermediateVerifiedCounts.has(1), "must push live intermediate verified count before final join");

  const reviewerAgents = harness.createdAgents.filter((a) => a.slot === "reviewer");
  assert.equal(reviewerAgents.length, 6);
  for (const agent of reviewerAgents) {
    assert.equal(agent.labels[FACTORY_RUN_LABEL], started.id);
    assert.equal(agent.labels[FACTORY_SLOT_LABEL], "reviewer");
    assert.ok(agent.labels[FACTORY_SHARD_LABEL]?.startsWith("shard-"));
    assert.ok(agent.archivedAt, `shard agent ${agent.id} must be archived after completion`);
    const detail = await runner.getSessionDetail({ runId: started.id, agentId: agent.id }, harness.paseo);
    assert.equal(detail.slot, "reviewer");
  }

  await assert.rejects(
    () => runner.getSessionDetail({ runId: started.id, agentId: "origin-supervisor-1" }, harness.paseo),
    /不属于当前软件工厂任务/,
  );

  assert.equal(hostChecks.getEvidenceIndexCalls(), 1, "shared evidence index must be written once");
  assert.equal(hostChecks.hostCheckCalls.length, 1, "builder fresh passing check must not be re-run N times");
});

test("serial fallback: reviewConcurrency=1, single-item plan, and ops-local stay on serial reviewer", async (t) => {
  const dir = await makeTempDir(t);

  for (const scenario of [
    { name: "cap=1", concurrency: 1, itemCount: 3, executionKind: "git-code" as const },
    { name: "single-item", concurrency: 3, itemCount: 1, executionKind: "git-code" as const },
    { name: "ops-local", concurrency: 3, itemCount: 3, executionKind: "ops-local" as const },
  ]) {
    const store = new FactoryStore(join(dir, `runs-${scenario.name}.json`));
    const files = makePlanItems(scenario.itemCount).map((_, idx) => ({
      path: `src/f${idx + 1}.ts`,
      status: "M",
      insertions: 3,
      deletions: 0,
    }));
    const hostChecks = createFakeHostChecks({
      collectWorktreeDiff: async () => ({
        branch: "factory/test-branch",
        baseSha: "a".repeat(40),
        stat: "changed",
        files,
        patch: "",
        truncated: false,
      }),
    });
    let runner!: InstanceType<typeof TestFactoryRunner>;
    const harness = createFakePaseoHarness({
      getHandlers: () => runner.getToolHandlers(),
      script: async (ctx) => {
        if (ctx.slot === "builder") {
          if (scenario.executionKind === "git-code") {
            await ctx.handlers.onRunChecks(ctx.agentId, { command: "npm test" }, ctx.caller);
          }
          await ctx.handlers.onSubmitBuild(
            ctx.agentId,
            { summary: "done", changedFiles: files.map((f) => f.path), commitSha: null },
            ctx.caller,
          );
          return { status: "idle" };
        }
        if (ctx.slot === "reviewer") {
          assert.equal(ctx.shardId, undefined, `${scenario.name} should use serial reviewer`);
          await ctx.handlers.onSubmitReview(
            ctx.agentId,
            {
              verdict: "approved",
              summary: "serial ok",
              blockers: [],
              advisories: [],
              unverified: [],
              commitSha: null,
              coverage: {
                items: makePlanItems(scenario.itemCount).map((item, idx) => ({
                  id: item.id,
                  passed: true,
                  evidence: "ok",
                  files: [`src/f${idx + 1}.ts`],
                })),
                outsideScope: [],
              },
            },
            ctx.caller,
          );
          return { status: "idle" };
        }
      },
    });
    runner = new TestFactoryRunner({
      store,
      hostChecks: hostChecks.manager,
      settings: async () => makeSettings({ reviewConcurrency: scenario.concurrency }),
      prepareWorktree: async () => makePreparedWorktree(),
      prepareInvestigation: async () => makePreparedInvestigation(),
      probeTarget: async () => ({
        projectId: "proj-1",
        projectName: "proj-1",
        projectCwd: "/tmp/proj-1",
        cwd: "/tmp/proj-1",
        isGitRepo: scenario.executionKind === "git-code",
        branch: scenario.executionKind === "git-code" ? "main" : null,
        baseSha: scenario.executionKind === "git-code" ? "a".repeat(40) : null,
        verificationCommands: scenario.executionKind === "git-code" ? ["npm test"] : [],
      }),
      now: makeClock(),
    });
    t.after(() => runner.close());

    const started = await runner.startRun(
      {
        projectId: "proj-1",
        title: `serial-${scenario.name}`,
        requirement: "test serial fallback",
        approvedPlan: makeApprovedPlan(scenario.itemCount, scenario.executionKind),
        executionKindHint: scenario.executionKind,
      },
      harness.paseo,
    );
    await runner.waitForIdle(started.id);
    const finalRun = (await runner.getRun(started.id))!;
    assert.equal(finalRun.phase, "review", scenario.name);
    assert.equal(finalRun.status, "ready", scenario.name);
    assert.equal(finalRun.reviewShards, undefined, `${scenario.name} must not populate reviewShards`);
    assert.equal(harness.createdAgents.filter((a) => a.slot === "reviewer").length, 1, scenario.name);
  }

  {
    const store = new FactoryStore(join(dir, "runs-evidence-only.json"));
    const hostChecks = createFakeHostChecks();
    let reviewCalls = 0;
    let runner!: InstanceType<typeof TestFactoryRunner>;
    const harness = createFakePaseoHarness({
      getHandlers: () => runner.getToolHandlers(),
      script: async (ctx) => {
        if (ctx.slot === "builder") {
          await ctx.handlers.onRunChecks(ctx.agentId, { command: "npm test" }, ctx.caller);
          await ctx.handlers.onSubmitBuild(
            ctx.agentId,
            { summary: "built", changedFiles: ["src/m1.ts", "src/m2.ts"], commitSha: null },
            ctx.caller,
          );
          return { status: "idle" };
        }
        if (ctx.slot === "reviewer") {
          reviewCalls += 1;
          if (ctx.shardId) {
            const idx = ctx.shardId === "shard-1" ? 1 : 2;
            await ctx.handlers.onSubmitReview(
              ctx.agentId,
              {
                verdict: "approved",
                summary: `M${idx} partial`,
                blockers: [],
                advisories: [],
                unverified: idx === 1 ? ["缺少集成日志"] : [],
                commitSha: null,
                coverage: {
                  items: [{ id: `M${idx}`, passed: true, evidence: "ok", files: [`src/m${idx}.ts`] }],
                  outsideScope: [],
                },
              },
              ctx.caller,
            );
            return { status: "idle" };
          }
          await ctx.handlers.onSubmitReview(
            ctx.agentId,
            {
              verdict: "approved",
              summary: "补证通过",
              blockers: [],
              advisories: [],
              unverified: [],
              commitSha: null,
              coverage: {
                items: [
                  { id: "M1", passed: true, evidence: "ok", files: ["src/m1.ts"] },
                  { id: "M2", passed: true, evidence: "ok", files: ["src/m2.ts"] },
                ],
                outsideScope: [],
              },
            },
            ctx.caller,
          );
        }
      },
    });
    runner = new TestFactoryRunner({
      store,
      hostChecks: hostChecks.manager,
      settings: async () => makeSettings({ reviewConcurrency: 3 }),
      prepareWorktree: async () => makePreparedWorktree(),
      now: makeClock(),
    });
    t.after(() => runner.close());

    const started = await runner.startRun(
      {
        projectId: "proj-1",
        title: "evidence-only fallback",
        requirement: "M1 and M2",
        approvedPlan: makeApprovedPlan(2),
      },
      harness.paseo,
    );
    await runner.waitForIdle(started.id);
    const afterParallel = (await runner.getRun(started.id))!;
    assert.equal(afterParallel.phase, "review");
    assert.equal(afterParallel.review?.unverified.length, 1);

    await runner.controlRun(
      { runId: started.id, expectedRevision: afterParallel.revision, action: "retry", evidenceOnly: true },
      harness.paseo,
    );
    await runner.waitForIdle(started.id);
    const afterSupplement = (await runner.getRun(started.id))!;
    assert.equal(afterSupplement.phase, "review");
    assert.equal(afterSupplement.status, "ready");
    assert.equal(afterSupplement.reviewShards, undefined, "evidenceOnly supplement must run serially");
    assert.equal(reviewCalls, 3, "2 parallel shards + 1 serial evidenceOnly reviewer");
  }
});

test("shard callback isolation rejects cross-shard coverage, duplicate submit, and wrong executionId", async (t) => {
  const dir = await makeTempDir(t);
  const store = new FactoryStore(join(dir, "runs.json"));
  const hostChecks = createFakeHostChecks();
  const errors: string[] = [];

  let runner!: InstanceType<typeof TestFactoryRunner>;
  const harness = createFakePaseoHarness({
    getHandlers: () => runner.getToolHandlers(),
    script: async (ctx) => {
      if (ctx.slot === "builder") {
        await ctx.handlers.onRunChecks(ctx.agentId, { command: "npm test" }, ctx.caller);
        await ctx.handlers.onSubmitBuild(
          ctx.agentId,
          { summary: "built", changedFiles: ["src/m1.ts", "src/m2.ts"], commitSha: null },
          ctx.caller,
        );
        return { status: "idle" };
      }
      if (ctx.slot === "reviewer") {
        if (ctx.shardId === "shard-1") {
          await assert.rejects(
            async () =>
              ctx.handlers.onSubmitReview(
                ctx.agentId,
                {
                  verdict: "approved",
                  summary: "wrong item",
                  blockers: [],
                  advisories: [],
                  unverified: [],
                  commitSha: null,
                  coverage: {
                    items: [{ id: "M2", passed: true, evidence: "cross", files: ["src/m2.ts"] }],
                    outsideScope: [],
                  },
                },
                ctx.caller,
              ),
            /不属于本分片分配项/,
          );
          await assert.rejects(
            async () =>
              ctx.handlers.onSubmitReview(
                ctx.agentId,
                {
                  verdict: "approved",
                  summary: "bad exec id",
                  blockers: [],
                  advisories: [],
                  unverified: [],
                  commitSha: null,
                  coverage: {
                    items: [{ id: "M1", passed: true, evidence: "ok", files: ["src/m1.ts"] }],
                    outsideScope: [],
                  },
                },
                { ...ctx.caller, executionId: "00000000-0000-0000-0000-000000000000" },
              ),
            /不匹配/,
          );
          await ctx.handlers.onSubmitReview(
            ctx.agentId,
            {
              verdict: "approved",
              summary: "M1 ok",
              blockers: [],
              advisories: [],
              unverified: [],
              commitSha: null,
              coverage: {
                items: [{ id: "M1", passed: true, evidence: "ok", files: ["src/m1.ts"] }],
                outsideScope: [],
              },
            },
            ctx.caller,
          );
          try {
            await ctx.handlers.onSubmitReview(
              ctx.agentId,
              {
                verdict: "approved",
                summary: "duplicate",
                blockers: [],
                advisories: [],
                unverified: [],
                commitSha: null,
                coverage: {
                  items: [{ id: "M1", passed: true, evidence: "ok", files: ["src/m1.ts"] }],
                  outsideScope: [],
                },
              },
              ctx.caller,
            );
          } catch (error) {
            errors.push((error as Error).message);
          }
        } else {
          await ctx.handlers.onSubmitReview(
            ctx.agentId,
            {
              verdict: "approved",
              summary: "M2 ok",
              blockers: [],
              advisories: [],
              unverified: [],
              commitSha: null,
              coverage: {
                items: [{ id: "M2", passed: true, evidence: "ok", files: ["src/m2.ts"] }],
                outsideScope: [],
              },
            },
            ctx.caller,
          );
        }
      }
    },
  });

  runner = new TestFactoryRunner({
    store,
    hostChecks: hostChecks.manager,
    settings: async () => makeSettings({ reviewConcurrency: 2 }),
    prepareWorktree: async () => makePreparedWorktree(),
    now: makeClock(),
  });
  t.after(() => runner.close());

  const started = await runner.startRun(
    {
      projectId: "proj-1",
      title: "isolation test",
      requirement: "M1 and M2",
      approvedPlan: makeApprovedPlan(2),
    },
    harness.paseo,
  );
  await runner.waitForIdle(started.id);
  const finalRun = (await runner.getRun(started.id))!;
  assert.equal(finalRun.phase, "review");
  assert.equal(finalRun.status, "ready");
  assert.equal(errors.length, 1, "duplicate submit must be rejected");
});

test("unclaimed diff file and rework shard trigger single rework round, clear stale shards on rebuild, and succeed on round 2", async (t) => {
  const dir = await makeTempDir(t);
  const store = new FactoryStore(join(dir, "runs.json"));
  let buildRound = 0;
  const hostChecks = createFakeHostChecks({
    collectWorktreeDiff: async () => ({
      branch: "factory/test-branch",
      baseSha: "a".repeat(40),
      stat: "changed",
      files:
        buildRound === 1
          ? [
              { path: "src/m1.ts", status: "M", insertions: 5, deletions: 0 },
              { path: "src/m2.ts", status: "M", insertions: 5, deletions: 0 },
              { path: "src/unclaimed.ts", status: "M", insertions: 2, deletions: 0 },
            ]
          : [
              { path: "src/m1.ts", status: "M", insertions: 5, deletions: 0 },
              { path: "src/m2.ts", status: "M", insertions: 5, deletions: 0 },
            ],
      patch: "",
      truncated: false,
    }),
  });

  let runner!: InstanceType<typeof TestFactoryRunner>;
  const harness = createFakePaseoHarness({
    getHandlers: () => runner.getToolHandlers(),
    script: async (ctx) => {
      if (ctx.slot === "builder") {
        buildRound += 1;
        await ctx.handlers.onRunChecks(ctx.agentId, { command: "npm test" }, ctx.caller);
        await ctx.handlers.onSubmitBuild(
          ctx.agentId,
          {
            summary: `build round ${buildRound}`,
            changedFiles: buildRound === 1 ? ["src/m1.ts", "src/m2.ts", "src/unclaimed.ts"] : ["src/m1.ts", "src/m2.ts"],
            commitSha: null,
          },
          ctx.caller,
        );
        return { status: "idle" };
      }
      if (ctx.slot === "reviewer") {
        const idx = ctx.shardId === "shard-1" ? 1 : 2;
        const itemId = `M${idx}`;
        if (buildRound === 1 && idx === 2) {
          await ctx.handlers.onSubmitReview(
            ctx.agentId,
            {
              verdict: "rework",
              failureKind: "reasoning",
              summary: "M2 逻辑缺陷",
              blockers: ["边界条件未处理"],
              advisories: ["补充注释"],
              unverified: [],
              commitSha: null,
              coverage: {
                items: [{ id: "M2", passed: false, evidence: "missing edge case", files: ["src/m2.ts"] }],
                outsideScope: [],
              },
            },
            ctx.caller,
          );
          return { status: "idle" };
        }
        await ctx.handlers.onSubmitReview(
          ctx.agentId,
          {
            verdict: "approved",
            summary: `${itemId} ok`,
            blockers: [],
            advisories: [],
            unverified: [],
            commitSha: null,
            coverage: {
              items: [{ id: itemId, passed: true, evidence: `${itemId} verified`, files: [`src/m${idx}.ts`] }],
              outsideScope: [],
            },
          },
          ctx.caller,
        );
      }
    },
  });

  runner = new TestFactoryRunner({
    store,
    hostChecks: hostChecks.manager,
    settings: async () => makeSettings({ reviewConcurrency: 2 }),
    prepareWorktree: async () => makePreparedWorktree(),
    now: makeClock(),
  });
  t.after(() => runner.close());

  const started = await runner.startRun(
    {
      projectId: "proj-1",
      title: "rework test",
      requirement: "M1 and M2",
      approvedPlan: makeApprovedPlan(2),
    },
    harness.paseo,
  );
  await runner.waitForIdle(started.id);
  const finalRun = (await runner.getRun(started.id))!;
  assert.equal(buildRound, 2);
  assert.equal(finalRun.reworkRound, 1, "reworkRound must increment exactly once for the whole parallel round");
  assert.equal(finalRun.phase, "review");
  assert.equal(finalRun.status, "ready");
  assert.equal(finalRun.review?.verdict, "approved");
  assert.ok(
    finalRun.events.some((e) => e.kind === "review_rework" && e.detail.includes("1/2")),
    "must record single review_rework event for round 1",
  );
  assert.equal(
    finalRun.reviewShards?.every((s) => s.reworkRound === 1 && s.status === "approved"),
    true,
    "stale round 0 shards must be cleared on rebuild",
  );
});

test("check deduplication, in-flight coalescing, preview rejection, and multi-repo concurrent pre-review checks", async (t) => {
  const dir = await makeTempDir(t);
  const store = new FactoryStore(join(dir, "runs.json"));
  let activeRepoChecks = 0;
  let peakRepoChecks = 0;
  let extraCheckActive = 0;
  let extraCheckCalls = 0;
  let releaseRepoCheckBarrier!: () => void;
  const repoCheckStarted = new Set<string>();
  const repoBarrier = new Promise<void>((resolve) => {
    releaseRepoCheckBarrier = resolve;
  });

  const hostChecks = createFakeHostChecks({
    collectWorktreeDiff: async ({ cwd }) => {
      if (cwd === "/tmp/wt-api") {
        return {
          branch: "factory/multi",
          baseSha: "a".repeat(40),
          stat: "1 file",
          files: [{ path: "api.ts", status: "M", insertions: 5, deletions: 0 }],
          patch: "",
          truncated: false,
        };
      }
      return {
        branch: "factory/multi",
        baseSha: "b".repeat(40),
        stat: "1 file",
        files: [{ path: "web.ts", status: "M", insertions: 5, deletions: 0 }],
        patch: "",
        truncated: false,
      };
    },
    runHostCheck: async (opts) => {
      if (opts.command === "npm test") {
        activeRepoChecks += 1;
        peakRepoChecks = Math.max(peakRepoChecks, activeRepoChecks);
        repoCheckStarted.add(opts.repoId ?? "single");
        if (repoCheckStarted.size === 2) {
          releaseRepoCheckBarrier();
        }
        await Promise.race([repoBarrier, delay(300)]);
        activeRepoChecks -= 1;
      } else if (opts.command === "npm run lint") {
        extraCheckCalls += 1;
        extraCheckActive += 1;
        await delay(40);
        extraCheckActive -= 1;
      }
      return {
        id: `chk-${opts.repoId ?? "p"}-${opts.command}-${extraCheckCalls}`,
        command: opts.command,
        kind: "test",
        source: "local-host",
        exitCode: 0,
        passed: 3,
        failed: 0,
        skipped: 0,
        durationMs: 15,
        summary: "3 passed",
        logUrl: `http://127.0.0.1:43123/log/${opts.repoId ?? "p"}`,
        at: "2026-04-10T10:05:00.000Z",
        ...(opts.repoId ? { repoId: opts.repoId, repoName: opts.repoName } : {}),
      };
    },
  });

  let runner!: InstanceType<typeof TestFactoryRunner>;
  const harness = createFakePaseoHarness({
    getHandlers: () => runner.getToolHandlers(),
    cwd: "/tmp/wt-api",
    reviewerReadOnly: false,
    script: async (ctx) => {
      if (ctx.slot === "builder") {
        await ctx.handlers.onSubmitBuild(
          ctx.agentId,
          { summary: "multi-repo built without running checks", changedFiles: ["api/api.ts", "web/web.ts"], commitSha: null },
          ctx.caller,
        );
        return { status: "idle" };
      }
      if (ctx.slot === "reviewer") {
        assert.ok(ctx.prompt.includes("http://127.0.0.1:43123/evidence/"), "shard prompt must include shared evidence index");
        await assert.rejects(
          async () => ctx.handlers.onRunChecks(ctx.agentId, { withPreview: true }, ctx.caller),
          /禁止触发预览同步/,
        );
        const dedupedPreCheck = await ctx.handlers.onRunChecks(
          ctx.agentId,
          { repoId: "repo-api", command: "npm test" },
          ctx.caller,
        );
        assert.equal(dedupedPreCheck.exitCode, 0);
        const coalescedLint = await ctx.handlers.onRunChecks(
          ctx.agentId,
          { repoId: "repo-api", command: "npm run lint" },
          ctx.caller,
        );
        assert.equal(coalescedLint.exitCode, 0);
        const idx = ctx.shardId === "shard-1" ? 1 : 2;
        await ctx.handlers.onSubmitReview(
          ctx.agentId,
          {
            verdict: "approved",
            summary: `M${idx} verified`,
            blockers: [],
            advisories: [],
            unverified: [],
            commitSha: null,
            coverage: {
              items: [
                {
                  id: `M${idx}`,
                  passed: true,
                  evidence: "ok",
                  files: [idx === 1 ? "api/api.ts" : "web/web.ts"],
                },
              ],
              outsideScope: [],
            },
          },
          ctx.caller,
        );
      }
    },
  });

  runner = new TestFactoryRunner({
    store,
    hostChecks: hostChecks.manager,
    settings: async () => makeSettings({ reviewConcurrency: 2 }),
    probeTarget: async (input) => ({
      projectId: input.projectId!,
      projectName: input.projectId!,
      projectCwd: `/tmp/src-${input.projectId}`,
      cwd: `/tmp/src-${input.projectId}`,
      isGitRepo: true,
      branch: "main",
      baseSha: input.projectId === "repo-api" ? "a".repeat(40) : "b".repeat(40),
      verificationCommands: ["npm test"],
    }),
    prepareWorktree: async (input) =>
      makePreparedWorktree({
        projectId: input.projectId,
        projectName: input.projectId,
        workspaceId: input.projectId === "repo-api" ? "ws-wt-api" : "ws-wt-web",
        cwd: input.projectId === "repo-api" ? "/tmp/wt-api" : "/tmp/wt-web",
        baseSha: input.projectId === "repo-api" ? "a".repeat(40) : "b".repeat(40),
      }),
    now: makeClock(),
  });
  t.after(() => runner.close());

  const started = await runner.startRun(
    {
      repoTargets: [
        { projectId: "repo-api", alias: "api", role: "backend", order: 0 },
        { projectId: "repo-web", alias: "web", role: "frontend", order: 1 },
      ],
      title: "multi-repo parallel review",
      requirement: "api and web",
      approvedPlan: makeApprovedPlan(2),
    },
    harness.paseo,
  );
  await runner.waitForIdle(started.id);
  const finalRun = (await runner.getRun(started.id))!;
  assert.equal(finalRun.phase, "review");
  assert.equal(finalRun.status, "ready");
  assert.equal(peakRepoChecks, 2, "distinct repos must run pre-review host checks concurrently");
  assert.equal(
    hostChecks.hostCheckCalls.filter((c) => c.command === "npm test").length,
    2,
    "npm test must run once per repo, not re-run by shards",
  );
  assert.equal(extraCheckCalls, 1, "concurrent sibling shards running npm run lint must coalesce to 1 execution");
  assert.equal(extraCheckActive, 0);
});

test("worktree mutation during parallel review blocks approval cleanly", async (t) => {
  const dir = await makeTempDir(t);
  const store = new FactoryStore(join(dir, "runs.json"));
  let diffCalls = 0;
  const hostChecks = createFakeHostChecks({
    collectWorktreeDiff: async () => {
      diffCalls += 1;
      return {
        branch: "factory/test-branch",
        baseSha: "a".repeat(40),
        stat: "changed",
        files:
          diffCalls >= 3
            ? [
                { path: "src/m1.ts", status: "M", insertions: 5, deletions: 0 },
                { path: "src/m2.ts", status: "M", insertions: 5, deletions: 0 },
                { path: "src/mutated-by-reviewer.ts", status: "A", insertions: 1, deletions: 0 },
              ]
            : [
                { path: "src/m1.ts", status: "M", insertions: 5, deletions: 0 },
                { path: "src/m2.ts", status: "M", insertions: 5, deletions: 0 },
              ],
        patch: "",
        truncated: false,
      };
    },
  });

  let runner!: InstanceType<typeof TestFactoryRunner>;
  const harness = createFakePaseoHarness({
    getHandlers: () => runner.getToolHandlers(),
    script: async (ctx) => {
      if (ctx.slot === "builder") {
        await ctx.handlers.onRunChecks(ctx.agentId, { command: "npm test" }, ctx.caller);
        await ctx.handlers.onSubmitBuild(
          ctx.agentId,
          { summary: "built", changedFiles: ["src/m1.ts", "src/m2.ts"], commitSha: null },
          ctx.caller,
        );
        return { status: "idle" };
      }
      if (ctx.slot === "reviewer") {
        const idx = ctx.shardId === "shard-1" ? 1 : 2;
        await ctx.handlers.onSubmitReview(
          ctx.agentId,
          {
            verdict: "approved",
            summary: `M${idx} ok`,
            blockers: [],
            advisories: [],
            unverified: [],
            commitSha: null,
            coverage: {
              items: [{ id: `M${idx}`, passed: true, evidence: "ok", files: [`src/m${idx}.ts`] }],
              outsideScope: [],
            },
          },
          ctx.caller,
        );
      }
    },
  });

  runner = new TestFactoryRunner({
    store,
    hostChecks: hostChecks.manager,
    settings: async () => makeSettings({ reviewConcurrency: 2 }),
    prepareWorktree: async () => makePreparedWorktree(),
    now: makeClock(),
  });
  t.after(() => runner.close());

  const started = await runner.startRun(
    {
      projectId: "proj-1",
      title: "mutation check",
      requirement: "M1 and M2",
      approvedPlan: makeApprovedPlan(2),
    },
    harness.paseo,
  );
  await runner.waitForIdle(started.id);
  const finalRun = (await runner.getRun(started.id))!;
  assert.equal(finalRun.status, "failed");
  assert.match(finalRun.lastError ?? "", /工作树文件或提交发生变更/);

  let inPlaceDiffCalls = 0;
  const inPlaceHostChecks = createFakeHostChecks({
    collectWorktreeDiff: async () => {
      inPlaceDiffCalls += 1;
      return {
        branch: "factory/test-branch",
        baseSha: "a".repeat(40),
        stat: "changed",
        files: [
          { path: "src/m1.ts", status: "M", insertions: inPlaceDiffCalls >= 3 ? 9 : 5, deletions: 0 },
          { path: "src/m2.ts", status: "M", insertions: 5, deletions: 0 },
        ],
        patch: "",
        truncated: false,
      };
    },
  });
  let inPlaceRunner!: InstanceType<typeof TestFactoryRunner>;
  const inPlaceHarness = createFakePaseoHarness({
    getHandlers: () => inPlaceRunner.getToolHandlers(),
    script: async (ctx) => {
      if (ctx.slot === "builder") {
        await ctx.handlers.onRunChecks(ctx.agentId, { command: "npm test" }, ctx.caller);
        await ctx.handlers.onSubmitBuild(
          ctx.agentId,
          { summary: "built", changedFiles: ["src/m1.ts", "src/m2.ts"], commitSha: null },
          ctx.caller,
        );
        return { status: "idle" };
      }
      if (ctx.slot === "reviewer") {
        const idx = ctx.shardId === "shard-1" ? 1 : 2;
        await ctx.handlers.onSubmitReview(
          ctx.agentId,
          {
            verdict: "approved",
            summary: `M${idx} ok`,
            blockers: [],
            advisories: [],
            unverified: [],
            commitSha: null,
            coverage: {
              items: [{ id: `M${idx}`, passed: true, evidence: "ok", files: [`src/m${idx}.ts`] }],
              outsideScope: [],
            },
          },
          ctx.caller,
        );
      }
    },
  });
  inPlaceRunner = new TestFactoryRunner({
    store: new FactoryStore(join(dir, "runs-inplace.json")),
    hostChecks: inPlaceHostChecks.manager,
    settings: async () => makeSettings({ reviewConcurrency: 2 }),
    prepareWorktree: async () => makePreparedWorktree(),
    now: makeClock(),
  });
  t.after(() => inPlaceRunner.close());

  const startedInPlace = await inPlaceRunner.startRun(
    {
      projectId: "proj-1",
      title: "in-place edit mutation check",
      requirement: "M1 and M2",
      approvedPlan: makeApprovedPlan(2),
    },
    inPlaceHarness.paseo,
  );
  await inPlaceRunner.waitForIdle(startedInPlace.id);
  const inPlaceFinal = (await inPlaceRunner.getRun(startedInPlace.id))!;
  assert.equal(inPlaceFinal.status, "failed");
  assert.match(inPlaceFinal.lastError ?? "", /工作树文件或提交发生变更/);
});

test("shard reminder recovers missing tool call; single shard infra failure settles siblings without starting queued shards and retries cleanly", async (t) => {
  const dir = await makeTempDir(t);
  const store = new FactoryStore(join(dir, "runs.json"));
  const files = makePlanItems(3).map((_, idx) => ({
    path: `src/m${idx + 1}.ts`,
    status: "M",
    insertions: 5,
    deletions: 0,
  }));
  const hostChecks = createFakeHostChecks({
    collectWorktreeDiff: async () => ({
      branch: "factory/test-branch",
      baseSha: "a".repeat(40),
      stat: "3 files",
      files,
      patch: "",
      truncated: false,
    }),
  });

  let reviewAttempt = 0;
  let shard2Settled = false;
  let shard3StartedInAttempt1 = false;
  let reminderReceived = false;

  let runner!: InstanceType<typeof TestFactoryRunner>;
  const harness = createFakePaseoHarness({
    getHandlers: () => runner.getToolHandlers(),
    script: async (ctx) => {
      if (ctx.slot === "builder") {
        await ctx.handlers.onRunChecks(ctx.agentId, { command: "npm test" }, ctx.caller);
        await ctx.handlers.onSubmitBuild(
          ctx.agentId,
          { summary: "built", changedFiles: files.map((f) => f.path), commitSha: null },
          ctx.caller,
        );
        return { status: "idle" };
      }
      if (ctx.slot === "reviewer") {
        if (ctx.shardId === "shard-1") {
          reviewAttempt += 1;
          if (reviewAttempt === 1) {
            return { status: "error", error: "model timeout" };
          }
          if (ctx.turnNumber === 1) {
            return { status: "idle" };
          }
          reminderReceived = true;
        }
        if (ctx.shardId === "shard-2" && reviewAttempt === 1) {
          await delay(30);
          shard2Settled = true;
        }
        if (ctx.shardId === "shard-3" && reviewAttempt === 1) {
          shard3StartedInAttempt1 = true;
        }
        const idx = Number(ctx.shardId!.replace("shard-", ""));
        await ctx.handlers.onSubmitReview(
          ctx.agentId,
          {
            verdict: "approved",
            summary: `M${idx} ok`,
            blockers: [],
            advisories: [],
            unverified: [],
            commitSha: null,
            coverage: {
              items: [{ id: `M${idx}`, passed: true, evidence: "ok", files: [`src/m${idx}.ts`] }],
              outsideScope: [],
            },
          },
          ctx.caller,
        );
      }
    },
  });

  runner = new TestFactoryRunner({
    store,
    hostChecks: hostChecks.manager,
    settings: async () => makeSettings({ reviewConcurrency: 2 }),
    prepareWorktree: async () => makePreparedWorktree(),
    now: makeClock(),
  });
  t.after(() => runner.close());

  const started = await runner.startRun(
    {
      projectId: "proj-1",
      title: "partial failure and retry",
      requirement: "M1 M2 M3",
      approvedPlan: makeApprovedPlan(3),
    },
    harness.paseo,
  );
  await runner.waitForIdle(started.id);
  const failedRun = (await runner.getRun(started.id))!;
  assert.equal(failedRun.status, "failed");
  assert.equal(failedRun.reworkRound, 0, "infra failure must not fabricate code rework");
  assert.match(failedRun.lastError ?? "", /M1/);
  assert.equal(shard2Settled, true, "in-flight sibling shard must settle cleanly");
  assert.equal(shard3StartedInAttempt1, false, "queued shard must not launch after sibling infra failure");
  assert.equal(failedRun.reviewShards?.find((s) => s.id === "shard-3")?.status, "canceled");
  for (const agent of harness.createdAgents.filter((a) => a.slot === "reviewer")) {
    assert.ok(agent.archivedAt, "failed round shard agents must be retired");
  }

  await runner.controlRun(
    { runId: started.id, expectedRevision: failedRun.revision, action: "retry" },
    harness.paseo,
  );
  await runner.waitForIdle(started.id);
  const retriedRun = (await runner.getRun(started.id))!;
  assert.equal(retriedRun.phase, "review");
  assert.equal(retriedRun.status, "ready");
  assert.equal(reminderReceived, true, "shard reminder must recover missing submit_review call");
});

test("mid-flight pause aborts shards, archives all shard agents, rejects late callbacks, and resume reuses completed shards", async (t) => {
  const dir = await makeTempDir(t);
  const store = new FactoryStore(join(dir, "runs.json"));
  const files = makePlanItems(4).map((_, idx) => ({
    path: `src/m${idx + 1}.ts`,
    status: "M",
    insertions: 5,
    deletions: 0,
  }));
  const hostChecks = createFakeHostChecks({
    collectWorktreeDiff: async () => ({
      branch: "factory/test-branch",
      baseSha: "a".repeat(40),
      stat: "4 files",
      files,
      patch: "",
      truncated: false,
    }),
  });

  let pausedOnce = false;
  let capturedCanceledShardCtx: ShardTurnContext | null = null;
  const pausedShardIds = new Set<string>();
  let releasePausedShards!: () => void;
  const pausedShardsGate = new Promise<void>((resolve) => {
    releasePausedShards = resolve;
  });
  t.after(() => releasePausedShards());
  let shard1Runs = 0;

  let runner!: InstanceType<typeof TestFactoryRunner>;
  const harness = createFakePaseoHarness({
    getHandlers: () => runner.getToolHandlers(),
    script: async (ctx) => {
      if (ctx.slot === "builder") {
        await ctx.handlers.onRunChecks(ctx.agentId, { command: "npm test" }, ctx.caller);
        await ctx.handlers.onSubmitBuild(
          ctx.agentId,
          { summary: "built", changedFiles: files.map((f) => f.path), commitSha: null },
          ctx.caller,
        );
        return { status: "idle" };
      }
      if (ctx.slot === "reviewer") {
        const idx = Number(ctx.shardId!.replace("shard-", ""));
        if (idx === 1) shard1Runs += 1;
        if (!pausedOnce && idx >= 2) {
          if (idx === 2) capturedCanceledShardCtx = ctx;
          pausedShardIds.add(ctx.shardId!);
          await pausedShardsGate;
          return { status: "idle" };
        }
        await ctx.handlers.onSubmitReview(
          ctx.agentId,
          {
            verdict: "approved",
            summary: `M${idx} ok`,
            blockers: [],
            advisories: [],
            unverified: [],
            commitSha: null,
            coverage: {
              items: [{ id: `M${idx}`, passed: true, evidence: "ok", files: [`src/m${idx}.ts`] }],
              outsideScope: [],
            },
          },
          ctx.caller,
        );
      }
    },
  });

  runner = new TestFactoryRunner({
    store,
    hostChecks: hostChecks.manager,
    settings: async () => makeSettings({ reviewConcurrency: 2 }),
    prepareWorktree: async () => makePreparedWorktree(),
    now: makeClock(),
  });
  t.after(() => runner.close());

  const started = await runner.startRun(
    {
      projectId: "proj-1",
      title: "pause and resume",
      requirement: "M1-M4",
      approvedPlan: makeApprovedPlan(4),
    },
    harness.paseo,
  );

  await waitForCondition("shard-1 completed and both active slots gated", async () => {
    const r = await runner.getRun(started.id);
    return (
      r?.reviewShards?.find((s) => s.id === "shard-1")?.status === "approved" &&
      capturedCanceledShardCtx !== null &&
      pausedShardIds.size === 2 &&
      r.reviewShards?.filter((s) => s.status === "running").length === 2
    );
  });

  pausedOnce = true;
  const beforePause = (await runner.getRun(started.id))!;
  const paused = await runner.controlRun(
    { runId: started.id, expectedRevision: beforePause.revision, action: "pause", note: "临时暂停" },
    harness.paseo,
  );
  releasePausedShards();
  await runner.waitForIdle(started.id);

  assert.equal(paused.status, "interrupted");
  assert.equal(paused.reviewShards?.find((s) => s.id === "shard-1")?.status, "approved");
  assert.equal(paused.reviewShards?.find((s) => s.id === "shard-2")?.status, "canceled");
  assert.equal(paused.plan?.items?.some((i) => i.state === "reviewing"), false);
  for (const agent of harness.createdAgents.filter((a) => a.slot === "reviewer")) {
    assert.ok(agent.archivedAt, `shard agent ${agent.id} must be archived on pause`);
  }

  await assert.rejects(
    async () =>
      runner.getToolHandlers().onSubmitReview(
        capturedCanceledShardCtx!.agentId,
        {
          verdict: "approved",
          summary: "late submit",
          blockers: [],
          advisories: [],
          unverified: [],
          commitSha: null,
          coverage: {
            items: [{ id: "M2", passed: true, evidence: "late", files: ["src/m2.ts"] }],
            outsideScope: [],
          },
        },
        capturedCanceledShardCtx!.caller,
      ),
    /失效|拒收/,
  );

  const afterPause = (await runner.getRun(started.id))!;
  await runner.controlRun(
    { runId: started.id, expectedRevision: afterPause.revision, action: "resume" },
    harness.paseo,
  );
  await runner.waitForIdle(started.id);

  const resumedFinal = (await runner.getRun(started.id))!;
  assert.equal(resumedFinal.phase, "review");
  assert.equal(resumedFinal.status, "ready");
  assert.equal(shard1Runs, 1, "completed shard-1 must be reused on resume without re-running");
  assert.deepEqual(
    resumedFinal.plan?.items?.map((i) => i.state),
    ["verified", "verified", "verified", "verified"],
  );
});

test("mid-flight discard and changeConversationRequirement abort active shards and archive every shard agent", async (t) => {
  const dir = await makeTempDir(t);
  for (const mode of ["discard", "change"] as const) {
    const store = new FactoryStore(join(dir, `runs-${mode}.json`));
    const hostChecks = createFakeHostChecks();
    let releaseShards!: () => void;
    const shardGate = new Promise<void>((resolve) => {
      releaseShards = resolve;
    });
    t.after(() => releaseShards());
    let startedCount = 0;

    let runner!: InstanceType<typeof TestFactoryRunner>;
    const harness = createFakePaseoHarness({
      getHandlers: () => runner.getToolHandlers(),
      script: async (ctx) => {
        if (ctx.slot === "builder") {
          await ctx.handlers.onRunChecks(ctx.agentId, { command: "npm test" }, ctx.caller);
          await ctx.handlers.onSubmitBuild(
            ctx.agentId,
            { summary: "built", changedFiles: ["src/m1.ts", "src/m2.ts"], commitSha: null },
            ctx.caller,
          );
          return { status: "idle" };
        }
        if (ctx.slot === "reviewer") {
          startedCount += 1;
          await shardGate;
          const idx = ctx.shardId === "shard-1" ? 1 : 2;
          await ctx.handlers.onSubmitReview(
            ctx.agentId,
            {
              verdict: "approved",
              summary: `M${idx} ok`,
              blockers: [],
              advisories: [],
              unverified: [],
              commitSha: null,
              coverage: {
                items: [{ id: `M${idx}`, passed: true, evidence: "ok", files: [`src/m${idx}.ts`] }],
                outsideScope: [],
              },
            },
            ctx.caller,
          );
        }
      },
    });

    runner = new TestFactoryRunner({
      store,
      hostChecks: hostChecks.manager,
      settings: async () => makeSettings({ reviewConcurrency: 2 }),
      prepareWorktree: async () => makePreparedWorktree(),
      now: makeClock(),
    });
    t.after(() => runner.close());

    const started = await runner.startRun(
      {
        projectId: "proj-1",
        title: `mid-flight ${mode}`,
        requirement: "M1 and M2",
        approvedPlan: makeApprovedPlan(2),
      },
      harness.paseo,
    );
    await waitForCondition(`${mode}: both shards running`, () => startedCount === 2);
    const live = (await runner.getRun(started.id))!;
    const initialReviewerAgents = harness.createdAgents.filter((a) => a.slot === "reviewer");
    assert.equal(initialReviewerAgents.length, 2);

    if (mode === "discard") {
      await runner.discardRun(
        { runId: started.id, expectedRevision: live.revision, cleanupWorktree: false },
        harness.paseo,
      );
      releaseShards();
      await runner.waitForIdle(started.id);
      const after = (await runner.getRun(started.id))!;
      assert.equal(after.phase, "canceled");
      for (const agent of initialReviewerAgents) {
        assert.ok(agent.archivedAt, "discard must archive every shard agent");
      }
    } else {
      await runner.requestChanges(
        {
          runId: started.id,
          expectedRevision: live.revision,
          feedback: "新增要求：加强边界校验",
          selectedAdvisories: [],
        },
        harness.paseo,
      );
      releaseShards();
      await runner.waitForIdle(started.id);
      const after = (await runner.getRun(started.id))!;
      assert.equal(after.requirementRevision, 2);
      assert.equal(after.phase, "review");
      for (const agent of initialReviewerAgents) {
        assert.ok(agent.archivedAt, "requirement change must archive previous round shard agents");
      }
    }
  }
});

test("permission waiting on a parallel shard focuses activeAgentId on that shard and clears cleanly", async (t) => {
  const dir = await makeTempDir(t);
  const store = new FactoryStore(join(dir, "runs.json"));
  const hostChecks = createFakeHostChecks();

  let sawPermissionWaitingOnShard2 = false;
  let shard2StateRef: FakeAgentState | null = null;
  let releasePermission!: () => void;
  const permGate = new Promise<void>((resolve) => {
    releasePermission = resolve;
  });
  t.after(() => releasePermission());

  let runner!: InstanceType<typeof TestFactoryRunner>;
  const harness = createFakePaseoHarness({
    getHandlers: () => runner.getToolHandlers(),
    script: async (ctx) => {
      if (ctx.slot === "builder") {
        await ctx.handlers.onRunChecks(ctx.agentId, { command: "npm test" }, ctx.caller);
        await ctx.handlers.onSubmitBuild(
          ctx.agentId,
          { summary: "built", changedFiles: ["src/m1.ts", "src/m2.ts"], commitSha: null },
          ctx.caller,
        );
        return { status: "idle" };
      }
      if (ctx.slot === "reviewer") {
        if (ctx.shardId === "shard-2") {
          shard2StateRef = ctx.state;
          await permGate;
        }
        const idx = ctx.shardId === "shard-1" ? 1 : 2;
        await ctx.handlers.onSubmitReview(
          ctx.agentId,
          {
            verdict: "approved",
            summary: `M${idx} ok`,
            blockers: [],
            advisories: [],
            unverified: [],
            commitSha: null,
            coverage: {
              items: [{ id: `M${idx}`, passed: true, evidence: "ok", files: [`src/m${idx}.ts`] }],
              outsideScope: [],
            },
          },
          ctx.caller,
        );
      }
    },
    onWait: async (state, _timeoutMs, turn) => {
      if (state.shardId === "shard-2" && state.pendingPermissions.length === 0 && !sawPermissionWaitingOnShard2) {
        state.pendingPermissions = [{ id: "perm-1", name: "read_file", title: "读取受限文件" }];
        return { status: "permission" };
      }
      return turn;
    },
  });

  runner = new TestFactoryRunner({
    store,
    hostChecks: hostChecks.manager,
    settings: async () => makeSettings({ reviewConcurrency: 2 }),
    prepareWorktree: async () => makePreparedWorktree(),
    now: makeClock(),
  });
  t.after(() => runner.close());

  const started = await runner.startRun(
    {
      projectId: "proj-1",
      title: "permission test",
      requirement: "M1 and M2",
      approvedPlan: makeApprovedPlan(2),
    },
    harness.paseo,
  );

  await waitForCondition("permission_waiting focused on shard-2 and shard-1 completed", async () => {
    const r = await runner.getRun(started.id);
    const shard1 = r?.reviewShards?.find((s) => s.id === "shard-1");
    const shard2 = r?.reviewShards?.find((s) => s.id === "shard-2");
    if (
      r?.events.some((e) => e.kind === "permission_waiting") &&
      shard1?.status === "approved" &&
      shard2?.agentId &&
      r.activeAgentId === shard2.agentId
    ) {
      sawPermissionWaitingOnShard2 = true;
      return true;
    }
    return false;
  });

  assert.equal(sawPermissionWaitingOnShard2, true);
  shard2StateRef!.pendingPermissions = [];
  for (const listener of shard2StateRef!.listeners) {
    listener({ kind: "upsert", agent: shard2StateRef! });
  }
  releasePermission();

  await runner.waitForIdle(started.id);
  const finalRun = (await runner.getRun(started.id))!;
  assert.equal(finalRun.phase, "review");
  assert.equal(finalRun.status, "ready");
  assert.ok(finalRun.events.some((e) => e.kind === "permission_cleared"));
});

test("restart recovery: reattaches to multiple active shards without BusyPeerError, runs remaining queued shard, and finalizes", async (t) => {
  const dir = await makeTempDir(t);
  const storePath = join(dir, "runs.json");
  const store = new FactoryStore(storePath);
  const now = makeClock();
  const files = makePlanItems(3).map((_, idx) => ({
    path: `src/m${idx + 1}.ts`,
    status: "M",
    insertions: 5,
    deletions: 0,
  }));

  let seed = createRun(
    {
      id: "run-recover-active",
      projectId: "proj-1",
      projectName: "proj-1",
      workspaceId: "ws-wt-1",
      workspaceName: "工厂｜wt-1",
      cwd: "/tmp/factory-wt-1",
      branch: "factory/recover",
      baseSha: "a".repeat(40),
      executionKind: "git-code",
      worktreeIsolated: true,
      approvedPlan: makeApprovedPlan(3),
      title: "restart recovery active shards",
      requirement: "M1 M2 M3",
    },
    now(),
  );
  seed.checkRuns = [
    {
      id: "chk-1",
      command: "npm test",
      kind: "test",
      source: "local-host",
      exitCode: 0,
      passed: 3,
      failed: 0,
      skipped: 0,
      durationMs: 10,
      summary: "3 passed",
      logUrl: null,
      at: now(),
    },
  ];
  seed = recordBuild(
    seed,
    { summary: "built", changedFiles: files.map((f) => f.path), commitSha: null, at: now() },
    now(),
  );
  const exec1 = "11111111-1111-4111-8111-111111111111";
  const exec2 = "22222222-2222-4222-8222-222222222222";
  const exec3 = "33333333-3333-4333-8333-333333333333";
  seed = initParallelReviewShards(
    seed,
    [
      { id: "shard-1", executionId: exec1, itemIds: ["M1"] },
      { id: "shard-2", executionId: exec2, itemIds: ["M2"] },
      { id: "shard-3", executionId: exec3, itemIds: ["M3"] },
    ],
    now(),
  );
  seed = startReviewShard(seed, { shardId: "shard-1", executionId: exec1, agentId: "agent-s1" }, now());
  seed = startReviewShard(seed, { shardId: "shard-2", executionId: exec2, agentId: "agent-s2" }, now());
  await store.save([FactoryRunSchema.parse(seed)]);

  const hostChecks = createFakeHostChecks({
    collectWorktreeDiff: async () => ({
      branch: "factory/recover",
      baseSha: "a".repeat(40),
      stat: "3 files",
      files,
      patch: "",
      truncated: false,
    }),
  });

  let runner!: InstanceType<typeof TestFactoryRunner>;
  let releaseRecovered1!: () => void;
  let releaseRecovered2!: () => void;
  const gate1 = new Promise<void>((resolve) => {
    releaseRecovered1 = resolve;
  });
  const gate2 = new Promise<void>((resolve) => {
    releaseRecovered2 = resolve;
  });
  t.after(() => {
    releaseRecovered1();
    releaseRecovered2();
  });

  const harness = createFakePaseoHarness({
    getHandlers: () => runner.getToolHandlers(),
    script: async (ctx) => {
      if (ctx.slot === "reviewer" && ctx.shardId === "shard-3") {
        await ctx.handlers.onSubmitReview(
          ctx.agentId,
          {
            verdict: "approved",
            summary: "M3 ok",
            blockers: [],
            advisories: [],
            unverified: [],
            commitSha: null,
            coverage: {
              items: [{ id: "M3", passed: true, evidence: "ok", files: ["src/m3.ts"] }],
              outsideScope: [],
            },
          },
          ctx.caller,
        );
      }
    },
  });

  const s1 = harness.registerExternalAgent({
    id: "agent-s1",
    workspaceId: "ws-wt-1",
    cwd: "/tmp/factory-wt-1",
    slot: "reviewer",
    shardId: "shard-1",
    labels: { [FACTORY_RUN_LABEL]: seed.id, [FACTORY_SLOT_LABEL]: "reviewer", [FACTORY_SHARD_LABEL]: "shard-1" },
    status: "running",
    activeTurn: true,
    pendingTurn: gate1.then(async () => {
      s1.state.status = "idle";
      s1.state.activeTurn = false;
      await runner.getToolHandlers().onSubmitReview(
        "agent-s1",
        {
          verdict: "approved",
          summary: "M1 recovered ok",
          blockers: [],
          advisories: [],
          unverified: [],
          commitSha: null,
          coverage: {
            items: [{ id: "M1", passed: true, evidence: "ok", files: ["src/m1.ts"] }],
            outsideScope: [],
          },
        },
        { workspaceId: "ws-wt-1", cwd: "/tmp/factory-wt-1", executionId: exec1, paseo: harness.paseo },
      );
      return { status: "idle" };
    }),
  });

  const s2 = harness.registerExternalAgent({
    id: "agent-s2",
    workspaceId: "ws-wt-1",
    cwd: "/tmp/factory-wt-1",
    slot: "reviewer",
    shardId: "shard-2",
    labels: { [FACTORY_RUN_LABEL]: seed.id, [FACTORY_SLOT_LABEL]: "reviewer", [FACTORY_SHARD_LABEL]: "shard-2" },
    status: "running",
    activeTurn: true,
    pendingTurn: gate2.then(async () => {
      s2.state.status = "idle";
      s2.state.activeTurn = false;
      await runner.getToolHandlers().onSubmitReview(
        "agent-s2",
        {
          verdict: "approved",
          summary: "M2 recovered ok",
          blockers: [],
          advisories: [],
          unverified: [],
          commitSha: null,
          coverage: {
            items: [{ id: "M2", passed: true, evidence: "ok", files: ["src/m2.ts"] }],
            outsideScope: [],
          },
        },
        { workspaceId: "ws-wt-1", cwd: "/tmp/factory-wt-1", executionId: exec2, paseo: harness.paseo },
      );
      return { status: "idle" };
    }),
  });

  runner = new TestFactoryRunner({
    store: new FactoryStore(storePath),
    hostChecks: hostChecks.manager,
    settings: async () => makeSettings({ reviewConcurrency: 2 }),
    exec: async (_cmd, args) => {
      if (args.includes("status")) return { stdout: "", stderr: "" };
      if (args.includes("rev-parse")) return { stdout: "a".repeat(40), stderr: "" };
      return { stdout: "", stderr: "" };
    },
    now: makeClock("2026-04-10T10:10:00.000Z"),
  });
  t.after(() => runner.close());

  await runner.observeHost(harness.paseo);
  await waitForCondition("reattached to both active shards", async () => {
    const r = await runner.getRun(seed.id);
    return r?.status === "running" && r.events.some((e) => e.kind === "execution_reattached");
  });

  releaseRecovered1();
  releaseRecovered2();
  await runner.waitForIdle(seed.id);

  const finalRun = (await runner.getRun(seed.id))!;
  assert.equal(finalRun.phase, "review");
  assert.equal(finalRun.status, "ready");
  assert.equal(finalRun.recoveryPending, false);
  assert.deepEqual(
    finalRun.plan?.items?.map((i) => i.state),
    ["verified", "verified", "verified"],
  );
});

test("restart recovery: all-received shards auto-finalize; stopped incomplete shards hold then resume/retry cleanly; unknown busy peer still holds", async (t) => {
  const dir = await makeTempDir(t);
  const now = makeClock();

  const buildSeedRun = (id: string) => {
    let run = createRun(
      {
        id,
        projectId: "proj-1",
        projectName: "proj-1",
        workspaceId: "ws-wt-1",
        workspaceName: "工厂｜wt-1",
        cwd: "/tmp/factory-wt-1",
        branch: "factory/recover",
        baseSha: "a".repeat(40),
        executionKind: "git-code",
        worktreeIsolated: true,
        approvedPlan: makeApprovedPlan(2),
        title: id,
        requirement: "M1 and M2",
      },
      now(),
    );
    run.checkRuns = [
      {
        id: "chk-1",
        command: "npm test",
        kind: "test",
        source: "local-host",
        exitCode: 0,
        passed: 2,
        failed: 0,
        skipped: 0,
        durationMs: 10,
        summary: "2 passed",
        logUrl: null,
        at: now(),
      },
    ];
    run = recordBuild(
      run,
      { summary: "built", changedFiles: ["src/m1.ts", "src/m2.ts"], commitSha: null, at: now() },
      now(),
    );
    const e1 = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const e2 = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    run = initParallelReviewShards(
      run,
      [
        { id: "shard-1", executionId: e1, itemIds: ["M1"] },
        { id: "shard-2", executionId: e2, itemIds: ["M2"] },
      ],
      now(),
    );
    run = startReviewShard(run, { shardId: "shard-1", executionId: e1, agentId: `${id}-a1` }, now());
    run = startReviewShard(run, { shardId: "shard-2", executionId: e2, agentId: `${id}-a2` }, now());
    return { run, e1, e2 };
  };

  {
    const storePath = join(dir, "all-received.json");
    const { run } = buildSeedRun("run-all-received");
    let seeded = recordReviewShard(
      run,
      "shard-1",
      {
        verdict: "approved",
        summary: "M1 ok",
        blockers: [],
        advisories: [],
        unverified: [],
        commitSha: null,
        at: now(),
        coverage: { items: [{ id: "M1", passed: true, evidence: "ok", files: ["src/m1.ts"] }], outsideScope: [] },
      },
      now(),
    );
    seeded = recordReviewShard(
      seeded,
      "shard-2",
      {
        verdict: "approved",
        summary: "M2 ok",
        blockers: [],
        advisories: [],
        unverified: [],
        commitSha: null,
        at: now(),
        coverage: { items: [{ id: "M2", passed: true, evidence: "ok", files: ["src/m2.ts"] }], outsideScope: [] },
      },
      now(),
    );
    await new FactoryStore(storePath).save([FactoryRunSchema.parse(seeded)]);

    let runner!: InstanceType<typeof TestFactoryRunner>;
    const harness = createFakePaseoHarness({
      getHandlers: () => runner.getToolHandlers(),
      script: async () => ({ status: "idle" }),
    });
    harness.registerExternalAgent({
      id: "run-all-received-a1",
      workspaceId: "ws-wt-1",
      cwd: "/tmp/factory-wt-1",
      labels: { [FACTORY_RUN_LABEL]: "run-all-received", [FACTORY_SLOT_LABEL]: "reviewer", [FACTORY_SHARD_LABEL]: "shard-1" },
    });
    harness.registerExternalAgent({
      id: "run-all-received-a2",
      workspaceId: "ws-wt-1",
      cwd: "/tmp/factory-wt-1",
      labels: { [FACTORY_RUN_LABEL]: "run-all-received", [FACTORY_SLOT_LABEL]: "reviewer", [FACTORY_SHARD_LABEL]: "shard-2" },
    });

    runner = new TestFactoryRunner({
      store: new FactoryStore(storePath),
      hostChecks: createFakeHostChecks().manager,
      settings: async () => makeSettings({ reviewConcurrency: 2 }),
      exec: async (_cmd, args) => ({ stdout: args.includes("rev-parse") ? "a".repeat(40) : "", stderr: "" }),
      now: makeClock("2026-04-10T10:20:00.000Z"),
    });
    t.after(() => runner.close());

    await runner.observeHost(harness.paseo);
    await runner.waitForIdle("run-all-received");
    const finalRun = (await runner.getRun("run-all-received"))!;
    assert.equal(finalRun.phase, "review");
    assert.equal(finalRun.status, "ready");
    assert.equal(finalRun.recoveryPending, false);
  }

  {
    const storePath = join(dir, "partial-hold.json");
    const { run } = buildSeedRun("run-partial-hold");
    const seeded = recordReviewShard(
      run,
      "shard-1",
      {
        verdict: "approved",
        summary: "M1 ok",
        blockers: [],
        advisories: [],
        unverified: [],
        commitSha: null,
        at: now(),
        coverage: { items: [{ id: "M1", passed: true, evidence: "ok", files: ["src/m1.ts"] }], outsideScope: [] },
      },
      now(),
    );
    await new FactoryStore(storePath).save([FactoryRunSchema.parse(seeded)]);

    const spawnedReviewerShards: string[] = [];
    let runner!: InstanceType<typeof TestFactoryRunner>;
    const harness = createFakePaseoHarness({
      getHandlers: () => runner.getToolHandlers(),
      script: async (ctx) => {
        if (ctx.slot === "reviewer") {
          spawnedReviewerShards.push(ctx.shardId ?? "serial");
          await ctx.handlers.onSubmitReview(
            ctx.agentId,
            {
              verdict: "approved",
              summary: "M2 resumed ok",
              blockers: [],
              advisories: [],
              unverified: [],
              commitSha: null,
              coverage: { items: [{ id: "M2", passed: true, evidence: "ok", files: ["src/m2.ts"] }], outsideScope: [] },
            },
            ctx.caller,
          );
        }
      },
    });
    harness.registerExternalAgent({
      id: "run-partial-hold-a1",
      workspaceId: "ws-wt-1",
      cwd: "/tmp/factory-wt-1",
      labels: { [FACTORY_RUN_LABEL]: "run-partial-hold", [FACTORY_SLOT_LABEL]: "reviewer", [FACTORY_SHARD_LABEL]: "shard-1" },
    });
    harness.registerExternalAgent({
      id: "run-partial-hold-a2",
      workspaceId: "ws-wt-1",
      cwd: "/tmp/factory-wt-1",
      labels: { [FACTORY_RUN_LABEL]: "run-partial-hold", [FACTORY_SLOT_LABEL]: "reviewer", [FACTORY_SHARD_LABEL]: "shard-2" },
    });

    runner = new TestFactoryRunner({
      store: new FactoryStore(storePath),
      hostChecks: createFakeHostChecks().manager,
      settings: async () => makeSettings({ reviewConcurrency: 2 }),
      exec: async (_cmd, args) => ({ stdout: args.includes("rev-parse") ? "a".repeat(40) : "", stderr: "" }),
      now: makeClock("2026-04-10T10:30:00.000Z"),
    });
    t.after(() => runner.close());

    await runner.observeHost(harness.paseo);
    await runner.waitForIdle("run-partial-hold");
    const held = (await runner.getRun("run-partial-hold"))!;
    assert.equal(held.status, "interrupted");
    assert.equal(held.recoveryPending, true);
    assert.match(held.lastError ?? "", /并行复核中断（已完成 1\/2 项）/);

    await runner.controlRun(
      { runId: "run-partial-hold", expectedRevision: held.revision, action: "resume" },
      harness.paseo,
    );
    await runner.waitForIdle("run-partial-hold");
    const resumed = (await runner.getRun("run-partial-hold"))!;
    assert.equal(resumed.phase, "review");
    assert.equal(resumed.status, "ready");
    assert.deepEqual(spawnedReviewerShards, ["shard-2"], "resume after recovery hold must reuse completed shard-1 and only spawn shard-2");
  }

  {
    const storePath = join(dir, "partial-hold-retry.json");
    const { run } = buildSeedRun("run-partial-hold-retry");
    const seeded = recordReviewShard(
      run,
      "shard-1",
      {
        verdict: "approved",
        summary: "M1 ok",
        blockers: [],
        advisories: [],
        unverified: [],
        commitSha: null,
        at: now(),
        coverage: { items: [{ id: "M1", passed: true, evidence: "ok", files: ["src/m1.ts"] }], outsideScope: [] },
      },
      now(),
    );
    await new FactoryStore(storePath).save([FactoryRunSchema.parse(seeded)]);

    const spawnedRetryShards: string[] = [];
    let runner!: InstanceType<typeof TestFactoryRunner>;
    const harness = createFakePaseoHarness({
      getHandlers: () => runner.getToolHandlers(),
      script: async (ctx) => {
        if (ctx.slot === "reviewer") {
          spawnedRetryShards.push(ctx.shardId ?? "serial");
          const idx = ctx.shardId === "shard-1" ? 1 : 2;
          await ctx.handlers.onSubmitReview(
            ctx.agentId,
            {
              verdict: "approved",
              summary: `M${idx} retried ok`,
              blockers: [],
              advisories: [],
              unverified: [],
              commitSha: null,
              coverage: { items: [{ id: `M${idx}`, passed: true, evidence: "ok", files: [`src/m${idx}.ts`] }], outsideScope: [] },
            },
            ctx.caller,
          );
        }
      },
    });
    harness.registerExternalAgent({
      id: "run-partial-hold-retry-a1",
      workspaceId: "ws-wt-1",
      cwd: "/tmp/factory-wt-1",
      labels: { [FACTORY_RUN_LABEL]: "run-partial-hold-retry", [FACTORY_SLOT_LABEL]: "reviewer", [FACTORY_SHARD_LABEL]: "shard-1" },
    });
    harness.registerExternalAgent({
      id: "run-partial-hold-retry-a2",
      workspaceId: "ws-wt-1",
      cwd: "/tmp/factory-wt-1",
      labels: { [FACTORY_RUN_LABEL]: "run-partial-hold-retry", [FACTORY_SLOT_LABEL]: "reviewer", [FACTORY_SHARD_LABEL]: "shard-2" },
    });

    runner = new TestFactoryRunner({
      store: new FactoryStore(storePath),
      hostChecks: createFakeHostChecks().manager,
      settings: async () => makeSettings({ reviewConcurrency: 2 }),
      exec: async (_cmd, args) => ({ stdout: args.includes("rev-parse") ? "a".repeat(40) : "", stderr: "" }),
      now: makeClock("2026-04-10T10:35:00.000Z"),
    });
    t.after(() => runner.close());

    await runner.observeHost(harness.paseo);
    await runner.waitForIdle("run-partial-hold-retry");
    const held = (await runner.getRun("run-partial-hold-retry"))!;
    assert.equal(held.status, "interrupted");
    assert.equal(held.recoveryPending, true);

    await runner.controlRun(
      { runId: "run-partial-hold-retry", expectedRevision: held.revision, action: "retry" },
      harness.paseo,
    );
    await runner.waitForIdle("run-partial-hold-retry");
    const retried = (await runner.getRun("run-partial-hold-retry"))!;
    assert.equal(retried.phase, "review");
    assert.equal(retried.status, "ready");
    assert.deepEqual(spawnedRetryShards.sort(), ["shard-1", "shard-2"], "retry after recovery hold must reset and re-run all shards");
  }

  {
    const storePath = join(dir, "busy-peer.json");
    const { run } = buildSeedRun("run-busy-peer");
    await new FactoryStore(storePath).save([FactoryRunSchema.parse(run)]);

    let runner!: InstanceType<typeof TestFactoryRunner>;
    const harness = createFakePaseoHarness({
      getHandlers: () => runner.getToolHandlers(),
      script: async () => ({ status: "idle" }),
    });
    harness.registerExternalAgent({
      id: "run-busy-peer-a1",
      workspaceId: "ws-wt-1",
      cwd: "/tmp/factory-wt-1",
      labels: { [FACTORY_RUN_LABEL]: "run-busy-peer", [FACTORY_SLOT_LABEL]: "reviewer", [FACTORY_SHARD_LABEL]: "shard-1" },
    });
    harness.registerExternalAgent({
      id: "run-busy-peer-a2",
      workspaceId: "ws-wt-1",
      cwd: "/tmp/factory-wt-1",
      labels: { [FACTORY_RUN_LABEL]: "run-busy-peer", [FACTORY_SLOT_LABEL]: "reviewer", [FACTORY_SHARD_LABEL]: "shard-2" },
    });
    harness.registerExternalAgent({
      id: "rogue-peer-agent",
      workspaceId: "ws-wt-1",
      cwd: "/tmp/factory-wt-1",
      labels: {},
      status: "running",
      activeTurn: true,
    });

    runner = new TestFactoryRunner({
      store: new FactoryStore(storePath),
      hostChecks: createFakeHostChecks().manager,
      settings: async () => makeSettings({ reviewConcurrency: 2 }),
      exec: async (_cmd, args) => ({ stdout: args.includes("rev-parse") ? "a".repeat(40) : "", stderr: "" }),
      now: makeClock("2026-04-10T10:40:00.000Z"),
    });
    t.after(() => runner.close());

    await runner.observeHost(harness.paseo);
    await runner.waitForIdle("run-busy-peer");
    const held = (await runner.getRun("run-busy-peer"))!;
    assert.equal(held.status, "interrupted");
    assert.equal(held.recoveryPending, true);
    assert.match(held.lastError ?? "", /rogue-peer-agent/);
  }

  {
    const storePath = join(dir, "all-received-missing-diff.json");
    const { run } = buildSeedRun("run-missing-diff");
    let seeded = recordReviewShard(
      run,
      "shard-1",
      {
        verdict: "approved",
        summary: "M1 ok",
        blockers: [],
        advisories: [],
        unverified: [],
        commitSha: null,
        at: now(),
        coverage: { items: [{ id: "M1", passed: true, evidence: "ok", files: ["src/m1.ts"] }], outsideScope: [] },
      },
      now(),
    );
    seeded = recordReviewShard(
      seeded,
      "shard-2",
      {
        verdict: "approved",
        summary: "M2 ok",
        blockers: [],
        advisories: [],
        unverified: [],
        commitSha: null,
        at: now(),
        coverage: { items: [{ id: "M2", passed: true, evidence: "ok", files: ["src/m2.ts"] }], outsideScope: [] },
      },
      now(),
    );
    await new FactoryStore(storePath).save([FactoryRunSchema.parse(seeded)]);

    let runner!: InstanceType<typeof TestFactoryRunner>;
    const harness = createFakePaseoHarness({
      getHandlers: () => runner.getToolHandlers(),
      script: async () => ({ status: "idle" }),
    });
    harness.registerExternalAgent({
      id: "run-missing-diff-a1",
      workspaceId: "ws-wt-1",
      cwd: "/tmp/factory-wt-1",
      labels: { [FACTORY_RUN_LABEL]: "run-missing-diff", [FACTORY_SLOT_LABEL]: "reviewer", [FACTORY_SHARD_LABEL]: "shard-1" },
    });
    harness.registerExternalAgent({
      id: "run-missing-diff-a2",
      workspaceId: "ws-wt-1",
      cwd: "/tmp/factory-wt-1",
      labels: { [FACTORY_RUN_LABEL]: "run-missing-diff", [FACTORY_SLOT_LABEL]: "reviewer", [FACTORY_SHARD_LABEL]: "shard-2" },
    });

    const failingDiffChecks = createFakeHostChecks({
      collectWorktreeDiff: async () => {
        throw new Error("git diff failed");
      },
    });
    runner = new TestFactoryRunner({
      store: new FactoryStore(storePath),
      hostChecks: failingDiffChecks.manager,
      settings: async () => makeSettings({ reviewConcurrency: 2 }),
      exec: async (_cmd, args) => ({ stdout: args.includes("rev-parse") ? "a".repeat(40) : "", stderr: "" }),
      now: makeClock("2026-04-10T10:45:00.000Z"),
    });
    t.after(() => runner.close());

    await runner.observeHost(harness.paseo);
    await runner.waitForIdle("run-missing-diff");
    const held = (await runner.getRun("run-missing-diff"))!;
    assert.equal(held.status, "interrupted");
    assert.equal(held.recoveryPending, true);
    assert.match(held.lastError ?? "", /未能核对完整差异，禁止批准/);
  }

  {
    const storePath = join(dir, "partial-reattach-retire-dead.json");
    const { run, e1 } = buildSeedRun("run-reattach-dead");
    await new FactoryStore(storePath).save([FactoryRunSchema.parse(run)]);

    let releaseLive!: () => void;
    const liveGate = new Promise<void>((resolve) => {
      releaseLive = resolve;
    });
    t.after(() => releaseLive());

    let runner!: InstanceType<typeof TestFactoryRunner>;
    const harness = createFakePaseoHarness({
      getHandlers: () => runner.getToolHandlers(),
      script: async (ctx) => {
        if (ctx.slot === "reviewer") {
          await ctx.handlers.onSubmitReview(
            ctx.agentId,
            {
              verdict: "approved",
              summary: "M2 requeued ok",
              blockers: [],
              advisories: [],
              unverified: [],
              commitSha: null,
              coverage: { items: [{ id: "M2", passed: true, evidence: "ok", files: ["src/m2.ts"] }], outsideScope: [] },
            },
            ctx.caller,
          );
        }
      },
    });
    const liveShard1 = harness.registerExternalAgent({
      id: "run-reattach-dead-a1",
      workspaceId: "ws-wt-1",
      cwd: "/tmp/factory-wt-1",
      slot: "reviewer",
      shardId: "shard-1",
      labels: { [FACTORY_RUN_LABEL]: "run-reattach-dead", [FACTORY_SLOT_LABEL]: "reviewer", [FACTORY_SHARD_LABEL]: "shard-1" },
      status: "running",
      activeTurn: true,
      pendingTurn: liveGate.then(async () => {
        liveShard1.state.status = "idle";
        liveShard1.state.activeTurn = false;
        await runner.getToolHandlers().onSubmitReview(
          "run-reattach-dead-a1",
          {
            verdict: "approved",
            summary: "M1 ok",
            blockers: [],
            advisories: [],
            unverified: [],
            commitSha: null,
            coverage: { items: [{ id: "M1", passed: true, evidence: "ok", files: ["src/m1.ts"] }], outsideScope: [] },
          },
          { workspaceId: "ws-wt-1", cwd: "/tmp/factory-wt-1", executionId: e1, paseo: harness.paseo },
        );
        return { status: "idle" };
      }),
    });
    const deadShard2 = harness.registerExternalAgent({
      id: "run-reattach-dead-a2",
      workspaceId: "ws-wt-1",
      cwd: "/tmp/factory-wt-1",
      slot: "reviewer",
      shardId: "shard-2",
      labels: { [FACTORY_RUN_LABEL]: "run-reattach-dead", [FACTORY_SLOT_LABEL]: "reviewer", [FACTORY_SHARD_LABEL]: "shard-2" },
      status: "idle",
      activeTurn: false,
    });

    runner = new TestFactoryRunner({
      store: new FactoryStore(storePath),
      hostChecks: createFakeHostChecks().manager,
      settings: async () => makeSettings({ reviewConcurrency: 2 }),
      exec: async (_cmd, args) => ({ stdout: args.includes("rev-parse") ? "a".repeat(40) : "", stderr: "" }),
      now: makeClock("2026-04-10T10:50:00.000Z"),
    });
    t.after(() => runner.close());

    await runner.observeHost(harness.paseo);
    await waitForCondition("dead shard-2 retired during partial reattach", () => Boolean(deadShard2.state.archivedAt));
    assert.ok(deadShard2.state.archivedAt, "dead sibling shard agent must be archived on partial reattach");

    releaseLive();
    await runner.waitForIdle("run-reattach-dead");
    const finalRun = (await runner.getRun("run-reattach-dead"))!;
    assert.equal(finalRun.phase, "review");
    assert.equal(finalRun.status, "ready");
  }
});
