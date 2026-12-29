import assert from "node:assert/strict";
import { registerLocalTs } from "../../test-support/local-ts.mjs";
import { test } from "node:test";
import type { PluginHostProps } from "@getpaseo/plugin/client";
import type { FactoryCheckRun, FactoryRun, FactorySnapshot } from "../../shared/factory";
import type { ConversationCardProps } from "./conversation-card";
import type { FactoryConnectionState } from "./store";

const loader = registerLocalTs();
const sharedFactory = await import("../../shared/factory");
const factoryEvidence = await import("../../shared/factory-evidence");
const factoryModel = await import("./model");
const conversationModel = await import("./conversation-model");
const uiTokens = await import("../ui/tokens");
const { compileTsx, createRenderer, collectText, findAll, findPressables, isVNode } = await import("../../test-support/tsx-renderer");
loader.deregister();

const loadPrimitives = compileTsx(new URL("../ui/primitives.tsx", import.meta.url));
const loadConversationCard = compileTsx(new URL("./conversation-card.tsx", import.meta.url));
const loadDispatchHistory = compileTsx(new URL("./dispatch-history.tsx", import.meta.url));
const loadPlanDisclosure = compileTsx(new URL("./plan-disclosure.tsx", import.meta.url));
const theme: PluginHostProps["theme"] = {
  colors: {
    surface0: "#0D0E11", surface1: "#14161B", surface2: "#1C1F28", border: "#23262E",
    foreground: "#F3F4F6", foregroundMuted: "#9BA1AE", accent: "#5E6AD2", accentForeground: "#FFFFFF",
    statusWarning: "#F59E0B", statusSuccess: "#10B981", statusDanger: "#EF4444",
  },
};

const makeCheck = (overrides: Partial<FactoryCheckRun> = {}): FactoryCheckRun => ({
  id: "chk-1", command: "npm test", kind: "test", exitCode: 0, passed: 6, failed: 0, skipped: 0,
  durationMs: 420, summary: "6 passed", logUrl: null, at: "2026-12-16T15:00:00.000Z", source: "local-host",
  ...overrides,
});

const makeReviewRun = (overrides: Partial<FactoryRun> = {}): FactoryRun =>
  sharedFactory.FactoryRunSchema.parse({
    id: "run-1", revision: 3, projectId: "proj-1", projectName: "paseo-plus",
    workspaceId: "ws-1", workspaceName: "factory/run-1", cwd: "/workspace/paseo-plus", branch: "factory/run-1",
    title: "修复会话卡片验收", requirement: "仅保留安全验收入口", phase: "review", status: "ready",
    originAgentId: "agent-main", originWorkspaceId: "ws-source",
    review: { verdict: "approved", summary: "复核通过", blockers: [], advisories: [], unverified: [], commitSha: "abc1234", at: "2026-12-16T15:00:00.000Z" },
    checkRuns: [makeCheck()], createdAt: "2026-12-16T14:50:00.000Z", updatedAt: "2026-12-16T15:00:00.000Z",
    ...overrides,
  });

function createHarness(opts: {
  onSampleAction?: () => void;
  runs?: FactoryRun[]; hasSnapshot?: boolean; connectionState?: FactoryConnectionState; error?: string | null;
  controlRun?: (input: unknown) => Promise<FactoryRun>;
  requestChanges?: (input: unknown) => Promise<FactoryRun>;
  syncPrStatus?: () => Promise<{ summary: string }>;
  skipDelete?: boolean;
  skipArchive?: boolean;
  staticPreview?: boolean;
}) {
  const renderer = createRenderer();
  const calls = {
    permissions: [] as string[], acceptRun: [] as unknown[], refresh: 0, openExternalUrl: [] as string[], errors: [] as string[],
    syncPrStatus: [] as unknown[], syncRemoteHead: [] as unknown[], closeExternalPr: [] as unknown[],
    discardRun: [] as unknown[], archiveRuns: [] as unknown[], deleteRuns: [] as unknown[],
  };
  const runs = opts.runs ?? [];
  const snapshot: FactorySnapshot | null = opts.hasSnapshot === false ? null : {
    runs, profiles: [], slotBindings: { planner: null, builder: null, reviewer: null }, settings: sharedFactory.DEFAULT_FACTORY_SETTINGS,
  };
  const feed = {
    onSampleAction: opts.onSampleAction,
    snapshot, runs, connectionState: opts.connectionState ?? "connected", error: opts.error ?? null, actionError: null,
    busyRunIds: new Set<string>(), isRunBusy: () => false, openOverview: () => true, clearActionError: () => {},
    openPermission: (id: string) => { calls.permissions.push(id); return true; },
    refresh: async () => { calls.refresh += 1; },
    acceptRun: async (input: unknown) => { calls.acceptRun.push(input); return makeReviewRun({ phase: "done", status: "done" }); },
    async syncPrStatus(input: unknown) {
      calls.syncPrStatus.push(input);
      return opts.syncPrStatus ? opts.syncPrStatus() : { summary: "已同步测试 PR" };
    },
    async syncRemoteHead(input: unknown) { calls.syncRemoteHead.push(input); },
    async closeExternalPr(input: unknown) { calls.closeExternalPr.push(input); },
    async discardRun(input: unknown) { calls.discardRun.push(input); },
    async archiveRuns(input: { runIds: string[]; archived: boolean }) {
      calls.archiveRuns.push(input);
      if (opts.skipArchive) return { archivedIds: [] };
      feed.runs = feed.runs.map((run) => input.runIds.includes(run.id)
        ? { ...run, revision: run.revision + 1, archivedAt: input.archived ? "2026-12-16T15:00:00Z" : null }
        : run);
      return { archivedIds: input.runIds };
    },
    async deleteRuns(input: { runIds: string[] }) {
      calls.deleteRuns.push(input);
      if (opts.skipDelete) return { deletedIds: [] };
      feed.runs = feed.runs.filter((run) => !input.runIds.includes(run.id));
      return { deletedIds: input.runIds };
    },
    controlRun: opts.controlRun ?? (async () => makeReviewRun()), approvePlan: async () => makeReviewRun(),
    revisePlan: async () => makeReviewRun(), requestChanges: opts.requestChanges ?? (async () => makeReviewRun()),
  };
  const host = (type: string) => (props: Record<string, unknown>) => ({ type, props, key: null });
  const modules: Record<string, unknown> = {
    react: renderer.react, "react/jsx-runtime": renderer.reactRuntime,
    "react-native": { Platform: { OS: "macos" }, Pressable: host("Pressable"), Text: host("Text"), View: host("View") },
    "@getpaseo/plugin/client": { openExternalUrl: async (url: string) => { calls.openExternalUrl.push(url); } },
    "@getpaseo/plugin/client/ui": { Icon: host("Icon"), TextInput: host("TextInput"), useToast: () => ({ show() {}, error: (message: string) => calls.errors.push(message) }) },
    "../../shared/factory": sharedFactory, "../../shared/factory-evidence": factoryEvidence,
    "../ui/tokens": uiTokens, "./tokens": uiTokens,
    "./model": factoryModel, "./conversation-model": conversationModel, "./session-detail": { CompactProgressBar: host("CompactProgressBar") },
    "./store": { useFactoryFeed: () => feed, useFactoryClock: () => Date.parse("2026-12-16T15:01:00.000Z") },
  };
  const req = (id: string) => { if (id in modules) return modules[id]; throw new Error(`Unexpected require: ${id}`); };
  const primitives: Record<string, unknown> = {};
  loadPrimitives(primitives, req);
  modules["../ui/primitives"] = primitives;
  const dispatchMod: Record<string, unknown> = {};
  loadDispatchHistory(dispatchMod, req);
  modules["./dispatch-history"] = dispatchMod;
  const planDisclosure: Record<string, unknown> = {};
  loadPlanDisclosure(planDisclosure, req);
  modules["./plan-disclosure"] = planDisclosure;
  const cardMod: Record<string, unknown> = {};
  loadConversationCard(cardMod, req);
  const ConversationCard = cardMod.ConversationCard as (props: ConversationCardProps) => unknown;
  const renderCard = (agentId: string, runId = "run-1", activeTheme: PluginHostProps["theme"] = theme, workspaceId = "ws-source") =>
    renderer.render({ type: ConversationCard, props: { agentId, workspaceId, runId, theme: activeTheme, staticPreview: opts.staticPreview }, key: null });
  return {
    calls,
    feed,
    primitives,
    render: renderer.render,
    renderCard,
    rerender: renderer.rerender,
  };
}

