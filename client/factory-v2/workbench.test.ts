import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { test } from "node:test";
import { compileFunction } from "node:vm";
import ts from "typescript";
import type { PluginProjectSnapshot } from "@getpaseo/plugin";
import type {
  FactoryLegacyRunSummary,
  FactoryRunV2,
  FactoryV2CheckRun,
  FactoryV2Diff,
  FactoryV2ProfileInfo,
  FactoryV2SessionDetail,
  FactoryV2Settings,
  FactoryV2Slot,
  FactoryV2Snapshot,
} from "../../shared/factory-v2";

const sourceDir = new URL("../../", import.meta.url).href;
const loader = registerHooks({
  resolve(specifier, context, next) {
    if (
      context.parentURL?.startsWith(sourceDir) &&
      !context.parentURL.includes("/node_modules/") &&
      specifier.startsWith(".") &&
      !specifier.endsWith(".ts") &&
      !specifier.endsWith(".tsx")
    ) {
      return next(specifier + ".ts", context);
    }
    return next(specifier, context);
  },
});
const sharedV2 = await import("../../shared/factory-v2");
const modelV2 = await import("./model");
const uiTokens = await import("../ui/tokens");
loader.deregister();

function compileTsx(relativePath: string): (exports: Record<string, unknown>, require: (id: string) => unknown) => unknown {
  const source = readFileSync(new URL(relativePath, import.meta.url), "utf8");
  const { outputText } = ts.transpileModule(source, {
    fileName: relativePath,
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.CommonJS,
      jsx: ts.JsxEmit.ReactJSX,
    },
  });
  return compileFunction(outputText, ["exports", "require"]) as (
    exports: Record<string, unknown>,
    require: (id: string) => unknown,
  ) => unknown;
}

const loadPrimitives = compileTsx("../ui/primitives.tsx");
const loadSettingsPage = compileTsx("../ui/settings-page.tsx");
const loadSessionDetail = compileTsx("./session-detail.tsx");
const loadArtifactBench = compileTsx("./artifact-bench.tsx");
const loadStartModal = compileTsx("./start-modal.tsx");
const loadSettings = compileTsx("./settings.tsx");
const loadScreen = compileTsx("./screen.tsx");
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
    statusWarning: "#F59E0B",
    statusSuccess: "#10B981",
    statusDanger: "#EF4444",
    statusInfo: "#60A5FA",
  },
};

type VNode = {
  type: unknown;
  props: Record<string, unknown>;
  key: string | null;
};

const FRAGMENT = Symbol("Fragment");

function isVNode(value: unknown): value is VNode {
  return typeof value === "object" && value !== null && "type" in value && "props" in value;
}

type HookBucket = {
  states: unknown[];
  memos: { deps: readonly unknown[] | undefined; value: unknown }[];
  refs: { current: unknown }[];
};

function createTestRenderer() {
  const buckets = new Map<string, HookBucket>();
  let activePath = "root";
  let stateCursor = 0;
  let memoCursor = 0;
  let refCursor = 0;
  let lastRootElement: VNode | null = null;
  let renderedTree: unknown = null;

  function bucketFor(path: string): HookBucket {
    let bucket = buckets.get(path);
    if (!bucket) {
      bucket = { states: [], memos: [], refs: [] };
      buckets.set(path, bucket);
    }
    return bucket;
  }

  function depsEqual(a: readonly unknown[] | undefined, b: readonly unknown[] | undefined): boolean {
    if (!a || !b || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) {
      if (!Object.is(a[i], b[i])) return false;
    }
    return true;
  }

  const reactRuntime = {
    Fragment: FRAGMENT,
    jsx(type: unknown, props: Record<string, unknown>, key?: string | number) {
      return { type, props: props ?? {}, key: key !== undefined ? String(key) : null };
    },
    jsxs(type: unknown, props: Record<string, unknown>, key?: string | number) {
      return { type, props: props ?? {}, key: key !== undefined ? String(key) : null };
    },
  };

  const react = {
    Fragment: FRAGMENT,
    useState<T>(initial: T | (() => T)): [T, (next: T | ((prev: T) => T)) => void] {
      const path = activePath;
      const index = stateCursor;
      stateCursor += 1;
      const bucket = bucketFor(path);
      if (!(index in bucket.states)) {
        bucket.states[index] = typeof initial === "function" ? (initial as () => T)() : initial;
      }
      const setState = (next: T | ((prev: T) => T)) => {
        const current = bucket.states[index] as T;
        bucket.states[index] = typeof next === "function" ? (next as (prev: T) => T)(current) : next;
      };
      return [bucket.states[index] as T, setState];
    },
    useMemo<T>(factory: () => T, deps?: readonly unknown[]): T {
      const path = activePath;
      const index = memoCursor;
      memoCursor += 1;
      const bucket = bucketFor(path);
      const cached = bucket.memos[index];
      if (cached && depsEqual(cached.deps, deps)) {
        return cached.value as T;
      }
      const value = factory();
      bucket.memos[index] = { deps, value };
      return value;
    },
    useRef<T>(initial: T): { current: T } {
      const path = activePath;
      const index = refCursor;
      refCursor += 1;
      const bucket = bucketFor(path);
      if (!(index in bucket.refs)) {
        bucket.refs[index] = { current: initial };
      }
      return bucket.refs[index] as { current: T };
    },
  };

  function expand(node: unknown, path: string, usedPaths: Set<string>): unknown {
    if (node == null || typeof node === "boolean" || typeof node === "string" || typeof node === "number") {
      return node;
    }
    if (Array.isArray(node)) {
      return node.map((child, idx) => expand(child, `${path}[${idx}]`, usedPaths));
    }
    if (!isVNode(node)) return node;

    const seg = node.key !== null ? `k:${node.key}` : typeof node.type === "function" ? node.type.name || "fn" : String(node.type);
    const nodePath = `${path}/${seg}`;

    if (node.type === FRAGMENT) {
      return expand(node.props.children, nodePath, usedPaths);
    }

    if (typeof node.type === "function") {
      usedPaths.add(nodePath);
      const prevPath = activePath;
      const prevState = stateCursor;
      const prevMemo = memoCursor;
      const prevRef = refCursor;
      activePath = nodePath;
      stateCursor = 0;
      memoCursor = 0;
      refCursor = 0;
      let output: unknown;
      try {
        output = (node.type as (props: Record<string, unknown>) => unknown)(node.props);
      } finally {
        activePath = prevPath;
        stateCursor = prevState;
        memoCursor = prevMemo;
        refCursor = prevRef;
      }
      return expand(output, `${nodePath}>`, usedPaths);
    }

    const nextProps = { ...node.props };
    if ("children" in nextProps) {
      nextProps.children = expand(nextProps.children, `${nodePath}.c`, usedPaths);
    }
    if ("trailing" in nextProps && nextProps.trailing !== undefined) {
      nextProps.trailing = expand(nextProps.trailing, `${nodePath}.t`, usedPaths);
    }
    return { type: node.type, props: nextProps, key: node.key };
  }

  function render(element: VNode): unknown {
    lastRootElement = element;
    const usedPaths = new Set<string>();
    renderedTree = expand(element, "root", usedPaths);
    for (const key of [...buckets.keys()]) {
      if (!usedPaths.has(key)) buckets.delete(key);
    }
    return renderedTree;
  }

  function rerender(): unknown {
    assert.ok(lastRootElement, "rerender called before initial render");
    return render(lastRootElement);
  }

  return { react, reactRuntime, render, rerender, getTree: () => renderedTree };
}

