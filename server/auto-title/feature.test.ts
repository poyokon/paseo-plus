import assert from "node:assert/strict";
import { createServer } from "node:http";
import { registerHooks } from "node:module";
import { after, test } from "node:test";
import type { PluginHandlerContext, PluginServerContext } from "@getpaseo/plugin/server";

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
const { hookIdentity } = await import("../../test-support/plugin-context");
after(() => {
  loader.deregister();
});

const {
  AUTO_TITLE_DONE_METADATA_KEY,
  AUTO_TITLE_PENDING_KEY,
  AUTO_TITLE_EXPLICIT_METADATA_KEY,
  DEFAULT_AUTO_TITLE_SETTINGS,
  readPaseoTitlePromptRpc,
  renameAgentTitleRpc,
} = await import("../../shared/auto-title");
const { BOT_BACKGROUND_METADATA_KEY, BOT_ID_METADATA_KEY, BOT_TOPIC_WORKSPACE_METADATA_KEY } = await import("../../shared/bots");
const { DEFAULT_NEXT_PROMPT_SETTINGS } = await import("../../shared/next-prompt");
const {
  buildPaseoAutoTitleInstruction,
  generateAutoAgentTitle,
  parseAutoTitleResponse,
  parseFreeAutoTitleResponse,
  parsePaseoMetadataInstructionsJson,
} = await import("./namer");
const { registerAutoTitle } = await import("./feature");

type HookMap = Map<string, (payload: unknown, ctx: PluginHandlerContext) => Promise<unknown>>;
type RpcMap = Map<string, (input: unknown, ctx: PluginHandlerContext) => Promise<unknown>>;

function createHarness(initialSettings = DEFAULT_AUTO_TITLE_SETTINGS) {
  const hooks: HookMap = new Map();
  const rpcs: RpcMap = new Map();
  let currentSettings = initialSettings;

  const server = {
    registerSettings() {
      return {
        read: async () => ({ status: "ready" as const, revision: "1", values: currentSettings }),
        subscribe: () => () => {},
      };
    },
    addHook(name: string, handler: (payload: unknown, ctx: PluginHandlerContext) => Promise<unknown>) {
      hooks.set(name, handler);
      return () => {
        hooks.delete(name);
      };
    },
    handle(contract: { name: string }, handler: (input: unknown, ctx: PluginHandlerContext) => Promise<unknown>) {
      rpcs.set(contract.name, handler);
    },
  } as unknown as PluginServerContext;

  return {
    server,
    hooks,
    rpcs,
    setSettings(next: typeof DEFAULT_AUTO_TITLE_SETTINGS) {
      currentSettings = next;
    },
  };
}

function createFakePaseo(config: {
  agent: {
    id: string;
    title: string | null;
    status?: string;
    background?: boolean;
    internal?: boolean;
    parentAgentId?: string | null;
    archivedAt?: string | null;
    labels?: Record<string, string>;
    metadata?: Record<string, unknown>;
  };
  userText: string;
  assistantText?: string;
  turnId?: string;
  onRefresh?: () => { title: string | null; metadata?: Record<string, unknown> };
  onWorkspaceTitle?: (title: string) => void;
  onSetMetadata?: (patch: Record<string, unknown>) => void;
  workspace?: { id: string; background?: boolean; metadata?: Record<string, unknown> } | null;
  listedAgents?: Array<{ id: string; workspaceId: string; archivedAt?: string | null }>;
}) {
  const turnId = config.turnId ?? "turn-1";
  const agentSnapshot = {
    id: config.agent.id,
    workspaceId: "ws-1",
    title: config.agent.title,
    status: config.agent.status ?? "idle",
    background: config.agent.background ?? false,
    internal: config.agent.internal ?? false,
    parentAgentId: config.agent.parentAgentId ?? null,
    archivedAt: config.agent.archivedAt ?? null,
    labels: config.agent.labels ?? {},
    metadata: config.agent.metadata ?? {},
    activeTurn: null,
  };
  const entries = [
    { turnId, item: { type: "user_message", text: config.userText } },
    ...(config.assistantText !== undefined
      ? [{ turnId, item: { type: "assistant_message", text: config.assistantText } }]
      : []),
  ];

  const paseo = {
    agents: {
      ...(config.listedAgents ? {
        async list() {
          return {
            entries: config.listedAgents!.map((agent) => ({ agent })),
            pageInfo: { hasMore: false, nextCursor: null },
          };
        },
      } : {}),
      ref() {
        return {
          timeline: {
            async refetch() {
              return {
                agent: agentSnapshot,
                entries,
                hasOlder: false,
                startCursor: null,
                epoch: "ep-1",
              };
            },
          },
          async refresh() {
            const override = config.onRefresh?.();
            return {
              agent: {
                ...agentSnapshot,
                ...(override ?? {}),
              },
            };
          },
          async setMetadata(patch: Record<string, unknown>) {
            config.onSetMetadata?.(patch);
            agentSnapshot.metadata = { ...agentSnapshot.metadata, ...patch };
          },
        };
      },
    },
    ...(config.workspace !== undefined ? {
      workspaces: {
        ref() {
          return {
            async refresh() {
              return config.workspace;
            },
            async setTitle(title: string) { config.onWorkspaceTitle?.(title); },
          };
        },
      },
    } : {}),
  } as unknown as PluginHandlerContext["paseo"];

  return {
    ...hookIdentity,
    paseo,
    signal: new AbortController().signal,
  };
}

