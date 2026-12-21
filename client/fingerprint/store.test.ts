import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { compileFunction } from "node:vm";
import { settingsRpc } from "@getpaseo/plugin";
import type { PluginClientContext } from "@getpaseo/plugin/client";
import React from "react";
import * as jsxRuntime from "react/jsx-runtime";
import ts from "typescript";
import type { FingerprintOverview, FingerprintTargetSummary, ProbeResult } from "../../shared/fingerprint";

const root = new URL("../../", import.meta.url).href;
const loader = registerHooks({
  resolve(specifier, context, next) {
    if (context.parentURL?.startsWith(root) && !context.parentURL.includes("/node_modules/")
      && specifier.startsWith(".") && !specifier.endsWith(".ts")) return next(specifier + ".ts", context);
    return next(specifier, context);
  },
});
const [storeModule, sharedModule, uptimeModule, timeModule] = await Promise.all([
  import("./store"),
  import("../../shared/fingerprint"),
  import("./uptime"),
  import("../observatory/local-time"),
]).finally(() => loader.deregister());
const { connectFingerprintStore, getFingerprintOverview } = storeModule;

function compileTsx(relativePath: string) {
  const { outputText } = ts.transpileModule(readFileSync(new URL(relativePath, import.meta.url), "utf8"), {
    fileName: relativePath,
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
  });
  return compileFunction(outputText, ["exports", "require"]) as (exports: Record<string, unknown>, require: (id: string) => unknown) => unknown;
}

const loadCompat = compileTsx("../ui/composer-pill-compat.ts");
const loadPills = compileTsx("./pills.tsx");
const loadSettings = compileTsx("./settings-screen.tsx");

function createPillsModule(withDeclarativeUi: boolean) {
  const uiModule = {
    ScrollView: () => null,
    copyText: async () => {},
    ...(withDeclarativeUi ? { ComposerPill: () => null } : {}),
  };
  const compatExports: Record<string, unknown> = {};
  loadCompat(compatExports, (id) => {
    if (id === "@getpaseo/plugin/client/ui") return uiModule;
    throw new Error(`Unexpected compat import: ${id}`);
  });
  const pillsExports: Record<string, unknown> = {};
  loadPills(pillsExports, (id) => {
    if (id === "react") return React;
    if (id === "react/jsx-runtime") return jsxRuntime;
    if (id === "@getpaseo/plugin") return { settingsRpc };
    if (id === "@getpaseo/plugin/client") return { useAgent: () => null };
    if (id === "@getpaseo/plugin/client/ui") return uiModule;
    if (id === "../../shared/fingerprint") return sharedModule;
    if (id === "../ui/composer-pill-compat") return compatExports;
    if (id === "./overview-tab") return {
      FingerprintTargetCard: () => null,
      fingerprintStatusLabels: { normal: "正常", warn: "单次偏离", drift: "确认偏离", uncalibrated: "未录基准", error: "探测失败", running: "探测中" },
    };
    if (id === "./store") return storeModule;
    throw new Error(`Unexpected pills import: ${id}`);
  });
  return pillsExports as { mountFingerprintPills: (client: PluginClientContext) => () => void };
}

test("subscription retries rejected readiness and closes with exponential backoff", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const attempts: { event: (value: FingerprintOverview) => void; close: () => void; released: boolean }[] = [];
  const client = {
    subscribe(_contract: unknown, _input: unknown, event: (value: FingerprintOverview) => void, options: { onClosed: () => void }) {
      const attempt = { event, close: options.onClosed, released: false };
      attempts.push(attempt);
      return {
        ready: attempts.length === 1 ? Promise.reject(new Error("plugin reloaded")) : Promise.resolve(),
        release: async () => { attempt.released = true; },
      };
    },
  } as Pick<PluginClientContext, "subscribe">;
  const stop = connectFingerprintStore(client);
  t.after(stop);
  await setImmediate();
  assert.equal(attempts[0].released, true);
  t.mock.timers.tick(499);
  assert.equal(attempts.length, 1);
  t.mock.timers.tick(1);
  assert.equal(attempts.length, 2);
  attempts[1].close();
  t.mock.timers.tick(999);
  assert.equal(attempts.length, 2);
  t.mock.timers.tick(1);
  attempts[2].event({ items: [] });
  assert.deepEqual(getFingerprintOverview(), { items: [] });
  attempts[2].close();
  t.mock.timers.tick(500);
  assert.equal(attempts.length, 4);
  stop();
  assert.equal(attempts[3].released, true);
  attempts[3].event({ items: [] });
  t.mock.timers.tick(30_000);
  assert.equal(attempts.length, 4);
  assert.equal(getFingerprintOverview(), null);
});

