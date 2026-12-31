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
  addScriptFormArg,
  advanceFeedCursor,
  buildActiveScheduleViewModel,
  buildScheduleBoard,
  runCategory,
  visibleCards,
  buildHistoryEntries,
  changeHistoryPage,
  createDraftUiState,
  createFeedSeqCursor,
  createInitialScheduleUiState,
  createScriptFormState,
  extractRecoveryThresholds,
  extractSuppressedRunKeys,
  filterScheduleIncidents,
  filterScheduleTasks,
  formatNextTriggersSummary,
  formatScriptNextTriggersSummary,
  formatTaskNextLabel,
  groupSlotsByTimestamp,
  hasActiveScheduleFilter,
  locateFromIncident,
  moveDraftStep,
  removeDraftStep,
  removeScriptFormArg,
  resetScheduleFilters,
  resolveEscalatedAgentId,
  resolveScheduleSelection,
  resolveScriptRunMeta,
  restoreDraftWriteGuardrails,
  returnToIncidents,
  scriptFormStateFromConfig,
  selectIncidentRow,
  selectTaskRow,
  selectTaskSlot,
  shouldAcceptFeedPayload,
  switchSourceMode,
  updateDraftAccess,
  updateDraftTriggerType,
  updateScriptFormArg,
  validateScriptForm,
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

