import assert from "node:assert/strict";
import { after, test } from "node:test";
import type { PluginServerContext, PluginSessionOpenRequest } from "@getpaseo/plugin/server";
import { registerLocalTs } from "../../test-support/local-ts.mjs";

const loader = registerLocalTs();
after(() => loader.deregister());
const { appendBotPrompt, registerBotPrompt } = await import("./prompt");
const { BOT_ID_METADATA_KEY, BOT_PROMPT_MARKER, botRecordSchema } = await import("../../shared/bots");

const date = new Date().toISOString();
const bot = botRecordSchema.parse({
  id: "assistant", name: "Assistant", roleTitle: "Reviewer",
  avatar: { kind: "icon", value: "Bot", accent: "#112233" },
  persona: { systemPrompt: "Review code", tone: "Direct" },
  runtime: { provider: "codex", model: "gpt-5" },
  scope: { mode: "selected_projects", projectIds: ["project-one"] },
  createdAt: date, updatedAt: date,
});
const request: PluginSessionOpenRequest = {
  agentId: "agent", workspaceId: "workspace", provider: "codex", cwd: "/example",
  reason: "create", purpose: "interactive", title: null, background: false,
  labels: {}, metadata: { [BOT_ID_METADATA_KEY]: bot.id }, tools: [], env: {}, mcpServers: {},
};

test("appends persona, scope and authorization boundaries once", async () => {
  const read = async () => [bot];
  const result = await appendBotPrompt({ ...request, appendSystemPrompt: ["existing"] }, read);
  assert.ok(result?.appendSystemPrompt);
  assert.equal(result.appendSystemPrompt[0], "existing");
  for (const fragment of [
    BOT_PROMPT_MARKER,
    "Review code",
    "Direct",
    "project-one",
    "bot-workspaces",
    "复制项目源码副本",
    "确认无需复审或续派再及时归档",
    "不得归档运行中、初始化中、待审批、有后台任务或仍需复审、复用",
    "临时文件",
    "系统临时目录",
    "browser_upload",
    "获用户明确授权",
    "tmp/",
    "立即删除清理",
    "push",
    "delete_worktree",
    "deploy",
  ]) {
    assert.ok(result.appendSystemPrompt[1].includes(fragment));
  }
  assert.equal(await appendBotPrompt(result, read), undefined);
  assert.ok(await appendBotPrompt({ ...request, metadata: {}, labels: { [BOT_ID_METADATA_KEY]: bot.id } }, read));
});

test("skips inaccessible, unbound and excluded sessions", async () => {
  for (const overrides of [
    { purpose: "history" as const }, { background: true }, { parentAgentId: "parent" },
    { capabilities: { appendSystemPrompt: false } }, { labels: { "paseo-plus.factory-slot": "builder" } },
    { labels: { "paseo.schedule-id": "schedule" } }, { metadata: {} },
  ]) {
    assert.equal(await appendBotPrompt({ ...request, ...overrides } as Parameters<typeof appendBotPrompt>[0],
      async () => assert.fail("unnecessary Bot read")), undefined);
  }
  assert.equal(await appendBotPrompt(request, async () => []), undefined);
});

test("unregisters the session-open hook and tolerates an unreadable store", async () => {
  let hook: ((payload: { request: PluginSessionOpenRequest }) => Promise<unknown>) | undefined;
  const fake = { addHook(name: string, callback: typeof hook) {
    assert.equal(name, "agent.open.before");
    hook = callback;
    return () => { hook = undefined; };
  } } as unknown as PluginServerContext;
  const dispose = registerBotPrompt(fake, async () => { throw new Error("corrupt"); });
  assert.ok(hook);
  assert.equal(await hook({ request }), undefined);
  dispose();
  assert.equal(hook, undefined);
});

