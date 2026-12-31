import assert from "node:assert/strict";
import { after, test } from "node:test";
import { registerLocalTs } from "../test-support/local-ts.mjs";

const loader = registerLocalTs();
after(() => loader.deregister());
const {
  BOT_DEFAULT_ACTIONS, BOT_MAX_OPEN_THREADS, allowsBotProject, botAvatarSchema, botDraftSchema, botIdSchema,
  botBindingIssue, botTopicRuntime, botProviderModel, botThreadRefSchema, botsSettings, botRecordSchema, closeBotThreadRpc, createBotThreadRpc,
  getOpenBotThreads, handoffBotThreadRpc, isActiveBotAgent, isOpenBotThread, renameBotThreadRpc,
  BOT_IMAGE_BYTES, BOT_MAX_IMAGES, botChatRpc, commitBotDraftRpc, selectBotThreadRpc, updateBotRpc, adoptBotAgentRpc,
} = await import("./bots");

const draft = {
  name: "Assistant", roleTitle: "Assistant",
  avatar: { kind: "icon", value: "Bot", accent: "#112233" },
  persona: { systemPrompt: "Help", tone: "Direct" },
  runtime: { provider: "codex", model: "gpt-5" },
  scope: { mode: "all_projects", projectIds: [] },
} as const;

test("read-only chat authorization requires a workspace and a specific reason", () => {
  const result = { agentId: "topic", workspaceId: "ws", status: "readonly", reason: "会话已归档" };
  assert.deepEqual(botChatRpc.output.parse(result), result);
  assert.equal(botChatRpc.output.safeParse({ ...result, workspaceId: undefined }).success, false);
  assert.equal(botChatRpc.output.safeParse({ ...result, reason: "" }).success, false);
});

test("older Bot records gain Phase 1 defaults and reserved fields", () => {
  const date = new Date().toISOString();
  const bot = botRecordSchema.parse({ ...draft, id: "my-bot", createdAt: date, updatedAt: date });
  assert.deepEqual(bot.autonomy.allowedActions, BOT_DEFAULT_ACTIONS);
  assert.equal(bot.autonomy.autoHandoffOnContextRatio, 0.85);
  assert.equal(bot.autonomy.autoHandoffMode, "prompt");
  assert.deepEqual(bot.memory, { enabled: true, maxInjectedChars: 4000 });
  assert.deepEqual(bot.schedules, []);
  assert.deepEqual(bot.threads, []);
  assert.equal(bot.activeAgentId, null);
  assert.equal(bot.lastReadAt, null);
});

test("adoption accepts exactly one target and update patches do not reset defaults", () => {
  assert.equal(adoptBotAgentRpc.input.parse({ id: "bot-1", agentId: "agent-1" }).reloadNow, false);
  assert.equal(adoptBotAgentRpc.input.safeParse({ id: "bot-1", agentId: "agent-1", draft }).success, false);
  assert.deepEqual(updateBotRpc.input.parse({ id: "bot-1", patch: { name: "Updated" } }).patch, { name: "Updated" });
});

test("validates avatar and safe IDs, project scopes, provider selection", () => {
  assert.equal(botIdSchema.safeParse("../escape").success, false);
  assert.equal(botAvatarSchema.safeParse({ ...draft.avatar, value: "Unknown" }).success, false);
  const { scope, runtime } = botDraftSchema.parse(draft);
  assert.equal(allowsBotProject(scope, "one"), true);
  assert.equal(allowsBotProject({ mode: "home_only", projectIds: ["one"] }, "one"), false);
  assert.equal(allowsBotProject({ mode: "selected_projects", projectIds: ["one"] }, "one"), true);
  assert.equal(allowsBotProject({ mode: "selected_projects", projectIds: ["one"] }, "two"), false);
  assert.equal(botProviderModel(runtime), "codex/gpt-5");
  assert.equal(botProviderModel({ ...runtime, model: "codex/gpt-5" }), "codex/gpt-5");
});

test("Bot settings default to native conversation and shared project placement", () => {
  assert.deepEqual(botsSettings.schema.parse({}), {
    hideSidebarEntry: false, openMode: "native", projectMode: "shared", workspaceRoot: "", projectId: null,
  });
});

