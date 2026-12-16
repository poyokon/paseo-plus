import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";
import type { FactoryControlRunInput, FactoryRun, FactoryStageId } from "../../shared/factory";
import type { CreateFactoryRunInput } from "./state-machine";
import type { StageVerdict } from "./verdict";

const sourceDir = new URL("../../", import.meta.url).href;
const loader = registerHooks({
  resolve(specifier, context, next) {
    if (context.parentURL?.startsWith(sourceDir) && !context.parentURL.includes("/node_modules/") &&
        specifier.startsWith(".") && !specifier.endsWith(".ts")) {
      return next(specifier + ".ts", context);
    }
    return next(specifier, context);
  },
});
const {
  FACTORY_PANEL_ID, FACTORY_PROVIDER_ID, FACTORY_ROLES, FACTORY_SCREEN_ID, FACTORY_SETTINGS_ID,
  FACTORY_STAGE_IDS, FACTORY_TIMELINE_KIND, FactoryOverviewSnapshotSchema, FactoryRunSchema,
  FactorySettingsSchema, FactoryTimelineDataSchema, canCompleteLocalDelivery, canResumeGateWorker, defaultFactoryName,
  factoryDisplayName, factoryRunTitle, factorySettings, factorySnapshotRpc,
  factoryWatchSubscription, factoryStartRunRpc, factoryResolveGateRpc, factoryControlRunRpc, isTimeoutGate,
} = await import("../../shared/factory");
const {
  applyControlAction, applyGateDecision, applyStageFailure, applyStageResult,
  bindStageAgent, createFactoryRun, getStageOwnerRole, manualCompleteTarget, recordCompletionNote,
} = await import("./state-machine");
const { parseStageVerdict, formatVerdictInstruction } = await import("./verdict");
const { issueReport, supervisorReport } = await import("../../shared/factory-report");
const { parseCommand } = await import("./commands");
loader.deregister();

const created = "2026-01-01T00:00:00.000Z";
const now = "2026-01-01T00:01:00.000Z";
const prUrl = "https://example.com/org/repo/pull/7";
const reviewLinks = { prUrl, reviewUrl: prUrl + "#pullrequestreview-8" };
const agent = {
  agentId: "agent", profileId: "p", profileName: "profile", provider: "provider",
  model: "model", status: "running",
};

function create(overrides: Partial<CreateFactoryRunInput> = {}) {
  return createFactoryRun({
    id: "r", workspaceId: "w", workspaceName: "Workspace", projectName: "Project",
    cwd: "project", requirement: "Support a new workflow", providerAgentId: "parent",
    ...overrides,
  }, created);
}

function record(run: FactoryRun, id = run.currentStageId) {
  const item = run.stages.find(s => s.id === id);
  assert.ok(item);
  return item;
}

function check(run: FactoryRun, id: FactoryStageId, kind?: NonNullable<FactoryRun["pendingGate"]>["kind"]) {
  assert.deepEqual(FactoryRunSchema.parse(run), run);
  assert.equal(run.currentStageId, id);
  assert.equal(run.currentRole, getStageOwnerRole(run, id));
  assert.equal(record(run).role, run.currentRole);
  assert.equal(run.status, kind ? "waiting_gate" : id === "completed" ? "completed" : "running");
  assert.equal(run.pendingGate?.kind, kind);
  assert.equal(run.stages.filter(item => item.status === "running").length, run.status === "running" ? 1 : 0);
  if (kind) {
    assert.equal(run.pendingGate?.stageId, id);
    assert.equal(run.pendingGate?.allowCleanupToggle, kind === "close");
    assert.equal(run.activeAgentId, null);
  }
  assert.equal(new Set(run.history.map(item => item.id)).size, run.history.length);
}

function result(run: FactoryRun, decision: StageVerdict["decision"], fields: Partial<StageVerdict> = {}) {
  const dispatched = record(run).agentId ? run : bindStageAgent(run, run.currentStageId, agent, now, "round");
  return applyStageResult(dispatched, run.currentStageId, {
    decision, summary: decision, verificationCommands: decision === "pass" ? ["npm test"] : undefined, ...fields,
  }, now);
}

function approve(run: FactoryRun, cleanupWorktree?: boolean) {
  return applyGateDecision(run, { runId: run.id, gateId: run.pendingGate?.id ?? "", action: "approve", cleanupWorktree }, now);
}

function reject(run: FactoryRun, note: string) {
  return applyGateDecision(run, { runId: run.id, gateId: run.pendingGate!.id, action: "reject_rework", note }, now);
}

function control(run: FactoryRun, action: FactoryControlRunInput["action"]) {
  const base = { runId: run.id, note: "operator" };
  return applyControlAction(run, action === "skip_stage"
    ? { ...base, action, stageId: run.currentStageId, version: run.history.length }
    : { ...base, action }, now);
}

function atTest(maxAutoRework = 3) {
  const intake = create({ templateId: "quick-fix", maxAutoRework });
  return result(result(intake, "proceed", { implementerRole: "lead" }), "proceed");
}

function atRelease(run = atTest()) {
  return result(result(run, "pass"), "ready", { deliveryReport: "verified" });
}

