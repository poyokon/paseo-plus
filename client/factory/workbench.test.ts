import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { test } from "node:test";
import { compileFunction } from "node:vm";
import ts from "typescript";
import type { FactoryRun } from "../../shared/factory";

const sourceDir = new URL("../../", import.meta.url).href;
const loader = registerHooks({
  resolve(specifier, context, next) {
    if (context.parentURL?.startsWith(sourceDir) && !context.parentURL.includes("/node_modules/") &&
        specifier.startsWith(".") && !specifier.endsWith(".ts")) {
      return next(specifier + ".ts", context);
    }
    return next(specifier, context);
  },
});
const factory = await import("../../shared/factory");
const model = await import("./model");
const overview = await import("./overview-model");
const previewModel = await import("./preview-model");
const format = await import("./format");
loader.deregister();

function compile(fileName: string) {
  const source = readFileSync(new URL(fileName, import.meta.url), "utf8");
  const { outputText } = ts.transpileModule(source, {
    fileName,
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
  });
  return compileFunction(outputText, ["exports", "require"]);
}

const loadScreen = compile("./screen.tsx");
const loadRunWorkspace = compile("./run-workspace.tsx");
const loadPreviewCard = compile("./preview-card.tsx");
const loadOverviewRow = compile("./overview-row.tsx");
const loadStartForm = compile("./start-form.tsx");
const loadSettingsScreen = compile("./settings-screen.tsx");
const loadSettingsPage = compile("../ui/settings-page.tsx");
const loadDecisionCards = compile("./decision-cards.tsx");
const loadRunControls = compile("./run-controls.tsx");
const loadStore = compile("./store.ts");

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

function makeGate(id = "g1"): NonNullable<FactoryRun["pendingGate"]> {
  return {
    id,
    kind: "release",
    stageId: "release_gate",
    nextStageId: "review",
    title: "发布确认",
    summary: "",
    createdAt: "2026-01-01T00:00:00.000Z",
    allowCleanupToggle: false,
  };
}

function makePreviewEnv(
  overrides: Partial<NonNullable<FactoryRun["previewEnv"]>> = {},
): NonNullable<FactoryRun["previewEnv"]> {
  return {
    target: "remote-docker",
    kind: "url",
    status: "ready",
    leaseId: "lease-1",
    previewUrl: "https://preview.example.test",
    localLaunchTarget: null,
    cleanVmId: null,
    cleanVncUrl: null,
    hotReload: true,
    remoteHost: null,
    remoteBaseDir: null,
    composeFile: null,
    durationMs: 1200,
    syncedAt: "2026-01-01T00:05:00.000Z",
    expiresAt: null,
    lastError: null,
    ...overrides,
  };
}

function makeReleaseStatus(
  overrides: Partial<NonNullable<FactoryRun["releaseStatus"]>> = {},
): NonNullable<FactoryRun["releaseStatus"]> {
  return factory.FactoryReleaseStatusSchema.parse({
    status: "promoting",
    checkedAt: "2026-01-01T00:06:00.000Z",
    ...overrides,
  });
}