test("sidebar preferences accept old settings and enforce the companion range", () => {
  const values = { companionLimit: 6, companionsCollapsed: true, companionOrder: ["a", "b"] };
  assert.equal(botsSettings.schema.parse(values).companionsCollapsed, true);
  for (const companionLimit of [0, 1.2, 7]) {
    assert.equal(botsSettings.schema.safeParse({ companionLimit }).success, false);
  }
});

test("multi-thread helpers, thread schema extensions, and RPC contracts", () => {
  assert.equal(BOT_MAX_OPEN_THREADS, 12);
  const date = "2026-12-18T10:00:00.000Z";
  const open = botThreadRefSchema.parse({
    agentId: "a-1", workspaceId: "ws-1", title: "  Deploy fix  ", lastReadAt: date, createdAt: date,
  });
  assert.equal(open.title, "Deploy fix");
  assert.equal(open.lastReadAt, date);
  const openNullRead = botThreadRefSchema.parse({
    agentId: "a-2", workspaceId: "ws-1", endedAt: null, lastReadAt: null, createdAt: date,
  });
  const ended = botThreadRefSchema.parse({
    agentId: "a-3", workspaceId: "ws-1", endedAt: date, createdAt: date,
  });
  assert.equal(botThreadRefSchema.safeParse({
    agentId: "a-4", workspaceId: "ws-1", title: "x".repeat(121), createdAt: date,
  }).success, false);

  assert.equal(isOpenBotThread(open), true);
  assert.equal(isOpenBotThread(openNullRead), true);
  assert.equal(isOpenBotThread(ended), false);
  const bot = { activeAgentId: "a-active", threads: [open, openNullRead, ended] };
  assert.deepEqual(getOpenBotThreads(bot), [open, openNullRead]);
  assert.equal(isActiveBotAgent(bot, "a-active"), true);
  assert.equal(isActiveBotAgent(bot, "a-1"), true);
  assert.equal(isActiveBotAgent(bot, "a-2"), true);
  assert.equal(isActiveBotAgent(bot, "a-3"), false);
  assert.equal(isActiveBotAgent(bot, "unknown"), false);
  assert.equal(isActiveBotAgent({ activeAgentId: null, threads: [open, ended] }, "a-1"), true);
  assert.equal(isActiveBotAgent({ activeAgentId: null, threads: [open, ended] }, "a-3"), false);
  assert.equal(isActiveBotAgent({ activeAgentId: "a-3", threads: [open, ended] }, "a-3"), false);

  assert.deepEqual(handoffBotThreadRpc.input.parse({ id: "bot-1" }), { id: "bot-1" });
  assert.deepEqual(handoffBotThreadRpc.input.parse({ id: "bot-1", agentId: "a-1" }), { id: "bot-1", agentId: "a-1" });
  assert.equal(handoffBotThreadRpc.input.safeParse({ id: "bot-1", agentId: "" }).success, false);

  assert.equal(createBotThreadRpc.name, "bots.thread.create");
  assert.deepEqual(createBotThreadRpc.input.parse({ id: "bot-1", title: "  Topic  " }), { id: "bot-1", title: "Topic" });
  assert.equal(createBotThreadRpc.input.safeParse({ id: "bot-1", title: "x".repeat(121) }).success, false);
  assert.equal(createBotThreadRpc.output.parse({ agentId: "a-1", workspaceId: "ws-1", thread: open }).thread.title, "Deploy fix");

  assert.equal(selectBotThreadRpc.name, "bots.thread.select");
  assert.deepEqual(selectBotThreadRpc.input.parse({ id: "bot-1", agentId: "a-1" }), { id: "bot-1", agentId: "a-1" });
  assert.deepEqual(selectBotThreadRpc.output.parse({ agentId: "a-1", workspaceId: "ws-1" }), { agentId: "a-1", workspaceId: "ws-1" });

  assert.equal(closeBotThreadRpc.name, "bots.thread.close");
  assert.deepEqual(closeBotThreadRpc.input.parse({ id: "bot-1", agentId: "a-1", archive: true }), { id: "bot-1", agentId: "a-1", archive: true });
  assert.deepEqual(closeBotThreadRpc.output.parse({ closed: true, activeAgentId: null, activeWorkspaceId: null }), {
    closed: true, activeAgentId: null, activeWorkspaceId: null,
  });

  assert.equal(renameBotThreadRpc.name, "bots.thread.rename");
  assert.deepEqual(renameBotThreadRpc.input.parse({ id: "bot-1", agentId: "a-1", title: "  Renamed  " }), {
    id: "bot-1", agentId: "a-1", title: "Renamed",
  });
  assert.equal(renameBotThreadRpc.input.safeParse({ id: "bot-1", agentId: "a-1", title: "x".repeat(121) }).success, false);
  assert.equal(renameBotThreadRpc.output.parse(open).agentId, "a-1");
});

