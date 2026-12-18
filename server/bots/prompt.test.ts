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
  for (const fragment of [BOT_PROMPT_MARKER, "Review code", "Direct", "project-one", "push", "delete_worktree", "deploy"]) {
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