test("script schedule form presets, config round-trip, validation, and recoveryThreshold propagation", () => {
  const jsonForm = createScriptFormState("json_check");
  const validRes = validateScriptForm(jsonForm, "2026-12-29T09:00:00Z");
  assert.equal(validRes.ok, true);
  assert.equal(validRes.value?.command, "python3");
  assert.deepEqual(validRes.value?.args, ["scripts/health_check.py", "--json"]);
  assert.equal(validRes.value?.recoveryThreshold, 2);
  assert.equal(formatScriptNextTriggersSummary(validRes, "interval").isError, false);

  const emptyCmd = validateScriptForm({ ...createScriptFormState("custom"), command: "" });
  assert.equal(emptyCmd.ok, false);
  assert.ok(emptyCmd.fieldErrors.command);

  const missingBot = validateScriptForm({
    ...jsonForm,
    escalationKind: "bot",
    botId: "   ",
  });
  assert.equal(missingBot.ok, false);
  assert.ok(missingBot.fieldErrors["escalation.botId"]);

  const withBot = validateScriptForm({
    ...jsonForm,
    escalationKind: "bot",
    botId: "bot-ops",
    triagePrompt: "检查上游限流",
  });
  assert.equal(withBot.ok, true);
  assert.equal(withBot.value?.escalation.kind, "bot");
  assert.equal(withBot.value?.escalation.botId, "bot-ops");
  assert.equal(
    withBot.value?.escalation.sessionMode,
    "new_thread_per_incident",
    "New script bot escalation should default to new_thread_per_incident",
  );

  const dedicatedBot = validateScriptForm({
    ...jsonForm,
    escalationKind: "bot",
    escalationSessionMode: "dedicated_thread",
    botId: "bot-ops",
  });
  assert.equal(dedicatedBot.ok, true);
  assert.equal(dedicatedBot.value?.escalation.sessionMode, "dedicated_thread");

  const noneEsc = validateScriptForm(jsonForm);
  assert.equal(noneEsc.ok, true);
  assert.equal(noneEsc.value?.escalation.sessionMode, undefined);

  let argForm = createScriptFormState("custom");
  argForm = { ...argForm, command: "node" };
  argForm = addScriptFormArg(argForm);
  argForm = addScriptFormArg(argForm);
  argForm = updateScriptFormArg(argForm, 0, "");
  argForm = updateScriptFormArg(argForm, 1, "a\nb");
  const argValid = validateScriptForm(argForm, "2026-12-29T09:00:00Z");
  assert.equal(argValid.ok, true);
  assert.deepEqual(argValid.value?.args, ["", "a\nb"]);

  const nulArgInvalid = validateScriptForm(updateScriptFormArg(argForm, 1, "bad\u0000arg"));
  assert.equal(nulArgInvalid.ok, false);
  assert.ok(nulArgInvalid.fieldErrors["args.1"], "Must surface per-row args.1 error");

  const ctrlCmdInvalid = validateScriptForm({ ...jsonForm, command: "\npython3\t" });
  assert.equal(ctrlCmdInvalid.ok, false);
  assert.ok(ctrlCmdInvalid.fieldErrors.command, "Must not silently trim control chars on command");

  const ctrlCwdInvalid = validateScriptForm({ ...jsonForm, cwd: ".\n" });
  assert.equal(ctrlCwdInvalid.ok, false);
  assert.ok(ctrlCwdInvalid.fieldErrors.cwd, "Must not silently trim control chars on cwd");

  const overTimeoutInvalid = validateScriptForm({ ...jsonForm, timeoutS: "86401" });
  assert.equal(overTimeoutInvalid.ok, false);
  assert.ok(overTimeoutInvalid.fieldErrors.timeoutS);

  argForm = removeScriptFormArg(argForm, 0);
  assert.deepEqual(argForm.args, ["a\nb"]);

  const roundTrip = scriptFormStateFromConfig({
    id: "script.health",
    title: "脚本巡检",
    owner: "值班组",
    revision: 2,
    plan: "active",
    trigger: { type: "cron", value: "*/5 * * * *", tz: "Asia/Singapore" },
    command: "node",
    args: ["", "a\nb"],
    cwd: ".",
    outputMode: "auto",
    policy: validRes.value!.policy,
    recoveryThreshold: 3,
    escalation: { kind: "bot", botId: "bot-ops", triagePrompt: "排查", notifyDesktop: true },
    createdAt: "2026-12-29T08:00:00Z",
    updatedAt: "2026-12-29T08:30:00Z",
  });
  assert.equal(roundTrip.editingId, "script.health");
  assert.deepEqual(roundTrip.args, ["", "a\nb"]);
  assert.equal(roundTrip.escalationSessionMode, "reuse_active", "Legacy config without sessionMode maps to reuse_active");

  const roundTripDedicated = scriptFormStateFromConfig({
    id: "script.dedicated",
    title: "专属会话巡检",
    owner: "值班组",
    revision: 1,
    plan: "active",
    trigger: { type: "interval", value: "PT1M", tz: "Asia/Singapore" },
    command: "python3",
    args: ["check.py"],
    cwd: ".",
    outputMode: "json",
    policy: validRes.value!.policy,
    recoveryThreshold: 2,
    escalation: {
      kind: "bot",
      botId: "bot-ops",
      sessionMode: "dedicated_thread",
      notifyDesktop: true,
    },
    createdAt: "2026-12-29T08:00:00Z",
    updatedAt: "2026-12-29T08:30:00Z",
  });
  assert.equal(roundTripDedicated.escalationSessionMode, "dedicated_thread");

  const roundTripLegacyNone = scriptFormStateFromConfig({
    id: "script.legacy-none",
    title: "旧版仅记录任务",
    owner: "值班组",
    revision: 1,
    plan: "paused",
    trigger: { type: "interval", value: "PT5M", tz: "Asia/Singapore" },
    command: "python3",
    args: ["check.py"],
    cwd: ".",
    outputMode: "json",
    policy: validRes.value!.policy,
    recoveryThreshold: 2,
    escalation: { kind: "none", notifyDesktop: true },
    createdAt: "2026-12-29T08:00:00Z",
    updatedAt: "2026-12-29T08:00:00Z",
  });
  assert.equal(
    roundTripLegacyNone.escalationSessionMode,
    "new_thread_per_incident",
    "Legacy kind:none config without sessionMode should default to new_thread_per_incident when switching to bot",
  );
  assert.equal(roundTrip.recoveryThreshold, "3");

  const scriptFeed: ScheduleFeedPayload = {
    seq: 1,
    datasetKind: "live",
    asOf: "2026-12-29T09:20:00Z",
    lastTrustedAsOf: "2026-12-29T09:20:00Z",
    sourceDirLabel: "~/.paseo/schedules",
    tasks: [
      {
        id: "script.health",
        title: "脚本巡检",
        mode: "declared",
        owner: "值班组",
        source: "script.timer",
        native_id: "script.health",
        revision: 1,
        plan: "active",
        trigger: { type: "interval", value: "PT5M", tz: "Asia/Singapore" },
        next_at: "2026-12-29T09:25:00Z",
        policy: validRes.value!.policy,
        steps: [],
        runs: [
          {
            id: "r1",
            attempt: 1,
            origin: "scheduled",
            scheduled_at: "2026-12-29T09:05:00Z",
            started_at: "2026-12-29T09:05:00Z",
            ended_at: "2026-12-29T09:05:01Z",
            state: "succeeded",
            health: "warning",
            code: "RATE_LIMIT",
          },
          {
            id: "r2",
            attempt: 1,
            origin: "scheduled",
            scheduled_at: "2026-12-29T09:10:00Z",
            started_at: "2026-12-29T09:10:00Z",
            ended_at: "2026-12-29T09:10:01Z",
            state: "succeeded",
            health: "ok",
          },
          {
            id: "r3",
            attempt: 1,
            origin: "scheduled",
            scheduled_at: "2026-12-29T09:15:00Z",
            started_at: "2026-12-29T09:15:00Z",
            ended_at: "2026-12-29T09:15:01Z",
            state: "succeeded",
            health: "ok",
          },
        ],
      },
    ],
    scriptTasks: {
      "script.health": {
        config: {
          id: "script.health",
          title: "脚本巡检",
          owner: "值班组",
          revision: 1,
          plan: "active",
          trigger: { type: "interval", value: "PT5M", tz: "Asia/Singapore" },
          command: "node",
          args: [],
          cwd: ".",
          outputMode: "json",
          policy: validRes.value!.policy,
          recoveryThreshold: 2,
          escalation: { kind: "bot", botId: "bot-ops", notifyDesktop: true },
          createdAt: "2026-12-29T08:00:00Z",
          updatedAt: "2026-12-29T08:00:00Z",
        },
        runMetaByKey: {
          "r1#1": {
            exitCode: 0,
            durationMs: 120,
            summary: "上游 429 限流",
            escalationKind: "opened",
            escalatedAgentId: "agent-triage-1",
            escalatedBotId: "bot-ops",
            escalatedAt: "2026-12-29T09:05:02Z",
            escalationStatus: "queued",
          },
        },
        escalationState: {
          activeIncidentCode: null,
          activeSeverity: null,
          consecutiveOkCount: 0,
          lastAlertAt: "2026-12-29T09:05:02Z",
          lastEscalatedAgentId: "agent-triage-1",
          lastEscalatedBotId: "bot-ops",
        },
      },
    },
  };

  assert.deepEqual(extractRecoveryThresholds(scriptFeed.scriptTasks), { "script.health": 2 });
  const vm = buildActiveScheduleViewModel(scriptFeed, "live");
  assert.equal(vm.incidents[0]?.status, "已恢复", "Custom recoveryThreshold=2 should confirm recovery after 2 ok runs");
  const meta = scriptFeed.scriptTasks!["script.health"]!;
  const runMeta = resolveScriptRunMeta(meta, scriptFeed.tasks[0]!.runs[0]!);
  assert.equal(runMeta?.summary, "上游 429 限流");
  assert.equal(resolveEscalatedAgentId(meta, runMeta), "agent-triage-1");
});