test("mountFingerprintPills uses declarative addComposerPillItem without listing agents", async (t) => {
  const { mountFingerprintPills } = createPillsModule(true);
  let registered = 0;
  let removed = 0;
  let listCalls = 0;
  let eventReleased = false;
  const client = {
    addComposerPillItem() {
      registered++;
      return () => { removed++; };
    },
    async rpc() {
      return { status: "ready", values: sharedModule.DEFAULT_FINGERPRINT_SETTINGS };
    },
    paseo: {
      observeEvents() {
        return {
          ready: Promise.resolve(),
          subscribe: () => () => {},
          release: async () => { eventReleased = true; },
        };
      },
      agents: {
        async list() {
          listCalls++;
          throw new Error("should not be called");
        },
      },
    },
  } as unknown as PluginClientContext;
  const unmount = mountFingerprintPills(client);
  t.after(unmount);
  await setImmediate();
  assert.equal(registered, 1);
  assert.equal(listCalls, 0);
  unmount();
  assert.equal(removed, 1);
  assert.equal(eventReleased, true);
});

test("legacy mountFingerprintPills requests page limit 200, keeps stable Popover Content, and retries settings", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { mountFingerprintPills } = createPillsModule(false);
  let emitOverview: ((value: FingerprintOverview) => void) | undefined;
  const stopStore = connectFingerprintStore({
    subscribe(_contract: unknown, _input: unknown, onEvent: (value: FingerprintOverview) => void) {
      emitOverview = onEvent;
      return { ready: Promise.resolve(), release: async () => {} };
    },
  } as Pick<PluginClientContext, "subscribe">);
  t.after(stopStore);

  let rpcCalls = 0;
  let listArgs: unknown;
  let emitAgentUpdate: ((message: unknown) => void) | undefined;
  const updates: Array<{ behavior?: { Content?: unknown }; label?: string }> = [];
  let initialContent: unknown;
  const agent = { id: "ag-1", provider: "codex", workspaceId: "ws-1", model: "big", thinkingOptionId: "low" };
  const client = {
    async rpc() {
      rpcCalls++;
      if (rpcCalls === 1) throw new Error("transient");
      return { status: "ready", values: { ...sharedModule.DEFAULT_FINGERPRINT_SETTINGS, pillMode: "always" } };
    },
    addComposerPill(spec: { button: { behavior?: { Content?: unknown } } }) {
      initialContent = spec.button.behavior?.Content;
      return {
        update(patch: { behavior?: { Content?: unknown }; label?: string }) { updates.push(patch); },
        remove() {},
      };
    },
    paseo: {
      observeEvents() {
        return {
          ready: Promise.resolve(),
          subscribe: () => () => {},
          release: async () => {},
        };
      },
      agents: {
        async list(args: unknown) {
          listArgs = args;
          return {
            entries: [{ agent }],
            subscription: {
              ready: Promise.resolve(),
              subscribe(handlers: { update: (message: unknown) => void }) {
                emitAgentUpdate = handlers.update;
                return () => {};
              },
              release: async () => {},
            },
          };
        },
      },
    },
  } as unknown as PluginClientContext;

  emitOverview?.({
    items: [{
      target: sharedModule.targetSchema.parse({ backend: "codex-cli", model: "big", effort: "low" }),
      status: "normal",
      baselineCount: 5,
      threshold: 0.02,
      history: [],
    }],
  });

  const unmount = mountFingerprintPills(client);
  t.after(unmount);
  await setImmediate();
  assert.deepEqual((listArgs as { page?: unknown })?.page, { limit: 200 });
  assert.equal(rpcCalls, 1);
  assert.equal(initialContent, undefined);

  t.mock.timers.tick(500);
  await setImmediate();
  assert.equal(rpcCalls, 2);
  assert.equal(typeof initialContent, "function");

  emitAgentUpdate?.({ type: "agent_update", payload: { kind: "upsert", agent: { ...agent, status: "running" } } });
  assert.equal(updates.length >= 1, true);
  assert.equal(updates.at(-1)?.behavior?.Content, initialContent);
});

