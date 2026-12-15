import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";

const sourceDir = new URL("../../", import.meta.url).href;
const loader = registerHooks({
  resolve(specifier, context, next) {
    if (
      context.parentURL?.startsWith(sourceDir) &&
      !context.parentURL.includes("/node_modules/") &&
      specifier.startsWith(".") &&
      !specifier.endsWith(".ts")
    ) {
      return next(specifier + ".ts", context);
    }
    return next(specifier, context);
  },
});

const { createUiTokens, fieldStyle, alphaHex, isDarkSurface, popoverSize } = await import("./tokens");
const { dashboardLayout } = await import("../live-speed/layout");
const { createLiveSpeedPalette } = await import("../live-speed/palette");
const { quotaSummary } = await import("../live-speed/quota-summary");
loader.deregister();

const colors = {
  surface0: "#fff", surface1: "#eee", surface2: "#ddd", foreground: "#111", foregroundMuted: "#444",
  accent: "#248", accentForeground: "#fff", border: "#bbb",
  statusSuccess: "#063", statusWarning: "#750", statusDanger: "#a24",
};

test("host colors are preserved and shared semantic surfaces adapt to dark mode", () => {
  const light = createUiTokens({ colors });
  const dark = createUiTokens({ colors: { ...colors, surface0: "#090a0bff" } });
  assert.equal(light.dark, false);
  assert.equal(dark.dark, true);
  assert.equal(light.accentSoft, "#2244881a");
  assert.equal(dark.accentSoft, "#2244882e");
  assert.equal(dark.tones.danger, colors.statusDanger);
  assert.equal(light.muted, colors.foregroundMuted);
  assert.equal(fieldStyle({ colors }).backgroundColor, colors.surface0);
  assert.deepEqual(Object.values(light.font), [12, 14, 16, 20, 28]);
  assert.deepEqual(Object.values(light.space), [4, 8, 12, 16, 24, 32]);
  assert.deepEqual(Object.values(light.radius), [6, 8, 12]);
  assert.deepEqual(Object.values(light.stroke), [0, 1]);
  const chart = createLiveSpeedPalette({ colors });
  assert.equal(chart.accent, light.accent);
  assert.equal(new Set(Object.values(chart.tokens)).size, 4);
});

test("alpha clamps and unsupported colors fall back to host surfaces", () => {
  assert.equal(alphaHex("#12345670", -1), "#12345600");
  assert.equal(alphaHex("#abc", 2), "#aabbccff");
  assert.equal(alphaHex("#abc", NaN), "#abc");
  assert.equal(isDarkSurface("#000"), true);
  for (const color of ["", "rgb(1, 2, 3)", "#ffffff-invalid", "#12345"]) {
    assert.equal(alphaHex(color, 0.5), color);
    const t = createUiTokens({ colors: { ...colors, accent: color } });
    assert.equal(t.accentSoft, colors.surface2);
  }
});

test("layout follows measured content width and respects compact host overrides", () => {
  for (const width of [0, 320, 390, 559, 560, 768, 899, 900, 1024, 1440]) {
    assert.deepEqual(dashboardLayout(width, false), { compact: width < 560, wide: width >= 900 });
    assert.deepEqual(dashboardLayout(width, true), { compact: true, wide: false });
  }
  assert.equal(popoverSize(true).width, "100%");
  assert.equal(popoverSize(false).width, 420);
});

test("quota summary counts risk per account and distinguishes missing usage from zero", () => {
  const unknown = { usedPct: null, resetsAt: 10, projectedDepleteAt: null };
  assert.deepEqual(quotaSummary([{ status: "error", windows: [unknown] }]),
    { highest: null, unavailable: 1, atRisk: 0 });
  assert.deepEqual(quotaSummary([{ status: "available", windows: [{ ...unknown, usedPct: 0 }] }]),
    { highest: 0, unavailable: 0, atRisk: 0 });
  assert.deepEqual(quotaSummary([
    { status: "available", windows: [{ ...unknown, usedPct: 90 }, { ...unknown, usedPct: 98 }] },
    { status: "available", windows: [{ ...unknown, usedPct: 42, projectedDepleteAt: 9 }] },
    { status: "unavailable", windows: [] },
  ]), { highest: 98, unavailable: 1, atRisk: 2 });
});
