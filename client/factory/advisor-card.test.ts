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

const loadPanel = compile("./panel.tsx");
const loadAdvisor = compile("./advisor-card.tsx");

function mount(kind: "permission" | "manual_intervention" | "issue_confirm" | "close" | "rework_escalation", action: FactoryAdvisoryAction) {
  const permission = kind === "permission";
  const texts: unknown[] = [];
  const run = {
    id: "run", revision: 1, currentRole: "lead", currentStageId: "implement", stages: [],
    status: permission ? "running" : "waiting_gate", activeAgentId: "agent",
    pendingPermission: permission ? {
      eventKey: undefined as string | undefined, permissionId: "request", agentId: "agent", role: "lead", title: "读取", name: "read", description: "",
    } : null,
    pendingGate: permission ? null : { id: "gate", kind, stageId: "implement", title: "确认", summary: "" },
  };
  const settings = factory.FactorySettingsSchema.parse({});
  const source = { status: "ready", values: settings };
  const advisory = {
    targetKey: permission ? "perm:request" : "gate:gate", tone: settings.advisorTone,
    recommendedAction: action, recommendedLabel: "不可信操作名", suggestedNote: "内部意见", alternatives: [],
  };
  const writes: unknown[] = [];
  const state: unknown[] = [];
  let cursor = 0;
  let enabled = false;
  const ghostButtons = new Map<string, () => void>();
  let confirm: (() => void) | undefined;
  const buttons = new Map<string, () => void>();
  function jsx(type: unknown, props: { label: string; disabled: boolean; onPress(): void; onConfirm(): void }) {
    if (typeof type === "function" && (type === advisor.FactoryAdvisorCard || type.name === "ActionBar")) {
      return type(props);
    }
    if (type === "FactoryText" && "children" in props) texts.push(props.children);
    if ("onLayout" in props && typeof props.onLayout === "function") props.onLayout();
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
    "@getpaseo/plugin/client": {
      useSettings: () => source,
      useRpc: () => async (input: unknown) => { writes.push(input); return { run }; },
    },
    "@tanstack/react-query": {
      useQuery({ queryFn }: { queryFn: unknown }) {
        enabled = typeof queryFn === "function";
        return { data: { advisory } };
      },
    },
    "./store": { useFactoryFeed: () => ({ applyRun() {} }) },
    "./ui": {
      FactoryGhostButton: "GhostButton", FactoryText: "FactoryText", factoryStyles: {}, factoryReadOnly: () => false, useOpenAgent: () => undefined,
      useFactoryToast: () => ({ success() {} }),
    },
    "../ui/primitives": { Button: "Button", ConfirmBar: "ConfirmBar" },
    "../ui/tokens": { space: {}, radius: {} },
  };
  const advisor: Record<string, unknown> = {};
  const panel: Record<string, (props: unknown) => void> = {};
  const resolve = (name: string) => modules[name] ?? {};
  loadAdvisor(advisor, resolve);
  modules["./advisor-card"] = advisor;
  loadPanel(panel, resolve);
  function render(workspaceArchived = false, readOnly = false) {
    buttons.clear();
    ghostButtons.clear();
    cursor = 0;
    confirm = undefined;
    enabled = false;
    const props = { run, workspaceArchived, readOnly, theme: { colors: {} }, host: {}, layout: {} };
    const Card = permission ? panel.FactoryPermissionCard : panel.FactoryGateCard;
    Card(props);
    return { enabled, confirm: confirm as (() => void) | undefined };
  }
  function press(label: string) {
    const handler = buttons.get(label);
    assert.ok(handler, label);
    handler();
  }
  return { run, settings, source, advisory, render, press, buttons, ghostButtons, writes, texts };
}

test("advisor waits for ready settings and respects opt-out and tone changes", () => {
  const page = mount("permission", "allow");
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
  assert.ok(!page.buttons.has("采纳 · 允许本次"));
  page.advisory.tone = "plain";
  page.render();
  page.press("采纳 · 允许本次");
  assert.deepEqual(page.writes, [{ runId: "run", agentId: "agent", permissionId: "request", behavior: "allow" }]);
});

test("advisor respects manual generation, stale targets, read-only state and archived permissions", () => {
  const page = mount("permission", "allow");
  page.settings.advisorAutoTrigger = false;
  assert.equal(page.render().enabled, false);
  page.press("生成决策建议");
  assert.equal(page.render().enabled, true);
  assert.ok(page.buttons.has("采纳 · 允许本次"));
  page.run.revision++;
  assert.equal(page.render().enabled, false);
  page.settings.advisorAutoTrigger = true;
  page.advisory.targetKey = "perm:obsolete";
  page.render();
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
  page.render();
  page.press("采纳 · 拒绝");
  assert.deepEqual(page.writes, []);
  const { confirm } = page.render();
  assert.ok(confirm);
  confirm();
  assert.deepEqual(page.writes, [{ runId: "run", agentId: "agent", permissionId: "request", behavior: "deny" }]);
});