test("跨主管不渲染：仅匹配 originAgentId 时渲染卡片", () => {
  const h = createHarness({ runs: [makeReviewRun({ originAgentId: "agent-other" })] });
  assert.equal(h.renderCard("agent-main", "run-1"), null);
  assert.equal(h.renderCard("  ", "run-1"), null);
  assert.equal(h.renderCard("agent-other", "run-1", undefined, "ws-1"), null);
  const matched = h.renderCard("agent-other", "run-1");
  assert.notEqual(matched, null);
  assert.match(collectText(matched), /修复会话卡片验收/);
});

test("断线只读：重连或报错时禁点操作并拦截提交，刷新仍可用", async () => {
  const h = createHarness({ runs: [makeReviewRun()], connectionState: "reconnecting", error: "主机连接中断" });
  const tree = h.renderCard("agent-main");
  assert.match(collectText(tree), /只读模式.*主机连接中断/);
  const acceptBtn = findPressables(tree, "验收（仅保留分支）")[0];
  const reworkBtn = findPressables(tree, "反馈返工")[0];
  const refreshBtn = findPressables(tree, "刷新")[0];
  assert.ok(acceptBtn && reworkBtn && refreshBtn);
  assert.equal(acceptBtn.props.disabled, true);
  assert.equal(reworkBtn.props.disabled, true);
  (acceptBtn.props.onPress as () => void)();
  (refreshBtn.props.onPress as () => void)();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(h.calls.acceptRun.length, 0);
  assert.equal(h.calls.refresh, 1);

  const noSnap = createHarness({ hasSnapshot: false, connectionState: "error", error: "连接超时" }).renderCard("agent-main");
  assert.match(collectText(noSnap), /只读.*连接超时/);
  assert.equal(findPressables(noSnap, /验收/).length, 0);
});