test("I3 + R2-P2-2 suppressed dry-run ok does not recover failed incident and protocol anomalies surface in dashboard", () => {
  const policy = {
    access: "read" as const,
    timeout_s: 60,
    grace_s: 60,
    max_attempts: 1 as const,
    overlap: "skip" as const,
    misfire: "skip" as const,
    notify: "changes" as const,
    cooldown_s: 1800,
    dedupe_by: "slot" as const,
  };
  const feed: ScheduleFeedPayload = {
    seq: 1,
    datasetKind: "live",
    asOf: "2026-12-29T09:20:00Z",
    lastTrustedAsOf: "2026-12-29T09:20:00Z",
    sourceDirLabel: "~/.paseo/schedules",
    tasks: [
      {
        id: "script.dryrun-guard",
        title: "试跑不误恢复任务",
        mode: "declared",
        owner: "值班组",
        source: "script.timer",
        native_id: "script.dryrun-guard",
        revision: 1,
        plan: "active",
        trigger: { type: "interval", value: "PT5M", tz: "Asia/Singapore" },
        next_at: "2026-12-29T09:25:00Z",
        policy,
        steps: [],
        runs: [
          {
            id: "r-fail",
            attempt: 1,
            origin: "scheduled",
            scheduled_at: "2026-12-29T09:05:00Z",
            started_at: "2026-12-29T09:05:00Z",
            ended_at: "2026-12-29T09:05:01Z",
            state: "failed",
            health: "unknown",
            code: "SCRIPT_EXIT_NONZERO",
          },
          {
            id: "r-dry-ok",
            attempt: 1,
            origin: "manual",
            scheduled_at: "2026-12-29T09:10:00Z",
            started_at: "2026-12-29T09:10:00Z",
            ended_at: "2026-12-29T09:10:01Z",
            state: "succeeded",
            health: "ok",
          },
        ],
      },
      {
        id: "script.protocol-bad",
        title: "协议异常任务",
        mode: "declared",
        owner: "值班组",
        source: "script.timer",
        native_id: "script.protocol-bad",
        revision: 1,
        plan: "active",
        trigger: { type: "interval", value: "PT5M", tz: "Asia/Singapore" },
        next_at: "2026-12-29T09:25:00Z",
        policy,
        steps: [],
        runs: [
          {
            id: "r-proto",
            attempt: 1,
            origin: "scheduled",
            scheduled_at: "2026-12-29T09:15:00Z",
            started_at: "2026-12-29T09:15:00Z",
            ended_at: "2026-12-29T09:15:01Z",
            state: "succeeded",
            health: "unknown",
            code: "INVALID_JSON_OUTPUT",
          },
        ],
      },
    ],
    scriptTasks: {
      "script.dryrun-guard": {
        config: {
          id: "script.dryrun-guard",
          title: "试跑不误恢复任务",
          owner: "值班组",
          revision: 1,
          plan: "active",
          trigger: { type: "interval", value: "PT5M", tz: "Asia/Singapore" },
          command: "node",
          args: [],
          cwd: ".",
          outputMode: "json",
          policy,
          recoveryThreshold: 1,
          escalation: { kind: "none", notifyDesktop: false },
          createdAt: "2026-12-29T08:00:00Z",
          updatedAt: "2026-12-29T08:00:00Z",
        },
        runMetaByKey: {
          "r-fail#1": { exitCode: 1, durationMs: 50 },
          "r-dry-ok#1": { exitCode: 0, durationMs: 40, suppressEscalation: true },
        },
        escalationState: {
          activeIncidentCode: "SCRIPT_EXIT_NONZERO",
          activeSeverity: "failed",
          consecutiveOkCount: 0,
          lastAlertAt: "2026-12-29T09:05:01Z",
          lastEscalatedAgentId: null,
          lastEscalatedBotId: null,
        },
      },
      "script.protocol-bad": {
        config: {
          id: "script.protocol-bad",
          title: "协议异常任务",
          owner: "值班组",
          revision: 1,
          plan: "active",
          trigger: { type: "interval", value: "PT5M", tz: "Asia/Singapore" },
          command: "node",
          args: [],
          cwd: ".",
          outputMode: "json",
          policy,
          recoveryThreshold: 2,
          escalation: { kind: "none", notifyDesktop: false },
          createdAt: "2026-12-29T08:00:00Z",
          updatedAt: "2026-12-29T08:00:00Z",
        },
        runMetaByKey: {
          "r-proto#1": { exitCode: 0, durationMs: 30 },
        },
        escalationState: {
          activeIncidentCode: "INVALID_JSON_OUTPUT",
          activeSeverity: "warning",
          consecutiveOkCount: 0,
          lastAlertAt: "2026-12-29T09:15:01Z",
          lastEscalatedAgentId: null,
          lastEscalatedBotId: null,
        },
      },
    },
  };

  const suppressed = extractSuppressedRunKeys(feed.scriptTasks);
  assert.ok(suppressed?.["script.dryrun-guard"]?.has("r-dry-ok#1"));

  const vm = buildActiveScheduleViewModel(feed, "live");
  const dryTask = vm.taskMap.get("script.dryrun-guard")!;
  assert.equal(dryTask.needsAttention, true);
  assert.equal(dryTask.taskIncidents[0]?.status, "待核对", "Suppressed dry-run ok must NOT recover failed incident");

  const protoTask = vm.taskMap.get("script.protocol-bad")!;
  assert.equal(protoTask.needsAttention, true);
  assert.equal(protoTask.taskIncidents.length, 1);
  assert.equal(protoTask.taskIncidents[0]?.code, "INVALID_JSON_OUTPUT");
  assert.equal(protoTask.taskIncidents[0]?.status, "待核对");
});

