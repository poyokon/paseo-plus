import assert from "node:assert/strict";
import { after, test } from "node:test";
import { setImmediate as yieldToEventLoop } from "node:timers/promises";
import type { PluginProjectSnapshot } from "@getpaseo/plugin";
import type { PluginClientContext, PluginHostSummary } from "@getpaseo/plugin/client";
import type {
  FactoryRun,
  FactorySettings,
  FactorySnapshot,
} from "../../shared/factory";
import { registerLocalTs } from "../../test-support/local-ts.mjs";

const loader = registerLocalTs();
after(() => loader.deregister());

const sharedFactory = await import("../../shared/factory");
const factoryEvidence = await import("../../shared/factory-evidence");
const factoryModel = await import("./model");
const factoryHostRegistry = await import("./host-registry");
const factoryStore = await import("./store");
const botModel = await import("../bots/model");
const uiTokens = await import("../ui/tokens");
const componentRenderer = await import("../../test-support/component-renderer");

const compileTsx = (path: string) => componentRenderer.compileTsx(path, import.meta.url);
const { createTestRenderer, collectText, findAll } = componentRenderer;

const loadPrimitives = compileTsx("../ui/primitives.tsx");
const loadDispatchHistory = compileTsx("./dispatch-history.tsx");
const loadSessionDetail = compileTsx("./session-detail.tsx");
const loadPlanDisclosure = compileTsx("./plan-disclosure.tsx");
const loadArtifactBench = compileTsx("./artifact-bench.tsx");
const loadStartModal = compileTsx("./start-modal.tsx");
const loadScreen = compileTsx("./screen.tsx");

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

function makeRun(overrides: Partial<FactoryRun> & { id: string }): FactoryRun {
  const now = "2026-12-29T10:00:00.000Z";
  return sharedFactory.FactoryRunSchema.parse({
    revision: 1,
    workspaceId: `ws-${overrides.id}`,
    workspaceName: `ws-${overrides.id}`,
    projectId: `proj-${overrides.id}`,
    projectName: `Project ${overrides.id}`,
    cwd: `/tmp/ws-${overrides.id}`,
    branch: `feat/${overrides.id}`,
    baseSha: "abcdef1234567890",
    title: `Task ${overrides.id}`,
    requirement: `Implement ${overrides.id}`,
    phase: "build",
    status: "running",
    executionKind: "git-code",
    deliveryMode: "pr",
    plan: null,
    planAnswers: {},
    build: null,
    checkRuns: [],
    preview: null,
    review: null,
    reworkRound: 0,
    maxRework: 2,
    activeSlot: "builder",
    activeAgentId: null,
    lastError: null,
    delivery: null,
    events: [],
    createdAt: now,
    updatedAt: now,
    completedAt: null,
    ...overrides,
  });
}

function makeSnapshot(hostId: string | null, runs: FactoryRun[], settings?: Partial<FactorySettings>): FactorySnapshot {
  return sharedFactory.FactorySnapshotSchema.parse({
    hostId,
    updatedAt: "2026-12-29T10:05:00.000Z",
    runs,
    profiles: [],
    slotBindings: { planner: null, builder: null, reviewer: null },
    settings: sharedFactory.FactorySettingsSchema.parse({
      ...sharedFactory.DEFAULT_FACTORY_SETTINGS,
      ...settings,
    }),
  });
}

function createFakeClient(
  serverId: string,
  behavior?: {
    deleteError?: Error;
    discardError?: Error;
  },
) {
  const rpcCalls: { name: string; input: unknown }[] = [];
  let pushEvent: ((snapshot: FactorySnapshot) => void) | null = null;
  let onClosed: ((info: { error?: Error }) => void) | null = null;
  let released = 0;
  const knownRuns = new Map<string, FactoryRun>();

  const client = {
    paseo: {
      hosts: {
        list: async () => ({ self: { serverId } }),
      },
    },
    async rpc(contract: { name: string }, input: unknown) {
      rpcCalls.push({ name: contract.name, input });
      if (contract.name === sharedFactory.factoryStartRunRpc.name) {
        const req = input as { title?: string; requirement: string; projectId?: string };
        return {
          run: makeRun({
            id: `started-${serverId}`,
            title: req.title || `Started on ${serverId}`,
            requirement: req.requirement,
            projectId: req.projectId ?? `proj-${serverId}`,
          }),
        };
      }
      if (contract.name === sharedFactory.factoryApprovePlanRpc.name) {
        const req = input as { runId: string; expectedRevision: number };
        const existing = knownRuns.get(req.runId);
        return {
          run: makeRun({
            ...(existing ?? {}),
            id: req.runId,
            revision: req.expectedRevision + 1,
            phase: "build",
            status: "running",
          }),
        };
      }
      if (contract.name === sharedFactory.factoryAcceptRunRpc.name) {
        const req = input as { runId: string; expectedRevision: number };
        return { run: makeRun({ id: req.runId, revision: req.expectedRevision + 1, phase: "done", status: "done" }) };
      }
      if (contract.name === sharedFactory.factoryDiscardRunRpc.name) {
        const req = input as { runId: string; expectedRevision: number };
        return { run: makeRun({ id: req.runId, revision: req.expectedRevision + 1, phase: "canceled", status: "canceled" }) };
      }
      if (contract.name === sharedFactory.factoryArchiveRunsRpc.name) {
        const req = input as { runIds: string[]; archived?: boolean };
        return {
          runs: req.runIds.map((id) => makeRun({
            id,
            phase: "done",
            status: "done",
            archivedAt: req.archived === false ? null : "2026-12-29T11:00:00.000Z",
          })),
          archivedIds: req.runIds,
          skippedIds: [],
        };
      }
      if (contract.name === sharedFactory.factoryInspectRunWorktreesRpc.name) {
        const req = input as { runIds: string[] };
        return {
          items: req.runIds.map((runId) => ({
            runId,
            worktreeStatus: "clean" as const,
          })),
        };
      }
      if (contract.name === sharedFactory.factoryDeleteRunsRpc.name) {
        if (behavior?.deleteError) throw behavior.deleteError;
        const req = input as { runIds: string[] };
        return { deletedIds: req.runIds, skippedIds: [], skipped: [] };
      }
      if (contract.name === sharedFactory.factoryDiscardRunsRpc.name) {
        if (behavior?.discardError) throw behavior.discardError;
        const req = input as { runIds: string[] };
        return {
          runs: req.runIds.map((id) => makeRun({ id, phase: "canceled", status: "canceled", archivedAt: "2026-12-29T11:00:00.000Z" })),
          discardedIds: req.runIds,
          skippedIds: [],
          skipped: [],
        };
      }
      if (contract.name === sharedFactory.factoryGetSessionDetailRpc.name) {
        const req = input as { runId: string; agentId: string };
        return { runId: req.runId, agentId: req.agentId, messages: [], error: null };
      }
      if (contract.name === sharedFactory.factoryGetDiffRpc.name) {
        const req = input as { runId: string };
        return { runId: req.runId, files: [], patch: "" };
      }
      throw new Error(`Unexpected RPC: ${contract.name}`);
    },
    subscribe(
      _contract: unknown,
      _input: unknown,
      callback: (snapshot: FactorySnapshot) => void,
      options?: { onClosed?: (info: { error?: Error }) => void },
    ) {
      pushEvent = callback;
      onClosed = options?.onClosed ?? null;
      return {
        ready: Promise.resolve(),
        release: async () => {
          released += 1;
        },
      };
    },
  };

  return {
    client: client as unknown as PluginClientContext,
    rpcCalls,
    get released() { return released; },
    push(snapshot: FactorySnapshot) {
      for (const run of snapshot.runs) knownRuns.set(run.id, run);
      pushEvent?.(snapshot);
    },
    close(error?: Error) {
      onClosed?.({ error });
    },
  };
}

