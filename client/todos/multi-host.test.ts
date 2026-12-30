import assert from "node:assert/strict";
import { after, test } from "node:test";
import { setImmediate as yieldToEventLoop } from "node:timers/promises";
import type { PluginHostSummary } from "@getpaseo/plugin/client";
import type { BotRecord } from "../../shared/bots";
import type { Todo, TodoDeletion, TodoSnapshot } from "../../shared/todos";
import type { TodoHostClient, TodoHostRegistry } from "./host-registry";
import { registerLocalTs } from "../../test-support/local-ts.mjs";

const loader = registerLocalTs();
after(() => loader.deregister());

const todoContracts = await import("../../shared/todos");
const todoText = await import("../../shared/todo-text");
const todoModel = await import("./model");
const todoHostRegistry = await import("./host-registry");
const botContracts = await import("../../shared/bots");
const botLaunch = await import("../bots/launch");
const deviceQueue = await import("../sidebar-view/device-queue");
const uiTokens = await import("../ui/tokens");
const previewExamples = await import("../observatory/preview");
const localTime = await import("../observatory/local-time");
const componentRenderer = await import("../../test-support/component-renderer");

const compileTsx = (path: string) => componentRenderer.compileTsx(path, import.meta.url);
const { createTestRenderer, collectText, findAll } = componentRenderer;

const loadPrimitives = compileTsx("../ui/primitives.tsx");
const loadDialogs = compileTsx("./dialogs.tsx");
const loadView = compileTsx("./view.tsx");
const loadOverview = compileTsx("./overview.tsx");
const loadScreen = compileTsx("./screen.tsx");
const loadBotsScreen = compileTsx("../bots/screen.tsx");

const baseTheme = {
  colors: {
    surface0: "#0D0E11",
    surface1: "#14161B",
    surface2: "#1C1F28",
    border: "#23262E",
    foreground: "#F3F4F6",
    foregroundMuted: "#9BA1AE",
    accent: "#5E6AD2",
    accentForeground: "#FFFFFF",
    statusWarning: "#F59E0B",
    statusSuccess: "#10B981",
    statusDanger: "#EF4444",
    statusInfo: "#60A5FA",
  },
};

function makeTodo(overrides: Partial<Todo> & { id: string }): Todo {
  const stamp = "2026-12-29T10:00:00Z";
  return todoContracts.todoSchema.parse({
    title: overrides.title ?? `Todo ${overrides.id}`,
    source: overrides.source ?? { kind: "manual" },
    status: overrides.status ?? "open",
    pinned: overrides.pinned ?? false,
    note: overrides.note ?? "",
    summary: overrides.summary ?? "",
    excerpt: overrides.excerpt ?? "",
    createdAt: overrides.createdAt ?? stamp,
    updatedAt: overrides.updatedAt ?? stamp,
    ...overrides,
  });
}

function createFakeTodoClient(serverId: string) {
  const rpcCalls: { name: string; input: unknown }[] = [];
  let pushTodos: ((snapshot: TodoSnapshot) => void) | null = null;
  let closeTodos: ((info: { error?: Error }) => void) | null = null;
  let pushDeletions: ((event: { requests: TodoDeletion[] }) => void) | null = null;
  let closeDeletions: ((info: { error?: Error }) => void) | null = null;
  let releasedTodos = 0;
  let releasedDeletions = 0;

  const client = {
    paseo: {
      hosts: {
        list: async () => ({ self: { serverId } }),
      },
    },
    async rpc(contract: { name: string }, input: unknown) {
      rpcCalls.push({ name: contract.name, input });
      if (contract.name === todoContracts.createTodo.name) {
        const req = input as { title: string; note: string; summary: string };
        return makeTodo({ id: `created-${serverId}`, title: req.title, note: req.note, summary: req.summary });
      }
      if (contract.name === todoContracts.updateTodo.name) {
        const req = input as { id: string; changes: Partial<Todo> };
        return makeTodo({ id: req.id, ...req.changes });
      }
      if (contract.name === todoContracts.deleteTodo.name) {
        return { deleted: true };
      }
      if (contract.name === todoContracts.decideTodoDeletion.name) {
        const req = input as { approve: boolean };
        return { deleted: req.approve };
      }
      if (contract.name === todoContracts.captureTodo.name) {
        return { todo: makeTodo({ id: `captured-${serverId}` }), archived: false };
      }
      throw new Error(`Unexpected RPC: ${contract.name}`);
    },
    subscribe(
      contract: { name: string },
      _input: unknown,
      callback: (event: unknown) => void,
      options?: { onClosed?: (info: { error?: Error }) => void },
    ) {
      if (contract.name === todoContracts.watchTodos.name) {
        pushTodos = callback as (snapshot: TodoSnapshot) => void;
        closeTodos = options?.onClosed ?? null;
        return {
          ready: Promise.resolve(),
          release: async () => { releasedTodos += 1; },
        };
      }
      assert.equal(contract.name, todoContracts.watchTodoDeletions.name);
      pushDeletions = callback as (event: { requests: TodoDeletion[] }) => void;
      closeDeletions = options?.onClosed ?? null;
      return {
        ready: Promise.resolve(),
        release: async () => { releasedDeletions += 1; },
      };
    },
  };

  return {
    client: client as unknown as TodoHostClient,
    rpcCalls,
    get releasedTodos() { return releasedTodos; },
    get releasedDeletions() { return releasedDeletions; },
    pushTodos(todos: Todo[], error?: string) {
      pushTodos?.({ todos, ...(error ? { error } : {}) });
    },
    closeTodos(error?: Error) {
      closeTodos?.({ error });
    },
    pushDeletions(requests: TodoDeletion[]) {
      pushDeletions?.({ requests });
    },
    closeDeletions(error?: Error) {
      closeDeletions?.({ error });
    },
  };
}

