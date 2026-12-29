import assert from "node:assert/strict";
import { after, test } from "node:test";
import { registerLocalTs } from "../test-support/local-ts.mjs";

const loader = registerLocalTs();
after(() => {
  loader.deregister();
});

const {
  SCHEDULES_SCREEN_ID,
  ScheduleFeedPayloadSchema,
  SchedulePolicySchema,
  ScheduleSnapshotV1Schema,
  isValidUtcDateTime,
  readSchedules,
  watchSchedules,
} = await import("./schedules");

const {
  DEMO_SCHEDULE_OVERLAY,
  DEMO_SCHEDULE_SNAPSHOT,
  SCHEDULE_DRAFT_TEMPLATES,
  analyzeSteps,
  applyWriteGuardrails,
  buildScheduleViewModel,
  buildVerdictSentence,
  computeNextTriggers,
  createScheduleDraftFields,
  fromPaseoScheduleRecord,
  getDemoScheduleSnapshot,
  parseCron,
  parseSafeIntervalMs,
  validateScheduleDraft,
  validateScheduleSnapshot,
} = await import("./schedules-model");

test("schedules contracts expose read-only RPC/subscription with seq, planFirstObserved, skippedFiles, generation, and resetBaseline", () => {
  assert.equal(SCHEDULES_SCREEN_ID, "schedules");
  assert.equal(readSchedules.name, "schedules.read");
  assert.equal(watchSchedules.name, "schedules.watch");
  assert.deepEqual(readSchedules.input.parse({}), {});
  assert.deepEqual(readSchedules.input.parse({ resetBaseline: true }), { resetBaseline: true });
  assert.deepEqual(watchSchedules.input.parse({}), {});
  assert.deepEqual(watchSchedules.input.parse({ generation: 3 }), { generation: 3 });

  const emptyFeed = ScheduleFeedPayloadSchema.parse({
    seq: 1,
    instanceId: "collector-inst-001",
    datasetKind: "live",
    asOf: "2026-12-28T09:12:41Z",
    lastTrustedAsOf: "2026-12-28T09:12:41Z",
    sourceDirLabel: "~/.paseo/schedules",
    tasks: [],
    planFirstObserved: {
      "paseo.heartbeat.76a381d1::plan::ENDED_NO_RUNS::rev0": "2026-12-28T09:10:00Z",
    },
    skippedFiles: 2,
  });
  assert.equal(emptyFeed.seq, 1);
  assert.equal(emptyFeed.instanceId, "collector-inst-001");
  assert.equal(emptyFeed.skippedFiles, 2);
  assert.equal(emptyFeed.tasks.length, 0);

  assert.throws(() =>
    ScheduleFeedPayloadSchema.parse({
      seq: 1,
      instanceId: "",
      datasetKind: "live",
      asOf: "2026-12-28T09:12:41Z",
      lastTrustedAsOf: "2026-12-28T09:12:41Z",
      sourceDirLabel: "~/.paseo/schedules",
      tasks: [],
    }),
  );

  const staleFeed = ScheduleFeedPayloadSchema.parse({
    seq: 2,
    datasetKind: "stale",
    asOf: "2026-12-28T09:15:00Z",
    lastTrustedAsOf: "2026-12-28T09:12:41Z",
    sourceDirLabel: "~/.paseo/schedules",
    error: "Directory unavailable",
    tasks: [],
    manualAnnotationKeys: ["paseo.heartbeat.7976cd3b|run-1|1"],
  });
  assert.equal(staleFeed.datasetKind, "stale");

  assert.throws(() =>
    ScheduleFeedPayloadSchema.parse({
      datasetKind: "live",
      asOf: "2026-12-28T09:12:41Z",
      lastTrustedAsOf: "2026-12-28T09:12:41Z",
      sourceDirLabel: "~/.paseo/schedules",
      tasks: [],
    }),
  );

  assert.equal(isValidUtcDateTime("2026-12-28T09:00:00Z"), true);
  assert.equal(isValidUtcDateTime("2026-02-30T00:00:00Z"), false);
  assert.equal(isValidUtcDateTime("2026-12-28T09:00:00+08:00"), false);

  assert.throws(() =>
    ScheduleSnapshotV1Schema.parse({
      version: 1,
      as_of: "2026-12-28T09:00:00Z",
      tasks: [],
    }),
  );

  assert.throws(() =>
    SchedulePolicySchema.parse({
      access: "write",
      timeout_s: 60,
      grace_s: 30,
      max_attempts: 2,
      overlap: "parallel",
      misfire: "skip",
      notify: "changes",
      cooldown_s: 60,
      dedupe_by: "slot",
    }),
  );
});

