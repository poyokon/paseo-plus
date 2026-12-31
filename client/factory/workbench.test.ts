import assert from "node:assert/strict";
import { registerLocalTs } from "../../test-support/local-ts.mjs";
import { test } from "node:test";
import { setImmediate as yieldToEventLoop } from "node:timers/promises";
import type { PluginProjectSnapshot } from "@getpaseo/plugin";
import type {
  FactoryCheckRun,
  FactoryDiff,
  FactoryProfileInfo,
  FactoryRun,
  FactorySessionDetail,
  FactorySettings,
  FactorySlot,
  FactorySnapshot,
} from "../../shared/factory";

const loader = registerLocalTs();
const factoryEvidence = await import("../../shared/factory-evidence");
const visual = await import("../../shared/design-visual");
const bots = await import("../../shared/bots");
const inbox = await import("../../shared/design-inbox");
const columns = await import("../bots/columns");
const sharedFactory = await import("../../shared/factory");
const sharedOutline = await import("../../shared/outline");
const factoryModel = await import("./model");
const factoryHostRegistry = await import("./host-registry");
const factoryStore = await import("./store");
const botModel = await import("../bots/model");
const uiTokens = await import("../ui/tokens");
const componentRenderer = await import("../../test-support/component-renderer");
loader.deregister();

const compileTsx = (path: string) => componentRenderer.compileTsx(path, import.meta.url);
const { isVNode, createTestRenderer, collectText, findAll } = componentRenderer;
type VNode = import("../../test-support/component-renderer").VNode;

const loadPrimitives = compileTsx("../ui/primitives.tsx");
const loadSettingsPage = compileTsx("../ui/settings-page.tsx");
const loadSessionDetail = compileTsx("./session-detail.tsx");
const loadDispatchHistory = compileTsx("./dispatch-history.tsx");
const loadPlanDisclosure = compileTsx("./plan-disclosure.tsx");
const loadArtifactBench = compileTsx("./artifact-bench.tsx");
const loadStartModal = compileTsx("./start-modal.tsx");
const loadSettings = compileTsx("./settings.tsx");
const loadVisual = compileTsx("../design-inbox/visual.tsx");
const loadProjectEditor = compileTsx("../design-inbox/project-rule.tsx");
const loadLearningLayout = compileTsx("../design-inbox/layout.tsx");
const loadLibrary = compileTsx("../design-inbox/library.tsx");
const loadCases = compileTsx("../design-inbox/cases.ts");
const loadSample = compileTsx("../design-inbox/sample.tsx");
const loadReading = compileTsx("../design-inbox/reading.tsx");
const loadPreferences = compileTsx("../design-inbox/preferences.tsx");
const loadDiscover = compileTsx("../design-inbox/discover.tsx");
const loadInbox = compileTsx("../design-inbox/screen.tsx");
const loadSurface = compileTsx("../bots/BotsSurface.tsx");
const loadScreen = compileTsx("./screen.tsx");
const loadConversationSample = compileTsx("./conversation-sample.tsx");
const loadPanel = compileTsx("./panel.tsx");
const loadBadge = compileTsx("./workspace-badge.tsx");
const loadClientEntry = compileTsx("../../index.client.tsx");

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

function findPressableByText(tree: unknown, textMatch: string | RegExp): VNode {
  const matches = findAll(tree, (vnode) => {
    if (vnode.type !== "Pressable") return false;
    const text = collectText(vnode);
    const label = typeof vnode.props.accessibilityLabel === "string" ? vnode.props.accessibilityLabel : "";
    const combined = `${text} ${label}`;
    return typeof textMatch === "string" ? combined.includes(textMatch) : textMatch.test(combined);
  });
  assert.ok(matches.length > 0, `Expected Pressable matching ${String(textMatch)}, got tree text: ${collectText(tree).slice(0, 500)}`);
  return matches[0]!;
}

function findInputByLabel(tree: unknown, accessibilityLabel: string): VNode {
  const matches = findAll(
    tree,
    (vnode) => vnode.type === "TextInput" && vnode.props.accessibilityLabel === accessibilityLabel,
  );
  assert.ok(matches.length > 0, `Expected TextInput with accessibilityLabel="${accessibilityLabel}"`);
  return matches[0]!;
}

function makeCheckRun(overrides: Partial<FactoryCheckRun> = {}): FactoryCheckRun {
  return {
    id: "chk-1",
    command: "npm run check",
    kind: "test",
    exitCode: 0,
    passed: 24,
    failed: 0,
    skipped: 0,
    durationMs: 1850,
    summary: "24 passed",
    logUrl: "http://127.0.0.1:43120/logs/chk-1.txt",
    at: "2026-12-16T15:00:00.000Z",
    source: "local-host",
    ...overrides,
  };
}

function makeRun(id: string, overrides: Partial<FactoryRun> = {}): FactoryRun {
  return sharedFactory.FactoryRunSchema.parse({
    id,
    revision: 3,
    projectId: "proj-alpha",
    projectName: "paseo-plus",
    workspaceId: `ws-${id}`,
    workspaceName: `factory-${id}`,
    cwd: `/tmp/worktrees/${id}`,
    branch: `factory/${id}`,
    baseSha: "abc12345def67890",
    title: `任务 ${id}`,
    requirement: `需求描述 ${id}`,
    phase: "prepare",
    status: "needs_input",
    executionKind: "git-code",
    worktreeIsolated: true,
    leadAgentId: `lead-${id}`,
    confirmedConstraints: [],
    planNote: null,
    plan: {
      summary: "实现三阶段软件工厂工作台，保留完整语义且不截断任何选项说明",
      executionKind: "git-code",
      impact: "影响 2 个核心模块",
      riskLevel: "low",
      steps: ["补充共享契约", "接入宿主实跑检查", "构建极简双栏聚焦视图"],
      acceptance: ["支持双确认流程", "npm run check 全部通过"],
      commands: ["npm run check"],
      affectedAreas: ["client/factory", "server/factory"],
      questions: [
        {
          id: "q-scope",
          prompt: "是否默认开启交付后清理临时 Worktree 目录？",
          options: ["默认开启并在交付后自动清理临时目录", "保持关闭以便人工保留分支现场"],
          recommended: "默认开启并在交付后自动清理临时目录",
          tradeoff: "自动清理节省磁盘，保留目录方便事后排障",
        },
      ],
    },
    planAnswers: {},
    build: null,
    checkRuns: [],
    preview: null,
    review: null,
    reworkRound: 0,
    maxRework: 2,
    activeSlot: null,
    activeAgentId: null,
    lastError: null,
    delivery: null,
    events: [
      {
        id: "ev-1",
        at: "2026-12-16T15:00:00.000Z",
        phase: "prepare",
        slot: "planner",
        kind: "plan_submitted",
        detail: "已提交结构化方案",
      },
    ],
    createdAt: "2026-12-16T14:50:00.000Z",
    updatedAt: "2026-12-16T15:00:00.000Z",
    completedAt: null,
    ...overrides,
  });
}

function makeProfiles(): FactoryProfileInfo[] {
  return [
    {
      id: "prof-planner",
      name: "架构规划师",
      provider: "openai",
      model: "gpt-5.4",
      modeId: null,
      thinkingOptionId: "high",
      notes: null,
    },
    {
      id: "prof-builder",
      name: "主程开发",
      provider: "anthropic",
      model: "claude-sonnet-4",
      modeId: null,
      thinkingOptionId: null,
      notes: null,
    },
    {
      id: "prof-reviewer",
      name: "独立复核官",
      provider: "google",
      model: "gemini-2.5-pro",
      modeId: null,
      thinkingOptionId: null,
      notes: null,
    },
  ];
}

type MockProject = {
  id: string;
  hostId: string;
  displayName: string;
  rootPath: string;
  kind: "git" | "directory";
};

function makeProject(project: MockProject): PluginProjectSnapshot & { id: string } {
  return {
    id: project.id,
    ref: { id: project.id, hostId: project.hostId, key: `${project.hostId}:${project.id}` },
    hostId: project.hostId,
    displayName: project.displayName,
    rootPath: project.rootPath,
    kind: project.kind,
    iconRevision: 1,
  } as unknown as PluginProjectSnapshot & { id: string };
}

type MockEnvOptions = {
  visualRpc?: (name: string, input: unknown) => Promise<unknown>;
  conversationSample?: true;
  runs?: FactoryRun[];
  batchCleanup?: boolean;
  profiles?: FactoryProfileInfo[];
  slotBindings?: Record<FactorySlot, string | null>;
  settings?: Partial<FactorySettings>;
  projects?: MockProject[];
  diff?: FactoryDiff;
  diffError?: string | null;
  controlRun?: () => Promise<FactoryRun>;
  sessionDetails?: Record<string, FactorySessionDetail>;
  liveAgents?: Record<string, Record<string, unknown>>;
  clockNowMs?: number;
};

function createWorkbenchHarness(options: MockEnvOptions = {}) {
  const renderer = createTestRenderer();
  const calls = {
    startRun: [] as unknown[],
    approvePlan: [] as unknown[],
    revisePlan: [] as unknown[],
    acceptRun: [] as unknown[],
    requestChanges: [] as unknown[],
    discardRun: [] as unknown[],
    controlRun: [] as unknown[],
    syncPrStatus: [] as unknown[],
    syncRemoteHead: [] as unknown[],
    closeExternalPr: [] as unknown[],
    runChecks: [] as unknown[],
    deleteRuns: [] as unknown[],
    discardRuns: [] as unknown[],
    archiveRuns: [] as unknown[],
    getDiff: [] as unknown[],
    getSessionDetail: [] as unknown[],
    probeDocker: [] as unknown[],
    deployStaging: [] as unknown[],
    openExternalUrl: [] as string[],
    openAgent: [] as unknown[],
    openWorkspace: [] as unknown[],
    openPanel: [] as { runId?: string }[],
    settingsSave: [] as { values: FactorySettings; revision: number }[],
    copied: [] as string[],
    toasts: [] as string[],
  };

  let currentSettings: FactorySettings = sharedFactory.FactorySettingsSchema.parse(options.settings ?? {});
  let settingsRevision = 4;
  let currentProjects: (PluginProjectSnapshot & { id: string })[] = (
    options.projects ?? [
      {
        id: "proj-alpha",
        hostId: "host-1",
        displayName: "paseo-plus",
        rootPath: "/workspace/paseo-plus",
        kind: "git",
      },
      {
        id: "proj-dir",
        hostId: "host-1",
        displayName: "notes-folder",
        rootPath: "/workspace/notes-folder",
        kind: "directory",
      },
    ]
  ).map(makeProject);

  const feedState = {
    runs: options.runs ?? [],
    profiles: options.profiles ?? makeProfiles(),
    slotBindings: options.slotBindings ?? {
      planner: "prof-planner",
      builder: "prof-builder",
      reviewer: "prof-reviewer",
    },
    settings: currentSettings,
    connectionState: "connected" as "connecting" | "connected" | "reconnecting" | "error",
    error: null as string | null,
    actionError: null as string | null,
    starting: false,
    busyRunIds: new Set<string>(),
  };

  let diffErrorMessage: string | null = options.diffError ?? null;
  let currentClockMs = options.clockNowMs ?? Date.parse("2026-12-16T15:01:00.000Z");

  const diffResponse: FactoryDiff = options.diff ?? {
    branch: "factory/run-1",
    baseSha: "abc12345",
    stat: "2 files changed, 18 insertions(+), 4 deletions(-)",
    files: [
      { path: "server/factory/service.ts", status: "A", insertions: 15, deletions: 0 },
      { path: "index.server.ts", status: "M", insertions: 3, deletions: 4 },
    ],
    patch: "+export function registerFactory() {}",
    truncated: false,
  };

  const feed = {
    get snapshot(): FactorySnapshot {
      return {
        conversationSample: options.conversationSample,
        runs: feedState.runs,
        profiles: feedState.profiles,
        slotBindings: feedState.slotBindings,
        settings: feedState.settings,
      };
    },
    get runs() {
      return feedState.runs;
    },
    get profiles() {
      return feedState.profiles;
    },
    get slotBindings() {
      return feedState.slotBindings;
    },
    get settings() {
      return feedState.settings;
    },
    get connectionState() {
      return feedState.connectionState;
    },
    get error() {
      return feedState.error;
    },
    get actionError() {
      return feedState.actionError;
    },
    get starting() {
      return feedState.starting;
    },
    get busyRunIds() {
      return feedState.busyRunIds;
    },
    isRunBusy: (runId: string) => feedState.busyRunIds.has(runId),
    async startRun(input: unknown) {
      calls.startRun.push(input);
      const created = makeRun("created-1", {
        projectId: (input as { projectId: string }).projectId,
        requirement: (input as { requirement: string }).requirement,
        title: (input as { title?: string }).title ?? "新建任务",
        phase: "prepare",
        status: "running",
        plan: null,
        activeSlot: "planner",
      });
      feedState.runs = [created, ...feedState.runs];
      return created;
    },
    async approvePlan(input: unknown) {
      calls.approvePlan.push(input);
      return makeRun((input as { runId: string }).runId, { phase: "build", status: "running", activeSlot: "builder" });
    },
    async revisePlan(input: unknown) {
      calls.revisePlan.push(input);
      return makeRun((input as { runId: string }).runId, { phase: "prepare", status: "running", activeSlot: "planner" });
    },
    async acceptRun(input: unknown) {
      calls.acceptRun.push(input);
      return makeRun((input as { runId: string }).runId, { phase: "done", status: "done" });
    },
    async requestChanges(input: unknown) {
      calls.requestChanges.push(input);
      return makeRun((input as { runId: string }).runId, { phase: "build", status: "running", activeSlot: "builder" });
    },
    async discardRun(input: unknown) {
      calls.discardRun.push(input);
      return makeRun((input as { runId: string }).runId, { phase: "canceled", status: "canceled" });
    },
    async controlRun(input: unknown) {
      calls.controlRun.push(input);
      if (options.controlRun) return options.controlRun();
      return makeRun((input as { runId: string }).runId);
    },
    async syncPrStatus(input: unknown) {
      calls.syncPrStatus.push(input);
      const id = (input as { runId: string }).runId;
      return { run: makeRun(id), changed: false, summary: "PR 当前为开放状态" };
    },
    async syncRemoteHead(input: unknown) {
      calls.syncRemoteHead.push(input);
      return makeRun((input as { runId: string }).runId, { status: "ready", lastError: null });
    },
    async closeExternalPr(input: unknown) {
      calls.closeExternalPr.push(input);
      const outcome = (input as { outcome: "merged" | "closed" }).outcome;
      return makeRun((input as { runId: string }).runId, outcome === "merged"
        ? { phase: "done", status: "done" }
        : { phase: "canceled", status: "canceled" });
    },
    async runChecks(input: unknown) {
      calls.runChecks.push(input);
      return { run: makeRun((input as { runId: string }).runId), checkRun: makeCheckRun() };
    },
    async inspectRunWorktrees(runIds: string[]) {
      return runIds.map((runId) => runId === "dirty"
        ? { runId, worktreeStatus: "dirty", dirtyFileCount: 2 }
        : { runId, worktreeStatus: "clean" });
    },
    async discardRuns(input: { runIds: string[] }) {
      calls.discardRuns.push(input);
      return { discardedIds: ["clean"], skippedIds: ["changed"], skipped: [{ runId: "changed", reason: "dirty_worktree" }] };
    },
    async deleteRuns(input: unknown) {
      calls.deleteRuns.push(input);
      return { deletedIds: options.batchCleanup ? ["delete"] : [], skippedIds: [] };
    },
    async archiveRuns(input: { runIds: string[]; archived?: boolean }) {
      calls.archiveRuns.push(input);
      const archived = input.archived ?? true;
      const nowIso = "2026-12-17T08:00:00.000Z";
      const updated = (options.runs ?? [])
        .filter((item) => input.runIds.includes(item.id))
        .map((item) => ({
          ...item,
          revision: item.revision + 1,
          archivedAt: archived ? nowIso : null,
          updatedAt: nowIso,
        }));
      return { runs: updated, archivedIds: updated.map((item) => item.id), skippedIds: [] };
    },
    async getDiff(input: unknown) {
      calls.getDiff.push(input);
      if (diffErrorMessage) throw new Error(diffErrorMessage);
      return diffResponse;
    },
    async getSessionDetail(input: { runId: string; agentId: string; limit?: number }) {
      calls.getSessionDetail.push(input);
      const hit = options.sessionDetails?.[input.agentId];
      if (hit) return hit;
      return sharedFactory.FactorySessionDetailSchema.parse({
        runId: input.runId,
        agentId: input.agentId,
        stats: {},
        entries: [],
      });
    },
    async probeDocker(env: { id: string; mode: "local" | "ssh"; sshHost: string }) {
      calls.probeDocker.push(env);
      return {
        ok: true,
        envId: env.id,
        mode: env.mode,
        target: env.mode === "local" ? "local-docker" : env.sshHost,
        dockerVersion: "27.4.0",
        composeVersion: "2.30.1",
        durationMs: 85,
        message: "连通成功 · Docker 27.4.0 · Compose 2.30.1",
        checkedAt: "2026-12-17T04:00:00.000Z",
      };
    },
    async deployStaging(input: { runId: string; stagingEnvId?: string }) {
      calls.deployStaging.push(input);
      const deployment = {
        status: "ready" as const,
        source: "remote-docker" as const,
        url: "https://staging.example.com",
        note: "Staging 已发布就绪",
        updatedAt: "2026-12-17T04:10:00.000Z",
      };
      return { run: makeRun(input.runId, { stagingDeployment: deployment }), deployment };
    },
    async refresh() {
      return feed.snapshot;
    },
    openOverview() {},
    clearActionError() {
      feedState.actionError = null;
    },
  };

  const ModalContent = (props: Record<string, unknown>) => ({ type: "ModalContent", props, key: null });
  const ModalStub = Object.assign(
    ({ open, title, children }: { open: boolean; title?: string; children?: unknown }) => {
      const childList = Array.isArray(children) ? children : [children];
      const leaked = childList.filter((item) => isVNode(item) && item.type !== ModalContent);
      if (leaked.length > 0) {
        throw new Error(`Modal "${title ?? ""}" must wrap children inside <Modal.Content>`);
      }
      return open ? { type: "Modal", props: { title, children }, key: null } : null;
    },
    {
      Content: ModalContent,
    },
  );

  const clientUi = {
    async copyText(value: string) { calls.copied.push(value); },
    Icon: (props: Record<string, unknown>) => ({ type: "Icon", props, key: null }),
    Modal: ModalStub,
    ScrollView: (props: Record<string, unknown>) => ({ type: "ScrollView", props, key: null }),
    SidebarRow: (props: Record<string, unknown>) => ({ type: "SidebarRow", props, key: null }),
    TextInput: (props: Record<string, unknown>) => ({ type: "TextInput", props, key: null }),
    WorkspaceRowBadge: (props: Record<string, unknown>) => ({ type: "WorkspaceRowBadge", props, key: null }),
    SettingsCard: (props: Record<string, unknown>) => ({ type: "SettingsCard", props, key: null }),
    SettingsSection: (props: Record<string, unknown>) => ({ type: "SettingsSection", props, key: null }),
    SettingsSelect: (props: Record<string, unknown>) => ({ type: "SettingsSelect", props, key: null }),
    SettingsSwitch: (props: Record<string, unknown>) => ({ type: "SettingsSwitch", props, key: null }),
    useToast: () => ({
      show(message: string) {
        calls.toasts.push(message);
      },
      error(message: string) {
        calls.toasts.push(`ERROR:${message}`);
      },
    }),
  };

  const reactNative = {
    Image: "Image",
    Switch: "Switch",
    Platform: { select: (map: Record<string, unknown>) => map.default ?? map.ios ?? "monospace" },
    Pressable: (props: Record<string, unknown>) => ({ type: "Pressable", props, key: null }),
    Text: (props: Record<string, unknown>) => ({ type: "Text", props, key: null }),
    View: (props: Record<string, unknown>) => ({ type: "View", props, key: null }),
  };

  const pluginClient = {
    openExternalUrl: async (url: string) => {
      calls.openExternalUrl.push(url);
    },
    useProjects: (query?: { where?: (p: PluginProjectSnapshot) => boolean }) => {
      const list = query?.where ? currentProjects.filter(query.where) : currentProjects;
      return list.map((project) => ({ id: project.id, hostId: project.hostId, key: `${project.hostId}:${project.id}` }));
    },
    useProject: (ref: { id: string } | null) =>
      ref ? currentProjects.find((project) => project.id === ref.id) ?? null : null,
    useAgent: (ref: string | { id: string } | null) => {
      const id = typeof ref === "string" ? ref : ref?.id ?? "";
      return options.liveAgents?.[id] ?? null;
    },
    useHosts: () => [],
    useWorkspace: () => ({ id: "ws-1", projectId: "proj-alpha", name: "ws-1" }),
    useWorkspaceLayout: () => ({
      open() {},
      tabs: [],
    }),
    useSettings: () => ({
      status: "ready" as const,
      values: currentSettings,
      revision: settingsRevision,
      saveError: null,
      async save(values: FactorySettings, revision: number) {
        calls.settingsSave.push({ values, revision });
        currentSettings = values;
        feedState.settings = values;
        settingsRevision += 1;
        return true;
      },
      async reload() {},
      async reset() {
        return true;
      },
    }),
    useRpc: () => async () => ({
      status: "ready" as const,
      values: currentSettings,
      revision: settingsRevision,
    }),
  };

  const storeStub = {
    factorySettingsRpc: { read: "settings.read", write: "settings.write" },
    openFactoryPanel: (_layout: unknown, runId?: string) => {
      calls.openPanel.push({ runId });
    },
    factoryPanelRunId: () => null,
    disconnectedFactoryStore: factoryStore.disconnectedFactoryStore,
    FactoryStoreProvider: ({ children }: { children: unknown }) => children,
    useFactoryFeed: () => feed,
    useFactoryStore: () => null,
    useFactoryHosts: () => new Map(),
    useWorkspaceFactoryRun: (workspaceId: string) =>
      factoryModel.pickWorkspaceRun(feedState.runs, workspaceId),
    useFactoryClock: () => currentClockMs,
    useFactorySessionDetail: (runId: string, agentId: string) => {
      const detail = options.sessionDetails?.[agentId] ?? null;
      return {
        detail,
        loading: false,
        error: detail?.error ?? null,
        refresh: async () => {
          calls.getSessionDetail.push({ runId, agentId });
        },
      };
    },
  };

  const baseModules: Record<string, unknown> = {
    "react": renderer.react,
    "react/jsx-runtime": renderer.reactRuntime,
    "react-native": reactNative,
    "@getpaseo/plugin/client": pluginClient,
    "@getpaseo/plugin/client/ui": clientUi,
    "../../shared/factory": sharedFactory,
    "../../shared/factory-evidence": factoryEvidence,
    "../bots/model": botModel,
    "../insights/projects": { useVisibleProjects: pluginClient.useProjects },
    "../ui/tokens": uiTokens,
    "./tokens": uiTokens,
    "./model": factoryModel,
    "./host-registry": factoryHostRegistry,
    "./store": storeStub,
  };

  function loadMod(fn: (exports: Record<string, unknown>, require: (id: string) => unknown) => unknown, extra: Record<string, unknown> = {}) {
    const exp: Record<string, unknown> = {};
    const mods = { ...baseModules, ...extra };
    fn(exp, (id: string) => {
      if (id in mods) return mods[id];
      throw new Error(`Unexpected module require in workbench.test.ts: ${id}`);
    });
    return exp;
  }

  const primitivesMod = loadMod(loadPrimitives);
  baseModules["../ui/primitives"] = primitivesMod;
  baseModules["./primitives"] = primitivesMod;

  const settingsPageMod = loadMod(loadSettingsPage);
  baseModules["../ui/settings-page"] = settingsPageMod;

  baseModules["./dispatch-history"] = loadMod(loadDispatchHistory);
  const sessionDetailMod = loadMod(loadSessionDetail);
  baseModules["./session-detail"] = sessionDetailMod;

  baseModules["./plan-disclosure"] = loadMod(loadPlanDisclosure);
  const artifactBenchMod = loadMod(loadArtifactBench);
  baseModules["./artifact-bench"] = artifactBenchMod;

  const startModalMod = loadMod(loadStartModal);
  baseModules["./start-modal"] = startModalMod;

  const settingsMod = loadMod(loadSettings);
  baseModules["./settings"] = settingsMod;

  let sample: FactoryRun | undefined;
  baseModules["./conversation-sample"] = loadMod(loadConversationSample, {
    "./store": {
      conversationSampleStore: (run: FactoryRun) => { sample = run; },
      FactoryStoreProvider: ({ children }: { children: unknown }) => children,
    },
    "./conversation-card": {
      ConversationCard: ({ runId, agentId, workspaceId }: Record<string, string>) => {
        assert.equal(sample?.id, runId);
        assert.equal(sample?.originAgentId, agentId);
        assert.equal(sample?.originWorkspaceId, workspaceId);
        assert.equal(sample?.status, "ready");
        assert.equal(sample?.plan?.items?.filter(item => item.state === "verified").length, 4);
        assert.deepEqual(sample?.diffStats?.files.map(file => file.path), sample?.build?.changedFiles);
        assert.equal(sample?.diffStats?.insertions, 182);
        assert.equal(sample?.diffStats?.deletions, 23);
        return sample?.title;
      },
    },
  });
  const inboxFeed = {
    state: { status: "live" } as { status: string; error?: Error },
    push: (_snapshot: unknown) => {},
    calls: [] as { name: string; input: unknown }[],
  };
  const editorMod = loadMod(loadProjectEditor, { "../../shared/design-visual": visual });
  const visualMod = loadMod(loadVisual, {
    "@getpaseo/plugin/client": {
      ...pluginClient,
      useRpc: ({ name }: { name: string }) => (input: unknown) => options.visualRpc?.(name, input),
    },
    "./project-rule": editorMod, "../../shared/design-visual": visual, "../../shared/bots": bots, "../bots/Composer": {},
  });
  const learningModules: Record<string, unknown> = {
    "./cases": loadMod(loadCases), "./art": { hero: "hero", covers: Array.from({ length: 7 }, (_, i) => "cover-" + i) },
    "./layout": loadMod(loadLearningLayout, { "../bots/columns": columns }),
    "../../shared/design-visual": visual,
    "@getpaseo/plugin/client": { ...pluginClient, useRpc: ({ name }: { name: string }) => async (input: unknown) =>
      options.visualRpc?.(name, input) ?? (name === visual.favorites.name || name === visual.preferences.name ? [] : { projects: [], materials: [] }) },
  };
  learningModules["./sample"] = loadMod(loadSample, learningModules);
  learningModules["./reading"] = loadMod(loadReading, learningModules);
  learningModules["./preferences"] = loadMod(loadPreferences, learningModules);
  learningModules["./discover"] = loadMod(loadDiscover, learningModules);
  learningModules["./library"] = loadMod(loadLibrary, learningModules);
  const inboxMod = loadMod(loadInbox, {
    ...learningModules,
    "./visual": visualMod,
    "../../shared/design-inbox": inbox,
    "../bots/columns": columns,
    "../bots/BotsSurface": loadMod(loadSurface, { "./native": { nativeTokens: () => ({}) } }),
    "@getpaseo/plugin/client": {
      ...pluginClient,
      useSubscription: (_contract: unknown, _params: unknown, push: typeof inboxFeed.push) => {
        inboxFeed.push = push;
        return inboxFeed.state;
      },
      useRpc: ({ name }: { name: string }) => async (input: unknown) => { inboxFeed.calls.push({ name, input }); },
    },
  });
  baseModules["../design-inbox/screen"] = inboxMod;
  const screenMod = loadMod(loadScreen);
  const panelMod = loadMod(loadPanel);
  const badgeMod = loadMod(loadBadge);

  return {
    renderer,
    calls,
    feedState,
    setProjects(next: MockProject[]) {
      currentProjects = next.map(makeProject);
    },
    setSettings(next: Partial<FactorySettings>) {
      currentSettings = sharedFactory.FactorySettingsSchema.parse({ ...currentSettings, ...next });
      feedState.settings = currentSettings;
    },
    setDiffError(message: string | null) {
      diffErrorMessage = message;
    },
    setClockNowMs(nowMs: number) {
      currentClockMs = nowMs;
    },
    cleanupRefs(tree: unknown) {
      for (const vnode of findAll(tree, (node) => typeof node.props.ref === "function")) {
        (vnode.props.ref as (el: unknown) => void)(null);
      }
    },
    screenMod,
    inboxMod,
    visualMod,
    editorMod,
    inboxFeed,
    sessionDetailMod,
    startModalMod,
    artifactBenchMod,
    settingsMod,
    panelMod,
    badgeMod,
    screenProps: (overrides: Record<string, unknown> = {}) => ({
      theme: baseTheme,
      layout: { compact: false },
      host: { id: "host-1" },
      params: {},
      navigation: {
        openAgent: (arg: unknown) => calls.openAgent.push(arg),
        openWorkspace: (arg: unknown) => calls.openWorkspace.push(arg),
      },
      ...overrides,
    }),
  };
}

