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

function mount(kind: "permission" | "manual_intervention" | "issue_confirm" | "close", action: FactoryAdvisoryAction) {
  const permission = kind === "permission";
  const run = {
    id: "run", revision: 1, currentRole: "lead", currentStageId: "implement", stages: [],
    status: permission ? "running" : "waiting_gate", activeAgentId: "agent",
    pendingPermission: permission ? {
      permissionId: "request", agentId: "agent", role: "lead", title: "读取", name: "read", description: "",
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
  let confirm: (() => void) | undefined;
  const buttons = new Map<string, () => void>();
  function jsx(type: unknown, props: { label: string; disabled: boolean; onPress(): void; onConfirm(): void }) {
    if (typeof type === "function" && (type === advisor.FactoryAdvisorCard || type.name === "ActionBar")) {
      return type(props);
    }
    if (type === "Button" && !props.disabled) buttons.set(props.label, props.onPress);
    if (type === "ConfirmBar" && !props.disabled) confirm = props.onConfirm;
  }
  const modules: Record<string, unknown> = {
    "../../shared/factory": factory, "./model": model, "./format": format,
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
      factoryStyles: {}, factoryReadOnly: () => false, useOpenAgent: () => undefined,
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
  return { run, settings, source, advisory, render, press, buttons, writes };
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
  assert.deepEqual(page.writes, [{ runId: "run", gateId: "gate", action: "approve", note: "内部意见" }]);
});
