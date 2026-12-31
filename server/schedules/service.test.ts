import type { PluginServerContext } from "@getpaseo/plugin/server";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, open, rename, rm, symlink, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { after, test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type { ScheduleFeedPayload } from "../../shared/schedules";
import { registerLocalTs } from "../../test-support/local-ts.mjs";

const loader = registerLocalTs();
after(() => {
  loader.deregister();
});

const { ScheduleFeedPayloadSchema, readSchedules, watchSchedules } = await import("../../shared/schedules");
const {
  MAX_SCHEDULE_FILE_BYTES,
  MAX_SCHEDULE_FILES,
  createScheduleCollector,
} = await import("./collector");
const { registerSchedules } = await import("./service");

interface RawRunInput {
  id: string;
  scheduledFor: string;
  startedAt?: string | null;
  endedAt?: string | null;
  status: string;
  error?: string;
  output?: string;
  logs?: string;
}

function makeRawPaseoRecord(options: {
  id: string;
  name: string;
  targetType?: "agent" | "new-agent";
  status?: string;
  expression?: string;
  timezone?: string;
  nextRunAt?: string | null;
  runs?: RawRunInput[];
  extra?: Record<string, unknown>;
}) {
  return {
    id: options.id,
    name: options.name,
    status: options.status ?? "active",
    cadence: {
      type: "cron",
      expression: options.expression ?? "*/5 * * * *",
      timezone: options.timezone ?? "Asia/Singapore",
    },
    target: {
      type: options.targetType ?? "new-agent",
      agentId: "agent-internal-secret-id",
      cwd: "/private/workspace/secret",
      prompt: "TOP_SECRET_TARGET_PROMPT_DO_NOT_EXPOSE",
    },
    nextRunAt: options.nextRunAt === undefined ? "2026-12-28T09:35:00Z" : options.nextRunAt,
    runs: options.runs ?? [],
    ...(options.extra ?? {}),
  };
}

async function createTempDir(t: TestContext, prefix = "schedules-test-"): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function waitForCondition(check: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await delay(15);
  }
  assert.ok(check(), `Timed out waiting for condition after ${timeoutMs}ms`);
}

function createDeferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

function createMockServer() {
  const handlers = new Map<string, (...args: unknown[]) => unknown>();
  const server = {
    handle(def: { name: string }, handler: (...args: unknown[]) => unknown) {
      handlers.set(def.name, handler);
    },
  } as unknown as PluginServerContext;

  return {
    server,
    async callRead(input: { resetBaseline?: boolean } = {}): Promise<ScheduleFeedPayload> {
      const fn = handlers.get(readSchedules.name);
      assert.ok(fn, "schedules.read handler must be registered");
      return (await fn(input, {})) as ScheduleFeedPayload;
    },
    openWatch(
      push: (payload: ScheduleFeedPayload) => Promise<void>,
      signal: AbortSignal,
      input: { generation?: number } = {},
    ): void {
      const fn = handlers.get(watchSchedules.name);
      assert.ok(fn, "schedules.watch handler must be registered");
      fn(input, { push, signal });
    },
  };
}

