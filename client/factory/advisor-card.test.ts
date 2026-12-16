import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { test } from "node:test";
import { compileFunction } from "node:vm";
import ts from "typescript";
import type { FactoryAdvisoryAction } from "../../shared/factory";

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
const reports = await import("../../shared/factory-report");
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

const loadDecisionCards = compile("./decision-cards.tsx");
const loadRunControls = compile("./run-controls.tsx");
const loadAdvisor = compile("./advisor-card.tsx");
const loadDeliveryView = compile("./delivery-view.tsx");
const loadSettingsScreen = compile("./settings-screen.tsx");

function mount(kind: "permission" | "manual_intervention" | "issue_confirm" | "close" | "rework_escalation", action: FactoryAdvisoryAction) {
  const permission = kind === "permission";
  const texts: unknown[] = [];
  const run = {
    id: "run", revision: 1, currentRole: "lead", currentStageId: "implement", stages: [],
    status: permission ? "running" : "waiting_gate", activeAgentId: "agent",
    title: "测试任务", factoryName: "factory", projectName: "Project", workspaceId: "ws", workspaceName: "Workspace",
    history: [], skippedCoreStages: [], acceptanceCriteria: [], reworkCount: 0, maxAutoRework: 2,
    pendingPermission: permission ? {
      eventKey: undefined as string | undefined, permissionId: "request", agentId: "agent", role: "lead", title: "读取", name: "read", description: "",
    } : null,
    pendingGate: permission ? null : { id: "gate", kind, stageId: "implement", title: "确认", summary: "" },
  };
  const settings = factory.FactorySettingsSchema.parse({});
  const source = { status: "ready", values: settings };
  const advisory = {
    targetKey: permission ? "perm:request" : "gate:gate", tone: settings.advisorTone,
    verdict: "建议继续", reason: "检查通过", risk: null as string | null,
    recommendedAction: action, recommendedLabel: "不可信操作名", suggestedNote: "内部意见", alternatives: [],
  };
  const writes: unknown[] = [];
  const state: unknown[] = [];
  let cursor = 0;
  let enabled = false;
  let lastLayoutKey: unknown = Symbol("init");
  const ghostButtons = new Map<string, () => void>();
  let confirm: (() => void) | undefined;
  const buttons = new Map<string, () => void>();
  const advisor: Record<string, unknown> = {};
  const runControls: Record<string, unknown> = {};
  const decisionCards: Record<string, (props: unknown) => void> = {};

  function jsx(
    type: unknown,
    props: { label: string; disabled: boolean; onPress(): void; onConfirm(): void; onLayout?: () => void; children?: unknown },
    key?: unknown,
  ) {
    if (typeof type === "function" && (type === advisor.FactoryAdvisorCard || type === runControls.ActionBar)) {
      return type(props);
    }
    if (type === "FactoryText" && "children" in props) texts.push(props.children);
    if ("onLayout" in props && typeof props.onLayout === "function") {
      if (key !== lastLayoutKey) {
        lastLayoutKey = key;
        props.onLayout();
      }
    }
    if (type === "GhostButton" && !props.disabled) ghostButtons.set(props.label, props.onPress);
    if (type === "Button" && !props.disabled) buttons.set(props.label, props.onPress);
    if (type === "ConfirmBar" && !props.disabled) confirm = props.onConfirm;
  }

  const modules: Record<string, unknown> = {
    "../../shared/factory": factory, "../../shared/factory-report": reports, "./model": model, "./format": format,
    "react/jsx-runtime": { jsx, jsxs: jsx },
    react: {
      useRef: (current: unknown) => ({ current }),
      useState(value: unknown) {
        const i = cursor++;
        if (!(i in state)) state[i] = value;
        return [state[i], (next: unknown) => { state[i] = next; }];
      },
    },
    "react-native": { View: "View", Pressable: "Pressable", Text: "Text" },
    "@getpaseo/plugin/client": {
      useSettings: () => source,
      useRpc: () => async (input: unknown) => { writes.push(input); return { run }; },
    },
    "@getpaseo/plugin/client/ui": { Icon: "Icon", SettingsSwitch: "SettingsSwitch", TextInput: "TextInput" },
    "@tanstack/react-query": {
      useQuery({ queryFn }: { queryFn: unknown }) {
        enabled = typeof queryFn === "function";
        return { data: { advisory } };
      },
    },
    "./store": { useFactoryFeed: () => ({ applyRun() {}, refreshFactoryFeed() {} }), useFactoryClock: () => Date.now() },
    "./preview-card": { FactoryPreviewInlineStrip: () => null },
    "./ui": {
      FactoryButton: "FactoryButton", FactoryGhostButton: "GhostButton", FactoryText: "FactoryText",
      FactoryTag: "FactoryTag", FactoryFactRow: "FactoryFactRow", FactoryFormattedText: "FactoryFormattedText",
      FactoryErrorBoundary: ({ children }: { children: unknown }) => children,
      factoryStyles: {}, factoryReadOnly: () => false, toneColor: () => "#000",
      useOpenAgent: () => undefined, useFactoryToast: () => ({ success() {}, error() {} }),
    },
    "../ui/primitives": { Button: "Button", ConfirmBar: "ConfirmBar", Notice: "Notice", row: {} },
    "../ui/tokens": { space: { xs: 4, sm: 8, md: 12 }, radius: { medium: 8 }, font: { body: 14, small: 12 }, fieldStyle: () => ({}) },
  };
  const resolve = (name: string) => modules[name] ?? {};
  loadRunControls(runControls, resolve);
  modules["./run-controls"] = runControls;
  loadAdvisor(advisor, resolve);
  modules["./advisor-card"] = advisor;
  loadDecisionCards(decisionCards, resolve);

  function render(workspaceArchived = false, readOnly = false) {
    buttons.clear();
    ghostButtons.clear();
    cursor = 0;
    confirm = undefined;
    enabled = false;
    const props = { run, workspaceArchived, readOnly, theme: { colors: {} }, host: {}, layout: {} };
    const Card = permission ? decisionCards.FactoryPermissionCard : decisionCards.FactoryGateCard;
    Card(props);
    return { enabled, confirm: confirm as (() => void) | undefined };
  }
  function press(label: string) {
    const handler = buttons.get(label);
    assert.ok(handler, label);
    handler();
  }
  function expandAdvisor(workspaceArchived = false, readOnly = false) {
    render(workspaceArchived, readOnly);
    if (buttons.has("展开依据")) {
      press("展开依据");
      return render(workspaceArchived, readOnly);
    }
    return { enabled, confirm };
  }
  return { run, settings, source, advisory, render, expandAdvisor, press, buttons, ghostButtons, writes, texts };
}