test("factoryHosts uses Symbol.for singleton and connectFactoryStore registers, disconnects, reconnects, and disposes cleanly", async (t) => {
  const symbolKey = Symbol.for("paseo-plus.factory-hosts.v1");
  assert.equal((globalThis as Record<symbol, unknown>)[symbolKey], factoryHostRegistry.factoryHosts);

  const registry = factoryHostRegistry.createFactoryHostRegistry();
  const hostA = createFakeClient("host-a");
  const hostB = createFakeClient("host-b");
  let notifications = 0;
  const unsub = registry.subscribe(() => { notifications += 1; });

  const stopA = factoryStore.connectFactoryStore(hostA.client, registry);
  const stopB = factoryStore.connectFactoryStore(hostB.client, registry);
  t.after(() => {
    stopA();
    stopB();
    unsub();
    factoryStore.installationStore(hostA.client).dispose();
    factoryStore.installationStore(hostB.client).dispose();
  });

  assert.equal(registry.read().size, 0);

  const runA = makeRun({ id: "run-a", title: "Alpha Build", status: "running" });
  const runB = makeRun({ id: "run-b", title: "Beta Review", phase: "review", status: "ready" });
  hostA.push(makeSnapshot("host-a", [runA]));
  hostB.push(makeSnapshot(null, [runB])); // omit hostId to test hosts.list() fallback
  await yieldToEventLoop();

  assert.equal(registry.read().size, 2);
  assert.equal(registry.read().get("host-a")?.snapshot?.runs[0]?.id, "run-a");
  assert.equal(registry.read().get("host-b")?.snapshot?.runs[0]?.id, "run-b");
  assert.ok(registry.read().get("host-a")?.store);
  assert.ok(registry.read().get("host-b")?.actions);
  assert.ok(notifications >= 2);

  // Disconnect host-a: removed from registry without affecting host-b
  hostA.close(new Error("socket dropped"));
  assert.equal(registry.read().has("host-a"), false);
  assert.equal(registry.read().has("host-b"), true);

  // Dispose host-b: releases subscription and removes host-b cleanly
  stopB();
  assert.equal(registry.read().has("host-b"), false);
  assert.equal(registry.read().size, 0);
  assert.ok(hostB.released >= 1);

  stopA();
  unsub();
  factoryStore.installationStore(hostA.client).dispose();
  factoryStore.installationStore(hostB.client).dispose();
});

test("collectFleetFactoryRuns and buildScopedKanbanColumns aggregate across online hosts and disambiguate duplicate run IDs", (t) => {
  const registry = factoryHostRegistry.createFactoryHostRegistry();
  const hostA = createFakeClient("host-a");
  const hostB = createFakeClient("host-b");
  const hostC = createFakeClient("host-c");

  const stopA = factoryStore.connectFactoryStore(hostA.client, registry);
  const stopB = factoryStore.connectFactoryStore(hostB.client, registry);
  const stopC = factoryStore.connectFactoryStore(hostC.client, registry);
  t.after(() => {
    stopA();
    stopB();
    stopC();
    factoryStore.installationStore(hostA.client).dispose();
    factoryStore.installationStore(hostB.client).dispose();
    factoryStore.installationStore(hostC.client).dispose();
  });

  const runA = makeRun({ id: "shared-id", title: "Run On A", phase: "build", status: "running" });
  const runB = makeRun({ id: "shared-id", title: "Run On B", phase: "review", status: "ready" });
  const runC = makeRun({ id: "run-c", title: "Run On Offline C", phase: "build", status: "running" });

  hostA.push(makeSnapshot("host-a", [runA]));
  hostB.push(makeSnapshot("host-b", [runB]));
  hostC.push(makeSnapshot("host-c", [runC]));

  const hosts: PluginHostSummary[] = [
    { serverId: "host-a", label: "Mac Studio", status: "online" },
    { serverId: "host-b", label: "Linux Build", status: "online" },
    { serverId: "host-c", label: "Offline Box", status: "offline" },
  ];

  const feedA = factoryStore.installationStore(hostA.client).read();
  const fleetRuns = factoryHostRegistry.collectFleetFactoryRuns(registry.read(), hosts, "host-a", feedA);
  const summary = factoryModel.summarizeSidebarIndicators(fleetRuns);
  assert.equal(summary.running, 1);
  assert.equal(summary.waiting, 1);
  assert.equal(fleetRuns.length, 2);

  // Scoped kanban + selection disambiguation
  const scoped = [
    { key: factoryModel.scopedFactoryRunKey("host-a", runA.id), hostId: "host-a", hostLabel: "Mac Studio", run: runA },
    { key: factoryModel.scopedFactoryRunKey("host-b", runB.id), hostId: "host-b", hostLabel: "Linux Build", run: runB },
  ];
  const board = factoryModel.buildScopedKanbanColumns(scoped, "Linux");
  assert.equal(board.totalCount, 1);
  assert.equal(board.columns[1].entries[0]?.hostId, "host-b");

  const fullBoard = factoryModel.buildScopedKanbanColumns(scoped, "");
  const selectedB = factoryModel.resolveScopedWorkbenchSelection("shared-id", "host-b", scoped, {
    needsYou: fullBoard.columns[1].entries,
    active: fullBoard.columns[0].entries,
    completed: fullBoard.columns[2].entries,
  });
  assert.equal(selectedB?.kind, "run");
  assert.equal(selectedB?.entry.hostId, "host-b");
  assert.equal(selectedB?.entry.run.title, "Run On B");

  stopA();
  stopB();
  stopC();
  factoryStore.installationStore(hostA.client).dispose();
  factoryStore.installationStore(hostB.client).dispose();
  factoryStore.installationStore(hostC.client).dispose();
});

