import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";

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

const insights = await import("../../shared/insights");
const [model, shared, factoryShared, botModel, upstream, bots, supervisor, renderer, pendingStore, factoryStore, secretStore] = await Promise.all([
  import("./model"),
  import("../../shared/sidebar-view"),
  import("../../shared/factory"),
  import("../bots/model"),
  import("./upstream"),
  import("../../shared/bots"),
  import("../../shared/supervisor-workspaces"),
  import("../../test-support/tsx-renderer"),
  import("./use-pending"),
  import("../factory/store"),
  import("./secret-hosts"),
]).finally(() => loader.deregister());

const {
  DEFAULT_RECENT_WORKSPACE_LIMIT,
  RUNNING_INDICATOR_LABEL,
  UNGROUPED_KEY,
  UNGROUPED_TITLE,
  areSidebarSettingsEqual,
  buildDisambiguatedPathLabels,
  buildFactoryTaskWorkspaceKeys,
  buildSidebarProjection,
  classifySidebarEmptyState,
  collectFolderKeys,
  comparePinnedWorkspaces,
  compareProjectsForMode,
  compareRecentWorkspaces,
  compareRunningWorkspaces,
  compareUnreadWorkspaces,
  compareWorkspacesByActivity,
  factoryStoreRunningWorkspaceKeys,
  formatWorkspaceDiffStat,
  formatWorkspaceRowLabels,
  isAgentRunningForSidebar,
  isAgentUnread,
  isDelegatedSubagent,
  isFactoryAgentRunningForSidebar,
  isFactoryOnlyWorkspace,
  isFactoryOwnedWorkspace,
  isFactoryRunAgent,
  isFactoryRunningWorkspace,
  isOpenFactoryRunAgent,
  isOpenOrdinaryTopLevelAgent,
  isOrdinaryAgentRunningForSidebar,
  isWorkspaceFactoryTask,
  isWorkspaceRecentCandidate,
  isWorkspaceRunning,
  isWorkspaceUnread,
  matchesProjectQuery,
  matchesWorkspaceQuery,
  parseProjectGroup,
  partitionRunningWorkspaces,
  pickHighestSeverityIndicator,
  resolveEffectiveWorkspaceIndicator,
  resolveEffectiveWorkspaceIndicatorLabel,
  setAllGroupsCollapsed,
  toggleCollapsedKey,
  tokenizeSearchQuery,
} = model;

const { FACTORY_RUN_LABEL, FACTORY_SLOT_LABEL, FACTORY_WORKSPACE_OWNER_KEY } = factoryShared;

const { DEFAULT_SIDEBAR_VIEW_SETTINGS, sidebarViewSettings, sidebarViewSettingsSchema } = shared;

test("parseProjectGroup splits multi-level / prefixes and sends unprefixed projects to 未分组", () => {
  assert.deepEqual(
    parseProjectGroup(
      { displayName: "开发工具/Paseo-Plus", rootPath: "/workspace/code/dev-tools/paseo-plus" },
      "prefix",
    ),
    {
      groupKey: "prefix:开发工具",
      groupTitle: "开发工具",
      folderSegments: ["开发工具"],
      projectLabel: "Paseo-Plus",
      isUngrouped: false,
      parentPath: null,
    },
  );

  assert.deepEqual(
    parseProjectGroup(
      { displayName: "acme / dev-tools / paseo-plus", rootPath: "/workspace/projects/acme/dev-tools/paseo-plus" },
      "prefix",
    ),
    {
      groupKey: "prefix:acme/dev-tools",
      groupTitle: "acme/dev-tools",
      folderSegments: ["acme", "dev-tools"],
      projectLabel: "paseo-plus",
      isUngrouped: false,
      parentPath: null,
    },
  );

  assert.deepEqual(
    parseProjectGroup({ displayName: "NotesApp", rootPath: "/srv/dev/personal/NotesApp" }, "prefix"),
    {
      groupKey: UNGROUPED_KEY,
      groupTitle: UNGROUPED_TITLE,
      folderSegments: [],
      projectLabel: "NotesApp",
      isUngrouped: true,
      parentPath: null,
    },
  );

  // Leading/trailing slash with only one real segment still counts as ungrouped
  const singleSegment = parseProjectGroup({ displayName: "/code/", rootPath: "/home/dev/code" }, "prefix");
  assert.equal(singleSegment.isUngrouped, true);
  assert.equal(singleSegment.groupKey, UNGROUPED_KEY);
  assert.equal(singleSegment.projectLabel, "code");
});

test("shared and per-Bot roots share one prefix group and resolve the same search labels", () => {
  const hostId = "local";
  const index = botModel.buildBotProjectDisplayNameIndex([{ id: "old", name: "助手" }]);
  const root = { hostId, displayName: "bot-workspaces", rootPath: "/srv/bot-workspaces" };
  const legacy = { hostId, displayName: "old", rootPath: "/srv/bot-workspaces/old" };
  const projects = [root, legacy].map(project => ({
    ...project, displayName: botModel.resolveBotProjectDisplayName(project, index, hostId),
  }));
  const groups = projects.map(project => parseProjectGroup(project, "prefix"));
  assert.deepEqual([...new Set(groups.map(group => group.groupKey))], ["prefix:bots"]);
  assert.deepEqual(groups.map(group => group.projectLabel), ["共享", "助手"]);
  assert.ok(groups.every(group => group.groupTitle === "bots" && !group.isUngrouped));
  assert.equal(parseProjectGroup(projects[0], "path").groupKey, "path:/srv");
  assert.ok(matchesProjectQuery(projects[0], "prefix", ["bots", "共享"]));
  const ws = {
    hostId, ref: { key: "ws" }, title: "评审", name: "topic", branch: null, labels: [], indicatorLabel: null,
    projectDisplayName: root.displayName, projectRootPath: root.rootPath,
  };
  const meta = model.botWorkspaceSearchMeta(ws, botModel.buildBotWorkspaceLookup([], hostId), index, hostId);
  assert.ok(matchesWorkspaceQuery(meta, ["bots/共享", "评审"]));
  assert.ok(matchesWorkspaceQuery(meta, ["bot-workspaces"]));
});

test("parseProjectGroup in path mode groups by parent directory and disambiguates collisions", () => {
  const infoA = parseProjectGroup(
    { displayName: "NotesApp", rootPath: "/srv/dev/personal/NotesApp" },
    "path",
  );
  const infoB = parseProjectGroup(
    { displayName: "sandbox", rootPath: "/workspace/code/personal/sandbox/" },
    "path",
  );
  const infoC = parseProjectGroup(
    { displayName: "开发工具/Paseo-Plus", rootPath: "/workspace/code/dev-tools/paseo-plus" },
    "path",
  );

  assert.equal(infoA.groupKey, "path:/srv/dev/personal");
  assert.equal(infoB.groupKey, "path:/workspace/code/personal");
  assert.equal(infoC.groupKey, "path:/workspace/code/dev-tools");

  const labels = buildDisambiguatedPathLabels([
    infoA.parentPath ?? "",
    infoB.parentPath ?? "",
    infoC.parentPath ?? "",
  ]);
  assert.equal(labels.get("/srv/dev/personal"), "dev/personal");
  assert.equal(labels.get("/workspace/code/personal"), "code/personal");
  assert.equal(labels.get("/workspace/code/dev-tools"), "dev-tools");
});

test("compareProjectsForMode places named groups before 未分组 and sorts consistently", () => {
  const items = [
    { displayName: "NotesApp", rootPath: "/srv/dev/personal/NotesApp" },
    { displayName: "开发工具/Sync-Tool", rootPath: "/workspace/code/dev-tools/sync-tool" },
    { displayName: "Acme/Catalog", rootPath: "/workspace/code/acme/catalog" },
    { displayName: "开发工具/Agent-Skills", rootPath: "/workspace/code/dev-tools/agent-skills" },
    { displayName: "code", rootPath: "/home/dev/code" },
  ];

  const sorted = [...items].sort((a, b) => compareProjectsForMode(a, b, "prefix"));
  assert.deepEqual(
    sorted.map((item) => item.displayName),
    [
      "Acme/Catalog",
      "开发工具/Agent-Skills",
      "开发工具/Sync-Tool",
      "code",
      "NotesApp",
    ],
  );
});

test("search helpers perform multi-term case-insensitive matching across projects and workspaces", () => {
  const terms = tokenizeSearchQuery("  paseo   PLUS ");
  assert.deepEqual(terms, ["paseo", "plus"]);

  assert.equal(
    matchesProjectQuery(
      { displayName: "开发工具/Paseo-Plus", rootPath: "/workspace/code/dev-tools/paseo-plus" },
      "prefix",
      terms,
    ),
    true,
  );
  assert.equal(
    matchesProjectQuery(
      { displayName: "开发工具/Cli-Hub", rootPath: "/workspace/code/dev-tools/cli-hub" },
      "prefix",
      terms,
    ),
    false,
  );

  const ws = {
    title: "Add grouped sidebar view",
    name: "sidebar-feat",
    branch: "feat/sidebar-groups",
    labels: ["UI", "Sidebar"],
    projectDisplayName: "开发工具/Paseo-Plus",
    projectRootPath: "/workspace/code/dev-tools/paseo-plus",
    indicatorLabel: "Running",
  };
  assert.equal(matchesWorkspaceQuery(ws, tokenizeSearchQuery("feat/sidebar ui")), true);
  assert.equal(matchesWorkspaceQuery(ws, tokenizeSearchQuery("开发工具 running")), true);
  assert.equal(matchesWorkspaceQuery(ws, tokenizeSearchQuery("acme")), false);

  const factoryWs = {
    title: "Optimize unit tests",
    name: "optimize-unit-tests",
    branch: "factory/task-demo-1",
    labels: [],
    projectDisplayName: "acme/api",
    projectRootPath: "/workspace/acme/api",
    indicator: "done" as const,
    indicatorLabel: null,
  };
  assert.equal(matchesWorkspaceQuery(factoryWs, tokenizeSearchQuery("运行中"), false), false);
  assert.equal(matchesWorkspaceQuery(factoryWs, tokenizeSearchQuery("running"), false), false);
  assert.equal(matchesWorkspaceQuery(factoryWs, tokenizeSearchQuery("运行中"), true), true);
  assert.equal(matchesWorkspaceQuery(factoryWs, tokenizeSearchQuery("running"), true), true);
});

test("workspace sorting prioritizes severity and recent activity, and preserves pin order", () => {
  const running = {
    pinnedAt: null,
    lastPromptAt: "2026-12-10T01:00:00.000Z",
    createdAt: "2026-12-10T01:00:00.000Z",
    title: "Running task",
    name: "running",
    indicator: "running" as const,
  };
  const failed = {
    pinnedAt: null,
    lastPromptAt: "2026-12-09T01:00:00.000Z",
    createdAt: "2026-12-09T01:00:00.000Z",
    title: "Failed task",
    name: "failed",
    indicator: "failed" as const,
  };
  const newerDone = {
    pinnedAt: null,
    lastPromptAt: "2026-12-10T02:00:00.000Z",
    createdAt: "2026-12-10T01:00:00.000Z",
    title: "Newer done",
    name: "newer-done",
    indicator: "done" as const,
  };
  const olderDone = {
    pinnedAt: null,
    lastPromptAt: "2026-12-08T02:00:00.000Z",
    createdAt: "2026-12-08T01:00:00.000Z",
    title: "Older done",
    name: "older-done",
    indicator: "done" as const,
  };

  const sorted = [olderDone, newerDone, running, failed].sort(compareWorkspacesByActivity);
  assert.deepEqual(
    sorted.map((item) => item.name),
    ["failed", "running", "newer-done", "older-done"],
  );

  const pinnedEarly = { ...olderDone, pinnedAt: "2026-12-01T00:00:00.000Z" };
  const pinnedLate = { ...failed, pinnedAt: "2026-12-05T00:00:00.000Z" };
  assert.deepEqual(
    [pinnedLate, pinnedEarly].sort(comparePinnedWorkspaces).map((item) => item.name),
    ["older-done", "failed"],
  );

  assert.equal(pickHighestSeverityIndicator(["done", "running", "needs_input"]), "needs_input");
  assert.equal(pickHighestSeverityIndicator(["done", null, undefined]), null);
});

test("isAgentUnread excludes closed agents, subagents, and background helpers", () => {
  const baseAgent = {
    background: false,
    requiresAttention: true,
    status: "idle" as const,
    parentAgentId: null,
    parentAgent: null,
    labels: {},
  };

  assert.equal(isAgentUnread(baseAgent), true);
  assert.equal(isAgentUnread({ ...baseAgent, status: "error" }), true);
  assert.equal(isAgentUnread({ ...baseAgent, status: "running" }), true);
  assert.equal(isAgentUnread({ ...baseAgent, requiresAttention: false }), false);
  assert.equal(isAgentUnread({ ...baseAgent, background: true }), false);
  assert.equal(isAgentUnread({ ...baseAgent, status: "closed" }), false);
  assert.equal(isAgentUnread({ ...baseAgent, parentAgentId: "parent-1" }), false);
  assert.equal(isAgentUnread({ ...baseAgent, parentAgent: { key: "agent:parent-1" } }), false);
  assert.equal(
    isAgentUnread({ ...baseAgent, labels: { "paseo.parent-agent-id": "parent-1" } }),
    false,
  );
  assert.equal(
    isAgentUnread({ ...baseAgent, labels: { "paseo-team-manager.role": "reviewer" } }),
    false,
  );
});

test("unread detection and ordering prioritize needs_input, failed, attention, and unread agents", () => {
  const unreadAgentKeys = new Set(["ws:running-with-unread"]);

  assert.equal(
    isWorkspaceUnread({ ref: { key: "ws:1" }, indicator: "attention", background: false }, unreadAgentKeys),
    true,
  );
  assert.equal(
    isWorkspaceUnread({ ref: { key: "ws:2" }, indicator: "needs_input", background: false }, unreadAgentKeys),
    true,
  );
  assert.equal(
    isWorkspaceUnread({ ref: { key: "ws:3" }, indicator: "failed", background: false }, unreadAgentKeys),
    true,
  );
  assert.equal(
    isWorkspaceUnread({ ref: { key: "ws:4" }, indicator: "done", background: false }, unreadAgentKeys),
    false,
  );
  assert.equal(
    isWorkspaceUnread({ ref: { key: "ws:5" }, indicator: "attention", background: true }, unreadAgentKeys),
    false,
  );
  assert.equal(
    isWorkspaceUnread(
      { ref: { key: "ws:running-with-unread" }, indicator: "running", background: false },
      unreadAgentKeys,
    ),
    true,
  );

  const items = [
    {
      name: "older-attention",
      title: "Older",
      indicator: "attention" as const,
      statusEnteredAt: "2026-12-10T01:00:00.000Z",
      lastPromptAt: "2026-12-10T01:00:00.000Z",
      createdAt: "2026-12-10T01:00:00.000Z",
      pinnedAt: null,
    },
    {
      name: "newer-attention",
      title: "Newer",
      indicator: "attention" as const,
      statusEnteredAt: "2026-12-10T02:00:00.000Z",
      lastPromptAt: "2026-12-10T02:00:00.000Z",
      createdAt: "2026-12-10T01:00:00.000Z",
      pinnedAt: null,
    },
    {
      name: "failed-task",
      title: "Failed",
      indicator: "failed" as const,
      statusEnteredAt: "2026-12-10T00:30:00.000Z",
      lastPromptAt: "2026-12-10T00:30:00.000Z",
      createdAt: "2026-12-10T00:30:00.000Z",
      pinnedAt: null,
    },
    {
      name: "needs-input-task",
      title: "Permission",
      indicator: "needs_input" as const,
      statusEnteredAt: "2026-12-10T00:10:00.000Z",
      lastPromptAt: "2026-12-10T00:10:00.000Z",
      createdAt: "2026-12-10T00:10:00.000Z",
      pinnedAt: null,
    },
  ];

  assert.deepEqual(
    [...items].sort(compareUnreadWorkspaces).map((item) => item.name),
    ["needs-input-task", "failed-task", "newer-attention", "older-attention"],
  );
});

