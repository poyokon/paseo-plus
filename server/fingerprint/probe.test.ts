import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";

const root = new URL("../../", import.meta.url).href;
const loader = registerHooks({
  resolve(specifier, context, next) {
    if (context.parentURL?.startsWith(root) && !context.parentURL.includes("/node_modules/")
      && specifier.startsWith(".") && !specifier.endsWith(".ts")) return next(specifier + ".ts", context);
    return next(specifier, context);
  },
});
const [{ FingerprintMonitor, registerFingerprint }, { extractProbeFeatures, buildBaseline, jsDivergence, InsufficientProbeSample },
  { DEFAULT_FINGERPRINT_SETTINGS, fingerprintSettingsSchema, targetSchema, targetKey, matchFingerprintTarget, watchFingerprintSubscription },
  { DEFAULT_NEXT_PROMPT_SETTINGS }] = await Promise.all([
  import("./service"), import("./engine"), import("../../shared/fingerprint"), import("../../shared/next-prompt"),
]).finally(() => loader.deregister());

const big = targetSchema.parse({ backend: "codex-cli", model: "provider/big" });
const small = targetSchema.parse({ backend: "codex-cli", model: "small" });
const bigText = Array.from({ length: 300 }, (_, i) => 1 + (i * 137) % 355).join(",");
const smallText = Array<string>(300).fill("17").join(" ");
const settings = fingerprintSettingsSchema.parse({ targets: [big, small] });

async function fileFor(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), "fingerprint-probe-test-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return join(directory, "probes.json");
}

test("extracts bounded integer distributions and rejects insufficient samples", () => {
  const vector = extractProbeFeatures(bigText);
  assert.ok(Math.abs(vector.reduce((sum, value) => sum + value, 0) - 1) < 1e-12);
  assert.equal(jsDivergence(vector, vector), 0);
  const other = extractProbeFeatures(smallText);
  assert.equal(jsDivergence(vector, other), jsDivergence(other, vector));
  assert.ok(jsDivergence(vector, other) > 0.3);
  assert.equal(buildBaseline([vector, vector]).threshold, 0.015);
  assert.ok(buildBaseline([vector, other]).threshold > 0.015);
  assert.ok(Math.abs(buildBaseline([vector, other]).threshold - jsDivergence(vector, other)) < 1e-12);
  const third = extractProbeFeatures(Array.from({ length: 300 }, (_, i) => 1 + (i * 53) % 355).join(","));
  const trio = [vector, other, third];
  const looDistances = trio.map((sample, i) => {
    const rest = trio.filter((_, j) => j !== i);
    const loo = sample.map((_, k) => (rest[0][k] + rest[1][k]) / 2);
    return jsDivergence(sample, loo);
  }).sort((a, b) => a - b);
  const looMedian = looDistances[1];
  const looMad = looDistances.map((d) => Math.abs(d - looMedian)).sort((a, b) => a - b)[1];
  assert.ok(Math.abs(buildBaseline(trio).threshold - Math.min(1, Math.max(0.015, looMedian + 3 * looMad))) < 1e-12);
  assert.throws(() => extractProbeFeatures("1.5 -5 356 0 1e2 " + Array(149).fill("5").join(",")), InsufficientProbeSample);
  assert.doesNotThrow(() => extractProbeFeatures(Array(150).fill("355").join(",")));
});

test("migrates the passive pill setting and matches normalized provider/model/effort", () => {
  const defaults = fingerprintSettingsSchema.parse({ pillMode: "mismatch", showDashboardBadges: true });
  assert.deepEqual(defaults, { enabled: true, intervalMinutes: 30, baselineRounds: 5, confirmRounds: 2, targets: [], pillMode: "drift" });
  assert.equal(fingerprintSettingsSchema.safeParse({ targets: [big, big] }).success, false);
  const candidate = { target: big, status: "normal", history: [], threshold: 0.015, baselineCount: 5 } as const;
  const items = [{ ...candidate, history: [] }];
  assert.equal(matchFingerprintTarget(items, { provider: "codex", model: "other/BIG-low" })?.target, big);
  assert.equal(matchFingerprintTarget(items, { provider: "antigravity", model: "big" }), undefined);
  assert.equal(matchFingerprintTarget(items, { provider: "codex", model: "big-high" })?.target, big);
  const bigHigh = targetSchema.parse({ backend: "codex-cli", model: "provider/big", effort: "high" });
  const both = [...items, { ...candidate, target: bigHigh, history: [] }];
  assert.equal(matchFingerprintTarget(both, { provider: "codex", model: "big-high" })?.target, bigHigh);
  assert.equal(matchFingerprintTarget(both, { provider: "codex", model: "big-medium" })?.target, big);
});

