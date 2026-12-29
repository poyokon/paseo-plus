import assert from "node:assert/strict";
import { after, test } from "node:test";
import { registerLocalTs } from "../../test-support/local-ts.mjs";
import type { ScheduleFeedPayload } from "../../shared/schedules";

const loader = registerLocalTs();
after(() => loader.deregister());

const {
  validateScheduleDraft,
  SCHEDULE_DRAFT_TEMPLATES,
} = await import("../../shared/schedules-model");

const {
  addDraftStep,
  advanceFeedCursor,
  buildActiveScheduleViewModel,
  buildHistoryEntries,
  changeHistoryPage,
  createDraftUiState,
  createFeedSeqCursor,
  createInitialScheduleUiState,
  filterScheduleIncidents,
  filterScheduleTasks,
  formatNextTriggersSummary,
  formatTaskNextLabel,
  groupSlotsByTimestamp,
  hasActiveScheduleFilter,
  locateFromIncident,
  moveDraftStep,
  removeDraftStep,
  resetScheduleFilters,
  resolveScheduleSelection,
  restoreDraftWriteGuardrails,
  returnToIncidents,
  selectIncidentRow,
  selectTaskRow,
  selectTaskSlot,
  shouldAcceptFeedPayload,
  switchSourceMode,
  updateDraftAccess,
  updateDraftTriggerType,
} = await import("./model");

const sampleLiveFeed: ScheduleFeedPayload = {
  seq: 1,
  datasetKind: "live",
  asOf: "2026-12-29T09:30:00Z",
  lastTrustedAsOf: "2026-12-29T09:30:00Z",
  sourceDirLabel: "~/.paseo/schedules",
  tasks: [
    {
      id: "paseo.heartbeat.11111111",
      title: "活跃巡检心跳",
      mode: "observed",
      owner: null,
      source: "paseo.heartbeat",
      native_id: "11111111",
      plan: "active",
      trigger: { type: "cron", value: "*/5 * * * *", tz: "Asia/Singapore" },
      next_at: "2026-12-29T09:35:00Z",
      runs: [
        {
          id: "run-1",
          attempt: 1,
          origin: "unknown",
          scheduled_at: "2026-12-29T09:20:00Z",
          started_at: "2026-12-29T09:20:01Z",
          ended_at: "2026-12-29T09:20:10Z",
          state: "failed",
          health: "unknown",
          code: "AGENT_BUSY",
        },
        {
          id: "run-1",
          attempt: 2,
          origin: "unknown",
          scheduled_at: "2026-12-29T09:20:00Z",
          started_at: "2026-12-29T09:20:20Z",
          ended_at: "2026-12-29T09:20:28Z",
          state: "succeeded",
          health: "unknown",
        },
      ],
    },
    {
      id: "paseo.schedule.22222222",
      title: "每日构建计划",
      mode: "observed",
      owner: null,
      source: "paseo.schedule",
      native_id: "22222222",
      plan: "active",
      trigger: { type: "cron", value: "0 21 * * *", tz: "Asia/Singapore" },
      next_at: "2026-12-29T13:00:00Z",
      runs: [
        {
          id: "run-ok",
          attempt: 1,
          origin: "unknown",
          scheduled_at: "2026-12-28T13:00:00Z",
          started_at: "2026-12-28T13:00:01Z",
          ended_at: "2026-12-28T13:00:30Z",
          state: "succeeded",
          health: "ok",
        },
      ],
    },
  ],
};

test("live/demo view model derivation handles loading, live, stale with null lastTrustedAsOf, skippedFiles, and demo modes", () => {
  const loadingVm = buildActiveScheduleViewModel(undefined, "live");
  assert.equal(loadingVm.datasetKind, "live");
  assert.equal(loadingVm.counts.all, 0);
  assert.equal(loadingVm.lastTrustedAsOf, null);

  const liveVm = buildActiveScheduleViewModel(sampleLiveFeed, "live");
  assert.equal(liveVm.datasetKind, "live");
  assert.equal(liveVm.counts.all, 2);
  assert.equal(liveVm.counts.healthy, 1);

  const staleFirstVm = buildActiveScheduleViewModel(
    {
      ...sampleLiveFeed,
      seq: 2,
      datasetKind: "stale",
      asOf: "2026-12-29T09:35:00Z",
      lastTrustedAsOf: null,
      skippedFiles: 2,
      error: "目录读取失败",
      tasks: [],
    },
    "live",
  );
  assert.equal(staleFirstVm.datasetKind, "stale");
  assert.equal(staleFirstVm.lastTrustedAsOf, null);
  assert.equal(staleFirstVm.skippedFiles, 2);
  assert.equal(staleFirstVm.error, "目录读取失败");

  const demoVm = buildActiveScheduleViewModel(sampleLiveFeed, "demo");
  assert.equal(demoVm.datasetKind, "demo");
  assert.equal(demoVm.counts.all, 8);
  assert.ok(demoVm.counts.attention > 0);
  assert.ok(demoVm.counts.unverifiedInc > 0);
});