test("todoHosts uses Symbol.for singleton and connectTodoHost manages subscriptions, errors, reconnect, and cleanup", async (t) => {
  const symbolKey = Symbol.for("paseo-plus.todo-hosts.v1");
  assert.equal((globalThis as Record<symbol, unknown>)[symbolKey], todoHostRegistry.todoHosts);

  const registry = todoHostRegistry.createTodoHostRegistry();
  const hostA = createFakeTodoClient("host-a");
  const hostB = createFakeTodoClient("host-b");

  const stopA = todoHostRegistry.connectTodoHost(hostA.client, { registry, baseRetryDelayMs: 20, maxRetryDelayMs: 40 });
  const stopB = todoHostRegistry.connectTodoHost(hostB.client, { registry, baseRetryDelayMs: 20, maxRetryDelayMs: 40 });
  t.after(() => {
    stopA();
    stopB();
  });

  await yieldToEventLoop();
  assert.equal(registry.read().size, 2);

  hostA.pushTodos([makeTodo({ id: "t-a", title: "Alpha" }), makeTodo({ id: "t-a-done", status: "done" })]);
  hostB.pushTodos([makeTodo({ id: "t-b", title: "Beta" })]);

  const delReq: TodoDeletion = {
    requestId: "11111111-1111-4111-8111-111111111111",
    id: "t-b",
    title: "Beta",
    source: { kind: "manual" },
    agentId: "agent-b",
  };
  hostB.pushDeletions([delReq]);

  assert.equal(registry.read().get("host-a")?.todos.length, 2);
  assert.equal(registry.read().get("host-b")?.deletionRequests.length, 1);

  // Route RPC via registry
  await registry.read().get("host-b")!.updateTodo({ id: "t-b", changes: { pinned: true } });
  assert.equal(hostA.rpcCalls.length, 0);
  assert.equal(hostB.rpcCalls[0]?.name, todoContracts.updateTodo.name);

  // Host B connection drops -> sets error & clears stale todos without breaking Host A
  hostB.closeTodos(new Error("connection lost"));
  assert.ok(registry.read().get("host-b")?.error);
  assert.equal(registry.read().get("host-b")?.todos.length, 0);
  assert.equal(registry.read().get("host-a")?.error, null);
  assert.equal(registry.read().get("host-a")?.todos.length, 2);

  // Fleet sidebar summary keeps Host A's open count (1) AND reports hasError=true
  const hosts: PluginHostSummary[] = [
    { serverId: "host-a", label: "Mac", status: "online" },
    { serverId: "host-b", label: "Linux", status: "online" },
  ];
  const summary = todoHostRegistry.summarizeFleetTodos(registry.read(), hosts);
  assert.equal(summary.openCount, 1);
  assert.equal(summary.hasError, true);
  assert.deepEqual(summary.errorHostIds, ["host-b"]);

  // Cleanup disposes subscriptions and removes from registry
  stopB();
  assert.equal(registry.read().has("host-b"), false);
  assert.ok(hostB.releasedTodos >= 1);
  assert.ok(hostB.releasedDeletions >= 1);
  stopA();
  assert.equal(registry.read().size, 0);
});

test("queryScopedTodos and groupScopedTodos search by host label and keep distinct keys across hosts", () => {
  const tA = makeTodo({ id: "same-id", title: "Fix login", status: "open", updatedAt: "2026-12-29T10:00:00Z" });
  const tB = makeTodo({ id: "same-id", title: "Fix billing", status: "blocked", updatedAt: "2026-12-29T11:00:00Z" });
  const entries = [
    { key: todoModel.scopedTodoKey("host-a", tA.id), hostId: "host-a", hostLabel: "Mac Studio", todo: tA },
    { key: todoModel.scopedTodoKey("host-b", tB.id), hostId: "host-b", hostLabel: "Linux Server", todo: tB },
  ];

  const byHostSearch = todoModel.queryScopedTodos(entries, {}, "linux");
  assert.equal(byHostSearch.length, 1);
  assert.equal(byHostSearch[0]?.hostId, "host-b");

  const grouped = todoModel.groupScopedTodos(entries, "status");
  assert.equal(grouped.length, 2);
  assert.notEqual(grouped[0]?.items[0]?.key, grouped[1]?.items[0]?.key);
});