test("board ranks running/failing cards, keeps hidden focus and scopes counts before status filtering", () => {
  const vm = buildActiveScheduleViewModel(undefined, "demo");
  const ui = createInitialScheduleUiState("demo");
  const board = buildScheduleBoard(vm, ui);
  assert.deepEqual(board.cards.slice(0, 2).map((t) => t.latestSlot?.kind), ["running", "fail"]);
  const last = board.cards.at(-1)!;
  assert.deepEqual(visibleCards(board.cards, last.id, 3, false), [board.cards[0], last]);
  assert.equal(visibleCards(board.cards, last.id, 3, true).length, 8);
  assert.equal(resolveScheduleSelection(vm, { ...ui, focusedId: last.id }).selectedTask, last);
  assert.equal(resolveScheduleSelection(vm, { ...ui, focusedId: last.id }).selectedSlot, null);
  assert.deepEqual(board.counts, { failed: 3, warning: 11, running: 1, healthy: 28 });
  assert.deepEqual(board.week, { total: 36, failed: 3, succeeded: 32 });
  assert.equal(board.pending, 5);
  for (const runFilter of ["failed", "warning", "running", "healthy"] as const) {
    const filtered = buildScheduleBoard(vm, { ...ui, runFilter });
    assert.deepEqual(filtered.counts, board.counts);
    assert.deepEqual(filtered.week, board.week);
    const rounds = filtered.rows.filter((r) => r.type === "round");
    assert.equal(rounds.length, board.counts[runFilter]);
    assert.ok(rounds.every((r) => runCategory(r.slot.kind) === runFilter));
    assert.equal(runCategory(resolveScheduleSelection(vm, { ...ui, runFilter }).selectedSlot!.kind), runFilter);
  }
  const bySource = buildScheduleBoard(vm, { ...ui, navGroup: "source:bot.routine" });
  assert.equal(bySource.cards.length, 1);
  assert.equal(bySource.counts.running, 1);
  assert.equal(bySource.pending, 0);
  const focused = buildScheduleBoard(vm, { ...ui, focusedId: "demo.data.verify" });
  assert.equal(focused.pending, 2);
  assert.equal(focused.cards.length, 8);
  assert.equal(focused.visibleTasks.length, 1);
  assert.ok(focused.rows.every((r) => r.type === "day" || r.task.id === "demo.data.verify"));
  assert.ok(focused.rows.some((r) => r.type === "round" && r.slot.kind === "lost"));
  assert.equal(runCategory("succeeded_unknown"), null);
});