function mountMultiHostFactoryScreen(options: {
  hosts: PluginHostSummary[];
  currentHostId: string;
  hostStores: Map<string, ReturnType<typeof factoryStore.createFactoryStore>>;
  projectsByHost?: Record<string, PluginProjectSnapshot[]>;
  useAgent?: (ref: unknown) => unknown;
}) {
  const renderer = createTestRenderer();
  let activeStore: ReturnType<typeof factoryStore.createFactoryStore> =
    options.hostStores.get(options.currentHostId)!;
  const storeStack: ReturnType<typeof factoryStore.createFactoryStore>[] = [activeStore];

  const navigationCalls = {
    openAgent: [] as { agentId: string; serverId?: string }[],
    openWorkspace: [] as { workspaceId: string; serverId?: string }[],
  };
  const openPanelCalls: { runId?: string }[] = [];
  const sessionDetailCalls: { hostId: string; runId: string; agentId: string }[] = [];
  const useAgentCalls: unknown[] = [];

  const registry = factoryHostRegistry.createFactoryHostRegistry();
  const sourcesByHost = new Map<string, ReturnType<typeof registry.register>>();
  function syncRegistry() {
    for (const [hostId, store] of options.hostStores) {
      let src = sourcesByHost.get(hostId);
      if (!src) {
        src = registry.register();
        sourcesByHost.set(hostId, src);
      }
      const feed = store.read();
      if (feed.connectionState === "connected" && feed.error === null) {
        src.update({
          hostId,
          value: {
            hostId,
            snapshot: feed.snapshot,
            connectionState: feed.connectionState,
            error: feed.error,
            store,
            feed,
            actions: store.actions,
          },
        });
      } else {
        src.update(null);
      }
    }
  }
  syncRegistry();
  const storeUnsubs = [...options.hostStores.values()].map((store) => store.subscribe(syncRegistry));

  const projectsByHost = options.projectsByHost ?? {};
  const allProjects = Object.entries(projectsByHost).flatMap(([hostId, items]) =>
    items.map((item) => ({ hostId, item })),
  );

  const pluginClient = {
    openExternalUrl: async () => {},
    useHosts: () => options.hosts,
    useProjects: (query?: { hosts?: string[]; where?: (p: PluginProjectSnapshot) => boolean }) => {
      const targetHosts = query?.hosts ?? [options.currentHostId];
      return allProjects
        .filter(({ hostId, item }) => targetHosts.includes(hostId) && (!query?.where || query.where(item)))
        .map(({ item }) => item.ref);
    },
    useProject: (ref: { id: string; hostId?: string } | null) =>
      ref ? allProjects.find(({ item }) => item.ref.id === ref.id && (!ref.hostId || item.ref.hostId === ref.hostId))?.item ?? null : null,
    useAgent: (ref: unknown) => {
      useAgentCalls.push(ref);
      return options.useAgent ? options.useAgent(ref) : null;
    },
    useWorkspaceLayout: () => ({ open() {}, tabs: [] }),
  };

  const clientUi = {
    Icon: "Icon",
    ScrollView: "ScrollView",
    SidebarRow: "SidebarRow",
    TextInput: "TextInput",
    Modal: Object.assign(
      ({ open, title, children }: { open: boolean; title?: string; children: unknown }) => (open ? [title, children] : null),
      { Content: ({ children }: { children: unknown }) => children },
    ),
    useToast: () => ({ show() {}, error() {} }),
  };

  const reactNative = {
    Platform: { OS: "web" },
    StyleSheet: { create: (s: unknown) => s, hairlineWidth: 1 },
    View: "View",
    Text: "Text",
    Pressable: "Pressable",
    Switch: "Switch",
  };

  // Context-aware store shim so FactoryStoreProvider truly switches the active store for descendants!
  function FactoryStoreProvider({
    store,
    children,
  }: {
    store: ReturnType<typeof factoryStore.createFactoryStore>;
    children: unknown;
  }) {
    function PushStore() {
      storeStack.push(store);
      activeStore = store;
      return null;
    }
    function PopStore() {
      storeStack.pop();
      activeStore = storeStack[storeStack.length - 1] ?? options.hostStores.get(options.currentHostId)!;
      return null;
    }
    return [
      { type: PushStore, props: {}, key: "push" },
      children,
      { type: PopStore, props: {}, key: "pop" },
    ];
  }

  const storeHostIdByStore = new Map<unknown, string>();
  for (const [hostId, store] of options.hostStores) {
    storeHostIdByStore.set(store, hostId);
  }

  const storeStub = {
    disconnectedFactoryStore: factoryStore.disconnectedFactoryStore,
    FactoryStoreProvider,
    openFactoryPanel: (_layout: unknown, runId?: string) => {
      openPanelCalls.push({ runId });
    },
    useFactoryFeed: () => activeStore.read(),
    useFactoryStore: () => activeStore,
    useFactoryHosts: () => registry.read(),
    useFactoryClock: () => Date.parse("2026-12-29T10:10:00.000Z"),
    useFactorySessionDetail: (runId: string, agentId: string) => {
      const hostId = storeHostIdByStore.get(activeStore) ?? "unknown";
      sessionDetailCalls.push({ hostId, runId, agentId });
      return {
        detail: {
          runId,
          agentId,
          entries: [],
          stats: { shellCommands: 0, fileEdits: 0, toolCalls: 0, assistantMessages: 0, errors: 0 },
          error: null,
        },
        loading: false,
        error: null,
        refresh: async () => {},
      };
    },
  };

  const mods: Record<string, unknown> = {
    "react": renderer.react,
    "react/jsx-runtime": renderer.reactRuntime,
    "react-native": reactNative,
    "@getpaseo/plugin/client": pluginClient,
    "@getpaseo/plugin/client/ui": clientUi,
    "../../shared/factory": sharedFactory,
    "../../shared/factory-evidence": factoryEvidence,
    "../bots/model": botModel,
    "../ui/tokens": uiTokens,
    "./tokens": uiTokens,
    "./model": factoryModel,
    "./host-registry": factoryHostRegistry,
    "./store": storeStub,
    "./settings": { FactorySettingsScreen: () => null },
    "./conversation-sample": { ConversationSample: () => null },
    "../design-inbox/screen": {
      DesignInbox: () => null,
      inboxSelectionTheme: (theme: unknown) => theme,
      useDesignInbox: () => ({ count: 0, clear() {} }),
    },
  };

  function loadMod(fn: (exports: Record<string, unknown>, require: (id: string) => unknown) => unknown) {
    const exp: Record<string, unknown> = {};
    fn(exp, (id: string) => {
      if (id in mods) return mods[id];
      throw new Error(`Unexpected require in factory multi-host test: ${id}`);
    });
    return exp;
  }

  mods["../ui/primitives"] = loadMod(loadPrimitives);
  mods["./dispatch-history"] = loadMod(loadDispatchHistory);
  mods["./session-detail"] = loadMod(loadSessionDetail);
  mods["./plan-disclosure"] = loadMod(loadPlanDisclosure);
  mods["./artifact-bench"] = loadMod(loadArtifactBench);
  mods["./start-modal"] = loadMod(loadStartModal);
  const screenMod = loadMod(loadScreen) as {
    FactorySidebarItem: (props: Record<string, unknown>) => unknown;
    FactoryScreen: (props: Record<string, unknown>) => unknown;
  };

  return {
    renderer,
    screenMod,
    sessionDetailMod: mods["./session-detail"] as { useLiveSession: (session: unknown, hostId?: string) => unknown },
    navigationCalls,
    openPanelCalls,
    sessionDetailCalls,
    useAgentCalls,
    syncRegistry,
    dispose() {
      for (const unsub of storeUnsubs) unsub();
      for (const src of sourcesByHost.values()) src.dispose();
    },
  };
}