test("collects schedules/heartbeats, strips secrets, increments seq, and cleans up planFirstObserved on recovery", async (t) => {
  const dir = await createTempDir(t);
  let clock = Date.parse("2026-12-28T09:30:00Z");

  await writeFile(
    join(dir, "a1b2c3d4.json"),
    JSON.stringify(
      makeRawPaseoRecord({
        id: "a1b2c3d4",
        name: "巡检计划",
        targetType: "new-agent",
        runs: [
          {
            id: "run-1",
            scheduledFor: "2026-12-28T09:25:00Z",
            startedAt: "2026-12-28T09:25:01Z",
            endedAt: "2026-12-28T09:25:10Z",
            status: "succeeded",
            output: "RAW_STDOUT_TOKEN_SHOULD_NEVER_APPEAR",
            logs: "SENSITIVE_LOG_PAYLOAD_12345",
          },
        ],
        extra: {
          prompt: "ROOT_SECRET_PROMPT_VALUE",
          apiKey: "sk-secret-key-99999",
          credentials: { password: "super-secret-password" },
          env: { AUTH_TOKEN: "bearer-secret-token" },
        },
      }),
    ),
  );

  await writeFile(
    join(dir, "7976cd3b.json"),
    JSON.stringify(
      makeRawPaseoRecord({
        id: "7976cd3b",
        name: "会话心跳",
        targetType: "agent",
        status: "completed",
        nextRunAt: null,
        runs: [
          {
            id: "hb-1",
            scheduledFor: "2026-12-28T09:20:00Z",
            startedAt: "2026-12-28T09:20:01Z",
            endedAt: "2026-12-28T09:20:02Z",
            status: "failed",
            error: "Working directory /secret/private/repo no longer exists",
            output: "HEARTBEAT_RAW_LOG_LEAK",
          },
        ],
      }),
    ),
  );

  const planFile = join(dir, "deadbeef.json");
  await writeFile(
    planFile,
    JSON.stringify(
      makeRawPaseoRecord({
        id: "deadbeef",
        name: "缺少下次时间任务",
        targetType: "new-agent",
        status: "active",
        nextRunAt: null,
        runs: [],
      }),
    ),
  );

  const collector = createScheduleCollector({ schedulesDir: dir, now: () => clock, enableWatch: false });
  t.after(() => collector.close());

  const first = ScheduleFeedPayloadSchema.parse(await collector.readNow());
  assert.equal(first.seq, 1);
  assert.equal(first.datasetKind, "live");
  assert.equal(first.asOf, "2026-12-28T09:30:00Z");
  assert.equal(first.lastTrustedAsOf, "2026-12-28T09:30:00Z");
  assert.equal(first.sourceDirLabel, "~/.paseo/schedules");
  assert.equal(first.skippedFiles, undefined);
  assert.equal(first.tasks.length, 3);

  const heartbeat = first.tasks.find((task) => task.id === "paseo.heartbeat.7976cd3b");
  const schedule = first.tasks.find((task) => task.id === "paseo.schedule.a1b2c3d4");
  assert.ok(heartbeat && schedule);
  assert.equal(heartbeat.runs[0]?.code, "CWD_MISSING");
  assert.equal(schedule.runs[0]?.health, "unknown");

  const serialized = JSON.stringify(first);
  for (const forbidden of [
    "TOP_SECRET_TARGET_PROMPT_DO_NOT_EXPOSE",
    "ROOT_SECRET_PROMPT_VALUE",
    "sk-secret-key-99999",
    "super-secret-password",
    "bearer-secret-token",
    "RAW_STDOUT_TOKEN_SHOULD_NEVER_APPEAR",
    "SENSITIVE_LOG_PAYLOAD_12345",
    "HEARTBEAT_RAW_LOG_LEAK",
    "agent-internal-secret-id",
    "/private/workspace/secret",
    "/secret/private/repo",
  ]) {
    assert.equal(serialized.includes(forbidden), false, `Sensitive content leaked: ${forbidden}`);
  }

  const key = "paseo.schedule.deadbeef::plan::MISSING_NEXT_AT::rev0";
  assert.equal(first.planFirstObserved?.[key], "2026-12-28T09:30:00Z");

  clock = Date.parse("2026-12-28T09:35:00Z");
  const second = await collector.readNow();
  assert.equal(second.seq, 2);
  assert.equal(second.planFirstObserved?.[key], "2026-12-28T09:30:00Z");

  await writeFile(
    planFile,
    JSON.stringify(
      makeRawPaseoRecord({
        id: "deadbeef",
        name: "缺少下次时间任务",
        status: "active",
        nextRunAt: "2026-12-28T09:45:00Z",
        runs: [],
      }),
    ),
  );
  clock = Date.parse("2026-12-28T09:40:00Z");
  const resolved = await collector.readNow();
  assert.equal(resolved.seq, 3);
  assert.equal(resolved.planFirstObserved?.[key], undefined);

  await writeFile(
    planFile,
    JSON.stringify(
      makeRawPaseoRecord({
        id: "deadbeef",
        name: "缺少下次时间任务",
        status: "active",
        nextRunAt: null,
        runs: [],
      }),
    ),
  );
  clock = Date.parse("2026-12-28T09:50:00Z");
  const reappeared = await collector.readNow();
  assert.equal(reappeared.seq, 4);
  assert.equal(reappeared.planFirstObserved?.[key], "2026-12-28T09:50:00Z");
});

test("B1: handles symlinks, directories, FIFO pipes without blocking, oversized files, and skippedFiles count", async (t) => {
  const dir = await createTempDir(t);
  const externalDir = await createTempDir(t, "schedules-ext-");

  await writeFile(
    join(dir, "1111aaaa.json"),
    JSON.stringify(makeRawPaseoRecord({ id: "1111aaaa", name: "唯一合法任务" })),
  );
  await writeFile(join(dir, "notes.txt"), "ignored");
  await writeFile(join(dir, "1234.json"), JSON.stringify(makeRawPaseoRecord({ id: "12345678", name: "短文件名" })));
  await mkdir(join(dir, "2222bbbb.json"));
  await writeFile(
    join(externalDir, "3333cccc.json"),
    JSON.stringify(makeRawPaseoRecord({ id: "3333cccc", name: "符号链接目标" })),
  );
  await symlink(join(externalDir, "3333cccc.json"), join(dir, "3333cccc.json"));
  await writeFile(join(dir, "4444dddd.json"), "{ invalid json");
  await writeFile(join(dir, "5555eeee.json"), JSON.stringify({ notAPaseoSchedule: true }));

  const oversizedPath = join(dir, "6666ffff.json");
  await writeFile(oversizedPath, "");
  await truncate(oversizedPath, MAX_SCHEDULE_FILE_BYTES + 1);

  if (process.platform !== "win32") {
    execFileSync("mkfifo", [join(dir, "7777aaaa.json")]);
  }

  const collector = createScheduleCollector({
    schedulesDir: dir,
    now: () => Date.parse("2026-12-28T09:30:00Z"),
    enableWatch: false,
  });
  t.after(() => collector.close());

  const payload = ScheduleFeedPayloadSchema.parse(await collector.readNow());
  assert.equal(payload.datasetKind, "live");
  assert.equal(payload.tasks.length, 1);
  assert.equal(payload.tasks[0]?.id, "paseo.schedule.1111aaaa");
  assert.equal(payload.skippedFiles, 3);
});