test("parseCron and parseSafeIntervalMs enforce strict calendar and overflow bounds", () => {
  assert.equal(parseCron("-5 * * * *"), null);
  assert.equal(parseCron("1e1 * * * *"), null);
  assert.equal(parseCron("0x5 * * * *"), null);
  assert.equal(parseCron("*/0 * * * *"), null);
  assert.equal(parseCron("0 0 31 2 *"), null);
  assert.equal(parseCron("0 0 31 4 *"), null);
  assert.equal(parseCron("99 99 99 99 99"), null);

  const leap = parseCron("0 0 29 2 *");
  assert.ok(leap);
  assert.equal(leap.doms.has(29), true);
  assert.equal(leap.mons.has(2), true);

  const sundaySeven = parseCron("30 16 * * 7");
  assert.ok(sundaySeven);
  assert.equal(sundaySeven.dows.has(0), true);

  assert.deepEqual(parseSafeIntervalMs("PT5S"), { n: 5, unit: "S", ms: 5000 });
  assert.deepEqual(parseSafeIntervalMs("PT10000S"), { n: 10000, unit: "S", ms: 10000000 });
  assert.deepEqual(parseSafeIntervalMs("PT10001M"), { n: 10001, unit: "M", ms: 600060000 });
  assert.equal(parseSafeIntervalMs("PT0M"), null);
  assert.equal(parseSafeIntervalMs("PT-5M"), null);
  assert.equal(parseSafeIntervalMs("PT9999999999999M"), null);
  assert.equal(parseSafeIntervalMs("PT100000H"), null);
});

test("computeNextTriggers handles cross-midnight, cross-week, leap year, DST spring/fall, PT5S, past_once, and overflow", () => {
  const midnight = computeNextTriggers(
    { type: "cron", value: "55 23 * * *", tz: "Asia/Singapore" },
    "2026-12-28T15:54:00Z",
    2,
  );
  assert.equal(midnight.kind, "list");
  if (midnight.kind === "list") {
    assert.equal(midnight.items.length, 2);
    assert.equal(midnight.items[0]?.dateKey, "2026-12-28");
    assert.equal(midnight.items[0]?.hm, "23:55");
    assert.equal(midnight.items[1]?.dateKey, "2026-12-29");
    assert.equal(midnight.items[1]?.hm, "23:55");
  }

  const weekly = computeNextTriggers(
    { type: "cron", value: "30 16 * * 5", tz: "Asia/Singapore" },
    "2026-12-28T09:00:00Z",
    3,
  );
  assert.equal(weekly.kind, "list");
  if (weekly.kind === "list") {
    assert.deepEqual(
      weekly.items.map((x) => x.dateKey),
      ["2027-01-01", "2027-01-08", "2027-01-15"],
    );
  }

  const leapRun = computeNextTriggers(
    { type: "cron", value: "0 0 29 2 *", tz: "UTC" },
    "2026-12-28T00:00:00Z",
    1,
  );
  assert.equal(leapRun.kind, "list");
  if (leapRun.kind === "list") {
    assert.equal(leapRun.items[0]?.dateKey, "2028-02-29");
  }

  const dstSpringSkipped = computeNextTriggers(
    { type: "cron", value: "30 2 * * *", tz: "America/New_York" },
    "2026-03-08T06:00:00Z",
    1,
  );
  assert.equal(dstSpringSkipped.kind, "list");
  if (dstSpringSkipped.kind === "list") {
    assert.equal(dstSpringSkipped.items[0]?.dateKey, "2026-03-09");
    assert.equal(dstSpringSkipped.items[0]?.utc, "2026-03-09T06:30:00Z");
  }

  const dstSpringAfter = computeNextTriggers(
    { type: "cron", value: "30 3 * * *", tz: "America/New_York" },
    "2026-03-08T06:00:00Z",
    1,
  );
  assert.equal(dstSpringAfter.kind, "list");
  if (dstSpringAfter.kind === "list") {
    assert.equal(dstSpringAfter.items[0]?.dateKey, "2026-03-08");
    assert.equal(dstSpringAfter.items[0]?.utc, "2026-03-08T07:30:00Z");
  }

  const dstFallBack = computeNextTriggers(
    { type: "cron", value: "30 1 * * *", tz: "America/New_York" },
    "2026-11-01T04:00:00Z",
    2,
  );
  assert.equal(dstFallBack.kind, "list");
  if (dstFallBack.kind === "list") {
    assert.deepEqual(
      dstFallBack.items.map((x) => x.utc),
      ["2026-11-01T05:30:00Z", "2026-11-01T06:30:00Z"],
    );
  }

  const seconds = computeNextTriggers(
    { type: "interval", value: "PT5S", tz: "Asia/Singapore" },
    "2026-12-28T09:00:01Z",
    3,
  );
  assert.equal(seconds.kind, "list");
  if (seconds.kind === "list") {
    assert.equal(seconds.hasSeconds, true);
    assert.deepEqual(
      seconds.items.map((x) => x.hms),
      ["17:00:05", "17:00:10", "17:00:15"],
    );
  }

  const huge = computeNextTriggers(
    { type: "interval", value: "PT9999999999999M", tz: "Asia/Singapore" },
    "2026-12-28T09:00:00Z",
    3,
  );
  assert.equal(huge.kind, "error");

  const pastOnce = computeNextTriggers(
    { type: "once", value: "2020-01-01T00:00:00Z", tz: "Asia/Singapore" },
    "2026-12-28T09:00:00Z",
    1,
  );
  assert.equal(pastOnce.kind, "past_once");

  const synthetic = computeNextTriggers(
    { type: "event", value: "monitor.incident.opened", tz: "Asia/Singapore" },
    "2026-12-28T09:00:00Z",
    3,
  );
  assert.equal(synthetic.kind, "synthetic");
});