test("settings helpers pick the next unused catalog model and clamp effort", () => {
  const settingsExports: Record<string, unknown> = {};
  loadSettings(settingsExports, (id) => {
    if (id === "react") return React;
    if (id === "react/jsx-runtime") return jsxRuntime;
    if (id === "react-native") return { TextInput: () => null, View: () => null };
    if (id === "@tanstack/react-query") return { useQuery: () => ({}) };
    if (id === "@getpaseo/plugin/client") return { usePaseo: () => ({}), useSettings: () => ({}) };
    if (id === "@getpaseo/plugin/client/ui") return {};
    if (id === "../../shared/fingerprint") return sharedModule;
    if (id === "../../shared/next-prompt") return { NextPromptBackendSchema: { options: ["antigravity-cli", "codex-cli", "openai-compatible"] } };
    if (id === "../ui/primitives" || id === "../ui/settings-page") return {};
    throw new Error(`Unexpected settings import: ${id}`);
  });
  const { pickNextTarget, supportedEffortsFor, resolveEffortFor } = settingsExports as {
    pickNextTarget: (catalog: unknown, existing: unknown[]) => { backend: string; model: string; effort: string };
    supportedEffortsFor: (model: unknown) => string[];
    resolveEffortFor: (model: unknown, current: string) => string;
  };
  const catalog = {
    antigravity: [
      { id: "m-b", isDefault: false, thinkingOptions: [{ id: "high" }, { id: "xhigh" }] },
      { id: "m-a", isDefault: true, thinkingOptions: [{ id: "low" }, { id: "medium" }] },
    ],
    codex: [{ id: "c-1", isDefault: true }],
  };
  assert.deepEqual(supportedEffortsFor(catalog.antigravity[0]), ["high"]);
  assert.equal(resolveEffortFor(catalog.antigravity[0], "low"), "high");
  const first = pickNextTarget(catalog, []);
  assert.equal(first.backend, "antigravity-cli");
  assert.equal(first.model, "m-a");
  assert.equal(first.effort, "low");
  const second = pickNextTarget(catalog, [first]);
  assert.equal(second.model, "m-b");
  assert.equal(second.effort, "high");
  const third = pickNextTarget(catalog, [first, second]);
  assert.equal(third.backend, "codex-cli");
  assert.equal(third.model, "c-1");
});

test("probe stamps follow the device across midnight, DST and unsupported Intl zones", () => {
  const { localTime, addDays } = timeModule;
  const before = process.env.TZ;
  const at = Date.parse("2026-12-20T16:06:12Z");
  try {
    process.env.TZ = "Asia/Singapore";
    assert.equal(uptimeModule.formatProbeTime(at), "12/21 00:06");
    assert.equal(localTime(at, "detail"), "12/21 00:06:12");
    assert.equal(localTime(at, "detail", "Invalid/Zone"), "12/21 00:06:12");
    assert.equal(localTime(at, "date"), "2026/12/21");
    process.env.TZ = "America/New_York";
    assert.equal(uptimeModule.formatProbeTime(at), "12/20 11:06");
    assert.equal(localTime("2026-03-08T06:59:00Z"), "03/08 01:59");
    assert.equal(localTime("2026-03-08T07:00:00Z"), "03/08 03:00");
    assert.equal(addDays("2026-03-08", 1), "2026-03-09");
    assert.equal(localTime(Number.NaN), "—");
  } finally {
    if (before === undefined) delete process.env.TZ;
    else process.env.TZ = before;
  }
});

