import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerLocalTs } from "../../test-support/local-ts.mjs";
import { test } from "node:test";
import { compileFunction } from "node:vm";
import type { PluginClientContext, PluginHostProps } from "@getpaseo/plugin/client";
import type { ComponentType } from "react";
import ts from "typescript";
import type { FactoryRun, FactorySnapshot } from "../../shared/factory";
import type { ComposerPillItemContribution, ComposerPillPopoverProps } from "../ui/composer-pill-compat";
import type { ConversationPillCardProps, ConversationPillModel } from "./conversation-pill";

const loader = registerLocalTs();
const sharedFactory = await import("../../shared/factory");
const conversationModel = await import("./conversation-model");
const factoryStore = await import("./store");
const uiTokens = await import("../ui/tokens");
loader.deregister();

const { DEFAULT_FACTORY_SETTINGS, FactoryRunSchema, factoryWatchSubscription } = sharedFactory;
const { conversationRuns, conversationSummary } = conversationModel;
const { connectFactoryStore, installationStore } = factoryStore;

function compileModule(relativePath: string) {
  const { outputText } = ts.transpileModule(readFileSync(new URL(relativePath, import.meta.url), "utf8"), {
    fileName: relativePath,
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
  });
  return compileFunction(outputText, ["exports", "require"]) as (exports: Record<string, unknown>, require: (id: string) => unknown) => unknown;
}

const loadCompat = compileModule("../ui/composer-pill-compat.ts");
const loadPill = compileModule("./conversation-pill.tsx");

type ConversationPillModule = {
  FACTORY_CONVERSATION_PILL_ID: string;
  registerConversationPill: (client: PluginClientContext, Card: ComponentType<ConversationPillCardProps>, model: ConversationPillModel) => () => void;
};

type VNode = { type: unknown; props: Record<string, unknown>; key: string | null };
const FRAGMENT = Symbol("Fragment");

function isVNode(value: unknown): value is VNode {
  return typeof value === "object" && value !== null && "type" in value && "props" in value;
}

function expandVNode(node: unknown): unknown {
  if (node == null || typeof node !== "object") return node;
  if (Array.isArray(node)) return node.map(expandVNode);
  if (!isVNode(node)) return node;
  if (node.type === FRAGMENT) return expandVNode(node.props.children);
  if (typeof node.type === "function") {
    const out = expandVNode((node.type as (props: Record<string, unknown>) => unknown)(node.props));
    return node.key !== null && isVNode(out) ? { ...out, key: out.key ?? node.key } : out;
  }
  const nextProps = "children" in node.props ? { ...node.props, children: expandVNode(node.props.children) } : node.props;
  return { type: node.type, props: nextProps, key: node.key };
}

function findVNodes(node: unknown, targetType: unknown, out: VNode[] = []): VNode[] {
  if (Array.isArray(node)) {
    for (const child of node) findVNodes(child, targetType, out);
  } else if (isVNode(node)) {
    if (node.type === targetType) out.push(node);
    if ("children" in node.props) findVNodes(node.props.children, targetType, out);
  }
  return out;
}

