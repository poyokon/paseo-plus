import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";
import type { WorkspaceIndicator } from "@getpaseo/plugin";
import type { SidebarGroupingMode } from "../../shared/sidebar-view";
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

const [modelModule, optimisticModule, queueModule] = await Promise.all([
  import("./model"),
  import("./optimistic"),
  import("./device-queue"),
]).finally(() => loader.deregister());

const {
  buildDisambiguatedPathLabels,
  buildSidebarProjection,
  classifySidebarEmptyState,
  comparePinnedWorkspaces,
  compareProjectsForMode,
  compareRecentWorkspaces,
  compareRunningWorkspaces,
  compareText,
  compareUnreadWorkspaces,
  compareWorkspacesByActivity,
  normalizePath,
  parseProjectGroup,
  pickHighestSeverityIndicator,
  UNGROUPED_KEY,
} = modelModule;
const { createOptimisticWorkspaceController } = optimisticModule;
const { createDeviceWriteQueue } = queueModule;

function createRng(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

function pick<T>(rng: () => number, items: readonly T[]): T {
  return items[Math.floor(rng() * items.length)]!;
}

const INDICATORS: readonly WorkspaceIndicator[] = [
  "failed",
  "needs_input",
  "attention",
  "running",
  "done",
];

function assertStrictWeakOrder<T>(
  label: string,
  items: readonly T[],
  cmp: (a: T, b: T) => number,
) {
  for (let i = 0; i < items.length; i++) {
    assert.equal(cmp(items[i]!, items[i]!), 0, `${label}: irreflexive failed at ${i}`);
  }
  for (let i = 0; i < items.length; i++) {
    for (let j = i + 1; j < items.length; j++) {
      const ab = Math.sign(cmp(items[i]!, items[j]!));
      const ba = Math.sign(cmp(items[j]!, items[i]!));
      assert.equal(ab, ba === 0 ? 0 : -ba, `${label}: antisymmetry failed at (${i}, ${j})`);
    }
  }
  const sorted = [...items].sort(cmp);
  for (let i = 0; i < sorted.length; i++) {
    for (let j = i + 1; j < sorted.length; j++) {
      assert.ok(
        cmp(sorted[i]!, sorted[j]!) <= 0,
        `${label}: sorted order violated transitivity at (${i}, ${j})`,
      );
    }
  }
}

test("S1 all sidebar comparators satisfy strict weak ordering on randomized inputs", () => {
  const rng = createRng(0x51deba01);
  const words = ["alpha", "Beta", "proj-2", "proj-10", "项目A", "项目B", "", "org/team/app", "org/app"];
  const baseMs = Date.UTC(2026, 6, 1, 0, 0, 0);
  const randomStamp = () => {
    const r = rng();
    if (r < 0.2) return null;
    if (r < 0.25) return "not-a-date";
    return new Date(baseMs + Math.floor(rng() * 10) * 60_000).toISOString();
  };

  for (let trial = 0; trial < 20; trial++) {
    const projects = Array.from({ length: 16 }, () => ({
      displayName: `${pick(rng, words)}/${pick(rng, words)}`,
      rootPath: `/work/${pick(rng, words)}/${pick(rng, words)}`,
    }));
    assertStrictWeakOrder("compareText", words, compareText);
    assertStrictWeakOrder("compareProjects(prefix)", projects, (a, b) =>
      compareProjectsForMode(a, b, "prefix"),
    );
    assertStrictWeakOrder("compareProjects(path)", projects, (a, b) =>
      compareProjectsForMode(a, b, "path"),
    );

    const workspaces = Array.from({ length: 18 }, (_, i) => ({
      pinnedAt: randomStamp(),
      lastPromptAt: randomStamp(),
      statusEnteredAt: randomStamp(),
      createdAt: randomStamp() ?? new Date(baseMs).toISOString(),
      title: rng() < 0.3 ? null : pick(rng, words),
      name: `ws-${i % 7}`,
      indicator: pick(rng, INDICATORS),
    }));
    assertStrictWeakOrder("compareWorkspacesByActivity", workspaces, compareWorkspacesByActivity);
    assertStrictWeakOrder("comparePinnedWorkspaces", workspaces, comparePinnedWorkspaces);
    assertStrictWeakOrder("compareUnreadWorkspaces", workspaces, compareUnreadWorkspaces);
    assertStrictWeakOrder("compareRunningWorkspaces", workspaces, compareRunningWorkspaces);
    assertStrictWeakOrder("compareRecentWorkspaces", workspaces, compareRecentWorkspaces);
  }
});

test("S2 buildDisambiguatedPathLabels assigns distinct labels to distinct normalized paths", () => {
  const rng = createRng(0x51deba02);
  const segments = ["work", "dev", "org", "team", "apps", "core", "services", "alpha", "beta"];

  for (let trial = 0; trial < 120; trial++) {
    const count = 2 + Math.floor(rng() * 14);
    const paths: string[] = [];
    for (let i = 0; i < count; i++) {
      const depth = 1 + Math.floor(rng() * 5);
      const parts = Array.from({ length: depth }, () => pick(rng, segments));
      const raw = rng() < 0.2 ? `\\${parts.join("\\")}\\` : `/${parts.join("/")}//`;
      paths.push(raw);
    }
    if (rng() < 0.3) paths.push("/");

    const labels = buildDisambiguatedPathLabels(paths);
    const uniqueNormalized = Array.from(new Set(paths.map((p) => normalizePath(p))));
    assert.equal(labels.size, uniqueNormalized.length);

    const seenLabels = new Map<string, string>();
    for (const norm of uniqueNormalized) {
      const label = labels.get(norm);
      assert.ok(label && label.length > 0, `empty label for ${norm}`);
      const prev = seenLabels.get(label);
      assert.equal(
        prev,
        undefined,
        `collision between "${prev}" and "${norm}" -> "${label}" (trial ${trial})`,
      );
      seenLabels.set(label, norm);
    }
  }

  const deepA = "/orgA/" + Array.from({ length: 18 }, (_, i) => `s${i}`).join("/");
  const deepB = "/orgB/" + Array.from({ length: 18 }, (_, i) => `s${i}`).join("/");
  const deepLabels = buildDisambiguatedPathLabels([deepA, deepB]);
  assert.notEqual(deepLabels.get(deepA), deepLabels.get(deepB));
});

test("S3 buildSidebarProjection conserves projects, workspaces, depth, and severity across random trees", () => {
  const rng = createRng(0x51deba03);
  const orgs = ["acme", "poyokon", "tools", ""];
  const teams = ["core", "web", "mobile", ""];

  for (let trial = 0; trial < 100; trial++) {
    const groupingMode: SidebarGroupingMode = rng() < 0.5 ? "prefix" : "path";
    const isSearching = rng() < 0.35;
    const hideEmptyProjects = rng() < 0.65;
    const projectCount = 1 + Math.floor(rng() * 25);

    const groupMap = new Map<string, { key: string; title: string | null; items: { key: string }[] }>();
    const allUnpinned = new Map<string, { key: string }[]>();
    const matchedUnpinned = new Map<string, { key: string }[]>();
    const pinnedCount = new Map<string, number>();
    const indicatorByProject = new Map<string, WorkspaceIndicator>();
    const matchedProjects = new Set<string>();
    const expectedProjects = new Set<string>();
    const allWsKeys: string[] = [];

    for (let p = 0; p < projectCount; p++) {
      const pKey = `p-${p}`;
      const org = pick(rng, orgs);
      const team = pick(rng, teams);
      const displayName = [org, team, `repo-${p}`].filter(Boolean).join("/");
      const rootPath = `/${org || "root"}/${team || "misc"}/repo-${p}`;
      const info = parseProjectGroup({ displayName, rootPath }, groupingMode);
      let bucket = groupMap.get(info.groupKey);
      if (!bucket) {
        bucket = { key: info.groupKey, title: info.groupTitle, items: [] };
        groupMap.set(info.groupKey, bucket);
      }
      bucket.items.push({ key: pKey });

      const wsCount = Math.floor(rng() * 5);
      const wsList = Array.from({ length: wsCount }, (_, w) => {
        const key = `w-${p}-${w}`;
        allWsKeys.push(key);
        return { key };
      });
      allUnpinned.set(pKey, wsList);
      const mWs = wsList.filter(() => rng() < 0.5);
      matchedUnpinned.set(pKey, mWs);
      pinnedCount.set(pKey, Math.floor(rng() * 3));
      if (rng() < 0.7) indicatorByProject.set(pKey, pick(rng, INDICATORS));
      if (rng() < 0.4) matchedProjects.add(pKey);

      if (!isSearching || matchedProjects.has(pKey) || mWs.length > 0) {
        expectedProjects.add(pKey);
      }
    }

    const activeWorkspaceKey = allWsKeys.length > 0 && rng() < 0.7 ? pick(rng, allWsKeys) : null;
    const projection = buildSidebarProjection({
      groupingMode,
      projectGroups: Array.from(groupMap.values()),
      allUnpinnedByProject: allUnpinned,
      matchedUnpinnedByProject: matchedUnpinned,
      pinnedCountByProject: pinnedCount,
      indicatorByProject,
      matchedProjectKeys: matchedProjects,
      activeWorkspaceKey,
      isSearching,
      hideEmptyProjects,
    });

    const seenProjects = new Set<string>();
    let countedEmpty = 0;
    let countedMainWs = 0;

    const verifyTree = (
      nodes: typeof projection.mainGroups,
      expectedDepth: number,
      isEmptyTree: boolean,
    ) => {
      for (const node of nodes) {
        assert.equal(node.depth, expectedDepth, `depth mismatch on ${node.key}`);
        assert.ok(node.projectCount > 0, `empty branch ${node.key} must be pruned`);
        verifyTree(node.subfolders, expectedDepth + 1, isEmptyTree);

        let directWs = 0;
        for (const entry of node.projects) {
          assert.equal(seenProjects.has(entry.ref.key), false, `duplicate project ${entry.ref.key}`);
          seenProjects.add(entry.ref.key);
          directWs += entry.workspaces.length;
          if (isEmptyTree) {
            assert.equal(entry.isEmpty, true);
            countedEmpty++;
          } else {
            countedMainWs += entry.workspaces.length;
          }
          const hasActive =
            activeWorkspaceKey !== null && entry.workspaces.some((w) => w.key === activeWorkspaceKey);
          assert.equal(entry.containsActive, hasActive);
        }

        const expectedProjCount =
          node.projects.length + node.subfolders.reduce((s, f) => s + f.projectCount, 0);
        const expectedWsCount =
          directWs + node.subfolders.reduce((s, f) => s + f.workspaceCount, 0);
        assert.equal(node.projectCount, expectedProjCount);
        assert.equal(node.workspaceCount, expectedWsCount);

        const expectedIndicator = pickHighestSeverityIndicator([
          ...node.projects.map((p) => p.indicator),
          ...node.subfolders.map((f) => f.indicator),
        ]);
        assert.equal(node.indicator, expectedIndicator);

        const expectedContainsActive =
          node.projects.some((p) => p.containsActive) ||
          node.subfolders.some((f) => f.containsActive);
        assert.equal(node.containsActive, expectedContainsActive);
      }
    };

    verifyTree(projection.mainGroups, 0, false);
    verifyTree(projection.emptyGroups, 0, true);
    const mainRootKeys = new Set(projection.mainGroups.map((group) => group.key));
    for (const emptyGroup of projection.emptyGroups) {
      if (emptyGroup.key !== UNGROUPED_KEY) {
        assert.equal(
          mainRootKeys.has(emptyGroup.key),
          false,
          `named top-level group ${emptyGroup.key} must not appear in both mainGroups and emptyGroups`,
        );
      }
      assert.equal(emptyGroup.workspaceCount, 0);
    }
    if (!isSearching && hideEmptyProjects) {
      for (const mainGroup of projection.mainGroups) {
        assert.ok(
          mainGroup.workspaceCount > 0,
          `top-level main group ${mainGroup.key} must have at least one workspace when hiding empty groups`,
        );
        if (mainGroup.key === UNGROUPED_KEY) {
          for (const entry of mainGroup.projects) {
            assert.equal(
              entry.isEmpty,
              false,
              `ungrouped main project ${entry.ref.key} must not be empty when hiding empty projects`,
            );
          }
        }
      }
    } else {
      assert.equal(projection.emptyGroups.length, 0);
      assert.equal(projection.emptyProjectCount, 0);
    }
    assert.equal(seenProjects.size, expectedProjects.size);
    for (const pKey of expectedProjects) {
      assert.equal(seenProjects.has(pKey), true);
    }
    assert.equal(projection.emptyProjectCount, countedEmpty);
    assert.equal(projection.totalVisibleWorkspaces, countedMainWs);

    const emptyKind = classifySidebarEmptyState({
      hosts: [],
      unreadCount: 0,
      pendingCount: 0,
      runningCount: 0,
      factoryTaskCount: 0,
      recentCount: 0,
      pinnedCount: 0,
      mainGroupCount: projection.mainGroups.length,
      emptyProjectCount: projection.emptyProjectCount,
      isSearching,
    });
    assert.notEqual(emptyKind, "offline");
    assert.notEqual(emptyKind, "connecting");
    if (projection.mainGroups.length > 0) {
      assert.equal(emptyKind, "ready");
    }
  }
});

test("S4 optimistic workspace controller & device write queue preserve sequence safety and liveness", async () => {
  const rng = createRng(0x51deba04);

  let latest: OptimisticWorkspaceState<{ key: string }> = {
    pinOverrides: new Map(),
    pendingArchives: new Map(),
    hitstopKeys: new Set(),
  };
  const pendingResolvers: Array<{ key: string; fail: boolean; settle: () => void }> = [];

  const controller = createOptimisticWorkspaceController<{ key: string }>({
    coyoteTimeMs: 5,
    hitstopMs: 5,
    pinTimeoutMs: 500,
    archiveTimeoutMs: 500,
    commitPin: (ref) =>
      new Promise<void>((resolve, reject) => {
        const fail = rng() < 0.4;
        pendingResolvers.push({
          key: ref.key,
          fail,
          settle: () => (fail ? reject(new Error("boom")) : resolve()),
        });
      }),
    commitArchive: async () => ({ error: rng() < 0.3 ? "err" : null }),
    onChange: (state) => {
      latest = state;
    },
  });

  try {
    for (let step = 0; step < 30; step++) {
      const key = `ws-${step % 4}`;
      const currentPinned = latest.pinOverrides.get(key)?.pinned ?? false;
      controller.togglePin({ key }, currentPinned);
      assert.equal(latest.pinOverrides.get(key)?.pinned, !currentPinned);

      if (step % 5 === 0) {
        controller.queueArchive({ key }, key);
        if (rng() < 0.5) {
          controller.undoArchive(key);
          assert.equal(latest.pendingArchives.has(key), false);
        }
      }
      if (pendingResolvers.length > 0 && rng() < 0.5) {
        const idx = Math.floor(rng() * pendingResolvers.length);
        const [item] = pendingResolvers.splice(idx, 1);
        item!.settle();
        await new Promise((r) => setTimeout(r, 1));
      }
    }
    while (pendingResolvers.length > 0) {
      pendingResolvers.shift()!.settle();
    }
    await new Promise((r) => setTimeout(r, 20));
    const live = new Map<string, { readonly pinnedAt: string | null }>();
    for (const [k, ov] of latest.pinOverrides) {
      live.set(k, { pinnedAt: ov.pinned ? new Date().toISOString() : null });
    }
    controller.reconcile(live);
    assert.equal(latest.pinOverrides.size, 0);
  } finally {
    controller.dispose();
  }

  let savedValue = 0;
  let rev = 1;
  let errors: (string | null)[] = [];
  const queue = createDeviceWriteQueue<number>(0, {
    saveTimeoutMs: 200,
    maxRetries: 2,
    isEqual: (a, b) => a === b,
    save: async (nextVal, expectedRev) => {
      await new Promise((r) => setTimeout(r, 1));
      if (expectedRev !== `r${rev}`) return false;
      savedValue = nextVal;
      rev++;
      queue.syncRemote(`r${rev}`, savedValue);
      return true;
    },
    reload: async () => {
      queue.syncRemote(`r${rev}`, savedValue);
    },
    onSaveError: (err) => errors.push(err),
  });

  try {
    queue.syncRemote("r1", 0);
    for (let i = 1; i <= 15; i++) {
      queue.enqueue(i);
      if (i % 4 === 0) await new Promise((r) => setTimeout(r, 2));
    }
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(savedValue, 15);
    assert.equal(errors.at(-1) ?? null, null);
  } finally {
    queue.dispose();
  }
});

test("factory origins respect top-section precedence and are independent of pin and recent limits", () => {
  const rng = createRng(0x51deba05);
  const {
    buildFactoryTaskWorkspaceKeys, isEffectivelyPinned, isWorkspaceFactoryTask,
    isWorkspaceRecentCandidate, partitionRunningWorkspaces, DEFAULT_RECENT_WORKSPACE_LIMIT,
  } = modelModule;
  const hosts = [{ serverId: "host-a" }, { serverId: "host-b" }];
  for (let sample = 0; sample < 60; sample++) {
    const workspaces = hosts.flatMap(({ serverId }) => Array.from({ length: 50 }, (_, id) => ({
      ref: { key: JSON.stringify([serverId, String(id)]) },
      originWorkspaceId: String(id),
      onSourceHost: serverId === "host-a",
      background: false,
      unread: rng() < 0.1,
      running: rng() < 0.1,
      executing: rng() < 0.4,
      activeOrigin: rng() < 0.85,
      pinnedAt: rng() < 0.5 ? "2026-12-19T00:00:00Z" : null,
    })));
    const snapshot = {
      hostId: "host-a",
      runs: workspaces.filter((ws) => ws.onSourceHost && ws.activeOrigin).map((ws) => ({
        phase: "build" as const, status: "running" as const, archivedAt: null,
        id: ws.originWorkspaceId, createdAt: "2026-12-19T00:00:00Z", workspaceId: ws.originWorkspaceId,
        originWorkspaceId: ws.originWorkspaceId, originAgentId: "agent",
      })),
    };
    const keysOf = (refs: readonly { key: string }[]) => new Set(refs.map((ref) => ref.key));
    const unread = keysOf(workspaces.filter((ws) => ws.unread).map((ws) => ws.ref));
    const ordinary = keysOf(workspaces.filter((ws) => ws.running).map((ws) => ws.ref));
    const executing = keysOf(workspaces.filter((ws) => ws.executing).map((ws) => ws.ref));
    const running = workspaces.filter((ws) => !ws.unread && (ws.running || ws.executing)).map((ws) => ws.ref);
    const sections = partitionRunningWorkspaces(running, executing, ordinary);
    const standard = keysOf(sections.standard);
    const origins = buildFactoryTaskWorkspaceKeys(snapshot, "connected", null, hosts);
    const tasks = keysOf(workspaces.filter((ws) => isWorkspaceFactoryTask(ws, origins, unread, standard)).map((ws) => ws.ref));
    const factory = keysOf(sections.factory.filter((ref) => !tasks.has(ref.key)));
    const excluded = new Set([...unread, ...standard, ...tasks, ...factory]);
    const pinned = keysOf(workspaces.filter((ws) => isEffectivelyPinned(ws.ref.key, ws.pinnedAt)).map((ws) => ws.ref));
    const recent = keysOf(workspaces.filter((ws) =>
      !pinned.has(ws.ref.key) && isWorkspaceRecentCandidate(ws, excluded)
    ).slice(0, DEFAULT_RECENT_WORKSPACE_LIMIT).map((ws) => ws.ref));

    assert.ok(tasks.size > DEFAULT_RECENT_WORKSPACE_LIMIT);
    assert.ok(recent.size <= DEFAULT_RECENT_WORKSPACE_LIMIT);
    for (const ws of workspaces) {
      const { key } = ws.ref;
      assert.ok([unread, standard, tasks, factory, recent].filter((section) => section.has(key)).length <= 1);
      assert.equal(tasks.has(key), ws.onSourceHost && ws.activeOrigin && !ws.unread && !ws.running);
      assert.equal(factory.has(key), ws.executing && !ws.unread && !ws.running && !tasks.has(key));
      assert.equal(pinned.has(key), ws.pinnedAt !== null);
    }
  }
});

test("pending workspaces remain disjoint from unread, running, factory tasks and recent across indicator combinations", () => {
  const rng = createRng(39);
  for (let index = 0; index < 200; index += 1) {
    const workspace = { ref: { key: "target" }, indicator: pick(rng, INDICATORS), background: rng() < 0.25 };
    const keys = () => new Set(rng() < 0.5 ? ["target"] : []);
    const unreadAgents = keys();
    const runningAgents = keys();
    const factoryAgents = keys();
    const ordinaryAgents = keys();
    const unread = modelModule.isWorkspaceUnread(workspace, unreadAgents, factoryAgents);
    const running = modelModule.isWorkspaceRunning(
      workspace, runningAgents, new Set(unread ? ["target"] : []), factoryAgents,
    );
    const pending = modelModule.isWorkspacePendingCandidate(workspace, unreadAgents, runningAgents,
      factoryAgents, ordinaryAgents);
    const factoryTask = modelModule.isWorkspaceFactoryTask(
      workspace,
      new Set(["target"]),
      new Set(unread ? ["target"] : []),
      new Set(running ? ["target"] : []),
      new Set(pending ? ["target"] : []),
    );
    const eligible = !workspace.background && !modelModule.isFactoryOnlyWorkspace(workspace, factoryAgents, ordinaryAgents);
    const exclusiveKeys = new Set(unread || running || pending || factoryTask ? ["target"] : []);
    const recent = eligible && modelModule.isWorkspaceRecentCandidate(workspace, exclusiveKeys);
    assert.equal(pending, eligible && !unread && !running);
    assert.ok(Number(unread) + Number(running) + Number(pending) + Number(factoryTask) + Number(recent) <= 1);
  }
});