test("settings defaults, partial role configuration, complete overview bindings and RPC contracts", () => {
  assert.deepEqual(factorySettings.schema.parse({}), {
    defaultTemplateId: "standard-delivery", defaultGatePolicy: "strict-gates",
    maxAutoRework: 3, autoOpenPanel: true, cleanupWorktreeByDefault: true,
    createIssueByDefault: true, issueTrackerMode: "auto", confirmPublicRepoIssue: true, deduplicatePermissionNotifications: false,
    advisorEnabled: true, advisorAutoTrigger: false, advisorTone: "imperial",
    roleProfileIds: {},
    previewEnabled: true, previewRuntimeMode: "local", remoteDockerHost: "", remotePreviewDomain: "",
    remoteBaseDir: "/var/tmp/paseo-factory-runs", releaseDockerHost: "",
    releaseBaseDir: "~/paseo-factory-releases", releaseAutoPromote: true,
    lumeApiUrl: "http://127.0.0.1:7777",
    previewAutoSync: true, previewTtlMinutes: 120,
  });
  const roleProfileIds = { lead: "p", tester: null };
  assert.deepEqual(FactorySettingsSchema.parse({ roleProfileIds }).roleProfileIds, roleProfileIds);
  assert.equal(FactorySettingsSchema.safeParse({ roleProfileIds: { unknown: "p" } }).success, false);
  for (const maxAutoRework of [0, 1.5, 11]) {
    assert.equal(FactorySettingsSchema.safeParse({ maxAutoRework }).success, false);
    assert.throws(() => create({ maxAutoRework }));
  }
  for (const maxAutoRework of [1, 10]) assert.equal(create({ maxAutoRework }).maxAutoRework, maxAutoRework);
  assert.equal(factoryStartRunRpc.input.safeParse({ workspaceId: "w", requirement: "" }).success, false);
  assert.deepEqual([factorySnapshotRpc.name, factoryWatchSubscription.name, factoryStartRunRpc.name,
    factoryResolveGateRpc.name, factoryControlRunRpc.name], [
    "factory.snapshot", "factory.watch", "factory.start-run", "factory.resolve-gate", "factory.control-run",
  ]);
  assert.equal(factorySnapshotRpc.output, factoryWatchSubscription.event);
  const run = create();
  const snapshot = {
    storageWarning: null, unfinishedWorkers: [], runs: [run], profiles: [], updatedAt: now,
    roleBindings: Object.fromEntries(FACTORY_ROLES.map(role => [role, null])),
  };
  assert.deepEqual(FactoryOverviewSnapshotSchema.parse(snapshot), snapshot);
  assert.equal(FactoryOverviewSnapshotSchema.safeParse({ ...snapshot, roleBindings: {} }).success, false);
  assert.equal(FactoryTimelineDataSchema.parse({
    ...run, runId: run.id, summary: "starting", pendingGateTitle: null,
  }).runId, run.id);
});

test("standard delivery binds the selected lead and requires both approvals before completion", () => {
  let run = create();
  check(run, "intake");
  assert.equal(run.stages.length, 11);
  assert.deepEqual(run.stages.map(s => s.id), FACTORY_STAGE_IDS);
  assert.equal(run.stages.filter(s => s.status === "pending").length, 10);
  const criteria = ["unit tests"];
  run = result(run, "proceed", { acceptanceCriteria: criteria, implementerRole: "lead" });
  criteria.push("mutated");
  assert.deepEqual(run.acceptanceCriteria, ["unit tests"]);
  check(run, "design");
  run = result(run, "proceed", { designNotes: "keep contracts stable" });
  assert.equal(run.designNotes, "keep contracts stable");
  check(run, "implement");
  assert.equal(run.currentRole, "lead");
  const before = structuredClone(run);
  const bound = bindStageAgent(run, "implement", agent, now);
  assert.deepEqual(run, before);
  const termId = record(bound).termId;
  assert.ok(termId);
  assert.deepEqual(bound.roleAgents.lead, { ...agent, role: "lead", updatedAt: now, termId });
  assert.equal(bound.history.at(-1)?.termId, termId);
  const rebound = bindStageAgent(bound, "implement", agent, now, "second");
  assert.equal(record(rebound).termId, termId);
  const replacement = bindStageAgent(rebound, "implement", { ...agent, agentId: "replacement" }, now, "third");
  assert.notEqual(record(replacement).termId, termId);
  assert.equal(bound.activeAgentId, "agent");
  assert.equal(bound.providerAgentId, "parent");
  assert.equal(record(bound).profileName, "profile");
  const artifacts = { changedFiles: ["foo.ts"], verificationCommands: ["npm test"], commitSha: "abc123" };
  run = result(bound, "proceed", artifacts);
  assert.equal(record(bound).status, "running");
  assert.equal(run.activeAgentId, null);
  assert.equal(record(run, "implement").agentId, "agent");
  assert.deepEqual(record(run, "implement").artifacts, { ...artifacts, prUrl: null, reviewUrl: null });
  check(run, "test");
  run = result(run, "pass");
  check(run, "deliver");
  run = result(run, "ready", { deliveryReport: "delivered", prTitle: "title", prBody: "body" });
  assert.deepEqual([run.deliveryReport, run.prTitle, run.prBody], ["delivered", "title", "body"]);
  check(run, "release_gate", "release");
  assert.equal(run.pendingGate?.nextStageId, "review");
  run = approve(run, false);
  assert.equal(run.cleanupWorktreeOnClose, true);
  assert.equal(record(run, "release_gate").status, "passed");
  check(run, "review");
  run = result(run, "approved", reviewLinks);
  assert.deepEqual({ prUrl: run.prUrl, reviewUrl: run.reviewUrl }, reviewLinks);
  check(run, "close_gate", "close");
  assert.equal(run.pendingGate?.nextStageId, "closing");
  run = approve(run, false);
  assert.equal(run.cleanupWorktreeOnClose, false);
  check(run, "closing");
  run = result(run, "proceed");
  check(run, "completed");
  assert.equal(run.completedAt, now);
  assert.equal(record(run, "closing").status, "passed");
  assert.equal(record(run).status, "passed");
  assert.throws(() => control(run, "retry_stage"));
  assert.throws(() => control(run, "cancel"));
});

test("intake can confirm or override either template's design choice", () => {
  const quick = create({ templateId: "quick-fix" });
  assert.equal(quick.skipDesign, true);
  assert.equal(record(quick, "design").status, "skipped");
  check(result(quick, "proceed"), "implement");
  const restored = result(quick, "proceed", { skipDesign: false });
  check(restored, "design");
  assert.equal(record(restored).status, "running");
  const fast = result(create(), "proceed", { skipDesign: true });
  check(fast, "implement");
  assert.equal(record(fast, "design").status, "skipped");
});