test("继续和失败重试按实际回执显示结果", async () => {
  const interrupted = makeReviewRun({
    phase: "build", status: "interrupted", review: null,
    lastError: "中断对账保留（dirty_worktree）：工作树存在未提交改动",
  });
  for (const [label, action, returned] of [
    ["保留改动继续", "resume", interrupted],
    ["重试", "retry", makeReviewRun({
      ...interrupted, revision: 4, lastError: "中断对账保留（branch_mismatch）：分支不匹配",
    })],
    ["保留改动继续", "resume", makeReviewRun({ revision: 4, phase: "prepare", status: "needs_input" })],
    ["保留改动继续", "resume", makeReviewRun({ revision: 4, phase: "build", status: "failed", lastError: "主机启动执行失败" })],
    ["保留改动继续", "resume", makeReviewRun({ revision: 4, prNumber: 58 })],
    ["保留改动继续", "resume", makeReviewRun({ revision: 4, phase: "build", status: "running" })],
  ] as const) {
    const calls: unknown[] = [];
    const h = createHarness({
      runs: [action === "retry" ? { ...interrupted, status: "failed" } : interrupted],
      controlRun: async (input) => { calls.push(input); return returned; },
    });
    const button = findPressables(h.renderCard("agent-main"), label)[0]!;
    assert.equal(button.props.disabled, false);
    const press = button.props.onPress as () => void;
    press();
    press();
    if (action === "resume") {
      assert.match(collectText(h.rerender()), /正在等待主机回执/);
      assert.equal(findPressables(h.rerender(), "重试").length, 0);
    }
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(calls, [{ runId: interrupted.id, expectedRevision: interrupted.revision, action,
      ...(action === "resume" ? { preserveChanges: true } : {}) }]);
    const feedback = collectText(h.rerender());
    if (returned.status === "interrupted") {
      assert.match(feedback, /任务仍处于中断状态/);
      assert.ok(feedback.includes(returned.lastError!));
      assert.doesNotMatch(feedback, /已恢复后台执行|已触发当前阶段重试/);
      if (action === "resume") assert.match(feedback, /先核对.*保留改动继续/s);
      else assert.doesNotMatch(feedback, /先核对工作树/);
    } else if (returned.status === "ready") {
      assert.match(feedback, /已找到 PR #58，等待验收/);
      assert.doesNotMatch(feedback, /已恢复后台执行/);
    } else if (returned.status === "needs_input" || returned.status === "failed") {
      assert.match(feedback, returned.status === "needs_input" ? /等待确认方案/ : /主机启动执行失败/);
      assert.doesNotMatch(feedback, /已恢复后台执行/);
    } else {
      assert.match(feedback, /已恢复后台执行/);
    }
  }
});

test("验收未检查与检查失败时禁止点击验收", () => {
  const unchecked = createHarness({ runs: [makeReviewRun({ checkRuns: [] })] }).renderCard("agent-main");
  assert.equal(findPressables(unchecked, /验收/).length, 0);
  assert.match(collectText(unchecked), /未跑自动检查.*当前暂不可直接验收/s);
  assert.equal(findPressables(unchecked, "反馈返工")[0]?.props.disabled, false);

  const failed = createHarness({
    runs: [makeReviewRun({ checkRuns: [makeCheck({ exitCode: 1, passed: 5, failed: 1 })] })],
  }).renderCard("agent-main");
  assert.equal(findPressables(failed, /验收/).length, 0);
  assert.match(collectText(failed), /自动检查未通过/);
  assert.match(collectText(failed), /1 ✗/);
  assert.match(collectText(failed), /当前暂不可直接验收/);
});

test("无需自动检查的本地任务展示可核对归档的警告色结论", () => {
  const tree = createHarness({
    runs: [makeReviewRun({ executionKind: "ops-local", checkRuns: [] })],
  }).renderCard("agent-main");
  assert.match(collectText(tree), /报告已就绪，请人工核对后归档/);
  assert.doesNotMatch(collectText(tree), /未跑.*检查|跑一下检查/);
  const verdict = findAll(tree, (node) => node.type === "Text" && node.props.children === "待核对归档" && node.props.numberOfLines === 1).at(-1);
  assert.equal((verdict?.props.style as { color?: string } | undefined)?.color, uiTokens.createUiTokens(uiTokens.readableSurfaceTheme(theme)).warning);
});

test("聊天卡预览失败用危险色，待合并 PR 用提示色", () => {
  const ready = makeReviewRun();
  const colors = uiTokens.createUiTokens(uiTokens.readableSurfaceTheme(theme));
  const cases = [
    [makeReviewRun({ preview: { status: "failed", url: null, note: null, source: "remote-docker", updatedAt: ready.updatedAt } }),
      "预览失败", colors.danger],
    [makeReviewRun({ delivery: {
      mode: "push-pr", targetBranch: "main", prUrl: "https://example.test/pull/7", prNumber: 7, prState: "open", summary: "已创建示例 PR", at: ready.updatedAt,
      commitSha: null, worktreeCleaned: false,
    } }), "等待合并", colors.statusInfo],
  ] as const;
  for (const [run, label, color] of cases) {
    const tree = createHarness({ runs: [run] }).renderCard("agent-main");
    const badge = findAll(tree, (node) => node.type === "Text" && node.props.children === label)[0];
    assert.equal((badge?.props.style as { color?: string } | undefined)?.color, uiTokens.readableTextColor(color, colors.surface2), label);
  }
});

test("当前失败优先于五条更新的成功检查", () => {
  const h = createHarness({
    runs: [makeReviewRun({
      checkRuns: [
        makeCheck({ command: "npm run blocked", exitCode: 2 }),
        ...Array.from({ length: 5 }, (_, i) => makeCheck({
          id: `pass-${i}`, command: `npm run pass-${i}`, at: "2026-12-16T15:01:00.000Z",
        })),
      ],
    })],
  });
  const tree = h.renderCard("agent-main");
  assert.doesNotMatch(collectText(tree), /npm run blocked/);
  const toggle = findPressables(tree, "查看失败原因（1）")[0]!;
  assert.equal(toggle.props.accessibilityRole, "button");
  assert.equal((toggle.props.accessibilityState as { expanded: boolean }).expanded, false);
  (toggle.props.onPress as () => void)();
  const expanded = h.rerender();
  assert.match(collectText(expanded), /当前检查（5\/6）.*npm run blocked.*exit 2.*npm run pass-4/s);
  assert.doesNotMatch(collectText(expanded), /npm run pass-0/);
  const more = findPressables(expanded, "展开更多检查（1）")[0]!;
  (more.props.onPress as () => void)();
  const all = h.rerender();
  assert.match(collectText(all), /当前检查（6\/6）.*npm run pass-0/s);
  const less = findPressables(all, "收起更多检查")[0]!;
  assert.equal((less.props.accessibilityState as { expanded: boolean }).expanded, true);
  (less.props.onPress as () => void)();
  assert.doesNotMatch(collectText(h.rerender()), /npm run pass-0/);
});

test("同仓库命令重跑成功后只显示当前结果", () => {
  const h = createHarness({
    runs: [makeReviewRun({
      checkRuns: [
        makeCheck({ id: "old", repoId: "app", repoName: "App", exitCode: 2 }),
        makeCheck({ id: "new", repoId: "app", repoName: "App", at: "2026-12-16T15:01:00.000Z" }),
      ],
    })],
  });
  const tree = h.renderCard("agent-main");
  assert.equal(findPressables(tree, "查看失败原因").length, 0);
  const toggle = findPressables(tree, "技术详情")[0]!;
  (toggle.props.onPress as () => void)();
  assert.equal(findAll(h.rerender(), (node) => node.type === "Text" && collectText(node) === "[App] npm test").length, 1);
});

test("断连可查看多仓当前失败，只有安全日志链接可打开", () => {
  const runs = [makeReviewRun({
    checkRuns: [
      makeCheck({ id: "old", repoId: "app", repoName: "App", exitCode: 7, logUrl: "https://logs.example.invalid/old" }),
      makeCheck({ id: "empty", repoId: "api", passed: 0, logUrl: "https://user:pass@logs.example.invalid/empty" }),
      makeCheck({ id: "failed", repoId: "worker", passed: 5, failed: 1, summary: "RAW_LOG_FIXTURE" }),
      makeCheck({ id: "pass", repoId: "app", repoName: "App", at: "2026-12-16T15:01:00.000Z", logUrl: "https://logs.example.invalid/current" }),
    ],
  })];
  const h = createHarness({ runs, connectionState: "reconnecting" });
  const tree = h.renderCard("agent-main");
  const toggle = findPressables(tree, "查看失败原因（2）")[0]!;
  assert.notEqual(toggle.props.disabled, true);
  (toggle.props.onPress as () => void)();
  const details = h.rerender();
  assert.match(collectText(details), /\[worker\] npm test.*failed 1, exit 0.*\[api\] npm test.*未执行有效测试.*\[App\] npm test.*6✓/s);
  assert.doesNotMatch(collectText(details), /exit 7|RAW_LOG_FIXTURE|user:pass/);
  const links = findPressables(details, "日志");
  assert.equal(links.length, 1);
  assert.equal(links[0]?.props.accessibilityRole, "link");
  (links[0]!.props.onPress as () => void)();
  assert.deepEqual(h.calls.openExternalUrl, ["https://logs.example.invalid/current"]);
  assert.equal(findPressables(details, "反馈返工")[0]?.props.disabled, true);
  assert.notEqual(findPressables(details, "刷新")[0]?.props.disabled, true);
  (findPressables(details, "收起技术详情")[0]!.props.onPress as () => void)();
  assert.doesNotMatch(collectText(h.rerender()), /\[worker\] npm test/);
});

test("检查与复核通过后仅提供 keep-branch 安全验收并沿用服务端清理设置", async () => {
  const h = createHarness({ runs: [makeReviewRun()] });
  const tree = h.renderCard("agent-main");
  assert.match(collectText(tree), /改动只保存在本地.*会清理没有未保存改动的临时目录/);
  assert.equal(findPressables(tree, /合并|推送|清理/).length, 0);
  const acceptBtn = findPressables(tree, "验收（仅保留分支）")[0];
  assert.ok(acceptBtn && acceptBtn.props.disabled === false);
  (acceptBtn.props.onPress as () => void)();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(h.calls.acceptRun, [
    { runId: "run-1", expectedRevision: 3, mode: "keep-branch" },
  ]);
  assert.match(collectText(h.rerender()), /改动已保存在本地，任务已结束/);
});

test("运行中状态指示在绿色主题 accent 下使用标准蓝，默认 info 徽章校正低对比度", () => {
  const greenTheme: PluginHostProps["theme"] = {
    colors: { ...theme.colors, accent: "#0F766E" },
  };
  const h = createHarness({
    runs: [makeReviewRun({ phase: "build", status: "running", activeSlot: "builder" })],
  });
  const tree = h.renderCard("agent-main", "run-1", greenTheme);
  const views = findAll(tree, (n) => n.type === "View");
  const texts = findAll(tree, (n) => n.type === "Text");
  const flatStyle = (style: unknown): Record<string, unknown> =>
    Array.isArray(style)
      ? Object.assign({}, ...style.filter((item): item is Record<string, unknown> => Boolean(item && typeof item === "object")))
      : style && typeof style === "object"
        ? (style as Record<string, unknown>)
        : {};

  assert.ok(views.some(v => v.props.accessibilityLabel === "开发 · 编码中"));
  assert.ok(findAll(tree, n => n.type === "Icon" && n.props.name === "CircleDot" && n.props.color === "#60A5FA").length);
  const statusBadgeText = texts.find((n) => collectText(n) === "正在实现改动");
  assert.equal(flatStyle(statusBadgeText?.props.style).color, "#60A5FA");

  const Badge = h.primitives.Badge as (props: Record<string, unknown>) => unknown;
  const defaultInfoBadge = h.render({ type: Badge, props: { theme: greenTheme, tone: "info", label: "推荐" }, key: null });
  const defaultInfoText = findAll(defaultInfoBadge, (n) => n.type === "Text")[0];
  assert.equal(flatStyle(defaultInfoText?.props.style).color, "#ffffff");
});

test("反馈草稿清空、撤销与版本隔离", () => {
  const review = makeReviewRun();
  review.review!.advisories = ["补回归"];
  const other = makeReviewRun({ id: "run-2" });
  const h = createHarness({ runs: [review, other] });
  const press = (label: string) => {
    const button = findPressables(h.rerender(), label)[0];
    assert.ok(button, label);
    (button.props.onPress as () => void)();
  };
  const input = () => findAll(h.rerender(), (node) => node.type === "TextInput")[0]!;

  h.renderCard("agent-main");
  press("反馈返工");
  (input().props.onChangeText as (text: string) => void)(" 保留原文 ");
  press("补回归");
  press("清空草稿");
  assert.equal(input().props.value, "");
  assert.equal((findPressables(h.rerender(), "补回归")[0]!.props.accessibilityState as { selected: boolean }).selected, false);
  h.feed.runs = [{ ...review, revision: 4 }, other];
  press("撤销清空");
  assert.equal(input().props.value, " 保留原文 ");
  assert.equal((findPressables(h.rerender(), "补回归")[0]!.props.accessibilityState as { selected: boolean }).selected, true);

  press("清空草稿");
  press("补回归");
  assert.equal(findPressables(h.rerender(), "撤销清空").length, 0);
  press("清空草稿");
  (input().props.onChangeText as (text: string) => void)("新草稿");
  assert.equal(findPressables(h.rerender(), "撤销清空").length, 0);
  press("清空草稿");
  h.feed.connectionState = "reconnecting";
  assert.equal(input().props.editable, false);
  assert.equal(findPressables(h.rerender(), "撤销清空")[0]?.props.disabled, true);
  press("撤销清空");
  assert.equal(input().props.value, "");
  h.feed.connectionState = "connected";
  h.feed.runs = [{ ...review, requirementRevision: review.requirementRevision + 1 }, other];
  press("反馈返工");
  assert.equal(input().props.value, "");
  assert.equal(findPressables(h.rerender(), "撤销清空").length, 0);

  (input().props.onChangeText as (text: string) => void)("切换前草稿");
  press("清空草稿");
  h.renderCard("agent-main", "run-2");
  h.renderCard("agent-main");
  press("反馈返工");
  assert.equal(input().props.value, "");
  assert.equal(findPressables(h.rerender(), "撤销清空").length, 0);
});

test("提交反馈即时防重，失败保留草稿，成功换版后仍可看到回执", async () => {
  const review = makeReviewRun();
  review.review!.advisories = ["补回归"];
  const next = makeReviewRun({
    phase: "build", status: "running", revision: 4, requirementRevision: review.requirementRevision + 1,
  });
  const calls: unknown[] = [];
  let rejectFirst!: (error: Error) => void;
  const first = new Promise<FactoryRun>((_resolve, reject) => { rejectFirst = reject; });
  let resolveSecond!: (run: FactoryRun) => void;
  const second = new Promise<FactoryRun>((resolve) => { resolveSecond = resolve; });
  const h = createHarness({
    runs: [review, { ...review, id: "run-2" }],
    requestChanges: (input) => {
      calls.push(input);
      return calls.length === 1 ? first : second;
    },
  });
  const button = (label: string) => {
    const match = findPressables(h.rerender(), label)[0];
    assert.ok(match, label);
    return match;
  };
  const press = (label: string) => (button(label).props.onPress as () => void)();
  const input = () => findAll(h.rerender(), (node) => node.type === "TextInput")[0]!;
  const edit = (text: string) => (input().props.onChangeText as (value: string) => void)(text);

  h.renderCard("agent-main");
  press("反馈返工");
  edit("首稿");
  press("补回归");
  const submit = button("提交返工").props.onPress as () => void;
  submit();
  submit();
  assert.deepEqual(calls, [{ runId: review.id, expectedRevision: 3, feedback: "首稿", selectedAdvisories: ["补回归"] }]);
  assert.equal(button("提交中…").props.disabled, true);
  assert.equal(input().props.editable, false);
  assert.doesNotMatch(collectText(h.rerender()), /已提交/);

  rejectFirst(new Error("离线夹具：提交失败"));
  await new Promise((resolve) => setImmediate(resolve));
  assert.match(collectText(h.rerender()), /离线夹具：提交失败/);
  assert.equal(input().props.value, "首稿");
  edit("修订稿");
  press("提交返工");
  assert.deepEqual(calls[1], { runId: review.id, expectedRevision: 3, feedback: "修订稿", selectedAdvisories: ["补回归"] });
  h.feed.runs = [next, h.feed.runs[1]!];
  assert.match(collectText(h.rerender()), /提交中…/);
  assert.doesNotMatch(collectText(h.rerender()), /已提交/);
  resolveSecond(next);
  await new Promise((resolve) => setImmediate(resolve));
  assert.match(collectText(h.rerender()), /返工反馈已提交/);
  press("变更需求");
  assert.equal(input().props.value, "");
  assert.equal(findPressables(h.rerender(), "撤销清空").length, 0);
  h.renderCard("agent-main", "run-2");
  assert.doesNotMatch(collectText(h.renderCard("agent-main")), /返工反馈已提交/);
});

test("运行中变更只读可保留草稿，收到未换版响应时不显示回执", async () => {
  const run = makeReviewRun({ phase: "build", status: "running", review: null });
  const updated = { ...run, revision: 4, requirementRevision: run.requirementRevision + 1 };
  const calls: unknown[] = [];
  const h = createHarness({
    runs: [run],
    requestChanges: async (input) => {
      calls.push(input);
      if (calls.length === 1) return run;
      h.feed.runs = [updated];
      return updated;
    },
  });
  const input = () => findAll(h.rerender(), (node) => node.type === "TextInput")[0]!;
  const press = (label: string) => {
    const button = findPressables(h.rerender(), label)[0];
    assert.ok(button, label);
    (button.props.onPress as () => void)();
  };
  h.renderCard("agent-main");
  press("变更需求");
  (input().props.onChangeText as (text: string) => void)("追加要求");
  press("清空草稿");
  press("撤销清空");

  h.feed.connectionState = "reconnecting";
  press("清空草稿");
  press("提交变更");
  assert.equal(input().props.value, "追加要求");
  assert.equal(calls.length, 0);
  h.feed.connectionState = "connected";
  press("提交变更");
  await new Promise((resolve) => setImmediate(resolve));
  assert.match(collectText(h.rerender()), /主机未确认反馈提交/);
  assert.doesNotMatch(collectText(h.rerender()), /需求变更已提交/);
  assert.equal(input().props.value, "追加要求");
  press("提交变更");
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(calls.length, 2);
  assert.match(collectText(h.rerender()), /需求变更已提交/);
});

function pressCardButton(tree: unknown, label: string | RegExp) {
  const button = findPressables(tree, label)[0];
  assert.ok(button, String(label));
  (button.props.onPress as () => void)();
}

const flushCardAction = () => new Promise<void>((resolve) => setImmediate(resolve));
test("合成卡片拦截外链与验收，不发送真实操作", async () => {
  let intercepted = 0;
  const h = createHarness({ onSampleAction: () => { intercepted++; }, runs: [makeReviewRun({
    preview: { status: "ready", url: "https://library.invalid", source: "local-host", note: null, updatedAt: checkedAt },
  })] });
  const tree = h.renderCard("agent-main");
  pressCardButton(tree, "打开预览");
  pressCardButton(tree, "验收（仅保留分支）");
  pressCardButton(h.rerender(), "确认保存并关闭预览");
  await flushCardAction();
  assert.equal(intercepted, 2);
  assert.deepEqual(h.calls.acceptRun, []);
  assert.deepEqual(h.calls.openExternalUrl, []);
});
const checkedAt = "2026-12-16T15:00:00.000Z";
const makePrDelivery = (prState: "merged" | "closed" | "open") => ({
  mode: "push-pr" as const, targetBranch: "main", prUrl: null, prNumber: 42, prState,
  prCheckedAt: checkedAt, commitSha: null, worktreeCleaned: false, summary: "", at: checkedAt,
});

const makePausedPrRun = (prNumber?: number) => makeReviewRun({
  status: "interrupted", lastError: "远端对账暂停：HEAD 已变化",
  remoteDelivery: [{
    projectId: "proj-1", workspaceId: "ws-1", cwd: "/workspace/paseo-plus", projectCwd: "/workspace/paseo-plus",
    branch: "factory/run-1", baseSha: null, targetBranch: "main", host: "github.com", slug: "org/repo",
    platform: "github", headSha: "a".repeat(40), step: "create", prNumber,
  }],
});

test("PR 状态条显示同步时间和收尾状态，并提交对应 RPC", async () => {
  const h = createHarness({ runs: [makeReviewRun({ delivery: makePrDelivery("merged") })] });
  let tree = h.renderCard("agent-main");
  assert.match(collectText(tree), /PR #42 已在外部合并.*清理干净的隔离工作树.*上次同步：\s*2026-12-16 15:00:00/);
  assert.equal(findPressables(tree, "确认外部已关闭").length, 0);
  const mergeButton = findPressables(tree, "确认外部已合并")[0];
  assert.equal((mergeButton.props.style as (state: { pressed: boolean }) => { backgroundColor: string })({ pressed: false }).backgroundColor, theme.colors.accent);
  pressCardButton(tree, "刷新 PR 状态");
  await flushCardAction();
  assert.match(collectText(h.rerender()), /已同步测试 PR/);
  assert.deepEqual(h.calls.syncPrStatus, [{ runId: "run-1" }]);
  pressCardButton(h.rerender(), "确认外部已合并");
  await flushCardAction();

  h.feed.runs = [makeReviewRun({ revision: 4, delivery: makePrDelivery("closed") })];
  tree = h.rerender();
  assert.match(collectText(tree), /已在外部关闭/);
  pressCardButton(tree, "确认外部已关闭");
  await flushCardAction();
  assert.deepEqual(h.calls.closeExternalPr, [
    { runId: "run-1", expectedRevision: 3, outcome: "merged" },
    { runId: "run-1", expectedRevision: 4, outcome: "closed" },
  ]);
});

test("对账暂停支持刷新、同步 HEAD 和确认外部状态，未知 PR 编号时限制操作", async () => {
  const h = createHarness({ runs: [makePausedPrRun(42)] });
  const tree = h.renderCard("agent-main");
  assert.match(collectText(tree), /远端 PR 漂移 \/ 对账暂停/);
  for (const label of ["刷新 PR 状态", "同步远端 HEAD", "确认外部已合并", "确认外部已关闭"]) {
    pressCardButton(h.rerender(), label);
    await flushCardAction();
  }
  assert.deepEqual(h.calls.syncPrStatus, [{ runId: "run-1" }]);
  assert.deepEqual(h.calls.syncRemoteHead, [{ runId: "run-1", expectedRevision: 3 }]);
  assert.deepEqual(h.calls.closeExternalPr, ["merged", "closed"].map((outcome) => ({
    runId: "run-1", expectedRevision: 3, outcome,
  })));
  const unknown = createHarness({ runs: [makePausedPrRun()] }).renderCard("agent-main");
  assert.equal(findPressables(unknown, "刷新 PR 状态")[0].props.disabled, true);
  assert.equal(findPressables(unknown, /同步远端 HEAD|确认外部已/).length, 0);
});

function openMore(h: ReturnType<typeof createHarness>, tree: unknown) {
  assert.equal(findPressables(tree, "丢弃").length, 0);
  pressCardButton(tree, "更多操作");
  return h.rerender();
}

test("丢弃可撤销，满 3 秒才提交，并保留隔离工作树", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const h = createHarness({ runs: [makePausedPrRun(42)] });
  pressCardButton(openMore(h, h.renderCard("agent-main")), "丢弃");
  assert.match(collectText(h.rerender()), /3 秒后丢弃任务，保留隔离工作树/);
  t.mock.timers.tick(2999);
  assert.deepEqual(h.calls.discardRun, []);
  pressCardButton(h.rerender(), "撤销");
  assert.match(collectText(h.rerender()), /已撤销/);
  t.mock.timers.tick(3000);
  assert.deepEqual(h.calls.discardRun, []);

  pressCardButton(h.rerender(), "丢弃");
  t.mock.timers.tick(3000);
  await flushCardAction();
  assert.deepEqual(h.calls.discardRun, [{ runId: "run-1", expectedRevision: 3, cleanupWorktree: false }]);
  assert.match(collectText(h.rerender()), /已丢弃任务/);
  t.mock.timers.tick(1600);
  assert.doesNotMatch(collectText(h.rerender()), /已丢弃任务/);
});

test("删除记录可撤销或立即执行，成功后卡片安全消失", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const h = createHarness({ runs: [makeReviewRun({ phase: "canceled", status: "canceled" })] });
  pressCardButton(h.renderCard("agent-main"), "删除记录");
  assert.match(collectText(h.rerender()), /3 秒后删除任务记录/);
  t.mock.timers.tick(2999);
  pressCardButton(h.rerender(), "撤销");
  t.mock.timers.tick(3000);
  assert.deepEqual(h.calls.deleteRuns, []);
  pressCardButton(h.rerender(), "删除记录");
  pressCardButton(h.rerender(), "立即执行");
  await flushCardAction();
  t.mock.timers.tick(3000);
  assert.deepEqual(h.calls.deleteRuns, [{ runIds: ["run-1"] }]);
  assert.equal(h.rerender(), null);
});

