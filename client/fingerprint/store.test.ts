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
const [storeModule, sharedModule, uptimeModule, timeModule, tsxRenderer, uiTokens, statsText, statsView, observatoryStats] = await Promise.all([
  import("./store"),
  import("../../shared/fingerprint"),
  import("./uptime"),
  import("../observatory/local-time"),
  import("../../test-support/tsx-renderer"),
  import("../ui/tokens"),
  import("../../shared/stats-text"),
  import("../../shared/stats-view"),
  import("../../shared/observatory-stats"),
]).finally(() => loader.deregister());
const {
  connectFingerprintStore,
  fingerprintHosts,
  getFingerprintClientStore,
  getFingerprintOverview,
  withFingerprintStore,
} = storeModule;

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

  let rpcCalls = 0;
  let listArgs: unknown;
  let emitAgentUpdate: ((message: unknown) => void) | undefined;
  const updates: Array<{ behavior?: { Content?: unknown }; label?: string }> = [];
  let initialContent: unknown;
  const agent = { id: "ag-1", provider: "codex", workspaceId: "ws-1", model: "big", thinkingOptionId: "low" };
  const client = {
    subscribe(_contract: unknown, _input: unknown, onEvent: (value: FingerprintOverview) => void) {
      emitOverview = onEvent;
      return { ready: Promise.resolve(), release: async () => {} };
    },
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

  const stopStore = connectFingerprintStore(client);
  t.after(stopStore);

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

function makeTargetItem(
  model: string,
  status: FingerprintTargetSummary["status"] = "normal",
  baselineCount = 5,
): FingerprintTargetSummary {
  return {
    target: sharedModule.targetSchema.parse({ backend: "codex-cli", model, effort: "low" }),
    status,
    baselineCount,
    threshold: baselineCount > 0 ? 0.05 : null,
    history: baselineCount > 0
      ? [{ status: status === "drift" ? "drift" : "normal", at: 1_700_000_000_000, distance: 0.01, closestTarget: null, error: null }]
      : [],
  };
}

function createHostClient(hostId: string, label: string, options?: { failFirstHostList?: boolean }) {
  let emitOverview: ((value: FingerprintOverview) => void) | undefined;
  let released = false;
  let hostListCalls = 0;
  const rpcCalls: unknown[] = [];
  const client = {
    subscribe(_contract: unknown, _input: unknown, onEvent: (value: FingerprintOverview) => void) {
      emitOverview = onEvent;
      return {
        ready: Promise.resolve(),
        release: async () => { released = true; },
      };
    },
    async rpc(contract: unknown, input: unknown) {
      if (contract === sharedModule.runFingerprintRpc) {
        rpcCalls.push(input);
        return { started: 1 };
      }
      return { status: "ready", values: { ...sharedModule.DEFAULT_FINGERPRINT_SETTINGS, pillMode: "always" } };
    },
    paseo: {
      hosts: {
        async list() {
          hostListCalls++;
          if (options?.failFirstHostList && hostListCalls === 1) {
            throw new Error("transient host list failure");
          }
          return { self: { serverId: hostId, label }, hosts: [] };
        },
      },
      observeEvents() {
        return {
          ready: Promise.resolve(),
          subscribe: () => () => {},
          release: async () => {},
        };
      },
    },
  } as unknown as PluginClientContext;
  return {
    client,
    rpcCalls,
    emit(overview: FingerprintOverview) { emitOverview?.(overview); },
    isReleased: () => released,
    hostListCalls: () => hostListCalls,
  };
}

test("multi-host fingerprint stores stay isolated on Symbol.for registry and disposing one host preserves others", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const registryKey = Symbol.for("paseo-plus.fingerprint-hosts.v1");
  assert.equal((globalThis as Record<symbol, unknown>)[registryKey], fingerprintHosts);

  const hostA = createHostClient("host-a", "开发机 A", { failFirstHostList: true });
  const hostB = createHostClient("host-b", "开发机 B");

  const stopA = connectFingerprintStore(hostA.client);
  const stopB = connectFingerprintStore(hostB.client);
  t.after(() => { stopA(); stopB(); });

  const overviewA: FingerprintOverview = { items: [makeTargetItem("model-a", "drift")] };
  const overviewB: FingerprintOverview = { items: [makeTargetItem("model-b", "normal")] };

  // Emit before host-a finishes hosts.list() retry -> per-client store works immediately
  hostA.emit(overviewA);
  assert.deepEqual(getFingerprintClientStore(hostA.client).read(), overviewA);
  assert.equal(getFingerprintClientStore(hostB.client).read(), null);

  await setImmediate();
  // host-b resolved on first attempt, host-a needs backoff tick
  hostB.emit(overviewB);
  assert.deepEqual(getFingerprintOverview("host-b"), overviewB);
  assert.equal(fingerprintHosts.read().has("host-b"), true);
  assert.equal(fingerprintHosts.read().has("host-a"), false);

  t.mock.timers.tick(500);
  await setImmediate();
  assert.equal(hostA.hostListCalls(), 2);
  assert.deepEqual(getFingerprintOverview("host-a"), overviewA);
  assert.deepEqual(getFingerprintOverview("host-b"), overviewB);
  assert.equal(fingerprintHosts.read().get("host-a")?.label, "开发机 A");
  assert.equal(fingerprintHosts.read().get("host-b")?.label, "开发机 B");

  // RPC routing via registry goes to the matching host client
  await fingerprintHosts.read().get("host-a")?.run({ action: "all" });
  await fingerprintHosts.read().get("host-b")?.run({ action: "probe", key: "k-b" });
  assert.deepEqual(hostA.rpcCalls, [{ action: "all" }]);
  assert.deepEqual(hostB.rpcCalls, [{ action: "probe", key: "k-b" }]);

  // Disposing host-a removes only host-a and does not clear host-b
  stopA();
  assert.equal(hostA.isReleased(), true);
  assert.equal(fingerprintHosts.read().has("host-a"), false);
  assert.equal(getFingerprintOverview("host-a"), null);
  assert.equal(getFingerprintOverview(hostA.client), null);
  assert.deepEqual(getFingerprintOverview("host-b"), overviewB);
  assert.deepEqual(getFingerprintOverview(hostB.client), overviewB);

  // Late event on disposed host-a must be ignored
  hostA.emit({ items: [makeTargetItem("stale-a")] });
  assert.equal(getFingerprintOverview("host-a"), null);
  assert.deepEqual(getFingerprintOverview("host-b"), overviewB);
});