test("issue approval preserves step-by-step confirmation and resumes legacy strict gates at attempt one", () => {
  const request = { host: "github.com", slug: "org/demo", platform: "github", visibility: "public", title: "Issue", body: "Details", summary: "Create?" } as const;
  const verdict = { decision: "proceed", summary: "Design next" } as const;
  const step = applyStageResult(create({ gatePolicy: "step-by-step" }), "intake", verdict, now, request);
  check(step, "intake", "issue_confirm");
  assert.equal(record(step, "intake").status, "passed");
  assert.equal(record(step, "design").attempt, 0);
  assert.throws(() => reject(step, "skip issue"), /Only approve or skip/);
  const confirmDesign = approve(step);
  check(confirmDesign, "design", "stage_approval");
  assert.equal(confirmDesign.pendingGate?.summary, verdict.summary);
  assert.equal(record(confirmDesign).attempt, 0);
  assert.equal(record(approve(confirmDesign)).attempt, 0);

  const legacy = result(create(), "proceed");
  record(legacy).attempt = 1;
  legacy.status = "waiting_gate";
  legacy.pendingGate = { ...step.pendingGate!, stageId: "design" };
  record(legacy).status = "waiting_gate";
  const resumed = approve(FactoryRunSchema.parse(legacy));
  check(resumed, "design");
  assert.equal(record(resumed).attempt, 1);
  assert.equal(resumed.history.filter(event => event.stageId === "design" && event.event === "stage_started").length, 1);
});

test("rework is cumulative and escalation approves exactly one further round", () => {
  let run = atTest(2);
  for (let round = 1; round <= 4; round++) {
    const findings = ["issue " + round];
    run = result(run, "rework", { findings });
    assert.equal(run.reworkCount, round);
    assert.deepEqual(record(run, "test").findings, findings);
    if (round > 2) {
      check(run, "test", "rework_escalation");
      assert.throws(() => control(run, "skip_stage"));
      assert.throws(() => control(run, "retry_stage"));
      run = approve(run);
    }
    check(run, "rework");
    assert.equal(run.currentRole, "lead");
    assert.equal(record(run).attempt, round - 1);
    assert.equal(record(run).reworkRound, round);
    assert.deepEqual(record(run).findings, findings);
    run = result(run, "proceed", { commitSha: "fix" + round });
    check(run, "test");
    assert.equal(record(run, "rework").artifacts.commitSha, "fix" + round);
    assert.equal(record(run).attempt, round);
    assert.equal(record(run).reworkRound, round);
  }
  check(result(run, "pass"), "deliver");
});

test("changes requested require retest, delivery and a fresh release approval", () => {
  const release = atRelease();
  let run = result(approve(release), "changes_requested", { findings: ["bug"], prUrl: "pr" });
  check(run, "rework");
  assert.equal(run.prUrl, "pr");
  assert.deepEqual(record(run).findings, ["bug"]);
  run = result(run, "proceed");
  check(run, "test");
  run = atRelease(run);
  check(run, "release_gate", "release");
  assert.notEqual(run.pendingGate?.id, release.pendingGate?.id);
  assert.equal(record(run).attempt, 2);
  run = approve(run);
  check(run, "review");
  assert.equal(record(run).attempt, 1);
});

test("approval requires both links from this review attempt before close can be authorized", () => {
  const review = approve(atRelease());
  const prUrl = "https://example.com/org/repo/pull/7";
  const reviewUrl = prUrl + "#pullrequestreview-8";
  const previous = { ...review, prUrl, reviewUrl };
  for (const fields of [{}, { prUrl }, { reviewUrl }, { prUrl, reviewUrl: " " }]) {
    assert.throws(() => result(previous, "approved", fields), /评审证据/);
  }
  const close = result(review, "approved", { prUrl, reviewUrl });
  check(close, "close_gate", "close");
  check(approve(close), "closing");
  const legacy = structuredClone(close);
  record(legacy, "review").artifacts.reviewUrl = null;
  assert.throws(() => approve(legacy), /评审证据/);
});

test("delivery and review rejections share the same rework limit", () => {
  const rework = result(result(atTest(1), "pass"), "rework");
  check(rework, "rework");
  const review = approve(atRelease(result(rework, "proceed")));
  const escalated = result(review, "changes_requested");
  check(escalated, "review", "rework_escalation");
  assert.equal(escalated.reworkCount, 2);
  check(approve(escalated), "rework");
});

test("release and close gates preserve rejection notes and refuse control bypasses", () => {
  const release = atRelease();
  const close = result(approve(release), "approved", reviewLinks);
  for (const gate of [release, close]) {
    for (const action of ["pause", "resume", "retry_stage", "skip_stage"] as const) {
      assert.throws(() => control(gate, action));
    }
    assert.throws(() => result(gate, "proceed"));
    assert.throws(() => applyStageFailure(gate, gate.currentStageId, "late", now));
    const rejected = reject(gate, "fix tests");
    check(rejected, "rework");
    assert.equal(record(rejected, gate.currentStageId).summary, "fix tests");
    assert.deepEqual(record(rejected).findings, ["fix tests"]);
    assert.ok(rejected.history.some(entry => entry.detail === "fix tests"));
    assert.equal(applyGateDecision(gate, { runId: gate.id, gateId: gate.pendingGate!.id, action: "cancel" }, now).status, "canceled");
    assert.throws(() => approve(approve(gate)), /No matching pending gate/);
  }
});

test("step-by-step waits before every automatic transition, including rework", () => {
  let run = create({ gatePolicy: "step-by-step" });
  for (const [decision, target] of [
    ["proceed", "design"], ["proceed", "implement"], ["proceed", "test"],
    ["rework", "rework"], ["proceed", "test"], ["pass", "deliver"],
  ] as const) {
    run = result(run, decision);
    check(run, target, "stage_approval");
    assert.equal(run.pendingGate?.nextStageId, target);
    assert.throws(() => control(run, "retry_stage"));
    assert.throws(() => control(run, "skip_stage"));
    assert.throws(() => bindStageAgent(run, target, agent, now));
    run = approve(run);
    check(run, target);
  }
  run = result(run, "ready");
  check(run, "release_gate", "release");
  run = result(approve(run), "approved", reviewLinks);
  check(run, "close_gate", "close");
  check(result(approve(run), "proceed"), "completed");
});