test("切换任务、更新 revision 或进入忙碌/只读会取消待执行操作", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const run = makeReviewRun({ phase: "done", status: "done" });
  const other = makeReviewRun({ id: "run-2" });
  const h = createHarness({ runs: [run, other] });
  pressCardButton(h.renderCard("agent-main"), "删除记录");
  const stale = findPressables(h.rerender(), "立即执行")[0].props.onPress as () => void;
  h.feed.runs = [{ ...run, revision: 4 }, other];
  h.rerender();
  stale();
  assert.equal(findPressables(h.rerender(), "立即执行").length, 0);
  t.mock.timers.tick(3000);
  assert.deepEqual(h.calls.deleteRuns, []);

  pressCardButton(openMore(h, h.renderCard("agent-main", "run-2")), "丢弃");
  h.feed.runs = [{ ...run, revision: 4 }, { ...other, revision: 4 }];
  h.rerender();
  t.mock.timers.tick(3000);
  assert.deepEqual(h.calls.discardRun, []);

  pressCardButton(openMore(h, h.rerender()), "丢弃");
  h.renderCard("agent-main");
  t.mock.timers.tick(3000);
  assert.deepEqual(h.calls.discardRun, []);

  pressCardButton(h.rerender(), "删除记录");
  h.feed.busyRunIds.add("run-1");
  h.rerender();
  t.mock.timers.tick(3000);
  assert.deepEqual(h.calls.deleteRuns, []);

  h.feed.busyRunIds.clear();
  pressCardButton(h.rerender(), "删除记录");
  h.feed.connectionState = "reconnecting";
  h.rerender();
  t.mock.timers.tick(3000);
  assert.deepEqual(h.calls.deleteRuns, []);
});

