import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";
import type { OptimisticWorkspaceState } from "./optimistic";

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

const [deviceQueueModule, optimisticModule, modelModule] = await Promise.all([
  import("./device-queue"),
  import("./optimistic"),
  import("./model"),
]).finally(() => loader.deregister());

const { createDeviceWriteQueue } = deviceQueueModule;
const { createOptimisticWorkspaceController } = optimisticModule;
const { classifySidebarEmptyState, isEffectivelyPinned } = modelModule;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test("Coyote Time delays archive commit and allows clean 1-click undo without calling daemon", async () => {
  const archivedCalls: string[] = [];
  let latestState: OptimisticWorkspaceState<{ key: string }> = {
    pinOverrides: new Map(),
    pendingArchives: new Map(),
    hitstopKeys: new Set<string>(),
  };

  const controller = createOptimisticWorkspaceController<{ key: string }>({
    coyoteTimeMs: 40,
    hitstopMs: 15,
    commitPin: async () => {},
    commitArchive: async (ref) => {
      archivedCalls.push(ref.key);
      return { error: null };
    },
    onChange: (state) => {
      latestState = state;
    },
  });

  try {
    controller.queueArchive({ key: "ws:1" }, "Test WS");
    assert.equal(latestState.pendingArchives.has("ws:1"), true);
    assert.equal(latestState.pendingArchives.get("ws:1")?.phase, "grace");
    assert.equal(archivedCalls.length, 0);

    // Undo during Coyote Time cancels commit completely
    const undone = controller.undoArchive("ws:1");
    assert.equal(undone, true);
    assert.equal(latestState.pendingArchives.has("ws:1"), false);
    assert.equal(latestState.hitstopKeys.has("ws:1"), true);

    await sleep(60);
    assert.equal(archivedCalls.length, 0);
  } finally {
    controller.dispose();
  }
});

test("archive commits after Coyote Time and rolls back cleanly on daemon error or timeout", async () => {
  const notices: Array<{ message: string; variant: string }> = [];
  let failMode: "error-result" | "hang" = "error-result";
  let commitCount = 0;

  const controller = createOptimisticWorkspaceController<{ key: string }>({
    coyoteTimeMs: 20,
    hitstopMs: 10,
    archiveTimeoutMs: 35,
    commitPin: async () => {},
    commitArchive: async () => {
      commitCount += 1;
      if (failMode === "error-result") {
        return { error: "dirty worktree" };
      }
      return new Promise(() => {});
    },
    onChange: () => {},
    onNotice: (message, variant) => {
      notices.push({ message, variant });
    },
  });

  try {
    // 1. Daemon returns structured error -> rolls back immediately
    controller.queueArchive({ key: "ws:err" }, "Dirty WS");
    await sleep(45);
    assert.equal(commitCount, 1);
    assert.equal(controller.getState().pendingArchives.has("ws:err"), false);
    assert.equal(notices.length, 1);
    assert.match(notices[0].message, /dirty worktree/);

    // 2. Daemon hangs -> timeout bounds liveness and rolls back
    failMode = "hang";
    controller.queueArchive({ key: "ws:hang" }, "Hung WS");
    await sleep(80);
    assert.equal(commitCount, 2);
    assert.equal(controller.getState().pendingArchives.has("ws:hang"), false);
    assert.equal(notices.length, 2);
    assert.match(notices[1].message, /超时/);

    // 3. Controller revive restores emit after dispose (StrictMode / remount safety)
    controller.dispose();
    controller.revive();
    let revivedStateSeen = false;
    const revivedController = createOptimisticWorkspaceController<{ key: string }>({
      coyoteTimeMs: 40,
      commitPin: async () => {},
      commitArchive: async () => ({ error: null }),
      onChange: (state) => {
        if (state.pendingArchives.has("ws:revived")) {
          revivedStateSeen = true;
        }
      },
    });
    revivedController.dispose();
    revivedController.revive();
    revivedController.queueArchive({ key: "ws:revived" }, "Revived WS");
    assert.equal(revivedStateSeen, true);
    revivedController.undoArchive("ws:revived");
    revivedController.dispose();
  } finally {
    controller.dispose();
  }
});