test("uptime helpers pad slots oldest-first, compute rates, and summarize enabled targets", () => {
  const { buildUptimeSlots, computeUptimeRate, formatUptimeRate, statusTone, summarizeOverview } = uptimeModule;
  const makeResult = (status: ProbeResult["status"], at: number): ProbeResult => ({
    status, at, distance: null, closestTarget: null, error: status === "error" ? "backend" : null,
  });
  const history = [
    makeResult("normal", 300),
    makeResult("error", 200),
    makeResult("warn", 100),
  ];
  const padded = buildUptimeSlots(history, 5);
  assert.equal(padded.length, 5);
  assert.deepEqual(padded.map((slot) => slot?.at ?? null), [null, null, 100, 200, 300]);
  assert.deepEqual(buildUptimeSlots(history, 2).map((slot) => slot?.at ?? null), [200, 300]);
  assert.deepEqual(buildUptimeSlots(history, 0), []);

  assert.equal(computeUptimeRate([], 48), null);
  assert.equal(formatUptimeRate(null), "—");
  assert.equal(computeUptimeRate(history, 48), 33.3);
  assert.equal(formatUptimeRate(33.3), "33.3%");
  assert.equal(computeUptimeRate(history, 2), 50);
  assert.equal(formatUptimeRate(50), "50%");

  assert.equal(statusTone("normal"), "success");
  assert.equal(statusTone("warn"), "warning");
  assert.equal(statusTone("drift"), "danger");
  assert.equal(statusTone("running"), "info");
  assert.equal(statusTone("error"), "muted");
  assert.equal(statusTone("uncalibrated"), "muted");

  const makeItem = (
    model: string,
    status: FingerprintTargetSummary["status"],
    itemHistory: ProbeResult[],
    enabled = true,
  ): FingerprintTargetSummary => ({
    target: { backend: "codex-cli", model, effort: "low", enabled, sessionProvider: "" },
    status,
    baselineCount: status === "uncalibrated" ? 0 : 5,
    threshold: status === "uncalibrated" ? null : 0.8,
    history: itemHistory,
  });

  assert.equal(summarizeOverview([]).tone, "muted");
  assert.equal(summarizeOverview([makeItem("off", "drift", [makeResult("drift", 1)], false)]).activeCount, 0);

  const allOk = summarizeOverview([
    makeItem("a", "normal", [makeResult("normal", 10)]),
    makeItem("b", "normal", [makeResult("normal", 20)]),
    makeItem("off", "drift", [makeResult("drift", 30)], false),
  ]);
  assert.equal(allOk.tone, "success");
  assert.equal(allOk.title, "全部正常");
  assert.equal(allOk.uptimeRate, 100);
  assert.equal(allOk.normalCount, 2);
  assert.equal(allOk.activeCount, 2);
  assert.equal(allOk.latestAt, 20);
  assert.equal(allOk.sampleCount, 2);
  const partial = summarizeOverview([makeItem("new", "uncalibrated", []),
    makeItem("failed", "error", [makeResult("error", 1)]), makeItem("running", "running", [])]);
  assert.equal(partial.errorCount, 1);
  assert.equal(partial.uncalibratedCount, 1);
  assert.equal(partial.calibratedCount, 2);

  const withDrift = summarizeOverview([
    makeItem("a", "warn", [makeResult("warn", 10)]),
    makeItem("b", "drift", [makeResult("drift", 20)]),
  ]);
  assert.equal(withDrift.tone, "danger");
  assert.match(withDrift.title, /1 个目标确认偏离/);
});

test("fingerprint defaults disable unattended polling and v1 migration preserves configured targets", () => {
  assert.equal(sharedModule.DEFAULT_FINGERPRINT_SETTINGS.enabled, false);
  assert.equal(sharedModule.DEFAULT_FINGERPRINT_SETTINGS.intervalMinutes, 120);
  assert.equal(sharedModule.fingerprintSettings.version, 2);

  const migrated = sharedModule.fingerprintSettingsSchema.parse(
    sharedModule.fingerprintSettings.migrate?.({
      enabled: true,
      intervalMinutes: 30,
      targets: [{ backend: "antigravity-cli", model: "gemini-4-carbon", effort: "low", enabled: true, sessionProvider: "" }],
      pillMode: "always",
    }, 1),
  );
  assert.equal(migrated.enabled, false);
  assert.equal(migrated.intervalMinutes, 120);
  assert.equal(migrated.targets.length, 1);
  assert.equal(migrated.targets[0]?.model, "gemini-4-carbon");
  assert.equal(migrated.pillMode, "always");
});