test("Only Preview opens the isolated conversation sample and returns to the original list", () => {
  for (const conversationSample of [undefined, true] as const) {
    const h = createWorkbenchHarness({ conversationSample });
    const render = () => h.renderer.render({
      type: h.screenMod.FactoryScreen as (props: Record<string, unknown>) => unknown,
      key: null, props: h.screenProps(),
    });
    const tree = render();
    assert.equal(collectText(tree).includes("会话卡片示例"), Boolean(conversationSample));
    if (!conversationSample) continue;
    (findPressableByText(tree, "会话卡片示例").props.onPress as () => void)();
    const card = render();
    assert.match(collectText(card), /图书馆 MVP/);
    (findPressableByText(card, "返回工厂").props.onPress as () => void)();
    assert.doesNotMatch(collectText(render()), /图书馆 MVP/);
  }
});

test("Start modal allows both Git and non-Git directory projects with on-demand worktree notice and disappearance guard", async () => {
  const h = createWorkbenchHarness();
  const { FactoryStartModal, projectMatchesPickerQuery, resolvePickerProjectSelection } = h.startModalMod as {
    FactoryStartModal: (props: Record<string, unknown>) => unknown;
    projectMatchesPickerQuery: (p: { displayName: string; rootPath: string }, q: string) => boolean;
    resolvePickerProjectSelection: (id: string | null, ids: readonly string[]) => { resolvedProjectId: string | null; invalidated: boolean };
  };

  assert.equal(projectMatchesPickerQuery({ displayName: "paseo-plus", rootPath: "/repo/paseo-plus" }, "paseo plus"), true);
  assert.equal(projectMatchesPickerQuery({ displayName: "paseo-plus", rootPath: "/repo/paseo-plus" }, "other"), false);
  assert.deepEqual(resolvePickerProjectSelection(null, ["proj-only"]), { resolvedProjectId: "proj-only", invalidated: false });
  assert.deepEqual(resolvePickerProjectSelection("proj-gone", ["proj-alpha"]), { resolvedProjectId: null, invalidated: true });

  const startedRuns: FactoryRun[] = [];
  let modalOpen = true;
  const renderModal = () =>
    h.renderer.render({
      type: FactoryStartModal,
      key: null,
      props: {
        theme: baseTheme,
        hostId: "host-1",
        open: modalOpen,
        onOpenChange: (next: boolean) => {
          modalOpen = next;
        },
        onStarted: (run: FactoryRun) => startedRuns.push(run),
      },
    });

  let tree = renderModal();
  const initialText = collectText(tree);
  assert.ok(initialText.includes("先只读调查"));
  assert.ok(initialText.includes("选择项目"));
  assert.ok(initialText.includes("想做什么"));
  assert.ok(initialText.includes("paseo-plus"));
  assert.ok(initialText.includes("notes-folder"));

  const nonGitRow = findPressableByText(tree, "notes-folder");
  (nonGitRow.props.onPress as () => void)();
  tree = renderModal();
  assert.ok(!collectText(tree).includes("不是 Git 仓库，无法创建"), "Non-Git directory projects must be allowed");
  const nonGitReqInput = findInputByLabel(tree, "任务需求");
  (nonGitReqInput.props.onChangeText as (v: string) => void)("梳理本地日志并输出巡检报告");
  tree = renderModal();
  const submitNonGit = findPressableByText(tree, "开始调查");
  assert.equal(Boolean(submitNonGit.props.disabled), false);
  await (submitNonGit.props.onPress as () => Promise<void>)();
  assert.equal(h.calls.startRun.length, 1);
  assert.deepEqual(h.calls.startRun[0], {
    projectId: "proj-dir",
    title: undefined,
    requirement: "梳理本地日志并输出巡检报告",
    baseBranch: undefined,
    executionKindHint: "ops-local",
    autopilot: false,
    autoMergePr: false,
  });
  assert.equal(startedRuns.length, 1);
  assert.equal(modalOpen, false);

  modalOpen = true;
  tree = renderModal();
  const gitRow = findPressableByText(tree, "paseo-plus");
  (gitRow.props.onPress as () => void)();
  tree = renderModal();

  h.setProjects([
    {
      id: "proj-other",
      hostId: "host-1",
      displayName: "other-repo",
      rootPath: "/workspace/other-repo",
      kind: "git",
    },
  ]);
  tree = renderModal();
  assert.ok(collectText(tree).includes("之前选中的项目已不在列表中"));

  const otherRow = findPressableByText(tree, "other-repo");
  (otherRow.props.onPress as () => void)();
  tree = renderModal();

  const reqInput = findInputByLabel(tree, "任务需求");
  (reqInput.props.onChangeText as (v: string) => void)("  新增极简聚焦看板  ");
  const titleInput = findInputByLabel(tree, "任务标题");
  (titleInput.props.onChangeText as (v: string) => void)("工厂工作台");
  const branchInput = findInputByLabel(tree, "基线分支");
  (branchInput.props.onChangeText as (v: string) => void)("main");
  tree = renderModal();

  const submitBtn = findPressableByText(tree, "开始调查");
  assert.equal(Boolean(submitBtn.props.disabled), false);
  await (submitBtn.props.onPress as () => Promise<void>)();

  assert.equal(h.calls.startRun.length, 2);
  assert.deepEqual(h.calls.startRun[1], {
    projectId: "proj-other",
    title: "工厂工作台",
    requirement: "新增极简聚焦看板",
    baseBranch: "main",
    executionKindHint: undefined,
    autopilot: true,
    autoMergePr: false,
    stopAt: "preview",
  });
  assert.equal(startedRuns.length, 2);
  assert.equal(modalOpen, false);
});

test("Start modal defaults to preview stopAt, gates PR/merge authorization with settings, and resets on manual mode fallback", async () => {
  const h = createWorkbenchHarness({ settings: { autoMergePr: true } });
  const {
    FactoryStartModal,
    DEFAULT_FACTORY_START_STOP_AT,
    resolveStartDeliveryPayload,
    describeStartDeliveryPolicy,
  } = h.startModalMod as {
    FactoryStartModal: (props: Record<string, unknown>) => unknown;
    DEFAULT_FACTORY_START_STOP_AT: "preview" | "pr" | "merge";
    resolveStartDeliveryPayload: (input: {
      isGit: boolean;
      autopilot: boolean;
      stopAt: "preview" | "pr" | "merge";
      settingsAutoMergePr: boolean;
    }) => {
      executionKindHint?: "ops-local";
      autopilot: boolean;
      autoMergePr: boolean;
      stopAt?: "preview" | "pr" | "merge";
    };
    describeStartDeliveryPolicy: (input: {
      isNonGitOnly: boolean;
      autopilot: boolean;
      stopAt: "preview" | "pr" | "merge";
      settingsAutoMergePr: boolean;
    }) => { tone: "muted" | "info" | "warning"; message: string };
  };

  assert.equal(DEFAULT_FACTORY_START_STOP_AT, "preview");

  // Pure helper matrix: non-Git, manual, preview, pr, merge (allowed/disallowed), invalid fallback
  const nonGitPayload = resolveStartDeliveryPayload({
    isGit: false,
    autopilot: true,
    stopAt: "merge",
    settingsAutoMergePr: true,
  });
  assert.deepEqual(nonGitPayload, {
    executionKindHint: "ops-local",
    autopilot: false,
    autoMergePr: false,
  });
  assert.equal("stopAt" in nonGitPayload, false);

  const manualPayload = resolveStartDeliveryPayload({
    isGit: true,
    autopilot: false,
    stopAt: "merge",
    settingsAutoMergePr: true,
  });
  assert.deepEqual(manualPayload, {
    executionKindHint: undefined,
    autopilot: false,
    autoMergePr: false,
  });
  assert.equal("stopAt" in manualPayload, false);

  assert.deepEqual(
    resolveStartDeliveryPayload({ isGit: true, autopilot: true, stopAt: "preview", settingsAutoMergePr: true }),
    { executionKindHint: undefined, autopilot: true, stopAt: "preview", autoMergePr: false },
  );
  assert.deepEqual(
    resolveStartDeliveryPayload({ isGit: true, autopilot: true, stopAt: "pr", settingsAutoMergePr: true }),
    { executionKindHint: undefined, autopilot: true, stopAt: "pr", autoMergePr: false },
  );
  assert.deepEqual(
    resolveStartDeliveryPayload({ isGit: true, autopilot: true, stopAt: "merge", settingsAutoMergePr: true }),
    { executionKindHint: undefined, autopilot: true, stopAt: "merge", autoMergePr: true },
  );
  assert.deepEqual(
    resolveStartDeliveryPayload({ isGit: true, autopilot: true, stopAt: "merge", settingsAutoMergePr: false }),
    { executionKindHint: undefined, autopilot: true, stopAt: "merge", autoMergePr: false },
  );
  assert.deepEqual(
    resolveStartDeliveryPayload({
      isGit: true,
      autopilot: true,
      stopAt: "invalid" as "preview",
      settingsAutoMergePr: true,
    }),
    { executionKindHint: undefined, autopilot: true, stopAt: "preview", autoMergePr: false },
  );

  for (const notice of [
    describeStartDeliveryPolicy({ isNonGitOnly: true, autopilot: true, stopAt: "preview", settingsAutoMergePr: true }),
    describeStartDeliveryPolicy({ isNonGitOnly: false, autopilot: false, stopAt: "preview", settingsAutoMergePr: true }),
    describeStartDeliveryPolicy({ isNonGitOnly: false, autopilot: true, stopAt: "preview", settingsAutoMergePr: true }),
    describeStartDeliveryPolicy({ isNonGitOnly: false, autopilot: true, stopAt: "pr", settingsAutoMergePr: true }),
    describeStartDeliveryPolicy({ isNonGitOnly: false, autopilot: true, stopAt: "merge", settingsAutoMergePr: true }),
    describeStartDeliveryPolicy({ isNonGitOnly: false, autopilot: true, stopAt: "merge", settingsAutoMergePr: false }),
  ]) {
    assert.ok(notice.message.includes("不包含发布与部署"), `Expected release exclusion notice, got: ${notice.message}`);
  }

  let modalOpen = true;
  const renderModal = () =>
    h.renderer.render({
      type: FactoryStartModal,
      key: null,
      props: {
        theme: baseTheme,
        hostId: "host-1",
        open: modalOpen,
        onOpenChange: (next: boolean) => {
          modalOpen = next;
        },
        onStarted: () => {},
      },
    });

  // 1. Default Git submission stops at preview with autoMergePr=false and no bypass flags
  let tree = renderModal();
  (findPressableByText(tree, "paseo-plus").props.onPress as () => void)();
  tree = renderModal();
  (findInputByLabel(tree, "任务需求").props.onChangeText as (v: string) => void)("验证停止边界矩阵");
  tree = renderModal();
  const previewText = collectText(tree);
  assert.ok(previewText.includes("预览后停住（默认）"));
  assert.ok(previewText.includes("默认预览止步"));
  assert.ok(previewText.includes("不包含发布与部署"));

  await (findPressableByText(tree, "开始调查").props.onPress as () => Promise<void>)();
  assert.equal(h.calls.startRun.length, 1);
  const previewCall = h.calls.startRun[0] as Record<string, unknown>;
  sharedFactory.factoryStartRunRpc.input.parse(previewCall);
  assert.equal(previewCall.autopilot, true);
  assert.equal(previewCall.stopAt, "preview");
  assert.equal(previewCall.autoMergePr, false);
  assert.equal("skipPlanConfirm" in previewCall, false);
  assert.equal("approvedPlan" in previewCall, false);

  // 2. Reopen -> PR tier explicitly authorizes push/PR only (autoMergePr stays false)
  modalOpen = true;
  tree = renderModal();
  (findPressableByText(tree, "创建 PR 后停住").props.onPress as () => void)();
  tree = renderModal();
  const prText = collectText(tree);
  assert.ok(prText.includes("已明确授权（PR 档）"));
  assert.ok(prText.includes("不包含发布与部署"));
  await (findPressableByText(tree, "开始调查").props.onPress as () => Promise<void>)();
  assert.equal(h.calls.startRun.length, 2);
  const prCall = h.calls.startRun[1] as Record<string, unknown>;
  sharedFactory.factoryStartRunRpc.input.parse(prCall);
  assert.equal(prCall.autopilot, true);
  assert.equal(prCall.stopAt, "pr");
  assert.equal(prCall.autoMergePr, false);

  // 3. Reopen -> Merge tier with settings.autoMergePr=true sets stopAt="merge", autoMergePr=true
  modalOpen = true;
  tree = renderModal();
  (findPressableByText(tree, "自动合并并清理").props.onPress as () => void)();
  tree = renderModal();
  const mergeAllowedText = collectText(tree);
  assert.ok(mergeAllowedText.includes("已明确授权（合并档）"));
  assert.ok(mergeAllowedText.includes("不包含发布与部署"));
  await (findPressableByText(tree, "开始调查").props.onPress as () => Promise<void>)();
  assert.equal(h.calls.startRun.length, 3);
  const mergeAllowedCall = h.calls.startRun[2] as Record<string, unknown>;
  sharedFactory.factoryStartRunRpc.input.parse(mergeAllowedCall);
  assert.equal(mergeAllowedCall.autopilot, true);
  assert.equal(mergeAllowedCall.stopAt, "merge");
  assert.equal(mergeAllowedCall.autoMergePr, true);

  // 4. Reopen -> Manual mode hides stopAt, omits stopAt in payload, and resets stopAt to preview on return
  modalOpen = true;
  tree = renderModal();
  (findPressableByText(tree, "手动模式").props.onPress as () => void)();
  tree = renderModal();
  const manualText = collectText(tree);
  assert.ok(!manualText.includes("创建 PR 后停住"));
  assert.ok(!manualText.includes("自动合并并清理"));
  assert.ok(manualText.includes("手动模式："));
  assert.ok(manualText.includes("不包含发布与部署"));
  await (findPressableByText(tree, "开始调查").props.onPress as () => Promise<void>)();
  assert.equal(h.calls.startRun.length, 4);
  const manualCall = h.calls.startRun[3] as Record<string, unknown>;
  sharedFactory.factoryStartRunRpc.input.parse(manualCall);
  assert.equal(manualCall.autopilot, false);
  assert.equal(manualCall.autoMergePr, false);
  assert.equal("stopAt" in manualCall, false);

  // Return to autopilot must safely reset stopAt back to "preview" instead of keeping previous "merge"
  modalOpen = true;
  tree = renderModal();
  (findPressableByText(tree, "自动流水线").props.onPress as () => void)();
  tree = renderModal();
  assert.ok(collectText(tree).includes("默认预览止步"));
  await (findPressableByText(tree, "开始调查").props.onPress as () => Promise<void>)();
  assert.equal(h.calls.startRun.length, 5);
  const resetPreviewCall = h.calls.startRun[4] as Record<string, unknown>;
  sharedFactory.factoryStartRunRpc.input.parse(resetPreviewCall);
  assert.equal(resetPreviewCall.autopilot, true);
  assert.equal(resetPreviewCall.stopAt, "preview");
  assert.equal(resetPreviewCall.autoMergePr, false);

  // 5. Non-Git only selection disables Git delivery controls and omits stopAt
  modalOpen = true;
  tree = renderModal();
  (findPressableByText(tree, "paseo-plus").props.onPress as () => void)();
  tree = renderModal();
  (findPressableByText(tree, "notes-folder").props.onPress as () => void)();
  tree = renderModal();
  assert.ok(collectText(tree).includes("当前仅选中非 Git 本地目录"));
  assert.equal(findPressableByText(tree, "自动流水线").props.disabled, true);
  await (findPressableByText(tree, "开始调查").props.onPress as () => Promise<void>)();
  assert.equal(h.calls.startRun.length, 6);
  const nonGitCall = h.calls.startRun[5] as Record<string, unknown>;
  sharedFactory.factoryStartRunRpc.input.parse(nonGitCall);
  assert.equal(nonGitCall.executionKindHint, "ops-local");
  assert.equal(nonGitCall.autopilot, false);
  assert.equal(nonGitCall.autoMergePr, false);
  assert.equal("stopAt" in nonGitCall, false);

  // 6. Merge tier when host settings disallow autoMergePr must show warning and force autoMergePr=false
  const hDisabled = createWorkbenchHarness({ settings: { autoMergePr: false } });
  const { FactoryStartModal: StartModalDisabled } = hDisabled.startModalMod as {
    FactoryStartModal: (props: Record<string, unknown>) => unknown;
  };
  const renderDisabledModal = () =>
    hDisabled.renderer.render({
      type: StartModalDisabled,
      key: null,
      props: {
        theme: baseTheme,
        hostId: "host-1",
        open: true,
        onOpenChange: () => {},
        onStarted: () => {},
      },
    });
  let disabledTree = renderDisabledModal();
  (findPressableByText(disabledTree, "paseo-plus").props.onPress as () => void)();
  disabledTree = renderDisabledModal();
  (findInputByLabel(disabledTree, "任务需求").props.onChangeText as (v: string) => void)("主机关闭自动合并验证");
  (findPressableByText(disabledTree, "自动合并并清理").props.onPress as () => void)();
  disabledTree = renderDisabledModal();
  const disabledText = collectText(disabledTree);
  assert.ok(disabledText.includes("当前主机设置已关闭「自动合并 PR」"));
  assert.ok(disabledText.includes("autoMergePr=false"));
  assert.ok(disabledText.includes("不包含发布与部署"));
  await (findPressableByText(disabledTree, "开始调查").props.onPress as () => Promise<void>)();
  assert.equal(hDisabled.calls.startRun.length, 1);
  const mergeDeniedCall = hDisabled.calls.startRun[0] as Record<string, unknown>;
  sharedFactory.factoryStartRunRpc.input.parse(mergeDeniedCall);
  assert.equal(mergeDeniedCall.autopilot, true);
  assert.equal(mergeDeniedCall.stopAt, "merge");
  assert.equal(mergeDeniedCall.autoMergePr, false);
});

test("Artifact Bench question strip enforces zero fake pre-selection, immediate start, visible plan summary, destructive undo, and chat link", async () => {
  const stage1Run = makeRun("run-plan", {
    revision: 5,
    phase: "prepare",
    status: "needs_input",
    activeAgentId: null,
    leadAgentId: "lead-plan-1",
    confirmedConstraints: ["不改动已有公共 API 签名"],
  });
  const h = createWorkbenchHarness({ runs: [stage1Run] });
  const { FactoryRunDetailShell } = h.artifactBenchMod as {
    FactoryRunDetailShell: (props: Record<string, unknown>) => unknown;
  };
  const openedAgents: string[] = [];

  const renderBench = () =>
    h.renderer.render({
      type: FactoryRunDetailShell,
      key: null,
      props: {
        theme: baseTheme,
        run: stage1Run,
        readOnly: false,
        onOpenAgent: (agentId: string) => openedAgents.push(agentId),
      },
    });

  let tree = renderBench();
  const benchText = collectText(tree);
  assert.match(benchText, /确认方案.*流水线进度/s);
  assert.ok(benchText.includes("需要回复 1 个问题"));
  assert.ok(benchText.includes("默认开启并在交付后自动清理临时目录 · 推荐"));
  assert.ok(benchText.includes("保持关闭以便人工保留分支现场"));
  assert.ok(benchText.includes("选推荐项"));
  assert.doesNotMatch(benchText, /技术详情|AI 说明与记录/);
  assert.match(benchText, /方案摘要.*实现三阶段软件工厂工作台.*已确认约束.*不改动已有公共 API 签名/s);

  (findPressableByText(tree, "对话").props.onPress as () => void)();
  assert.deepEqual(openedAgents, ["lead-plan-1"]);

  const approveDisabled = findPressableByText(tree, "请先选完 1 题");
  assert.equal(approveDisabled.props.disabled, true, "Zero fake pre-selection: start must stay disabled until user selects");

  (findPressableByText(tree, "选推荐项").props.onPress as () => void)();
  tree = renderBench();

  const approveReady = findPressableByText(tree, "开始执行");
  assert.equal(Boolean(approveReady.props.disabled), false);
  await (approveReady.props.onPress as () => Promise<void>)();
  tree = renderBench();
  assert.equal(h.calls.approvePlan.length, 1, "Positive start must execute IMMEDIATELY with zero Coyote delay");
  assert.deepEqual(h.calls.approvePlan[0], {
    runId: "run-plan",
    expectedRevision: 5,
    answers: { "q-scope": "默认开启并在交付后自动清理临时目录" },
  });
  assert.ok(collectText(tree).includes("✓ 已开始执行"));

  const firstRootRef = findAll(tree, (vnode) => typeof vnode.props.ref === "function")[0]?.props.ref;
  assert.equal(typeof firstRootRef, "function");

  (findPressableByText(tree, "更多").props.onPress as () => void)();
  tree = renderBench();
  (findPressableByText(tree, "丢弃").props.onPress as () => void)();
  tree = renderBench();
  const secondRootRef = findAll(tree, (vnode) => typeof vnode.props.ref === "function")[0]?.props.ref;
  assert.equal(secondRootRef, firstRootRef, "Destructive Coyote Time bindRootRef must remain referentially stable across re-renders");
  assert.equal(h.calls.discardRun.length, 0, "Destructive discard must enter Coyote Time grace window");
  assert.ok(collectText(tree).includes("3.5 秒内可撤销"));

  (findPressableByText(tree, "撤销").props.onPress as () => void)();
  tree = renderBench();
  assert.equal(h.calls.discardRun.length, 0);
  assert.ok(collectText(tree).includes("✓ 已撤销"));

  assert.match(collectText(tree), /不改动已有公共 API 签名/);
  (findPressableByText(tree, "查看规划").props.onPress as () => void)();
  assert.match(collectText(renderBench()), /实现三阶段软件工厂工作台，保留完整语义且不截断任何选项说明/);

  h.cleanupRefs(tree);
});