function loadPillModule(options: { declarative?: boolean } = {}): ConversationPillModule {
  const declarative = options.declarative === true;
  const tag = (name: string) => (props: Record<string, unknown>) => ({ type: name, props, key: null });
  const uiModule: Record<string, unknown> = declarative
    ? { ScrollView: tag("ScrollView"), ComposerPill: tag("ComposerPill") }
    : { ScrollView: () => null };
  const compat: Record<string, unknown> = {};
  loadCompat(compat, (id) => {
    if (id === "@getpaseo/plugin/client/ui") return uiModule;
    throw new Error(`Unexpected compat require: ${id}`);
  });
  let activeStore: ReturnType<typeof installationStore> | null = null;
  const storeModule = declarative
    ? {
        ...factoryStore,
        withFactoryStore<Props extends object>(client: PluginClientContext, Component: ComponentType<Props>) {
          const store = installationStore(client);
          return function FactorySurface(props: Props) {
            const prev = activeStore;
            activeStore = store;
            try {
              return expandVNode({ type: Component, props: props as Record<string, unknown>, key: null });
            } finally {
              activeStore = prev;
            }
          };
        },
        useFactoryFeed() {
          assert.ok(activeStore, "useFactoryFeed must run inside withFactoryStore");
          return activeStore.read();
        },
      }
    : factoryStore;
  const jsxFactory = declarative
    ? (type: unknown, props: Record<string, unknown>, key?: string | number) => ({
        type,
        props: props ?? {},
        key: key !== undefined ? String(key) : null,
      })
    : () => null;
  const modules: Record<string, unknown> = {
    "@getpaseo/plugin/client/ui": uiModule,
    "react": { useMemo: <T>(fn: () => T) => fn() },
    "react/jsx-runtime": { Fragment: FRAGMENT, jsx: jsxFactory, jsxs: jsxFactory },
    "react-native": { View: declarative ? tag("View") : () => null },
    "../ui/composer-pill-compat": compat,
    "../ui/primitives": declarative
      ? { Badge: tag("Badge"), Button: tag("Button"), Notice: tag("Notice"), SectionHeader: tag("SectionHeader") }
      : { Badge: () => null, Button: () => null, Notice: () => null, SectionHeader: () => null },
    "../ui/tokens": uiTokens,
    "./conversation-model": conversationModel,
    "./store": storeModule,
  };
  const exportsObj: Record<string, unknown> = {};
  loadPill(exportsObj, (id) => {
    if (id in modules) return modules[id];
    throw new Error(`Unexpected pill require: ${id}`);
  });
  return exportsObj as unknown as ConversationPillModule;
}

type PillRecord = {
  id: string;
  workspaceId: string;
  agentId: string;
  label?: string;
  title?: string;
  behaviorKind?: string;
  updates: Array<{ label?: string; title?: string }>;
  removed: boolean;
};

type AgentHandlers = {
  snapshot?: (data: { entries: Array<{ agent: { id: string; workspaceId: string } }> }) => void;
  update?: (msg: { type: string; payload: Record<string, unknown> }) => void;
};

function makeRun(id: string, overrides: Partial<FactoryRun> = {}): FactoryRun {
  return FactoryRunSchema.parse({
    id, revision: 1, projectId: "proj-1", projectName: "paseo-plus",
    workspaceId: "ws-wt-1", workspaceName: "wt-1", cwd: "/tmp/wt-1",
    title: `Task ${id}`, requirement: "Deliver conversation loop",
    phase: "build", status: "running",
    originWorkspaceId: overrides.originAgentId === "agent-b" ? "ws-2" : "ws-1",
    createdAt: "2026-12-17T10:00:00Z", updatedAt: "2026-12-17T10:00:00Z",
    ...overrides,
  });
}

function makeSnapshot(runs: FactoryRun[], updatedAt: string): FactorySnapshot {
  return { runs, profiles: [], slotBindings: { planner: null, builder: null, reviewer: null }, settings: DEFAULT_FACTORY_SETTINGS, updatedAt };
}