test("records and reloads baselines, then distinguishes normal, warn, drift and errors", async (t) => {
  const file = await fileFor(t);
  let scripted: Array<string | Error> = [];
  let calls = 0;
  const probe: ConstructorParameters<typeof FingerprintMonitor>[1] = async (target) => {
    calls++;
    const reply = scripted.shift();
    if (reply instanceof Error) throw reply;
    return reply ?? (target.model === big.model ? bigText : smallText);
  };
  const recorder = new FingerprintMonitor(file, probe, () => {});
  await recorder.ready;
  recorder.configure(settings);
  assert.equal(recorder.startAll(), 0);
  assert.equal(recorder.start(targetKey(big), true), true);
  assert.equal(recorder.start(targetKey(big), true), false);
  assert.equal(recorder.start(targetKey(small), true), true);
  await setImmediate();
  assert.equal(calls, 10);
  await recorder.close();
  const raw = await readFile(file, "utf8");
  assert.ok(!raw.includes(bigText) && !raw.includes(smallText));
  assert.deepEqual(Object.keys(JSON.parse(raw).entries[targetKey(big)]).sort(), ["history", "samples"]);

  const monitor = new FingerprintMonitor(file, probe, () => {});
  t.after(() => monitor.close());
  await monitor.ready;
  monitor.configure(settings);
  assert.equal(monitor.snapshot().items[0].baselineCount, 5);
  for (const [status, replies, expectedCalls] of [
    ["normal", [bigText], 1],
    ["warn", [smallText, bigText, bigText], 3],
    ["drift", [smallText, smallText, bigText], 3],
    ["error", [smallText, smallText, "12 13"], 3],
    ["error", [new Error("credential=do-not-write")], 1],
  ] as const) {
    const before: number = calls;
    scripted = [...replies];
    assert.equal(monitor.start(targetKey(big), false), true);
    assert.equal(monitor.snapshot().items[0].status, "running");
    await setImmediate();
    const result = monitor.snapshot().items[0].history[0];
    assert.equal(result.status, status);
    assert.equal(calls - before, expectedCalls);
    if (status === "drift" || status === "warn") {
      assert.equal(result.closestTarget?.target.model, small.model);
      assert.ok((result.closestTarget?.distance ?? 1) < 1e-12);
    }
  }
  await monitor.close();
  assert.ok(!(await readFile(file, "utf8")).includes("do-not-write"));
});

test("uses a 30-minute timer, backs off after errors and aborts pending work on close", async (t) => {
  const file = await fileFor(t);
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000 });
  let calls = 0;
  let aborts = 0;
  const monitor = new FingerprintMonitor(file, async (_target, signal) => {
    calls++;
    if (calls <= 5) return bigText;
    if (calls === 6) throw new Error("timeout");
    return new Promise<string>((_resolve, reject) => signal.addEventListener("abort", () => {
      aborts++;
      reject(signal.reason);
    }, { once: true }));
  }, () => {});
  t.after(() => monitor.close());
  await monitor.ready;
  monitor.configure({ ...settings, targets: [big, { ...small, enabled: false }] });
  t.mock.timers.tick(1_800_000);
  assert.equal(calls, 0);
  monitor.start(targetKey(big), true);
  await setImmediate();
  t.mock.timers.tick(1_799_999);
  await setImmediate();
  assert.equal(calls, 5);
  t.mock.timers.tick(1);
  await setImmediate();
  assert.equal(monitor.snapshot().items[0].status, "error");
  t.mock.timers.tick(3_599_999);
  await setImmediate();
  assert.equal(calls, 6);
  t.mock.timers.tick(1);
  await setImmediate();
  assert.equal(monitor.snapshot().items[0].status, "running");
  await monitor.close();
  assert.equal(aborts, 1);
  t.mock.timers.tick(7_200_000);
  assert.equal(calls, 7);
});

test("registerFingerprint subscription handler returns synchronously and stays open until aborted", async (t) => {
  const dataDir = await mkdtemp(join(tmpdir(), "fingerprint-register-test-"));
  const previousDataDir = process.env.PASEO_PLUS_DATA_DIR;
  process.env.PASEO_PLUS_DATA_DIR = dataDir;
  t.after(async () => {
    if (previousDataDir === undefined) delete process.env.PASEO_PLUS_DATA_DIR;
    else process.env.PASEO_PLUS_DATA_DIR = previousDataDir;
    await rm(dataDir, { recursive: true, force: true });
  });

  let onSettingsChange: ((state: { status: "ready"; values: typeof settings }) => void) | undefined;
  let watchHandler: ((input: unknown, ctx: { push: (event: unknown) => Promise<void>; signal: AbortSignal }) => unknown) | undefined;
  const server = {
    registerSettings() {
      return {
        read: async () => ({ status: "ready" as const, values: DEFAULT_FINGERPRINT_SETTINGS }),
        subscribe(listener: (state: { status: "ready"; values: typeof settings }) => void) {
          onSettingsChange = listener;
          return () => {};
        },
      };
    },
    handle(contract: { name: string }, handler: (input: unknown, ctx: { push: (event: unknown) => Promise<void>; signal: AbortSignal }) => unknown) {
      if (contract.name === watchFingerprintSubscription.name) watchHandler = handler;
    },
  };
  const registered = registerFingerprint(server as never, async () => DEFAULT_NEXT_PROMPT_SETTINGS);
  t.after(() => registered.close());

  const pushed: unknown[] = [];
  const waiters: Array<() => void> = [];
  const waitForPush = (count: number) => pushed.length >= count
    ? Promise.resolve()
    : new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`Timed out waiting for push #${count}`)), 2_000);
      waiters.push(() => {
        if (pushed.length >= count) {
          clearTimeout(timer);
          resolve();
        }
      });
    });
  const controller = new AbortController();
  const returnValue = watchHandler?.({}, {
    push: async (event) => {
      pushed.push(event);
      for (const notify of waiters) notify();
    },
    signal: controller.signal,
  });
  assert.equal(returnValue, undefined);
  await waitForPush(1);
  assert.deepEqual(pushed, [{ items: [] }]);

  onSettingsChange?.({ status: "ready", values: settings });
  await waitForPush(2);
  assert.equal(pushed.length, 2);

  controller.abort();
  onSettingsChange?.({ status: "ready", values: DEFAULT_FINGERPRINT_SETTINGS });
  await setImmediate();
  assert.equal(pushed.length, 2);
});
