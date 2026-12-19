import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";
import type {
  AgentSuggestionState,
  NextPromptEvent,
  PromptSuggestion,
} from "../../shared/next-prompt";
import type { StoreSubscriptionClient } from "./store";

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

const [{ createPrefillController }, storeModule, sharedModule] = await Promise.all([
  import("./prefill"),
  import("./store"),
  import("../../shared/next-prompt"),
]).finally(() => loader.deregister());

const {
  connectNextPromptStore,
  createEligiblePredictionController,
  getAllStates,
  subscribeEligible,
  subscribeEligibleInvalidation,
  subscribeStore,
} = storeModule;
const { refreshNextPromptRpc } = sharedModule;

type AgentId = string;
type WorkspaceId = string;
type LayoutListener = () => void;

interface MockComposer {
  prompt: string;
  setPromptCalls: string[];
  setPrompt(text: string): void;
}

function createMockComposer(initialPrompt = ""): MockComposer {
  const composer: MockComposer = {
    prompt: initialPrompt,
    setPromptCalls: [],
    setPrompt(text: string) {
      composer.prompt = text;
      composer.setPromptCalls.push(text);
    },
  };
  return composer;
}

function makeSuggestion(id: string, label: string, prompt: string): PromptSuggestion {
  return { id, label, prompt };
}

function makeState(
  overrides: Partial<AgentSuggestionState> & Pick<AgentSuggestionState, "status">,
): AgentSuggestionState {
  return {
    agentId: "agent-1",
    workspaceId: "ws-1",
    suggestions: [],
    updatedAt: "2026-12-03T15:00:00.000Z",
    error: null,
    ...overrides,
  };
}

test("unmodified prefill is cleared when remove, loading, idle, or error arrives", () => {
  const composer = createMockComposer("");
  const controller = createPrefillController(() => composer);

  // Round 1 ready -> auto-prefills suggestion 1
  controller.handleState(
    makeState({
      status: "ready",
      updatedAt: "2026-12-03T15:00:01.000Z",
      suggestions: [makeSuggestion("s1", "旧建议", "继续运行旧测试")],
    }),
    true,
  );
  assert.equal(composer.prompt, "继续运行旧测试");
  assert.equal(controller.get("agent-1")?.lastFilledPrompt, "继续运行旧测试");

  // Subagent notification triggers turn N+1 -> server sends remove -> pruned from activeIds
  controller.pruneRemoved(new Set<AgentId>());
  assert.equal(composer.prompt, "");
  assert.equal(controller.get("agent-1"), undefined);

  // Round 2 ready -> composer is now empty so new suggestion auto-prefills cleanly
  controller.handleState(
    makeState({
      status: "ready",
      updatedAt: "2026-12-03T15:00:02.000Z",
      suggestions: [makeSuggestion("s2", "新建议", "检查最新构建结果")],
    }),
    true,
  );
  assert.equal(composer.prompt, "检查最新构建结果");

  // Transition to loading clears unmodified prefill
  controller.handleState(
    makeState({
      status: "loading",
      updatedAt: "2026-12-03T15:00:03.000Z",
    }),
    true,
  );
  assert.equal(composer.prompt, "");
  assert.equal(controller.get("agent-1")?.lastFilledPrompt, null);
  assert.equal(controller.get("agent-1")?.activeIndex, 0);

  // Round 3 ready -> idle/error also clears unmodified prefill
  controller.handleState(
    makeState({
      status: "ready",
      updatedAt: "2026-12-03T15:00:04.000Z",
      suggestions: [makeSuggestion("s3", "第三轮", "提交变更并补充说明")],
    }),
    true,
  );
  assert.equal(composer.prompt, "提交变更并补充说明");

  controller.handleState(
    makeState({
      status: "error",
      updatedAt: "2026-12-03T15:00:05.000Z",
      error: "timeout",
    }),
    true,
  );
  assert.equal(composer.prompt, "");
  assert.equal(controller.get("agent-1")?.lastFilledPrompt, null);
});

