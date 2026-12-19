import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { compileFunction } from "node:vm";
import type { PluginHostProps } from "@getpaseo/plugin/client";
import ts from "typescript";
import { registerLocalTs } from "../../test-support/local-ts.mjs";
import type { FactoryCheckRun, FactoryRun, FactoryRunSafety, FactorySnapshot } from "../../shared/factory";
import type { FactoryQuickPanelProps } from "./quick-panel";
import type { FactoryConnectionState } from "./store";

const loader = registerLocalTs();
const sharedFactory = await import("../../shared/factory");
const factoryEvidence = await import("../../shared/factory-evidence");
const factoryModel = await import("./model");
const quickPanelModel = await import("./quick-panel-model");
const uiTokens = await import("../ui/tokens");
loader.deregister();

type ModLoader = (exports: Record<string, unknown>, req: (id: string) => unknown) => unknown;
const compileTsx = (rel: string): ModLoader =>
  compileFunction(
    ts.transpileModule(readFileSync(new URL(rel, import.meta.url), "utf8"), {
      fileName: rel,
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
    }).outputText,
    ["exports", "require"],
  ) as ModLoader;

const loadPrimitives = compileTsx("../ui/primitives.tsx");
const loadQuickPanel = compileTsx("./quick-panel.tsx");

const theme: PluginHostProps["theme"] = {
  colors: {
    surface0: "#0D0E11", surface1: "#14161B", surface2: "#1C1F28", border: "#23262E",
    foreground: "#F3F4F6", foregroundMuted: "#9BA1AE", accent: "#5E6AD2", accentForeground: "#FFFFFF",
    statusWarning: "#F59E0B", statusSuccess: "#10B981", statusDanger: "#EF4444",
  },
};

type VNode = { type: unknown; props: Record<string, unknown>; key: string | null };
type HookBucket = { states: unknown[]; memos: { deps?: readonly unknown[]; value: unknown }[]; refs: { current: unknown }[] };
const FRAGMENT = Symbol("Fragment");
const isVNode = (v: unknown): v is VNode => typeof v === "object" && v !== null && "type" in v && "props" in v;

function createRenderer() {
  const buckets = new Map<string, HookBucket>();
  let path = "root", sIdx = 0, mIdx = 0, rIdx = 0, rootEl: VNode | null = null;
  const bucket = (p: string) => buckets.get(p) ?? (buckets.set(p, { states: [], memos: [], refs: [] }), buckets.get(p)!);
  const mkEl = (type: unknown, props: Record<string, unknown>, key?: string | number): VNode => ({
    type, props: props ?? {}, key: key !== undefined ? String(key) : null,
  });
  const reactRuntime = { Fragment: FRAGMENT, jsx: mkEl, jsxs: mkEl };
  const react = {
    Fragment: FRAGMENT,
    useState<T>(init: T | (() => T)): [T, (next: T | ((prev: T) => T)) => void] {
      const b = bucket(path), i = sIdx++;
      if (!(i in b.states)) b.states[i] = typeof init === "function" ? (init as () => T)() : init;
      return [b.states[i] as T, (n) => { b.states[i] = typeof n === "function" ? (n as (p: T) => T)(b.states[i] as T) : n; }];
    },
    useMemo<T>(fn: () => T, deps?: readonly unknown[]): T {
      const b = bucket(path), i = mIdx++, c = b.memos[i];
      if (c?.deps && deps && c.deps.length === deps.length && c.deps.every((v, k) => Object.is(v, deps[k]))) return c.value as T;
      const value = fn();
      b.memos[i] = { deps, value };
      return value;
    },
    useRef<T>(init: T): { current: T } {
      const b = bucket(path), i = rIdx++;
      if (!(i in b.refs)) b.refs[i] = { current: init };
      return b.refs[i] as { current: T };
    },
  };

  function expand(node: unknown, cur: string, used: Set<string>): unknown {
    if (node == null || typeof node !== "object") return node;
    if (Array.isArray(node)) return node.map((c, i) => expand(c, `${cur}[${i}]`, used));
    if (!isVNode(node)) return node;
    const next = `${cur}/${node.key !== null ? `k:${node.key}` : typeof node.type === "function" ? node.type.name || "fn" : String(node.type)}`;
    if (node.type === FRAGMENT) return expand(node.props.children, next, used);
    if (typeof node.type === "function") {
      used.add(next);
      const saved = [path, sIdx, mIdx, rIdx] as const;
      path = next; sIdx = mIdx = rIdx = 0;
      try { return expand((node.type as (p: Record<string, unknown>) => unknown)(node.props), `${next}>`, used); }
      finally { [path, sIdx, mIdx, rIdx] = saved; }
    }
    const props = { ...node.props };
    if ("children" in props) props.children = expand(props.children, `${next}.c`, used);
    return { type: node.type, props, key: node.key };
  }

  function render(el: VNode): unknown {
    rootEl = el;
    const used = new Set<string>();
    const tree = expand(el, "root", used);
    for (const k of buckets.keys()) if (!used.has(k)) buckets.delete(k);
    return tree;
  }
  return { react, reactRuntime, render, rerender: () => render(rootEl!) };
}