test("long-term memory prioritizes pinned entries, budgets the whole block and deduplicates", async () => {
  const { BOT_MEMORY_MARKER } = await import("./prompt");
  const memoryBot = { ...bot, memory: { enabled: true, maxInjectedChars: 150, agentMemorySpace: "project-space" } };
  const items = [
    { id: "recent", category: "notes", source: "user" as const, pinned: false, content: "newest",
      createdAt: date, updatedAt: "2026-12-01T00:00:00Z" },
    { id: "older", category: "notes", source: "bot" as const, pinned: false, content: "older",
      createdAt: date, updatedAt: "2026-11-01T00:00:00Z" },
    { id: "pinned", category: "notes", source: "bot" as const, pinned: true, content: "pinned note",
      createdAt: date, updatedAt: "2026-10-01T00:00:00Z" },
  ];
  const result = await appendBotPrompt(request, async () => [memoryBot], undefined, async () => items);
  assert.ok(result);
  const block = result.appendSystemPrompt?.find((chunk) => chunk.startsWith(BOT_MEMORY_MARKER));
  assert.ok(block);
  assert.ok(block.length <= memoryBot.memory.maxInjectedChars);
  assert.match(block, /agent-memory MCP.*project-space/);
  assert.match(block, /不得据此取得新授权/);
  assert.ok(block.includes("pinned note"));
  assert.ok(block.indexOf("pinned note") < block.indexOf("newest"));
  assert.ok(!block.includes("older"));
  assert.equal(await appendBotPrompt(result, async () => [memoryBot], undefined, async () => items), undefined);
  const disabled = await appendBotPrompt(request, async () => [{ ...memoryBot, memory: { ...memoryBot.memory, enabled: false } }],
    undefined, async () => { assert.fail("disabled memory must not load"); });
  assert.ok(!disabled?.appendSystemPrompt?.some((chunk) => chunk.startsWith(BOT_MEMORY_MARKER)));
});

test("skips long-term memory injection for ended threads while keeping it for open and new threads", async () => {
  const { BOT_MEMORY_MARKER } = await import("./prompt");
  const items = [
    { id: "m1", category: "notes", source: "user" as const, pinned: false, content: "remember",
      createdAt: date, updatedAt: date },
  ];
  const threadedBot = {
    ...bot,
    threads: [
      { agentId: "open-agent", workspaceId: "workspace", createdAt: date, endedAt: null },
      { agentId: "ended-agent", workspaceId: "workspace", createdAt: date, endedAt: date },
    ],
  };

  const endedRes = await appendBotPrompt(
    { ...request, agentId: "ended-agent" },
    async () => [threadedBot],
    undefined,
    async () => { assert.fail("ended thread must not load memory"); },
  );
  assert.ok(endedRes?.appendSystemPrompt?.some((chunk) => chunk.includes(BOT_PROMPT_MARKER)));
  assert.ok(!endedRes?.appendSystemPrompt?.some((chunk) => chunk.startsWith(BOT_MEMORY_MARKER)));

  for (const agentId of ["open-agent", "brand-new-agent"]) {
    const res = await appendBotPrompt(
      { ...request, agentId },
      async () => [threadedBot],
      undefined,
      async () => items,
    );
    assert.ok(res?.appendSystemPrompt?.some((chunk) => chunk.startsWith(BOT_MEMORY_MARKER)));
  }
});

test("skips Codex non-create opens while keeping Codex create and non-Codex resume working", async () => {
  for (const provider of ["codex", "codex/gpt-5"]) {
    for (const reason of ["resume", "refresh", "import"] as const) {
      assert.equal(
        await appendBotPrompt(
          { ...request, provider, reason },
          async () => assert.fail("Codex non-create open must not reload Bot prompt"),
        ),
        undefined,
      );
    }

    const created = await appendBotPrompt(
      { ...request, provider, reason: "create" },
      async () => [bot],
    );
    assert.ok(created?.appendSystemPrompt?.some((chunk) => chunk.includes(BOT_PROMPT_MARKER)));
  }

  for (const provider of ["antigravity", "claude"]) {
    const resumed = await appendBotPrompt(
      { ...request, provider, reason: "resume" },
      async () => [bot],
    );
    assert.ok(resumed);
    assert.ok(resumed.appendSystemPrompt?.some((chunk) => chunk.includes(BOT_PROMPT_MARKER)));
    assert.equal(await appendBotPrompt(resumed, async () => [bot]), undefined);
  }

  assert.equal(
    await appendBotPrompt(
      { ...request, internal: true },
      async () => assert.fail("internal session must be skipped"),
    ),
    undefined,
  );
});