test("B1: enforces symlink directory rejection, 48MB total limit, 500 file limit, duplicate task ID, and honest initial stale", async (t) => {
  const baseDir = await createTempDir(t);

  const realTarget = join(baseDir, "real-target");
  await mkdir(realTarget);
  await writeFile(
    join(realTarget, "aa000001.json"),
    JSON.stringify(makeRawPaseoRecord({ id: "aa000001", name: "目标目录任务" })),
  );
  const symlinkDir = join(baseDir, "symlink-schedules");
  await symlink(realTarget, symlinkDir);

  const symlinkCollector = createScheduleCollector({
    schedulesDir: symlinkDir,
    now: () => Date.parse("2026-12-28T10:00:00Z"),
  });
  t.after(() => symlinkCollector.close());

  const symlinkPayload = ScheduleFeedPayloadSchema.parse(await symlinkCollector.readNow());
  assert.equal(symlinkPayload.datasetKind, "stale");
  assert.equal(symlinkPayload.lastTrustedAsOf, null);
  assert.deepEqual(symlinkPayload.tasks, []);
  assert.match(symlinkPayload.error ?? "", /符号链接/);

  const dupDir = join(baseDir, "dup-schedules");
  await mkdir(dupDir);
  await writeFile(
    join(dupDir, "aa000001.json"),
    JSON.stringify(makeRawPaseoRecord({ id: "aa000001", name: "重复任务 1" })),
  );
  await writeFile(
    join(dupDir, "bb000002.json"),
    JSON.stringify(makeRawPaseoRecord({ id: "aa000001", name: "重复任务 2" })),
  );
  const dupCollector = createScheduleCollector({
    schedulesDir: dupDir,
    now: () => Date.parse("2026-12-28T10:01:00Z"),
    enableWatch: false,
  });
  t.after(() => dupCollector.close());

  const dupPayload = await dupCollector.readNow();
  assert.equal(dupPayload.datasetKind, "stale");
  assert.equal(dupPayload.lastTrustedAsOf, null);
  assert.match(dupPayload.error ?? "", /重复 ID/);

  const manyDir = join(baseDir, "many-schedules");
  await mkdir(manyDir);
  const sampleJson = JSON.stringify(makeRawPaseoRecord({ id: "00000001", name: "占位" }));
  await Promise.all(
    Array.from({ length: MAX_SCHEDULE_FILES + 1 }, (_, idx) => {
      const hex = idx.toString(16).padStart(8, "0");
      return writeFile(join(manyDir, `${hex}.json`), sampleJson);
    }),
  );
  const manyCollector = createScheduleCollector({
    schedulesDir: manyDir,
    now: () => Date.parse("2026-12-28T10:02:00Z"),
    enableWatch: false,
  });
  t.after(() => manyCollector.close());

  const manyPayload = await manyCollector.readNow();
  assert.equal(manyPayload.datasetKind, "stale");
  assert.equal(manyPayload.lastTrustedAsOf, null);
  assert.match(manyPayload.error ?? "", /500/);

  const totalDir = join(baseDir, "total-schedules");
  await mkdir(totalDir);
  const thirteenMb = 13 * 1024 * 1024;
  for (let i = 1; i <= 4; i += 1) {
    const filePath = join(totalDir, `0000000${i}.json`);
    await writeFile(filePath, "");
    await truncate(filePath, thirteenMb);
  }
  const totalCollector = createScheduleCollector({
    schedulesDir: totalDir,
    now: () => Date.parse("2026-12-28T10:03:00Z"),
    enableWatch: false,
  });
  t.after(() => totalCollector.close());

  const totalPayload = await totalCollector.readNow();
  assert.equal(totalPayload.datasetKind, "stale");
  assert.equal(totalPayload.lastTrustedAsOf, null);
  assert.match(totalPayload.error ?? "", /48 MB/);
});

test("handles missing and empty directories gracefully on startup and delivers once late-created", async (t) => {
  const baseDir = await createTempDir(t);
  const missingDir = join(baseDir, "does-not-exist");
  const emptyDir = join(baseDir, "empty-schedules");
  await mkdir(emptyDir);

  let clock = Date.parse("2026-12-28T09:00:00Z");
  const missingCollector = createScheduleCollector({
    schedulesDir: missingDir,
    now: () => {
      clock += 1000;
      return clock;
    },
    pollIntervalMs: 30,
    debounceMs: 15,
  });
  t.after(() => missingCollector.close());

  const events: ScheduleFeedPayload[] = [];
  const stop = missingCollector.subscribe((payload) => {
    events.push(payload);
  });
  t.after(stop);

  await waitForCondition(() => events.length >= 1);
  assert.equal(events[0]?.datasetKind, "live");
  assert.deepEqual(events[0]?.tasks, []);
  assert.equal(events[0]?.sourceDirLabel, "~/.paseo/schedules");

  await mkdir(missingDir);
  await writeFile(
    join(missingDir, "ee000001.json"),
    JSON.stringify(makeRawPaseoRecord({ id: "ee000001", name: "延迟创建目录任务" })),
  );

  await waitForCondition(() => events.some((item) => item.tasks.length === 1));
  assert.equal(events.at(-1)?.tasks[0]?.id, "paseo.schedule.ee000001");

  const emptyCollector = createScheduleCollector({
    schedulesDir: emptyDir,
    now: () => Date.parse("2026-12-28T09:01:00Z"),
    enableWatch: false,
  });
  t.after(() => emptyCollector.close());

  const emptyPayload = ScheduleFeedPayloadSchema.parse(await emptyCollector.readNow());
  assert.equal(emptyPayload.datasetKind, "live");
  assert.deepEqual(emptyPayload.tasks, []);
  assert.equal(emptyPayload.lastTrustedAsOf, "2026-12-28T09:01:00Z");
});