test("FactorySidebarItem aggregates running/waiting counts across online hosts and ignores offline hosts", (t) => {
  const hostA = createFakeClient("host-a");
  const hostB = createFakeClient("host-b");
  const hostC = createFakeClient("host-c");
  const storeA = factoryStore.createFactoryStore(hostA.client);
  const storeB = factoryStore.createFactoryStore(hostB.client);
  const storeC = factoryStore.createFactoryStore(hostC.client);
  const unsubA = storeA.subscribe(() => {});
  const unsubB = storeB.subscribe(() => {});
  const unsubC = storeC.subscribe(() => {});
  t.after(() => {
    unsubA();
    unsubB();
    unsubC();
    storeA.dispose();
    storeB.dispose();
    storeC.dispose();
  });

  hostA.push(makeSnapshot("host-a", [makeRun({ id: "r1", status: "running", phase: "build" })]));
  hostB.push(makeSnapshot("host-b", [
    makeRun({ id: "r2", status: "ready", phase: "review" }),
    makeRun({ id: "r3", status: "needs_input", phase: "prepare" }),
  ]));
  hostC.push(makeSnapshot("host-c", [makeRun({ id: "r4", status: "running", phase: "build" })]));

  const harness = mountMultiHostFactoryScreen({
    hosts: [
      { serverId: "host-a", label: "Host A", status: "online" },
      { serverId: "host-b", label: "Host B", status: "online" },
      { serverId: "host-c", label: "Host C", status: "offline" },
    ],
    currentHostId: "host-a",
    hostStores: new Map([["host-a", storeA], ["host-b", storeB], ["host-c", storeC]]),
  });

  const tree = harness.renderer.render({
    type: harness.screenMod.FactorySidebarItem,
    key: null,
    props: {
      theme: baseTheme,
      host: { id: "host-a", label: "Host A" },
      currentScreen: null,
      openScreen() {},
    },
  });

  const row = findAll(tree, (n) => n.type === "SidebarRow")[0];
  assert.ok(row);
  const trailingText = collectText(row.props.trailing);
  assert.match(trailingText, /1/); // 1 running from Host A (Host C excluded because offline)
  assert.match(trailingText, /2/); // 2 waiting from Host B

  harness.dispose();
  unsubA();
  unsubB();
  unsubC();
  storeA.dispose();
  storeB.dispose();
  storeC.dispose();
});