async function waitTick(ms = 40): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

test("parseAutoTitleResponse extracts fenced JSON and redacts embedded credentials", () => {
  const raw = '```json\n{"type":"排查","topic":"修复 sk-secret1234567890abcd 接口鉴权。"}\n```';
  const formatted = parseAutoTitleResponse(raw, DEFAULT_AUTO_TITLE_SETTINGS, "my-api-secret");
  assert.ok(formatted);
  assert.equal(formatted.startsWith("排查｜"), true);
  assert.equal(formatted.includes("sk-secret1234567890abcd"), false);
});

test("agent.create.before marks explicit titles and skips unnamed agents", async () => {
  const harness = createHarness();
  const cleanup = registerAutoTitle(harness.server, { debounceMs: 5 });
  try {
    const before = harness.hooks.get("agent.create.before")!;
    const unnamed = await before(
      { request: { config: { provider: "codex/gpt-5", cwd: "/tmp" }, metadata: {}, workspaceId: "ws-1" } },
      {} as PluginHandlerContext,
    );
    assert.equal(unnamed, undefined);

    const explicit = (await before(
      {
        request: {
          config: { provider: "codex/gpt-5", cwd: "/tmp", title: "工厂｜编码·测试" },
          metadata: { existing: 1 },
          workspaceId: "ws-1",
        },
      },
      {} as PluginHandlerContext,
    )) as { metadata: Record<string, unknown> };
    assert.equal(explicit.metadata[AUTO_TITLE_EXPLICIT_METADATA_KEY], true);
    assert.equal(explicit.metadata.existing, 1);
  } finally {
    await cleanup();
  }
});

test("agent.turn.after auto-names unformatted first-turn sessions once and marks metadata", async () => {
  const harness = createHarness();
  const applied: Array<{ agentId: string; title: string }> = [];
  const metadataPatches: Array<Record<string, unknown>> = [];
  let generateCount = 0;

  const cleanup = registerAutoTitle(harness.server, {
    debounceMs: 5,
    readPaseoInstructions: async () => null,
    async generateTitle() {
      generateCount += 1;
      return "开发｜会话自动命名";
    },
    async applyTitle(agentId, title) {
      applied.push({ agentId, title });
    },
  });

  try {
    const turnAfter = harness.hooks.get("agent.turn.after")!;
    const ctx = createFakePaseo({
      agent: {
        id: "ag-normal-1",
        title: "帮我给平时创建的agent会话名加一个格式...",
      },
      userText: "帮我给平时创建的agent会话名加一个格式，现在都是一句话",
      assistantText: "好的，我来帮你设计并实现。",
      onSetMetadata: (patch) => metadataPatches.push(patch),
    });

    await turnAfter(
      {
        agent: { id: "ag-normal-1", workspaceId: "ws-1", parentAgentId: null, background: false, metadata: {} },
        turnId: "turn-1",
        outcome: { kind: "completed" },
      },
      ctx,
    );
    await waitTick();

    assert.deepEqual(applied, [{ agentId: "ag-normal-1", title: "开发｜会话自动命名" }]);
    assert.deepEqual(metadataPatches, [{ [AUTO_TITLE_DONE_METADATA_KEY]: "开发｜会话自动命名" }]);
    assert.equal(generateCount, 1);

    await turnAfter(
      {
        agent: {
          id: "ag-normal-1",
          workspaceId: "ws-1",
          parentAgentId: null,
          background: false,
          metadata: { [AUTO_TITLE_DONE_METADATA_KEY]: "开发｜会话自动命名" },
        },
        turnId: "turn-2",
        outcome: { kind: "completed" },
      },
      ctx,
    );
    await waitTick();
    assert.equal(generateCount, 1);
  } finally {
    await cleanup();
  }
});

