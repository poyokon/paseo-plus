import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { test } from "node:test";
import { compileFunction } from "node:vm";
import ts from "typescript";

const sourceDir = new URL("../../", import.meta.url).href;
registerHooks({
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

const [
  sharedSecretInput,
  formModule,
] = await Promise.all([import("../../shared/secret-input"), import("./form")]);

const {
  formatSecretPromptReference,
  formatSecretRemainingTtl,
  secretInputSettings,
  watchActiveSecretsSub,
} = sharedSecretInput;
const { buildSecretCreatePayload, createInitialDraft, formatInsertSnippet } = formModule;

test("buildSecretCreatePayload validates credentials, infers label, and forces oneTime when allowPlaintextRead is enabled", () => {
  const empty = createInitialDraft("credentials");
  const missingResult = buildSecretCreatePayload("agent-1", empty);
  assert.equal(missingResult.ok, false);

  const filled = {
    ...empty,
    username: "alice@example.com",
    password: "s3cret-value",
    url: "https://vault.example.com/login",
    allowPlaintextRead: true,
    oneTime: false,
  };
  const built = buildSecretCreatePayload("agent-1", filled);
  assert.equal(built.ok, true);
  if (built.ok) {
    assert.equal(built.input.label, "账号密码");
    assert.equal(built.input.oneTime, true);
    assert.equal(built.input.allowPlaintextRead, true);
    assert.deepEqual(
      built.input.fields.map((field) => field.name),
      ["username", "password", "url"],
    );
  }
});

test("buildSecretCreatePayload validates token and custom fields modes", () => {
  const tokenDraft = {
    ...createInitialDraft("token"),
    label: "OpenAI Key",
    tokenValue: "sk-test-token",
  };
  const tokenBuilt = buildSecretCreatePayload("agent-1", tokenDraft);
  assert.equal(tokenBuilt.ok, true);
  if (tokenBuilt.ok) {
    assert.deepEqual(tokenBuilt.input.fields, [{ name: "value", value: "sk-test-token" }]);
  }

  const duplicateFields = {
    ...createInitialDraft("fields"),
    customFields: [
      { key: "1", name: "TOKEN", value: "aaa", revealed: false },
      { key: "2", name: "TOKEN", value: "bbb", revealed: false },
    ],
  };
  const dupResult = buildSecretCreatePayload("agent-1", duplicateFields);
  assert.equal(dupResult.ok, false);

  const validFields = {
    ...createInitialDraft("fields"),
    customFields: [
      { key: "1", name: "CLIENT_ID", value: "id-1", revealed: false },
      { key: "2", name: "CLIENT_SECRET", value: "sec-2", revealed: false },
    ],
  };
  const fieldsBuilt = buildSecretCreatePayload("agent-1", validFields);
  assert.equal(fieldsBuilt.ok, true);
  if (fieldsBuilt.ok) {
    assert.equal(fieldsBuilt.input.label, "CLIENT_ID");
  }
});

test("prompt placeholder and TTL formatters produce safe references", () => {
  const tokenRef = formatSecretPromptReference({
    id: "sec_abc",
    label: "API Token",
    fieldNames: ["value"],
  });
  assert.equal(tokenRef, "[加密凭据: API Token | {{secret:sec_abc}}]");

  const credRef = formatSecretPromptReference({
    id: "sec_xyz",
    label: "GitHub",
    fieldNames: ["username", "password"],
  });
  assert.equal(
    credRef,
    "[加密凭据: GitHub | username={{secret:sec_xyz.username}} password={{secret:sec_xyz.password}}]",
  );

  assert.equal(formatInsertSnippet("", tokenRef), tokenRef);
  assert.equal(formatInsertSnippet("Save this ", tokenRef), tokenRef);
  assert.equal(formatInsertSnippet("Save this", tokenRef), ` ${tokenRef}`);

  const now = 1_700_000_000_000;
  assert.equal(formatSecretRemainingTtl(null, now), "会话内有效");
  assert.equal(formatSecretRemainingTtl(new Date(now - 1000).toISOString(), now), "已过期");
  assert.equal(formatSecretRemainingTtl(new Date(now + 15 * 60_000).toISOString(), now), "剩余 15 分钟");
  assert.equal(formatSecretRemainingTtl(new Date(now + 90 * 60_000).toISOString(), now), "剩余 1 小时 30 分钟");
});

test("credential labels never reuse a login, a URL with credentials, or its query string", () => {
  const result = buildSecretCreatePayload("a", {
    ...createInitialDraft(), username: "private-user", url: "https://example.test/?private=demo",
  });
  assert.equal(result.ok, true);
  if (!result.ok) return;
  const snippet = formatSecretPromptReference({
    id: "sec_demo", label: result.input.label, fieldNames: result.input.fields.map((field) => field.name),
  });
  assert.doesNotMatch(snippet, /private|example\.test/);
  assert.equal(buildSecretCreatePayload("a", { ...createInitialDraft(), url: "https://example.test" }).ok, false);
});

test("secretInputSettings defaults to disabled", () => {
  assert.deepEqual(secretInputSettings.schema.parse({}), { enabled: false });
});

test("registerSecretInputPills uses one global active summary watch, avoids per-agent watches, and handles reload/recreation races", async () => {
  const { outputText } = ts.transpileModule(readFileSync(new URL("./popover.tsx", import.meta.url), "utf8"), {
    fileName: "./popover.tsx",
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
  });
  const runner = compileFunction(outputText, ["exports", "require"]) as (
    exports: Record<string, unknown>,
    require: (id: string) => unknown,
  ) => unknown;
  const modExports: Record<string, unknown> = {};
  runner(modExports, (id: string) => {
    if (id === "../../shared/secret-input") return sharedSecretInput;
    if (id === "./form") return formModule;
    if (id === "react" || id === "react/jsx-runtime") {
      return { jsx: () => null, jsxs: () => null, Fragment: Symbol("Fragment"), useMemo: (f: () => unknown) => f(), useState: (v: unknown) => [v, () => {}] };
    }
    if (id === "react-native" || id === "@getpaseo/plugin/client" || id === "@getpaseo/plugin/client/ui" || id === "./password-library" || id === "./store" || id === "../ui/primitives" || id === "../ui/tokens") {
      return {};
    }
    throw new Error(`Unexpected import: ${id}`);
  });

  const registerSecretInputPills = modExports.registerSecretInputPills as (client: unknown) => () => void;

  type AgentListener = {
    snapshot: (payload: { entries: Array<{ agent: { id: string; workspaceId: string } }> }) => void;
    update: (message: { type: string; payload: { kind: string; agent?: { id: string; workspaceId: string }; agentId?: string } }) => void;
  };
  let agentListener: AgentListener | null = null;
  const pills = new Map<string, {
    workspaceId: string;
    initial: { icon?: string; label?: string; title?: string };
    updates: Array<{ icon?: string; label?: string; title?: string }>;
  }>();
  const watches: Array<{
    sub: unknown;
    callback: (snapshot: { agents: Array<{ agentId: string; count: number; hasPending: boolean }> }) => void;
    released: boolean;
  }> = [];

  const client = {
    addComposerPill({ agentId, workspaceId, button }: { agentId: string; workspaceId: string; button: { icon?: string; label?: string; title?: string } }) {
      const record = { workspaceId, initial: button, updates: [] as Array<{ icon?: string; label?: string; title?: string }> };
      pills.set(agentId, record);
      return {
        update(patch: { icon?: string; label?: string; title?: string }) {
          record.updates.push(patch);
        },
        remove() {
          if (pills.get(agentId) === record) pills.delete(agentId);
        },
      };
    },
    subscribe(sub: unknown, _input: unknown, callback: (snapshot: { agents: Array<{ agentId: string; count: number; hasPending: boolean }> }) => void) {
      const record = { sub, callback, released: false };
      watches.push(record);
      return {
        async release() {
          record.released = true;
        },
      };
    },
    paseo: {
      agents: {
        async list() {
          return {
            subscription: {
              subscribe(listener: AgentListener) {
                agentListener = listener;
                return () => {
                  agentListener = null;
                };
              },
              async release() {},
            },
          };
        },
      },
    },
  };

  const cleanup = registerSecretInputPills(client);
  try {
    assert.equal(watches.length, 1);
    assert.equal(watches[0]!.sub, watchActiveSecretsSub);

    watches[0]!.callback({
      agents: [{ agentId: "a1", count: 2, hasPending: true }],
    });

    await new Promise((resolve) => setImmediate(resolve));
    assert.ok(agentListener);
    (agentListener as AgentListener).snapshot({
      entries: [
        { agent: { id: "a1", workspaceId: "ws-1" } },
        { agent: { id: "a2", workspaceId: "ws-1" } },
        { agent: { id: "a3", workspaceId: "ws-2" } },
      ],
    });

    assert.equal(watches.length, 1);
    assert.equal(pills.size, 3);
    assert.equal(pills.get("a1")?.initial.label, "凭据待确认");
    assert.equal(pills.get("a1")?.initial.icon, "AlertTriangle");
    assert.equal(pills.get("a2")?.initial.label, "加密输入");

    (agentListener as AgentListener).update({
      type: "agent_update",
      payload: { kind: "upsert", agent: { id: "a1", workspaceId: "ws-2" } },
    });
    assert.equal(pills.get("a1")?.workspaceId, "ws-2");
    assert.equal(pills.get("a1")?.initial.label, "凭据待确认");

    watches[0]!.callback({
      agents: [
        { agentId: "a1", count: 2, hasPending: false },
        { agentId: "a2", count: 1, hasPending: false },
      ],
    });
    assert.equal(pills.get("a1")?.updates.at(-1)?.label, "加密输入 (2)");
    assert.equal(pills.get("a2")?.updates.at(-1)?.label, "加密输入 (1)");

    watches[0]!.callback({ agents: [] });
    assert.equal(pills.get("a1")?.updates.at(-1)?.label, "加密输入");
    assert.equal(pills.get("a2")?.updates.at(-1)?.label, "加密输入");
  } finally {
    cleanup();
  }
  assert.equal(watches[0]!.released, true);
});

test("useAgentSecrets scopes React Query keys by hostId to prevent cross-host cache collision", () => {
  const { outputText } = ts.transpileModule(readFileSync(new URL("./store.ts", import.meta.url), "utf8"), {
    fileName: "./store.ts",
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
  });
  const runner = compileFunction(outputText, ["exports", "require"]) as (
    exports: Record<string, unknown>,
    require: (id: string) => unknown,
  ) => unknown;
  const queryKeys: unknown[][] = [];
  const modExports: Record<string, unknown> = {};
  runner(modExports, (id: string) => {
    if (id === "../../shared/secret-input") return sharedSecretInput;
    if (id === "react") {
      return { useMemo: (fn: () => unknown) => fn(), useState: (v: unknown) => [v, () => {}] };
    }
    if (id === "@getpaseo/plugin/client") {
      return { useRpc: () => async () => ({}), useSubscription: () => {} };
    }
    if (id === "@tanstack/react-query") {
      return {
        useQueryClient: () => ({ cancelQueries: async () => {}, setQueryData: () => {}, invalidateQueries: async () => {} }),
        useQuery: (opts: { queryKey: unknown[] }) => {
          queryKeys.push(opts.queryKey);
          return { isPending: false, isError: false, data: { agentId: "a1", secrets: [], toolsReady: true } };
        },
        useMutation: () => ({ isPending: false, mutateAsync: async () => ({}) }),
      };
    }
    throw new Error(`Unexpected import: ${id}`);
  });

  const secretInputQueryKey = modExports.secretInputQueryKey as (hostId: string, agentId: string) => readonly unknown[];
  const useAgentSecrets = modExports.useAgentSecrets as (agentId: string, hostId?: string) => unknown;

  assert.deepEqual(secretInputQueryKey("host-a", "agent-1"), ["paseo-plus", "secret-input", "host-a", "agent-1"]);
  assert.notDeepEqual(secretInputQueryKey("host-a", "agent-1"), secretInputQueryKey("host-b", "agent-1"));

  useAgentSecrets("agent-1", "host-a");
  useAgentSecrets("agent-1", "host-b");
  assert.deepEqual(queryKeys, [
    ["paseo-plus", "secret-input", "host-a", "agent-1"],
    ["paseo-plus", "secret-input", "host-b", "agent-1"],
  ]);
});
