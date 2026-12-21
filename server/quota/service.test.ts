import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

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

const { QuotaService, registerQuota } = await import("./service");
const { QuotaSnapshotSchema, readQuotaRpc } = await import("../../shared/quota");
test.after(() => loader.deregister());

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const START = Date.parse("2026-12-06T12:00:00.000Z");
const DISPLAY_NAME = "Codex (alice@example.com)";
const ACCOUNT_KEY = `codex:${createHash("sha256").update(DISPLAY_NAME).digest("hex").slice(0, 32)}`;

function reading(pct = 40, resetsAt = START + 4 * HOUR, at?: number) {
  return {
    providerId: "codex",
    displayName: DISPLAY_NAME,
    planLabel: "Pro",
    status: "available",
    fetchedAt: at === undefined ? undefined : new Date(at).toISOString(),
    windows: [{ id: "five_hour", label: "5 hours", summary: true, usedPct: pct, resetsAt: new Date(resetsAt).toISOString() }],
  };
}

function host(listUsage: () => unknown) {
  return { providers: { listUsage: async () => listUsage() } };
}

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "paseo-quota-test-"));
  const directory = join(root, "private");
  let now = START;
  const services: InstanceType<typeof QuotaService>[] = [];
  const create = () => {
    const service = new QuotaService({ directory, now: () => now });
    services.push(service);
    return service;
  };
  t.after(async () => {
    await Promise.all(services.map(service => service.close()));
    await rm(root, { recursive: true, force: true });
  });
  return {
    directory,
    file: join(directory, "quota-history.json"),
    service: create(),
    create,
    advance: (ms: number) => { now += ms; },
  };
}

test("samples on first read, observes the five-minute cache and supports forced refresh", async t => {
  const { service, advance } = await fixture(t);
  let calls = 0;
  const paseo = host(() => { calls++; return { providers: [reading()] }; });
  assert.equal(calls, 0);
  const snapshot = QuotaSnapshotSchema.parse(await service.read(paseo));
  assert.equal(snapshot.error, null);
  assert.equal(snapshot.refreshing, false);
  assert.equal(snapshot.accounts[0].key, ACCOUNT_KEY);
  assert.equal(snapshot.accounts[0].maskedAccount, "a***@e***");
  assert.equal(snapshot.accounts[0].plan, "Pro");
  advance(5 * MINUTE - 1);
  await service.read(paseo);
  assert.equal(calls, 1);
  advance(1);
  await service.read(paseo);
  assert.equal(calls, 2);
  await service.read(paseo, true);
  assert.equal(calls, 3);
});

test("isolates malformed accounts and windows, handles remaining percentages and preserves unavailable readings", async t => {
  const { service } = await fixture(t);
  const good = reading();
  const snapshot = await service.read(host(() => ({
    providers: [
      { ...good, status: "invalid" },
      { ...good, windows: [null, { id: "weekly", remainingPct: 8 }, ...good.windows] },
      { providerId: "claude", displayName: "bob@example.com", status: "unavailable" },
    ],
  })));
  assert.equal(snapshot.error, null);
  assert.equal(snapshot.accounts.length, 2);
  assert.deepEqual(snapshot.accounts[0].windows.map(quota => quota.usedPct), [92, 40]);
  assert.equal(snapshot.accounts[1].maskedAccount, "b***@e***");
  assert.equal(snapshot.accounts[1].status, "unavailable");
  const later = await service.read(host(() => ({ providers: [{ ...good, status: "error", windows: [] }] })), true);
  assert.equal(later.accounts[0].status, "error");
  assert.deepEqual(later.accounts[0].windows, snapshot.accounts[0].windows);
});

test("reports unsupported hosts, invalid replies and sanitized errors without discarding the snapshot", async t => {
  const { service } = await fixture(t);
  const unsupported = await service.read({});
  assert.match(unsupported.error ?? "", /不支持/);
  const initial = await service.read(host(() => ({ providers: [reading()] })), true);
  const invalid = await service.read(host(() => ({ providers: [null] })), true);
  assert.match(invalid.error ?? "", /格式无效/);
  assert.deepEqual(invalid.accounts, initial.accounts);
  const failed = await service.read(host(() => { throw new Error("alice@example.com"); }), true);
  assert.equal(failed.error, "读取 Provider 额度失败");
  assert.deepEqual(failed.accounts, initial.accounts);
  assert.equal(failed.refreshing, false);
});