test("legacy mountFingerprintPills isolates two hosts even with identical agentId and model", async (t) => {
  const { mountFingerprintPills } = createPillsModule(false);
  const sharedAgent = { id: "same-agent", provider: "codex", workspaceId: "ws-1", model: "gpt-5", thinkingOptionId: "low" };

  function makeLegacyHost(hostId: string) {
    const base = createHostClient(hostId, hostId);
    const pills = new Map<string, { label?: string }>();
    const client = {
      ...base.client,
      addComposerPill(spec: { agentId: string; button: { label?: string } }) {
        pills.set(spec.agentId, spec.button);
        return {
          update(patch: { label?: string }) { pills.set(spec.agentId, patch); },
          remove() { pills.delete(spec.agentId); },
        };
      },
      paseo: {
        ...base.client.paseo,
        agents: {
          async list() {
            return {
              entries: [{ agent: sharedAgent }],
              subscription: {
                ready: Promise.resolve(),
                subscribe: () => () => {},
                release: async () => {},
              },
            };
          },
        },
      },
    } as unknown as PluginClientContext;
    return { ...base, client, pills };
  }

  const hostA = makeLegacyHost("host-a");
  const hostB = makeLegacyHost("host-b");
  const stopStoreA = connectFingerprintStore(hostA.client);
  const stopStoreB = connectFingerprintStore(hostB.client);
  const unmountA = mountFingerprintPills(hostA.client);
  const unmountB = mountFingerprintPills(hostB.client);
  t.after(() => { unmountA(); unmountB(); stopStoreA(); stopStoreB(); });

  await setImmediate();
  hostA.emit({ items: [makeTargetItem("gpt-5", "drift")] });
  hostB.emit({ items: [makeTargetItem("gpt-5", "normal")] });

  assert.equal(hostA.pills.get("same-agent")?.label, "确认偏离");
  assert.equal(hostB.pills.get("same-agent")?.label, "正常");

  // Disconnecting hostA clears hostA's pill while hostB stays intact
  stopStoreA();
  assert.equal(hostA.pills.has("same-agent"), false);
  assert.equal(hostB.pills.get("same-agent")?.label, "正常");
});

