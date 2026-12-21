import assert from "node:assert/strict";
import test from "node:test";
import type { PluginHostProps } from "@getpaseo/plugin/client";
import { registerLocalTs } from "./local-ts.mjs";

const loader = registerLocalTs();
const { compileTsx, createRenderer, collectText, findPressables } = await import("./tsx-renderer");
const layout = await import("../client/live-speed/layout");
const insights = await import("../shared/insights");
const preview = await import("../client/insights/preview");
const stats = await import("../shared/observatory-stats");
const view = await import("../shared/stats-view");
const text = await import("../shared/stats-text");
const { buildStatsSnapshot } = await import("../server/observatory-stats/stats-snapshot");
const token = await import("../shared/token-stats");
const speed = await import("../shared/live-speed");
const quota = await import("../shared/quota");
const ui = await import("../client/ui/tokens");
const format = await import("../client/live-speed/format");
const palette = await import("../client/live-speed/palette");
loader.deregister();

const light: PluginHostProps["theme"] = { colors: {
  surface0: "#FFFFFF", surface1: "#F8FAFC", surface2: "#E2E8F0", border: "#CBD5E1",
  foreground: "#172033", foregroundMuted: "#475569", accent: "#166534", accentForeground: "#FFFFFF",
  statusWarning: "#92400E", statusSuccess: "#166534", statusDanger: "#991B1B",
} };
const dark: PluginHostProps["theme"] = { colors: {
  surface0: "#0D0E11", surface1: "#14161B", surface2: "#1C1F28", border: "#23262E",
  foreground: "#F3F4F6", foregroundMuted: "#9BA1AE", accent: "#5E6AD2", accentForeground: "#FFFFFF",
  statusWarning: "#F59E0B", statusSuccess: "#10B981", statusDanger: "#EF4444",
} };

test("navigation keeps the legacy entry and fingerprint deep link", () => {
  assert.equal(layout.dashboardTab("insights"), "insights");
  assert.equal(layout.dashboardTab(undefined, "?tab=insights"), "insights");
  assert.equal(layout.dashboardTab("fingerprint", "?tab=insights"), "fingerprint");
  assert.equal(layout.dashboardTab(undefined, "?tab=unknown"), "tokens");
  assert.equal(layout.dashboardTab(undefined), "tokens");
  assert.equal(layout.dashboardTab("fingerprint"), "fingerprint");
  assert.deepEqual(layout.dashboardTabs.map(tab => tab.label), ["看板", "Token", "明细", "横评", "智能分析", "会话指纹"]);
});

