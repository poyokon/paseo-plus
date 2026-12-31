import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { registerLocalTs } from "../../test-support/local-ts.mjs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test, type TestContext } from "node:test";
import type { AgentToolContext, PluginHookContext, PluginSessionOpenRequest } from "@getpaseo/plugin/server";
import type { FactoryDelivery, FactoryRun } from "../../shared/factory";
import type { DeliverRunInput } from "./delivery";

const loader = registerLocalTs();
const { testNotifications, hookIdentity, openCapabilities } = await import("../../test-support/plugin-context");
after(() => {
  loader.deregister();
});

const { DEFAULT_FACTORY_SETTINGS, FactoryRunSchema } = await import("../../shared/factory");
const { FactoryRunner } = await import("./runner");
const { FactoryStore } = await import("./store");
const { createFactoryOpenHook, FACTORY_AUTOPILOT_PROMPT_MARKER, FACTORY_TOOL_NAMES } = await import("./tools");

const OWNER_AGENT = "sup-agent-1";
const OWNER_WS = "ws-sup-1";
const NOW = "2026-12-17T10:00:00.000Z";

function makeReadyRun(): FactoryRun {
  return FactoryRunSchema.parse({
    id: "run-conv-accept-1",
    revision: 5,
    projectId: "proj-1",
    projectName: "demo-app",
    workspaceId: "ws-worktree-1",
    workspaceName: "Demo Worktree",
    cwd: "/tmp/offline-worktree/demo-app",
    executionKind: "git-code",
    worktreeIsolated: true,
    autopilot: true,
    autoMergePr: false,
    stopAt: "preview",
    branch: "factory/conv-accept",
    baseSha: "1111111111111111111111111111111111111111",
    title: "Supervisor accept closure test",
    requirement: "Verify supervisor conversation accept keeps branch locally",
    phase: "review",
    status: "ready",
    originAgentId: OWNER_AGENT,
    originWorkspaceId: OWNER_WS,
    leadAgentId: OWNER_AGENT,
    build: { summary: "Offline fixture", changedFiles: ["src/app.ts"], commitSha: "2222222222222222222222222222222222222222", at: NOW },
    checkRuns: [{ id: "chk-1", command: "npm test", kind: "test", exitCode: 0, passed: 3, failed: 0, durationMs: 80, summary: "3 passed", logUrl: null, at: NOW, source: "local-host" }],
    review: { verdict: "approved", summary: "Approved", blockers: [], advisories: [], unverified: [], commitSha: "2222222222222222222222222222222222222222", at: NOW },
    createdAt: "2026-12-17T09:40:00.000Z",
    updatedAt: "2026-12-17T09:55:00.000Z",
  });
}

function makeToolContext(paseo: AgentToolContext["paseo"], agentId = OWNER_AGENT, workspaceId: string | null = OWNER_WS): AgentToolContext {
  return {
    agent: { id: agentId, workspaceId, parentAgentId: null, provider: "codex", cwd: "/tmp/offline-sup", title: "Supervisor", background: false, metadata: {} },
    paseo,
    notifications: testNotifications,
    signal: new AbortController().signal,
  };
}

