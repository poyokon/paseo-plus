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
    if (id === "react-native" || id === "@getpaseo/plugin/client" || id === "@getpaseo/plugin/client/ui" || id === "./approval" || id === "./password-library" || id === "./store" || id === "../ui/primitives" || id === "../ui/tokens") {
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
    assert.equal(pills.get("a2")?.initial.label, "凭据");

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
    assert.equal(pills.get("a1")?.updates.at(-1)?.label, "凭据 (2)");
    assert.equal(pills.get("a2")?.updates.at(-1)?.label, "凭据 (1)");

    watches[0]!.callback({ agents: [] });
    assert.equal(pills.get("a1")?.updates.at(-1)?.label, "凭据");
    assert.equal(pills.get("a2")?.updates.at(-1)?.label, "凭据");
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

const { createRenderer, findAll, findPressables, collectText, compileTsx } = await import("../../test-support/tsx-renderer");
const vaultContracts = await import("../../shared/vaultwarden");
const uiTokens = await import("../ui/tokens");

async function libraryFixture(action?: "save" | "use", dark = false) {
  const r = createRenderer();
  const calls: Array<{ name: string; input: Record<string, unknown> }> = [];
  const item = { id: "71f31851-ab2e-4ae3-b2aa-b0acdd26a2ed", username: "API Key", name: "Example API", available: true, site: "example.org" };
  const rpc = ({ name }: { name: string }) => async (input: Record<string, unknown>) => {
    calls.push({ name, input });
    if (name === "vaultwarden.state") return "ready";
    if (name === "vaultwarden.unlock") return { session: "f".repeat(64) };
    if (name === "vaultwarden.list") return { items: [item], collections: [] };
    if (name === "vaultwarden.answer") return action === "save" ? "saved" : "authorized";
    return true;
  };
  const primitives = {};
  const modules: Record<string, unknown> = {
    react: r.react, "react/jsx-runtime": r.reactRuntime,
    "react-native": { Pressable: "Pressable", View: "View", Text: "Text", Platform: { OS: "ios" } },
    "@getpaseo/plugin/client": { useRpc: rpc },
    "@getpaseo/plugin/client/ui": { ScrollView: "ScrollView", Icon: "Icon", TextInput: "TextInput",
      useToast: () => ({ show() {}, error() {} }) },
    "../../shared/vaultwarden": vaultContracts, "../ui/primitives": primitives,
    "./tokens": uiTokens, "../ui/tokens": uiTokens,
  };
  compileTsx(new URL("../ui/primitives.tsx", import.meta.url))(primitives, id => modules[id]);
  const library: Record<string, unknown> = {};
  compileTsx(new URL("./password-library.tsx", import.meta.url))(library, id => modules[id]);
  const colors = dark ? { foreground: "#f5f5f5", foregroundMuted: "#b6b9c5", surface0: "#14161a", surface1: "#21242b",
    surface2: "#303441", accent: "#91baff", accentForeground: "#121826", border: "#656975" } :
    { foreground: "#161924", foregroundMuted: "#535a69", surface0: "#ffffff", surface1: "#f5f7fa",
      surface2: "#e6ebf1", accent: "#2356ae", accentForeground: "#ffffff", border: "#8892a0" };
  const request = action && { action, purpose: "检查服务连接", id: "338d7d5e-f522-4dce-a855-3daa9ed93162",
    agentId: "a", kind: "apiKey", name: "Example API", site: "https://example.org", busy: false };
  const root = r.render(r.reactRuntime.jsx(library.PasswordLibrary, { theme: { colors }, request, inline: !!action }));
  const ref = findAll(root, n => typeof n.props.ref === "function")[0].props.ref as (node: unknown) => void;
  ref({});
  await Promise.resolve();
  const tree = () => r.rerender();
  function input(label: string, value: string) {
    const node = findAll(tree(), n => n.type === "TextInput" && n.props.accessibilityLabel === label)[0];
    assert.ok(node, label);
    (node.props.onChangeText as (value: string) => void)(value);
  }
  async function press(label: string) {
    const node = findPressables(tree(), label)[0];
    assert.ok(node && !node.props.disabled, label);
    (node.props.onPress as () => void)();
    await new Promise(resolve => setImmediate(resolve));
  }
  const locked = tree();
  input("PIN", "01234");
  await press("解锁");
  return { tree, input, press, calls, locked, colors, close: () => ref(null) };
}

for (const dark of [false, true]) {
  test("credential card hides public defaults and sends the key only on explicit save, dark=" + dark, async t => {
    const ui = await libraryFixture("save", dark);
    t.after(ui.close);
    assert.deepEqual(findAll(ui.tree(), n => n.type === "TextInput").map(n => n.props.accessibilityLabel), ["密钥"]);
    ui.input("密钥", "synthetic-test");
    assert.ok(!collectText(ui.tree()).includes("synthetic-test"));
    await ui.press("展开详情");
    assert.ok(findAll(ui.tree(), n => n.props.value === "API Key").length);
    assert.ok(!ui.calls.some(call => call.name === "vaultwarden.answer"));
    await ui.press("保存到个人库");
    const answer = ui.calls.at(-1)!;
    assert.equal(answer.name, "vaultwarden.answer");
    assert.equal(answer.input.action, "save");
    assert.equal((answer.input.login as { target: unknown }).target, null);
  });
  test("use card waits for item selection and approval without requesting plaintext, dark=" + dark, async t => {
    const ui = await libraryFixture("use", dark);
    t.after(ui.close);
    assert.equal(findPressables(ui.tree(), "复制").length, 0);
    await ui.press("Example API 详情");
    assert.equal(ui.calls.some(call => call.name === "vaultwarden.answer"), false);
    await ui.press("授权使用一次");
    assert.equal(ui.calls.at(-1)?.input.action, "use");
    assert.ok(!ui.calls.some(call => call.name === "vaultwarden.reveal"));
  });
}
test("credential library keeps lock and logout out of the main toolbar", async t => {
  const ui = await libraryFixture();
  t.after(ui.close);
  assert.equal(findPressables(ui.tree(), "退出登录").length, 0);
  assert.equal(findPressables(ui.tree(), "复制").length, 1);
  await ui.press("更多操作");
  await ui.press("锁定");
  assert.ok(findAll(ui.tree(), n => n.props.accessibilityLabel === "PIN").length);
  assert.equal(ui.calls.at(-1)?.name, "vaultwarden.lock");
});
