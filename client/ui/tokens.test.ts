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

const { createUiTokens, fieldStyle, alphaHex, isDarkSurface, popoverSize, statusInfoColor } = await import("./tokens");
const {
  DETACHED_COMPOSER_RELOAD_HINT,
  focusComposerWithFallback,
  getDeclarativeComposerPillApi,
  isDetachedComposerFocusError,
} = await import("./composer-pill-compat");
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
  assert.equal(statusInfoColor("#fff"), "#3B82F6");
  assert.equal(statusInfoColor("#090a0bff"), "#60A5FA");
  const greenAccentLight = createUiTokens({ colors: { ...colors, accent: "#0F766E" } });
  const greenAccentDark = createUiTokens({ colors: { ...colors, surface0: "#0D0E11", accent: "#0F766E" } });
  assert.equal(greenAccentLight.tones.info, "#0F766E");
  assert.equal(greenAccentDark.tones.info, "#0F766E");
  assert.equal(greenAccentLight.statusInfo, "#3B82F6");
  assert.equal(greenAccentLight.statusTones.info, "#3B82F6");
  assert.equal(greenAccentDark.statusInfo, "#60A5FA");
  assert.equal(greenAccentDark.statusTones.info, "#60A5FA");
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

test("declarative composer pill detection requires both host registration API and ComposerPill UI component", () => {
  const registered: string[] = [];
  const fakePill = () => null;
  const fakeClient = {
    prefix: "ok",
    addComposerPillItem(contribution: { id: string; title: string }) {
      registered.push(`${this.prefix}:${contribution.id}:${contribution.title}`);
      return () => {
        registered.push(`dispose:${contribution.id}`);
      };
    },
  };

  assert.equal(
    getDeclarativeComposerPillApi(fakeClient as never, {}),
    null,
  );
  assert.equal(
    getDeclarativeComposerPillApi({} as never, { ComposerPill: fakePill }),
    null,
  );

  const api = getDeclarativeComposerPillApi(fakeClient as never, { ComposerPill: fakePill });
  assert.ok(api !== null);
  assert.equal(api.ComposerPill, fakePill);
  const dispose = api.addComposerPillItem({
    id: "prompt-bookmarks",
    title: "提示词",
    Component: () => null,
  });
  dispose();
  assert.deepEqual(registered, ["ok:prompt-bookmarks:提示词", "dispose:prompt-bookmarks"]);
});

test("focusComposerWithFallback copies prompt and warns only on detached composer focus errors", async () => {
  assert.equal(
    isDetachedComposerFocusError(new Error("The composer input could not take focus.")),
    true,
  );
  assert.equal(
    isDetachedComposerFocusError(new Error("The composer did not come on screen.")),
    true,
  );
  assert.equal(
    isDetachedComposerFocusError(new Error("The agent is gone or archived.")),
    false,
  );
  assert.equal(isDetachedComposerFocusError("The composer input could not take focus."), false);

  const copied: string[] = [];
  const shown: Array<{ message: string; variant?: string }> = [];
  const errors: string[] = [];
  const toast = {
    show(message: string, options?: { variant?: string }) {
      shown.push({ message, variant: options?.variant });
    },
    error(message: string) {
      errors.push(message);
    },
  };

  const ok = await focusComposerWithFallback({
    composer: { focus: async () => undefined },
    fallbackText: "正常输入",
    toast,
    copy: async (text) => {
      copied.push(text);
    },
  });
  assert.equal(ok, true);
  assert.equal(copied.length, 0);
  assert.equal(shown.length, 0);
  assert.equal(errors.length, 0);

  const detachedCopied = await focusComposerWithFallback({
    composer: {
      focus: async () => {
        throw new Error("The composer input could not take focus.");
      },
    },
    fallbackText: "常用提示词内容",
    toast,
    copy: async (text) => {
      copied.push(text);
    },
  });
  assert.equal(detachedCopied, false);
  assert.deepEqual(copied, ["常用提示词内容"]);
  assert.equal(shown.length, 1);
  assert.equal(shown[0]?.variant, "warning");
  assert.deepEqual(errors, []);

  const detachedCopyFailed = await focusComposerWithFallback({
    composer: {
      focus: async () => {
        throw new Error("The composer did not come on screen.");
      },
    },
    fallbackText: "复制失败场景",
    toast,
    copy: async () => {
      throw new Error("clipboard denied");
    },
  });
  assert.equal(detachedCopyFailed, false);
  assert.deepEqual(errors, [DETACHED_COMPOSER_RELOAD_HINT]);

  const archived = await focusComposerWithFallback({
    composer: {
      focus: async () => {
        throw new Error("The agent is gone or archived.");
      },
    },
    fallbackText: "已归档会话",
    toast,
    copy: async (text) => {
      copied.push(text);
    },
  });
  assert.equal(archived, false);
  assert.deepEqual(copied, ["常用提示词内容"]);
  assert.equal(shown.length, 1);
  assert.equal(errors.length, 1);
});