test("running detection deduplicates unread workspaces and sorts newest activity first", () => {
  const runningAgentKeys = new Set(["ws:multi-agent-running", "ws:both-unread-and-running"]);
  const unreadWorkspaceKeys = new Set(["ws:both-unread-and-running", "ws:running-also-unread"]);

  assert.equal(
    isWorkspaceRunning(
      { ref: { key: "ws:1" }, indicator: "running", background: false },
      runningAgentKeys,
      unreadWorkspaceKeys,
    ),
    true,
  );
  assert.equal(
    isWorkspaceRunning(
      { ref: { key: "ws:running-also-unread" }, indicator: "running", background: false },
      runningAgentKeys,
      unreadWorkspaceKeys,
    ),
    false,
  );
  assert.equal(
    isWorkspaceRunning(
      { ref: { key: "ws:both-unread-and-running" }, indicator: "failed", background: false },
      runningAgentKeys,
      unreadWorkspaceKeys,
    ),
    false,
  );
  assert.equal(
    isWorkspaceRunning(
      { ref: { key: "ws:2" }, indicator: "done", background: false },
      runningAgentKeys,
      unreadWorkspaceKeys,
    ),
    false,
  );
  assert.equal(
    isWorkspaceRunning(
      { ref: { key: "ws:3" }, indicator: "needs_input", background: false },
      runningAgentKeys,
      unreadWorkspaceKeys,
    ),
    false,
  );
  assert.equal(
    isWorkspaceRunning(
      { ref: { key: "ws:4" }, indicator: "running", background: true },
      runningAgentKeys,
      unreadWorkspaceKeys,
    ),
    false,
  );
  assert.equal(
    isWorkspaceRunning(
      { ref: { key: "ws:multi-agent-running" }, indicator: "failed", background: false },
      runningAgentKeys,
      unreadWorkspaceKeys,
    ),
    true,
  );

  const items = [
    {
      name: "older-running",
      title: "Older running",
      indicator: "running" as const,
      statusEnteredAt: "2026-12-10T01:00:00.000Z",
      lastPromptAt: "2026-12-10T01:00:00.000Z",
      createdAt: "2026-12-10T01:00:00.000Z",
      pinnedAt: null,
    },
    {
      name: "newest-running",
      title: "Newest running",
      indicator: "running" as const,
      statusEnteredAt: "2026-12-10T03:00:00.000Z",
      lastPromptAt: "2026-12-10T03:00:00.000Z",
      createdAt: "2026-12-10T02:00:00.000Z",
      pinnedAt: null,
    },
    {
      name: "middle-with-failed-sibling",
      title: "Middle running",
      indicator: "failed" as const,
      statusEnteredAt: "2026-12-10T02:00:00.000Z",
      lastPromptAt: "2026-12-10T02:00:00.000Z",
      createdAt: "2026-12-10T01:30:00.000Z",
      pinnedAt: null,
    },
  ];

  assert.deepEqual(
    [...items].sort(compareRunningWorkspaces).map((item) => item.name),
    ["newest-running", "middle-with-failed-sibling", "older-running"],
  );
});

test("isAgentRunningForSidebar includes running software factory background agents while excluding ordinary background helpers", () => {
  const normalAgent = {
    background: false,
    status: "running" as const,
    attentionReason: null,
    labels: {},
  };

  assert.equal(isAgentRunningForSidebar(normalAgent), true);
  assert.equal(isAgentRunningForSidebar({ ...normalAgent, status: "initializing" }), true);
  assert.equal(isAgentRunningForSidebar({ ...normalAgent, status: "idle" }), false);
  assert.equal(isAgentRunningForSidebar({ ...normalAgent, status: "error" }), false);
  assert.equal(isAgentRunningForSidebar({ ...normalAgent, status: "closed" }), false);
  assert.equal(isAgentRunningForSidebar({ ...normalAgent, attentionReason: "permission" }), false);

  assert.equal(isFactoryRunAgent({}), false);
  assert.equal(isFactoryRunAgent({ [FACTORY_RUN_LABEL]: "   " }), false);
  assert.equal(isFactoryRunAgent({ [FACTORY_RUN_LABEL]: "run-demo-1" }), true);

  assert.equal(isAgentRunningForSidebar({ ...normalAgent, background: true }), false);
  assert.equal(
    isAgentRunningForSidebar({
      ...normalAgent,
      background: true,
      labels: { [FACTORY_RUN_LABEL]: "   " },
    }),
    false,
  );

  const factoryAgent = {
    background: true,
    status: "running" as const,
    attentionReason: null,
    labels: { [FACTORY_RUN_LABEL]: "run-factory-1" },
  };
  assert.equal(isAgentRunningForSidebar(factoryAgent), true);
  assert.equal(isAgentRunningForSidebar({ ...factoryAgent, status: "initializing" }), true);
  assert.equal(isAgentRunningForSidebar({ ...factoryAgent, status: "idle" }), false);
  assert.equal(isAgentRunningForSidebar({ ...factoryAgent, status: "error" }), false);
  assert.equal(isAgentRunningForSidebar({ ...factoryAgent, status: "closed" }), false);
  assert.equal(isAgentRunningForSidebar({ ...factoryAgent, attentionReason: "permission" }), false);

  assert.equal(
    isAgentUnread({
      ...factoryAgent,
      requiresAttention: true,
      parentAgentId: null,
      parentAgent: null,
    }),
    false,
  );

  const runningAgentKeys = new Set(isAgentRunningForSidebar(factoryAgent) ? ["ws:factory"] : []);
  const unreadWorkspaceKeys = new Set<string>();
  const factoryWorkspace = {
    ref: { key: "ws:factory" },
    indicator: "done" as const,
    background: false,
  };
  assert.equal(isWorkspaceRunning(factoryWorkspace, runningAgentKeys, unreadWorkspaceKeys), true);
  assert.equal(isWorkspaceRecentCandidate(factoryWorkspace, runningAgentKeys), false);
});

test("factory slots use running status and never contribute unread attention", () => {
  const labelSets: ReadonlyArray<Readonly<Record<string, string>>> = [
    { [FACTORY_RUN_LABEL]: "run-1", [FACTORY_SLOT_LABEL]: "builder" },
    { [FACTORY_RUN_LABEL]: "run-older" },
    { [FACTORY_SLOT_LABEL]: "reviewer" },
    { "paseo-plus.factory-v2-run": "run-v2", "paseo-plus.factory-v2-slot": "planner" },
    { "paseo-plus.factory-v2-slot": "builder" },
  ];
  for (const labels of labelSets) {
    for (const background of [false, true]) {
      for (const status of ["initializing", "running", "idle", "error", "closed"] as const) {
        const agent = {
          background,
          status,
          labels,
          parentAgentId: null,
          requiresAttention: true,
          attentionReason: null,
        };
        assert.equal(isOpenFactoryRunAgent(agent), status !== "closed", JSON.stringify(agent));
        assert.equal(isAgentUnread(agent), false, JSON.stringify(agent));
        assert.equal(
          isAgentRunningForSidebar(agent),
          status === "running" || status === "initializing",
          JSON.stringify(agent),
        );
        assert.equal(isAgentRunningForSidebar({ ...agent, attentionReason: "permission" }), false);
      }
    }
  }
  assert.equal(isFactoryRunAgent({ [FACTORY_SLOT_LABEL]: "  " }), false);
  assert.equal(isFactoryRunAgent({ role: "builder", title: "工厂｜编码" }), false);
});

test("factory workspace indicators cannot restore unread or running without eligible agents", () => {
  const factoryKeys = new Set(["factory", "mixed", "ended"]);
  const supervisor = {
    background: false,
    status: "idle" as const,
    labels: {},
    parentAgentId: null,
    requiresAttention: true,
  };
  const unreadAgentKeys = new Set(isAgentUnread(supervisor) ? ["mixed"] : []);
  const runningAgentKeys = new Set(["factory", "mixed"]);
  const sections = [
    { key: "factory", indicator: "attention" },
    { key: "ended", indicator: "running" },
    { key: "ended", indicator: "failed" },
    { key: "ended", indicator: "needs_input" },
    { key: "mixed", indicator: "failed" },
    { key: "supervisor", indicator: "attention" },
    { key: "ordinary-running", indicator: "running" },
  ] as const;
  const workspaces = sections.map(({ key, indicator }) => ({
    ref: { key },
    indicator,
    background: false,
  }));
  const unread = workspaces.filter((ws) => isWorkspaceUnread(ws, unreadAgentKeys, factoryKeys));
  const unreadKeys = new Set(unread.map((ws) => ws.ref.key));
  const running = workspaces.filter((ws) =>
    isWorkspaceRunning(ws, runningAgentKeys, unreadKeys, factoryKeys),
  );
  assert.deepEqual(unread.map((ws) => ws.ref.key), ["mixed", "supervisor"]);
  assert.deepEqual(running.map((ws) => ws.ref.key), ["factory", "ordinary-running"]);
});

test("closing the last factory session restores ordinary sidebar eligibility", () => {
  const workspace = { ref: { key: "ws:history" }, background: false };
  const agent = {
    workspace: workspace.ref,
    background: false,
    attentionReason: null,
    labels: { [FACTORY_RUN_LABEL]: "run-history" },
  };
  for (const status of ["running", "idle", "error", "closed"] as const) {
    const agents = [{ ...agent, status }];
    const factoryKeys = new Set(
      agents.filter(isOpenFactoryRunAgent).map((slot) => slot.workspace.key),
    );
    const runningKeys = new Set(
      agents.filter(isAgentRunningForSidebar).map((slot) => slot.workspace.key),
    );
    const closed = status === "closed";
    assert.equal(
      isWorkspaceUnread({ ...workspace, indicator: "attention" }, undefined, factoryKeys),
      closed,
      status,
    );
    assert.equal(isWorkspaceRecentCandidate(workspace, factoryKeys), closed, status);
    assert.equal(
      isWorkspaceRunning({ ...workspace, indicator: "done" }, runningKeys, undefined, factoryKeys),
      status === "running",
      status,
    );
    assert.equal(
      isWorkspaceRunning({ ...workspace, indicator: "running" }, runningKeys, undefined, factoryKeys),
      status === "running" || closed,
      status,
    );
  }
});

test("factory-owned workspaces stay out of unread after factory agents close unless an ordinary agent is unread", () => {
  assert.equal(isFactoryOwnedWorkspace(undefined), false);
  assert.equal(isFactoryOwnedWorkspace(null), false);
  assert.equal(isFactoryOwnedWorkspace({}), false);
  assert.equal(isFactoryOwnedWorkspace({ [FACTORY_WORKSPACE_OWNER_KEY]: "" }), false);
  assert.equal(isFactoryOwnedWorkspace({ [FACTORY_WORKSPACE_OWNER_KEY]: "   " }), false);
  assert.equal(isFactoryOwnedWorkspace({ [FACTORY_WORKSPACE_OWNER_KEY]: null }), false);
  assert.equal(isFactoryOwnedWorkspace({ [FACTORY_WORKSPACE_OWNER_KEY]: true }), false);
  assert.equal(isFactoryOwnedWorkspace({ [FACTORY_WORKSPACE_OWNER_KEY]: 42 }), false);
  assert.equal(isFactoryOwnedWorkspace({ "paseo-plus.factory.runId": "run-without-owner" }), false);
  assert.equal(isFactoryOwnedWorkspace({ [FACTORY_WORKSPACE_OWNER_KEY]: "owner-uuid" }), true);

  const closedFactoryAgents = [
    {
      workspace: { key: "ws:factory-owned" },
      status: "closed" as const,
      labels: { [FACTORY_RUN_LABEL]: "run-1", [FACTORY_SLOT_LABEL]: "builder" },
    },
  ];
  const openFactoryKeys = new Set(
    closedFactoryAgents.filter(isOpenFactoryRunAgent).map((agent) => agent.workspace.key),
  );
  assert.equal(openFactoryKeys.size, 0);

  const ownedMetadata = {
    [FACTORY_WORKSPACE_OWNER_KEY]: "owner-uuid",
    "paseo-plus.factory.runId": "run-1",
  };
  const ownerOnlyMetadata = { [FACTORY_WORKSPACE_OWNER_KEY]: "owner-only-uuid" };
  const unreadOrdinaryKeys = new Set(["ws:factory-owned"]);

  for (const indicator of ["attention", "failed", "needs_input"] as const) {
    assert.equal(
      isWorkspaceUnread(
        { ref: { key: "ws:factory-owned" }, indicator, background: false, metadata: ownedMetadata },
        undefined,
        openFactoryKeys,
      ),
      false,
      indicator,
    );
    assert.equal(
      isWorkspaceUnread(
        { ref: { key: "ws:factory-owner-only" }, indicator, background: false, metadata: ownerOnlyMetadata },
        undefined,
        openFactoryKeys,
      ),
      false,
      indicator,
    );
    assert.equal(
      isWorkspaceUnread(
        { ref: { key: "ws:factory-owned" }, indicator, background: false, metadata: ownedMetadata },
        unreadOrdinaryKeys,
        openFactoryKeys,
      ),
      true,
      indicator,
    );
    assert.equal(
      isWorkspaceUnread(
        { ref: { key: "ws:ordinary" }, indicator, background: false, metadata: {} },
        undefined,
        openFactoryKeys,
      ),
      true,
      indicator,
    );
    assert.equal(
      isWorkspaceUnread(
        {
          ref: { key: "ws:blank-owner" },
          indicator,
          background: false,
          metadata: { [FACTORY_WORKSPACE_OWNER_KEY]: "   " },
        },
        undefined,
        openFactoryKeys,
      ),
      true,
      indicator,
    );
  }
});