test("user-edited composer text is never cleared on remove/loading or overwritten on new ready", () => {
  const composer = createMockComposer("");
  const controller = createPrefillController(() => composer);

  controller.handleState(
    makeState({
      status: "ready",
      updatedAt: "2026-12-03T15:01:01.000Z",
      suggestions: [makeSuggestion("s1", "旧建议", "继续检查接口")],
    }),
    true,
  );
  assert.equal(composer.prompt, "继续检查接口");

  // User edits even a single character
  composer.prompt = "继续检查接口并补测试";

  // remove arrives -> must NOT clear user's edited prompt
  controller.pruneRemoved(new Set<AgentId>());
  assert.equal(composer.prompt, "继续检查接口并补测试");
  assert.equal(controller.get("agent-1"), undefined);

  // New ready arrives -> must NOT overwrite user's edited prompt
  controller.handleState(
    makeState({
      status: "ready",
      updatedAt: "2026-12-03T15:01:02.000Z",
      suggestions: [makeSuggestion("s2", "新建议", "全新的建议内容")],
    }),
    true,
  );
  assert.equal(composer.prompt, "继续检查接口并补测试");
  assert.equal(controller.get("agent-1")?.lastFilledPrompt, null);

  // Even when a ready prefill was edited and another ready arrives without remove, never overwrite
  composer.prompt = "";
  controller.handleState(
    makeState({
      status: "ready",
      updatedAt: "2026-12-03T15:01:03.000Z",
      suggestions: [makeSuggestion("s3", "第三轮", "运行类型检查")],
    }),
    true,
  );
  assert.equal(composer.prompt, "运行类型检查");
  composer.prompt = "运行类型检查！";

  controller.handleState(
    makeState({
      status: "ready",
      updatedAt: "2026-12-03T15:01:04.000Z",
      suggestions: [makeSuggestion("s4", "第四轮", "部署到预发环境")],
    }),
    true,
  );
  assert.equal(composer.prompt, "运行类型检查！");
  assert.equal(controller.get("agent-1")?.lastFilledPrompt, null);
});

test("missed remove before new ready safely replaces unmodified old prefill with new suggestion", () => {
  const composer = createMockComposer("");
  const controller = createPrefillController(() => composer);

  controller.handleState(
    makeState({
      status: "ready",
      updatedAt: "2026-12-03T15:02:01.000Z",
      suggestions: [
        makeSuggestion("s1", "旧建议1", "旧建议第一条"),
        makeSuggestion("s2", "旧建议2", "旧建议第二条"),
      ],
    }),
    true,
  );
  assert.equal(composer.prompt, "旧建议第一条");

  // User cycles to suggestion 2 (still tracked as unmodified prefill)
  const cycled = controller.cycle("agent-1", [
    makeSuggestion("s1", "旧建议1", "旧建议第一条"),
    makeSuggestion("s2", "旧建议2", "旧建议第二条"),
  ]);
  assert.equal(cycled, "cycled");
  assert.equal(composer.prompt, "旧建议第二条");
  assert.equal(controller.get("agent-1")?.lastFilledPrompt, "旧建议第二条");

  // Reconnect / coalesced event skips remove and directly delivers a new ready batch
  controller.handleState(
    makeState({
      status: "ready",
      updatedAt: "2026-12-03T15:02:02.000Z",
      suggestions: [makeSuggestion("s3", "新建议1", "新一轮预测结果")],
    }),
    true,
  );
  assert.equal(composer.prompt, "新一轮预测结果");
  assert.equal(controller.get("agent-1")?.lastFilledPrompt, "新一轮预测结果");
  assert.equal(controller.get("agent-1")?.activeIndex, 0);
  assert.equal(controller.get("agent-1")?.appliedUpdatedAt, "2026-12-03T15:02:02.000Z");

  // Re-syncing the same updatedAt must not overwrite again
  composer.prompt = "用户刚改的文本";
  controller.handleState(
    makeState({
      status: "ready",
      updatedAt: "2026-12-03T15:02:02.000Z",
      suggestions: [makeSuggestion("s3", "新建议1", "新一轮预测结果")],
    }),
    true,
  );
  assert.equal(composer.prompt, "用户刚改的文本");
});