test("advisor waits for ready settings and respects opt-out and tone changes", () => {
  const page = mount("permission", "allow");
  page.settings.advisorAutoTrigger = true;
  for (const state of ["loading", "invalid", "error"]) {
    page.source.status = state;
    assert.equal(page.render().enabled, false);
    assert.equal(page.buttons.size, 0);
  }
  page.source.status = "ready";
  page.settings.advisorEnabled = false;
  assert.equal(page.render().enabled, false);
  page.settings.advisorEnabled = true;
  page.settings.advisorTone = "plain";
  assert.equal(page.render().enabled, true);
  assert.ok(!page.buttons.has("展开依据"));
  assert.ok(!page.buttons.has("采纳 · 允许本次"));
  page.advisory.tone = "plain";
  page.render();
  assert.ok(page.buttons.has("展开依据"));
  assert.ok(!page.buttons.has("采纳 · 允许本次"));
  page.press("展开依据");
  page.render();
  page.press("采纳 · 允许本次");
  assert.deepEqual(page.writes, [{ runId: "run", agentId: "agent", permissionId: "request", behavior: "allow" }]);
});

test("advisor respects manual generation, stale targets, read-only state and archived permissions", () => {
  const page = mount("permission", "allow");
  assert.equal(page.settings.advisorAutoTrigger, false);
  assert.equal(page.render().enabled, false);
  page.press("生成决策建议");
  assert.equal(page.render().enabled, true);
  assert.ok(page.buttons.has("展开依据"));
  assert.ok(!page.buttons.has("采纳 · 允许本次"));
  page.press("展开依据");
  page.render();
  assert.ok(page.buttons.has("采纳 · 允许本次"));
  page.run.revision++;
  assert.equal(page.render().enabled, false);
  page.settings.advisorAutoTrigger = true;
  page.advisory.targetKey = "perm:obsolete";
  page.render();
  assert.ok(!page.buttons.has("展开依据"));
  assert.ok(!page.buttons.has("采纳 · 允许本次"));
  page.advisory.targetKey = "perm:request";
  assert.equal(page.render(false, true).enabled, false);
  assert.ok(!page.buttons.has("采纳 · 允许本次"));
  assert.equal(page.render(true).enabled, false);
  assert.equal(page.buttons.size, 0);
  assert.deepEqual(page.writes, []);
});