function createImperativeClient(opts: {
  withAgentList: boolean;
  refWorkspaces?: Record<string, string>;
  onRpc?: (contract: { name: string }, input: unknown) => Promise<unknown>;
}) {
  const pills: PillRecord[] = [];
  const rpcCalls: Array<{ name: string; input: unknown }> = [];
  let watchSubscribes = 0, watchReleases = 0, agentsListCalls = 0, agentsUnsubscribed = 0, agentsReleased = 0;
  let watchEmit: ((s: FactorySnapshot) => void) | null = null;
  let watchClosed: ((i: { error?: Error }) => void) | null = null;
  let agentSignal: AbortSignal | undefined;
  let agentHandlers: AgentHandlers | null = null;

  const client = {
    async rpc(contract: { name: string }, input: unknown) {
      rpcCalls.push({ name: contract.name, input });
      if (opts.onRpc) return opts.onRpc(contract, input);
      return makeSnapshot([], "2026-12-17T10:00:00Z");
    },
    subscribe(contract: unknown, _in: unknown, onEvent: (s: FactorySnapshot) => void, o?: { onClosed?: (i: { error?: Error }) => void }) {
      assert.equal(contract, factoryWatchSubscription);
      watchSubscribes += 1;
      watchEmit = onEvent;
      watchClosed = o?.onClosed ?? null;
      return { ready: Promise.resolve(), release: async () => { watchReleases += 1; } };
    },
    addComposerPill(spec: { id: string; workspaceId: string; agentId: string; button: { title?: string; label?: string; behavior?: { kind?: string } } }) {
      const rec: PillRecord = {
        id: spec.id, workspaceId: spec.workspaceId, agentId: spec.agentId,
        label: spec.button.label, title: spec.button.title, behaviorKind: spec.button.behavior?.kind,
        updates: [], removed: false,
      };
      pills.push(rec);
      return {
        update(patch: { label?: string; title?: string }) {
          rec.updates.push(patch);
          if (patch.label !== undefined) rec.label = patch.label;
          if (patch.title !== undefined) rec.title = patch.title;
        },
        remove() { rec.removed = true; },
      };
    },
    paseo: {
      agents: {
        ...(opts.withAgentList ? {
          async list(input: { signal?: AbortSignal }) {
            agentsListCalls += 1;
            agentSignal = input.signal;
            return {
              entries: [],
              subscription: {
                ready: Promise.resolve(),
                subscribe(h: AgentHandlers) { agentHandlers = h; return () => { agentsUnsubscribed += 1; }; },
                release: async () => { agentsReleased += 1; },
              },
            };
          },
        } : {}),
        ref: (agentId: string) => (opts.refWorkspaces?.[agentId] ? { workspaceId: opts.refWorkspaces[agentId] } : null),
      },
    },
  } as unknown as PluginClientContext;

  return {
    client, pills, rpcCalls,
    activePills: () => pills.filter((p) => !p.removed),
    emitSnapshot: (runs: FactoryRun[], updatedAt: string) => watchEmit?.(makeSnapshot(runs, updatedAt)),
    closeWatch: (error?: Error) => watchClosed?.({ error }),
    emitAgents: (entries: Array<{ id: string; workspaceId: string }>) =>
      agentHandlers?.snapshot?.({ entries: entries.map((agent) => ({ agent })) }),
    emitAgentUpdate: (payload: Record<string, unknown>) => agentHandlers?.update?.({ type: "agent_update", payload }),
    stats: () => ({ watchSubscribes, watchReleases, agentsListCalls, agentsUnsubscribed, agentsReleased, signalAborted: agentSignal?.aborted ?? false }),
  };
}

const DummyCard: ComponentType<{ agentId: string; runId: string; theme: PluginHostProps["theme"] }> = () => null;
const pillModel: ConversationPillModel = { conversationRuns, conversationSummary };

test("legacy full refresh reads task sources at least 100 times less than a per-agent scan", async () => {
  const env = createImperativeClient({ withAgentList: true });
  const dispose = loadPillModule().registerConversationPill(env.client, DummyCard, pillModel);
  const agents = Array.from({ length: 3000 }, (_, i) => ({ id: `agent-${i}`, workspaceId: "ws-1" }));
  let sourceReads = 0;
  const runs = Array.from({ length: 500 }, (_, i) => ({
    ...makeRun(`run-${i}`),
    get originAgentId() {
      sourceReads += 1;
      return agents[i % 50].id;
    },
  }));
  try {
    await Promise.resolve();
    env.emitAgents(agents);
    env.emitSnapshot(runs, "2026-12-17T10:01:00Z");
    const previousReads = agents.length * runs.length;
    assert.ok(sourceReads >= runs.length && sourceReads <= previousReads / 100,
      `Read ${sourceReads} task sources, compared with ${previousReads} before indexing`);
    assert.equal(sourceReads, 1000);
    assert.deepEqual(env.activePills().map(({ agentId, label }) => [agentId, label]).sort(),
      agents.slice(0, 50).map(({ id }) => [id, "10 个活跃"]).sort());
  } finally {
    dispose();
  }
});