test("FactoryScreen multi-host aggregates runs, routes actions/navigation/startRun to target host, and degrades cleanly on single host", async (t) => {
  const hostA = createFakeClient("host-a");
  const hostB = createFakeClient("host-b");
  const storeA = factoryStore.createFactoryStore(hostA.client);
  const storeB = factoryStore.createFactoryStore(hostB.client);
  const unsubA = storeA.subscribe(() => {});
  const unsubB = storeB.subscribe(() => {});
  t.after(() => {
    unsubA();
    unsubB();
    storeA.dispose();
    storeB.dispose();
  });

  const runA = makeRun({
    id: "run-a",
    title: "Host A Feature",
    workspaceId: "ws-a",
    phase: "build",
    status: "running",
  });
  const runB = makeRun({
    id: "run-b",
    title: "Host B Plan Approval",
    workspaceId: "ws-b",
    phase: "prepare",
    status: "needs_input",
    activeAgentId: "agent-b-1",
    plan: sharedFactory.FactoryPlanSchema.parse({
      summary: "Host B plan summary",
      steps: ["Implement on Host B"],
      acceptance: ["Tests pass"],
      risks: [],
      questions: [],
    }),
  });

  hostA.push(makeSnapshot("host-a", [runA]));
  hostB.push(makeSnapshot("host-b", [runB]));

  const makeProj = (hostId: string, id: string, displayName: string): PluginProjectSnapshot => ({
    ref: { kind: "project", hostId, id, key: `${hostId}:${id}` },
    kind: "git",
    displayName,
    rootPath: `/repo/${id}`,
    defaultBranch: "main",
  } as unknown as PluginProjectSnapshot);

  const harness = mountMultiHostFactoryScreen({
    hosts: [
      { serverId: "host-a", label: "Mac Studio", status: "online" },
      { serverId: "host-b", label: "Linux Server", status: "online" },
      { serverId: "host-c", label: "Offline Mini", status: "offline" },
    ],
    currentHostId: "host-a",
    hostStores: new Map([["host-a", storeA], ["host-b", storeB]]),
    projectsByHost: {
      "host-a": [makeProj("host-a", "proj-a", "Repo A")],
      "host-b": [makeProj("host-b", "proj-b", "Repo B")],
    },
  });

  const screenProps = {
    theme: baseTheme,
    host: { id: "host-a", label: "Mac Studio" },
    layout: { compact: false },
    params: {},
    navigation: {
      openAgent: (target: { agentId: string; serverId?: string }) => harness.navigationCalls.openAgent.push(target),
      openWorkspace: (target: { workspaceId: string; serverId?: string }) => harness.navigationCalls.openWorkspace.push(target),
    },
  };

  let tree = harness.renderer.render({ type: harness.screenMod.FactoryScreen, key: null, props: screenProps });
  // Simulate desktop width
  const rootView = findAll(tree, (n) => typeof n.props.onLayout === "function")[0];
  (rootView.props.onLayout as (e: unknown) => void)({ nativeEvent: { layout: { width: 1200, height: 800 } } });
  tree = harness.renderer.rerender();

  const text = collectText(tree);
  assert.ok(text.includes("全部主机"), "should render host switcher in multi-host mode");
  assert.ok(text.includes("Mac Studio"), "should show Host A label");
  assert.ok(text.includes("Linux Server"), "should show Host B label");
  assert.ok(text.includes("Host A Feature"), "should aggregate Host A runs");
  assert.ok(text.includes("Host B Plan Approval"), "should aggregate Host B runs");
  assert.ok(text.includes("Offline Mini（离线）"), "should show non-blocking offline host notice");

  // Host B's run (needs_input) is auto-selected by triage priority; verify opening workspace routes serverId="host-b"
  const openWsBtn = findAll(tree, (n) => n.type === "Pressable" && collectText(n).includes("打开工作区"))[0];
  if (openWsBtn) {
    (openWsBtn.props.onPress as () => void)();
    assert.deepEqual(harness.navigationCalls.openWorkspace, [{ workspaceId: "ws-b", serverId: "host-b" }]);
  }

  // Approve plan on Host B's run -> MUST route RPC to hostB, NOT hostA!
  const approveBtn = findAll(tree, (n) => n.type === "Pressable" && collectText(n).includes("开始执行"))[0];
  assert.ok(approveBtn, "should show approve plan action for Host B run");
  await (approveBtn.props.onPress as () => Promise<void>)();
  await yieldToEventLoop();
  assert.equal(hostA.rpcCalls.length, 0, "Host A must not receive Host B's approvePlan RPC");
  assert.equal(hostB.rpcCalls.some((c) => c.name === sharedFactory.factoryApprovePlanRpc.name), true);

  // Switch to Kanban board view -> verify host badges & cross-host chat navigation (serverId="host-b", no local openPanel!)
  const boardToggle = findAll(tree, (n) => n.type === "Pressable" && collectText(n).trim() === "看板")[0];
  assert.ok(boardToggle, "should show kanban toggle on wide desktop");
  (boardToggle.props.onPress as () => void)();
  tree = harness.renderer.rerender();
  assert.ok(collectText(tree).includes("Linux Server"), "kanban board should display host badges");
  const openChatBtns = findAll(tree, (n) => n.type === "Pressable" && n.props.accessibilityLabel === "进入对话处理");
  assert.ok(openChatBtns.length >= 1, "kanban cards should expose chat action");
  // Click chat button on Host B's card
  for (const btn of openChatBtns) (btn.props.onPress as (e: unknown) => void)({});
  assert.ok(
    harness.navigationCalls.openAgent.some((call) => call.agentId === "agent-b-1" && call.serverId === "host-b") ||
      harness.navigationCalls.openWorkspace.some((call) => call.workspaceId === "ws-b" && call.serverId === "host-b"),
    "kanban chat navigation must pass serverId=host-b",
  );
  assert.equal(
    harness.openPanelCalls.some((call) => call.runId === "run-b"),
    false,
    "must not call local openFactoryPanel for a remote host's run",
  );

  // Switch filter to Host B only -> hides Host A runs
  const filterHostB = findAll(tree, (n) => n.type === "Pressable" && n.props.accessibilityLabel === "筛选主机 · Linux Server")[0];
  assert.ok(filterHostB);
  (filterHostB.props.onPress as () => void)();
  tree = harness.renderer.rerender();
  assert.equal(collectText(tree).includes("Host A Feature"), false);
  assert.equal(collectText(tree).includes("Host B Plan Approval"), true);

  // Switch back to All Hosts and click "新建任务" -> opens host picker -> choose Host B -> opens StartModal for Host B
  const filterAll = findAll(tree, (n) => n.type === "Pressable" && n.props.accessibilityLabel === "筛选主机 · 全部主机")[0];
  (filterAll.props.onPress as () => void)();
  tree = harness.renderer.rerender();

  const newTaskBtn = findAll(tree, (n) => n.type === "Pressable" && collectText(n).trim() === "新建任务")[0];
  assert.ok(newTaskBtn);
  (newTaskBtn.props.onPress as () => void)();
  tree = harness.renderer.rerender();
  assert.ok(collectText(tree).includes("选择启动主机"), "clicking New Task in all-hosts view should open host picker");

  const pickHostB = findAll(tree, (n) => n.type === "Pressable" && n.props.accessibilityLabel === "在主机 Linux Server 新建任务")[0];
  assert.ok(pickHostB);
  (pickHostB.props.onPress as () => void)();
  tree = harness.renderer.rerender();
  assert.ok(collectText(tree).includes("Repo B"), "StartModal should load Host B projects");
  assert.equal(collectText(tree).includes("Repo A"), false, "StartModal should not leak Host A projects");

  // Select Repo B, fill requirement, and submit -> MUST route startRun RPC to hostB, NOT hostA!
  const repoBBtn = findAll(tree, (n) => n.type === "Pressable" && collectText(n).includes("Repo B"))[0];
  assert.ok(repoBBtn, "should render Repo B option");
  (repoBBtn.props.onPress as () => void)();
  tree = harness.renderer.rerender();
  const reqInput = findAll(tree, (n) => n.type === "TextInput" && String(n.props.placeholder ?? "").includes("描述"))[0]
    ?? findAll(tree, (n) => n.type === "TextInput")[1]
    ?? findAll(tree, (n) => n.type === "TextInput")[0];
  assert.ok(reqInput, "should render requirement input");
  (reqInput.props.onChangeText as (v: string) => void)("Build feature on Host B");
  tree = harness.renderer.rerender();
  const submitStart = findAll(tree, (n) => n.type === "Pressable" && collectText(n).includes("开始调查"))[0];
  assert.ok(submitStart && !submitStart.props.disabled, "start button should be enabled for Host B");
  await (submitStart.props.onPress as () => Promise<void>)();
  await yieldToEventLoop();
  assert.equal(hostA.rpcCalls.some((c) => c.name === sharedFactory.factoryStartRunRpc.name), false, "Host A must not receive startRun");
  assert.equal(hostB.rpcCalls.some((c) => c.name === sharedFactory.factoryStartRunRpc.name), true, "Host B must receive startRun");

  harness.dispose();

  // Single-host degradation: no host filter bar, no host badges
  const singleHarness = mountMultiHostFactoryScreen({
    hosts: [{ serverId: "host-a", label: "Mac Studio", status: "online" }],
    currentHostId: "host-a",
    hostStores: new Map([["host-a", storeA]]),
  });
  const singleTree = singleHarness.renderer.render({
    type: singleHarness.screenMod.FactoryScreen,
    key: null,
    props: screenProps,
  });
  const singleText = collectText(singleTree);
  assert.equal(singleText.includes("全部主机"), false, "single-host mode must not show host filter bar");
  assert.equal(singleText.includes("Mac Studio"), false, "single-host mode must not show redundant host badge");

  singleHarness.dispose();
  unsubA();
  unsubB();
  storeA.dispose();
  storeB.dispose();
});

test("FactoryScreen all-hosts archive-all routes archiveRuns per owning host", async (t) => {
  const hostA = createFakeClient("host-a");
  const hostB = createFakeClient("host-b");
  const storeA = factoryStore.createFactoryStore(hostA.client);
  const storeB = factoryStore.createFactoryStore(hostB.client);
  const unsubA = storeA.subscribe(() => {});
  const unsubB = storeB.subscribe(() => {});
  t.after(() => {
    unsubA();
    unsubB();
    storeA.dispose();
    storeB.dispose();
  });

  hostA.push(makeSnapshot("host-a", [makeRun({ id: "done-a", title: "Done A", phase: "done", status: "done" })]));
  hostB.push(makeSnapshot("host-b", [makeRun({ id: "done-b", title: "Done B", phase: "done", status: "done" })]));

  const harness = mountMultiHostFactoryScreen({
    hosts: [
      { serverId: "host-a", label: "Mac Studio", status: "online" },
      { serverId: "host-b", label: "Linux Server", status: "online" },
    ],
    currentHostId: "host-a",
    hostStores: new Map([["host-a", storeA], ["host-b", storeB]]),
  });
  t.after(() => harness.dispose());

  let tree = harness.renderer.render({
    type: harness.screenMod.FactoryScreen,
    key: null,
    props: {
      theme: baseTheme,
      host: { id: "host-a", label: "Mac Studio" },
      layout: { compact: false },
      params: {},
      navigation: { openAgent() {}, openWorkspace() {} },
    },
  });
  const rootView = findAll(tree, (n) => typeof n.props.onLayout === "function")[0];
  (rootView.props.onLayout as (e: unknown) => void)({ nativeEvent: { layout: { width: 1200, height: 800 } } });
  tree = harness.renderer.rerender();

  const archiveAllBtn = findAll(tree, (n) => n.type === "Pressable" && n.props.accessibilityLabel === "全部归档已完成任务")[0];
  assert.ok(archiveAllBtn, "should expose archive-all button in all-hosts view");
  await (archiveAllBtn.props.onPress as () => Promise<void>)();
  await yieldToEventLoop();

  assert.deepEqual(
    hostA.rpcCalls.filter((c) => c.name === sharedFactory.factoryArchiveRunsRpc.name).map((c) => c.input),
    [{ runIds: ["done-a"], archived: true }],
  );
  assert.deepEqual(
    hostB.rpcCalls.filter((c) => c.name === sharedFactory.factoryArchiveRunsRpc.name).map((c) => c.input),
    [{ runIds: ["done-b"], archived: true }],
  );
});

