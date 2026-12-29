import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test, type TestContext } from "node:test";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { registerLocalTs } from "../../test-support/local-ts.mjs";

const loader = registerLocalTs();
after(() => loader.deregister());
const { parseBotCron, nextBotCron } = await import("../../shared/bot-cron");
const { BOT_ID_METADATA_KEY, botRecordSchema, botScheduleEditSchema } = await import("../../shared/bots");
const { BotScheduler, BOT_SCHEDULE_MARKER, inBotQuietHours } = await import("./scheduler");
const { BotStore } = await import("./store");
const { createBotAutonomy } = await import("./autonomy");

const time = (value: string) => Date.parse(value);
const start = time("2026-01-31T23:58:00Z");
const draft = { name: "Check", kind: "interval" as const, intervalMs: 60_000, prompt: "Read status" };

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "bot-scheduler-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = join(root, "bots.json");
  const store = new BotStore(file, root);
  const bot = botRecordSchema.parse({
    id: "bot", name: "Bot", roleTitle: "", avatar: { kind: "icon", value: "Bot", accent: "#112233" },
    persona: { systemPrompt: "", tone: "" }, runtime: { provider: "codex", model: "test" },
    scope: { mode: "home_only", projectIds: [] }, activeAgentId: "agent", activeWorkspaceId: "ws-bot",
    createdAt: new Date(start).toISOString(), updatedAt: new Date(start).toISOString(),
  });
  await store.transaction((bots) => { bots.push(bot); });
  let now = start;
  let status = "idle";
  const permissions: {
    provider?: string | null;
    currentModeId?: string;
    availableModes?: { id: string; isUnattended?: boolean }[];
  } = { provider: "codex" };
  let workspace: { id: string; projectId?: string; metadata?: Record<string, unknown> } | null = {
    id: "ws-bot", metadata: { [BOT_ID_METADATA_KEY]: bot.id },
  };
  let unref = 0;
  const sent: Array<{ message: string; messageId: string }> = [];
  const notices: Array<{ title: string; body: string }> = [];
  const activeTimers = new Set<NodeJS.Timeout>();
  const autonomy = createBotAutonomy(() => now);
  const timers = {
    setTimeout(_fire: () => void, _delay: number) {
      const timer = { unref: () => { ++unref; } } as NodeJS.Timeout;
      activeTimers.add(timer);
      return timer;
    },
    clearTimeout(timer: number | NodeJS.Timeout) { if (typeof timer === "object") activeTimers.delete(timer); },
  };
  const paseo = {
    agents: { ref(id: string) {
      assert.equal(id, "agent");
      return {
        refresh: async () => ({ agent: { id, workspaceId: "ws-bot", status, ...permissions, metadata: { [BOT_ID_METADATA_KEY]: bot.id } } }),
        async send(message: string, { messageId }: { messageId: string }) {
          assert.equal(autonomy.getAutomatedTurn(id)?.messageId, messageId);
          assert.equal(autonomy.getAutomatedTurn(id)?.kind, "schedule");
          sent.push({ message, messageId });
        },
      };
    } },
    workspaces: { ref: () => ({ refresh: async () => workspace }) },
  } as unknown as PluginHandlerContext["paseo"];
  function scheduler(store: InstanceType<typeof BotStore>) {
    const scheduler = new BotScheduler(store, autonomy, { async send(input) {
      notices.push(input);
      throw new Error("Notification temporarily unavailable");
    } }, () => now, timers);
    scheduler.observe(paseo);
    t.after(() => scheduler.close());
    return scheduler;
  }
  return {
    bot, store, file, root, scheduler, paseo, autonomy, sent, notices, activeTimers, permissions, unref: () => unref,
    setBusy: () => { status = "running"; }, advance: (ms: number) => { now += ms; },
    setWorkspace: (next: typeof workspace) => { workspace = next; },
  };
}