test("factory-only workspaces stay excluded when factory agents close or only delegated subagents remain", () => {
  const baseAgent = {
    background: false,
    status: "idle" as const,
    parentAgentId: null,
    labels: {},
  };

  assert.equal(isDelegatedSubagent(baseAgent), false);
  assert.equal(isDelegatedSubagent({ ...baseAgent, parentAgentId: "parent-1" }), true);
  assert.equal(isDelegatedSubagent({ ...baseAgent, parentAgent: { id: "parent-1" } }), true);
  assert.equal(
    isDelegatedSubagent({ ...baseAgent, labels: { "paseo.parent-agent-id": "parent-1" } }),
    true,
  );
  assert.equal(
    isDelegatedSubagent({ ...baseAgent, labels: { "paseo-team-manager.role": "reviewer" } }),
    true,
  );

  assert.equal(isOpenOrdinaryTopLevelAgent(baseAgent), true);
  assert.equal(isOpenOrdinaryTopLevelAgent({ ...baseAgent, status: "running" }), true);
  assert.equal(isOpenOrdinaryTopLevelAgent({ ...baseAgent, status: "closed" }), false);
  assert.equal(isOpenOrdinaryTopLevelAgent({ ...baseAgent, background: true }), false);
  assert.equal(
    isOpenOrdinaryTopLevelAgent({ ...baseAgent, labels: { [FACTORY_RUN_LABEL]: "run-1" } }),
    false,
  );
  assert.equal(
    isOpenOrdinaryTopLevelAgent({
      ...baseAgent,
      labels: { role: "主程", "paseo.parent-agent-id": "parent-1" },
    }),
    false,
  );
  assert.equal(isOpenOrdinaryTopLevelAgent({ ...baseAgent, parentAgentId: "parent-1" }), false);
  assert.equal(
    isOpenOrdinaryTopLevelAgent({ ...baseAgent, labels: { "paseo-team-manager.role": "builder" } }),
    false,
  );

  const ownedMetadata = { [FACTORY_WORKSPACE_OWNER_KEY]: "owner-uuid" };
  const allClosedFactory = { ref: { key: "ws:closed-owned" }, metadata: ownedMetadata };
  const delegatedSubagentFactory = { ref: { key: "ws:delegated" }, metadata: ownedMetadata };
  const manualSessionClosedFactory = { ref: { key: "ws:manual-closed-owned" }, metadata: ownedMetadata };
  const legacyUnowned = { ref: { key: "ws:legacy" }, metadata: {} };
  const activeLegacy = { ref: { key: "ws:active-legacy" }, metadata: {} };

  const agents: ReadonlyArray<{
    readonly workspace: { readonly key: string };
    readonly background: boolean;
    readonly status: "idle" | "closed";
    readonly parentAgentId: string | null;
    readonly labels: Readonly<Record<string, string>>;
  }> = [
    { workspace: allClosedFactory.ref, ...baseAgent, status: "closed" as const, labels: { [FACTORY_RUN_LABEL]: "r1" } },
    { workspace: allClosedFactory.ref, ...baseAgent, status: "closed" as const },
    { workspace: allClosedFactory.ref, ...baseAgent, background: true },
    { workspace: delegatedSubagentFactory.ref, ...baseAgent, labels: { [FACTORY_RUN_LABEL]: "r2" } },
    {
      workspace: delegatedSubagentFactory.ref,
      ...baseAgent,
      labels: { role: "主程", "paseo.parent-agent-id": "supervisor-1" },
    },
    { workspace: manualSessionClosedFactory.ref, ...baseAgent, status: "closed" as const, labels: { [FACTORY_RUN_LABEL]: "r3" } },
    { workspace: manualSessionClosedFactory.ref, ...baseAgent },
    { workspace: legacyUnowned.ref, ...baseAgent, status: "closed" as const, labels: { [FACTORY_RUN_LABEL]: "r4" } },
    { workspace: activeLegacy.ref, ...baseAgent, labels: { [FACTORY_RUN_LABEL]: "r5" } },
  ];

  const openFactoryKeys = new Set(agents.filter(isOpenFactoryRunAgent).map((a) => a.workspace.key));
  const ordinaryTopLevelKeys = new Set(
    agents.filter(isOpenOrdinaryTopLevelAgent).map((a) => a.workspace.key),
  );

  // A1: owned workspace with all factory agents closed (and only closed/background ordinary agents) stays excluded
  assert.equal(isFactoryOnlyWorkspace(allClosedFactory, openFactoryKeys, ordinaryTopLevelKeys), true);
  // A2: factory workspace with an open delegated subagent stays excluded
  assert.equal(
    isFactoryOnlyWorkspace(delegatedSubagentFactory, openFactoryKeys, ordinaryTopLevelKeys),
    true,
  );
  // A3: owned workspace with all factory agents closed but an open top-level ordinary session is released
  assert.equal(
    isFactoryOnlyWorkspace(manualSessionClosedFactory, openFactoryKeys, ordinaryTopLevelKeys),
    false,
  );
  // A5: unowned legacy workspace recovers after its last factory agent closes, while open legacy stays excluded
  assert.equal(isFactoryOnlyWorkspace(legacyUnowned, openFactoryKeys, ordinaryTopLevelKeys), false);
  assert.equal(isFactoryOnlyWorkspace(activeLegacy, openFactoryKeys, ordinaryTopLevelKeys), true);
});

test("FactoryStore classifies running workspaces when background workers are absent", () => {
  const run = {
    id: "running", createdAt: "2026-12-19T01:00:00Z", phase: "build",
    status: "running",
    archivedAt: null,
    workspaceId: "shared-id",
    originWorkspaceId: "supervisor",
    repos: [{ workspaceId: "repo" }, { workspaceId: "supervisor" }],
  } as import("../../shared/factory").FactoryRun;
  const snapshot = {
    hostId: "host-a",
    runs: [run, { ...run, id: "done", status: "done" as const, workspaceId: "done" }],
  };
  const keys = factoryStoreRunningWorkspaceKeys(snapshot, true);
  assert.deepEqual([...keys], ['["host-a","shared-id"]', '["host-a","repo"]']);
  const refs = [
    { key: '["host-a","shared-id"]' },
    { key: '["host-b","shared-id"]' },
  ];
  const workspace = { ref: refs[0]!, indicator: "done" as const, background: false, metadata: {} };
  assert.equal(isWorkspaceRunning(workspace, keys), true);
  assert.equal(isWorkspaceRunning({ ...workspace, ref: refs[1]! }, keys), false);
  assert.deepEqual(partitionRunningWorkspaces(refs, keys, new Set()), {
    factory: [refs[0]], standard: [refs[1]],
  });
  assert.equal(factoryStoreRunningWorkspaceKeys(snapshot, false).size, 0);
  assert.equal(factoryStoreRunningWorkspaceKeys({ runs: snapshot.runs }, true).size, 0);
  assert.equal(factoryStoreRunningWorkspaceKeys(null, true).size, 0);
});

test("partitionRunningWorkspaces separates factory-driven runs from standard conversations and preserves order", () => {
  const ordinaryRunning = {
    background: false,
    status: "running" as const,
    attentionReason: null,
    labels: {},
  };
  const ordinaryInitializing = {
    ...ordinaryRunning,
    status: "initializing" as const,
  };
  const ordinaryBgHelper = {
    ...ordinaryRunning,
    background: true,
  };
  const ordinaryPermission = {
    ...ordinaryRunning,
    attentionReason: "permission" as const,
  };
  const ordinaryIdle = {
    ...ordinaryRunning,
    status: "idle" as const,
  };
  const factoryRunningBg = {
    background: true,
    status: "running" as const,
    attentionReason: null,
    labels: { [FACTORY_RUN_LABEL]: "run-1", [FACTORY_SLOT_LABEL]: "builder" },
  };
  const factoryLegacyRunning = {
    background: false,
    status: "initializing" as const,
    attentionReason: null,
    labels: { "paseo-plus.factory-v2-run": "run-v2" },
  };
  const factoryPermission = {
    ...factoryRunningBg,
    attentionReason: "permission" as const,
  };
  const factoryIdle = {
    ...factoryRunningBg,
    status: "idle" as const,
  };

  assert.equal(isOrdinaryAgentRunningForSidebar(ordinaryRunning), true);
  assert.equal(isFactoryAgentRunningForSidebar(ordinaryRunning), false);
  assert.equal(isOrdinaryAgentRunningForSidebar(ordinaryInitializing), true);
  assert.equal(isOrdinaryAgentRunningForSidebar(ordinaryBgHelper), false);
  assert.equal(isFactoryAgentRunningForSidebar(ordinaryBgHelper), false);
  assert.equal(isOrdinaryAgentRunningForSidebar(ordinaryPermission), false);
  assert.equal(isOrdinaryAgentRunningForSidebar(ordinaryIdle), false);

  assert.equal(isFactoryAgentRunningForSidebar(factoryRunningBg), true);
  assert.equal(isOrdinaryAgentRunningForSidebar(factoryRunningBg), false);
  assert.equal(isFactoryAgentRunningForSidebar(factoryLegacyRunning), true);
  assert.equal(isFactoryAgentRunningForSidebar(factoryPermission), false);
  assert.equal(isFactoryAgentRunningForSidebar(factoryIdle), false);

  const agents = [
    { workspaceKey: "ws:std-1", ...ordinaryRunning },
    { workspaceKey: "ws:fac-1", ...factoryRunningBg },
    { workspaceKey: "ws:mixed-std-active", ...ordinaryRunning },
    { workspaceKey: "ws:mixed-std-active", ...factoryRunningBg },
    { workspaceKey: "ws:mixed-fac-only", ...ordinaryIdle },
    { workspaceKey: "ws:mixed-fac-only", ...factoryLegacyRunning },
    { workspaceKey: "ws:bg-only", ...ordinaryBgHelper },
  ];

  const ordinaryKeys = new Set(
    agents.filter(isOrdinaryAgentRunningForSidebar).map((a) => a.workspaceKey),
  );
  const factoryKeys = new Set(
    agents.filter(isFactoryAgentRunningForSidebar).map((a) => a.workspaceKey),
  );

  assert.equal(isFactoryRunningWorkspace("ws:fac-1", factoryKeys, ordinaryKeys), true);
  assert.equal(isFactoryRunningWorkspace("ws:mixed-fac-only", factoryKeys, ordinaryKeys), true);
  assert.equal(isFactoryRunningWorkspace("ws:mixed-std-active", factoryKeys, ordinaryKeys), false);
  assert.equal(isFactoryRunningWorkspace("ws:std-1", factoryKeys, ordinaryKeys), false);
  assert.equal(isFactoryRunningWorkspace("ws:indicator-only", factoryKeys, ordinaryKeys), false);

  const running = [
    { key: "ws:fac-1" },
    { key: "ws:std-1" },
    { key: "ws:mixed-std-active" },
    { key: "ws:mixed-fac-only" },
    { key: "ws:indicator-only" },
  ];
  const partitioned = partitionRunningWorkspaces(running, factoryKeys, ordinaryKeys);
  assert.deepEqual(
    partitioned.standard.map((w) => w.key),
    ["ws:std-1", "ws:mixed-std-active", "ws:indicator-only"],
  );
  assert.deepEqual(
    partitioned.factory.map((w) => w.key),
    ["ws:fac-1", "ws:mixed-fac-only"],
  );
  assert.equal(partitioned.standard.length + partitioned.factory.length, running.length);

  // Transition: once the ordinary agent stops, mixed workspace moves to factory section
  const nextOrdinaryKeys = new Set(ordinaryKeys);
  nextOrdinaryKeys.delete("ws:mixed-std-active");
  const afterOrdinaryStop = partitionRunningWorkspaces(running, factoryKeys, nextOrdinaryKeys);
  assert.deepEqual(
    afterOrdinaryStop.factory.map((w) => w.key),
    ["ws:fac-1", "ws:mixed-std-active", "ws:mixed-fac-only"],
  );
  assert.deepEqual(
    afterOrdinaryStop.standard.map((w) => w.key),
    ["ws:std-1", "ws:indicator-only"],
  );
});

test("resolveEffectiveWorkspaceIndicator elevates done workspaces with running agents without overriding higher severities", () => {
  assert.equal(resolveEffectiveWorkspaceIndicator("done", false), "done");
  assert.equal(resolveEffectiveWorkspaceIndicator("done", true), "running");
  assert.equal(resolveEffectiveWorkspaceIndicator("running", false), "running");
  assert.equal(resolveEffectiveWorkspaceIndicator("attention", true), "attention");
  assert.equal(resolveEffectiveWorkspaceIndicator("needs_input", true), "needs_input");
  assert.equal(resolveEffectiveWorkspaceIndicator("failed", true), "failed");

  assert.equal(resolveEffectiveWorkspaceIndicatorLabel("done", null, false), null);
  assert.equal(resolveEffectiveWorkspaceIndicatorLabel("done", "已完成", false), "已完成");
  assert.equal(
    resolveEffectiveWorkspaceIndicatorLabel("done", null, true),
    RUNNING_INDICATOR_LABEL,
  );
  assert.equal(
    resolveEffectiveWorkspaceIndicatorLabel("done", "已完成", true),
    RUNNING_INDICATOR_LABEL,
  );
  assert.equal(
    resolveEffectiveWorkspaceIndicatorLabel("running", null, false),
    RUNNING_INDICATOR_LABEL,
  );
  assert.equal(resolveEffectiveWorkspaceIndicatorLabel("failed", "失败", true), "失败");
  assert.equal(resolveEffectiveWorkspaceIndicatorLabel("needs_input", "待确认", true), "待确认");
});

test("recent detection excludes background and higher-priority sections and sorts by latest timestamp", () => {
  const excluded = new Set(["ws:unread", "ws:running"]);

  assert.equal(
    isWorkspaceRecentCandidate({ ref: { key: "ws:done" }, background: false }, excluded),
    true,
  );
  assert.equal(
    isWorkspaceRecentCandidate({ ref: { key: "ws:unread" }, background: false }, excluded),
    false,
  );
  assert.equal(
    isWorkspaceRecentCandidate({ ref: { key: "ws:running" }, background: false }, excluded),
    false,
  );
  assert.equal(
    isWorkspaceRecentCandidate({ ref: { key: "ws:bg" }, background: true }, excluded),
    false,
  );

  const items = [
    {
      name: "older-prompt",
      title: "Older prompt",
      indicator: "done" as const,
      statusEnteredAt: "2026-12-10T01:00:00.000Z",
      lastPromptAt: "2026-12-10T01:30:00.000Z",
      createdAt: "2026-12-10T00:00:00.000Z",
      pinnedAt: null,
    },
    {
      name: "fresh-created",
      title: "Fresh created",
      indicator: "done" as const,
      statusEnteredAt: null,
      lastPromptAt: null,
      createdAt: "2026-12-10T03:00:00.000Z",
      pinnedAt: null,
    },
    {
      name: "recently-finished",
      title: "Recently finished",
      indicator: "done" as const,
      statusEnteredAt: "2026-12-10T04:00:00.000Z",
      lastPromptAt: "2026-12-10T02:00:00.000Z",
      createdAt: "2026-12-10T00:30:00.000Z",
      pinnedAt: null,
    },
  ];

  assert.equal(DEFAULT_RECENT_WORKSPACE_LIMIT, 10);
  assert.deepEqual(
    [...items].sort(compareRecentWorkspaces).map((item) => item.name),
    ["recently-finished", "fresh-created", "older-prompt"],
  );
});

test("buildSidebarProjection only moves wholly idle top-level categories to emptyGroups and surfaces them during search", () => {
  const ref = (key: string) => ({ key });
  const projectGroups = [
    {
      key: "prefix:acme",
      title: "Acme",
      items: [ref("p:catalog"), ref("p:sites")],
    },
    {
      key: "prefix:开发工具",
      title: "开发工具",
      items: [ref("p:paseo-plus"), ref("p:cli-hub")],
    },
  ];
  const allUnpinnedByProject = new Map([
    ["p:paseo-plus", [ref("w:1"), ref("w:2")]],
  ]);
  const pinnedCountByProject = new Map([
    ["p:catalog", 1],
  ]);
  const indicatorByProject = new Map([
    ["p:paseo-plus", "running" as const],
  ]);

  // 1. Default view (hideEmptyProjects = true, not searching)
  // 开发工具 has an active project, so its idle sibling p:cli-hub stays under 开发工具 in mainGroups;
  // Acme has no active projects at all, so the entire Acme category moves to emptyGroups.
  const defaultProj = buildSidebarProjection({
    groupingMode: "prefix",
    projectGroups,
    allUnpinnedByProject,
    matchedUnpinnedByProject: allUnpinnedByProject,
    pinnedCountByProject,
    indicatorByProject,
    matchedProjectKeys: new Set(),
    activeWorkspaceKey: "w:2",
    isSearching: false,
    hideEmptyProjects: true,
  });

  assert.equal(defaultProj.mainGroups.length, 1);
  assert.equal(defaultProj.mainGroups[0].title, "开发工具");
  assert.equal(defaultProj.mainGroups[0].projects.length, 2);
  assert.deepEqual(
    defaultProj.mainGroups[0].projects.map((p) => p.ref.key),
    ["p:paseo-plus", "p:cli-hub"],
  );
  assert.equal(defaultProj.mainGroups[0].projects[1].isEmpty, true);
  assert.equal(defaultProj.mainGroups[0].workspaceCount, 2);
  assert.equal(defaultProj.mainGroups[0].indicator, "running");
  assert.equal(defaultProj.mainGroups[0].containsActive, true);

  assert.equal(defaultProj.emptyProjectCount, 2);
  assert.equal(defaultProj.emptyGroups.length, 1);
  assert.equal(defaultProj.emptyGroups[0].title, "Acme");
  assert.deepEqual(
    defaultProj.emptyGroups[0].projects.map((p) => p.ref.key),
    ["p:catalog", "p:sites"],
  );
  assert.equal(defaultProj.emptyGroups[0].projects[0].pinnedCount, 1);

  // 2. Searching for an empty project surfaces it directly in mainGroups
  const searchEmptyProj = buildSidebarProjection({
    groupingMode: "prefix",
    projectGroups,
    allUnpinnedByProject,
    matchedUnpinnedByProject: new Map(),
    pinnedCountByProject,
    indicatorByProject,
    matchedProjectKeys: new Set(["p:sites"]),
    activeWorkspaceKey: "w:2",
    isSearching: true,
    hideEmptyProjects: true,
  });

  assert.equal(searchEmptyProj.mainGroups.length, 1);
  assert.equal(searchEmptyProj.mainGroups[0].title, "Acme");
  assert.equal(searchEmptyProj.mainGroups[0].projects.length, 1);
  assert.equal(searchEmptyProj.mainGroups[0].projects[0].ref.key, "p:sites");
  assert.equal(searchEmptyProj.emptyProjectCount, 0);

  // 3. Searching by workspace narrows to matching workspace only
  const searchWsProj = buildSidebarProjection({
    groupingMode: "prefix",
    projectGroups,
    allUnpinnedByProject,
    matchedUnpinnedByProject: new Map([["p:paseo-plus", [ref("w:1")]]]),
    pinnedCountByProject,
    indicatorByProject,
    matchedProjectKeys: new Set(),
    activeWorkspaceKey: "w:2",
    isSearching: true,
    hideEmptyProjects: true,
  });

  assert.equal(searchWsProj.mainGroups.length, 1);
  assert.deepEqual(
    searchWsProj.mainGroups[0].projects[0].workspaces.map((item) => item.key),
    ["w:1"],
  );
  assert.equal(searchWsProj.mainGroups[0].containsActive, false);
});