test("B2 + S1: coalesces slow subscriber queue to 1 pending, guarantees zero push after close(), and refreshes on idle resume", async (t) => {
  const dir = await createTempDir(t);
  const file = join(dir, "aa000001.json");
  await writeFile(
    file,
    JSON.stringify(makeRawPaseoRecord({ id: "aa000001", name: "队列测试 0" })),
  );

  let clock = Date.parse("2026-12-28T11:00:00Z");
  const collector = createScheduleCollector({
    schedulesDir: dir,
    now: () => {
      clock += 1000;
      return clock;
    },
    pollIntervalMs: 60_000,
    enableWatch: false,
  });
  t.after(() => collector.close());

  const firstPushGate = createDeferred<void>();
  const received: ScheduleFeedPayload[] = [];
  let pushCount = 0;

  const unsub = collector.subscribe(async (payload) => {
    pushCount += 1;
    received.push(payload);
    if (pushCount === 1) {
      await firstPushGate.promise;
    }
  });

  await waitForCondition(() => received.length === 1);

  for (let i = 1; i <= 5; i += 1) {
    await writeFile(
      file,
      JSON.stringify(makeRawPaseoRecord({ id: "aa000001", name: `队列测试 ${i}` })),
    );
    await collector.readNow();
  }

  assert.equal(received.length, 1);
  firstPushGate.resolve();
  await waitForCondition(() => received.length === 2);
  await delay(40);
  assert.equal(received.length, 2);
  assert.equal(received[1]?.tasks[0]?.title, "队列测试 5");
  assert.ok(received[1]!.seq > received[0]!.seq);

  unsub();

  clock = Date.parse("2026-12-28T11:30:00Z");
  const resumed: ScheduleFeedPayload[] = [];
  const unsub2 = collector.subscribe((payload) => {
    resumed.push(payload);
  });
  await waitForCondition(() => resumed.length === 1);
  assert.equal(resumed[0]?.asOf, "2026-12-28T11:30:01Z");
  assert.ok(resumed[0]!.seq > received[1]!.seq);
  unsub2();

  const closeGate = createDeferred<void>();
  const postCloseReceived: ScheduleFeedPayload[] = [];
  collector.subscribe(async (payload) => {
    postCloseReceived.push(payload);
    await closeGate.promise;
  });
  await waitForCondition(() => postCloseReceived.length === 1);

  await writeFile(
    file,
    JSON.stringify(makeRawPaseoRecord({ id: "aa000001", name: "关闭前排队快照" })),
  );
  await collector.readNow();

  await collector.close();
  await collector.close();
  closeGate.resolve();
  await delay(60);

  assert.equal(postCloseReceived.length, 1);
});