test("step rejection preserves the note and escalation cannot be bypassed by another rejection", () => {
  const intake = create({ gatePolicy: "step-by-step", maxAutoRework: 1 });
  const design = result(intake, "proceed");
  assert.throws(() => reject(design, "fix"), /不可打回/);
  assert.throws(() => reject(result(intake, "blocked"), "fix"), /不可打回/);
  const first = reject(result(approve(design), "proceed"), "clarify the design");
  check(first, "rework", "stage_approval");
  const fix = approve(first);
  assert.deepEqual(record(fix).findings, ["clarify the design"]);
  const retest = approve(result(fix, "proceed"));
  const escalation = result(retest, "rework", { findings: ["missing case"] });
  check(escalation, "test", "rework_escalation");
  const saved = structuredClone(escalation);
  assert.throws(() => reject(escalation, "include regression test"), /超限/);
  const allowed = approve(escalation);
  check(allowed, "rework");
  assert.deepEqual(record(allowed).findings, ["missing case"]);
  assert.deepEqual(escalation, saved);
  check(result(allowed, "proceed"), "test", "stage_approval");
});

test("cleanup is opt-in at close when initially disabled and previous snapshots stay unchanged", () => {
  const intake = create({ templateId: "quick-fix", cleanupWorktreeOnClose: false });
  const release = atRelease(result(result(intake, "proceed"), "proceed"));
  const review = approve(release, true);
  assert.equal(review.cleanupWorktreeOnClose, false);
  const close = result(review, "approved", reviewLinks);
  assert.equal(approve(close).cleanupWorktreeOnClose, false);
  assert.equal(approve(close, true).cleanupWorktreeOnClose, true);
  assert.equal(close.cleanupWorktreeOnClose, false);
  check(close, "close_gate", "close");
});

test("manual intervention retries the affected stage or returns it for rework", () => {
  const design = result(create(), "proceed");
  for (const blocked of [
    result(design, "escalate"), result(design, "blocked"),
    result(result(design, "proceed"), "blocked"), result(approve(atRelease()), "blocked"),
  ]) {
    check(blocked, blocked.currentStageId, "manual_intervention");
    const retried = approve(blocked);
    check(retried, blocked.currentStageId);
    assert.equal(record(retried).attempt, 1);
    if (blocked.currentStageId === "design") assert.throws(() => reject(blocked, "fix"), /不可打回/);
    else check(reject(blocked, "fix"), "rework");
  }
  const bound = bindStageAgent(atTest(), "test", agent, now);
  const failure = applyStageFailure(bound, "test", "timeout", now);
  check(failure, "test", "manual_intervention");
  assert.equal(record(failure).error, "timeout");
  assert.equal(record(failure).status, "failed");
  assert.equal(record(failure).finishedAt, now);
  const retry = control(failure, "retry_stage");
  check(retry, "test");
  assert.equal(record(retry).attempt, 1);
  assert.equal(record(retry).agentId, null);
  assert.equal(record(retry).error, null);
  assert.equal(retry.roleAgents.tester?.agentId, "agent");
  assert.equal(control(failure, "cancel").pendingGate, null);
});

test("pause, resume, cancel and skip preserve gate boundaries and reject stale callbacks", () => {
  const original = bindStageAgent(create(), "intake", agent, now, "round");
  const paused = control(original, "pause");
  assert.equal(paused.status, "paused");
  assert.throws(() => result(paused, "proceed"));
  assert.throws(() => control(paused, "pause"));
  const resumed = control(paused, "resume");
  check(resumed, "intake");
  assert.equal(record(resumed).attempt, 1);
  const design = result(resumed, "proceed");
  assert.throws(() => applyStageResult(design, "intake", { decision: "proceed", summary: "" }, now));
  assert.throws(() => applyStageFailure(design, "intake", "late", now));
  assert.throws(() => result(design, "approved"));
  assert.throws(() => bindStageAgent(design, "design", { ...agent, role: "tester" }, now));
  assert.throws(() => applyControlAction(design, { runId: "other", action: "cancel" }, now));
  const implement = control(design, "skip_stage");
  check(implement, "implement");
  assert.equal(record(implement, "design").status, "skipped");
  const canceled = control(implement, "cancel");
  assert.equal(canceled.status, "canceled");
  assert.equal(record(canceled).status, "canceled");
  assert.throws(() => result(canceled, "proceed"));
  assert.throws(() => control(canceled, "resume"));
  const release = control(result(atTest(), "pass"), "skip_stage");
  check(release, "release_gate", "release");
  assert.throws(() => applyGateDecision(release, { runId: "other", gateId: release.pendingGate!.id, action: "approve" }, now));
  assert.throws(() => control(approve(release), "skip_stage"), /合并前必须完成评审/);
  assert.deepEqual(original, bindStageAgent(create(), "intake", agent, now, "round"));
});

function block(text: string) {
  return "```factory-result\n" + text + "\n```";
}

test("verdict parser accepts wrapped JSON, optional nulls, whitespace and unknown fields", () => {
  const verdict = { decision: "pass", summary: "ok", commitSha: null, findings: [] };
  const raw = block(JSON.stringify({ ...verdict, futureField: 42 }, null, 2) + "  \n");
  assert.deepEqual(parseStageVerdict("intro\n" + raw.replaceAll("\n", "\r\n") + "\noutro"), {
    ok: true, verdict,
  });
});

test("verdict parser takes the last schema-valid block across invalid and unrelated fences", () => {
  const first = block('{"decision":"blocked","summary":"first"}');
  const last = block('{"decision":"ready","summary":"last"}');
  const malformed = block("{broken");
  const invalid = block('{"decision":"unknown","summary":"invalid"}');
  const unrelated = "```json\n{}\n```";
  const raw = [first, malformed, last, unrelated, invalid, malformed].join("\n");
  assert.deepEqual(parseStageVerdict(raw), { ok: true, verdict: { decision: "ready", summary: "last" } });
  for (const bad of ["", "{}", unrelated, malformed, invalid, block("{}"), block("null"),
    block('{"decision":"pass","summary":8}'), last.slice(0, -3)]) {
    const parsed = parseStageVerdict(bad);
    assert.equal(parsed.ok, false);
    assert.ok(parsed.error.length);
  }
});