test("device settings schema defaults and collapse helpers work cleanly", () => {
  const parsed = sidebarViewSettingsSchema.parse({});
  assert.deepEqual(parsed, DEFAULT_SIDEBAR_VIEW_SETTINGS);
  const legacy = sidebarViewSettingsSchema.parse({ factoryRunningSectionCollapsed: true });
  assert.equal(legacy.factoryRunningSectionCollapsed, true);
  assert.equal(legacy.factoryTaskSectionCollapsed, false);
  assert.equal(legacy.botsSectionCollapsed, false);
  assert.equal(areSidebarSettingsEqual(legacy, { ...legacy, factoryTaskSectionCollapsed: true }), false);
  assert.equal(areSidebarSettingsEqual(legacy, { ...legacy, botsSectionCollapsed: true }), false);

  assert.deepEqual(toggleCollapsedKey([], "prefix:acme"), ["prefix:acme"]);
  assert.deepEqual(toggleCollapsedKey(["prefix:acme", "prefix:运维"], "prefix:acme"), [
    "prefix:运维",
  ]);

  const collapsedAll = setAllGroupsCollapsed(
    DEFAULT_SIDEBAR_VIEW_SETTINGS,
    ["prefix:acme", "prefix:运维"],
    true,
  );
  assert.deepEqual(collapsedAll.collapsedGroups, ["prefix:acme", "prefix:运维"]);

  const expandedAll = setAllGroupsCollapsed(collapsedAll, ["prefix:acme"], false);
  assert.deepEqual(expandedAll.collapsedGroups, ["prefix:运维"]);

  assert.equal(
    areSidebarSettingsEqual(DEFAULT_SIDEBAR_VIEW_SETTINGS, {
      ...DEFAULT_SIDEBAR_VIEW_SETTINGS,
      runningSectionCollapsed: true,
    }),
    false,
  );

  assert.equal(
    areSidebarSettingsEqual(DEFAULT_SIDEBAR_VIEW_SETTINGS, {
      ...DEFAULT_SIDEBAR_VIEW_SETTINGS,
      factoryRunningSectionCollapsed: true,
    }),
    false,
  );

  assert.equal(
    areSidebarSettingsEqual(DEFAULT_SIDEBAR_VIEW_SETTINGS, {
      ...DEFAULT_SIDEBAR_VIEW_SETTINGS,
      recentSectionCollapsed: true,
    }),
    false,
  );

  assert.equal(
    areSidebarSettingsEqual(DEFAULT_SIDEBAR_VIEW_SETTINGS, {
      ...DEFAULT_SIDEBAR_VIEW_SETTINGS,
      showDiffStat: false,
    }),
    false,
  );

  const legacyParsed = sidebarViewSettingsSchema.parse({
    groupingMode: "path",
    hideEmptyProjects: false,
  });
  assert.equal(legacyParsed.hideBotThreads, true);
  assert.equal(areSidebarSettingsEqual(legacyParsed, { ...legacyParsed, hideBotThreads: false }), false);
  assert.equal(legacyParsed.showDiffStat, true);
  assert.equal(legacyParsed.factoryRunningSectionCollapsed, false);
});

test("sidebarViewSettings v2 migration defaults hideBotThreads to true while preserving v1 preferences and keeping v2 untouched", () => {
  assert.equal(sidebarViewSettings.version, 2);
  assert.equal(typeof sidebarViewSettings.migrate, "function");

  const v1Settings = {
    groupingMode: "path" as const,
    collapsedGroups: ["path:/srv/dev"],
    collapsedProjects: ["proj-1"],
    hideEmptyProjects: false,
    emptySectionExpanded: true,
    unreadSectionCollapsed: true,
    runningSectionCollapsed: true,
    factoryRunningSectionCollapsed: true,
    recentSectionCollapsed: true,
    hideBotThreads: false,
    showDiffStat: false,
  };
  const migratedV1 = sidebarViewSettings.migrate!(v1Settings, 1);
  assert.equal(v1Settings.hideBotThreads, false);
  assert.deepEqual(sidebarViewSettingsSchema.parse(migratedV1), {
    ...v1Settings,
    pendingSectionCollapsed: false,
    botsSectionCollapsed: false,
    factoryTaskSectionCollapsed: false,
    hideBotThreads: true,
  });

  const v1Partial = {
    groupingMode: "path" as const,
    collapsedGroups: ["path:/srv/ops"],
    hideEmptyProjects: false,
    hideBotThreads: false,
  };
  const migratedPartial = sidebarViewSettingsSchema.parse(sidebarViewSettings.migrate!(v1Partial, 1));
  assert.equal(migratedPartial.groupingMode, "path");
  assert.deepEqual(migratedPartial.collapsedGroups, ["path:/srv/ops"]);
  assert.equal(migratedPartial.hideEmptyProjects, false);
  assert.equal(migratedPartial.hideBotThreads, true);
  assert.equal(migratedPartial.showDiffStat, true);

  const v2Settings = {
    ...v1Settings,
    hideBotThreads: false,
  };
  const keptV2 = sidebarViewSettings.migrate!(v2Settings, 2);
  assert.deepEqual(keptV2, v2Settings);
  assert.deepEqual(sidebarViewSettingsSchema.parse(keptV2), {
    ...v2Settings,
    pendingSectionCollapsed: false,
    botsSectionCollapsed: false,
    factoryTaskSectionCollapsed: false,
  });
  assert.equal(sidebarViewSettingsSchema.parse(keptV2).hideBotThreads, false);

  assert.equal(sidebarViewSettings.migrate!(null, 1), null);
  assert.deepEqual(sidebarViewSettings.migrate!(["invalid"], 1), ["invalid"]);
  assert.equal(sidebarViewSettings.migrate!("invalid", 1), "invalid");
});

test("buildSidebarProjection builds recursive multi-level folder trees, bubbles status/counts, and classifies idle status per top-level category", () => {
  const ref = (key: string) => ({ key });
  const projectGroups = [
    {
      key: "prefix:acme",
      title: "acme",
      items: [ref("p:sandbox"), ref("p:browser")],
    },
    {
      key: "prefix:acme/dev-tools",
      title: "acme/dev-tools",
      items: [ref("p:paseo-plus"), ref("p:memory")],
    },
    {
      key: "prefix:acme/ops",
      title: "acme/ops",
      items: [ref("p:infra")],
    },
    {
      key: "prefix:beta/dev",
      title: "beta/dev",
      items: [ref("p:api")],
    },
    {
      key: "prefix:gamma/dev",
      title: "gamma/dev",
      items: [ref("p:cli")],
    },
    {
      key: "prefix:gamma/ops",
      title: "gamma/ops",
      items: [ref("p:monitor")],
    },
  ];

  const allUnpinnedByProject = new Map([
    ["p:browser", [ref("w:br")]],
    ["p:paseo-plus", [ref("w:pp1"), ref("w:pp2")]],
    ["p:api", [ref("w:api1")]],
  ]);

  const indicatorByProject = new Map([
    ["p:paseo-plus", "needs_input" as const],
    ["p:browser", "running" as const],
  ]);

  const projection = buildSidebarProjection({
    groupingMode: "prefix",
    projectGroups,
    allUnpinnedByProject,
    matchedUnpinnedByProject: allUnpinnedByProject,
    pinnedCountByProject: new Map(),
    indicatorByProject,
    matchedProjectKeys: new Set(),
    activeWorkspaceKey: "w:pp2",
    isSearching: false,
    hideEmptyProjects: true,
  });

  // Top-level folders in mainGroups: acme and beta (gamma has 0 active anywhere -> moves to emptyGroups)
  assert.deepEqual(
    projection.mainGroups.map((node) => node.key),
    ["prefix:acme", "prefix:beta"],
  );

  // acme has active projects, so ALL of acme (including idle p:sandbox, p:memory, and acme/ops) stays in mainGroups
  const acme = projection.mainGroups[0];
  assert.equal(acme.title, "acme");
  assert.equal(acme.depth, 0);
  assert.equal(acme.workspaceCount, 3); // 1 direct + 2 in dev-tools
  assert.equal(acme.projectCount, 5); // 2 direct + 2 in dev-tools + 1 in ops
  assert.equal(acme.indicator, "needs_input"); // bubbled from acme/dev-tools/paseo-plus
  assert.equal(acme.containsActive, true); // bubbled from w:pp2
  assert.deepEqual(
    acme.projects.map((p) => p.ref.key),
    ["p:sandbox", "p:browser"],
  );
  assert.deepEqual(
    acme.subfolders.map((sub) => sub.key),
    ["prefix:acme/dev-tools", "prefix:acme/ops"],
  );

  const devTools = acme.subfolders[0];
  assert.equal(devTools.title, "dev-tools");
  assert.equal(devTools.fullPath, "acme/dev-tools");
  assert.equal(devTools.depth, 1);
  assert.equal(devTools.workspaceCount, 2);
  assert.equal(devTools.projectCount, 2);
  assert.equal(devTools.containsActive, true);

  const ops = acme.subfolders[1];
  assert.equal(ops.title, "ops");
  assert.equal(ops.workspaceCount, 0);
  assert.equal(ops.projectCount, 1);

  // collectFolderKeys captures nested folder keys for collapse-all / expand-all
  assert.deepEqual(collectFolderKeys(projection.mainGroups), [
    "prefix:acme",
    "prefix:acme/dev-tools",
    "prefix:acme/ops",
    "prefix:beta",
    "prefix:beta/dev",
  ]);

  // Only wholly idle top-level category gamma lands in emptyGroups; acme never splits across both sections
  assert.equal(projection.emptyProjectCount, 2);
  assert.equal(projection.emptyGroups.length, 1);
  assert.equal(projection.emptyGroups[0].key, "prefix:gamma");
  assert.deepEqual(
    projection.emptyGroups[0].subfolders.map((sub) => sub.key),
    ["prefix:gamma/dev", "prefix:gamma/ops"],
  );
});

test("buildSidebarProjection splits idle projects out of 未分组 without splitting named categories", () => {
  const ref = (key: string) => ({ key });
  const projectGroups = [
    {
      key: "prefix:poyokon/dev",
      title: "poyokon/dev",
      items: [ref("p:paseo-plus"), ref("p:memory")],
    },
    {
      key: "prefix:archive",
      title: "archive",
      items: [ref("p:old-named")],
    },
    {
      key: UNGROUPED_KEY,
      title: UNGROUPED_TITLE,
      items: [ref("p:run-amber"), ref("p:scratch-1"), ref("p:scratch-2")],
    },
  ];
  const allUnpinnedByProject = new Map([
    ["p:paseo-plus", [ref("w:pp")]],
    ["p:run-amber", [ref("w:amber")]],
  ]);
  const pinnedCountByProject = new Map([["p:scratch-2", 1]]);
  const indicatorByProject = new Map([
    ["p:run-amber", "done" as const],
    ["p:scratch-1", "failed" as const],
  ]);

  // 1. Default view: 未分组 splits active vs idle; named group poyokon stays whole
  const proj = buildSidebarProjection({
    groupingMode: "prefix",
    projectGroups,
    allUnpinnedByProject,
    matchedUnpinnedByProject: allUnpinnedByProject,
    pinnedCountByProject,
    indicatorByProject,
    matchedProjectKeys: new Set(),
    activeWorkspaceKey: "w:amber",
    isSearching: false,
    hideEmptyProjects: true,
  });

  assert.deepEqual(
    proj.mainGroups.map((g) => g.key),
    ["prefix:poyokon", UNGROUPED_KEY],
  );
  assert.equal(proj.mainGroups[0].projectCount, 2); // named group keeps idle sibling p:memory
  const mainUngrouped = proj.mainGroups[1];
  assert.deepEqual(
    mainUngrouped.projects.map((p) => p.ref.key),
    ["p:run-amber"],
  );
  assert.equal(mainUngrouped.projectCount, 1);
  assert.equal(mainUngrouped.workspaceCount, 1);
  assert.equal(mainUngrouped.indicator, null); // must NOT inherit "failed" from idle p:scratch-1
  assert.equal(mainUngrouped.containsActive, true);
  assert.equal(proj.totalVisibleWorkspaces, 2);

  assert.deepEqual(
    proj.emptyGroups.map((g) => g.key),
    ["prefix:archive", UNGROUPED_KEY],
  );
  const emptyUngrouped = proj.emptyGroups[1];
  assert.deepEqual(
    emptyUngrouped.projects.map((p) => p.ref.key),
    ["p:scratch-1", "p:scratch-2"],
  );
  assert.equal(emptyUngrouped.projectCount, 2);
  assert.equal(emptyUngrouped.workspaceCount, 0);
  assert.equal(emptyUngrouped.indicator, "failed");
  assert.equal(emptyUngrouped.containsActive, false);
  assert.equal(emptyUngrouped.projects[1].pinnedCount, 1);
  assert.equal(proj.emptyProjectCount, 3); // 1 in archive + 2 in 未分组

  // 2. hideEmptyProjects = false keeps all 未分组 projects in mainGroups
  const showAll = buildSidebarProjection({
    groupingMode: "prefix",
    projectGroups,
    allUnpinnedByProject,
    matchedUnpinnedByProject: allUnpinnedByProject,
    pinnedCountByProject,
    indicatorByProject,
    matchedProjectKeys: new Set(),
    activeWorkspaceKey: "w:amber",
    isSearching: false,
    hideEmptyProjects: false,
  });
  assert.equal(showAll.emptyGroups.length, 0);
  assert.equal(showAll.emptyProjectCount, 0);
  assert.equal(showAll.mainGroups.find((g) => g.key === UNGROUPED_KEY)?.projectCount, 3);

  // 3. Searching surfaces matching idle 未分组 projects in mainGroups
  const searching = buildSidebarProjection({
    groupingMode: "prefix",
    projectGroups,
    allUnpinnedByProject,
    matchedUnpinnedByProject: new Map(),
    pinnedCountByProject,
    indicatorByProject,
    matchedProjectKeys: new Set(["p:scratch-1"]),
    activeWorkspaceKey: null,
    isSearching: true,
    hideEmptyProjects: true,
  });
  assert.equal(searching.emptyGroups.length, 0);
  assert.deepEqual(
    searching.mainGroups.map((g) => g.key),
    [UNGROUPED_KEY],
  );
  assert.deepEqual(
    searching.mainGroups[0].projects.map((p) => p.ref.key),
    ["p:scratch-1"],
  );

  // 4. All-idle 未分组 lands solely in emptyGroups; all-active lands solely in mainGroups
  const ungroupedOnly = [
    {
      key: UNGROUPED_KEY,
      title: UNGROUPED_TITLE,
      items: [ref("p:a"), ref("p:b")],
    },
  ];
  const allIdle = buildSidebarProjection({
    groupingMode: "prefix",
    projectGroups: ungroupedOnly,
    allUnpinnedByProject: new Map(),
    matchedUnpinnedByProject: new Map(),
    pinnedCountByProject: new Map(),
    indicatorByProject: new Map(),
    matchedProjectKeys: new Set(),
    activeWorkspaceKey: null,
    isSearching: false,
    hideEmptyProjects: true,
  });
  assert.equal(allIdle.mainGroups.length, 0);
  assert.deepEqual(
    allIdle.emptyGroups.map((g) => g.key),
    [UNGROUPED_KEY],
  );
  assert.equal(allIdle.emptyProjectCount, 2);

  const allActive = buildSidebarProjection({
    groupingMode: "prefix",
    projectGroups: ungroupedOnly,
    allUnpinnedByProject: new Map([
      ["p:a", [ref("w:a")]],
      ["p:b", [ref("w:b")]],
    ]),
    matchedUnpinnedByProject: new Map(),
    pinnedCountByProject: new Map(),
    indicatorByProject: new Map(),
    matchedProjectKeys: new Set(),
    activeWorkspaceKey: null,
    isSearching: false,
    hideEmptyProjects: true,
  });
  assert.equal(allActive.emptyGroups.length, 0);
  assert.deepEqual(
    allActive.mainGroups.map((g) => g.key),
    [UNGROUPED_KEY],
  );
  assert.equal(allActive.mainGroups[0].projectCount, 2);
});

