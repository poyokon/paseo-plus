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
    previewUrl: "http://192.168.48.50:32770",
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