async function createOfflineHarness(t: TestContext, initialRun: FactoryRun, cleanupWorktreeOnFinish = true) {
  const tempDir = await mkdtemp(join(tmpdir(), "factory-conv-accept-"));
  const store = new FactoryStore(join(tempDir, "factory-runs.json"));
  await store.save([initialRun]);

  const deliverCalls: Array<{ runId: string; mode: DeliverRunInput["mode"]; cleanupWorktree: boolean | undefined; note: string | null | undefined; branch: string | null }> = [];
  const discarded: string[] = [];
  const notifications: Array<{ agentId: string; message: string }> = [];

  let busy = false;
  const listeners = new Set<(update: unknown) => void>();
  const supervisor = (id: string) => ({ id, workspaceId: OWNER_WS, status: busy ? "running" : "idle", background: false, labels: {} });
  const setBusy = (value: boolean) => {
    busy = value;
    for (const listener of listeners) listener({ kind: "upsert", agent: supervisor(OWNER_AGENT) });
  };
  const paseo = {
    agents: {
      ref(id: string) {
        return {
          refresh: async () => ({ agent: supervisor(id) }),
          subscribe(listener: (update: unknown) => void) {
            listeners.add(listener);
            return () => listeners.delete(listener);
          },
          send: async (message: string) => {
            notifications.push({ agentId: id, message });
          },
        };
      },
    },
    workspaces: {
      archive: async () => {
        throw new Error("unexpected workspace archive");
      },
    },
  } as unknown as AgentToolContext["paseo"];

  const runner = new FactoryRunner({
    store,
    now: () => NOW,
    settings: async () => ({ ...DEFAULT_FACTORY_SETTINGS, cleanupWorktreeOnFinish }),
    deliver: async (input): Promise<FactoryDelivery> => {
      deliverCalls.push({ runId: input.run.id, mode: input.mode, cleanupWorktree: input.cleanupWorktree, note: input.note, branch: input.run.branch });
      return {
        mode: input.mode,
        targetBranch: null,
        prUrl: null,
        commitSha: input.run.build?.commitSha ?? null,
        worktreeCleaned: Boolean(input.cleanupWorktree),
        summary: `已保留分支 ${input.run.branch ?? ""}`.trim(),
        at: NOW,
      };
    },
    openOrUpdatePr: async () => { throw new Error("unexpected PR push"); },
    mergePrAndCleanup: async () => { throw new Error("unexpected PR merge/cleanup"); },
    verifyWorkspace: async (_paseo, repo, _runId, _token, owners) => {
      owners?.set(repo.workspaceId, "owner-from-workspace");
      return "owned";
    },
    discard: async input => {
      discarded.push(input.workspaceId);
      const persisted = (await store.load()).find(item => item.workspaceId === input.workspaceId);
      assert.equal(persisted?.phase, "done");
      assert.equal(input.ownershipToken, "owner-from-workspace");
      assert.equal(input.expectedHeadSha, persisted?.delivery?.commitSha);
      return { cleaned: true, receipt: { workspaceId: input.workspaceId, directoryRemoved: true,
        archivedAt: NOW, status: "completed", localBranchRetained: true } };
    },
    exec: async (cmd, args) => { throw new Error(`unexpected exec: ${cmd} ${args.join(" ")}`); },
  });

  t.after(async () => {
    await runner.close();
    await rm(tempDir, { recursive: true, force: true });
  });

  const hook = createFactoryOpenHook(runner.getToolHandlers());
  const openReq: PluginSessionOpenRequest = {
    capabilities: openCapabilities(),
    agentId: OWNER_AGENT, workspaceId: OWNER_WS, provider: "codex", cwd: "/tmp/offline-sup",
    reason: "create", purpose: "interactive", title: "Supervisor", background: false,
    labels: {}, metadata: {}, tools: [], env: {}, mcpServers: {},
  };
  const hookCtx: PluginHookContext = { ...hookIdentity, paseo: paseo as unknown as PluginHookContext["paseo"], signal: new AbortController().signal };
  const injected = await hook({ request: openReq }, hookCtx);
  assert.ok(injected, "normal supervisor session must receive injected factory tools");
  assert.ok(injected.appendSystemPrompt?.some((chunk) => chunk.includes(FACTORY_AUTOPILOT_PROMPT_MARKER)));

  const statusTool = injected.tools.find((tool) => tool.name === FACTORY_TOOL_NAMES.autopilotStatus);
  const controlTool = injected.tools.find((tool) => tool.name === FACTORY_TOOL_NAMES.control);
  assert.ok(statusTool && controlTool, "factory_autopilot_status and factory_control must be injected");

  return { discarded, setBusy, listeners, runner, store, paseo, statusTool, controlTool, deliverCalls, notifications };
}