test("each stage instruction ends in a parseable factory-result example", () => {
  for (const id of FACTORY_STAGE_IDS) {
    const instruction = formatVerdictInstruction(id);
    assert.match(instruction, /回复末尾/);
    assert.ok(instruction.endsWith("```"));
    assert.equal(parseStageVerdict(instruction).ok, true);
  }
});

test("factory identifiers and timeline kind obey Paseo lowercase hyphen rules", () => {
  const slug = /^[a-z][a-z0-9-]*$/;
  for (const id of [
    FACTORY_PROVIDER_ID, FACTORY_PANEL_ID, FACTORY_SCREEN_ID,
    FACTORY_SETTINGS_ID, FACTORY_TIMELINE_KIND,
  ]) {
    assert.match(id, slug);
  }
});

test("missing or blank test evidence requires intervention and a fresh verification", () => {
  for (const verificationCommands of [undefined, [], [" ", ""]]) {
    const blocked = result(atTest(), "pass", { verificationCommands });
    check(blocked, "test", "manual_intervention");
    assert.equal(record(blocked).status, "waiting_gate");
    assert.match(blocked.pendingGate!.summary, /验证命令/);
    check(result(approve(blocked), "pass"), "deliver");
  }
});

test("closing cannot be skipped and completion records skipped core stages", () => {
  const implement = result(create({ templateId: "quick-fix" }), "proceed");
  const delivery = control(control(implement, "skip_stage"), "skip_stage");
  const closing = approve(result(approve(result(delivery, "ready")), "approved", reviewLinks));
  assert.throws(() => control(closing, "skip_stage"), /禁止跳过/);
  const done = result(closing, "proceed");
  assert.deepEqual(done.skippedCoreStages, ["implement", "test"]);
  assert.equal(record(done).status, "skipped");
});

test("control contracts preserve expectations and reject stale stages and revisions", () => {
  const run = create();
  assert.equal(FactoryRunSchema.parse({ ...run, revision: undefined }).revision, 0);
  for (const action of ["pause", "resume", "cancel", "retry_stage", "skip_stage"]) {
    const input = factoryControlRunRpc.input.parse({
      action, runId: run.id, stageId: "intake", version: run.history.length, expectedStageId: "design", expectedRevision: run.revision,
    });
    assert.throws(() => applyControlAction(run, input, now), /intake.*版本/);
    assert.throws(() => applyControlAction(run, { ...input, expectedStageId: "intake", expectedRevision: 0 }, now), /版本/);
  }
});

test("review evidence matches the bound repository, platform, PR and review anchor at both gates", () => {
  const review = approve(atRelease());
  const bound = { ...review, prUrl };
  for (const url of [
    prUrl, prUrl + "#pullrequestreview-0", prUrl + "#issuecomment-9", prUrl + "#anything",
    "http://example.com/org/repo/pull/7", "https://other.com/org/repo/pull/7",
    "https://user@example.com/org/repo/pull/7", "https://example.com/org/other/pull/7",
    "https://example.com/org/repo/pull/8", "https://example.com/org/repo/pulls/7",
    "https://example.com/org/other/../repo/pull/7", "https://example.com/org%2frepo/pull/7",
    "https://example.com/org/repo/pull/07", "https://example.com/org/repo/pull/7/files",
  ]) {
    const reviewUrl = url === prUrl || url.includes("#") ? url : url + "#pullrequestreview-1";
    assert.throws(() => result(bound, "approved", { prUrl, reviewUrl }), /评审证据/);
  }
  const other = prUrl + "1";
  assert.throws(() => result(bound, "approved", { prUrl: other, reviewUrl: other + "#pullrequestreview-2" }));
  const close = result(bound, "approved", reviewLinks);
  assert.throws(() => approve({ ...close, prUrl: other }), /评审证据/);
  const gitea = "https://forge.example.org/a/b/pulls/123";
  check(result(review, "approved", { prUrl: gitea, reviewUrl: gitea + "#pullreview-45" }), "close_gate", "close");
});

test("stale gate ids cannot cancel, reject or approve, and closed PRs cannot be retried", () => {
  const release = atRelease();
  for (const action of ["cancel", "approve", "reject_rework", "skip"] as const) {
    assert.throws(() => applyGateDecision(release, { runId: release.id, gateId: "old", action }, now));
  }
  for (const reviewState of ["merged", "closed"] as const) {
    const gateRun = result(approve(release), "approved", { ...reviewLinks, reviewState });
    check(gateRun, "review", "manual_intervention");
    assert.equal(gateRun.pendingGate?.reviewState, reviewState);
    assert.throws(() => approve(gateRun), /已关闭或合并/);
    assert.throws(() => control(gateRun, "retry_stage"), /已关闭或合并/);
    check(reject(gateRun, "调整方案"), "rework");
    assert.equal(control(gateRun, "cancel").status, "canceled");
  }
  const empty = approve(release).history.find(item => item.event === "approve");
  assert.equal(empty?.detail, "");
});

test("only a dispatch binding increments attempts and pause clears live state", () => {
  const started = create();
  assert.equal(record(started).attempt, 0);
  const active = bindStageAgent(started, "intake", agent, now, "message-1");
  const paused = control(active, "pause");
  assert.equal(paused.activeAgentId, null);
  assert.equal(paused.roleAgents.supervisor?.status, "idle");
  const recovered = control(paused, "resume");
  assert.equal(record(recovered).clientMessageId, "message-1");
  assert.equal(record(recovered).attempt, 1);
  assert.equal(recovered.activeAgentId, agent.agentId);
  const retry = control(recovered, "retry_stage");
  assert.equal(retry.roleAgents.supervisor?.status, "idle");
  assert.equal(record(retry).clientMessageId, undefined);
  assert.equal(record(bindStageAgent(retry, "intake", agent, now, "message-2")).attempt, 2);
});