test("B3 + #9: blocks 3-stage terminal regression and terminal-to-terminal tampering, allows rolling eviction, and supports resetBaseline", async (t) => {
  const dir = await createTempDir(t);
  const fileA = join(dir, "cc000001.json");
  const fileB = join(dir, "cc000002.json");

  await writeFile(
    fileA,
    JSON.stringify(
      makeRawPaseoRecord({
        id: "cc000001",
        name: "单调保护任务 A",
        runs: [
          {
            id: "r1",
            scheduledFor: "2026-12-28T12:00:00Z",
            startedAt: "2026-12-28T12:00:01Z",
            endedAt: "2026-12-28T12:00:05Z",
            status: "failed",
            error: "boom",
          },
          {
            id: "r2",
            scheduledFor: "2026-12-28T12:05:00Z",
            startedAt: "2026-12-28T12:05:01Z",
            endedAt: "2026-12-28T12:05:06Z",
            status: "succeeded",
          },
        ],
      }),
    ),
  );
  await writeFile(
    fileB,
    JSON.stringify(makeRawPaseoRecord({ id: "cc000002", name: "可删除任务 B" })),
  );

  let clock = Date.parse("2026-12-28T12:06:00Z");
  const scriptStoreDir = await createTempDir(t, "script-store-");
  const mock = createMockServer();
  const cleanup = registerSchedules(mock.server, {
    schedulesDir: dir,
    scriptStorePath: join(scriptStoreDir, "script-schedules.json"),
    now: () => clock,
    enableWatch: false,
  });
  t.after(() => cleanup());

  const t1 = await mock.callRead();
  assert.equal(t1.datasetKind, "live");
  assert.equal(t1.tasks.length, 2);

  await writeFile(
    fileA,
    JSON.stringify(
      makeRawPaseoRecord({
        id: "cc000001",
        name: "单调保护任务 A",
        runs: [
          {
            id: "r2",
            scheduledFor: "2026-12-28T12:05:00Z",
            startedAt: "2026-12-28T12:05:01Z",
            endedAt: "2026-12-28T12:05:06Z",
            status: "succeeded",
          },
          {
            id: "r3",
            scheduledFor: "2026-12-28T12:10:00Z",
            startedAt: "2026-12-28T12:10:01Z",
            endedAt: "2026-12-28T12:10:04Z",
            status: "succeeded",
          },
        ],
      }),
    ),
  );
  clock = Date.parse("2026-12-28T12:11:00Z");
  const t2 = await mock.callRead();
  assert.equal(t2.datasetKind, "live");
  assert.equal(t2.lastTrustedAsOf, "2026-12-28T12:11:00Z");

  await writeFile(
    fileA,
    JSON.stringify(
      makeRawPaseoRecord({
        id: "cc000001",
        name: "单调保护任务 A",
        runs: [
          {
            id: "r1",
            scheduledFor: "2026-12-28T12:00:00Z",
            startedAt: "2026-12-28T12:00:01Z",
            endedAt: null,
            status: "running",
          },
          {
            id: "r2",
            scheduledFor: "2026-12-28T12:05:00Z",
            startedAt: "2026-12-28T12:05:01Z",
            endedAt: "2026-12-28T12:05:06Z",
            status: "succeeded",
          },
          {
            id: "r3",
            scheduledFor: "2026-12-28T12:10:00Z",
            startedAt: "2026-12-28T12:10:01Z",
            endedAt: "2026-12-28T12:10:04Z",
            status: "succeeded",
          },
        ],
      }),
    ),
  );
  clock = Date.parse("2026-12-28T12:12:00Z");
  const t3ThreeStage = await mock.callRead();
  assert.equal(t3ThreeStage.datasetKind, "stale");
  assert.equal(t3ThreeStage.lastTrustedAsOf, "2026-12-28T12:11:00Z");
  assert.match(t3ThreeStage.error ?? "", /终态退回运行态/);

  await writeFile(
    fileA,
    JSON.stringify(
      makeRawPaseoRecord({
        id: "cc000001",
        name: "单调保护任务 A",
        runs: [
          {
            id: "r2",
            scheduledFor: "2026-12-28T12:05:00Z",
            startedAt: "2026-12-28T12:05:01Z",
            endedAt: "2026-12-28T12:05:06Z",
            status: "failed",
            error: "tampered",
          },
          {
            id: "r3",
            scheduledFor: "2026-12-28T12:10:00Z",
            startedAt: "2026-12-28T12:10:01Z",
            endedAt: "2026-12-28T12:10:04Z",
            status: "succeeded",
          },
        ],
      }),
    ),
  );
  clock = Date.parse("2026-12-28T12:13:00Z");
  const t4Tampered = await mock.callRead();
  assert.equal(t4Tampered.datasetKind, "stale");
  assert.equal(t4Tampered.lastTrustedAsOf, "2026-12-28T12:11:00Z");
  assert.match(t4Tampered.error ?? "", /终态异常变更/);

  await writeFile(
    fileA,
    JSON.stringify(
      makeRawPaseoRecord({
        id: "cc000001",
        name: "单调保护任务 A",
        runs: [
          {
            id: "r2",
            scheduledFor: "2026-12-28T12:05:00Z",
            startedAt: "2026-12-28T12:05:01Z",
            endedAt: "2026-12-28T12:05:06Z",
            status: "succeeded",
          },
          {
            id: "r3",
            scheduledFor: "2026-12-28T12:10:00Z",
            startedAt: "2026-12-28T12:10:01Z",
            endedAt: "2026-12-28T12:10:04Z",
            status: "succeeded",
          },
        ],
      }),
    ),
  );
  await rm(fileB);
  clock = Date.parse("2026-12-28T12:14:00Z");
  const t5Missing = await mock.callRead();
  assert.equal(t5Missing.datasetKind, "stale");
  assert.equal(t5Missing.tasks.length, 2);
  assert.match(t5Missing.error ?? "", /任务丢失/);

  clock = Date.parse("2026-12-28T12:15:00Z");
  const t6Reset = await mock.callRead({ resetBaseline: true });
  assert.equal(t6Reset.datasetKind, "live");
  assert.equal(t6Reset.lastTrustedAsOf, "2026-12-28T12:15:00Z");
  assert.equal(t6Reset.tasks.length, 1);
  assert.equal(t6Reset.tasks[0]?.id, "paseo.schedule.cc000001");
  assert.equal(t6Reset.error, undefined);
});

test("registerSchedules watchSchedules pushes live updates, respects generation reconnect, and stops on abort", async (t) => {
  const dir = await createTempDir(t);
  const file = join(dir, "dd000001.json");
  await writeFile(
    file,
    JSON.stringify(makeRawPaseoRecord({ id: "dd000001", name: "实时订阅任务" })),
  );

  let clock = Date.parse("2026-12-28T13:00:00Z");
  const scriptStoreDir = await createTempDir(t, "script-store-");
  const mock = createMockServer();
  const cleanup = registerSchedules(mock.server, {
    schedulesDir: dir,
    scriptStorePath: join(scriptStoreDir, "script-schedules.json"),
    now: () => {
      clock += 1000;
      return clock;
    },
    pollIntervalMs: 40,
    debounceMs: 20,
  });
  t.after(() => cleanup());

  const received: ScheduleFeedPayload[] = [];
  const controller = new AbortController();
  mock.openWatch(
    async (payload) => {
      received.push(payload);
    },
    controller.signal,
    { generation: 0 },
  );

  await waitForCondition(() => received.length >= 1);
  assert.equal(received[0]?.tasks.length, 1);

  const reconnectReceived: ScheduleFeedPayload[] = [];
  const controller2 = new AbortController();
  mock.openWatch(
    async (payload) => {
      reconnectReceived.push(payload);
    },
    controller2.signal,
    { generation: 1 },
  );
  await waitForCondition(() => reconnectReceived.length >= 1);
  assert.ok(reconnectReceived[0]!.seq > received[0]!.seq);

  await writeFile(
    file,
    JSON.stringify(
      makeRawPaseoRecord({
        id: "dd000001",
        name: "实时订阅任务",
        runs: [
          {
            id: "run-new",
            scheduledFor: "2026-12-28T13:00:00Z",
            startedAt: "2026-12-28T13:00:01Z",
            endedAt: "2026-12-28T13:00:03Z",
            status: "succeeded",
          },
        ],
      }),
    ),
  );
  await waitForCondition(() => received.some((item) => item.tasks[0]?.runs.length === 1));

  controller.abort();
  controller2.abort();
  const countAtAbort = received.length;

  await writeFile(
    join(dir, "dd000002.json"),
    JSON.stringify(makeRawPaseoRecord({ id: "dd000002", name: "中止后新增" })),
  );
  await delay(100);
  assert.equal(received.length, countAtAbort);
});