test("advised denial requires confirmation and retains the exact permission identity", () => {
  const page = mount("permission", "deny");
  page.settings.advisorAutoTrigger = true;
  page.expandAdvisor();
  page.press("采纳 · 拒绝");
  assert.deepEqual(page.writes, []);
  const { confirm } = page.render();
  assert.ok(confirm);
  confirm();
  assert.deepEqual(page.writes, [{ runId: "run", agentId: "agent", permissionId: "request", behavior: "deny" }]);
});

test("a new permission or read-only transition invalidates a pending denial", () => {
  const page = mount("permission", "deny");
  page.settings.advisorAutoTrigger = true;
  page.expandAdvisor();
  page.press("采纳 · 拒绝");
  assert.ok(page.render().confirm);
  assert.equal(page.render(false, true).confirm, undefined);
  assert.equal(page.render().confirm, undefined);
  page.press("采纳 · 拒绝");
  page.run.pendingPermission!.permissionId = "next";
  assert.equal(page.render().confirm, undefined);
  assert.ok(!page.buttons.has("采纳 · 拒绝"));
  assert.deepEqual(page.writes, []);
});

test("advised retry, close and cancellation cannot skip the normal confirmation", () => {
  for (const [kind, action, label] of [
    ["manual_intervention", "approve", model.FACTORY_COPY.retryStage],
    ["close", "approve", model.FACTORY_COPY.approveCloseUnverified],
    ["manual_intervention", "cancel", model.FACTORY_COPY.cancel],
  ] as const) {
    const page = mount(kind, action);
    page.settings.advisorAutoTrigger = true;
    page.expandAdvisor();
    page.press("采纳 · " + label);
    assert.ok(page.render().confirm);
    page.run.revision++;
    assert.equal(page.render().confirm, undefined);
    assert.deepEqual(page.writes, []);
  }
});

test("advised issue approval respects archive restrictions and keeps suggested text internal", () => {
  const page = mount("issue_confirm", "approve");
  page.settings.advisorAutoTrigger = true;
  page.expandAdvisor(true);
  assert.ok(!page.buttons.has("采纳 · 重新核对目标仓库"));
  page.expandAdvisor();
  page.press("采纳 · 重新核对目标仓库");
  assert.deepEqual(page.writes, [{ runId: "run", gateId: "gate", expectedRevision: page.run.revision, action: "approve", note: "内部意见" }]);
});

test("M3 permission layout and response reference the same event without command content", () => {
  const page = mount("permission", "allow");
  page.settings.advisorAutoTrigger = true;
  const key = "a".repeat(64);
  page.run.pendingPermission!.eventKey = key;
  page.expandAdvisor();
  page.press("采纳 · 允许本次");
  assert.deepEqual(page.writes, [
    { runId: "run", key, surface: "panel" },
    { runId: "run", agentId: "agent", permissionId: "request", eventKey: key, behavior: "allow" },
  ]);
});