function mountMultiHostTodos(options: {
  hosts: PluginHostSummary[];
  currentHostId: string;
  registry: TodoHostRegistry;
  workspacesByHost?: Record<string, { id: string }[]>;
  botsByHost?: Record<string, BotRecord[]>;
}) {
  const renderer = createTestRenderer();
  const navigationCalls = {
    openWorkspace: [] as { workspaceId: string; serverId?: string }[],
  };
  const draftCalls: unknown[][] = [];
  const toastErrors: string[] = [];
  const toastMessages: string[] = [];

  const botHostMap = new Map(
    Object.entries(options.botsByHost ?? {}).map(([hostId, bots]) => [
      hostId,
      { bots, upstream: new Map(), sessions: new Map() },
    ]),
  );

  const device = {
    status: "ready" as const,
    values: todoContracts.defaultView,
    revision: "1",
    async save() { return true; },
    async reload() {},
  };

  const pluginClient = {
    useHosts: () => options.hosts,
    useSettings: () => device,
    useAgent: () => null,
    useAgents: () => [],
    useProjects: () => [],
    useProject: () => null,
    useComposer: () => ({ context: "agent" }),
    useWorkspaces: (query?: { hosts?: string[] }) => {
      const target = query?.hosts ?? [options.currentHostId];
      return target.flatMap((hostId) => options.workspacesByHost?.[hostId] ?? []);
    },
    useSubscription: () => ({ status: "live" }),
    useRpc: () => async () => { throw new Error("Unexpected fallback local useRpc call"); },
  };

  const clientUi = {
    copyText: async () => {},
    Icon: "Icon",
    ScrollView: "ScrollView",
    SidebarRow: "SidebarRow",
    TextInput: "TextInput",
    Modal: Object.assign(
      ({ open, title, children }: { open: boolean; title?: string; children: unknown }) => (open ? [title, children] : null),
      { Content: ({ children }: { children: unknown }) => children },
    ),
    useToast: () => ({
      show(message: string) { toastMessages.push(message); },
      error(message: string) { toastErrors.push(message); },
    }),
  };

  const reactNative = {
    Platform: { OS: "web" },
    StyleSheet: { create: (s: unknown) => s, hairlineWidth: 1 },
    View: "View",
    Text: "Text",
    Pressable: "Pressable",
    Switch: "Switch",
  };

  const mods: Record<string, unknown> = {
    "react": renderer.react,
    "react/jsx-runtime": renderer.reactRuntime,
    "react-native": reactNative,
    "@getpaseo/plugin/client": pluginClient,
    "../insights/projects": { useVisibleProjects: pluginClient.useProjects },
    "@getpaseo/plugin/client/ui": clientUi,
    "../../shared/bots": botContracts,
    "../../shared/todos": todoContracts,
    "../../shared/todo-text": todoText,
    "../observatory/preview": previewExamples,
    "../observatory/local-time": localTime,
    "./local-time": localTime,
    "../sidebar-view/device-queue": deviceQueue,
    "../ui/tokens": uiTokens,
    "./tokens": uiTokens,
    "./model": todoModel,
    "./host-registry": {
      ...todoHostRegistry,
      useTodoHosts: () => options.registry.read(),
      getTodoHost: (id: string) => options.registry.read().get(id),
    },
    "../bots/store": {
      useBotList: () => ({ snapshot: { hostId: options.currentHostId, bots: options.botsByHost?.[options.currentHostId] ?? [] } }),
      useBotHosts: () => botHostMap,
    },
    "../bots/use-upstream": {
      useUpstreamBots: () => ({ data: { bots: [] } }),
    },
  };

  function loadMod(fn: (exports: Record<string, unknown>, require: (id: string) => unknown) => unknown) {
    const exp: Record<string, unknown> = {};
    fn(exp, (id: string) => {
      if (id in mods) return mods[id];
      throw new Error(`Unexpected require in todos multi-host test: ${id}`);
    });
    return exp;
  }

  mods["../ui/primitives"] = loadMod(loadPrimitives);
  mods["../observatory/kit"] = { Segmented: () => null };
  mods["./dialogs"] = loadMod(loadDialogs);
  mods["./view"] = loadMod(loadView);
  mods["./overview"] = loadMod(loadOverview);
  const screenMod = loadMod(loadScreen) as {
    TodosSidebarItem: (props: Record<string, unknown>) => unknown;
    TodosScreen: (props: Record<string, unknown>) => unknown;
  };

  return { renderer, screenMod, navigationCalls, draftCalls, toastErrors, toastMessages };
}

test("TodosSidebarItem sums open todos across online hosts and shows alert without masking count when one host errors", async (t) => {
  const registry = todoHostRegistry.createTodoHostRegistry();
  const hostA = createFakeTodoClient("host-a");
  const hostB = createFakeTodoClient("host-b");
  const hostC = createFakeTodoClient("host-c");

  const hostBDraftCalls: unknown[][] = [];
  const stopA = todoHostRegistry.connectTodoHost(hostA.client, { registry, baseRetryDelayMs: 5000 });
  const stopB = todoHostRegistry.connectTodoHost(hostB.client, {
    registry,
    baseRetryDelayMs: 5000,
    openDraft: (...args: unknown[]) => { hostBDraftCalls.push(args); },
  });
  const stopC = todoHostRegistry.connectTodoHost(hostC.client, { registry, baseRetryDelayMs: 5000 });
  t.after(() => { stopA(); stopB(); stopC(); });
  await yieldToEventLoop();

  hostA.pushTodos([
    makeTodo({ id: "a1", status: "open" }),
    makeTodo({ id: "a2", status: "in_progress" }),
    makeTodo({ id: "a3", status: "done" }),
  ]);
  hostB.closeTodos(new Error("host B unreachable"));
  hostC.pushTodos([makeTodo({ id: "c1", status: "open" })]);

  const harness = mountMultiHostTodos({
    hosts: [
      { serverId: "host-a", label: "Mac", status: "online" },
      { serverId: "host-b", label: "Linux", status: "online" },
      { serverId: "host-c", label: "Offline", status: "offline" },
    ],
    currentHostId: "host-a",
    registry,
  });

  const tree = harness.renderer.render({
    type: harness.screenMod.TodosSidebarItem,
    key: null,
    props: {
      theme: baseTheme,
      host: { id: "host-a", label: "Mac" },
      currentScreen: null,
      openScreen() {},
    },
  });

  const row = findAll(tree, (n) => n.type === "SidebarRow")[0];
  assert.ok(row);
  const icons = findAll(row.props.trailing, (n) => n.type === "Icon" && n.props.name === "AlertCircle");
  assert.equal(icons.length, 1, "should show AlertCircle when one host errors");
  assert.equal(collectText(row.props.trailing).trim(), "2", "should still show open count from healthy online hosts");
});