type Unit = void;

function createMockSubscriptionClient() {
  let listener: ((event: NextPromptEvent) => void) | null = null;
  let closedHandler: ((closed: { error?: Error }) => void) | null = null;
  let unsubscribed = false;

  const client: StoreSubscriptionClient = {
    subscribe(_contract, _input, onEvent, options) {
      listener = onEvent as (event: NextPromptEvent) => void;
      closedHandler = options?.onClosed ?? null;
      const handle = Object.assign(
        () => {
          unsubscribed = true;
          listener = null;
          closedHandler = null;
        },
        {
          ready: Promise.resolve() as Promise<Unit>,
          release: async (): Promise<Unit> => {
            unsubscribed = true;
            listener = null;
            closedHandler = null;
          },
        },
      );
      return handle;
    },
  };

  return {
    client,
    emit(event: NextPromptEvent) {
      assert.ok(listener !== null, "subscription listener should be registered");
      listener(event);
    },
    close(error?: Error) {
      closedHandler?.({ error });
    },
    isUnsubscribed: () => unsubscribed,
  };
}

interface RecordedRefreshCall {
  contract: unknown;
  input: {
    agentId: string;
    workspaceId: string | null;
    auto?: boolean;
    turnId?: string | null;
  };
}

function createMockWorkspaceLayouts() {
  const listenersByWorkspace = new Map<WorkspaceId, Set<LayoutListener>>();

  return {
    workspaceLayout(workspaceId: WorkspaceId) {
      return {
        subscribe(listener: LayoutListener) {
          let set = listenersByWorkspace.get(workspaceId);
          if (!set) {
            set = new Set<LayoutListener>();
            listenersByWorkspace.set(workspaceId, set);
          }
          set.add(listener);
          return () => {
            const current = listenersByWorkspace.get(workspaceId);
            if (!current) {
              return;
            }
            current.delete(listener);
            if (current.size === 0) {
              listenersByWorkspace.delete(workspaceId);
            }
          };
        },
      };
    },
    emit(workspaceId: WorkspaceId) {
      const set = listenersByWorkspace.get(workspaceId);
      if (!set) {
        return;
      }
      for (const listener of Array.from(set)) {
        listener();
      }
    },
    activeCount(workspaceId?: WorkspaceId): number {
      if (workspaceId !== undefined) {
        return listenersByWorkspace.get(workspaceId)?.size ?? 0;
      }
      let total = 0;
      for (const set of listenersByWorkspace.values()) {
        total += set.size;
      }
      return total;
    },
  };
}