test("domain engine works without globalThis.structuredClone (RN/Hermes compatibility, Astra I4)", () => {
  const original = globalThis.structuredClone;
  Object.defineProperty(globalThis, "structuredClone", {
    value: undefined,
    configurable: true,
    writable: true,
  });
  try {
    const demoSnap = getDemoScheduleSnapshot();
    assert.equal(demoSnap.tasks.length, 8);
    const validated = validateScheduleSnapshot(demoSnap);
    assert.equal(validated.tasks.length, 8);
    const fields = createScheduleDraftFields("write");
    const res = validateScheduleDraft(fields, "2026-12-28T09:00:00Z");
    assert.equal(res.schemaOk, true);
    const vm = buildScheduleViewModel(demoSnap, {
      datasetKind: "demo",
      overlay: DEMO_SCHEDULE_OVERLAY,
    });
    assert.equal(vm.tasks.length, 8);
  } finally {
    Object.defineProperty(globalThis, "structuredClone", {
      value: original,
      configurable: true,
      writable: true,
    });
  }
});

test("validateScheduleSnapshot covers F2 large intervals, R6 attempt continuity, observed invalid cron, and DAG checks", () => {
  const baseDeclared = getDemoScheduleSnapshot().tasks[0]!;
  baseDeclared.runs = [];

  const largeIntervalOk = validateScheduleSnapshot({
    version: 1,
    as_of: "2026-12-28T09:00:00Z",
    tasks: [
      { ...baseDeclared, id: "t.large.s", native_id: "n-s", trigger: { type: "interval", value: "PT10000S", tz: "Asia/Singapore" } },
      { ...baseDeclared, id: "t.large.m", native_id: "n-m", trigger: { type: "interval", value: "PT10001M", tz: "Asia/Singapore" } },
    ],
  });
  assert.equal(largeIntervalOk.tasks.length, 2);

  assert.throws(
    () =>
      validateScheduleSnapshot({
        version: 1,
        as_of: "2026-12-28T09:00:00Z",
        tasks: [
          { ...baseDeclared, id: "t.huge", native_id: "n-huge", trigger: { type: "interval", value: "PT9999999999999M", tz: "Asia/Singapore" } },
        ],
      }),
    /固定间隔/,
  );

  const retryTask = {
    ...baseDeclared,
    policy: { ...baseDeclared.policy!, max_attempts: 5 },
    runs: [
      {
        id: "r-1",
        attempt: 1,
        origin: "scheduled" as const,
        scheduled_at: "2026-12-28T08:50:00Z",
        started_at: "2026-12-28T08:50:01Z",
        ended_at: "2026-12-28T08:50:05Z",
        state: "failed" as const,
        health: "unknown" as const,
        code: "EXEC_ERROR",
      },
      {
        id: "r-1",
        attempt: 3,
        origin: "scheduled" as const,
        scheduled_at: "2026-12-28T08:50:00Z",
        started_at: "2026-12-28T08:50:10Z",
        ended_at: "2026-12-28T08:50:14Z",
        state: "succeeded" as const,
        health: "ok" as const,
      },
    ],
  };
  assert.throws(
    () => validateScheduleSnapshot({ version: 1, as_of: "2026-12-28T09:00:00Z", tasks: [retryTask] }),
    /尝试编号存在缺口/,
  );

  const truncatedRetryTask = {
    ...retryTask,
    runs: [{ ...retryTask.runs[0]!, attempt: 2 }, retryTask.runs[1]!],
  };
  const truncatedValid = validateScheduleSnapshot({
    version: 1,
    as_of: "2026-12-28T09:00:00Z",
    tasks: [truncatedRetryTask],
  });
  assert.equal(truncatedValid.tasks[0]?.runs.length, 2);

  const observedBadCron = validateScheduleSnapshot({
    version: 1,
    as_of: "2026-12-28T09:00:00Z",
    tasks: [
      {
        id: "paseo.schedule.deadbeef",
        title: "观测态异常 Cron",
        mode: "observed",
        owner: null,
        source: "paseo.schedule",
        native_id: "deadbeef",
        plan: "active",
        trigger: { type: "cron", value: "99 99 99 99 99", tz: "Asia/Singapore" },
        next_at: "2026-12-28T10:00:00Z",
        runs: [],
      },
    ],
  });
  const vmBadCron = buildScheduleViewModel(observedBadCron, { datasetKind: "live" });
  assert.ok(vmBadCron.incidents.some((inc) => inc.code === "INVALID_CRON"));
  assert.ok(vmBadCron.tasks[0]?.issues.some((msg) => msg.includes("Cron")));
});