test("imperative fallback shares installationStore single watch, tracks task switches, keeps terminal runs visible, and cleans up on unmount", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const mod = loadPillModule();
  const env = createImperativeClient({ withAgentList: true });
  const stopShared = connectFactoryStore(env.client);
  const disposePill = mod.registerConversationPill(env.client, DummyCard, pillModel);
  try {
    await Promise.resolve();
    assert.equal(env.stats().watchSubscribes, 1);
    assert.equal(env.stats().agentsListCalls, 1);
    assert.equal(installationStore(env.client).read().connectionState, "connecting");

    env.emitAgents([{ id: "agent-a", workspaceId: "ws-1" }, { id: "agent-b", workspaceId: "ws-2" }]);
    const r1 = makeRun("run-1", { originAgentId: "agent-a", originWorkspaceId: "ws-1", revision: 1 });
    env.emitSnapshot([r1], "2026-12-17T10:01:00Z");
    assert.equal(env.pills.length, 1);
    assert.deepEqual([env.pills[0].id, env.pills[0].agentId, env.pills[0].label, env.pills[0].title, env.pills[0].behaviorKind], [
      mod.FACTORY_CONVERSATION_PILL_ID, "agent-a", "1 个活跃", "软件工厂：1 个活跃", "popover",
    ]);

    const r2 = makeRun("run-2", { originAgentId: "agent-a", phase: "prepare", status: "needs_input", revision: 1 });
    const r3 = makeRun("run-3", { originAgentId: "agent-b", phase: "review", status: "ready", revision: 1 });
    env.emitSnapshot([r1, r2, r3], "2026-12-17T10:02:00Z");
    assert.equal(env.pills.length, 2);
    assert.equal(env.pills[0].label, "2 个活跃，1 个待处理");
    assert.equal(env.pills[0].updates.length, 1);
    assert.deepEqual([env.pills[1].agentId, env.pills[1].label], ["agent-b", "1 个活跃，1 个待处理"]);

    const r1Done = makeRun("run-1", { originAgentId: "agent-a", phase: "done", status: "done", revision: 2, updatedAt: "2026-12-17T10:03:00Z" });
    env.emitSnapshot([r1Done, r2, r3], "2026-12-17T10:03:00Z");
    assert.equal(env.pills[0].removed, false);
    assert.equal(env.pills[0].label, "1 个活跃，1 个待处理");

    const r2Canceled = makeRun("run-2", { originAgentId: "agent-a", phase: "canceled", status: "canceled", revision: 2, updatedAt: "2026-12-17T10:04:00Z" });
    env.emitSnapshot([r1Done, r2Canceled, r3], "2026-12-17T10:04:00Z");
    assert.equal(env.pills[0].removed, false);
    assert.equal(env.pills[0].label, "2 个已结束");
    assert.deepEqual(env.activePills().map((p) => p.agentId), ["agent-a", "agent-b"]);

    env.emitAgentUpdate({ kind: "upsert", agent: { id: "agent-b", workspaceId: "ws-foreign" } });
    assert.equal(env.pills[1].removed, true);
    assert.deepEqual(env.activePills().map((p) => p.agentId), ["agent-a"]);

    env.emitAgentUpdate({ kind: "remove", agentId: "agent-b" });
    assert.equal(env.activePills().length, 1);
    env.emitAgentUpdate({ kind: "upsert", agent: { id: "agent-b", workspaceId: "ws-2" } });
    assert.equal(env.activePills().length, 2);
    env.emitSnapshot([], "2026-12-17T10:05:00Z");
    assert.equal(env.activePills().length, 0);

    env.emitSnapshot([r3], "2026-12-17T10:06:00Z");
    assert.equal(env.activePills().length, 1);
    env.closeWatch(new Error("socket closed"));
    assert.equal(env.activePills().length, 0);
    env.emitAgentUpdate({ kind: "upsert", agent: { id: "agent-b", workspaceId: "ws-3" } });
    assert.equal(env.activePills().length, 0);
    t.mock.timers.tick(500);
    assert.equal(env.activePills().length, 0);
    env.emitSnapshot([
      makeRun("run-3", { originAgentId: "agent-a", revision: 2, updatedAt: "2026-12-17T10:07:00Z" }),
    ], "2026-12-17T10:07:00Z");
    assert.deepEqual(env.activePills().map((p) => [p.agentId, p.workspaceId, p.label]), [
      ["agent-a", "ws-1", "1 个活跃"],
    ]);

    disposePill();
    disposePill();
    assert.equal(env.activePills().length, 0);
    assert.deepEqual(env.stats(), { watchSubscribes: 2, watchReleases: 1, agentsListCalls: 1, agentsUnsubscribed: 1, agentsReleased: 1, signalAborted: true });

    env.emitSnapshot([r1Done, r2Canceled, r3, makeRun("run-4", { originAgentId: "agent-a", updatedAt: "2026-12-17T10:05:00Z" })], "2026-12-17T10:05:00Z");
    env.emitAgentUpdate({ kind: "upsert", agent: { id: "agent-a", workspaceId: "ws-1" } });
    assert.equal(env.activePills().length, 0);
  } finally {
    disposePill();
    stopShared();
  }
  assert.equal(env.stats().watchSubscribes, 2);
  assert.equal(env.stats().watchReleases, 2);
});