test("M5 personnel controls require a current confirmation and cannot write in read-only mode", () => {
  const state: unknown[] = [];
  const writes: unknown[] = [];
  let cursor = 0;
  let confirm: (() => void) | undefined;
  let hire: (() => void) | undefined;
  let timing: ((value: string) => void) | undefined;
  function jsx(type: string, props: { label: string; disabled: boolean; onPress(): void; onConfirm(): void; onChange(value: string): void }) {
    if (type === "button" && props.label === "任命" && !props.disabled) hire = props.onPress;
    if (type === "confirm" && !props.disabled) confirm = props.onConfirm;
    if (type === "segment") timing = props.onChange;
  }
  const modules: Record<string, unknown> = {
    "../../shared/factory": factory,
    "react/jsx-runtime": { jsx, jsxs: jsx },
    react: {
      useState(value: unknown) {
        const i = cursor++;
        if (!(i in state)) state[i] = value;
        return [state[i], (next: unknown) => { state[i] = next; }];
      },
    },
    "@getpaseo/plugin/client": { useRpc: () => async (input: unknown) => { writes.push(input); return { message: "ok" }; } },
    "./store": { useFactoryFeed: () => ({ refreshFactoryFeed() {} }) },
    "./ui": { FactoryButton: "button", factoryStyles: {}, useFactoryToast: () => ({ success() {} }) },
    "../ui/primitives": { ConfirmBar: "confirm", SegmentedControl: "segment" },
  };
  const component: Record<string, (props: unknown) => void> = {};
  compile("./personnel.tsx")(component, (name: string) => modules[name] ?? {});
  const run = { id: "r", revision: 1, currentRole: "tester", status: "running", currentStageId: "test" };
  const snapshot = { appointments: [], roleBindings: {}, profiles: [{ id: "bot", name: "New", model: "new-model", provider: "p" }] };
  function render(disabled = false) {
    cursor = 0;
    hire = confirm = timing = undefined;
    component.PersonnelEditor({ role: "tester", run, snapshot, disabled });
    return { hire: hire as (() => void) | undefined, confirm: confirm as (() => void) | undefined,
      timing: timing as ((value: string) => void) | undefined };
  }
  assert.equal(render(true).hire, undefined);
  render().timing!("now");
  render().hire!();
  assert.ok(render().confirm);
  assert.equal(writes.length, 0);
  run.revision++;
  assert.equal(render().confirm, undefined);
  render().hire!();
  assert.equal(render(true).confirm, undefined);
  render().confirm!();
  assert.deepEqual(writes, [{ action: "hire", scope: "run", runId: "r", role: "tester", profileId: "bot",
    timing: "now", expectedRevision: 2, expectedVersion: 0, provider: "p", model: "new-model" }]);
});

test("M6 escalation leaves the rework decision to the manager", () => {
  const page = mount("rework_escalation", "approve");
  page.settings.advisorAutoTrigger = true;
  Object.assign(page.run, { history: [], issueRounds: [{ found: ["A"], closed: [] }, { found: ["A"], closed: [] }] });
  assert.equal(page.render().enabled, false);
  assert.match(JSON.stringify(page.texts), /问题反复/);
  assert.equal([...page.buttons.keys()].some(label => label.startsWith("采纳")), false);
  assert.deepEqual(page.writes, []);
});