test("analyzeSteps and buildVerdictSentence distinguish timeout vs failed, downstream vs independent skip, and dual dimensions", () => {
  const task = {
    steps: [
      { id: "a", title: "抓取上游", needs: [] },
      { id: "b", title: "下游落盘", needs: ["a"] },
      { id: "c", title: "独立通知", needs: [] },
      { id: "d", title: "未上报收尾", needs: ["b"] },
    ],
  };
  const run = {
    id: "run-step-test",
    attempt: 1,
    origin: "scheduled" as const,
    scheduled_at: "2026-12-28T09:00:00Z",
    started_at: "2026-12-28T09:00:01Z",
    ended_at: "2026-12-28T09:01:31Z",
    state: "timeout" as const,
    health: "unknown" as const,
    code: "EXEC_TIMEOUT",
    steps: [
      { id: "a", state: "timeout" as const, code: "EXEC_TIMEOUT" },
      { id: "b", state: "skipped" as const },
      { id: "c", state: "skipped" as const },
    ],
  };

  const analysis = analyzeSteps(task, run);
  assert.equal(analysis.failedSteps.length, 1);
  assert.equal(analysis.failedSteps[0]?.state, "timeout");
  assert.equal(analysis.downstreamSkipped, 1);
  assert.equal(analysis.independentSkipped, 1);
  assert.equal(analysis.items[3]?.statusLabel, "未知（未上报）");

  const sentence = buildVerdictSentence(task, run);
  assert.ok(sentence.includes("步骤「抓取上游」超时"));
  assert.ok(sentence.includes("下游 1 步跳过"));
  assert.ok(sentence.includes("另有 1 步已跳过"));

  const dualUnknownCritical = buildVerdictSentence(
    { steps: [] },
    {
      id: "run-dual",
      attempt: 1,
      origin: "scheduled",
      scheduled_at: "2026-12-28T09:00:00Z",
      started_at: null,
      ended_at: null,
      state: "unknown",
      health: "critical",
      code: "RATE_LIMIT",
    },
  );
  assert.ok(dualUnknownCritical.includes("执行状态未知"));
  assert.ok(dualUnknownCritical.includes("业务严重异常"));

  const naVerdict = buildVerdictSentence(
    { steps: [] },
    {
      id: "run-na",
      attempt: 1,
      origin: "scheduled",
      scheduled_at: "2026-12-28T09:00:00Z",
      started_at: "2026-12-28T09:00:00Z",
      ended_at: "2026-12-28T09:00:05Z",
      state: "succeeded",
      health: "na",
    },
  );
  assert.ok(naVerdict.includes("不折算为业务达标"));
});