test("board groups by Singapore midnight, counts retries once and bounds the seven-day window", () => {
  const task = sampleLiveFeed.tasks[0]!;
  const run = task.runs[0]!;
  const vm = buildActiveScheduleViewModel({
    ...sampleLiveFeed, tasks: [{ ...task, runs: [
      ...task.runs,
      { ...run, id: "old", scheduled_at: "2026-12-22T09:29:59Z" },
      { ...run, id: "boundary", scheduled_at: "2026-12-22T09:30:00Z" },
      { ...run, id: "before", scheduled_at: "2026-12-28T15:59:59Z" },
      { ...run, id: "after", scheduled_at: "2026-12-28T16:00:00Z" },
    ] }],
  }, "live");
  const board = buildScheduleBoard(vm, createInitialScheduleUiState());
  assert.deepEqual(board.week, { total: 4, failed: 3, succeeded: 1 });
  assert.equal(board.counts.healthy, 0, "unknown business health is not healthy");
  assert.deepEqual(board.rows.filter((r) => r.type === "day").map((r) => [r.date, r.count, r.failed]), [
    ["2026-12-29", 2, 1], ["2026-12-28", 1, 1], ["2026-12-22", 2, 2],
  ]);
});

test("returning from a located attempt restores incident scope, search and source without pinning the target", () => {
  const vm = buildActiveScheduleViewModel(undefined, "demo");
  const ui = { ...createInitialScheduleUiState("demo"), navGroup: "incidents" as const,
    incidentGroup: "source:systemd.timer" as const, incScope: "观察中" as const, search: "库存" };
  const inc = resolveScheduleSelection(vm, ui).selectedIncident!;
  const ev = inc.events.find((e) => e.slotKey)!;
  const located = locateFromIncident(ui, inc.id, inc.taskId, ev.slotKey, ev.attempt);
  assert.equal(resolveScheduleSelection(vm, located).selectedSlot?.slotKey, ev.slotKey);
  const returned = returnToIncidents(located);
  assert.equal(returned.focusedId, null);
  assert.equal(returned.incidentGroup, ui.incidentGroup);
  assert.equal(returned.search, ui.search);
  assert.equal(resolveScheduleSelection(vm, returned).selectedIncident?.id, inc.id);
});

test("schedule targets keep colliding original and Plus IDs distinct, retain disabled names and respect order", async () => {
  const { scheduleBotTargets, scheduleBotLabel } = await import("./model");
  const plus = [{ id: "ops", name: "Ops" }];
  const upstream = { bots: [...plus, { id: "disabled", name: "Past" }], scheduleBotIds: ["ops"] };
  for (const originalFirst of [false, true]) {
    const { choices, names } = scheduleBotTargets(plus, upstream, originalFirst);
    assert.deepEqual(choices.map(b => b.id), originalFirst ? ["paseo-bots:ops", "ops"] : ["ops", "paseo-bots:ops"]);
    assert.equal(scheduleBotLabel("paseo-bots:ops", names), "Ops · 原版 (paseo-bots:ops)");
    assert.equal(scheduleBotLabel("paseo-bots:disabled", names), "Past · 原版 (paseo-bots:disabled)");
    assert.equal(scheduleBotLabel("missing", names), "missing");
  }
  assert.deepEqual(scheduleBotTargets(plus, undefined, true).choices, plus);
});