test("TodosScreen aggregates multi-host todos and deletions, routes all CRUD/workspace/bot actions to owning host, and supports target host on create", async (t) => {
  const registry = todoHostRegistry.createTodoHostRegistry();
  const hostA = createFakeTodoClient("host-a");
  const hostB = createFakeTodoClient("host-b");

  const hostBDraftCalls: unknown[][] = [];
  const stopA = todoHostRegistry.connectTodoHost(hostA.client, { registry, baseRetryDelayMs: 5000 });
  const stopB = todoHostRegistry.connectTodoHost(hostB.client, {
    registry,
    baseRetryDelayMs: 5000,
    openDraft: (...args: unknown[]) => { hostBDraftCalls.push(args); },
  });
  t.after(() => { stopA(); stopB(); });
  await yieldToEventLoop();

  const todoA = makeTodo({ id: "todo-a", title: "Alpha Task", status: "open" });
  const todoB = makeTodo({
    id: "todo-b",
    title: "Beta Workspace Task",
    status: "open",
    source: { kind: "workspace", workspaceId: "ws-b", projectName: "Repo B" },
  });
  const todoBManual = makeTodo({
    id: "todo-b-manual",
    title: "Beta Manual Task",
    status: "open",
    source: { kind: "manual" },
  });

  hostA.pushTodos([todoA]);
  hostB.pushTodos([todoB, todoBManual]);
  hostB.pushDeletions([{
    requestId: "22222222-2222-4222-8222-222222222222",
    id: "todo-b",
    title: "Beta Workspace Task",
    source: { kind: "workspace", workspaceId: "ws-b", projectName: "Repo B" },
    agentId: "agent-b",
  }]);

  const botA = { id: "bot-a", name: "Alpha Bot", runtime: { provider: "codex", model: "m" } } as unknown as BotRecord;
  const botB = { id: "bot-b", name: "Beta Bot", runtime: { provider: "codex", model: "m" } } as unknown as BotRecord;

  const harness = mountMultiHostTodos({
    hosts: [
      { serverId: "host-a", label: "Mac Studio", status: "online" },
      { serverId: "host-b", label: "Linux Server", status: "online" },
    ],
    currentHostId: "host-a",
    registry,
    workspacesByHost: {
      "host-a": [{ id: "ws-a" }],
      "host-b": [{ id: "ws-b" }],
    },
    botsByHost: {
      "host-a": [botA],
      "host-b": [botB],
    },
  });

  const screenProps = {
    theme: baseTheme,
    host: { id: "host-a", label: "Mac Studio" },
    layout: { compact: false },
    params: {},
    launcher: { openDraft: (...args: unknown[]) => harness.draftCalls.push(args) },
    navigation: {
      openWorkspace: (target: { workspaceId: string; serverId?: string }) => harness.navigationCalls.openWorkspace.push(target),
    },
    clearCapture() {},
  };

  let tree = harness.renderer.render({ type: harness.screenMod.TodosScreen, key: null, props: screenProps });
  const text = collectText(tree);
  assert.ok(text.includes("全部主机"), "multi-host TodosScreen should render host switcher");
  assert.ok(text.includes("Alpha Task"), "should show Host A todos");
  assert.ok(text.includes("Beta Workspace Task"), "should show Host B todos");
  assert.ok(text.includes("[Linux Server] 会话请求删除待办及断点记录"), "should aggregate Host B deletion requests with host label");

  // 1. Approve Host B deletion request -> routes to hostB, NOT hostA!
  const approveDelBtn = findAll(tree, (n) => n.type === "Pressable" && collectText(n).trim() === "确认删除")[0];
  assert.ok(approveDelBtn);
  await (approveDelBtn.props.onPress as () => Promise<void>)();
  await yieldToEventLoop();
  assert.equal(hostA.rpcCalls.length, 0);
  assert.equal(hostB.rpcCalls.some((c) => c.name === todoContracts.decideTodoDeletion.name), true);

  // 2. Open Beta Workspace Task detail -> jump to workspace must pass serverId="host-b"
  const openBetaWs = findAll(tree, (n) => n.type === "Pressable" && n.props.accessibilityLabel === "详情 · Beta Workspace Task")[0];
  assert.ok(openBetaWs);
  (openBetaWs.props.onPress as () => void)();
  tree = harness.renderer.rerender();

  // 2a. Quick-edit pin inside Beta Workspace Task detail -> routes updateTodo to hostB!
  const detailPinBtns = findAll(tree, (n) => n.type === "Pressable" && n.props.accessibilityLabel === "置顶");
  assert.ok(detailPinBtns.length >= 1);
  await (detailPinBtns[detailPinBtns.length - 1].props.onPress as () => Promise<void>)();
  await yieldToEventLoop();
  assert.equal(
    hostB.rpcCalls.some((c) => c.name === todoContracts.updateTodo.name && (c.input as { id: string }).id === "todo-b"),
    true,
    "quick-edit on Host B todo must route updateTodo to Host B",
  );
  assert.equal(hostA.rpcCalls.some((c) => c.name === todoContracts.updateTodo.name), false);

  // 2b. Edit dialog on Beta Workspace Task -> routes updateTodo to hostB!
  const editBtn = findAll(tree, (n) => n.type === "Pressable" && collectText(n).trim() === "编辑")[0];
  assert.ok(editBtn);
  (editBtn.props.onPress as () => void)();
  tree = harness.renderer.rerender();
  const editNoteInput = findAll(tree, (n) => n.type === "TextInput" && n.props.accessibilityLabel === "备注")[0];
  assert.ok(editNoteInput);
  (editNoteInput.props.onChangeText as (v: string) => void)("Updated on Host B");
  tree = harness.renderer.rerender();
  const editSaveBtn = findAll(tree, (n) => n.type === "Pressable" && collectText(n).trim() === "保存")[0];
  assert.ok(editSaveBtn && !editSaveBtn.props.disabled);
  await (editSaveBtn.props.onPress as () => Promise<void>)();
  await yieldToEventLoop();
  assert.equal(
    hostB.rpcCalls.some(
      (c) =>
        c.name === todoContracts.updateTodo.name &&
        (c.input as { id: string; changes?: { note?: string } }).changes?.note === "Updated on Host B",
    ),
    true,
    "TodoEditor save on Host B todo must route updateTodo to Host B",
  );
  assert.equal(hostA.rpcCalls.some((c) => c.name === todoContracts.updateTodo.name), false);
  tree = harness.renderer.rerender();

  const continueWsBtn = findAll(tree, (n) => n.type === "Pressable" && collectText(n).trim() === "继续处理")[0];
  assert.ok(continueWsBtn, "should detect ws-b is active on Host B and show 继续处理");
  (continueWsBtn.props.onPress as () => void)();
  assert.deepEqual(harness.navigationCalls.openWorkspace, [{ workspaceId: "ws-b", serverId: "host-b" }]);

  // 3. Delete Beta Workspace Task -> routes deleteTodo to hostB!
  const delBtn = findAll(tree, (n) => n.type === "Pressable" && collectText(n).trim() === "删除")[0];
  assert.ok(delBtn);
  (delBtn.props.onPress as () => void)();
  tree = harness.renderer.rerender();
  const confirmDelButtons = findAll(tree, (n) => n.type === "Pressable" && collectText(n).trim() === "确认删除");
  await (confirmDelButtons[confirmDelButtons.length - 1].props.onPress as () => Promise<void>)();
  await yieldToEventLoop();
  assert.equal(hostB.rpcCalls.some((c) => c.name === todoContracts.deleteTodo.name), true);
  assert.equal(hostA.rpcCalls.some((c) => c.name === todoContracts.deleteTodo.name), false);

  // 4. Open Beta Manual Task -> pick Bot to resume -> MUST list Host B's bot (Beta Bot) and openDraft on host-b!
  const openBetaManual = findAll(tree, (n) => n.type === "Pressable" && n.props.accessibilityLabel === "详情 · Beta Manual Task")[0];
  assert.ok(openBetaManual);
  (openBetaManual.props.onPress as () => void)();
  tree = harness.renderer.rerender();
  const pickBotToggle = findAll(tree, (n) => n.type === "Pressable" && collectText(n).trim() === "选 Bot 续接")[0];
  assert.ok(pickBotToggle);
  (pickBotToggle.props.onPress as () => void)();
  tree = harness.renderer.rerender();
  const betaBotBtn = findAll(tree, (n) => n.type === "Pressable" && collectText(n).trim() === "Beta Bot")[0];
  assert.ok(betaBotBtn, "should list Host B's Bot");
  assert.equal(findAll(tree, (n) => n.type === "Pressable" && collectText(n).trim() === "Alpha Bot").length, 0, "must not list Host A's Bot");
  (betaBotBtn.props.onPress as () => void)();
  assert.equal(harness.draftCalls.length, 0, "must not call Host A launcher for Host B todo");
  assert.equal(hostBDraftCalls.length, 1, "must invoke Host B registered openDraft");
  assert.equal(hostBDraftCalls[0]?.[0], "host-b");
  assert.equal(hostBDraftCalls[0]?.[1], "bot-b");

  // 5. Create new todo in "全部主机" view -> switch target host to Host B -> routes createTodo to hostB!
  const newBtn = findAll(tree, (n) => n.type === "Pressable" && collectText(n).trim() === "新建待办")[0];
  assert.ok(newBtn);
  (newBtn.props.onPress as () => void)();
  tree = harness.renderer.rerender();
  const targetHostB = findAll(tree, (n) => n.type === "Pressable" && n.props.accessibilityLabel === "目标主机 · Linux Server")[0];
  assert.ok(targetHostB, "should allow choosing target host in All Hosts create dialog");
  (targetHostB.props.onPress as () => void)();
  tree = harness.renderer.rerender();
  const titleInput = findAll(tree, (n) => n.type === "TextInput" && n.props.accessibilityLabel === "待办标题")[0];
  assert.ok(titleInput);
  (titleInput.props.onChangeText as (v: string) => void)("New Todo On Host B");
  tree = harness.renderer.rerender();
  const saveBtn = findAll(tree, (n) => n.type === "Pressable" && collectText(n).trim() === "保存")[0];
  assert.ok(saveBtn && !saveBtn.props.disabled);
  await (saveBtn.props.onPress as () => Promise<void>)();
  await yieldToEventLoop();
  assert.equal(hostA.rpcCalls.some((c) => c.name === todoContracts.createTodo.name), false, "Host A must not receive createTodo");
  assert.equal(hostB.rpcCalls.some((c) => c.name === todoContracts.createTodo.name), true, "Host B must receive createTodo");

  // 6. Single-host degradation: no host filter bar, no host target picker
  const singleHarness = mountMultiHostTodos({
    hosts: [{ serverId: "host-a", label: "Mac Studio", status: "online" }],
    currentHostId: "host-a",
    registry,
  });
  let singleTree = singleHarness.renderer.render({
    type: singleHarness.screenMod.TodosScreen,
    key: null,
    props: screenProps,
  });
  assert.equal(collectText(singleTree).includes("全部主机"), false, "single-host mode must not show host filter bar");
  const singleNewBtn = findAll(singleTree, (n) => n.type === "Pressable" && collectText(n).trim() === "新建待办")[0];
  (singleNewBtn.props.onPress as () => void)();
  singleTree = singleHarness.renderer.rerender();
  assert.equal(collectText(singleTree).includes("目标主机"), false, "single-host create modal must not show host picker");
});