function collectText(node: unknown): string {
  if (node == null || typeof node === "boolean") return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(collectText).join(" ");
  if (!isVNode(node)) return "";
  return [node.props.label, node.props.message, collectText(node.props.children)]
    .filter((v): v is string => typeof v === "string" && v.length > 0).join(" ");
}

function findPressables(node: unknown, match: string | RegExp, out: VNode[] = []): VNode[] {
  if (Array.isArray(node)) { for (const c of node) findPressables(c, match, out); return out; }
  if (!isVNode(node)) return out;
  if (node.type === "Pressable") {
    const label = `${collectText(node)} ${typeof node.props.accessibilityLabel === "string" ? node.props.accessibilityLabel : ""}`;
    if (typeof match === "string" ? label.includes(match) : match.test(label)) out.push(node);
  }
  if ("children" in node.props) findPressables(node.props.children, match, out);
  return out;
}

const makeCheck = (overrides: Partial<FactoryCheckRun> = {}): FactoryCheckRun => ({
  id: "chk-1", command: "npm test", kind: "test", exitCode: 0, passed: 4, failed: 0, skipped: 0,
  durationMs: 250, summary: "4 passed", logUrl: null, at: "2026-12-19T05:00:00.000Z", source: "local-host",
  ...overrides,
});

const makeRun = (overrides: Partial<FactoryRun> = {}): FactoryRun =>
  sharedFactory.FactoryRunSchema.parse({
    id: "run-1", revision: 3, projectId: "proj-1", projectName: "paseo-plus",
    workspaceId: "ws-1", workspaceName: "factory/run-1", cwd: "/workspace/paseo-plus", branch: "factory/run-1",
    title: "示例任务", requirement: "完成改动", phase: "review", status: "ready",
    originAgentId: "other-agent", originWorkspaceId: "ws-other", stopAt: "preview",
    checkRuns: [makeCheck()],
    review: { verdict: "approved", summary: "通过", blockers: [], advisories: [], unverified: [], commitSha: null, at: "2026-12-19T05:01:00.000Z" },
    createdAt: "2026-12-19T04:50:00.000Z", updatedAt: "2026-12-19T05:02:00.000Z",
    ...overrides,
  });

