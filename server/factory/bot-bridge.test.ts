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
const { BOT_ID_METADATA_KEY, botRecordSchema } = await import("../../shared/bots");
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
  const context = {
    agent: { id: "lead", workspaceId: "ws-lead" },
    paseo: { workspaces: { ref: (id: string) => ({ refresh: async () => ({ id, projectId: "project", metadata: { [BOT_ID_METADATA_KEY]: bot.id } }) }) } },
  } as unknown as AgentToolContext;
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

test("factory_launch_autopilot enforces Bot project scope across manual, automated, group, and workspace targets", async () => {
  const denied = "目标项目不在当前 Bot 的允许范围内，无法发起工厂任务。";
  const baseLaunch = { title: "Build", requirement: "Build", planSummary: "Plan", steps: ["Work"], acceptance: ["Check"] };
  const projectGroups = [
    { id: "grp-ok", name: "OK", description: "", previewEnvId: null, stagingEnvId: null, notes: "", members: [
      { projectId: "proj-a", alias: "a", role: "service" as const, order: 0, envTemplates: {} },
    ] },
    { id: "grp-mixed", name: "Mixed", description: "", previewEnvId: null, stagingEnvId: null, notes: "", members: [
      { projectId: "proj-a", alias: "a", role: "service" as const, order: 0, envTemplates: {} },
      { projectId: "proj-b", alias: "b", role: "frontend" as const, order: 1, envTemplates: {} },
    ] },
  ];

  function setup(options: {
    bot?: BotRecord;
    activeAgent?: boolean;
    agentMetadata?: Record<string, unknown>;
    workspace?: { id: string; projectId?: string | null; metadata?: Record<string, unknown> } | null | "throw" | "omit";
    includeProjectGroups?: boolean;
    automated?: boolean;
  }) {
    const autonomy = createBotAutonomy();
    const runner = new FactoryRunner({ settings: async () => DEFAULT_FACTORY_SETTINGS });
    const handlers = runner.getToolHandlers();
    const launches: Array<string | undefined> = [];
    if (options.bot) {
      const record = options.bot;
      handlers.bots = {
        autonomy,
        resolveBotForAgent: async (id) => (options.activeAgent === false ? undefined : id === "lead" ? record : undefined),
        resolveActiveAgentForBot: async (id) => (id === record.id && record.activeAgentId ? record : undefined),
      };
      if (options.automated) autonomy.markAutomatedTurn("lead", { botId: record.id, messageId: "notice" });
    }
    handlers.autopilot!.onLaunchAutopilot = async (input) => {
      launches.push(input.originBotId);
      return makeRun("new-run", input.sourceAgentId);
    };
    handlers.autopilot!.onListProjectGroups = options.includeProjectGroups === false ? undefined : async () => projectGroups;
    const tool = createFactoryTools(handlers).autopilotTools.find(({ name }) => name === "factory_launch_autopilot")!;
    const paseo = options.workspace === "omit"
      ? undefined
      : {
          workspaces: {
            ref: () => ({
              refresh: async () => {
                if (options.workspace === "throw") throw new Error("boom");
                return options.workspace ?? null;
              },
            }),
          },
        };
    const context = {
      agent: { id: "lead", workspaceId: "ws-lead", ...(options.agentMetadata ? { metadata: options.agentMetadata } : {}) },
      ...(paseo ? { paseo } : {}),
    } as unknown as AgentToolContext;
    return { run: (input: Record<string, unknown>) => tool.execute({ ...baseLaunch, ...input }, context), launches };
  }

  const selectedBot: BotRecord = {
    ...draft, activeAgentId: "lead", activeWorkspaceId: "ws-lead",
    scope: { mode: "selected_projects", projectIds: ["proj-a"] },
  };
  for (const automated of [false, true]) {
    const h = setup({ bot: selectedBot, automated, workspace: "omit" });
    assert.equal((await h.run({ stopAt: "preview", projectIds: ["proj-a"] })).isError, undefined);
    const badSingle = await h.run({ stopAt: "preview", projectIds: ["proj-b"] });
    assert.equal(badSingle.isError, true);
    assert.equal(badSingle.text, denied);
    const badMixed = await h.run({ stopAt: "preview", projectIds: ["proj-a", "proj-b"] });
    assert.equal(badMixed.isError, true);
    assert.equal(badMixed.text, denied);
    assert.equal(h.launches.length, 1);
  }

  const groupHost = setup({ bot: selectedBot, workspace: "omit" });
  assert.equal((await groupHost.run({ projectGroupId: "grp-ok" })).isError, undefined);
  const mixedGroup = await groupHost.run({ projectGroupId: "grp-mixed" });
  assert.equal(mixedGroup.isError, true);
  assert.equal(mixedGroup.text, denied);
  const comboBad = await groupHost.run({ projectGroupId: "grp-ok", projectIds: ["proj-b"] });
  assert.equal(comboBad.isError, true);
  assert.equal(comboBad.text, denied);
  const missingGroup = await groupHost.run({ projectGroupId: "grp-missing" });
  assert.equal(missingGroup.isError, true);
  assert.equal(missingGroup.text, "未找到项目组合：grp-missing");
  assert.equal(groupHost.launches.length, 1);

  const noGroupHandler = setup({ bot: selectedBot, includeProjectGroups: false, workspace: "omit" });
  assert.equal((await noGroupHandler.run({ projectGroupId: "grp-ok" })).isError, true);
  assert.equal(noGroupHandler.launches.length, 0);

  assert.equal((await setup({ bot: selectedBot, workspace: { id: "ws-lead", projectId: "proj-a" } }).run({})).isError, undefined);
  assert.equal((await setup({ bot: selectedBot, workspace: { id: "ws-lead", projectId: "outside", metadata: { [BOT_ID_METADATA_KEY]: selectedBot.id } } }).run({})).isError, undefined);
  const badWs = setup({ bot: selectedBot, workspace: { id: "ws-lead", projectId: "proj-b" } });
  const badWsRes = await badWs.run({});
  assert.equal(badWsRes.isError, true);
  assert.equal(badWsRes.text, denied);
  assert.equal(badWs.launches.length, 0);
  for (const workspace of [null, "throw", "omit", { id: "ws-other", projectId: "proj-a" }] as const) {
    const h = setup({ bot: selectedBot, workspace });
    assert.equal((await h.run({})).isError, true);
    assert.equal(h.launches.length, 0);
  }

  const homeBot: BotRecord = { ...draft, activeAgentId: "lead", activeWorkspaceId: "ws-lead", scope: { mode: "home_only", projectIds: ["proj-a"] } };
  const homeExt = setup({ bot: homeBot, workspace: { id: "ws-lead", projectId: "proj-a", metadata: { [BOT_ID_METADATA_KEY]: homeBot.id } } });
  const homeById = await homeExt.run({ projectIds: ["proj-a"] });
  assert.equal(homeById.isError, true);
  assert.equal(homeById.text, denied);
  const homeByGroup = await homeExt.run({ projectGroupId: "grp-ok" });
  assert.equal(homeByGroup.isError, true);
  assert.equal(homeByGroup.text, denied);
  assert.equal((await homeExt.run({})).isError, undefined);
  assert.equal(homeExt.launches.length, 1);
  const homeUnowned = setup({ bot: homeBot, workspace: { id: "ws-lead", projectId: "proj-a" } });
  const homeUnownedRes = await homeUnowned.run({});
  assert.equal(homeUnownedRes.isError, true);
  assert.equal(homeUnownedRes.text, denied);
  assert.equal(homeUnowned.launches.length, 0);

  const allBot: BotRecord = { ...draft, activeAgentId: "lead", activeWorkspaceId: "ws-lead", scope: { mode: "all_projects", projectIds: [] } };
  const allHost = setup({ bot: allBot, workspace: "omit" });
  assert.equal((await allHost.run({ projectIds: ["any-proj"] })).isError, undefined);
  assert.equal((await allHost.run({})).isError, undefined);
  assert.equal(allHost.launches.length, 2);

  const humanHost = setup({ workspace: "omit" });
  assert.equal((await humanHost.run({ projectIds: ["any-proj"] })).isError, undefined);
  assert.equal((await humanHost.run({})).isError, undefined);
  assert.equal(humanHost.launches.length, 2);

  const handedOffBot: BotRecord = {
    ...selectedBot,
    activeAgentId: "new-lead",
    threads: [{ agentId: "lead", workspaceId: "ws-lead", createdAt: now() }],
  };
  const inactiveHost = setup({
    bot: handedOffBot,
    activeAgent: false,
    agentMetadata: { [BOT_ID_METADATA_KEY]: handedOffBot.id },
    workspace: "omit",
  });
  const inactiveBad = await inactiveHost.run({ projectIds: ["proj-b"] });
  assert.equal(inactiveBad.isError, true);
  assert.equal(inactiveBad.text, denied);
  assert.equal((await inactiveHost.run({ projectIds: ["proj-a"] })).isError, undefined);
  assert.deepEqual(inactiveHost.launches, [undefined]);

  const ownerDenied = "无法确认当前 Bot 会话的归属或项目范围，请通过该 Bot 的最新会话重试。";
  const unresolvedCases: Array<[BotRecord, Record<string, unknown>]> = [
    [{ ...selectedBot, activeAgentId: null, threads: [{ agentId: "lead", workspaceId: "ws-lead", createdAt: now() }] }, { [BOT_ID_METADATA_KEY]: selectedBot.id }],
    [handedOffBot, { [BOT_ID_METADATA_KEY]: "deleted-bot" }],
    [{ ...selectedBot, activeAgentId: "new-lead", threads: [{ agentId: "other-thread", workspaceId: "ws-other", createdAt: now() }] }, { [BOT_ID_METADATA_KEY]: selectedBot.id }],
  ];
  for (const [record, metadata] of unresolvedCases) {
    const h = setup({ bot: record, activeAgent: false, agentMetadata: metadata, workspace: "omit" });
    const res = await h.run({ projectIds: ["proj-a"] });
    assert.equal(res.isError, true);
    assert.equal(res.text, ownerDenied);
    assert.equal(h.launches.length, 0);
  }
});