test("formatWorkspaceRowLabels normalizes, deduplicates case-insensitively, and caps visible labels with overflow count", () => {
  assert.deepEqual(formatWorkspaceRowLabels(undefined), { visible: [], overflowCount: 0 });
  assert.deepEqual(formatWorkspaceRowLabels([]), { visible: [], overflowCount: 0 });
  assert.deepEqual(formatWorkspaceRowLabels(["  ", ""]), { visible: [], overflowCount: 0 });

  assert.deepEqual(
    formatWorkspaceRowLabels(["  软件工厂 ", "software", "SOFTWARE", "UI", "P0"]),
    {
      visible: ["软件工厂"],
      overflowCount: 3,
    },
  );

  assert.deepEqual(
    formatWorkspaceRowLabels(["软件   工厂", "UI"], 3),
    {
      visible: ["软件 工厂", "UI"],
      overflowCount: 0,
    },
  );
});

test("formatWorkspaceDiffStat normalizes native diffStat values and hides zero or invalid entries", () => {
  assert.equal(formatWorkspaceDiffStat(undefined), null);
  assert.equal(formatWorkspaceDiffStat(null), null);
  assert.equal(formatWorkspaceDiffStat({ additions: 0, deletions: 0 }), null);
  assert.equal(formatWorkspaceDiffStat({ additions: -3, deletions: 0 }), null);
  assert.equal(formatWorkspaceDiffStat({ additions: Number.NaN, deletions: Number.POSITIVE_INFINITY }), null);

  assert.deepEqual(formatWorkspaceDiffStat({ additions: 12, deletions: 0 }), {
    additions: 12,
    deletions: 0,
    additionsLabel: "+12",
    deletionsLabel: null,
    accessibilityLabel: "Git 变更：新增 12 行",
  });

  assert.deepEqual(formatWorkspaceDiffStat({ additions: 0, deletions: 5 }), {
    additions: 0,
    deletions: 5,
    additionsLabel: null,
    deletionsLabel: "-5",
    accessibilityLabel: "Git 变更：删除 5 行",
  });

  assert.deepEqual(formatWorkspaceDiffStat({ additions: 42, deletions: 7 }), {
    additions: 42,
    deletions: 7,
    additionsLabel: "+42",
    deletionsLabel: "-7",
    accessibilityLabel: "Git 变更：新增 42 行，删除 7 行",
  });

  assert.deepEqual(formatWorkspaceDiffStat({ additions: -4, deletions: 9.8 }), {
    additions: 0,
    deletions: 9,
    additionsLabel: null,
    deletionsLabel: "-9",
    accessibilityLabel: "Git 变更：删除 9 行",
  });
});

test("Bot parent identity uses either parent ID and scopes it to the explicit parent host or child host", () => {
  const ids = new Set(["topic"]);
  const child = { hostId: "local", parentAgentId: "topic", labels: {} };
  const owned = (agent: Parameters<typeof model.isBotSubagent>[0]) => model.isBotSubagent(agent, ids, "local");
  assert.ok(owned(child));
  assert.ok(owned({ ...child, parentAgentId: "other", labels: { "paseo.parent-agent-id": "topic" } }));
  assert.ok(!owned({ ...child, hostId: "remote" }));
  assert.ok(!owned({ ...child, labels: { "paseo.parent-server-id": "remote" } }));
  assert.ok(owned({ ...child, hostId: "remote", labels: { "paseo.parent-server-id": "local" } }));
  assert.ok(!owned({ ...child, parentAgentId: "other" }));
  assert.equal(model.isBotSubagent(child, ids, null), false);
});

test("closed Bot children cannot expose Bot topics or hide an ordinary workspace", () => {
  const hostId = "local";
  const topic = { hostId, id: "topic", status: "closed", background: false, archivedAt: null, parentAgentId: null, labels: {} };
  const child = { ...topic, id: "review", parentAgentId: "topic" };
  const labeled = { ...topic, id: "test", labels: { "paseo.parent-agent-id": "topic" } };
  const ordinary = { ...topic, id: "ordinary" };
  const ids = new Set([topic.id]);
  const hidden = (agents: Parameters<typeof model.botWorkspaceThreadGroup>[0][], owner?: string) => {
    const ws = { hostId, ref: { key: "ws" }, metadata: { "paseo-plus.bot-id": owner } };
    const groups = agents.map(agent => model.botWorkspaceThreadGroup(agent, ids, hostId));
    const threads = groups.includes("bot-thread") ? ["ws"] : [];
    const others = groups.includes("non-bot-thread") ? ["ws"] : [];
    return model.shouldHideBotWorkspace(ws, hostId, botModel.botOnlyWorkspaceKeys(threads, others), new Set(others));
  };
  assert.ok(hidden([topic, child, labeled]));
  assert.ok(hidden([child, labeled], "bot"));
  assert.ok(!hidden([child, labeled]));
  assert.ok(!hidden([child], "  "));
  assert.ok(!hidden([topic, child, ordinary], "bot"));
  assert.ok(!hidden([topic, { ...child, labels: { "paseo.parent-server-id": "remote" } }]));
  assert.ok(hidden([topic, { ...ordinary, archivedAt: "archived" }, { ...ordinary, background: true }]));
  assert.equal(model.shouldHideBotWorkspace({ hostId: "remote", ref: { key: "ws" } }, hostId,
    new Set(["ws"]), new Set()), false);
});

test("Bot workspace visibility counts closed foreground threads on either side", () => {
  const closed = { status: "closed", background: false, archivedAt: null };
  assert.equal(model.countsForBotWorkspaceVisibility(closed), true);
  assert.equal(model.countsForBotWorkspaceVisibility({ ...closed, archivedAt: "archived" }), false);
  assert.equal(model.countsForBotWorkspaceVisibility({ ...closed, background: true }), false);
});

test("active factory origins are deduplicated and fall back when runs end or the feed is unreliable", () => {
  const origin = {
    id: "active", createdAt: "2026-12-19T02:00:00Z", workspaceId: "worker",
    phase: "build",
    status: "running",
    archivedAt: null,
    originWorkspaceId: " workspace ",
    originAgentId: " agent ",
  } as const;
  const key = JSON.stringify(["host-a", "workspace"]);
  const otherKey = JSON.stringify(["host-b", "workspace"]);
  const hosts = [{ serverId: "host-a" }, { serverId: "host-b" }];
  const inactive = [
    { ...origin, id: "done", createdAt: "2026-12-19T01:00:00Z", phase: "done", status: "done" },
    { ...origin, id: "canceled", createdAt: "2026-12-19T01:00:00Z", phase: "canceled", status: "canceled" },
    { ...origin, archivedAt: "2026-12-19T00:00:00Z" },
    { ...origin, originAgentId: " " },
    { ...origin, originWorkspaceId: " " },
  ] as const;
  const active = ["running", "needs_input", "ready", "interrupted", "failed"] as const;
  const snapshot = { hostId: "host-a", runs: [...inactive, ...active.map((status) => ({ ...origin, status }))] };
  const workspace = { ref: { key }, background: false };
  const none = new Set<string>();
  const keys = buildFactoryTaskWorkspaceKeys(snapshot, "connected", null, hosts);
  assert.deepEqual([...keys], [key]);
  assert.equal(keys.has(otherKey), false);
  assert.equal(isWorkspaceFactoryTask(workspace, keys, none, none), true);
  assert.equal(isWorkspaceFactoryTask(workspace, keys, none, none, new Set([key])), false);
  assert.equal(isWorkspaceFactoryTask({ ...workspace, background: true }, keys, none, none), false);
  for (const [frame, state, error] of [
    [{ ...snapshot, runs: inactive }, "connected", null],
    [snapshot, "connecting", null],
    [snapshot, "reconnecting", null],
    [snapshot, "connected", "subscription error"],
    [{ ...snapshot, hostId: undefined }, "connected", null],
  ] as const) {
    const fallback = buildFactoryTaskWorkspaceKeys(frame, state, error, hosts);
    assert.equal(isWorkspaceFactoryTask(workspace, fallback, none, none), false);
    assert.equal(isWorkspaceRecentCandidate(workspace, fallback), true);
  }
  assert.deepEqual([...buildFactoryTaskWorkspaceKeys({ runs: [origin] }, "connected", null, hosts.slice(0, 1))], [key]);
  assert.equal(buildFactoryTaskWorkspaceKeys({ ...snapshot, hostId: null }, "connected", null, hosts.slice(0, 1)).size, 0);
  assert.equal(classifySidebarEmptyState({
    hosts: [], unreadCount: 0, pendingCount: 0, runningCount: 0, factoryTaskCount: 1,
    recentCount: 0, pinnedCount: 0, mainGroupCount: 0, emptyProjectCount: 0, isSearching: true,
  }), "ready");
});

const approvedReview = {
  verdict: "approved", summary: "已复核", blockers: [], advisories: [], unverified: [], commitSha: null, at: "",
} satisfies NonNullable<import("../../shared/factory").FactoryRun["review"]>;
const passedCheck = factoryShared.FactoryCheckRunSchema.parse({
  id: "test", command: "npm test", kind: "test", exitCode: 0, passed: 1, failed: 0,
  durationMs: 1, summary: "通过", logUrl: null, at: "2026-12-19T01:00:00Z", source: "local-host",
});
const verified = { executionKind: "git-code" as const, review: approvedReview, checkRuns: [passedCheck], repos: [] };
const failedPreview = { status: "failed", url: null, note: null, source: "remote-docker", updatedAt: "" } as const;

test("ready sidebar labels require the same verification evidence as the workbench", () => {
  const run = factoryShared.FactoryRunSchema.parse({
    ...verified, id: "ready", phase: "review", status: "ready", projectId: "p", projectName: "P",
    workspaceId: "worker", workspaceName: "Worker", originWorkspaceId: "origin",
    cwd: "/fixture", title: "任务", requirement: "检查", createdAt: "", updatedAt: "",
  });
  const workspace = { title: "任务", name: "任务", branch: null, labels: [],
    projectDisplayName: "P", projectRootPath: "/fixture", indicatorLabel: null };
  const cases: [typeof run, string][] = [
    [{ ...run, review: { ...approvedReview, verdict: "rework", blockers: ["仍有阻塞"] },
      reworkRound: run.maxRework }, "待介入"],
    [{ ...run, review: { ...approvedReview, blockers: ["仍有阻塞"] } }, "待介入"],
    [{ ...run, review: null }, "待介入"],
    [{ ...run, checkRuns: [] }, "待介入"],
    [{ ...run, checkRuns: [{ ...passedCheck, exitCode: 1 }] }, "待介入"],
    [{ ...run, checkRuns: [{ ...passedCheck, passed: 0 }] }, "待介入"],
    [{ ...run, review: { ...approvedReview, unverified: ["仍待验证"] } }, "待介入"],
    [{ ...run, preview: failedPreview }, "预览失败"],
    [{ ...run, preview: failedPreview, checkRuns: [] }, "待介入"],
    [{ ...run, preview: failedPreview, review: { ...approvedReview, blockers: ["仍有阻塞"] } }, "待介入"],
    [{ ...run, preview: failedPreview, checkRuns: [{ ...passedCheck, exitCode: 1 }] }, "待介入"],
    [{ ...run, preview: failedPreview, review: { ...approvedReview, unverified: ["仍待验证"] } }, "待介入"],
    [{ ...run, prNumber: 18, checkRuns: [] }, "待核对交付"],
    [{ ...run, executionKind: "ops-local", checkRuns: [] }, "待验收"],
    [{ ...run, checkRuns: [...run.checkRuns, { ...passedCheck, exitCode: 1, at: "2026-12-18T01:00:00Z" }] }, "待验收"],
    [run, "待验收"],
  ];
  for (const [input, label] of cases) {
    const signal = model.factoryPendingByWorkspace([input]).get("origin");
    assert.equal(signal?.label, label);
    assert.equal(matchesWorkspaceQuery(workspace, ["待处理", label], false, signal), true);
    assert.equal(matchesWorkspaceQuery(workspace, ["待验收"], false, signal), label === "待验收");
  }
});

test("factory pending follows the origin workspace and clears on running, archived or terminal states", () => {
  const run = { ...verified, id: "r", workspaceId: "worker", originWorkspaceId: "origin", originAgentId: null, phase: "review",
    createdAt: "", updatedAt: "", archivedAt: null } as const;
  for (const [status, label] of [
    ["needs_input", "待确认"], ["ready", "待验收"], ["interrupted", "待介入"], ["failed", "待介入"],
  ] as const) {
    const result = model.factoryPendingByWorkspace([{ ...run, status }]);
    assert.deepEqual([...result], [["origin", { kind: "factory", label }]]);
    const workspace = { title: "任务 A", name: "A", branch: null, labels: [],
      projectDisplayName: "P", projectRootPath: "/project", indicatorLabel: null };
    assert.equal(matchesWorkspaceQuery(workspace, ["任务", "待处理", label], false, result.get("origin")), true);
    assert.equal(matchesWorkspaceQuery(workspace, ["待处理"]), false);
  }
  assert.equal(model.factoryPendingByWorkspace([{ ...run, status: "running" }]).size, 0);
  const waiting = { ...run, status: "running" as const, events: [
    { id: "p", phase: run.phase, slot: "reviewer" as const, at: "2026-12-21", kind: "permission_waiting", detail: "" },
  ] };
  assert.equal(model.factoryPendingByWorkspace([waiting]).get("origin")?.label, "需要授权");
  assert.equal(model.factoryPendingByWorkspace([{ ...waiting, events: [
    ...waiting.events, { ...waiting.events[0]!, id: "c", kind: "permission_cleared" },
  ] }]).size, 0);
  assert.equal(model.factoryPendingByWorkspace([{ ...run, status: "ready", phase: "done" }]).size, 0);
  assert.equal(model.factoryPendingByWorkspace([{ ...run, status: "interrupted", archivedAt: "now" }]).size, 0);
  assert.ok(model.factoryPendingByWorkspace([{ ...run, status: "ready", originWorkspaceId: null }]).has("worker"));
});