test("optimistic pin reflects linearly, triggers hitstop, and ignores stale superseded failure", async () => {
  const resolvers: Array<{ resolve: () => void; reject: (err: Error) => void }> = [];
  const notices: string[] = [];

  const controller = createOptimisticWorkspaceController<{ key: string }>({
    hitstopMs: 25,
    pinTimeoutMs: 200,
    commitPin: () =>
      new Promise<void>((resolve, reject) => {
        resolvers.push({ resolve, reject });
      }),
    commitArchive: async () => ({ error: null }),
    onChange: () => {},
    onNotice: (msg) => notices.push(msg),
  });

  try {
    // Toggle 1: pin
    controller.togglePin({ key: "ws:p" }, false);
    assert.equal(
      isEffectivelyPinned("ws:p", null, controller.getState().pinOverrides),
      true,
    );
    assert.equal(controller.getState().hitstopKeys.has("ws:p"), true);

    // Toggle 2 before Toggle 1 settles: unpin
    controller.togglePin({ key: "ws:p" }, true);
    assert.equal(
      isEffectivelyPinned("ws:p", "2026-12-10T00:00:00.000Z", controller.getState().pinOverrides),
      false,
    );

    // Toggle 1 rejects late -> must NOT clobber Toggle 2's optimistic state
    resolvers[0].reject(new Error("stale failure"));
    await sleep(10);
    assert.equal(controller.getState().pinOverrides.get("ws:p")?.pinned, false);
    assert.equal(notices.length, 0);

    // Toggle 2 succeeds and server snapshot reconciles -> override clears
    resolvers[1].resolve();
    controller.reconcile(new Map([["ws:p", { pinnedAt: null }]]));
    assert.equal(controller.getState().pinOverrides.has("ws:p"), false);

    // Hitstop auto-clears after window
    await sleep(35);
    assert.equal(controller.getState().hitstopKeys.has("ws:p"), false);
  } finally {
    controller.dispose();
  }
});

test("device write queue drains coalesced writes without deadlock and breaks conflict loops", async () => {
  interface Prefs {
    count: number;
  }

  const savedValues: Prefs[] = [];
  const firstSaveResolvers: Array<(ok: boolean) => void> = [];
  let callIndex = 0;

  const queue = createDeviceWriteQueue<Prefs>(
    { count: 0 },
    {
      isEqual: (a, b) => a.count === b.count,
      saveTimeoutMs: 100,
      maxRetries: 2,
      save: (values) => {
        callIndex += 1;
        savedValues.push(values);
        if (callIndex === 1) {
          return new Promise<boolean>((resolve) => {
            firstSaveResolvers.push(resolve);
          });
        }
        return Promise.resolve(true);
      },
      reload: async () => {},
    },
  );

  try {
    queue.syncRemote("rev-1", { count: 0 });

    // Enqueue 1 (in flight), then enqueue 2 and 3 while 1 is still in flight
    queue.enqueue({ count: 1 });
    queue.enqueue({ count: 2 });
    queue.enqueue({ count: 3 });

    assert.equal(queue.getSnapshot().inFlight, true);
    assert.equal(queue.getSnapshot().hasPending, true);

    // Finish save #1 -> queue MUST immediately drain coalesced value { count: 3 } without waiting for rev change
    assert.equal(firstSaveResolvers.length, 1);
    firstSaveResolvers[0](true);
    await sleep(15);

    assert.deepEqual(savedValues, [{ count: 1 }, { count: 3 }]);
    assert.equal(queue.getSnapshot().inFlight, false);
    assert.equal(queue.getSnapshot().hasPending, false);
  } finally {
    queue.dispose();
  }

  // Conflict loop test: always returning false must stop after maxRetries (Deadlock Freedom)
  let conflictCalls = 0;
  let reloadCalls = 0;
  const errors: Array<string | null> = [];
  const conflictQueue = createDeviceWriteQueue<Prefs>(
    { count: 0 },
    {
      isEqual: (a, b) => a.count === b.count,
      saveTimeoutMs: 50,
      maxRetries: 2,
      save: async () => {
        conflictCalls += 1;
        return false;
      },
      reload: async () => {
        reloadCalls += 1;
      },
      onSaveError: (err) => errors.push(err),
    },
  );

  try {
    conflictQueue.syncRemote("rev-1", { count: 0 });
    conflictQueue.enqueue({ count: 9 });
    await sleep(40);
    assert.equal(conflictCalls, 3); // 1 initial + 2 retries
    assert.equal(reloadCalls, 2);
    assert.equal(conflictQueue.getSnapshot().inFlight, false);
    assert.equal(conflictQueue.getSnapshot().hasPending, false);
    assert.equal(conflictQueue.getSnapshot().values.count, 9); // Graceful degradation retains local value
    assert.ok(errors.some((e) => typeof e === "string" && e.includes("冲突")));
  } finally {
    conflictQueue.dispose();
  }

  // Hung save timeout test (Liveness)
  const hungErrors: Array<string | null> = [];
  const hungQueue = createDeviceWriteQueue<Prefs>(
    { count: 0 },
    {
      isEqual: (a, b) => a.count === b.count,
      saveTimeoutMs: 25,
      save: () => new Promise<boolean>(() => {}),
      reload: async () => {},
      onSaveError: (err) => hungErrors.push(err),
    },
  );

  try {
    hungQueue.syncRemote("rev-1", { count: 0 });
    hungQueue.enqueue({ count: 5 });
    await sleep(50);
    assert.equal(hungQueue.getSnapshot().inFlight, false);
    assert.ok(hungErrors.some((e) => typeof e === "string" && e.includes("超时")));
  } finally {
    hungQueue.dispose();
  }
});