for (const compact of [false, true]) test("renders execution and Token panels in " + (compact ? "compact dark" : "wide light"), () => {
  const renderer = createRenderer();
  const modules: Record<string, unknown> = {
    react: { ...renderer.react, memo: (component: unknown) => component, useEffect: () => {} },
    "react/jsx-runtime": renderer.reactRuntime,
    "react-native": { Platform: { OS: compact ? "ios" : "web" }, StyleSheet: { create: Object, hairlineWidth: 1 },
      View: "View", Text: "Text", Pressable: "Pressable" },
    "@getpaseo/plugin/client/ui": { Icon: "Icon", ScrollView: "ScrollView", Modal: Object.assign(() => null, { Content: "Content" }) },
    "../../shared/observatory-stats": stats, "../../shared/stats-view": view, "../../shared/stats-text": text,
    "../../shared/token-stats": token, "../../shared/live-speed": speed, "../../shared/quota": quota,
    "../live-speed/live-rate": { Ping: "Ping" }, "./live-rate": { Ping: "Ping" },
    "../ui/tokens": ui, "./tokens": ui, "./format": format, "./palette": palette,
  };
  function load(path: string) {
    const exports: Record<string, unknown> = {};
    compileTsx(new URL("../client/" + path + ".tsx", import.meta.url))(exports, name => {
      assert.ok(modules[name], name);
      return modules[name];
    });
    return exports;
  }
  for (const name of ["kit", "ui", "charts", "stats-common"]) {
    modules["../observatory/" + name] = modules["./" + name] = load("observatory/" + name);
  }
  modules["../../shared/insights"] = insights;
  modules["./preview"] = preview;
  modules["@getpaseo/plugin/client"] = {useRpc: () => () => assert.fail("preview called live RPC")};
  modules["@tanstack/react-query"] = {useQuery: () => ({})};
  Object.assign(modules["@getpaseo/plugin/client/ui"]!, {
    useToast: () => ({show() {}, error:assert.fail}), TextInput:"TextInput",
    Modal:Object.assign(({open,children}:{open:boolean;children:unknown}) => open ? children : null,{Content:"Content"}),
  });
  modules["./views"] = load("insights/views");
  const panel = load("insights/panel").InsightsPanel;
  let insightsTree = renderer.render(renderer.reactRuntime.jsx(panel,{theme:compact ? dark : light,wide:!compact,preview:true,host:"test",top() {}}));
  const press = (label:string) => {
    const button = findPressables(insightsTree,label)[0];
    assert.ok(button,label);
    (button.props.onPress as () => void)();
    insightsTree=renderer.rerender();
  };
  assert.match(collectText(insightsTree),/智能分析总览.*待处理问题.*跨 Agent 建议.*复制规则指令/);
  press("已采纳");
  press("交给 Agent");
  assert.match(collectText(insightsTree),/Mercury.*主管.*确认创建并发送/);
  assert.equal(findPressables(insightsTree,"确认创建并发送")[0].props.disabled,true);
  press("Mercury · web");
  press("主管");
  assert.equal(findPressables(insightsTree,"确认创建并发送")[0].props.disabled,false);
  press("确认创建并发送");
  press("证据 · 支付");
  assert.match(collectText(insightsTree),/置信度.*原始轨迹证据.*发给这个 Agent/s);
  press("已解决");
  assert.match(collectText(insightsTree),/支付重试.*?1\s+个问题 ·\s+0\s+未解决/);
  press("定位证据");
  assert.match(collectText(insightsTree),/引用位置.*打开原会话/);
  renderer.render(renderer.reactRuntime.jsx("View",{}));
  insightsTree = renderer.render(renderer.reactRuntime.jsx(panel,{theme:compact ? dark : light,wide:!compact,preview:true,host:"test",top() {}}));
  press("证据 · 支付");
  press("发给这个 Agent");
  assert.match(collectText(insightsTree),/确认发送/);
  renderer.render(renderer.reactRuntime.jsx("View",{}));
  insightsTree = renderer.render(renderer.reactRuntime.jsx(panel,{theme:compact ? dark : light,wide:!compact,preview:true,host:"test",top() {}}));
  press("空态");
  assert.match(collectText(insightsTree),/还没有分析报告/);
  assert.equal(findPressables(insightsTree,"生成建议")[0].props.disabled,true);
  press("新建分析");
  assert.match(collectText(insightsTree),/支付重试.*Paseo Profile.*Grok CLI.*开始分析/);
  press("支付重试");
  press("开始分析");
  assert.match(collectText(insightsTree),/排队.*取消/);
  press("取消");
  assert.match(collectText(insightsTree),/已取消/);
  press("分析设置");
  assert.match(collectText(insightsTree),/自动分析.*保存设置/);
  const now = Date.parse("2026-05-15T12:00Z");
  const stamp = new Date(now).toISOString();
  const metrics = { ...stats.emptyStatsMetrics(), turns: 2, completed: 2, toolCalls: 3, runMs: 1000, runSamples: 2 };
  const directory = ["model-a", "model-b", "model-c"].map((model, index) => ({
    id: model, createdAt: stamp, provider: ["codex", "claude", "gemini"][index], model, parentAgentId: null,
    projectKey: model, projectName: model, status: "idle", archivedAt: null, title: model, requiresAttention: false,
    attentionReason: null, pendingPermissions: 0, activeTurn: false, contextUsed: 100, contextMax: 1000, sessionId: null,
  }));
  const snapshot = buildStatsSnapshot({ now, range: "7d", utcOffsetMinutes: 0, directory, running: new Map(),
    hours: [{ ...metrics, hour: stamp }], attributions: directory.map(agent => ({ ...metrics, agentId: agent.id, hour: stamp, lastActiveAt: stamp })),
    toolHours: [{ hour: stamp, tools: [{ name: "shell", calls: 3, failures: 1, kind: "shell" }] }],
    records: [], directoryTruncated: false, observedSince: stamp, contentSince: stamp });
  let selected = "";
  const props = { theme: compact ? dark : light, compact, range: "7d", stats: snapshot,
    onRange: (value: string) => { selected = value; }, loading: false };
  const render = (component: unknown, extra = {}) => renderer.render(renderer.reactRuntime.jsx(component, { ...props, ...extra }));
  const board = render(load("observatory/stats-board").StatsBoard);
  assert.match(collectText(board), /年度活跃.*成长档案.*高光时刻.*活跃时段.*模型阵容/);
  for (const days of [30, 90, 7]) {
    (findPressables(board, days + " 天")[0].props.onPress as () => void)();
    assert.equal(selected, days + "d");
  }
  const detail = load("observatory/stats-breakdown").StatsBreakdown;
  for (const dimension of ["models", "providers", "vendors", "projects", "tools"]) {
    const tree = render(detail, { dimension });
    assert.match(collectText(tree), /模型.*厂商.*Harness.*项目.*工具/);
    if (dimension === "tools") assert.match(collectText(tree), /shell/);
  }
  const duel = render(load("observatory/stats-compare").StatsCompare);
  assert.match(collectText(duel), /能力雷达.*产出.*效率.*质量.*投入/);
  (findPressables(duel, "交换左右")[0].props.onPress as () => void)();
  assert.match(collectText(renderer.rerender()), /model-b.*model-a/);
  modules["../ui/primitives"] = load("ui/primitives");
  modules["./charts"] = load("live-speed/charts");
  const sections = load("live-speed/token-sections");
  const totals = { ...token.emptyTokenCounts(), output: 120, reasoning: 30, calls: 3 };
  const tokenStats = { totals, previous: totals, speed: { p50: 30, p90: 60 }, range: "7d", to: "2026-05-15",
    daily: [{ ...totals, day: "2026-05-15" }], paseoShare: 0.5 };
  assert.match(collectText(render(sections.HeroSummaryCard, { tokenStats })), /今日消耗 Token.*120.*tok\/s/);
  assert.match(collectText(render(sections.KpiTileGrid, { tokenStats, width: compact ? 350 : 1100 })), /含思考 30.*P50.*P90/);
  const sample = { id: "five_hour", label: "速率窗", usedPct: 55, summary: true, readingAt: Date.now(), resetsAt: Date.now() + 60000,
    span: [Date.now() - 60000, Date.now() + 60000], history: [{ at: Date.now(), pct: 55 }], tone: "ok", pace: 0.5, projectedDepleteAt: null, projectedPct: 80 };
  const account = { key: "one", source: "test", status: "available", providerId: "codex", windows: [sample, { ...sample, id: "detail", label: "细分", summary: false }] };
  const card = render(load("live-speed/quota-card").QuotaCard, { snapshot: { accounts: [account] } });
  assert.match(collectText(card), /速率窗.*80%/);
  assert.equal(collectText(card).includes("细分"), !compact);
});
