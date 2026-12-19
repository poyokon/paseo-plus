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
    isRunBusy?: (runId: string) => boolean;
    syncPrStatus?: (input: unknown) => Promise<unknown>;
    closeExternalPr?: (input: unknown) => Promise<FactoryRun>;
    discardRun?: (input: unknown) => Promise<FactoryRun>;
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
    isRunBusy: options.isRunBusy ?? (() => false),
    refresh: async () => {},
    openOverview: (id?: string) => { openedOverviews.push(id); return true; },
    acceptRun: options.acceptRun ?? (async () => runs[0]!),
    approvePlan: options.approvePlan ?? (async () => runs[0]!),
    controlRun: options.controlRun ?? (async () => runs[0]!),
    syncPrStatus: options.syncPrStatus ?? (async () => ({ run: runs[0], changed: false, summary: "" })),
    closeExternalPr: options.closeExternalPr ?? (async () => runs[0]!),
    discardRun: options.discardRun ?? (async () => runs[0]!),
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


const makePrDelivery = (merged: boolean): NonNullable<FactoryRun["delivery"]> => ({
  mode: "push-pr", targetBranch: "main", prUrl: null, prNumber: 42,
  prState: merged ? "merged" : "closed", merged, commitSha: null,
  worktreeCleaned: true, summary: "PR #42", at: "2026-12-19T05:02:00.000Z",
});

const makeDriftRun = () => makeRun({
  events: [{
    id: "drift", at: "2026-12-19T05:02:00.000Z", phase: "review",
    slot: "host", kind: "remote_head_drifted", detail: "远端 HEAD 已变化",
  }],
  remoteDelivery: [{
    projectId: "proj-1", workspaceId: "ws-1", cwd: "/workspace/paseo-plus",
    projectCwd: "/workspace/main", branch: "factory/run-1", baseSha: null, targetBranch: "main",
    headSha: "a".repeat(40), step: "create", platform: "github", host: "github.com",
    slug: "org/repo", prNumber: 42,
  }],
});

async function press(tree: unknown, label: string | RegExp) {
  const buttons = findPressables(tree, label);
  assert.equal(buttons.length, 1, String(label));
  (buttons[0]!.props.onPress as () => void)();
  await flushAsync();
}