test("TodosScreen hides stale deletion actions when a host deletion subscription errors while keeping other hosts live", async (t) => {
  const registry = todoHostRegistry.createTodoHostRegistry();
  const hostA = createFakeTodoClient("host-a");
  const hostB = createFakeTodoClient("host-b");
  const hostBDraftCalls: unknown[][] = [];
  const stopA = todoHostRegistry.connectTodoHost(hostA.client, { registry, baseRetryDelayMs: 5000 });
  const stopB = todoHostRegistry.connectTodoHost(hostB.client, {
    registry,
    baseRetryDelayMs: 5000,
    openDraft: (...args: unknown[]) => { hostBDraftCalls.push(args); },
  });
  t.after(() => { stopA(); stopB(); });
  await yieldToEventLoop();

  hostA.pushTodos([makeTodo({ id: "todo-a", title: "Alpha" })]);
  hostB.pushTodos([makeTodo({ id: "todo-b", title: "Beta" })]);
  hostA.pushDeletions([{
    requestId: "33333333-3333-4333-8333-333333333333",
    id: "todo-a",
    title: "Alpha",
    source: { kind: "manual" },
    agentId: "agent-a",
  }]);
  hostB.pushDeletions([{
    requestId: "44444444-4444-4444-8444-444444444444",
    id: "todo-b",
    title: "Beta",
    source: { kind: "manual" },
    agentId: "agent-b",
  }]);

  // Close Host B's deletion subscription -> stale Host B deletion action must be hidden, Host A stays live
  hostB.closeDeletions(new Error("closed"));

  const harness = mountMultiHostTodos({
    hosts: [
      { serverId: "host-a", label: "Mac Studio", status: "online" },
      { serverId: "host-b", label: "Linux Server", status: "online" },
    ],
    currentHostId: "host-a",
    registry,
  });

  const tree = harness.renderer.render({
    type: harness.screenMod.TodosScreen,
    key: null,
    props: {
      theme: baseTheme,
      host: { id: "host-a", label: "Mac Studio" },
      layout: { compact: false },
      params: {},
      launcher: { openDraft() {} },
      navigation: { openWorkspace() {} },
      clearCapture() {},
    },
  });

  const text = collectText(tree);
  assert.ok(text.includes("[Linux Server] 删除请求连接中断"), "should show Host B deletion error notice");
  assert.equal(text.includes("待办 ID todo-b"), false, "must hide stale deletion request for errored Host B");
  assert.ok(text.includes("待办 ID todo-a"), "must keep healthy Host A deletion request visible");
  const confirmBtns = findAll(tree, (n) => n.type === "Pressable" && collectText(n).trim() === "确认删除");
  assert.equal(confirmBtns.length, 1, "only Host A's live deletion confirm button should render");
});