test("终态可归档及恢复归档，接口跳过会提示失败", async () => {
  const run = makeReviewRun({ phase: "done", status: "done" });
  const h = createHarness({ runs: [run] });
  pressCardButton(h.renderCard("agent-main"), "归档");
  await flushCardAction();
  pressCardButton(h.rerender(), "恢复归档");
  await flushCardAction();
  assert.deepEqual(h.calls.archiveRuns, [
    { runIds: ["run-1"], archived: true },
    { runIds: ["run-1"], archived: false },
  ]);
  const skipped = createHarness({ runs: [run], skipArchive: true, skipDelete: true });
  pressCardButton(skipped.renderCard("agent-main"), "归档");
  await flushCardAction();
  pressCardButton(skipped.rerender(), "删除记录");
  pressCardButton(skipped.rerender(), "立即执行");
  await flushCardAction();
  assert.deepEqual(skipped.calls.errors, ["归档任务记录失败", "删除记录失败"]);
  assert.ok(skipped.rerender());
});

test("只读与 pendingAction 禁用新增按钮，RPC 失败走 toast", async () => {
  for (const run of [makePausedPrRun(42), makeReviewRun({ phase: "done", status: "done" })]) {
    const h = createHarness({ runs: [run], connectionState: "reconnecting" });
    const tree = h.renderCard("agent-main");
    const buttons = findPressables(tree, /刷新 PR 状态|同步远端 HEAD|确认外部已|更多操作|归档|删除记录/);
    assert.equal(buttons.length, run.phase === "done" ? 2 : 5);
    for (const button of buttons) {
      assert.equal(button.props.disabled, true);
      (button.props.onPress as () => void)();
    }
    assert.equal(Object.entries(h.calls).filter(([, value]) => Array.isArray(value)).flatMap(([, value]) => value).length, 0);
  }

  let failSync!: (reason: Error) => void;
  const h = createHarness({
    runs: [makePausedPrRun(42)],
    syncPrStatus: () => new Promise((_resolve, reject) => { failSync = reject; }),
  });
  pressCardButton(h.renderCard("agent-main"), "刷新 PR 状态");
  const busyButtons = findPressables(h.rerender(), /刷新 PR 状态|同步远端 HEAD|确认外部已|更多操作/);
  assert.equal(busyButtons.length, 5);
  for (const button of busyButtons) assert.equal(button.props.disabled, true);
  failSync(new Error("远端查询失败"));
  await flushCardAction();
  assert.deepEqual(h.calls.errors, ["远端查询失败"]);
});

test("调度记录区分请求与实际，展开显示返工依据、额度和本轮用量", () => {
  const run = makeReviewRun({ dispatches: [{
    executionId: "e", agentId: "b", slot: "builder", role: "前端", profileId: "profile",
    provider: "antigravity", model: "gemini-helium", observedModel: "gemini-helium",
    modeId: "default", effort: "xhigh", observedEffort: null, complexity: "complex",
    reason: "推理缺陷返工", startedAt: "2026-12-19T01:00:00Z", finishedAt: "2026-12-19T01:00:02Z",
    requirementRevision: 1, reworkRound: 1, quotaPct: 17, inputTokens: 300, outputTokens: 55,
  }] });
  const h = createHarness({ runs: [run] });
  const tree = h.renderCard("agent-main");
  pressCardButton(tree, "技术详情");
  const details = h.rerender();
  assert.match(collectText(details), /gemini-helium.*xhigh（请求）/);
  assert.doesNotMatch(collectText(tree), /推理缺陷返工/);
  (findPressables(details, /调度记录/)[0].props.onPress as () => void)();
  const text = collectText(h.rerender());
  assert.match(text, /推理缺陷返工/);
  assert.match(text, /17%/);
  assert.match(text, /300\s*\/\s*55/);
});