test("returns cached data at four seconds, shares the in-flight call and times out at twenty seconds", async t => {
  const { service } = await fixture(t);
  const initial = await service.read(host(() => ({ providers: [reading()] })));
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let calls = 0;
  let finish!: (value: unknown) => void;
  const paseo = host(() => {
    calls++;
    return new Promise(resolve => { finish = resolve; });
  });
  const first = service.read(paseo, true);
  const concurrent = service.read(paseo, true);
  t.mock.timers.tick(3999);
  let done = false;
  void first.then(() => { done = true; });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(done, false);
  t.mock.timers.tick(1);
  const refreshing = await first;
  assert.equal(refreshing.refreshing, true);
  assert.deepEqual(refreshing.accounts, initial.accounts);
  assert.deepEqual(await concurrent, refreshing);
  assert.equal(calls, 1);

  t.mock.timers.tick(15_999);
  await new Promise(resolve => setImmediate(resolve));
  const atDeadline = service.read(paseo);
  t.mock.timers.tick(1);
  const timedOut = await atDeadline;
  assert.equal(timedOut.refreshing, false);
  assert.match(timedOut.error ?? "", /超时/);
  finish({ providers: [reading(90)] });
  assert.deepEqual((await service.read(paseo)).accounts, initial.accounts);
});

test("publishes a successful background refresh after the page wait has elapsed", async t => {
  const { service } = await fixture(t);
  await service.read(host(() => ({ providers: [reading()] })));
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let finish!: (value: unknown) => void;
  const paseo = host(() => new Promise(resolve => { finish = resolve; }));
  const refresh = service.read(paseo, true);
  t.mock.timers.tick(4000);
  assert.equal((await refresh).accounts[0].windows[0].usedPct, 40);
  finish({ providers: [reading(42)] });
  const updated = await service.read(paseo);
  assert.equal(updated.refreshing, false);
  assert.equal(updated.accounts[0].windows[0].usedPct, 42);
});

test("samples in the background only within thirty minutes of a page read and resumes on return", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: START });
  const { directory } = await fixture(t);
  const service = new QuotaService({ directory });
  t.after(() => service.close());
  let calls = 0;
  const paseo = host(() => { calls++; return { providers: [] }; });
  t.mock.timers.tick(30 * MINUTE);
  assert.equal(calls, 0);
  await service.read(paseo);
  for (const expected of [2, 3, 3, 3]) {
    t.mock.timers.tick(10 * MINUTE);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(calls, expected);
  }
  await service.read(paseo);
  assert.equal(calls, 4);
  await service.close();
  t.mock.timers.tick(10 * MINUTE);
  assert.equal(calls, 4);
});

test("keeps small reset jitter together and starts an independent history on rollover", async t => {
  const { service, advance } = await fixture(t);
  const reset = START + 4 * HOUR;
  const sample = async (pct: number, at: number) => (
    await service.read(host(() => ({ providers: [reading(pct, at)] })), true)
  ).accounts[0].windows[0];
  await sample(40, reset);
  advance(30 * MINUTE);
  const jittered = await sample(60, reset + 2 * MINUTE);
  assert.equal(jittered.resetsAt, reset);
  assert.equal(jittered.pacePctPerHour, 40);
  assert.equal(jittered.projectedDepleteAt, START + 90 * MINUTE);
  advance(30 * MINUTE);
  const rolled = await sample(5, reset + 5 * HOUR);
  assert.deepEqual(rolled.history, [{ at: START + HOUR, pct: 5 }]);
  assert.equal(rolled.pacePctPerHour, null);
  advance(MINUTE);
  const late = await sample(99, reset);
  assert.equal(late.usedPct, 5);
  assert.deepEqual(late.history, rolled.history);
});

test("withholds forecasts for short or declining trends and depletion at the reset boundary", async t => {
  const { service, advance } = await fixture(t);
  const reset = START + HOUR;
  const sample = async (pct: number) => (
    await service.read(host(() => ({ providers: [reading(pct, reset)] })), true)
  ).accounts[0].windows[0];
  await sample(0);
  advance(15 * MINUTE);
  assert.equal((await sample(25)).pacePctPerHour, null);
  advance(15 * MINUTE);
  const boundary = await sample(50);
  assert.equal(boundary.pacePctPerHour, 100);
  assert.equal(boundary.projectedDepleteAt, null);
  advance(5 * MINUTE);
  assert.equal((await sample(49)).pacePctPerHour, null);
});