test("five-field cron validates list, ranges, steps and impossible dates", () => {
  const expression = "*/15 1-9/2,22 * 1-12 0,6-7";
  assert.ok(parseBotCron(expression));
  assert.equal(nextBotCron("0 0 1 * *", start), time("2026-02-01T00:00:00Z"));
  assert.equal(nextBotCron("0 0 29 2 *", start), time("2028-02-29T00:00:00Z"));
  assert.equal(nextBotCron("0 0 * * 7", start), time("2026-02-01T00:00:00Z"));
  assert.equal(nextBotCron("0 0 2 * 7", start), time("2026-02-01T00:00:00Z"));
  assert.equal(nextBotCron("0 0 31 2 *", start), undefined);
  for (const cron of ["* * * *", "60 * * * *", "*/0 * * * *", "1-0 * * * *", "0 0 31 2 *", "0 24 * * *", "* * * * 8"]) {
    assert.equal(botScheduleEditSchema.safeParse({ ...draft, kind: "cron", cron }).success, false, cron);
  }
  assert.equal(botScheduleEditSchema.safeParse({ ...draft, intervalMs: 59_999 }).success, false);
  assert.equal(botScheduleEditSchema.safeParse(draft).success, true);
});

test("quiet hours support midnight and are start inclusive, end exclusive", () => {
  const quiet = { start: "23:00", end: "08:00" };
  for (const timestamp of ["2026-01-31T23:00:00Z", "2026-02-01T00:00:00Z", "2026-02-01T07:59:00Z"]) {
    assert.ok(inBotQuietHours(quiet, time(timestamp)));
  }
  assert.ok(!inBotQuietHours(quiet, time("2026-02-01T08:00:00Z")));
  assert.ok(!inBotQuietHours({ start: "08:00", end: "08:00" }, start));
  assert.ok(inBotQuietHours({ start: "08:00", end: "19:00" }, time("2026-02-01T08:00:00Z")));
});

test("schedules use one unref timer; dispatch, results and disabled state persist", async (t) => {
  const f = await fixture(t);
  const scheduler = f.scheduler(f.store);
  await f.store.transaction(() => {});
  assert.equal(f.activeTimers.size, 0);
  const rule = await scheduler.upsert(f.bot.id, { ...draft, notifyOnResult: true });
  assert.equal(f.activeTimers.size, 1);
  assert.ok(f.unref() > 0);
  f.advance(60_000);
  await Promise.all([scheduler.tick(), scheduler.tick()]);
  assert.equal(f.sent.length, 1);
  assert.ok(f.sent[0].message.startsWith(BOT_SCHEDULE_MARKER));
  assert.match(f.sent[0].message, /只读/);
  assert.equal((await f.store.read())[0].schedules[0].lastStatus, "queued");
  await scheduler.finish("agent", f.sent[0].messageId, { kind: "completed" });
  const persisted = (await new BotStore(f.file, f.root).read())[0].schedules[0];
  assert.equal(persisted.lastStatus, "completed");
  assert.equal(persisted.nextRunAt, "2026-02-01T00:00:00.000Z");
  assert.equal(f.notices.length, 1);
  assert.doesNotMatch(f.notices[0].body, /Read status/);
  await scheduler.toggle(f.bot.id, rule.id, false);
  await assert.rejects(scheduler.runNow(f.bot.id, rule.id, f.paseo), /停用/);
  assert.equal(f.activeTimers.size, 0);
  await scheduler.toggle(f.bot.id, rule.id, true);
  scheduler.close();
  assert.equal(f.activeTimers.size, 0);
  await scheduler.tick();
  assert.equal(f.sent.length, 1);
});

test("manual dispatch uses its caller but the next scheduled dispatch survives disposal", async t => {
  const f = await fixture(t);
  let now = start;
  const scheduler = new BotScheduler(f.store, f.autonomy, undefined, () => now);
  t.after(() => scheduler.close());
  const rule = await scheduler.upsert(f.bot.id, draft);
  const caller = Proxy.revocable(f.paseo, {});
  const ref = t.mock.fn(f.paseo.agents.ref);
  const background = { ...f.paseo, agents: { ...f.paseo.agents, ref } };
  await scheduler.runNow(f.bot.id, rule.id, caller.proxy, background);
  caller.revoke();
  assert.equal(ref.mock.callCount(), 0);
  assert.equal(f.sent.length, 1);
  await scheduler.finish("agent", f.sent[0].messageId, { kind: "completed" });
  now += 60_000;
  await scheduler.tick();
  assert.ok(ref.mock.callCount() > 0);
  assert.equal(f.sent.length, 2);
});