test("FactoryStartModal locks target host on disconnect while open and MaybeFactoryStoreProvider blocks outer store leakage", async (t) => {
  const hostA = createFakeClient("host-a");
  const hostB = createFakeClient("host-b");
  const storeA = factoryStore.createFactoryStore(hostA.client);
  const storeB = factoryStore.createFactoryStore(hostB.client);
  const unsubA = storeA.subscribe(() => {});
  const unsubB = storeB.subscribe(() => {});
  t.after(() => {
    unsubA();
    unsubB();
    storeA.dispose();
    storeB.dispose();
  });

  const makeProj = (hostId: string, id: string, displayName: string): PluginProjectSnapshot => ({
    ref: { kind: "project", hostId, id, key: `${hostId}:${id}` },
    kind: "git",
    displayName,
    rootPath: `/repo/${id}`,
    defaultBranch: "main",
  } as unknown as PluginProjectSnapshot);

  hostA.push(makeSnapshot("host-a", [], {
    projectGroups: [sharedFactory.FactoryProjectGroupSchema.parse({
      id: "grp-a",
      name: "Host A Secret Group",
      description: "Only on Host A",
      members: [{ projectId: "proj-a", alias: "app-a", role: "service", order: 0 }],
    })],
    dockerEnvironments: [sharedFactory.FactoryDockerEnvSchema.parse({
      id: "env-a",
      name: "Host A Preview Env",
      role: "preview",
      mode: "local",
      composeFile: "docker-compose.yml",
    })],
  }));
  hostB.push(makeSnapshot("host-b", [], {
    projectGroups: [sharedFactory.FactoryProjectGroupSchema.parse({
      id: "grp-b",
      name: "Host B Group",
      description: "Only on Host B",
      members: [{ projectId: "proj-b", alias: "app-b", role: "service", order: 0 }],
    })],
  }));

  const harness = mountMultiHostFactoryScreen({
    hosts: [
      { serverId: "host-a", label: "Mac Studio", status: "online" },
      { serverId: "host-b", label: "Linux Server", status: "online" },
    ],
    currentHostId: "host-a",
    hostStores: new Map([["host-a", storeA], ["host-b", storeB]]),
    projectsByHost: {
      "host-a": [makeProj("host-a", "proj-a", "Repo A")],
      "host-b": [makeProj("host-b", "proj-b", "Repo B")],
    },
  });
  t.after(() => harness.dispose());

  let tree = harness.renderer.render({
    type: harness.screenMod.FactoryScreen,
    key: null,
    props: {
      theme: baseTheme,
      host: { id: "host-a", label: "Mac Studio" },
      layout: { compact: false },
      params: {},
      navigation: { openAgent() {}, openWorkspace() {} },
    },
  });
  const rootView = findAll(tree, (n) => typeof n.props.onLayout === "function")[0];
  (rootView.props.onLayout as (e: unknown) => void)({ nativeEvent: { layout: { width: 1200, height: 800 } } });
  tree = harness.renderer.rerender();

  // Open New Task in all-hosts view and pick Host B
  const newTaskBtn = findAll(tree, (n) => n.type === "Pressable" && collectText(n).trim() === "新建任务")[0];
  assert.ok(newTaskBtn);
  (newTaskBtn.props.onPress as () => void)();
  tree = harness.renderer.rerender();
  const pickHostB = findAll(tree, (n) => n.type === "Pressable" && n.props.accessibilityLabel === "在主机 Linux Server 新建任务")[0];
  assert.ok(pickHostB);
  (pickHostB.props.onPress as () => void)();
  tree = harness.renderer.rerender();

  assert.ok(collectText(tree).includes("新建任务 · Linux Server"), "modal title should display locked target host");
  assert.ok(collectText(tree).includes("Host B Group"), "modal should show Host B project group");
  assert.equal(collectText(tree).includes("Host A Secret Group"), false, "modal must not show Host A project group");

  // Type a requirement before Host B drops
  const reqInput = findAll(tree, (n) => n.type === "TextInput" && n.props.accessibilityLabel === "任务需求")[0];
  assert.ok(reqInput);
  (reqInput.props.onChangeText as (v: string) => void)("Ship feature on Host B");
  tree = harness.renderer.rerender();

  // Host B disconnects while modal is open
  hostB.close(new Error("socket dropped"));
  tree = harness.renderer.rerender();

  const disconnectedText = collectText(tree);
  assert.ok(disconnectedText.includes("新建任务 · Linux Server"), "modal must stay locked on Host B after disconnect");
  assert.equal(disconnectedText.includes("新建任务 · Mac Studio"), false, "modal must NOT silently switch to Host A");
  assert.ok(disconnectedText.includes("目标主机「Linux Server」已断连或未就绪"), "modal must display Host B disconnected notice");
  assert.equal(disconnectedText.includes("Host A Secret Group"), false, "MaybeFactoryStoreProvider must NOT leak Host A projectGroups when store is null");
  assert.equal(disconnectedText.includes("Host A Preview Env"), false, "MaybeFactoryStoreProvider must NOT leak Host A dockerEnvironments when store is null");
  assert.equal(disconnectedText.includes("Repo A"), false, "modal must NOT switch to Host A projects");

  const reqInputAfter = findAll(tree, (n) => n.type === "TextInput" && n.props.accessibilityLabel === "任务需求")[0];
  assert.equal(reqInputAfter?.props.value, "Ship feature on Host B", "form input must not be wiped by host switch/remount");
  assert.equal(reqInputAfter?.props.editable, false, "form should become read-only when target host disconnects");

  const submitBtn = findAll(tree, (n) => n.type === "Pressable" && collectText(n).includes("开始调查"))[0];
  assert.ok(submitBtn);
  assert.equal(submitBtn.props.disabled, true, "submit button must be disabled after target host disconnects");
  assert.equal(hostA.rpcCalls.some((c) => c.name === sharedFactory.factoryStartRunRpc.name), false, "Host A must never receive startRun");
});

