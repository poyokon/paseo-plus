import assert from "node:assert/strict";
import { after, test } from "node:test";
import type { PluginServerContext, PluginSessionOpenRequest, PluginSettingsState } from "@getpaseo/plugin/server";
import type { richReplySettingsSchema } from "../../shared/rich-reply";
import { registerLocalTs } from "../../test-support/local-ts.mjs";

const loader = registerLocalTs();
const { openCapabilities } = await import("../../test-support/plugin-context");
after(() => {
  loader.deregister();
});

const [
  { RICH_REPLY_PROMPT_MARKER, RICH_REPLY_SETTINGS_ID, RICH_REPLY_SYSTEM_PROMPT },
  { registerRichReply },
] = await Promise.all([import("../../shared/rich-reply"), import("./feature")]);

type SettingsState = PluginSettingsState<typeof richReplySettingsSchema>;

function makeRequest(overrides?: Partial<Omit<PluginSessionOpenRequest, "capabilities">> & {
  capabilities?: { appendSystemPrompt?: boolean };
  parentAgentId?: string | null;
  internal?: boolean;
}) {
  return {
    agentId: "agent-1",
    workspaceId: "ws-1",
    provider: "antigravity",
    cwd: "/tmp/project",
    reason: "create" as const,
    purpose: "interactive" as const,
    title: null,
    background: false,
    labels: {},
    metadata: {},
    tools: [],
    env: {},
    mcpServers: {},
    ...overrides,
    capabilities: openCapabilities(overrides?.capabilities),
  };
}

function createFakeServer(readSettings: () => Promise<SettingsState>) {
  const registeredSettingsIds: string[] = [];
  const hooks = new Map<string, (payload: { request: PluginSessionOpenRequest }, ctx: unknown) => Promise<unknown>>();
  let removedCount = 0;

  const server = {
    registerSettings(definition: { id: string }) {
      registeredSettingsIds.push(definition.id);
      return {
        read: readSettings,
        subscribe: () => () => {},
      };
    },
    addHook(
      name: string,
      handler: (payload: { request: PluginSessionOpenRequest }, ctx: unknown) => Promise<unknown>,
    ) {
      hooks.set(name, handler);
      return () => {
        removedCount += 1;
        hooks.delete(name);
      };
    },
  };

  return {
    server: server as unknown as PluginServerContext,
    registeredSettingsIds,
    hooks,
    getRemovedCount: () => removedCount,
  };
}

test("registerRichReply registers host settings and appends prompt once when enabled", async () => {
  const fake = createFakeServer(async () => ({
    status: "ready",
    revision: "rev-1",
    values: { autoInstructions: true },
  }));

  const cleanup = registerRichReply(fake.server);
  try {
    assert.deepEqual(fake.registeredSettingsIds, [RICH_REPLY_SETTINGS_ID]);
    assert.deepEqual([...fake.hooks.keys()], ["agent.open.before"]);

    const openHook = fake.hooks.get("agent.open.before")!;
    const req = makeRequest({ appendSystemPrompt: ["existing"] });
    const result = (await openHook({ request: req }, {})) as PluginSessionOpenRequest | undefined;

    assert.ok(result);
    assert.deepEqual(result.appendSystemPrompt, ["existing", RICH_REPLY_SYSTEM_PROMPT]);
    assert.ok(result.appendSystemPrompt.some((chunk) => chunk.includes(RICH_REPLY_PROMPT_MARKER)));
    assert.equal(await openHook({ request: result }, {}), undefined);
  } finally {
    await cleanup();
  }
  assert.equal(fake.getRemovedCount(), 1);
});

test("registerRichReply skips disabled, invalid, failed reads, and excluded sessions", async () => {
  let mode: "disabled" | "invalid" | "throw" | "ready" = "disabled";
  const fake = createFakeServer(async () => {
    if (mode === "disabled") {
      return { status: "ready", revision: "r1", values: { autoInstructions: false } };
    }
    if (mode === "invalid") {
      return { status: "invalid", revision: "r2", error: "bad" };
    }
    if (mode === "throw") {
      throw new Error("boom");
    }
    return { status: "ready", revision: "r3", values: { autoInstructions: true } };
  });

  const cleanup = registerRichReply(fake.server);
  try {
    const openHook = fake.hooks.get("agent.open.before")!;
    for (const nextMode of ["disabled", "invalid", "throw"] as const) {
      mode = nextMode;
      assert.equal(await openHook({ request: makeRequest() }, {}), undefined);
    }

    mode = "ready";
    const skipped = [
      makeRequest({ purpose: "history" }),
      makeRequest({ background: true }),
      makeRequest({ parentAgentId: "p-1" }),
      makeRequest({ labels: { "paseo.parent-agent-id": "p-1" } }),
      makeRequest({ labels: { "paseo-plus.factory-run": "f-1" } }),
      makeRequest({ labels: { "paseo.schedule-id": "s-1" } }),
      makeRequest({ capabilities: { appendSystemPrompt: false } }),
    ];
    for (const req of skipped) {
      assert.equal(await openHook({ request: req }, {}), undefined);
    }
  } finally {
    await cleanup();
  }
});

test("registerRichReply cleanup stops injection for saved hook references", async () => {
  const fake = createFakeServer(async () => ({
    status: "ready",
    revision: "r1",
    values: { autoInstructions: true },
  }));

  const cleanup = registerRichReply(fake.server);
  const openHook = fake.hooks.get("agent.open.before")!;
  await cleanup();
  assert.equal(await openHook({ request: makeRequest() }, {}), undefined);
});

test("registerRichReply skips Codex non-create opens while keeping Codex create, non-Codex resume, and Bot sessions", async () => {
  const fake = createFakeServer(async () => ({
    status: "ready",
    revision: "r1",
    values: { autoInstructions: true },
  }));

  const cleanup = registerRichReply(fake.server);
  try {
    const openHook = fake.hooks.get("agent.open.before")!;

    assert.equal(await openHook({ request: makeRequest({ internal: true }) }, {}), undefined);

    for (const provider of ["codex", "codex/gpt-5"]) {
      const created = (await openHook(
        { request: makeRequest({ provider, reason: "create" }) },
        {},
      )) as PluginSessionOpenRequest | undefined;
      assert.ok(created);
      assert.deepEqual(created.appendSystemPrompt, [RICH_REPLY_SYSTEM_PROMPT]);

      for (const reason of ["resume", "refresh", "import"] as const) {
        assert.equal(
          await openHook({ request: makeRequest({ provider, reason }) }, {}),
          undefined,
        );
      }
    }

    const antigravityResume = (await openHook(
      { request: makeRequest({ provider: "antigravity", reason: "resume" }) },
      {},
    )) as PluginSessionOpenRequest | undefined;
    assert.ok(antigravityResume);
    assert.deepEqual(antigravityResume.appendSystemPrompt, [RICH_REPLY_SYSTEM_PROMPT]);

    const botResumeNonCodex = (await openHook(
      {
        request: makeRequest({
          provider: "claude",
          reason: "resume",
          metadata: { "paseo-plus.bot-id": "bot-1" },
        }),
      },
      {},
    )) as PluginSessionOpenRequest | undefined;
    assert.ok(botResumeNonCodex);
    assert.deepEqual(botResumeNonCodex.appendSystemPrompt, [RICH_REPLY_SYSTEM_PROMPT]);

    assert.equal(
      await openHook(
        {
          request: makeRequest({
            provider: "codex/gpt-5",
            reason: "resume",
            metadata: { "paseo-plus.bot-id": "bot-1" },
          }),
        },
        {},
      ),
      undefined,
    );
  } finally {
    await cleanup();
  }
});