test("a new permission or read-only transition invalidates a pending denial", () => {
  const page = mount("permission", "deny");
  page.render();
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
    page.render();
    page.press("采纳 · " + label);
    assert.ok(page.render().confirm);
    page.run.revision++;
    assert.equal(page.render().confirm, undefined);
    assert.deepEqual(page.writes, []);
  }
});

test("advised issue approval respects archive restrictions and keeps suggested text internal", () => {
  const page = mount("issue_confirm", "approve");
  page.render(true);
  assert.ok(!page.buttons.has("采纳 · 重新核对目标仓库"));
  page.render();
  page.press("采纳 · 重新核对目标仓库");
  assert.deepEqual(page.writes, [{ runId: "run", gateId: "gate", expectedRevision: page.run.revision, action: "approve", note: "内部意见" }]);
});

test("M3 permission layout and response reference the same event without command content", () => {
  const page = mount("permission", "allow");
  const key = "a".repeat(64);
  page.run.pendingPermission!.eventKey = key;
  page.render();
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
  Object.assign(page.run, { history: [], issueRounds: [{ found: ["A"], closed: [] }, { found: ["A"], closed: [] }] });
  assert.equal(page.render().enabled, false);
  assert.match(JSON.stringify(page.texts), /问题反复/);
  assert.equal([...page.buttons.keys()].some(label => label.startsWith("采纳")), false);
  assert.deepEqual(page.writes, []);
});

test("M8 compact and wide management views expose the same controls and never mount an unopened approval", () => {
  const load = compile("./management.tsx");
  for (const compact of [true, false]) {
    const buttons = new Map<string, () => void>();
    const rendered = new Set<string>();
    const state: unknown[] = [];
    let cursor = 0;
    function jsx(type: unknown, props: { label?: string; onPress?: () => void }) {
      if (typeof type === "function") return type(props);
      if (typeof type === "string") rendered.add(type);
      if (props.label && props.onPress) buttons.set(props.label, props.onPress);
    }
    const modules: Record<string, unknown> = {
      "../../shared/factory": factory, "../../shared/factory-report": reports,
      "./model": model, "./overview-model": overview, "./ui": { factoryStyles: {} },
      "./panel": { CommandBar: "command", FactoryPermissionCard: "approval" },
      "./personnel": { PersonnelEditor: "appointment" },
      "react/jsx-runtime": { jsx, jsxs: jsx },
      react: { useState(value: unknown) {
        const i = cursor++;
        if (!(i in state)) state[i] = value;
        return [state[i], (next: unknown) => { state[i] = next; }];
      } },
    };
    const exports: Record<string, (props: unknown) => void> = {};
    load(exports, (name: string) => modules[name] ?? {});
    const run = {
      id: "task", title: "进度", projectName: "Project", workspaceId: "w", workspaceName: "Workspace",
      status: "running", currentStageId: "test", currentRole: "tester", roleAgents: {}, history: [], stages: [],
      skippedCoreStages: [], acceptanceCriteria: [], reworkCount: 0, updatedAt: "now",
      pendingPermission: { permissionId: "first", agentId: "a", title: "读取", role: "tester" },
    };
    let inspected = "";
    function render(mode: string, readOnly = false) {
      cursor = 0;
      buttons.clear();
      rendered.clear();
      exports.ManagementView({ props: { theme: {}, layout: { compact } }, mode, readOnly,
        snapshot: { runs: [run], profiles: [], roleBindings: {}, appointments: [] },
        archived: () => false, inspect: (id: string) => { inspected = id; } });
    }
    render("home");
    assert.ok(rendered.has("command"));
    buttons.get("任务详情")!();
    assert.equal(inspected, "task");
    render("home", true);
    assert.ok(!rendered.has("command"));
    state.length = 0;
    render("permissions");
    assert.ok(!rendered.has("approval"));
    buttons.get("核对并处理")!();
    render("permissions");
    assert.ok(rendered.has("approval"));
    run.pendingPermission.permissionId = "second";
    render("permissions");
    assert.ok(!rendered.has("approval"));
    state.length = 0;
    render("people");
    buttons.get("任免与历史")!();
    render("people");
    assert.ok(rendered.has("appointment"));
    state.length = 0;
    render("results");
    buttons.get("验收清单与证据")!();
    render("results");
    assert.ok(buttons.has("收起证据"));
  }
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