test("Gitea submitted review URLs support comment and review anchors while closing rejects conflicting evidence", () => {
  const review = approve(atRelease());
  const forge = "https://forge.example.org/a/b/pulls/123";
  for (const anchor of ["#issuecomment-55", "#pullrequestreview-12", "#pullreview-73", "#review-26"]) {
    const accepted = result(review, "approved", { prUrl: forge, reviewUrl: forge + anchor });
    check(accepted, "close_gate", "close");
    check(approve(accepted), "closing");
  }
  for (const reviewUrl of [forge + "#issuecomment-0", forge + "#issuecomment-", forge + "#issuecomment-1?x",
    forge + "4#issuecomment-1", forge.replace("/a/", "/x/") + "#issuecomment-1",
    forge.replace("/pulls/", "/pull/") + "#issuecomment-1"]) {
    assert.throws(() => result(review, "approved", { prUrl: forge, reviewUrl }), /评审证据/);
  }
  const close = result(review, "approved", reviewLinks);
  assert.throws(() => approve({ ...close, reviewUrl: prUrl + "1#pullrequestreview-8" }), /评审证据/);
  assert.throws(() => approve({ ...close, reviewUrl: prUrl + "#pullrequestreview-9" }), /评审证据/);
});

test("recordCompletionNote appends post-completion archive outcome without altering terminal state", () => {
  const closing = approve(result(approve(atRelease()), "approved", reviewLinks));
  assert.throws(() => recordCompletionNote(closing, "workspace_archived", "done", now), /not completed/);
  const completed = result(closing, "proceed");
  const recorded = recordCompletionNote(completed, "workspace_archived", "已自动归档工作区并清理 Worktree", "2026-01-01T00:05:00.000Z");
  assert.equal(recorded.status, "completed");
  assert.equal(recorded.currentStageId, "completed");
  assert.equal(recorded.completedAt, completed.completedAt);
  assert.equal(recorded.revision, completed.revision + 1);
  assert.equal(recorded.history.at(-1)?.event, "workspace_archived");
  assert.equal(recorded.history.at(-1)?.detail, "已自动归档工作区并清理 Worktree");
});

test("complete_verified transitions eligible closing and close_gate runs to completed and rejects invalid targets", () => {
  const ghPrUrl = "https://github.com/org/repo/pull/7";
  const ghReviewUrl = ghPrUrl + "#pullrequestreview-8";
  const sha = "a".repeat(40);
  const closeGateRun = result(approve(atRelease()), "approved", { prUrl: ghPrUrl, reviewUrl: ghReviewUrl, commitSha: sha });
  const target = manualCompleteTarget(closeGateRun);
  assert.deepEqual(target, {
    platform: "github", origin: "https://github.com", repo: "org/repo",
    number: 7, sha, reviewId: "8", reviewUrl: ghReviewUrl, issue: null,
  });

  const completedFromCloseGate = applyGateDecision(closeGateRun, {
    runId: closeGateRun.id, gateId: closeGateRun.pendingGate!.id, action: "complete_verified",
    note: "远端已合并", cleanupWorktree: false,
  }, now);
  check(completedFromCloseGate, "completed");
  assert.equal(completedFromCloseGate.cleanupWorktreeOnClose, false);
  assert.equal(record(completedFromCloseGate, "close_gate").status, "passed");
  assert.deepEqual(record(completedFromCloseGate, "close_gate").confirmedMerge, target);
  assert.equal(record(completedFromCloseGate, "closing").status, "passed");
  assert.equal(record(completedFromCloseGate, "closing").artifacts.commitSha, sha);
  assert.equal(record(completedFromCloseGate, "closing").artifacts.prUrl, ghPrUrl);
  assert.equal(completedFromCloseGate.history.some(entry => entry.event === "manual_complete" && entry.explicitNote === true), true);

  const legacyClosing = applyStageFailure(approve(closeGateRun), "closing", "原工作区已归档", now);
  assert.equal(record(legacyClosing, "close_gate").confirmedMerge, undefined);
  assert.deepEqual(manualCompleteTarget(legacyClosing), target);
  const completedFromLegacy = applyGateDecision(legacyClosing, {
    runId: legacyClosing.id, gateId: legacyClosing.pendingGate!.id, action: "complete_verified",
  }, now);
  check(completedFromLegacy, "completed");
  assert.equal(record(completedFromLegacy, "closing").error, null);
  assert.deepEqual(record(completedFromLegacy, "close_gate").confirmedMerge, target);

  const pausedClosing = control(approve(closeGateRun), "pause");
  const completedFromPaused = control(pausedClosing, "complete_verified");
  check(completedFromPaused, "completed");
  assert.equal(completedFromPaused.history.some(entry => entry.event === "manual_complete"), true);

  assert.throws(() => control(closeGateRun, "complete_verified"), /mandatory gate/);
  const release = atRelease();
  assert.throws(() => applyGateDecision(release, {
    runId: release.id, gateId: release.pendingGate!.id, action: "complete_verified",
  }, now), /仅可在合并确认或收尾阶段/);
  assert.throws(() => control(atTest(), "complete_verified"), /收尾阶段/);
  assert.throws(() => control(completedFromPaused, "complete_verified"), /ended/);

  const wrongSha = structuredClone(legacyClosing);
  record(wrongSha, "close_gate").confirmedMerge = { ...target!, sha: "b".repeat(40) };
  assert.equal(manualCompleteTarget(wrongSha), undefined);
  assert.throws(() => applyGateDecision(wrongSha, {
    runId: wrongSha.id, gateId: wrongSha.pendingGate!.id, action: "complete_verified",
  }, now), /缺少已审 PR 证据/);

  const unreviewed = structuredClone(legacyClosing);
  record(unreviewed, "review").status = "failed";
  assert.equal(manualCompleteTarget(unreviewed), undefined);
  assert.throws(() => applyGateDecision(unreviewed, {
    runId: unreviewed.id, gateId: unreviewed.pendingGate!.id, action: "complete_verified",
  }, now), /缺少已审 PR 证据/);

  assert.throws(() => applyControlAction(pausedClosing, {
    runId: pausedClosing.id, action: "complete_verified", expectedStageId: "review", expectedRevision: pausedClosing.revision,
  }, now), /closing.*版本/);

  const skippedRun = result(
    approve(result(control(control(result(create({ templateId: "quick-fix" }), "proceed"), "skip_stage"), "skip_stage"), "ready")),
    "approved",
    { prUrl: ghPrUrl, reviewUrl: ghReviewUrl, commitSha: sha },
  );
  const completedWithSkips = applyGateDecision(skippedRun, {
    runId: skippedRun.id, gateId: skippedRun.pendingGate!.id, action: "complete_verified",
  }, now);
  check(completedWithSkips, "completed");
  assert.deepEqual(completedWithSkips.skippedCoreStages, ["implement", "test"]);
  assert.equal(record(completedWithSkips, "completed").status, "skipped");
  assert.equal(record(completedWithSkips, "completed").title, "已完成（跳过关键阶段）");
});