describe("supervisor conversation accept closed loop (offline)", () => {
  test("independent review cleanup requires task ownership and idle unqueued agents", async t => {
    const run = makeReadyRun();
    const { runner, paseo } = await createOfflineHarness(t, run);
    const archived: string[] = [];
    const review = (id: string, role = "测试", parentAgentId: string | null = OWNER_AGENT) => ({
      id, status: "idle", workspaceId: run.workspaceId, cwd: run.cwd, labels: { role }, parentAgentId,
      metadata: {} as Record<string, unknown>,
    });
    const linked = review("linked", "架构");
    const busy = { ...review("busy"), status: "running" };
    const agents = [linked, busy, review("queued"), review("ok"), review("manual", "测试", null),
      review("foreign", "测试", "someone"), review("developer", "开发"), { ...review("wrong"), cwd: "/other" }];
    const original = paseo.agents.ref.bind(paseo.agents);
    Object.assign(paseo.agents, {
      list: async () => ({ entries: agents.map(agent => ({ agent })), pageInfo: { hasMore: false } }),
      ref: (id: string) => {
        const agent = agents.find(item => item.id === id);
        if (!agent) return original(id);
        return {
          refresh: async () => ({ agent }),
          setMetadata: async (patch: object) => Object.assign(agent.metadata, patch),
          queue: { list: async () => ({ items: id === "queued" ? [{}] : [] }) },
          archive: async () => { archived.push(id); },
        };
      },
    });
    await runner.linkIndependentReview(linked.id, run.workspaceId, OWNER_AGENT, paseo);
    linked.parentAgentId = null;
    assert.deepEqual(archived, []);
    await runner.acceptRun({ runId: run.id, expectedRevision: run.revision, mode: "keep-branch" }, paseo);
    assert.deepEqual(archived.sort(), ["linked", "ok"]);
    busy.status = "idle";
    await runner.peerTurnEnded(busy.id, paseo, run.workspaceId);
    assert.deepEqual(archived, ["linked", "ok", "busy"]);
  });

  for (const request of [
    { keepWorktree: true, feedback: "接受交付" },
    { feedback: "保存本地基线，保留工作树，不合并或推送。" },
    { feedback: "Keep the worktree for follow-up testing" },
  ]) {
    test("factory_control respects retention on acceptance: " + request.feedback, async t => {
      const run = makeReadyRun();
      const { discarded, store, paseo, controlTool } = await createOfflineHarness(t, run, true);
      const result = await controlTool.execute({
        runId: run.id, expectedRevision: run.revision, action: "accept", ...request,
      }, makeToolContext(paseo));
      assert.notEqual(result.isError, true, result.text);
      const saved = (await store.load()).find(item => item.id === run.id);
      assert.equal(saved?.phase, "done");
      assert.equal(saved?.delivery?.worktreeCleaned, false);
      assert.deepEqual(discarded, []);
      assert.notEqual(saved?.delivery?.workspaceArchived, true);
      assert.equal(saved?.delivery?.cleanup, undefined);
    });
  }

  for (const enabled of [true, false]) {
    test(`preserves worktree with ${enabled ? "explicit opt-out" : "cleanup disabled"}`, async t => {
      const run = makeReadyRun();
      const { runner, paseo } = await createOfflineHarness(t, run, enabled);
      const result = await runner.acceptRun({
        runId: run.id, expectedRevision: run.revision, mode: "keep-branch",
        ...(enabled ? { cleanupWorktree: false } : {}),
      }, paseo);
      assert.equal(result.phase, "done");
      assert.equal(result.delivery?.worktreeCleaned, false);
      assert.equal(result.delivery?.cleanup, undefined);
    });
  }

  test("rejects cross-session, cross-workspace, missing-origin, and stale-revision accept without calling deliver", async (t) => {
    const run = makeReadyRun();
    const { runner, paseo, controlTool, deliverCalls, notifications } = await createOfflineHarness(t, run);

    const wrongAgent = await controlTool.execute(
      { runId: run.id, expectedRevision: run.revision, action: "accept" },
      makeToolContext(paseo, "sup-other", OWNER_WS),
    );
    assert.equal(wrongAgent.isError, true);
    assert.match(wrongAgent.text ?? "", /拒绝控制|不属于当前会话/);

    const wrongWs = await controlTool.execute(
      { runId: run.id, expectedRevision: run.revision, action: "accept" },
      makeToolContext(paseo, OWNER_AGENT, "ws-other"),
    );
    assert.equal(wrongWs.isError, true);
    assert.match(wrongWs.text ?? "", /拒绝控制|不属于当前会话/);

    const missingWs = await controlTool.execute(
      { runId: run.id, expectedRevision: run.revision, action: "accept" },
      makeToolContext(paseo, OWNER_AGENT, null),
    );
    assert.equal(missingWs.isError, true);
    assert.match(missingWs.text ?? "", /workspaceId/);

    const staleRev = await controlTool.execute(
      { runId: run.id, expectedRevision: run.revision - 1, action: "accept" },
      makeToolContext(paseo, OWNER_AGENT, OWNER_WS),
    );
    assert.equal(staleRev.isError, true);
    assert.match(staleRev.text ?? "", /v5.*v4|状态已变更/);

    assert.equal(deliverCalls.length, 0);
    assert.equal(notifications.length, 0);
    const persisted = await runner.getRun(run.id);
    assert.equal(persisted?.phase, "review");
    assert.equal(persisted?.status, "ready");
    assert.equal(persisted?.revision, run.revision);
  });

  test("accepts ready run via hook-injected factory_control with keep-branch only, configured cleanup without push, and rejects stale replay", async (t) => {
    const run = makeReadyRun();
    const { runner, store, paseo, statusTool, controlTool, deliverCalls, notifications } = await createOfflineHarness(t, run);
    const ownerCtx = makeToolContext(paseo);

    const statusRes = await statusTool.execute({ runId: run.id }, ownerCtx);
    assert.notEqual(statusRes.isError, true);
    const live = (JSON.parse(statusRes.text!) as { runs: Array<{ id: string; revision: number }> }).runs[0];
    assert.deepEqual({ id: live?.id, revision: live?.revision }, { id: run.id, revision: run.revision });

    const acceptRes = await controlTool.execute(
      { runId: run.id, expectedRevision: live.revision, action: "accept", feedback: "本地预览确认通过" },
      ownerCtx,
    );
    assert.notEqual(acceptRes.isError, true);
    const body = JSON.parse(acceptRes.text!) as Record<string, unknown>;
    assert.equal(body.ok, true);
    assert.equal(body.action, "accept");
    assert.equal(body.phase, "done");
    assert.equal(body.status, "done");
    assert.equal(body.prUrl, null);
    assert.ok(typeof body.revision === "number" && body.revision > run.revision);

    assert.deepEqual(deliverCalls, [
      { runId: run.id, mode: "keep-branch", cleanupWorktree: false, note: "本地预览确认通过", branch: "factory/conv-accept" },
    ]);

    const reloaded = (await store.load()).find((item) => item.id === run.id);
    assert.equal(reloaded?.phase, "done");
    assert.equal(reloaded?.status, "done");
    assert.equal(reloaded?.delivery?.mode, "keep-branch");
    assert.equal(reloaded?.delivery?.worktreeCleaned, true);
    assert.equal(reloaded?.delivery?.workspaceArchived, true);
    assert.equal(reloaded?.delivery?.cleanup?.localBranchRetained, true);
    assert.equal(reloaded?.delivery?.prUrl, null);
    assert.equal(reloaded?.prUrl, null);

    assert.equal(notifications.length, 1);
    assert.equal(notifications[0]?.agentId, OWNER_AGENT);
    assert.match(notifications[0]?.message ?? "", /\[软件工厂｜/);

    const replay = await controlTool.execute(
      { runId: run.id, expectedRevision: run.revision, action: "accept" },
      ownerCtx,
    );
    assert.equal(replay.isError, true);
    assert.equal(deliverCalls.length, 1);
    assert.equal((await runner.getRun(run.id))?.revision, reloaded?.revision);
  });
});

test("busy supervisor receives only the current notification when idle", { timeout: 3000 }, async (t) => {
  const run = makeReadyRun();
  const { setBusy, listeners, notifications, controlTool, paseo, runner } = await createOfflineHarness(t, run);
  setBusy(true);
  const result = await controlTool.execute(
    { runId: run.id, expectedRevision: run.revision, action: "accept" }, makeToolContext(paseo),
  );
  assert.notEqual(result.isError, true);
  assert.equal(notifications.length, 0);
  assert.equal(listeners.size, 1);
  setBusy(false);
  await runner.flushConversationNotifications();
  assert.equal(listeners.size, 0);
  assert.equal(notifications.length, 1);
  assert.match(notifications[0]!.message, /软件工厂｜完成/);
});

test("ops-local acceptance rejects a failed check even if the command exited successfully", async (t) => {
  const run = makeReadyRun();
  run.executionKind = "ops-local";
  run.checkRuns[0]!.failed = 1;
  const { runner, paseo, controlTool, deliverCalls } = await createOfflineHarness(t, run);
  const result = await controlTool.execute(
    { runId: run.id, expectedRevision: run.revision, action: "accept" },
    makeToolContext(paseo),
  );
  assert.equal(result.isError, true);
  assert.match(result.text ?? "", /failed 1, exit 0/);
  assert.deepEqual(deliverCalls, []);
  assert.equal((await runner.getRun(run.id))?.revision, run.revision);
});

test("ops-local acceptance without checks completes the report without cleanup", async (t) => {
  const run = makeReadyRun();
  run.executionKind = "ops-local";
  run.checkRuns = [];
  run.branch = null;
  run.worktreeIsolated = false;
  const { runner, paseo, controlTool, deliverCalls } = await createOfflineHarness(t, run);
  const result = await controlTool.execute(
    { runId: run.id, expectedRevision: run.revision, action: "accept" },
    makeToolContext(paseo),
  );
  assert.notEqual(result.isError, true, result.text);
  assert.equal(deliverCalls.length, 1);
  assert.equal(deliverCalls[0]?.mode, "complete-report");
  assert.equal(deliverCalls[0]?.cleanupWorktree, false);
  assert.equal((await runner.getRun(run.id))?.status, "done");
});

test("human supervisor can accept another session's ready run via crossSession=true with explicit acceptMode only on manual user turns", async (t) => {
  const run = makeReadyRun();
  run.originBotId = "bot-owner";
  const { runner, paseo, controlTool, deliverCalls } = await createOfflineHarness(t, run);
  let lastUserMessage = "[软件工厂｜待验收] runId=run-conv-accept-1";
  const supervisorPaseo = {
    ...paseo,
    agents: {
      ...(paseo.agents as unknown as Record<string, unknown>),
      ref(id: string) {
        const base = paseo.agents.ref(id) as unknown as Record<string, unknown>;
        return {
          ...base,
          timeline: {
            refetch: async () => ({
              entries: [{ item: { type: "user_message", text: lastUserMessage } }],
            }),
          },
        };
      },
    },
  } as unknown as typeof paseo;
  const supervisorCtx = makeToolContext(supervisorPaseo, "human-supervisor", "ws-supervisor");

  const withoutFlag = await controlTool.execute(
    { runId: run.id, expectedRevision: run.revision, action: "accept" },
    supervisorCtx,
  );
  assert.equal(withoutFlag.isError, true);

  const onAutoTurn = await controlTool.execute(
    { runId: run.id, expectedRevision: run.revision, action: "accept", crossSession: true },
    supervisorCtx,
  );
  assert.equal(onAutoTurn.isError, true);
  assert.match(onAutoTurn.text ?? "", /手动用户轮次/);

  const wrongActionForMode = await controlTool.execute(
    { runId: run.id, expectedRevision: run.revision, action: "pause", acceptMode: "push-pr", crossSession: true },
    supervisorCtx,
  );
  assert.equal(wrongActionForMode.isError, true);
  assert.equal(deliverCalls.length, 0);

  lastUserMessage = "帮我验收这个任务并推 PR";
  const blockedByStopAt = await controlTool.execute(
    {
      runId: run.id,
      expectedRevision: run.revision,
      action: "accept",
      acceptMode: "push-pr",
      crossSession: true,
    },
    supervisorCtx,
  );
  assert.equal(blockedByStopAt.isError, true);
  assert.match(blockedByStopAt.text ?? "", /stopAt=preview/);
  assert.equal(deliverCalls.length, 0);

  const accepted = await controlTool.execute(
    {
      runId: run.id,
      expectedRevision: run.revision,
      action: "accept",
      crossSession: true,
    },
    supervisorCtx,
  );
  assert.notEqual(accepted.isError, true, accepted.text);
  assert.equal(deliverCalls.length, 1);
  assert.equal(deliverCalls[0]?.mode, "keep-branch");
  assert.equal(deliverCalls[0]?.cleanupWorktree, false);
  assert.equal((await runner.getRun(run.id))?.status, "done");

  const prRun = makeReadyRun();
  prRun.id = "run-conv-accept-pr";
  prRun.originBotId = "bot-owner";
  prRun.stopAt = "pr";
  const prHarness = await createOfflineHarness(t, prRun);
  const prSupervisorPaseo = {
    ...prHarness.paseo,
    agents: {
      ...(prHarness.paseo.agents as unknown as Record<string, unknown>),
      ref(id: string) {
        const base = prHarness.paseo.agents.ref(id) as unknown as Record<string, unknown>;
        return {
          ...base,
          timeline: {
            refetch: async () => ({
              entries: [{ item: { type: "user_message", text: "验收并推 PR" } }],
            }),
          },
        };
      },
    },
  } as unknown as typeof paseo;
  const acceptedPr = await prHarness.controlTool.execute(
    {
      runId: prRun.id,
      expectedRevision: prRun.revision,
      action: "accept",
      acceptMode: "push-pr",
      crossSession: true,
    },
    makeToolContext(prSupervisorPaseo, "human-supervisor", "ws-supervisor"),
  );
  assert.notEqual(acceptedPr.isError, true, acceptedPr.text);
  assert.equal(prHarness.deliverCalls.length, 1);
  assert.equal(prHarness.deliverCalls[0]?.mode, "push-pr");
});