test("buildScheduleViewModel enforces B1-B4, R1, R4, R7/F3 pure planFirstObserved, I1 stale timestamps, I6 recovery dedupe, M6 severity priority, and L13 RUN_TIMEOUT", () => {
  const demoVm = buildScheduleViewModel(DEMO_SCHEDULE_SNAPSHOT, {
    datasetKind: "demo",
    overlay: DEMO_SCHEDULE_OVERLAY,
  });
  assert.equal(demoVm.tasks.length, 8);
  assert.equal(demoVm.timeline.timestamps.length, 9);

  const purchIncs = demoVm.incidents.filter((i) => i.taskId === "demo.purchase.check");
  const rateLimitInc = purchIncs.find((i) => i.code === "RATE_LIMIT");
  const gapInc = purchIncs.find((i) => i.code === "COLLECTION_GAP");
  assert.equal(rateLimitInc?.hitCount, 5);
  assert.equal(rateLimitInc?.status, "已恢复");
  assert.equal(rateLimitInc?.recoveredAt, "2026-12-28T09:20:00Z");
  assert.equal(gapInc?.status, "待核对");

  const dupOverlaySnap = validateScheduleSnapshot({
    version: 1,
    as_of: "2026-12-28T09:10:00Z",
    tasks: [
      {
        id: "test.i6.dedupe",
        title: "I6 恢复去重",
        mode: "declared",
        owner: "QA",
        source: "systemd.timer",
        native_id: "i6.timer",
        revision: 1,
        plan: "active",
        trigger: { type: "interval", value: "PT5M", tz: "Asia/Singapore" },
        next_at: "2026-12-28T09:15:00Z",
        policy: {
          access: "read",
          timeout_s: 60,
          grace_s: 60,
          max_attempts: 1,
          overlap: "skip",
          misfire: "skip",
          notify: "changes",
          cooldown_s: 60,
          dedupe_by: "slot",
        },
        runs: [
          {
            id: "i6-01",
            attempt: 1,
            origin: "scheduled",
            scheduled_at: "2026-12-28T09:00:00Z",
            started_at: "2026-12-28T09:00:01Z",
            ended_at: "2026-12-28T09:00:05Z",
            state: "succeeded",
            health: "warning",
            code: "RATE_LIMIT",
          },
          {
            id: "i6-02",
            attempt: 1,
            origin: "scheduled",
            scheduled_at: "2026-12-28T09:05:00Z",
            started_at: "2026-12-28T09:05:01Z",
            ended_at: "2026-12-28T09:05:05Z",
            state: "succeeded",
            health: "ok",
          },
        ],
      },
    ],
  });
  const dupVm = buildScheduleViewModel(dupOverlaySnap, {
    datasetKind: "demo",
    overlay: {
      allowAutoRecovery: true,
      timestamps: ["2026-12-28T09:00:00Z", "2026-12-28T09:05:00Z", "2026-12-28T09:05:00Z"],
      asOfBoundaryIndex: -1,
      inWindowTaskIds: ["test.i6.dedupe"],
      outOfWindowTaskIds: [],
      coverage: {},
    },
  });
  const i6Inc = dupVm.incidents.find((i) => i.taskId === "test.i6.dedupe")!;
  assert.equal(i6Inc.normalStreak, 1);
  assert.equal(i6Inc.status, "观察中");
  assert.equal(i6Inc.recoveredAt, null);

  const liveEdgeSnap = validateScheduleSnapshot({
    version: 1,
    as_of: "2026-12-28T09:30:00Z",
    tasks: [
      {
        id: "test.m6.fail_plus_plan",
        title: "M6 失败与缺下次时间并存",
        mode: "observed",
        owner: null,
        source: "paseo.schedule",
        native_id: "m6-fp",
        revision: 1,
        plan: "active",
        trigger: { type: "cron", value: "*/5 * * * *", tz: "Asia/Singapore" },
        next_at: null,
        runs: [
          {
            id: "m6-1",
            attempt: 1,
            origin: "unknown",
            scheduled_at: "2026-12-28T09:00:00Z",
            started_at: "2026-12-28T09:00:01Z",
            ended_at: "2026-12-28T09:00:04Z",
            state: "failed",
            health: "unknown",
            code: "EXEC_ERROR",
          },
        ],
      },
      {
        id: "test.l13.runtimeout",
        title: "L13 运行超过超时阈值",
        mode: "declared",
        owner: "QA",
        source: "systemd.timer",
        native_id: "l13.timer",
        revision: 1,
        plan: "active",
        trigger: { type: "interval", value: "PT5M", tz: "Asia/Singapore" },
        next_at: "2026-12-28T09:35:00Z",
        policy: {
          access: "read",
          timeout_s: 60,
          grace_s: 60,
          max_attempts: 1,
          overlap: "skip",
          misfire: "skip",
          notify: "changes",
          cooldown_s: 60,
          dedupe_by: "slot",
        },
        runs: [
          {
            id: "l13-run",
            attempt: 1,
            origin: "scheduled",
            scheduled_at: "2026-12-28T09:20:00Z",
            started_at: "2026-12-28T09:20:01Z",
            ended_at: null,
            state: "running",
            health: "unknown",
          },
        ],
      },
      {
        id: "test.i1.plan_ended",
        title: "I1 计划异常观察时间",
        mode: "observed",
        owner: null,
        source: "paseo.schedule",
        native_id: "i1-ended",
        revision: 4,
        plan: "ended",
        trigger: { type: "cron", value: "0 6 13 12 *", tz: "Asia/Singapore" },
        next_at: null,
        runs: [],
      },
    ],
  });

  const externalMap = new Map<string, string>();
  const liveVm = buildScheduleViewModel(liveEdgeSnap, {
    datasetKind: "live",
    planFirstObserved: externalMap,
  });
  assert.equal(externalMap.size, 0, "buildScheduleViewModel must be pure and never mutate planFirstObserved");

  const m6Task = liveVm.taskMap.get("test.m6.fail_plus_plan")!;
  assert.equal(m6Task.dotTone, "bad");
  assert.equal(m6Task.urgencyRank, 95);
  assert.ok(m6Task.shortDiag.includes("执行报错"));

  const l13Task = liveVm.taskMap.get("test.l13.runtimeout")!;
  assert.ok(l13Task.issues.includes("运行超时"));
  const runTimeoutInc = liveVm.incidents.find(
    (i) => i.taskId === "test.l13.runtimeout" && i.code === "RUN_TIMEOUT",
  );
  assert.ok(runTimeoutInc, "RUN_TIMEOUT must generate a matching ScheduleIncident");
  assert.equal(runTimeoutInc.category, "fail");
  assert.equal(runTimeoutInc.status, "待核对");
  assert.equal(runTimeoutInc.events[0]?.slotKey, "run:l13-run");

  const planId = "test.i1.plan_ended::plan::ENDED_NO_RUNS::rev4";
  const staleWithTrusted = buildScheduleViewModel(
    { as_of: "2026-12-28T09:45:00Z", tasks: liveEdgeSnap.tasks },
    {
      datasetKind: "stale",
      lastTrustedAsOf: "2026-12-28T09:30:00Z",
      planFirstObserved: { [planId]: "2026-12-28T09:10:00Z" },
    },
  );
  const stalePlanInc = staleWithTrusted.incidents.find((i) => i.id === planId)!;
  assert.equal(stalePlanInc.firstAt, "2026-12-28T09:10:00Z");
  assert.equal(stalePlanInc.lastAt, "2026-12-28T09:30:00Z");

  const staleNoTrusted = buildScheduleViewModel(
    { as_of: "2026-12-28T09:45:00Z", tasks: liveEdgeSnap.tasks },
    {
      datasetKind: "stale",
      lastTrustedAsOf: null,
      planFirstObserved: {},
    },
  );
  const staleNullInc = staleNoTrusted.incidents.find((i) => i.id === planId)!;
  assert.equal(staleNullInc.firstAt, null);
  assert.equal(staleNullInc.lastAt, null);
});