test("imperative fallback without agents.list resolves origin/ref targets, hides on disconnect, and releases sole watch on unmount", () => {
  const mod = loadPillModule();
  const env = createImperativeClient({ withAgentList: false, refWorkspaces: { "agent-ref": "ws-ref", "agent-direct": "ws-direct" } });
  const dispose = mod.registerConversationPill(env.client, DummyCard, pillModel);
  try {
    assert.equal(env.stats().watchSubscribes, 1);
    env.emitSnapshot([
      makeRun("run-d", { originAgentId: "agent-direct", originWorkspaceId: "ws-direct" }),
      makeRun("run-r", { originAgentId: "agent-ref", originWorkspaceId: null, phase: "prepare", status: "needs_input" }),
    ], "2026-12-17T11:00:00Z");
    assert.deepEqual(env.activePills().map((p) => [p.agentId, p.workspaceId, p.label]), [
      ["agent-direct", "ws-direct", "1 个活跃"],
    ]);
    env.closeWatch(new Error("socket closed"));
    assert.equal(env.activePills().length, 0);
  } finally {
    dispose();
  }
  assert.equal(env.stats().watchSubscribes, 1);
  assert.equal(env.stats().watchReleases, 1);
});

test("cached card actions after disconnect block write RPCs without leaving optimistic state while keeping read-only refresh working", async () => {
  const refreshedRun = makeRun("run-stale", {
    originAgentId: "agent-a",
    originWorkspaceId: "ws-1",
    phase: "prepare",
    status: "needs_input",
    revision: 2,
    updatedAt: "2026-12-17T12:02:00Z",
  });
  const env = createImperativeClient({
    withAgentList: false,
    onRpc: async (contract) => {
      if (contract.name === "factory.snapshot") {
        return makeSnapshot([refreshedRun], "2026-12-17T12:02:00Z");
      }
      throw new Error(`Unexpected write RPC: ${contract.name}`);
    },
  });
  const stopShared = connectFactoryStore(env.client);
  const store = installationStore(env.client);
  try {
    const initialRun = makeRun("run-stale", {
      originAgentId: "agent-a",
      originWorkspaceId: "ws-1",
      phase: "prepare",
      status: "needs_input",
      revision: 1,
      updatedAt: "2026-12-17T12:00:00Z",
    });
    env.emitSnapshot([initialRun], "2026-12-17T12:00:00Z");
    const cachedFeed = store.read();
    assert.equal(cachedFeed.connectionState, "connected");

    env.closeWatch(new Error("socket closed"));
    assert.equal(store.read().connectionState, "reconnecting");

    await assert.rejects(
      cachedFeed.approvePlan({ runId: "run-stale", expectedRevision: 1 }),
      /只读状态/,
    );
    await assert.rejects(
      cachedFeed.controlRun({ runId: "run-stale", expectedRevision: 1, action: "pause" }),
      /只读状态/,
    );
    await assert.rejects(
      cachedFeed.deleteRuns({ runIds: ["run-stale"] }),
      /只读状态/,
    );
    await assert.rejects(
      cachedFeed.startRun({ workspaceId: "ws-1", requirement: "new task" }),
      /只读状态/,
    );

    assert.equal(env.rpcCalls.length, 0);
    const afterBlocked = store.read();
    assert.equal(afterBlocked.runs[0]?.phase, "prepare");
    assert.equal(afterBlocked.runs[0]?.status, "needs_input");
    assert.equal(afterBlocked.runs[0]?.revision, 1);
    assert.equal(afterBlocked.isRunBusy("run-stale"), false);
    assert.equal(afterBlocked.starting, false);

    await cachedFeed.refresh();
    assert.deepEqual(env.rpcCalls.map((c) => c.name), ["factory.snapshot"]);
    assert.equal(store.read().runs[0]?.revision, 2);
  } finally {
    stopShared();
  }

  await assert.rejects(
    store.read().controlRun({ runId: "run-stale", expectedRevision: 2, action: "pause" }),
    /尚未连接到主机/,
  );
  assert.deepEqual(env.rpcCalls.map((c) => c.name), ["factory.snapshot"]);
});