test("running work suppresses only earlier failures from the same workspace and conversation", () => {
  const old = { ...verified, id: "old", workspaceId: "worker", originWorkspaceId: "origin", originAgentId: "chat",
    phase: "build", status: "interrupted", archivedAt: null,
    createdAt: "2026-12-19T06:30:00Z", updatedAt: "2026-12-19T06:55:00Z" } as const;
  const active = { ...old, id: "new", workspaceId: "other-worker", status: "running",
    createdAt: "2026-12-19T06:59:00Z", updatedAt: "2026-12-19T07:09:00Z" } as const;
  const pending = model.factoryPendingByWorkspace;
  assert.equal(pending([old, active]).size, 0);
  assert.equal(pending([active, { ...old, status: "failed" }]).size, 0);
  for (const other of [
    { ...active, originAgentId: "another" }, { ...active, originWorkspaceId: "elsewhere" },
    { ...active, archivedAt: "now" },
  ] as const) assert.equal(pending([other, old]).get("origin")?.label, "待介入");
  for (const status of ["ready", "needs_input", "interrupted", "failed"] as const) {
    const stale = { ...old, status, updatedAt: "2026-12-19T07:01:00Z" };
    for (const latest of [active, { ...active, phase: "done", status: "done" }] as const) {
      assert.equal(pending([latest, stale]).size, 0);
      assert.equal(pending([stale, latest]).size, 0);
      const snapshot = { hostId: "host-a", runs: [stale, latest] };
      assert.equal(buildFactoryTaskWorkspaceKeys(snapshot, "connected", null, []).size, Number(latest.status === "running"));
      assert.equal(model.buildFactoryPendingWorkspaceSignals(snapshot, "connected", null, []).size, 0);
    }
  }
  const snapshot = { hostId: "host-a", runs: [old] };
  assert.deepEqual([...model.buildFactoryPendingWorkspaceSignals(snapshot, "connected", null, [])],
    [[JSON.stringify(["host-a", "origin"]), { kind: "factory", label: "待介入" }]]);
  assert.equal(model.buildFactoryPendingWorkspaceSignals(snapshot, "reconnecting", null, []).size, 0);
  assert.equal(model.buildFactoryPendingWorkspaceSignals(snapshot, "connected", "stale", []).size, 0);
  assert.equal(model.buildFactoryPendingWorkspaceSignals({ runs: [old] }, "connected", null,
    [{ serverId: "host-a" }, { serverId: "host-b" }]).size, 0);
});

test("pending alone is visible in search and the collapse flag participates in settings equality", () => {
  assert.equal(model.classifySidebarEmptyState({
    hosts: [], unreadCount: 0, pendingCount: 1, runningCount: 0, factoryTaskCount: 0, recentCount: 0, pinnedCount: 0,
    mainGroupCount: 0, emptyProjectCount: 0, isSearching: true,
  }), "ready");
  assert.equal(areSidebarSettingsEqual(DEFAULT_SIDEBAR_VIEW_SETTINGS, {
    ...DEFAULT_SIDEBAR_VIEW_SETTINGS, pendingSectionCollapsed: true,
  }), false);
});

test("collectSurfacedBotTargets collects open bot threads or fallback active thread only when Bots section is visible", () => {
  const bots = [
    {
      activeAgentId: "agent-fallback-ignored",
      activeWorkspaceId: "ws-fallback-ignored",
      threads: [
        { agentId: " agent-open-1 ", workspaceId: " ws-bot-1 ", endedAt: null },
        { agentId: "agent-closed", workspaceId: "ws-bot-closed", endedAt: "2026-12-19T00:00:00Z" },
      ],
    },
    {
      activeAgentId: "agent-active-only",
      activeWorkspaceId: "ws-bot-active",
      threads: [
        { agentId: "agent-ended", workspaceId: "ws-bot-ended", endedAt: "2026-12-19T00:00:00Z" },
      ],
    },
    {
      activeAgentId: "   ",
      activeWorkspaceId: "   ",
      threads: [],
    },
  ];

  const visible = model.collectSurfacedBotTargets({
    bots,
    hostId: "host-a",
    collapsed: false,
    hasError: false,
  });
  assert.deepEqual([...visible.agentIds], ["agent-open-1", "agent-active-only"]);
  assert.deepEqual(
    [...visible.workspaceKeys],
    [JSON.stringify(["host-a", "ws-bot-1"]), JSON.stringify(["host-a", "ws-bot-active"])],
  );

  for (const hiddenCase of [
    { bots, hostId: "host-a", collapsed: true, hasError: false },
    { bots, hostId: "host-a", collapsed: false, hasError: true },
    { bots, hostId: null, collapsed: false, hasError: false },
  ]) {
    const empty = model.collectSurfacedBotTargets(hiddenCase);
    assert.equal(empty.agentIds.size, 0);
    assert.equal(empty.workspaceKeys.size, 0);
  }
});

test("countHiddenUnreadWorkspaces counts masked unreads without double-counting visible unread, pending, or surfaced Bot chips", () => {
  const wsVisible = JSON.stringify(["host-a", "ws-visible"]);
  const wsOtherHost = JSON.stringify(["host-b", "ws-other"]);
  const wsPending = JSON.stringify(["host-b", "ws-pending"]);
  const wsBotOnly = JSON.stringify(["host-b", "ws-bot"]);
  const wsBotMixed = JSON.stringify(["host-b", "ws-bot-mixed"]);

  const allUnreadWorkspaceKeys = new Set([
    wsVisible,
    wsOtherHost,
    wsPending,
    wsBotOnly,
    wsBotMixed,
  ]);
  const visibleUnreadWorkspaceKeys = new Set([wsVisible]);
  const surfacedPendingWorkspaceKeys = new Set([wsPending]);
  const surfacedBotWorkspaceKeys = new Set([wsBotOnly, wsBotMixed]);

  // All visible => 0 hidden
  assert.equal(
    model.countHiddenUnreadWorkspaces({
      allUnreadWorkspaceKeys: new Set([wsVisible]),
      visibleUnreadWorkspaceKeys,
    }),
    0,
  );

  // wsOtherHost is hidden; wsPending is surfaced in 待处理; wsBotOnly is surfaced in Bots chips;
  // wsBotMixed has a non-bot unread agent so Bots chip does not cover it -> 2 hidden total
  assert.equal(
    model.countHiddenUnreadWorkspaces({
      allUnreadWorkspaceKeys,
      visibleUnreadWorkspaceKeys,
      surfacedPendingWorkspaceKeys,
      surfacedBotWorkspaceKeys,
      unreadNonBotAgentWorkspaceKeys: new Set([wsBotMixed]),
    }),
    2,
  );

  // When Bots section is collapsed (no surfacedBotWorkspaceKeys), wsBotOnly is also counted -> 3 hidden
  assert.equal(
    model.countHiddenUnreadWorkspaces({
      allUnreadWorkspaceKeys,
      visibleUnreadWorkspaceKeys,
      surfacedPendingWorkspaceKeys,
      surfacedBotWorkspaceKeys: new Set(),
      unreadNonBotAgentWorkspaceKeys: new Set([wsBotMixed]),
    }),
    3,
  );
});

test("newer running or completed work supersedes stale acceptance in the same conversation", () => {
  const old = {
    ...verified, id: "old", workspaceId: "worker", originWorkspaceId: "origin", originAgentId: "chat", archivedAt: null,
    phase: "review", status: "ready", createdAt: "2026-12-19T01:00:00Z",
    updatedAt: "2026-12-19T10:00:00Z", preview: failedPreview,
  } as const;
  const running = { ...old, id: "running", status: "running", createdAt: "2026-12-19T02:00:00Z" } as const;
  const latest = { ...running, id: "a-latest", createdAt: "2026-12-19T03:00:00Z",
    updatedAt: "2026-12-19T03:00:00Z" } as const;
  const other = { ...old, id: "other", workspaceId: "other", originWorkspaceId: null, preview: undefined };
  const workspaces = ["origin", "other"].map((key) => ({
    ref: { key }, title: key, name: key, branch: null, labels: [], background: false,
    projectDisplayName: "P", projectRootPath: "/project", indicatorLabel: null, indicator: "done" as const,
  }));
  const pendingWorkspaces = (signals: ReturnType<typeof model.factoryPendingByWorkspace>, query: string) =>
    workspaces.filter((ws) => signals.has(ws.ref.key) &&
      model.isWorkspacePendingCandidate(ws, new Set(), new Set(), new Set(), new Set()) &&
      matchesWorkspaceQuery(ws, tokenizeSearchQuery(query), false, signals.get(ws.ref.key)))
      .map((ws) => ws.ref.key);

  for (const winner of [latest, { ...latest, phase: "done", status: "done" }] as const) {
    const shuffled = [running, other, winner, old];
    for (const input of [shuffled, [...shuffled].reverse()]) {
      const signals = model.factoryPendingByWorkspace(input);
      assert.equal(signals.has("origin"), false);
      assert.deepEqual(pendingWorkspaces(signals, "待处理"), ["other"]);
      assert.deepEqual(pendingWorkspaces(signals, "待验收"), ["other"]);
    }
  }

  const tied = { ...old, id: "z-tied", createdAt: latest.createdAt };
  assert.equal(model.factoryPendingByWorkspace([tied, latest, old]).has("origin"), false);
  assert.equal(model.factoryPendingByWorkspace([latest, old, tied]).has("origin"), false);

  const archived = "2026-12-19T04:00:00Z";
  const signals = model.factoryPendingByWorkspace([
    { ...latest, archivedAt: archived }, old, { ...running, archivedAt: archived }, other,
  ]);
  assert.deepEqual(signals.get("origin"), { kind: "factory", label: "预览失败" });
  assert.equal(pendingWorkspaces(signals, "待处理").length, 2);
  assert.deepEqual(pendingWorkspaces(signals, "预览失败"), ["origin"]);
  assert.deepEqual(pendingWorkspaces(signals, "待验收"), ["other"]);
});

test("foreground unread and subagent archive eligibility are independent", () => {
  const top = {
    parentAgentId: null, labels: {}, metadata: {}, background: false, requiresAttention: true,
    status: "idle" as const, attentionReason: null, backgroundWork: { count: 0 },
  };
  const child = { ...top, parentAgentId: "parent" };
  const slot = { ...top, labels: { [FACTORY_RUN_LABEL]: "run" } };
  assert.equal(model.isForegroundUnread(top), true);
  for (const agent of [child, slot]) {
    assert.ok(model.isForegroundUnread(agent));
    assert.ok(model.canArchiveFinishedSubagent(agent));
    assert.ok(model.canArchiveFinishedSubagent({ ...agent, status: "error" }));
    for (const patch of [{ background: true }, { status: "closed" }, { requiresAttention: false }] as const)
      assert.equal(model.isForegroundUnread({ ...agent, ...patch }), false);
  }
  for (const agent of [top, { ...child, status: "running" }, { ...child, status: "initializing" },
    { ...child, status: "closed" }, { ...child, attentionReason: "permission" },
    { ...slot, backgroundWork: { count: 1 } }, { ...child, background: true },
    { ...child, metadata: { "paseo-plus.bot-id": "bot" } }] as const)
    assert.equal(model.canArchiveFinishedSubagent(agent), false);
});

type ChatAgent = Parameters<typeof upstream.upstreamGroup>[0];
function chatGroups(id: string, day: number, overrides: Partial<ChatAgent> = {}) {
  const ref = { kind: "agent" as const, hostId: "h", key: JSON.stringify(["h", id]), id };
  const date = new Date(2026, 1, day).toISOString();
  const agent: ChatAgent = {
    workspace: { kind: "workspace", id: "shared", hostId: "h", key: "h/shared" },
    parentAgentId: null, parentAgent: null, provider: "codex", backgroundWork: { count: 0 },
    requiresAttention: false, attentionReason: null, metadata: {}, cwd: "", currentModeId: null,
    model: null, thinkingOptionId: null, lastUsage: null, sessionMetrics: [], pendingPermissions: [],
    id, ref, hostId: "h", workspaceId: "shared", title: id, status: "idle", background: false,
    createdAt: date, updatedAt: date, lastActivityAt: date, labels: { "paseo-bots.bot": "b" },
    ...overrides,
  };
  return upstream.upstreamGroup(agent)
    .map(group => ({ ...group, color: null, items: [ref] }));
}

test("upstream rows share activity order and recent cap with workspaces, independent of workspace visibility", () => {
  const groups = [
    ...chatGroups("read", 6, { status: "closed" }), ...chatGroups("older", 4),
    ...chatGroups("alert", 2, { requiresAttention: true, status: "running" }),
    ...chatGroups("decision", 1, { status: "running" }), ...chatGroups("busy", 5, { status: "initializing" }),
  ];
  const sections = upstream.upstreamSections(groups, "h", ["alert", "decision"].map(agentId =>
    ({ agentId, workspaceId: "shared", turnId: "t", kind: "decision" })));
  assert.deepEqual(sections.unread.map(row => row.title), ["alert"]);
  assert.deepEqual(sections.pending.map(row => row.title), ["decision"]);
  assert.deepEqual(sections.running.map(row => row.title), ["busy"]);
  const ws = { ...sections.recent[0], lastPromptAt: new Date(2026, 1, 5).toISOString(), statusEnteredAt: null, createdAt: null };
  const refs = Array.from({ length: 12 }, (_, i) => ({ kind: "workspace" as const, hostId: "h", id: String(i), key: String(i) }));
  const key = upstream.activityGroup("recent", sections.recent, ws);
  const mixed = upstream.mergeActivity("recent", sections.recent, [{ key, title: null, color: null, items: refs }]);
  assert.deepEqual(mixed, [sections.recent[0], ...refs.slice(0, DEFAULT_RECENT_WORKSPACE_LIMIT - 1)]);
});

test("Bot permission signals override running and attention, including equal-time live recovery", () => {
  const running = { status: "running", requiresAttention: false } as const;
  const idle = chatGroups("bot", 1, running);
  const error = chatGroups("error", 3, { status: "error", requiresAttention: true });
  const permission = { id: "p", provider: "codex", name: "check", kind: "tool" } as const;
  for (const signal of [{ pendingPermissions: [permission] }, { attentionReason: "permission" as const }]) {
    const waiting = chatGroups("bot", 1, { ...running, ...signal });
    const live = (groups: typeof idle) => new Map([["h", { upstream: new Map(),
      sessions: new Map([["bot", JSON.parse(groups[0].title)]]) }]]);
    for (const rows of [upstream.upstreamSections([...waiting, ...error], null, []),
      upstream.upstreamSections([...idle, ...error], null, [], live(waiting))]) {
      const row = rows.unread[0];
      assert.deepEqual([row.ref.id, row.indicator, row.statusLabel, row.running, row.unread],
        ["bot", "needs_input", "待确认", false, true]);
      assert.equal(rows.running.length, 0);
    }
    const cleared = upstream.upstreamSections(waiting, null, [], live(idle));
    assert.equal(cleared.unread.length, 0);
    assert.equal(cleared.running[0].ref.id, "bot");
  }
});

test("closed upstream sessions ignore stale attention, work and decisions until archived", () => {
  const closed = { status: "closed", requiresAttention: true, attentionReason: "permission",
    backgroundWork: { count: 1 }, archivedAt: null } as const;
  const rows = upstream.upstreamSections(chatGroups("sleep", 1, closed), "h",
    [{ kind: "decision", workspaceId: "shared", agentId: "sleep", turnId: "old" }]);
  assert.deepEqual([...rows.unread, ...rows.running, ...rows.pending], []);
  const { indicator, unread, running, statusLabel, decision } = rows.recent[0];
  assert.deepEqual([indicator, unread, running, statusLabel, decision], ["done", false, false, "", undefined]);
  assert.deepEqual(chatGroups("sleep", 1, { ...closed, archivedAt: "now" }), []);
});