function collectText(node: unknown): string {
  if (node == null || typeof node === "boolean") return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(collectText).join(" ");
  if (isVNode(node)) {
    const own = [
      typeof node.props.label === "string" ? node.props.label : "",
      typeof node.props.title === "string" ? node.props.title : "",
      typeof node.props.message === "string" ? node.props.message : "",
      typeof node.props.hint === "string" ? node.props.hint : "",
    ]
      .filter(Boolean)
      .join(" ");
    const children = collectText(node.props.children);
    const trailing = collectText(node.props.trailing);
    return [own, children, trailing].filter(Boolean).join(" ");
  }
  return "";
}

function findAll(node: unknown, predicate: (vnode: VNode) => boolean, out: VNode[] = []): VNode[] {
  if (Array.isArray(node)) {
    for (const child of node) findAll(child, predicate, out);
    return out;
  }
  if (!isVNode(node)) return out;
  if (predicate(node)) out.push(node);
  if ("children" in node.props) findAll(node.props.children, predicate, out);
  if ("trailing" in node.props) findAll(node.props.trailing, predicate, out);
  return out;
}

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

function makeCheckRun(overrides: Partial<FactoryV2CheckRun> = {}): FactoryV2CheckRun {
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

function makeRun(id: string, overrides: Partial<FactoryRunV2> = {}): FactoryRunV2 {
  return sharedV2.FactoryRunV2Schema.parse({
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
      affectedAreas: ["client/factory-v2", "server/factory-v2"],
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

function makeProfiles(): FactoryV2ProfileInfo[] {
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
  runs?: FactoryRunV2[];
  legacyRuns?: FactoryLegacyRunSummary[];
  profiles?: FactoryV2ProfileInfo[];
  slotBindings?: Record<FactoryV2Slot, string | null>;
  settings?: Partial<FactoryV2Settings>;
  projects?: MockProject[];
  diff?: FactoryV2Diff;
  diffError?: string | null;
  sessionDetails?: Record<string, FactoryV2SessionDetail>;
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
    runChecks: [] as unknown[],
    deleteRuns: [] as unknown[],
    archiveRuns: [] as unknown[],
    getDiff: [] as unknown[],
    getSessionDetail: [] as unknown[],
    probeDocker: [] as unknown[],
    deployStaging: [] as unknown[],
    openExternalUrl: [] as string[],
    openAgent: [] as unknown[],
    openWorkspace: [] as unknown[],
    openPanel: [] as { runId?: string }[],
    settingsSave: [] as { values: FactoryV2Settings; revision: number }[],
    toasts: [] as string[],
  };

  let currentSettings: FactoryV2Settings = sharedV2.FactoryV2SettingsSchema.parse(options.settings ?? {});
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
    legacyRuns: options.legacyRuns ?? [],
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

  const diffResponse: FactoryV2Diff = options.diff ?? {
    branch: "factory/run-1",
    baseSha: "abc12345",
    stat: "2 files changed, 18 insertions(+), 4 deletions(-)",
    files: [
      { path: "server/factory-v2/service.ts", status: "A", insertions: 15, deletions: 0 },
      { path: "index.server.ts", status: "M", insertions: 3, deletions: 4 },
    ],
    patch: "+export function registerFactoryV2() {}",
    truncated: false,
  };

  const feed = {
    get snapshot(): FactoryV2Snapshot {
      return {
        runs: feedState.runs,
        legacyRuns: feedState.legacyRuns,
        profiles: feedState.profiles,
        slotBindings: feedState.slotBindings,
        settings: feedState.settings,
      };
    },
    get runs() {
      return feedState.runs;
    },
    get legacyRuns() {
      return feedState.legacyRuns;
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
      return makeRun((input as { runId: string }).runId);
    },
    async runChecks(input: unknown) {
      calls.runChecks.push(input);
      return { run: makeRun((input as { runId: string }).runId), checkRun: makeCheckRun() };
    },
    async deleteRuns(input: unknown) {
      calls.deleteRuns.push(input);
      return { deletedIds: [], skippedIds: [] };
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
      return sharedV2.FactoryV2SessionDetailSchema.parse({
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

  const ModalContent = ({ children }: { children?: unknown }) => ({ type: "ModalContent", props: { children }, key: null });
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
      async save(values: FactoryV2Settings, revision: number) {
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
    factoryV2SettingsRpc: { read: "settings.read", write: "settings.write" },
    openFactoryV2Panel: (_layout: unknown, runId?: string) => {
      calls.openPanel.push({ runId });
    },
    factoryV2PanelRunId: () => null,
    useFactoryV2Feed: () => feed,
    useWorkspaceFactoryV2Run: (workspaceId: string) =>
      modelV2.pickWorkspaceRunV2(feedState.runs, workspaceId),
    useFactoryV2Clock: () => currentClockMs,
    useFactoryV2SessionDetail: (runId: string, agentId: string) => {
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
    "../../shared/factory-v2": sharedV2,
    "../ui/tokens": uiTokens,
    "./tokens": uiTokens,
    "./model": modelV2,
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

  const sessionDetailMod = loadMod(loadSessionDetail);
  baseModules["./session-detail"] = sessionDetailMod;

  const artifactBenchMod = loadMod(loadArtifactBench);
  baseModules["./artifact-bench"] = artifactBenchMod;

  const startModalMod = loadMod(loadStartModal);
  baseModules["./start-modal"] = startModalMod;

  const settingsMod = loadMod(loadSettings);
  baseModules["./settings"] = settingsMod;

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
    setSettings(next: Partial<FactoryV2Settings>) {
      currentSettings = sharedV2.FactoryV2SettingsSchema.parse({ ...currentSettings, ...next });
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

test("Start modal allows both Git and non-Git directory projects with on-demand worktree notice and disappearance guard", async () => {
  const h = createWorkbenchHarness();
  const { FactoryV2StartModal, projectMatchesPickerQuery, resolvePickerProjectSelection } = h.startModalMod as {
    FactoryV2StartModal: (props: Record<string, unknown>) => unknown;
    projectMatchesPickerQuery: (p: { displayName: string; rootPath: string }, q: string) => boolean;
    resolvePickerProjectSelection: (id: string | null, ids: readonly string[]) => { resolvedProjectId: string | null; invalidated: boolean };
  };

  assert.equal(projectMatchesPickerQuery({ displayName: "paseo-plus", rootPath: "/repo/paseo-plus" }, "paseo plus"), true);
  assert.equal(projectMatchesPickerQuery({ displayName: "paseo-plus", rootPath: "/repo/paseo-plus" }, "other"), false);
  assert.deepEqual(resolvePickerProjectSelection(null, ["proj-only"]), { resolvedProjectId: "proj-only", invalidated: false });
  assert.deepEqual(resolvePickerProjectSelection("proj-gone", ["proj-alpha"]), { resolvedProjectId: null, invalidated: true });

  const startedRuns: FactoryRunV2[] = [];
  let modalOpen = true;
  const renderModal = () =>
    h.renderer.render({
      type: FactoryV2StartModal,
      key: null,
      props: {
        theme: baseTheme,
        hostId: "host-1",
        open: modalOpen,
        onOpenChange: (next: boolean) => {
          modalOpen = next;
        },
        onStarted: (run: FactoryRunV2) => startedRuns.push(run),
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
  (titleInput.props.onChangeText as (v: string) => void)("v2 工作台");
  const branchInput = findInputByLabel(tree, "基线分支");
  (branchInput.props.onChangeText as (v: string) => void)("main");
  tree = renderModal();

  const submitBtn = findPressableByText(tree, "开始调查");
  assert.equal(Boolean(submitBtn.props.disabled), false);
  await (submitBtn.props.onPress as () => Promise<void>)();

  assert.equal(h.calls.startRun.length, 2);
  assert.deepEqual(h.calls.startRun[1], {
    projectId: "proj-other",
    title: "v2 工作台",
    requirement: "新增极简聚焦看板",
    baseBranch: "main",
    executionKindHint: undefined,
    autopilot: true,
    autoMergePr: true,
  });
  assert.equal(startedRuns.length, 2);
  assert.equal(modalOpen, false);
});

test("Artifact Bench question strip enforces zero fake pre-selection, immediate start, collapsed AI notes, destructive undo, and chat link", async () => {
  const stage1Run = makeRun("run-plan", {
    revision: 5,
    phase: "prepare",
    status: "needs_input",
    activeAgentId: null,
    leadAgentId: "lead-plan-1",
    confirmedConstraints: ["不改动已有公共 API 签名"],
  });
  const h = createWorkbenchHarness({ runs: [stage1Run] });
  const { FactoryV2ArtifactBench } = h.artifactBenchMod as {
    FactoryV2ArtifactBench: (props: Record<string, unknown>) => unknown;
  };
  const openedAgents: string[] = [];

  const renderBench = () =>
    h.renderer.render({
      type: FactoryV2ArtifactBench,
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
  assert.ok(benchText.includes("自动化流水线"));
  assert.ok(benchText.includes("阶段 1/3 · 调研与规划"));
  assert.ok(benchText.includes("需要回复 1 个问题"));
  assert.ok(benchText.includes("默认开启并在交付后自动清理临时目录 · 推荐"));
  assert.ok(benchText.includes("保持关闭以便人工保留分支现场"));
  assert.ok(benchText.includes("选推荐项"));
  assert.ok(benchText.includes("AI 说明与记录"));
  assert.ok(!benchText.includes("实现三阶段软件工厂工作台，保留完整语义且不截断任何选项说明"), "AI plan prose must stay hidden until user expands AI notes");
  assert.ok(!benchText.includes("不改动已有公共 API 签名"), "Constraints prose must stay inside collapsed AI notes");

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

  (findPressableByText(tree, "丢弃").props.onPress as () => void)();
  tree = renderBench();
  const secondRootRef = findAll(tree, (vnode) => typeof vnode.props.ref === "function")[0]?.props.ref;
  assert.equal(secondRootRef, firstRootRef, "Destructive Coyote Time bindRootRef must remain referentially stable across re-renders");
  assert.equal(h.calls.discardRun.length, 0, "Destructive discard must enter Coyote Time grace window");
  assert.ok(collectText(tree).includes("3 秒内可撤销"));

  (findPressableByText(tree, "撤销").props.onPress as () => void)();
  tree = renderBench();
  assert.equal(h.calls.discardRun.length, 0);
  assert.ok(collectText(tree).includes("✓ 已撤销"));

  (findPressableByText(tree, "AI 说明与记录").props.onPress as () => void)();
  tree = renderBench();
  const expandedText = collectText(tree);
  assert.ok(expandedText.includes("实现三阶段软件工厂工作台，保留完整语义且不截断任何选项说明"));
  assert.ok(expandedText.includes("不改动已有公共 API 签名"));

  h.cleanupRefs(tree);
});

test("Vibe Kanban renders 3 zero-paragraph columns, opens split Artifact Bench, and preserves selection across live updates", async () => {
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
      files: [{ path: "client/factory-v2/screen.tsx", status: "M", insertions: 84, deletions: 12 }],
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
  const { FactoryV2OverviewScreen, isDualPaneWorkbench } = h.screenMod as {
    FactoryV2OverviewScreen: (props: Record<string, unknown>) => unknown;
    isDualPaneWorkbench: (compact: boolean, width: number) => boolean;
  };

  assert.equal(isDualPaneWorkbench(false, 840), true);
  assert.equal(isDualPaneWorkbench(false, 839), false);
  assert.equal(isDualPaneWorkbench(true, 1280), false);

  const renderScreen = () =>
    h.renderer.render({
      type: FactoryV2OverviewScreen,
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
  const compactBoardText = boardText.replace(/\s+/g, "");
  assert.ok(boardText.includes("进行中"));
  assert.ok(boardText.includes("待处理 / 验收"));
  assert.ok(boardText.includes("已完成"));
  assert.ok(compactBoardText.includes("3f"));
  assert.ok(compactBoardText.includes("+84"));
  assert.ok(compactBoardText.includes("-12"));
  assert.ok(boardText.includes("12 ✓"));
  assert.ok(!boardText.includes("实现三阶段软件工厂工作台"), "Kanban cards must have zero prose paragraphs");

  const buildCard = findPressableByText(tree, "正在编码任务");
  (buildCard.props.onPress as () => void)();
  tree = renderScreen();
  let text = collectText(tree);
  assert.ok(text.includes("修复 #1"));
  assert.ok(text.includes("npm run typecheck"));
  assert.ok(text.includes("client/factory-v2/screen.tsx"));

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
  assert.ok(text.includes("复核中"));
  assert.ok(text.includes("对话"));

  const openChatButtons = findAll(
    tree,
    (vnode) => vnode.type === "Pressable" && collectText(vnode).trim() === "对话",
  );
  assert.ok(openChatButtons.length > 0);
  (openChatButtons[openChatButtons.length - 1]!.props.onPress as () => void)();
  assert.deepEqual(h.calls.openAgent, [{ agentId: "agent-reviewer-1", serverId: "host-1" }]);

  await (findPressableByText(tree, "暂停").props.onPress as () => Promise<void>)();
  assert.deepEqual(h.calls.controlRun, [
    { runId: "run-build", expectedRevision: 6, action: "pause" },
  ]);
});

test("Artifact Bench renders 3 visual MetricTiles, clickable file diff with Graceful Degradation, adaptive delivery, blocked override, Vacuously True guard, and collapsed AI notes", async () => {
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
        { path: "server/factory-v2/service.ts", status: "M", insertions: 50, deletions: 8 },
        { path: "index.server.ts", status: "M", insertions: 14, deletions: 0 },
      ],
    },
    build: {
      summary: "已完成核心实现与测试",
      changedFiles: ["server/factory-v2/service.ts", "index.server.ts"],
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
  const { FactoryV2ArtifactBench } = h.artifactBenchMod as {
    FactoryV2ArtifactBench: (props: Record<string, unknown>) => unknown;
  };
  const openedAgents: string[] = [];

  let currentRun = readyRun;
  const renderBench = () =>
    h.renderer.render({
      type: FactoryV2ArtifactBench,
      key: currentRun.id,
      props: {
        theme: baseTheme,
        run: currentRun,
        readOnly: false,
        onOpenAgent: (agentId: string) => openedAgents.push(agentId),
      },
    });

  let tree = renderBench();
  const readyText = collectText(tree);
  assert.ok(readyText.includes("可验收"));
  assert.ok(readyText.replace(/\s+/g, "").includes("2文件"));
  assert.ok(readyText.replace(/\s+/g, "").includes("+64"));
  assert.ok(readyText.replace(/\s+/g, "").includes("-8"));
  assert.ok(readyText.includes("42 ✓"));
  assert.ok(readyText.includes("打开 ↗"));
  assert.ok(readyText.replace(/\s+/g, "").includes("变更文件（2）"));
  assert.ok(readyText.includes("server/factory-v2/service.ts"));
  assert.ok(readyText.includes("npm run check"));
  assert.ok(readyText.includes("直接合进主分支"));
  assert.ok(readyText.includes("发 PR 给团队看"));
  assert.ok(readyText.includes("先留着分支"));
  assert.ok(readyText.includes("独立复核通过，无 P0/P1 阻断项。"), "Review summary must be directly visible for transparent acceptance");
  assert.ok(readyText.includes("已完成核心实现与测试"), "Build summary must be directly visible for transparent acceptance");
  assert.ok(readyText.includes("补充窄屏空态文案微调"), "Review advisories must be visible before delivery");

  (findPressableByText(tree, "继续对话调整").props.onPress as () => void)();
  assert.deepEqual(openedAgents, ["lead-review-1"]);

  await (findPressableByText(tree, "打开 ↗").props.onPress as () => Promise<void>)();
  await (findPressableByText(tree, "日志 ↗").props.onPress as () => Promise<void>)();
  assert.deepEqual(h.calls.openExternalUrl, [
    "http://127.0.0.1:4173/",
    "http://127.0.0.1:43120/logs/chk-1.txt",
  ]);

  await (findPressableByText(tree, "跑检查").props.onPress as () => Promise<void>)();
  assert.deepEqual(h.calls.runChecks, [{ runId: "run-accept", withPreview: true }]);

  assert.equal(h.calls.getDiff.length, 0);
  (findPressableByText(tree, "server/factory-v2/service.ts").props.onPress as () => void)();
  await Promise.resolve();
  await Promise.resolve();
  tree = renderBench();
  assert.equal(h.calls.getDiff.length, 1);
  assert.ok(collectText(tree).includes("暂无法加载 Diff"));

  h.setDiffError(null);
  (findPressableByText(tree, "重试").props.onPress as () => void)();
  await Promise.resolve();
  await Promise.resolve();
  tree = renderBench();
  assert.equal(h.calls.getDiff.length, 2);
  assert.ok(collectText(tree).includes("registerFactoryV2"));

  (findPressableByText(tree, "发 PR 给团队看").props.onPress as () => void)();
  tree = renderBench();
  await (findPressableByText(tree, "采纳交付").props.onPress as () => Promise<void>)();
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
  const opsText = collectText(tree);
  assert.ok(opsText.includes("标记完成"));
  assert.ok(opsText.includes("本地"));
  assert.ok(!opsText.includes("直接合进主分支"));
  assert.ok(!opsText.includes("发 PR 给团队看"));
  await (findPressableByText(tree, "标记完成").props.onPress as () => Promise<void>)();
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
  assert.ok(collectText(tree).replace(/\s+/g, "").includes("阻塞项（1）"));
  assert.ok(collectText(tree).includes("忽略阻塞强制交付"));
  assert.equal(findPressableByText(tree, "采纳交付").props.disabled, true, "Blocked git-code run must require explicit risk override");

  const overrideCheckbox = findAll(
    tree,
    (vnode) => vnode.type === "Pressable" && vnode.props.accessibilityRole === "checkbox",
  )[0]!;
  (overrideCheckbox.props.onPress as () => void)();
  tree = renderBench();
  const acceptBlockedBtn = findPressableByText(tree, "采纳交付");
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
  const uncheckedText = collectText(tree);
  assert.ok(uncheckedText.includes("未检查"), "0 checkRuns must never be vacuously ready");
  assert.ok(uncheckedText.includes("0 次运行"));
  assert.ok(!uncheckedText.includes("可验收"));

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

test("3-slot Settings Screen displays dual-model cross-review indicator, manages Preview and Staging Docker environments, and probes connectivity", async () => {
  const h = createWorkbenchHarness({
    slotBindings: {
      planner: "prof-planner",
      builder: "prof-builder",
      reviewer: "prof-reviewer",
    },
  });
  const { FactoryV2SettingsScreen } = h.settingsMod as {
    FactoryV2SettingsScreen: (props: Record<string, unknown>) => unknown;
  };

  const renderSettings = () =>
    h.renderer.render({
      type: FactoryV2SettingsScreen,
      key: null,
      props: { theme: baseTheme, layout: { compact: false } },
    });

  let tree = renderSettings();
  const selects = findAll(tree, (vnode) => vnode.type === "SettingsSelect");
  assert.equal(selects.length, 4);
  assert.equal(selects[0]!.props.label, "规划 (planner)");
  assert.equal(selects[1]!.props.label, "编码 (builder)");
  assert.equal(selects[2]!.props.label, "独立复核 (reviewer)");
  assert.equal(selects[3]!.props.label, "PR 合并方式");

  const initText = collectText(tree);
  assert.ok(initText.includes("自动交付与收尾"));
  assert.ok(initText.includes("CI 全绿且复核通过后自动合并 PR"));
  assert.ok(initText.includes("合并后删除远程开发分支"));
  assert.ok(initText.includes("完成后释放 Preview 预览容器"));
  assert.ok(
    initText.includes("已用不同模型分工：主程开发 写代码，独立复核官 把关"),
    `Expected dual-model cross-review indicator, got: ${initText}`,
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
    collectText(tree).includes("写代码和把关目前是同一个模型（主程开发）"),
    `Expected single-model warning after binding reviewer=builder, text=${collectText(tree)}`,
  );
});

test("Legacy v1 archive renders collapsed by default and displays read-only detail pane with zero mutating actions", () => {
  const legacy: FactoryLegacyRunSummary = {
    id: "legacy-9c49efa2",
    title: "旧版工厂项目选择任务",
    projectName: "paseo-plus",
    status: "waiting_gate",
    currentStageId: "test",
    updatedAt: "2026-12-15T12:00:00.000Z",
    prUrl: "https://github.com/example/repo/pull/42",
    summary: "来自 v1 factory-runs.json 的只读历史摘要",
  };
  const h = createWorkbenchHarness({
    runs: [],
    legacyRuns: [legacy],
  });
  const { FactoryV2OverviewScreen } = h.screenMod as {
    FactoryV2OverviewScreen: (props: Record<string, unknown>) => unknown;
  };

  const renderScreen = () =>
    h.renderer.render({
      type: FactoryV2OverviewScreen,
      key: null,
      props: h.screenProps(),
    });

  let tree = renderScreen();
  const rootView = findAll(tree, (vnode) => vnode.type === "View" && typeof vnode.props.onLayout === "function")[0]!;
  (rootView.props.onLayout as (ev: { nativeEvent: { layout: { width: number } } }) => void)({
    nativeEvent: { layout: { width: 1200 } },
  });
  tree = renderScreen();

  assert.ok(collectText(tree).includes("历史记录 (v1 只读"));
  assert.ok(!collectText(tree).includes("旧版工厂项目选择任务"));

  (findPressableByText(tree, "历史记录 (v1 只读").props.onPress as () => void)();
  tree = renderScreen();
  assert.ok(collectText(tree).includes("旧版工厂项目选择任务"));

  (findPressableByText(tree, "旧版工厂项目选择任务").props.onPress as () => void)();
  tree = renderScreen();
  const detailText = collectText(tree);
  assert.ok(detailText.includes("只读归档"));
  assert.ok(detailText.includes("来自 v1 factory-runs.json 的只读历史摘要"));
  assert.ok(!detailText.includes("批准并开始"));
  assert.ok(!detailText.includes("采纳交付"));
  assert.ok(!detailText.includes("不要这个改动"));
});

test("Inbox surfaces 进入对话处理 action and /factory slash command starts investigation + opens sidecar panel", async () => {
  const needsDecision = makeRun("run-inbox-1", {
    title: "等待决策的收件箱任务",
    phase: "prepare",
    status: "needs_input",
    activeAgentId: null,
    leadAgentId: "lead-inbox-1",
    workspaceId: "ws-inbox-1",
  });
  const h = createWorkbenchHarness({ runs: [needsDecision] });
  const { FactoryV2OverviewScreen } = h.screenMod as {
    FactoryV2OverviewScreen: (props: Record<string, unknown>) => unknown;
  };

  let tree = h.renderer.render({
    type: FactoryV2OverviewScreen,
    key: null,
    props: h.screenProps(),
  });
  const rootView = findAll(tree, (vnode) => vnode.type === "View" && typeof vnode.props.onLayout === "function")[0]!;
  (rootView.props.onLayout as (ev: { nativeEvent: { layout: { width: number } } }) => void)({
    nativeEvent: { layout: { width: 1200 } },
  });
  tree = h.renderer.render({
    type: FactoryV2OverviewScreen,
    key: null,
    props: h.screenProps(),
  });

  assert.ok(collectText(tree).includes("待处理 / 验收"));
  const enterBtn = findAll(
    tree,
    (vnode) => vnode.type === "Pressable" && vnode.props.accessibilityLabel === "进入对话处理",
  )[0]!;
  (enterBtn.props.onPress as (ev?: { stopPropagation?: () => void }) => void)({ stopPropagation() {} });
  assert.deepEqual(h.calls.openPanel, [{ runId: "run-inbox-1" }]);
  assert.deepEqual(h.calls.openAgent, [{ agentId: "lead-inbox-1", serverId: "host-1" }]);

  const registeredSlashCommands: { name: string; context: string; onSubmit: (ctx: Record<string, unknown>) => unknown }[] = [];
  const openedSidecars: { layout: unknown; runId?: string }[] = [];
  const noop = () => () => {};
  const stubExports: Record<string, unknown> = {};
  const entryModules: Record<string, unknown> = {
    "./client/auto-review-settings": { AutoReviewSettingsScreen: () => null },
    "./client/factory-v2/panel": { FactoryV2WorkspacePanel: () => null },
    "./client/factory-v2/screen": { FactoryV2OverviewScreen: () => null, FactoryV2SidebarItem: () => null },
    "./client/factory-v2/settings": { FactoryV2SettingsScreen: () => null },
    "./client/factory-v2/store": {
      connectFactoryV2Store: () => () => {},
      openFactoryV2Panel: (layout: unknown, runId?: string) => {
        openedSidecars.push({ layout, runId });
      },
      withFactoryV2Store: (_c: unknown, Comp: unknown) => Comp,
    },
    "./client/factory-v2/workspace-badge": { FactoryV2WorkspaceBadge: () => null },
    "./client/fingerprint/panel": { FingerprintAgentPanel: () => null },
    "./client/fingerprint/pills": { mountFingerprintPills: () => () => {} },
    "./client/fingerprint/settings-screen": { FingerprintSettingsScreen: () => null },
    "./client/fingerprint/store": { connectFingerprintStore: () => () => {} },
    "./client/live-speed/screen": { LiveSpeedScreen: () => null },
    "./client/live-speed/sidebar": { LiveSpeedSidebarItem: () => null },
    "./client/location-settings": { LocationSettings: () => null },
    "./client/next-prompt/pills": { mountNextPromptPills: () => () => {} },
    "./client/next-prompt/settings-screen": { NextPromptSettingsScreen: () => null },
    "./client/next-prompt/store": { connectNextPromptStore: () => () => {} },
    "./client/prompt-bookmark-popover": { registerPromptBookmarkPills: () => () => {} },
    "./client/prompt-bookmark-settings": { PromptBookmarkSettings: () => null },
    "./client/repository-field": { RepositoryField: () => null, RepositoryIsolationField: () => null },
    "./client/secret-input/popover": { registerSecretInputPills: () => () => {}, SecretInputAgentPanel: () => null },
    "./client/sidebar-view/view": { GroupedSidebarView: () => null },
    "./shared/auto-review": { autoReviewSettings: { id: "auto-review" } },
    "./shared/factory-v2": sharedV2,
    "./shared/fingerprint": { FINGERPRINT_PANEL_ID: "fp-panel", FINGERPRINT_SETTINGS_ID: "fp-settings" },
    "./shared/live-speed": { LIVE_SPEED_SCREEN_ID: "live-speed" },
    "./shared/next-prompt": { SETTINGS_ID: "next-prompt", refreshNextPromptRpc: {} },
    "./shared/secret-input": { SECRET_INPUT_PANEL_ID: "secret-panel" },
    "./shared/sidebar-view": { SIDEBAR_VIEW_ID: "sidebar-view" },
  };
  loadClientEntry(stubExports, (id: string) => entryModules[id] ?? {});
  const contribute = stubExports.default as (client: Record<string, unknown>) => () => void;

  const dispose = contribute({
    addWorkspacePanel: noop,
    addScreen: noop,
    addSidebarHeaderItem: noop,
    addWorkspaceRowBadgeItem: noop,
    addSettingsScreen: noop,
    addCommandCenterItem: noop,
    addNewWorkspaceItem: noop,
    addAgentPanel: noop,
    addSidebarView: noop,
    addHeaderButton: () => ({ remove() {} }),
    workspaceLayout: () => ({ open() {} }),
    paseo: {
      workspaces: {
        list: async () => ({
          subscription: {
            ready: Promise.resolve(),
            subscribe: () => () => {},
            release: async () => {},
          },
        }),
      },
    },
    addSlashCommand(cmd: { name: string; context: string; onSubmit: (ctx: Record<string, unknown>) => unknown }) {
      registeredSlashCommands.push(cmd);
      return () => {};
    },
  });

  const factoryCmd = registeredSlashCommands.find((cmd) => cmd.name === "factory");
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
  assert.equal(rpcCalls[0]!.contract, sharedV2.factoryV2StartRunRpc);
  assert.deepEqual(rpcCalls[0]!.input, {
    workspaceId: "ws-slash-1",
    requirement: "排查本地端口冲突",
  });
  assert.deepEqual(openedSidecars[1], { layout: fakeLayout, runId: "run-from-slash" });
  dispose();
});

test("Workspace panel and badge reflect workspace-bound v2 run cleanly", () => {
  const wsRun = makeRun("run-ws", {
    workspaceId: "ws-1",
    title: "当前工作区任务",
    phase: "build",
    status: "running",
    activeSlot: "builder",
  });
  const h = createWorkbenchHarness({ runs: [wsRun] });
  const { FactoryV2WorkspacePanel } = h.panelMod as {
    FactoryV2WorkspacePanel: (props: Record<string, unknown>) => unknown;
  };
  const { FactoryV2WorkspaceBadge } = h.badgeMod as {
    FactoryV2WorkspaceBadge: (props: Record<string, unknown>) => unknown;
  };

  const badgeTree = h.renderer.render({
    type: FactoryV2WorkspaceBadge,
    key: null,
    props: { workspaceId: "ws-1" },
  });
  const badgeNode = findAll(badgeTree, (vnode) => vnode.type === "WorkspaceRowBadge")[0];
  assert.ok(badgeNode, "Expected WorkspaceRowBadge for active run");

  const panelTree = h.renderer.render({
    type: FactoryV2WorkspacePanel,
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
  assert.ok(panelText.includes("编码中"));
  assert.ok(panelText.includes("文件改动"));
  assert.ok(panelText.includes("自动检查"));
});

test("FactoryV2SidebarItem renders colored dot counters for running, waiting, and completed runs", () => {
  const h = createWorkbenchHarness({
    runs: [
      makeRun("sb-run", { phase: "build", status: "running", activeSlot: "builder" }),
      makeRun("sb-wait-1", { phase: "prepare", status: "needs_input" }),
      makeRun("sb-wait-2", { phase: "review", status: "ready" }),
      makeRun("sb-done", { phase: "done", status: "done" }),
      makeRun("sb-cancel", { phase: "canceled", status: "canceled" }),
    ],
  });
  const { FactoryV2SidebarItem } = h.screenMod as {
    FactoryV2SidebarItem: (props: Record<string, unknown>) => unknown;
  };

  const tree = h.renderer.render({
    type: FactoryV2SidebarItem,
    key: null,
    props: {
      theme: baseTheme,
      layout: { compact: false },
      host: { id: "host-1" },
      currentScreen: null,
      openScreen() {},
    },
  });
  const rowNode = findAll(tree, (vnode) => vnode.type === "SidebarRow")[0];
  assert.ok(rowNode, "Expected SidebarRow");
  const trailingNode = rowNode.props.trailing as { props: { accessibilityLabel?: string } };
  assert.equal(trailingNode.props.accessibilityLabel, "软件工厂，正在做 1，等你处理 2，已完成 1");
  const trailingText = collectText(rowNode.props.trailing);
  assert.equal(trailingText.replace(/\s+/g, ""), "121");

  const emptyH = createWorkbenchHarness({ runs: [] });
  const { FactoryV2SidebarItem: EmptySidebarItem } = emptyH.screenMod as {
    FactoryV2SidebarItem: (props: Record<string, unknown>) => unknown;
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
  const { FactoryV2ArtifactBench } = h.artifactBenchMod as {
    FactoryV2ArtifactBench: (props: Record<string, unknown>) => unknown;
  };
  const tree = h.renderer.render({
    type: FactoryV2ArtifactBench,
    key: mergedRun.id,
    props: {
      theme: baseTheme,
      run: mergedRun,
      readOnly: false,
      onOpenAgent() {},
    },
  });
  const text = collectText(tree);
  assert.ok(text.includes("已自动合并并清理"));
  assert.ok(text.includes("PR 评审与合并"));
  assert.ok(text.includes("GitHub #88 · 已自动合并 ↗"));
  assert.ok(text.includes("远程分支 ✓"));
  assert.ok(text.includes("本地 Worktree ✓"));
  assert.ok(text.includes("临时工作区归档 ✓"));
  assert.ok(text.includes("Preview 释放 ✓"));
  assert.ok(text.includes("发布到 Staging"));

  await (findPressableByText(tree, "GitHub #88 · 已自动合并 ↗").props.onPress as () => Promise<void>)();
  assert.deepEqual(h.calls.openExternalUrl, ["https://github.com/org/repo/pull/88"]);
  h.cleanupRefs(tree);
});

test("Factory overview supports Method A multi-session tree, progress bar, and inline session detail timeline", async () => {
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

  const builderDetail: FactoryV2SessionDetail = sharedV2.FactoryV2SessionDetailSchema.parse({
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
  const { FactoryV2OverviewScreen } = h.screenMod as {
    FactoryV2OverviewScreen: (props: Record<string, unknown>) => unknown;
  };
  const renderScreen = () =>
    h.renderer.render({
      type: FactoryV2OverviewScreen,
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
  const compactOverviewText = overviewText.replace(/\s+/g, "");
  assert.ok(overviewText.includes("流水线进度"), "Progress track must render on overview");
  assert.ok(compactOverviewText.includes("88%"), "Progress percent must be visible");
  assert.ok(compactOverviewText.includes("任务会话（3）"), "All child sessions must be listed under the run");
  assert.ok(overviewText.includes("双VM手动部署各8测通过，未切流。"), "Build summary must be visible directly");
  assert.ok(overviewText.includes("双VM隔离部署与HTTPS探针通过，零Git变更。"), "Review summary must be visible directly");
  assert.ok(overviewText.includes("切流前确认 app_staging 是否克隆 app_dev"), "Review advisories must be visible");
  assert.ok(overviewText.includes("正式域名切流后联调"), "Unverified items must be visible");
  assert.ok(overviewText.includes("0 个 Git 改动"), "Zero git diff must guide user to builder session instead of misleading 暂无改动");

  (findPressableByText(tree, "编码会话").props.onPress as () => void)();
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

  (findPressableByText(tree, "任务总览").props.onPress as () => void)();
  tree = renderScreen();
  assert.ok(collectText(tree).replace(/\s+/g, "").includes("任务会话（3）"), "Switching back to overview must restore Artifact Bench");
  h.cleanupRefs(tree);
});

test("FactoryV2OverviewScreen supports single archive, archive-all completed, and collapsible archived section with restore", async () => {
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
  const { FactoryV2OverviewScreen } = h.screenMod as {
    FactoryV2OverviewScreen: (props: Record<string, unknown>) => unknown;
  };
  const renderScreen = () =>
    h.renderer.render({
      type: FactoryV2OverviewScreen,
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

  const singleArchiveBtn = findAll(
    tree,
    (vnode) => vnode.type === "Pressable" && vnode.props.accessibilityLabel === "归档",
  )[0]!;
  await (singleArchiveBtn.props.onPress as (ev: { stopPropagation(): void }) => Promise<void> | void)({
    stopPropagation() {},
  });
  assert.deepEqual(h.calls.archiveRuns[1], { runIds: ["run-done-a"], archived: true });

  const archivedToggle = findPressableByText(tree, "已归档");
  (archivedToggle.props.onPress as () => void)();
  tree = renderScreen();
  const expandedText = collectText(tree);
  assert.ok(expandedText.includes("历史已归档任务"), "Expanding 已归档 must reveal archived runs");

  const restoreBtn = findAll(
    tree,
    (vnode) => vnode.type === "Pressable" && vnode.props.accessibilityLabel === "恢复",
  )[0]!;
  await (restoreBtn.props.onPress as (ev: { stopPropagation(): void }) => Promise<void> | void)({
    stopPropagation() {},
  });
  assert.deepEqual(h.calls.archiveRuns[2], { runIds: ["run-arch-1"], archived: false });
  h.cleanupRefs(tree);
});