test("聊天卡始终可只读展开规划，包括自动执行、失败和已完成", () => {
  const plan = sharedFactory.FactoryPlanSchema.parse({
    summary: "规划摘要示例", steps: ["执行步骤示例"], acceptance: ["验收标准示例"],
  });
  const states: Partial<FactoryRun>[] = [
    { phase: "prepare", status: "running", plan: null },
    { phase: "prepare", status: "needs_input", plan },
    { phase: "build", status: "running", plan, skipPlanConfirm: true, checkRuns: [], review: null },
    { phase: "build", status: "failed", plan },
    { phase: "done", status: "done", plan },
  ];

  for (const state of states) {
    const h = createHarness({ runs: [makeReviewRun(state)] });
    const tree = h.renderCard("agent-main");
    if (state.skipPlanConfirm) {
      assert.match(collectText(tree), /正在实现改动/);
      assert.doesNotMatch(collectText(tree), /待产出改动|未跑检查/);
    }
    pressCardButton(tree, "技术详情");
    const [toggle] = findAll(h.rerender(), (node) => node.type === "Pressable" && collectText(node).trim() === "查看规划");
    assert.ok(toggle, state.status);
    assert.doesNotMatch(collectText(tree), /执行步骤示例|验收标准示例/);
    assert.equal(collectText(tree).includes("规划摘要示例"), state.status === "needs_input");
    (toggle.props.onPress as () => void)();
    const opened = h.rerender();
    if (state.plan) {
      assert.equal(collectText(opened).match(/规划摘要示例/g)?.length, 1);
      assert.match(collectText(opened), /执行步骤示例.*验收标准示例/);
    } else {
      assert.match(collectText(opened), /暂无规划/);
    }
    const [close] = findAll(opened, (node) => node.type === "Pressable" && collectText(node).trim() === "收起规划");
    assert.ok(close);
    (close.props.onPress as () => void)();
    assert.doesNotMatch(collectText(h.rerender()), /执行步骤示例|验收标准示例|暂无规划/);
    assert.equal(h.feed.runs[0]?.status, state.status);
    assert.deepEqual(h.calls.acceptRun, []);
  }
});

test("静态已完成卡显示成果与规划，省去连接和空证据提示", () => {
  const h = createHarness({
    staticPreview: true, connectionState: "connecting",
    runs: [makeReviewRun({
      phase: "done", status: "done", checkRuns: [], review: null,
      build: { summary: "最近更新的资料排在前面。", changedFiles: [], commitSha: null, at: "2026-12-19T06:00:00Z" },
    })],
  });
  const tree = h.renderCard("agent-main");
  const copy = collectText(tree);
  assert.match(copy, /最近更新的资料排在前面。/);
  pressCardButton(tree, "技术详情");
  assert.match(collectText(h.rerender()), /查看规划/);
  assert.equal(copy.match(/已完成/g)?.length, 1);
  assert.doesNotMatch(copy, /正在重新连接|刷新|未跑|0 文件|已结束任务|删除记录/);
  assert.equal(h.calls.refresh, 0);
});

test("失败卡在规划前显示可读原因与影响，并过滤技术异常", () => {
  const lastError = "CSV 导入失败：缺少日期列。";
  for (const input of [lastError, "TypeError: 解析失败 /sample/private.ts token=secret-value"]) {
    const h = createHarness({
      staticPreview: true,
      runs: [makeReviewRun({ phase: "build", status: "failed", lastError: input })],
    });
    const copy = collectText(h.renderCard("agent-main"));
    const reason = input === lastError ? lastError : "记录中没有可显示的具体原因。";
    assert.ok(copy.includes(reason));
    assert.equal(copy.includes("补齐日期列后重试"), input === lastError);
    assert.ok(copy.indexOf(reason) < copy.indexOf("技术详情"));
    assert.match(copy, /改动未完成|仍可查看上一次生成的效果/);
    assert.doesNotMatch(copy, /TypeError|private\.ts|secret-value/);
  }
});

test("技术证据可展开查看英文 API 错误，过滤后续堆栈和凭据", () => {
  const h = createHarness({ staticPreview: true, connectionState: "reconnecting",
    runs: [makeReviewRun({ phase: "build", status: "failed", review: null, checkRuns: [],
      lastError: "API request failed: server returned 503.\n  at sync (/private/sync.ts:12:3)\nAuthorization: Bearer example-secret" })] });
  const card = h.renderCard("agent-main");
  assert.match(collectText(card), /服务暂时连不上/);
  assert.match(collectText(card), /稍后可以再试一次/);
  assert.doesNotMatch(collectText(card), /server returned 503/);
  pressCardButton(card, "技术详情");
  const copy = collectText(h.rerender());
  assert.match(copy, /API request failed: server returned 503/);
  assert.doesNotMatch(copy, /private\/sync|example-secret|Authorization/);
});

test("failure evidence excludes the reason already shown above the plan", () => {
  const lastError = "CSV 导入失败：缺少日期列。";
  const run = makeReviewRun({ phase: "build", status: "failed", lastError, build: null, review: null,
    checkRuns: [], branch: null, confirmedConstraints: [] });
  const withoutEvidence = createHarness({ staticPreview: true, runs: [run] });
  pressCardButton(withoutEvidence.renderCard("agent-main"), "技术详情");
  assert.equal(collectText(withoutEvidence.rerender()).split(lastError).length - 1, 1);
  const withBranch = createHarness({ staticPreview: true, runs: [{ ...run, branch: "factory/sample-import" }] });
  pressCardButton(withBranch.renderCard("agent-main"), "技术详情");
  const copy = collectText(withBranch.rerender());
  assert.match(copy, /sample-import/);
  assert.equal(copy.split(lastError).length - 1, 1);
});

test("unclassified safe technical info points to details", () => {
  const h = createHarness({ staticPreview: true, runs: [makeReviewRun({
    phase: "build", status: "failed", lastError: "Invalid response format.",
  })] });
  const card = h.renderCard("agent-main");
  assert.match(collectText(card), /下方详情中有失败原因/);
  pressCardButton(card, "技术详情");
  assert.match(collectText(h.rerender()), /Invalid response format/);
});


test("failed preview yields to blocked verification and preserves the acceptance badge", () => {
  const approved = makeReviewRun();
  const preview: FactoryRun["preview"] = {
    status: "failed", source: "local-host", url: "https://stale.example.test",
    note: "示例预览失败", updatedAt: approved.updatedAt,
  };
  for (const [run, label, tone] of [
    [approved, "可以验收", "success"],
    [makeReviewRun({ review: { ...approved.review!, verdict: "rework", blockers: ["权限未核对"] } }),
      "复核发现问题", "danger"],
    [makeReviewRun({ checkRuns: [] }), "未跑自动检查", "warning"],
  ] as const) {
    const h = createHarness({ staticPreview: true, runs: [{ ...run, preview }] });
    const tree = h.renderCard("agent-main");
    const tokens = uiTokens.createUiTokens(uiTokens.readableSurfaceTheme(theme));
    const badgeColor = (copy: string) => {
      const [badge] = findAll(tree, (node) => node.type === "Text" && node.props.children === copy);
      return (badge?.props.style as { color?: string } | undefined)?.color;
    };
    assert.equal(badgeColor(tone === "success" ? "预览失败" : label),
      uiTokens.readableTextColor(tokens.tones[tone === "success" ? "danger" : tone], tokens.surface2));
    assert.equal(findAll(tree, (node) => node.type === "CompactProgressBar").length, 0);
    assert.match(collectText(tree), /预览未能启动/);
    assert.equal(badgeColor(label), uiTokens.readableTextColor(tokens.tones[tone], tokens.surface2), label);
    assert.equal(findPressables(tree, "打开预览").length, 0);
  }
});