test("eligible event triggers refreshNextPromptRpc with auto=true and turnId for focused agent and deduplicates by agentId + turnId", () => {
  const focusedComposer = createMockComposer("");
  const backgroundComposer = createMockComposer("");

  let currentFocused: MockComposer | null = focusedComposer;
  const composersByAgent = new Map<AgentId, MockComposer>([
    ["agent-focused", focusedComposer],
    ["agent-background", backgroundComposer],
  ]);

  const rpcCalls: RecordedRefreshCall[] = [];
  let storeNotifications = 0;

  const unsubscribeStore = subscribeStore(() => {
    storeNotifications += 1;
  });

  const eligibleController = createEligiblePredictionController(
    {
      composers(selector) {
        if ("focused" in selector) {
          return currentFocused ? [currentFocused] : [];
        }
        const target = composersByAgent.get(selector.agentId);
        return target ? [target] : [];
      },
      async rpc(contract, input) {
        rpcCalls.push({ contract, input });
        return { ok: true, error: null };
      },
    },
    { pollIntervalMs: 60_000 },
  );

  const unsubscribeEligible = subscribeEligible(eligibleController.handleEligible);
  const unsubscribeInvalidation = subscribeEligibleInvalidation(eligibleController.clearPending);
  const sub = createMockSubscriptionClient();
  const stopStore = connectNextPromptStore(sub.client);

  try {
    // 1. Focused agent receives eligible -> triggers refreshNextPromptRpc once with auto: true & turnId
    sub.emit({
      kind: "eligible",
      agentId: "agent-focused",
      workspaceId: "ws-1",
      turnId: "turn-1",
    });
    assert.equal(rpcCalls.length, 1);
    assert.equal(rpcCalls[0].contract, refreshNextPromptRpc);
    assert.deepEqual(rpcCalls[0].input, {
      agentId: "agent-focused",
      workspaceId: "ws-1",
      auto: true,
      turnId: "turn-1",
    });
    // eligible must NOT write into suggestion state Map or notify store subscribers
    assert.equal(getAllStates().length, 0);
    assert.equal(storeNotifications, 0);

    // 2. Duplicate eligible for same agentId + turnId -> deduplicated (no extra RPC)
    sub.emit({
      kind: "eligible",
      agentId: "agent-focused",
      workspaceId: "ws-1",
      turnId: "turn-1",
    });
    assert.equal(rpcCalls.length, 1);

    // 3. Non-focused background agent receives eligible -> does NOT trigger immediately
    sub.emit({
      kind: "eligible",
      agentId: "agent-background",
      workspaceId: "ws-2",
      turnId: "turn-1",
    });
    assert.equal(rpcCalls.length, 1);

    // 4. No focused composer at all -> does NOT trigger immediately
    currentFocused = null;
    sub.emit({
      kind: "eligible",
      agentId: "agent-focused",
      workspaceId: "ws-1",
      turnId: "turn-2",
    });
    assert.equal(rpcCalls.length, 1);

    // 5. Refocusing focused agent on turn-2 -> triggers with auto: true & turnId
    currentFocused = focusedComposer;
    sub.emit({
      kind: "eligible",
      agentId: "agent-focused",
      workspaceId: "ws-1",
      turnId: "turn-2",
    });
    assert.equal(rpcCalls.length, 2);
    assert.deepEqual(rpcCalls[1].input, {
      agentId: "agent-focused",
      workspaceId: "ws-1",
      auto: true,
      turnId: "turn-2",
    });

    // 6. Unknown agentId even when a composer is focused -> does NOT trigger immediately
    sub.emit({
      kind: "eligible",
      agentId: "agent-missing",
      workspaceId: null,
      turnId: "turn-1",
    });
    assert.equal(rpcCalls.length, 2);

    // 7. Switching focus to background agent -> receiving eligible triggers refresh with auto: true
    currentFocused = backgroundComposer;
    sub.emit({
      kind: "eligible",
      agentId: "agent-background",
      workspaceId: "ws-2",
      turnId: "turn-1",
    });
    assert.equal(rpcCalls.length, 3);
    assert.deepEqual(rpcCalls[2].input, {
      agentId: "agent-background",
      workspaceId: "ws-2",
      auto: true,
      turnId: "turn-1",
    });
  } finally {
    unsubscribeEligible();
    unsubscribeInvalidation();
    eligibleController.dispose();
    stopStore();
    unsubscribeStore();
  }
  assert.equal(sub.isUnsubscribed(), true);
});

