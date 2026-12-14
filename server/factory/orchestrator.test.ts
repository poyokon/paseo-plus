import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import type { PluginNotifications, PluginServerContext } from "@getpaseo/plugin/server";
import {
  PROVIDER_CAPABILITIES, ProviderEventSchema, ProviderInputSchema,
  type ProviderEvent, type ProviderInput, type ProviderRegistration,
} from "@getpaseo/plugin/server/provider";
import type { FactoryRun, FactoryOverviewSnapshot } from "../../shared/factory";
import type { PaseoApi } from "./profiles";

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
  FACTORY_PROVIDER_ID, FACTORY_TIMELINE_KIND, FactoryTimelineDataSchema, FactoryOverviewSnapshotSchema,
  FactorySettingsSchema, factoryResolveGateRpc,
} = await import("../../shared/factory");
const { localChecksFor } = await import("./local-checks");
const { FactoryOrchestrator } = await import("./orchestrator");
const { FactoryStore, retainRuns } = await import("./store");
const { createFactoryRun } = await import("./state-machine");
const { buildAgentConfigFromProfile, profileInfo, resolveRoleBindings } = await import("./profiles");
const { createFactoryProvider, FACTORY_AGENT_ENV } = await import("./provider");
const { registerFactory } = await import("./service");
loader.deregister();

function profile(name: string) {
  return {
    id: name.toLowerCase(), name, model: "test-model", provider: "test-provider",
    systemPrompt: "internal", options: { fast: true }, thinkingOptionId: "medium", modeId: "default",
  };
}

const input = { workspaceId: "w", requirement: "添加筛选" };
type Reply = string | Error | Promise<string>;
function verdict(decision: string, extra = {}) {
  return "结论\n```factory-result\n" + JSON.stringify({ decision, summary: "ok", ...extra }) + "\n```";
}
const proceed = verdict("proceed");
const pass = verdict("pass", { verificationCommands: ["npm test"] });
const ready = verdict("ready", { prTitle: "test PR" });
const rework = verdict("rework", { findings: ["回归用例失败"] });
const prUrl = "https://example.com/org/repo/pull/7";
const approved = verdict("approved", { prUrl, reviewUrl: prUrl + "#pullrequestreview-8" });

async function temporary(t: TestContext, cleanup?: () => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), "factory-"));
  t.after(async () => {
    await cleanup?.();
    await rm(dir, { recursive: true, force: true });
  });
  return join(dir, "factory-runs.json");
}

async function waitUntil<T>(read: () => T | undefined) {
  const deadline = Date.now() + 4000;
  while (Date.now() < deadline) {
    const value = read();
    if (value !== undefined) return value;
    await setImmediate();
  }
  assert.fail("timed out waiting for factory event");
}

type Create = Parameters<ReturnType<PaseoApi["workspaces"]["ref"]>["agents"]["create"]>[0];
type TimelineEntry = { item: { type: string; text: string; clientMessageId?: string } };
type TimelineTransform = (entries: TimelineEntry[]) => TimelineEntry[];

function fakePaseo(replies: Reply[], transformTimeline: TimelineTransform = entries => entries) {
  const profiles = ["Supervisor", "架构", "Developer", "Tester", "Reviewer"].map(profile);
  const calls: { agentId: string; prompt: string; reused: boolean }[] = [];
  const created: Create[] = [];
  const archived = new Set<string>();
  const directoryAgents: { workspaceId: string; labels: Record<string, string>; status: string }[] = [];
  const interrupted: string[] = [];
  const agents = new Map<string, ReturnType<typeof makeAgent>>();
  let reads = 0;
  function makeAgent(id: string, initial: string) {
    let text = "";
    let latest = "";
    async function execute(prompt: string, reused: boolean) {
      calls.push({ agentId: id, prompt, reused });
      const answer = replies.shift();
      if (answer instanceof Error) throw answer;
      if (answer === undefined) throw new Error("unexpected dispatch");
      text = await answer;
      latest = prompt;
      return { status: "idle", error: null };
    }
    return {
      id,
      refresh: async () => ({ agent: {
        id, workspaceId: "w", labels: created.find(item => item.agentId === id)?.labels,
        status: "running", archivedAt: archived.has(id) ? "archived" : null,
      } }),
      reload: async () => { interrupted.push(id); },
      waitForFinish: () => execute(initial, false),
      run: (prompt: string, options: { activeTurnBehavior: string }) => {
        assert.equal(options.activeTurnBehavior, "queue");
        return execute(prompt, true);
      },
      timeline: {
        async refetch(options: unknown) {
          assert.deepEqual(options, { direction: "tail", limit: 12, wholeTurns: true });
          reads++;
          return { entries: transformTimeline([
            { item: { type: "assistant_message", text: proceed } },
            { item: { type: "user_message", text: latest } },
            { item: { type: "assistant_message", text } },
          ]) };
        },
      },
    };
  }
  const paseo = {
    config: { get: async () => ({ config: { agentProfiles: profiles } }) },
    workspaces: { ref: (workspaceId: string) => ({
      refresh: async () => ({
        id: workspaceId, name: "Workspace", projectDisplayName: "Project", workspaceDirectory: "repo",
      }),
      agents: { async create(options: Create) {
        created.push(options);
        const agent = makeAgent(options.agentId ?? "agent-" + created.length, options.prompt!);
        agents.set(agent.id, agent);
        return agent;
      } },
    }) },
    agents: {
      ref: (id: string) => agents.get(id),
      list: async () => ({ entries: directoryAgents.map(agent => ({ agent })), pageInfo: { nextCursor: null } }),
    },
  } as unknown as PaseoApi;
  return { paseo, profiles, created, calls, archived, interrupted, directoryAgents, reads: () => reads };
}

async function fixture(t: TestContext, replies: Reply[], transformTimeline?: TimelineTransform) {
  const engines: InstanceType<typeof FactoryOrchestrator>[] = [];
  const path = await temporary(t, async () => {
    for (const engine of engines) await engine.close();
  });
  const api = fakePaseo(replies, transformTimeline);
  const settings = FactorySettingsSchema.parse({});
  const notices: Parameters<PluginNotifications["send"]>[0][] = [];
  const outcomes = ["sent", "suppressed", "deduplicated", "rate_limited"];
  const store = new FactoryStore(path);
  const options = {
    store, settings: async () => settings,
    notifications: {
      async send(notice: Parameters<PluginNotifications["send"]>[0]) {
        notices.push(notice);
        return { status: outcomes.shift() ?? "sent", notificationId: "n" };
      },
    } as PluginNotifications,
  };
  const openEngine = () => {
    const instance = new FactoryOrchestrator(options);
    engines.push(instance);
    return instance;
  };
  const engine = openEngine();
  const snapshots: FactoryOverviewSnapshot[] = [];
  const abort = new AbortController();
  await engine.subscribe(undefined, async snapshot => {
    snapshots.push(FactoryOverviewSnapshotSchema.parse(snapshot));
  }, abort.signal, api.paseo);
  const latest = () => snapshots.at(-1)?.runs[0];
  const waitFor = (check: (run: FactoryRun) => boolean) => waitUntil(() => snapshots.at(-1)?.runs.find(check));
  const gate = (kind: string) => waitFor(run => run.pendingGate?.kind === kind);
  return { ...api, engine, settings, path, store, openEngine, snapshots, abort, notices, latest, waitFor, gate };
}