test("TodosScreen cross-host Plus Bot resume routes to Host B launcher/openScreen, passes BotsScreen guard, and errors when remote openDraft is unregistered", async (t) => {
  const registry = todoHostRegistry.createTodoHostRegistry();
  const hostA = createFakeTodoClient("host-a");
  const hostB = createFakeTodoClient("host-b");
  const hostC = createFakeTodoClient("host-c");

  const openScreenCallsA: { screenId: string; params?: Record<string, string> }[] = [];
  const openScreenCallsB: { screenId: string; params?: Record<string, string> }[] = [];
  const launcherA = botLaunch.createBotLauncher((input) => {
    openScreenCallsA.push(input as { screenId: string; params?: Record<string, string> });
  });
  const launcherB = botLaunch.createBotLauncher((input) => {
    openScreenCallsB.push(input as { screenId: string; params?: Record<string, string> });
  });

  const stopA = todoHostRegistry.connectTodoHost(hostA.client, {
    registry,
    baseRetryDelayMs: 5000,
    openDraft: launcherA.openDraft,
  });
  const stopB = todoHostRegistry.connectTodoHost(hostB.client, {
    registry,
    baseRetryDelayMs: 5000,
    openDraft: launcherB.openDraft,
  });
  const stopC = todoHostRegistry.connectTodoHost(hostC.client, {
    registry,
    baseRetryDelayMs: 5000,
  });
  t.after(() => { stopA(); stopB(); stopC(); });
  await yieldToEventLoop();

  const botA = { id: "bot-a", name: "Alpha Bot", runtime: { provider: "codex", model: "m-a" }, threads: [], activeAgentId: null } as unknown as BotRecord;
  const botB = { id: "bot-b", name: "Beta Bot", runtime: { provider: "codex", model: "m-b" }, threads: [], activeAgentId: null } as unknown as BotRecord;
  const botC = { id: "bot-c", name: "Gamma Bot", runtime: { provider: "codex", model: "m-c" }, threads: [], activeAgentId: null } as unknown as BotRecord;

  const todoBBot = makeTodo({
    id: "todo-b-bot",
    title: "Beta Plus Bot Task",
    status: "open",
    source: { kind: "bot", botId: "bot-b", botName: "Beta Bot" },
    note: "Continue deployment verification",
  });
  const todoCBot = makeTodo({
    id: "todo-c-bot",
    title: "Gamma Unregistered Task",
    status: "open",
    source: { kind: "bot", botId: "bot-c", botName: "Gamma Bot" },
  });

  hostA.pushTodos([]);
  hostB.pushTodos([todoBBot]);
  hostC.pushTodos([todoCBot]);

  const harness = mountMultiHostTodos({
    hosts: [
      { serverId: "host-a", label: "Mac Studio", status: "online" },
      { serverId: "host-b", label: "Linux Server", status: "online" },
      { serverId: "host-c", label: "Legacy Box", status: "online" },
    ],
    currentHostId: "host-a",
    registry,
    botsByHost: {
      "host-a": [botA],
      "host-b": [botB],
      "host-c": [botC],
    },
  });

  let tree = harness.renderer.render({
    type: harness.screenMod.TodosScreen,
    key: null,
    props: {
      theme: baseTheme,
      host: { id: "host-a", label: "Mac Studio" },
      layout: { compact: false },
      params: {},
      launcher: launcherA,
      navigation: { openWorkspace() {} },
      clearCapture() {},
    },
  });

  const openBeta = findAll(tree, (n) => n.type === "Pressable" && n.props.accessibilityLabel === "详情 · Beta Plus Bot Task")[0];
  assert.ok(openBeta);
  (openBeta.props.onPress as () => void)();
  tree = harness.renderer.rerender();

  const resumeBeta = findAll(tree, (n) => n.type === "Pressable" && collectText(n).trim() === "继续处理")[0];
  assert.ok(resumeBeta, "Host B Plus Bot todo should show 继续处理 button");
  (resumeBeta.props.onPress as () => void)();

  assert.equal(openScreenCallsA.length, 0, "Host A openScreen must NEVER be called for Host B Plus Bot resume");
  assert.equal(openScreenCallsB.length, 1, "Host B openScreen must be called once");
  assert.equal(openScreenCallsB[0]?.screenId, "bots");
  assert.equal(openScreenCallsB[0]?.params?.hostId, "host-b");
  assert.equal(openScreenCallsB[0]?.params?.botId, "bot-b");
  const draftId = openScreenCallsB[0]?.params?.draftId;
  assert.ok(draftId, "openScreen params must include draftId");
  assert.equal(launcherA.getDraft("host-b", "bot-b", draftId), undefined, "Host A launcher must not hold Host B draft");
  const draftOnB = launcherB.getDraft("host-b", "bot-b", draftId);
  assert.ok(draftOnB, "Host B launcher must hold the created draft");
  assert.ok(draftOnB.text.includes("Beta Plus Bot Task"), "draft text should carry todo continuation");
  assert.ok(draftOnB.text.includes("Continue deployment verification"));

  // Verify real BotsScreen guard: rendering on Host B with launcherB succeeds without mismatch/expiry errors
  function renderRealBotsScreen(targetHostId: string, targetLauncher: typeof launcherA, targetBots: BotRecord[], params: Record<string, string>) {
    const botsRenderer = createTestRenderer();
    const botsMods: Record<string, unknown> = {
      "react": {
        ...botsRenderer.react,
        useSyncExternalStore: (_subscribe: unknown, getSnapshot: () => unknown) => getSnapshot(),
      },
      "react/jsx-runtime": botsRenderer.reactRuntime,
      "react-native": {
        Platform: { OS: "web" },
        StyleSheet: { create: (s: unknown) => s, hairlineWidth: 1 },
        View: "View",
        Text: "Text",
        Pressable: "Pressable",
        useWindowDimensions: () => ({ width: 1200, height: 800 }),
      },
      "@getpaseo/plugin/client/ui": {
        Icon: "Icon",
        useToast: () => ({ show() {}, error() {} }),
      },
      "../ui/tokens": uiTokens,
      "./tokens": uiTokens,
      "./panel-header": { useBotsTitle: () => "Bots" },
      "./panel": {
        BotsPanel: (props: Record<string, unknown>) => ({
          type: "BotsPanelStub",
          key: null,
          props,
        }),
      },
      "./store": {
        useBots: () => ({
          loading: false,
          error: null,
          hostId: targetHostId,
          bots: targetBots,
          retry() {},
        }),
      },
    };
    const primitivesExp: Record<string, unknown> = {};
    loadPrimitives(primitivesExp, (id: string) => botsMods[id]);
    botsMods["../ui/primitives"] = primitivesExp;
    const screenExp: Record<string, unknown> = {};
    loadBotsScreen(screenExp, (id: string) => {
      if (id in botsMods) return botsMods[id];
      throw new Error(`Unexpected require in BotsScreen guard test: ${id}`);
    });
    const BotsScreenComp = screenExp.BotsScreen as (props: Record<string, unknown>) => unknown;
    return botsRenderer.render({
      type: BotsScreenComp,
      key: null,
      props: {
        theme: baseTheme,
        host: { id: targetHostId, label: targetHostId },
        layout: { compact: false },
        params,
        launcher: targetLauncher,
        openScreen() {},
        openSettings() {},
        composers: () => [],
      },
    });
  }

  const hostBBotsTree = renderRealBotsScreen("host-b", launcherB, [botB], openScreenCallsB[0]!.params!);
  assert.equal(collectText(hostBBotsTree).includes("此话题属于其他宿主"), false, "Host B BotsScreen must accept Host B draft");
  assert.equal(collectText(hostBBotsTree).includes("草稿或话题链接已失效"), false, "Host B BotsScreen must find the draft in launcherB");
  const panelNode = findAll(hostBBotsTree, (n) => n.type === "BotsPanelStub")[0];
  assert.ok(panelNode, "Host B BotsScreen should render BotsPanel");
  assert.equal((panelNode.props.draft as { id?: string } | undefined)?.id, draftId);

  // Confirm that Host A's BotsScreen would have rejected Host B's params
  const hostABotsTree = renderRealBotsScreen("host-a", launcherA, [botA], openScreenCallsB[0]!.params!);
  assert.ok(collectText(hostABotsTree).includes("此话题属于其他宿主"), "Host A BotsScreen blocks remote host params");

  // Remote Host C without openDraft -> shows explicit toast error, NEVER calls local launcherA
  const openGamma = findAll(tree, (n) => n.type === "Pressable" && n.props.accessibilityLabel === "详情 · Gamma Unregistered Task")[0];
  assert.ok(openGamma);
  (openGamma.props.onPress as () => void)();
  tree = harness.renderer.rerender();
  const resumeGamma = findAll(tree, (n) => n.type === "Pressable" && collectText(n).trim() === "继续处理")[0];
  assert.ok(resumeGamma);
  (resumeGamma.props.onPress as () => void)();

  assert.equal(openScreenCallsA.length, 0, "must never fall back to local launcherA when remote openDraft is missing");
  assert.equal(harness.toastErrors.length, 1, "should toast error when remote host lacks openDraft");
  assert.ok(harness.toastErrors[0]?.includes("跨主机"), "error toast should clearly explain cross-host limitation");
});