test("degrades to stale on directory deletion or clock regression and recovers to live", async (t) => {
  const baseDir = await createTempDir(t);
  const dir = join(baseDir, "schedules");
  await mkdir(dir);

  const fileA = join(dir, "bb000001.json");
  const validA = JSON.stringify(makeRawPaseoRecord({ id: "bb000001", name: "核心巡检 A" }));
  await writeFile(fileA, validA);

  let clock = Date.parse("2026-12-28T14:00:00Z");
  const collector = createScheduleCollector({
    schedulesDir: dir,
    now: () => clock,
    enableWatch: false,
  });
  t.after(() => collector.close());

  const initial = await collector.readNow();
  assert.equal(initial.datasetKind, "live");
  assert.equal(initial.lastTrustedAsOf, "2026-12-28T14:00:00Z");

  await rm(dir, { recursive: true, force: true });
  clock = Date.parse("2026-12-28T14:01:00Z");
  const deleted = await collector.readNow();
  assert.equal(deleted.datasetKind, "stale");
  assert.equal(deleted.lastTrustedAsOf, "2026-12-28T14:00:00Z");
  assert.equal(deleted.tasks.length, 1);
  assert.match(deleted.error ?? "", /目录/);

  await mkdir(dir);
  await writeFile(fileA, validA);
  clock = Date.parse("2026-12-28T14:02:00Z");
  const recovered = await collector.readNow();
  assert.equal(recovered.datasetKind, "live");
  assert.equal(recovered.lastTrustedAsOf, "2026-12-28T14:02:00Z");

  clock = Date.parse("2026-12-28T14:01:30Z");
  const backwards = await collector.readNow();
  assert.equal(backwards.datasetKind, "stale");
  assert.equal(backwards.lastTrustedAsOf, "2026-12-28T14:02:00Z");
  assert.match(backwards.error ?? "", /时间倒退/);
});

test("B1: deducts bytes read before mid-read I/O error from total budget and rejects mid-scan dir swap", async (t) => {
  const baseDir = await createTempDir(t);
  const dir = join(baseDir, "io-budget");
  await mkdir(dir);

  const file1 = join(dir, "00000001.json");
  const file2 = join(dir, "00000002.json");
  const file3 = join(dir, "00000003.json");
  const validPayload = JSON.stringify(makeRawPaseoRecord({ id: "00000003", name: "正常任务" }));
  await writeFile(file1, validPayload);
  await writeFile(file2, validPayload);
  await writeFile(file3, validPayload);

  const openFileWithPartialError = async (filePath: string, flags: number) => {
    const name = basename(filePath);
    if (name === "00000001.json" || name === "00000002.json") {
      let step = 0;
      return {
        stat: async () => ({
          isFile: () => true,
          size: 1_000,
        }),
        read: async (buf: Buffer) => {
          step += 1;
          if (step <= 4) {
            return { bytesRead: Math.min(buf.length, 400) };
          }
          throw Object.assign(new Error("simulated EIO"), { code: "EIO" });
        },
        close: async () => undefined,
      };
    }
    return open(filePath, flags);
  };

  const budgetCollector = createScheduleCollector({
    schedulesDir: dir,
    now: () => Date.parse("2026-12-28T15:00:00Z"),
    enableWatch: false,
    maxFileBytes: 2_000,
    maxTotalBytes: 3_000,
    openFile: openFileWithPartialError,
  });
  t.after(() => budgetCollector.close());

  const overBudget = await budgetCollector.readNow();
  assert.equal(overBudget.datasetKind, "stale");
  assert.equal(overBudget.lastTrustedAsOf, null);
  assert.match(overBudget.error ?? "", /48 MB/);

  const swapDir = join(baseDir, "swap-target");
  const replacementDir = join(baseDir, "replacement-dir");
  const backupDir = join(baseDir, "backup-dir");
  await mkdir(swapDir);
  await mkdir(replacementDir);
  await writeFile(
    join(swapDir, "11111111.json"),
    JSON.stringify(makeRawPaseoRecord({ id: "11111111", name: "替换前任务" })),
  );
  await writeFile(
    join(replacementDir, "11111111.json"),
    JSON.stringify(makeRawPaseoRecord({ id: "11111111", name: "替换后任务" })),
  );

  let swapped = false;
  const swapCollector = createScheduleCollector({
    schedulesDir: swapDir,
    now: () => Date.parse("2026-12-28T15:05:00Z"),
    enableWatch: false,
    openFile: async (filePath, flags) => {
      const fh = await open(filePath, flags);
      if (!swapped) {
        swapped = true;
        await rename(swapDir, backupDir);
        await rename(replacementDir, swapDir);
      }
      return fh;
    },
  });
  t.after(() => swapCollector.close());

  const swapResult = await swapCollector.readNow();
  assert.equal(swapResult.datasetKind, "stale");
  assert.match(swapResult.error ?? "", /扫描期间定时任务目录发生变更/);
});