test("profile keywords, overrides, deleted profiles and private config", async t => {
  const profiles = ["fallback", "Manager", "Architect", "Principal", "Engineer", "QA", "Review", "SRE"]
    .map(name => profileInfo(profile(name)));
  assert.deepEqual(resolveRoleBindings(profiles, { tester: "removed" }), {
    supervisor: "manager", architect: "architect", lead: "principal", developer: "engineer",
    tester: "qa", reviewer: "review", ops: "sre",
  });
  assert.equal(resolveRoleBindings(profiles, { tester: "sre" }).tester, "sre");
  assert.equal(resolveRoleBindings(profiles.slice(0, 1), {}).lead, "fallback");
  assert.equal(resolveRoleBindings([], {}).ops, null);
  assert.deepEqual(buildAgentConfigFromProfile(profile("Dev")), {
    provider: "test-provider/test-model", modeId: "default", thinkingOptionId: "medium",
    systemPrompt: "internal", options: { fast: true },
  });
  const f = await fixture(t, [new Error("offline")]);
  f.settings.roleProfileIds.supervisor = "架构";
  f.profiles[1].model = "alternate";
  await f.engine.startRun(input, f.paseo);
  const run = await f.gate("manual_intervention");
  assert.equal(run.pendingGate?.summary, "offline");
  assert.equal(f.created[0].config.provider, "test-provider/alternate");
  assert.ok(!JSON.stringify(f.snapshots).includes("internal"));
});

test("full delivery reuses developer and supervisor, gates dispatch, closing respects cleanup toggle", async t => {
  const f = await fixture(t, [
    verdict("proceed", { acceptanceCriteria: ["按标题筛选"] }), verdict("proceed", { designNotes: "复用索引" }),
    verdict("proceed", { changedFiles: ["search.ts"] }), rework, proceed, pass, ready, approved, proceed,
  ]);
  const { engine, paseo, calls, created } = f;
  const { id: runId } = await engine.startRun({ ...input, title: "长".repeat(80) }, paseo);
  const release = await f.gate("release");
  assert.equal(release.reworkCount, 1);
  assert.equal(release.cwd, "repo");
  assert.equal(calls.length, 7);
  assert.equal(calls[2].agentId, calls[4].agentId);
  assert.equal(calls[0].agentId, calls[6].agentId);
  assert.ok(calls[4].reused);
  for (const phrase of ["添加筛选", "按标题筛选", "复用索引", "search.ts", "回归用例失败", "factory-result"]) {
    assert.ok(calls[4].prompt.includes(phrase));
  }
  assert.ok(created.every(c => c.title && c.title.length <= 60 && c.labels?.["paseo-plus.factory-run"] === runId));
  assert.ok(created.every(c => c.background === true));
  assert.equal(created[2].labels?.["paseo-plus.factory-role"], "developer");
  assert.equal(f.notices[0].key, release.pendingGate?.id);
  await assert.rejects(engine.controlRun({
    runId, action: "skip_stage", stageId: release.currentStageId, version: release.history.length,
  }, paseo));
  await engine.resolveGate({ runId, gateId: release.pendingGate!.id, action: "approve" }, paseo);
  const close = await f.gate("close");
  assert.equal(calls.length, 8);
  assert.equal(f.notices[1].key, close.pendingGate?.id);
  await assert.rejects(engine.resolveGate({ runId, gateId: release.pendingGate!.id, action: "approve" }, paseo));
  await engine.resolveGate({ runId, gateId: close.pendingGate!.id, action: "approve", cleanupWorktree: false }, paseo);
  const completed = await f.waitFor(run => run.status === "completed");
  assert.equal(completed.cleanupWorktreeOnClose, false);
  assert.equal(calls[8].agentId, calls[0].agentId);
  assert.match(calls[8].prompt, /cleanupWorktreeOnClose=false/);
  assert.ok(calls[8].prompt.includes(prUrl));
  assert.equal((await f.store.load())[0].status, "completed");
});

test("rework over limit stops until approved and archived implementer is replaced", async t => {
  const f = await fixture(t, [proceed, proceed, rework, proceed, rework, proceed, pass, ready]);
  const { id: runId } = await f.engine.startRun({ ...input, templateId: "quick-fix", maxAutoRework: 1 }, f.paseo);
  const run = await f.gate("rework_escalation");
  assert.equal(run.reworkCount, 2);
  assert.equal(f.calls.length, 5);
  f.archived.add(f.calls[1].agentId);
  await f.engine.resolveGate({ runId, gateId: run.pendingGate!.id, action: "approve" }, f.paseo);
  await f.gate("release");
  assert.notEqual(f.calls[1].agentId, f.calls[5].agentId);
  assert.equal(f.calls[5].reused, false);
});

test("concurrent decisions on one gate cannot approve its replacement", async t => {
  const f = await fixture(t, [proceed]);
  const { id: runId } = await f.engine.startRun({ ...input, templateId: "quick-fix", gatePolicy: "step-by-step" }, f.paseo);
  const original = await f.gate("stage_approval");
  const gateId = original.pendingGate!.id;
  const [denial, stale] = await Promise.allSettled([
    f.engine.resolveGate({ runId, gateId, action: "reject_rework" }, f.paseo),
    f.engine.resolveGate({ runId, gateId, action: "approve" }, f.paseo),
  ]);
  assert.equal(denial.status, "fulfilled");
  assert.equal(stale.status, "rejected");
  assert.notEqual(f.latest()?.pendingGate?.id, original.pendingGate?.id);
  assert.equal(f.latest()?.status, "waiting_gate");
  assert.equal(f.calls.length, 1);
});

test("failed store write never dispatches an uncommitted decision and the queue recovers", async t => {
  const f = await fixture(t, [proceed, proceed]);
  const { id: runId } = await f.engine.startRun({ ...input, gatePolicy: "step-by-step" }, f.paseo);
  const run = await f.gate("stage_approval");
  const approval = { runId, gateId: run.pendingGate!.id, action: "approve" } as const;
  const save = f.store.save.bind(f.store);
  f.store.save = async () => { throw new Error("disk full"); };
  await assert.rejects(f.engine.resolveGate(approval, f.paseo), /disk full/);
  assert.deepEqual(f.latest(), run);
  assert.equal(f.calls.length, 1);
  assert.deepEqual((await f.store.load())[0], run);
  f.store.save = save;
  await f.engine.resolveGate(approval, f.paseo);
  assert.equal((await f.gate("stage_approval")).currentStageId, "implement");
  assert.equal(f.calls.length, 2);
});

test("no profiles and malformed verdict stop for intervention, retry reloads config", async t => {
  const f = await fixture(t, ["missing result", proceed]);
  f.profiles.length = 0;
  const { id: runId } = await f.engine.startRun({ ...input, gatePolicy: "step-by-step" }, f.paseo);
  assert.match((await f.gate("manual_intervention")).pendingGate!.summary, /预设/);
  assert.equal(f.calls.length, 0);
  f.profiles.push(profile("主管"));
  await f.engine.controlRun({ runId, action: "retry_stage" }, f.paseo);
  const malformed = await f.gate("manual_intervention");
  assert.match(malformed.pendingGate!.summary, /factory-result/);
  await f.engine.resolveGate({ runId, gateId: malformed.pendingGate!.id, action: "approve" }, f.paseo);
  const design = await f.gate("stage_approval");
  assert.equal(design.currentStageId, "design");
  await f.engine.resolveGate({ runId, gateId: design.pendingGate!.id, action: "approve" }, f.paseo);
  await f.gate("manual_intervention");
  assert.equal(f.notices.length, 4);
});