test("agent.turn.after skips factory/subagent/manual titles and aborts if renamed during inference", async () => {
  const harness = createHarness();
  const applied: Array<{ agentId: string; title: string }> = [];

  const cleanup = registerAutoTitle(harness.server, {
    debounceMs: 5,
    readPaseoInstructions: async () => null,
    async generateTitle() {
      return "排查｜不应该覆盖";
    },
    async applyTitle(agentId, title) {
      applied.push({ agentId, title });
    },
  });

  try {
    const turnAfter = harness.hooks.get("agent.turn.after")!;

    await turnAfter(
      {
        agent: { id: "ag-factory", workspaceId: "ws-1", parentAgentId: null, background: false, metadata: {} },
        turnId: "turn-1",
        outcome: { kind: "completed" },
      },
      createFakePaseo({
        agent: { id: "ag-factory", title: null, labels: { "paseo-plus.factory-run": "run-1" } },
        userText: "执行任务",
        assistantText: "已完成",
      }),
    );

    await turnAfter(
      {
        agent: { id: "ag-manual", workspaceId: "ws-1", parentAgentId: null, background: false, metadata: {} },
        turnId: "turn-1",
        outcome: { kind: "completed" },
      },
      createFakePaseo({
        agent: { id: "ag-manual", title: "手工起的标题" },
        userText: "原始用户消息",
        assistantText: "回复内容",
      }),
    );

    await turnAfter(
      {
        agent: { id: "ag-race", workspaceId: "ws-1", parentAgentId: null, background: false, metadata: {} },
        turnId: "turn-1",
        outcome: { kind: "completed" },
      },
      createFakePaseo({
        agent: { id: "ag-race", title: "原始用户消息" },
        userText: "原始用户消息",
        assistantText: "回复内容",
        onRefresh: () => ({ title: "用户在推理期间手动改了名" }),
      }),
    );

    await waitTick();
    assert.deepEqual(applied, []);
  } finally {
    await cleanup();
  }
});

test("agent.turn.after skips excluded labels and internal agents pre-timer without scheduling IPC", async () => {
  let settingsReads = 0;
  let timelineRefetches = 0;
  const hooks: HookMap = new Map();
  const server = {
    registerSettings() {
      return {
        read: async () => {
          settingsReads += 1;
          return { status: "ready" as const, revision: "1", values: DEFAULT_AUTO_TITLE_SETTINGS };
        },
        subscribe: () => () => {},
      };
    },
    addHook(name: string, handler: (payload: unknown, ctx: PluginHandlerContext) => Promise<unknown>) {
      hooks.set(name, handler);
      return () => {
        hooks.delete(name);
      };
    },
    handle() {},
  } as unknown as PluginServerContext;

  const cleanup = registerAutoTitle(server, {
    debounceMs: 5,
    readPaseoInstructions: async () => null,
    async generateTitle() {
      throw new Error("generateTitle must not be called");
    },
    async applyTitle() {
      throw new Error("applyTitle must not be called");
    },
  });

  const ctx = {
    paseo: {
      agents: {
        ref() {
          return {
            timeline: {
              async refetch() {
                timelineRefetches += 1;
                throw new Error("refetch must not be called");
              },
            },
          };
        },
      },
    },
    signal: new AbortController().signal,
  } as unknown as PluginHandlerContext;

  try {
    const turnAfter = hooks.get("agent.turn.after")!;
    for (const agent of [
      { id: "ag-factory-slot", workspaceId: "ws-1", parentAgentId: null, background: false, labels: { "paseo-plus.factory-run": "run-1" }, metadata: {} },
      { id: "ag-scheduled", workspaceId: "ws-1", parentAgentId: null, background: false, labels: { "paseo.schedule-id": "sched-1" }, metadata: {} },
      { id: "ag-subagent-label", workspaceId: "ws-1", parentAgentId: null, background: false, labels: { "paseo.parent-agent-id": "parent-1" }, metadata: {} },
      { id: "ag-internal", workspaceId: "ws-1", parentAgentId: null, background: false, internal: true, labels: {}, metadata: {} },
    ]) {
      await turnAfter({ agent, turnId: "turn-1", outcome: { kind: "completed" } }, ctx);
    }

    await waitTick();
    assert.equal(settingsReads, 0);
    assert.equal(timelineRefetches, 0);
  } finally {
    await cleanup();
  }
});