function mountPanel(
  runs: FactoryRun[],
  spec: FactoryQuickPanelProps["spec"],
  options: {
    connectionState?: FactoryConnectionState;
    error?: string | null;
    snapshot?: FactorySnapshot | null;
    acceptRun?: (input: unknown) => Promise<FactoryRun>;
    approvePlan?: (input: unknown) => Promise<FactoryRun>;
    controlRun?: (input: unknown) => Promise<FactoryRun>;
    discardRuns?: (input: unknown) => Promise<unknown>;
    archiveRuns?: (input: unknown) => Promise<unknown>;
    inspectRunWorktrees?: (ids: readonly string[]) => Promise<FactoryRunSafety[]>;
  } = {},
) {
  const r = createRenderer();
  const openedOverviews: Array<string | undefined> = [];
  const feed = {
    snapshot: options.snapshot === undefined
      ? { runs, profiles: [], slotBindings: { planner: null, builder: null, reviewer: null }, settings: sharedFactory.DEFAULT_FACTORY_SETTINGS }
      : options.snapshot,
    runs,
    connectionState: options.connectionState ?? ("connected" as FactoryConnectionState),
    error: options.error ?? null,
    isRunBusy: () => false,
    refresh: async () => {},
    openOverview: (id?: string) => { openedOverviews.push(id); return true; },
    acceptRun: options.acceptRun ?? (async () => runs[0]!),
    approvePlan: options.approvePlan ?? (async () => runs[0]!),
    controlRun: options.controlRun ?? (async () => runs[0]!),
    discardRuns: options.discardRuns ?? (async () => ({ discardedIds: [], skippedIds: [], skipped: [], runs: [] })),
    archiveRuns: options.archiveRuns ?? (async () => ({ archivedIds: [], skippedIds: [], runs: [] })),
    inspectRunWorktrees: options.inspectRunWorktrees ?? (async () => []),
  };
  const primitives: Record<string, unknown> = {};
  const rn = { View: "View", Text: "Text", Pressable: "Pressable", TextInput: "TextInput" };
  const pluginUi = { Icon: "Icon" };
  const req = (id: string): unknown => {
    if (id === "react") return r.react;
    if (id === "react/jsx-runtime") return r.reactRuntime;
    if (id === "react-native") return rn;
    if (id === "@getpaseo/plugin/client") return { openExternalUrl: async () => {} };
    if (id === "@getpaseo/plugin/client/ui") return pluginUi;
    if (id === "../ui/tokens" || id === "./tokens") return uiTokens;
    if (id === "../ui/primitives") return primitives;
    if (id === "../../shared/factory") return sharedFactory;
    if (id === "../../shared/factory-evidence") return factoryEvidence;
    if (id === "./model") return factoryModel;
    if (id === "./quick-panel-model") return quickPanelModel;
    if (id === "./store") return { useFactoryFeed: () => feed };
    throw new Error(`Unexpected require: ${id}`);
  };
  loadPrimitives(primitives, req);
  const panelMod: Record<string, unknown> = {};
  loadQuickPanel(panelMod, req);
  const FactoryQuickPanel = panelMod.FactoryQuickPanel as (props: FactoryQuickPanelProps) => unknown;
  const tree = r.render({
    type: FactoryQuickPanel,
    props: { agentId: "human-1", workspaceId: "ws-human", spec, theme },
    key: null,
  });
  return { tree, rerender: r.rerender, feed, openedOverviews };
}

const flushAsync = () => new Promise<void>((resolve) => setImmediate(resolve));

test("renders cross-session, Bot, and board runs with origin badges and lets user accept verified runs directly", async () => {
  const accepted: unknown[] = [];
  const botRun = makeRun({
    id: "run-bot",
    title: "Bot 待验收任务",
    originBotId: "bot-dev",
    originAgentId: "bot-ag",
    originWorkspaceId: "ws-bot",
    revision: 7,
  });
  const blockedRun = makeRun({
    id: "run-blocked",
    title: "未通过检查的任务",
    originAgentId: null,
    originWorkspaceId: null,
    checkRuns: [makeCheck({ exitCode: 1, passed: 2, failed: 1, summary: "1 failed" })],
  });
  const mounted = mountPanel([botRun, blockedRun], { view: "review" }, {
    acceptRun: async (input) => {
      accepted.push(input);
      return { ...botRun, phase: "done", status: "done", revision: 8 };
    },
  });

  const text = collectText(mounted.tree);
  assert.match(text, /Bot 待验收任务/);
  assert.match(text, /Bot 任务/);
  assert.match(text, /看板任务/);
  assert.match(text, /暂不可直接验收/);

  const acceptButtons = findPressables(mounted.tree, "验收保留分支");
  assert.equal(acceptButtons.length, 1, "only verified run should offer direct accept button");
  await (acceptButtons[0]!.props.onPress as () => Promise<void>)();
  await flushAsync();
  assert.deepEqual(accepted, [
    { runId: "run-bot", expectedRevision: 7, mode: "keep-branch", cleanupWorktree: false },
  ]);
  const after = mounted.rerender();
  assert.match(collectText(after), /已验收「Bot 待验收任务」/);
});