test("declarative host stub opens and renders popover on click, switches conversations, and cleans up on unmount", () => {
  const mod = loadPillModule({ declarative: true });
  const env = createImperativeClient({ withAgentList: false });
  const registeredItems: ComposerPillItemContribution[] = [];
  let removedItemCount = 0;
  const client = Object.assign(env.client, {
    addComposerPillItem(contribution: ComposerPillItemContribution) {
      registeredItems.push(contribution);
      return () => {
        removedItemCount += 1;
      };
    },
  });
  const Card = (props: ConversationPillCardProps) => ({ type: "Card", props, key: null });
  const theme = { colors: { surface0: "#0D0E11" } } as PluginHostProps["theme"];
  const layout = { compact: false } as PluginHostProps["layout"];
  const openedPopovers: Array<ComponentType<ComposerPillPopoverProps>> = [];
  const openPopover = (Content: ComponentType<ComposerPillPopoverProps>) => {
    openedPopovers.push(Content);
  };
  const openScreen = () => {};

  const stopShared = connectFactoryStore(client);
  const dispose = mod.registerConversationPill(client, Card as unknown as ComponentType<ConversationPillCardProps>, pillModel);
  try {
    assert.equal(registeredItems.length, 1);
    assert.equal(registeredItems[0].id, mod.FACTORY_CONVERSATION_PILL_ID);
    assert.equal(registeredItems[0].title, "软件工厂");
    assert.equal(env.pills.length, 0);
    assert.equal(env.stats().watchSubscribes, 1);

    const PillItem = registeredItems[0].Component as unknown as (props: Record<string, unknown>) => unknown;
    assert.equal(PillItem({ workspaceId: "ws-1", agentId: "agent-a", theme, layout, openScreen, openPopover }), null);

    env.emitSnapshot([
      makeRun("run-1", { originAgentId: "agent-a", phase: "build", status: "running" }),
      makeRun("run-2", { originAgentId: "agent-a", phase: "prepare", status: "needs_input" }),
      makeRun("run-done", { originAgentId: "agent-a", phase: "done", status: "done" }),
      makeRun("run-3", { originAgentId: "agent-b", phase: "review", status: "ready" }),
    ], "2026-12-17T13:00:00Z");

    const pillA = PillItem({ workspaceId: "ws-1", agentId: "agent-a", theme, layout, openScreen, openPopover }) as VNode;
    assert.equal(pillA.type, "ComposerPill");
    assert.equal(pillA.props.icon, "Factory");
    assert.equal(pillA.props.label, "2 个活跃，1 个待处理");
    assert.equal(pillA.props.title, "软件工厂：2 个活跃，1 个待处理");

    (pillA.props.onPress as () => void)();
    assert.equal(openedPopovers.length, 1);
    const Popover = openedPopovers[0] as unknown as (props: Record<string, unknown>) => unknown;

    let closeCalls = 0;
    const close = () => { closeCalls += 1; };
    const popA = Popover({ workspaceId: "ws-1", agentId: "agent-a", theme, layout, close, openScreen }) as VNode;
    assert.equal(popA.key, JSON.stringify(["agent-a", "ws-1"]));
    assert.equal(findVNodes(popA, "Badge")[0]?.props.label, "2 个活跃，1 个待处理");
    assert.equal(findVNodes(popA, "Badge")[0]?.props.color, "#60A5FA");
    assert.deepEqual(
      findVNodes(popA, "Card").map((n) => [n.props.agentId, n.props.runId]),
      [["agent-a", "run-2"], ["agent-a", "run-1"], ["agent-a", "run-done"]],
    );

    // Switch conversation to agent-b and then to an empty conversation
    const pillB = PillItem({ workspaceId: "ws-2", agentId: "agent-b", theme, layout, openScreen, openPopover }) as VNode;
    assert.equal(pillB.props.label, "1 个活跃，1 个待处理");
    const popB = Popover({ workspaceId: "ws-2", agentId: "agent-b", theme, layout, close, openScreen }) as VNode;
    assert.equal(popB.key, JSON.stringify(["agent-b", "ws-2"]));
    assert.equal(findVNodes(popB, "Badge")[0]?.props.label, "1 个活跃，1 个待处理");
    assert.deepEqual(
      findVNodes(popB, "Card").map((n) => [n.props.agentId, n.props.runId]),
      [["agent-b", "run-3"]],
    );

    assert.equal(PillItem({ workspaceId: "ws-1", agentId: "agent-empty", theme, layout, openScreen, openPopover }), null);
    const popEmpty = Popover({ workspaceId: "ws-1", agentId: "agent-empty", theme, layout, close, openScreen }) as VNode;
    assert.equal(popEmpty.key, JSON.stringify(["agent-empty", "ws-1"]));
    assert.equal(findVNodes(popEmpty, "Notice")[0]?.props.message, "当前会话暂无软件工厂任务。");
    (findVNodes(popEmpty, "Button")[0]?.props.onPress as () => void)();
    assert.equal(closeCalls, 1);

    // Unmount: removes declarative item once, ignores stale click, and renders null
    dispose();
    dispose();
    assert.equal(removedItemCount, 1);
    (pillA.props.onPress as () => void)();
    assert.equal(openedPopovers.length, 1);
    assert.equal(PillItem({ workspaceId: "ws-1", agentId: "agent-a", theme, layout, openScreen, openPopover }), null);
    assert.equal(Popover({ workspaceId: "ws-1", agentId: "agent-a", theme, layout, close, openScreen }), null);
  } finally {
    dispose();
    stopShared();
  }
  assert.equal(env.stats().watchSubscribes, 1);
  assert.equal(env.stats().watchReleases, 1);
});

test("store waits for host acceptance and rejects duplicate or stale clicks", async () => {
  const ready = makeRun("accept-current", { phase: "review", status: "ready", revision: 7 });
  const done = makeRun(ready.id, { phase: "done", status: "done", revision: 8 });
  let finish: (result: { run: FactoryRun }) => void = () => {};
  const reply = new Promise<{ run: FactoryRun }>((resolve) => { finish = resolve; });
  const env = createImperativeClient({ withAgentList: false, onRpc: async () => reply });
  const stop = connectFactoryStore(env.client);
  try {
    env.emitSnapshot([ready], ready.updatedAt);
    const store = installationStore(env.client);
    const request = { runId: ready.id, expectedRevision: 7, mode: "keep-branch" as const };
    const accepting = store.read().acceptRun(request);
    await assert.rejects(store.read().acceptRun(request), /正在处理中/);
    assert.equal(store.read().runs[0]?.status, "ready");
    assert.equal(env.rpcCalls.length, 1);
    finish({ run: done });
    assert.equal((await accepting).status, "done");
    await assert.rejects(store.read().acceptRun(request), /版本已变化/);
    assert.equal(env.rpcCalls.length, 1);
  } finally {
    stop();
  }
});