test("pending eligible triggers on workspaceLayout change and cross-workspace focus switch, then cleans up watchers", async () => {
  const composerA = createMockComposer("");
  const composerB = createMockComposer("");
  const composerOtherWs = createMockComposer("");

  let currentFocused: MockComposer | null = composerA;
  const composersByAgent = new Map<AgentId, MockComposer>([
    ["agent-a", composerA],
    ["agent-b", composerB],
    ["agent-other-ws", composerOtherWs],
  ]);

  const layouts = createMockWorkspaceLayouts();
  const rpcCalls: RecordedRefreshCall[] = [];

  const eligibleController = createEligiblePredictionController(
    {
      composers(selector) {
        if ("focused" in selector) {
          return currentFocused ? [currentFocused] : [];
        }
        const target = composersByAgent.get(selector.agentId);
        return target ? [target] : [];
      },
      async rpc(contract, input) {
        rpcCalls.push({ contract, input });
        return { ok: true, error: null };
      },
      workspaceLayout: layouts.workspaceLayout,
    },
    { pollIntervalMs: 15 },
  );

  const unsubscribeEligible = subscribeEligible(eligibleController.handleEligible);
  const unsubscribeInvalidation = subscribeEligibleInvalidation(eligibleController.clearPending);
  const sub = createMockSubscriptionClient();
  const stopStore = connectNextPromptStore(sub.client);

  try {
    // Part 1: Same-workspace tab switch triggers immediately via workspaceLayout.subscribe
    sub.emit({
      kind: "eligible",
      agentId: "agent-b",
      workspaceId: "ws-1",
      turnId: "turn-b-1",
    });
    assert.equal(rpcCalls.length, 0);
    assert.equal(layouts.activeCount("ws-1"), 1);

    // Layout event while still unfocused does not trigger
    layouts.emit("ws-1");
    assert.equal(rpcCalls.length, 0);
    assert.equal(layouts.activeCount("ws-1"), 1);

    // User switches tab to agent-b in ws-1 -> layout event flushes immediately
    currentFocused = composerB;
    layouts.emit("ws-1");
    assert.equal(rpcCalls.length, 1);
    assert.deepEqual(rpcCalls[0].input, {
      agentId: "agent-b",
      workspaceId: "ws-1",
      auto: true,
      turnId: "turn-b-1",
    });
    // Queue is now empty -> workspaceLayout subscription is released automatically
    assert.equal(layouts.activeCount(), 0);

    // Part 2: Cross-workspace focus switch (no workspaceLayout event fired) triggers via lightweight poll
    sub.emit({
      kind: "eligible",
      agentId: "agent-other-ws",
      workspaceId: "ws-2",
      turnId: "turn-ws2-1",
    });
    assert.equal(rpcCalls.length, 1);
    assert.equal(layouts.activeCount("ws-2"), 1);

    currentFocused = composerOtherWs;
    await new Promise<Unit>((resolve) => {
      setTimeout(resolve, 60);
    });

    assert.equal(rpcCalls.length, 2);
    assert.deepEqual(rpcCalls[1].input, {
      agentId: "agent-other-ws",
      workspaceId: "ws-2",
      auto: true,
      turnId: "turn-ws2-1",
    });
    assert.equal(layouts.activeCount(), 0);
  } finally {
    unsubscribeEligible();
    unsubscribeInvalidation();
    eligibleController.dispose();
    stopStore();
  }
});

