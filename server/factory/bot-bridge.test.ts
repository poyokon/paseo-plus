import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import type { AgentToolContext } from "@getpaseo/plugin/server";
import type { BotRecord } from "../../shared/bots";
import { registerLocalTs } from "../../test-support/local-ts.mjs";

const loader = registerLocalTs();
after(() => loader.deregister());
const { botRecordSchema } = await import("../../shared/bots");
const { DEFAULT_FACTORY_SETTINGS, FactoryRunSchema } = await import("../../shared/factory");
const { BotService } = await import("../bots/service");
const { BotStore } = await import("../bots/store");
const { createBotAutonomy } = await import("../bots/autonomy");
const { FactoryRunner } = await import("./runner");
const { FactoryStore } = await import("./store");
const { createFactoryTools } = await import("./tools");
const { ConversationNotificationQueue, createFileConversationNotificationStorage,
  CONVERSATION_NOTIFICATION_REPORT_ONLY_FOOTER } = await import("./conversation-notifications");

const now = () => "2026-12-18T10:00:00.000Z";
const draft = botRecordSchema.parse({
  id: "bot", name: "Bot", roleTitle: "", avatar: { kind: "icon", value: "Bot", accent: "#aabbcc" },
  scope: { mode: "home_only", projectIds: [] }, persona: { systemPrompt: "", tone: "" },
  runtime: { provider: "codex", model: "demo" }, createdAt: now(), updatedAt: now(),
});

function makeRun(id: string, originAgentId: string, done = false) {
  return FactoryRunSchema.parse({
    id, originAgentId, originWorkspaceId: "ws-" + originAgentId, stopAt: "preview", revision: 1,
    projectId: "project", projectName: "Project", workspaceId: "run-workspace", workspaceName: "Worktree",
    cwd: "/tmp/fixture", title: id, requirement: id,
    phase: done ? "done" : "prepare", status: done ? "done" : "needs_input", createdAt: now(), updatedAt: now(),
  });
}

test("adopt claims only unowned open runs, and handoff rebinds controls and pending notifications", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "bot-factory-"));
  const store = new FactoryStore(join(dir, "runs.json"));
  const botStore = new BotStore(join(dir, "bots.json"), dir);
  const storage = createFileConversationNotificationStorage(join(dir, "notifications.json"));
  const botRun = makeRun("bot-run", "old");
  const legacy = makeRun("legacy-run", "human");
  await store.save([botRun, legacy, makeRun("completed", "old", true),
    { ...makeRun("other-owner", "old"), originBotId: "other" }]);
  const queue = new ConversationNotificationQueue({ storage, now, send: async () => "deferred" });
  for (const run of [botRun, legacy]) {
    await queue.enqueue({ originAgentId: run.originAgentId!, runId: run.id, revision: run.revision, event: "needs_decision" },
      { deliverNow: false });
  }
  await queue.close();

  const autonomy = createBotAutonomy();
  const bots = {
    autonomy,
    resolveActiveAgentForBot: async (id: string) => (await botStore.read()).find((bot) => bot.id === id),
    resolveBotForAgent: async (id: string) => (await botStore.read()).find((bot) => bot.activeAgentId === id),
  };
  const runner = new FactoryRunner({ store, now, bots, conversationNotificationStorage: storage,
    settings: async () => DEFAULT_FACTORY_SETTINGS });
  t.after(async () => { await runner.close(); await rm(dir, { recursive: true, force: true }); });
  const service = new BotService(botStore, { claimFactoryRuns: (agent, bot) => runner.claimFactoryRuns(agent, bot) });
  const sent: Array<{ id: string; message: string; marked?: string }> = [];
  const oldMetadata: Record<string, unknown> = {};
  const paseo = {
    agents: { ref: (id: string) => ({
      refresh: async () => ({ agent: { id, status: "idle", workspaceId: "ws-" + id, metadata: id === "old" ? oldMetadata : {} } }),
      setMetadata: async (patch: object) => Object.assign(oldMetadata, patch),
      send: async (message: string) => { sent.push({ id, message, marked: autonomy.getAutomatedTurn(id)?.botId }); },
    }) },
    workspaces: { ref: (id: string) => ({ refresh: async () => ({ id, projectId: "project" }) }) },
  } as unknown as AgentToolContext["paseo"];

  const { bot } = await service.adopt({
    draft: { ...draft, scope: { mode: "selected_projects", projectIds: ["project"] } },
    agentId: "old",
    reloadNow: false,
  }, paseo);
  const runs = await runner.getToolHandlers().autopilot!.onGetStatus();
  assert.equal(runs.find(({ id }) => id === "bot-run")?.originBotId, bot.id);
  assert.equal(runs.find(({ id }) => id === "completed")?.originBotId, null);
  assert.equal(runs.find(({ id }) => id === "other-owner")?.originBotId, "other");
  await botStore.transaction(([record]) => { record.activeAgentId = "new"; record.activeWorkspaceId = "ws-new"; });

  const control = { runId: botRun.id, action: "retry", expectedRevision: 99 } as const;
  await assert.rejects(runner.handleConversationAction({ ...control, originAgentId: "old", originWorkspaceId: "ws-old" }, paseo),
    /当前活跃线程/);
  await assert.rejects(runner.handleConversationAction({ ...control, originAgentId: "new", originWorkspaceId: "ws-new" }, paseo),
    /任务状态已变更/);

  await runner.flushConversationNotifications(paseo);
  assert.deepEqual(sent.map(({ id }) => id).sort(), ["human", "new"]);
  const rebound = sent.find(({ id }) => id === "new")!;
  assert.match(rebound.message, /factory_control_retry/);
  assert.equal(rebound.marked, bot.id);
  const human = sent.find(({ id }) => id === "human")!;
  assert.ok(human.message.endsWith(CONVERSATION_NOTIFICATION_REPORT_ONLY_FOOTER));
  assert.equal(human.marked, undefined);
});