test("buildScheduleViewModel preserves R1 slot dedupe/streak, B1 succeeded+unknown non-healthy, and R4 paused-with-runs", () => {
  const snap = validateScheduleSnapshot({
    version: 1,
    as_of: "2026-12-28T09:30:00Z",
    tasks: [
      {
        id: "test.r1.streak",
        title: "R1 累计与连续区分",
        mode: "declared",
        owner: "QA",
        source: "systemd.timer",
        native_id: "r1.timer",
        revision: 2,
        plan: "active",
        trigger: { type: "interval", value: "PT5M", tz: "Asia/Singapore" },
        next_at: "2026-12-28T09:35:00Z",
        policy: {
          access: "read",
          timeout_s: 60,
          grace_s: 60,
          max_attempts: 3,
          overlap: "skip",
          misfire: "skip",
          notify: "changes",
          cooldown_s: 60,
          dedupe_by: "slot",
        },
        runs: [
          {
            id: "slot-1",
            attempt: 1,
            origin: "scheduled",
            scheduled_at: "2026-12-28T09:00:00Z",
            started_at: "2026-12-28T09:00:01Z",
            ended_at: "2026-12-28T09:00:03Z",
            state: "failed",
            health: "unknown",
            code: "EXEC_ERROR",
          },
          {
            id: "slot-1",
            attempt: 2,
            origin: "scheduled",
            scheduled_at: "2026-12-28T09:00:00Z",
            started_at: "2026-12-28T09:00:05Z",
            ended_at: "2026-12-28T09:00:09Z",
            state: "succeeded",
            health: "warning",
            code: "RATE_LIMIT",
          },
          {
            id: "slot-2",
            attempt: 1,
            origin: "scheduled",
            scheduled_at: "2026-12-28T09:05:00Z",
            started_at: "2026-12-28T09:05:01Z",
            ended_at: "2026-12-28T09:05:05Z",
            state: "succeeded",
            health: "ok",
          },
          {
            id: "slot-3",
            attempt: 1,
            origin: "scheduled",
            scheduled_at: "2026-12-28T09:10:00Z",
            started_at: "2026-12-28T09:10:01Z",
            ended_at: "2026-12-28T09:10:05Z",
            state: "succeeded",
            health: "warning",
            code: "RATE_LIMIT",
          },
        ],
      },
      {
        id: "test.b1.unknown",
        title: "B1 执行成功但业务未知",
        mode: "observed",
        owner: null,
        source: "paseo.schedule",
        native_id: "b1-unk",
        plan: "active",
        trigger: { type: "cron", value: "*/5 * * * *", tz: "Asia/Singapore" },
        next_at: "2026-12-28T09:35:00Z",
        runs: [
          {
            id: "u-1",
            attempt: 1,
            origin: "unknown",
            scheduled_at: "2026-12-28T09:25:00Z",
            started_at: "2026-12-28T09:25:01Z",
            ended_at: "2026-12-28T09:25:04Z",
            state: "succeeded",
            health: "unknown",
          },
        ],
      },
      {
        id: "test.r4.paused",
        title: "R4 暂停但有历史",
        mode: "observed",
        owner: null,
        source: "paseo.schedule",
        native_id: "r4-paused",
        plan: "paused",
        trigger: { type: "cron", value: "*/5 * * * *", tz: "Asia/Singapore" },
        next_at: null,
        runs: [
          {
            id: "p-1",
            attempt: 1,
            origin: "unknown",
            scheduled_at: "2026-12-28T08:00:00Z",
            started_at: "2026-12-28T08:00:01Z",
            ended_at: "2026-12-28T08:00:04Z",
            state: "succeeded",
            health: "ok",
          },
        ],
      },
    ],
  });

  const vm = buildScheduleViewModel(snap, { datasetKind: "live" });
  const r1Task = vm.taskMap.get("test.r1.streak")!;
  assert.equal(r1Task.slots[0]?.attempts.length, 2);
  const r1Inc = r1Task.taskIncidents.find((i) => i.code === "RATE_LIMIT")!;
  assert.equal(r1Inc.hitCount, 2);
  assert.equal(r1Inc.streakCount, 1);
  assert.equal(r1Inc.status, "待核对");
  assert.equal(r1Inc.recoveryNote, "未声明恢复阈值，不自动关闭");
  assert.ok(r1Task.shortDiag.includes("累计异常 2 轮 · 当前连续 1 轮"));

  const b1Task = vm.taskMap.get("test.b1.unknown")!;
  assert.equal(b1Task.isHealthy, false);
  assert.equal(b1Task.shortDiag, "执行成功 · 业务未知");

  const r4Task = vm.taskMap.get("test.r4.paused")!;
  assert.equal(r4Task.shortDiag, "已暂停 · 最近执行成功");
});