test("binding follows workspace and lifetime while topic settings follow the native agent", () => {
  const date = new Date().toISOString();
  const bot = botRecordSchema.parse({ ...draft, id: "bot", createdAt: date, updatedAt: date,
    runtime: { ...draft.runtime, modeId: "default", thinkingOptionId: "low", options: { fast: false } },
    threads: [{ agentId: "agent", workspaceId: "ws", createdAt: date, provider: "antigravity", modeId: "ask", model: "old" }] });
  const thread = bot.threads[0];
  const live = { provider: "codex", model: "new", currentModeId: "full-access", thinkingOptionId: "high", options: { fast: true } };
  const agent = { id: "agent", workspaceId: "ws", ...live };
  assert.equal(botBindingIssue(bot, agent), null);
  assert.equal(botBindingIssue(bot, { id: agent.id, workspaceId: "ws" }), null);
  assert.deepEqual(botTopicRuntime(bot, thread, agent), {
    provider: "codex", model: "new", modeId: "full-access", thinkingOptionId: "high", options: { fast: true },
  });
  assert.deepEqual(botTopicRuntime(bot, thread, { provider: "claude", model: " " }), {
    provider: "claude", model: "", modeId: undefined, thinkingOptionId: undefined,
  });
  assert.deepEqual(botTopicRuntime(bot, thread, {
    provider: bot.runtime.provider, model: bot.runtime.model, currentModeId: null, thinkingOptionId: null, options: undefined,
  }), {
    provider: bot.runtime.provider, model: bot.runtime.model, modeId: undefined, thinkingOptionId: undefined,
  });
  assert.equal(botTopicRuntime(bot, thread).modeId, "ask");
  assert.deepEqual(botTopicRuntime(bot, undefined), bot.runtime);
  assert.match(botBindingIssue(bot, { ...agent, workspaceId: "other" })!, /工作区/);
  assert.match(botBindingIssue(bot, { ...agent, archivedAt: date })!, /归档/);
  thread.endedAt = date;
  assert.match(botBindingIssue(bot, agent)!, /结束/);
});

test("both Bot submissions accept pictures with or without text and enforce decoded byte, MIME and count limits", () => {
  const base = { id: "bot-1", hostId: "host" };
  const validate = (text: string, images: unknown, expected: boolean) => {
    assert.equal(botChatRpc.input.safeParse({ ...base, agentId: "agent",
      submission: { requestId: "image-request", text, images } }).success, expected);
    assert.equal(commitBotDraftRpc.input.safeParse({ ...base, provider: "codex", model: "test", draftId: "draft-image-request",
      submission: { kind: "text", text, images } }).success, expected);
  };
  const images = ["png", "jpeg", "webp", "gif"].map(format => ({ mimeType: "image/" + format, data: "AQ==" }));
  validate("", images, true);
  validate("caption", images, true);
  validate("  ", [], false);
  validate("", undefined, false);
  validate("caption", Array(BOT_MAX_IMAGES + 1).fill(images[0]), false);
  validate("caption", [{ mimeType: "image/svg+xml", data: "AQ==" }], false);
  for (const data of ["", "!", "data:image/png;base64,AQ=="]) validate("", [{ ...images[0], data }], false);
  for (const extra of [0, 1]) {
    validate("", [{ ...images[0], data: Buffer.alloc(BOT_IMAGE_BYTES + extra).toString("base64") }], !extra);
  }
});

test("draft runtime accepts JSON options and rejects invalid modes and non-JSON values", () => {
  const input = { id: "bot", draftId: "draft-runtime-options", hostId: "host", provider: "codex", model: "wide",
    modeId: "full-access", options: { fast: true, nested: { choice: ["a", null, 1] } }, submission: { kind: "attachment" } };
  assert.deepEqual(commitBotDraftRpc.input.parse(input), input);
  for (const patch of [{ modeId: " " }, { options: [] }, { options: { bad: NaN } },
    { options: { deep: [undefined] } }, { options: { fn: () => null } }]) {
    assert.equal(commitBotDraftRpc.input.safeParse({ ...input, ...patch }).success, false);
  }
});