test("resolveScopedWorkbenchSelection never falls back to another host on duplicate runId and FactoryScreen resets remote hostFilter on local params.runId", (t) => {
  const run1A = makeRun({ id: "run-1", title: "Host A Shared", phase: "build", status: "running" });
  const run2A = makeRun({ id: "run-2", title: "Host A Attention", phase: "review", status: "ready" });
  const run1B = makeRun({ id: "run-1", title: "Host B Shared", phase: "build", status: "running" });

  // Unit check: Host B disconnected -> only Host A entries remain, selectedHostId="host-b"
  const onlyHostA = [
    { key: factoryModel.scopedFactoryRunKey("host-a", run1A.id), hostId: "host-a", hostLabel: "Mac Studio", run: run1A },
    { key: factoryModel.scopedFactoryRunKey("host-a", run2A.id), hostId: "host-a", hostLabel: "Mac Studio", run: run2A },
  ];
  const queue = { needsYou: [onlyHostA[1]], active: [onlyHostA[0]], completed: [] };

  const sessionSelection = factoryModel.resolveScopedWorkbenchSelection(
    factoryModel.sessionSelectionId("run-1", "agent-b"),
    "host-b",
    onlyHostA,
    queue,
  );
  assert.equal(sessionSelection?.kind, "run", "must NOT graft Host B agentId onto Host A run-1");
  assert.equal(sessionSelection?.entry.run.id, "run-2", "must fall back to triage queue instead of cross-host same runId");

  const runSelection = factoryModel.resolveScopedWorkbenchSelection("run-1", "host-b", onlyHostA, queue);
  assert.equal(runSelection?.kind, "run");
  assert.equal(runSelection?.entry.run.id, "run-2", "must NOT cross-match Host A run-1 when selectedHostId=host-b");

  // Unscoped selectedHostId=null still matches by runId for backward compatibility
  const unscoped = factoryModel.resolveScopedWorkbenchSelection("run-1", null, onlyHostA, queue);
  assert.equal(unscoped?.kind, "run");
  assert.equal(unscoped?.entry.run.id, "run-1");

  // Screen check: hostFilter on remote Host B -> incoming params={ runId: "run-1" } without hostId resets filter and selects Host A run-1
  const hostA = createFakeClient("host-a");
  const hostB = createFakeClient("host-b");
  const storeA = factoryStore.createFactoryStore(hostA.client);
  const storeB = factoryStore.createFactoryStore(hostB.client);
  const unsubA = storeA.subscribe(() => {});
  const unsubB = storeB.subscribe(() => {});
  t.after(() => {
    unsubA();
    unsubB();
    storeA.dispose();
    storeB.dispose();
  });

  hostA.push(makeSnapshot("host-a", [run1A]));
  hostB.push(makeSnapshot("host-b", [run1B]));

  const harness = mountMultiHostFactoryScreen({
    hosts: [
      { serverId: "host-a", label: "Mac Studio", status: "online" },
      { serverId: "host-b", label: "Linux Server", status: "online" },
    ],
    currentHostId: "host-a",
    hostStores: new Map([["host-a", storeA], ["host-b", storeB]]),
  });
  t.after(() => harness.dispose());

  const baseProps = {
    theme: baseTheme,
    host: { id: "host-a", label: "Mac Studio" },
    layout: { compact: false },
    navigation: { openAgent() {}, openWorkspace() {} },
  };

  let tree = harness.renderer.render({
    type: harness.screenMod.FactoryScreen,
    key: null,
    props: { ...baseProps, params: {} },
  });
  const rootView = findAll(tree, (n) => typeof n.props.onLayout === "function")[0];
  (rootView.props.onLayout as (e: unknown) => void)({ nativeEvent: { layout: { width: 1200, height: 800 } } });
  tree = harness.renderer.rerender();

  // Filter exclusively to Host B
  const filterHostB = findAll(tree, (n) => n.type === "Pressable" && n.props.accessibilityLabel === "筛选主机 · Linux Server")[0];
  assert.ok(filterHostB);
  (filterHostB.props.onPress as () => void)();
  tree = harness.renderer.rerender();
  assert.equal(collectText(tree).includes("Host A Shared"), false);
  assert.ok(collectText(tree).includes("Host B Shared"));

  // Receive local openOverview("run-1") -> params.runId="run-1" without params.hostId
  tree = harness.renderer.render({
    type: harness.screenMod.FactoryScreen,
    key: null,
    props: { ...baseProps, params: { runId: "run-1" } },
  });
  // Flush state updates triggered during render
  tree = harness.renderer.rerender();

  assert.ok(collectText(tree).includes("Host A Shared"), "Host A run-1 must become visible after hostFilter reset");
  const selectedRows = findAll(tree, (n) => n.type === "Pressable" && (n.props.accessibilityState as { selected?: boolean } | undefined)?.selected === true && collectText(n).includes("Host A Shared"));
  assert.equal(selectedRows.length, 1, "Host A run-1 must be selected, not Host B run-1");
});

test("BatchCleanupDialog commits succeeded host results and retains failed host items on cross-host partial failure", async (t) => {
  const hostA = createFakeClient("host-a");
  const hostB = createFakeClient("host-b", { deleteError: new Error("Host B RPC timeout") });
  const storeA = factoryStore.createFactoryStore(hostA.client);
  const storeB = factoryStore.createFactoryStore(hostB.client);
  const unsubA = storeA.subscribe(() => {});
  const unsubB = storeB.subscribe(() => {});
  t.after(() => {
    unsubA();
    unsubB();
    storeA.dispose();
    storeB.dispose();
  });

  hostA.push(makeSnapshot("host-a", [
    makeRun({ id: "wait-a", title: "Wait Task A", phase: "review", status: "ready" }),
  ]));
  hostB.push(makeSnapshot("host-b", [
    makeRun({ id: "wait-b", title: "Wait Task B", phase: "review", status: "ready" }),
  ]));

  const harness = mountMultiHostFactoryScreen({
    hosts: [
      { serverId: "host-a", label: "Mac Studio", status: "online" },
      { serverId: "host-b", label: "Linux Server", status: "online" },
    ],
    currentHostId: "host-a",
    hostStores: new Map([["host-a", storeA], ["host-b", storeB]]),
  });
  t.after(() => harness.dispose());

  let tree = harness.renderer.render({
    type: harness.screenMod.FactoryScreen,
    key: null,
    props: {
      theme: baseTheme,
      host: { id: "host-a", label: "Mac Studio" },
      layout: { compact: false },
      params: {},
      navigation: { openAgent() {}, openWorkspace() {} },
    },
  });
  const rootView = findAll(tree, (n) => typeof n.props.onLayout === "function")[0];
  (rootView.props.onLayout as (e: unknown) => void)({ nativeEvent: { layout: { width: 1200, height: 800 } } });
  tree = harness.renderer.rerender();

  // Open BatchCleanupDialog and await worktree inspection
  const cleanupBtn = findAll(tree, (n) => n.type === "Pressable" && n.props.accessibilityLabel === "批量清理")[0];
  assert.ok(cleanupBtn, "should expose batch cleanup button");
  await (cleanupBtn.props.onPress as () => Promise<void>)();
  await yieldToEventLoop();
  tree = harness.renderer.rerender();

  // Trigger permanent delete across both hosts -> Host A succeeds, Host B throws
  const deleteTrigger = findAll(tree, (n) => n.type === "Pressable" && collectText(n).includes("永久删除记录"))[0];
  assert.ok(deleteTrigger);
  (deleteTrigger.props.onPress as () => void)();
  tree = harness.renderer.rerender();
  const confirmDeleteBtn = findAll(tree, (n) => n.type === "Pressable" && collectText(n).trim() === "确认永久删除")[0];
  assert.ok(confirmDeleteBtn);
  await (confirmDeleteBtn.props.onPress as () => Promise<void>)();
  await yieldToEventLoop();
  tree = harness.renderer.rerender();

  const text = collectText(tree);
  assert.ok(text.includes("已永久删除记录 1 项，跳过 0 项，失败 1 项"), "should display partial-success receipt");
  assert.ok(text.includes("[Linux Server]") && text.includes("Host B RPC timeout"), "should display failed host error notice");

  const checkboxes = findAll(tree, (n) => n.type === "Pressable" && n.props.accessibilityRole === "checkbox");
  assert.equal(checkboxes.length, 1, "succeeded Host A row must be removed from dialog");
  assert.equal(checkboxes[0]?.props.accessibilityLabel, "Wait Task B", "failed Host B row must remain visible for retry");
  assert.equal((checkboxes[0]?.props.accessibilityState as { checked?: boolean } | undefined)?.checked, true, "failed Host B row should remain checked");
});