test("pending eligible is cleared on remove, upsert, or snapshot before focus returns", () => {
  const composerActive = createMockComposer("");
  const composerRemoved = createMockComposer("");
  const composerUpserted = createMockComposer("");
  const composerSnapshotted = createMockComposer("");

  let currentFocused: MockComposer | null = composerActive;
  const composersByAgent = new Map<AgentId, MockComposer>([
    ["agent-active", composerActive],
    ["agent-removed", composerRemoved],
    ["agent-upserted", composerUpserted],
    ["agent-snapshotted", composerSnapshotted],
  ]);

  const layouts = createMockWorkspaceLayouts();
  const rpcCalls: RecordedRefreshCall[] = [];

  const eligibleController = createEligiblePredictionController(
    {
      composers(selector) {
        if ("focused" in selector) {
          return currentFocused ? [currentFocused] : [];
        }
        const target = composersByAgent.get(selector.agentId);
        return target ? [target] : [];
      },
      async rpc(contract, input) {
        rpcCalls.push({ contract, input });
        return { ok: true, error: null };
      },
      workspaceLayout: layouts.workspaceLayout,
    },
    { pollIntervalMs: 60_000 },
  );

  const unsubscribeEligible = subscribeEligible(eligibleController.handleEligible);
  const unsubscribeInvalidation = subscribeEligibleInvalidation(eligibleController.clearPending);
  const sub = createMockSubscriptionClient();
  const stopStore = connectNextPromptStore(sub.client);

  try {
    // 1. Background agent receives eligible then remove (e.g. new turn starts / dismiss / close)
    sub.emit({
      kind: "eligible",
      agentId: "agent-removed",
      workspaceId: "ws-rm",
      turnId: "turn-old-1",
    });
    assert.equal(layouts.activeCount("ws-rm"), 1);

    sub.emit({ kind: "remove", agentId: "agent-removed" });
    assert.equal(layouts.activeCount("ws-rm"), 0);

    currentFocused = composerRemoved;
    eligibleController.flushFocused();
    assert.equal(rpcCalls.length, 0);

    // 2. Background agent receives eligible then upsert (e.g. manual /next started loading or ready)
    currentFocused = composerActive;
    sub.emit({
      kind: "eligible",
      agentId: "agent-upserted",
      workspaceId: "ws-up",
      turnId: "turn-old-2",
    });
    assert.equal(layouts.activeCount("ws-up"), 1);

    sub.emit({
      kind: "upsert",
      item: makeState({
        agentId: "agent-upserted",
        workspaceId: "ws-up",
        status: "loading",
      }),
    });
    assert.equal(layouts.activeCount("ws-up"), 0);

    currentFocused = composerUpserted;
    eligibleController.flushFocused();
    assert.equal(rpcCalls.length, 0);

    // 3. Background agent receives eligible then snapshot containing that agentId
    currentFocused = composerActive;
    sub.emit({
      kind: "eligible",
      agentId: "agent-snapshotted",
      workspaceId: "ws-snap",
      turnId: "turn-old-3",
    });
    assert.equal(layouts.activeCount("ws-snap"), 1);

    sub.emit({
      kind: "snapshot",
      items: [
        makeState({
          agentId: "agent-snapshotted",
          workspaceId: "ws-snap",
          status: "ready",
          suggestions: [makeSuggestion("s1", "继续", "继续验证结果")],
        }),
      ],
    });
    assert.equal(layouts.activeCount("ws-snap"), 0);

    currentFocused = composerSnapshotted;
    eligibleController.flushFocused();
    assert.equal(rpcCalls.length, 0);
  } finally {
    unsubscribeEligible();
    unsubscribeInvalidation();
    eligibleController.dispose();
    stopStore();
  }
});

test("expired pending eligible entry is dropped without triggering RPC on focus", () => {
  const composerActive = createMockComposer("");
  const composerExpired = createMockComposer("");

  let currentFocused: MockComposer | null = composerActive;
  let currentNow = 1_000_000;
  const composersByAgent = new Map<AgentId, MockComposer>([
    ["agent-active", composerActive],
    ["agent-expired", composerExpired],
  ]);

  const layouts = createMockWorkspaceLayouts();
  const rpcCalls: RecordedRefreshCall[] = [];

  const eligibleController = createEligiblePredictionController(
    {
      composers(selector) {
        if ("focused" in selector) {
          return currentFocused ? [currentFocused] : [];
        }
        const target = composersByAgent.get(selector.agentId);
        return target ? [target] : [];
      },
      async rpc(contract, input) {
        rpcCalls.push({ contract, input });
        return { ok: true, error: null };
      },
      workspaceLayout: layouts.workspaceLayout,
    },
    {
      now: () => currentNow,
      pollIntervalMs: 60_000,
    },
  );

  const unsubscribeEligible = subscribeEligible(eligibleController.handleEligible);
  const unsubscribeInvalidation = subscribeEligibleInvalidation(eligibleController.clearPending);
  const sub = createMockSubscriptionClient();
  const stopStore = connectNextPromptStore(sub.client);

  try {
    sub.emit({
      kind: "eligible",
      agentId: "agent-expired",
      workspaceId: "ws-exp",
      turnId: "turn-exp-1",
    });
    assert.equal(layouts.activeCount("ws-exp"), 1);
    assert.equal(rpcCalls.length, 0);

    // Advance past 15-minute TTL
    currentNow += 15 * 60_000 + 1;
    currentFocused = composerExpired;
    layouts.emit("ws-exp");

    assert.equal(rpcCalls.length, 0);
    assert.equal(layouts.activeCount(), 0);
  } finally {
    unsubscribeEligible();
    unsubscribeInvalidation();
    eligibleController.dispose();
    stopStore();
  }
});

