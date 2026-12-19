import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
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
const [
  { FingerprintMonitor, registerFingerprint },
  {
    buildBaseline, buildFeatureScaler, cosineDistance, extractProbeFeatures, FEATURE_COUNT,
    InsufficientProbeSample, isValidStoredSample, parseProbeNumbers, projectFeatures,
  },
  {
    DEFAULT_FINGERPRINT_SETTINGS, FINGERPRINT_HISTORY_LIMIT, fingerprintSettings, fingerprintSettingsSchema, matchFingerprintTarget,
    targetKey, targetSchema, watchFingerprintSubscription,
  },
  { DEFAULT_NEXT_PROMPT_SETTINGS },
] = await Promise.all([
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

async function flushTicks(count = 6) {
  for (let i = 0; i < count; i++) await setImmediate();
}

test("extracts 429d Hellinger features, parses longest integer run, and rejects insufficient samples", () => {
  const prefixed = `Here are 300 numbers from 1 to 355: ${bigText} done 42`;
  const parsed = parseProbeNumbers(prefixed);
  assert.equal(parsed.length, 300);
  assert.equal(parsed[0], 1);

  const vector = extractProbeFeatures(bigText);
  assert.equal(vector.length, FEATURE_COUNT);
  assert.equal(isValidStoredSample(vector), true);
  assert.equal(cosineDistance(vector, vector), 0);

  const other = extractProbeFeatures(smallText);
  assert.ok(Math.abs(cosineDistance(vector, other) - cosineDistance(other, vector)) < 1e-12);
  assert.equal(buildFeatureScaler([vector, other], 1), null);
  const scaler = buildFeatureScaler([vector, vector, other, other], 2);
  assert.ok(scaler !== null);
  assert.ok(cosineDistance(projectFeatures(vector, scaler), projectFeatures(other, scaler)) > 0.5);

  assert.equal(buildBaseline([vector, vector]).threshold, 0.05);
  const third = extractProbeFeatures(Array.from({ length: 300 }, (_, i) => 1 + (i * 53) % 355).join(","));
  const trio = [vector, other, third];
  const projected = trio.map((s) => projectFeatures(s, null));
  const looDistances = projected.map((sample, i) => {
    const rest = projected.filter((_, j) => j !== i);
    const loo = sample.map((_, k) => (rest[0][k] + rest[1][k]) / 2);
    return cosineDistance(sample, loo);
  }).sort((a, b) => a - b);
  const looMedian = looDistances[1];
  const looMad = looDistances.map((d) => Math.abs(d - looMedian)).sort((a, b) => a - b)[1];
  assert.ok(Math.abs(buildBaseline(trio).threshold - Math.min(2, Math.max(0.05, looMedian + 2.5 * looMad))) < 1e-12);

  assert.throws(() => extractProbeFeatures("1.5 -5 356 0 1e2 " + Array(149).fill("5").join(",")), InsufficientProbeSample);
  assert.doesNotThrow(() => extractProbeFeatures(Array(150).fill("355").join(",")));
});

test("migrates the passive pill setting, upgrades v1 defaults safely, and matches normalized provider/model/effort", () => {
  const defaults = fingerprintSettingsSchema.parse({ pillMode: "mismatch", showDashboardBadges: true });
  assert.deepEqual(defaults, { enabled: false, intervalMinutes: 120, baselineRounds: 5, confirmRounds: 2, targets: [], pillMode: "drift" });
  assert.equal(fingerprintSettings.version, 2);
  const migratedV1 = fingerprintSettingsSchema.parse(
    fingerprintSettings.migrate?.({
      enabled: true,
      intervalMinutes: 30,
      baselineRounds: 6,
      confirmRounds: 3,
      targets: [big, small],
      pillMode: "always",
    }, 1),
  );
  assert.deepEqual(migratedV1, {
    enabled: false,
    intervalMinutes: 120,
    baselineRounds: 6,
    confirmRounds: 3,
    targets: [big, small],
    pillMode: "always",
  });
  const migratedCustomInterval = fingerprintSettingsSchema.parse(
    fingerprintSettings.migrate?.({ enabled: true, intervalMinutes: 60, targets: [big] }, 1),
  );
  assert.equal(migratedCustomInterval.enabled, false);
  assert.equal(migratedCustomInterval.intervalMinutes, 60);
  assert.deepEqual(migratedCustomInterval.targets, [big]);
  const keptV2 = fingerprintSettingsSchema.parse(
    fingerprintSettings.migrate?.({ enabled: true, intervalMinutes: 30, targets: [big] }, 2),
  );
  assert.equal(keptV2.enabled, true);
  assert.equal(keptV2.intervalMinutes, 30);
  assert.equal(fingerprintSettings.migrate?.(null, 1), null);
  assert.equal(fingerprintSettingsSchema.safeParse({ targets: [big, big] }).success, false);
  const candidate = { target: big, status: "normal", history: [], threshold: 0.05, baselineCount: 5 } as const;
  const items = [{ ...candidate, history: [] }];
  assert.equal(matchFingerprintTarget(items, { provider: "codex", model: "other/BIG-low" })?.target, big);
  assert.equal(matchFingerprintTarget(items, { provider: "antigravity", model: "big" }), undefined);
  assert.equal(matchFingerprintTarget(items, { provider: "codex", model: "big-high" })?.target, big);
  const bigHigh = targetSchema.parse({ backend: "codex-cli", model: "provider/big", effort: "high" });
  const both = [...items, { ...candidate, target: bigHigh, history: [] }];
  assert.equal(matchFingerprintTarget(both, { provider: "codex", model: "big-high" })?.target, bigHigh);
  assert.equal(matchFingerprintTarget(both, { provider: "codex", model: "big-medium" })?.target, big);
});

test("ignores incompatible probe files, records baselines, and distinguishes normal, warn, drift and errors", async (t) => {
  const file = await fileFor(t);
  await writeFile(file, JSON.stringify({ entries: { [targetKey(big)]: { samples: [[1, 0], [0, 1]], history: [] } } }));

  let scripted: Array<string | Error> = [];
  let calls = 0;
  const probe: ConstructorParameters<typeof FingerprintMonitor>[1] = async (target) => {
    calls++;
    const reply = scripted.shift();
    if (reply instanceof Error) throw reply;
    return reply ?? (target.model === big.model ? bigText : smallText);
  };
  const noRetry = { roundRetries: 0, roundRetryDelayMs: 0 };
  const recorder = new FingerprintMonitor(file, probe, () => {}, Date.now, noRetry);
  await recorder.ready;
  recorder.configure(settings);
  assert.equal(recorder.startAll(), 0);
  assert.equal(recorder.start(targetKey(big), true), true);
  assert.equal(recorder.start(targetKey(big), true), false);
  assert.equal(recorder.start(targetKey(small), true), true);
  await flushTicks();
  assert.equal(calls, 10);
  await recorder.close();
  const raw = await readFile(file, "utf8");
  const parsedFile = JSON.parse(raw);
  assert.deepEqual(Object.keys(parsedFile), ["entries"]);
  assert.ok(!raw.includes(bigText) && !raw.includes(smallText));
  assert.deepEqual(Object.keys(parsedFile.entries[targetKey(big)]).sort(), ["history", "samples"]);
  assert.equal(parsedFile.entries[targetKey(big)].samples[0].length, FEATURE_COUNT);

  const monitor = new FingerprintMonitor(file, probe, () => {}, Date.now, noRetry);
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
    await flushTicks();
    const result = monitor.snapshot().items[0].history[0];
    assert.equal(result.status, status);
    assert.equal(calls - before, expectedCalls);
    if (status === "drift") {
      assert.equal(result.closestTarget?.target.model, small.model);
    }
  }
  await monitor.close();
  assert.ok(!(await readFile(file, "utf8")).includes("do-not-write"));
});

test("retries transient backend errors once per round without retrying insufficient samples", async (t) => {
  const file = await fileFor(t);
  let calls = 0;
  const scripted: Array<string | Error> = [
    new Error("timeout-1"), bigText,
    bigText,
    new Error("timeout-2"), new Error("timeout-3"),
    "1 2 3",
  ];
  const monitor = new FingerprintMonitor(file, async () => {
    calls++;
    const next = scripted.shift();
    if (next instanceof Error) throw next;
    return next ?? bigText;
  }, () => {}, Date.now, { roundRetries: 1, roundRetryDelayMs: 0 });
  t.after(() => monitor.close());
  await monitor.ready;
  monitor.configure({ ...settings, baselineRounds: 2, targets: [big] });

  assert.equal(monitor.start(targetKey(big), true), true);
  await flushTicks();
  assert.equal(calls, 3);
  assert.equal(monitor.snapshot().items[0].baselineCount, 2);
  assert.equal(monitor.snapshot().items[0].status, "normal");

  assert.equal(monitor.start(targetKey(big), false), true);
  await flushTicks();
  assert.equal(calls, 5);
  assert.equal(monitor.snapshot().items[0].history[0].error, "backend");

  assert.equal(monitor.start(targetKey(big), false), true);
  await flushTicks();
  assert.equal(calls, 6);
  assert.equal(monitor.snapshot().items[0].history[0].error, "insufficient");
});

test("serializes concurrent jobs sharing the same backend and releases queued jobs on close", async (t) => {
  const file = await fileFor(t);
  let inFlight = 0;
  let maxInFlight = 0;
  const resolvers: Array<() => void> = [];
  const monitor = new FingerprintMonitor(file, async (_target, signal) => {
    inFlight++;
    maxInFlight = Math.max(maxInFlight, inFlight);
    try {
      await new Promise<void>((resolve, reject) => {
        if (signal.aborted) { reject(signal.reason); return; }
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        resolvers.push(resolve);
      });
      return bigText;
    } finally {
      inFlight--;
    }
  }, () => {}, Date.now, { roundRetries: 0, roundRetryDelayMs: 0 });
  t.after(() => monitor.close());
  await monitor.ready;
  monitor.configure({ ...settings, baselineRounds: 2 });

  assert.equal(monitor.start(targetKey(big), true), true);
  assert.equal(monitor.start(targetKey(small), true), true);
  await flushTicks();
  assert.equal(maxInFlight, 1);
  assert.equal(resolvers.length, 1);

  resolvers.shift()?.();
  await flushTicks();
  assert.equal(maxInFlight, 1);
  resolvers.shift()?.();
  await flushTicks();
  assert.equal(maxInFlight, 1);
  assert.equal(resolvers.length, 1);

  await monitor.close();
  assert.equal(inFlight, 0);
});

test("does not trigger re-probe storms or false drift when self-variance stays closest to itself", async (t) => {
  const file = await fileFor(t);
  const noisyBigText = Array.from({ length: 300 }, (_, i) => i < 60 ? 1 + (i * 19) % 355 : 1 + (i * 137) % 355).join(",");
  const bigVec = extractProbeFeatures(bigText);
  const smallVec = extractProbeFeatures(smallText);
  const noisyVec = extractProbeFeatures(noisyBigText);
  const scaler = buildFeatureScaler([bigVec, bigVec, smallVec, smallVec], 2);
  const bigBaseline = buildBaseline([bigVec, bigVec], scaler);
  const smallBaseline = buildBaseline([smallVec, smallVec], scaler);
  const projNoisy = projectFeatures(noisyVec, scaler);
  assert.ok(cosineDistance(projNoisy, bigBaseline.centroid) > bigBaseline.threshold);
  assert.ok(cosineDistance(projNoisy, bigBaseline.centroid) < cosineDistance(projNoisy, smallBaseline.centroid));

  let scripted: string[] = [];
  let calls = 0;
  const monitor = new FingerprintMonitor(file, async (target) => {
    calls++;
    return scripted.shift() ?? (target.model === big.model ? bigText : smallText);
  }, () => {}, Date.now, { roundRetries: 0, roundRetryDelayMs: 0 });
  t.after(() => monitor.close());
  await monitor.ready;
  monitor.configure({ ...settings, baselineRounds: 2 });

  assert.equal(monitor.start(targetKey(big), true), true);
  assert.equal(monitor.start(targetKey(small), true), true);
  await flushTicks();
  assert.equal(calls, 4);

  scripted = [noisyBigText];
  assert.equal(monitor.start(targetKey(big), false), true);
  await flushTicks();
  assert.equal(calls, 5);
  const selfVarianceResult = monitor.snapshot().items[0].history[0];
  assert.equal(selfVarianceResult.status, "normal");
  assert.equal(selfVarianceResult.closestTarget?.target.model, big.model);

  scripted = [smallText, noisyBigText, bigText];
  assert.equal(monitor.start(targetKey(big), false), true);
  await flushTicks();
  assert.equal(calls, 8);
  const selfClosestAfterConfirm = monitor.snapshot().items[0].history[0];
  assert.equal(selfClosestAfterConfirm.status, "warn");
  assert.equal(selfClosestAfterConfirm.closestTarget?.target.model, big.model);
});

test("uses a 30-minute timer when enabled, backs off after errors, stays idle when disabled, and aborts pending work on close", async (t) => {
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
  }, () => {}, Date.now, { roundRetries: 0, roundRetryDelayMs: 0 });
  t.after(() => monitor.close());
  await monitor.ready;
  monitor.configure({ ...settings, targets: [big, { ...small, enabled: false }] });
  monitor.start(targetKey(big), true);
  await flushTicks();
  assert.equal(calls, 5);
  t.mock.timers.tick(10_800_000);
  await flushTicks();
  assert.equal(calls, 5);

  monitor.configure({ ...settings, enabled: true, intervalMinutes: 30, targets: [big, { ...small, enabled: false }] });
  t.mock.timers.tick(1_799_999);
  await flushTicks();
  assert.equal(calls, 5);
  t.mock.timers.tick(1);
  await flushTicks();
  assert.equal(monitor.snapshot().items[0].status, "error");
  t.mock.timers.tick(3_599_999);
  await flushTicks();
  assert.equal(calls, 6);
  t.mock.timers.tick(1);
  await flushTicks();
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

test("retains up to FINGERPRINT_HISTORY_LIMIT (48) probe results without a version wrapper", async (t) => {
  assert.equal(FINGERPRINT_HISTORY_LIMIT, 48);
  const file = await fileFor(t);
  const sample = extractProbeFeatures(bigText);
  const existing = Array.from({ length: FINGERPRINT_HISTORY_LIMIT }, (_, index) => ({
    status: "normal" as const,
    at: 1_000 + (FINGERPRINT_HISTORY_LIMIT - index) * 60_000,
    distance: 0.01,
    closestTarget: null,
    error: null,
  }));
  await writeFile(file, JSON.stringify({
    entries: { [targetKey(big)]: { samples: [sample, sample], history: existing } },
  }));

  const fixedNow = 9_000_000;
  const monitor = new FingerprintMonitor(file, async () => bigText, () => {}, () => fixedNow, { roundRetries: 0, roundRetryDelayMs: 0 });
  await monitor.ready;
  monitor.configure(fingerprintSettingsSchema.parse({ targets: [big] }));
  assert.equal(monitor.snapshot().items[0].history.length, FINGERPRINT_HISTORY_LIMIT);
  assert.equal(monitor.start(targetKey(big), false), true);
  await flushTicks();
  await monitor.close();

  const saved = JSON.parse(await readFile(file, "utf8"));
  assert.deepEqual(Object.keys(saved), ["entries"]);
  const savedHistory = saved.entries[targetKey(big)].history;
  assert.equal(savedHistory.length, FINGERPRINT_HISTORY_LIMIT);
  assert.equal(savedHistory[0].at, fixedNow);
  assert.equal(savedHistory.at(-1).at, existing.at(-2)?.at);
});