test("manual_intervention gate resume re-attaches to original worker without restarting", () => {
  const created = create({ templateId: "quick-fix" });
  const bound = bindStageAgent(created, "intake", agent, now, "msg-intake-1");
  const timedOut = applyStageFailure(bound, "intake", "岗位未完成：timeout", now);
  assert.equal(timedOut.status, "waiting_gate");
  assert.equal(timedOut.pendingGate?.kind, "manual_intervention");
  assert.equal(isTimeoutGate(timedOut.pendingGate), true);
  assert.equal(canResumeGateWorker(timedOut), true);

  const resumed = applyGateDecision(timedOut, {
    runId: timedOut.id,
    gateId: timedOut.pendingGate!.id,
    action: "resume",
  }, now);
  check(resumed, "intake");
  assert.equal(resumed.status, "running");
  assert.equal(resumed.pendingGate, null);
  assert.equal(resumed.currentStageId, "intake");
  assert.equal(resumed.activeAgentId, agent.agentId);
  assert.equal(record(resumed, "intake").status, "running");
  assert.equal(record(resumed, "intake").attempt, 1);
  assert.equal(record(resumed, "intake").clientMessageId, "msg-intake-1");
  assert.equal(record(resumed, "intake").error, null);
  assert.equal(record(resumed, "intake").finishedAt, null);
  assert.equal(resumed.roleAgents.supervisor?.status, "running");
  assert.equal(resumed.history.at(-1)?.event, "resume");

  const withoutMsg = structuredClone(timedOut);
  delete record(withoutMsg, "intake").clientMessageId;
  assert.equal(canResumeGateWorker(withoutMsg), false);
  assert.throws(() => applyGateDecision(withoutMsg, {
    runId: withoutMsg.id, gateId: withoutMsg.pendingGate!.id, action: "resume",
  }, now), /缺少原岗位或轮次标识/);

  const release = atRelease();
  assert.equal(isTimeoutGate(release.pendingGate), false);
  assert.equal(canResumeGateWorker(release), false);
  assert.throws(() => applyGateDecision(release, {
    runId: release.id, gateId: release.pendingGate!.id, action: "resume",
  }, now), /仅可在人工处理门禁继续等待原岗位/);

  const blocked = applyStageResult(bound, "intake", {
    decision: "blocked",
    summary: "已通过全量 go test -race -timeout 35m ./...，但缺少外部环境",
  }, now);
  assert.equal(blocked.pendingGate?.kind, "manual_intervention");
  assert.equal(isTimeoutGate(blocked.pendingGate), false);
  assert.equal(canResumeGateWorker(blocked), false);
  assert.throws(() => applyGateDecision(blocked, {
    runId: blocked.id, gateId: blocked.pendingGate!.id, action: "resume",
  }, now), /不能继续等待原轮次/);

  const escalated = applyStageResult(bound, "intake", {
    decision: "escalate",
    summary: "需要架构确认边界",
  }, now);
  assert.equal(canResumeGateWorker(escalated), false);
});

test("defaultFactoryName and factoryDisplayName deduplicate truncated prompt workspace prefixes", () => {
  const longTitle = "Review all screens and align the UI layout with the design system so clients get a clean product";
  const truncatedWorkspace = longTitle.slice(0, 59);
  const run = create({
    id: "abcdef123456",
    workspaceName: truncatedWorkspace,
    projectName: "org/demo-app",
    requirement: longTitle,
  });
  assert.equal(defaultFactoryName(run), "org/demo-app · abcdef");
  assert.equal(run.factoryName, "org/demo-app · abcdef");
  assert.equal(factoryDisplayName(run), "org/demo-app · abcdef");
  assert.equal(factoryRunTitle(run), "org/demo-app · abcdef · " + longTitle);

  const legacyDuplicated: FactoryRun = {
    ...run,
    factoryName: truncatedWorkspace.slice(0, 39) + " · abcdef",
  };
  assert.equal(factoryDisplayName(legacyDuplicated), "org/demo-app · abcdef");
  assert.equal(factoryRunTitle(legacyDuplicated), "org/demo-app · abcdef · " + longTitle);

  const customNamed: FactoryRun = { ...run, factoryName: "UI Refresh" };
  assert.equal(factoryDisplayName(customNamed), "UI Refresh");

  const projectPrefixed = create({
    id: "123456abcdef",
    workspaceName: "demo-app",
    projectName: "demo-app",
    requirement: "demo-app fix header spacing",
  });
  assert.equal(defaultFactoryName(projectPrefixed), "demo-app · 123456");
});