function deferred() {
  let resolve!: (reply: string) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<string>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

test("late success after retry and late errors after pause or cancel cannot mutate the new attempt", async t => {
  const first = deferred();
  const retry = deferred();
  const resumed = deferred();
  const f = await fixture(t, [first.promise, retry.promise, resumed.promise]);
  const { id: runId } = await f.engine.startRun(input, f.paseo);
  await waitUntil(() => f.calls[0]);
  await f.engine.controlRun({ runId, action: "retry_stage" }, f.paseo);
  await waitUntil(() => f.calls[1]);
  first.resolve(proceed);
  await setImmediate();
  assert.equal(f.reads(), 0);
  assert.equal(f.latest()?.currentStageId, "intake");
  await f.engine.controlRun({ runId, action: "pause" }, f.paseo);
  await f.engine.controlRun({ runId, action: "resume" }, f.paseo);
  await waitUntil(() => f.calls[2]);
  retry.reject(new Error("stale"));
  await setImmediate();
  assert.equal(f.latest()?.status, "running");
  await f.engine.controlRun({ runId, action: "cancel" }, f.paseo);
  resumed.resolve(proceed);
  await setImmediate();
  assert.equal(f.reads(), 0);
  assert.equal(f.latest()?.status, "canceled");
  assert.equal(f.notices.length, 0);
  assert.equal((await f.store.load())[0].status, "canceled");
});

test("parallel workspace commits persist, abort unsubscribes, restart pauses exactly once", async t => {
  const f = await fixture(t, [deferred().promise, deferred().promise]);
  await Promise.all(["one", "two"].map(workspaceId => f.engine.startRun({ ...input, workspaceId }, f.paseo)));
  await waitUntil(() => f.calls[1]);
  assert.equal((await f.engine.snapshot("one", f.paseo)).runs.length, 1);
  f.abort.abort();
  const count = f.snapshots.length;
  await f.engine.controlRun({ runId: f.latest()!.id, action: "cancel" }, f.paseo);
  assert.equal(f.snapshots.length, count);
  await f.engine.close();
  const engine = f.openEngine();
  const snapshot = await engine.snapshot(undefined, f.paseo);
  assert.deepEqual(snapshot.runs.map(r => r.status).sort(), ["canceled", "paused"]);
  const paused = snapshot.runs.find(r => r.status === "paused")!;
  assert.equal(paused.history.at(-1)?.detail, "服务重启已自动暂停，可恢复继续");
  assert.equal(f.calls.length, 2);
  const disk = JSON.parse(await readFile(f.path, "utf8")) as FactoryRun[];
  assert.deepEqual(disk.find(r => r.id === paused.id), paused);
  assert.deepEqual((await f.store.load()).find(r => r.id === paused.id), paused);
  await engine.controlRun({ runId: paused.id, action: "resume" }, f.paseo);
  await waitUntil(() => f.calls[2]);
  assert.equal(f.calls[2].reused, true);
});

test("corruption fallback and bounded retention prefer live work", async t => {
  const path = await temporary(t);
  const store = new FactoryStore(path);
  assert.deepEqual(await store.load(), []);
  assert.equal(store.storageWarning, null);
  for (const raw of ["{", "[{}]", "{}"]) {
    await writeFile(path, raw);
    assert.deepEqual(await store.load(), []);
    assert.match(store.storageWarning ?? "", raw === "{" ? /JSON/ : /异常/);
    await assert.rejects(store.save([]), /禁止写入/);
    assert.equal(await readFile(path, "utf8"), raw);
  }
  await writeFile(path, "[]");
  await store.load();
  assert.equal(store.storageWarning, null);
  const run = createFactoryRun({
    ...input, id: "live", cwd: "repo", projectName: "project", workspaceName: "workspace",
  }, new Date(0).toISOString());
  const runs = Array.from({ length: 60 }, (_, i) => ({
    ...run, id: String(i), updatedAt: new Date(i + 1).toISOString(), status: "completed" as const,
  }));
  const result = retainRuns([...runs, run]);
  assert.equal(result.length, 50);
  assert.deepEqual(result.slice(0, 2).map(r => r.id), ["live", "59"]);
  await store.save([...runs, run]);
  assert.equal((await store.load()).length, 50);
});

const openRequest = {
  type: "session.open", sessionId: "session", requestId: "open", history: "skip",
  config: {
    cwd: "repo", env: { [FACTORY_AGENT_ENV]: "parent" }, settings: {}, mcpServers: {}, persist: true,
  },
} as const;

function message(text: string, sessionId = "session"): ProviderInput {
  return {
    type: "session.prompt", sessionId,
    prompt: { clientMessageId: text, delivery: "auto", input: { type: "message", content: [{ type: "text", text }] } },
  };
}

async function connect(provider: ProviderRegistration) {
  const connection = await provider.connect({ versions: [1], capabilities: PROVIDER_CAPABILITIES });
  const events: ProviderEvent[] = [];
  connection.onEvent(event => {
    events.push(ProviderEventSchema.parse(event));
  });
  function last<T extends ProviderEvent["type"]>(type: T) {
    return events.findLast(event => event.type === type) as Extract<ProviderEvent, { type: T }> | undefined;
  }
  return { connection, events, last, send: (input: ProviderInput) => connection.send(ProviderInputSchema.parse(input)) };
}

test("direct provider handshake, prompt, replay, native approval and dashboard resolution", async t => {
  const f = await fixture(t, [proceed, proceed, pass, ready, approved, proceed]);
  const provider = createFactoryProvider(f.engine);
  t.after(() => provider.close());
  provider.remember({ agentId: "parent", workspaceId: "w", cwd: "repo", paseo: f.paseo });
  assert.deepEqual(await provider.status!({}), { available: true });
  await assert.rejects(provider.connect({ versions: [0], capabilities: [] }));
  const { connection, events, last, send } = await connect(provider);
  assert.equal(connection.version, 1);
  assert.ok(connection.capabilities.includes("permission"));
  assert.ok(!connection.capabilities.includes("prompt.image"));
  await send({ type: "catalog", requestId: "catalog" });
  const catalog = last("catalog")!.catalog;
  assert.equal(catalog.defaultModel, "standard-delivery");
  assert.equal(catalog.defaultMode, "strict-gates");
  assert.deepEqual(catalog.models.map(m => m.id), ["standard-delivery", "quick-fix"]);
  assert.deepEqual(catalog.modes.map(m => m.id), ["strict-gates", "step-by-step", "local-checks"]);
  await send(openRequest);
  assert.deepEqual(events.slice(1).map(e => e.type), ["session.opened", "session.config", "session.ready"]);
  await send({ type: "session.configure", sessionId: "session", requestId: "c", changes: { model: "quick-fix", mode: "local-checks" } });
  assert.equal(last("session.config")?.config.model, "quick-fix");
  assert.equal(last("request.completed")?.requestId, "c");
  await send(message("工厂名称：搜索改进\n新增功能"));
  const release = await f.gate("release");
  assert.equal(release.factoryName, "搜索改进");
  assert.equal(release.reviewLocalChecks, true);
  assert.equal(release.gatePolicy, "strict-gates");
  assert.equal(release.title, "新增功能");
  assert.equal(release.providerAgentId, "parent");
  assert.equal(release.templateId, "quick-fix");
  assert.equal(events.filter(e => e.type === "session.prompt_result").length, 1);
  assert.equal(last("session.turn")?.state, "completed");
  const card = last("timeline.item")!.item;
  assert.ok(card.type === "plugin" && card.kind === FACTORY_TIMELINE_KIND);
  assert.equal(FactoryTimelineDataSchema.parse(card.data).runId, release.id);
  assert.deepEqual(last("session.permission")?.request.actions?.map(a => a.id), ["approve", "reject_rework"]);
  const permissionId = last("session.permission")!.request.id;
  const persistence = last("session.persistence")!.persistence;
  await send(message("补充边界情况"));
  assert.equal(f.latest()?.history.at(-1)?.event, "supplement");
  await send({ type: "session.close", sessionId: "session", requestId: "close" });
  assert.equal(last("session.closed")?.sessionId, "session");
  await send({ ...openRequest, sessionId: "restored", history: "replay", persistence });
  assert.equal(last("session.permission")?.sessionId, "restored");
  assert.equal(last("session.permission")?.request.id, permissionId);
  await send({
    type: "session.permission", sessionId: "restored", permissionId,
    response: { behavior: "allow", selectedActionId: "approve" },
  });
  const close = await f.gate("close");
  assert.equal(last("session.permission_resolved")?.permissionId, permissionId);
  assert.ok(f.calls[4].prompt.includes("补充边界情况"));
  await send({ type: "session.permission", sessionId: "restored", permissionId, response: { behavior: "allow" } });
  assert.equal(f.latest()?.pendingGate?.id, close.pendingGate?.id);
  await f.engine.resolveGate({ runId: close.id, gateId: close.pendingGate!.id, action: "approve" }, f.paseo);
  await f.waitFor(run => run.status === "completed");
  assert.equal(last("session.permission_resolved")?.permissionId, close.pendingGate?.id);
  assert.equal(events.filter(e => e.type === "session.permission_resolved").length, 2);
  assert.match(f.calls[5].prompt, /cleanupWorktreeOnClose=true/);
  await connection.close();
});

test("interrupt pauses, resume waits for stage approval, denial sends work back", async t => {
  const f = await fixture(t, [deferred().promise, proceed]);
  const provider = createFactoryProvider(f.engine);
  t.after(() => provider.close());
  provider.remember({ agentId: "parent", workspaceId: "w", cwd: "repo", paseo: f.paseo });
  const { send, last } = await connect(provider);
  await send(openRequest);
  await send({ type: "session.configure", requestId: "step", sessionId: "session", changes: { model: "quick-fix", mode: "step-by-step" } });
  await send(message("任务"));
  await waitUntil(() => f.calls[0]);
  await send({ type: "session.interrupt", sessionId: "session", requestId: "stop" });
  assert.equal(f.latest()?.status, "paused");
  await send(message("继续"));
  const gate = await f.gate("stage_approval");
  await send({
    type: "session.permission", sessionId: "session", permissionId: gate.pendingGate!.id,
    response: { behavior: "deny", selectedActionId: "reject_rework", message: "修复" },
  });
  assert.equal(last("session.permission_resolved")?.permissionId, gate.pendingGate!.id);
  assert.equal(f.latest()?.currentStageId, "rework");
  assert.equal(f.latest()?.reworkCount, 1);
  assert.notEqual(last("session.permission")?.request.id, gate.pendingGate!.id);
});

test("cancelled provider open is silent, wrong workspace is refused and unsupported config stays unchanged", async t => {
  const f = await fixture(t, []);
  const provider = createFactoryProvider(f.engine);
  t.after(() => provider.close());
  provider.remember({ agentId: "parent", workspaceId: "w", cwd: "repo", paseo: f.paseo });
  const { send, events, last } = await connect(provider);
  const pending = send(openRequest);
  await send({ type: "request.cancel", requestId: "open" });
  await pending;
  assert.equal(events.length, 0);
  await send({ ...openRequest, config: { ...openRequest.config, cwd: "wrong" } });
  assert.equal(last("request.failed")?.requestId, "open");
  assert.equal(last("session.ready"), undefined);
  await send(openRequest);
  await send({
    type: "session.configure", requestId: "bad", sessionId: "session",
    changes: { model: "quick-fix", mode: "unknown" },
  });
  assert.equal(last("request.failed")?.requestId, "bad");
  await send({ type: "session.configure", requestId: "ok", sessionId: "session", changes: { mode: "step-by-step" } });
  assert.equal(last("session.config")?.config.model, "standard-delivery");
  assert.equal(last("session.config")?.config.mode, "step-by-step");
});

test("service captures hook identity, registers contracts and releases hooks", async t => {
  const path = await temporary(t);
  const before = process.env.PASEO_PLUS_DATA_DIR;
  process.env.PASEO_PLUS_DATA_DIR = join(path, "..");
  t.after(() => {
    if (before === undefined) delete process.env.PASEO_PLUS_DATA_DIR;
    else process.env.PASEO_PLUS_DATA_DIR = before;
  });
  let provider!: ProviderRegistration;
  const hooks = new Map<string, (payload: unknown, ctx: { paseo: PaseoApi }) => Promise<{ env: Record<string, string> }>>();
  const contracts: string[] = [];
  let watch!: (input: object, context: {
    push(value: FactoryOverviewSnapshot): Promise<void>; signal: AbortSignal; paseo: PaseoApi;
  }) => Promise<void>;
  let onSettings!: (state: { status: "ready"; values: ReturnType<typeof FactorySettingsSchema.parse> }) => void;
  let removed = false;
  const server = {
    registerSettings: () => ({
      subscribe(listener: typeof onSettings) { onSettings = listener; return () => { removed = true; }; },
      read: async () => ({ status: "ready", values: FactorySettingsSchema.parse({}) }),
    }),
    registerProvider(value: ProviderRegistration) { provider = value; },
    handle(contract: { name: string }, handler: typeof watch) {
      contracts.push(contract.name);
      if (contract.name === "factory.watch") watch = handler;
    },
    addHook(name: string, listener: Parameters<typeof hooks.set>[1]) {
      hooks.set(name, listener);
      return () => hooks.delete(name);
    },
  } as unknown as PluginServerContext;
  const cleanup = registerFactory(server);
  const { paseo } = fakePaseo([]);
  try {
    assert.equal(provider.id, FACTORY_PROVIDER_ID);
    assert.deepEqual(contracts.sort(), [
      "factory.control-run", "factory.resolve-gate", "factory.respond-permission",
      "factory.snapshot", "factory.start-run", "factory.watch",
    ]);
    const snapshots: FactoryOverviewSnapshot[] = [];
    const controller = new AbortController();
    let ended = false;
    const subscription = watch({}, {
      paseo, signal: controller.signal, push: async snapshot => { snapshots.push(snapshot); },
    }).finally(() => { ended = true; });
    await waitUntil(() => snapshots.find(item => item.profiles.length));
    onSettings({ status: "ready", values: FactorySettingsSchema.parse({ roleProfileIds: { lead: "tester" } }) });
    await waitUntil(() => snapshots.find(item => item.roleBindings.lead === "tester"));
    assert.equal(ended, false);
    controller.abort();
    await subscription;
    assert.equal(ended, true);
    await assert.rejects(watch({}, {
      paseo, signal: new AbortController().signal, push: async () => { throw new Error("disconnected"); },
    }), /disconnected/);
    const request = { provider: FACTORY_PROVIDER_ID, agentId: "parent", workspaceId: "w", cwd: "repo", env: { keep: "1" } };
    const result = await hooks.get("agent.open.before")!({ request }, { paseo });
    assert.equal(result.env.keep, "1");
    assert.equal(result.env[FACTORY_AGENT_ENV], "parent");
    await hooks.get("agent.create.after")!({ agent: { ...request, id: "other" } }, { paseo });
    const { send, last } = await connect(provider);
    await send({ ...openRequest, config: { ...openRequest.config, env: result.env } });
    assert.deepEqual(last("session.opened")?.persistence?.data, { agentId: "parent", workspaceId: "w", runId: null });
  } finally {
    await cleanup();
  }
  assert.equal(hooks.size, 0);
  assert.equal(removed, true);
});

test("standard delivery stops at release and rejects stale approval IDs", async t => {
  const f = await fixture(t, [proceed, proceed, proceed, pass, ready]);
  const started = await f.engine.startRun(input, f.paseo);
  const gated = await f.gate("release");
  assert.ok(gated.pendingGate);
  const stages = ["intake", "design", "implement", "test", "deliver"];
  assert.deepEqual(gated.history.filter(entry => entry.event === "stage_started").map(entry => entry.stageId), stages);
  assert.deepEqual(gated.stages.filter(stage => stage.status === "passed").map(stage => stage.id), stages);
  assert.equal(gated.currentStageId, "release_gate");
  assert.equal(gated.status, "waiting_gate");
  assert.equal(f.calls.length, stages.length);
  await assert.rejects(
    f.engine.resolveGate({ runId: started.id, gateId: "stale-gate-id", action: "approve" }, f.paseo),
    /门禁已失效/,
  );
  const unchanged = await f.engine.snapshot("w", f.paseo);
  assert.equal(unchanged.runs[0]?.pendingGate?.id, gated.pendingGate.id);
});

test("an approval without a gate ID cannot approve a replacement gate", async t => {
  const f = await fixture(t, [proceed]);
  const { id: runId } = await f.engine.startRun({ ...input, templateId: "quick-fix", gatePolicy: "step-by-step" }, f.paseo);
  const original = await f.gate("stage_approval");
  const replacement = await f.engine.resolveGate({
    runId, gateId: original.pendingGate!.id, action: "reject_rework",
  }, f.paseo);
  assert.notEqual(replacement.pendingGate?.id, original.pendingGate?.id);
  const unbound = { runId, action: "approve" };
  assert.equal(factoryResolveGateRpc.input.safeParse(unbound).success, false);
  assert.equal(factoryResolveGateRpc.input.safeParse({ ...unbound, gateId: "" }).success, false);
  await assert.rejects(async () => f.engine.resolveGate(factoryResolveGateRpc.input.parse(unbound), f.paseo));
  assert.deepEqual((await f.engine.snapshot("w", f.paseo)).runs, [replacement]);
  assert.equal(f.calls.length, 1);
});

test("unverified timeline replies cannot advance a run", async t => {
  const cases: Record<string, TimelineTransform> = {
    "missing user message": entries => entries.filter(({ item }) => item.type !== "user_message"),
    "unrelated user message": ([old, , reply]) => [
      old, { item: { type: "user_message", text: "上一轮任务" } }, reply,
    ],
    "mismatched client message ID": ([old, user, reply]) => [
      old, { item: { ...user.item, clientMessageId: "old-round" } }, reply,
    ],
  };
  for (const [name, transform] of Object.entries(cases)) {
    await t.test(name, async subtest => {
      const f = await fixture(subtest, [proceed], transform);
      await f.engine.startRun({ ...input, gatePolicy: "step-by-step" }, f.paseo);
      const run = await f.waitFor(run => run.status === "waiting_gate");
      assert.equal(run.pendingGate?.kind, "manual_intervention");
      assert.equal(run.currentStageId, "intake");
      assert.match(run.pendingGate.summary, /时间线/);
      assert.equal(f.calls.length, 1);
    });
  }
});

test("concurrent workspace starts accept only one run and allow a new run after cancellation", async t => {
  const old = deferred();
  const f = await fixture(t, [old.promise, deferred().promise]);
  const [first, second] = await Promise.allSettled([
    f.engine.startRun(input, f.paseo),
    f.engine.startRun(input, f.paseo),
  ]);
  assert.equal(first.status, "fulfilled");
  assert.equal(second.status, "rejected");
  assert.match(String(second.reason), /工作区已有/);
  assert.equal((await f.engine.snapshot("w", f.paseo)).runs.length, 1);
  const { id: runId } = first.value;
  await waitUntil(() => f.calls[0]);
  await f.engine.controlRun({ runId, action: "pause" }, f.paseo);
  await assert.rejects(f.engine.startRun(input, f.paseo), /工作区已有/);
  await f.engine.controlRun({ runId, action: "cancel" }, f.paseo);
  await assert.rejects(f.engine.startRun(input, f.paseo), /旧岗位尚未结束/);
  old.resolve(proceed);
  await setImmediate();
  const next = await f.engine.startRun(input, f.paseo);
  assert.notEqual(next.id, runId);
});

test("two skip requests for the same design cannot skip implementation", async t => {
  const f = await fixture(t, [proceed, deferred().promise, deferred().promise, deferred().promise]);
  const { id: runId } = await f.engine.startRun(input, f.paseo);
  const design = await f.waitFor(run => run.currentStageId === "design" && !!run.activeAgentId);
  await f.engine.controlRun({ runId, action: "retry_stage" }, f.paseo);
  const retried = await f.waitFor(run => run.currentStageId === "design" && !!run.activeAgentId &&
    run.stages.find(stage => stage.id === "design")?.attempt === 2);
  await assert.rejects(f.engine.controlRun({
    runId, action: "skip_stage", stageId: design.currentStageId, version: design.history.length,
  }, f.paseo), /阶段已更新/);
  const skip = {
    runId, action: "skip_stage", stageId: retried.currentStageId, version: retried.history.length,
  } as const;
  const outcomes = await Promise.allSettled([
    f.engine.controlRun(skip, f.paseo), f.engine.controlRun(skip, f.paseo),
  ]);
  assert.deepEqual(outcomes.map(result => result.status), ["fulfilled", "rejected"]);
  assert.equal(f.latest()?.currentStageId, "implement");
});

test("a previously dispatched worker still visible after restart blocks only its workspace", async t => {
  const f = await fixture(t, [deferred().promise, deferred().promise]);
  const previous = { id: "old-agent", workspaceId: "w", labels: { "paseo-plus.factory-run": "prior-run" }, status: "running" };
  f.directoryAgents.push(previous);
  await f.engine.close();
  const restarted = f.openEngine();
  await assert.rejects(restarted.startRun(input, f.paseo), /旧岗位尚未结束/);
  assert.equal((await restarted.snapshot("w", f.paseo)).unfinishedWorkers[0].agentId, previous.id);
  assert.deepEqual((await restarted.snapshot("other", f.paseo)).unfinishedWorkers, []);
  await restarted.startRun({ ...input, workspaceId: "other" }, f.paseo);
  previous.status = "idle";
  await restarted.startRun(input, f.paseo);
});

test("a workspace start and a direct provider prompt compete for the same workspace", async t => {
  const f = await fixture(t, [proceed, proceed, proceed, pass, ready]);
  const provider = createFactoryProvider(f.engine);
  t.after(() => provider.close());
  provider.remember({ agentId: "parent", workspaceId: "w", cwd: "repo", paseo: f.paseo });
  const { send, last } = await connect(provider);
  await send(openRequest);
  const [started] = await Promise.all([f.engine.startRun(input, f.paseo), send(message("新增功能"))]);
  assert.equal(last("session.turn")?.state, "failed");
  const release = await f.gate("release");
  assert.equal(release.id, started.id);
  assert.deepEqual((await f.engine.snapshot("w", f.paseo)).runs.map(run => run.id), [started.id]);
  await assert.rejects(f.engine.startRun(input, f.paseo), /工作区已有/);
});

test("workspace start rejects whitespace-only requirements without dispatch or persistence", async t => {
  const f = await fixture(t, []);
  await assert.rejects(f.engine.startRun({ ...input, requirement: " \n\t " }, f.paseo));
  assert.equal(f.calls.length, 0);
  assert.deepEqual(await f.store.load(), []);
});

test("child agent permission waits in-place, resolves via respondPermission and resets finished role status to idle", async t => {
  const path = await temporary(t);
  const store = new FactoryStore(path);
  let pendingPermissions = [{
    id: "perm-1", name: "run_command", kind: "tool", title: "npm run check", description: "Run verification",
  }];
  const listeners = new Set<(update: { kind: "upsert"; agent: { pendingPermissions: typeof pendingPermissions } }) => void>();
  const responses: unknown[] = [];
  let waitCount = 0;
  let latestPrompt = "";
  const agent = {
    id: "agent-perm",
    refresh: async () => ({ agent: { archivedAt: null, pendingPermissions } }),
    subscribe(listener: (update: { kind: "upsert"; agent: { pendingPermissions: typeof pendingPermissions } }) => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    async waitForFinish() {
      waitCount++;
      if (waitCount === 1) return { status: "permission", error: null };
      return { status: "idle", error: null };
    },
    async respondToPermission(payload: unknown) {
      responses.push(payload);
      pendingPermissions = [];
      for (const listener of listeners) listener({ kind: "upsert", agent: { pendingPermissions } });
    },
    timeline: {
      async refetch() {
        return {
          entries: [
            { item: { type: "user_message", text: latestPrompt } },
            { item: { type: "assistant_message", text: proceed } },
          ],
        };
      },
    },
  };
  const paseo = {
    config: { get: async () => ({ config: { agentProfiles: ["Supervisor", "架构", "Developer", "Tester", "Reviewer"].map(profile) } }) },
    workspaces: {
      ref: (workspaceId: string) => ({
        refresh: async () => ({
          id: workspaceId, name: "Workspace", projectDisplayName: "Project", workspaceDirectory: "repo",
        }),
        agents: {
          async create(options: Create) {
            latestPrompt = options.prompt ?? "";
            return agent;
          },
        },
      }),
    },
    agents: { ref: () => agent, list: async () => ({ entries: [], pageInfo: { nextCursor: null } }) },
  } as unknown as PaseoApi;
  const engine = new FactoryOrchestrator({
    store,
    settings: async () => FactorySettingsSchema.parse({}),
    notifications: { send: async () => ({ status: "sent" }) } as unknown as PluginNotifications,
  });
  t.after(() => engine.close());
  const snapshots: FactoryRun[] = [];
  const abort = new AbortController();
  t.after(() => abort.abort());
  await engine.subscribe("w", async snapshot => {
    if (snapshot.runs[0]) snapshots.push(snapshot.runs[0]);
  }, abort.signal, paseo);
  const provider = createFactoryProvider(engine);
  t.after(() => provider.close());
  provider.remember({ agentId: "parent", workspaceId: "w", cwd: "repo", paseo });
  const { send, last } = await connect(provider);
  await send(openRequest);
  const started = await engine.startRun({ ...input, providerAgentId: "parent", gatePolicy: "step-by-step" }, paseo);
  const waiting = await waitUntil(() => {
    const latest = snapshots.at(-1);
    return latest?.pendingPermission?.permissionId === "perm-1" ? latest : undefined;
  });
  assert.equal(waiting.status, "running");
  assert.equal(waiting.pendingGate, null);
  assert.equal(waiting.roleAgents.supervisor?.status, "permission");
  const card = last("timeline.item")!.item;
  assert.ok(card.type === "plugin");
  const timeline = FactoryTimelineDataSchema.parse(card.data);
  assert.equal(timeline.pendingPermission?.permissionId, "perm-1");
  assert.equal(timeline.runId, started.id);
  assert.match(timeline.summary, /授权/);
  await engine.respondPermission({
    runId: started.id, agentId: "agent-perm", permissionId: "perm-1", behavior: "allow",
  }, paseo);
  assert.equal(responses.length, 1);
  const advanced = await waitUntil(() => {
    const latest = snapshots.at(-1);
    return latest?.pendingGate?.kind === "stage_approval" ? latest : undefined;
  });
  assert.equal(advanced.pendingPermission, null);
  assert.equal(advanced.roleAgents.supervisor?.status, "idle");
});

test("intake auto-creates issue on private repos, confirms on public repos, and binds existing issue numbers", async t => {
  const path = await temporary(t);
  const commands: string[] = [];
  const makeRunner = (isPrivate: boolean) => async (cmd: string, args: string[]) => {
    commands.push([cmd, ...args].join(" "));
    if (cmd === "git") return { stdout: "git@github.com:acme/demo.git\n", stderr: "" };
    if (cmd === "gh" && args[0] === "repo") return { stdout: JSON.stringify({ isPrivate }), stderr: "" };
    if (cmd === "gh" && args[0] === "issue" && args[1] === "create") {
      return { stdout: "https://github.com/acme/demo/issues/88\n", stderr: "" };
    }
    if (cmd === "gh" && args[0] === "issue" && args[1] === "view") {
      return { stdout: JSON.stringify({ number: 12, url: "https://github.com/acme/demo/issues/12" }), stderr: "" };
    }
    throw new Error("unexpected command: " + cmd);
  };

  const privateApi = fakePaseo([proceed, proceed, proceed, pass, ready]);
  const privateEngine = new FactoryOrchestrator({
    store: new FactoryStore(path + ".priv"),
    settings: async () => FactorySettingsSchema.parse({}),
    notifications: { send: async () => ({ status: "sent" }) } as unknown as PluginNotifications,
    execCommand: makeRunner(true),
  });
  t.after(() => privateEngine.close());
  const privSnaps: FactoryRun[] = [];
  const privAbort = new AbortController();
  t.after(() => privAbort.abort());
  await privateEngine.subscribe("w", async s => { if (s.runs[0]) privSnaps.push(s.runs[0]); }, privAbort.signal, privateApi.paseo);
  await privateEngine.startRun(input, privateApi.paseo);
  const privRelease = await waitUntil(() => {
    const latest = privSnaps.at(-1);
    return latest?.pendingGate?.kind === "release" ? latest : undefined;
  });
  assert.equal(privRelease.issueNumber, 88);
  assert.equal(privRelease.issueUrl, "https://github.com/acme/demo/issues/88");
  assert.match(privRelease.prBody ?? "", /Closes #88/);

  const publicApi = fakePaseo([proceed, proceed, proceed, pass, ready]);
  const publicEngine = new FactoryOrchestrator({
    store: new FactoryStore(path + ".pub"),
    settings: async () => FactorySettingsSchema.parse({}),
    notifications: { send: async () => ({ status: "sent" }) } as unknown as PluginNotifications,
    execCommand: makeRunner(false),
  });
  t.after(() => publicEngine.close());
  const pubSnaps: FactoryRun[] = [];
  const pubAbort = new AbortController();
  t.after(() => pubAbort.abort());
  await publicEngine.subscribe("w", async s => { if (s.runs[0]) pubSnaps.push(s.runs[0]); }, pubAbort.signal, publicApi.paseo);
  const pubRun = await publicEngine.startRun(input, publicApi.paseo);
  const issueGate = await waitUntil(() => {
    const latest = pubSnaps.at(-1);
    return latest?.pendingGate?.kind === "issue_confirm" ? latest : undefined;
  });
  assert.equal(issueGate.issueNumber, null);
  await publicEngine.resolveGate({ runId: pubRun.id, gateId: issueGate.pendingGate!.id, action: "skip" }, publicApi.paseo);
  const pubRelease = await waitUntil(() => {
    const latest = pubSnaps.at(-1);
    return latest?.pendingGate?.kind === "release" ? latest : undefined;
  });
  assert.equal(pubRelease.issueNumber, null);
  assert.equal(pubRelease.stages.find(stage => stage.id === "design")?.attempt, 1);
  assert.equal(pubRelease.history.filter(entry => entry.stageId === "design" && entry.event === "stage_started").length, 1);

  const boundApi = fakePaseo([proceed, proceed, proceed, pass, ready]);
  const boundEngine = new FactoryOrchestrator({
    store: new FactoryStore(path + ".bound"),
    settings: async () => FactorySettingsSchema.parse({}),
    notifications: { send: async () => ({ status: "sent" }) } as unknown as PluginNotifications,
    execCommand: makeRunner(false),
  });
  t.after(() => boundEngine.close());
  const boundSnaps: FactoryRun[] = [];
  const boundAbort = new AbortController();
  t.after(() => boundAbort.abort());
  await boundEngine.subscribe("w", async s => { if (s.runs[0]) boundSnaps.push(s.runs[0]); }, boundAbort.signal, boundApi.paseo);
  await boundEngine.startRun({ ...input, issueNumber: 12 }, boundApi.paseo);
  const boundRelease = await waitUntil(() => {
    const latest = boundSnaps.at(-1);
    return latest?.pendingGate?.kind === "release" ? latest : undefined;
  });
  assert.equal(boundRelease.issueNumber, 12);
  assert.equal(boundRelease.issueUrl, "https://github.com/acme/demo/issues/12");
  assert.match(boundRelease.prBody ?? "", /Closes #12/);
  assert.ok(commands.some(line => line.startsWith("gh issue view 12")));
});

test("a native denial skips public issue creation and still requires the next stage approval", async t => {
  const path = await temporary(t);
  const api = fakePaseo([verdict("proceed", { skipDesign: true }), deferred().promise]);
  const commands: string[] = [];
  const engine = new FactoryOrchestrator({
    store: new FactoryStore(path),
    settings: async () => FactorySettingsSchema.parse({}),
    notifications: { send: async () => ({ status: "sent" }) } as unknown as PluginNotifications,
    async execCommand(cmd, args) {
      commands.push([cmd, ...args].join(" "));
      if (cmd === "git") return { stdout: "git@github.com:acme/demo.git\n", stderr: "" };
      if (cmd === "gh" && args[0] === "repo") return { stdout: '{"isPrivate":false}', stderr: "" };
      throw new Error("Unexpected command: " + cmd);
    },
  });
  const provider = createFactoryProvider(engine);
  t.after(async () => { await provider.close(); await engine.close(); });
  provider.remember({ agentId: "parent", workspaceId: "w", cwd: "repo", paseo: api.paseo });
  const { send, last } = await connect(provider);
  await send(openRequest);
  await send({
    type: "session.configure", sessionId: "session", requestId: "mode", changes: { mode: "step-by-step" },
  });
  await send(message("新增工厂功能"));
  const permission = await waitUntil(() => last("session.permission")?.request);
  await send({
    type: "session.permission", sessionId: "session", permissionId: permission.id,
    response: { behavior: "deny" },
  });
  const run = (await engine.providerRun("parent", "w"))!;
  assert.equal(run.reworkCount, 0);
  assert.equal(run.issueNumber, null);
  assert.equal(run.currentStageId, "implement");
  assert.equal(run.pendingGate?.kind, "stage_approval");
  assert.equal(run.stages.find(stage => stage.id === "implement")?.attempt, 0);
  assert.deepEqual(permission.actions?.map(action => action.id), ["approve", "skip"]);
  assert.equal(api.calls.length, 1);
  assert.ok(!commands.some(cmd => cmd.startsWith("gh issue create")));
  await send({
    type: "session.permission", sessionId: "session", permissionId: run.pendingGate!.id,
    response: { behavior: "allow" },
  });
  await waitUntil(() => api.calls[1]);
  assert.equal((await engine.providerRun("parent", "w"))?.stages.find(stage => stage.id === "implement")?.attempt, 1);
});

test("a delayed timeline catches up without redispatch or a manual gate", async t => {
  let reads = 0;
  const f = await fixture(t, [proceed, proceed, proceed, pass, ready], entries =>
    ++reads === 1 ? [] : reads === 2 ? entries.slice(0, -1) : entries);
  await f.engine.startRun({ ...input, factoryName: "  搜索  ", reviewLocalChecks: true }, f.paseo);
  const release = await f.gate("release");
  assert.equal((await new FactoryStore(f.path).load())[0].factoryName, "搜索");
  assert.equal(release.factoryName, "搜索");
  assert.equal(release.title, input.requirement);
  assert.equal(release.reviewLocalChecks, true);
  assert.equal(f.calls.length, 5);
  assert.equal(f.notices.length, 1);
});

test("factory check authorization follows the current dispatch and stops on new instructions", async t => {
  const testing = deferred();
  const f = await fixture(t, [proceed, proceed, proceed, testing.promise, ready]);
  const run = await f.engine.startRun({ ...input, reviewLocalChecks: true }, f.paseo);
  const current = await f.waitFor(item => item.currentStageId === "test" && !!item.activeAgentId);
  const id = current.activeAgentId!;
  const scope = localChecksFor(id);
  assert.ok(scope);
  assert.equal(scope.messageId, f.created.at(-1)?.clientMessageId);
  assert.equal(scope.prompt, f.created.at(-1)?.prompt);
  assert.equal(localChecksFor(f.created[2].agentId!), undefined);
  await f.engine.supplement(run.id, "暂缓测试");
  assert.equal(localChecksFor(id), undefined);
  testing.resolve(pass);
  await f.gate("release");
});

test("partially corrupt storage keeps valid runs readable without restart or action overwrites", async t => {
  const path = await temporary(t);
  const run = createFactoryRun({ ...input, id: "one", cwd: "repo", projectName: "p", workspaceName: "w" }, "now");
  const raw = JSON.stringify([{ ...run, revision: undefined }, { private: "sensitive" }, { ...run, id: "two" }]);
  await writeFile(path, raw);
  const store = new FactoryStore(path);
  const engine = new FactoryOrchestrator({
    store, settings: async () => FactorySettingsSchema.parse({}), notifications: {} as PluginNotifications,
  });
  t.after(() => engine.close());
  const { paseo } = fakePaseo([]);
  const snapshot = await engine.snapshot(undefined, paseo);
  assert.deepEqual(snapshot.runs.map(item => item.id), ["one", "two"]);
  assert.equal(snapshot.runs[0].revision, 1);
  assert.match(snapshot.storageWarning ?? "", /1 条异常/);
  assert.doesNotMatch(snapshot.storageWarning ?? "", /sensitive/);
  await assert.rejects(engine.controlRun({ action: "resume", runId: run.id }, paseo), /禁止写入/);
  await assert.rejects(store.save(snapshot.runs), /禁止写入/);
  assert.equal(await readFile(path, "utf8"), raw);
  await writeFile(path, JSON.stringify([run]));
  assert.equal((await store.load())[0].status, "paused");
  assert.equal(store.storageWarning, null);
  await writeFile(path, "{");
  await assert.rejects(store.save([]), /外部变更/);
  assert.equal(await readFile(path, "utf8"), "{");
});

test("only explicit public notes reach the issue after target drift is reconfirmed", async t => {
  const path = await temporary(t);
  const api = fakePaseo([proceed, deferred().promise]);
  let remote = "https://github.com/org/app";
  let isPrivate = false;
  const sent: string[] = [];
  const engine = new FactoryOrchestrator({
    store: new FactoryStore(path), settings: async () => FactorySettingsSchema.parse({}),
    notifications: { send: async () => ({ status: "sent" }) } as unknown as PluginNotifications,
    execCommand: async (cmd, args) => {
      if (cmd === "git") return { stdout: remote, stderr: "" };
      if (args[1] === "create") {
        sent.push(args[args.indexOf("--body") + 1]);
        return { stdout: remote + "/issues/5", stderr: "" };
      }
      return { stdout: JSON.stringify({ isPrivate, private: isPrivate }), stderr: "" };
    },
  });
  t.after(() => engine.close());
  let latest: FactoryRun | undefined;
  await engine.subscribe(undefined, async snapshot => { latest = snapshot.runs[0]; }, new AbortController().signal, api.paseo);
  const { id: runId } = await engine.startRun(input, api.paseo);
  const original = await waitUntil(() => latest?.pendingGate ?? undefined);
  assert.equal(original.issueTarget?.slug, "org/app");
  const approve = (gateId: string) => engine.resolveGate(factoryResolveGateRpc.input.parse({
    runId, gateId, action: "approve", note: "internal-only", publicNote: "public-text",
  }), api.paseo);
  for (const next of ["https://github.com/org/other", "https://git.example/org/other",
    "https://other.example/org/other", "", "https://github.com/org/app", "https://github.com/org/app"]) {
    isPrivate = next === remote;
    remote = next;
    const gateId = latest!.pendingGate!.id;
    await assert.rejects(approve(gateId), /重新确认/);
    assert.notEqual(latest!.pendingGate!.id, gateId);
    await assert.rejects(approve(gateId), /失效/);
    assert.deepEqual(sent, []);
  }
  const result = await approve(latest!.pendingGate!.id);
  assert.equal(sent.length, 1);
  assert.match(sent[0], /public-text/);
  assert.doesNotMatch(sent[0], /internal-only/);
  assert.ok(result.history.some(entry => entry.detail === "internal-only"));
  assert.doesNotMatch((await waitUntil(() => api.calls[1])).prompt, /internal-only/);
});

test("serialized controls reject stale versions, interrupt the bound worker and expose pending stops", async t => {
  const old = deferred();
  const f = await fixture(t, [old.promise]);
  const { id: runId } = await f.engine.startRun(input, f.paseo);
  const agent = await waitUntil(() => f.calls[0]);
  const expectedRevision = f.latest()!.revision;
  const [pause, cancel] = await Promise.allSettled([
    f.engine.controlRun({ runId, action: "pause", expectedRevision }, f.paseo),
    f.engine.controlRun({ runId, action: "cancel", expectedRevision }, f.paseo),
  ]);
  assert.equal(pause.status, "fulfilled");
  assert.equal(cancel.status, "rejected");
  assert.match(String(cancel.reason), /paused.*版本/);
  assert.deepEqual(f.interrupted, [agent.agentId]);
  assert.deepEqual(f.snapshots.at(-1)?.unfinishedWorkers, [{ workspaceId: "w", runId, agentId: agent.agentId }]);
  const supplemented = await f.engine.supplement(runId, "more");
  assert.equal(supplemented.revision, expectedRevision + 2);
  old.resolve(proceed);
  await waitUntil(() => f.snapshots.at(-1)?.unfinishedWorkers.length === 0 ? true : undefined);
});

test("failed worker interruption leaves the canceled worker reachable and blocks a new run", async t => {
  const old = deferred();
  const f = await fixture(t, [old.promise]);
  const { id: runId } = await f.engine.startRun(input, f.paseo);
  const agent = await waitUntil(() => f.calls[0]);
  let attempts = 0;
  f.paseo.agents.ref(agent.agentId).reload = async () => { attempts++; throw new Error("offline"); };
  await f.engine.controlRun({ runId, action: "cancel" }, f.paseo);
  assert.equal(attempts, 1);
  assert.equal(f.snapshots.at(-1)?.unfinishedWorkers[0].agentId, agent.agentId);
  await assert.rejects(f.engine.startRun(input, f.paseo), /旧岗位/);
  old.resolve(proceed);
});

test("watch delivers persisted runs without configuration and broadcasts changed role bindings", async t => {
  const f = await fixture(t, [deferred().promise]);
  const { id } = await f.engine.startRun(input, f.paseo);
  await waitUntil(() => f.calls[0]);
  const snapshots: FactoryOverviewSnapshot[] = [];
  const broken = { ...f.paseo, config: { ...f.paseo.config, get: async () => { throw new Error("offline"); } } };
  await f.engine.subscribe("w", async value => { snapshots.push(value); }, new AbortController().signal, broken);
  assert.equal(snapshots[0].runs[0].id, id);
  f.engine.updateSettings(FactorySettingsSchema.parse({ roleProfileIds: { tester: "架构" } }));
  await waitUntil(() => snapshots.find(value => value.roleBindings.tester === "架构"));
});

test("legacy issue confirmations require a new preview and damaged storage blocks creation", async t => {
  const path = await temporary(t);
  const api = fakePaseo([proceed]);
  let sends = 0;
  const options = {
    settings: async () => FactorySettingsSchema.parse({}),
    notifications: { send: async () => ({ status: "sent" }) } as unknown as PluginNotifications,
    execCommand: async (cmd: string, args: string[]) => {
      if (args[1] === "create") sends++;
      return { stdout: cmd === "git" ? "https://github.com/org/app" : '{"isPrivate":false}', stderr: "" };
    },
  };
  const engine = new FactoryOrchestrator({ ...options, store: new FactoryStore(path) });
  t.after(() => engine.close());
  let latest: FactoryRun | undefined;
  await engine.subscribe(undefined, async snapshot => { latest = snapshot.runs[0]; }, new AbortController().signal, api.paseo);
  const { id: runId } = await engine.startRun(input, api.paseo);
  const gate = await waitUntil(() => latest?.pendingGate ?? undefined);
  await engine.close();
  const legacy = { ...latest, pendingGate: { ...gate, issueTarget: undefined } };
  await writeFile(path, JSON.stringify([legacy]));
  const restarted = new FactoryOrchestrator({ ...options, store: new FactoryStore(path) });
  t.after(() => restarted.close());
  await assert.rejects(restarted.resolveGate({ runId, gateId: gate.id, action: "approve" }, api.paseo), /重新确认/);
  const refreshed = (await restarted.snapshot(undefined, api.paseo)).runs[0];
  assert.equal(refreshed.pendingGate?.issueTarget?.slug, "org/app");
  const damaged = JSON.stringify([refreshed, {}]);
  await writeFile(path, damaged);
  const locked = new FactoryOrchestrator({ ...options, store: new FactoryStore(path) });
  t.after(() => locked.close());
  await assert.rejects(locked.resolveGate({
    runId, gateId: refreshed.pendingGate!.id, action: "approve",
  }, api.paseo), /禁止写入/);
  assert.equal(sends, 0);
  assert.equal(await readFile(path, "utf8"), damaged);
});