test("view filtering, search, empty-state selection clearing, and reset filters", () => {
  const demoVm = buildActiveScheduleViewModel(undefined, "demo");
  const all = filterScheduleTasks(demoVm, "all", "");
  const attention = filterScheduleTasks(demoVm, "attention", "");
  const healthy = filterScheduleTasks(demoVm, "healthy", "");
  const bySource = filterScheduleTasks(demoVm, "source:bot.routine", "");

  assert.equal(all.length, 8);
  assert.ok(attention.every((t) => t.needsAttention));
  assert.ok(healthy.every((t) => t.isHealthy));
  assert.equal(bySource.length, 1);
  assert.equal(bySource[0]!.id, "demo.alert.triage");

  let ui = createInitialScheduleUiState("demo");
  ui = { ...ui, search: "不存在的关键词xyz" };
  const emptyRes = resolveScheduleSelection(demoVm, ui);
  assert.equal(emptyRes.visibleTasks.length, 0);
  assert.equal(emptyRes.selectedTask, null);
  assert.equal(emptyRes.selectedSlot, null);
  assert.equal(emptyRes.selectedRun, null);
  assert.equal(hasActiveScheduleFilter(ui, emptyRes.effectiveNavGroup), true);

  const resetUi = resetScheduleFilters({ ...ui, navGroup: "attention", incScope: "已恢复" });
  assert.equal(resetUi.search, "");
  assert.equal(resetUi.navGroup, "all");
  assert.equal(resetUi.incScope, "全部");

  const resetIncUi = resetScheduleFilters({ ...ui, navGroup: "incidents", incScope: "已恢复" });
  assert.equal(resetIncUi.navGroup, "incidents");
  assert.equal(resetIncUi.incScope, "全部");
});

test("S2 complete selection tuple persists across refresh and never leaks slot/attempt across task fallback", () => {
  const liveVm = buildActiveScheduleViewModel(sampleLiveFeed, "live");
  const hbTask = liveVm.taskMap.get("paseo.heartbeat.11111111")!;
  const otherTask = liveVm.taskMap.get("paseo.schedule.22222222")!;
  const history = buildHistoryEntries(hbTask);
  assert.equal(history.length, 2);
  assert.equal(history[0]!.attempt, 2);
  assert.equal(history[1]!.attempt, 1);
  assert.equal(history[0]!.multi, true);

  let ui = createInitialScheduleUiState("live");
  ui = selectTaskSlot(ui, hbTask.id, "run:run-1", 1);
  const res1 = resolveScheduleSelection(liveVm, ui);
  assert.equal(res1.selectedTask?.id, hbTask.id);
  assert.equal(res1.selectedSlot?.slotKey, "run:run-1");
  assert.equal(res1.selectedRun?.attempt, 1);
  assert.equal(res1.selectedRun?.state, "failed");

  const resAfterRefresh = resolveScheduleSelection(
    buildActiveScheduleViewModel(
      { ...sampleLiveFeed, seq: 2, asOf: "2026-12-29T09:31:00Z", lastTrustedAsOf: "2026-12-29T09:31:00Z" },
      "live",
    ),
    ui,
  );
  assert.equal(resAfterRefresh.selectedTask?.id, hbTask.id);
  assert.equal(resAfterRefresh.selectedSlot?.slotKey, "run:run-1");
  assert.equal(resAfterRefresh.selectedRun?.attempt, 1);

  const fallbackUi = { ...ui, navGroup: "healthy" as const };
  const fallbackRes = resolveScheduleSelection(liveVm, fallbackUi);
  assert.equal(fallbackRes.selectedTask?.id, otherTask.id);
  assert.equal(fallbackRes.selectedSlot?.slotKey, "run:run-ok");
  assert.equal(fallbackRes.selectedRun?.id, "run-ok");

  ui = selectTaskRow(ui, otherTask);
  assert.equal(ui.selection?.taskId, otherTask.id);
  assert.equal(ui.selection?.slotKey, otherTask.defaultSlotKey);
  assert.equal(ui.selection?.attempt, null);
});