test("Vibe Kanban renders 3 zero-paragraph columns, opens full width with optional rail, and preserves selection across live updates", async () => {
  const stage2Run = makeRun("run-build", {
    title: "正在编码任务",
    phase: "build",
    status: "running",
    activeSlot: "builder",
    activeAgentId: "agent-builder-1",
    reworkRound: 1,
    maxRework: 2,
    updatedAt: "2026-12-16T15:00:00.000Z",
    diffStats: {
      fileCount: 3,
      insertions: 84,
      deletions: 12,
      files: [{ path: "client/factory/screen.tsx", status: "M", insertions: 84, deletions: 12 }],
    },
    checkRuns: [makeCheckRun({ id: "chk-live", command: "npm run typecheck", exitCode: 0, passed: 12 })],
  });
  const otherRun = makeRun("run-other", {
    title: "另一个任务",
    phase: "build",
    status: "running",
    activeSlot: "reviewer",
    updatedAt: "2026-12-16T15:00:30.000Z",
  });

  const h = createWorkbenchHarness({
    runs: [otherRun, stage2Run],
    clockNowMs: Date.parse("2026-12-16T15:01:00.000Z"),
  });
  const { FactoryScreen, isDualPaneWorkbench } = h.screenMod as {
    FactoryScreen: (props: Record<string, unknown>) => unknown;
    isDualPaneWorkbench: (compact: boolean, width: number) => boolean;
  };

  assert.equal(isDualPaneWorkbench(false, 840), true);
  assert.equal(isDualPaneWorkbench(false, 839), false);
  assert.equal(isDualPaneWorkbench(true, 1280), false);

  const renderScreen = () =>
    h.renderer.render({
      type: FactoryScreen,
      key: null,
      props: h.screenProps(),
    });

  let tree = renderScreen();
  const rootView = findAll(tree, (vnode) => vnode.type === "View" && typeof vnode.props.onLayout === "function")[0]!;
  (rootView.props.onLayout as (ev: { nativeEvent: { layout: { width: number } } }) => void)({
    nativeEvent: { layout: { width: 1200 } },
  });
  tree = renderScreen();

  const initialSplitText = collectText(tree);
  assert.ok(!initialSplitText.includes("模型分配"), "Closed settings modal must never leak onto main screen");
  assert.ok(!initialSplitText.includes("习惯与清理"), "Closed settings modal must never leak onto main screen");
  assert.ok(initialSplitText.includes("工作台"));
  assert.ok(initialSplitText.includes("看板"));

  (findPressableByText(tree, "看板").props.onPress as () => void)();
  tree = renderScreen();

  const boardText = collectText(tree);
  assert.ok(boardText.includes("进行中"));
  assert.ok(boardText.includes("待处理"));
  assert.ok(boardText.includes("已结束"));
  assert.doesNotMatch(boardText, /3f|\+84|-12|12 ✓|PR #|已有 PR，待核对/);
  assert.ok(!boardText.includes("实现三阶段软件工厂工作台"), "Kanban cards must have zero prose paragraphs");

  const buildCard = findPressableByText(tree, "正在编码任务");
  (buildCard.props.onPress as () => void)();
  tree = renderScreen();
  let text = collectText(tree);
  assert.ok(text.includes("正在修改"));
  assert.doesNotMatch(text, /现在无需操作|请留意任务进展/);
  assert.doesNotMatch(text, /npm run typecheck|client\/factory\/screen\.tsx|另一个任务/);
  assert.match(text, /返回看板.*展开任务列表.*流水线进度/s);
  function press(label: string) {
    (findPressableByText(tree, label).props.onPress as () => void)();
    tree = renderScreen();
  }
  press("返回看板");
  assert.match(collectText(tree), /另一个任务/);
  press("正在编码任务");
  press("复核与检查");
  assert.match(collectText(tree), /npm run typecheck/);
  press("展开任务列表");
  assert.match(collectText(tree), /折叠任务列表.*另一个任务.*npm run typecheck/s);
  press("折叠任务列表");
  assert.doesNotMatch(collectText(tree), /另一个任务/);
  press("改动与预览");
  assert.match(collectText(tree), /client\/factory\/screen\.tsx/);

  h.feedState.runs = [
    makeRun("run-other", {
      title: "另一个任务",
      phase: "review",
      status: "ready",
      revision: 9,
      updatedAt: "2026-12-16T15:05:00.000Z",
    }),
    makeRun("run-build", {
      title: "正在编码任务",
      phase: "build",
      status: "running",
      activeSlot: "reviewer",
      activeAgentId: "agent-reviewer-1",
      reworkRound: 1,
      maxRework: 2,
      revision: 6,
      updatedAt: "2026-12-16T15:00:00.000Z",
    }),
  ];
  h.setClockNowMs(Date.parse("2026-12-16T15:05:00.000Z"));
  tree = renderScreen();
  text = collectText(tree);
  assert.ok(text.includes("正在复核结果"));
  assert.ok(text.includes("对话"));

  press("回主管对话");
  assert.deepEqual(h.calls.openAgent, [{ agentId: "lead-run-build", serverId: "host-1" }]);
  await (findPressableByText(tree, "暂停").props.onPress as () => Promise<void>)();
  assert.deepEqual(h.calls.controlRun, [
    { runId: "run-build", expectedRevision: 6, action: "pause" },
  ]);
});

test("Artifact Bench reports the actual result after clicking continue", async () => {
  const held = makeRun("run-held", {
    phase: "build",
    status: "interrupted",
    revision: 6,
    lastError: "中断对账保留（dirty_worktree）：工作树存在未提交改动",
  });
  const ready = makeRun(held.id, {
    phase: "review", status: "ready", revision: 7, prNumber: 58,
  });
  for (const returned of [held, ready]) {
    const h = createWorkbenchHarness({ runs: [held], controlRun: async () => returned });
    const { FactoryRunDetailShell } = h.artifactBenchMod as {
      FactoryRunDetailShell: (props: Record<string, unknown>) => unknown;
    };
    const renderBench = (run: FactoryRun, readOnly = false) => h.renderer.render({
      type: FactoryRunDetailShell,
      key: run.id,
      props: { theme: baseTheme, run, readOnly, onOpenAgent() {} },
    });
    const readOnlyTree = renderBench(held, true);
    assert.match(collectText(readOnlyTree), /只读模式/);
    const disabled = findPressableByText(readOnlyTree, "保留改动继续");
    assert.equal(disabled.props.disabled, true);
    (disabled.props.onPress as () => void)();
    const tree = renderBench(held);
    const press = findPressableByText(tree, "保留改动继续").props.onPress as () => void;
    press();
    press();
    assert.match(collectText(renderBench(held)), /正在等待主机回执/);
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(h.calls.controlRun, [{ runId: held.id, expectedRevision: 6, action: "resume", preserveChanges: true }]);
    const feedback = collectText(renderBench(returned));
    assert.doesNotMatch(feedback, /✓ 已继续/);
    if (returned === held) {
      assert.match(collectText(tree), /工作树存在未提交改动/);
      assert.match(h.calls.toasts.join("\n"), /ERROR:恢复未生效.*先核对.*保留改动继续/s);
    } else {
      assert.deepEqual(h.calls.toasts, []);
      assert.match(feedback, /已找到 PR #58，等待验收/);
    }
  }
});

test("Artifact Bench renders independent tabs, clickable file diff with Graceful Degradation, adaptive delivery, blocked override, Vacuously True guard, and empty check history", async () => {
  const readyRun = makeRun("run-accept", {
    revision: 8,
    phase: "review",
    status: "ready",
    activeAgentId: null,
    leadAgentId: "lead-review-1",
    diffStats: {
      fileCount: 2,
      insertions: 64,
      deletions: 8,
      files: [
        { path: "server/factory/service.ts", status: "M", insertions: 50, deletions: 8 },
        { path: "index.server.ts", status: "M", insertions: 14, deletions: 0 },
      ],
    },
    build: {
      summary: "已完成核心实现与测试",
      changedFiles: ["server/factory/service.ts", "index.server.ts"],
      commitSha: "deadbeef1234",
      at: "2026-12-16T15:10:00.000Z",
    },
    checkRuns: [makeCheckRun({ id: "chk-ok", command: "npm run check", exitCode: 0, passed: 42, failed: 0 })],
    preview: {
      status: "ready",
      source: "local-host",
      url: "http://127.0.0.1:4173",
      note: "本地开发服务已就绪",
      updatedAt: "2026-12-16T15:11:00.000Z",
    },
    review: {
      verdict: "approved",
      summary: "独立复核通过，无 P0/P1 阻断项。",
      blockers: [],
      advisories: ["补充窄屏空态文案微调"],
      unverified: [],
      commitSha: "deadbeef1234",
      at: "2026-12-16T15:12:00.000Z",
    },
  });

  const h = createWorkbenchHarness({
    runs: [readyRun],
    diffError: "git diff failed: lock file busy",
  });
  const { FactoryRunDetailShell } = h.artifactBenchMod as {
    FactoryRunDetailShell: (props: Record<string, unknown>) => unknown;
  };
  const openedAgents: string[] = [];

  let currentRun = readyRun;
  const renderBench = () =>
    h.renderer.render({
      type: FactoryRunDetailShell,
      key: currentRun.id,
      props: {
        theme: baseTheme,
        run: currentRun,
        readOnly: false,
        onOpenAgent: (agentId: string) => openedAgents.push(agentId),
      },
    });

  let tree = renderBench();
  assert.match(collectText(tree), /采纳交付.*已完成核心实现与测试/s);
  assert.doesNotMatch(collectText(tree), /server\/factory\/service.ts|npm run check/);
  const go = (label: string) => {
    (findPressableByText(tree, label).props.onPress as () => void)();
    tree = renderBench();
  };
  go("改动与预览");
  const readyText = collectText(tree);
  assert.ok(readyText.replace(/\s+/g, "").includes("2文件"));
  assert.ok(readyText.replace(/\s+/g, "").includes("+64"));
  assert.ok(readyText.replace(/\s+/g, "").includes("-8"));
  assert.match(readyText, /Preview 实时预览/);
  assert.ok(readyText.includes("打开 ↗"));
  assert.ok(readyText.replace(/\s+/g, "").includes("变更文件（2）"));
  assert.ok(readyText.includes("server/factory/service.ts"));
  go("回主管对话");
  assert.deepEqual(openedAgents, ["lead-review-1"]);

  await (findPressableByText(tree, "打开 ↗").props.onPress as () => Promise<void>)();
  go("复核与检查");
  const reviewText = collectText(tree);
  assert.match(reviewText, /42\s*✓/);
  assert.ok(reviewText.includes("npm run check"));
  assert.ok(reviewText.includes("独立复核通过，无 P0/P1 阻断项。"), "Review summary must be directly visible for transparent acceptance");
  assert.ok(reviewText.includes("补充窄屏空态文案微调"), "Review advisories must be visible before delivery");
  await (findPressableByText(tree, "日志 ↗").props.onPress as () => Promise<void>)();

  assert.deepEqual(h.calls.openExternalUrl, [
    "http://127.0.0.1:4173/",
    "http://127.0.0.1:43120/logs/chk-1.txt",
  ]);

  await (findPressableByText(tree, "跑检查").props.onPress as () => Promise<void>)();
  assert.deepEqual(h.calls.runChecks, [{ runId: "run-accept", withPreview: true }]);

  go("改动与预览");
  assert.equal(h.calls.getDiff.length, 0);

  (findPressableByText(tree, "server/factory/service.ts").props.onPress as () => void)();
  await Promise.resolve();
  await Promise.resolve();
  tree = renderBench();
  assert.equal(h.calls.getDiff.length, 1);
  assert.ok(collectText(tree).includes("暂无法加载 Diff"));
  assert.doesNotMatch(collectText(tree), /TypeError|is not a function/);

  h.setDiffError(null);
  (findPressableByText(tree, "重试").props.onPress as () => void)();
  await Promise.resolve();
  await Promise.resolve();
  tree = renderBench();
  assert.equal(h.calls.getDiff.length, 2);
  assert.ok(collectText(tree).includes("registerFactory"));

  go("采纳交付");
  assert.deepEqual(h.calls.acceptRun, []);
  assert.ok(collectText(tree).includes("直接合进主分支"));
  assert.ok(collectText(tree).includes("发 PR 给团队看"));
  assert.ok(collectText(tree).includes("先留着分支"));
  go("发 PR 给团队看");
  await (findPressableByText(tree, "确认交付").props.onPress as () => Promise<void>)();
  tree = renderBench();
  assert.equal(h.calls.acceptRun.length, 1, "Positive delivery must execute IMMEDIATELY with zero Coyote delay");
  assert.deepEqual(h.calls.acceptRun[0], {
    runId: "run-accept",
    expectedRevision: 8,
    mode: "push-pr",
    cleanupWorktree: true,
  });
  assert.ok(collectText(tree).includes("✓ 已交付"));
  h.cleanupRefs(tree);

  currentRun = makeRun("run-ops", {
    revision: 4,
    phase: "review",
    status: "ready",
    executionKind: "ops-local",
    worktreeIsolated: false,
    branch: null,
    baseSha: null,
    checkRuns: [makeCheckRun({ id: "chk-ops", command: "curl -I http://127.0.0.1:8080", exitCode: 0 })],
    review: {
      verdict: "approved",
      summary: "已完成环境巡检并整理诊断报告",
      blockers: [],
      advisories: [],
      unverified: [],
      commitSha: null,
      at: "2026-12-16T15:14:00.000Z",
    },
  });
  tree = renderBench();
  go("采纳交付");
  const opsText = collectText(tree);
  assert.match(opsText, /结束任务并保存报告/);
  assert.ok(!opsText.includes("直接合进主分支"));
  assert.ok(!opsText.includes("发 PR 给团队看"));
  await (findPressableByText(tree, "保存报告并结束").props.onPress as () => Promise<void>)();

  tree = renderBench();
  assert.equal(h.calls.acceptRun.length, 2);
  assert.deepEqual(h.calls.acceptRun[1], {
    runId: "run-ops",
    expectedRevision: 4,
    mode: "complete-report",
    cleanupWorktree: false,
  });
  assert.ok(collectText(tree).includes("✓ 已完成"));
  h.cleanupRefs(tree);

  currentRun = makeRun("run-blocked", {
    revision: 7,
    phase: "review",
    status: "ready",
    executionKind: "git-code",
    worktreeIsolated: true,
    reworkRound: 2,
    maxRework: 2,
    checkRuns: [makeCheckRun({ id: "chk-fail", exitCode: 1, passed: 10, failed: 1 })],
    review: {
      verdict: "rework",
      summary: "存在 1 项 P1 阻塞问题尚未修复",
      blockers: ["并发写入时未锁文件"],
      advisories: [],
      unverified: [],
      commitSha: "deadbeef",
      at: "2026-12-16T15:14:30.000Z",
    },
  });
  tree = renderBench();
  assert.match(collectText(tree), /复核与检查\s*●\s*2/);
  go("复核与检查");
  assert.ok(collectText(tree).replace(/\s+/g, "").includes("阻塞项（1）"));
  go("采纳交付");
  assert.ok(collectText(tree).includes("忽略阻塞强制交付"));
  assert.equal(findPressableByText(tree, "确认交付").props.disabled, true, "Blocked git-code run must require explicit risk override");


  const overrideCheckbox = findAll(
    tree,
    (vnode) => vnode.type === "Pressable" && vnode.props.accessibilityRole === "checkbox",
  )[0]!;
  (overrideCheckbox.props.onPress as () => void)();
  tree = renderBench();
  const acceptBlockedBtn = findPressableByText(tree, "确认交付");

  assert.equal(Boolean(acceptBlockedBtn.props.disabled), false);
  await (acceptBlockedBtn.props.onPress as () => Promise<void>)();
  assert.equal(h.calls.acceptRun.length, 3);
  assert.deepEqual(h.calls.acceptRun[2], {
    runId: "run-blocked",
    expectedRevision: 7,
    mode: "merge-local",
    cleanupWorktree: true,
    allowBlockedAccept: true,
  });
  h.cleanupRefs(tree);

  currentRun = makeRun("run-unchecked", {
    revision: 9,
    phase: "review",
    status: "ready",
    checkRuns: [],
    preview: {
      status: "unavailable",
      source: "local-host",
      url: null,
      note: "本项目未配置预览服务",
      updatedAt: "2026-12-16T15:15:00.000Z",
    },
    review: {
      verdict: "approved",
      summary: "改动已复核",
      blockers: [],
      advisories: [],
      unverified: [],
      commitSha: "cafebabe",
      at: "2026-12-16T15:15:00.000Z",
    },
  });
  tree = renderBench();
  go("复核与检查");
  const uncheckedText = collectText(tree);
  assert.ok(uncheckedText.includes("未检查"), "0 checkRuns must never be vacuously ready");
  assert.ok(uncheckedText.includes("0 次运行"));
  assert.ok(!uncheckedText.includes("可验收"));

  (findPressableByText(tree, "更多").props.onPress as () => void)();
  tree = renderBench();
  (findPressableByText(tree, "丢弃").props.onPress as () => void)();
  tree = renderBench();
  assert.equal(h.calls.discardRun.length, 0);
  (findPressableByText(tree, "立即执行").props.onPress as () => void)();
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(h.calls.discardRun.length, 1);
  assert.deepEqual(h.calls.discardRun[0], {
    runId: "run-unchecked",
    expectedRevision: 9,
    cleanupWorktree: true,
  });
  h.cleanupRefs(tree);
});

test("3-slot Settings Screen distinguishes adaptive routing from fixed dual-model indicators, manages Preview and Staging Docker environments, and probes connectivity", async () => {
  const h = createWorkbenchHarness({
    slotBindings: {
      planner: "prof-planner",
      builder: "prof-builder",
      reviewer: "prof-reviewer",
    },
  });
  const { FactorySettingsScreen } = h.settingsMod as {
    FactorySettingsScreen: (props: Record<string, unknown>) => unknown;
  };

  const renderSettings = () =>
    h.renderer.render({
      type: FactorySettingsScreen,
      key: null,
      props: { theme: baseTheme, layout: { compact: false } },
    });

  let tree = renderSettings();
  const selects = findAll(tree, (vnode) => vnode.type === "SettingsSelect");
  assert.equal(selects.length, 5);
  assert.equal(selects[0]!.props.label, "规划 (planner)");
  assert.equal(selects[1]!.props.label, "编码 (builder)");
  assert.equal(selects[2]!.props.label, "独立复核 (reviewer)");
  assert.equal(selects[3]!.props.label, "独立复核并行上限");
  assert.equal(selects[3]!.props.value, "3");
  assert.equal(selects[4]!.props.label, "PR 合并方式");

  const initText = collectText(tree);
  assert.ok(initText.includes("自动交付与收尾"));
  assert.ok(initText.includes("CI 全绿且复核通过后自动合并 PR"));
  assert.ok(initText.includes("合并后删除远程开发分支"));
  assert.ok(initText.includes("完成后释放 Preview 预览容器"));
  assert.ok(
    initText.includes("智能选岗与推理升档") && initText.includes("实际分配见任务调度记录") && !initText.includes("已用不同模型分工"),
    `Dynamic routing must not claim static bindings, got: ${initText}`,
  );
  assert.ok(initText.includes("Preview（实时预览）"));
  assert.ok(initText.includes("Staging（稳定测试）"));
  assert.ok(!initText.includes("设为默认"), "Docker environments must use Preview/Staging roles instead of default toggle");

  (findPressableByText(tree, "新增 Preview").props.onPress as () => void)();
  tree = renderSettings();
  (findInputByLabel(tree, "Docker 环境名称").props.onChangeText as (v: string) => void)("zy-preview");
  (findInputByLabel(tree, "Docker SSH 主机").props.onChangeText as (v: string) => void)("uc-preview");
  tree = renderSettings();

  await (findPressableByText(tree, "测试连通").props.onPress as () => Promise<void>)();
  tree = renderSettings();
  assert.equal(h.calls.probeDocker.length, 1);
  assert.ok(collectText(tree).includes("连通成功 · Docker 27.4.0 · Compose 2.30.1"));

  (findPressableByText(tree, "保存环境").props.onPress as () => void)();
  await new Promise((resolve) => setTimeout(resolve, 10));
  tree = renderSettings();
  assert.equal(h.calls.settingsSave.length, 1);
  assert.equal(h.calls.settingsSave[0]!.values.dockerEnvironments[0]!.role, "preview");
  assert.equal(h.calls.settingsSave[0]!.values.dockerEnvironments[0]!.name, "zy-preview");

  (findPressableByText(tree, "新增 Staging").props.onPress as () => void)();
  tree = renderSettings();
  (findInputByLabel(tree, "Docker 环境名称").props.onChangeText as (v: string) => void)("zy-staging");
  (findInputByLabel(tree, "Docker SSH 主机").props.onChangeText as (v: string) => void)("uc-staging");
  tree = renderSettings();
  (findPressableByText(tree, "保存环境").props.onPress as () => void)();
  await new Promise((resolve) => setTimeout(resolve, 10));
  tree = renderSettings();
  assert.equal(h.calls.settingsSave.length, 2);
  assert.equal(h.calls.settingsSave[1]!.values.dockerEnvironments.length, 2);
  assert.equal(h.calls.settingsSave[1]!.values.dockerEnvironments[1]!.role, "staging");
  assert.equal(h.calls.settingsSave[1]!.values.dockerEnvironments[1]!.name, "zy-staging");

  const reviewerSelect = findAll(tree, (vnode) => vnode.type === "SettingsSelect" && vnode.props.label === "独立复核 (reviewer)")[0]!;
  (reviewerSelect.props.onValueChange as (v: string) => void)("prof-builder");
  await new Promise((resolve) => setTimeout(resolve, 10));

  assert.equal(h.calls.settingsSave.length, 3);
  assert.equal(h.calls.settingsSave[2]!.values.slotProfileIds.reviewer, "prof-builder");

  tree = renderSettings();
  assert.ok(
    collectText(tree).includes("复核不能使用编码岗位"),
    `Expected an independent review warning after binding reviewer=builder, text=${collectText(tree)}`,
  );

  const concurrencySelect = findAll(
    tree,
    (vnode) => vnode.type === "SettingsSelect" && vnode.props.label === "独立复核并行上限",
  )[0]!;
  (concurrencySelect.props.onValueChange as (v: string) => void)("1");
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(h.calls.settingsSave.length, 4);
  assert.equal(h.calls.settingsSave[3]!.values.reviewConcurrency, 1);

  (concurrencySelect.props.onValueChange as (v: string) => void)("99");
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(h.calls.settingsSave.length, 4);
});

test("Workbench surfaces the conversation action and /factory slash command starts investigation + opens sidecar panel", async t => {
  const needsDecision = makeRun("run-inbox-1", {
    title: "等待决策的收件箱任务",
    phase: "prepare",
    status: "needs_input",
    activeAgentId: null,
    leadAgentId: "lead-inbox-1",
    workspaceId: "ws-inbox-1",
  });
  const h = createWorkbenchHarness({ runs: [needsDecision] });
  const { FactoryScreen } = h.screenMod as {
    FactoryScreen: (props: Record<string, unknown>) => unknown;
  };

  let tree = h.renderer.render({
    type: FactoryScreen,
    key: null,
    props: h.screenProps(),
  });
  const rootView = findAll(tree, (vnode) => vnode.type === "View" && typeof vnode.props.onLayout === "function")[0]!;
  (rootView.props.onLayout as (ev: { nativeEvent: { layout: { width: number } } }) => void)({
    nativeEvent: { layout: { width: 1200 } },
  });
  tree = h.renderer.render({
    type: FactoryScreen,
    key: null,
    props: h.screenProps(),
  });

  assert.ok(collectText(tree).includes("待处理"));
  (findPressableByText(tree, "回主管对话").props.onPress as () => void)();
  assert.deepEqual(h.calls.openPanel, [{ runId: "run-inbox-1" }]);
  assert.deepEqual(h.calls.openAgent, [{ agentId: "lead-inbox-1", serverId: "host-1" }]);

  const registeredSlashCommands: { name: string; context: string; onSubmit: (ctx: Record<string, unknown>) => unknown }[] = [];
  const openedSidecars: { layout: unknown; runId?: string }[] = [];
  const noop = () => () => {};
  const stubExports: Record<string, unknown> = {};
  const lifecycle: string[] = [];
  const card = () => null;
  const parser = () => null;
  const model = { conversationRuns: () => [], conversationSummary: () => "" };
  const register = (name: string, expected: unknown) =>
    (_client: unknown, component: unknown, dependency: unknown) => {
      assert.equal(component, card);
      assert.deepEqual(dependency, expected);
      lifecycle.push(name);
      return () => lifecycle.push("remove " + name);
    };
  const botEntries = new Set<string>();
  const composer = {};
  const opened: unknown[] = [];
  let workspaceSettings: ((props: unknown) => VNode) | undefined;
  let todoScreen: ((props: unknown) => VNode) | undefined;
  const registerEntry = ({ id }: { id: string }) => {
    if (id.startsWith("bot-")) botEntries.add(id);
    return () => botEntries.delete(id);
  };
  const entryModules: Record<string, unknown> = {
    "react-native": { Platform: { OS: "web" } },
    "./client/web": { installDeepSeekPickerIcon: () => () => {} },
    "./client/provider-settings": { ProviderSettings: () => null },
    "react/jsx-runtime": h.renderer.reactRuntime,
    "./shared/todos": { TODOS_SCREEN_ID: "todos" },
    "./shared/design-inbox": { DESIGN_INBOX_SCREEN_ID: inbox.DESIGN_INBOX_SCREEN_ID },
    "./client/design-inbox/screen": { DesignInboxScreen: () => null, DesignInboxSidebarItem: () => null },
    "./client/bots/panel-header": { BotsSidebarItem: () => null },
    "./client/bots/store": { createBotListScope: () => ({ Provider: "BotList", dispose() {} }) },
    "./client/bots/launch": { BOTS_SCREEN_ID: "bots", createBotLauncher: () => ({}) },
    "./client/factory/conversation-card": { ConversationCard: card },
    "./client/factory/conversation-model": model,
    "./client/factory/conversation-timeline": { registerConversationTimeline: register("timeline", parser) },
    "./client/factory/conversation-pill": { registerConversationPill: register("pill", model) },
    "./shared/factory-card": { parseFactoryCard: parser },
    "./client/auto-review-settings": { AutoReviewSettingsScreen: () => null },
    "./client/factory/panel": { FactoryPanel: () => null },
    "./client/factory/screen": { FactoryScreen: () => null, FactorySidebarItem: () => null },
    "./client/factory/settings": { FactorySettingsScreen: () => null },
    "./client/factory/store": {
      connectFactoryStore: () => () => lifecycle.push("stop store"),
      openFactoryPanel: (layout: unknown, runId?: string) => {
        openedSidecars.push({ layout, runId });
      },
      withFactoryStore: (_c: unknown, Comp: unknown) => Comp,
    },
    "./client/factory/workspace-badge": { FactoryWorkspaceBadge: () => null },
    "./client/fingerprint/panel": { FingerprintAgentPanel: () => null },
    "./client/fingerprint/pills": { mountFingerprintPills: () => () => {} },
    "./client/fingerprint/settings-screen": { FingerprintSettingsScreen: () => null },
    "./client/fingerprint/store": {
      connectFingerprintStore: () => () => {},
      withFingerprintStore: (_c: unknown, Comp: unknown) => Comp,
    },
    "./client/live-speed/host-registry": { connectLiveSpeedHost: () => () => {} },
    "./client/live-speed/screen": { LiveSpeedScreen: () => null },
    "./client/live-speed/sidebar": { LiveSpeedSidebarItem: () => null },
    "./client/todos/host-registry": { connectTodoHost: () => () => {} },
    "./client/next-prompt/pills": { mountNextPromptPills: () => () => {} },
    "./client/next-prompt/settings-screen": { NextPromptSettingsScreen: () => null },
    "./client/next-prompt/store": { connectNextPromptStore: () => () => {} },
    "./client/prompt-bookmark-popover": { registerPromptBookmarkPills: () => () => {} },
    "./client/prompt-bookmark-settings": { PromptBookmarkSettings: () => null },
    "./client/secret-input/footer": { registerCredentialFooter: () => () => {} },
    "./client/secret-input/popover": { registerSecretInputPills: () => () => {}, SecretInputAgentPanel: () => null },
    "./client/sidebar-view/use-pending": { connectSidebarPending: () => () => lifecycle.push("stop pending") },
    "./client/sidebar-view/view": { GroupedSidebarView: () => null },
    "./client/supervisor-settings": { SupervisorSettingsScreen: () => null },
    "./shared/supervisor-workspaces": { supervisorSettings: { id: "supervisor-workspaces" } },
    "./shared/auto-review": { autoReviewSettings: { id: "auto-review" } },
    "./shared/factory": sharedFactory,
    "./shared/outline": sharedOutline,
    "./shared/fingerprint": { FINGERPRINT_PANEL_ID: "fp-panel", FINGERPRINT_SETTINGS_ID: "fp-settings" },
    "./shared/live-speed": { LIVE_SPEED_SCREEN_ID: "live-speed" },
    "./shared/next-prompt": { SETTINGS_ID: "next-prompt", refreshNextPromptRpc: {} },
    "./shared/secret-input": { SECRET_INPUT_PANEL_ID: "secret-panel" },
    "./shared/sidebar-view": { SIDEBAR_VIEW_ID: "sidebar-view" },
  };
  const footer: Record<string, unknown> = {};
  compileTsx("../outline/footer.tsx")(footer, (id: string) => entryModules[id] ?? {});
  entryModules["./client/outline/footer"] = footer;
  loadClientEntry(stubExports, (id: string) => entryModules[id] ?? {});
  const contribute = stubExports.default as (client: Record<string, unknown>) => () => void;

  const headerIds: string[] = [];
  const designRoutes: unknown[] = [];
  type Header = import("@getpaseo/plugin/client").PluginHeaderButtonContribution;
  const headers: Header[] = [];
  const removed: Header[] = [];
  let workspaces!: {
    snapshot(data: { entries: { id: string }[] }): void;
    update(data: { type: "workspace_update"; payload: { kind: "upsert"; workspace: { id: string } } | { kind: "remove"; id: string } }): void;
  };
  const layout = {
    focusedTabId: "focused",
    panes: [{ activeTabId: "visible" }],
    tabs: ["hidden", "visible", "focused"].map(id => ({ id, panelId: "paseo/agent", params: { agentId: "agent-" + id } })),
  };
  const panels: unknown[] = [];
  let releases = 0;
  const dispose = contribute({
    addWorkspacePanel: noop,
    addScreen: ({ id, Component }: { id: string; Component: (props: unknown) => VNode }) => {
      if (id === "todos") todoScreen = Component;
      return noop();
    },
    addSidebarHeaderItem: ({ id }: { id: string }) => { headerIds.push(id); return () => {}; },
    addWorkspaceRowBadgeItem: noop,
    addSettingsScreen: ({ id, Component }: { id: string; Component: (props: unknown) => VNode }) => {
      if (id === "acp-providers") assert.equal(Component, (entryModules["./client/provider-settings"] as { ProviderSettings: unknown }).ProviderSettings);
      if (id === "supervisor-workspaces") workspaceSettings = Component;
      return noop();
    },
    addCommandCenterItem: ({ id, context, onSelect }: { id: string; context: string; onSelect(ctx: unknown): void }) => {
      if (id === "open-design-inbox") {
        assert.equal(context, "global");
        onSelect({ openScreen: (route: unknown) => designRoutes.push(route) });
      }
      return noop();
    },
    addNewWorkspaceItem: registerEntry,
    addComposerItem: (entry: { id: string; Component: (props: unknown) => VNode }) => {
      if (entry.id === "todo-capture") {
        const { openers } = entry.Component({ theme: baseTheme }).props;
        assert.ok(openers instanceof Map);
        openers.set(composer, (target: unknown) => opened.push(target));
      }
      return registerEntry(entry);
    },
    addAgentPanel: noop,
    addSidebarView: noop,
    addTimelineTransformer: noop,
    addTimelineRenderer: noop,
    addHeaderButton: (header: Header) => {
      headers.push(header);
      return { remove: () => removed.push(header) };
    },
    workspaceLayout: (id: string) => ({
      get: () => layout,
      open: (...args: unknown[]) => panels.push([id, ...args]),
    }),
    rpc: async () => ({ enabled: false }),
    paseo: {
      workspaces: {
        list: async () => ({
          subscription: {
            ready: Promise.resolve(),
            subscribe: (observer: typeof workspaces) => { workspaces = observer; return () => {}; },
            release: async () => { releases++; },
          },
        }),
      },
    },
    addSlashCommand(cmd: { name: string; context: string; onSubmit: (ctx: Record<string, unknown>) => unknown }) {
      registeredSlashCommands.push(cmd);
      return () => {};
    },
  });

  assert.equal(designRoutes.length, 1);
  const designRoute = designRoutes[0] as { screenId: string };
  assert.equal(designRoute.screenId, inbox.DESIGN_INBOX_SCREEN_ID);
  assert.ok(headerIds.includes(inbox.DESIGN_INBOX_SCREEN_ID));
  await t.test("outline header resolves focused, visible, then other open agents at click time", async () => {
    await yieldToEventLoop();
    workspaces.snapshot({ entries: [{ id: "ws" }] });
    workspaces.update({ type: "workspace_update", payload: { kind: "upsert", workspace: { id: "ws" } } });
    const buttons = headers.filter(header => header.id === "open-session-outline");
    assert.equal(buttons.length, 1);
    const { button } = buttons[0];
    assert.equal(button.title, "打开会话大纲");
    assert.equal(button.icon, "ListTree");
    assert.equal(button.behavior.kind, "action");
    const { onPress } = button.behavior;
    await onPress();
    layout.tabs[2].panelId = "paseo/file";
    await onPress();
    layout.panes[0].activeTabId = "focused";
    await onPress();
    layout.tabs = layout.tabs.filter(tab => tab.panelId === "paseo/file");
    await onPress();
    layout.tabs = [];
    await onPress();
    assert.deepEqual(panels, ["focused", "visible", "hidden"].map(id => [
      "ws", { panelId: sharedOutline.OUTLINE_ID, params: { agentId: "agent-" + id } }, { placement: { type: "beside" } },
    ]));
    workspaces.update({ type: "workspace_update", payload: { kind: "remove", id: "ws" } });
    assert.deepEqual(removed, headers);
    workspaces.update({ type: "workspace_update", payload: { kind: "upsert", workspace: { id: "new" } } });
    assert.ok(headers.some(header => header.workspaceId === "new" && header.id === "open-session-outline"));
  });
  assert.ok(workspaceSettings);
  assert.equal(workspaceSettings({}).type, "BotList");
  assert.deepEqual(headerIds.slice(headerIds.indexOf("live-speed"), headerIds.indexOf("live-speed") + 2), ["live-speed", "bots"]);
  const factoryCmd = registeredSlashCommands.find((cmd) => cmd.name === "factory");
  const todoCmd = registeredSlashCommands.find(cmd => cmd.name === "todo");
  assert.ok(todoCmd && todoScreen);
  const command = { agent: { id: "a", hostId: "h", title: "原标题" }, workspace: { id: "w" }, args: "  复查  " };
  const expected = { title: "原标题", hostId: "h", agentId: "a", workspaceId: "w", note: "复查" };
  await todoCmd.onSubmit({ ...command, composers: () => [{}, composer], openScreen: assert.fail, rpc: assert.fail });
  assert.deepEqual(opened, [expected]);
  const screens: { screenId: string; params: Record<string, string> }[] = [];
  await todoCmd.onSubmit({ ...command, composers: () => [], rpc: assert.fail, openScreen: (value: typeof screens[number]) => screens.push(value) });
  assert.equal(screens[0].screenId, "todos");
  assert.doesNotMatch(JSON.stringify(screens), /复查|原标题/);
  const props = { host: { id: "h" }, params: screens[0].params };
  const modal = todoScreen(props).props.children as VNode;
  assert.deepEqual(modal.props.initialCapture, expected);
  (modal.props.clearCapture as () => void)();
  assert.equal((todoScreen(props).props.children as VNode).props.initialCapture, undefined);
  assert.ok(factoryCmd, "Expected /factory slash command registration in index.client.tsx");
  assert.equal(factoryCmd.context, "workspace");

  const rpcCalls: { contract: unknown; input: unknown }[] = [];
  const fakeLayout = { id: "layout-1" };
  await factoryCmd.onSubmit({
    workspace: { id: "ws-slash-1" },
    workspaceLayout: fakeLayout,
    args: "   ",
    rpc: async (contract: unknown, input: unknown) => {
      rpcCalls.push({ contract, input });
      return { run: makeRun("unused") };
    },
  });
  assert.equal(rpcCalls.length, 0);
  assert.deepEqual(openedSidecars, [{ layout: fakeLayout, runId: undefined }]);

  await factoryCmd.onSubmit({
    workspace: { id: "ws-slash-1" },
    workspaceLayout: fakeLayout,
    args: "  排查本地端口冲突  ",
    rpc: async (contract: unknown, input: unknown) => {
      rpcCalls.push({ contract, input });
      return { run: makeRun("run-from-slash") };
    },
  });
  assert.equal(rpcCalls.length, 1);
  assert.equal(rpcCalls[0]!.contract, sharedFactory.factoryStartRunRpc);
  assert.deepEqual(rpcCalls[0]!.input, {
    workspaceId: "ws-slash-1",
    requirement: "排查本地端口冲突",
  });
  assert.deepEqual(openedSidecars[1], { layout: fakeLayout, runId: "run-from-slash" });
  for (const workspaceId of ["ws-slash-1", "other"]) {
    await factoryCmd.onSubmit({
      workspace: { id: "ws-slash-1" },
      agent: { id: "lead-1", workspaceId },
      workspaceLayout: fakeLayout,
      args: "检查布局",
      rpc: async (_contract: unknown, input: unknown) => {
        assert.deepEqual(input, {
          workspaceId: "ws-slash-1",
          requirement: "检查布局",
          ...(workspaceId === "ws-slash-1"
            ? { originAgentId: "lead-1", originWorkspaceId: workspaceId, stopAt: "preview" }
            : {}),
        });
        return { run: makeRun("run-context") };
      },
    });
  }
  assert.equal(openedSidecars.length, 4);
  assert.deepEqual(lifecycle, ["timeline", "pill"]);
  assert.deepEqual([...botEntries].sort(), ["bot-composer", "bot-project-filter", "bot-shortcuts"]);
  dispose();
  assert.deepEqual(removed, headers);
  assert.equal(releases, 1);
  assert.equal(botEntries.size, 0);
  assert.deepEqual(lifecycle, ["timeline", "pill", "remove pill", "remove timeline", "stop store", "stop pending"]);
});

test("Workspace panel and badge reflect workspace-bound factory run cleanly", () => {
  const wsRun = makeRun("run-ws", {
    workspaceId: "ws-1",
    title: "当前工作区任务",
    phase: "build",
    status: "running",
    activeSlot: "builder",
  });
  const h = createWorkbenchHarness({ runs: [wsRun] });
  const { FactoryPanel } = h.panelMod as {
    FactoryPanel: (props: Record<string, unknown>) => unknown;
  };
  const { FactoryWorkspaceBadge } = h.badgeMod as {
    FactoryWorkspaceBadge: (props: Record<string, unknown>) => unknown;
  };

  const badgeTree = h.renderer.render({
    type: FactoryWorkspaceBadge,
    key: null,
    props: { workspaceId: "ws-1" },
  });
  const badgeNode = findAll(badgeTree, (vnode) => vnode.type === "WorkspaceRowBadge")[0];
  assert.ok(badgeNode, "Expected WorkspaceRowBadge for active run");

  const panelTree = h.renderer.render({
    type: FactoryPanel,
    key: null,
    props: {
      workspaceId: "ws-1",
      theme: baseTheme,
      layout: { compact: false },
      host: { id: "host-1" },
      tab: { id: "tab-1" },
      revision: 1,
      navigation: { openAgent() {} },
    },
  });
  const panelText = collectText(panelTree);
  assert.ok(panelText.includes("当前工作区任务"));
  assert.match(panelText, /正在实现改动/);
  assert.match(panelText, /流水线进度/);
  assert.doesNotMatch(panelText, /文件改动|自动检查|技术详情/);
  (findPressableByText(panelTree, "改动与预览").props.onPress as () => void)();
  const changes = h.renderer.rerender();
  assert.match(collectText(changes), /文件改动/);
  (findPressableByText(changes, "复核与检查").props.onPress as () => void)();
  assert.match(collectText(h.renderer.rerender()), /自动检查/);
});

test("FactorySidebarItem renders standard status dot counters (blue/yellow/green) even with a green accent and omits archived runs", () => {
  const h = createWorkbenchHarness({
    runs: [
      makeRun("sb-run", { phase: "build", status: "running", activeSlot: "builder" }),
      makeRun("sb-wait-1", { phase: "prepare", status: "needs_input" }),
      makeRun("sb-wait-2", { phase: "review", status: "ready" }),
      makeRun("sb-done", { phase: "done", status: "done" }),
      makeRun("sb-archived", { phase: "done", status: "done", archivedAt: "2026-12-17T06:00:00.000Z" }),
      makeRun("sb-cancel", { phase: "canceled", status: "canceled" }),
    ],
  });
  const { FactorySidebarItem } = h.screenMod as {
    FactorySidebarItem: (props: Record<string, unknown>) => unknown;
  };
  const greenDarkTheme = {
    colors: { ...baseTheme.colors, surface0: "#0D0E11", accent: "#0F766E" },
  };
  const greenLightTheme = {
    colors: { ...baseTheme.colors, surface0: "#FFFFFF", accent: "#0F766E" },
  };

  const renderDotColors = (activeTheme: typeof baseTheme) => {
    const tree = h.renderer.render({
      type: FactorySidebarItem,
      key: null,
      props: {
        theme: activeTheme,
        layout: { compact: false },
        host: { id: "host-1" },
        currentScreen: null,
        openScreen() {},
      },
    });
    const rowNode = findAll(tree, (vnode) => vnode.type === "SidebarRow")[0];
    assert.ok(rowNode, "Expected SidebarRow");
    const trailingNode = rowNode.props.trailing as VNode;
    assert.equal(trailingNode.props.accessibilityLabel, "软件工厂，正在做 1，等你处理 2，已完成 1");
    const expandedTrailing = h.renderer.render(trailingNode);
    assert.equal(collectText(expandedTrailing).replace(/\s+/g, ""), "121");
    return findAll(expandedTrailing, (vnode) => {
      const style = vnode.props.style as Record<string, unknown> | undefined;
      return vnode.type === "View" && style?.width === 6 && style?.height === 6;
    }).map((vnode) => (vnode.props.style as Record<string, unknown>).backgroundColor);
  };

  assert.deepEqual(renderDotColors(greenDarkTheme), ["#60A5FA", "#F59E0B", "#10B981"]);
  assert.deepEqual(renderDotColors(greenLightTheme), ["#3B82F6", "#F59E0B", "#10B981"]);

  const { CompactProgressBar } = h.sessionDetailMod as {
    CompactProgressBar: (props: Record<string, unknown>) => unknown;
  };
  const barTree = h.renderer.render({
    type: CompactProgressBar,
    key: null,
    props: { theme: greenDarkTheme, percent: 50, tone: "info" },
  });
  const barFill = findAll(barTree, (vnode) => {
    const style = vnode.props.style as Record<string, unknown> | undefined;
    return vnode.type === "View" && style?.width === "50%";
  })[0];
  assert.equal((barFill?.props.style as Record<string, unknown> | undefined)?.backgroundColor, "#60A5FA");

  const emptyH = createWorkbenchHarness({ runs: [] });
  const { FactorySidebarItem: EmptySidebarItem } = emptyH.screenMod as {
    FactorySidebarItem: (props: Record<string, unknown>) => unknown;
  };
  const emptyTree = emptyH.renderer.render({
    type: EmptySidebarItem,
    key: null,
    props: {
      theme: baseTheme,
      layout: { compact: false },
      host: { id: "host-1" },
      currentScreen: null,
      openScreen() {},
    },
  });
  const emptyRow = findAll(emptyTree, (vnode) => vnode.type === "SidebarRow")[0];
  assert.ok(emptyRow);
  assert.equal(emptyRow.props.trailing, null);
});

test("Artifact Bench displays Autopilot PR auto-merge status, 4-way cleanup receipt, and explicit Staging deploy button", async () => {
  const mergedRun = makeRun("run-autopilot-done", {
    phase: "done",
    status: "done",
    autopilot: true,
    autoMergePr: true,
    prPlatform: "github",
    prNumber: 88,
    prUrl: "https://github.com/org/repo/pull/88",
    stagingEnvId: "zy-staging",
    stagingEnvName: "zy-staging-vm",
    delivery: {
      mode: "push-pr",
      targetBranch: "main",
      prUrl: "https://github.com/org/repo/pull/88",
      prPlatform: "github",
      prNumber: 88,
      commitSha: "abcdef0123456789",
      merged: true,
      remoteBranchDeleted: true,
      worktreeCleaned: true,
      workspaceArchived: true,
      previewReleased: true,
      summary: "已自动合并 PR #88",
      at: "2026-12-17T05:30:00.000Z",
    },
  });

  const h = createWorkbenchHarness({ runs: [mergedRun] });
  const { FactoryRunDetailShell } = h.artifactBenchMod as {
    FactoryRunDetailShell: (props: Record<string, unknown>) => unknown;
  };
  const tree = h.renderer.render({
    type: FactoryRunDetailShell,
    key: mergedRun.id,
    props: {
      theme: baseTheme,
      run: mergedRun,
      readOnly: false,
      onOpenAgent() {},
    },
  });
  const receipt = collectText(tree);
  (findPressableByText(tree, "改动与预览").props.onPress as () => void)();
  const changes = h.renderer.rerender();
  const text = collectText(changes);
  assert.ok(receipt.includes("已合并完成"));
  assert.ok(text.includes("PR 评审与合并"));
  assert.ok(text.includes("GitHub #88 · 已合并 ↗"));
  assert.ok(receipt.includes("远程分支 ✓"));
  assert.ok(receipt.includes("本地 Worktree ✓"));
  assert.ok(receipt.includes("临时工作区归档 ✓"));
  assert.ok(receipt.includes("Preview 释放 ✓"));
  assert.ok(text.includes("发布到 Staging"));

  await (findPressableByText(changes, "GitHub #88 · 已合并 ↗").props.onPress as () => Promise<void>)();

  assert.deepEqual(h.calls.openExternalUrl, ["https://github.com/org/repo/pull/88"]);
  h.cleanupRefs(tree);
});

test("Workbench shows the result first and links progress to sessions and separates evidence", async () => {
  const vmRun = makeRun("run-vm", {
    title: "双 VM 环境拆机迁移",
    phase: "review",
    status: "ready",
    executionKind: "git-code",
    leadAgentId: "ag-builder-vm",
    slotAgentIds: {
      planner: "ag-planner-vm",
      builder: "ag-builder-vm",
      reviewer: "ag-reviewer-vm",
    },
    build: {
      summary: "双VM手动部署各8测通过，未切流。",
      changedFiles: [],
      commitSha: null,
      at: "2026-12-17T05:46:55.000Z",
    },
    diffStats: {
      fileCount: 0,
      insertions: 0,
      deletions: 0,
      files: [],
    },
    checkRuns: [makeCheckRun({ id: "chk-vm", command: "git status --short", exitCode: 0 })],
    review: {
      verdict: "approved",
      summary: "双VM隔离部署与HTTPS探针通过，零Git变更。",
      blockers: [],
      advisories: ["切流前确认 app_staging 是否克隆 app_dev"],
      unverified: ["正式域名切流后联调"],
      commitSha: null,
      at: "2026-12-17T05:52:01.000Z",
    },
  });

  const builderDetail: FactorySessionDetail = sharedFactory.FactorySessionDetailSchema.parse({
    runId: "run-vm",
    agentId: "ag-builder-vm",
    slot: "builder",
    title: "编码｜双 VM 迁移",
    status: "idle",
    provider: "codex",
    model: "gpt-6.3-astra",
    updatedAt: "2026-12-17T05:46:55.000Z",
    lastActivityAt: "2026-12-17T05:46:55.000Z",
    hasOlder: false,
    stats: {
      totalEntries: 3,
      toolCalls: 2,
      shellCommands: 1,
      fileEdits: 1,
      assistantMessages: 1,
      errors: 0,
    },
    entries: [
      {
        id: "tl-1",
        kind: "shell",
        title: "ssh preview-host docker compose ps",
        detail: "preview-backend-1 Up",
        status: "completed",
        timestamp: "2026-12-17T05:40:00.000Z",
        exitCode: 0,
      },
      {
        id: "tl-2",
        kind: "edit",
        title: "编辑 .env.development.local",
        detail: "+DEV_INSTANCE=preview",
        status: "completed",
        timestamp: "2026-12-17T05:42:00.000Z",
        filePath: ".env.development.local",
      },
      {
        id: "tl-3",
        kind: "assistant",
        title: "已完成 preview-host 和 staging-host 隔离部署。",
        detail: "已完成 preview-host 和 staging-host 隔离部署，旧环境未切流。",
        timestamp: "2026-12-17T05:46:55.000Z",
      },
    ],
  });

  const h = createWorkbenchHarness({
    runs: [vmRun],
    sessionDetails: { "ag-builder-vm": builderDetail },
  });
  const { FactoryScreen } = h.screenMod as {
    FactoryScreen: (props: Record<string, unknown>) => unknown;
  };
  const renderScreen = () =>
    h.renderer.render({
      type: FactoryScreen,
      key: null,
      props: h.screenProps(),
    });

  let tree = renderScreen();
  const rootView = findAll(tree, (vnode) => vnode.type === "View" && typeof vnode.props.onLayout === "function")[0]!;
  (rootView.props.onLayout as (ev: { nativeEvent: { layout: { width: number } } }) => void)({
    nativeEvent: { layout: { width: 1200 } },
  });
  tree = renderScreen();

  const overviewText = collectText(tree);
  assert.match(overviewText, /流水线进度/);
  assert.doesNotMatch(overviewText, /技术详情|会话执行记录|0 个 Git 改动/);
  assert.ok(overviewText.includes("双VM手动部署各8测通过，未切流。"));

  (findPressableByText(tree, "复核与检查").props.onPress as () => void)();
  tree = renderScreen();
  assert.match(collectText(tree), /切流前确认 app_staging 是否克隆 app_dev/);
  assert.match(collectText(tree), /正式域名切流后联调/);
  (findPressableByText(tree, "改动与预览").props.onPress as () => void)();
  tree = renderScreen();
  assert.match(collectText(tree), /0 个 Git 改动/);
  (findPressableByText(tree, "总览").props.onPress as () => void)();
  tree = renderScreen();
  (findPressableByText(tree, /2\s*\.\s*编码/).props.onPress as () => void)();
  tree = renderScreen();
  const detailText = collectText(tree);
  assert.ok(detailText.replace(/\s+/g, "").includes("编码会话"));
  assert.ok(detailText.includes("编码阶段产出"));
  assert.ok(detailText.includes("会话执行记录"));
  assert.ok(detailText.includes("命令 1 · 编辑 1 · 工具 2 · 回复 1"));
  assert.ok(detailText.includes("ssh preview-host docker compose ps"));
  assert.ok(detailText.includes("编辑 .env.development.local"));
  assert.ok(detailText.includes("已完成 preview-host 和 staging-host 隔离部署"));

  (findPressableByText(tree, "改动与命令").props.onPress as () => void)();
  tree = renderScreen();
  const changesOnlyText = collectText(tree);
  assert.ok(changesOnlyText.includes("ssh preview-host docker compose ps"));
  assert.ok(!changesOnlyText.includes("旧环境未切流。"), "Message-only entry should be filtered out under 改动与命令");

  (findPressableByText(tree, "打开原对话 ↗").props.onPress as () => void)();
  assert.deepEqual(h.calls.openAgent, [{ agentId: "ag-builder-vm", serverId: "host-1" }]);

  (findPressableByText(tree, "总览").props.onPress as () => void)();
  tree = renderScreen();
  assert.match(collectText(tree), /双VM手动部署各8测通过，未切流。/);
  assert.doesNotMatch(collectText(tree), /会话执行记录/);
  h.cleanupRefs(tree);
});

test("Narrow workbench switches tasks, resets tabs per task and opens only a ready preview", async () => {
  const previewRun = makeRun("ready-preview", {
    title: "检查首页效果",
    phase: "build",
    status: "running",
    preview: { status: "ready", url: "https://example.test/preview", note: null, source: "remote-docker", updatedAt: "2026-12-17T05:46:55Z" },
  });
  const failed = makeRun("failed", {
    title: "恢复报告",
    phase: "build",
    status: "failed",
    lastError: "检查失败，请核对配置。",
    preview: { ...previewRun.preview!, status: "failed" },
  });
  const h = createWorkbenchHarness({ runs: [previewRun, failed] });
  const render = () => h.renderer.render({
    type: h.screenMod.FactoryScreen,
    key: null,
    props: h.screenProps({ layout: { compact: true } }),
  });
  let tree = render();
  const press = (label: string) => (findPressableByText(tree, label).props.onPress as () => void)();
  assert.doesNotMatch(collectText(tree), /看效果|技术详情|流水线进度/);
  press("检查首页效果");
  tree = render();
  assert.match(collectText(tree), /正在实现改动/);
  assert.doesNotMatch(collectText(tree), /恢复报告/);
  assert.match(collectText(tree), /流水线进度/);
  press("改动与预览");
  tree = render();
  await (findPressableByText(tree, "打开 ↗").props.onPress as () => Promise<void>)();
  assert.deepEqual(h.calls.openExternalUrl, ["https://example.test/preview"]);
  press("任务列表");
  tree = render();
  press("恢复报告");
  tree = render();
  assert.match(collectText(tree), /实现失败/);
  assert.match(collectText(tree), /检查失败，请核对配置。/);
  assert.doesNotMatch(collectText(tree), /丢弃/);
  assert.doesNotMatch(collectText(tree), /打开 ↗|Preview 实时预览/);
  assert.equal(findPressableByText(tree, "重试").props.disabled, false);
  assert.deepEqual(h.calls.controlRun, []);
  press("事件与调度");
  tree = render();
  assert.match(collectText(tree), /检查失败，请核对配置。/);
  press("更多");
  tree = render();
  press("丢弃");
  tree = render();
  assert.match(collectText(tree), /可撤销/);
  press("撤销");
  assert.deepEqual(h.calls.discardRun, []);
});

test("FactoryScreen supports single archive, archive-all completed, and collapsible archived section with restore", async () => {
  const doneA = makeRun("run-done-a", {
    title: "任务 A 已完成",
    phase: "done",
    status: "done",
    updatedAt: "2026-12-17T07:00:00.000Z",
  });
  const doneB = makeRun("run-done-b", {
    title: "任务 B 已完成",
    phase: "done",
    status: "done",
    updatedAt: "2026-12-17T06:00:00.000Z",
  });
  const archivedRun = makeRun("run-arch-1", {
    title: "历史已归档任务",
    phase: "done",
    status: "done",
    updatedAt: "2026-12-17T05:00:00.000Z",
    archivedAt: "2026-12-17T05:30:00.000Z",
  });

  const h = createWorkbenchHarness({ runs: [doneA, doneB, archivedRun] });
  const { FactoryScreen } = h.screenMod as {
    FactoryScreen: (props: Record<string, unknown>) => unknown;
  };
  const renderScreen = () =>
    h.renderer.render({
      type: FactoryScreen,
      key: null,
      props: h.screenProps(),
    });

  let tree = renderScreen();
  const rootView = findAll(tree, (vnode) => vnode.type === "View" && typeof vnode.props.onLayout === "function")[0]!;
  (rootView.props.onLayout as (ev: { nativeEvent: { layout: { width: number } } }) => void)({
    nativeEvent: { layout: { width: 1200 } },
  });
  tree = renderScreen();

  const initialText = collectText(tree);
  assert.ok(initialText.includes("任务 A 已完成"));
  assert.ok(initialText.includes("任务 B 已完成"));
  assert.ok(initialText.includes("全部归档"));
  assert.ok(initialText.includes("已归档"));
  assert.ok(!initialText.includes("历史已归档任务"), "Archived runs must stay collapsed by default");

  const archiveAllBtn = findAll(
    tree,
    (vnode) => vnode.type === "Pressable" && vnode.props.accessibilityLabel === "全部归档已完成任务",
  )[0]!;
  await (archiveAllBtn.props.onPress as () => Promise<void> | void)();
  assert.deepEqual(h.calls.archiveRuns[0], { runIds: ["run-done-a", "run-done-b"], archived: true });

  (findPressableByText(tree, "任务 A 已完成").props.onPress as () => void)();
  tree = renderScreen();
  (findPressableByText(tree, "更多").props.onPress as () => void)();
  tree = renderScreen();
  await (findPressableByText(tree, /^\s*归档\s*$/).props.onPress as () => Promise<void>)();
  assert.equal(h.calls.archiveRuns.length, 1);
  tree = renderScreen();
  assert.match(collectText(tree), /3\.5 秒内可撤销/);
  (findPressableByText(tree, "立即执行").props.onPress as () => void)();
  assert.deepEqual(h.calls.archiveRuns[1], { runIds: ["run-done-a"], archived: true });


  const archivedToggle = findPressableByText(tree, "已归档");
  (archivedToggle.props.onPress as () => void)();
  tree = renderScreen();
  const expandedText = collectText(tree);
  assert.ok(expandedText.includes("历史已归档任务"), "Expanding 已归档 must reveal archived runs");

  (findPressableByText(tree, "历史已归档任务").props.onPress as () => void)();
  tree = renderScreen();
  (findPressableByText(tree, "更多").props.onPress as () => void)();
  tree = renderScreen();
  await (findPressableByText(tree, /^\s*恢复归档\s*$/).props.onPress as () => Promise<void>)();
  assert.equal(h.calls.archiveRuns.length, 2);
  tree = renderScreen();
  assert.match(collectText(tree), /3\.5 秒内可撤销/);
  (findPressableByText(tree, "立即执行").props.onPress as () => void)();
  assert.deepEqual(h.calls.archiveRuns[2], { runIds: ["run-arch-1"], archived: false });

  h.cleanupRefs(tree);
});

test("start-modal multi-project selection helpers handle toggle, cap, reorder, dedup, and missing IDs", () => {
  const h = createWorkbenchHarness();
  const {
    MAX_MULTI_PROJECT_SELECTION,
    toggleProjectSelection,
    moveProjectSelection,
    resolveMultiProjectSelection,
  } = h.startModalMod as {
    MAX_MULTI_PROJECT_SELECTION: number;
    toggleProjectSelection: (selectedIds: readonly string[], projectId: string, max?: number) => string[];
    moveProjectSelection: (selectedIds: readonly string[], projectId: string, direction: -1 | 1) => string[];
    resolveMultiProjectSelection: (
      selectedProjectIds: readonly string[],
      availableProjectIds: readonly string[],
      max?: number,
    ) => { resolvedProjectIds: string[]; invalidated: boolean; missingProjectIds: string[] };
  };

  assert.equal(MAX_MULTI_PROJECT_SELECTION, 8);

  // toggleProjectSelection: add, deselect, blank id no-op, max cap enforcement
  assert.deepEqual(toggleProjectSelection([], "proj-a"), ["proj-a"]);
  assert.deepEqual(toggleProjectSelection(["proj-a"], "proj-b"), ["proj-a", "proj-b"]);
  assert.deepEqual(toggleProjectSelection(["proj-a", "proj-b"], "proj-a"), ["proj-b"]);
  assert.deepEqual(toggleProjectSelection(["proj-a"], "   "), ["proj-a"]);
  assert.deepEqual(toggleProjectSelection(["proj-a", "proj-b"], "proj-c", 2), ["proj-a", "proj-b"]);

  // moveProjectSelection: reorder -1/+1 and bounds/missing no-op
  assert.deepEqual(moveProjectSelection(["a", "b", "c"], "b", -1), ["b", "a", "c"]);
  assert.deepEqual(moveProjectSelection(["a", "b", "c"], "b", 1), ["a", "c", "b"]);
  assert.deepEqual(moveProjectSelection(["a", "b", "c"], "a", -1), ["a", "b", "c"]);
  assert.deepEqual(moveProjectSelection(["a", "b", "c"], "c", 1), ["a", "b", "c"]);
  assert.deepEqual(moveProjectSelection(["a", "b"], "missing", 1), ["a", "b"]);

  // resolveMultiProjectSelection: filtering missing IDs + invalidated, dedup, max cap, single-available auto-select
  assert.deepEqual(resolveMultiProjectSelection([], ["proj-only"]), {
    resolvedProjectIds: ["proj-only"],
    invalidated: false,
    missingProjectIds: [],
  });
  assert.deepEqual(resolveMultiProjectSelection([], ["proj-a", "proj-b"]), {
    resolvedProjectIds: [],
    invalidated: false,
    missingProjectIds: [],
  });
  assert.deepEqual(
    resolveMultiProjectSelection(
      ["proj-a", "proj-gone", "proj-a", "proj-b", "proj-c"],
      ["proj-a", "proj-b", "proj-c"],
      2,
    ),
    {
      resolvedProjectIds: ["proj-a", "proj-b"],
      invalidated: true,
      missingProjectIds: ["proj-gone"],
    },
  );
});

test("multi-repo UI flows: StartModal preset/multi-select payloads and ArtifactBench repo list + Diff repo pill", async () => {
  const h = createWorkbenchHarness({
    projects: [
      { id: "proj-be", hostId: "host-1", displayName: "songjian-api", rootPath: "/repo/songjian-api", kind: "git" },
      { id: "proj-fe", hostId: "host-1", displayName: "songjian-web", rootPath: "/repo/songjian-web", kind: "git" },
      { id: "proj-sdk", hostId: "host-1", displayName: "songjian-sdk", rootPath: "/repo/songjian-sdk", kind: "git" },
    ],
    settings: {
      projectGroups: [
        {
          id: "grp-songjian",
          name: "送检系统",
          description: "前后端联动",
          previewEnvId: null,
          stagingEnvId: null,
          notes: "",
          members: [
            { projectId: "proj-be", alias: "backend", role: "backend", order: 0, envTemplates: {} },
            { projectId: "proj-fe", alias: "frontend", role: "frontend", order: 1, envTemplates: {} },
          ],
        },
      ],
    },
  });

  const { FactoryStartModal } = h.startModalMod as {
    FactoryStartModal: (props: Record<string, unknown>) => unknown;
  };
  let modalOpen = true;
  const renderModal = () =>
    h.renderer.render({
      type: FactoryStartModal,
      key: null,
      props: {
        theme: baseTheme,
        hostId: "host-1",
        open: modalOpen,
        onOpenChange: (next: boolean) => {
          modalOpen = next;
        },
      },
    });

  // 1. Select a projectGroups preset -> startRun receives projectGroupId + projectId
  let modalTree = renderModal();
  assert.ok(collectText(modalTree).includes("项目组合预设"));
  assert.ok(collectText(modalTree).includes("送检系统"));

  (findPressableByText(modalTree, "送检系统").props.onPress as () => void)();
  modalTree = renderModal();

  const reqInput1 = findInputByLabel(modalTree, "任务需求");
  (reqInput1.props.onChangeText as (v: string) => void)("前后端联动新增导出");
  modalTree = renderModal();

  const submitPreset = findPressableByText(modalTree, "开始调查");
  assert.equal(Boolean(submitPreset.props.disabled), false);
  await (submitPreset.props.onPress as () => Promise<void>)();
  assert.equal(h.calls.startRun.length, 1);
  assert.equal((h.calls.startRun[0] as Record<string, unknown>).projectGroupId, "grp-songjian");
  assert.equal((h.calls.startRun[0] as Record<string, unknown>).projectId, "proj-be");
  assert.equal(modalOpen, false);

  // Render closed state to unmount StartModalForm cleanly before reopening
  renderModal();

  // 2. Toggle multiple projects manually -> startRun receives projectIds + projectId
  modalOpen = true;
  modalTree = renderModal();
  (findPressableByText(modalTree, "songjian-sdk").props.onPress as () => void)();
  modalTree = renderModal();
  (findPressableByText(modalTree, "songjian-web").props.onPress as () => void)();
  modalTree = renderModal();

  const reqInput2 = findInputByLabel(modalTree, "任务需求");
  (reqInput2.props.onChangeText as (v: string) => void)("公共库与前端同步升级");
  modalTree = renderModal();

  const submitMulti = findPressableByText(modalTree, "开始调查");
  assert.equal(Boolean(submitMulti.props.disabled), false);
  await (submitMulti.props.onPress as () => Promise<void>)();
  assert.equal(h.calls.startRun.length, 2);
  assert.equal((h.calls.startRun[1] as Record<string, unknown>).projectGroupId, undefined);
  assert.equal((h.calls.startRun[1] as Record<string, unknown>).projectId, "proj-sdk");
  assert.deepEqual((h.calls.startRun[1] as Record<string, unknown>).projectIds, ["proj-sdk", "proj-fe"]);

  // 3. ArtifactBench renders 关联项目（2） and clicking a Diff repo pill calls getDiff({ runId, repoId })
  const multiRun = makeRun("run-multi-bench", {
    projectId: "proj-be",
    projectName: "songjian-api",
    projectGroupId: "grp-songjian",
    projectGroupName: "送检系统",
    phase: "review",
    status: "ready",
    diffStats: {
      fileCount: 2,
      insertions: 35,
      deletions: 4,
      files: [
        { path: "backend/src/api.ts", status: "M", insertions: 20, deletions: 2 },
        { path: "frontend/src/App.tsx", status: "M", insertions: 15, deletions: 2 },
      ],
    },
    repos: [
      {
        projectId: "proj-be",
        projectName: "songjian-api",
        alias: "backend",
        role: "backend",
        order: 0,
        workspaceId: "ws-be",
        workspaceName: "ws-be",
        cwd: "/tmp/wt/be",
        isGitRepo: true,
        worktreeIsolated: true,
        branch: "factory/export-1",
        baseSha: "a".repeat(40),
        baseBranch: "main",
        envTemplates: {},
        diffStats: {
          fileCount: 1,
          insertions: 20,
          deletions: 2,
          files: [{ path: "src/api.ts", status: "M", insertions: 20, deletions: 2 }],
        },
        preview: {
          status: "ready",
          source: "remote-docker",
          url: "http://be.preview.example.local",
          note: "Backend ready",
          updatedAt: "2026-12-17T08:00:00.000Z",
        },
        stagingDeployment: null,
        prUrl: "https://github.com/org/songjian-api/pull/101",
        prNumber: 101,
        prPlatform: "github",
        merged: false,
        remoteBranchDeleted: false,
        worktreeCleaned: false,
        workspaceArchived: false,
        previewReleased: false,
      },
      {
        projectId: "proj-fe",
        projectName: "songjian-web",
        alias: "frontend",
        role: "frontend",
        order: 1,
        workspaceId: "ws-fe",
        workspaceName: "ws-fe",
        cwd: "/tmp/wt/fe",
        isGitRepo: true,
        worktreeIsolated: true,
        branch: "factory/export-1",
        baseSha: "b".repeat(40),
        baseBranch: "main",
        envTemplates: { VITE_API_BASE_URL: "{{backend.previewUrl}}" },
        diffStats: {
          fileCount: 1,
          insertions: 15,
          deletions: 2,
          files: [{ path: "src/App.tsx", status: "M", insertions: 15, deletions: 2 }],
        },
        preview: {
          status: "ready",
          source: "remote-docker",
          url: "http://fe.preview.example.local",
          note: "Frontend ready",
          updatedAt: "2026-12-17T08:01:00.000Z",
        },
        stagingDeployment: null,
        prUrl: "https://github.com/org/songjian-web/pull/202",
        prNumber: 202,
        prPlatform: "github",
        merged: false,
        remoteBranchDeleted: false,
        worktreeCleaned: false,
        workspaceArchived: false,
        previewReleased: false,
      },
    ],
  });

  const benchHarness = createWorkbenchHarness({ runs: [multiRun] });
  const { FactoryRunDetailShell } = benchHarness.artifactBenchMod as {
    FactoryRunDetailShell: (props: Record<string, unknown>) => unknown;
  };
  const renderBench = () =>
    benchHarness.renderer.render({
      type: FactoryRunDetailShell,
      key: null,
      props: {
        theme: baseTheme,
        run: multiRun,
        readOnly: false,
        onOpenAgent: () => {},
      },
    });

  let benchTree = renderBench();
  (findPressableByText(benchTree, "改动与预览").props.onPress as () => void)();
  benchTree = renderBench();
  const benchText = collectText(benchTree).replace(/\s+/g, "");
  assert.ok(benchText.includes("关联项目（2）"), "ArtifactBench must render 关联项目（2） section for multi-repo run");
  assert.ok(benchText.includes("送检系统(2仓)"));

  const feDiffPill = findAll(
    benchTree,
    (vnode) => vnode.type === "Pressable" && vnode.props.accessibilityLabel === "切换 Diff 仓库 songjian-web",
  )[0];
  assert.ok(feDiffPill, "Diff repo selector pill for songjian-web must be rendered");
  await (feDiffPill.props.onPress as () => Promise<void> | void)();
  benchTree = renderBench();
  assert.deepEqual(benchHarness.calls.getDiff[0], { runId: "run-multi-bench", repoId: "proj-fe" });
  benchHarness.cleanupRefs(benchTree);
});

test("Artifact Bench exposes a working PR link during CI and omits illegal controls", async () => {
  const waiting = makeRun("run-ci-wait", {
    phase: "review", status: "ready", stopAt: "merge", remoteActivity: "automatic",
    prNumber: 99, prUrl: "https://github.com/org/repo/pull/99", prPlatform: "github",
    events: [{ id: "ci", phase: "review", slot: "host", kind: "ci_waiting",
      detail: "正在等待 PR CI 检查", at: "2026-12-16T15:00:00Z" }],
  });
  const h = createWorkbenchHarness({ runs: [waiting] });
  const { FactoryRunDetailShell } = h.artifactBenchMod as {
    FactoryRunDetailShell: (props: Record<string, unknown>) => unknown;
  };
  const render = (run: FactoryRun) => h.renderer.render({
    type: FactoryRunDetailShell, key: run.id,
    props: { theme: baseTheme, run, readOnly: false, onOpenAgent() {} },
  });
  const tree = render(waiting);
  assert.match(collectText(tree), /等待 CI/);
  assert.doesNotMatch(collectText(tree), /采纳交付|可以验收|自动交付中/);
  await (findPressableByText(tree, "查看合并请求").props.onPress as () => Promise<void>)();

  assert.deepEqual(h.calls.openExternalUrl, [waiting.prUrl]);

  const running = makeRun("run-stalled", { phase: "build", status: "running", events: [], createdAt: "2026-12-16T14:00:00Z", updatedAt: "2026-12-16T14:00:00Z" });
  h.setClockNowMs(Date.parse("2026-12-16T14:30:00Z"));
  const stalled = render(running);
  assert.match(collectText(stalled), /30 分钟前收到上次进度.*暂时不用操作/);
  assert.doesNotMatch(collectText(stalled), /重试/);
  await (findPressableByText(stalled, "暂停").props.onPress as () => Promise<void>)();
  assert.deepEqual(h.calls.controlRun, [{ runId: running.id, expectedRevision: running.revision, action: "pause" }]);
});

test("ArtifactBench renders overflow discard (without worktree cleanup) and remote recovery actions on reconcile pause", async () => {
  const pausedRun = makeRun("run-paused-drift", {
    revision: 7,
    phase: "review",
    status: "interrupted",
    worktreeIsolated: true,
    lastError: "远端对账暂停：api：PR #99 远端 HEAD 已变化，提交无法核实（期望 49376d0a，实际 7e611764）",
    remoteDelivery: [
      {
        projectId: "proj-alpha",
        workspaceId: "ws-1",
        cwd: "/workspace/wt-1",
        projectCwd: "/workspace/paseo-plus",
        branch: "factory/run-paused-drift",
        baseSha: "a".repeat(40),
        targetBranch: "main",
        headSha: "4".repeat(40),
        step: "create",
        requirementRevision: 1,
        platform: "github",
        host: "github.com",
        slug: "org/repo",
        prNumber: 99,
      },
    ],
  });

  const h = createWorkbenchHarness({ runs: [pausedRun] });
  const { FactoryRunDetailShell } = h.artifactBenchMod as {
    FactoryRunDetailShell: (props: Record<string, unknown>) => unknown;
  };
  let currentRun = pausedRun;
  let readOnly = false;
  const renderBench = () =>
    h.renderer.render({
      type: FactoryRunDetailShell,
      key: null,
      props: {
        theme: baseTheme,
        run: currentRun,
        readOnly,
        onOpenAgent: () => {},
      },
    });

  let tree = renderBench();
  (findPressableByText(tree, "更多").props.onPress as () => void)();
  tree = renderBench();
  const text = collectText(tree);
  assert.ok(text.includes("远端 PR 漂移 / 对账暂停"));
  assert.ok(text.includes("丢弃"));
  assert.ok(text.includes("同步远端 HEAD"));
  assert.ok(text.includes("确认外部已合并"));
  assert.ok(text.includes("确认外部已关闭"));

  await (findPressableByText(tree, "同步远端 HEAD").props.onPress as () => Promise<void> | void)();
  assert.deepEqual(h.calls.syncRemoteHead, [{ runId: "run-paused-drift", expectedRevision: 7 }]);

  await (findPressableByText(tree, "确认外部已合并").props.onPress as () => Promise<void> | void)();
  assert.deepEqual(h.calls.closeExternalPr[0], { runId: "run-paused-drift", expectedRevision: 7, outcome: "merged" });

  await (findPressableByText(tree, "确认外部已关闭").props.onPress as () => Promise<void> | void)();
  assert.deepEqual(h.calls.closeExternalPr[1], { runId: "run-paused-drift", expectedRevision: 7, outcome: "closed" });

  (findPressableByText(tree, "丢弃").props.onPress as () => void)();
  tree = renderBench();
  assert.equal(h.calls.discardRun.length, 0);
  (findPressableByText(tree, "立即执行").props.onPress as () => void)();
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(h.calls.discardRun.length, 1);
  assert.deepEqual(h.calls.discardRun[0], {
    runId: "run-paused-drift",
    expectedRevision: 7,
    cleanupWorktree: false,
  });

  currentRun = makeRun("run-missing-number", {
    phase: "review", status: "interrupted", revision: 8,
    lastError: "远端对账暂停：创建 PR 超时",
    remoteDelivery: pausedRun.remoteDelivery!.map((intent) => ({ ...intent, prNumber: undefined })),
  });
  tree = renderBench();
  assert.doesNotMatch(collectText(tree), /同步远端 HEAD|确认外部已合并|确认外部已关闭/);
  await (findPressableByText(tree, "继续").props.onPress as () => Promise<void>)();
  assert.deepEqual(h.calls.controlRun, [{ runId: currentRun.id, expectedRevision: 8, action: "resume" }]);

  for (const status of ["interrupted", "failed"] as const) {
    currentRun = makeRun("stale-" + status, {
      phase: "review", status, lastError: pausedRun.lastError, remoteDelivery: pausedRun.remoteDelivery,
      delivery: {
        mode: "push-pr", targetBranch: "main", prNumber: 99, prUrl: "https://github.com/org/repo/pull/99",
        prPlatform: "github", merged: true, prMergedBy: "external", commitSha: "a".repeat(40),
        worktreeCleaned: false, summary: "旧回执", at: pausedRun.createdAt,
      },
    });
    tree = renderBench();
    (findPressableByText(tree, "改动与预览").props.onPress as () => void)();
    tree = renderBench();
    const staleText = collectText(tree);
    assert.match(staleText, /GitHub #99 · 合并回执待核对/);
    assert.doesNotMatch(staleText, /· (外部)?已合并 ↗/);
    assert.doesNotMatch(staleText, /继续|重试/);
  }

  currentRun = makeRun("run-ready-drift", {
    revision: 8,
    phase: "review",
    status: "ready",
    lastError: null,
    remoteDelivery: pausedRun.remoteDelivery,
    events: [
      { id: "e1", at: "2026-12-16T15:00:00.000Z", phase: "review", slot: "host", kind: "pr_ready", detail: "ready" },
      { id: "e2", at: "2026-12-16T15:01:00.000Z", phase: "review", slot: "host", kind: "remote_head_drifted", detail: "drift" },
    ],
  });
  tree = renderBench();
  (findPressableByText(tree, "更多").props.onPress as () => void)();
  tree = renderBench();
  const readyText = collectText(tree);
  assert.ok(readyText.includes("远端 PR 漂移 / 对账暂停"));
  const discardButtons = findAll(
    tree,
    (vnode) => vnode.type === "Pressable" && collectText(vnode).trim() === "丢弃",
  );
  assert.equal(discardButtons.length, 1, "review/ready should not duplicate discard button");
  assert.match(readyText, /合并状态未确认/);
  assert.doesNotMatch(readyText, /采纳交付|可以验收/);

  readOnly = true;
  tree = renderBench();
  assert.doesNotMatch(collectText(tree), /丢弃/);
  for (const label of ["同步远端 HEAD", "确认外部已合并", "确认外部已关闭"]) {
    assert.equal(findPressableByText(tree, label).props.disabled, true);
  }
  h.cleanupRefs(tree);
});

test("FactoryRunDetailShell exposes PR status refresh and external merge closure for idle pr_ready runs", async () => {
  const idleRun = makeRun("run-idle-pr", {
    revision: 4,
    phase: "review",
    status: "ready",
    stopAt: "pr",
    prNumber: 79,
    prUrl: "https://github.com/org/repo/pull/79",
    prPlatform: "github",
    delivery: null,
    remoteDelivery: undefined,
    events: [
      { id: "e1", at: "2026-12-18T03:21:08.000Z", phase: "review", slot: "host", kind: "pr_ready", detail: "ready" },
    ],
  });
  const h = createWorkbenchHarness({ runs: [idleRun] });
  const { FactoryRunDetailShell } = h.artifactBenchMod as {
    FactoryRunDetailShell: (props: Record<string, unknown>) => unknown;
  };
  let currentRun = idleRun;
  const renderBench = () =>
    h.renderer.render({
      type: FactoryRunDetailShell,
      key: null,
      props: { theme: baseTheme, run: currentRun, readOnly: false, onOpenAgent: () => {} },
    });

  let tree = renderBench();
  const text = collectText(tree);
  assert.ok(text.includes("等待人工合并"));
  assert.ok(text.includes("刷新 PR 状态"));
  assert.ok(text.includes("确认外部已合并"));
  assert.ok(!text.includes("远端 PR 漂移 / 对账暂停"));

  await (findPressableByText(tree, "刷新 PR 状态").props.onPress as () => Promise<void> | void)();
  assert.deepEqual(h.calls.syncPrStatus, [{ runId: "run-idle-pr" }]);

  await (findPressableByText(tree, "确认外部已合并").props.onPress as () => Promise<void> | void)();
  assert.deepEqual(h.calls.closeExternalPr, [{ runId: "run-idle-pr", expectedRevision: 4, outcome: "merged" }]);

  currentRun = makeRun("run-idle-pr-merged", {
    revision: 5,
    phase: "done",
    status: "done",
    prNumber: 79,
    prUrl: "https://github.com/org/repo/pull/79",
    prPlatform: "github",
    delivery: {
      mode: "push-pr",
      targetBranch: "main",
      prUrl: "https://github.com/org/repo/pull/79",
      prPlatform: "github",
      prNumber: 79,
      prState: "merged",
      prMergedBy: "external",
      commitSha: "a".repeat(40),
      merged: true,
      worktreeCleaned: false,
      summary: "已人工确认外部合并",
      at: "2026-12-18T08:20:00.000Z",
    },
  });
  tree = renderBench();
  const mergedText = collectText(tree);
  assert.ok(mergedText.includes("外部已合并"));
  assert.ok(!mergedText.includes("已自动合并并清理"));
  h.cleanupRefs(tree);
});

test("Artifact Bench keeps the guarded reuse path for reloaded legacy PR receipts", async () => {
  const held = makeRun("run-legacy-remote", {
    phase: "review", status: "interrupted", stopAt: "pr",
    remoteActivity: "manual", legacyRemoteRecovery: true,
    lastError: "旧任务缺少远端交付意图；请核对原始 PR 回执",
    delivery: {
      mode: "push-pr", targetBranch: "main", prNumber: 99, prPlatform: "github",
      prUrl: "https://github.com/org/repo/pull/99", commitSha: "4".repeat(40),
      merged: false, worktreeCleaned: false, summary: "PR #99", at: "2026-12-16T15:00:00Z",
    },
  });
  const h = createWorkbenchHarness({ runs: [held] });
  const { FactoryRunDetailShell } = h.artifactBenchMod as {
    FactoryRunDetailShell: (props: Record<string, unknown>) => unknown;
  };
  const render = (run: FactoryRun) => h.renderer.render({
    type: FactoryRunDetailShell, key: run.id,
    props: { theme: baseTheme, run, readOnly: false, onOpenAgent() {} },
  });
  const pausedTree = render(held);
  assert.match(collectText(pausedTree), /合并状态未确认/);
  assert.doesNotMatch(collectText(pausedTree), /复用原 PR/);
  await (findPressableByText(pausedTree, "继续").props.onPress as () => Promise<void>)();
  assert.deepEqual(h.calls.controlRun, [{ runId: held.id, expectedRevision: held.revision, action: "resume" }]);

  const resumed = makeRun(held.id, {
    ...held, revision: held.revision + 1, status: "ready", lastError: null,
    checkRuns: [makeCheckRun()],
    review: { verdict: "approved", summary: "复核通过", blockers: [], advisories: [], unverified: [],
      commitSha: "4".repeat(40), at: "2026-12-16T15:00:00Z" },
    events: [{ id: "resume", phase: "review", slot: "user", kind: "run_resumed",
      detail: "一键续跑任务", at: "2026-12-16T15:01:00Z" }],
  });
  (findPressableByText(render(resumed), "采纳交付").props.onPress as () => void)();
  const readyTree = render(resumed);
  await (findPressableByText(readyTree, "复用原 PR").props.onPress as () => Promise<void>)();
  assert.deepEqual(h.calls.acceptRun, [{
    runId: held.id, expectedRevision: resumed.revision, mode: "push-pr", cleanupWorktree: false,
  }]);
  const receiptMissing = render({ ...resumed, delivery: null, prNumber: 99 });
  assert.doesNotMatch(collectText(receiptMissing), /复用原 PR|采纳交付/);
  h.cleanupRefs(receiptMissing);
});

test("workbench batch cleanup preselects safe rows, reports actual skips and confirms record deletion", async () => {
  const runs = ["clean", "dirty", "changed", "delete"].map((id) => makeRun(id, {
    title: id, status: "ready", phase: "review",
  }));
  const h = createWorkbenchHarness({ runs, batchCleanup: true });
  const render = () => h.renderer.render({ type: h.screenMod.FactoryScreen, key: null, props: h.screenProps() });
  const button = (tree: unknown, label: string) => findAll(tree, (node) =>
    node.type === "Pressable" && node.props.accessibilityRole === "button" &&
    (node.props.accessibilityLabel === label || collectText(node).trim() === label))[0]!;
  const press = (node: VNode) => (node.props.onPress as () => void)();
  let tree = render();
  h.feedState.connectionState = "reconnecting";
  assert.equal(button(render(), "批量清理"), undefined);
  h.feedState.connectionState = "connected";
  tree = render();
  press(button(tree, "批量清理"));
  render();
  await new Promise((resolve) => setImmediate(resolve));
  tree = render();
  const checkbox = (id: string) => findAll(tree, (node) =>
    node.props.accessibilityRole === "checkbox" && node.props.accessibilityLabel === id)[0]!;
  assert.deepEqual(checkbox("dirty").props.accessibilityState, { checked: false, disabled: true });
  assert.deepEqual(checkbox("clean").props.accessibilityState, { checked: true, disabled: false });
  press(checkbox("delete"));
  press(button(render(), "放弃并归档（保留代码）"));
  await new Promise((resolve) => setImmediate(resolve));
  tree = render();
  assert.equal(h.calls.discardRuns.length, 1);
  assert.deepEqual(new Set((h.calls.discardRuns[0] as { runIds: string[] }).runIds), new Set(["clean", "changed"]));
  assert.match(collectText(tree), /已放弃并归档 1 项，跳过 1 项/);
  assert.match(collectText(tree), /changed：工作树有未提交改动/);
  assert.equal(checkbox("changed").props.disabled, true);
  press(checkbox("delete"));
  press(button(render(), "永久删除记录（保留代码）"));
  assert.deepEqual(h.calls.deleteRuns, []);
  tree = render();
  assert.equal(button(tree, "放弃并归档（保留代码）"), undefined);
  assert.ok(button(tree, "取消"));
  assert.ok(button(tree, "确认永久删除"));
  press(button(tree, "取消"));
  assert.deepEqual(h.calls.deleteRuns, []);
  tree = render();
  assert.ok(button(tree, "放弃并归档（保留代码）"));
  assert.ok(button(tree, "永久删除记录（保留代码）"));
  press(button(tree, "永久删除记录（保留代码）"));
  press(button(render(), "确认永久删除"));
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(h.calls.deleteRuns, [{ runIds: ["delete"], protectPendingWorktrees: true }]);
  assert.match(collectText(render()), /已永久删除记录 1 项/);
});

test("session detail channels reuse recent idle data and release evicted, expired and removed runs", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  type StoreModule = typeof import("./store");
  type FactoryStore = ReturnType<StoreModule["createFactoryStore"]>;
  type DetailHandle = ReturnType<StoreModule["useFactorySessionDetail"]>;
  const exports: Record<string, unknown> = {};
  let store: FactoryStore;
  let unsubscribe: () => void;
  let read: () => DetailHandle;
  compileTsx("./store.ts")(exports, (id) => {
    switch (id) {
      case "@getpaseo/plugin": return { settingsRpc: () => ({}) };
      case "../../shared/factory": return sharedFactory;
      case "./model": return factoryModel;
      case "./host-registry": return factoryHostRegistry;
      case "react": return {
        createContext: () => ({}),
        useContext: () => store,
        useMemo: (compute: () => unknown) => compute(),
        useSyncExternalStore: (subscribe: (fn: () => void) => () => void, snapshot: typeof read) => {
          read = snapshot;
          unsubscribe = subscribe(() => {});
          return snapshot();
        },
      };
      default: throw new Error(`Unexpected module ${id}`);
    }
  });
  const { createFactoryStore, useFactorySessionDetail } = exports as unknown as StoreModule;
  const pending = new Map<string, (detail: FactorySessionDetail) => void>();
  store = createFactoryStore({
    rpc: (_contract: unknown, input: { runId: string; agentId: string }) => {
      return new Promise<FactorySessionDetail>((resolve) => { pending.set(input.runId, resolve); });
    },
  } as unknown as Parameters<typeof createFactoryStore>[0]);
  t.after(() => store.dispose());
  async function fill(runId: string) {
    const detail = { runId, agentId: "agent", error: null } as FactorySessionDetail;
    pending.get(runId)?.(detail);
    await yieldToEventLoop();
    assert.deepEqual(read().detail, detail);
  }

  useFactorySessionDetail("pinned", "agent");
  const stopPinned = unsubscribe!;
  await fill("pinned");
  useFactorySessionDetail("oldest", "agent");
  await fill("oldest");
  unsubscribe!();
  for (let i = 0; i < 32; i++) {
    useFactorySessionDetail(`idle-${i}`, "agent");
    await fill(`idle-${i}`);
    unsubscribe!();
  }
  useFactorySessionDetail("idle-31", "agent");
  assert.equal(read!().detail?.runId, "idle-31");
  unsubscribe!();
  useFactorySessionDetail("oldest", "agent");
  assert.equal(read!().detail, null);
  unsubscribe!();

  useFactorySessionDetail("pinned", "agent");
  assert.equal(read!().detail?.runId, "pinned");
  unsubscribe!();
  stopPinned();
  t.mock.timers.tick(60_001);
  const handle = useFactorySessionDetail("pinned", "agent");
  assert.equal(read!().detail, null);
  await fill("pinned");
  const refresh = handle.refresh();
  store.removeRuns(["pinned"]);
  pending.get("pinned")?.({ runId: "pinned" } as FactorySessionDetail);
  await refresh;
  assert.equal(read!().detail, null);
  unsubscribe!();
});

test("任务详情在自动执行、等待、失败及完成时原地展示同一份规划", () => {
  const plan = sharedFactory.FactoryPlanSchema.parse({
    summary: "规划摘要示例", steps: ["执行步骤示例"], acceptance: ["验收标准示例"],
  });
  const states = [
    { phase: "build", status: "running", plan },
    { phase: "prepare", status: "needs_input", plan },
    { phase: "build", status: "failed", plan },
    { phase: "done", status: "done", plan },
    { phase: "prepare", status: "running", plan: null },
  ] as const;
  for (const state of states) {
    const run = makeRun("plan-test", state);
    const h = createWorkbenchHarness({ runs: [run] });
    const render = () => h.renderer.render({
      type: h.artifactBenchMod.FactoryRunDetailShell, key: run.id,
      props: { theme: baseTheme, run, readOnly: true, onOpenAgent() {} },
    });
    const tree = render();
    assert.doesNotMatch(collectText(tree), /执行步骤示例|验收标准示例/);
    (findPressableByText(tree, "查看规划").props.onPress as () => void)();
    const opened = render();
    if (state.plan) {
      assert.equal(collectText(opened).match(/规划摘要示例/g)?.length, 1);
      assert.match(collectText(opened), /执行步骤示例.*验收标准示例/);
    } else {
      assert.match(collectText(opened), /暂无规划/);
    }
    (findPressableByText(opened, "收起规划").props.onPress as () => void)();
    assert.doesNotMatch(collectText(render()), /执行步骤示例|暂无规划/);
    assert.deepEqual(h.calls.controlRun, []);
  }
});

test("工作台首屏展示具体阻塞和无预览交付入口，展开后仍须确认", () => {
  const ready = makeRun("ready-report", {
    phase: "review", status: "ready", executionKind: "ops-local",
    review: { verdict: "approved", blockers: [], summary: "复核完成", advisories: [], unverified: [], commitSha: null, at: "2026-12-19" },
    preview: null, prUrl: null, delivery: null,
  });
  const blocked = makeRun("blocked-report", {
    ...ready, id: "blocked-report",
    review: { verdict: "rework", blockers: ["明细报表缺少日期。"], summary: "待修正",
      advisories: [], unverified: [], commitSha: null, at: "2026-12-19T06:00:00Z" },
  });
  const h = createWorkbenchHarness({ runs: [ready, blocked] });
  const render = (run: typeof ready, readOnly = false) => h.renderer.render({
    type: h.artifactBenchMod.FactoryRunDetailShell, key: run.id,
    props: { theme: baseTheme, run, readOnly, onOpenAgent() {} },
  });
  assert.match(collectText(render(blocked)), /明细报表缺少日期。/);
  const tree = render(ready, true);
  assert.doesNotMatch(collectText(tree), /保存报告/);
  (findPressableByText(render(ready), "采纳交付").props.onPress as () => void)();
  const connected = render(ready);
  const confirmation = findPressableByText(connected, "保存报告并结束");
  assert.equal(confirmation.props.disabled, false);
  assert.ok(collectText(connected).indexOf("保存报告并结束") < collectText(connected).indexOf("查看规划"));
  assert.doesNotMatch(collectText(render(ready, true)), /保存报告并结束/);
  assert.deepEqual(h.calls.acceptRun, []);
});

test("narrow search stays on the list, reveals completed matches and can be cleared", () => {
  const active = makeRun("active-search", { title: "正在导入", phase: "build", status: "running" });
  const done = makeRun("done-search", { title: "CSV 报表", phase: "done", status: "done" });
  const h = createWorkbenchHarness({ runs: [active, done] });
  const render = () => h.renderer.render({
    type: h.screenMod.FactoryScreen, key: null,
    props: h.screenProps({ layout: { compact: true }, params: { runId: active.id } }),
  });
  const inputs = (tree: unknown) => findAll(tree, (node) => node.type === "TextInput" && node.props.accessibilityLabel === "搜索任务");
  let tree = render();
  assert.equal(inputs(tree).length, 0);
  (findPressableByText(tree, "任务列表").props.onPress as () => void)();
  tree = render();
  const search = inputs(tree)[0]!;
  (search.props.onChangeText as (value: string) => void)("no match");
  tree = render();
  assert.match(collectText(tree), /没有匹配的任务/);
  const [clear] = findAll(tree, (node) => node.type === "Pressable" && node.props.accessibilityLabel === "清空搜索");
  (clear!.props.onPress as () => void)();
  assert.match(collectText(render()), /正在导入/);
  (search.props.onChangeText as (value: string) => void)("CSV");
  tree = render();
  assert.match(collectText(tree), /CSV 报表/);
  assert.doesNotMatch(collectText(tree), /正在导入/);
});

test("看板全宽详情搜索无匹配时显示空态，清空后恢复所选任务且不展开列表", () => {
  const other = makeRun("other", { title: "其他任务", phase: "prepare", status: "needs_input" });
  const selected = makeRun("selected", { title: "看板选中任务", phase: "build", status: "running" });
  const h = createWorkbenchHarness({ runs: [other, selected] });
  const render = () => h.renderer.render({ type: h.screenMod.FactoryScreen, key: null, props: h.screenProps() });
  const [root] = findAll(render(), node => node.type === "View" && typeof node.props.onLayout === "function");
  (root.props.onLayout as (event: unknown) => void)({ nativeEvent: { layout: { width: 1200 } } });
  (findPressableByText(render(), "看板").props.onPress as () => void)();
  (findPressableByText(render(), selected.title).props.onPress as () => void)();
  const detail = render();
  assert.match(collectText(detail), /返回看板.*展开任务列表.*看板选中任务/s);
  (findInputByLabel(detail, "搜索任务").props.onChangeText as (value: string) => void)("no match");
  const empty = render();
  const text = collectText(empty);
  assert.equal(text.match(/没有匹配的任务/g)?.length, 1);
  assert.doesNotMatch(text, /看板选中任务|其他任务|还没有任务|流水线进度/);
  assert.match(text, /返回看板.*展开任务列表/s);
  const [clear] = findAll(empty, node => node.type === "Pressable" && node.props.accessibilityLabel === "清空搜索");
  (clear.props.onPress as () => void)();
  const restored = collectText(render());
  assert.match(restored, /返回看板.*展开任务列表.*看板选中任务.*流水线进度/s);
  assert.doesNotMatch(restored, /其他任务|没有匹配的任务/);
});

test("desktop search matches the visible status and restores the selected detail when cleared", () => {
  const active = makeRun("desktop-search", { title: "当前会话任务", phase: "build", status: "running" });
  const ready = makeRun("ready-search", {
    title: "预览候选任务", phase: "review", status: "ready",
    preview: { status: "ready", source: "remote-docker", url: "https://example.com", updatedAt: active.createdAt, note: null },
    review: { verdict: "approved", summary: "已复核", blockers: [], advisories: [], unverified: [], commitSha: null, at: active.createdAt },
    checkRuns: [makeCheckRun()],
  });
  const h = createWorkbenchHarness({ runs: [active, ready] });
  const render = () => h.renderer.render({ type: h.screenMod.FactoryScreen, key: null,
    props: h.screenProps({ params: { runId: active.id } }) });
  const [root] = findAll(render(), (node) => node.type === "View" && typeof node.props.onLayout === "function");
  (root!.props.onLayout as (event: unknown) => void)({ nativeEvent: { layout: { width: 1200 } } });
  const [search] = findAll(render(), (node) => node.type === "TextInput" && node.props.accessibilityLabel === "搜索任务");
  const change = search!.props.onChangeText as (value: string) => void;
  change("可查看效果");
  assert.match(collectText(render()), /预览候选任务/);
  assert.doesNotMatch(collectText(render()), /当前会话任务/);
  change("no match");
  assert.match(collectText(render()), /没有匹配的任务/);
  assert.doesNotMatch(collectText(render()), /当前会话任务|预览候选任务/);
  change("");
  assert.match(collectText(render()), /当前会话任务/);
});

test("search group headings are static and preserve the rail's prior collapse state", () => {
  const run = makeRun("paused-search", { title: "整理资料分类", phase: "build", status: "interrupted" });
  const h = createWorkbenchHarness({ runs: [run] });
  const render = () => h.renderer.render({ type: h.screenMod.FactoryScreen, key: null,
    props: h.screenProps({ params: { runId: run.id } }) });
  const [root] = findAll(render(), (node) => node.type === "View" && typeof node.props.onLayout === "function");
  (root!.props.onLayout as (event: unknown) => void)({ nativeEvent: { layout: { width: 1200 } } });
  const group = (tree: unknown) => findAll(tree,
    (node) => node.type === "Pressable" && collectText(node).includes("待处理"));
  (group(render())[0]!.props.onPress as () => void)();
  assert.equal((group(render())[0]!.props.accessibilityState as { expanded: boolean }).expanded, false);
  const change = findInputByLabel(render(), "搜索任务").props.onChangeText as (value: string) => void;
  change("已暂停");
  assert.equal(group(render()).length, 0);
  assert.match(collectText(render()), /待处理.*整理资料分类/);
  change("");
  assert.equal((group(render())[0]!.props.accessibilityState as { expanded: boolean }).expanded, false);
});

test("read-only change stats are static and a clean pause stays neutral", () => {
  const run = makeRun("paused-diff", {
    phase: "build", status: "interrupted",
    diffStats: { fileCount: 1, insertions: 2, deletions: 1,
      files: [{ path: "src/example.ts", status: "M", insertions: 2, deletions: 1 }] },
  });
  const h = createWorkbenchHarness({ runs: [run] });
  const render = () => h.renderer.render({
    type: h.artifactBenchMod.FactoryRunDetailShell, key: run.id,
    props: { theme: baseTheme, run, readOnly: true, onOpenAgent() {} },
  });
  const tree = render();
  assert.match(collectText(tree), /已暂停/);
  assert.doesNotMatch(collectText(tree), /已暂停[：:]|可继续/);
  (findPressableByText(tree, "改动与预览").props.onPress as () => void)();

  const details = render();
  assert.match(collectText(details), /文件改动.*1\s+文件/);
  assert.equal(findAll(details, (node) => node.type === "Pressable" && collectText(node).includes("文件改动")).length, 0);
  assert.deepEqual(h.calls.getDiff, []);
  assert.match(collectText(tree), /流水线进度/);
  assert.equal(findAll(tree, (node) => node.type === "Pressable" && /1\. 规划|2\. 实现|3\. 复核/.test(collectText(node))).length, 0);

});

test("workbench details show only additional sanitized failure information", () => {
  const csv = "CSV 导入失败：样本缺少“日期”列，写入已停止。";
  const api = "API request failed: server returned 503.";
  for (const [error, summary, detail] of [
    [csv, csv, null],
    [api + "\n  at sync (/private/sync.ts:12:3)\nAuthorization: Bearer example-secret", "服务暂时连不上。", api],
  ] as const) {
    const run = makeRun("details-failure", { phase: "build", status: "failed", lastError: error });
    const h = createWorkbenchHarness({ runs: [run] });
    const render = () => h.renderer.render({
      type: h.artifactBenchMod.FactoryRunDetailShell, key: run.id,
      props: { theme: baseTheme, run, readOnly: true, onOpenAgent() {} },
    });
    const initial = render();
    assert.equal(collectText(initial).split(summary).length - 1, 1);
    if (detail) assert.ok(!collectText(initial).includes(detail));
    (findPressableByText(initial, "事件与调度").props.onPress as () => void)();

    const expanded = collectText(render());
    assert.equal(expanded.split(summary).length - 1, 1);
    if (detail) assert.ok(expanded.includes(detail));
    assert.doesNotMatch(expanded, /private\/sync|Authorization|example-secret/);
  }
});

test("desktop board only exposes archive and cleanup actions on a healthy connection", () => {
  const h = createWorkbenchHarness({ runs: [
    makeRun("done", { phase: "done", status: "done" }),
    makeRun("waiting", { phase: "review", status: "ready" }),
  ] });
  const render = () => h.renderer.render({
    type: h.screenMod.FactoryScreen, key: null, props: h.screenProps(),
  });
  const [root] = findAll(render(), (node) => node.type === "View" && typeof node.props.onLayout === "function");
  (root!.props.onLayout as (event: unknown) => void)({ nativeEvent: { layout: { width: 1200 } } });
  (findPressableByText(render(), "看板").props.onPress as () => void)();
  const actions = (tree: unknown) => findAll(tree, (node) => node.type === "Pressable" &&
    /^(归档|批量清理|全部归档)$/.test(collectText(node).trim()));
  assert.equal(actions(render()).length, 3);
  h.feedState.connectionState = "reconnecting";
  assert.equal(actions(render()).length, 0);
  h.feedState.connectionState = "connected";
  h.feedState.error = "连接超时";
  assert.equal(actions(render()).length, 0);
  h.feedState.error = null;
  assert.equal(actions(render()).length, 3);
});


test("technical preview row shows a failed launch and never opens a stale URL", () => {
  const preview = {
    source: "local-host", url: "https://preview.example.test", note: "示例", updatedAt: "2026-12-16T15:15:00.000Z",
  } as const;
  for (const [state, envName, value, tone, opens] of [
    ["failed", undefined, "启动失败", "danger", false],
    ["failed", "隔离预览", "隔离预览 · 启动失败", "danger", false],
    ["ready", "隔离预览", "隔离预览 · 打开 ↗", "foreground", true],
    [null, "隔离预览", "隔离预览 · 待同步", "muted", false],
    [null, undefined, "未配置", "muted", false],
  ] as const) {
    const run = makeRun("preview-state", {
      phase: "review", status: "ready", previewEnvName: envName,
      preview: state ? { ...preview, status: state } : null,
    });
    const h = createWorkbenchHarness({ runs: [run] });
    const render = () => h.renderer.render({
      type: h.artifactBenchMod.FactoryRunDetailShell, key: run.id,
      props: { theme: baseTheme, run, readOnly: true, onOpenAgent() {} },
    });
    (findPressableByText(render(), "改动与预览").props.onPress as () => void)();

    const tree = render();
    const [row] = findAll(tree, (node) => node.type === "View" &&
      Array.isArray(node.props.children) &&
      node.props.children.some((child) => isVNode(child) && child.type === "Text" &&
        child.props.children === "Preview 实时预览"));
    assert.ok(row);
    const [label] = findAll(row, (node) => node.type === "Text" && node.props.children === value);
    const tokens = uiTokens.createUiTokens(uiTokens.readableSurfaceTheme(baseTheme));
    assert.ok(label, value);
    assert.equal((label.props.style as { color: string }).color, tokens[tone]);
    assert.equal(findAll(tree, (node) => node.type === "Pressable" &&
      collectText(node).includes("Preview 实时预览")).length, Number(opens));
  }
});

test("workbench shows the review-ready outcome before the build summary and in technical details", () => {
  const at = "2026-12-19T05:00:00Z";
  const base = makeRun("preview-priority", {
    phase: "review", status: "ready",
    review: { verdict: "approved", summary: "复核记录", blockers: [], advisories: [], unverified: [], commitSha: null, at },
    preview: { status: "failed", url: null, source: "local-host", note: null, updatedAt: at },
  });
  for (const [run, expected] of [
    [base, "未跑自动检查"],
    [{ ...base, executionKind: "ops-local" as const }, "预览失败"],
  ] as const) {
    const h = createWorkbenchHarness({ runs: [run] });
    const render = () => h.renderer.render({
      type: h.artifactBenchMod.FactoryRunDetailShell, key: run.id,
      props: { theme: baseTheme, run, readOnly: true, onOpenAgent() {} },
    });
    const initial = render();
    const text = collectText(initial);
    assert.ok(text.includes(expected) && text.indexOf(expected) < text.indexOf("复核记录"), text);
    (findPressableByText(initial, "复核与检查").props.onPress as () => void)();
    assert.ok(collectText(render()).includes(expected));
    assert.match(collectText(render()), /复核结论.*复核记录/s);
  }
});

test("FactoryStartModal hides Bot workspace projects while keeping normal repos visible", () => {
  const h = createWorkbenchHarness();
  h.setProjects([
    {
      id: "prj-normal",
      hostId: "local-host",
      displayName: "petauron/dev/telegram-bot",
      rootPath: "/srv/repos/petauron/dev/telegram-bot",
      kind: "git",
    },
    {
      id: "prj-bot-shared",
      hostId: "local-host",
      displayName: "bots",
      rootPath: "/srv/data/bot-workspaces",
      kind: "directory",
    },
    {
      id: "prj-bot-aming",
      hostId: "local-host",
      displayName: "bots/阿明",
      rootPath: "/srv/data/bot-workspaces/bot-aming-poyokon",
      kind: "directory",
    },
  ]);
  const tree = h.renderer.render({
    type: h.startModalMod.FactoryStartModal,
    key: "start-modal-bot-filter",
    props: {
      open: true,
      hostId: "local-host",
      theme: baseTheme,
      onClose() {},
      onStarted() {},
    },
  });
  const text = collectText(tree);
  assert.match(text, /petauron\/dev\/telegram-bot/);
  assert.doesNotMatch(text, /bots\/阿明/);
  assert.doesNotMatch(text, /bot-workspaces/);
});

test("复核页任务清单展示目标、已开发、摘要、当前、剩余和排除项", () => {
  const plan = sharedFactory.FactoryPlanSchema.parse({
    goal: "完成借阅", summary: "登记借阅", steps: ["借阅"], acceptance: ["检索", "登记", "查询"],
    items: [
      { id: "M1", criterion: "检索", state: "ready", detail: "已补齐检索接口" },
      { id: "M2", criterion: "登记", state: "pending" },
      { id: "M3", criterion: "查询", state: "pending" },
    ], nonGoals: ["预约"],
  });
  const run = makeRun("library", { phase: "build", status: "running", activeSlot: "builder", plan });
  const h = createWorkbenchHarness({ runs: [run] });
  const tree = h.renderer.render({
    type: h.artifactBenchMod.FactoryRunDetailShell, key: run.id,
    props: { theme: baseTheme, run, readOnly: true, onOpenAgent() {} },
  });
  (findPressableByText(tree, "复核与检查").props.onPress as () => void)();
  const text = collectText(h.renderer.rerender());
  for (const label of ["完成借阅", "已开发 1/3 · 剩余 2 项", "已开发", "已补齐检索接口", "M2", "当前", "剩余", "排除项", "预约"]) assert.ok(text.includes(label), label);
  assert.doesNotMatch(text, /待复核/);
});

test("清单按开发期与复核期语义计数，只有执行中的开发项高亮，折叠保留剩余项和规划", () => {
  const plan = sharedFactory.FactoryPlanSchema.parse({
    goal: "完成借阅", summary: "登记借阅", steps: ["借阅"], acceptance: ["检索", "登记", "查询", "归还"],
    items: [
      { id: "M1", criterion: "检索", state: "verified" },
      { id: "M2", criterion: "登记", state: "ready", detail: "登记表单已接入" },
      { id: "M3", criterion: "查询", state: "pending" },
      { id: "M4", criterion: "归还", state: "pending" },
    ], nonGoals: ["预约"],
  });
  for (const [phase, status, activeSlot] of [
    ["build", "running", "builder"], ["build", "running", null],
    ["build", "interrupted", "builder"], ["build", "failed", null],
    ["build", "running", "reviewer"], ["build", "interrupted", "reviewer"],
    ["review", "running", null], ["review", "ready", null],
    ["prepare", "needs_input", null], ["canceled", "canceled", null],
    ["done", "done", null], ["canceled", "running", null], ["build", "canceled", "builder"],
    ["build", "done", null],
  ] as const) {
    const run = makeRun("library", { phase, status, activeSlot, plan });
    const h = createWorkbenchHarness({ runs: [run] });
    let tree = h.renderer.render({
      type: h.artifactBenchMod.FactoryRunDetailShell, key: run.id,
      props: { theme: baseTheme, run, readOnly: true, onOpenAgent() {} },
    });
    (findPressableByText(tree, "复核与检查").props.onPress as () => void)();
    tree = h.renderer.rerender();
    const copy = collectText(tree);
    const inBuild = phase === "build" && activeSlot !== "reviewer" && status !== "canceled" && status !== "done";
    const active = inBuild && status === "running";
    assert.match(copy, inBuild ? /已开发 2\/4 · 已验收 1 · 剩余 2 项/ : /已验收 1\/4 · 剩余 3 项/);
    assert.match(copy, inBuild ? /M1 · 已验收.*M2 · 已开发.*登记表单已接入.*M4 · 未开始/ : /M1 · 已验收.*M2 · 待复核.*M4 · 未开始/);
    if (!inBuild) assert.doesNotMatch(copy, /登记表单已接入/);
    assert.match(copy, active ? /M3 · 当前/ : /M3 · 未开始/);
    assert.equal(copy.match(/M\d+ · 当前/g)?.length ?? 0, active ? 1 : 0);
    const icons = findAll(tree, node => node.type === "Icon").map(node => node.props.name);
    assert.ok(icons.includes("Lock"));
    assert.equal(icons.includes("CircleDot"), active);
    assert.equal(icons.includes("Check"), inBuild);
    assert.equal(icons.includes("Clock"), !inBuild);
    const barTokens = uiTokens.createUiTokens(baseTheme);
    assert.equal(findAll(tree, node => {
      const style = node.props.style as { width?: string; backgroundColor?: string } | undefined;
      return node.type === "View" && style?.width === (inBuild ? "50%" : "25%") &&
        style?.backgroundColor === (inBuild ? barTokens.statusInfo : barTokens.statusSuccess);
    }).length, 1);
    (findPressableByText(tree, "收起已验收").props.onPress as () => void)();
    const collapsed = h.renderer.rerender();
    assert.doesNotMatch(collectText(collapsed), /M1 · 已验收/);
    assert.match(collectText(collapsed), inBuild ? /展开已验收.*M2 · 已开发.*排除项.*查看规划/ : /展开已验收.*M2 · 待复核.*排除项.*查看规划/);
    (findPressableByText(collapsed, "展开已验收").props.onPress as () => void)();
    assert.match(collectText(h.renderer.rerender()), /M1 · 已验收/);
  }
});

test("workbench points to the current worker for authorization and keeps save local with explicit confirmation", async () => {
  const waiting = makeRun("permission", {
    phase: "build", status: "running", activeSlot: "builder", activeAgentId: "worker", leadAgentId: "lead",
    events: [{ id: "p", phase: "build", slot: "builder", kind: "permission_waiting", detail: "internal-command", at: "2026-12-21" }],
  });
  const ready = makeRun("verified", {
    phase: "review", status: "ready", stopAt: "preview", worktreeIsolated: true,
    review: { verdict: "approved", summary: "复核完成", blockers: [], advisories: [], unverified: [], commitSha: null, at: "2026-12-21" },
    checkRuns: [makeCheckRun({ passed: 5, failed: 0 })],
  });
  const h = createWorkbenchHarness({ runs: [waiting, ready] });
  const opened: string[] = [];
  const render = (run: FactoryRun) => h.renderer.render({
    type: h.artifactBenchMod.FactoryRunDetailShell, key: run.id,
    props: { theme: baseTheme, run, readOnly: false, onOpenAgent: (id: string) => opened.push(id) },
  });
  const card = render(waiting);
  assert.match(collectText(card), /需要授权.*查看授权请求/s);
  (findPressableByText(card, "更多").props.onPress as () => void)();
  assert.match(collectText(render(waiting)), /先暂停/);
  assert.doesNotMatch(collectText(card), /internal-command|暂时不用操作/);
  (findPressableByText(card, "查看授权请求").props.onPress as () => void)();
  assert.deepEqual(opened, ["worker"]);
  assert.deepEqual(h.calls.controlRun, []);

  const blocked = render({ ...ready, checkRuns: [] });
  (findPressableByText(blocked, "复核与检查").props.onPress as () => void)();
  assert.match(collectText(render({ ...ready, checkRuns: [] })), /帮我修好并检查/);
  assert.doesNotMatch(collectText(blocked), /保存成果|保存到本地并结束/);
  (findPressableByText(render(ready), "采纳交付").props.onPress as () => void)();
  assert.deepEqual(h.calls.acceptRun, []);
  const confirm = render(ready);
  assert.match(collectText(confirm), /改动只保存在本地/);
  assert.doesNotMatch(collectText(confirm), /工作树|保留分支|推送|合并/);
  (findPressableByText(confirm, "保存到本地并结束").props.onPress as () => void)();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(h.calls.acceptRun, [{ runId: ready.id, expectedRevision: ready.revision, mode: "keep-branch",
    cleanupWorktree: h.feedState.settings.cleanupWorktreeOnFinish }]);
});

test("design inbox handles standalone sidebar, subscription states, layout threshold, drafts and guarded writes", async () => {
  const h = createWorkbenchHarness();
  const theme = { colors: { ...baseTheme.colors, accent: baseTheme.colors.surface0 } };
  const opened: unknown[] = [];
  const renderSidebar = (active = false) => h.renderer.render({
    type: h.inboxMod.DesignInboxSidebarItem as (props: Record<string, unknown>) => unknown,
    key: "sidebar",
    props: {
      theme,
      host: { id: "host-1" },
      currentScreen: active ? { screenId: inbox.DESIGN_INBOX_SCREEN_ID } : null,
      openScreen: (route: unknown) => opened.push(route),
    },
  });
  const sidebarTree = renderSidebar();
  const sidebarRow = findAll(sidebarTree, node => node.type === "SidebarRow")[0];
  assert.equal(sidebarRow.props.label, "设计学习");
  assert.equal(sidebarRow.props.icon, "BookOpen");
  assert.equal(sidebarRow.props.trailing, null);
  (sidebarRow.props.onPress as () => void)();
  assert.deepEqual(opened, [{ screenId: inbox.DESIGN_INBOX_SCREEN_ID }]);
  const settings = inbox.designSettings.parse({ enabled: true, intervalHours: 24, target: "~/anti-patterns.jsonl" });
  const item = inbox.proposal.parse({
    id: "ap-review", revision: 0, createdAt: new Date().toISOString(), fingerprint: "fingerprint",
    status: "pending", source: { kind: "factory-rework", runId: "r1" }, diffSummary: "列表被裁切",
    draft: { id: "ap-review", title: "处理溢出", category: "layout", platforms: ["web"], components: ["list"],
      severity: "P1", dont: "固定宽度", do: "自适应", enforcement: "gate3_visual", graduation_hint: "检查窄屏" },
  });
  h.inboxFeed.push({ settings, items: [item], radar: {} });
  assert.equal(collectText(findAll(renderSidebar(true), node => node.type === "SidebarRow")[0].props.trailing).trim(), "1");
  h.inboxFeed.state = { status: "error", error: new Error("storage failed") };
  assert.equal((findAll(renderSidebar(), node => node.type === "SidebarRow")[0].props.trailing as { props: { name: string } }).props.name, "AlertCircle");

  h.inboxFeed.state = { status: "live" };
  const render = () => h.renderer.render({ type: h.inboxMod.DesignInboxScreen as (props: Record<string, unknown>) => unknown, key: "screen",
    props: h.screenProps({ theme }) });
  const button = (label: string) => findPressableByText(render(), label === "抛弃" ? /^\s*抛弃\s*$/ : label);
  const press = (label: string) => (button(label).props.onPress as () => void)();
  const type = (label: string, text: string) =>
    (findInputByLabel(render(), label).props.onChangeText as (value: string) => void)(text);
  const resize = (width: number) => {
    const view = findAll(render(), node => typeof node.props.onLayout === "function")[0];
    (view.props.onLayout as (event: unknown) => void)({ nativeEvent: { layout: { width } } });
  };
  assert.ok(findAll(render(), node => node.props.accessibilityLabel === "正在加载设计提案").length);
  h.inboxFeed.state = { status: "error", error: new Error("storage failed") };
  assert.match(collectText(render()), /storage failed/);
  press("重试");
  h.inboxFeed.state = { status: "live" };
  h.inboxFeed.push({ error: "无法读取设计收件箱" });
  assert.match(collectText(render()), /无法读取设计收件箱/);
  press("重试");
  h.inboxFeed.push({ settings, items: [], radar: {} });
  assert.doesNotMatch(collectText(render()), /无法读取设计收件箱/);
  assert.match(collectText(render()), /今日精选/);
  assert.doesNotMatch(collectText(render()), /立即扫描/);
  assert.equal(findAll(render(), node => node.props.accessibilityRole === "tab").length, 6);
  press("体验前后对比");
  press("打开草稿");
  assert.match(collectText(render()), /暂无话题.*正在编辑/s);
  press("回到点击前");
  assert.doesNotMatch(collectText(render()), /暂无话题/);
  press("返回上一页");
  press("视觉");
  assert.match(collectText(render()), /字号相同/);
  assert.doesNotMatch(collectText(render()), /日程再密/);
  const libraryTab = () => findAll(render(), node => node.props.accessibilityLabel === "知识库")[0];
  (libraryTab().props.onPress as () => void)();
  const [tabText] = findAll(libraryTab(), node => node.type === "Text");
  assert.equal((tabText.props.style as { color: string }).color, theme.colors.statusSuccess);
  press("立即扫描");
  assert.equal(button("立即扫描").props.disabled, true);
  await yieldToEventLoop();
  h.inboxFeed.push({ settings, items: [item], radar: {} });
  resize(839);
  assert.doesNotMatch(collectText(render()), /应用到规范库/);
  press("处理溢出");
  assert.doesNotMatch(collectText(render()), /应用到规范库/);
  assert.match(collectText(render()), /先改进并提炼工单/);
  const direction = () => (findAll(render(), node => node.props.testID === "design-comparison")[0].props.style as { flexDirection: string }).flexDirection;
  assert.equal(direction(), "row");
  resize(390);
  assert.equal(direction(), "column");
  assert.match(collectText(render()), /Avoid · DON'T/);
  assert.match(collectText(render()), /Prefer · DO/);
  press("提案列表");
  resize(840);
  assert.match(collectText(render()), /规则用于指导开发/);
  press("待确认");
  type("搜索提案", "列表");
  press("处理溢出");
  assert.equal(direction(), "row");
  resize(1440);
  assert.equal(direction(), "row");
  press("改进");
  type("改进反馈", "旧草稿");
  press("提案列表");
  assert.equal(findInputByLabel(render(), "搜索提案").props.value, "列表");
  type("搜索提案", "溢出");
  press("处理溢出");
  press("改进");
  assert.equal(findInputByLabel(render(), "改进反馈").props.value, "");
  type("改进反馈", "请允许换行");
  press("提交改进");
  await yieldToEventLoop();
  assert.deepEqual(h.inboxFeed.calls.at(-1)?.input, { id: item.id, revision: 0, feedback: "请允许换行" });
  h.inboxFeed.push({ settings, items: [{ ...item, previousDraft: item.draft, revision: 1, refined: true }], radar: {} });
  press("恢复上一版");
  await yieldToEventLoop();
  assert.deepEqual(h.inboxFeed.calls.at(-1)?.input, { id: item.id, revision: 1, restore: true });
  press("抛弃");
  assert.equal(h.inboxFeed.calls.length, 3);
  press("取消");
  press("抛弃");
  press("确认抛弃");
  await yieldToEventLoop();
  assert.equal(h.inboxFeed.calls.at(-1)?.name, inbox.discardProposal.name);
  press("提案列表");
  press("已启用");
  assert.doesNotMatch(collectText(render()), /处理溢出/);
  press("待确认");
  press("处理溢出");
  h.inboxFeed.state = { status: "connecting" };
  assert.equal(button("应用到规范库").props.disabled, true);
  h.inboxFeed.state = { status: "live" };
  const apply = button("应用到规范库").props.onPress as () => void;
  apply();
  apply();
  await yieldToEventLoop();
  assert.equal(h.inboxFeed.calls.filter(call => call.name === inbox.applyProposal.name).length, 1);
  assert.deepEqual(h.inboxFeed.calls.at(-1)?.input, { id: item.id, revision: 1, target: settings.target });
  press("信源与设置");
  const modal = () => findAll(render(), node => node.type === "Modal");
  assert.equal(modal().length, 1);
  const content = findAll(modal(), node => node.type === "ModalContent")[0];
  assert.equal(content.props.scrollable, false);
  const list = findAll(content, node => node.type === "ScrollView")[0];
  assert.match(collectText(list), /Apple HIG/);
  assert.doesNotMatch(collectText(list), /保存设置|取消/);
  assert.match(collectText(content), /保存设置/);
  assert.equal(direction(), "row");
  type("信源名称", "项目指南");
  type("信源网址", "http://localhost");
  assert.equal(button("添加").props.disabled, true);
  type("信源网址", "https://design.example.org");
  press("添加");
  assert.match(collectText(modal()), /项目指南/);
  const sourceSwitch = findAll(render(), node => node.props.accessibilityLabel === "监控 项目指南")[0];
  (sourceSwitch.props.onValueChange as (value: boolean) => void)(false);
  press("删除 Apple HIG");
  assert.doesNotMatch(collectText(modal()), /Apple HIG/);
  press("自动同步");
  type("规范库路径", "invalid");
  assert.equal(button("保存设置").props.disabled, true);
  type("规范库路径", settings.target);
  press("72h");
  press("保存设置");
  await yieldToEventLoop();
  assert.equal(modal().length, 0);
  const saved = inbox.designSettings.parse(h.inboxFeed.calls.at(-1)?.input);
  assert.equal(saved.intervalHours, 72);
  assert.equal(saved.sources[0].enabled, false);
  assert.equal(saved.sources[0].name, "项目指南");
  assert.deepEqual(saved.sources.slice(1), settings.sources.slice(1));
});

test("并行复核展示实时条目状态、多路执行中调度记录与分片会话切换", () => {
  const exec1 = "11111111-1111-4111-8111-111111111111";
  const exec2 = "22222222-2222-4222-8222-222222222222";
  const exec3 = "33333333-3333-4333-8333-333333333333";
  const plan = sharedFactory.FactoryPlanSchema.parse({
    goal: "并行复核验收闭环",
    summary: "多验收项并行核验",
    steps: ["实现模块"],
    acceptance: ["M1 通过", "M2 复核中", "M3 阻塞", "M4 待排队"],
    items: [
      { id: "M1", criterion: "登录鉴权校验", state: "verified" },
      { id: "M2", criterion: "分页查询一致性", state: "reviewing", detail: "正在核对边界测试" },
      { id: "M3", criterion: "导出权限隔离", state: "failed", detail: "缺少越权拒绝用例" },
      { id: "M4", criterion: "审计日志落库", state: "ready" },
    ],
  });
  const parallelRun = makeRun("parallel-1", {
    phase: "build",
    status: "running",
    activeSlot: "reviewer",
    activeAgentId: "rev-m2",
    slotAgentIds: { planner: "plan-1", builder: "build-1" },
    plan,
    dispatches: [
      {
        executionId: exec1,
        agentId: "rev-m1",
        slot: "reviewer",
        shardId: "shard-1",
        itemIds: ["M1"],
        requirementRevision: 1,
        reworkRound: 0,
        profileId: "prof-reviewer",
        role: "独立复核",
        provider: "google",
        model: "gemini-2.5-pro",
        modeId: null,
        effort: "medium",
        observedModel: "gemini-2.5-pro",
        observedEffort: "medium",
        reason: "并行复核 M1",
        complexity: "complex",
        quotaPct: 80,
        startedAt: "2026-12-16T15:00:00.000Z",
        finishedAt: "2026-12-16T15:00:30.000Z",
      },
      {
        executionId: exec2,
        agentId: "rev-m2",
        slot: "reviewer",
        shardId: "shard-2",
        itemIds: ["M2"],
        requirementRevision: 1,
        reworkRound: 0,
        profileId: "prof-reviewer",
        role: "独立复核",
        provider: "google",
        model: "gemini-2.5-pro",
        modeId: null,
        effort: "medium",
        observedModel: "gemini-2.5-pro",
        observedEffort: "medium",
        reason: "并行复核 M2",
        complexity: "complex",
        quotaPct: 79,
        startedAt: "2026-12-16T15:00:05.000Z",
      },
      {
        executionId: exec3,
        agentId: "rev-m3",
        slot: "reviewer",
        shardId: "shard-3",
        itemIds: ["M3"],
        requirementRevision: 1,
        reworkRound: 0,
        profileId: "prof-reviewer",
        role: "独立复核",
        provider: "google",
        model: "gemini-2.5-pro",
        modeId: null,
        effort: "medium",
        observedModel: "gemini-2.5-pro",
        observedEffort: "medium",
        reason: "并行复核 M3",
        complexity: "complex",
        quotaPct: 78,
        startedAt: "2026-12-16T15:00:06.000Z",
      },
    ],
    reviewShards: [
      {
        id: "shard-1",
        executionId: exec1,
        agentId: "rev-m1",
        workspaceId: "ws-parallel-1",
        requirementRevision: 1,
        reworkRound: 0,
        itemIds: ["M1"],
        status: "approved",
        received: true,
        verdict: "approved",
        summary: "登录鉴权校验完整通过",
        blockers: [],
        advisories: [],
        unverified: [],
        commitSha: "abc1234",
        startedAt: "2026-12-16T15:00:00.000Z",
        finishedAt: "2026-12-16T15:00:30.000Z",
        error: null,
      },
      {
        id: "shard-2",
        executionId: exec2,
        agentId: "rev-m2",
        workspaceId: "ws-parallel-1",
        requirementRevision: 1,
        reworkRound: 0,
        itemIds: ["M2"],
        status: "running",
        received: false,
        verdict: null,
        summary: null,
        blockers: [],
        advisories: [],
        unverified: [],
        commitSha: null,
        startedAt: "2026-12-16T15:00:05.000Z",
        finishedAt: null,
        error: null,
      },
      {
        id: "shard-3",
        executionId: exec3,
        agentId: "rev-m3",
        workspaceId: "ws-parallel-1",
        requirementRevision: 1,
        reworkRound: 0,
        itemIds: ["M3"],
        status: "running",
        received: false,
        verdict: null,
        summary: null,
        blockers: ["导出接口缺少租户权限断言"],
        advisories: [],
        unverified: [],
        commitSha: null,
        startedAt: "2026-12-16T15:00:06.000Z",
        finishedAt: null,
        error: null,
      },
      {
        id: "shard-4",
        executionId: "44444444-4444-4444-8444-444444444444",
        agentId: null,
        workspaceId: null,
        requirementRevision: 1,
        reworkRound: 0,
        itemIds: ["M4"],
        status: "queued",
        received: false,
        verdict: null,
        summary: null,
        blockers: [],
        advisories: [],
        unverified: [],
        commitSha: null,
        startedAt: null,
        finishedAt: null,
        error: null,
      },
    ],
  });

  const h = createWorkbenchHarness({ runs: [parallelRun] });
  const tree = h.renderer.render({
    type: h.artifactBenchMod.FactoryRunDetailShell,
    key: parallelRun.id,
    props: {
      theme: baseTheme,
      run: parallelRun,
      readOnly: true,
      onOpenAgent() {},
    },
  });

  (findPressableByText(tree, "复核与检查").props.onPress as () => void)();
  const topText = collectText(h.renderer.rerender());
  assert.match(topText, /正在并行复核（1\/4，2 路进行中）/);
  assert.match(topText, /已核验 1\/4 · 复核中 1 · 未通过 1 · 待复核 1 项/);
  assert.match(topText, /M1 · 已验收/);
  assert.match(topText, /M2 · 复核中/);
  assert.match(topText, /正在核对边界测试/);
  assert.match(topText, /M3 · 未通过/);
  assert.match(topText, /缺少越权拒绝用例/);
  assert.match(topText, /M4 · 待复核/);

  (findPressableByText(h.renderer.rerender(), "岗位会话").props.onPress as () => void)();
  (findPressableByText(h.renderer.rerender(), "选择岗位会话").props.onPress as () => void)();
  const expanded = h.renderer.rerender();
  const detailText = collectText(expanded);
  assert.match(detailText, /2 路进行中/);
  assert.match(detailText, /独立复核 · M1/);
  assert.match(detailText, /独立复核 · M2/);
  assert.match(detailText, /独立复核 · M3/);
  assert.match(detailText, /独立复核 · M4/);
  (findPressableByText(expanded, "事件与调度").props.onPress as () => void)();
  const dispatchExpanded = collectText(h.renderer.rerender());
  assert.match(dispatchExpanded, /独立复核.*M2/);
  assert.match(dispatchExpanded, /独立复核.*M3/);
  assert.equal(dispatchExpanded.match(/执行中/g)?.length ?? 0, 2);
  assert.doesNotMatch(dispatchExpanded, /耗时未知/);

  const press = (label: string) => (findPressableByText(h.renderer.rerender(), label).props.onPress as () => void)();
  press("岗位会话");
  press("选择岗位会话");
  press("独立复核 · M1");
  const first = collectText(h.renderer.rerender());
  assert.match(first, /独立复核分片 · M1/);
  assert.match(first, /登录鉴权校验完整通过/);
  press("选择岗位会话");
  press("独立复核 · M2");
  const second = collectText(h.renderer.rerender());
  assert.match(second, /独立复核分片 · M2/);
  assert.match(second, /正在只读核验负责验收项与共享检查证据/);
});

test("quality report shows the source, rework evidence and recovered verdict on refresh", async () => {
  const id = "a".repeat(64);
  const draft = { problem: "侧栏留白过小", condition: "显示侧边栏时", advice: "顶部留白八像素", check: "测量首行距顶至少八像素" };
  const item = { id, note: "侧栏视觉层级", created: "2026-01-01T00:00:00Z", width: 320, height: 200,
    observation: { ...draft, region: "左侧", evidence: "深灰色侧栏有五条浅灰色横条" },
    rule: { id, version: 1, draft, projectId: "proj-1", platform: "插件", component: "侧栏" } };
  const base = { task: "task-sidebar", revision: 2, version: 1, itemId: "M1", check: draft.check, file: "src/m1.ts" };
  let recovered = false;
  const h = createWorkbenchHarness({ visualRpc: async (name, input) => {
    if (name === visual.visualList.name) return { materials: [item], projects: [], target: "" };
    assert.deepEqual(input, { id });
    if (name === visual.readImage.name) return { data: "fixture" };
    assert.equal(name, visual.visualQuality.name);
    return visual.visualQuality.output.parse([
      { ...base, round: 0, state: "未通过", observed: "实测侧栏首行间距仅 3px", reviewerId: "reviewer-a" },
      { ...base, round: 1, ...(recovered ? { state: "已验证", observed: "复查侧栏首行间距为 12px",
        reviewerId: "reviewer-b" } : { state: "待验证", reason: "实测指标数量与规则不符" }) },
    ]);
  } });
  const render = () => h.renderer.render({ type: h.visualMod.VisualLearning, key: "visual", props: { theme: baseTheme } });
  const press = async (label: string) => {
    (findPressableByText(render(), label).props.onPress as () => void)();
    await yieldToEventLoop();
    return collectText(render());
  };
  render();
  await yieldToEventLoop();
  assert.match(await press("查看素材"), /深灰色侧栏有五条浅灰色横条/);
  const pending = await press("查看质量报告");
  assert.match(pending, /未通过.*规则 v\s*1.*M1.*task-sidebar.*需求 v\s*2.*reviewer-a.*src\/m1.ts.*3px/s);
  assert.match(pending, /待验证.*实测指标数量与规则不符/s);
  recovered = true;
  const refreshed = await press("刷新质量报告");
  assert.match(refreshed, /未通过.*3px.*已验证.*返工\s*1.*reviewer-b.*12px/s);
  assert.doesNotMatch(refreshed, /实测指标数量与规则不符/);
  assert.doesNotMatch(await press("提交新截图"), /task-sidebar/);
});

test("visual draft edits stay local until project and exact content are confirmed", () => {
  const h = createWorkbenchHarness();
  const writes: unknown[] = [];
  const item = { id: "c".repeat(64), observation: { problem: "侧栏留白过小", condition: "显示侧边栏时",
    advice: "首行需要留白", check: "检查首行边距" } };
  const render = () => h.renderer.render({ type: h.editorMod.ProjectEditor as (props: Record<string, unknown>) => unknown,
    key: "rule", props: { theme: baseTheme, item, projects: [{ id: "p1", name: "Design" }], busy: false,
      change: (value: unknown) => writes.push(value) } });
  const press = (label: string) => (findPressableByText(render(), label).props.onPress as () => void)();
  const preview = () => {
    press("修改与采纳");
    assert.equal(findPressableByText(render(), "预览应用").props.disabled, true);
    press("Design");
    (findInputByLabel(render(), "建议").props.onChangeText as (s: string) => void)("顶部留白八像素");
    press("预览应用");
    assert.match(collectText(render()), /顶部留白八像素/);
    assert.match(collectText(render()), /Design.*p1/);
  };
  preview();
  press("取消");
  assert.equal(writes.length, 0);
  preview();
  press("确认采纳");
  assert.deepEqual(writes, [{ action: "confirm", id: item.id, projectId: "p1", component: "侧栏", platform: "插件",
    draft: { ...item.observation, advice: "顶部留白八像素" } }]);
});

test("design preferences keep draft local and confirm only the explicitly chosen scope", async () => {
  const writes: unknown[] = [];
  const h = createWorkbenchHarness({ visualRpc: async (name, input) => {
    if (name === visual.visualList.name) return { projects: [{ id: "p1", name: "项目甲" }], materials: [] };
    const { change } = input as { change?: Record<string, unknown> };
    if (name !== visual.preferences.name || !change) return [];
    writes.push(change);
    return [{ ...change, revision: writes.length }];
  } });
  const render = () => h.renderer.render({ type: h.inboxMod.DesignInboxScreen, key: "learning", props: h.screenProps() });
  const press = (label: string) => (findPressableByText(render(), label).props.onPress as () => void)();
  press("我的审美");
  render();
  await yieldToEventLoop();
  press("紧凑列表");
  assert.match(collectText(render()), /尚未确认/);
  press("仅推荐");
  press("项目甲");
  assert.equal(findPressableByText(render(), "确认偏好").props.disabled, true);
  press("宽松列表");
  assert.deepEqual(writes, []);
  press("确认偏好");
  await yieldToEventLoop();
  assert.deepEqual(writes, [{ projectId: "p1", density: "宽松", paused: false, revision: 0 }]);
  press("暂停此偏好");
  await yieldToEventLoop();
  press("恢复此偏好");
  await yieldToEventLoop();
  assert.equal(writes.length, 3);
  assert.match(collectText(render()), /宽松\s*的列表/);
});

function learningLibrary(visualRpc?: (name: string, input: unknown) => Promise<unknown>, theme = baseTheme) {
  const h = createWorkbenchHarness({ visualRpc });
  const render = () => h.renderer.render({ type: h.inboxMod.DesignInboxScreen, key: "library", props: h.screenProps({ theme }) });
  const button = (label: string) => {
    const match = findAll(render(), node => node.type === "Pressable" &&
      (node.props.accessibilityLabel === label || collectText(node).trim() === label))[0];
    assert.ok(match, "找不到控件 " + label);
    return match;
  };
  const press = async (label: string) => {
    const control = button(label);
    assert.ok(!control.props.disabled, label);
    (control.props.onPress as () => void)();
    render();
    await yieldToEventLoop();
    return collectText(render());
  };
  const query = () => findInputByLabel(render(), "搜索提案").props;
  const search = (value: string) => {
    (query().onChangeText as (value: string) => void)(value);
    return collectText(render());
  };
  const selected = (label: string) => assert.equal((button(label).props.accessibilityState as { selected: boolean }).selected, true);
  const settings = inbox.designSettings.parse({ enabled: false, intervalHours: 24, target: "~/anti-patterns.jsonl" });
  const push = (items: unknown[], error?: string, radar = {}) => h.inboxFeed.push({ items, settings, radar: { error, ...radar } });
  const resize = (width: number) => {
    const view = findAll(render(), node => typeof node.props.onLayout === "function")[0];
    (view.props.onLayout as (event: unknown) => void)({ nativeEvent: { layout: { width } } });
  };
  resize(320);
  push([]);
  return { render, button, press, selected, query, search, push, resize, calls: h.inboxFeed.calls };
}

function libraryProposal(index: number, discarded = false) {
  const id = "ap-library-" + index;
  return inbox.proposal.parse({
    id, revision: 2, createdAt: "2026-12-30T00:00:00Z", fingerprint: id,
    status: discarded ? "discarded" : "pending",
    source: { kind: "external-radar", name: "界面指南", sourceUrl: "https://example.org" },
    diffSummary: "标题过长时挤占操作空间",
    draft: { id, title: "可换行标题第" + index + "条", category: "layout", platforms: ["web"], components: ["toolbar"],
      severity: "P1", dont: "固定宽度", do: "允许标题换行", enforcement: "gate3_visual", graduation_hint: "检查窄屏" },
  });
}

test("design library follows manual and scheduled radar progress across tabs and shows results in both themes", async () => {
  const light = { colors: { ...baseTheme.colors, surface0: "#ffffff", surface1: "#fafafa", surface2: "#eeeeee",
    foreground: "#111111", foregroundMuted: "#444444", accent: "#116644" } };
  for (const theme of [baseTheme, light]) {
    const ui = learningLibrary(undefined, theme);
    const source = "长名称".repeat(26);
    const progress = { startedAt: new Date().toISOString(), total: 6, completed: 3, activeSources: [source, "指南"] };
    await ui.press("知识库");
    assert.match(await ui.press("立即扫描"), /正在启动/);
    assert.equal(ui.button("立即扫描").props.disabled, true);
    ui.push([], "上次故障", { progress });
    for (const width of [320, 390, 1024, 1440]) {
      ui.resize(width);
      const tree = ui.render();
      const [status] = findAll(tree, node => node.props.accessibilityLiveRegion === "polite" &&
        String(node.props.accessibilityLabel).includes(source));
      assert.ok(status);
      assert.match(collectText(status), /扫描中 3\/6/);
      assert.equal(collectText(status).includes(source), width >= 520);
      assert.doesNotMatch(collectText(tree), /上次故障|超时/);
      const style = status.props.style as { maxWidth: number; flexShrink: number };
      assert.ok(style.maxWidth + 100 <= width * 0.91);
      assert.equal(style.flexShrink, 1);
      assert.equal(findAll(status, node => node.type === "Text")[0].props.numberOfLines, 1);
      assert.equal(ui.button("立即扫描").props.disabled, true);
      (ui.button("立即扫描").props.onPress as () => void)();
    }
    assert.equal(ui.calls.length, 1);
    assert.equal(ui.calls[0].name, inbox.scanInbox.name);
    await ui.press("发现");
    ui.push([], undefined, { progress: { ...progress, completed: 4 } });
    assert.match(await ui.press("知识库"), /扫描中 4\/6/);
    ui.push([], undefined, { nextScanAt: new Date(Date.now() + 3600000).toISOString(), result: { total: 6, added: 2, failed: 0 } });
    const done = collectText(ui.render());
    assert.match(done, /后同步.*新增 2 条/s);
    assert.doesNotMatch(done, /扫描中/);
    assert.equal(ui.button("立即扫描").props.disabled, false);
    ui.push([], undefined, { progress });
    assert.match(collectText(ui.render()), /扫描中 3\/6/);
    assert.equal(ui.button("立即扫描").props.disabled, true);
    ui.push([], "指南 · AI 提炼超时", { result: { total: 6, added: 1, failed: 1 } });
    assert.match(collectText(ui.render()), /新增 1 条 · 1 源异常.*指南 · AI 提炼超时/s);
    assert.equal(ui.calls.length, 1);
  }
});

test("design library bounds wrapped controls and long scan failures, paginates and restores ignored proposals", async () => {
  const ui = learningLibrary();
  const warning = "信源不可用" + "很长的信源名称".repeat(40);
  const ignored = libraryProposal(1, true);
  const others = Array.from({ length: 41 }, (_, i) => libraryProposal(i + 2));
  ui.push([ignored, ...others], warning);
  await ui.press("知识库");
  for (const width of [320, 390]) {
    ui.resize(width);
    for (const label of ["已忽略", "立即扫描", warning]) {
      const bounded = findAll(ui.render(), node => node.type === "View" &&
        (node.props.style as { maxWidth?: string })?.maxWidth === "100%" && collectText(node).includes(label));
      assert.ok(bounded.length, width + " " + label);
    }
  }
  assert.doesNotMatch(await ui.press("规则"), /日程再密|可换行标题第41条/);
  assert.match(await ui.press("加载更多"), /可换行标题第42条/);
  assert.match(await ui.press("已忽略"), /可换行标题第1条/);
  await ui.press(ignored.draft.title);
  await ui.press("恢复待确认");
  assert.deepEqual(ui.calls.at(-1), { name: inbox.recoverProposal.name, input: { id: ignored.id, revision: 2 } });
  ui.push([{ ...ignored, status: "pending", revision: 3 }, ...others]);
  assert.match(await ui.press("提案列表"), /没有匹配的内容/);
  ui.selected("已忽略");
  assert.match(await ui.press("待确认"), /可换行标题第1条/);
  assert.match(await ui.press("案例"), /日程再密/);
  assert.doesNotMatch(ui.search("日程"), /可换行标题/);
  assert.match(await ui.press("日程再密，也能一眼找到今天"), /自己试一试/);
  await ui.press("返回上一页");
  ui.selected("案例");
  assert.equal(ui.query().value, "日程");
  assert.match(ui.search("无此案例"), /没有匹配的内容/);
  assert.match(await ui.press("查看全部"), /可换行标题第1条/);
  ui.selected("全部");
  assert.equal(ui.query().value, "");
});

test("design library reloads failed visual reads and refreshes each project decision in the original filter", async () => {
  const id = "d".repeat(64);
  const problem = "标题过长会挤占操作区";
  const entry = visual.material.parse({
    id, created: "2026-12-30T00:00:00Z", note: "测试素材", width: 320, height: 200,
    observation: { problem, advice: "为操作留出空间", condition: "标题超出一行时",
      check: "检查主操作完整可见", region: "中上", evidence: "标题与操作文字在右侧重叠" },
  });
  const actions: string[] = [];
  let fail = true;
  const ui = learningLibrary(async (name, input) => {
    if (name === visual.preferences.name || name === visual.favorites.name) return [];
    if (name === visual.visualList.name) {
      if (fail) { fail = false; throw new Error("offline"); }
      return { materials: [structuredClone(entry)], projects: [{ id: "p1", name: "示例项目甲" }], target: "" };
    }
    if (name === visual.readImage.name) {
      assert.deepEqual(input, { id });
      return { data: "fixture" };
    }
    assert.equal(name, visual.changeVisual.name);
    const change = visual.changeVisual.input.parse(input);
    assert.equal(change.id, id);
    actions.push(change.action);
    if (change.action === "confirm") {
      assert.equal(change.projectId, "p1");
      assert.equal(change.component, "工具栏");
      const { action, ...rule } = change;
      entry.rule = { ...rule, version: 1, paused: false, adopted: entry.created };
    } else if (change.action === "ignore" || change.action === "restore") entry.ignored = change.action === "ignore";
    else entry.rule!.paused = change.action === "pause";
    return true;
  });
  assert.match(await ui.press("知识库"), /项目规则读取失败/);
  assert.match(await ui.press("重读项目规则"), /标题过长会挤占操作区/);
  assert.doesNotMatch(await ui.press("案例"), /截图学习/);
  assert.match(await ui.press("规则"), /截图学习/);
  await ui.press("待确认");
  ui.search("截图学习");
  async function decide(action: string, filter: string) {
    assert.match(await ui.press(problem), /标题与操作文字在右侧重叠/);
    await ui.press(action);
    assert.match(await ui.press("返回"), /没有匹配的内容/);
    ui.selected(filter);
  }
  await decide("忽略候选", "待确认");
  await ui.press("已忽略");
  await decide("恢复候选", "已忽略");
  await ui.press("待确认");
  await ui.press(problem);
  await ui.press("修改与采纳");
  await ui.press("示例项目甲");
  await ui.press("工具栏");
  await ui.press("预览应用");
  await ui.press("确认采纳");
  assert.match(await ui.press("返回"), /没有匹配的内容/);
  ui.selected("待确认");
  assert.equal(ui.query().value, "截图学习");
  assert.match(await ui.press("已启用"), /示例项目甲.*工具栏/);
  assert.match(ui.search("示例项目甲"), /标题过长会挤占操作区/);
  assert.match(ui.search("工具栏"), /标题过长会挤占操作区/);
  await decide("暂停后续任务选用", "已启用");
  await ui.press("已暂停");
  await decide("恢复后续任务选用", "已暂停");
  assert.equal(ui.query().value, "工具栏");
  assert.match(await ui.press("已启用"), /标题过长会挤占操作区/);
  assert.deepEqual(actions, ["ignore", "restore", "confirm", "pause", "resume"]);
});

test("design preferences enabled confirmation keeps AA text after accent substitution in both themes", async () => {
  const luminance = (hex: string) => {
    const [r, g, b] = [1, 3, 5].map(i => {
      const v = Number.parseInt(hex.slice(i, i + 2), 16) / 255;
      return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  for (const [overrides, expected] of [
    [{}, "#10B981"],
    [{ statusSuccess: "#14161B" }, "#ffffff"],
    [{ surface0: "#ffffff", surface1: "#fafafa", surface2: "#eeeeee", accent: "#116644" }, "#116644"],
  ] as const) {
    const h = createWorkbenchHarness();
    const theme = { colors: { ...baseTheme.colors, ...overrides } };
    const render = () => h.renderer.render({ type: h.inboxMod.DesignInboxScreen, key: "contrast", props: h.screenProps({ theme }) });
    const press = (label: string) => (findPressableByText(render(), label).props.onPress as () => void)();
    press("我的审美");
    render();
    await yieldToEventLoop();
    press("宽松列表");
    const button = findPressableByText(render(), "确认偏好");
    assert.equal(button.props.disabled, false);
    const style = button.props.style as (state: { pressed: boolean }) => { backgroundColor: string };
    const { backgroundColor } = style({ pressed: false });
    const label = findAll(button, node => node.type === "Text")[0];
    const { color } = label.props.style as { color: string };
    assert.equal(backgroundColor, expected);
    const [dark, light] = [luminance(color), luminance(backgroundColor)].sort((a, b) => a - b);
    const ratio = (light + 0.05) / (dark + 0.05);
    assert.ok(ratio >= 4.5, color + " on " + backgroundColor + " contrast " + ratio.toFixed(2));
  }
});

test("详情五个标签隔离内容，复核选择使用当前版本，事件阶段与异常筛选叠加", async () => {
  const run = makeRun("tabs", {
    phase: "review", status: "ready", originAgentId: "supervisor", activeAgentId: "worker",
    review: { verdict: "rework", summary: "需要修复", blockers: ["缺少校验", "缺少测试"], advisories: ["整理命名"],
      unverified: ["真机验证"], commitSha: null, at: "2026-12-19",
      coverage: { items: [{ id: "M1", evidence: "覆盖证据", files: ["file.ts"], passed: false }], outsideScope: [] } },
    events: [
      { id: "1", phase: "prepare", slot: "host", at: "2026-12-19", kind: "run_failed", detail: "规划错误" },
      { id: "2", phase: "build", slot: "host", at: "2026-12-19", kind: "run_failed", detail: "执行错误" },
      { id: "3", phase: "build", slot: "host", at: "2026-12-19", kind: "slot_started", detail: "已启动" },
    ],
  });
  const h = createWorkbenchHarness({ runs: [run] });
  const opened: string[] = [];
  const render = () => h.renderer.render({ type: h.artifactBenchMod.FactoryRunDetailShell, key: run.id,
    props: { theme: baseTheme, run, readOnly: false, onOpenAgent: (id: string) => opened.push(id) } });
  const press = (label: string) => (findPressableByText(render(), label).props.onPress as () => void)();
  assert.equal(findAll(render(), node => node.type === "Pressable" && node.props.accessibilityRole === "tab").length, 5);
  assert.doesNotMatch(collectText(render()), /技术详情|覆盖证据|执行错误/);
  press("回主管对话");
  assert.deepEqual(opened, ["supervisor"]);
  press("复核与检查");
  assert.match(collectText(render()), /覆盖证据/);
  press("复制阻塞摘要");
  assert.match(h.calls.copied[0], /缺少校验.*缺少测试/s);
  press("缺少测试");
  press("整理命名");
  press("发起返工");
  assert.deepEqual(h.calls.requestChanges, [{ runId: run.id, expectedRevision: run.revision, feedback: "缺少测试", selectedAdvisories: ["整理命名"] }]);
  press("事件与调度");
  assert.match(collectText(render()), /已启动.*执行错误.*规划错误/s);
  press("开发自证");
  press("仅异常");
  assert.match(collectText(render()), /执行错误/);
  assert.doesNotMatch(collectText(render()), /已启动|规划错误|覆盖证据/);
  h.cleanupRefs(render());
});

test("岗位会话按详情宽度切换，源会话仅打开原对话，系统审计过滤普通事件", () => {
  const run = makeRun("width", { phase: "build", status: "running", activeSlot: "builder", activeAgentId: "worker",
    originAgentId: "origin", leadAgentId: "origin", slotAgentIds: { builder: "worker" },
    events: ["permission_waiting", "slot_started"].map(kind =>
      ({ id: kind, kind, slot: "builder", phase: "build", at: "2026-12-17", detail: kind })) });
  const h = createWorkbenchHarness({ runs: [run] });
  const opened: string[] = [];
  const render = () => h.renderer.render({ type: h.artifactBenchMod.FactoryRunDetailShell, key: run.id,
    props: { theme: baseTheme, run, readOnly: false, onOpenAgent: (id: string) => opened.push(id) } });
  function press(label: string) { (findPressableByText(render(), label).props.onPress as () => void)(); }
  function resize(width: number) {
    const root = findAll(render(), n => n.type === "View" && !!n.props.onLayout)[0];
    (root.props.onLayout as (event: unknown) => void)({ nativeEvent: { layout: { width } } });
  }
  press("岗位会话");
  resize(760);
  assert.equal(findAll(render(), node => node.type === "ScrollView" && (node.props.style as { width?: number })?.width === 240).length, 1);
  assert.match(collectText(render()), /源会话.*编码与返工.*系统审计.*会话执行记录/s);
  press("打开原对话 ↗");
  assert.deepEqual(opened, ["origin"]);
  press("系统审计");
  resize(759);
  assert.doesNotMatch(collectText(render()), /编码与返工|slot_started|会话执行记录/);
  assert.match(collectText(render()), /permission_waiting/);
  press("选择岗位会话");
  assert.match(collectText(render()), /编码与返工/);
  assert.doesNotMatch(collectText(render()), /流水线进度/);
  h.cleanupRefs(render());
});

test("同一编码会话再次派发时，按时间分隔各轮消息，旧轮不引用最新产出", () => {
  const times = ["2026-12-17T10:00:00Z", "2026-12-17T11:00:00Z"];
  const run = makeRun("reused", {
    phase: "review", status: "ready", requirementRevision: 1, reworkRound: 1,
    slotAgentIds: { builder: "worker" },
    build: { at: times[1], changedFiles: [], summary: "最新一轮产出", commitSha: null },
    dispatches: times.map((startedAt, reworkRound) => ({
      agentId: "worker", executionId: "exec-" + reworkRound, startedAt, reworkRound,
      requirementRevision: 1, slot: "builder", role: "开发", profileId: "dev", provider: "codex", model: "model",
      effort: "high", observedModel: null, observedEffort: null, modeId: null, complexity: "routine", quotaPct: null, reason: "编码",
    })),
  });
  const detail = sharedFactory.FactorySessionDetailSchema.parse({
    runId: run.id, agentId: "worker", stats: {},
    entries: times.map((timestamp, index) => ({ timestamp, id: "msg-" + index, kind: "assistant", title: "轮次消息" + index })),
  });
  const h = createWorkbenchHarness({ runs: [run], sessionDetails: { worker: detail } });
  const render = () => h.renderer.render({ type: h.artifactBenchMod.FactoryRunDetailShell, key: run.id,
    props: { theme: baseTheme, run, readOnly: false, onOpenAgent() {} } });
  function press(label: string) { (findPressableByText(render(), label).props.onPress as () => void)(); }
  press("岗位会话");
  assert.match(collectText(render()), /最新一轮产出.*轮次消息1/s);
  assert.doesNotMatch(collectText(render()), /轮次消息0/);
  press("选择岗位会话");
  press("编码 · v1 · 返工 0");
  assert.match(collectText(render()), /轮次消息0/);
  assert.doesNotMatch(collectText(render()), /最新一轮产出|轮次消息1/);
  h.cleanupRefs(render());
});