test("launch passes Bot origin into the run and automation blocks all external entry points", async () => {
  const bot: BotRecord = { ...draft, activeAgentId: "lead", activeWorkspaceId: "ws-lead" };
  const autonomy = createBotAutonomy();
  const runner = new FactoryRunner({ settings: async () => DEFAULT_FACTORY_SETTINGS });
  const handlers = runner.getToolHandlers();
  const launchCalls: Array<string | undefined> = [];
  handlers.bots = {
    autonomy, resolveBotForAgent: async () => bot, resolveActiveAgentForBot: async () => bot,
  };
  handlers.autopilot!.onLaunchAutopilot = async (input) => {
    launchCalls.push(input.originBotId);
    return { ...makeRun("new-run", input.sourceAgentId), originBotId: input.originBotId ?? null };
  };
  const tools = createFactoryTools(handlers).autopilotTools;
  const context = { agent: { id: "lead", workspaceId: "ws-lead" } } as AgentToolContext;
  const invoke = (tool: string, input: unknown) => tools.find(({ name }) => name === tool)!.execute(input, context);
  const launch = { title: "Build", requirement: "Build", planSummary: "Plan", steps: ["Work"], acceptance: ["Check"] };
  autonomy.markAutomatedTurn("lead", { botId: bot.id, messageId: "notice" });
  for (const input of [launch, { ...launch, stopAt: "pr" }, { ...launch, stopAt: "merge" },
    { ...launch, stopAt: "preview", autoMergePr: true }]) {
    assert.equal((await invoke("factory_launch_autopilot", input)).isError, true);
  }
  assert.equal((await invoke("factory_deploy_staging", { runId: "new-run" })).isError, true);
  assert.equal((await invoke("factory_archive_runs", { runIds: ["new-run"] })).isError, true);
  assert.equal((await invoke("factory_control", { runId: "new-run", expectedRevision: 1, action: "accept" })).isError, true);
  assert.deepEqual(launchCalls, []);
  assert.equal((await invoke("factory_launch_autopilot", { ...launch, stopAt: "preview" })).isError, undefined);
  assert.deepEqual(launchCalls, [bot.id]);
});

test("scheduled inspection turns block factory write tools even in autonomous and custom modes", async () => {
  const expected = "定时巡检轮次仅允许只读查询，禁止发起或变更工厂任务。";
  for (const mode of ["internal_autonomous", "custom"] as const) {
    const bot: BotRecord = {
      ...draft,
      activeAgentId: "lead",
      activeWorkspaceId: "ws-lead",
      autonomy: { ...draft.autonomy, mode },
    };
    const autonomy = createBotAutonomy();
    const runner = new FactoryRunner({ settings: async () => DEFAULT_FACTORY_SETTINGS });
    const handlers = runner.getToolHandlers();
    let launches = 0;
    let controls = 0;
    handlers.bots = {
      autonomy, resolveBotForAgent: async () => bot, resolveActiveAgentForBot: async () => bot,
    };
    handlers.autopilot!.onLaunchAutopilot = async (input) => {
      launches++;
      return makeRun("new-run", input.sourceAgentId);
    };
    handlers.autopilot!.onConversationAction = async () => {
      controls++;
      return { ok: true, message: "ok" } as never;
    };
    handlers.autopilot!.onGetStatus = async () => [];
    handlers.autopilot!.onListDockerEnvs = async () => [];
    const tools = createFactoryTools(handlers).autopilotTools;
    const context = { agent: { id: "lead", workspaceId: "ws-lead" } } as AgentToolContext;
    const invoke = (tool: string, input: unknown) => tools.find(({ name }) => name === tool)!.execute(input, context);
    const launch = { title: "Build", requirement: "Build", planSummary: "Plan", steps: ["Work"], acceptance: ["Check"], stopAt: "preview" };
    autonomy.markAutomatedTurn("lead", { botId: bot.id, messageId: "schedule-msg", kind: "schedule" });

    const launchRes = await invoke("factory_launch_autopilot", launch);
    assert.equal(launchRes.isError, true);
    assert.equal(launchRes.text, expected);
    for (const action of ["retry", "resume", "change", "pause", "stop", "approve", "accept"]) {
      const res = await invoke("factory_control", { runId: "new-run", expectedRevision: 1, action });
      assert.equal(res.isError, true);
      assert.equal(res.text, expected);
    }
    assert.equal((await invoke("factory_deploy_staging", { runId: "new-run" })).isError, true);
    assert.equal((await invoke("factory_archive_runs", { runIds: ["new-run"] })).isError, true);
    assert.equal(launches, 0);
    assert.equal(controls, 0);

    assert.equal((await invoke("factory_autopilot_status", {})).isError, undefined);
    assert.equal((await invoke("factory_list_docker_envs", {})).isError, undefined);
  }
});