test("renameAgentTitleRpc supports direct custom rename and model-generated rename", async () => {
  const harness = createHarness();
  const applied: Array<{ agentId: string; title: string }> = [];

  const cleanup = registerAutoTitle(harness.server, {
    debounceMs: 5,
    readPaseoInstructions: async () => null,
    async generateTitle() {
      return "重构｜清理侧边栏状态";
    },
    async applyTitle(agentId, title) {
      applied.push({ agentId, title });
    },
  });

  try {
    const rpc = harness.rpcs.get(renameAgentTitleRpc.name)!;
    const ctx = createFakePaseo({
      agent: { id: "ag-rpc", title: "旧标题" },
      userText: "帮我重构一下侧边栏状态管理",
      assistantText: "已整理方案",
    });

    const direct = (await rpc({ agentId: "ag-rpc", title: "讨论｜架构评审" }, ctx)) as {
      ok: boolean;
      title: string | null;
      error: string | null;
    };
    assert.deepEqual(direct, { ok: true, title: "讨论｜架构评审", error: null });

    const generated = (await rpc({ agentId: "ag-rpc" }, ctx)) as {
      ok: boolean;
      title: string | null;
      error: string | null;
    };
    assert.deepEqual(generated, { ok: true, title: "重构｜清理侧边栏状态", error: null });
    assert.deepEqual(applied, [
      { agentId: "ag-rpc", title: "讨论｜架构评审" },
      { agentId: "ag-rpc", title: "重构｜清理侧边栏状态" },
    ]);
  } finally {
    await cleanup();
  }
});

test("auto-title syncs dedicated or sole-agent Bot workspace titles without touching shared or foreign workspaces", async () => {
  const harness = createHarness();
  const wsRenamed: Array<{ workspaceId: string; title: string }> = [];

  const cleanup = registerAutoTitle(harness.server, {
    debounceMs: 5,
    readPaseoInstructions: async () => null,
    async generateTitle() {
      return "排查｜Bot 分组问题";
    },
    async applyTitle() {},
    async applyWorkspaceTitle(workspaceId, title) {
      wsRenamed.push({ workspaceId, title });
    },
  });

  try {
    const turnAfter = harness.hooks.get("agent.turn.after")!;

    const dedicatedCtx = createFakePaseo({
      agent: { id: "ag-topic", title: null, metadata: { [BOT_ID_METADATA_KEY]: "bot-a" } },
      userText: "帮我排查分组问题",
      assistantText: "已查到原因",
      workspace: { id: "ws-1", metadata: { [BOT_ID_METADATA_KEY]: "bot-a", [BOT_TOPIC_WORKSPACE_METADATA_KEY]: "ag-topic:tok" } },
    });
    await turnAfter({ agent: { id: "ag-topic", metadata: { [BOT_ID_METADATA_KEY]: "bot-a" } }, turnId: "turn-1", outcome: { kind: "completed" } }, dedicatedCtx);
    await waitTick();

    const soleHomeCtx = createFakePaseo({
      agent: { id: "ag-sole", title: null, metadata: { [BOT_ID_METADATA_KEY]: "bot-a" } },
      userText: "帮我排查分组问题",
      assistantText: "已查到原因",
      workspace: { id: "ws-1", metadata: { [BOT_ID_METADATA_KEY]: "bot-a" } },
      listedAgents: [{ id: "ag-sole", workspaceId: "ws-1" }],
    });
    await turnAfter({ agent: { id: "ag-sole", metadata: { [BOT_ID_METADATA_KEY]: "bot-a" } }, turnId: "turn-1", outcome: { kind: "completed" } }, soleHomeCtx);
    await waitTick();

    for (const background of [true, false]) {
      const agent = { id: "bg-" + background, title: null, metadata: { [BOT_ID_METADATA_KEY]: "bot-a" } };
      const context = createFakePaseo({
        agent, userText: "Bot 话题", assistantText: "完成",
        workspace: { id: "ws-1", background, metadata: { ...agent.metadata, [BOT_BACKGROUND_METADATA_KEY]: "reservation" } },
        listedAgents: [{ id: agent.id, workspaceId: "ws-1" }],
      });
      await turnAfter({ agent, turnId: agent.id, outcome: { kind: "completed" } }, context);
      await waitTick();
    }

    const sharedCtx = createFakePaseo({
      agent: { id: "ag-shared", title: null, metadata: { [BOT_ID_METADATA_KEY]: "bot-a" } },
      userText: "帮我排查分组问题",
      assistantText: "已查到原因",
      workspace: { id: "ws-1", metadata: { [BOT_ID_METADATA_KEY]: "bot-a" } },
      listedAgents: [{ id: "ag-shared", workspaceId: "ws-1" }, { id: "ag-other", workspaceId: "ws-1" }],
    });
    await turnAfter({ agent: { id: "ag-shared", metadata: { [BOT_ID_METADATA_KEY]: "bot-a" } }, turnId: "turn-1", outcome: { kind: "completed" } }, sharedCtx);
    await waitTick();

    const foreignCtx = createFakePaseo({
      agent: { id: "ag-foreign", title: null, metadata: { [BOT_ID_METADATA_KEY]: "bot-a" } },
      userText: "帮我排查分组问题",
      assistantText: "已查到原因",
      workspace: { id: "ws-1", metadata: {} },
      listedAgents: [{ id: "ag-foreign", workspaceId: "ws-1" }],
    });
    await turnAfter({ agent: { id: "ag-foreign", metadata: { [BOT_ID_METADATA_KEY]: "bot-a" } }, turnId: "turn-1", outcome: { kind: "completed" } }, foreignCtx);
    await waitTick();

    assert.deepEqual(wsRenamed, [
      { workspaceId: "ws-1", title: "排查｜Bot 分组问题" },
      { workspaceId: "ws-1", title: "排查｜Bot 分组问题" },
    ]);
  } finally {
    await cleanup();
  }
});