test("H3 groupSlotsByTimestamp keeps worst status representative without overwriting failures", () => {
  const sameTsFeed: ScheduleFeedPayload = {
    seq: 3,
    datasetKind: "live",
    asOf: "2026-12-29T09:30:00Z",
    lastTrustedAsOf: "2026-12-29T09:30:00Z",
    sourceDirLabel: "~/.paseo/schedules",
    tasks: [
      {
        id: "paseo.schedule.33333333",
        title: "同刻双跑任务",
        mode: "observed",
        owner: null,
        source: "paseo.schedule",
        native_id: "33333333",
        plan: "active",
        trigger: { type: "cron", value: "*/5 * * * *", tz: "Asia/Singapore" },
        next_at: "2026-12-29T09:35:00Z",
        runs: [
          {
            id: "run-fail",
            attempt: 1,
            origin: "unknown",
            scheduled_at: "2026-12-29T09:25:00Z",
            started_at: "2026-12-29T09:25:01Z",
            ended_at: "2026-12-29T09:25:05Z",
            state: "failed",
            health: "unknown",
            code: "EXEC_ERROR",
          },
          {
            id: "run-ok",
            attempt: 1,
            origin: "unknown",
            scheduled_at: "2026-12-29T09:25:00Z",
            started_at: "2026-12-29T09:25:10Z",
            ended_at: "2026-12-29T09:25:18Z",
            state: "succeeded",
            health: "ok",
          },
        ],
      },
    ],
  };

  const vm = buildActiveScheduleViewModel(sameTsFeed, "live");
  const task = vm.tasks[0]!;
  const grouped = groupSlotsByTimestamp(task.slots);
  const cell = grouped.get("2026-12-29T09:25:00Z")!;
  assert.equal(cell.slots.length, 2);
  assert.equal(cell.representative.kind, "fail");
  assert.equal(cell.representative.slotKey, "run:run-fail");
});

test("incident filtering, locate (including plan incident slotKey=null), returnToIncidents, and L11 histPage clamping", () => {
  const demoVm = buildActiveScheduleViewModel(undefined, "demo");
  const unverified = filterScheduleIncidents(demoVm, "待核对", "");
  assert.ok(unverified.length > 0);
  const targetInc = unverified.find((i) => i.events.some((e) => Boolean(e.slotKey)))!;
  const targetEv = targetInc.events.find((e) => Boolean(e.slotKey))!;

  let ui = createInitialScheduleUiState("demo");
  ui = { ...ui, navGroup: "incidents", search: targetInc.taskTitle.slice(0, 2) };
  ui = selectIncidentRow(ui, targetInc.id);
  const incRes = resolveScheduleSelection(demoVm, ui);
  assert.equal(incRes.selectedIncident?.id, targetInc.id);

  ui = locateFromIncident(ui, targetInc.id, targetInc.taskId, targetEv.slotKey, targetEv.attempt);
  assert.equal(ui.search, "");
  assert.equal(ui.navGroup, "all");
  assert.equal(ui.selection?.taskId, targetInc.taskId);
  assert.equal(ui.selection?.slotKey, targetEv.slotKey);
  assert.equal(ui.fromIncidentId, targetInc.id);

  const planLocated = locateFromIncident(ui, "plan-inc", targetInc.taskId, null, null);
  assert.equal(planLocated.selection?.taskId, targetInc.taskId);
  assert.equal(planLocated.selection?.slotKey, null);

  ui = returnToIncidents(ui);
  assert.equal(ui.navGroup, "incidents");
  assert.equal(ui.selectedIncidentId, targetInc.id);
  assert.equal(ui.fromIncidentId, null);

  const clampedHigh = changeHistoryPage({ ...ui, histPage: 99 }, 1, 3);
  assert.equal(clampedHigh.histPage, 2);
  const clampedLow = changeHistoryPage({ ...ui, histPage: 0 }, -1, 3);
  assert.equal(clampedLow.histPage, 0);
});