test("B3: isolates evicted terminal index per task across 6 tasks (2 + 5x2000 runs) without cross-task eviction", async (t) => {
  const dir = await createTempDir(t);
  const task1File = join(dir, "00000001.json");

  const makeHeavyRuns = (prefix: string, baseIsoMs: number, count: number): RawRunInput[] =>
    Array.from({ length: count }, (_, idx) => {
      const sched = new Date(baseIsoMs + idx * 60_000).toISOString().replace(".000Z", "Z");
      const start = new Date(baseIsoMs + idx * 60_000 + 1_000).toISOString().replace(".000Z", "Z");
      const end = new Date(baseIsoMs + idx * 60_000 + 5_000).toISOString().replace(".000Z", "Z");
      return {
        id: `${prefix}-${idx}`,
        scheduledFor: sched,
        startedAt: start,
        endedAt: end,
        status: "succeeded",
      };
    });

  await writeFile(
    task1File,
    JSON.stringify(
      makeRawPaseoRecord({
        id: "00000001",
        name: "受保护任务 1",
        runs: [
          {
            id: "target-r1",
            scheduledFor: "2026-12-28T08:00:00Z",
            startedAt: "2026-12-28T08:00:01Z",
            endedAt: "2026-12-28T08:00:05Z",
            status: "failed",
            error: "boom",
          },
          {
            id: "target-r2",
            scheduledFor: "2026-12-28T08:05:00Z",
            startedAt: "2026-12-28T08:05:01Z",
            endedAt: "2026-12-28T08:05:05Z",
            status: "succeeded",
          },
        ],
      }),
    ),
  );

  const baseMs = Date.parse("2026-12-20T00:00:00Z");
  await Promise.all(
    [2, 3, 4, 5, 6].map((n) => {
      const hex = n.toString(16).padStart(8, "0");
      return writeFile(
        join(dir, `${hex}.json`),
        JSON.stringify(
          makeRawPaseoRecord({
            id: hex,
            name: `大历史任务 ${n}`,
            runs: makeHeavyRuns(`h${n}`, baseMs, 2000),
          }),
        ),
      );
    }),
  );

  let clock = Date.parse("2026-12-28T16:00:00Z");
  const collector = createScheduleCollector({
    schedulesDir: dir,
    now: () => clock,
    enableWatch: false,
  });
  t.after(() => collector.close());

  const t1 = await collector.readNow();
  assert.equal(t1.datasetKind, "live");
  assert.equal(t1.tasks.length, 6);

  await writeFile(
    task1File,
    JSON.stringify(
      makeRawPaseoRecord({
        id: "00000001",
        name: "受保护任务 1",
        runs: [
          {
            id: "target-r2",
            scheduledFor: "2026-12-28T08:05:00Z",
            startedAt: "2026-12-28T08:05:01Z",
            endedAt: "2026-12-28T08:05:05Z",
            status: "succeeded",
          },
        ],
      }),
    ),
  );
  await Promise.all(
    [2, 3, 4, 5, 6].map((n) => {
      const hex = n.toString(16).padStart(8, "0");
      return writeFile(
        join(dir, `${hex}.json`),
        JSON.stringify(
          makeRawPaseoRecord({
            id: hex,
            name: `大历史任务 ${n}`,
            runs: makeHeavyRuns(`h${n}`, baseMs + 600 * 60_000, 2000),
          }),
        ),
      );
    }),
  );
  clock = Date.parse("2026-12-28T16:05:00Z");
  const t2 = await collector.readNow();
  assert.equal(t2.datasetKind, "live");
  assert.equal(t2.lastTrustedAsOf, "2026-12-28T16:05:00Z");

  await writeFile(
    task1File,
    JSON.stringify(
      makeRawPaseoRecord({
        id: "00000001",
        name: "受保护任务 1",
        runs: [
          {
            id: "target-r1",
            scheduledFor: "2026-12-28T08:00:00Z",
            startedAt: "2026-12-28T08:00:01Z",
            endedAt: null,
            status: "running",
          },
          {
            id: "target-r2",
            scheduledFor: "2026-12-28T08:05:00Z",
            startedAt: "2026-12-28T08:05:01Z",
            endedAt: "2026-12-28T08:05:05Z",
            status: "succeeded",
          },
        ],
      }),
    ),
  );
  clock = Date.parse("2026-12-28T16:10:00Z");
  const t3 = await collector.readNow();
  assert.equal(t3.datasetKind, "stale");
  assert.equal(t3.lastTrustedAsOf, "2026-12-28T16:05:00Z");
  assert.match(t3.error ?? "", /终态退回运行态/);
});