test("parsePaseoMetadataInstructionsJson and parseFreeAutoTitleResponse handle valid, empty, and redacted payloads", () => {
  assert.equal(
    parsePaseoMetadataInstructionsJson(JSON.stringify({
      source: "configured",
      path: "agents.metadataGeneration",
      set: true,
      value: {
        providers: [{ provider: "antigravity", model: "gemini-4-hydrogen" }],
        instructions: "使用简体中文编写，最前面加上MM-DD日期",
      },
    })),
    "使用简体中文编写，最前面加上MM-DD日期",
  );
  assert.equal(parsePaseoMetadataInstructionsJson(JSON.stringify({ set: false })), null);
  assert.equal(parsePaseoMetadataInstructionsJson(JSON.stringify({ set: true, value: { instructions: "   " } })), null);
  assert.equal(parsePaseoMetadataInstructionsJson("not-json"), null);

  const instruction = buildPaseoAutoTitleInstruction({ maxLength: 24 });
  assert.equal(instruction.includes("paseoInstructions"), true);
  assert.equal(instruction.includes("currentMonthDay"), true);
  assert.equal(instruction.includes("24"), true);

  const formatted = parseFreeAutoTitleResponse(
    '```json\n{"title":"12-19 修复 sk-secret1234567890abcd 鉴权问题。"}\n```',
    24,
    "my-api-secret",
  );
  assert.ok(formatted);
  assert.equal(formatted.startsWith("12-19 修复"), true);
  assert.equal(formatted.includes("sk-secret1234567890abcd"), false);
});