test("connectNextPromptStore onEligible option forwards eligible events directly", () => {
  const received: Array<{ agentId: string; workspaceId: string | null; turnId: string | null }> = [];
  const sub = createMockSubscriptionClient();

  const stopStore = connectNextPromptStore(sub.client, {
    onEligible(event) {
      received.push({
        agentId: event.agentId,
        workspaceId: event.workspaceId,
        turnId: event.turnId,
      });
    },
  });

  try {
    sub.emit({
      kind: "eligible",
      agentId: "agent-x",
      workspaceId: null,
      turnId: "turn-9",
    });
    assert.deepEqual(received, [
      { agentId: "agent-x", workspaceId: null, turnId: "turn-9" },
    ]);
    assert.equal(getAllStates().length, 0);
  } finally {
    stopStore();
  }
});

test("client diagnostic trace logs stay sanitized and record subscription, eligible, and rpc lifecycle", async () => {
  const originalInfo = console.info;
  const captured: Array<{ prefix: unknown; payload: Record<string, unknown>; raw: string }> = [];
  console.info = (...args: unknown[]) => {
    if (args[0] === "[next-prompt]" && typeof args[1] === "string") {
      captured.push({
        prefix: args[0],
        payload: JSON.parse(args[1]) as Record<string, unknown>,
        raw: args[1],
      });
    }
  };

  const composerFocused = createMockComposer("");
  const composerPending = createMockComposer("");
  let currentFocused: MockComposer | null = composerFocused;
  const composersByAgent = new Map<AgentId, MockComposer>([
    ["agent-1234567890", composerFocused],
    ["agent-abcdefghij", composerPending],
  ]);
  const layouts = createMockWorkspaceLayouts();

  const eligibleController = createEligiblePredictionController(
    {
      composers(selector) {
        if ("focused" in selector) {
          return currentFocused ? [currentFocused] : [];
        }
        const target = composersByAgent.get(selector.agentId);
        return target ? [target] : [];
      },
      async rpc() {
        return { ok: true, error: null };
      },
      workspaceLayout: layouts.workspaceLayout,
    },
    { pollIntervalMs: 60_000 },
  );

  const unsubscribeEligible = subscribeEligible(eligibleController.handleEligible);
  const unsubscribeInvalidation = subscribeEligibleInvalidation(eligibleController.clearPending);
  const sub = createMockSubscriptionClient();
  const stopStore = connectNextPromptStore(sub.client);

  try {
    sub.emit({
      kind: "eligible",
      agentId: "agent-1234567890",
      workspaceId: "ws-log",
      turnId: "turn-log-1",
    });
    sub.emit({
      kind: "eligible",
      agentId: "agent-abcdefghij",
      workspaceId: "ws-log",
      turnId: "turn-log-2",
    });
    currentFocused = composerPending;
    layouts.emit("ws-log");
    sub.emit({
      kind: "upsert",
      item: makeState({
        agentId: "agent-1234567890",
        workspaceId: "ws-log",
        status: "ready",
        suggestions: [makeSuggestion("s1", "秘密胶囊标题", "绝不能出现在日志中的提示词正文")],
      }),
    });
    sub.close(new Error("validation failed"));

    await new Promise<Unit>((resolve) => {
      setTimeout(resolve, 10);
    });

    const events = captured.map((entry) => entry.payload.event);
    assert.ok(events.includes("subscribe.ready"));
    assert.ok(events.includes("subscribe.closed"));
    assert.ok(events.includes("sub.event"));
    assert.ok(events.includes("eligible"));
    assert.ok(events.includes("rpc.done"));

    const flushLog = captured.find(
      (entry) => entry.payload.event === "eligible" && entry.payload.action === "flush-trigger",
    );
    assert.ok(flushLog !== undefined);
    assert.equal(flushLog.payload.via, "layout");
    assert.equal(flushLog.payload.agent, "agent-ab");

    for (const entry of captured) {
      assert.equal(entry.raw.includes("绝不能出现在日志中的提示词正文"), false);
      assert.equal(entry.raw.includes("秘密胶囊标题"), false);
      assert.equal(entry.raw.includes("agent-1234567890"), false);
    }
  } finally {
    console.info = originalInfo;
    unsubscribeEligible();
    unsubscribeInvalidation();
    eligibleController.dispose();
    stopStore();
  }
});