function makeTestReport(
  overrides: Partial<NonNullable<FactoryRun["testReport"]>> = {},
): NonNullable<FactoryRun["testReport"]> {
  return {
    status: "failed",
    tier: "fast",
    passed: 10,
    failed: 2,
    skipped: 0,
    durationMs: 3200,
    summary: "2 项失败",
    failedCases: ["auth refresh timeout"],
    consoleErrors: 1,
    http5xxCount: 0,
    reportUrl: null,
    videoUrl: null,
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

function makeRun(id: string, overrides: Partial<FactoryRun> = {}): FactoryRun {
  return {
    id,
    revision: 1,
    workspaceId: `ws-${id}`,
    workspaceName: `ws-${id}`,
    projectId: "proj-1",
    projectName: "paseo-plus",
    factoryName: `factory-${id}`,
    title: `任务 ${id}`,
    requirement: `需求 ${id}`,
    templateId: "feature",
    gatePolicy: "strict-gates",
    maxAutoRework: 2,
    cleanupWorktreeOnClose: true,
    createIssue: false,
    issueTrackerMode: "auto",
    issuePlatform: null,
    issueNumber: null,
    issueUrl: null,
    issueSubmissionPending: false,
    reviewLocalChecks: false,
    reviewStageActions: false,
    envTarget: "auto",
    skipDesign: false,
    status: "running",
    currentStageId: "implement",
    currentRole: "developer",
    activeAgentId: `agent-${id}`,
    providerAgentId: null,
    reworkCount: 0,
    skippedCoreStages: [],
    acceptanceCriteria: [],
    stages: [],
    roleAgents: {},
    history: [],
    pendingGate: null,
    pendingPermission: null,
    permissionEvents: [],
    permissionVersion: 0,
    detached: false,
    stopIntent: null,
    stoppedAttempt: null,
    pendingHandoff: null,
    specialist: null,
    limitedFix: null,
    issueRounds: [],
    deliveryReport: null,
    prTitle: null,
    prBody: null,
    prUrl: null,
    reviewUrl: null,
    remotePrObserved: false,
    localDelivery: "unknown",
    previewEnv: null,
    testReport: null,
    releaseStatus: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    completedAt: null,
    ...overrides,
  } as FactoryRun;
}

function collectText(node: unknown): string {
  if (node == null || typeof node === "boolean") return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(collectText).join("");
  return "";
}

test("isWideWorkbench enforces compact guard and 840px threshold, and pickDefaultWorkbenchRun respects priority order", () => {
  const screenExports: Record<string, (...args: unknown[]) => unknown> = {};
  const noop = () => null;
  const ModalStub = Object.assign(() => null, { Content: () => null });
  const modules: Record<string, unknown> = {
    "../../shared/factory": factory,
    "./model": model,
    "./overview-model": overview,
    "./overview-row": { FactoryOverviewSection: noop, FactoryWorkbenchRow: noop },
    "./overview-toolbar": { FactoryOverviewToolbar: noop },
    "./run-workspace": { FactoryRunWorkspace: noop },
    "./settings-screen": { FactorySettingsScreen: noop },
    "./start-form": { FactoryStartForm: noop },
    "./store": { openFactoryPanel: noop, useFactoryFeed: noop, useFactoryFeedReader: noop, useFactorySnapshot: noop },
    "./ui": {
      FactoryButton: noop, FactoryCard: noop, FactoryErrorBoundary: noop, FactoryGhostButton: noop,
      FactoryNotices: noop, factoryReadOnly: () => false, factoryStyles: {}, FactoryTag: noop, FactoryText: noop,
    },
    "../ui/primitives": { SearchField: noop, SegmentedControl: noop },
    "../ui/tokens": { radius: { medium: 8 }, space: { sm: 8 } },
    "@getpaseo/plugin/client": {
      useHosts: () => [], useRpc: () => noop, useSettings: () => ({ status: "ready", values: factory.FactorySettingsSchema.parse({}) }),
      useWorkspace: () => null, useWorkspaceLayout: () => ({}), useWorkspaces: () => [],
    },
    "@getpaseo/plugin/client/ui": { Icon: noop, Modal: ModalStub, ScrollView: noop, SidebarRow: noop, useToast: () => ({ show() {}, error() {} }) },
    "react": { useMemo: (fn: () => unknown) => fn(), useRef: (v: unknown) => ({ current: v }), useState: (v: unknown) => [v, noop] },
    "react-native": { Pressable: noop, View: noop },
    "react/jsx-runtime": { jsx: noop, jsxs: noop, Fragment: "Fragment" },
  };
  loadScreen(screenExports, (name: string) => modules[name] ?? {});

  const isWideWorkbench = screenExports.isWideWorkbench as (compact: boolean, width: number) => boolean;
  const pickDefaultWorkbenchRun = screenExports.pickDefaultWorkbenchRun as (runs: readonly FactoryRun[]) => FactoryRun | null;

  assert.equal(isWideWorkbench(false, 840), true);
  assert.equal(isWideWorkbench(false, 1440), true);
  assert.equal(isWideWorkbench(false, 839), false);
  assert.equal(isWideWorkbench(false, 0), false);
  assert.equal(isWideWorkbench(true, 1440), false);
  assert.equal(isWideWorkbench(false, Number.NaN), false);

  const perm = makeRun("perm", {
    updatedAt: "2026-01-01T00:01:00.000Z",
    pendingPermission: { permissionId: "p1", agentId: "agent-perm", role: "tester", title: "测试命令", name: "bash", description: "" },
  });
  const gate = makeRun("gate", {
    status: "waiting_gate",
    updatedAt: "2026-01-01T00:02:00.000Z",
    pendingGate: makeGate("g1"),
  });
  const failed = makeRun("failed", { status: "failed", updatedAt: "2026-01-01T00:03:00.000Z" });
  const paused = makeRun("paused", { status: "paused", updatedAt: "2026-01-01T00:04:00.000Z" });
  const previewReady = makeRun("preview", {
    status: "running",
    updatedAt: "2026-01-01T00:05:00.000Z",
    previewEnv: makePreviewEnv(),
  });
  const promoting = makeRun("promoting", {
    status: "running",
    updatedAt: "2026-01-01T00:06:00.000Z",
    releaseStatus: makeReleaseStatus({ status: "promoting" }),
  });
  const plainRunning = makeRun("running", { status: "running", updatedAt: "2026-01-01T00:07:00.000Z" });
  const completed = makeRun("done", { status: "completed", updatedAt: "2026-01-01T00:08:00.000Z" });

  assert.equal(pickDefaultWorkbenchRun([completed, plainRunning, previewReady, paused, failed, perm, gate])?.id, "gate");
  assert.equal(pickDefaultWorkbenchRun([completed, plainRunning, previewReady, paused, failed, perm])?.id, "perm");
  assert.equal(pickDefaultWorkbenchRun([completed, plainRunning, previewReady, paused, failed])?.id, "failed");
  assert.equal(pickDefaultWorkbenchRun([completed, plainRunning, previewReady, paused])?.id, "paused");
  assert.equal(pickDefaultWorkbenchRun([completed, plainRunning, previewReady, promoting])?.id, "promoting");
  assert.equal(pickDefaultWorkbenchRun([completed, plainRunning, previewReady])?.id, "preview");
  assert.equal(pickDefaultWorkbenchRun([completed, plainRunning])?.id, "running");
  assert.equal(pickDefaultWorkbenchRun([completed])?.id, "done");
  assert.equal(pickDefaultWorkbenchRun([]) , null);
});

test("screen.tsx defaults to workbench with 2-tab header, zero management bloat, cold-start CTA and wide Master-Detail", () => {
  function mountScreen(initialRuns: FactoryRun[]) {
    const state: unknown[] = [];
    let cursor = 0;
    const segmentedControls: Array<{
      value: string;
      options: readonly (readonly [string, string])[];
      onChange?: (next: string) => void;
    }> = [];
    const workbenchRows: Array<{ runId: string; selected: boolean; showAction: boolean; onSelect?: (run: FactoryRun) => void }> = [];
    const overviewSections: Array<{ key: string; collapsed: boolean }> = [];
    const workspaceRuns: string[] = [];
    const buttons: Array<{ label: string; variant?: string; onPress?: () => void }> = [];
    const modals: Array<{ title: string; open: boolean }> = [];
    const texts: string[] = [];
    let searchFieldCount = 0;
    let toolbarCount = 0;
    let searchChange: ((query: string) => void) | undefined;
    let archivePress: (() => void) | undefined;
    let rootOnLayout: ((event: { nativeEvent: { layout: { width: number } } }) => void) | undefined;

    function jsx(type: unknown, props: Record<string, unknown>) {
      if (typeof type === "function") return type(props);
      if (type === "View" && typeof props.onLayout === "function") {
        rootOnLayout = props.onLayout as typeof rootOnLayout;
      }
      if (type === "SegmentedControl") {
        segmentedControls.push({
          value: String(props.value),
          options: props.options as readonly (readonly [string, string])[],
          onChange: props.onChange as ((next: string) => void) | undefined,
        });
      }
      if (type === "SearchField") {
        searchFieldCount++;
        searchChange = props.onChangeText as ((query: string) => void) | undefined;
      }
      if (type === "FactoryOverviewToolbar") {
        toolbarCount++;
      }
      if (type === "FactoryOverviewSection") {
        const group = props.group as { key: string };
        overviewSections.push({ key: group.key, collapsed: Boolean(props.collapsed) });
      }
      if (type === "Pressable" && typeof props.accessibilityLabel === "string" && props.accessibilityLabel.startsWith("查看归档任务")) {
        archivePress = props.onPress as (() => void) | undefined;
      }
      if (type === "FactoryWorkbenchRow") {
        const run = props.run as FactoryRun;
        workbenchRows.push({
          runId: run.id,
          selected: Boolean(props.selected),
          showAction: Boolean(props.showAction),
          onSelect: props.onSelect as ((run: FactoryRun) => void) | undefined,
        });
      }
      if (type === "FactoryRunWorkspace") {
        const run = props.run as FactoryRun;
        workspaceRuns.push(run.id);
      }
      if (type === "FactoryButton" || type === "FactoryGhostButton") {
        buttons.push({
          label: String(props.label ?? ""),
          variant: props.variant as string | undefined,
          onPress: props.onPress as (() => void) | undefined,
        });
      }
      if (type === "Modal") {
        modals.push({ title: String(props.title), open: Boolean(props.open) });
      }
      if (type === "FactoryText") {
        texts.push(collectText(props.children));
      }
    }

    const ModalComp = Object.assign(
      (props: Record<string, unknown>) => {
        jsx("Modal", props);
        return props.children;
      },
      { Content: ({ children }: { children: unknown }) => children },
    );

    const screenExports: Record<string, (props: unknown) => void> = {};
    const modules: Record<string, unknown> = {
      "../../shared/factory": factory,
      "./model": model,
      "./overview-model": overview,
      "./overview-row": { FactoryOverviewSection: "FactoryOverviewSection", FactoryWorkbenchRow: "FactoryWorkbenchRow" },
      "./overview-toolbar": { FactoryOverviewToolbar: "FactoryOverviewToolbar" },
      "./run-workspace": { FactoryRunWorkspace: "FactoryRunWorkspace" },
      "./settings-screen": { FactorySettingsScreen: "FactorySettingsScreen" },
      "./start-form": { FactoryStartForm: "FactoryStartForm" },
      "./store": {
        openFactoryPanel() {},
        useFactoryFeed: () => ({
          snapshot: { runs: initialRuns, profiles: [], roleBindings: {}, appointments: [], unfinishedWorkers: [], storageWarning: null, updatedAt: "" },
          connectionState: "connected", error: null, lastSyncedAt: null,
          applyRun() {}, removeRuns() {}, async refreshFactoryFeed() {}, openOverview: () => true,
        }),
        useFactoryFeedReader: () => () => ({ snapshot: { runs: initialRuns }, connectionState: "connected", error: null }),
        useFactorySnapshot: () => ({ runs: initialRuns }),
      },
      "./ui": {
        FactoryButton: "FactoryButton", FactoryCard: "FactoryCard",
        FactoryErrorBoundary: ({ children }: { children: unknown }) => children,
        FactoryGhostButton: "FactoryGhostButton", FactoryNotices: "FactoryNotices",
        factoryReadOnly: () => false, factoryStyles: {}, FactoryTag: "FactoryTag", FactoryText: "FactoryText",
      },
      "../ui/primitives": { SearchField: "SearchField", SegmentedControl: "SegmentedControl" },
      "../ui/tokens": { radius: { medium: 8 }, space: { sm: 8 } },
      "@getpaseo/plugin/client": {
        useHosts: () => [{ serverId: "host-1", status: "online" }],
        useRpc: () => async () => ({ deletedIds: [], skippedIds: [] }),
        useSettings: () => ({ status: "ready", values: factory.FactorySettingsSchema.parse({}) }),
        useWorkspace: () => ({ projectDisplayName: "paseo-plus", name: "main", projectId: "proj-1" }),
        useWorkspaceLayout: () => ({ open() { return { tabId: "t1" }; } }),
        useWorkspaces: () => [{ id: "ws-live" }],
      },
      "@getpaseo/plugin/client/ui": {
        Icon: "Icon", Modal: ModalComp, ScrollView: "ScrollView", SidebarRow: "SidebarRow",
        useToast: () => ({ show() {}, error() {} }),
      },
      "react": {
        useMemo: (fn: () => unknown) => fn(),
        useRef: (v: unknown) => ({ current: v }),
        useState(value: unknown) {
          const i = cursor++;
          if (!(i in state)) state[i] = typeof value === "function" ? (value as () => unknown)() : value;
          return [state[i], (next: unknown) => { state[i] = typeof next === "function" ? (next as (prev: unknown) => unknown)(state[i]) : next; }];
        },
      },
      "react-native": { Pressable: "Pressable", View: "View" },
      "react/jsx-runtime": { jsx, jsxs: jsx, Fragment: "Fragment" },
    };
    loadScreen(screenExports, (name: string) => modules[name] ?? {});

    function render(compact = false) {
      cursor = 0;
      segmentedControls.length = 0;
      workbenchRows.length = 0;
      overviewSections.length = 0;
      workspaceRuns.length = 0;
      buttons.length = 0;
      modals.length = 0;
      texts.length = 0;
      searchFieldCount = 0;
      toolbarCount = 0;
      searchChange = undefined;
      archivePress = undefined;
      rootOnLayout = undefined;
      screenExports.FactoryOverviewScreen({
        theme: baseTheme,
        layout: { compact },
        host: { id: "host-1" },
        params: {},
        navigation: { openWorkspace() {} },
      });
    }

    return {
      render,
      segmentedControls,
      workbenchRows,
      overviewSections,
      workspaceRuns,
      buttons,
      modals,
      texts,
      getSearchFieldCount: () => searchFieldCount,
      getToolbarCount: () => toolbarCount,
      setSearch: (query: string) => searchChange?.(query),
      openArchive: () => archivePress?.(),
      triggerWidth: (width: number) => rootOnLayout?.({ nativeEvent: { layout: { width } } }),
    };
  }

  const gateRun = makeRun("r1", {
    title: "修复登录态刷新异常",
    status: "waiting_gate",
    pendingGate: makeGate("g1"),
  });
  const runningRun = makeRun("r2", { title: "迁移数据库集成测试", status: "running" });
  const completedRun = makeRun("r3", { title: "已完成历史任务", status: "completed" });
  const canceledRun = makeRun("r4", { title: "已终止历史任务", status: "canceled" });

  const populated = mountScreen([runningRun, gateRun, completedRun, canceledRun]);
  populated.render(false);
  assert.equal(populated.segmentedControls.length, 1);
  assert.equal(populated.segmentedControls[0]!.value, "workbench");
  assert.deepEqual(
    populated.segmentedControls[0]!.options.map(([key]) => key),
    ["workbench", "all"],
  );
  const tabLabels = populated.segmentedControls[0]!.options.map(([, label]) => label).join(" ");
  assert.match(tabLabels, /工作台/);
  assert.match(tabLabels, /全部任务/);
  assert.equal(/人员|成果|权限|总览/.test(tabLabels), false);
  assert.equal(populated.texts.some(t => /主管汇报|最近记录|需要你决定/.test(t)), false);

  populated.triggerWidth(1280);
  populated.render(false);
  assert.equal(populated.getSearchFieldCount(), 1);
  assert.equal(populated.getToolbarCount(), 0);
  assert.equal(populated.workbenchRows.length, 2);
  assert.ok(populated.workbenchRows.every(row => row.showAction === false));
  assert.deepEqual(populated.workspaceRuns, ["r1"]);

  populated.workbenchRows[0]!.onSelect!(gateRun);
  populated.setSearch("迁移");
  populated.render(false);
  assert.deepEqual(populated.workbenchRows.map(row => row.runId), ["r2"]);
  assert.deepEqual(populated.workspaceRuns, ["r2"]);

  populated.setSearch("不存在的关键词");
  populated.render(false);
  assert.equal(populated.workbenchRows.length, 0);
  assert.deepEqual(populated.workspaceRuns, []);
  assert.ok(populated.texts.some(t => t.includes("没有匹配的在办任务")));
  assert.ok(populated.buttons.some(btn => btn.label === "在全部任务中搜索"));

  populated.buttons.find(btn => btn.label === "清空搜索")!.onPress!();
  populated.render(false);
  assert.deepEqual(populated.workspaceRuns, ["r1"]);

  populated.openArchive();
  populated.render(false);
  assert.equal(populated.segmentedControls[0]!.value, "all");
  assert.equal(populated.getSearchFieldCount(), 0);
  assert.equal(populated.getToolbarCount(), 1);
  const completedSection = populated.overviewSections.find(section => section.key === "completed");
  const canceledSection = populated.overviewSections.find(section => section.key === "canceled");
  assert.equal(completedSection?.collapsed, false);
  assert.equal(canceledSection?.collapsed, false);

  const empty = mountScreen([]);
  empty.render(false);
  const primaryCreate = empty.buttons.find(btn => btn.label === "新建任务" && btn.variant === "primary");
  assert.ok(primaryCreate, "cold start must expose primary 新建任务 CTA");
  primaryCreate!.onPress!();
  empty.render(false);
  assert.equal(empty.modals.find(m => m.title === "新建任务")?.open, true);
});

test("run-workspace.tsx never double-renders PreviewCard and isolates full preview controls to Tab 2", () => {
  function mountWorkspace(run: FactoryRun) {
    const state: unknown[] = [];
    let cursor = 0;
    let inlineStripRenders = 0;
    let previewDecisionCardCount = 0;
    let tabChange: ((next: string) => void) | undefined;

    const previewExports: Record<string, (props: Record<string, unknown>) => unknown> = {};
    const previewModules: Record<string, unknown> = {
      "../../shared/factory": factory,
      "./model": model,
      "./preview-model": previewModel,
      "./store": { useFactoryFeed: () => ({ connectionState: "connected", error: null, snapshot: null, applyRun() {} }) },
      "./ui": {
        FactoryButton: "FactoryButton", FactoryFormattedText: "FactoryFormattedText",
        FactoryGhostButton: "FactoryGhostButton", FactoryLink: "FactoryLink",
        FactoryTag: "FactoryTag", FactoryText: "FactoryText", StatusDot: "StatusDot",
        factoryReadOnly: () => false, factoryStyles: {}, useFactoryToast: () => ({ success() {}, error() {} }),
      },
      "../ui/tokens": { radius: { medium: 8 }, space: { xs: 4, sm: 8, md: 12 } },
      "@getpaseo/plugin/client": {
        useRpc: () => async () => ({ run }),
        useSettings: () => ({ status: "ready", values: factory.FactorySettingsSchema.parse({ previewEnabled: true }) }),
      },
      "@getpaseo/plugin/client/ui": { copyText: async () => {} },
      "react": { useRef: (v: unknown) => ({ current: v }), useState: (v: unknown) => [v, () => {}] },
      "react-native": { View: "View" },
      "react/jsx-runtime": {
        jsx: (t: unknown, p: Record<string, unknown>) => ({ type: t, props: p }),
        jsxs: (t: unknown, p: Record<string, unknown>) => ({ type: t, props: p }),
      },
    };
    loadPreviewCard(previewExports, (name: string) => previewModules[name] ?? {});

    function jsx(type: unknown, props: Record<string, unknown>) {
      if (type === "SegmentedControl") {
        tabChange = props.onChange as (next: string) => void;
      }
      if (type === "TrackedInlineStrip") {
        const result = previewExports.FactoryPreviewInlineStrip(props);
        if (result !== null) inlineStripRenders++;
        return;
      }
      if (type === "TrackedDecisionCard") {
        previewDecisionCardCount++;
        return;
      }
      if (typeof type === "function") return type(props);
    }

    const workspaceExports: Record<string, (props: unknown) => void> = {};
    const modules: Record<string, unknown> = {
      "../../shared/factory": factory,
      "./decision-cards": { FactoryUrgentActions: "FactoryUrgentActions" },
      "./delivery-view": { FactoryDeliveryView: "FactoryDeliveryView" },
      "./format": format,
      "./model": model,
      "./overview-model": overview,
      "./preview-card": {
        FactoryPreviewInlineStrip: "TrackedInlineStrip",
        FactoryPreviewDecisionCard: "TrackedDecisionCard",
      },
      "./preview-model": previewModel,
      "./run-controls": { CommandBar: "CommandBar", FactoryRunControls: "FactoryRunControls", isInterruptedUrgent: () => false, RunElapsed: "RunElapsed" },
      "./stage-views": { FactoryStageWorkspace: "FactoryStageWorkspace" },
      "./ui": {
        FactoryButton: "FactoryButton", FactoryErrorBoundary: ({ children }: { children: unknown }) => children,
        FactoryFactRow: "FactoryFactRow", FactoryFormattedText: "FactoryFormattedText",
        FactoryGhostButton: "FactoryGhostButton", FactoryLink: "FactoryLink",
        FactoryProgressBar: "FactoryProgressBar", factoryStyles: {},
        FactoryTag: "FactoryTag", FactoryText: "FactoryText", useOpenAgent: () => () => {},
      },
      "../ui/primitives": { SegmentedControl: "SegmentedControl" },
      "@getpaseo/plugin/client": {
        useSettings: () => ({ status: "ready", values: factory.FactorySettingsSchema.parse({ previewEnabled: true }) }),
      },
      "react": {
        useState(value: unknown) {
          const i = cursor++;
          if (!(i in state)) state[i] = value;
          return [state[i], (next: unknown) => { state[i] = next; }];
        },
      },
      "react-native": { View: "View" },
      "react/jsx-runtime": { jsx, jsxs: jsx, Fragment: "Fragment" },
    };
    loadRunWorkspace(workspaceExports, (name: string) => modules[name] ?? {});

    function render() {
      cursor = 0;
      inlineStripRenders = 0;
      previewDecisionCardCount = 0;
      workspaceExports.FactoryRunWorkspace({
        props: { theme: baseTheme, layout: { compact: false }, host: { id: "h1" }, navigation: {} },
        run,
        snapshot: { runs: [run], profiles: [], roleBindings: {}, appointments: [], unfinishedWorkers: [], storageWarning: null, updatedAt: "" },
        readOnly: false,
      });
      return { inlineStripRenders, previewDecisionCardCount };
    }

    return { render, switchTab: (tab: string) => tabChange?.(tab) };
  }

  const noPreviewRun = makeRun("plain", { status: "running" });
  const wsNoPreview = mountWorkspace(noPreviewRun);
  const tab1Plain = wsNoPreview.render();
  assert.equal(tab1Plain.inlineStripRenders, 0);
  assert.equal(tab1Plain.previewDecisionCardCount, 0);

  const withPreviewRun = makeRun("with-preview", {
    status: "running",
    previewEnv: makePreviewEnv(),
  });
  const wsWithPreview = mountWorkspace(withPreviewRun);
  const tab1Ready = wsWithPreview.render();
  assert.equal(tab1Ready.inlineStripRenders, 1);
  assert.equal(tab1Ready.previewDecisionCardCount, 0);

  wsWithPreview.switchTab("preview");
  const tab2Ready = wsWithPreview.render();
  assert.equal(tab2Ready.inlineStripRenders, 0);
  assert.equal(tab2Ready.previewDecisionCardCount, 1);
});

test("preview-card.tsx collapses failure details by default and toggles cleanly in both compact and wide modes", () => {
  const brokenRun = makeRun("broken", {
    status: "running",
    previewEnv: makePreviewEnv({ status: "failed", previewUrl: null, lastError: "容器端口冲突", hotReload: false }),
    testReport: makeTestReport(),
  });

  for (const compact of [false, true]) {
    const state: unknown[] = [];
    let cursor = 0;
    const ghostButtons = new Map<string, () => void>();
    const formattedTexts: string[] = [];

    function jsx(type: unknown, props: Record<string, unknown>) {
      if (type === "FactoryGhostButton" && typeof props.label === "string" && typeof props.onPress === "function") {
        ghostButtons.set(props.label, props.onPress as () => void);
      }
      if (type === "FactoryFormattedText" && typeof props.text === "string") {
        formattedTexts.push(props.text);
      }
      if (typeof type === "function") return type(props);
    }

    const previewExports: Record<string, (props: unknown) => void> = {};
    const modules: Record<string, unknown> = {
      "../../shared/factory": factory,
      "./model": model,
      "./preview-model": previewModel,
      "./store": { useFactoryFeed: () => ({ connectionState: "connected", error: null, snapshot: null, applyRun() {} }) },
      "./ui": {
        FactoryButton: "FactoryButton", FactoryFormattedText: "FactoryFormattedText",
        FactoryGhostButton: "FactoryGhostButton", FactoryLink: "FactoryLink",
        FactoryTag: "FactoryTag", FactoryText: "FactoryText", StatusDot: "StatusDot",
        factoryReadOnly: () => false, factoryStyles: {}, useFactoryToast: () => ({ success() {}, error() {} }),
      },
      "../ui/tokens": { radius: { medium: 8 }, space: { xs: 4, sm: 8, md: 12 } },
      "@getpaseo/plugin/client": {
        useRpc: () => async () => ({ run: brokenRun }),
        useSettings: () => ({ status: "ready", values: factory.FactorySettingsSchema.parse({ previewEnabled: true }) }),
      },
      "@getpaseo/plugin/client/ui": { copyText: async () => {} },
      "react": {
        useRef: (v: unknown) => ({ current: v }),
        useState(value: unknown) {
          const i = cursor++;
          if (!(i in state)) state[i] = value;
          return [state[i], (next: unknown) => { state[i] = next; }];
        },
      },
      "react-native": { View: "View" },
      "react/jsx-runtime": { jsx, jsxs: jsx, Fragment: "Fragment" },
    };
    loadPreviewCard(previewExports, (name: string) => modules[name] ?? {});

    function render() {
      cursor = 0;
      ghostButtons.clear();
      formattedTexts.length = 0;
      previewExports.FactoryPreviewDecisionCard({ theme: baseTheme, compact, run: brokenRun, readOnly: false });
    }

    render();
    assert.ok(ghostButtons.has("查看异常细节"), `compact=${compact} should show expand button`);
    assert.equal(ghostButtons.has("收起异常细节"), false);
    assert.equal(formattedTexts.length, 0, `compact=${compact} must collapse failure details by default`);

    ghostButtons.get("查看异常细节")!();
    render();
    assert.ok(ghostButtons.has("收起异常细节"), `compact=${compact} should toggle to collapse label`);
    assert.ok(formattedTexts.some(text => text.includes("容器端口冲突")));
    assert.ok(formattedTexts.some(text => text.includes("auth refresh timeout")));

    ghostButtons.get("收起异常细节")!();
    render();
    assert.ok(ghostButtons.has("查看异常细节"), `compact=${compact} should collapse back cleanly`);
    assert.equal(formattedTexts.length, 0);
  }
});

test("FactoryWorkbenchRow enforces zero inline buttons on wide left rail and at most one CTA on narrow rail", () => {
  const buttons: string[] = [];
  const links: string[] = [];

  function jsx(type: unknown, props: Record<string, unknown>) {
    if (type === "FactoryButton" && typeof props.label === "string") buttons.push(props.label);
    if (type === "FactoryLink" && typeof props.label === "string") links.push(props.label);
    if (typeof type === "function") return type(props);
  }

  const rowExports: Record<string, (props: unknown) => void> = {};
  const modules: Record<string, unknown> = {
    "../../shared/factory": factory,
    "./model": model,
    "./overview-model": overview,
    "./preview-model": previewModel,
    "./ui": {
      FactoryButton: "FactoryButton", FactoryLink: "FactoryLink", FactoryTag: "FactoryTag",
      FactoryText: "FactoryText", StatusDot: "StatusDot", factoryStyles: {},
    },
    "../ui/primitives": { Button: "Button" },
    "../ui/tokens": { font: { body: 14, small: 12 }, radius: { medium: 8 }, space: { xs: 4, sm: 8, md: 12 } },
    "@getpaseo/plugin/client/ui": { Icon: "Icon" },
    "react-native": { Pressable: "Pressable", Text: "Text", View: "View" },
    "react/jsx-runtime": { jsx, jsxs: jsx, Fragment: "Fragment" },
  };
  loadOverviewRow(rowExports, (name: string) => modules[name] ?? {});

  const attentionRun = makeRun("attn", {
    status: "waiting_gate",
    pendingGate: makeGate("g1"),
  });
  const plainRunningRun = makeRun("run", { status: "running" });
  const previewRun = makeRun("prev", {
    status: "running",
    previewEnv: makePreviewEnv(),
  });

  function renderRow(run: FactoryRun, showAction: boolean) {
    buttons.length = 0;
    links.length = 0;
    rowExports.FactoryWorkbenchRow({ theme: baseTheme, run, selected: false, showAction, onSelect() {}, onReview() {} });
    return { buttons: [...buttons], links: [...links] };
  }

  assert.deepEqual(renderRow(attentionRun, false), { buttons: [], links: [] });
  assert.deepEqual(renderRow(previewRun, false), { buttons: [], links: [] });
  assert.deepEqual(renderRow(plainRunningRun, false), { buttons: [], links: [] });

  assert.deepEqual(renderRow(plainRunningRun, true), { buttons: [], links: [] });
  assert.deepEqual(renderRow(attentionRun, true), { buttons: [model.FACTORY_COPY.ctaReview], links: [] });
  assert.deepEqual(renderRow(previewRun, true), { buttons: [], links: ["打开预览"] });
});

test("start-form.tsx preserves reviewStageActions=false in workspace draft across remounts", async () => {
  const storeExports: Record<string, unknown> = {};
  loadStore(storeExports, (name: string) => {
    if (name === "../../shared/factory") return factory;
    if (name === "./model") return model;
    if (name === "@getpaseo/plugin") return { settingsRpc: () => ({ read: {}, write: {} }) };
    if (name === "react") {
      return {
        createContext: () => ({}),
        createElement: () => null,
        useContext: () => null,
        useSyncExternalStore: (_sub: () => () => void, snap: () => unknown) => snap(),
      };
    }
    return {};
  });
  const drafts = (storeExports.createFactoryDrafts as () => {
    read(id: string): Record<string, unknown>;
    update(id: string, patch: Record<string, unknown>): void;
    clear(id: string, submitted: Record<string, unknown>): void;
  })();

  const starts: Record<string, unknown>[] = [];
  function mountForm(workspaceId: string) {
    const state: unknown[] = [];
    let cursor = 0;
    const switches = new Map<string, { value: boolean; onValueChange: (v: boolean) => void }>();
    const buttons = new Map<string, { disabled: boolean; onPress: () => void }>();
    const ghostButtons = new Map<string, () => void>();
    const inputs = new Map<string, (v: string) => void>();

    function jsx(type: unknown, props: Record<string, unknown>) {
      if (type === "SettingsSwitch" && typeof props.label === "string") {
        switches.set(props.label, {
          value: Boolean(props.value),
          onValueChange: props.onValueChange as (v: boolean) => void,
        });
      }
      if (type === "FactoryButton" && typeof props.label === "string" && typeof props.onPress === "function") {
        buttons.set(props.label, { disabled: Boolean(props.disabled), onPress: props.onPress as () => void });
      }
      if (type === "FactoryGhostButton" && typeof props.label === "string" && typeof props.onPress === "function") {
        ghostButtons.set(props.label, props.onPress as () => void);
      }
      if (type === "TextInput" && typeof props.accessibilityLabel === "string" && typeof props.onChangeText === "function") {
        inputs.set(props.accessibilityLabel, props.onChangeText as (v: string) => void);
      }
      if (typeof type === "function") return type(props);
    }

    const startExports: Record<string, (props: unknown) => void> = {};
    const modules: Record<string, unknown> = {
      "../../shared/factory": factory,
      "./model": model,
      "./run-controls": {
        inputStyle: () => ({}),
        useFactoryAction: () => ({
          pendingAction: null,
          submit: async (_a: string, _s: string, fn: () => Promise<{ run: FactoryRun }>, onOk?: (r: FactoryRun) => void) => {
            const res = await fn();
            onOk?.(res.run);
          },
        }),
      },
      "./store": {
        useFactoryDraft(id: string) {
          const draft = drafts.read(id);
          return {
            draft,
            update: (patch: Record<string, unknown>) => drafts.update(id, patch),
            clear: () => drafts.clear(id, draft),
          };
        },
      },
      "./ui": {
        FactoryButton: "FactoryButton", FactoryGhostButton: "FactoryGhostButton",
        factoryStyles: {}, FactoryText: "FactoryText",
      },
      "@getpaseo/plugin/client": {
        useRpc: () => async (input: Record<string, unknown>) => {
          starts.push(input);
          return { run: makeRun("started", { workspaceId }) };
        },
      },
      "@getpaseo/plugin/client/ui": { SettingsSwitch: "SettingsSwitch", TextInput: "TextInput" },
      "react": {
        useState(value: unknown) {
          const i = cursor++;
          if (!(i in state)) state[i] = typeof value === "function" ? (value as () => unknown)() : value;
          return [state[i], (next: unknown) => {
            state[i] = typeof next === "function" ? (next as (prev: unknown) => unknown)(state[i]) : next;
          }];
        },
      },
      "react-native": { View: "View" },
      "react/jsx-runtime": { jsx, jsxs: jsx, Fragment: "Fragment" },
    };
    loadStartForm(startExports, (name: string) => modules[name] ?? {});

    function render() {
      cursor = 0;
      switches.clear();
      buttons.clear();
      ghostButtons.clear();
      inputs.clear();
      startExports.FactoryStartForm({
        theme: baseTheme,
        layout: { compact: false },
        workspaceId,
        settings: factory.FactorySettingsSchema.parse({}),
        blocked: false,
        onStarted() {},
      });
      return { switches, buttons, ghostButtons, inputs };
    }

    return { render };
  }

  const formA = mountForm("ws-A");
  let view = formA.render();
  view.inputs.get("任务需求")!("仅修复局部样式");
  view.ghostButtons.get("高级选项")!();
  view = formA.render();
  assert.equal(view.switches.get("扩展为按阶段审核")?.value, true);
  view.switches.get("扩展为按阶段审核")!.onValueChange(false);

  const formB = mountForm("ws-B");
  formB.render();

  const remountedA = mountForm("ws-A");
  let viewA = remountedA.render();
  viewA.ghostButtons.get("高级选项")!();
  viewA = remountedA.render();
  assert.equal(viewA.switches.get("扩展为按阶段审核")?.value, false);
  viewA.buttons.get("启动流水线")!.onPress();
  await Promise.resolve();
  assert.equal(starts.length, 1);
  assert.equal(starts[0]?.workspaceId, "ws-A");
  assert.equal(starts[0]?.reviewStageActions, false);
  assert.equal(starts[0]?.reviewLocalChecks, true);
});

test("settings-screen.tsx disables write controls and blocks saves when read-only protection is active", async () => {
  const saved: unknown[] = [];
  const errors: string[] = [];
  let storageWarning: string | null = "存储损坏，已只读保护";
  const pendingRead: { resolve: ((value: unknown) => void) | null } = { resolve: null };
  const state: unknown[] = [];
  let cursor = 0;
  const switches: { label: string; disabled: boolean; onValueChange: (v: boolean) => void }[] = [];
  const selects: { label: string; disabled: boolean; onValueChange: (v: string) => void }[] = [];
  const textInputs: { label: string; editable: boolean }[] = [];

  function jsx(type: unknown, props: Record<string, unknown>) {
    if (type === "SettingsSwitch" && typeof props.label === "string") {
      switches.push({
        label: props.label,
        disabled: Boolean(props.disabled),
        onValueChange: props.onValueChange as (v: boolean) => void,
      });
    }
    if (type === "SettingsSelect" && typeof props.label === "string") {
      selects.push({
        label: props.label,
        disabled: Boolean(props.disabled),
        onValueChange: props.onValueChange as (v: string) => void,
      });
    }
    if (type === "TextInput" && typeof props.accessibilityLabel === "string") {
      textInputs.push({
        label: props.accessibilityLabel,
        editable: props.editable !== false,
      });
    }
    if (typeof type === "function") return type(props);
  }

  const storeExports: Record<string, unknown> = {};
  loadStore(storeExports, (name: string) => {
    if (name === "../../shared/factory") return factory;
    if (name === "./model") return model;
    if (name === "@getpaseo/plugin") return { settingsRpc: () => ({ read: {}, write: {} }) };
    if (name === "react") {
      return {
        createContext: () => ({}),
        createElement: () => null,
        useContext: () => null,
        useSyncExternalStore: (_sub: () => () => void, snap: () => unknown) => snap(),
      };
    }
    return {};
  });

  const currentFeed = () => ({
    connectionState: "connected" as const,
    error: null,
    lastSyncedAt: "2026-01-01T00:00:00Z",
    snapshot: {
      runs: [],
      profiles: [],
      roleBindings: {},
      appointments: [],
      unfinishedWorkers: [],
      storageWarning,
      updatedAt: "2026-01-01T00:00:00Z",
    },
    applyRun() {},
    removeRuns() {},
    async refreshFactoryFeed() {},
    openOverview: () => true,
  });

  const settingsExports: Record<string, (props: unknown) => void> = {};
  const parsedValues = factory.FactorySettingsSchema.parse({ previewRuntimeMode: "remote-docker" });
  const modules: Record<string, unknown> = {
    "../../shared/factory": factory,
    "../../shared/factory-report": { permissionSummary: () => "" },
    "./model": model,
    "./overview-model": overview,
    "./personnel": { PersonnelEditor: "PersonnelEditor" },
    "./store": {
      useFactoryFeed: () => currentFeed(),
      useFactoryFeedReader: () => currentFeed,
      createSettingsQueue: storeExports.createSettingsQueue,
      patchFactorySettings: storeExports.patchFactorySettings,
      factorySettingsRpc: { read: "read" },
    },
    "./ui": {
      FactoryButton: "FactoryButton",
      FactoryNotices: "FactoryNotices",
      FactoryTag: "FactoryTag",
      FactoryText: "FactoryText",
      factoryReadOnly: (f: { connectionState: string; error: string | null; snapshot: { storageWarning: string | null } | null }) =>
        f.connectionState !== "connected" || Boolean(f.error || f.snapshot?.storageWarning),
      factoryStyles: {},
      useFactoryToast: () => ({ success() {}, error: (msg: string) => errors.push(msg) }),
    },
    "../ui/primitives": { Button: "Button", Notice: "Notice" },
    "../ui/settings-page": {
      SettingsPage: ({ children }: { children: unknown }) => children,
      SettingsFeedback: "SettingsFeedback",
    },
    "../ui/tokens": { fieldStyle: () => ({}), font: { body: 14 } },
    "@getpaseo/plugin/client": {
      useSettings: () => ({
        status: "ready",
        values: parsedValues,
        saveError: null,
        reload: async () => {},
        save: async (next: unknown) => {
          saved.push(next);
          return true;
        },
      }),
      useRpc: () => () => new Promise(resolve => { pendingRead.resolve = resolve; }),
    },
    "@getpaseo/plugin/client/ui": {
      SettingsCard: ({ children }: { children: unknown }) => children,
      SettingsSection: ({ children }: { children: unknown }) => children,
      SettingsSelect: "SettingsSelect",
      SettingsSwitch: "SettingsSwitch",
      TextInput: "TextInput",
    },
    "react": {
      useState(value: unknown) {
        const i = cursor++;
        if (!(i in state)) state[i] = typeof value === "function" ? (value as () => unknown)() : value;
        return [state[i], (next: unknown) => {
          state[i] = typeof next === "function" ? (next as (prev: unknown) => unknown)(state[i]) : next;
        }];
      },
    },
    "react-native": { View: "View" },
    "react/jsx-runtime": { jsx, jsxs: jsx, Fragment: "Fragment" },
  };
  loadSettingsScreen(settingsExports, (name: string) => modules[name] ?? {});

  function render() {
    cursor = 0;
    switches.length = 0;
    selects.length = 0;
    textInputs.length = 0;
    settingsExports.FactorySettingsScreen({ theme: baseTheme, layout: { compact: false } });
  }

  render();
  assert.ok(switches.length > 0);
  assert.ok(selects.length > 0);
  assert.ok(textInputs.length > 0);
  for (const item of switches) assert.equal(item.disabled, true, `switch ${item.label} must be disabled in read-only mode`);
  for (const item of selects) assert.equal(item.disabled, true, `select ${item.label} must be disabled in read-only mode`);
  for (const item of textInputs) assert.equal(item.editable, false, `input ${item.label} must not be editable in read-only mode`);

  const confirmPublic = switches.find(item => item.label === "公开仓库建单前人工确认")!;
  confirmPublic.onValueChange(false);
  await Promise.resolve();
  assert.equal(saved.length, 0);

  storageWarning = null;
  render();
  const writableSwitch = switches.find(item => item.label === "公开仓库建单前人工确认")!;
  assert.equal(writableSwitch.disabled, false);
  writableSwitch.onValueChange(false);
  storageWarning = "中途只读保护";
  pendingRead.resolve?.({ status: "ready", values: parsedValues, revision: 1 });
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(saved.length, 0);
  assert.ok(errors.some(msg => msg.includes("只读期间无法修改设置")));
});

test("screen.tsx never auto-switches new-task target when selected workspace disappears and handles narrow search cleanly", () => {
  const runA = makeRun("alpha", { title: "Alpha 修复", status: "waiting_gate", pendingGate: makeGate("g-a") });
  const runB = makeRun("beta", { title: "Beta 功能", status: "running" });
  let liveWorkspaces = [
    { id: "ws-a", archivingAt: null, name: "Workspace A", projectDisplayName: "Proj A" },
    { id: "ws-b", archivingAt: null, name: "Workspace B", projectDisplayName: "Proj B" },
  ];
  const state: unknown[] = [];
  let cursor = 0;
  let onRootLayout: ((event: { nativeEvent: { layout: { width: number } } }) => void) | undefined;
  let searchChange: ((q: string) => void) | undefined;
  const searchFields: { value: string }[] = [];
  const startFormWorkspaces: string[] = [];
  const workspaceChips = new Map<string, () => void>();
  const buttons = new Map<string, () => void>();
  const ghostButtons = new Map<string, () => void>();
  const rowSelects = new Map<string, () => void>();
  const renderedWorkspaceRunIds: string[] = [];
  const texts: string[] = [];

  function jsx(type: unknown, props: Record<string, unknown>) {
    if (type === "View" && typeof props.onLayout === "function") {
      onRootLayout = props.onLayout as typeof onRootLayout;
    }
    if (type === "SearchField") {
      searchFields.push({ value: String(props.value ?? "") });
      if (typeof props.onChangeText === "function") {
        searchChange = props.onChangeText as (q: string) => void;
      }
    }
    if (type === "FactoryStartForm" && typeof props.workspaceId === "string") {
      startFormWorkspaces.push(props.workspaceId);
    }
    if (type === "FactoryButton" && typeof props.label === "string" && typeof props.onPress === "function") {
      buttons.set(props.label, props.onPress as () => void);
      if (props.label === "Proj A · Workspace A" || props.label === "Proj B · Workspace B") {
        workspaceChips.set(props.label, props.onPress as () => void);
      }
    }
    if (type === "FactoryGhostButton" && typeof props.label === "string" && typeof props.onPress === "function") {
      ghostButtons.set(props.label, props.onPress as () => void);
    }
    if (type === "FactoryWorkbenchRow" && props.run) {
      const run = props.run as FactoryRun;
      if (typeof props.onSelect === "function") {
        rowSelects.set(run.id, () => (props.onSelect as (r: FactoryRun) => void)(run));
      }
    }
    if (type === "FactoryRunWorkspace" && props.run) {
      renderedWorkspaceRunIds.push((props.run as FactoryRun).id);
    }
    if (type === "FactoryText" && typeof props.children === "string") {
      texts.push(props.children);
    }
    if (typeof type === "function") return type(props);
  }

  const Modal = ({ open, children }: { open: boolean; children: unknown }) => (open ? children : null);
  Modal.Content = ({ children }: { children: unknown }) => children;

  const screenExports: Record<string, (props: unknown) => void> = {};
  const modules: Record<string, unknown> = {
    "../../shared/factory": factory,
    "./model": model,
    "./overview-model": overview,
    "./overview-row": { FactoryOverviewSection: "FactoryOverviewSection", FactoryWorkbenchRow: "FactoryWorkbenchRow" },
    "./overview-toolbar": { FactoryOverviewToolbar: "FactoryOverviewToolbar" },
    "./run-workspace": { FactoryRunWorkspace: "FactoryRunWorkspace" },
    "./settings-screen": { FactorySettingsScreen: "FactorySettingsScreen" },
    "./start-form": { FactoryStartForm: "FactoryStartForm" },
    "./store": {
      openFactoryPanel() {},
      useFactoryFeed: () => ({
        snapshot: {
          runs: [runA, runB],
          profiles: [],
          roleBindings: {},
          appointments: [],
          unfinishedWorkers: [],
          storageWarning: null,
          updatedAt: "2026-01-01T00:00:00Z",
        },
        connectionState: "connected",
        error: null,
        lastSyncedAt: "2026-01-01T00:00:00Z",
        applyRun() {},
        removeRuns() {},
        async refreshFactoryFeed() {},
        openOverview: () => true,
      }),
      useFactoryFeedReader: () => () => ({ snapshot: { runs: [runA, runB] }, connectionState: "connected", error: null }),
      useFactorySnapshot: () => null,
    },
    "./ui": {
      FactoryButton: "FactoryButton", FactoryCard: "FactoryCard",
      FactoryErrorBoundary: ({ children }: { children: unknown }) => children,
      FactoryGhostButton: "FactoryGhostButton", FactoryNotices: "FactoryNotices",
      factoryReadOnly: () => false, factoryStyles: {}, FactoryTag: "FactoryTag", FactoryText: "FactoryText",
    },
    "../ui/primitives": { SearchField: "SearchField", SegmentedControl: "SegmentedControl" },
    "../ui/tokens": { radius: { medium: 8 }, space: { xs: 4, sm: 8, md: 12 } },
    "@getpaseo/plugin/client": {
      useHosts: () => [{ serverId: "h1", status: "online" }],
      useRpc: () => async () => ({ deletedIds: [], skippedIds: [] }),
      useSettings: () => ({ status: "ready", values: factory.FactorySettingsSchema.parse({}) }),
      useWorkspace: (id: string, select?: (w: Record<string, unknown>) => unknown) => {
        const ws = liveWorkspaces.find(item => item.id === id) ?? null;
        if (!ws) return select ? undefined : null;
        return typeof select === "function" ? select(ws) : ws;
      },
      useWorkspaceLayout: () => ({ open() {} }),
      useWorkspaces: () => liveWorkspaces,
    },
    "@getpaseo/plugin/client/ui": { Icon: "Icon", Modal, ScrollView: "ScrollView", SidebarRow: "SidebarRow", useToast: () => ({ show() {}, error() {} }) },
    "react": {
      useMemo: (fn: () => unknown) => fn(),
      useRef: (v: unknown) => ({ current: v }),
      useState(value: unknown) {
        const i = cursor++;
        if (!(i in state)) state[i] = typeof value === "function" ? (value as () => unknown)() : value;
        return [state[i], (next: unknown) => {
          state[i] = typeof next === "function" ? (next as (prev: unknown) => unknown)(state[i]) : next;
        }];
      },
    },
    "react-native": { Pressable: "Pressable", View: "View" },
    "react/jsx-runtime": { jsx, jsxs: jsx, Fragment: "Fragment" },
  };
  loadScreen(screenExports, (name: string) => modules[name] ?? {});

  function render() {
    cursor = 0;
    searchFields.length = 0;
    startFormWorkspaces.length = 0;
    workspaceChips.clear();
    buttons.clear();
    ghostButtons.clear();
    rowSelects.clear();
    renderedWorkspaceRunIds.length = 0;
    texts.length = 0;
    screenExports.FactoryOverviewScreen({
      theme: baseTheme,
      layout: { compact: false },
      host: { id: "h1" },
      params: {},
      navigation: { openWorkspace() {} },
    });
  }

  render();
  onRootLayout!({ nativeEvent: { layout: { width: 1200 } } });
  render();
  buttons.get("新建任务")!();
  render();
  assert.deepEqual(startFormWorkspaces, ["ws-a"]);

  liveWorkspaces = [liveWorkspaces[1]!];
  render();
  assert.deepEqual(startFormWorkspaces, [], "archived target must not silently fall back to ws-b");
  assert.ok(texts.some(t => t.includes("已失效或已归档")));
  workspaceChips.get("Proj B · Workspace B")!();
  render();
  assert.deepEqual(startFormWorkspaces, ["ws-b"]);

  rowSelects.get("alpha")!();
  render();
  assert.deepEqual(renderedWorkspaceRunIds, ["alpha"]);
  searchChange!("Beta");
  render();
  assert.deepEqual(renderedWorkspaceRunIds, ["beta"]);

  onRootLayout!({ nativeEvent: { layout: { width: 640 } } });
  render();
  assert.deepEqual(renderedWorkspaceRunIds, [], "shrinking to narrow must not reopen unmatched run alpha");
  assert.equal(searchFields.length, 1);
  assert.equal(searchFields[0]?.value, "Beta");
  assert.ok(ghostButtons.has("清空搜索"));
  assert.ok(rowSelects.has("beta"));
  assert.equal(rowSelects.has("alpha"), false);

  searchChange!("不存在任务");
  render();
  assert.ok(buttons.has("清空搜索"));
  assert.ok(buttons.has("在全部任务中搜索"));

  buttons.get("清空搜索")!();
  render();
  assert.deepEqual(renderedWorkspaceRunIds, [], "clearing search on narrow screen stays on queue");
  assert.ok(rowSelects.has("alpha"));
  assert.ok(rowSelects.has("beta"));
});

test("run-workspace.tsx preserves gate draft across tab switches while invalidating confirmation on revision bump", () => {
  const gateRun = makeRun("close-1", {
    status: "waiting_gate",
    currentStageId: "close_gate",
    cleanupWorktreeOnClose: true,
    pendingGate: {
      id: "gate-close-1",
      kind: "close",
      stageId: "close_gate",
      nextStageId: "closing",
      title: "合并与清理确认",
      summary: "确认合并",
      createdAt: "2026-01-01T00:00:00.000Z",
      allowCleanupToggle: true,
    },
  });

  const wsState: unknown[] = [];
  let wsCursor = 0;
  let tabChange: ((next: string) => void) | undefined;
  const gateSlot: { props: Record<string, unknown> | null } = { props: null };

  function makeHooks(bucket: unknown[]) {
    let idx = 0;
    return {
      reset: () => { idx = 0; },
      useState(value: unknown) {
        const i = idx++;
        if (!(i in bucket)) bucket[i] = typeof value === "function" ? (value as () => unknown)() : value;
        return [bucket[i], (next: unknown) => {
          bucket[i] = typeof next === "function" ? (next as (prev: unknown) => unknown)(bucket[i]) : next;
        }];
      },
      useRef: (v: unknown) => ({ current: v }),
    };
  }

  const gateBucket: unknown[] = [];
  const gateHooks = makeHooks(gateBucket);
  let cleanupSwitch: { value: boolean; onValueChange: (v: boolean) => void } | undefined;
  let noteInput: { value: string; onChangeText: (v: string) => void } | undefined;
  const gateButtons = new Map<string, () => void>();
  const gateGhostButtons = new Map<string, () => void>();
  let confirmBarCount = 0;

  function gateJsx(type: unknown, props: Record<string, unknown>) {
    if (type === "SettingsSwitch" && props.label === "合并后清理工作树与分支") {
      cleanupSwitch = { value: Boolean(props.value), onValueChange: props.onValueChange as (v: boolean) => void };
    }
    if (type === "TextInput" && props.accessibilityLabel === "处理意见") {
      noteInput = { value: String(props.value ?? ""), onChangeText: props.onChangeText as (v: string) => void };
    }
    if ((type === "Button" || type === "FactoryButton") && typeof props.label === "string" && typeof props.onPress === "function") {
      gateButtons.set(props.label, props.onPress as () => void);
    }
    if (type === "FactoryGhostButton" && typeof props.label === "string" && typeof props.onPress === "function") {
      gateGhostButtons.set(props.label, props.onPress as () => void);
    }
    if (type === "ConfirmBar") confirmBarCount += 1;
    if (typeof type === "function") return type(props);
  }

  const runControlsExports: Record<string, unknown> = {};
  const sharedUi = {
    FactoryButton: "FactoryButton", FactoryErrorBoundary: ({ children }: { children: unknown }) => children,
    FactoryFactRow: "FactoryFactRow", FactoryFormattedText: "FactoryFormattedText",
    FactoryGhostButton: "FactoryGhostButton", FactoryLink: "FactoryLink",
    FactoryProgressBar: "FactoryProgressBar", factoryStyles: {}, FactoryTag: "FactoryTag",
    FactoryText: "FactoryText", toneColor: () => "#EF4444", useOpenAgent: () => () => {},
    useFactoryToast: () => ({ success() {}, error() {} }), factoryReadOnly: () => false,
  };
  loadRunControls(runControlsExports, (name: string) => {
    if (name === "../../shared/factory") return factory;
    if (name === "./model") return model;
    if (name === "./store") return { useFactoryFeed: () => ({ applyRun() {} }), useFactoryClock: () => 0 };
    if (name === "./ui") return sharedUi;
    if (name === "../ui/primitives") return { Button: "Button", ConfirmBar: "ConfirmBar" };
    if (name === "../ui/tokens") return { fieldStyle: () => ({}), font: { body: 14 } };
    if (name === "@getpaseo/plugin/client") return { useRpc: () => async () => ({ run: gateRun }) };
    if (name === "@getpaseo/plugin/client/ui") return { TextInput: "TextInput" };
    if (name === "react") return { useState: gateHooks.useState, useRef: gateHooks.useRef };
    if (name === "react-native") return { View: "View" };
    if (name === "react/jsx-runtime") return { jsx: gateJsx, jsxs: gateJsx, Fragment: "Fragment" };
    return {};
  });

  const decisionExports: Record<string, (props: unknown) => void> = {};
  loadDecisionCards(decisionExports, (name: string) => {
    if (name === "../../shared/factory") return factory;
    if (name === "./advisor-card") return { FactoryAdvisorCard: () => null };
    if (name === "./format") return format;
    if (name === "./model") return model;
    if (name === "./preview-card") return { FactoryPreviewInlineStrip: () => null };
    if (name === "./run-controls") return runControlsExports;
    if (name === "./store") return { useFactoryFeed: () => ({ applyRun() {} }) };
    if (name === "./ui") return sharedUi;
    if (name === "@getpaseo/plugin/client") return { useRpc: () => async () => ({ run: gateRun }) };
    if (name === "@getpaseo/plugin/client/ui") return { Icon: "Icon", SettingsSwitch: "SettingsSwitch", TextInput: "TextInput" };
    if (name === "react") return { useState: gateHooks.useState, useRef: gateHooks.useRef };
    if (name === "react-native") return { Pressable: "Pressable", View: "View" };
    if (name === "react/jsx-runtime") return { jsx: gateJsx, jsxs: gateJsx, Fragment: "Fragment" };
    return {};
  });

  function wsJsx(type: unknown, props: Record<string, unknown>) {
    if (type === "SegmentedControl" && typeof props.onChange === "function") {
      tabChange = props.onChange as (next: string) => void;
    }
    if (type === "FactoryUrgentActions") {
      gateSlot.props = props;
    }
    if (typeof type === "function") return type(props);
  }

  const workspaceExports: Record<string, (props: unknown) => void> = {};
  loadRunWorkspace(workspaceExports, (name: string) => {
    if (name === "../../shared/factory") return factory;
    if (name === "./decision-cards") return { FactoryUrgentActions: "FactoryUrgentActions" };
    if (name === "./delivery-view") return { FactoryDeliveryView: "FactoryDeliveryView" };
    if (name === "./format") return format;
    if (name === "./model") return model;
    if (name === "./overview-model") return overview;
    if (name === "./preview-card") return { FactoryPreviewDecisionCard: "FactoryPreviewDecisionCard", FactoryPreviewInlineStrip: () => null };
    if (name === "./preview-model") return previewModel;
    if (name === "./run-controls") return { CommandBar: "CommandBar", FactoryRunControls: "FactoryRunControls", isInterruptedUrgent: () => false, RunElapsed: "RunElapsed" };
    if (name === "./stage-views") return { FactoryStageWorkspace: "FactoryStageWorkspace" };
    if (name === "./ui") return sharedUi;
    if (name === "../ui/primitives") return { SegmentedControl: "SegmentedControl" };
    if (name === "@getpaseo/plugin/client") return { useSettings: () => ({ status: "ready", values: factory.FactorySettingsSchema.parse({}) }) };
    if (name === "react") {
      return {
        useState(value: unknown) {
          const i = wsCursor++;
          if (!(i in wsState)) wsState[i] = typeof value === "function" ? (value as () => unknown)() : value;
          return [wsState[i], (next: unknown) => {
            wsState[i] = typeof next === "function" ? (next as (prev: unknown) => unknown)(wsState[i]) : next;
          }];
        },
      };
    }
    if (name === "react-native") return { View: "View" };
    if (name === "react/jsx-runtime") return { jsx: wsJsx, jsxs: wsJsx, Fragment: "Fragment" };
    return {};
  });

  function renderAll(remountGate = false) {
    wsCursor = 0;
    gateSlot.props = null;
    workspaceExports.FactoryRunWorkspace({
      props: { theme: baseTheme, layout: { compact: false }, host: { id: "h1" }, navigation: {} },
      run: gateRun,
      snapshot: { runs: [gateRun], profiles: [], roleBindings: {}, appointments: [], unfinishedWorkers: [], storageWarning: null, updatedAt: "" },
      readOnly: false,
    });
    if (remountGate) gateBucket.length = 0;
    cleanupSwitch = undefined;
    noteInput = undefined;
    gateButtons.clear();
    gateGhostButtons.clear();
    confirmBarCount = 0;
    const currentGateProps = ((): Record<string, unknown> | null => gateSlot.props)();
    if (currentGateProps) {
      gateHooks.reset();
      decisionExports.FactoryGateCard({
        theme: baseTheme,
        layout: { compact: false },
        run: gateRun,
        readOnly: false,
        overview: true,
        workspaceArchived: false,
        gateDraft: currentGateProps.gateDraft,
        onChangeGateDraft: currentGateProps.onChangeGateDraft,
        onClearGateDraft: currentGateProps.onClearGateDraft,
      });
    }
  }

  renderAll(true);
  assert.equal(cleanupSwitch?.value, true);
  cleanupSwitch!.onValueChange(false);
  gateGhostButtons.get(model.FACTORY_COPY.note)!();
  renderAll();
  assert.equal(cleanupSwitch?.value, false);
  noteInput!.onChangeText("保留工作树排查");
  renderAll();
  gateButtons.get(model.FACTORY_COPY.approveCloseUnverified)!();
  renderAll();
  assert.equal(confirmBarCount, 1);

  tabChange!("preview");
  renderAll(true);
  assert.equal(gateSlot.props, null);

  tabChange!("overview");
  renderAll(true);
  assert.equal(cleanupSwitch?.value, false, "cleanup toggle must survive tab round-trip");
  assert.equal(noteInput?.value, "保留工作树排查", "note draft must survive tab round-trip");
  assert.equal(confirmBarCount, 0, "tab remount must clear stale confirmation");

  gateButtons.get(model.FACTORY_COPY.approveCloseUnverified)!();
  renderAll();
  assert.equal(confirmBarCount, 1);
  gateRun.revision += 1;
  renderAll();
  assert.equal(confirmBarCount, 0, "revision bump must invalidate confirmation");
  assert.equal(cleanupSwitch?.value, false, "revision bump keeps user draft on same gate");
  assert.equal(noteInput?.value, "保留工作树排查");
});

test("settings-screen.tsx disables invalid-settings reset in read-only mode and guards live feed state before reset", async () => {
  let resetCalls = 0;
  let storageWarning: string | null = "存储异常只读保护";
  const errors: string[] = [];
  const feedbackButtons = new Map<string, { disabled: boolean; onPress: () => void }>();
  const feedbackSources: { reset?: () => Promise<boolean> }[] = [];

  function jsx(type: unknown, props: Record<string, unknown>) {
    if (type === "Button" && typeof props.label === "string" && typeof props.onPress === "function") {
      feedbackButtons.set(props.label, { disabled: Boolean(props.disabled), onPress: props.onPress as () => void });
    }
    if (typeof type === "function") return type(props);
  }

  const settingsPageExports: Record<string, unknown> = {};
  loadSettingsPage(settingsPageExports, (name: string) => {
    if (name === "./primitives") return { Button: "Button", Notice: ({ children }: { children: unknown }) => children };
    if (name === "./tokens") return { space: { lg: 16, xl: 24 } };
    if (name === "@getpaseo/plugin/client/ui") return { ScrollView: ({ children }: { children: unknown }) => children };
    if (name === "react/jsx-runtime") return { jsx, jsxs: jsx, Fragment: "Fragment" };
    return {};
  });

  const currentFeed = () => ({
    connectionState: "connected" as const,
    error: null,
    lastSyncedAt: "2026-01-01T00:00:00Z",
    snapshot: {
      runs: [],
      profiles: [],
      roleBindings: {},
      appointments: [],
      unfinishedWorkers: [],
      storageWarning,
      updatedAt: "2026-01-01T00:00:00Z",
    },
    applyRun() {},
    removeRuns() {},
    async refreshFactoryFeed() {},
    openOverview: () => true,
  });

  const state: unknown[] = [];
  let cursor = 0;
  const settingsExports: Record<string, (props: unknown) => void> = {};
  loadSettingsScreen(settingsExports, (name: string) => {
    if (name === "../../shared/factory") return factory;
    if (name === "../../shared/factory-report") return { permissionSummary: () => "" };
    if (name === "./model") return model;
    if (name === "./overview-model") return overview;
    if (name === "./personnel") return { PersonnelEditor: "PersonnelEditor" };
    if (name === "./store") {
      return {
        useFactoryFeed: () => currentFeed(),
        useFactoryFeedReader: () => currentFeed,
        createSettingsQueue: () => () => {},
        patchFactorySettings: (v: unknown) => v,
        factorySettingsRpc: { read: "read" },
      };
    }
    if (name === "./ui") {
      return {
        FactoryButton: "FactoryButton",
        FactoryNotices: "FactoryNotices",
        FactoryTag: "FactoryTag",
        FactoryText: "FactoryText",
        factoryReadOnly: (f: { connectionState: string; error: string | null; snapshot: { storageWarning: string | null } | null }) =>
          f.connectionState !== "connected" || Boolean(f.error || f.snapshot?.storageWarning),
        factoryStyles: {},
        useFactoryToast: () => ({ success() {}, error: (msg: string) => errors.push(msg) }),
      };
    }
    if (name === "../ui/primitives") return { Button: "Button", Notice: "Notice" };
    if (name === "../ui/settings-page") {
      return {
        SettingsPage: ({ children }: { children: unknown }) => children,
        SettingsFeedback: (props: Record<string, unknown>) => {
          feedbackSources.push(props.source as { reset?: () => Promise<boolean> });
          return (settingsPageExports.SettingsFeedback as (p: Record<string, unknown>) => unknown)(props);
        },
      };
    }
    if (name === "../ui/tokens") return { fieldStyle: () => ({}), font: { body: 14 } };
    if (name === "@getpaseo/plugin/client") {
      return {
        useSettings: () => ({
          status: "invalid",
          error: "invalid json",
          saving: false,
          saveError: null,
          reload: async () => {},
          reset: async () => {
            resetCalls += 1;
            return true;
          },
        }),
        useRpc: () => async () => ({}),
      };
    }
    if (name === "@getpaseo/plugin/client/ui") {
      return {
        SettingsCard: "SettingsCard", SettingsSection: "SettingsSection",
        SettingsSelect: "SettingsSelect", SettingsSwitch: "SettingsSwitch", TextInput: "TextInput",
      };
    }
    if (name === "react") {
      return {
        useState(value: unknown) {
          const i = cursor++;
          if (!(i in state)) state[i] = typeof value === "function" ? (value as () => unknown)() : value;
          return [state[i], (next: unknown) => {
            state[i] = typeof next === "function" ? (next as (prev: unknown) => unknown)(state[i]) : next;
          }];
        },
      };
    }
    if (name === "react-native") return { View: "View" };
    if (name === "react/jsx-runtime") return { jsx, jsxs: jsx, Fragment: "Fragment" };
    return {};
  });

  function render() {
    cursor = 0;
    feedbackButtons.clear();
    feedbackSources.length = 0;
    settingsExports.FactorySettingsScreen({ theme: baseTheme, layout: { compact: false } });
  }

  render();
  const resetBtn = feedbackButtons.get("恢复默认设置");
  assert.ok(resetBtn);
  assert.equal(resetBtn.disabled, true, "reset button must be disabled in read-only mode");
  resetBtn.onPress();
  await Promise.resolve();
  assert.equal(resetCalls, 0);

  storageWarning = null;
  render();
  const writableSource = feedbackSources[0];
  assert.ok(writableSource?.reset);
  assert.equal(feedbackButtons.get("恢复默认设置")?.disabled, false);
  storageWarning = "点击前刚进入只读";
  const ok = await writableSource.reset();
  assert.equal(ok, false);
  assert.equal(resetCalls, 0);
  assert.ok(errors.some(msg => msg.includes("只读期间无法重置设置")));
});

test("screen.tsx clears stale wide selection when unmatched query comes from all tab and narrow clear button is pressed", () => {
  const runA = makeRun("alpha", { title: "Alpha 修复", status: "waiting_gate", pendingGate: makeGate("g-a") });
  const runB = makeRun("beta", { title: "Beta 功能", status: "running" });
  const state: unknown[] = [];
  let cursor = 0;
  let onRootLayout: ((event: { nativeEvent: { layout: { width: number } } }) => void) | undefined;
  let modeChange: ((next: string) => void) | undefined;
  let toolbarChange: ((patch: Record<string, unknown>) => void) | undefined;
  const rowSelects = new Map<string, () => void>();
  const buttons = new Map<string, () => void>();
  const renderedWorkspaceRunIds: string[] = [];

  function jsx(type: unknown, props: Record<string, unknown>) {
    if (type === "View" && typeof props.onLayout === "function") {
      onRootLayout = props.onLayout as typeof onRootLayout;
    }
    if (type === "SegmentedControl" && typeof props.onChange === "function") {
      modeChange = props.onChange as (next: string) => void;
    }
    if (type === "FactoryOverviewToolbar" && typeof props.onChangeFilter === "function") {
      toolbarChange = props.onChangeFilter as (patch: Record<string, unknown>) => void;
    }
    if (type === "FactoryWorkbenchRow" && props.run && typeof props.onSelect === "function") {
      const run = props.run as FactoryRun;
      rowSelects.set(run.id, () => (props.onSelect as (r: FactoryRun) => void)(run));
    }
    if (type === "FactoryButton" && typeof props.label === "string" && typeof props.onPress === "function") {
      buttons.set(props.label, props.onPress as () => void);
    }
    if (type === "FactoryRunWorkspace" && props.run) {
      renderedWorkspaceRunIds.push((props.run as FactoryRun).id);
    }
    if (typeof type === "function") return type(props);
  }

  const Modal = ({ open, children }: { open: boolean; children: unknown }) => (open ? children : null);
  Modal.Content = ({ children }: { children: unknown }) => children;

  const screenExports: Record<string, (props: unknown) => void> = {};
  loadScreen(screenExports, (name: string) => {
    if (name === "../../shared/factory") return factory;
    if (name === "./model") return model;
    if (name === "./overview-model") return overview;
    if (name === "./overview-row") return { FactoryOverviewSection: "FactoryOverviewSection", FactoryWorkbenchRow: "FactoryWorkbenchRow" };
    if (name === "./overview-toolbar") return { FactoryOverviewToolbar: "FactoryOverviewToolbar" };
    if (name === "./run-workspace") return { FactoryRunWorkspace: "FactoryRunWorkspace" };
    if (name === "./settings-screen") return { FactorySettingsScreen: "FactorySettingsScreen" };
    if (name === "./start-form") return { FactoryStartForm: "FactoryStartForm" };
    if (name === "./store") {
      return {
        openFactoryPanel() {},
        useFactoryFeed: () => ({
          snapshot: {
            runs: [runA, runB], profiles: [], roleBindings: {}, appointments: [],
            unfinishedWorkers: [], storageWarning: null, updatedAt: "2026-01-01T00:00:00Z",
          },
          connectionState: "connected", error: null, lastSyncedAt: "2026-01-01T00:00:00Z",
          applyRun() {}, removeRuns() {}, async refreshFactoryFeed() {}, openOverview: () => true,
        }),
        useFactoryFeedReader: () => () => ({ snapshot: { runs: [runA, runB] }, connectionState: "connected", error: null }),
        useFactorySnapshot: () => null,
      };
    }
    if (name === "./ui") {
      return {
        FactoryButton: "FactoryButton", FactoryCard: "FactoryCard",
        FactoryErrorBoundary: ({ children }: { children: unknown }) => children,
        FactoryGhostButton: "FactoryGhostButton", FactoryNotices: "FactoryNotices",
        factoryReadOnly: () => false, factoryStyles: {}, FactoryTag: "FactoryTag", FactoryText: "FactoryText",
      };
    }
    if (name === "../ui/primitives") return { SearchField: "SearchField", SegmentedControl: "SegmentedControl" };
    if (name === "../ui/tokens") return { radius: { medium: 8 }, space: { xs: 4, sm: 8, md: 12 } };
    if (name === "@getpaseo/plugin/client") {
      return {
        useHosts: () => [{ serverId: "h1", status: "online" }],
        useRpc: () => async () => ({ deletedIds: [], skippedIds: [] }),
        useSettings: () => ({ status: "ready", values: factory.FactorySettingsSchema.parse({}) }),
        useWorkspace: () => null,
        useWorkspaceLayout: () => ({ open() {} }),
        useWorkspaces: () => [],
      };
    }
    if (name === "@getpaseo/plugin/client/ui") return { Icon: "Icon", Modal, ScrollView: "ScrollView", SidebarRow: "SidebarRow", useToast: () => ({ show() {}, error() {} }) };
    if (name === "react") {
      return {
        useMemo: (fn: () => unknown) => fn(),
        useRef: (v: unknown) => ({ current: v }),
        useState(value: unknown) {
          const i = cursor++;
          if (!(i in state)) state[i] = typeof value === "function" ? (value as () => unknown)() : value;
          return [state[i], (next: unknown) => {
            state[i] = typeof next === "function" ? (next as (prev: unknown) => unknown)(state[i]) : next;
          }];
        },
      };
    }
    if (name === "react-native") return { Pressable: "Pressable", View: "View" };
    if (name === "react/jsx-runtime") return { jsx, jsxs: jsx, Fragment: "Fragment" };
    return {};
  });

  function render() {
    cursor = 0;
    rowSelects.clear();
    buttons.clear();
    renderedWorkspaceRunIds.length = 0;
    screenExports.FactoryOverviewScreen({
      theme: baseTheme,
      layout: { compact: false },
      host: { id: "h1" },
      params: {},
      navigation: { openWorkspace() {} },
    });
  }

  render();
  onRootLayout!({ nativeEvent: { layout: { width: 1200 } } });
  render();
  rowSelects.get("alpha")!();
  render();
  assert.deepEqual(renderedWorkspaceRunIds, ["alpha"]);

  modeChange!("all");
  render();
  toolbarChange!({ query: "完全不匹配" });
  render();
  modeChange!("workbench");
  render();

  onRootLayout!({ nativeEvent: { layout: { width: 640 } } });
  render();
  assert.deepEqual(renderedWorkspaceRunIds, []);
  assert.ok(buttons.has("清空搜索"));
  buttons.get("清空搜索")!();
  render();
  assert.deepEqual(renderedWorkspaceRunIds, [], "clearing narrow empty-search must not reopen old run alpha");
  assert.ok(rowSelects.has("alpha"));
  assert.ok(rowSelects.has("beta"));
});

test("screen.tsx clears stale selectedRunId when live progress evicts narrow match and user jumps to all-runs search or archive", () => {
  const beta = makeRun("beta", { title: "Beta 功能", status: "running", currentStageId: "implement", currentRole: "developer" });
  const done = makeRun("done-1", { title: "已完成归档", status: "completed", currentStageId: "completed", completedAt: "2026-01-02T00:00:00.000Z" });
  let snapshotRuns = [beta, done];
  const state: unknown[] = [];
  let cursor = 0;
  let onRootLayout: ((event: { nativeEvent: { layout: { width: number } } }) => void) | undefined;
  let searchChange: ((q: string) => void) | undefined;
  let archivePress: (() => void) | undefined;
  const toolbarSlot: { props: Record<string, unknown> | null } = { props: null };
  const rowSelects = new Map<string, () => void>();
  const buttons = new Map<string, () => void>();
  const renderedWorkspaceRunIds: string[] = [];

  function jsx(type: unknown, props: Record<string, unknown>) {
    if (type === "View" && typeof props.onLayout === "function") {
      onRootLayout = props.onLayout as typeof onRootLayout;
    }
    if (type === "SearchField" && typeof props.onChangeText === "function") {
      searchChange = props.onChangeText as (q: string) => void;
    }
    if (type === "FactoryOverviewToolbar") {
      toolbarSlot.props = props;
    }
    if (type === "Pressable" && typeof props.onPress === "function" && props.accessibilityRole === "button") {
      archivePress = props.onPress as () => void;
    }
    if (type === "FactoryWorkbenchRow" && props.run && typeof props.onSelect === "function") {
      const run = props.run as FactoryRun;
      rowSelects.set(run.id, () => (props.onSelect as (r: FactoryRun) => void)(run));
    }
    if (type === "FactoryButton" && typeof props.label === "string" && typeof props.onPress === "function") {
      buttons.set(props.label, props.onPress as () => void);
    }
    if (type === "FactoryRunWorkspace" && props.run) {
      renderedWorkspaceRunIds.push((props.run as FactoryRun).id);
    }
    if (typeof type === "function") return type(props);
  }

  const Modal = ({ open, children }: { open: boolean; children: unknown }) => (open ? children : null);
  Modal.Content = ({ children }: { children: unknown }) => children;

  const screenExports: Record<string, (props: unknown) => void> = {};
  loadScreen(screenExports, (name: string) => {
    if (name === "../../shared/factory") return factory;
    if (name === "./model") return model;
    if (name === "./overview-model") return overview;
    if (name === "./overview-row") return { FactoryOverviewSection: "FactoryOverviewSection", FactoryWorkbenchRow: "FactoryWorkbenchRow" };
    if (name === "./overview-toolbar") return { FactoryOverviewToolbar: "FactoryOverviewToolbar" };
    if (name === "./run-workspace") return { FactoryRunWorkspace: "FactoryRunWorkspace" };
    if (name === "./settings-screen") return { FactorySettingsScreen: "FactorySettingsScreen" };
    if (name === "./start-form") return { FactoryStartForm: "FactoryStartForm" };
    if (name === "./store") {
      return {
        openFactoryPanel() {},
        useFactoryFeed: () => ({
          snapshot: {
            runs: snapshotRuns, profiles: [], roleBindings: {}, appointments: [],
            unfinishedWorkers: [], storageWarning: null, updatedAt: "2026-01-01T00:00:00Z",
          },
          connectionState: "connected", error: null, lastSyncedAt: "2026-01-01T00:00:00Z",
          applyRun() {}, removeRuns() {}, async refreshFactoryFeed() {}, openOverview: () => true,
        }),
        useFactoryFeedReader: () => () => ({ snapshot: { runs: snapshotRuns }, connectionState: "connected", error: null }),
        useFactorySnapshot: () => null,
      };
    }
    if (name === "./ui") {
      return {
        FactoryButton: "FactoryButton", FactoryCard: "FactoryCard",
        FactoryErrorBoundary: ({ children }: { children: unknown }) => children,
        FactoryGhostButton: "FactoryGhostButton", FactoryNotices: "FactoryNotices",
        factoryReadOnly: () => false, factoryStyles: {}, FactoryTag: "FactoryTag", FactoryText: "FactoryText",
      };
    }
    if (name === "../ui/primitives") return { SearchField: "SearchField", SegmentedControl: "SegmentedControl" };
    if (name === "../ui/tokens") return { radius: { medium: 8 }, space: { xs: 4, sm: 8, md: 12 } };
    if (name === "@getpaseo/plugin/client") {
      return {
        useHosts: () => [{ serverId: "h1", status: "online" }],
        useRpc: () => async () => ({ deletedIds: [], skippedIds: [] }),
        useSettings: () => ({ status: "ready", values: factory.FactorySettingsSchema.parse({}) }),
        useWorkspace: () => null,
        useWorkspaceLayout: () => ({ open() {} }),
        useWorkspaces: () => [],
      };
    }
    if (name === "@getpaseo/plugin/client/ui") return { Icon: "Icon", Modal, ScrollView: "ScrollView", SidebarRow: "SidebarRow", useToast: () => ({ show() {}, error() {} }) };
    if (name === "react") {
      return {
        useMemo: (fn: () => unknown) => fn(),
        useRef: (v: unknown) => ({ current: v }),
        useState(value: unknown) {
          const i = cursor++;
          if (!(i in state)) state[i] = typeof value === "function" ? (value as () => unknown)() : value;
          return [state[i], (next: unknown) => {
            state[i] = typeof next === "function" ? (next as (prev: unknown) => unknown)(state[i]) : next;
          }];
        },
      };
    }
    if (name === "react-native") return { Pressable: "Pressable", View: "View" };
    if (name === "react/jsx-runtime") return { jsx, jsxs: jsx, Fragment: "Fragment" };
    return {};
  });

  function render() {
    cursor = 0;
    toolbarSlot.props = null;
    archivePress = undefined;
    rowSelects.clear();
    buttons.clear();
    renderedWorkspaceRunIds.length = 0;
    screenExports.FactoryOverviewScreen({
      theme: baseTheme,
      layout: { compact: false },
      host: { id: "h1" },
      params: {},
      navigation: { openWorkspace() {} },
    });
  }

  for (const exitAction of ["search-all", "archive"] as const) {
    state.length = 0;
    snapshotRuns = [beta, done];
    render();
    onRootLayout!({ nativeEvent: { layout: { width: 1200 } } });
    render();
    searchChange!("Beta 研发实现");
    render();
    rowSelects.get("beta")!();
    render();
    assert.deepEqual(renderedWorkspaceRunIds, ["beta"]);

    onRootLayout!({ nativeEvent: { layout: { width: 640 } } });
    render();
    assert.deepEqual(renderedWorkspaceRunIds, ["beta"]);

    snapshotRuns = [makeRun("beta", { title: "Beta 功能", status: "running", currentStageId: "test", currentRole: "tester" }), done];
    render();
    assert.deepEqual(renderedWorkspaceRunIds, [], "advanced run exits search queue and leaves narrow detail");
    assert.ok(buttons.has("在全部任务中搜索"));

    if (exitAction === "search-all") {
      buttons.get("在全部任务中搜索")!();
    } else {
      assert.ok(archivePress);
      archivePress!();
    }
    render();
    assert.deepEqual(renderedWorkspaceRunIds, [], `${exitAction} must not reopen stale beta detail`);
    const currentToolbar = ((): Record<string, unknown> | null => toolbarSlot.props)();
    assert.ok(currentToolbar, `${exitAction} must render all-runs search list`);
    const toolbarFilter = currentToolbar.filter as { query: string; status: string };
    assert.equal(toolbarFilter.query, "Beta 研发实现");
    assert.equal(toolbarFilter.status, "all");
  }
});