test("registerAutoTitle passes Paseo instructions in paseo mode, exposes prompt RPC, and skips lookup in template mode", async () => {
  const harness = createHarness({ ...DEFAULT_AUTO_TITLE_SETTINGS, namingMode: "paseo" });
  const seenInstructions: Array<string | null | undefined> = [];
  let readCalls = 0;

  const cleanup = registerAutoTitle(harness.server, {
    debounceMs: 5,
    async readPaseoInstructions() {
      readCalls += 1;
      return "使用简体中文编写，最前面加上MM-DD日期";
    },
    async generateTitle(_messages, _settings, _backend, _signal, _now, paseoInstructions) {
      seenInstructions.push(paseoInstructions);
      return paseoInstructions ? "12-19 Bot 会话命名统一" : "开发｜Bot 会话命名统一";
    },
    async applyTitle() {},
  });

  try {
    const promptRpc = harness.rpcs.get(readPaseoTitlePromptRpc.name)!;
    const promptResult = await promptRpc({}, createFakePaseo({
      agent: { id: "ag-prompt", title: null },
      userText: "测试",
      assistantText: "好的",
    }));
    assert.deepEqual(promptResult, {
      available: true,
      instructions: "使用简体中文编写，最前面加上MM-DD日期",
    });

    const turnAfter = harness.hooks.get("agent.turn.after")!;
    const ctx = createFakePaseo({
      agent: { id: "ag-paseo-mode", title: null },
      userText: "帮我统一 Bot 会话命名",
      assistantText: "好的，已分析完成。",
    });
    await turnAfter(
      { agent: { id: "ag-paseo-mode", metadata: {} }, turnId: "turn-1", outcome: { kind: "completed" } },
      ctx,
    );
    await waitTick();
    assert.deepEqual(seenInstructions, ["使用简体中文编写，最前面加上MM-DD日期"]);

    const callsBeforeTemplate = readCalls;
    harness.setSettings({ ...DEFAULT_AUTO_TITLE_SETTINGS, namingMode: "template" });
    const renameRpc = harness.rpcs.get(renameAgentTitleRpc.name)!;
    const renamed = await renameRpc({ agentId: "ag-paseo-mode" }, ctx);
    assert.deepEqual(renamed, { ok: true, title: "开发｜Bot 会话命名统一", error: null });
    assert.equal(readCalls, callsBeforeTemplate);
    assert.deepEqual(seenInstructions, ["使用简体中文编写，最前面加上MM-DD日期", null]);
  } finally {
    await cleanup();
  }
});

test("registerAutoTitle falls back cleanly when reading Paseo prompt fails", async () => {
  const harness = createHarness({ ...DEFAULT_AUTO_TITLE_SETTINGS, namingMode: "paseo" });
  const seenInstructions: Array<string | null | undefined> = [];
  const applied: Array<{ agentId: string; title: string }> = [];

  const cleanup = registerAutoTitle(harness.server, {
    debounceMs: 5,
    async readPaseoInstructions() {
      throw new Error("cli unavailable");
    },
    async generateTitle(_messages, _settings, _backend, _signal, _now, paseoInstructions) {
      seenInstructions.push(paseoInstructions);
      return "开发｜回退模板标题";
    },
    async applyTitle(agentId, title) {
      applied.push({ agentId, title });
    },
  });

  try {
    const promptRpc = harness.rpcs.get(readPaseoTitlePromptRpc.name)!;
    const ctx = createFakePaseo({
      agent: { id: "ag-fallback", title: null },
      userText: "帮我测试回退",
      assistantText: "好的",
    });
    assert.deepEqual(await promptRpc({}, ctx), { available: false, instructions: null });

    const turnAfter = harness.hooks.get("agent.turn.after")!;
    await turnAfter(
      { agent: { id: "ag-fallback", metadata: {} }, turnId: "turn-1", outcome: { kind: "completed" } },
      ctx,
    );
    await waitTick();
    assert.deepEqual(seenInstructions, [null]);
    assert.deepEqual(applied, [{ agentId: "ag-fallback", title: "开发｜回退模板标题" }]);
  } finally {
    await cleanup();
  }
});