test("N1 + I2: rejects resetBaseline when skippedFiles > 0 and emits stable instanceId per collector instance", async (t) => {
  const dir = await createTempDir(t);
  const fileA = join(dir, "aa111111.json");
  const fileB = join(dir, "bb222222.json");
  await writeFile(fileA, JSON.stringify(makeRawPaseoRecord({ id: "aa111111", name: "任务 A" })));
  await writeFile(fileB, JSON.stringify(makeRawPaseoRecord({ id: "bb222222", name: "任务 B" })));

  let clock = Date.parse("2026-12-28T17:00:00Z");
  const collector1 = createScheduleCollector({
    schedulesDir: dir,
    now: () => clock,
    enableWatch: false,
  });
  t.after(() => collector1.close());

  const first = await collector1.readNow();
  assert.equal(first.datasetKind, "live");
  assert.equal(first.tasks.length, 2);
  assert.ok(first.instanceId && first.instanceId.length > 0);
  assert.equal(first.seq, 1);

  await writeFile(fileB, "{ broken json");
  clock = Date.parse("2026-12-28T17:01:00Z");
  const blockedReset = await collector1.readNow({ resetBaseline: true });
  assert.equal(blockedReset.datasetKind, "stale");
  assert.equal(blockedReset.lastTrustedAsOf, "2026-12-28T17:00:00Z");
  assert.equal(blockedReset.tasks.length, 2);
  assert.equal(blockedReset.skippedFiles, 1);
  assert.equal(blockedReset.instanceId, first.instanceId);
  assert.equal(blockedReset.seq, 2);
  assert.match(blockedReset.error ?? "", /禁止重建基线/);

  await rm(fileB);
  clock = Date.parse("2026-12-28T17:02:00Z");
  const allowedReset = await collector1.readNow({ resetBaseline: true });
  assert.equal(allowedReset.datasetKind, "live");
  assert.equal(allowedReset.lastTrustedAsOf, "2026-12-28T17:02:00Z");
  assert.equal(allowedReset.tasks.length, 1);
  assert.equal(allowedReset.skippedFiles, undefined);
  assert.equal(allowedReset.instanceId, first.instanceId);
  assert.equal(allowedReset.seq, 3);

  const collector2 = createScheduleCollector({
    schedulesDir: dir,
    now: () => clock,
    enableWatch: false,
  });
  t.after(() => collector2.close());

  const fromSecondInstance = await collector2.readNow();
  assert.equal(fromSecondInstance.seq, 1);
  assert.ok(fromSecondInstance.instanceId && fromSecondInstance.instanceId.length > 0);
  assert.notEqual(fromSecondInstance.instanceId, first.instanceId);
});

test("N1: rejects resetBaseline when open() fails with EOPNOTSUPP or post-enumeration ENOENT, allows clean deletion", async (t) => {
  const dir = await createTempDir(t);
  const fileA = join(dir, "aa111111.json");
  const fileB = join(dir, "bb222222.json");
  await writeFile(fileA, JSON.stringify(makeRawPaseoRecord({ id: "aa111111", name: "任务 A" })));
  await writeFile(fileB, JSON.stringify(makeRawPaseoRecord({ id: "bb222222", name: "任务 B" })));

  let injectedErrorCode: "EOPNOTSUPP" | "ENOENT" | null = null;
  let clock = Date.parse("2026-12-28T18:00:00Z");

  const collector = createScheduleCollector({
    schedulesDir: dir,
    now: () => clock,
    enableWatch: false,
    openFile: async (filePath, flags) => {
      if (injectedErrorCode && basename(filePath) === "bb222222.json") {
        throw Object.assign(new Error(`simulated ${injectedErrorCode}`), { code: injectedErrorCode });
      }
      return open(filePath, flags);
    },
  });
  t.after(() => collector.close());

  const initial = await collector.readNow();
  assert.equal(initial.datasetKind, "live");
  assert.equal(initial.tasks.length, 2);

  injectedErrorCode = "EOPNOTSUPP";
  clock = Date.parse("2026-12-28T18:01:00Z");
  const blockedOpNotSupp = await collector.readNow({ resetBaseline: true });
  assert.equal(blockedOpNotSupp.datasetKind, "stale");
  assert.equal(blockedOpNotSupp.lastTrustedAsOf, "2026-12-28T18:00:00Z");
  assert.equal(blockedOpNotSupp.tasks.length, 2);
  assert.equal(blockedOpNotSupp.skippedFiles, 1);
  assert.match(blockedOpNotSupp.error ?? "", /禁止重建基线/);

  injectedErrorCode = "ENOENT";
  clock = Date.parse("2026-12-28T18:02:00Z");
  const blockedEnoent = await collector.readNow({ resetBaseline: true });
  assert.equal(blockedEnoent.datasetKind, "stale");
  assert.equal(blockedEnoent.lastTrustedAsOf, "2026-12-28T18:00:00Z");
  assert.equal(blockedEnoent.tasks.length, 2);
  assert.equal(blockedEnoent.skippedFiles, undefined);
  assert.match(blockedEnoent.error ?? "", /禁止重建基线/);

  injectedErrorCode = null;
  await rm(fileB);
  clock = Date.parse("2026-12-28T18:03:00Z");
  const cleanReset = await collector.readNow({ resetBaseline: true });
  assert.equal(cleanReset.datasetKind, "live");
  assert.equal(cleanReset.lastTrustedAsOf, "2026-12-28T18:03:00Z");
  assert.equal(cleanReset.tasks.length, 1);
  assert.equal(cleanReset.tasks[0]?.id, "paseo.schedule.aa111111");
  assert.equal(cleanReset.error, undefined);
});