test("writes only hashed identities and numeric points using private permissions, and reloads history", async t => {
  const { service, create, advance, directory, file } = await fixture(t);
  const row = reading(75, START + HOUR, START);
  row.windows[0].id = "quota:alice@example.com";
  const paseo = host(() => ({ providers: [row] }));
  await service.read(paseo);
  await service.close();
  const persisted = await readFile(file, "utf8");
  assert.match(persisted, new RegExp(ACCOUNT_KEY));
  assert.doesNotMatch(persisted, /alice|example\.com|maskedAccount|Codex|Pro/);
  assert.equal((await stat(directory)).mode & 0o777, 0o700);
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  assert.deepEqual(await readdir(directory), ["quota-history.json"]);
  advance(30 * MINUTE);
  const restart = create();
  const repeated = await restart.read(paseo);
  assert.deepEqual(repeated.accounts[0].windows[0].history, [{ at: START, pct: 75 }]);
  row.windows[0].usedPct = 85;
  row.fetchedAt = new Date(START + 30 * MINUTE).toISOString();
  const next = await restart.read(paseo, true);
  assert.deepEqual(next.accounts[0].windows[0].history.map(point => point.pct), [75, 85]);
});

test("caps saved history at 16 accounts, 3000 points per account and 14 days, and returns 60 points", async t => {
  const { service, directory, file } = await fixture(t);
  await mkdir(directory);
  const id = createHash("sha256").update("five_hour").digest("hex").slice(0, 32);
  const point = { id, resetsAt: START + 4 * HOUR, pct: 40 };
  const cutoff = START - 14 * 24 * HOUR;
  const accounts = [
    { key: ACCOUNT_KEY, points: Array.from({ length: 3001 }, (_, i) => ({ ...point, at: START - (3001 - i) * MINUTE })) },
    ...Array.from({ length: 16 }, (_, i) => ({ key: `codex:${i.toString(16).padStart(32, "0")}`, points: [{ ...point, at: START - (i + 1) * MINUTE }] })),
    { key: `codex:${"f".repeat(32)}`, points: [{ ...point, at: cutoff - 1 }] },
  ];
  await writeFile(file, JSON.stringify({ version: 1, accounts }));
  const snapshot = await service.read(host(() => ({ providers: [reading()] })));
  const disk = JSON.parse(await readFile(file, "utf8")) as { accounts: typeof accounts };
  assert.equal(snapshot.accounts[0].windows[0].history.length, 60);
  assert.equal(disk.accounts.length, 16);
  assert.equal(disk.accounts[0].points.length, 3000);
  assert.ok(disk.accounts.every(entry => entry.points.every(sample => sample.at >= cutoff)));
});

test("registers the locked RPC and provides a close callback", async () => {
  type Handler = (input: { forceRefresh?: boolean }, context: { paseo: unknown }) => Promise<unknown>;
  let handle: Handler | undefined;
  const close = registerQuota({
    handle(contract: unknown, handler: Handler) {
      assert.equal(contract, readQuotaRpc);
      handle = handler;
    },
  } as unknown as Parameters<typeof registerQuota>[0]);
  assert.ok(handle);
  const snapshot = QuotaSnapshotSchema.parse(await handle({ forceRefresh: true }, { paseo: {} }));
  assert.match(snapshot.error ?? "", /不支持/);
  await close();
});

test("weekly pace forecasts and failed or stale reads cannot raise alarms", async t => {
  const { service, advance } = await fixture(t);
  const row = reading(60, START + 84 * HOUR, START);
  row.windows[0].id = "weekly";
  const paseo = host(() => ({ providers: [row] }));
  const initial = (await service.read(paseo)).accounts[0].windows[0];
  assert.equal(initial.pace, 0.5);
  assert.equal(initial.ahead, true);
  assert.equal(initial.alarm, true);
  assert.equal(initial.projectedDepleteAt, START + 56 * HOUR);
  assert.deepEqual(initial.span, [START - 84 * HOUR, START + 84 * HOUR]);
  advance(MINUTE);
  const failed = (await service.read(host(() => { throw new Error(); }), true)).accounts[0].windows[0];
  assert.equal(failed.alarm, false);
  assert.equal(failed.readingAt, START);
  advance(15 * MINUTE);
  const stale = (await service.read(paseo, true)).accounts[0].windows[0];
  assert.equal(failed.tone, "ok");
  assert.equal(stale.tone, "ok");
  assert.equal(stale.projectedDepleteAt, initial.projectedDepleteAt);
  assert.equal(stale.alarm, false);
  advance(84 * HOUR);
  const expired = (await service.read(paseo, true)).accounts[0].windows[0];
  assert.equal(expired.tone, "neutral");
  assert.equal(expired.projectedDepleteAt, null);
  assert.equal(expired.alarm, false);
});

test("pace below budget projects to reset without an alarm", async t => {
  const { service } = await fixture(t);
  const row = reading(25, START + 84 * HOUR);
  row.windows[0].id = "weekly_model";
  const snapshot = QuotaSnapshotSchema.parse(await service.read(host(() => ({ providers: [row] }))));
  const quota = snapshot.accounts[0].windows[0];
  assert.equal(quota.projectedPct, 50);
  assert.equal(quota.ahead, false);
  assert.equal(quota.alarm, false);
});
