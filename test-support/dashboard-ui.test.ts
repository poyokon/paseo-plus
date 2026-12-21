import assert from "node:assert/strict";
import test from "node:test";
import type { PluginHostProps } from "@getpaseo/plugin/client";
import { registerLocalTs } from "./local-ts.mjs";

const loader = registerLocalTs();
const { compileTsx, createRenderer, collectText, findAll, findPressables } = await import("./tsx-renderer");
const layout = await import("../client/live-speed/layout");
const { previewThemes, sampleQuota } = await import("../client/observatory/preview");
const text = await import("../shared/stats-text");
const token = await import("../shared/token-stats");
const speed = await import("../shared/live-speed");
const quota = await import("../shared/quota");
const ui = await import("../client/ui/tokens");
const format = await import("../client/live-speed/format");
const palette = await import("../client/live-speed/palette");
loader.deregister();

test("dashboard keeps two capsules and resolves legacy dashboard links", () => {
  assert.deepEqual(layout.dashboardTabs, [
    { key: "tokens", label: "Token", icon: "Coins", colors: ["amber", "orange"] },
    { key: "fingerprint", label: "会话指纹", icon: "Fingerprint", colors: ["indigo", "blue"] },
  ]);
  for (const tab of ["board", "breakdown", "compare", "insights", "unknown", ""]) {
    assert.equal(layout.dashboardTab(tab), "tokens");
    assert.equal(layout.dashboardTab(undefined, `?tab=${tab}`), "tokens");
  }
  assert.equal(layout.dashboardTab(undefined), "tokens");
  assert.equal(layout.dashboardTab(undefined, "?tab=tokens"), "tokens");
  assert.equal(layout.dashboardTab(undefined, "?tab=fingerprint"), "fingerprint");
  assert.equal(layout.dashboardTab("fingerprint", "?tab=board"), "fingerprint");
  assert.equal(layout.dashboardTab("tokens", "?tab=fingerprint"), "tokens");
});

for (const compact of [false, true]) test("renders Token panels in " + (compact ? "compact dark" : "wide light"), () => {
  const renderer = createRenderer();
  const modules: Record<string, unknown> = {
    react: { ...renderer.react, memo: (component: unknown) => component, useEffect: () => {} },
    "react/jsx-runtime": renderer.reactRuntime,
    "react-native": { Platform: { OS: compact ? "ios" : "web" }, StyleSheet: { create: Object, hairlineWidth: 1 },
      View: "View", Text: "Text", Pressable: "Pressable" },
    "@getpaseo/plugin/client/ui": { Icon: "Icon", ScrollView: "ScrollView", Modal: Object.assign(() => null, { Content: "Content" }) },
    "../../shared/stats-text": text,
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
  for (const name of ["kit", "charts", "stats-common"]) {
    modules["../observatory/" + name] = modules["./" + name] = load("observatory/" + name);
  }
  const theme = previewThemes[compact ? "dark" : "light"];
  const render = (component: unknown, props: Record<string, unknown>) =>
    renderer.render(renderer.reactRuntime.jsx(component, { theme, compact, ...props }));

  let selected = "";
  const header = render((modules["./stats-common"] as Record<string, unknown>).StatsHeader, {
    range: "7d", onRange: (value: string) => { selected = value; }, loading: false,
    infoTitle: "Token 与速度统计口径", info: ["统计说明"],
  });
  for (const days of [30, 90, 7]) {
    (findPressables(header, days + " 天")[0].props.onPress as () => void)();
    assert.equal(selected, days + "d");
  }
  assert.equal(findPressables(header, "Token 与速度统计口径").length, 1);

  modules["../ui/primitives"] = load("ui/primitives");
  modules["./charts"] = load("live-speed/charts");
  const sections = load("live-speed/token-sections");
  const totals = { ...token.emptyTokenCounts(), output: 120, reasoning: 30, calls: 3 };
  const tokenStats = { totals, previous: totals, speed: { p50: 30, p90: 60 }, range: "7d", to: "2026-05-15",
    daily: [{ ...totals, day: "2026-05-15" }], paseoShare: 0.5 };
  const hero = render(sections.HeroSummaryCard, { tokenStats });
  assert.match(collectText(hero), /今日消耗 Token.*120.*tok\/s.*近 7 天.*日均.*中位速率.*Paseo 会话/);
  assert.match(JSON.stringify(hero), /linear-gradient\(125deg, #F59E0B, #EC4899, #8B5CF6\)/);
  assert.match(collectText(render(sections.KpiTileGrid, { tokenStats, width: compact ? 350 : 1100 })), /含思考 30.*P50.*P90/);

  const now = Date.now();
  const snapshot = sampleQuota(now);
  const { QuotaCard } = load("live-speed/quota-card");
  const card = render(QuotaCard, { snapshot });
  assert.match(collectText(card), /5 小时.*预计.*7 天.*重置时约 72%/);
  assert.equal(collectText(card).includes("模型 Beta"), !compact);
  assert.equal(findAll(card, node => node.props.accessibilityLabel === "已用 71%，节奏刻度 50%，超前于节奏").length, 1);
  assert.equal(findAll(card, node => JSON.stringify(node.props.style)?.includes('{"height":3}')).length, 1);

  const forecastDots = (tree: unknown) => findAll(tree, node => {
    const style = node.props.style as { width?: number; height?: number } | undefined;
    return style?.width === 2.5 && style.height === 2.5;
  });
  assert.ok(forecastDots(card).length > 0);
  const stale = render(QuotaCard, { snapshot: sampleQuota(now - 16 * 60_000) });
  assert.match(collectText(stale), /旧读数/);
  assert.doesNotMatch(collectText(stale), /预计|重置时约/);
  assert.equal(forecastDots(stale).length, 0);
});