test("TodosScreen preserves initialCapture and CaptureDialog when todoHosts finishes connecting after mount", async (t) => {
  const registry = todoHostRegistry.createTodoHostRegistry();
  let resolveHostId: ((value: { self: { serverId: string } }) => void) | null = null;
  const hostA = createFakeTodoClient("host-a");
  (hostA.client as unknown as { paseo: { hosts: { list: () => Promise<{ self: { serverId: string } }> } } }).paseo = {
    hosts: {
      list: () => new Promise((resolve) => { resolveHostId = resolve; }),
    },
  };
  const stopA = todoHostRegistry.connectTodoHost(hostA.client, { registry, baseRetryDelayMs: 5000 });
  t.after(() => stopA());

  // Registry is still empty while hosts.list() is pending
  assert.equal(registry.read().size, 0);

  const harness = mountMultiHostTodos({
    hosts: [{ serverId: "host-a", label: "Mac Studio", status: "online" }],
    currentHostId: "host-a",
    registry,
  });

  let pendingCapture: { hostId: string; agentId: string; workspaceId: string; title: string; note: string } | undefined = {
    hostId: "host-a",
    agentId: "agent-a1",
    workspaceId: "ws-a1",
    title: "Pending Capture Session",
    note: "Remember edge case",
  };
  let clearedCount = 0;
  const clearCapture = () => {
    clearedCount += 1;
    pendingCapture = undefined;
  };

  let tree = harness.renderer.render({
    type: harness.screenMod.TodosScreen,
    key: null,
    props: {
      theme: baseTheme,
      host: { id: "host-a", label: "Mac Studio" },
      layout: { compact: false },
      params: { capture: "1" },
      launcher: { openDraft() {} },
      navigation: { openWorkspace() {} },
      initialCapture: pendingCapture,
      clearCapture,
    },
  });

  assert.equal(clearedCount, 1, "clearCapture should be called on first commit");
  assert.equal(pendingCapture, undefined);
  assert.ok(collectText(tree).includes("转入待办"), "CaptureDialog should open on first frame");
  const titleInputBefore = findAll(tree, (n) => n.type === "TextInput" && n.props.accessibilityLabel === "待办标题")[0];
  assert.equal(titleInputBefore?.props.value, "Pending Capture Session", "CaptureDialog should initialize with pendingCapture title");

  // Now hosts.list() resolves -> registry gains host-a (registered.has("host-a") flips false -> true)
  resolveHostId!({ self: { serverId: "host-a" } });
  await yieldToEventLoop();
  hostA.pushTodos([makeTodo({ id: "t-a", title: "Live Registered Todo" })]);
  assert.equal(registry.read().has("host-a"), true);

  // Re-render with initialCapture now undefined (consumed on mount)
  tree = harness.renderer.render({
    type: harness.screenMod.TodosScreen,
    key: null,
    props: {
      theme: baseTheme,
      host: { id: "host-a", label: "Mac Studio" },
      layout: { compact: false },
      params: { capture: "1" },
      launcher: { openDraft() {} },
      navigation: { openWorkspace() {} },
      initialCapture: pendingCapture,
      clearCapture,
    },
  });

  const textAfterFlip = collectText(tree);
  assert.ok(textAfterFlip.includes("转入待办"), "CaptureDialog must survive fallback-to-registry transition without remount loss");
  const titleInputAfter = findAll(tree, (n) => n.type === "TextInput" && n.props.accessibilityLabel === "待办标题")[0];
  assert.equal(titleInputAfter?.props.value, "Pending Capture Session", "CaptureDialog must retain captured title after transition");
  assert.ok(textAfterFlip.includes("Live Registered Todo"), "registered host todos should render after transition");
});