test("useLiveSession forwards hostId as AgentRef for remote runs in ArtifactBench and SessionDetailView while preserving bare string fallback", (t) => {
  const hostA = createFakeClient("host-a");
  const hostB = createFakeClient("host-b");
  const storeA = factoryStore.createFactoryStore(hostA.client);
  const storeB = factoryStore.createFactoryStore(hostB.client);
  const unsubA = storeA.subscribe(() => {});
  const unsubB = storeB.subscribe(() => {});
  t.after(() => {
    unsubA();
    unsubB();
    storeA.dispose();
    storeB.dispose();
  });

  const remoteRun = makeRun({
    id: "run-b-live",
    title: "Remote Live Run",
    phase: "build",
    status: "running",
    activeSlot: "builder",
    activeAgentId: "agent-shared-1",
    slotAgentIds: { builder: "agent-shared-1" },
    events: [
      {
        id: "ev-1",
        at: "2026-12-29T10:01:00.000Z",
        phase: "build",
        kind: "stage",
        slot: "builder",
        detail: "Builder started",
      },
    ],
  });

  hostA.push(makeSnapshot("host-a", []));
  hostB.push(makeSnapshot("host-b", [remoteRun]));

  const harness = mountMultiHostFactoryScreen({
    hosts: [
      { serverId: "host-a", label: "Mac Studio", status: "online" },
      { serverId: "host-b", label: "Linux Server", status: "online" },
    ],
    currentHostId: "host-a",
    hostStores: new Map([["host-a", storeA], ["host-b", storeB]]),
    useAgent: (ref: unknown) => {
      if (
        typeof ref === "object" &&
        ref !== null &&
        (ref as { kind?: string; id?: string; hostId?: string; key?: string }).kind === "agent" &&
        (ref as { id?: string }).id === "agent-shared-1" &&
        (ref as { hostId?: string }).hostId === "host-b"
      ) {
        return {
          id: "agent-shared-1",
          status: "running",
          requiresAttention: true,
          attentionReason: "permission",
          title: "Live Builder Title",
        };
      }
      if (ref === "agent-shared-1") {
        return {
          id: "agent-shared-1",
          status: "error",
          attentionReason: "error",
          title: "Wrong Local Agent",
        };
      }
      return null;
    },
  });
  t.after(() => harness.dispose());

  let tree = harness.renderer.render({
    type: harness.screenMod.FactoryScreen,
    key: null,
    props: {
      theme: baseTheme,
      host: { id: "host-a", label: "Mac Studio" },
      layout: { compact: false },
      params: {},
      navigation: { openAgent() {}, openWorkspace() {} },
    },
  });
  const rootView = findAll(tree, (n) => typeof n.props.onLayout === "function")[0];
  (rootView.props.onLayout as (e: unknown) => void)({ nativeEvent: { layout: { width: 1200, height: 800 } } });
  tree = harness.renderer.rerender();

  // Expand 技术详情 so FactoryArtifactBench renders ArtifactBenchSessionRow
  const techDetailsBtn = findAll(tree, (n) => n.type === "Pressable" && collectText(n).includes("技术详情"))[0];
  assert.ok(techDetailsBtn, "should render 技术详情 toggle");
  (techDetailsBtn.props.onPress as () => void)();
  tree = harness.renderer.rerender();

  const expectedRef = {
    kind: "agent",
    id: "agent-shared-1",
    hostId: "host-b",
    key: JSON.stringify(["host-b", "agent-shared-1"]),
  };

  assert.ok(
    harness.useAgentCalls.some((call) => JSON.stringify(call) === JSON.stringify(expectedRef)),
    "FactoryArtifactBench must query useAgent with remote AgentRef",
  );
  assert.ok(collectText(tree).includes("待审批"), "ArtifactBench session row should overlay live permission state from Host B");
  assert.equal(collectText(tree).includes("出错"), false, "must not misread local Host A agent with the same agentId");

  // Open SessionDetailView for the remote session -> both main detail and switcher pill must pass AgentRef
  harness.useAgentCalls.length = 0;
  const viewDetailBtn = findAll(tree, (n) => n.type === "Pressable" && collectText(n).trim() === "看详情")[0];
  assert.ok(viewDetailBtn, "should expose builder session detail button");
  (viewDetailBtn.props.onPress as () => void)();
  tree = harness.renderer.rerender();

  assert.ok(
    harness.useAgentCalls.length >= 2 &&
      harness.useAgentCalls.every((call) => JSON.stringify(call) === JSON.stringify(expectedRef)),
    "FactorySessionDetailView and RunSessionSwitcherBar must pass AgentRef with hostId=host-b",
  );
  assert.ok(collectText(tree).includes("待审批"), "SessionDetailView should display overlaid live permission status");
  assert.equal(collectText(tree).includes("Wrong Local Agent"), false, "SessionDetailView must not overlay local Host A agent");

  // Backward compatibility: omitting hostId passes bare agentId string
  harness.useAgentCalls.length = 0;
  function BareProbe() {
    harness.sessionDetailMod.useLiveSession({
      agentId: "agent-local-1",
      slot: "builder",
      roleLabel: "实现",
      title: "Local",
      status: "idle",
      statusLabel: "已结束",
      tone: "muted",
      isActive: false,
      modelLabel: null,
      summary: null,
      updatedAt: null,
      eventCount: 0,
    });
    return null;
  }
  harness.renderer.render({ type: BareProbe, key: null, props: {} });
  assert.deepEqual(harness.useAgentCalls, ["agent-local-1"], "omitting hostId must remain compatible with bare agentId string");
});