test("observe retries a failed first read and restores pending inspection and one timer", async (t) => {
  const f = await fixture(t);
  const first = f.scheduler(f.store);
  const rule = await first.upsert(f.bot.id, draft);
  await first.runNow(f.bot.id, rule.id, f.paseo);
  first.close();
  f.autonomy.clearAutomatedTurn("agent");

  const store = new BotStore(f.file, f.root);
  const read = t.mock.method(store, "read");
  read.mock.mockImplementationOnce(async () => { throw new Error("transient read failure"); });
  const scheduler = f.scheduler(store);
  await scheduler.observe(f.paseo); // Join the fixture's in-flight first observation.
  assert.equal(f.autonomy.getAutomatedTurn("agent"), undefined);
  assert.equal(f.activeTimers.size, 0);
  const retry = scheduler.observe(f.paseo);
  await retry;
  assert.equal(scheduler.observe(f.paseo), retry);
  assert.equal(read.mock.callCount(), 2);
  const mark = f.autonomy.getAutomatedTurn("agent");
  assert.equal(mark?.kind, "schedule");
  assert.equal(mark?.messageId, f.sent[0].messageId);
  assert.equal(f.activeTimers.size, 1);
});

test("reloaded schedules skip or make up once, with quiet hours and busy checks", async (t) => {
  const f = await fixture(t);
  const first = f.scheduler(f.store);
  await first.upsert(f.bot.id, { ...draft, name: "skip" });
  const once = await first.upsert(f.bot.id, { ...draft, name: "once", missedPolicy: "run_once" });
  await first.upsert(f.bot.id, { ...draft, name: "quiet", quietHours: { start: "23:00", end: "08:00" }, missedPolicy: "run_once" });
  first.close();
  f.advance(10 * 60_000);
  const reloadedStore = new BotStore(f.file, f.root);
  const second = f.scheduler(reloadedStore);
  await second.tick();
  await second.tick();
  assert.equal(f.sent.length, 1);
  assert.deepEqual((await reloadedStore.read())[0].schedules.map(({ lastStatus }) => lastStatus), ["skipped_missed", "queued", "skipped_quiet"]);
  await second.finish("agent", f.sent[0].messageId, { kind: "completed" });
  f.setBusy();
  assert.equal((await second.runNow(f.bot.id, once.id, f.paseo)).lastStatus, "skipped_busy");
  assert.equal(f.sent.length, 1);
  await second.upsert(f.bot.id, { ...draft, id: once.id, skipIfBusy: false });
  assert.equal((await second.runNow(f.bot.id, once.id, f.paseo)).lastStatus, "queued");
  assert.equal(f.sent.length, 2);
});

test("scheduler skips topic-only full-access and provider unattended modes even with a matching thread binding", async t => {
  for (const modeId of ["full-access", "auto-approve"]) {
    const f = await fixture(t);
    f.permissions.currentModeId = modeId;
    f.permissions.availableModes = [{ id: modeId, isUnattended: modeId !== "full-access" }];
    await f.store.transaction(([bot]) => {
      bot.runtime.modeId = "ask";
      bot.threads.push({ agentId: "agent", workspaceId: "ws-bot", modeId, createdAt: bot.createdAt });
    });
    const scheduler = f.scheduler(f.store);
    const rule = await scheduler.upsert(f.bot.id, draft);
    const result = await scheduler.runNow(f.bot.id, rule.id, f.paseo);
    assert.equal(result.lastStatus, "skipped_unavailable");
    assert.equal(result.pendingRun, undefined);
    assert.equal(f.autonomy.getAutomatedTurn("agent"), undefined);
    assert.deepEqual(f.sent, []);
    await f.store.transaction(([bot]) => { bot.runtime.modeId = modeId; });
    assert.equal((await scheduler.runNow(f.bot.id, rule.id, f.paseo)).lastStatus, "queued");
    assert.equal(f.sent.length, 1);
  }
});

test("scheduler fails closed on missing permission evidence without blocking a known safe change", async t => {
  const f = await fixture(t);
  const scheduler = f.scheduler(f.store);
  const rule = await scheduler.upsert(f.bot.id, draft);
  for (const permissions of [
    { currentModeId: "full-access", availableModes: undefined },
    { currentModeId: "full-access", availableModes: [] },
    { currentModeId: undefined, availableModes: [{ id: "auto", isUnattended: true }] },
    { currentModeId: undefined, availableModes: [{ id: "full-access", isUnattended: false }] },
    { currentModeId: undefined, availableModes: [{ id: "yolo" }] },
    { currentModeId: "unknown", availableModes: [] },
    { currentModeId: undefined, availableModes: [] },
  ]) {
    if (!permissions.currentModeId && !permissions.availableModes?.length) {
      await f.store.transaction(([bot]) => { bot.runtime.modeId = "ask"; });
    }
    Object.assign(f.permissions, permissions);
    const result = await scheduler.runNow(f.bot.id, rule.id, f.paseo);
    assert.equal(result.lastStatus, "skipped_unavailable");
    assert.equal(result.pendingRun, undefined);
    assert.equal(f.autonomy.getAutomatedTurn("agent"), undefined);
    assert.deepEqual(f.sent, []);
  }
  f.permissions.currentModeId = "plan";
  assert.equal((await scheduler.runNow(f.bot.id, rule.id, f.paseo)).lastStatus, "queued");
  assert.match(f.sent[0].message, /仅做只读检查/);
});