test("TodosScreen all-hosts view retains error notices for status=error hosts without aggregating stale todos", async (t) => {
  const registry = todoHostRegistry.createTodoHostRegistry();
  const hostA = createFakeTodoClient("host-a");
  const hostB = createFakeTodoClient("host-b");
  const hostC = createFakeTodoClient("host-c");

  const stopA = todoHostRegistry.connectTodoHost(hostA.client, { registry, baseRetryDelayMs: 5000 });
  const stopB = todoHostRegistry.connectTodoHost(hostB.client, { registry, baseRetryDelayMs: 5000 });
  const stopC = todoHostRegistry.connectTodoHost(hostC.client, { registry, baseRetryDelayMs: 5000 });
  t.after(() => { stopA(); stopB(); stopC(); });
  await yieldToEventLoop();

  hostA.pushTodos([makeTodo({ id: "a1", title: "Healthy Host A Todo" })]);
  hostB.pushTodos([makeTodo({ id: "b1", title: "Stale Host B Todo" })]);
  hostC.pushTodos([makeTodo({ id: "c1", title: "Offline Host C Todo" })]);

  const harness = mountMultiHostTodos({
    hosts: [
      { serverId: "host-a", label: "Mac Studio", status: "online" },
      { serverId: "host-b", label: "Linux Errored", status: "error" },
      { serverId: "host-c", label: "Offline Mini", status: "offline" },
      { serverId: "host-d", label: "Unregistered Errored", status: "error" },
    ],
    currentHostId: "host-a",
    registry,
  });

  const tree = harness.renderer.render({
    type: harness.screenMod.TodosScreen,
    key: null,
    props: {
      theme: baseTheme,
      host: { id: "host-a", label: "Mac Studio" },
      layout: { compact: false },
      params: {},
      launcher: { openDraft() {} },
      navigation: { openWorkspace() {} },
      clearCapture() {},
    },
  });

  const text = collectText(tree);
  assert.ok(text.includes("Healthy Host A Todo"), "online host todos should render");
  assert.equal(text.includes("Stale Host B Todo"), false, "errored host stale todos must not be aggregated");
  assert.equal(text.includes("Offline Host C Todo"), false, "offline host todos must be skipped");
  assert.ok(text.includes("[Linux Errored]"), "status=error registered host must display error notice in all-hosts view");
  assert.ok(text.includes("[Unregistered Errored]"), "status=error unregistered host must also display error notice");
  assert.equal(text.includes("[Offline Mini]"), false, "offline host should not produce error notice");
});