test("generateAutoAgentTitle uses Paseo prompt when available and falls back to template when absent", async () => {
  const requests: Array<{ messages: Array<{ role: string; content: string }> }> = [];
  let nextResponse = '{"title":"12-19 统一 Bot 会话命名"}';

  const httpServer = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
        messages: Array<{ role: string; content: string }>;
      };
      requests.push(body);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({
        choices: [{ message: { content: nextResponse } }],
      }));
    });
  });

  await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", () => resolve()));
  try {
    const address = httpServer.address();
    assert.ok(address && typeof address === "object");
    const backend = {
      ...DEFAULT_NEXT_PROMPT_SETTINGS,
      backend: "openai-compatible" as const,
      apiBaseUrl: `http://127.0.0.1:${address.port}/v1`,
      model: "test-model",
      apiKey: "",
    };
    const fixedNow = new Date(2026, 11, 19, 12, 50, 0);
    const messages = [
      { role: "user" as const, text: "帮我把 Bot 会话命名改成默认取 Paseo 提示词" },
      { role: "assistant" as const, text: "好的，我来统一命名逻辑。" },
    ];

    const paseoTitle = await generateAutoAgentTitle(
      messages,
      DEFAULT_AUTO_TITLE_SETTINGS,
      backend,
      new AbortController().signal,
      fixedNow,
      "使用简体中文编写，最前面加上MM-DD日期",
    );
    assert.equal(paseoTitle, "12-19 统一 Bot 会话命名");
    assert.equal(requests.length, 1);
    const paseoPayload = JSON.parse(requests[0].messages[1].content) as {
      currentDate: string;
      currentMonthDay: string;
      paseoInstructions: string;
    };
    assert.equal(paseoPayload.currentDate, "2026-12-19");
    assert.equal(paseoPayload.currentMonthDay, "12-19");
    assert.equal(paseoPayload.paseoInstructions, "使用简体中文编写，最前面加上MM-DD日期");

    nextResponse = '{"type":"开发","topic":"统一 Bot 会话命名"}';
    const fallbackTitle = await generateAutoAgentTitle(
      messages,
      DEFAULT_AUTO_TITLE_SETTINGS,
      backend,
      new AbortController().signal,
      fixedNow,
      null,
    );
    assert.equal(fallbackTitle, "开发｜统一 Bot 会话命名");
    assert.equal(requests.length, 2);
    const fallbackPayload = JSON.parse(requests[1].messages[1].content) as Record<string, unknown>;
    assert.equal("paseoInstructions" in fallbackPayload, false);
  } finally {
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
  }
});

test("Bot title uses workspace SDK during a CLI outage and retries once without regenerating", async t => {
  const harness = createHarness();
  const workspace: string[] = [];
  const patches: Record<string, unknown>[] = [];
  const agent = { id: "topic", title: "original", metadata: { [BOT_ID_METADATA_KEY]: "bot" } };
  const context = createFakePaseo({
    agent, userText: "original question", assistantText: "answer",
    workspace: { id: "ws-1", metadata: { ...agent.metadata, [BOT_TOPIC_WORKSPACE_METADATA_KEY]: agent.id } },
    onWorkspaceTitle: title => workspace.push(title), onSetMetadata: patch => patches.push(patch),
  });
  Object.assign(harness.server, context);
  const caller = Proxy.revocable(context.paseo, {});
  let generated = 0;
  let applied = 0;
  const cleanup = registerAutoTitle(harness.server, {
    debounceMs: 1, retryDelays: [2], readPaseoInstructions: async () => null,
    async generateTitle() { generated++; return "generated"; },
    async applyTitle() { if (++applied === 1) throw new Error("DAEMON_UNREACHABLE ECONNREFUSED"); },
  });
  t.after(cleanup);
  await harness.hooks.get("agent.turn.after")!({ agent, turnId: "turn-1", outcome: { kind: "completed" } }, { ...hookIdentity, paseo: caller.proxy });
  caller.revoke();
  for (let i = 0; i < 40 && applied < 2; i++) await waitTick(10);
  assert.equal(applied, 2);
  assert.equal(generated, 1);
  assert.deepEqual(workspace, ["generated"]);
  assert.deepEqual(patches, [
    { [AUTO_TITLE_PENDING_KEY]: { original: "original", generated: "generated" } },
    { [AUTO_TITLE_PENDING_KEY]: null },
    { [AUTO_TITLE_DONE_METADATA_KEY]: "generated" },
  ]);
});

test("pending title survives later messages but never replaces a manual rename", async t => {
  const harness = createHarness();
  const applied: string[] = [];
  const cleanup = registerAutoTitle(harness.server, {
    debounceMs: 1, readPaseoInstructions: async () => null,
    async generateTitle() { return "unexpected"; },
    async applyTitle(id, title) { applied.push(id + ":" + title); },
  });
  t.after(cleanup);
  for (const id of ["same", "changed"]) {
    const agent = { id, title: "initial", metadata: {
      [BOT_ID_METADATA_KEY]: "bot", [AUTO_TITLE_PENDING_KEY]: { original: "initial", generated: "saved" },
    } };
    const ctx = createFakePaseo({ agent, userText: "a later unrelated question", assistantText: "answer",
      onRefresh: () => ({ title: id === "same" ? "initial" : "manual" }) });
    await harness.hooks.get("agent.turn.after")!({ agent, turnId: "turn-1", outcome: { kind: "completed" } }, ctx);
  }
  await waitTick();
  assert.deepEqual(applied, ["same:saved"]);
});