test("FingerprintOverviewTab supports hostId=all aggregation, per-host RPC routing, and single-host isolation", async (t) => {
  const { createRenderer, collectText, findPressables } = tsxRenderer;
  const renderer = createRenderer();
  const fallbackRpcCalls: unknown[] = [];
  const toastErrors: string[] = [];

  const contextStack = new Map<symbol, unknown[]>();
  const createContext = <T,>(defaultValue: T) => {
    const id = Symbol("ctx");
    const Provider = ({ value, children }: { value: T; children?: unknown }) => {
      const Push = () => {
        const stack = contextStack.get(id) ?? [];
        stack.push(value);
        contextStack.set(id, stack);
        return null;
      };
      const Pop = () => {
        contextStack.get(id)?.pop();
        return null;
      };
      return [
        renderer.reactRuntime.jsx(Push, {}),
        children,
        renderer.reactRuntime.jsx(Pop, {}),
      ];
    };
    return { id, defaultValue, Provider };
  };
  const useContext = <T,>(ctx: { id: symbol; defaultValue: T }): T => {
    const stack = contextStack.get(ctx.id);
    return stack && stack.length > 0 ? (stack[stack.length - 1] as T) : ctx.defaultValue;
  };
  const createElement = (type: unknown, props: Record<string, unknown> | null, ...children: unknown[]) =>
    renderer.reactRuntime.jsx(type, {
      ...(props ?? {}),
      ...(children.length === 1 ? { children: children[0] } : children.length > 1 ? { children } : {}),
    });

  const modules: Record<string, unknown> = {
    react: { ...renderer.react, createContext, useContext, createElement, memo: (c: unknown) => c, useEffect: () => {} },
    "react/jsx-runtime": renderer.reactRuntime,
    "react-native": {
      Platform: { OS: "web" },
      StyleSheet: { create: Object, hairlineWidth: 1 },
      View: "View",
      Text: "Text",
      Pressable: "Pressable",
    },
    "@getpaseo/plugin/client": {
      useRpc: () => async (input: unknown) => {
        fallbackRpcCalls.push(input);
        return { started: 1 };
      },
      useAgent: () => ({ id: "ag-1", provider: "codex", model: "model-b", thinkingOptionId: "low" }),
    },
    "@getpaseo/plugin/client/ui": {
      Icon: "Icon",
      ScrollView: "ScrollView",
      useToast: () => ({ show() {}, error(msg: string) { toastErrors.push(msg); } }),
    },
    "../../shared/fingerprint": sharedModule,
    "../../shared/stats-text": statsText,
    "../../shared/stats-view": statsView,
    "../../shared/observatory-stats": observatoryStats,
    "../observatory/local-time": timeModule,
    "./local-time": timeModule,
    "../ui/tokens": uiTokens,
    "./uptime": uptimeModule,
  };

  const loadLocal = (rel: string) => {
    const exports: Record<string, unknown> = {};
    compileTsx(rel)(exports, (id) => {
      assert.ok(modules[id], `Missing mock module: ${id}`);
      return modules[id];
    });
    return exports;
  };
  // Compiling ./store.ts with renderer.react also verifies cross-bundle Symbol.for registry sharing!
  const renderedStore = loadLocal("./store.ts") as typeof storeModule;
  modules["./store"] = renderedStore;
  for (const name of ["kit", "ui", "charts", "stats-common"]) {
    modules["../observatory/" + name] = modules["./" + name] = loadLocal(`../observatory/${name}.tsx`);
  }
  const overviewTabExports = loadLocal("./overview-tab.tsx");
  const { FingerprintOverviewTab } = overviewTabExports as {
    FingerprintOverviewTab: React.ComponentType<{
      theme: unknown;
      hostId?: string | "all";
      hostLabels?: Readonly<Record<string, string>>;
    }>;
  };
  modules["./overview-tab"] = overviewTabExports;
  const { FingerprintAgentPanel } = loadLocal("./panel.tsx") as {
    FingerprintAgentPanel: React.ComponentType<{
      host: { id: string; label: string };
      theme: unknown;
      params: { agentId: string };
    }>;
  };

  const theme = {
    colors: {
      surface0: "#FFFFFF", surface1: "#F8FAFC", surface2: "#E2E8F0", border: "#CBD5E1",
      foreground: "#172033", foregroundMuted: "#475569", accent: "#166534", accentForeground: "#FFFFFF",
      statusWarning: "#92400E", statusSuccess: "#166534", statusDanger: "#991B1B",
    },
  };

  const hostA = createHostClient("host-a-111", "研发主机");
  const hostB = createHostClient("host-b-222", "研发主机");
  const stopA = connectFingerprintStore(hostA.client);
  const stopB = connectFingerprintStore(hostB.client);
  t.after(() => { stopA(); stopB(); });
  await setImmediate();

  const itemA = makeTargetItem("model-a", "drift");
  const itemB = makeTargetItem("model-b", "normal");
  hostA.emit({ items: [itemA] });
  hostB.emit({ items: [itemB] });

  // 1. All-hosts view aggregates both hosts, disambiguates duplicate labels, and routes RPC per host
  const allTree = renderer.render(
    renderer.reactRuntime.jsx(FingerprintOverviewTab, { theme, hostId: "all" }),
  );
  const allText = collectText(allTree);
  assert.match(allText, /model-a/);
  assert.match(allText, /model-b/);
  assert.match(allText, /研发主机 \(host-a\)/);
  assert.match(allText, /研发主机 \(host-b\)/);

  const probeButtons = findPressables(allTree, "立即探测");
  assert.equal(probeButtons.length, 2);
  await (probeButtons[0].props.onPress as () => Promise<void>)();
  await (probeButtons[1].props.onPress as () => Promise<void>)();
  assert.deepEqual(hostA.rpcCalls, [{ action: "probe", key: sharedModule.targetKey(itemA.target) }]);
  assert.deepEqual(hostB.rpcCalls, [{ action: "probe", key: sharedModule.targetKey(itemB.target) }]);
  assert.deepEqual(fallbackRpcCalls, []);

  // Run-all in "all" mode dispatches to both hosts
  const runAllBtn = findPressables(allTree, "全部探测")[0];
  await (runAllBtn.props.onPress as () => Promise<void>)();
  assert.equal(hostA.rpcCalls.length, 2);
  assert.equal(hostB.rpcCalls.length, 2);
  assert.deepEqual(hostA.rpcCalls.at(-1), { action: "all" });
  assert.deepEqual(hostB.rpcCalls.at(-1), { action: "all" });

  // 2. Single hostId view filters to host-b only and routes RPC to host-b (not fallback useRpc)
  const hostBTree = renderer.render(
    renderer.reactRuntime.jsx(FingerprintOverviewTab, { theme, hostId: "host-b-222" }),
  );
  const hostBText = collectText(hostBTree);
  assert.doesNotMatch(hostBText, /model-a/);
  assert.match(hostBText, /model-b/);
  assert.doesNotMatch(hostBText, /研发主机/);
  await (findPressables(hostBTree, "立即探测")[0].props.onPress as () => Promise<void>)();
  assert.equal(hostB.rpcCalls.length, 3);
  assert.equal(fallbackRpcCalls.length, 0);

  // 3. Offline hostId shows disconnected notice rather than leaking other hosts
  const offlineTree = renderer.render(
    renderer.reactRuntime.jsx(FingerprintOverviewTab, { theme, hostId: "host-offline" }),
  );
  assert.match(collectText(offlineTree), /该主机当前未连接指纹监控/);

  // 4. FingerprintAgentPanel wrapped with host-b only sees host-b's overview
  const WrappedPanel = renderedStore.withFingerprintStore(hostB.client, FingerprintAgentPanel);
  const panelTree = renderer.render(
    renderer.reactRuntime.jsx(WrappedPanel, {
      host: { id: "host-b-222", label: "B" },
      theme,
      params: { agentId: "ag-1" },
    }),
  );
  assert.match(collectText(panelTree), /model-b/);
  assert.equal(toastErrors.length, 0);

  // 5. Duplicate host labels with colliding 6-char hostId prefixes fall back to full hostId
  const prod1 = createHostClient("server-prod-01", "研发主机");
  const prod2 = createHostClient("server-prod-02", "研发主机");
  const stopProd1 = connectFingerprintStore(prod1.client);
  const stopProd2 = connectFingerprintStore(prod2.client);
  t.after(() => { stopProd1(); stopProd2(); });
  await setImmediate();

  const sharedTarget = makeTargetItem("gpt-5", "normal");
  prod1.emit({ items: [sharedTarget] });
  prod2.emit({ items: [sharedTarget] });

  const collidedTree = renderer.render(
    renderer.reactRuntime.jsx(FingerprintOverviewTab, { theme, hostId: "all" }),
  );
  const collidedText = collectText(collidedTree);
  assert.match(collidedText, /研发主机 \(server-prod-01\)/);
  assert.match(collidedText, /研发主机 \(server-prod-02\)/);
  assert.doesNotMatch(collidedText, /研发主机 \(server\)/);

  // 6. Single-host cards key by specificHostId so switching hosts with the same target resets tooltip state
  const prod1Tree = renderer.render(
    renderer.reactRuntime.jsx(FingerprintOverviewTab, { theme, hostId: "server-prod-01" }),
  );
  const prod1Bars = findPressables(prod1Tree, /正常/);
  assert.equal(prod1Bars.length, 1);
  (prod1Bars[0].props.onPress as () => void)();

  const prod1PinnedTree = renderer.render(
    renderer.reactRuntime.jsx(FingerprintOverviewTab, { theme, hostId: "server-prod-01" }),
  );
  assert.equal(findPressables(prod1PinnedTree, "关闭探测详情").length, 1);

  const prod2Tree = renderer.render(
    renderer.reactRuntime.jsx(FingerprintOverviewTab, { theme, hostId: "server-prod-02" }),
  );
  assert.equal(findPressables(prod2Tree, "关闭探测详情").length, 0);
});