test("upstream activity rejects hidden agents without suppressing routines", () => {
  for (const override of [{ background: true }, { internal: true }, { archivedAt: "now" },
    { parentAgent: { kind: "agent" as const, hostId: "h", key: "h/owner", id: "owner" } },
    { parentAgentId: "owner" }, { labels: {} }, ...["paseo-bots.helper", "paseo.parent-agent-id", FACTORY_RUN_LABEL,
      "paseo-team-manager.role", "paseo-plus.factory-v2-run"].map(key => ({ labels: { "paseo-bots.bot": "b", [key]: "x" } }))]) {
    assert.deepEqual(chatGroups("hidden", 1, override), []);
    assert.deepEqual(chatGroups("hidden", 1, { ...override, status: "closed" }), []);
  }
  assert.equal(chatGroups("routine", 1, { labels: { "paseo-bots.bot": "b", "paseo-bots.routine": "r" } }).length, 1);
});

test("upstream search combines bot, title, status and pending labels before the shared cap", () => {
  const groups = [...chatGroups("first", 1, { status: "error", title: "  " }), ...chatGroups("second", 2)];
  const hosts = new Map([["h", { upstream: new Map([["b", { name: "助手", id: "b" }]]) }]]);
  const search = (term: string) => upstream.upstreamSections(groups, "h",
    [{ kind: "decision", agentId: "first", workspaceId: "shared", turnId: "t" }], hosts, tokenizeSearchQuery(term));
  assert.equal(search("助手 未命名 出错 待决策").pending[0].ref.id, "first");
  assert.equal(search("待处理").recent.length, 0);
  assert.equal(search("SECOND 助手").recent[0].ref.id, "second");
});

test("live upstream sessions reconcile by host and agent key before search, preserving fresh SDK refs", () => {
  const cached = chatGroups("same", 3);
  const ref = cached[0].items[0];
  const chat = (day: number): import("./upstream").Conversation =>
    JSON.parse(chatGroups("phone", day, { status: "closed" })[0].title);
  const sessions = new Map<string, import("./upstream").Conversation | null>([["same", chat(2)]]);
  const remote = new Map([["same", chat(1)]]);
  const hosts = new Map([["h", { upstream: new Map(), sessions }], ["other", { upstream: new Map(), sessions: remote }]]);
  const read = (terms: string[] = [], filter?: string[]) =>
    upstream.upstreamSections(cached, "h", [], hosts, terms, filter).recent;
  assert.deepEqual(read().map(r => r.title), ["same", "phone"]);
  sessions.set("same", chat(3));
  assert.equal(read()[0].ref, ref);
  assert.equal(read()[0].title, "same");
  sessions.set("same", chat(5));
  assert.equal(read().length, 2);
  assert.equal(read()[0].ref, ref);
  assert.equal(read()[0].title, "phone");
  assert.deepEqual(read(["same"]), []);
  sessions.set("same", null);
  assert.equal(read().length, 1);
  assert.equal(read()[0].ref.hostId, "other");
  assert.deepEqual(read([], ["h"]), []);
});

test("only marked upstream shells and their dedicated Bots project qualify for hiding", () => {
  const shell = { ref: { key: "h/shared" }, metadata: { "paseo-bots.bot": "b" } };
  assert.ok(model.isUpstreamShell(shell, new Set()));
  assert.ok(!model.isUpstreamShell(shell, new Set(["h/shared"])));
  assert.ok(!model.isUpstreamShell({ ...shell, metadata: { "paseo-bots.bot": "  " } }, new Set()));
  assert.ok(!model.isUpstreamShell({ ...shell, metadata: { "paseo-plus.bot-id": "b" } }, new Set()));
  const project = { ref: { key: "h/project" }, rootPath: "/code/Bots", displayName: "Bots" };
  assert.ok(!model.isUpstreamProject(project, new Set()));
  assert.ok(model.isUpstreamProject(project, new Set(["h/project"])));
  assert.ok(model.isUpstreamProject({ ...project, rootPath: "/plugin-data/paseo-bots/shared/Bots/" }, new Set()));
  assert.ok(!model.isUpstreamProject({ ...project, displayName: "code" }, new Set(["h/project"])));
});

test("pending signals stay with their upstream agent and host through ignore and unread transitions", () => {
  const groups = [...chatGroups("one", 1), ...chatGroups("two", 2)];
  const decisions = ["one", "two"].map(agentId => ({ kind: "decision" as const, agentId, workspaceId: "shared", turnId: agentId }));
  const both = upstream.upstreamSections(groups, "h", decisions);
  assert.deepEqual(both.pending.map(r => r.decision?.turnId), ["two", "one"]);
  assert.equal(upstream.upstreamSections(groups, "other", decisions).pending.length, 0);
  const after = upstream.upstreamSections(groups, "h", decisions.slice(1));
  assert.deepEqual(after.pending.map(r => r.ref.id), ["two"]);
  assert.deepEqual(after.recent.map(r => r.ref.id), ["one"]);
  const alert = upstream.upstreamSections(chatGroups("one", 1, { requiresAttention: true }), "h", decisions);
  assert.equal(alert.unread[0].decision?.turnId, "one");
  assert.equal(alert.pending.length, 0);
});

test("project pickers exclude only the isolated root per host and retain caller filters", () => {
  const rootPath = "/data/insights-workspace";
  const hosts = new Map([["h",{insightsRoot:rootPath}],["remote",{insightsRoot:"D:\\data\\insights-workspace"}]]);
  const projects = [
    {hostId:"h",rootPath:rootPath+"/"}, {hostId:"remote",rootPath}, {hostId:"remote",rootPath:"D:/data/insights-workspace"},
    {hostId:"loading",rootPath}, {hostId:"h",rootPath:"/repo/insights-workspace"}, {hostId:"h",rootPath:"/other"},
  ];
  const modules: Record<string, unknown> = {
    "../../shared/insights": insights,
    "../bots/store": { useBotHosts: () => hosts },
    "@getpaseo/plugin/client": { useProjects: ({where}:{where:(p:typeof projects[number])=>boolean}) => projects.filter(where) },
  };
  const exports: Record<string, unknown> = {};
  renderer.compileTsx(new URL("../insights/projects.ts", import.meta.url))(exports, id => modules[id]);
  const visible = exports.useVisibleProjects as typeof import("../insights/projects").useVisibleProjects;
  assert.deepEqual(visible({where: p => p.rootPath !== "/other"}), [projects[1],projects[4]]);
});

test("sidebar SDK projection follows background and visible chats, mixed workspaces and shell visibility", async () => {
  const { createCollectionQuery } = await import(new URL("./query.js", import.meta.resolve("@getpaseo/plugin/client")).href);
  const hostId = "h";
  const ref = (kind: string, id: string, hostId = "h") => ({ kind, hostId, id, key: JSON.stringify([hostId, id]) });
  const project = { hostId, ref: ref("project", "bots"), displayName: "Bots", rootPath: "/data/paseo-bots/shared/Bots" };
  const workspace = (id: string, background: boolean, hostId = "h", metadata: Record<string, string> = { "paseo-bots.bot": "demo" }) => ({
    ref: ref("workspace", id, hostId), hostId, project: ref("project", "bots", hostId), background, name: id, pinnedAt: null,
    indicator: hostId === "h" ? "attention" : "done", metadata, labels: [],
  });
  const visible = workspace("visible", false);
  const hidden = workspace("background", true);
  const agent = (id: string, workspace: typeof visible, labels: Record<string, string> = { "paseo-bots.bot": "demo" }) =>
    ({ id, hostId: workspace.hostId, ref: ref("agent", id, workspace.hostId), workspace: workspace.ref, workspaceId: workspace.ref.id,
      labels, status: "idle", requiresAttention: false, background: false, title: id, metadata: {} });
  const hosts = [{ serverId: hostId, status: "online" }];
  const rootPath = "/custom/data/insights-workspace";
  const isolatedProject = { hostId, ref: ref("project", "insights"), displayName: "analysis", rootPath };
  const projects = [project, isolatedProject];
  const metadata = { "paseo-plus.insights": "1" };
  const isolated = { ...workspace("analysis", true, hostId, metadata), project: isolatedProject.ref };
  const workspaces = [visible, hidden, isolated];
  const feeds = new Map<string, import("../factory/store").FactoryHostFeed>();
  const agents = [agent("a", hidden), agent("b", visible), agent("c", visible),
    { ...agent("analysis", isolated, {}), background: true, metadata, requiresAttention: true, status: "running" }];
  const secrets = new Map<string, Set<string>>();
  const decisions = [{ hostId, kind: "decision", workspaceId: "visible", agentId: "c", turnId: "t" }];
  const children = new Map<string, import("./upstream").ChildSession>();
  const sessions = new Map<string, import("./upstream").Conversation | null>();
  const registered = new Map([
    [hostId, { bots: [], insightsRoot: rootPath }],
    ["remote", { bots: [], upstream: new Map(), sessions, children }],
  ]);
  const modules: Record<string, unknown> = {
    react: { useMemo: (fn: () => unknown) => fn() },
    "@getpaseo/plugin/client": {
      useHosts: () => hosts, useSettings: () => ({ status: "loading" }),
      useAgents: (query: unknown) => createCollectionQuery()(agents, query),
      useWorkspaces: (query: unknown) => createCollectionQuery()(workspaces, query),
      useProjects: (query: unknown) => createCollectionQuery()(projects, query),
    },
    "../../shared/insights": insights, "../../shared/bots": bots, "../../shared/supervisor-workspaces": supervisor,
    "./model": model, "./upstream": upstream, "../bots/model": botModel,
    "../bots/store": { useBotList: () => ({}), useBotHosts: () => registered },
    "../factory/store": { useFactoryHosts: () => feeds, useFactoryFeed: () => ({ snapshot: null }) },
    "../bots/use-task-owner": { useTaskOwner: () => () => null },
    "./use-pending": { useSidebarPending: () => ({ hostId, decisions, secrets }) },
  };
  const exports: Record<string, unknown> = {};
  renderer.compileTsx(new URL("./use-sidebar-data.ts", import.meta.url))(exports, id => modules[id]);
  const useData = exports.useSidebarData as typeof import("./use-sidebar-data").useSidebarData;
  const read = (hideBotThreads = true, selectedHostId: string | null = null, query = "") => useData({
    groupingMode: "prefix", collapsedGroups: [], collapsedProjects: [], hideEmptyProjects: true,
    emptySectionExpanded: true, hideBotThreads, query, selectedHostId, activeWorkspaceKey: null,
    optimistic: { pinOverrides: new Map(), pendingArchives: new Map(), hitstopKeys: new Set() },
  });
  const ids = (rows: ReturnType<typeof read>["recentWorkspaces"]) =>
    rows.map(row => row.kind === "upstream" ? row.ref.id : row.id);
  const first = read();
  assert.deepEqual(ids(first.recentWorkspaces), ["a", "b"]);
  assert.deepEqual(ids(first.pendingWorkspaces), ["c"]);
  assert.deepEqual(ids(first.unreadWorkspaces), []);
  assert.equal(first.projection.emptyProjectCount, 0);
  assert.equal(first.projection.mainGroups.length, 0);
  assert.equal(read(false).projection.totalVisibleWorkspaces, 1);
  assert.equal(read(false).projection.emptyProjectCount, 0);
  assert.deepEqual(ids(first.standardRunningWorkspaces), []);
  assert.deepEqual(chatGroups("analysis", 1, { background: true, metadata }), []);
  projects.push({ ...isolatedProject, ref: ref("project", "other"), rootPath: "/repo/insights-workspace" });
  assert.equal(read().projection.emptyProjectCount, 1);
  projects.pop();
  agents[0].status = "running";
  agents[1].requiresAttention = true;
  const next = read();
  assert.deepEqual(ids(next.standardRunningWorkspaces), ["a"]);
  assert.deepEqual(ids(next.unreadWorkspaces), ["b"]);
  assert.deepEqual(ids(next.recentWorkspaces), []);
  const normal = workspace("normal", false, "h", {});
  normal.indicator = "running";
  workspaces.push(normal);
  const worker = { ...agent("worker", normal, {}), status: "running" };
  agents.push(worker);
  secrets.set("h", new Set(["a", "worker"]));
  const blocked = read();
  assert.deepEqual(ids(blocked.unreadWorkspaces).slice(0, 2).sort(), ["a", "normal"]);
  assert.deepEqual(ids(blocked.standardRunningWorkspaces), []);
  assert.equal(blocked.botRowContext.secretWorkspaceKeys?.has(normal.ref.key), true);
  assert.deepEqual(ids(read(true, "h", "凭据待确认").unreadWorkspaces).sort(), ["a", "normal"]);
  worker.status = "closed";
  assert.deepEqual(ids(read().unreadWorkspaces), ["a", "b"]);
  worker.status = "running";
  secrets.clear();
  assert.deepEqual(ids(read().standardRunningWorkspaces).sort(), ["a", "normal"]);
  agents.pop();
  workspaces.pop();
  agents.push(agent("ordinary", visible, {}));
  assert.equal(read().projection.totalVisibleWorkspaces, 1);
  agents.pop();
  agents.splice(1);
  assert.equal(read().projection.emptyProjectCount, 0);
  assert.deepEqual(ids(read().unreadWorkspaces), []);

  hosts.push({ serverId: "remote", status: "online" });
  const plus = workspace("plus", false, "remote", { [bots.BOT_ID_METADATA_KEY]: "demo" });
  const ordinary = workspace("ordinary", false, "remote", {});
  const shared = workspace("shared", false, "remote");
  workspaces.push(plus, ordinary, shared, workspace("worker", false, "remote", {}));
  agents.push(agent("source", plus, {}), agent("ordinary", ordinary, {}),
    { ...agent("sleep", shared), status: "closed" }, agent("sibling", shared));
  feeds.set("remote", factoryFrame("remote", [
    { id: "plus", originWorkspaceId: "plus", originAgentId: "source" },
    { id: "ordinary", originWorkspaceId: "ordinary", originAgentId: "ordinary", status: "needs_input" },
    { id: "sleep", originAgentId: "sleep" },
  ]));
  const all = read();
  assert.deepEqual(ids(all.factoryTaskWorkspaces).sort(), ["plus", "sleep"]);
  assert.deepEqual(ids(all.pendingWorkspaces), ["ordinary"]);
  assert.deepEqual(ids(all.factoryRunningWorkspaces), ["worker"]);
  assert.deepEqual(ids(all.standardRunningWorkspaces), ["a"]);
  assert.deepEqual(ids(all.recentWorkspaces), ["sibling"]);
  assert.deepEqual(ids(read(true, "h").factoryTaskWorkspaces), []);
  decisions.push({ hostId: "remote", kind: "decision", agentId: "ordinary", workspaceId: "ordinary", turnId: "t" });
  assert.equal(read(true, "remote").pendingSignals.get(ordinary.ref.key)?.kind, "decision");
  decisions.pop();
  assert.equal(read().pendingSignals.get(ordinary.ref.key)?.kind, "factory");
  feeds.clear();
  assert.deepEqual(ids(read().factoryTaskWorkspaces), []);

  // Colliding agent IDs across hosts, and multiple approvals within one Bot workspace.
  const remoteRoot = agent("a", shared);
  const own = { ...agent("own", shared), attentionReason: "permission" };
  agents.push(remoteRoot, own);
  children.set("child", { parentId: "a", waiting: true, updatedAt: "today" });
  secrets.set("remote", new Set(["child", "ordinary", "sibling", "sleep"]));
  const local = read(true, "h");
  assert.deepEqual(ids(local.unreadWorkspaces), []);
  assert.deepEqual(ids(local.standardRunningWorkspaces), ["a"]);
  assert.equal(local.hiddenUnreadCount, 4);
  assert.equal(local.botRowContext.secretWorkspaceKeys?.size, 0);
  const remote = read(true, "remote");
  assert.deepEqual(ids(remote.unreadWorkspaces).sort(), ["a", "ordinary", "own", "sibling"]);
  assert.equal(remote.hiddenUnreadCount, 0);
  assert.equal(read().hiddenUnreadCount, 0);
  assert.deepEqual(ids(read(true, "remote", "凭据待确认").unreadWorkspaces).sort(), ["a", "ordinary", "sibling"]);
  secrets.clear();
  assert.equal(read(true, "h").hiddenUnreadCount, 2);
  assert.deepEqual(ids(read(true, "remote", "子代理待确认").unreadWorkspaces), ["a"]);
  remoteRoot.status = "closed";
  own.status = "closed";
  secrets.set("remote", new Set(["child", "a", "own", "sleep"]));
  assert.equal(read(true, "h").hiddenUnreadCount, 0);
  assert.deepEqual(ids(read(true, "remote").unreadWorkspaces), []);
  remoteRoot.status = "running";
  sessions.set("a", null);
  assert.equal(read(true, "h").hiddenUnreadCount, 0);
  sessions.clear();
  assert.equal(read(true, "h").hiddenUnreadCount, 1);
  hosts[1].status = "offline";
  assert.equal(read(true, "h").hiddenUnreadCount, 0);
});