test("complete_local finishes local-only runs at release_gate and no-remote review gates while rejecting other states", () => {
  const atRel = atRelease();
  assert.equal(canCompleteLocalDelivery(atRel), true);
  const completedFromRelease = applyGateDecision(atRel, {
    runId: atRel.id,
    gateId: atRel.pendingGate!.id,
    action: "complete_local",
    note: "纯本地仓库交付验收完毕",
  }, now);
  assert.equal(completedFromRelease.status, "completed");
  assert.equal(completedFromRelease.currentStageId, "completed");
  assert.equal(completedFromRelease.pendingGate, null);
  assert.deepEqual(completedFromRelease.skippedCoreStages, []);
  for (const id of ["release_gate", "review", "close_gate", "closing"] as const) {
    assert.equal(completedFromRelease.stages.find(s => s.id === id)?.status, "skipped", id);
  }
  assert.equal(completedFromRelease.stages.find(s => s.id === "deliver")?.status, "passed");
  assert.equal(completedFromRelease.stages.find(s => s.id === "completed")?.status, "passed");
  assert.equal(completedFromRelease.history.some(e => e.event === "local_complete" && e.explicitNote), true);

  const inReview = applyGateDecision(atRel, {
    runId: atRel.id, gateId: atRel.pendingGate!.id, action: "approve",
  }, now);
  const reviewBlocked = applyStageResult(inReview, "review", {
    decision: "blocked",
    summary: "本地未配置 Git 远端，无法推送或创建 PR",
  }, now);
  assert.equal(canCompleteLocalDelivery(reviewBlocked), true);
  const completedFromReview = applyGateDecision(reviewBlocked, {
    runId: reviewBlocked.id,
    gateId: reviewBlocked.pendingGate!.id,
    action: "complete_local",
  }, now);
  assert.equal(completedFromReview.status, "completed");
  assert.equal(completedFromReview.currentStageId, "completed");
  assert.equal(completedFromReview.stages.find(s => s.id === "release_gate")?.status, "passed");
  for (const id of ["review", "close_gate", "closing"] as const) {
    assert.equal(completedFromReview.stages.find(s => s.id === id)?.status, "skipped", id);
  }

  const reviewWithPr: FactoryRun = { ...reviewBlocked, prUrl };
  assert.equal(canCompleteLocalDelivery(reviewWithPr), false);
  assert.throws(() => applyGateDecision(reviewWithPr, {
    runId: reviewWithPr.id,
    gateId: reviewWithPr.pendingGate!.id,
    action: "complete_local",
  }, now));

  const earlyBlocked = applyStageResult(atTest(), "test", { decision: "blocked", summary: "blocked" }, now);
  assert.equal(canCompleteLocalDelivery(earlyBlocked), false);
  assert.throws(() => applyGateDecision(earlyBlocked, {
    runId: earlyBlocked.id,
    gateId: earlyBlocked.pendingGate!.id,
    action: "complete_local",
  }, now));
});

test("M6 only verified closures resolve issues and a regression reopens a closed item", () => {
  const first = result(atTest(), "rework", { findings: ["A", "B", "A"] });
  assert.match(issueReport(first).summary, /新增 2/);
  const next = result(result(first, "proceed"), "rework", { findings: ["B"], resolvedFindings: ["A"] });
  assert.deepEqual(issueReport(next).items, ["A", "B"]);
  const closed = result(result(next, "proceed"), "rework", { findings: ["B"], resolvedFindings: ["A"], verificationCommands: ["test A"] });
  assert.deepEqual(issueReport(closed).items, ["B"]);
  const again = result(result(closed, "proceed"), "rework", { findings: ["A", "B"] });
  assert.match(issueReport(FactoryRunSchema.parse(again)).summary, /重复 1 · 关闭 0 · 重现 1/);
});

test("M6 release with PR evidence cannot be completed locally", () => {
  const run = atRelease();
  run.prUrl = "https://github.com/example/repo/pull/1";
  assert.equal(canCompleteLocalDelivery(run), false);
  assert.throws(() => applyGateDecision(run, { runId: run.id, gateId: run.pendingGate!.id, action: "complete_local" }, now));
  run.prUrl = null;
  run.remotePrObserved = true;
  assert.equal(canCompleteLocalDelivery(run), false);
});

test("P1-01 missing review receipt blocks local completion across reload and rework", () => {
  const dispatched = bindStageAgent(approve(atRelease()), "review", agent, now, "review-round");
  const lost = FactoryRunSchema.parse(applyStageFailure(dispatched, "review", "response lost", now));
  const blocked = result(dispatched, "blocked", { summary: "远端结果未知" });
  for (const run of [lost, blocked, atRelease(result(reject(lost, "fix"), "proceed"))]) {
    assert.equal(canCompleteLocalDelivery(run), false);
    assert.throws(() => applyGateDecision(run, { runId: run.id, gateId: run.pendingGate!.id, action: "complete_local" }, now));
  }
});

test("P1-03 manual rejection survives earlier closures, reload, escalation and targeted repair", () => {
  for (const limit of [1, 3]) {
    const first = result(atTest(limit), "rework", { findings: ["A"] });
    const passed = result(result(first, "proceed"), "pass", { resolvedFindings: ["A"] });
    const release = result(passed, "ready", { deliveryReport: "done" });
    const rejected = FactoryRunSchema.parse(reject(release, " C "));
    assert.deepEqual(issueReport(rejected).items, ["C"]);
    assert.match(issueReport(rejected).text, /人工打回/);
    assert.deepEqual(parseCommand("只修第1项", rejected), { action: "scope", detail: "仅修复：C", findings: ["C"] });
    const retry = rejected.pendingGate ? approve(rejected) : rejected;
    const retest = result(retry, "proceed");
    assert.deepEqual(issueReport(result(retest, "pass")).items, ["C"]);
    assert.deepEqual(issueReport(result(retest, "pass", { resolvedFindings: ["C"] })).items, []);
  }
});

test("P1-02 a pass with new findings warns the supervisor and keeps manual release control", () => {
  const partial = result(atTest(), "pass", { findings: ["B"] });
  const release = result(partial, "ready", { deliveryReport: "artifact" });
  assert.match(supervisorReport(release).text, /1 项问题待核验.*暂不建议发布/);
  assert.deepEqual(issueReport(reject(release, "C")).items, ["B", "C"]);
  assert.equal(approve(release).currentStageId, "review");
});