test("eligible controller skips polling and watchers when disabled and bounds backoff polls when idle", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const composerActive = createMockComposer("");
  const composerBg = createMockComposer("");
  let currentFocused: MockComposer | null = composerActive;
  let focusInspections = 0;
  const composersByAgent = new Map<AgentId, MockComposer>([
    ["agent-active", composerActive],
    ["agent-bg", composerBg],
  ]);
  const layouts = createMockWorkspaceLayouts();
  const rpcCalls: RecordedRefreshCall[] = [];

  const controller = createEligiblePredictionController(
    {
      composers(selector) {
        if ("focused" in selector) {
          focusInspections += 1;
          return currentFocused ? [currentFocused] : [];
        }
        const target = composersByAgent.get(selector.agentId);
        return target ? [target] : [];
      },
      async rpc(contract, input) {
        rpcCalls.push({ contract, input });
        return { ok: true, error: null };
      },
      workspaceLayout: layouts.workspaceLayout,
    },
    { enabled: false, pollIntervalMs: 1_000, maxPollAttempts: 3 },
  );

  try {
    assert.equal(
      controller.handleEligible({
        kind: "eligible",
        agentId: "agent-bg",
        workspaceId: "ws-bg",
        turnId: "turn-disabled",
      }),
      false,
    );
    assert.equal(controller.hasPending("agent-bg"), false);
    assert.equal(layouts.activeCount(), 0);
    assert.equal(focusInspections, 0);
    t.mock.timers.tick(60_000);
    assert.equal(focusInspections, 0);
    assert.equal(rpcCalls.length, 0);

    controller.setEnabled(true);
    controller.handleEligible({
      kind: "eligible",
      agentId: "agent-bg",
      workspaceId: "ws-bg",
      turnId: "turn-bounded",
    });
    assert.equal(controller.hasPending("agent-bg"), true);
    assert.equal(layouts.activeCount("ws-bg"), 1);
    const inspectionsAfterInitial = focusInspections;

    t.mock.timers.tick(1_000);
    assert.equal(focusInspections, inspectionsAfterInitial + 1);
    t.mock.timers.tick(2_000);
    assert.equal(focusInspections, inspectionsAfterInitial + 2);
    t.mock.timers.tick(4_000);
    assert.equal(focusInspections, inspectionsAfterInitial + 3);

    t.mock.timers.tick(600_000);
    assert.equal(focusInspections, inspectionsAfterInitial + 3);
    assert.equal(rpcCalls.length, 0);

    currentFocused = composerBg;
    controller.flushFocused("focus");
    assert.equal(rpcCalls.length, 1);
    assert.equal(controller.hasPending("agent-bg"), false);
    assert.equal(layouts.activeCount(), 0);

    currentFocused = composerActive;
    controller.handleEligible({
      kind: "eligible",
      agentId: "agent-bg",
      workspaceId: "ws-bg",
      turnId: "turn-turnoff",
    });
    assert.equal(layouts.activeCount("ws-bg"), 1);
    controller.setEnabled(false);
    assert.equal(layouts.activeCount(), 0);
    assert.equal(controller.hasPending("agent-bg"), false);
    const inspectionsAfterDisable = focusInspections;
    t.mock.timers.tick(60_000);
    assert.equal(focusInspections, inspectionsAfterDisable);
  } finally {
    controller.dispose();
  }
});