test("switchSourceMode resets source-scoped nav and stale search while keeping centerMode", () => {
  const liveVm = buildActiveScheduleViewModel(sampleLiveFeed, "live");
  let ui = createInitialScheduleUiState("demo");
  ui = {
    ...ui,
    navGroup: "source:systemd.timer",
    centerMode: "timeline",
    search: "库存",
    selection: { taskId: "demo.inventory.sync", slotKey: null, attempt: null },
    fromIncidentId: "inc-1",
  };
  const switched = switchSourceMode(ui, "live");
  assert.equal(switched.sourceMode, "live");
  assert.equal(switched.navGroup, "all");
  assert.equal(switched.centerMode, "timeline");
  assert.equal(switched.search, "");
  assert.equal(switched.selection, null);
  assert.equal(switched.fromIncidentId, null);

  const fallbackRes = resolveScheduleSelection(liveVm, { ...ui, sourceMode: "live" });
  assert.equal(fallbackRes.effectiveNavGroup, "all");
});

test("M5 addDraftStep avoids duplicate IDs after deletion and draft templates enforce write guardrails", () => {
  for (const key of Object.keys(SCHEDULE_DRAFT_TEMPLATES) as Array<keyof typeof SCHEDULE_DRAFT_TEMPLATES>) {
    const draft = createDraftUiState(key);
    const res = validateScheduleDraft(draft.fields, "2026-12-29T09:00:00Z");
    assert.equal(res.schemaOk, true, `Template ${key} should pass schema validation`);
    assert.equal(res.draftTask.plan, "paused");
    assert.equal(res.draftTask.next_at, null);
    assert.deepEqual(res.draftTask.runs, []);
    assert.ok(res.draftJson !== null);
    assert.ok(res.exportRunbookMd !== null);
    assert.equal(formatNextTriggersSummary(res).isError, false);
  }

  let draft = createDraftUiState("monitor");
  draft = {
    ...draft,
    fields: {
      ...draft.fields,
      steps: [
        { id: "step_1", title: "步骤 1" },
        { id: "step_2", title: "步骤 2" },
        { id: "step_3", title: "步骤 3" },
      ],
    },
  };
  draft = removeDraftStep(draft, 1);
  draft = addDraftStep(draft);
  const stepIds = draft.fields.steps.map((s) => s.id);
  assert.equal(new Set(stepIds).size, stepIds.length, "addDraftStep must never collide with existing IDs");
  assert.equal(stepIds[2], "step_4");

  draft = moveDraftStep(draft, 2, -1);
  assert.equal(draft.fields.steps[1]!.id, "step_4");

  draft = updateDraftTriggerType(draft, "event");
  assert.equal(draft.fields.dedupe_by, "event_id");

  draft = updateDraftAccess(draft, "write");
  assert.equal(draft.fields.max_attempts, 1);
  assert.equal(draft.fields.misfire, "review");
  assert.equal(draft.fields.dedupe_by, "business_key");
  assert.notEqual(draft.fields.overlap, "parallel");

  const conflicted = {
    ...draft,
    fields: {
      ...draft.fields,
      max_attempts: 3,
      overlap: "parallel" as const,
      misfire: "skip" as const,
      dedupe_by: "slot" as const,
    },
  };
  const badRes = validateScheduleDraft(conflicted.fields, "2026-12-29T09:00:00Z");
  assert.equal(badRes.schemaOk, false);
  assert.equal(badRes.writeConflicts, 4);
  assert.equal(badRes.draftJson, null);
  assert.equal(badRes.exportRunbookMd, null);
  assert.equal(formatNextTriggersSummary(badRes).isError, true);

  const restored = restoreDraftWriteGuardrails(conflicted);
  const okRes = validateScheduleDraft(restored.fields, "2026-12-29T09:00:00Z");
  assert.equal(okRes.schemaOk, true);
  assert.equal(okRes.writeConflicts, 0);
  assert.ok(okRes.draftJson !== null);
  assert.ok(okRes.exportRunbookMd !== null);
});

test("formatTaskNextLabel renders honest next-run labels per plan and trigger", () => {
  const demoVm = buildActiveScheduleViewModel(undefined, "demo");
  const paused = demoVm.taskMap.get("demo.billing.dispatch")!;
  const eventTask = demoVm.taskMap.get("demo.alert.triage")!;
  const activeTask = demoVm.taskMap.get("demo.service.health")!;

  assert.equal(formatTaskNextLabel(paused, demoVm.asOf).label, "已暂停");
  assert.equal(formatTaskNextLabel(eventTask, demoVm.asOf).label, "按需");
  assert.equal(formatTaskNextLabel(activeTask, demoVm.asOf).label, "17:30");
});