test("supports plan approval without questions, hints for plan questions, and single discard with dirty skip feedback", async () => {
  const approved: unknown[] = [];
  const planReady = makeRun({
    id: "run-plan-ok",
    title: "待确认方案",
    phase: "prepare",
    status: "needs_input",
    revision: 2,
    plan: { summary: "Plan", executionKind: "git-code", steps: ["S1"], acceptance: ["A1"], commands: [], affectedAreas: [], questions: [] },
  });
  const planQuestions = makeRun({
    id: "run-plan-q",
    title: "有问题待答",
    phase: "prepare",
    status: "needs_input",
    revision: 4,
    plan: {
      summary: "Plan", executionKind: "git-code", steps: ["S1"], acceptance: ["A1"], commands: [], affectedAreas: [],
      questions: [{ id: "q1", prompt: "选哪个方案", options: ["A", "B"] }],
    },
  });
  const mounted = mountPanel([planReady, planQuestions], { view: "waiting" }, {
    approvePlan: async (input) => {
      approved.push(input);
      return { ...planReady, phase: "build", status: "running", revision: 3 };
    },
    discardRuns: async () => ({
      discardedIds: [],
      skippedIds: ["run-plan-q"],
      skipped: [{ runId: "run-plan-q", reason: "dirty_worktree" }],
      runs: [],
    }),
  });

  assert.match(collectText(mounted.tree), /含待回答问题/);
  const approveBtns = findPressables(mounted.tree, "批准方案");
  assert.equal(approveBtns.length, 1);
  await (approveBtns[0]!.props.onPress as () => Promise<void>)();
  await flushAsync();
  assert.deepEqual(approved, [{ runId: "run-plan-ok", expectedRevision: 2, answers: {} }]);

  const discardBtns = findPressables(mounted.tree, /^ 放弃 |^放弃$/);
  assert.ok(discardBtns.length >= 2);
  await (discardBtns[1]!.props.onPress as () => Promise<void>)();
  await flushAsync();
  const afterDiscard = mounted.rerender();
  assert.match(collectText(afterDiscard), /已跳过「有问题待答」/);
});

test("batch waiting cleanup inspects worktrees, pre-selects only clean runs, and preserves worktrees on discard", async () => {
  const inspected: string[][] = [];
  const discarded: unknown[] = [];
  const cleanRun = makeRun({ id: "run-clean", title: "干净任务", phase: "build", status: "interrupted" });
  const dirtyRun = makeRun({ id: "run-dirty", title: "脏改动任务", phase: "review", status: "ready" });
  const mounted = mountPanel([cleanRun, dirtyRun], { view: "waiting" }, {
    inspectRunWorktrees: async (ids) => {
      inspected.push([...ids]);
      return [
        { runId: "run-clean", worktreeStatus: "clean" },
        { runId: "run-dirty", worktreeStatus: "dirty", dirtyFileCount: 3 },
      ];
    },
    discardRuns: async (input) => {
      discarded.push(input);
      return { discardedIds: ["run-clean"], skippedIds: [], skipped: [], runs: [] };
    },
  });

  const inspectBtn = findPressables(mounted.tree, "检查并批量放弃")[0]!;
  await (inspectBtn.props.onPress as () => Promise<void>)();
  assert.deepEqual(inspected, [["run-clean", "run-dirty"]]);

  const afterInspect = mounted.rerender();
  const text = collectText(afterInspect);
  assert.match(text, /工作树干净/);
  assert.match(text, /有未提交改动（3 个文件）/);
  assert.match(text, /确认放弃并归档 \(1\)/);

  const confirmBtn = findPressables(afterInspect, "确认放弃并归档 (1)")[0]!;
  await (confirmBtn.props.onPress as () => Promise<void>)();
  await flushAsync();
  assert.deepEqual(discarded, [{ runIds: ["run-clean"] }]);
  assert.match(collectText(mounted.rerender()), /已处理 1 项，跳过 0 项/);
});

test("terminal view batches archive and read-only connection state disables mutations", async () => {
  const archived: unknown[] = [];
  const doneRun = makeRun({ id: "run-done", title: "已完成任务", phase: "done", status: "done", archivedAt: null });
  const mounted = mountPanel([doneRun], { view: "terminal" }, {
    archiveRuns: async (input) => {
      archived.push(input);
      return { archivedIds: ["run-done"], skippedIds: [], runs: [] };
    },
  });

  const batchArchiveBtn = findPressables(mounted.tree, "批量归档终态 (1)")[0]!;
  await (batchArchiveBtn.props.onPress as () => Promise<void>)();
  assert.deepEqual(archived, [{ runIds: ["run-done"], archived: true }]);

  const disconnected = mountPanel([doneRun], { view: "terminal" }, {
    connectionState: "reconnecting",
    error: "host offline",
    archiveRuns: async () => {
      throw new Error("should not execute while read-only");
    },
  });
  assert.match(collectText(disconnected.tree), /只读/);
  const disabledArchiveBtn = findPressables(disconnected.tree, "批量归档终态 (1)")[0]!;
  assert.equal(disabledArchiveBtn.props.disabled, true);
});
