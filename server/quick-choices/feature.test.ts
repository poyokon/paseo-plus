import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { after, test } from "node:test";
import type { PluginServerContext, PluginSessionOpenRequest, PluginSettingsState } from "@getpaseo/plugin/server";
import type { quickChoicesSettingsSchema } from "../../shared/quick-choices";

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
const { openCapabilities } = await import("../../test-support/plugin-context");
after(() => {
  loader.deregister();
});

const [
  { QUICK_CHOICES_PROMPT_MARKER, QUICK_CHOICES_SETTINGS_ID, QUICK_CHOICES_SYSTEM_PROMPT },
  { registerQuickChoices },
] = await Promise.all([import("../../shared/quick-choices"), import("./feature")]);

type SettingsState = PluginSettingsState<typeof quickChoicesSettingsSchema>;

function makeRequest(overrides?: Partial<Omit<PluginSessionOpenRequest, "capabilities">> & {
  capabilities?: { appendSystemPrompt?: boolean };
  parentAgentId?: string | null;
  internal?: boolean;
}): PluginSessionOpenRequest & {
  capabilities?: { appendSystemPrompt?: boolean };
  parentAgentId?: string | null;
  internal?: boolean;
} {
  return {
    agentId: "agent-1",
    workspaceId: "ws-1",
    provider: "claude",
    cwd: "/tmp/project",
    reason: "create",
    purpose: "interactive",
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

test("registerQuickChoices registers host settings and appends prompt once when enabled", async () => {
  const fake = createFakeServer(async () => ({
    status: "ready",
    revision: "rev-1",
    values: { autoInstructions: true },
  }));

  const cleanup = registerQuickChoices(fake.server);
  try {
    assert.deepEqual(fake.registeredSettingsIds, [QUICK_CHOICES_SETTINGS_ID]);
    assert.deepEqual([...fake.hooks.keys()], ["agent.open.before"]);

    const openHook = fake.hooks.get("agent.open.before")!;
    const req = makeRequest({ appendSystemPrompt: ["existing-instruction"] });
    const result = (await openHook({ request: req }, {})) as PluginSessionOpenRequest | undefined;

    assert.ok(result);
    assert.deepEqual(result.appendSystemPrompt, ["existing-instruction", QUICK_CHOICES_SYSTEM_PROMPT]);
    assert.ok(result.appendSystemPrompt.some((chunk) => chunk.includes(QUICK_CHOICES_PROMPT_MARKER)));

    const secondPass = await openHook({ request: result }, {});
    assert.equal(secondPass, undefined);
  } finally {
    await cleanup();
  }
  assert.equal(fake.getRemovedCount(), 1);
  assert.equal(fake.hooks.size, 0);
});

test("registerQuickChoices skips injection when disabled, invalid, or settings read fails", async () => {
  let mode: "disabled" | "invalid" | "throw" = "disabled";
  const fake = createFakeServer(async () => {
    if (mode === "disabled") {
      return { status: "ready", revision: "rev-1", values: { autoInstructions: false } };
    }
    if (mode === "invalid") {
      return { status: "invalid", revision: "rev-2", error: "corrupt" };
    }
    throw new Error("settings unavailable");
  });

  const cleanup = registerQuickChoices(fake.server);
  try {
    const openHook = fake.hooks.get("agent.open.before")!;
    assert.equal(await openHook({ request: makeRequest() }, {}), undefined);

    mode = "invalid";
    assert.equal(await openHook({ request: makeRequest() }, {}), undefined);

    mode = "throw";
    assert.equal(await openHook({ request: makeRequest() }, {}), undefined);
  } finally {
    await cleanup();
  }
});

test("registerQuickChoices skips history, background, subagents, excluded labels, and unsupported capabilities", async () => {
  const fake = createFakeServer(async () => ({
    status: "ready",
    revision: "rev-1",
    values: { autoInstructions: true },
  }));

  const cleanup = registerQuickChoices(fake.server);
  try {
    const openHook = fake.hooks.get("agent.open.before")!;
    const skippedCases = [
      makeRequest({ purpose: "history" }),
      makeRequest({ background: true }),
      makeRequest({ parentAgentId: "parent-1" }),
      makeRequest({ labels: { "paseo.parent-agent-id": "parent-1" } }),
      makeRequest({ labels: { "paseo.schedule-id": "sched-1" } }),
      makeRequest({ labels: { "paseo.schedule-run": "run-1" } }),
      makeRequest({ labels: { "paseo-plus.factory-run": "factory-1" } }),
      makeRequest({ capabilities: { appendSystemPrompt: false } }),
    ];

    for (const req of skippedCases) {
      assert.equal(await openHook({ request: req }, {}), undefined);
    }

    const supported = (await openHook(
      { request: makeRequest({ capabilities: { appendSystemPrompt: true }, reason: "resume" }) },
      {},
    )) as PluginSessionOpenRequest | undefined;
    assert.ok(supported);
    assert.deepEqual(supported.appendSystemPrompt, [QUICK_CHOICES_SYSTEM_PROMPT]);
  } finally {
    await cleanup();
  }
});

test("registerQuickChoices cleanup stops injection even if a saved hook reference is invoked later", async () => {
  const fake = createFakeServer(async () => ({
    status: "ready",
    revision: "rev-1",
    values: { autoInstructions: true },
  }));

  const cleanup = registerQuickChoices(fake.server);
  const openHook = fake.hooks.get("agent.open.before")!;
  await cleanup();

  assert.equal(fake.hooks.size, 0);
  assert.equal(await openHook({ request: makeRequest() }, {}), undefined);
});

test("registerQuickChoices skips Codex non-create opens while keeping Codex create, non-Codex resume, and Bot sessions", async () => {
  const fake = createFakeServer(async () => ({
    status: "ready",
    revision: "rev-1",
    values: { autoInstructions: true },
  }));

  const cleanup = registerQuickChoices(fake.server);
  try {
    const openHook = fake.hooks.get("agent.open.before")!;

    assert.equal(await openHook({ request: makeRequest({ internal: true }) }, {}), undefined);

    for (const provider of ["codex", "codex/gpt-5"]) {
      const created = (await openHook(
        { request: makeRequest({ provider, reason: "create" }) },
        {},
      )) as PluginSessionOpenRequest | undefined;
      assert.ok(created);
      assert.deepEqual(created.appendSystemPrompt, [QUICK_CHOICES_SYSTEM_PROMPT]);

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
    assert.deepEqual(antigravityResume.appendSystemPrompt, [QUICK_CHOICES_SYSTEM_PROMPT]);

    const botCreate = (await openHook(
      {
        request: makeRequest({
          provider: "codex",
          reason: "create",
          metadata: { "paseo-plus.bot-id": "bot-1" },
        }),
      },
      {},
    )) as PluginSessionOpenRequest | undefined;
    assert.ok(botCreate);
    assert.deepEqual(botCreate.appendSystemPrompt, [QUICK_CHOICES_SYSTEM_PROMPT]);

    assert.equal(
      await openHook(
        {
          request: makeRequest({
            provider: "codex",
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