test("classifySidebarEmptyState avoids vacuously-true offline states on empty host lists", () => {
  // Empty host list must NOT vacuously claim offline
  assert.equal(
    classifySidebarEmptyState({
      hosts: [],
      unreadCount: 0,
      pendingCount: 0,
      runningCount: 0,
      factoryTaskCount: 0,
      recentCount: 0,
      pinnedCount: 0,
      mainGroupCount: 0,
      emptyProjectCount: 0,
      isSearching: false,
    }),
    "no-projects",
  );

  assert.equal(
    classifySidebarEmptyState({
      hosts: [{ status: "connecting" }],
      unreadCount: 0,
      pendingCount: 0,
      runningCount: 0,
      factoryTaskCount: 0,
      recentCount: 0,
      pinnedCount: 0,
      mainGroupCount: 0,
      emptyProjectCount: 0,
      isSearching: false,
    }),
    "connecting",
  );

  assert.equal(
    classifySidebarEmptyState({
      hosts: [{ status: "offline" }],
      unreadCount: 0,
      pendingCount: 0,
      runningCount: 0,
      factoryTaskCount: 0,
      recentCount: 0,
      pinnedCount: 0,
      mainGroupCount: 0,
      emptyProjectCount: 0,
      isSearching: false,
    }),
    "offline",
  );

  assert.equal(
    classifySidebarEmptyState({
      hosts: [{ status: "online" }],
      unreadCount: 0,
      pendingCount: 0,
      runningCount: 0,
      factoryTaskCount: 0,
      recentCount: 0,
      pinnedCount: 0,
      mainGroupCount: 0,
      emptyProjectCount: 12,
      isSearching: false,
    }),
    "all-projects-idle",
  );

  assert.equal(
    classifySidebarEmptyState({
      hosts: [{ status: "online" }],
      unreadCount: 0,
      pendingCount: 0,
      runningCount: 2,
      factoryTaskCount: 0,
      recentCount: 0,
      pinnedCount: 0,
      mainGroupCount: 0,
      emptyProjectCount: 12,
      isSearching: false,
    }),
    "ready",
  );

  assert.equal(
    classifySidebarEmptyState({
      hosts: [{ status: "online" }],
      unreadCount: 0,
      pendingCount: 0,
      runningCount: 0,
      factoryTaskCount: 0,
      recentCount: 3,
      pinnedCount: 0,
      mainGroupCount: 0,
      emptyProjectCount: 12,
      isSearching: false,
    }),
    "ready",
  );

  assert.equal(
    classifySidebarEmptyState({
      hosts: [{ status: "online" }],
      unreadCount: 0,
      pendingCount: 0,
      runningCount: 0,
      factoryTaskCount: 0,
      recentCount: 0,
      pinnedCount: 0,
      mainGroupCount: 0,
      emptyProjectCount: 0,
      isSearching: true,
    }),
    "no-search-matches",
  );
});