test("scheduler does not authorize a matching mode name after provider drift", async t => {
  for (const modeId of ["full-access", "auto"]) {
    const f = await fixture(t);
    await f.store.transaction(([bot]) => { bot.runtime.modeId = modeId; });
    f.permissions.provider = "other";
    f.permissions.currentModeId = modeId;
    f.permissions.availableModes = [{ id: modeId, isUnattended: true }];
    const scheduler = f.scheduler(f.store);
    const rule = await scheduler.upsert(f.bot.id, draft);
    const result = await scheduler.runNow(f.bot.id, rule.id, f.paseo);
    assert.equal(result.lastStatus, "skipped_unavailable");
    assert.equal(result.pendingRun, undefined);
    assert.deepEqual(f.sent, []);
    f.permissions.provider = undefined;
    assert.equal((await scheduler.runNow(f.bot.id, rule.id, f.paseo)).lastStatus, "skipped_unavailable");
    assert.deepEqual(f.sent, []);
  }
});

test("scheduler skips restricted-scope threads whose workspace is out-of-scope or missing", async (t) => {
  const f = await fixture(t);
  await f.store.transaction(([bot]) => {
    bot.scope = { mode: "selected_projects", projectIds: ["allowed"] };
  });
  const scheduler = f.scheduler(f.store);
  const rule = await scheduler.upsert(f.bot.id, draft);

  f.setWorkspace({ id: "ws-bot", projectId: "outside" });
  assert.equal((await scheduler.runNow(f.bot.id, rule.id, f.paseo)).lastStatus, "skipped_unavailable");
  assert.equal(f.sent.length, 0);

  f.setWorkspace(null);
  assert.equal((await scheduler.runNow(f.bot.id, rule.id, f.paseo)).lastStatus, "skipped_unavailable");
  assert.equal(f.sent.length, 0);

  f.setWorkspace({ id: "ws-bot", projectId: "allowed" });
  assert.equal((await scheduler.runNow(f.bot.id, rule.id, f.paseo)).lastStatus, "queued");
  assert.equal(f.sent.length, 1);
});

test("scheduled results never fall through to ordinary notifications after the workspace changes", async t => {
  const f = await fixture(t);
  const scheduler = f.scheduler(f.store);
  await f.store.transaction(([bot]) => { bot.scope = { mode: "all_projects", projectIds: [] }; });
  const rule = await scheduler.upsert(f.bot.id, { ...draft, notifyOnResult: true });
  await scheduler.runNow(f.bot.id, rule.id, f.paseo);
  assert.equal(f.sent.length, 1);
  f.setWorkspace({ id: "ws-bot", projectId: "project", metadata: { [BOT_ID_METADATA_KEY]: "another" } });
  await scheduler.finish("agent", f.sent[0].messageId, { kind: "completed" });
  assert.deepEqual(f.notices, []);
  assert.equal((await f.store.read())[0].schedules[0].lastStatus, "completed");
});

test("inspection dispatch checks the live agent and pinned legacy workspace after the host lookup", async t => {
  for (const change of ["agent", "workspace"]) {
    const f = await fixture(t);
    const scheduler = f.scheduler(f.store);
    const rule = await scheduler.upsert(f.bot.id, draft);
    const ref = f.paseo.workspaces.ref.bind(f.paseo.workspaces);
    f.paseo.workspaces.ref = target => {
      const handle = ref(target);
      const refresh = handle.refresh.bind(handle);
      handle.refresh = async () => {
        if (change === "agent") f.setBusy();
        else await f.store.transaction(([bot]) => { bot.activeWorkspaceId = "other"; });
        return refresh();
      };
      return handle;
    };
    const result = await scheduler.runNow(f.bot.id, rule.id, f.paseo);
    assert.equal(result.lastStatus, change === "agent" ? "skipped_busy" : "skipped_unavailable");
    assert.equal(result.pendingRun, undefined);
    assert.deepEqual(f.sent, []);
  }
});