test("M8 delivery view renders structured evidence and folds historical gaps until expanded", () => {
  const state: unknown[] = [];
  let cursor = 0;
  const buttons = new Map<string, () => void>();
  const texts: string[] = [];
  const tags: string[] = [];
  function jsx(type: unknown, props: { label?: string; onPress?: () => void; children?: unknown }) {
    if (typeof type === "function") return type(props);
    if (type === "GhostButton" && props.label && props.onPress) buttons.set(props.label, props.onPress);
    if (type === "FactoryTag" && props.label) tags.push(props.label);
    if (type === "FactoryText" && props.children !== undefined) {
      texts.push(Array.isArray(props.children) ? props.children.join("") : String(props.children));
    }
  }
  const modules: Record<string, unknown> = {
    "../../shared/factory": factory,
    "../../shared/factory-report": reports,
    "./overview-model": overview,
    "react/jsx-runtime": { jsx, jsxs: jsx },
    react: {
      useState(value: unknown) {
        const i = cursor++;
        if (!(i in state)) state[i] = value;
        return [state[i], (next: unknown) => { state[i] = next; }];
      },
    },
    "react-native": { View: "View" },
    "./ui": {
      FactoryFactRow: "FactoryFactRow", FactoryFormattedText: "FactoryFormattedText",
      FactoryGhostButton: "GhostButton", FactoryLink: "FactoryLink",
      FactoryTag: "FactoryTag", FactoryText: "FactoryText", factoryStyles: {},
    },
  };
  const exports: Record<string, (props: unknown) => void> = {};
  loadDeliveryView(exports, (name: string) => modules[name] ?? {});
  const run = {
    id: "task", title: "修复登录", projectName: "Project", workspaceId: "w", workspaceName: "Workspace",
    status: "completed", currentStageId: "completed", currentRole: "supervisor", roleAgents: {},
    requirement: "修复登录态刷新异常", deliveryReport: "已完成修复并验证通过",
    acceptanceCriteria: ["并发刷新不登出"], skippedCoreStages: [], reworkCount: 0,
    stages: [{
      id: "test", title: "测试验证", role: "tester", status: "passed", profileName: "Tester",
      summary: "全部 12 项测试通过", error: null,
      artifacts: { changedFiles: ["src/auth.ts"], verificationCommands: ["npm test"], commitSha: "abc1234" },
    }],
    history: [{ at: "2026-01-01T00:00:00Z", stageId: "test", event: "blocked", detail: "曾出现未实测提示" }],
  };
  function render() {
    cursor = 0;
    buttons.clear();
    texts.length = 0;
    tags.length = 0;
    exports.FactoryDeliveryView({ theme: { colors: {} }, run });
  }
  render();
  assert.ok(tags.includes("测试通过并附命令"));
  assert.ok(buttons.has("历史例外（1）"));
  assert.equal(texts.some(line => line.includes("曾出现未实测提示")), false);
  buttons.get("历史例外（1）")!();
  render();
  assert.ok(buttons.has("收起历史例外"));
  assert.equal(texts.some(line => line.includes("曾出现未实测提示")), true);
});