test("runner re-enforces Bot project scope when a project group expands after tool pre-check (TOCTOU)", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "bot-factory-toctou-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const denied = "目标项目不在当前 Bot 的允许范围内，无法发起工厂任务。";
  const selectedBot: BotRecord = {
    ...draft,
    activeAgentId: "lead",
    activeWorkspaceId: "ws-lead",
    scope: { mode: "selected_projects", projectIds: ["proj-a"] },
  };
  const initialSettings = {
    ...DEFAULT_FACTORY_SETTINGS,
    projectGroups: [{
      id: "grp-race", name: "Race", description: "", previewEnvId: null, stagingEnvId: null, notes: "",
      members: [{ projectId: "proj-a", alias: "a", role: "service" as const, order: 0, envTemplates: {} }],
    }],
  };
  const expandedSettings = {
    ...DEFAULT_FACTORY_SETTINGS,
    projectGroups: [{
      id: "grp-race", name: "Race", description: "", previewEnvId: null, stagingEnvId: null, notes: "",
      members: [
        { projectId: "proj-a", alias: "a", role: "service" as const, order: 0, envTemplates: {} },
        { projectId: "proj-b", alias: "b", role: "frontend" as const, order: 1, envTemplates: {} },
      ],
    }],
  };
  let probed = 0;
  const autonomy = createBotAutonomy();
  const bots = {
    autonomy,
    resolveBotForAgent: async (id: string) => (id === "lead" ? selectedBot : undefined),
    resolveActiveAgentForBot: async (id: string) => (id === selectedBot.id ? selectedBot : undefined),
  };
  const runner = new FactoryRunner({
    store: new FactoryStore(join(dir, "runs.json")),
    bots,
    settings: async () => initialSettings,
    probeTarget: async () => {
      probed++;
      throw new Error("should not probe out-of-scope target");
    },
  });
  const handlers = runner.getToolHandlers();
  const origList = handlers.autopilot!.onListProjectGroups!;
  handlers.autopilot!.onListProjectGroups = async () => {
    const groups = await origList();
    runner.updateSettings(expandedSettings);
    return groups;
  };
  const tool = createFactoryTools(handlers).autopilotTools.find(({ name }) => name === "factory_launch_autopilot")!;
  const context = {
    agent: { id: "lead", workspaceId: "ws-lead", metadata: { [BOT_ID_METADATA_KEY]: selectedBot.id } },
    paseo: {},
  } as unknown as AgentToolContext;
  const res = await tool.execute(
    { title: "Build", requirement: "Build", planSummary: "Plan", steps: ["Work"], acceptance: ["Check"], projectGroupId: "grp-race" },
    context,
  );
  assert.equal(res.isError, true);
  assert.equal(res.text, denied);
  assert.equal(probed, 0);
  assert.equal((await runner.getToolHandlers().autopilot!.onGetStatus()).length, 0);

  runner.updateSettings(initialSettings);
  let disappear = false;
  bots.resolveActiveAgentForBot = async (id: string) => {
    if (disappear) return undefined;
    return id === selectedBot.id ? selectedBot : undefined;
  };
  const vanishedHandlers = runner.getToolHandlers();
  const origLaunch = vanishedHandlers.autopilot!.onLaunchAutopilot;
  vanishedHandlers.autopilot!.onLaunchAutopilot = async (params, paseo) => {
    disappear = true;
    return origLaunch(params, paseo);
  };
  const vanishedTool = createFactoryTools(vanishedHandlers).autopilotTools.find(({ name }) => name === "factory_launch_autopilot")!;
  const vanishedRes = await vanishedTool.execute(
    { title: "Build", requirement: "Build", planSummary: "Plan", steps: ["Work"], acceptance: ["Check"], projectGroupId: "grp-race" },
    context,
  );
  assert.equal(vanishedRes.isError, true);
  assert.equal(vanishedRes.text, "无法确认当前 Bot 会话的归属或项目范围，请通过该 Bot 的最新会话重试。");
  assert.equal(probed, 0);
  await runner.close();
});