test("linked PRs replace direct acceptance with refresh and applicable external closeout actions", async () => {
  for (const merged of [true, false]) {
    const run = makeRun({ delivery: makePrDelivery(merged) });
    const calls: unknown[] = [];
    const mounted = mountPanel([run], { view: "review" }, {
      syncPrStatus: async (input) => {
        calls.push(input);
        return { run, changed: false, summary: "PR #42 状态已刷新" };
      },
      closeExternalPr: async (input) => {
        calls.push(input);
        return run;
      },
    });

    assert.equal(findPressables(mounted.tree, "验收保留分支").length, 0);
    assert.equal(findPressables(mounted.tree, "确认外部已关闭").length, merged ? 0 : 1);
    await press(mounted.tree, "刷新 PR");
    assert.match(collectText(mounted.rerender()), /PR #42 状态已刷新/);
    await press(mounted.rerender(), merged ? "确认外部已合并" : "确认外部已关闭");
    assert.match(collectText(mounted.rerender()), merged ? /已确认外部合并/ : /已确认外部关闭/);
    assert.deepEqual(calls, [
      { runId: run.id },
      { runId: run.id, expectedRevision: run.revision, outcome: merged ? "merged" : "closed" },
    ]);
  }
});

test("remote head drift offers PR recovery and direct discard that preserves the worktree", async () => {
  const run = makeDriftRun();
  const calls: unknown[] = [];
  const mounted = mountPanel([run], { view: "waiting" }, {
    discardRun: async (input) => {
      calls.push(input);
      return run;
    },
    discardRuns: async () => assert.fail("remote recovery must use single discard"),
    syncPrStatus: async () => { throw new Error("远端无法访问"); },
  });

  assert.equal(findPressables(mounted.tree, "验收保留分支").length, 0);
  assert.equal(findPressables(mounted.tree, "确认外部已合并").length, 1);
  assert.equal(findPressables(mounted.tree, "确认外部已关闭").length, 1);
  await press(mounted.tree, "刷新 PR");
  assert.match(collectText(mounted.rerender()), /远端无法访问/);
  await press(mounted.rerender(), "强制丢弃");
  assert.deepEqual(calls, [{ runId: run.id, expectedRevision: run.revision, cleanupWorktree: false }]);
  assert.match(collectText(mounted.rerender()), /已丢弃「示例任务」（保留工作树）/);
});

test("a single batch discard skipped for active_remote_step can be retried as direct discard", async () => {
  const run = makeRun({ prNumber: 42 });
  const calls: unknown[] = [];
  const mounted = mountPanel([run], { view: "waiting" }, {
    discardRuns: async (input) => {
      calls.push(input);
      return { discardedIds: [], skippedIds: [run.id], skipped: [{ runId: run.id, reason: "active_remote_step" }] };
    },
    discardRun: async (input) => {
      calls.push(input);
      return run;
    },
  });

  await press(mounted.tree, /^ 放弃 |^放弃$/);
  await press(mounted.rerender(), "强制丢弃");
  assert.deepEqual(calls, [
    { runIds: [run.id] },
    { runId: run.id, expectedRevision: run.revision, cleanupWorktree: false },
  ]);
});

test("PR actions and direct discard are disabled when the feed is read-only or the row is busy", async () => {
  for (const options of [{ connectionState: "reconnecting" as const }, { isRunBusy: () => true }]) {
    const run = makeDriftRun();
    const calls: unknown[] = [];
    const mounted = mountPanel([run], { view: "waiting" }, {
      ...options,
      syncPrStatus: async (input) => { calls.push(input); },
      closeExternalPr: async (input) => { calls.push(input); return run; },
      discardRun: async (input) => { calls.push(input); return run; },
    });
    for (const label of ["刷新 PR", "确认外部已合并", "确认外部已关闭", "强制丢弃"]) {
      const [button] = findPressables(mounted.tree, label);
      assert.equal(button?.props.disabled, true, label);
      (button!.props.onPress as () => void)();
    }
    await flushAsync();
    assert.deepEqual(calls, []);
  }
});

test("multi-repo closeout requires PR numbers for all non-skipped repositories", () => {
  const first = sharedFactory.FactoryRepoTargetSchema.parse({
    projectId: "proj-1", projectName: "api", alias: "api",
    workspaceId: "ws-1", workspaceName: "api", cwd: "/workspace/api",
  });
  const second = {
    ...first, projectId: "proj-2", projectName: "web", alias: "web",
    workspaceId: "ws-2", workspaceName: "web", cwd: "/workspace/web", order: 1,
  };
  const closed = makePrDelivery(false);
  for (const skipped of [true, false]) {
    const run = makeRun({
      repos: [first, second],
      delivery: {
        ...closed, prNumber: null,
        repos: [
          { ...first, targetBranch: "main", commitSha: null, prNumber: 42, summary: "PR #42" },
          { ...second, targetBranch: "main", commitSha: null, skipped, summary: "web" },
        ],
      },
    });
    const model = quickPanelModel.buildQuickPanelRow(run, "human-1", "ws-human");
    assert.equal(model.canAccept, false);
    assert.equal(model.canSyncPrStatus, true);
    assert.equal(model.canConfirmExternalMerge, skipped);
    assert.equal(model.canConfirmExternalClose, skipped);
  }
});

test("missing remote PR numbers allow refresh only, and remote activity blocks PR actions and discard", () => {
  const drift = makeDriftRun();
  const run = { ...drift, remoteDelivery: drift.remoteDelivery!.map((intent) => ({ ...intent, prNumber: undefined })) };
  const incomplete = quickPanelModel.buildQuickPanelRow(run, "human-1", "ws-human");
  assert.equal(incomplete.canAccept, false);
  assert.equal(incomplete.canSyncPrStatus, true);
  assert.equal(incomplete.canConfirmExternalMerge, false);
  assert.equal(incomplete.canConfirmExternalClose, false);

  const active = quickPanelModel.buildQuickPanelRow(
    { ...drift, prNumber: 42, remoteActivity: "manual" }, "human-1", "ws-human",
    { runId: drift.id, worktreeStatus: "unknown", skipReason: "active_remote_step" },
  );
  assert.equal(active.canSyncPrStatus, false);
  assert.equal(active.canConfirmExternalMerge, false);
  assert.equal(active.canConfirmExternalClose, false);
  assert.equal(active.canDiscardDirectly, false);
  assert.equal(active.canConfirmDirtyDiscard, false);
});

test("single discard skipped for dirty_worktree switches to explicit confirm button sending allowDirtyWorktree", async () => {
  const dirtyRun = makeRun({ id: "run-dirty-confirm", title: "脏改动旧卡", phase: "build", status: "interrupted" });
  const calls: unknown[] = [];
  const mounted = mountPanel([dirtyRun], { view: "waiting" }, {
    discardRuns: async (input) => {
      const req = input as { runIds: string[]; allowDirtyWorktree?: boolean };
      calls.push(req);
      if (!req.allowDirtyWorktree) {
        return {
          discardedIds: [],
          skippedIds: [dirtyRun.id],
          skipped: [{ runId: dirtyRun.id, reason: "dirty_worktree" }],
          runs: [],
        };
      }
      return { discardedIds: [dirtyRun.id], skippedIds: [], skipped: [], runs: [] };
    },
  });

  await press(mounted.tree, /^ 放弃 |^放弃$/);
  const afterSkip = mounted.rerender();
  assert.match(collectText(afterSkip), /确认放弃（保留改动）/);

  await press(afterSkip, "确认放弃（保留改动）");
  assert.deepEqual(calls, [
    { runIds: [dirtyRun.id] },
    { runIds: [dirtyRun.id], allowDirtyWorktree: true },
  ]);
  assert.match(collectText(mounted.rerender()), /已放弃并归档「脏改动旧卡」（保留工作树）/);
});

test("batch cleanup opt-in allows selecting dirty runs while keeping clean defaults and blocking active_remote_step", async () => {
  const cleanRun = makeRun({ id: "run-b-clean", title: "干净卡", phase: "build", status: "interrupted" });
  const dirtyRun = makeRun({ id: "run-b-dirty", title: "脏改动卡", phase: "build", status: "interrupted" });
  const remoteRun = makeRun({ id: "run-b-remote", title: "远端中卡", phase: "review", status: "ready" });
  const discarded: unknown[] = [];
  const mounted = mountPanel([cleanRun, dirtyRun, remoteRun], { view: "waiting" }, {
    inspectRunWorktrees: async () => [
      { runId: cleanRun.id, worktreeStatus: "clean" },
      { runId: dirtyRun.id, worktreeStatus: "dirty", dirtyFileCount: 5 },
      { runId: remoteRun.id, worktreeStatus: "unknown", skipReason: "active_remote_step" },
    ],
    discardRuns: async (input) => {
      const req = input as { runIds: string[]; allowDirtyWorktree?: boolean };
      discarded.push(req);
      return { discardedIds: req.runIds, skippedIds: [], skipped: [], runs: [] };
    },
  });

  await press(mounted.tree, "检查并批量放弃");
  const afterInspect = mounted.rerender();
  const dirtyCheckboxBefore = findPressables(afterInspect, /脏改动卡/)[0]!;
  assert.equal(dirtyCheckboxBefore.props.disabled, true);

  await press(afterInspect, /包含脏\/未核实工作树任务/);
  const afterOptIn = mounted.rerender();
  const dirtyCheckboxAfter = findPressables(afterOptIn, /脏改动卡/)[0]!;
  const remoteCheckboxAfter = findPressables(afterOptIn, /远端中卡/)[0]!;
  assert.equal(dirtyCheckboxAfter.props.disabled, false);
  assert.equal(remoteCheckboxAfter.props.disabled, true);
  assert.match(collectText(afterOptIn), /确认放弃并归档 \(2\)/);

  await press(afterOptIn, /包含脏\/未核实工作树任务/);
  const afterOptOut = mounted.rerender();
  assert.match(collectText(afterOptOut), /确认放弃并归档 \(1\)/);

  await press(afterOptOut, /包含脏\/未核实工作树任务/);
  const afterReOptIn = mounted.rerender();
  await press(afterReOptIn, "确认放弃并归档 (2)");
  assert.deepEqual(discarded, [{ runIds: [cleanRun.id, dirtyRun.id], allowDirtyWorktree: true }]);
});