test("static PR status retains context without host actions and uses readable progress text", () => {
  const run = makeReviewRun({ delivery: makePrDelivery("open") });
  const h = createHarness({ staticPreview: true, runs: [run] });
  const progress = factoryModel.buildRunProgress(run);
  assert.equal(progress.tone, "info");
  const lightTheme = { ...theme, colors: { ...theme.colors, surface0: "#ffffff" } };
  for (const activeTheme of [lightTheme, theme]) {
    const tree = h.renderCard("agent-main", run.id, activeTheme);
    assert.match(collectText(tree), /PR #42 等待人工合并/);
    assert.doesNotMatch(collectText(tree), /可刷新状态|直接确认收尾/);
    assert.equal(findPressables(tree, /刷新 PR 状态|同步远端 HEAD|确认外部已/).length, 0);
    const [label] = findAll(tree, node => node.type === "Text" && node.props.children === "等待合并");
    const tokens = uiTokens.createUiTokens(activeTheme);
    assert.equal((label?.props.style as { color: string }).color, uiTokens.readableTextColor(tokens.statusInfo, tokens.surface2));
    assert.equal(findAll(tree, node => node.props.accessibilityLabel === `交付 · ${progress.stages[3].detailLabel}`).length, 1);
  }

  const recovery = createHarness({ staticPreview: true, runs: [makePausedPrRun(42)] }).renderCard("agent-main");
  assert.equal(findPressables(recovery, /刷新 PR 状态|同步远端 HEAD|确认外部已/).length, 0);
});

test("会话清单区分开发期已开发、复核期待复核与终态真实验收进度", () => {
  const plan = sharedFactory.FactoryPlanSchema.parse({
    summary: "完成借阅", steps: ["查询"], acceptance: ["检索", "登记"],
    items: [
      { id: "M1", criterion: "检索", state: "ready", detail: "已完成检索接口与列表渲染" },
      { id: "M2", criterion: "登记", state: "pending" },
    ],
  });
  const tokens = uiTokens.createUiTokens(theme);
  const lightTheme: PluginHostProps["theme"] = {
    colors: {
      surface0: "#FFFFFF", surface1: "#F8FAFC", surface2: "#F1F5F9", border: "#E2E8F0",
      foreground: "#0F172A", foregroundMuted: "#475569", accent: "#4F46E5", accentForeground: "#FFFFFF",
      statusWarning: "#D97706", statusSuccess: "#059669", statusDanger: "#DC2626",
    },
  };
  const lightTokens = uiTokens.createUiTokens(lightTheme);
  for (const activeSlot of ["builder", null] as const) {
    const run = makeReviewRun({ phase: "build", status: "running", activeSlot, plan, review: null });
    const h = createHarness({ runs: [run] });
    const tree = h.renderCard("agent-main");
    const text = collectText(tree);
    assert.match(text, /已开发 1\/2.*M1 · 已开发.*检索.*已完成检索接口与列表渲染.*M2 · 当前/);
    assert.doesNotMatch(text, /待复核|0\/2/);
    const [badge] = findAll(tree, node => node.type === "Text" && node.props.children === "已开发 1/2");
    assert.equal((badge?.props.style as { color: string }).color, uiTokens.readableTextColor(tokens.statusInfo, tokens.surface0, tokens.surface1));
    assert.equal((badge?.props.style as { backgroundColor: string }).backgroundColor, tokens.tint(tokens.statusInfo));
    const [itemLabel] = findAll(tree, node => node.type === "Text" && node.props.children === "M1 · 已开发");
    assert.equal((itemLabel?.props.style as { color: string }).color, uiTokens.readableTextColor(tokens.statusInfo, tokens.surface0, tokens.surface1));
    assert.ok(findAll(tree, node => node.type === "Icon" && node.props.name === "Check" && node.props.color === tokens.statusInfo).length >= 1);
  }

  const lightTree = createHarness({
    runs: [makeReviewRun({ phase: "build", status: "running", activeSlot: "builder", plan, review: null })],
  }).renderCard("agent-main", "run-1", lightTheme);
  const [lightBadge] = findAll(lightTree, node => node.type === "Text" && node.props.children === "已开发 1/2");
  assert.equal((lightBadge?.props.style as { color: string }).color, uiTokens.readableTextColor(lightTokens.statusInfo, lightTokens.surface0, lightTokens.surface1));
  assert.equal((lightBadge?.props.style as { backgroundColor: string }).backgroundColor, lightTokens.tint(lightTokens.statusInfo));
  const [lightItemLabel] = findAll(lightTree, node => node.type === "Text" && node.props.children === "M1 · 已开发");
  assert.equal((lightItemLabel?.props.style as { color: string }).color, uiTokens.readableTextColor(lightTokens.statusInfo, lightTokens.surface0, lightTokens.surface1));

  const run = makeReviewRun({ phase: "build", status: "running", activeSlot: "builder", plan, review: null });
  const h = createHarness({ runs: [run] });
  assert.match(collectText(h.renderCard("agent-main")), /已开发 1\/2.*M1 · 已开发.*M2 · 当前/);

  for (const reviewerStatus of ["running", "interrupted", "failed"] as const) {
    h.feed.runs = [{ ...run, phase: "build", status: reviewerStatus, activeSlot: "reviewer" }];
    const tree = h.rerender();
    const text = collectText(tree);
    assert.match(text, /0\/2.*M1 · 待复核.*M2 · 未开始/);
    assert.doesNotMatch(text, /已开发|M2 · 当前|已完成检索接口与列表渲染/);
    const [clock] = findAll(tree, node => node.type === "Icon" && node.props.name === "Clock" && node.props.color === tokens.warning);
    assert.ok(clock);
  }

  h.feed.runs = [{ ...run, phase: "review", status: "ready", activeSlot: null, review: null }];
  const reviewPending = collectText(h.rerender());
  assert.match(reviewPending, /0\/2.*M1 · 待复核.*M2 · 未开始/);
  assert.doesNotMatch(reviewPending, /已开发|M2 · 当前/);

  for (const status of ["canceled", "done"] as const) {
    h.feed.runs = [{ ...run, phase: status, status, activeSlot: null }];
    const tree = h.rerender();
    assert.match(collectText(tree), /0\/2.*M1 · 待复核.*M2 · 未开始/);
    assert.doesNotMatch(collectText(tree), /已开发|M2 · 当前/);
  }
  h.feed.runs = [{ ...run, phase: "done", status: "done", activeSlot: null,
    plan: { ...plan, items: plan.items!.map(item => ({ ...item, state: "verified" })) } }];
  assert.match(collectText(h.rerender()), /2\/2.*检索.*登记/);
});

test("待验收时清单重新展开，统计使用本轮结果，详情与更多操作独立", () => {
  const plan = sharedFactory.FactoryPlanSchema.parse({
    summary: "完成借阅", steps: ["查询"], acceptance: ["检索", "登记"], nonGoals: ["跨馆调拨"],
    items: [{ id: "M1", criterion: "检索", state: "verified" }, { id: "M2", criterion: "登记", state: "verified" }],
  });
  const ready = makeReviewRun({ plan, requirementRevision: 3,
    diffStats: { fileCount: 18, insertions: 821, deletions: 43, files: [] },
    preview: { status: "ready", url: "https://example.test", source: "local-host", note: null, updatedAt: checkedAt },
    checkRuns: [makeCheck({ id: "old" }), makeCheck({ passed: 1360, at: checkedAt })],
  });
  const h = createHarness({ runs: [{ ...ready, phase: "build", status: "running", review: null }] });
  pressCardButton(h.renderCard("agent-main"), "MVP 执行清单");
  assert.doesNotMatch(collectText(h.rerender()), /跨馆调拨/);
  h.feed.runs = [ready];
  const tree = h.rerender();
  assert.match(collectText(tree), /需求 v3.*待验收.*规划.*开发.*复核.*交付.*2\/2.*检索.*登记.*跨馆调拨/);
  assert.match(collectText(tree), /1,360 项测试通过.*18 个文件.*\+\s*821.*−\s*43.*技术详情.*打开预览.*反馈返工.*验收（仅保留分支）/);
  assert.doesNotMatch(collectText(tree), /%|查看规划|丢弃/);
  assert.equal(findAll(tree, n => n.props.accessibilityLabel === "交付 · 待验收").length, 1);
  pressCardButton(tree, "MVP 执行清单");
  const folded = h.rerender();
  assert.doesNotMatch(collectText(folded), /登记|跨馆调拨/);
  pressCardButton(folded, "技术详情");
  assert.match(collectText(h.rerender()), /查看规划.*npm test/);
  assert.equal(findPressables(openMore(h, h.rerender()), "丢弃").length, 1);
  assert.deepEqual(h.calls.discardRun, []);
  assert.deepEqual(h.calls.acceptRun, []);
});
test("permission requests open the worker without showing commands or approving anything", () => {
  const run = makeReviewRun({
    status: "running", phase: "build", activeSlot: "builder", activeAgentId: "worker", skipPlanConfirm: true,
    events: [{ id: "p", phase: "build", slot: "builder", kind: "permission_waiting", detail: "internal-command", at: "2026-12-21" }],
  });
  const h = createHarness({ runs: [run] });
  const card = h.renderCard("agent-main");
  assert.match(collectText(card), /需要授权/);
  assert.doesNotMatch(collectText(card), /internal-command|暂时不用操作|丢弃|工作树|变更需求/);
  pressCardButton(card, "查看授权请求");
  assert.deepEqual(h.calls.permissions, [run.id]);
  assert.deepEqual(h.calls.acceptRun, []);
  h.feed.runs = [{ ...run, revision: 4, events: [...run.events, { ...run.events[0]!, id: "c", kind: "permission_cleared" }] }];
  assert.doesNotMatch(collectText(h.rerender()), /需要授权|查看授权请求/);
});

test("missing evidence offers one versioned repair request without typing, even on double press", async () => {
  const run = makeReviewRun({ checkRuns: [] });
  const calls: unknown[] = [];
  const h = createHarness({ runs: [run], requestChanges: async (input) => {
    calls.push(input);
    return { ...run, revision: 4, requirementRevision: run.requirementRevision + 1, phase: "build", status: "running" };
  } });
  const card = h.renderCard("agent-main");
  pressCardButton(card, "帮我修好并检查");
  pressCardButton(card, "帮我修好并检查");
  assert.match(collectText(h.rerender()), /提交中/);
  await flushCardAction();
  assert.deepEqual(calls, [{ runId: run.id, expectedRevision: run.revision, feedback: factoryModel.reviewFixRequest(run) }]);
  assert.match((calls[0] as { feedback: string }).feedback, /补跑.*检查.*重新复核/);
  assert.deepEqual(h.calls.acceptRun, []);
});

test("ready preview keeps save and cleanup separate from viewing effects", () => {
  const h = readyPreviewCard();
  const card = h.rerender();
  assert.match(collectText(card), /打开预览.*反馈返工/s);
  assert.doesNotMatch(collectText(card), /丢弃/);
  pressCardButton(card, "打开预览");
  assert.deepEqual(h.calls.openExternalUrl, ["https://example.test/demo"]);
  assert.deepEqual(h.calls.acceptRun, []);
  pressCardButton(card, "验收（仅保留分支）");
  assert.deepEqual(h.calls.acceptRun, []);
  assert.match(collectText(h.rerender()), /确认保存并关闭预览/);
  pressCardButton(h.rerender(), "取消保存");
  assert.deepEqual(h.calls.acceptRun, []);
  assert.match(collectText(card), /改动只保存在本地.*当前预览会关闭.*验收（仅保留分支）/s);
});

function readyPreviewCard() {
  const run = makeReviewRun({
    worktreeIsolated: true,
    preview: { status: "ready", source: "local-host", url: "https://example.test/demo", note: null, updatedAt: checkedAt },
  });
  const h = createHarness({ runs: [run] });
  h.renderCard("agent-main");
  return h;
}

test("验收确认切到返工时退出确认，再次验收仍须确认", () => {
  const h = readyPreviewCard();
  pressCardButton(h.rerender(), "验收（仅保留分支）");
  assert.match(collectText(h.rerender()), /确认保存并关闭预览/);
  pressCardButton(h.rerender(), "反馈返工");
  const editing = h.rerender();
  assert.match(collectText(editing), /提交返工反馈/);
  assert.doesNotMatch(collectText(editing), /确认保存并关闭预览|取消保存/);
  pressCardButton(editing, "收起返工");
  pressCardButton(h.rerender(), "验收（仅保留分支）");
  assert.match(collectText(h.rerender()), /确认保存并关闭预览/);
  assert.deepEqual(h.calls.acceptRun, []);
});

test("返工切到验收确认时隐藏表单，取消验收后可重新打开原草稿", () => {
  const h = readyPreviewCard();
  const input = () => findAll(h.rerender(), node => node.type === "TextInput")[0];
  pressCardButton(h.rerender(), "反馈返工");
  (input()!.props.onChangeText as (text: string) => void)("保留这份反馈");
  pressCardButton(h.rerender(), "验收（仅保留分支）");
  const confirming = h.rerender();
  assert.match(collectText(confirming), /确认保存并关闭预览/);
  assert.doesNotMatch(collectText(confirming), /提交返工|收起返工/);
  assert.equal(input(), undefined);
  pressCardButton(confirming, "取消保存");
  pressCardButton(h.rerender(), "反馈返工");
  assert.equal(input()?.props.value, "保留这份反馈");
  assert.deepEqual(h.calls.acceptRun, []);
});

test("会话卡并行复核实时展示各条目复核中、已验收与未通过进度", () => {
  const plan = sharedFactory.FactoryPlanSchema.parse({
    summary: "三项并行复核",
    steps: ["实现三项"],
    acceptance: ["A", "B", "C"],
    items: [
      { id: "M1", criterion: "验证鉴权", state: "verified" },
      { id: "M2", criterion: "验证分页", state: "reviewing" },
      { id: "M3", criterion: "验证导出", state: "reviewing" },
    ],
  });
  const run = makeReviewRun({
    phase: "build",
    status: "running",
    activeSlot: "reviewer",
    activeAgentId: "rev-2",
    review: null,
    plan,
    reviewShards: [
      {
        id: "shard-1",
        executionId: "11111111-1111-4111-8111-111111111111",
        agentId: "rev-1",
        workspaceId: "ws-1",
        requirementRevision: 1,
        reworkRound: 0,
        itemIds: ["M1"],
        status: "approved",
        received: true,
        verdict: "approved",
        summary: "M1 通过",
        blockers: [],
        advisories: [],
        unverified: [],
        commitSha: "abc1234",
        startedAt: "2026-12-16T15:00:00.000Z",
        finishedAt: "2026-12-16T15:00:20.000Z",
        error: null,
      },
      {
        id: "shard-2",
        executionId: "22222222-2222-4222-8222-222222222222",
        agentId: "rev-2",
        workspaceId: "ws-1",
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
        startedAt: "2026-12-16T15:00:02.000Z",
        finishedAt: null,
        error: null,
      },
      {
        id: "shard-3",
        executionId: "33333333-3333-4333-8333-333333333333",
        agentId: "rev-3",
        workspaceId: "ws-1",
        requirementRevision: 1,
        reworkRound: 0,
        itemIds: ["M3"],
        status: "running",
        received: false,
        verdict: null,
        summary: null,
        blockers: [],
        advisories: [],
        unverified: [],
        commitSha: null,
        startedAt: "2026-12-16T15:00:03.000Z",
        finishedAt: null,
        error: null,
      },
    ],
  });
  const cardSummary = conversationModel.conversationCard(run);
  assert.equal(cardSummary.status, "并行复核 1/3");
  assert.match(cardSummary.detail, /并行独立复核中（已完成 1\/3，2 路进行中）/);

  const h = createHarness({ runs: [run] });
  const tree = h.renderCard("agent-main");
  const text = collectText(tree);
  assert.match(text, /正在并行复核（1\/3，2 路进行中）/);
  assert.match(text, /1\/3 · 2 复核中/);
  assert.match(text, /M2 · 复核中/);
  assert.match(text, /M3 · 复核中/);

  const withFailure = {
    ...run,
    revision: run.revision + 1,
    plan: {
      ...plan,
      items: [
        { id: "M1", criterion: "验证鉴权", state: "verified" as const },
        { id: "M2", criterion: "验证分页", state: "failed" as const, detail: "分页边界溢出" },
        { id: "M3", criterion: "验证导出", state: "reviewing" as const },
      ],
    },
  };
  h.feed.runs = [withFailure];
  const failedText = collectText(h.rerender());
  assert.match(failedText, /1\/3 · 1 未通过/);
  assert.match(failedText, /M2 · 未通过/);
  assert.match(failedText, /分页边界溢出/);
});
