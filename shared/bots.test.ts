import assert from "node:assert/strict";
import { after, test } from "node:test";
import { registerLocalTs } from "../test-support/local-ts.mjs";

const loader = registerLocalTs();
after(() => loader.deregister());
const {
  BOT_DEFAULT_ACTIONS, allowsBotProject, botAvatarSchema, botDraftSchema, botIdSchema, botProviderModel,
  botsSettings, botRecordSchema, updateBotRpc, adoptBotAgentRpc,
} = await import("./bots");

const draft = {
  name: "Assistant", roleTitle: "Assistant",
  avatar: { kind: "icon", value: "Bot", accent: "#112233" },
  persona: { systemPrompt: "Help", tone: "Direct" },
  runtime: { provider: "codex", model: "gpt-5" },
  scope: { mode: "all_projects", projectIds: [] },
} as const;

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

test("Bot settings default to native conversation and automatic project placement", () => {
  assert.deepEqual(botsSettings.schema.parse({}), { openMode: "native", workspaceRoot: "", projectId: null });
});