test("S2 same task dropping old slotKey resets attempt to new slot latest instead of leaking old attempt", () => {
  const beforeFeed: ScheduleFeedPayload = {
    seq: 1,
    instanceId: "inst-1",
    datasetKind: "live",
    asOf: "2026-12-29T09:30:00Z",
    lastTrustedAsOf: "2026-12-29T09:30:00Z",
    sourceDirLabel: "~/.paseo/schedules",
    tasks: [
      {
        id: "paseo.schedule.77777777",
        title: "滚动裁剪任务",
        mode: "observed",
        owner: null,
        source: "paseo.schedule",
        native_id: "77777777",
        plan: "active",
        trigger: { type: "cron", value: "*/5 * * * *", tz: "Asia/Singapore" },
        next_at: "2026-12-29T09:35:00Z",
        runs: [
          {
            id: "r1",
            attempt: 1,
            origin: "unknown",
            scheduled_at: "2026-12-29T09:20:00Z",
            started_at: "2026-12-29T09:20:01Z",
            ended_at: "2026-12-29T09:20:05Z",
            state: "failed",
            health: "unknown",
            code: "EXEC_ERROR",
          },
          {
            id: "r2",
            attempt: 1,
            origin: "unknown",
            scheduled_at: "2026-12-29T09:25:00Z",
            started_at: "2026-12-29T09:25:01Z",
            ended_at: "2026-12-29T09:25:04Z",
            state: "failed",
            health: "unknown",
            code: "EXEC_ERROR",
          },
          {
            id: "r2",
            attempt: 2,
            origin: "unknown",
            scheduled_at: "2026-12-29T09:25:00Z",
            started_at: "2026-12-29T09:25:08Z",
            ended_at: "2026-12-29T09:25:12Z",
            state: "succeeded",
            health: "ok",
          },
        ],
      },
    ],
  };

  const ui = selectTaskSlot(createInitialScheduleUiState("live"), "paseo.schedule.77777777", "run:r1", 1);
  const vmBefore = buildActiveScheduleViewModel(beforeFeed, "live");
  assert.equal(resolveScheduleSelection(vmBefore, ui).selectedRun?.id, "r1");
  assert.equal(resolveScheduleSelection(vmBefore, ui).selectedRun?.attempt, 1);

  const afterFeed: ScheduleFeedPayload = {
    ...beforeFeed,
    seq: 2,
    tasks: [
      {
        ...beforeFeed.tasks[0]!,
        runs: beforeFeed.tasks[0]!.runs.filter((r) => r.id !== "r1"),
      },
    ],
  };
  const vmAfter = buildActiveScheduleViewModel(afterFeed, "live");
  const resolvedAfter = resolveScheduleSelection(vmAfter, ui);
  assert.equal(resolvedAfter.selectedSlot?.slotKey, "run:r2");
  assert.equal(resolvedAfter.selectedRun?.attempt, 2, "Must pick latest attempt #2 on fallback slot instead of leaking #1 from dropped r1");
  assert.equal(resolvedAfter.selectedRun?.state, "succeeded");
});

test("I2 shouldAcceptFeedPayload + advanceFeedCursor retire old instanceId and reject A(5)->B(1)->A(6)", () => {
  let cursor = createFeedSeqCursor();
  assert.equal(shouldAcceptFeedPayload(cursor, { instanceId: "a", seq: 5 }), true);
  cursor = advanceFeedCursor(cursor, { instanceId: "a", seq: 5 });

  assert.equal(shouldAcceptFeedPayload(cursor, { instanceId: "a", seq: 3 }), false);
  assert.equal(shouldAcceptFeedPayload(cursor, { instanceId: "a", seq: 5 }), true);

  assert.equal(shouldAcceptFeedPayload(cursor, { instanceId: "b", seq: 1 }), true);
  cursor = advanceFeedCursor(cursor, { instanceId: "b", seq: 1 });
  assert.deepEqual(cursor.retiredInstanceIds, ["a"]);

  assert.equal(
    shouldAcceptFeedPayload(cursor, { instanceId: "a", seq: 6 }),
    false,
    "Retired instance a must be rejected even with a higher seq",
  );
  assert.equal(shouldAcceptFeedPayload(cursor, { instanceId: "b", seq: 2 }), true);
});