test("fromPaseoScheduleRecord maps native Paseo records and classifies failure codes", () => {
  const converted = fromPaseoScheduleRecord({
    id: "3308d2b3",
    name: "归档落盘巡检",
    status: "completed",
    cadence: { type: "cron", expression: "0 */6 * * *", timezone: "Asia/Singapore" },
    target: { type: "new-agent" },
    nextRunAt: null,
    runs: [
      {
        id: "r-busy",
        scheduledFor: "2026-12-19T16:00:00Z",
        startedAt: "2026-12-19T16:00:01Z",
        endedAt: "2026-12-19T16:00:02Z",
        status: "failed",
        error: "Agent already has an active run",
      },
      {
        id: "r-cwd",
        scheduledFor: "2026-12-19T22:00:00Z",
        startedAt: "2026-12-19T22:00:01Z",
        endedAt: "2026-12-19T22:00:02Z",
        status: "failed",
        error: "Working directory /tmp/missing no longer exists",
      },
    ],
  });
  assert.equal(converted.id, "paseo.schedule.3308d2b3");
  assert.equal(converted.plan, "ended");
  assert.equal(converted.runs[0]?.code, "AGENT_BUSY");
  assert.equal(converted.runs[1]?.code, "CWD_MISSING");
});

test("draft validator rejects PT1S bypass, blank/hex/scientific numeric strings, >64 steps, >128 step IDs, and write guardrail conflicts", () => {
  const keys = Object.keys(SCHEDULE_DRAFT_TEMPLATES) as Array<keyof typeof SCHEDULE_DRAFT_TEMPLATES>;
  assert.deepEqual(keys, ["monitor", "weekly", "event", "write"]);

  for (const key of keys) {
    const res = validateScheduleDraft(createScheduleDraftFields(key), "2026-12-28T09:00:00Z");
    assert.equal(res.schemaOk, true, `template ${key} must validate`);
    assert.equal(res.draftTask.plan, "paused");
    assert.equal(res.draftTask.next_at, null);
    assert.deepEqual(res.draftTask.runs, []);
    assert.ok(res.draftJson);
    assert.ok(res.exportRunbookMd);
    validateScheduleSnapshot(JSON.parse(res.draftJson!));
  }

  const bypassInterval = createScheduleDraftFields("monitor");
  bypassInterval.triggerType = "interval";
  bypassInterval.intervalNum = "PT1S";
  bypassInterval.intervalUnit = "H";
  const bypassRes = validateScheduleDraft(bypassInterval, "2026-12-28T09:00:00Z");
  assert.equal(bypassRes.schemaOk, false);
  assert.ok(bypassRes.errors.some((e) => e.fid === "sf-int-num"));
  assert.equal(bypassRes.draftJson, null);
  assert.equal(bypassRes.exportRunbookMd, null);

  const badPolicyNums = createScheduleDraftFields("monitor");
  badPolicyNums.timeout_s = "0x10";
  badPolicyNums.grace_s = "   ";
  badPolicyNums.max_attempts = "1e2";
  badPolicyNums.cooldown_s = "";
  const badNumRes = validateScheduleDraft(badPolicyNums, "2026-12-28T09:00:00Z");
  assert.equal(badNumRes.schemaOk, false);
  assert.ok(badNumRes.errors.some((e) => e.fid === "sf-timeout" && e.inAdv));
  assert.ok(badNumRes.errors.some((e) => e.fid === "sf-grace" && e.inAdv));
  assert.ok(badNumRes.errors.some((e) => e.fid === "sf-attempts" && e.inAdv));
  assert.ok(badNumRes.errors.some((e) => e.fid === "sf-cooldown" && e.inAdv));

  const tooManySteps = createScheduleDraftFields("monitor");
  tooManySteps.steps = Array.from({ length: 65 }, (_, i) => ({ id: `step_${i + 1}`, title: `步骤 ${i + 1}` }));
  const stepsErrRes = validateScheduleDraft(tooManySteps, "2026-12-28T09:00:00Z");
  assert.equal(stepsErrRes.schemaOk, false);
  assert.ok(stepsErrRes.errors.some((e) => e.fid === "sf-steps"));
  assert.equal(stepsErrRes.errors.some((e) => e.fid === "sf-title"), false);

  const longStepId = createScheduleDraftFields("monitor");
  longStepId.steps = [{ id: `s${"a".repeat(128)}`, title: "超长步骤 ID" }];
  const longIdRes = validateScheduleDraft(longStepId, "2026-12-28T09:00:00Z");
  assert.equal(longIdRes.schemaOk, false);
  assert.ok(longIdRes.errors.some((e) => e.fid === "sf-st-i-0"));
  assert.equal(longIdRes.errors.some((e) => e.fid === "sf-title"), false);

  const overSheetBound = createScheduleDraftFields("monitor");
  overSheetBound.intervalNum = 10000;
  const overRes = validateScheduleDraft(overSheetBound, "2026-12-28T09:00:00Z");
  assert.equal(overRes.schemaOk, false);
  assert.equal(overRes.draftJson, null);

  const brokenWrite = createScheduleDraftFields("write");
  brokenWrite.max_attempts = 2;
  brokenWrite.overlap = "parallel";
  brokenWrite.misfire = "skip";
  brokenWrite.dedupe_by = "slot";
  const brokenRes = validateScheduleDraft(brokenWrite, "2026-12-28T09:00:00Z");
  assert.equal(brokenRes.writeConflicts, 4);
  assert.equal(brokenRes.schemaOk, false);
  assert.equal(brokenRes.draftJson, null);
  assert.equal(brokenRes.exportRunbookMd, null);

  const repaired = applyWriteGuardrails(brokenWrite);
  const repairedRes = validateScheduleDraft(repaired, "2026-12-28T09:00:00Z");
  assert.equal(repairedRes.writeConflicts, 0);
  assert.equal(repairedRes.schemaOk, true);
  assert.ok(repairedRes.draftJson);
  assert.ok(repairedRes.exportRunbookMd);
});