test("M8 settings screen folds permission diagnostics until explicitly expanded", () => {
  const state: unknown[] = [];
  let cursor = 0;
  const buttons = new Map<string, () => void>();
  const texts: string[] = [];
  function jsx(type: unknown, props: { label?: string; onPress?: () => void; children?: unknown }) {
    if (typeof type === "function") return type(props);
    if (type === "FactoryButton" && props.label && props.onPress) buttons.set(props.label, props.onPress);
    if (type === "FactoryText" && props.children !== undefined) {
      texts.push(Array.isArray(props.children) ? props.children.join("") : String(props.children));
    }
  }
  const settings = factory.FactorySettingsSchema.parse({});
  const run = {
    id: "run-diag-1", title: "权限测试", projectId: "proj-1", projectName: "Project",
    workspaceId: "w", workspaceName: "Workspace", status: "running",
    currentStageId: "test", currentRole: "tester", roleAgents: {},
    history: [], stages: [], skippedCoreStages: [], acceptanceCriteria: [],
    reworkCount: 0, updatedAt: "2026-01-01T00:00:00Z", createdAt: "2026-01-01T00:00:00Z",
    permissionEvents: [{ key: "k1", role: "tester", stage: "test", review: "manual", manualAt: "2026-01-01T00:00:00Z", reason: "risk" }],
  };
  const modules: Record<string, unknown> = {
    "../../shared/factory": factory,
    "../../shared/factory-report": reports,
    "./model": model,
    "./overview-model": overview,
    "./personnel": { PersonnelEditor: "PersonnelEditor" },
    "./store": {
      useFactoryFeed: () => ({
        snapshot: { runs: [run], profiles: [], roleBindings: {}, appointments: [] },
        connectionState: "connected", error: null, lastSyncedAt: null, refreshFactoryFeed() {},
      }),
      useFactoryFeedReader: () => () => ({
        snapshot: { runs: [run], profiles: [], roleBindings: {}, appointments: [] },
        connectionState: "connected", error: null, lastSyncedAt: null, refreshFactoryFeed() {},
      }),
      createSettingsQueue: () => () => {},
      patchFactorySettings: (v: unknown) => v,
      factorySettingsRpc: { read: "read" },
    },
    "./ui": {
      FactoryButton: "FactoryButton", FactoryNotices: "FactoryNotices", FactoryTag: "FactoryTag",
      FactoryText: "FactoryText", factoryReadOnly: () => false, factoryStyles: {},
      useFactoryToast: () => ({ success() {}, error() {} }),
    },
    "../ui/tokens": { fieldStyle: () => ({}), font: { body: 14, small: 12 } },
    "../ui/settings-page": { SettingsPage: "SettingsPage", SettingsFeedback: "SettingsFeedback" },
    "../ui/primitives": { Button: "Button", Notice: "Notice" },
    "@getpaseo/plugin/client": {
      useRpc: () => async () => ({}),
      useSettings: () => ({ status: "ready", values: settings, save: async () => true, reload: async () => {} }),
    },
    "@getpaseo/plugin/client/ui": {
      SettingsCard: "SettingsCard", SettingsSection: "SettingsSection",
      SettingsSelect: "SettingsSelect", SettingsSwitch: "SettingsSwitch", TextInput: "TextInput",
    },
    "react-native": { View: "View" },
    "react/jsx-runtime": { jsx, jsxs: jsx, Fragment: "Fragment" },
    react: {
      useState(value: unknown) {
        const i = cursor++;
        if (!(i in state)) state[i] = typeof value === "function" ? (value as () => unknown)() : value;
        return [state[i], (next: unknown) => { state[i] = typeof next === "function" ? (next as (prev: unknown) => unknown)(state[i]) : next; }];
      },
    },
  };
  const exports: Record<string, (props: unknown) => void> = {};
  loadSettingsScreen(exports, (name: string) => modules[name] ?? {});
  function render() {
    cursor = 0;
    buttons.clear();
    texts.length = 0;
    exports.FactorySettingsScreen({ theme: { colors: {} }, layout: { compact: false } });
  }
  render();
  assert.ok(buttons.has("权限审核与展示诊断"));
  assert.equal(texts.some(line => line.includes("已记录请求")), false);
  assert.equal(buttons.has("逐任务统计（1）"), false);
  buttons.get("权限审核与展示诊断")!();
  render();
  assert.ok(buttons.has("收起权限审核与展示诊断"));
  assert.equal(texts.some(line => line.includes("已记录请求 1")), true);
  assert.ok(buttons.has("逐任务统计（1）"));
  assert.equal(texts.some(line => line.includes("run-diag")), false);
  buttons.get("逐任务统计（1）")!();
  render();
  assert.ok(buttons.has("收起逐任务统计"));
  assert.equal(texts.some(line => line.includes("run-diag")), true);
});

test("P2-04 recheck uses a versioned gate request and never approves or retries the stage", () => {
  const page = mount("manual_intervention", "approve");
  Object.assign(page.run, { currentStageId: "review", localDelivery: "unknown" });
  page.run.pendingGate!.stageId = "review";
  page.render(true);
  assert.equal(page.ghostButtons.has("重新核验远端"), false);
  page.render(false, true);
  assert.equal(page.ghostButtons.has("重新核验远端"), false);
  page.render();
  page.ghostButtons.get("重新核验远端")!();
  assert.deepEqual(page.writes, [{ runId: "run", gateId: "gate", action: "recheck_delivery", expectedRevision: 1, note: undefined }]);
});