function factoryFrame(hostId: string, runs: Partial<import("../../shared/factory").FactoryRun>[]) {
  return {
    connectionState: "connected" as const, error: null,
    snapshot: factoryShared.FactorySnapshotSchema.parse({
      hostId, profiles: [], settings: factoryShared.DEFAULT_FACTORY_SETTINGS,
      slotBindings: { planner: null, builder: null, reviewer: null },
      runs: runs.map(run => ({
        ...verified, id: "run", phase: "build", status: "running", projectId: "p", projectName: "P",
        workspaceId: "worker", workspaceName: "Worker", originWorkspaceId: "shared", originAgentId: "a",
        cwd: "/fixture", title: "任务", requirement: "检查", createdAt: "", updatedAt: "", ...run,
      })),
    }),
  };
}

test("factory sidebar combines online hosts and isolates failed, filtered and reconnecting feeds", () => {
  const hosts = ["h", "remote"].map(serverId => ({ serverId, status: "online" as const }));
  const local = factoryFrame("h", [{}]);
  const remote = factoryFrame("remote", [{ status: "needs_input" }]);
  const feeds = new Map<string, import("../factory/store").FactoryHostFeed>([["h", local], ["remote", remote]]);
  const all = model.buildFactoryActivity(feeds, hosts);
  assert.deepEqual([...all.taskKeys], ['["h","shared"]', '["remote","shared"]']);
  assert.deepEqual([...all.runningKeys], ['["h","worker"]']);
  assert.deepEqual([...all.pending], [['["remote","shared"]', { kind: "factory", label: "待确认" }]]);
  assert.deepEqual([...all.agentPending.keys()], ['["remote","shared","a"]']);
  const onlyRemote = model.buildFactoryActivity(feeds, hosts, ["remote"]);
  assert.deepEqual([...onlyRemote.taskKeys], ['["remote","shared"]']);
  assert.equal(onlyRemote.runningKeys.size, 0);
  assert.deepEqual(model.buildFactoryActivity(feeds, [{ serverId: "h", status: "offline" }, hosts[1]]), onlyRemote);
  for (const patch of [{ error: "stale" }, { connectionState: "reconnecting" as const }]) {
    feeds.set("h", { ...local, ...patch });
    assert.deepEqual(model.buildFactoryActivity(feeds, hosts), onlyRemote);
  }
});

function hostClient(rpc = async (_contract: unknown, _input: unknown) => ({ ok: true })) {
  const streams: { push(value: unknown): void; close(): void; releases: number }[] = [];
  const client = {
    rpc,
    paseo: { hosts: { list: async () => ({ self: { serverId: "h" } }) } },
    subscribe(_contract: unknown, _input: unknown, push: (value: unknown) => void, options: { onClosed(event: object): void }) {
      const stream = { push, close: () => options.onClosed({}), releases: 0 };
      streams.push(stream);
      return { ready: Promise.resolve(), release: async () => { stream.releases++; } };
    },
  } as unknown as import("@getpaseo/plugin/client").PluginClientContext;
  return { client, streams };
}

test("the sidebar lifecycle registers and releases its installation's secret watch", async () => {
  const { client, streams } = hostClient();
  const stop = pendingStore.connectSidebarPending(client);
  try {
    await Promise.resolve();
    streams[1].push({ agents: [{ agentId: "active", count: 0, hasPending: true }] });
    assert.deepEqual(secretStore.secretHosts.read().get("h"), new Set(["active"]));
  } finally {
    stop();
  }
  assert.equal(secretStore.secretHosts.read().size, 0);
  assert.deepEqual(streams.map(stream => stream.releases), [1, 1]);
});

test("secret subscriptions use installation identity, clear on disconnect and ignore stale frames", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const hosts = ["h", "remote"].map(serverId => ({ serverId, status: "online" as const }));
  const frame = (hasPending: boolean, count = 0) => ({ agents: [{ agentId: "same", count, hasPending }] });
  const clients = hosts.map(({ serverId }) => {
    const { client, streams } = hostClient();
    const paseo = { hosts: { list: async () => ({ self: { serverId } }) } } as unknown as typeof client.paseo;
    const stop = secretStore.connectSidebarSecrets({ subscribe: client.subscribe, paseo });
    t.after(stop);
    return { streams, stop };
  });
  await Promise.resolve();
  const [a, b] = clients;
  const read = (filter?: string[]) => secretStore.collectSecrets(secretStore.secretHosts.read(), hosts, filter);
  a.streams[0].push(frame(true));
  b.streams[0].push(frame(false, 1));
  assert.deepEqual(read(), new Map([["h", new Set(["same"])]]));
  assert.equal(read(["remote"]).size, 0);
  b.streams[0].push(frame(true, 1));
  a.streams[0].push({ agents: [] });
  assert.deepEqual([...read().keys()], ["remote"]);
  b.streams[0].close();
  assert.equal(read().size, 0);
  assert.equal(b.streams[0].releases, 1);
  t.mock.timers.tick(501);
  await Promise.resolve();
  b.streams[1].push(frame(true));
  b.streams[0].push(frame(false));
  assert.deepEqual([...read().keys()], ["remote"]);
  b.streams[1].push(frame(false, 1));
  assert.equal(read().size, 0);
  b.stop();
  b.stop();
  assert.equal(b.streams[1].releases, 1);
  b.streams[1].push(frame(true));
  assert.equal(read().size, 0);
});

test("secret requests on a running Bot or active descendant recover without changing the cached row", () => {
  const groups = chatGroups("bot", 1, { status: "running" });
  const child = { parentId: "bot", waiting: false, updatedAt: "today" };
  const children = new Map([["child", child], ["leaf", { ...child, parentId: "child" }]]);
  const hosts = new Map([["h", { upstream: new Map(), sessions: new Map(), children }]]);
  const read = (id: string) => upstream.upstreamSections(upstream.mergeUpstreamConversations(
    groups, hosts, undefined, new Map([["h", new Set([id])]])), null, []);
  for (const id of ["bot", "child", "leaf"]) {
    const row = read(id).unread[0];
    assert.deepEqual([row.ref.id, row.indicator, row.statusLabel, row.running], ["bot", "needs_input", "凭据待确认", false]);
  }
  children.delete("child");
  assert.equal(read("leaf").running[0].ref.id, "bot");
  assert.equal(read("").unread.length, 0);
});

test("pending decisions route identical turns to the selected host and roll back isolated RPC errors", async t => {
  const hosts = ["h", "remote"].map(serverId => ({ serverId, status: "online" as const }));
  const calls: unknown[] = [];
  const decision = { kind: "decision", agentId: "a", workspaceId: "shared", turnId: "t" };
  for (const { serverId } of hosts) {
    const { client, streams } = hostClient(async (_contract, input) => {
      calls.push([serverId, input]);
      if (serverId === "h") throw new Error("failed");
      return { ok: true };
    });
    t.after(pendingStore.connectSidebarPending(client));
    streams[0].push({ hostId: serverId, decisions: [decision] });
  }
  const read = (filter?: string[]) => pendingStore.collectDecisions(pendingStore.pendingHosts.read(), hosts, filter);
  const [local, remote] = read();
  assert.deepEqual(read(["remote"]), [remote]);
  assert.deepEqual(read().map(d => d.hostId), ["h", "remote"]);
  assert.equal(upstream.upstreamSections(chatGroups("a", 1), null, read()).pending[0].decision, local);
  await Promise.all([pendingStore.ignorePending(remote), pendingStore.ignorePending(remote)]);
  assert.deepEqual(read(), [local]);
  const failed = pendingStore.ignorePending(local);
  assert.deepEqual(read(), []);
  await assert.rejects(failed, /failed/);
  assert.deepEqual(read(), [local]);
  assert.deepEqual(calls, ["remote", "h"].map(host => [host, { agentId: "a", turnId: "t" }]));
});

test("upstream factory badges and search match the exact host, workspace and agent, including closed chats", () => {
  const hosts = ["h", "other"].map(serverId => ({ serverId, status: "online" as const }));
  const groups = [...chatGroups("a", 1, { status: "closed" }), ...chatGroups("sibling", 2)];
  const conversations = upstream.mergeUpstreamConversations(groups);
  type Run = Partial<import("../../shared/factory").FactoryRun>;
  const cases: [Run, string][] = [
    [{ status: "needs_input" }, "待确认"],
    [{ status: "ready", phase: "review" }, "待验收"],
    [{ status: "interrupted" }, "待介入"],
    [{ status: "ready", phase: "review", preview: failedPreview }, "预览失败"],
    [{ status: "ready", phase: "review", prNumber: 42 }, "待核对交付"],
    [{ events: [{ id: "p", phase: "build", slot: "builder", at: "2026-12-21", kind: "permission_waiting", detail: "" }] }, "需要授权"],
  ];
  for (const [run, label] of cases) {
    const feeds = new Map([["h", factoryFrame("h", [run])]]);
    const factory = model.buildFactoryActivity(feeds, hosts, undefined, undefined, conversations);
    assert.equal(factory.taskKeys.size + factory.pending.size, 0);
    const read = (terms: string[]) => upstream.upstreamSections(conversations, null, [], undefined, terms, undefined, factory);
    assert.deepEqual(read([]).recent.map(r => r.ref.id), ["sibling"]);
    const rows = read(["待处理", label]);
    assert.deepEqual(rows.pending.map(r => r.ref.id), ["a"]);
    assert.deepEqual(rows.pending[0].pending, { kind: "factory", label });
    assert.equal(rows.pending[0].decision, undefined);
  }
  const mismatches: Run[] = [{ originWorkspaceId: "another" }, { originAgentId: null },
    { archivedAt: "2026-12-29" }, { status: "done", phase: "done" }];
  for (const mismatch of mismatches) {
    const feeds = new Map([["h", factoryFrame("h", [{ status: "needs_input", ...mismatch }])],
      ["other", factoryFrame("other", [{ status: "needs_input" }])]]);
    const factory = model.buildFactoryActivity(feeds, hosts);
    assert.equal(upstream.upstreamSections(groups, null, [], undefined, [], undefined, factory).recent.length, 2);
  }
});

test("factory chats honor unread, running and decisions, then mix with ordinary task rows in activity order", () => {
  const groups = [...chatGroups("sleep", 1, { status: "closed" }), ...chatGroups("idle", 3),
    ...chatGroups("busy", 4, { status: "running" }), ...chatGroups("alert", 5, { requiresAttention: true }),
    ...chatGroups("choice", 6)];
  const conversations = upstream.mergeUpstreamConversations(groups);
  const frame = factoryFrame("h", [
    ...["sleep", "idle"].map(id => ({ id, originAgentId: id })),
    ...["busy", "choice", "alert"].map(id => ({ id, originAgentId: id, status: "needs_input" as const })),
    { id: "ordinary", originAgentId: "ordinary" },
  ]);
  const factory = model.buildFactoryActivity(new Map([["h", frame]]), [{ serverId: "h", status: "online" }],
    undefined, undefined, conversations);
  assert.deepEqual([...factory.taskKeys], ['["h","shared"]']);
  assert.equal(factory.pending.size, 0);
  const decisions = ["choice", "busy"].map(agentId => ({
    hostId: "h", kind: "decision" as const, workspaceId: "shared", turnId: "t", agentId,
  }));
  const rows = upstream.upstreamSections(conversations, null, decisions, undefined, [], undefined, factory);
  assert.deepEqual(rows.unread.map(r => r.ref.id), ["alert"]);
  assert.deepEqual(rows.running.map(r => r.ref.id), ["busy"]);
  assert.deepEqual(rows.pending.map(r => r.pending), [decisions[0]]);
  assert.equal(rows.recent.length, 0);
  assert.deepEqual(rows.factoryTask.map(r => r.ref.id), ["idle", "sleep"]);
  const ws = { ...rows.factoryTask[0], lastPromptAt: new Date(2026, 1, 2).toISOString() };
  const key = upstream.activityGroup("factoryTask", rows.factoryTask, ws);
  const ref = { kind: "workspace" as const, key: '["h","shared"]', hostId: "h", id: "shared" };
  assert.deepEqual(upstream.mergeActivity("factoryTask", rows.factoryTask, [{ key, title: null, color: null, items: [ref] }]),
    [rows.factoryTask[0], ref, rows.factoryTask[1]]);
});

test("host registries release subscriptions and reject stale frames across reconnect and disposal", t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  for (const [connect, registry, frame] of [
    [factoryStore.connectFactoryStore, factoryStore.factoryHosts, (id: string) => factoryFrame(id, [{}]).snapshot],
    [pendingStore.connectSidebarPending, pendingStore.pendingHosts, (id: string) => ({ hostId: id, decisions: [] })],
  ] as const) {
    const a = hostClient(), b = hostClient();
    const stopA = connect(a.client), stopB = connect(b.client);
    t.after(stopA);
    t.after(stopB);
    a.streams[0].push(frame("a"));
    b.streams[0].push(frame("b"));
    assert.deepEqual([...registry.read().keys()], ["a", "b"]);
    a.streams[0].close();
    assert.deepEqual([...registry.read().keys()], ["b"]);
    assert.equal(a.streams[0].releases, 1);
    t.mock.timers.tick(501);
    a.streams[1].push(frame("a"));
    const fresh = registry.read();
    a.streams[0].push(frame("stale"));
    a.streams[0].close();
    assert.equal(registry.read(), fresh);
    assert.deepEqual([...fresh.keys()], ["a", "b"]);
    stopA();
    stopA();
    assert.equal(a.streams[1].releases, 1);
    a.streams[1].push(frame("a"));
    assert.deepEqual([...registry.read().keys()], ["b"]);
    b.streams[0].close();
    stopB();
    t.mock.timers.tick(60_000);
    assert.equal(registry.read().size, 0);
    assert.equal(b.streams[0].releases, 1);
    assert.equal(b.streams.length, 1);
    assert.equal(a.streams.length, 2);
  }
});

test("replacing a factory host preserves the replacement and shares the local panel subscription", t => {
  const original = hostClient(), replacement = hostClient();
  const panel = factoryStore.installationStore(original.client);
  const closePanel = panel.subscribe(() => {});
  const stop = factoryStore.connectFactoryStore(original.client);
  const remove = factoryStore.connectFactoryStore(replacement.client);
  t.after(closePanel);
  t.after(stop);
  t.after(remove);
  assert.equal(original.streams.length, 1);
  const frame = factoryFrame("h", [{}]).snapshot;
  original.streams[0].push(frame);
  replacement.streams[0].push(factoryFrame("h", [{ status: "needs_input" }]).snapshot);
  original.streams[0].push(frame);
  stop();
  assert.equal(factoryStore.factoryHosts.read().get("h")?.snapshot?.runs[0].status, "needs_input");
  assert.equal(panel.read().runs[0].status, "running");
  assert.equal(original.streams[0].releases, 0);
  closePanel();
  assert.equal(original.streams[0].releases, 1);
  remove();
  assert.equal(factoryStore.factoryHosts.read().size, 0);
});
