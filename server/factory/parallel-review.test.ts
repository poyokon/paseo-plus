import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setImmediate, setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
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
const { skillHome, deliveredSkills } = await import("../../test-support/engineering-skills");

const {
  DEFAULT_FACTORY_SETTINGS,
  FACTORY_RUN_LABEL,
  FACTORY_SHARD_LABEL,
  FACTORY_SLOT_LABEL,
  FactoryRunSchema,
  isFactoryPermissionWaiting,
} = await import("../../shared/factory");
const { FactoryRunner: ProductionRunner } = await import("./runner");
const { botRecordSchema } = await import("../../shared/bots");
const { createBotAutonomy } = await import("../bots/autonomy");
const { applyFingerprintCheckEvidenceGate } = await import("./runner-parallel-review");
const { HostChecksManager: RealHostChecksManager } = await import("./host-checks");
const { FactoryStore } = await import("./store");
const { getVerificationBlockReason, latestCheckRunsByCommand } = await import("../../shared/factory-evidence");
const { createRun, failRun, finalizeParallelReview, recordBuild, initParallelReviewShards, startReviewShard, recordReviewShard } = await import("./state-machine");
const { qualityFor, recordDesignReview } = await import("./design");
loader.deregister();

const execFileAsync = promisify(execFile);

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
  getProfiles?: () => Promise<ReturnType<typeof makeProfiles>>;
  script: (ctx: ShardTurnContext) => Promise<{ status: string; error?: string | null } | void>;
  onWait?: (
    state: FakeAgentState,
    timeoutMs: number,
    turn: Promise<{ status: string; error?: string | null }>,
  ) => Promise<{ status: string; error?: string | null }>;
  onRefresh?: (state: FakeAgentState) => Promise<void | null>;
  onArchive?: (state: FakeAgentState) => Promise<void>;
}) {
  const defaultCwd = options.cwd ?? "/tmp/factory-wt-1";
  const agentStates = new Map<string, FakeAgentState>();
  const createdAgents: FakeAgentState[] = [];
  const archivedIds: string[] = [];

  function makeHandle(state: FakeAgentState) {
    return {
      id: state.id,
      current: () => ({ ...state }),
      refresh: async () => {
        if (options.onRefresh) {
          const override = await options.onRefresh(state);
          if (override === null) return null;
        }
        return {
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
        };
      },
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
        if (options.onArchive) {
          await options.onArchive(state);
        }
        state.archivedAt = "2026-04-10T10:59:00.000Z";
        state.status = "closed";
        state.activeTurn = false;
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
          agentProfiles: options.getProfiles
            ? await options.getProfiles()
            : makeProfiles(options.reviewerReadOnly ?? false),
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
  syncHybridPreview?: (opts: {
    runId: string;
    cwd: string;
    signal?: AbortSignal;
  }) => Promise<FactoryPreview>;
  collectWorktreeDiff?: (opts: {
    cwd: string;
    baseSha?: string | null;
    strictBaseSha?: boolean;
  }) => Promise<FactoryDiff>;
  collectWorktreeFingerprint?: (opts: { cwd: string }) => Promise<string>;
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
    syncHybridPreview: async (opts: {
      runId: string;
      cwd: string;
      signal?: AbortSignal;
    }): Promise<FactoryPreview> => {
      if (overrides.syncHybridPreview) return overrides.syncHybridPreview(opts);
      return {
        status: "unavailable",
        source: "local-host",
        url: null,
        note: "no preview",
        updatedAt: "2026-04-10T10:02:00.000Z",
      };
    },
    collectWorktreeDiff: async (opts: {
      cwd: string;
      baseSha?: string | null;
      strictBaseSha?: boolean;
    }): Promise<FactoryDiff> => {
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
    collectWorktreeFingerprint: async (opts: { cwd: string }): Promise<string> => {
      if (overrides.collectWorktreeFingerprint) return overrides.collectWorktreeFingerprint(opts);
      return `fp-${opts.cwd}`;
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

  const id = "d".repeat(64);
  const check = "测量首行距顶至少八像素";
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
          assert.equal(ctx.prompt.includes(check), idx === 1);
          await ctx.handlers.onSubmitReview(
            ctx.agentId,
            {
              verdict: "approved",
              summary: `${itemId} 验证通过`,
              blockers: [],
              advisories: [],
              unverified: [],
              commitSha: null,
              designChecks: [{ id, version: 1, itemId: "M1", check, file: "src/m1.ts", passed: true,
                observed: { method: "geometry", viewportWidth: 390, readings: [{ metric: "padding-top", value: 12, unit: "px" }] } }],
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
    designRules: () => [{ id, version: 1, projectId: "proj-1", component: "侧栏", platform: "插件",
      adopted: makeClock()(), paused: false,
      draft: { problem: "侧栏留白过小", condition: "窄屏显示侧栏时", advice: "侧栏顶部保留空白", check } }],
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
      approvedPlan: { ...makeApprovedPlan(6), taskKind: "frontend",
        acceptance: ["插件侧栏布局", ...makeApprovedPlan(6).acceptance.slice(1)] },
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
  assert.equal(qualityFor([afterFirst], id)[0]?.state, "待验证");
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
  assert.deepEqual(qualityFor([finalRun], id).map(r => [r.state, r.itemId, r.file]), [["已验证", "M1", "src/m1.ts"]]);
  assert.match(qualityFor([finalRun], id)[0].observed!, /几何测量.*390px.*padding-top = 12px/s);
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

const visualRule = {
  id: "b".repeat(64), version: 1, projectId: "proj-1", component: "侧栏", platform: "插件",
  adopted: makeClock()(), paused: false, draft: {
    problem: "侧栏留白过小", condition: "窄屏显示侧栏时", advice: "侧栏顶部保留空白", check: "测量首行距顶至少八像素",
  },
} as const;

test("parallel rework without coverage keeps the observed design failure separate from the next round", async t => {
  const store = new FactoryStore(join(await makeTempDir(t), "runs.json"));
  const runner = new TestFactoryRunner({
    store, hostChecks: createFakeHostChecks().manager, designRules: () => [visualRule],
    settings: async () => makeSettings({ reviewConcurrency: 2 }),
    prepareWorktree: async () => makePreparedWorktree(), now: makeClock(),
  });
  t.after(() => runner.close());
  let builds = 0;
  const harness = createFakePaseoHarness({
    getHandlers: () => runner.getToolHandlers(),
    script: async ({ slot, agentId, handlers, caller, shardId }) => {
      if (slot === "builder") {
        builds++;
        await handlers.onRunChecks(agentId, { command: "npm test" }, caller);
        await handlers.onSubmitBuild(agentId, { summary: "调整间距", changedFiles: ["src/m1.ts", "src/m2.ts"], commitSha: null }, caller);
        return;
      }
      assert.ok(shardId);
      const sidebar = shardId === "shard-1";
      const itemId = sidebar ? "M1" : "M2";
      const file = sidebar ? "src/m1.ts" : "src/m2.ts";
      const failed = sidebar && builds === 1;
      const observed = { method: "geometry" as const, viewportWidth: 390,
        readings: [{ metric: "padding-top", value: failed ? 3 : 12, unit: "px" as const }] };
      await handlers.onSubmitReview(agentId, {
        verdict: failed ? "rework" : "approved", summary: itemId, blockers: failed ? ["实测侧栏首行间距仅 3px"] : [],
        advisories: [], unverified: [], commitSha: null,
        designChecks: sidebar ? [{ id: visualRule.id, version: 1, itemId, check: visualRule.draft.check, file, observed, passed: !failed }] : [],
        ...(!failed ? { coverage: { items: [{ id: itemId, passed: true, evidence: "检查通过", files: [file] }], outsideScope: [] } } : {}),
      }, caller);
    },
  });
  const started = await runner.startRun({
    projectId: "proj-1", requirement: "调整插件侧栏布局",
    approvedPlan: { ...makeApprovedPlan(2), taskKind: "frontend", acceptance: ["检查插件侧栏布局", "检查标题"] },
    stopAt: "preview",
  }, harness.paseo);
  await runner.waitForIdle(started.id);
  const [run] = await new FactoryStore(store.filePath).load();
  assert.equal(run.review?.verdict, "approved", run.lastError ?? "");
  assert.equal(builds, 2);
  assert.deepEqual(qualityFor([run], visualRule.id).map(r => [r.round, r.state, r.file, r.observed]), [
    [0, "未通过", "src/m1.ts", "几何测量 · 视口 390px\npadding-top = 3px"],
    [1, "已验证", "src/m1.ts", "几何测量 · 视口 390px\npadding-top = 12px"],
  ]);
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
      worktreeFingerprint: "fp-/tmp/factory-wt-1",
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
  seed.reviewBaselineFingerprints = { "proj-1": "fp-/tmp/factory-wt-1" };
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

function reviewSeedFactory(now: () => string) {
  return function buildSeedRun(id: string) {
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
        worktreeFingerprint: "fp-/tmp/factory-wt-1",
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
    run.reviewBaselineFingerprints = { "proj-1": "fp-/tmp/factory-wt-1" };
    return { run, e1, e2 };
  };
}

for (const scenario of ["clean", "drift", "late-receipt"]) {
  test(`Bot recovery tracks both reviewers and reuses only unchanged evidence (${scenario})`, async t => {
    const drift = scenario === "drift";
    const dir = await makeTempDir(t);
    const now = makeClock();
    const buildSeedRun = reviewSeedFactory(now);
    const { run } = buildSeedRun("bot-partial");
    const seeded = recordReviewShard(run, "shard-1", {
      verdict: "approved", summary: "M1 ok", blockers: [], advisories: [], unverified: [], commitSha: null, at: now(),
      coverage: { items: [{ id: "M1", passed: true, evidence: "ok", files: ["src/m1.ts"] }], outsideScope: [] },
    }, now());
    const bot = botRecordSchema.parse({
      id: "bot", name: "Bot", roleTitle: "", avatar: { kind: "icon", value: "Bot", accent: "#aabbcc" },
      scope: { mode: "all_projects", projectIds: [] }, persona: { systemPrompt: "", tone: "" },
      runtime: { provider: "codex", model: "test" }, createdAt: now(), updatedAt: now(),
      activeAgentId: "lead", activeWorkspaceId: "ws-lead",
    });
    const failed = failRun(seeded, "workspace unavailable", now());
    const store = new FactoryStore(join(dir, "runs.json"));
    await store.save([{ ...failed, originAgentId: "lead", originWorkspaceId: "ws-lead",
      originBotId: bot.id, stopAt: "preview", autoMergePr: false }]);
    const autonomy = createBotAutonomy();
    autonomy.markAutomatedTurn("lead", { botId: bot.id, messageId: "notice" });
    let runner!: InstanceType<typeof TestFactoryRunner>;
    const harness = createFakePaseoHarness({
      getHandlers: () => runner.getToolHandlers(),
      script: async ctx => {
        if (ctx.slot !== "reviewer") return;
        await ctx.handlers.onSubmitReview(ctx.agentId, {
          verdict: "approved", summary: "M2 ok", blockers: [], advisories: [], unverified: [], commitSha: null,
          coverage: { items: [{ id: "M2", passed: true, evidence: "ok", files: ["src/m2.ts"] }], outsideScope: [] },
        }, ctx.caller);
      },
    });
    harness.registerExternalAgent({ id: "lead", workspaceId: "ws-lead", cwd: dir });
    const [first, second] = [1, 2].map(n => harness.registerExternalAgent({
      id: run.id + "-a" + n, cwd: run.cwd, workspaceId: run.workspaceId, status: "running",
      labels: { [FACTORY_RUN_LABEL]: run.id, [FACTORY_SLOT_LABEL]: "reviewer", [FACTORY_SHARD_LABEL]: "shard-" + n },
    }).state);
    runner = new TestFactoryRunner({
      bots: { autonomy, resolveBotForAgent: async () => bot, resolveActiveAgentForBot: async () => bot },
      store, hostChecks: createFakeHostChecks({ collectWorktreeFingerprint: async () => drift ? "changed" : "fp-" + run.cwd }).manager,
      settings: async () => makeSettings({ reviewConcurrency: 2 }),
      exec: async (_cmd, args) => ({ stdout: args.includes("rev-parse") ? "a".repeat(40) : "", stderr: "" }),
      now,
    });
    t.after(() => runner.close());
    const waiting = await runner.handleConversationAction({
      runId: run.id, expectedRevision: failed.revision, originAgentId: "lead", originWorkspaceId: "ws-lead", action: "retry",
    }, harness.paseo);
    assert.equal(waiting.botRecovery?.workers.length, 2);
    if (scenario === "late-receipt") {
      const caller = { workspaceId: run.workspaceId, cwd: run.cwd,
        executionId: run.reviewShards![1]!.executionId, paseo: harness.paseo };
      await assert.rejects(async () => runner.getToolHandlers().onSubmitReview(second.id, {
        verdict: "approved", summary: "Late M2", blockers: [], advisories: [], unverified: [], commitSha: null,
      }, caller), /核对回执/);
    }
    second.status = "idle";
    await runner.peerTurnEnded(second.id, harness.paseo);
    assert.equal(harness.createdAgents.length, 0);
    first.status = "idle";
    await runner.peerTurnEnded(first.id, harness.paseo);
    await runner.waitForIdle(run.id);
    const result = (await runner.getRun(run.id))!;
    if (scenario === "late-receipt") {
      assert.equal(result.botRecovery?.state, "held");
      assert.equal(harness.createdAgents.length, 0);
      return;
    }
    assert.deepEqual(harness.createdAgents.map(agent => agent.shardId), drift ? [] : ["shard-2"]);
    if (drift) assert.match(result.lastError ?? "", /作废/);
    else assert.equal(result.status, "ready", result.lastError ?? "");
  });
}

test("restart recovery: all-received shards auto-finalize; stopped incomplete shards hold then resume/retry cleanly; unknown busy peer still holds", async (t) => {
  const dir = await makeTempDir(t);
  const now = makeClock();
  const buildSeedRun = reviewSeedFactory(now);

  {
    const storePath = join(dir, "all-received.json");
    const { run, e1 } = buildSeedRun("run-all-received");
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
    const { id, projectId, component, platform, version, draft: { condition, advice, check } } = visualRule;
    seeded.design = [{ revision: seeded.requirementRevision,
      bindings: [{ id, version, projectId, component, platform, alias: "proj-1", itemId: "M1", condition, advice, check }],
      attempts: [
        { slot: "builder", round: 0, executionId: "build-1", agentId: "builder-1", itemIds: ["M1"], sent: true },
        { slot: "reviewer", round: 0, executionId: e1, agentId: "run-all-received-a1", itemIds: ["M1"], sent: true },
      ],
    }];
    const receipt = { id, version, itemId: "M1", check, file: "src/m1.ts", passed: true,
      observed: { method: "source" as const, readings: [{ line: 8, metric: "padding-top", value: 12, unit: "px" as const }] } };
    recordDesignReview(seeded, e1, [receipt]);
    assert.equal(qualityFor([seeded], id)[0].state, "待验证");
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
    const [reloaded] = await new FactoryStore(storePath).load();
    const recovered = reloaded.design!.at(-1)!.attempts[1];
    assert.equal(recovered.pending, undefined);
    assert.deepEqual(recovered.checks, [receipt]);
    const [quality] = qualityFor([reloaded], id);
    assert.equal(quality.state, "已验证");
    assert.equal(quality.reviewer, e1);
    assert.equal(quality.observed, "源码核对\n第 8 行 · padding-top = 12px");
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


test("content fingerprint blocks same-line-count in-place edits during review and invalidates stale shard receipts", async (t) => {
  const dir = await makeTempDir(t);
  const store = new FactoryStore(join(dir, "runs.json"));
  let fingerprint = "sha256-before-same-line-edit";
  let mutated = false;

  const hostChecks = createFakeHostChecks({
    collectWorktreeDiff: async () => ({
      branch: "factory/test-branch",
      baseSha: "a".repeat(40),
      stat: "2 files changed",
      files: [
        { path: "src/m1.ts", status: "M", insertions: 5, deletions: 0 },
        { path: "src/m2.ts", status: "M", insertions: 5, deletions: 0 },
      ],
      patch: "",
      truncated: false,
    }),
    collectWorktreeFingerprint: async () => fingerprint,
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
        if (ctx.shardId === "shard-1" && !mutated) {
          mutated = true;
          fingerprint = "sha256-after-same-line-edit";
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
      title: "same-line-count fingerprint gate",
      requirement: "M1 and M2",
      approvedPlan: makeApprovedPlan(2),
    },
    harness.paseo,
  );
  await runner.waitForIdle(started.id);
  const finalRun = (await runner.getRun(started.id))!;
  assert.equal(finalRun.phase, "build");
  assert.equal(finalRun.status, "failed");
  assert.match(finalRun.lastError ?? "", /工作树文件或提交发生变更/);
  assert.equal(finalRun.reviewShards, undefined, "stale shard receipts must be invalidated");
  assert.equal(finalRun.reviewBaselineFingerprints, undefined);
  assert.deepEqual(
    finalRun.plan?.items?.map((item) => item.state),
    ["ready", "ready"],
  );
});

test("worktree mutation during pause/resume invalidates old shard receipts; mutation or missing baseline during restart blocks allCovered auto-finalize", async (t) => {
  const dir = await makeTempDir(t);
  const now = makeClock();

  {
    const store = new FactoryStore(join(dir, "pause-mutate.json"));
    let fingerprint = "sha256-baseline-v1";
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
      collectWorktreeFingerprint: async () => fingerprint,
    });

    let pausedOnce = false;
    const pausedShardIds = new Set<string>();
    let releasePaused!: () => void;
    const pausedGate = new Promise<void>((resolve) => {
      releasePaused = resolve;
    });
    t.after(() => releasePaused());
    let reviewerSpawnsAfterResume = 0;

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
          if (pausedOnce) reviewerSpawnsAfterResume += 1;
          const idx = Number(ctx.shardId!.replace("shard-", ""));
          if (!pausedOnce && idx >= 2) {
            pausedShardIds.add(ctx.shardId!);
            await pausedGate;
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
        title: "pause mutation invalidation",
        requirement: "M1-M4",
        approvedPlan: makeApprovedPlan(4),
      },
      harness.paseo,
    );
    await waitForCondition("shard-1 done and active slots gated", async () => {
      const r = await runner.getRun(started.id);
      return (
        r?.reviewShards?.find((s) => s.id === "shard-1")?.status === "approved" &&
        pausedShardIds.size === 2 &&
        r.reviewShards?.filter((s) => s.status === "running").length === 2
      );
    });

    pausedOnce = true;
    const beforePause = (await runner.getRun(started.id))!;
    assert.equal(beforePause.reviewBaselineFingerprints?.["proj-1"], "sha256-baseline-v1");
    await runner.controlRun(
      { runId: started.id, expectedRevision: beforePause.revision, action: "pause" },
      harness.paseo,
    );
    releasePaused();
    await runner.waitForIdle(started.id);

    fingerprint = "sha256-mutated-during-pause";
    const afterPause = (await runner.getRun(started.id))!;
    assert.equal(afterPause.reviewBaselineFingerprints?.["proj-1"], "sha256-baseline-v1");
    await runner.controlRun(
      { runId: started.id, expectedRevision: afterPause.revision, action: "resume" },
      harness.paseo,
    );
    await runner.waitForIdle(started.id);

    const blocked = (await runner.getRun(started.id))!;
    assert.equal(blocked.phase, "build");
    assert.equal(blocked.status, "failed");
    assert.match(blocked.lastError ?? "", /工作树文件或提交发生变更/);
    assert.equal(blocked.reviewShards, undefined, "stale shard-1 receipt must be invalidated on mutated resume");
    assert.equal(reviewerSpawnsAfterResume, 0, "must block immediately without spawning new shards");
    assert.deepEqual(
      blocked.plan?.items?.map((item) => item.state),
      ["ready", "ready", "ready", "ready"],
    );
  }

  for (const scenario of ["mutated", "missing-baseline"] as const) {
    const storePath = join(dir, `all-covered-${scenario}.json`);
    let seed = createRun(
      {
        id: `run-all-covered-${scenario}`,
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
        title: `allCovered ${scenario}`,
        requirement: "M1 and M2",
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
        passed: 2,
        failed: 0,
        skipped: 0,
        durationMs: 10,
        summary: "2 passed",
        logUrl: null,
        worktreeFingerprint: "fp-/tmp/factory-wt-1",
        at: now(),
      },
    ];
    seed = recordBuild(
      seed,
      { summary: "built", changedFiles: ["src/m1.ts", "src/m2.ts"], commitSha: null, at: now() },
      now(),
    );
    const e1 = "11111111-1111-4111-8111-111111111111";
    const e2 = "22222222-2222-4222-8222-222222222222";
    seed = initParallelReviewShards(
      seed,
      [
        { id: "shard-1", executionId: e1, itemIds: ["M1"] },
        { id: "shard-2", executionId: e2, itemIds: ["M2"] },
      ],
      now(),
    );
    seed = startReviewShard(seed, { shardId: "shard-1", executionId: e1, agentId: `${seed.id}-a1` }, now());
    seed = startReviewShard(seed, { shardId: "shard-2", executionId: e2, agentId: `${seed.id}-a2` }, now());
    seed = recordReviewShard(
      seed,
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
    seed = recordReviewShard(
      seed,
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
    if (scenario === "mutated") {
      seed.reviewBaselineFingerprints = { "proj-1": "fp-before-restart" };
    }
    await new FactoryStore(storePath).save([FactoryRunSchema.parse(seed)]);

    let runner!: InstanceType<typeof TestFactoryRunner>;
    const harness = createFakePaseoHarness({
      getHandlers: () => runner.getToolHandlers(),
      script: async () => ({ status: "idle" }),
    });
    harness.registerExternalAgent({
      id: `${seed.id}-a1`,
      workspaceId: "ws-wt-1",
      cwd: "/tmp/factory-wt-1",
      labels: { [FACTORY_RUN_LABEL]: seed.id, [FACTORY_SLOT_LABEL]: "reviewer", [FACTORY_SHARD_LABEL]: "shard-1" },
    });
    harness.registerExternalAgent({
      id: `${seed.id}-a2`,
      workspaceId: "ws-wt-1",
      cwd: "/tmp/factory-wt-1",
      labels: { [FACTORY_RUN_LABEL]: seed.id, [FACTORY_SLOT_LABEL]: "reviewer", [FACTORY_SHARD_LABEL]: "shard-2" },
    });

    const hostChecks = createFakeHostChecks({
      collectWorktreeFingerprint: async () => "fp-after-restart",
    });
    runner = new TestFactoryRunner({
      store: new FactoryStore(storePath),
      hostChecks: hostChecks.manager,
      settings: async () => makeSettings({ reviewConcurrency: 2 }),
      exec: async (_cmd, args) => ({ stdout: args.includes("rev-parse") ? "a".repeat(40) : "", stderr: "" }),
      now: makeClock("2026-04-10T11:00:00.000Z"),
    });
    t.after(() => runner.close());

    await runner.observeHost(harness.paseo);
    await runner.waitForIdle(seed.id);
    const held = (await runner.getRun(seed.id))!;
    assert.equal(held.phase, "build");
    assert.equal(held.status, "interrupted");
    assert.equal(held.recoveryPending, true);
    assert.match(held.lastError ?? "", /工作树文件或提交发生变更/);
    assert.equal(held.reviewShards, undefined, `${scenario}: stale shard receipts must be invalidated`);
    assert.deepEqual(
      held.plan?.items?.map((item) => item.state),
      ["ready", "ready"],
    );
  }
});

test("shard receiving submitReview then staying busy holds for recovery without starting queued shards or approving, and peerTurnEnded auto-rechecks recovery", async (t) => {
  const dir = await makeTempDir(t);

  {
    const store = new FactoryStore(join(dir, "busy-after-receipt.json"));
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

    let shard1StateRef: FakeAgentState | null = null;
    let shard3Started = false;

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
          if (ctx.shardId === "shard-3") {
            shard3Started = true;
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
          if (ctx.shardId === "shard-1") {
            shard1StateRef = ctx.state;
            ctx.state.status = "running";
            ctx.state.activeTurn = true;
            return { status: "error", error: "分片会话仍忙碌超时" };
          }
          return { status: "idle" };
        }
      },
    });

    runner = new TestFactoryRunner({
      store,
      hostChecks: hostChecks.manager,
      settings: async () => makeSettings({ reviewConcurrency: 2 }),
      prepareWorktree: async () => makePreparedWorktree(),
      exec: async (_cmd, args) => ({ stdout: args.includes("rev-parse") ? "a".repeat(40) : "", stderr: "" }),
      now: makeClock(),
    });
    t.after(() => runner.close());

    const started = await runner.startRun(
      {
        projectId: "proj-1",
        title: "busy received shard hold",
        requirement: "M1 M2 M3",
        approvedPlan: makeApprovedPlan(3),
      },
      harness.paseo,
    );
    await runner.waitForIdle(started.id);

    const held = (await runner.getRun(started.id))!;
    assert.equal(held.phase, "build", "must not finalize/approve while received shard is busy");
    assert.equal(held.status, "interrupted");
    assert.equal(held.recoveryPending, true);
    assert.equal(shard3Started, false, "must not release concurrency slot to start queued shard-3");
    assert.equal(held.reviewShards?.find((s) => s.id === "shard-3")?.status, "queued");
    const capturedShard1 = shard1StateRef as FakeAgentState | null;
    assert.ok(capturedShard1);
    assert.equal(capturedShard1.archivedAt, null, "busy shard agent must remain identifiable for recovery");
    const shard1Dispatch = held.dispatches?.find((d) => d.shardId === "shard-1");
    assert.equal(shard1Dispatch?.finishedAt, undefined, "busy shard dispatch must not be marked finished");

    capturedShard1.status = "idle";
    capturedShard1.activeTurn = false;
    await runner.peerTurnEnded(capturedShard1.id, harness.paseo);
    await runner.waitForIdle(started.id);

    const afterRecheck = (await runner.getRun(started.id))!;
    assert.equal(afterRecheck.status, "interrupted");
    assert.equal(afterRecheck.recoveryPending, true);
    assert.match(afterRecheck.lastError ?? "", /并行复核中断（已完成 2\/3 项）/);
  }

  {
    const storePath = join(dir, "restart-busy-received-shard.json");
    const now = makeClock();
    let seed = createRun(
      {
        id: "run-busy-received-restart",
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
        title: "busy received shard on restart",
        requirement: "M1 and M2",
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
        passed: 2,
        failed: 0,
        skipped: 0,
        durationMs: 10,
        summary: "2 passed",
        logUrl: null,
        worktreeFingerprint: "fp-/tmp/factory-wt-1",
        at: now(),
      },
    ];
    seed = recordBuild(
      seed,
      { summary: "built", changedFiles: ["src/m1.ts", "src/m2.ts"], commitSha: null, at: now() },
      now(),
    );
    const e1 = "11111111-1111-4111-8111-111111111111";
    const e2 = "22222222-2222-4222-8222-222222222222";
    seed = initParallelReviewShards(
      seed,
      [
        { id: "shard-1", executionId: e1, itemIds: ["M1"] },
        { id: "shard-2", executionId: e2, itemIds: ["M2"] },
      ],
      now(),
    );
    seed = startReviewShard(seed, { shardId: "shard-1", executionId: e1, agentId: "busy-recv-a1" }, now());
    seed = startReviewShard(seed, { shardId: "shard-2", executionId: e2, agentId: "busy-recv-a2" }, now());
    seed = recordReviewShard(
      seed,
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
    seed = recordReviewShard(
      seed,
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
    seed.reviewBaselineFingerprints = { "proj-1": "fp-/tmp/factory-wt-1" };
    await new FactoryStore(storePath).save([FactoryRunSchema.parse(seed)]);

    let runner!: InstanceType<typeof TestFactoryRunner>;
    const harness = createFakePaseoHarness({
      getHandlers: () => runner.getToolHandlers(),
      script: async () => ({ status: "idle" }),
    });
    const busyShard1 = harness.registerExternalAgent({
      id: "busy-recv-a1",
      workspaceId: "ws-wt-1",
      cwd: "/tmp/factory-wt-1",
      labels: { [FACTORY_RUN_LABEL]: seed.id, [FACTORY_SLOT_LABEL]: "reviewer", [FACTORY_SHARD_LABEL]: "shard-1" },
      status: "running",
      activeTurn: true,
    });
    harness.registerExternalAgent({
      id: "busy-recv-a2",
      workspaceId: "ws-wt-1",
      cwd: "/tmp/factory-wt-1",
      labels: { [FACTORY_RUN_LABEL]: seed.id, [FACTORY_SLOT_LABEL]: "reviewer", [FACTORY_SHARD_LABEL]: "shard-2" },
      status: "idle",
      activeTurn: false,
    });

    runner = new TestFactoryRunner({
      store: new FactoryStore(storePath),
      hostChecks: createFakeHostChecks().manager,
      settings: async () => makeSettings({ reviewConcurrency: 2 }),
      exec: async (_cmd, args) => ({ stdout: args.includes("rev-parse") ? "a".repeat(40) : "", stderr: "" }),
      now: makeClock("2026-04-10T11:10:00.000Z"),
    });
    t.after(() => runner.close());

    await runner.observeHost(harness.paseo);
    await runner.waitForIdle(seed.id);
    const held = (await runner.getRun(seed.id))!;
    assert.equal(held.status, "interrupted");
    assert.equal(held.recoveryPending, true);
    assert.match(held.lastError ?? "", /busy-recv-a1/);

    busyShard1.state.status = "idle";
    busyShard1.state.activeTurn = false;
    await runner.peerTurnEnded("busy-recv-a1", harness.paseo);
    await runner.waitForIdle(seed.id);

    const finalized = (await runner.getRun(seed.id))!;
    assert.equal(finalized.phase, "review");
    assert.equal(finalized.status, "ready");
    assert.equal(finalized.recoveryPending, false);
  }
});

test("routing failure after restart reattach stays recoverable and retryable; pause after reattach retires shard agents cleanly", async (t) => {
  const dir = await makeTempDir(t);
  const now = makeClock();

  const createSeededActiveRun = (id: string) => {
    let seed = createRun(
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
    seed.checkRuns = [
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
        worktreeFingerprint: "fp-/tmp/factory-wt-1",
        at: now(),
      },
    ];
    seed = recordBuild(
      seed,
      { summary: "built", changedFiles: ["src/m1.ts", "src/m2.ts"], commitSha: null, at: now() },
      now(),
    );
    const e1 = "11111111-1111-4111-8111-111111111111";
    const e2 = "22222222-2222-4222-8222-222222222222";
    seed = initParallelReviewShards(
      seed,
      [
        { id: "shard-1", executionId: e1, itemIds: ["M1"] },
        { id: "shard-2", executionId: e2, itemIds: ["M2"] },
      ],
      now(),
    );
    seed = startReviewShard(seed, { shardId: "shard-1", executionId: e1, agentId: `${id}-a1` }, now());
    seed = startReviewShard(seed, { shardId: "shard-2", executionId: e2, agentId: `${id}-a2` }, now());
    seed.reviewBaselineFingerprints = { "proj-1": "fp-/tmp/factory-wt-1" };
    return { seed, e1, e2 };
  };

  {
    const storePath = join(dir, "reattach-routing-fail.json");
    const { seed } = createSeededActiveRun("run-reattach-routing");
    await new FactoryStore(storePath).save([FactoryRunSchema.parse(seed)]);

    let failProfiles = true;
    let runner!: InstanceType<typeof TestFactoryRunner>;
    const harness = createFakePaseoHarness({
      getHandlers: () => runner.getToolHandlers(),
      getProfiles: async () => {
        if (failProfiles) throw new Error("配置服务暂不可用");
        return makeProfiles(false);
      },
      script: async (ctx) => {
        if (ctx.slot === "reviewer") {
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

    const a1 = harness.registerExternalAgent({
      id: "run-reattach-routing-a1",
      workspaceId: "ws-wt-1",
      cwd: "/tmp/factory-wt-1",
      slot: "reviewer",
      shardId: "shard-1",
      labels: { [FACTORY_RUN_LABEL]: seed.id, [FACTORY_SLOT_LABEL]: "reviewer", [FACTORY_SHARD_LABEL]: "shard-1" },
      status: "running",
      activeTurn: true,
    });
    const a2 = harness.registerExternalAgent({
      id: "run-reattach-routing-a2",
      workspaceId: "ws-wt-1",
      cwd: "/tmp/factory-wt-1",
      slot: "reviewer",
      shardId: "shard-2",
      labels: { [FACTORY_RUN_LABEL]: seed.id, [FACTORY_SLOT_LABEL]: "reviewer", [FACTORY_SHARD_LABEL]: "shard-2" },
      status: "running",
      activeTurn: true,
    });

    runner = new TestFactoryRunner({
      store: new FactoryStore(storePath),
      hostChecks: createFakeHostChecks().manager,
      settings: async () => makeSettings({ reviewConcurrency: 2 }),
      exec: async (_cmd, args) => ({ stdout: args.includes("rev-parse") ? "a".repeat(40) : "", stderr: "" }),
      now: makeClock("2026-04-10T11:20:00.000Z"),
    });
    t.after(() => runner.close());

    await runner.observeHost(harness.paseo);
    await runner.waitForIdle(seed.id);
    const held = (await runner.getRun(seed.id))!;
    assert.equal(held.status, "interrupted", "routing failure while recoveryPending must hold as interrupted, not deadlocked failed");
    assert.equal(held.recoveryPending, true);
    assert.match(held.lastError ?? "", /配置服务暂不可用/);

    failProfiles = false;
    a1.state.status = "idle";
    a1.state.activeTurn = false;
    a2.state.status = "idle";
    a2.state.activeTurn = false;

    await runner.controlRun(
      { runId: seed.id, expectedRevision: held.revision, action: "retry" },
      harness.paseo,
    );
    await runner.waitForIdle(seed.id);
    const retried = (await runner.getRun(seed.id))!;
    assert.equal(retried.phase, "review");
    assert.equal(retried.status, "ready");
    assert.equal(retried.recoveryPending, false);
  }

  {
    const storePath = join(dir, "reattach-pause-retire.json");
    const { seed } = createSeededActiveRun("run-reattach-pause");
    await new FactoryStore(storePath).save([FactoryRunSchema.parse(seed)]);

    let releaseTurn!: () => void;
    const turnGate = new Promise<void>((resolve) => {
      releaseTurn = resolve;
    });
    t.after(() => releaseTurn());

    let runner!: InstanceType<typeof TestFactoryRunner>;
    const harness = createFakePaseoHarness({
      getHandlers: () => runner.getToolHandlers(),
      script: async () => ({ status: "idle" }),
    });

    const a1 = harness.registerExternalAgent({
      id: "run-reattach-pause-a1",
      workspaceId: "ws-wt-1",
      cwd: "/tmp/factory-wt-1",
      slot: "reviewer",
      shardId: "shard-1",
      labels: { [FACTORY_RUN_LABEL]: seed.id, [FACTORY_SLOT_LABEL]: "reviewer", [FACTORY_SHARD_LABEL]: "shard-1" },
      status: "running",
      activeTurn: true,
      pendingTurn: turnGate.then(() => ({ status: "idle" })),
    });
    const a2 = harness.registerExternalAgent({
      id: "run-reattach-pause-a2",
      workspaceId: "ws-wt-1",
      cwd: "/tmp/factory-wt-1",
      slot: "reviewer",
      shardId: "shard-2",
      labels: { [FACTORY_RUN_LABEL]: seed.id, [FACTORY_SLOT_LABEL]: "reviewer", [FACTORY_SHARD_LABEL]: "shard-2" },
      status: "running",
      activeTurn: true,
      pendingTurn: turnGate.then(() => ({ status: "idle" })),
    });

    runner = new TestFactoryRunner({
      store: new FactoryStore(storePath),
      hostChecks: createFakeHostChecks().manager,
      settings: async () => makeSettings({ reviewConcurrency: 2 }),
      exec: async (_cmd, args) => ({ stdout: args.includes("rev-parse") ? "a".repeat(40) : "", stderr: "" }),
      now: makeClock("2026-04-10T11:30:00.000Z"),
    });
    t.after(() => runner.close());

    await runner.observeHost(harness.paseo);
    await waitForCondition("reattach handed off to active driveRun and cleared recoveryPending", async () => {
      const r = await runner.getRun(seed.id);
      return r?.status === "running" && r.recoveryPending === false;
    });

    const live = (await runner.getRun(seed.id))!;
    const paused = await runner.controlRun(
      { runId: seed.id, expectedRevision: live.revision, action: "pause" },
      harness.paseo,
    );
    releaseTurn();
    await runner.waitForIdle(seed.id);

    assert.equal(paused.status, "interrupted");
    assert.equal(paused.recoveryPending, false);
    assert.ok(a1.state.archivedAt, "shard-1 agent must be archived on pause after reattach");
    assert.ok(a2.state.archivedAt, "shard-2 agent must be archived on pause after reattach");
  }
});

test("concurrent permission_waiting keeps isFactoryPermissionWaiting true and activeAgentId focused on waiting shard across sibling start/complete/clear", async (t) => {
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

  let shard1State: FakeAgentState | null = null;
  let shard2State: FakeAgentState | null = null;
  let shard1PermInjected = false;
  let shard2PermInjected = false;
  let releaseShard1Perm!: () => void;
  let releaseShard2Perm!: () => void;
  let releaseShard3!: () => void;
  const shard1PermGate = new Promise<void>((resolve) => {
    releaseShard1Perm = resolve;
  });
  const shard2PermGate = new Promise<void>((resolve) => {
    releaseShard2Perm = resolve;
  });
  const shard3Gate = new Promise<void>((resolve) => {
    releaseShard3 = resolve;
  });
  t.after(() => {
    releaseShard1Perm();
    releaseShard2Perm();
    releaseShard3();
  });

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
          shard1State = ctx.state;
          await shard1PermGate;
        } else if (ctx.shardId === "shard-2") {
          shard2State = ctx.state;
          await shard2PermGate;
        } else if (ctx.shardId === "shard-3") {
          await shard3Gate;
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
    onWait: async (state, _timeoutMs, turn) => {
      if (state.shardId === "shard-1" && !shard1PermInjected) {
        shard1PermInjected = true;
        state.pendingPermissions = [{ id: "perm-s1", name: "read_file", title: "读取文件 A" }];
        return { status: "permission" };
      }
      if (state.shardId === "shard-2" && !shard2PermInjected) {
        shard2PermInjected = true;
        await waitForCondition("shard-1 already recorded permission_waiting", async () => {
          const r = await runner.getRun(state.labels[FACTORY_RUN_LABEL]!);
          return Boolean(r?.permissionWaitingAgentIds?.length === 1);
        });
        state.pendingPermissions = [{ id: "perm-s2", name: "read_file", title: "读取文件 B" }];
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
      title: "concurrent permission waiting",
      requirement: "M1 M2 M3",
      approvedPlan: makeApprovedPlan(3),
    },
    harness.paseo,
  );

  await waitForCondition("both shard-1 and shard-2 waiting on permission", async () => {
    const r = await runner.getRun(started.id);
    return (
      shard1State !== null &&
      shard2State !== null &&
      r?.permissionWaitingAgentIds?.length === 2 &&
      isFactoryPermissionWaiting(r) &&
      r.activeAgentId === shard1State.id
    );
  });

  shard2State!.pendingPermissions = [];
  for (const listener of shard2State!.listeners) {
    listener({ kind: "upsert", agent: shard2State! });
  }
  releaseShard2Perm();

  await waitForCondition("shard-2 completed and shard-3 started while shard-1 still waiting", async () => {
    const r = await runner.getRun(started.id);
    const s2 = r?.reviewShards?.find((s) => s.id === "shard-2");
    const s3 = r?.reviewShards?.find((s) => s.id === "shard-3");
    return s2?.status === "approved" && s3?.status === "running";
  });

  const whileShard1Waiting = (await runner.getRun(started.id))!;
  assert.equal(isFactoryPermissionWaiting(whileShard1Waiting), true, "sibling clear/complete/start must not clear permission waiting");
  assert.deepEqual(whileShard1Waiting.permissionWaitingAgentIds, [shard1State!.id]);
  assert.equal(whileShard1Waiting.activeAgentId, shard1State!.id, "activeAgentId must stay focused on waiting shard-1");

  shard1State!.pendingPermissions = [];
  for (const listener of shard1State!.listeners) {
    listener({ kind: "upsert", agent: shard1State! });
  }
  releaseShard1Perm();
  releaseShard3();

  await runner.waitForIdle(started.id);
  const finalRun = (await runner.getRun(started.id))!;
  assert.equal(finalRun.phase, "review");
  assert.equal(finalRun.status, "ready");
  assert.equal(isFactoryPermissionWaiting(finalRun), false);
  assert.equal(finalRun.permissionWaitingAgentIds, undefined);
});

test("pre-review check pass re-runs failing non-default commands instead of only default command", async (t) => {
  const dir = await makeTempDir(t);
  const store = new FactoryStore(join(dir, "runs.json"));
  let lintAttempts = 0;
  const hostChecks = createFakeHostChecks({
    runHostCheck: async (opts) => {
      if (opts.command === "npm run lint") {
        lintAttempts += 1;
        const passed = lintAttempts >= 2;
        return {
          id: `lint-${lintAttempts}`,
          command: opts.command,
          kind: "check",
          source: "local-host",
          exitCode: passed ? 0 : 1,
          passed: passed ? 1 : 0,
          failed: passed ? 0 : 1,
          skipped: 0,
          durationMs: 10,
          summary: passed ? "lint clean" : "1 lint error",
          logUrl: null,
          at: "2026-04-10T10:01:00.000Z",
        };
      }
      return {
        id: "test-1",
        command: opts.command,
        kind: "test",
        source: "local-host",
        exitCode: 0,
        passed: 5,
        failed: 0,
        skipped: 0,
        durationMs: 10,
        summary: "5 passed",
        logUrl: null,
        at: "2026-04-10T10:01:00.000Z",
      };
    },
  });

  let runner!: InstanceType<typeof TestFactoryRunner>;
  const harness = createFakePaseoHarness({
    getHandlers: () => runner.getToolHandlers(),
    script: async (ctx) => {
      if (ctx.slot === "builder") {
        await ctx.handlers.onRunChecks(ctx.agentId, { command: "npm test" }, ctx.caller);
        await ctx.handlers.onRunChecks(ctx.agentId, { command: "npm run lint" }, ctx.caller);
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
      title: "pre-review failing non-default command",
      requirement: "M1 and M2",
      approvedPlan: makeApprovedPlan(2),
    },
    harness.paseo,
  );
  await runner.waitForIdle(started.id);

  const finalRun = (await runner.getRun(started.id))!;
  assert.equal(finalRun.phase, "review");
  assert.equal(finalRun.status, "ready");
  const executedCommands = hostChecks.hostCheckCalls.map((call) => call.command);
  assert.deepEqual(
    executedCommands,
    ["npm test", "npm run lint", "npm run lint"],
    "pre-review pass must re-run failing npm run lint and not re-run passing npm test",
  );
});

test("same-repo preview check and non-preview check serialize without overlap in both arrival orders", async (t) => {
  const dir = await makeTempDir(t);
  const store = new FactoryStore(join(dir, "runs.json"));

  let active = 0;
  let maxConcurrent = 0;
  const order: string[] = [];

  let releaseFirstPreview!: () => void;
  const firstPreviewGate = new Promise<void>((resolve) => {
    releaseFirstPreview = resolve;
  });
  let previewEntered!: () => void;
  const previewEnteredPromise = new Promise<void>((resolve) => {
    previewEntered = resolve;
  });

  let releaseFirstCmd!: () => void;
  const firstCmdGate = new Promise<void>((resolve) => {
    releaseFirstCmd = resolve;
  });
  let cmdEntered!: () => void;
  const cmdEnteredPromise = new Promise<void>((resolve) => {
    cmdEntered = resolve;
  });
  t.after(() => {
    releaseFirstPreview();
    releaseFirstCmd();
  });

  let previewCalls = 0;
  let afterPreviewCmdStarted = false;
  let beforePreviewCmdEntered = false;
  const hostChecks = createFakeHostChecks({
    syncHybridPreview: async () => {
      previewCalls += 1;
      const callNo = previewCalls;
      active += 1;
      maxConcurrent = Math.max(maxConcurrent, active);
      order.push(`preview-${callNo}:start`);
      if (callNo === 1) {
        previewEntered();
        await firstPreviewGate;
      }
      order.push(`preview-${callNo}:end`);
      active -= 1;
      return {
        status: "ready",
        source: "local-host",
        url: "http://127.0.0.1:41234",
        note: "ready",
        updatedAt: "2026-04-10T10:02:00.000Z",
      };
    },
    runHostCheck: async (opts) => {
      active += 1;
      maxConcurrent = Math.max(maxConcurrent, active);
      order.push(`cmd(${opts.command}):start`);
      if (opts.command === "npm run after-preview") {
        afterPreviewCmdStarted = true;
      }
      if (opts.command === "npm run before-preview" && !beforePreviewCmdEntered) {
        beforePreviewCmdEntered = true;
        cmdEntered();
        await firstCmdGate;
      }
      order.push(`cmd(${opts.command}):end`);
      active -= 1;
      return {
        id: `chk-${order.length}`,
        command: opts.command,
        kind: "test",
        source: "local-host",
        exitCode: 0,
        passed: 2,
        failed: 0,
        skipped: 0,
        durationMs: 5,
        summary: "2 passed",
        logUrl: null,
        at: "2026-04-10T10:02:00.000Z",
      };
    },
  });

  let releaseBuilder!: () => void;
  const builderGate = new Promise<void>((resolve) => {
    releaseBuilder = resolve;
  });
  t.after(() => releaseBuilder());

  let runner!: InstanceType<typeof TestFactoryRunner>;
  const harness = createFakePaseoHarness({
    getHandlers: () => runner.getToolHandlers(),
    script: async (ctx) => {
      if (ctx.slot === "builder") {
        await builderGate;
        return { status: "idle" };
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
      title: "preview and check serialization",
      requirement: "M1 and M2",
      approvedPlan: makeApprovedPlan(2),
    },
    harness.paseo,
  );
  await waitForCondition("builder active", async () => {
    const r = await runner.getRun(started.id);
    return r?.status === "running" && r.activeSlot === "builder" && Boolean(r.activeAgentId);
  });

  const p1 = runner.runChecks({ runId: started.id, withPreview: true }, harness.paseo);
  await previewEnteredPromise;
  const c1 = runner.runChecks(
    { runId: started.id, command: "npm run after-preview", withPreview: false },
    harness.paseo,
  );
  await delay(25);
  assert.equal(afterPreviewCmdStarted, false, "repo check must wait for active run-level preview check");
  releaseFirstPreview();
  await Promise.all([p1, c1]);

  const c2 = runner.runChecks(
    { runId: started.id, command: "npm run before-preview", withPreview: false },
    harness.paseo,
  );
  await cmdEnteredPromise;
  const p2 = runner.runChecks({ runId: started.id, withPreview: true }, harness.paseo);
  await delay(25);
  assert.equal(previewCalls, 1, "run-level preview check must wait for active repo check");
  releaseFirstCmd();
  await Promise.all([c2, p2]);

  assert.equal(maxConcurrent, 1, `preview and repo checks overlapped: ${order.join(" -> ")}`);
  assert.deepEqual(order, [
    "cmd(npm test):start",
    "cmd(npm test):end",
    "preview-1:start",
    "preview-1:end",
    "cmd(npm run after-preview):start",
    "cmd(npm run after-preview):end",
    "cmd(npm run before-preview):start",
    "cmd(npm run before-preview):end",
    "cmd(npm test):start",
    "cmd(npm test):end",
    "preview-2:start",
    "preview-2:end",
  ]);
  releaseBuilder();
  await runner.waitForIdle(started.id);
});


test("fail-closed collectWorktreeDiff throw before parallel finalize refuses approval with missing-diff error", async (t) => {
  const dir = await makeTempDir(t);
  const store = new FactoryStore(join(dir, "runs.json"));
  let diffCalls = 0;

  const hostChecks = createFakeHostChecks({
    collectWorktreeDiff: async () => {
      diffCalls += 1;
      if (diffCalls >= 3) {
        throw new Error("git diff buffer limit exceeded");
      }
      return {
        branch: "factory/test-branch",
        baseSha: "a".repeat(40),
        stat: "2 files changed",
        files: [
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
      title: "fail-closed diff throw",
      requirement: "M1 and M2",
      approvedPlan: makeApprovedPlan(2),
    },
    harness.paseo,
  );
  await runner.waitForIdle(started.id);
  const finalRun = (await runner.getRun(started.id))!;
  assert.equal(finalRun.phase, "build");
  assert.equal(finalRun.status, "failed");
  assert.match(finalRun.lastError ?? "", /未能核对完整差异，禁止批准/);
});


test("fingerprint-bound checkRuns: mutation invalidates stale checkRuns on retry, and zero-receipt pause/resume invalidates pre-mutation checkRuns", async (t) => {
  const dir = await makeTempDir(t);

  {
    const store = new FactoryStore(join(dir, "retry-rerun-checks.json"));
    let fingerprint = "sha256-build-fp";
    let mutatedOnce = false;
    const hostChecks = createFakeHostChecks({
      collectWorktreeFingerprint: async () => fingerprint,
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
          if (ctx.shardId === "shard-1" && !mutatedOnce) {
            mutatedOnce = true;
            fingerprint = "sha256-mutated-fp";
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
        title: "mutation clears checkRuns for retry",
        requirement: "M1 and M2",
        approvedPlan: makeApprovedPlan(2),
      },
      harness.paseo,
    );
    await runner.waitForIdle(started.id);
    const failed = (await runner.getRun(started.id))!;
    assert.equal(failed.status, "failed");
    assert.equal(failed.checkRuns.length, 0, "mutation invalidation must clear stale pre-mutation checkRuns");
    assert.equal(hostChecks.hostCheckCalls.length, 1, "only initial build check ran before failure");

    await runner.controlRun(
      { runId: started.id, expectedRevision: failed.revision, action: "retry" },
      harness.paseo,
    );
    await runner.waitForIdle(started.id);
    const retried = (await runner.getRun(started.id))!;
    assert.equal(retried.phase, "review");
    assert.equal(retried.status, "ready");
    assert.equal(hostChecks.hostCheckCalls.length, 2, "retry on mutated worktree must re-run check instead of reusing stale checkRuns");
    assert.equal(retried.checkRuns.at(-1)?.worktreeFingerprint, "sha256-mutated-fp");
  }

  {
    const store = new FactoryStore(join(dir, "zero-receipt-pause-mutate.json"));
    let fingerprint = "sha256-zero-receipt-before";
    const hostChecks = createFakeHostChecks({
      collectWorktreeFingerprint: async () => fingerprint,
    });

    let pausedOnce = false;
    let gatedCount = 0;
    let releaseShards!: () => void;
    const shardsGate = new Promise<void>((resolve) => {
      releaseShards = resolve;
    });
    t.after(() => releaseShards());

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
          if (!pausedOnce) {
            gatedCount += 1;
            await shardsGate;
            return { status: "idle" };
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
        title: "zero-receipt pause mutation",
        requirement: "M1 and M2",
        approvedPlan: makeApprovedPlan(2),
      },
      harness.paseo,
    );
    await waitForCondition("both shards running with zero receipts", async () => {
      const r = await runner.getRun(started.id);
      return (
        gatedCount === 2 &&
        r?.reviewShards?.every((s) => s.status === "running" && !s.received) === true
      );
    });

    pausedOnce = true;
    const beforePause = (await runner.getRun(started.id))!;
    assert.equal(hostChecks.hostCheckCalls.length, 1);
    await runner.controlRun(
      { runId: started.id, expectedRevision: beforePause.revision, action: "pause" },
      harness.paseo,
    );
    releaseShards();
    await runner.waitForIdle(started.id);

    fingerprint = "sha256-zero-receipt-mutated";
    const afterPause = (await runner.getRun(started.id))!;
    await runner.controlRun(
      { runId: started.id, expectedRevision: afterPause.revision, action: "resume" },
      harness.paseo,
    );
    await runner.waitForIdle(started.id);

    const resumedFinal = (await runner.getRun(started.id))!;
    assert.equal(resumedFinal.phase, "review");
    assert.equal(resumedFinal.status, "ready");
    assert.equal(hostChecks.hostCheckCalls.length, 2, "zero-receipt pause + mutation must invalidate old checkRuns and re-run check on resume");
    assert.equal(resumedFinal.checkRuns.length, 1, "stale pre-mutation checkRun must be cleared");
    assert.equal(resumedFinal.checkRuns[0]?.worktreeFingerprint, "sha256-zero-receipt-mutated");
  }
});

test("strictBaseSha: true blocks approval on clean worktree with committed changes and unresolvable baseSha", async (t) => {
  const dir = await makeTempDir(t);
  const repoDir = join(dir, "repo");
  await execFileAsync("git", ["init", "-b", "main", repoDir]);
  await execFileAsync("git", ["config", "user.email", "test@example.com"], { cwd: repoDir });
  await execFileAsync("git", ["config", "user.name", "Test User"], { cwd: repoDir });
  await writeFile(join(repoDir, "src.ts"), "export const v = 1;\n", "utf8");
  await execFileAsync("git", ["add", "."], { cwd: repoDir });
  await execFileAsync("git", ["commit", "-m", "init"], { cwd: repoDir });
  await writeFile(join(repoDir, "src.ts"), "export const v = 2;\n", "utf8");
  await execFileAsync("git", ["add", "."], { cwd: repoDir });
  await execFileAsync("git", ["commit", "-m", "feat"], { cwd: repoDir });

  const realHostChecks = new RealHostChecksManager({ now: makeClock() });
  t.after(() => realHostChecks.close());
  const fakeCheckHelper = createFakeHostChecks();
  const hybridHostChecks = {
    reports: fakeCheckHelper.manager.reports,
    runHostCheck: fakeCheckHelper.manager.runHostCheck,
    syncHybridPreview: fakeCheckHelper.manager.syncHybridPreview,
    releaseRunPreview: fakeCheckHelper.manager.releaseRunPreview,
    close: () => realHostChecks.close(),
    collectWorktreeDiff: (opts: { cwd: string; baseSha?: string | null; strictBaseSha?: boolean }) =>
      realHostChecks.collectWorktreeDiff(opts),
    collectWorktreeFingerprint: (opts: { cwd: string }) =>
      realHostChecks.collectWorktreeFingerprint(opts),
  } as unknown as HostChecksManager;

  const bogusBaseSha = "f".repeat(40);
  let runner!: InstanceType<typeof TestFactoryRunner>;
  const harness = createFakePaseoHarness({
    getHandlers: () => runner.getToolHandlers(),
    cwd: repoDir,
    script: async (ctx) => {
      if (ctx.slot === "builder") {
        await ctx.handlers.onRunChecks(ctx.agentId, { command: "npm test" }, ctx.caller);
        await ctx.handlers.onSubmitBuild(
          ctx.agentId,
          { summary: "built", changedFiles: ["src.ts"], commitSha: null },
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
              items: [{ id: `M${idx}`, passed: true, evidence: "ok", files: ["src.ts"] }],
              outsideScope: [],
            },
          },
          ctx.caller,
        );
      }
    },
  });

  runner = new TestFactoryRunner({
    store: new FactoryStore(join(dir, "runs.json")),
    hostChecks: hybridHostChecks,
    settings: async () => makeSettings({ reviewConcurrency: 2 }),
    prepareWorktree: async () =>
      makePreparedWorktree({
        projectCwd: repoDir,
        cwd: repoDir,
        baseSha: bogusBaseSha,
      }),
    now: makeClock(),
  });
  t.after(() => runner.close());

  const started = await runner.startRun(
    {
      projectId: "proj-1",
      title: "strict baseSha check",
      requirement: "M1 and M2",
      approvedPlan: makeApprovedPlan(2),
    },
    harness.paseo,
  );
  await runner.waitForIdle(started.id);
  const finalRun = (await runner.getRun(started.id))!;
  assert.equal(finalRun.phase, "build");
  assert.equal(finalRun.status, "failed");
  assert.match(finalRun.lastError ?? "", /未能核对完整差异，禁止批准/);
});

test("handoff-window pause before recoveryPending clears archives busy verified shards; legacy failed + recoveryPending run retries cleanly", async (t) => {
  const dir = await makeTempDir(t);
  const now = makeClock();

  {
    const storePath = join(dir, "handoff-window-pause.json");
    let seed = createRun(
      {
        id: "run-handoff-pause",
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
        title: "handoff window pause",
        requirement: "M1 and M2",
      },
      now(),
    );
    seed = recordBuild(
      seed,
      { summary: "built", changedFiles: ["src/m1.ts", "src/m2.ts"], commitSha: null, at: now() },
      now(),
    );
    const e1 = "11111111-1111-4111-8111-111111111111";
    const e2 = "22222222-2222-4222-8222-222222222222";
    seed = initParallelReviewShards(
      seed,
      [
        { id: "shard-1", executionId: e1, itemIds: ["M1"] },
        { id: "shard-2", executionId: e2, itemIds: ["M2"] },
      ],
      now(),
    );
    seed = startReviewShard(seed, { shardId: "shard-1", executionId: e1, agentId: "handoff-a1" }, now());
    seed = startReviewShard(seed, { shardId: "shard-2", executionId: e2, agentId: "handoff-a2" }, now());
    seed.reviewBaselineFingerprints = { "proj-1": "fp-/tmp/factory-wt-1" };
    await new FactoryStore(storePath).save([FactoryRunSchema.parse(seed)]);

    let profileEntered!: () => void;
    const profileEnteredPromise = new Promise<void>((resolve) => {
      profileEntered = resolve;
    });
    let releaseProfiles!: () => void;
    const profilesGate = new Promise<void>((resolve) => {
      releaseProfiles = resolve;
    });
    let releaseTurns!: () => void;
    const turnsGate = new Promise<void>((resolve) => {
      releaseTurns = resolve;
    });
    t.after(() => {
      releaseProfiles();
      releaseTurns();
    });

    let runner!: InstanceType<typeof TestFactoryRunner>;
    const harness = createFakePaseoHarness({
      getHandlers: () => runner.getToolHandlers(),
      getProfiles: async () => {
        profileEntered();
        await profilesGate;
        return makeProfiles(false);
      },
      script: async () => ({ status: "idle" }),
    });

    const a1 = harness.registerExternalAgent({
      id: "handoff-a1",
      workspaceId: "ws-wt-1",
      cwd: "/tmp/factory-wt-1",
      slot: "reviewer",
      shardId: "shard-1",
      labels: { [FACTORY_RUN_LABEL]: seed.id, [FACTORY_SLOT_LABEL]: "reviewer", [FACTORY_SHARD_LABEL]: "shard-1" },
      status: "running",
      activeTurn: true,
      pendingTurn: turnsGate.then(() => ({ status: "idle" })),
    });
    const a2 = harness.registerExternalAgent({
      id: "handoff-a2",
      workspaceId: "ws-wt-1",
      cwd: "/tmp/factory-wt-1",
      slot: "reviewer",
      shardId: "shard-2",
      labels: { [FACTORY_RUN_LABEL]: seed.id, [FACTORY_SLOT_LABEL]: "reviewer", [FACTORY_SHARD_LABEL]: "shard-2" },
      status: "running",
      activeTurn: true,
      pendingTurn: turnsGate.then(() => ({ status: "idle" })),
    });

    runner = new TestFactoryRunner({
      store: new FactoryStore(storePath),
      hostChecks: createFakeHostChecks().manager,
      settings: async () => makeSettings({ reviewConcurrency: 2 }),
      exec: async (_cmd, args) => ({ stdout: args.includes("rev-parse") ? "a".repeat(40) : "", stderr: "" }),
      now: makeClock("2026-04-10T12:00:00.000Z"),
    });
    t.after(() => runner.close());

    await runner.observeHost(harness.paseo);
    await profileEnteredPromise;
    const duringHandoff = (await runner.getRun(seed.id))!;
    assert.equal(duringHandoff.status, "running");
    assert.equal(duringHandoff.recoveryPending, true, "must still be inside handoff window with recoveryPending=true");

    const paused = await runner.controlRun(
      { runId: seed.id, expectedRevision: duringHandoff.revision, action: "pause" },
      harness.paseo,
    );
    releaseProfiles();
    releaseTurns();
    await runner.waitForIdle(seed.id);

    assert.equal(paused.status, "interrupted");
    assert.equal(paused.recoveryPending, false, "handoff pause must clear recoveryPending after retiring shards");
    assert.ok(a1.state.archivedAt, "busy verified shard-1 agent must be archived during handoff pause");
    assert.ok(a2.state.archivedAt, "busy verified shard-2 agent must be archived during handoff pause");
  }

  {
    const storePath = join(dir, "legacy-failed-recovery-pending.json");
    let seed = createRun(
      {
        id: "run-legacy-failed-recovery",
        projectId: "proj-1",
        projectName: "proj-1",
        workspaceId: "ws-wt-1",
        workspaceName: "工厂｜wt-1",
        cwd: "/tmp/factory-wt-1",
        branch: "factory/legacy",
        baseSha: "a".repeat(40),
        executionKind: "git-code",
        worktreeIsolated: true,
        approvedPlan: makeApprovedPlan(2),
        title: "legacy failed recoveryPending",
        requirement: "M1 and M2",
      },
      now(),
    );
    seed = recordBuild(
      seed,
      { summary: "built", changedFiles: ["src/m1.ts", "src/m2.ts"], commitSha: null, at: now() },
      now(),
    );
    seed = failRun(seed, "legacy routing error", now());
    seed.recoveryPending = true;
    await new FactoryStore(storePath).save([FactoryRunSchema.parse(seed)]);

    let runner!: InstanceType<typeof TestFactoryRunner>;
    const harness = createFakePaseoHarness({
      getHandlers: () => runner.getToolHandlers(),
      script: async (ctx) => {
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
      store: new FactoryStore(storePath),
      hostChecks: createFakeHostChecks().manager,
      settings: async () => makeSettings({ reviewConcurrency: 2 }),
      now: makeClock("2026-04-10T12:10:00.000Z"),
    });
    t.after(() => runner.close());

    await runner.observeHost(harness.paseo);
    const loaded = (await runner.getRun(seed.id))!;
    assert.equal(loaded.status, "failed");
    assert.equal(loaded.recoveryPending, true);

    await runner.controlRun(
      { runId: seed.id, expectedRevision: loaded.revision, action: "retry" },
      harness.paseo,
    );
    await runner.waitForIdle(seed.id);

    const retried = (await runner.getRun(seed.id))!;
    assert.equal(retried.phase, "review");
    assert.equal(retried.status, "ready");
    assert.equal(retried.recoveryPending, false);
  }
});

test("failed final refresh holds for recovery and immediate post-registration recheck auto-recovers when shard already turned idle", async (t) => {
  const dir = await makeTempDir(t);

  {
    const store = new FactoryStore(join(dir, "failed-final-refresh.json"));
    let failRefreshOnShard1 = false;

    let runner!: InstanceType<typeof TestFactoryRunner>;
    const harness = createFakePaseoHarness({
      getHandlers: () => runner.getToolHandlers(),
      onRefresh: async (state) => {
        if (state.shardId === "shard-1" && failRefreshOnShard1) {
          return null;
        }
      },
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
          if (ctx.shardId === "shard-1") {
            failRefreshOnShard1 = true;
          }
          return { status: "idle" };
        }
      },
    });

    runner = new TestFactoryRunner({
      store,
      hostChecks: createFakeHostChecks().manager,
      settings: async () => makeSettings({ reviewConcurrency: 2 }),
      prepareWorktree: async () => makePreparedWorktree(),
      now: makeClock(),
    });
    t.after(() => runner.close());

    const started = await runner.startRun(
      {
        projectId: "proj-1",
        title: "failed final refresh hold",
        requirement: "M1 and M2",
        approvedPlan: makeApprovedPlan(2),
      },
      harness.paseo,
    );
    await runner.waitForIdle(started.id);

    const held = (await runner.getRun(started.id))!;
    assert.equal(held.phase, "build", "must not finalize/approve when final refresh returned null");
    assert.equal(held.status, "interrupted");
    assert.equal(held.recoveryPending, true);
  }

  {
    const store = new FactoryStore(join(dir, "immediate-post-register-recheck.json"));
    let shard1RefreshCount = 0;

    let runner!: InstanceType<typeof TestFactoryRunner>;
    const harness = createFakePaseoHarness({
      getHandlers: () => runner.getToolHandlers(),
      onRefresh: async (state) => {
        if (state.shardId === "shard-1" && state.turnCount > 0) {
          shard1RefreshCount += 1;
          if (shard1RefreshCount === 1) {
            state.status = "running";
            state.activeTurn = true;
          } else {
            state.status = "idle";
            state.activeTurn = false;
          }
        }
      },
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
          return { status: "idle" };
        }
      },
    });

    runner = new TestFactoryRunner({
      store,
      hostChecks: createFakeHostChecks().manager,
      settings: async () => makeSettings({ reviewConcurrency: 2 }),
      prepareWorktree: async () => makePreparedWorktree(),
      exec: async (_cmd, args) => ({ stdout: args.includes("rev-parse") ? "a".repeat(40) : "", stderr: "" }),
      now: makeClock(),
    });
    t.after(() => runner.close());

    const started = await runner.startRun(
      {
        projectId: "proj-1",
        title: "immediate post-registration recheck",
        requirement: "M1 and M2",
        approvedPlan: makeApprovedPlan(2),
      },
      harness.paseo,
    );
    await runner.waitForIdle(started.id);

    const finalRun = (await runner.getRun(started.id))!;
    assert.equal(finalRun.phase, "review", "immediate post-registration refresh must recheck and auto-finalize without external peerTurnEnded");
    assert.equal(finalRun.status, "ready");
    assert.equal(finalRun.recoveryPending, false);
    assert.ok(finalRun.events.some((e) => e.kind === "execution_recovery_held"));
  }
});


test("pre-review re-runs stale explicit builder check command when repo has no default command", async (t) => {
  const dir = await makeTempDir(t);
  const store = new FactoryStore(join(dir, "runs.json"));
  let fingerprint = "sha256-explicit-v1";

  const hostChecks = createFakeHostChecks({
    collectWorktreeFingerprint: async () => fingerprint,
  });

  let runner!: InstanceType<typeof TestFactoryRunner>;
  const harness = createFakePaseoHarness({
    getHandlers: () => runner.getToolHandlers(),
    script: async (ctx) => {
      if (ctx.slot === "builder") {
        await ctx.handlers.onRunChecks(ctx.agentId, { command: "node --test" }, ctx.caller);
        fingerprint = "sha256-explicit-v2";
        await ctx.handlers.onSubmitBuild(
          ctx.agentId,
          { summary: "built and edited after check", changedFiles: ["src/m1.ts", "src/m2.ts"], commitSha: null },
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
    detectCommands: async () => [],
    prepareWorktree: async () => makePreparedWorktree({ verificationCommands: [] }),
    now: makeClock(),
  });
  t.after(() => runner.close());

  const planWithoutCommands = {
    ...makeApprovedPlan(2),
    commands: [],
  };
  const started = await runner.startRun(
    {
      projectId: "proj-1",
      title: "stale explicit builder check re-run",
      requirement: "M1 and M2",
      approvedPlan: planWithoutCommands,
    },
    harness.paseo,
  );
  await runner.waitForIdle(started.id);

  const finalRun = (await runner.getRun(started.id))!;
  assert.equal(finalRun.phase, "review");
  assert.equal(finalRun.status, "ready");
  assert.deepEqual(
    hostChecks.hostCheckCalls.map((call) => call.command),
    ["node --test", "node --test"],
    "pre-review must re-run stale explicit builder command against new fingerprint even without default command",
  );
  assert.equal(finalRun.checkRuns.at(-1)?.worktreeFingerprint, "sha256-explicit-v2");
  assert.deepEqual(finalRun.review?.unverified ?? [], []);
  assert.deepEqual(
    finalRun.plan?.items?.map((item) => item.state),
    ["verified", "verified"],
  );
});

test("mid-flight pre-review mutation and missing fingerprint-matched check mark unverified and block approval/delivery", async (t) => {
  const dir = await makeTempDir(t);

  {
    const store = new FactoryStore(join(dir, "pre-review-midflight-mutate.json"));
    let fingerprint = "sha256-precheck-fp1";
    let preReviewCheckRuns = 0;

    const hostChecks = createFakeHostChecks({
      collectWorktreeFingerprint: async () => fingerprint,
      runHostCheck: async (opts) => {
        preReviewCheckRuns += 1;
        if (preReviewCheckRuns === 2) {
          fingerprint = "sha256-postcheck-same-line-fp2";
        }
        return {
          id: `chk-${preReviewCheckRuns}`,
          command: opts.command,
          kind: "test",
          source: "local-host",
          exitCode: 0,
          passed: 2,
          failed: 0,
          skipped: 0,
          durationMs: 10,
          summary: "2 passed",
          logUrl: null,
          at: "2026-04-10T10:01:00.000Z",
        };
      },
    });

    let runner!: InstanceType<typeof TestFactoryRunner>;
    const harness = createFakePaseoHarness({
      getHandlers: () => runner.getToolHandlers(),
      script: async (ctx) => {
        if (ctx.slot === "builder") {
          await ctx.handlers.onRunChecks(ctx.agentId, { command: "npm test" }, ctx.caller);
          fingerprint = "sha256-after-build-edit";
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
        title: "pre-review midflight mutation",
        requirement: "M1 and M2",
        approvedPlan: makeApprovedPlan(2),
      },
      harness.paseo,
    );
    await runner.waitForIdle(started.id);

    const finalRun = (await runner.getRun(started.id))!;
    assert.equal(finalRun.phase, "review");
    assert.equal(finalRun.status, "ready");
    assert.equal(finalRun.checkRuns.length, 0, "stale pre-mutation checkRuns must be stripped");
    assert.ok(
      finalRun.review?.unverified.some((entry) => entry.includes("缺少与当前工作树指纹匹配的验证证据")),
      "must record missing fingerprint-matched verification evidence in unverified",
    );
    assert.deepEqual(
      finalRun.plan?.items?.map((item) => item.state),
      ["ready", "ready"],
      "items must remain ready (not verified) when no check matches final fingerprint",
    );
    await assert.rejects(
      async () =>
        runner.acceptRun(
          { runId: started.id, expectedRevision: finalRun.revision, mode: "push-pr" },
          harness.paseo,
        ),
      /缺少|未验证|验证证据|检查/,
    );
  }

  {
    const store = new FactoryStore(join(dir, "no-rerunnable-command.json"));
    const hostChecks = createFakeHostChecks({
      collectWorktreeFingerprint: async () => "sha256-no-cmd-fp",
    });

    let runner!: InstanceType<typeof TestFactoryRunner>;
    const harness = createFakePaseoHarness({
      getHandlers: () => runner.getToolHandlers(),
      script: async (ctx) => {
        if (ctx.slot === "builder") {
          await ctx.handlers.onSubmitBuild(
            ctx.agentId,
            { summary: "built without checks", changedFiles: ["src/m1.ts", "src/m2.ts"], commitSha: null },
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
      detectCommands: async () => [],
      prepareWorktree: async () => makePreparedWorktree({ verificationCommands: [] }),
      now: makeClock(),
    });
    t.after(() => runner.close());

    const started = await runner.startRun(
      {
        projectId: "proj-1",
        title: "no rerunnable command",
        requirement: "M1 and M2",
        approvedPlan: { ...makeApprovedPlan(2), commands: [] },
      },
      harness.paseo,
    );
    await runner.waitForIdle(started.id);

    const finalRun = (await runner.getRun(started.id))!;
    assert.equal(finalRun.phase, "review");
    assert.equal(finalRun.status, "ready");
    assert.ok(
      finalRun.review?.unverified.some((entry) => entry.includes("缺少与当前工作树指纹匹配的验证证据")),
    );
    assert.deepEqual(
      finalRun.plan?.items?.map((item) => item.state),
      ["ready", "ready"],
    );
  }
});

test("handoff-window pause keeps recoveryPending true when shard archive or refresh fails, preventing double-dispatch on resume", async (t) => {
  const dir = await makeTempDir(t);
  const now = makeClock();

  const createSeed = (id: string) => {
    let seed = createRun(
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
    seed.checkRuns = [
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
        worktreeFingerprint: "fp-/tmp/factory-wt-1",
        at: now(),
      },
    ];
    seed = recordBuild(
      seed,
      { summary: "built", changedFiles: ["src/m1.ts", "src/m2.ts"], commitSha: null, at: now() },
      now(),
    );
    const e1 = "11111111-1111-4111-8111-111111111111";
    const e2 = "22222222-2222-4222-8222-222222222222";
    seed = initParallelReviewShards(
      seed,
      [
        { id: "shard-1", executionId: e1, itemIds: ["M1"] },
        { id: "shard-2", executionId: e2, itemIds: ["M2"] },
      ],
      now(),
    );
    seed = startReviewShard(seed, { shardId: "shard-1", executionId: e1, agentId: `${id}-a1` }, now());
    seed = startReviewShard(seed, { shardId: "shard-2", executionId: e2, agentId: `${id}-a2` }, now());
    seed.reviewBaselineFingerprints = { "proj-1": "fp-/tmp/factory-wt-1" };
    return seed;
  };

  {
    const storePath = join(dir, "handoff-pause-archive-throw.json");
    const seed = createSeed("run-handoff-archive-fail");
    await new FactoryStore(storePath).save([FactoryRunSchema.parse(seed)]);

    let profileEntered!: () => void;
    const profileEnteredPromise = new Promise<void>((resolve) => {
      profileEntered = resolve;
    });
    let releaseProfiles!: () => void;
    const profilesGate = new Promise<void>((resolve) => {
      releaseProfiles = resolve;
    });
    let releaseTurns!: () => void;
    const turnsGate = new Promise<void>((resolve) => {
      releaseTurns = resolve;
    });
    t.after(() => {
      releaseProfiles();
      releaseTurns();
    });

    let failArchiveOnA2 = true;
    let newReviewerSpawns = 0;
    let runner!: InstanceType<typeof TestFactoryRunner>;
    const harness = createFakePaseoHarness({
      getHandlers: () => runner.getToolHandlers(),
      getProfiles: async () => {
        profileEntered();
        await profilesGate;
        return makeProfiles(false);
      },
      onArchive: async (state) => {
        if (state.id === `${seed.id}-a2` && failArchiveOnA2) {
          throw new Error("archive RPC failed");
        }
      },
      script: async (ctx) => {
        if (ctx.slot === "reviewer") {
          newReviewerSpawns += 1;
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

    const a1 = harness.registerExternalAgent({
      id: `${seed.id}-a1`,
      workspaceId: "ws-wt-1",
      cwd: "/tmp/factory-wt-1",
      slot: "reviewer",
      shardId: "shard-1",
      labels: { [FACTORY_RUN_LABEL]: seed.id, [FACTORY_SLOT_LABEL]: "reviewer", [FACTORY_SHARD_LABEL]: "shard-1" },
      status: "running",
      activeTurn: true,
      pendingTurn: turnsGate.then(() => ({ status: "idle" })),
    });
    const a2 = harness.registerExternalAgent({
      id: `${seed.id}-a2`,
      workspaceId: "ws-wt-1",
      cwd: "/tmp/factory-wt-1",
      slot: "reviewer",
      shardId: "shard-2",
      labels: { [FACTORY_RUN_LABEL]: seed.id, [FACTORY_SLOT_LABEL]: "reviewer", [FACTORY_SHARD_LABEL]: "shard-2" },
      status: "running",
      activeTurn: true,
      pendingTurn: turnsGate.then(() => ({ status: "idle" })),
    });

    runner = new TestFactoryRunner({
      store: new FactoryStore(storePath),
      hostChecks: createFakeHostChecks().manager,
      settings: async () => makeSettings({ reviewConcurrency: 2 }),
      exec: async (_cmd, args) => ({ stdout: args.includes("rev-parse") ? "a".repeat(40) : "", stderr: "" }),
      now: makeClock("2026-04-10T13:00:00.000Z"),
    });
    t.after(() => runner.close());

    await runner.observeHost(harness.paseo);
    await profileEnteredPromise;
    const duringHandoff = (await runner.getRun(seed.id))!;
    assert.equal(duringHandoff.recoveryPending, true);

    const paused = await runner.controlRun(
      { runId: seed.id, expectedRevision: duringHandoff.revision, action: "pause" },
      harness.paseo,
    );
    releaseProfiles();
    releaseTurns();
    await runner.waitForIdle(seed.id);

    assert.equal(paused.status, "interrupted");
    assert.equal(paused.recoveryPending, true, "archive() throw must keep recoveryPending true");
    assert.ok(a1.state.archivedAt);
    assert.equal(a2.state.archivedAt, null);

    const resumeWhileBusy = await runner.controlRun(
      { runId: seed.id, expectedRevision: paused.revision, action: "resume" },
      harness.paseo,
    );
    await runner.waitForIdle(seed.id);
    assert.equal(resumeWhileBusy.status, "interrupted", "resume must go through recovery and hold while unarchived a2 is still busy");
    assert.equal(resumeWhileBusy.recoveryPending, true);
    assert.equal(newReviewerSpawns, 0, "must not double-dispatch new shards while unarchived shard is busy");

    failArchiveOnA2 = false;
    a2.state.status = "idle";
    a2.state.activeTurn = false;
    await runner.controlRun(
      { runId: seed.id, expectedRevision: resumeWhileBusy.revision, action: "resume" },
      harness.paseo,
    );
    await runner.waitForIdle(seed.id);
    const finalRun = (await runner.getRun(seed.id))!;
    assert.equal(finalRun.phase, "review");
    assert.equal(finalRun.status, "ready");
    assert.equal(finalRun.recoveryPending, false);
    assert.ok(a2.state.archivedAt);
  }

  for (const mode of ["refresh-null", "refresh-throw"] as const) {
    const storePath = join(dir, `handoff-pause-${mode}.json`);
    const seed = createSeed(`run-handoff-${mode}`);
    await new FactoryStore(storePath).save([FactoryRunSchema.parse(seed)]);

    let profileEntered!: () => void;
    const profileEnteredPromise = new Promise<void>((resolve) => {
      profileEntered = resolve;
    });
    let releaseProfiles!: () => void;
    const profilesGate = new Promise<void>((resolve) => {
      releaseProfiles = resolve;
    });
    let releaseTurns!: () => void;
    const turnsGate = new Promise<void>((resolve) => {
      releaseTurns = resolve;
    });
    t.after(() => {
      releaseProfiles();
      releaseTurns();
    });

    let failRefreshOnPause = false;
    let runner!: InstanceType<typeof TestFactoryRunner>;
    const harness = createFakePaseoHarness({
      getHandlers: () => runner.getToolHandlers(),
      getProfiles: async () => {
        profileEntered();
        await profilesGate;
        return makeProfiles(false);
      },
      onRefresh: async (state) => {
        if (failRefreshOnPause && state.id === `${seed.id}-a2`) {
          if (mode === "refresh-null") return null;
          throw new Error("refresh RPC failed");
        }
      },
      script: async () => ({ status: "idle" }),
    });

    harness.registerExternalAgent({
      id: `${seed.id}-a1`,
      workspaceId: "ws-wt-1",
      cwd: "/tmp/factory-wt-1",
      slot: "reviewer",
      shardId: "shard-1",
      labels: { [FACTORY_RUN_LABEL]: seed.id, [FACTORY_SLOT_LABEL]: "reviewer", [FACTORY_SHARD_LABEL]: "shard-1" },
      status: "running",
      activeTurn: true,
      pendingTurn: turnsGate.then(() => ({ status: "idle" })),
    });
    harness.registerExternalAgent({
      id: `${seed.id}-a2`,
      workspaceId: "ws-wt-1",
      cwd: "/tmp/factory-wt-1",
      slot: "reviewer",
      shardId: "shard-2",
      labels: { [FACTORY_RUN_LABEL]: seed.id, [FACTORY_SLOT_LABEL]: "reviewer", [FACTORY_SHARD_LABEL]: "shard-2" },
      status: "running",
      activeTurn: true,
      pendingTurn: turnsGate.then(() => ({ status: "idle" })),
    });

    runner = new TestFactoryRunner({
      store: new FactoryStore(storePath),
      hostChecks: createFakeHostChecks().manager,
      settings: async () => makeSettings({ reviewConcurrency: 2 }),
      exec: async (_cmd, args) => ({ stdout: args.includes("rev-parse") ? "a".repeat(40) : "", stderr: "" }),
      now: makeClock("2026-04-10T13:10:00.000Z"),
    });
    t.after(() => runner.close());

    await runner.observeHost(harness.paseo);
    await profileEnteredPromise;
    const duringHandoff = (await runner.getRun(seed.id))!;
    assert.equal(duringHandoff.recoveryPending, true);

    failRefreshOnPause = true;
    const paused = await runner.controlRun(
      { runId: seed.id, expectedRevision: duringHandoff.revision, action: "pause" },
      harness.paseo,
    );
    releaseProfiles();
    releaseTurns();
    await runner.waitForIdle(seed.id);

    assert.equal(paused.status, "interrupted");
    assert.equal(paused.recoveryPending, true, `${mode}: refresh failure must keep recoveryPending true`);
  }
});


test("applyFingerprintCheckEvidenceGate preserves latest failing checks with null fingerprint and never resurrects older passing checks", () => {
  const now = makeClock();
  const buildApprovedParallelRun = (checkRuns: FactoryRun["checkRuns"]): FactoryRun => {
    let run = createRun(
      {
        id: "run-fp-gate-failures",
        projectId: "proj-1",
        projectName: "proj-1",
        workspaceId: "ws-wt-1",
        workspaceName: "工厂｜wt-1",
        cwd: "/tmp/factory-wt-1",
        branch: "factory/fp-gate",
        baseSha: "a".repeat(40),
        executionKind: "git-code",
        worktreeIsolated: true,
        approvedPlan: makeApprovedPlan(2),
        title: "fp gate failing checks",
        requirement: "M1 and M2",
      },
      now(),
    );
    run = recordBuild(
      run,
      { summary: "built", changedFiles: ["src/m1.ts", "src/m2.ts"], commitSha: null, at: now() },
      now(),
    );
    const e1 = "11111111-1111-4111-8111-111111111111";
    const e2 = "22222222-2222-4222-8222-222222222222";
    run = initParallelReviewShards(
      run,
      [
        { id: "shard-1", executionId: e1, itemIds: ["M1"] },
        { id: "shard-2", executionId: e2, itemIds: ["M2"] },
      ],
      now(),
    );
    run = startReviewShard(run, { shardId: "shard-1", executionId: e1, agentId: "a1" }, now());
    run = startReviewShard(run, { shardId: "shard-2", executionId: e2, agentId: "a2" }, now());
    run = recordReviewShard(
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
    run = recordReviewShard(
      run,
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
    run.checkRuns = checkRuns;
    return run;
  };

  {
    const run = buildApprovedParallelRun([
      {
        id: "chk-test-pass",
        command: "npm test",
        kind: "test",
        source: "local-host",
        exitCode: 0,
        passed: 4,
        failed: 0,
        skipped: 0,
        durationMs: 10,
        summary: "4 passed",
        logUrl: null,
        worktreeFingerprint: "fp-current",
        at: "2026-04-10T10:01:00.000Z",
      },
      {
        id: "chk-lint-fail",
        command: "npm run lint",
        kind: "check",
        source: "local-host",
        exitCode: 1,
        passed: 0,
        failed: 1,
        skipped: 0,
        durationMs: 10,
        summary: "1 lint error",
        logUrl: null,
        worktreeFingerprint: null,
        at: "2026-04-10T10:02:00.000Z",
      },
    ]);
    const gated = applyFingerprintCheckEvidenceGate(run, { "proj-1": "fp-current" });
    assert.deepEqual(
      gated.checkRuns.map((c) => c.id),
      ["chk-test-pass", "chk-lint-fail"],
      "must preserve failing npm run lint even when its worktreeFingerprint is null",
    );
    const finalized = finalizeParallelReview(gated, now(), ["src/m1.ts", "src/m2.ts"]);
    const blockReason = getVerificationBlockReason(finalized);
    assert.ok(blockReason, "failing lint check must block delivery");
    assert.match(blockReason, /npm run lint/);
  }

  {
    const run = buildApprovedParallelRun([
      {
        id: "chk-test-old-pass",
        command: "npm test",
        kind: "test",
        source: "local-host",
        exitCode: 0,
        passed: 4,
        failed: 0,
        skipped: 0,
        durationMs: 10,
        summary: "4 passed",
        logUrl: null,
        worktreeFingerprint: "fp-current",
        at: "2026-04-10T10:01:00.000Z",
      },
      {
        id: "chk-test-new-fail",
        command: "npm test",
        kind: "test",
        source: "local-host",
        exitCode: 1,
        passed: 3,
        failed: 1,
        skipped: 0,
        durationMs: 10,
        summary: "1 failed",
        logUrl: null,
        worktreeFingerprint: null,
        at: "2026-04-10T10:02:00.000Z",
      },
    ]);
    const gated = applyFingerprintCheckEvidenceGate(run, { "proj-1": "fp-current" });
    assert.deepEqual(
      latestCheckRunsByCommand(gated.checkRuns).map((c) => c.id),
      ["chk-test-new-fail"],
      "must preserve newer failing npm test as latest and never resurrect older passing npm test",
    );
    const finalized = finalizeParallelReview(gated, now(), ["src/m1.ts", "src/m2.ts"]);
    const blockReason = getVerificationBlockReason(finalized);
    assert.ok(blockReason, "newer failing npm test must block delivery");
    assert.match(blockReason, /npm test/);
  }
});

test("handoff-window pause refuses to archive ownership-mismatched shard and keeps recoveryPending true", async (t) => {
  const dir = await makeTempDir(t);
  const now = makeClock();

  for (const drift of ["missing-run-label", "wrong-run-label", "drifted-workspace"] as const) {
    const storePath = join(dir, `handoff-ownership-${drift}.json`);
    const id = `run-handoff-${drift}`;
    let seed = createRun(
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
    seed.checkRuns = [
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
        worktreeFingerprint: "fp-/tmp/factory-wt-1",
        at: now(),
      },
    ];
    seed = recordBuild(
      seed,
      { summary: "built", changedFiles: ["src/m1.ts", "src/m2.ts"], commitSha: null, at: now() },
      now(),
    );
    const e1 = "11111111-1111-4111-8111-111111111111";
    const e2 = "22222222-2222-4222-8222-222222222222";
    seed = initParallelReviewShards(
      seed,
      [
        { id: "shard-1", executionId: e1, itemIds: ["M1"] },
        { id: "shard-2", executionId: e2, itemIds: ["M2"] },
      ],
      now(),
    );
    seed = startReviewShard(seed, { shardId: "shard-1", executionId: e1, agentId: `${id}-a1` }, now());
    seed = startReviewShard(seed, { shardId: "shard-2", executionId: e2, agentId: `${id}-a2` }, now());
    seed.reviewBaselineFingerprints = { "proj-1": "fp-/tmp/factory-wt-1" };
    await new FactoryStore(storePath).save([FactoryRunSchema.parse(seed)]);

    let profileEntered!: () => void;
    const profileEnteredPromise = new Promise<void>((resolve) => {
      profileEntered = resolve;
    });
    let releaseProfiles!: () => void;
    const profilesGate = new Promise<void>((resolve) => {
      releaseProfiles = resolve;
    });
    let releaseTurns!: () => void;
    const turnsGate = new Promise<void>((resolve) => {
      releaseTurns = resolve;
    });
    t.after(() => {
      releaseProfiles();
      releaseTurns();
    });

    let newReviewerSpawns = 0;
    let runner!: InstanceType<typeof TestFactoryRunner>;
    const harness = createFakePaseoHarness({
      getHandlers: () => runner.getToolHandlers(),
      getProfiles: async () => {
        profileEntered();
        await profilesGate;
        return makeProfiles(false);
      },
      script: async (ctx) => {
        if (ctx.slot === "reviewer") {
          newReviewerSpawns += 1;
        }
      },
    });

    const a1 = harness.registerExternalAgent({
      id: `${id}-a1`,
      workspaceId: "ws-wt-1",
      cwd: "/tmp/factory-wt-1",
      slot: "reviewer",
      shardId: "shard-1",
      labels: { [FACTORY_RUN_LABEL]: id, [FACTORY_SLOT_LABEL]: "reviewer", [FACTORY_SHARD_LABEL]: "shard-1" },
      status: "running",
      activeTurn: true,
      pendingTurn: turnsGate.then(() => ({ status: "idle" })),
    });
    const a2 = harness.registerExternalAgent({
      id: `${id}-a2`,
      workspaceId: "ws-wt-1",
      cwd: "/tmp/factory-wt-1",
      slot: "reviewer",
      shardId: "shard-2",
      labels: { [FACTORY_RUN_LABEL]: id, [FACTORY_SLOT_LABEL]: "reviewer", [FACTORY_SHARD_LABEL]: "shard-2" },
      status: "running",
      activeTurn: true,
      pendingTurn: turnsGate.then(() => ({ status: "idle" })),
    });

    runner = new TestFactoryRunner({
      store: new FactoryStore(storePath),
      hostChecks: createFakeHostChecks().manager,
      settings: async () => makeSettings({ reviewConcurrency: 2 }),
      exec: async (_cmd, args) => ({ stdout: args.includes("rev-parse") ? "a".repeat(40) : "", stderr: "" }),
      now: makeClock("2026-04-10T14:00:00.000Z"),
    });
    t.after(() => runner.close());

    await runner.observeHost(harness.paseo);
    await profileEnteredPromise;
    const duringHandoff = (await runner.getRun(id))!;
    assert.equal(duringHandoff.recoveryPending, true);

    if (drift === "missing-run-label") {
      delete a2.state.labels[FACTORY_RUN_LABEL];
    } else if (drift === "wrong-run-label") {
      a2.state.labels[FACTORY_RUN_LABEL] = "other-run-id";
    } else {
      a2.state.workspaceId = "ws-drifted";
    }

    const paused = await runner.controlRun(
      { runId: id, expectedRevision: duringHandoff.revision, action: "pause" },
      harness.paseo,
    );
    releaseProfiles();
    releaseTurns();
    await runner.waitForIdle(id);

    assert.equal(paused.status, "interrupted");
    assert.equal(paused.recoveryPending, true, `${drift}: ownership mismatch must keep recoveryPending true`);
    assert.ok(a1.state.archivedAt, `${drift}: valid shard-1 must still be archived`);
    assert.equal(a2.state.archivedAt, null, `${drift}: ownership-mismatched shard-2 must NOT be archived`);

    const resumeAttempt = await runner.controlRun(
      { runId: id, expectedRevision: paused.revision, action: "resume" },
      harness.paseo,
    );
    await runner.waitForIdle(id);
    assert.equal(resumeAttempt.status, "interrupted", `${drift}: resume must go through recovery check and hold`);
    assert.equal(resumeAttempt.recoveryPending, true);
    assert.equal(newReviewerSpawns, 0, `${drift}: must not double-dispatch shards`);
  }
});


test("Go sub-package timeout waiver requires every covering sub-package pass to match current worktree fingerprint", () => {
  const now = makeClock();
  const executionId = "99999999-9999-4999-8999-999999999999";

  const makeRunWithChecks = (subPkgBFingerprint: string | null): FactoryRun => {
    let run = createRun(
      {
        id: "run-go-waiver-fp",
        projectId: "proj-1",
        projectName: "proj-1",
        workspaceId: "ws-wt-1",
        workspaceName: "工厂｜wt-1",
        cwd: "/tmp/factory-wt-1",
        branch: "factory/go-waiver",
        baseSha: "a".repeat(40),
        executionKind: "git-code",
        worktreeIsolated: true,
        approvedPlan: makeApprovedPlan(2),
        title: "go timeout waiver fingerprint",
        requirement: "M1 and M2",
      },
      now(),
    );
    run = recordBuild(
      run,
      { summary: "built", changedFiles: ["src/m1.ts", "src/m2.ts"], commitSha: null, at: now() },
      now(),
    );
    const e1 = "11111111-1111-4111-8111-111111111111";
    const e2 = "22222222-2222-4222-8222-222222222222";
    run = initParallelReviewShards(
      run,
      [
        { id: "shard-1", executionId: e1, itemIds: ["M1"] },
        { id: "shard-2", executionId: e2, itemIds: ["M2"] },
      ],
      now(),
    );
    run = startReviewShard(run, { shardId: "shard-1", executionId: e1, agentId: "a1" }, now());
    run = startReviewShard(run, { shardId: "shard-2", executionId: e2, agentId: "a2" }, now());
    run = recordReviewShard(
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
    run = recordReviewShard(
      run,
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
    run.checkRuns = [
      {
        id: "chk-go-timeout",
        command: "go test -race ./a ./b",
        kind: "test",
        source: "local-host",
        executionId,
        exitCode: 124,
        passed: 0,
        failed: 0,
        skipped: 0,
        durationMs: 60_000,
        summary: "timed out",
        logUrl: null,
        worktreeFingerprint: "fp-B",
        at: "2026-04-10T10:01:00.000Z",
      },
      {
        id: "chk-go-a",
        command: "go test -race ./a",
        kind: "test",
        source: "local-host",
        executionId,
        exitCode: 0,
        passed: 3,
        failed: 0,
        skipped: 0,
        durationMs: 50,
        summary: "3 passed",
        logUrl: null,
        worktreeFingerprint: "fp-B",
        at: "2026-04-10T10:02:00.000Z",
      },
      {
        id: "chk-go-b",
        command: "go test -race ./b",
        kind: "test",
        source: "local-host",
        executionId,
        exitCode: 0,
        passed: 2,
        failed: 0,
        skipped: 0,
        durationMs: 50,
        summary: "2 passed",
        logUrl: null,
        worktreeFingerprint: subPkgBFingerprint,
        at: "2026-04-10T10:03:00.000Z",
      },
    ];
    return run;
  };

  {
    const gated = applyFingerprintCheckEvidenceGate(makeRunWithChecks(null), { "proj-1": "fp-B" });
    assert.deepEqual(
      gated.checkRuns.map((c) => c.id),
      ["chk-go-timeout", "chk-go-a"],
      "unfingerprinted sub-package pass must be dropped before Go timeout waiver",
    );
    const finalized = finalizeParallelReview(gated, now(), ["src/m1.ts", "src/m2.ts"]);
    const blockReason = getVerificationBlockReason(finalized);
    assert.ok(blockReason, "missing fingerprint on ./b must preserve timeout and block delivery");
    assert.match(blockReason, /go test -race \.\/a \.\/b/);
  }

  {
    const gated = applyFingerprintCheckEvidenceGate(makeRunWithChecks("fp-A"), { "proj-1": "fp-B" });
    assert.deepEqual(
      gated.checkRuns.map((c) => c.id),
      ["chk-go-timeout", "chk-go-a"],
      "stale-fingerprint sub-package pass must be dropped before Go timeout waiver",
    );
    const finalized = finalizeParallelReview(gated, now(), ["src/m1.ts", "src/m2.ts"]);
    const blockReason = getVerificationBlockReason(finalized);
    assert.ok(blockReason, "stale fingerprint on ./b must preserve timeout and block delivery");
    assert.match(blockReason, /go test -race \.\/a \.\/b/);
  }

  {
    const gated = applyFingerprintCheckEvidenceGate(makeRunWithChecks("fp-B"), { "proj-1": "fp-B" });
    assert.deepEqual(
      gated.checkRuns.map((c) => c.id),
      ["chk-go-timeout", "chk-go-a", "chk-go-b"],
      "matching-fingerprint sub-package passes must all be preserved for Go timeout waiver",
    );
    const finalized = finalizeParallelReview(gated, now(), ["src/m1.ts", "src/m2.ts"]);
    assert.equal(getVerificationBlockReason(finalized), null, "timeout must be waived cleanly when all sub-packages match fp-B");
  }

  {
    const run = makeRunWithChecks("fp-B");
    run.checkRuns.push({
      id: "chk-go-a-exec2",
      command: "go test -race ./a",
      kind: "test",
      source: "local-host",
      executionId: "88888888-8888-4888-8888-888888888888",
      exitCode: 0,
      passed: 3,
      failed: 0,
      skipped: 0,
      durationMs: 45,
      summary: "3 passed",
      logUrl: null,
      worktreeFingerprint: "fp-B",
      at: "2026-04-10T10:04:00.000Z",
    });
    const gated = applyFingerprintCheckEvidenceGate(run, { "proj-1": "fp-B" });
    assert.deepEqual(
      gated.checkRuns.map((c) => c.id),
      ["chk-go-timeout", "chk-go-a", "chk-go-b", "chk-go-a-exec2"],
      "earlier matching-fingerprint sub-package pass from exec-1 must stay intact when exec-2 re-runs ./a",
    );
    const finalized = finalizeParallelReview(gated, now(), ["src/m1.ts", "src/m2.ts"]);
    assert.equal(
      getVerificationBlockReason(finalized),
      null,
      "valid same-fingerprint Go timeout waived in exec-1 must remain waived after exec-2 re-runs ./a with fp-B",
    );
  }
});

test("skill dispatch isolates shard criteria, shares relevant goals and skips receipt reminders", async t => {
  const dir = await makeTempDir(t);
  const design = "design-principles", research = "empirical-research";
  await skillHome(t, [design, research]);
  const examples = [
    { requirement: "修正保存按钮上的一个错字", expected: [[], []] },
    { requirement: "将订单存储迁移到统一内部模型，确保跨模块并发写入幂等", expected: [[design], [design]] },
    { requirement: "列表性能反复退化，复现后分析瓶颈并对照延迟基线", expected: [[research], [research]] },
    { requirement: "完成两项修订", acceptance: ["检验并发迁移的性能假设", "调整按钮文案"], expected: [[design, research], []] },
  ];
  for (const [index, example] of examples.entries()) {
    const harness = createFakePaseoHarness({
      getHandlers: () => runner.getToolHandlers(),
      script: async ctx => {
        if (ctx.slot === "builder") {
          await ctx.handlers.onRunChecks(ctx.agentId, { command: "npm test" }, ctx.caller);
          await ctx.handlers.onSubmitBuild(ctx.agentId,
            { summary: "built", changedFiles: ["src/m1.ts", "src/m2.ts"], commitSha: null }, ctx.caller);
          return;
        }
        if (ctx.turnNumber === 1) return { status: "idle" };
        const n = ctx.shardId === "shard-1" ? 1 : 2;
        await ctx.handlers.onSubmitReview(ctx.agentId, {
          verdict: "approved", summary: "ok", blockers: [], advisories: [], unverified: [], commitSha: null,
          coverage: { outsideScope: [], items: [{ id: "M" + n, passed: true, evidence: "ok", files: [`src/m${n}.ts`] }] },
        }, ctx.caller);
      },
    });
    const runner = new TestFactoryRunner({
      store: new FactoryStore(join(dir, `test-${index}.json`)), hostChecks: createFakeHostChecks().manager,
      settings: async () => makeSettings({ reviewConcurrency: 2 }), prepareWorktree: async () => makePreparedWorktree(),
      now: makeClock(),
    });
    t.after(() => runner.close());
    const plan = makeApprovedPlan(2);
    const started = await runner.startRun({
      projectId: "proj-1", requirement: example.requirement,
      approvedPlan: { ...plan, acceptance: example.acceptance ?? plan.acceptance },
    }, harness.paseo);
    await runner.waitForIdle(started.id);
    const final = (await runner.getRun(started.id))!;
    assert.equal(final.review?.verdict, "approved", final.lastError ?? undefined);
    for (const [i, skills] of example.expected.entries()) {
      const agent = harness.createdAgents.find(a => a.shardId === "shard-" + (i + 1))!;
      assert.equal(agent.prompts.length, 2);
      assert.deepEqual(deliveredSkills(agent.prompts[0]), skills);
      assert.match(agent.prompts[1], /factory_submit_review/);
      assert.doesNotMatch(agent.prompts[1], /\[skill:/);
    }
  }
});
