import type { PluginHandlerContext, PluginNotifications, PluginServerContext } from "@getpaseo/plugin/server";
import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type { BotRecord } from "../../shared/bots";
import type {
  ScheduleFeedPayload,
  ScriptScheduleConfig,
  ScriptSchedulePolicy,
  ScriptScheduleUpsertInput,
} from "../../shared/schedules";
import { registerLocalTs } from "../../test-support/local-ts.mjs";

const loader = registerLocalTs();
after(() => {
  loader.deregister();
});

const { BOT_ID_METADATA_KEY } = await import("../../shared/bots");
const {
  SCRIPT_SCHEDULE_SOURCE,
  ScheduleFeedPayloadSchema,
  ScheduleTaskSchema,
  deleteScriptSchedule,
  readSchedules,
  runScriptScheduleNow,
  toggleScriptSchedule,
  upsertScriptSchedule,
  watchSchedules,
} = await import("../../shared/schedules");
const { validateScheduleSnapshot } = await import("../../shared/schedules-model");
const { createBotAutonomy } = await import("../bots/autonomy");
const { MAX_SCRIPT_OUTPUT_BYTES, runScriptCommand } = await import("./script-runner");
const { ScriptStore } = await import("./script-store");
const { computeLatestDueSlotAt, createScriptEngine } = await import("./script-engine");
const { registerSchedules } = await import("./service");

const DEFAULT_POLICY: ScriptSchedulePolicy = {
  access: "read",
  timeout_s: 15,
  grace_s: 30,
  max_attempts: 1,
  overlap: "skip",
  misfire: "skip",
  notify: "changes",
  cooldown_s: 1800,
  dedupe_by: "slot",
};

async function createTempDir(t: TestContext, prefix = "script-engine-test-"): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

function createDeferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

async function waitForCondition(
  check: () => boolean | Promise<boolean>,
  timeoutMs = 3000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await delay(15);
  }
  assert.ok(await check(), `Timed out waiting for condition after ${timeoutMs}ms`);
}

function makeScriptInput(
  cwd: string,
  code: string,
  overrides: Partial<ScriptScheduleUpsertInput> = {},
): ScriptScheduleUpsertInput {
  return {
    title: "本地巡检脚本",
    owner: "值班组",
    plan: "paused",
    trigger: { type: "interval", value: "PT5M", tz: "Asia/Singapore" },
    command: process.execPath,
    args: ["-e", code],
    cwd,
    outputMode: "auto",
    policy: { ...DEFAULT_POLICY },
    recoveryThreshold: 2,
    escalation: {
      kind: "bot",
      botId: "bot-ops",
      triagePrompt: "请核对异常摘要并只读定位根因",
      notifyDesktop: true,
    },
    ...overrides,
  };
}

interface MockBotOptions {
  agentId?: string | null;
  workspaceId?: string;
  agentWorkspaceId?: string;
  agentBotMetadataId?: string | null;
  agentArchivedAt?: string | null;
  agentStatus?: string;
  agentModeId?: string;
  agentUnattended?: boolean;
  sendError?: Error | null;
}

function createMockBotContext(options: MockBotOptions = {}) {
  const agentId = options.agentId === undefined ? "agent-ops-1" : options.agentId;
  const workspaceId = options.workspaceId ?? "ws-ops-1";
  const agentWorkspaceId = options.agentWorkspaceId ?? workspaceId;
  const agentBotMetadataId =
    options.agentBotMetadataId === undefined ? "bot-ops" : options.agentBotMetadataId;
  const sendErrorRef = { error: options.sendError ?? null };

  const sentMessages: Array<{
    agentId: string;
    prompt: string;
    activeTurnBehavior?: string;
    messageId?: string;
  }> = [];
  const sentNotifications: Array<{ title: string; body: string; key?: string }> = [];
  const autonomy = createBotAutonomy();

  const paseo = {
    workspaces: {
      ref(id: string) {
        return {
          async refresh() {
            if (id !== workspaceId) return null;
            return {
              id: workspaceId,
              projectId: "proj-ops",
              background: false,
              archivingAt: null,
              metadata: { [BOT_ID_METADATA_KEY]: "bot-ops" },
            };
          },
        };
      },
    },
    agents: {
      ref(id: string) {
        return {
          async refresh() {
            if (!agentId || id !== agentId) return null;
            return {
              agent: {
                id: agentId,
                workspaceId: agentWorkspaceId,
                provider: "codex",
                internal: false,
                archivedAt: options.agentArchivedAt ?? null,
                status: options.agentStatus ?? "idle",
                currentModeId: options.agentModeId ?? "read-only",
                availableModes: [
                  {
                    id: options.agentModeId ?? "read-only",
                    isUnattended: options.agentUnattended ?? false,
                  },
                ],
                metadata:
                  agentBotMetadataId === null
                    ? {}
                    : { [BOT_ID_METADATA_KEY]: agentBotMetadataId },
                labels: {},
              },
            };
          },
          async send(
            prompt: string,
            sendOpts?: { activeTurnBehavior?: string; messageId?: string },
          ) {
            if (sendErrorRef.error) {
              throw sendErrorRef.error;
            }
            sentMessages.push({
              agentId: id,
              prompt,
              activeTurnBehavior: sendOpts?.activeTurnBehavior,
              messageId: sendOpts?.messageId,
            });
          },
        };
      },
    },
  } as unknown as PluginHandlerContext["paseo"];

  const fakeBot = {
    id: "bot-ops",
    name: "值班 Bot",
    activeAgentId: agentId,
    activeWorkspaceId: workspaceId,
    chatWorkspace: "visible",
    runtime: { provider: "codex", modeId: "read-only" },
    scope: { mode: "all", projectIds: [], defaultWorkspaceId: workspaceId },
    threads: agentId
      ? [{ agentId, workspaceId, endedAt: null, modeId: "read-only" }]
      : [],
  } as unknown as BotRecord;

  const bots = {
    autonomy,
    async resolveBotById(id: string) {
      return id === "bot-ops" ? fakeBot : undefined;
    },
    async resolveActiveAgentForBot(id: string) {
      return id === "bot-ops" && agentId ? fakeBot : undefined;
    },
    async resolveTargetAgentForRun(id: string) {
      return id === "bot-ops" && agentId ? { bot: fakeBot, agentId } : undefined;
    },
  };

  const notifications: PluginNotifications = {
    async send(input) {
      sentNotifications.push({ title: input.title, body: input.body, key: input.key });
      return { status: "sent", notificationId: `notif-${sentNotifications.length}` };
    },
  };

  return { paseo, bots, autonomy, notifications, sentMessages, sentNotifications, sendErrorRef };
}

function createFakeTimers() {
  let nextId = 1;
  const scheduled = new Map<number, { fn: () => void; delayMs: number }>();
  return {
    timers: {
      setTimeout(fn: () => void, delayMs: number) {
        const id = nextId++;
        scheduled.set(id, { fn, delayMs });
        return id;
      },
      clearTimeout(id: number | NodeJS.Timeout) {
        if (typeof id === "number") scheduled.delete(id);
      },
    },
    getCount() {
      return scheduled.size;
    },
    async fireNext() {
      const first = scheduled.entries().next().value;
      assert.ok(first, "Expected a scheduled timer");
      const [id, entry] = first;
      scheduled.delete(id);
      entry.fn();
      await delay(10);
    },
  };
}

function createMockServer(paseo: PluginHandlerContext["paseo"], notifications?: PluginNotifications) {
  const handlers = new Map<string, (...args: unknown[]) => unknown>();
  const hooks = new Map<string, (...args: unknown[]) => unknown>();
  const server = {
    notifications,
    handle(def: { name: string }, handler: (...args: unknown[]) => unknown) {
      handlers.set(def.name, handler);
    },
    addHook(name: string, handler: (...args: unknown[]) => unknown) {
      hooks.set(name, handler);
      return () => {
        hooks.delete(name);
      };
    },
  } as unknown as PluginServerContext;

  return {
    server,
    async call<T>(name: string, input: unknown): Promise<T> {
      const fn = handlers.get(name);
      assert.ok(fn, `Handler ${name} must be registered`);
      return (await fn(input, { paseo })) as T;
    },
    openWatch(
      push: (payload: ScheduleFeedPayload) => Promise<void>,
      signal: AbortSignal,
      input: { generation?: number } = {},
    ) {
      const fn = handlers.get(watchSchedules.name);
      assert.ok(fn, "watchSchedules must be registered");
      fn(input, { push, signal, paseo });
    },
  };
}

test("I1 + B2: runner enforces minimal explicit env whitelist and tail-buffers >64 KiB stdout preserving final JSON or flagging OUTPUT_TRUNCATED", async (t) => {
  const dir = await createTempDir(t);
  const sensitiveVars: Record<string, string> = {
    DATABASE_URL: "postgres://user:pass@localhost/db",
    SSH_AUTH_SOCK: "/tmp/ssh-agent.sock",
    NODE_OPTIONS: "--max-old-space-size=512",
    HTTP_PROXY: "http://proxy.internal:8080",
    AUTHORIZATION: "Bearer top-secret",
    PASEO_PASSWORD: "secret-password-value",
  };
  const savedEnv = new Map<string, string | undefined>();
  for (const [k, v] of Object.entries(sensitiveVars)) {
    savedEnv.set(k, process.env[k]);
    process.env[k] = v;
  }
  t.after(() => {
    for (const [k, prev] of savedEnv.entries()) {
      if (prev === undefined) delete process.env[k];
      else process.env[k] = prev;
    }
  });

  const envCheck = await runScriptCommand({
    scheduleId: "script.env-check",
    runId: "scr-0001",
    origin: "manual",
    scheduledAt: "2026-12-29T08:00:00Z",
    command: process.execPath,
    args: [
      "-e",
      "console.log(JSON.stringify({ id: process.env.PASEO_SCHEDULE_ID, runId: process.env.PASEO_SCHEDULE_RUN_ID, origin: process.env.PASEO_SCHEDULE_ORIGIN, at: process.env.PASEO_SCHEDULE_SCHEDULED_AT, db: process.env.DATABASE_URL ?? null, ssh: process.env.SSH_AUTH_SOCK ?? null, nodeOpts: process.env.NODE_OPTIONS ?? null, proxy: process.env.HTTP_PROXY ?? null, auth: process.env.AUTHORIZATION ?? null, pwd: process.env.PASEO_PASSWORD ?? null }))",
    ],
    cwd: dir,
    timeoutMs: 5000,
  });

  assert.equal(envCheck.exitCode, 0);
  const parsed = JSON.parse(envCheck.stdout.trim()) as Record<string, string | null>;
  assert.equal(parsed.id, "script.env-check");
  assert.equal(parsed.runId, "scr-0001");
  assert.equal(parsed.origin, "manual");
  assert.equal(parsed.at, "2026-12-29T08:00:00Z");
  assert.equal(parsed.db, null);
  assert.equal(parsed.ssh, null);
  assert.equal(parsed.nodeOpts, null);
  assert.equal(parsed.proxy, null);
  assert.equal(parsed.auth, null);
  assert.equal(parsed.pwd, null);

  const tailJson = await runScriptCommand({
    scheduleId: "script.tail-json",
    runId: "scr-0002",
    origin: "manual",
    scheduledAt: "2026-12-29T08:00:00Z",
    command: process.execPath,
    args: [
      "-e",
      "process.stdout.write('noise\\n'.repeat(15000)); console.log(JSON.stringify({ health: 'critical', code: 'DISK_FULL', summary: '99% full' }));",
    ],
    cwd: dir,
    timeoutMs: 5000,
  });

  assert.equal(tailJson.exitCode, 0);
  assert.equal(tailJson.stdoutTruncated, true);
  assert.equal(tailJson.lastLineTruncated, false);
  assert.ok(Buffer.byteLength(tailJson.stdout, "utf8") <= MAX_SCRIPT_OUTPUT_BYTES);
  const lines = tailJson.stdout.trim().split(/\r?\n/);
  assert.deepEqual(JSON.parse(lines.at(-1)!), {
    health: "critical",
    code: "DISK_FULL",
    summary: "99% full",
  });

  const hugeSingleLine = await runScriptCommand({
    scheduleId: "script.huge-line",
    runId: "scr-0003",
    origin: "manual",
    scheduledAt: "2026-12-29T08:00:00Z",
    command: process.execPath,
    args: ["-e", "process.stdout.write(JSON.stringify({ health: 'ok', pad: 'a'.repeat(80 * 1024) }) + '\\n')"],
    cwd: dir,
    timeoutMs: 5000,
  });

  assert.equal(hugeSingleLine.exitCode, 0);
  assert.equal(hugeSingleLine.stdoutTruncated, true);
  assert.equal(hugeSingleLine.lastLineTruncated, true);
});

test("B1: enforces BotScheduler unattended security checks and marks automated turns on authorized delivery", async (t) => {
  const dir = await createTempDir(t);

  const negativeCases: Array<{ name: string; opts: MockBotOptions }> = [
    { name: "full-access high privilege", opts: { agentModeId: "full-access", agentUnattended: true } },
    { name: "unbound metadata", opts: { agentBotMetadataId: "other-bot" } },
    { name: "archived agent", opts: { agentArchivedAt: "2026-12-28T00:00:00Z" } },
    { name: "closed agent", opts: { agentStatus: "closed" } },
    { name: "workspace mismatch", opts: { agentWorkspaceId: "ws-other" } },
  ];

  for (const tc of negativeCases) {
    const storePath = join(dir, `neg-${tc.name.replace(/\s+/g, "-")}.json`);
    const mockCtx = createMockBotContext(tc.opts);
    const engine = createScriptEngine({
      storeFilePath: storePath,
      bots: mockCtx.bots,
      notifications: mockCtx.notifications,
      paseo: mockCtx.paseo,
    });
    t.after(() => engine.close());

    const cfg = await engine.upsert(
      makeScriptInput(dir, "console.log(JSON.stringify({ health: 'critical', code: 'BIZ_CRITICAL' }))", {
        escalation: { kind: "bot", botId: "bot-ops", notifyDesktop: false },
      }),
    );
    const res = await engine.runNow(cfg.id);
    assert.equal(res.meta.escalationStatus, "skipped_no_agent", `Expected skipped_no_agent for ${tc.name}`);
    assert.equal(mockCtx.sentMessages.length, 0, `Expected 0 sends for ${tc.name}`);
    assert.equal(mockCtx.autonomy.hasAutomatedTurn("agent-ops-1"), false);
  }

  const okStore = join(dir, "ok-auth.json");
  const okCtx = createMockBotContext();
  const okEngine = createScriptEngine({
    storeFilePath: okStore,
    bots: okCtx.bots,
    notifications: okCtx.notifications,
    paseo: okCtx.paseo,
  });
  t.after(() => okEngine.close());

  const cfg = await okEngine.upsert(
    makeScriptInput(dir, "console.log(JSON.stringify({ health: 'warning', code: 'RATE_LIMIT' }))"),
  );
  const res = await okEngine.runNow(cfg.id);
  assert.equal(res.meta.escalationStatus, "queued");
  assert.equal(okCtx.sentMessages.length, 1);
  assert.ok(okCtx.sentMessages[0]?.messageId);
  assert.equal(okCtx.autonomy.hasAutomatedTurn("agent-ops-1"), true);
  assert.equal(okCtx.autonomy.getAutomatedTurn("agent-ops-1")?.kind, "schedule");
});

test("healthy exit-0 and JSON ok produce 0 Bot wakeups; warning -> cooldown -> escalation -> fake-ok -> recovery flow works end-to-end", async (t) => {
  const dir = await createTempDir(t);
  const storePath = join(dir, "script-schedules.json");
  const modeFile = join(dir, "mode.txt");
  const scriptCode = `
    const fs = require("node:fs");
    const mode = fs.readFileSync(${JSON.stringify(modeFile)}, "utf8").trim();
    if (mode === "exit-ok") process.exit(0);
    if (mode === "json-ok") { console.log(JSON.stringify({ health: "ok", summary: "all good" })); process.exit(0); }
    if (mode === "warn") { console.log(JSON.stringify({ health: "warning", code: "RATE_LIMIT", summary: "429 spike" })); process.exit(0); }
    if (mode === "critical") { console.log(JSON.stringify({ health: "critical", code: "RATE_LIMIT", summary: "service degraded" })); process.exit(0); }
    if (mode === "fake-ok") { console.log(JSON.stringify({ health: "ok", summary: "claimed ok" })); process.exit(2); }
    if (mode === "unknown") { console.log(JSON.stringify({ health: "unknown", summary: "missing probe" })); process.exit(0); }
    if (mode === "na") { console.log(JSON.stringify({ health: "na", summary: "not applicable" })); process.exit(0); }
    process.exit(1);
  `;

  let clock = Date.parse("2026-12-29T08:00:00Z");
  const mockCtx = createMockBotContext();
  const engine = createScriptEngine({
    storeFilePath: storePath,
    bots: mockCtx.bots,
    notifications: mockCtx.notifications,
    paseo: mockCtx.paseo,
    now: () => clock,
  });
  t.after(() => engine.close());

  const cfg = await engine.upsert(makeScriptInput(dir, scriptCode));

  await writeFile(modeFile, "exit-ok");
  const r1 = await engine.runNow(cfg.id);
  assert.equal(r1.run.state, "succeeded");
  assert.equal(r1.run.health, "ok");
  assert.equal(mockCtx.sentMessages.length, 0);

  await writeFile(modeFile, "json-ok");
  clock += 60_000;
  const r2 = await engine.runNow(cfg.id);
  assert.equal(r2.run.state, "succeeded");
  assert.equal(r2.run.health, "ok");
  assert.equal(r2.meta.summary, "all good");
  assert.equal(mockCtx.sentMessages.length, 0);

  await writeFile(modeFile, "warn");
  clock += 60_000;
  const r3 = await engine.runNow(cfg.id);
  assert.equal(r3.run.state, "succeeded");
  assert.equal(r3.run.health, "warning");
  assert.equal(r3.run.code, "RATE_LIMIT");
  assert.equal(r3.meta.escalationKind, "opened");
  assert.equal(r3.meta.escalationStatus, "queued");
  assert.equal(r3.meta.escalatedAgentId, "agent-ops-1");
  assert.equal(mockCtx.sentMessages.length, 1);

  clock += 60_000;
  const r4 = await engine.runNow(cfg.id);
  assert.equal(r4.meta.escalationStatus, "suppressed");
  assert.equal(mockCtx.sentMessages.length, 1);

  await writeFile(modeFile, "critical");
  clock += 60_000;
  const r5 = await engine.runNow(cfg.id);
  assert.equal(r5.run.health, "critical");
  assert.equal(r5.meta.escalationKind, "escalated");
  assert.equal(mockCtx.sentMessages.length, 2);

  await writeFile(modeFile, "fake-ok");
  clock += 60_000;
  const r6 = await engine.runNow(cfg.id);
  assert.equal(r6.run.state, "failed");
  assert.equal(r6.run.health, "unknown");
  assert.equal(r6.run.code, "SCRIPT_EXIT_NONZERO");
  assert.equal(r6.meta.escalationKind, "escalated");
  assert.equal(mockCtx.sentMessages.length, 3);

  await writeFile(modeFile, "json-ok");
  clock += 60_000;
  await engine.runNow(cfg.id);
  assert.equal(mockCtx.sentMessages.length, 3);

  await writeFile(modeFile, "unknown");
  clock += 60_000;
  await engine.runNow(cfg.id);
  assert.equal(mockCtx.sentMessages.length, 3);

  await writeFile(modeFile, "na");
  clock += 60_000;
  await engine.runNow(cfg.id);
  assert.equal(mockCtx.sentMessages.length, 3);

  await writeFile(modeFile, "json-ok");
  clock += 60_000;
  await engine.runNow(cfg.id);
  assert.equal(mockCtx.sentMessages.length, 3);

  clock += 60_000;
  const rRecovered = await engine.runNow(cfg.id);
  assert.equal(rRecovered.meta.escalationKind, "recovered");
  assert.equal(mockCtx.sentMessages.length, 4);
  assert.match(mockCtx.sentMessages[3]!.prompt, /已确认恢复/);

  const slice = await engine.getSnapshotSlice();
  validateScheduleSnapshot({
    version: 1,
    as_of: new Date(clock).toISOString().replace(".000Z", "Z"),
    tasks: slice.tasks,
  });
});

test("B2 + B6: oversized tail JSON critical wakes Bot, truncated line raises OUTPUT_TRUNCATED, and 100-char step IDs validate", async (t) => {
  const dir = await createTempDir(t);
  const storePath = join(dir, "script-schedules.json");
  const mockCtx = createMockBotContext();

  const engine = createScriptEngine({
    storeFilePath: storePath,
    bots: mockCtx.bots,
    notifications: mockCtx.notifications,
    paseo: mockCtx.paseo,
  });
  t.after(() => engine.close());

  const longStepId = `step_${"a".repeat(95)}`;
  const cfgTail = await engine.upsert(
    makeScriptInput(
      dir,
      `process.stdout.write("log\\n".repeat(20000)); console.log(JSON.stringify({ health: "critical", code: "DISK_FULL", summary: "disk full", steps: [{ id: ${JSON.stringify(longStepId)}, state: "failed", code: "DISK_FULL" }] }));`,
    ),
  );
  const tailRes = await engine.runNow(cfgTail.id);
  assert.equal(tailRes.run.health, "critical");
  assert.equal(tailRes.run.code, "DISK_FULL");
  assert.equal(mockCtx.sentMessages.length, 1);

  const slice = await engine.getSnapshotSlice();
  const task = slice.tasks.find((item) => item.id === cfgTail.id)!;
  assert.ok(task.steps && task.steps[0]!.title.length <= 80);
  ScheduleTaskSchema.parse(task);

  const cfgTrunc = await engine.upsert(
    makeScriptInput(
      dir,
      "process.stdout.write(JSON.stringify({ health: 'ok', pad: 'z'.repeat(80 * 1024) }) + '\\n');",
      { title: "超长单行任务" },
    ),
  );
  const truncRes = await engine.runNow(cfgTrunc.id);
  assert.equal(truncRes.run.health, "unknown");
  assert.equal(truncRes.run.code, "OUTPUT_TRUNCATED");
  assert.equal(truncRes.meta.escalationKind, "opened");
  assert.equal(mockCtx.sentMessages.length, 2);
});

test("B3: failed atomic persistence does not split memory state or schedule uncommitted task", async (t) => {
  if (process.platform === "win32") return;
  const dir = await createTempDir(t);
  const lockedDir = join(dir, "locked");
  await mkdir(lockedDir);
  const storePath = join(lockedDir, "script-schedules.json");

  const engine = createScriptEngine({ storeFilePath: storePath });
  t.after(() => engine.close());

  const okCfg = await engine.upsert(makeScriptInput(dir, "process.exit(0)", { title: "初始任务" }));
  assert.equal((await engine.getSnapshotSlice()).tasks.length, 1);

  await chmod(lockedDir, 0o500);
  try {
    await assert.rejects(
      engine.upsert(makeScriptInput(dir, "process.exit(0)", { title: "写入失败任务", plan: "active" })),
    );

    const sliceAfterFail = await engine.getSnapshotSlice();
    assert.equal(sliceAfterFail.tasks.length, 1);
    assert.equal(sliceAfterFail.tasks[0]?.id, okCfg.id);
    assert.equal(sliceAfterFail.tasks[0]?.title, "初始任务");
  } finally {
    await chmod(lockedDir, 0o700);
  }
});

test("B4: instanceToken lease prevents deleted/recreated or paused/reconfigured tasks from escalating or polluting new task", async (t) => {
  const dir = await createTempDir(t);
  const storePath = join(dir, "script-schedules.json");
  const mockCtx = createMockBotContext();
  const gate1 = createDeferred<void>();
  const gate2 = createDeferred<void>();
  let callNum = 0;

  const engine = createScriptEngine({
    storeFilePath: storePath,
    bots: mockCtx.bots,
    notifications: mockCtx.notifications,
    paseo: mockCtx.paseo,
    runner: async () => {
      callNum += 1;
      if (callNum === 1) await gate1.promise;
      if (callNum === 2) await gate2.promise;
      return {
        stdout: JSON.stringify({ health: "critical", code: "BIZ_CRITICAL", summary: "late fail" }),
        stderr: "",
        stdoutTruncated: false,
        lastLineTruncated: false,
        stderrTruncated: false,
        exitCode: 0,
        signal: null,
        timedOut: false,
        aborted: false,
        spawnErrorCode: null,
        durationMs: 20,
      };
    },
  });
  t.after(() => engine.close());

  const original = await engine.upsert(
    makeScriptInput(dir, "process.exit(0)", { id: "script.lease-target", title: "旧任务" }),
  );
  const run1Promise = engine.runNow(original.id).catch(() => null);
  await waitForCondition(() => callNum === 1);

  await engine.delete(original.id);
  await engine.upsert(
    makeScriptInput(dir, "process.exit(0)", { id: "script.lease-target", title: "同名重建新任务" }),
  );
  gate1.resolve();
  await run1Promise;

  const afterRecreate = await engine.getSnapshotSlice();
  assert.equal(afterRecreate.tasks.length, 1);
  assert.equal(afterRecreate.tasks[0]?.title, "同名重建新任务");
  assert.equal(afterRecreate.tasks[0]?.runs.length, 0);
  assert.equal(mockCtx.sentMessages.length, 0);

  const task2 = await engine.upsert(
    makeScriptInput(dir, "process.exit(0)", { id: "script.escalation-change", title: "改配置任务" }),
  );
  const run2Promise = engine.runNow(task2.id);
  await waitForCondition(() => callNum === 2);

  await engine.upsert(
    makeScriptInput(dir, "process.exit(0)", {
      id: task2.id,
      title: "改配置任务",
      escalation: { kind: "none", notifyDesktop: false },
    }),
  );
  gate2.resolve();
  await run2Promise;
  assert.equal(mockCtx.sentMessages.length, 0);
});

test("B7: cold start without paseo and send() errors preserve pendingDelivery and flush on observePaseo or retry", async (t) => {
  const dir = await createTempDir(t);
  const storePath = join(dir, "script-schedules.json");
  const mockCtx = createMockBotContext();

  let clock = Date.parse("2026-12-29T08:00:00Z");
  const engine = createScriptEngine({
    storeFilePath: storePath,
    bots: mockCtx.bots,
    notifications: mockCtx.notifications,
    now: () => clock,
  });
  t.after(() => engine.close());

  const cfg = await engine.upsert(
    makeScriptInput(dir, "console.log(JSON.stringify({ health: 'warning', code: 'RATE_LIMIT' }))", {
      plan: "active",
      escalation: { kind: "bot", botId: "bot-ops", notifyDesktop: false },
    }),
  );

  const r1 = await engine.runNow(cfg.id);
  assert.equal(r1.meta.escalationStatus, "skipped_no_agent");
  assert.equal(mockCtx.sentMessages.length, 0);

  const sliceCold = await engine.getSnapshotSlice();
  assert.equal(sliceCold.scriptTasks[cfg.id]?.escalationState.lastAlertAt, null);
  assert.equal(sliceCold.scriptTasks[cfg.id]?.escalationState.pendingDelivery?.eventKind, "opened");

  clock += 30_000;
  engine.observePaseo(mockCtx.paseo);
  await waitForCondition(async () => {
    if (mockCtx.sentMessages.length !== 1) return false;
    const s = await engine.getSnapshotSlice();
    return s.scriptTasks[cfg.id]?.escalationState.pendingDelivery === null;
  });

  const sliceFlushed = await engine.getSnapshotSlice();
  assert.equal(sliceFlushed.scriptTasks[cfg.id]?.escalationState.pendingDelivery, null);
  assert.ok(sliceFlushed.scriptTasks[cfg.id]?.escalationState.lastAlertAt);

  const cfg2 = await engine.upsert(
    makeScriptInput(dir, "console.log(JSON.stringify({ health: 'critical', code: 'DB_DOWN' }))", {
      title: "发送失败补发任务",
      escalation: { kind: "bot", botId: "bot-ops", notifyDesktop: false },
    }),
  );
  mockCtx.sendErrorRef.error = new Error("temporary network failure");
  clock += 30_000;
  const rFail = await engine.runNow(cfg2.id);
  assert.equal(rFail.meta.escalationStatus, "failed");
  assert.equal(mockCtx.sentMessages.length, 1);

  mockCtx.sendErrorRef.error = null;
  clock += 30_000;
  const rRetry = await engine.runNow(cfg2.id);
  assert.equal(rRetry.meta.escalationStatus, "queued");
  assert.equal(mockCtx.sentMessages.length, 2);
});

test("B8: detached grandchild inheriting stdio pipes settles cleanly on timeout and close() aborts in-flight runNow", async (t) => {
  const dir = await createTempDir(t);
  const storePath = join(dir, "script-schedules.json");
  const mockCtx = createMockBotContext();

  const grandchildScript = `
    const { spawn } = require("node:child_process");
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
      detached: true,
      stdio: ["ignore", 1, 2],
    });
    child.unref();
    setInterval(() => {}, 1000);
  `;

  const timeoutResult = await runScriptCommand({
    scheduleId: "script.grandchild",
    runId: "scr-gc-1",
    origin: "manual",
    scheduledAt: "2026-12-29T09:00:00Z",
    command: process.execPath,
    args: ["-e", grandchildScript],
    cwd: dir,
    timeoutMs: 300,
    killGraceMs: 200,
  });

  assert.equal(timeoutResult.timedOut, true);

  const engine = createScriptEngine({
    storeFilePath: storePath,
    bots: mockCtx.bots,
    notifications: mockCtx.notifications,
    paseo: mockCtx.paseo,
  });
  const cfg = await engine.upsert(
    makeScriptInput(dir, "setInterval(() => {}, 1000);", {
      policy: { ...DEFAULT_POLICY, timeout_s: 30 },
    }),
  );

  const startedAt = Date.now();
  const runNowPromise = engine.runNow(cfg.id);
  await delay(80);
  await engine.close();
  await assert.rejects(runNowPromise, /中止|删除/);
  assert.ok(Date.now() - startedAt < 4000);
});

test("P1-3: overdue write task with misfire: review skips execution, records MISFIRE_REVIEW_REQUIRED, and triggers review alert", async (t) => {
  const dir = await createTempDir(t);
  const storePath = join(dir, "script-schedules.json");
  const mockCtx = createMockBotContext();
  let runnerCalls = 0;

  let clock = Date.parse("2026-12-29T10:00:00Z");
  const fake1 = createFakeTimers();
  const engine1 = createScriptEngine({
    storeFilePath: storePath,
    bots: mockCtx.bots,
    notifications: mockCtx.notifications,
    paseo: mockCtx.paseo,
    now: () => clock,
    timers: fake1.timers,
    runner: async () => {
      runnerCalls += 1;
      return {
        stdout: "",
        stderr: "",
        stdoutTruncated: false,
        lastLineTruncated: false,
        stderrTruncated: false,
        exitCode: 0,
        signal: null,
        timedOut: false,
        aborted: false,
        spawnErrorCode: null,
        durationMs: 10,
      };
    },
  });

  const cfg = await engine1.upsert(
    makeScriptInput(dir, "process.exit(0)", {
      plan: "active",
      trigger: { type: "interval", value: "PT5M", tz: "Asia/Singapore" },
      policy: {
        ...DEFAULT_POLICY,
        access: "write",
        misfire: "review",
        dedupe_by: "business_key",
        grace_s: 60,
      },
    }),
  );
  await engine1.close();

  clock = Date.parse("2026-12-29T12:05:00Z");
  const fake2 = createFakeTimers();
  const engine2 = createScriptEngine({
    storeFilePath: storePath,
    bots: mockCtx.bots,
    notifications: mockCtx.notifications,
    paseo: mockCtx.paseo,
    now: () => clock,
    timers: fake2.timers,
    runner: async () => {
      runnerCalls += 1;
      return {
        stdout: "",
        stderr: "",
        stdoutTruncated: false,
        lastLineTruncated: false,
        stderrTruncated: false,
        exitCode: 0,
        signal: null,
        timedOut: false,
        aborted: false,
        spawnErrorCode: null,
        durationMs: 10,
      };
    },
  });
  t.after(() => engine2.close());

  await engine2.start();
  await waitForCondition(() => mockCtx.sentMessages.length === 1);

  assert.equal(runnerCalls, 0);
  const slice = await engine2.getSnapshotSlice();
  const task = slice.tasks.find((item) => item.id === cfg.id)!;
  assert.equal(task.next_at, "2026-12-29T12:10:00Z");
  assert.equal(task.runs[0]?.state, "skipped");
  assert.equal(task.runs[0]?.code, "MISFIRE_REVIEW_REQUIRED");
  assert.match(mockCtx.sentMessages[0]!.prompt, /MISFIRE_REVIEW_REQUIRED/);
});

test("enforces overlap: skip, blocks concurrent runNow, and supports suppressEscalation dry-run", async (t) => {
  const dir = await createTempDir(t);
  const storePath = join(dir, "script-schedules.json");
  const fake = createFakeTimers();
  const mockCtx = createMockBotContext();
  const gate = createDeferred<void>();
  let runnerCalls = 0;

  let clock = Date.parse("2026-12-29T09:00:00Z");
  const engine = createScriptEngine({
    storeFilePath: storePath,
    bots: mockCtx.bots,
    notifications: mockCtx.notifications,
    paseo: mockCtx.paseo,
    now: () => clock,
    timers: fake.timers,
    runner: async () => {
      runnerCalls += 1;
      if (runnerCalls === 1) await gate.promise;
      return {
        stdout: JSON.stringify({ health: "warning", code: "RATE_LIMIT", summary: "dry run warn" }),
        stderr: "",
        stdoutTruncated: false,
        lastLineTruncated: false,
        stderrTruncated: false,
        exitCode: 0,
        signal: null,
        timedOut: false,
        aborted: false,
        spawnErrorCode: null,
        durationMs: 25,
      };
    },
  });
  t.after(() => engine.close());

  const cfg = await engine.upsert(
    makeScriptInput(dir, "process.exit(0)", {
      plan: "active",
      trigger: { type: "interval", value: "PT1M", tz: "Asia/Singapore" },
    }),
  );

  clock = Date.parse("2026-12-29T09:01:00Z");
  await fake.fireNext();
  await waitForCondition(() => runnerCalls === 1);

  await assert.rejects(engine.runNow(cfg.id), /正在运行中/);

  clock = Date.parse("2026-12-29T09:02:00Z");
  await fake.fireNext();
  await waitForCondition(async () => {
    const s = await engine.getSnapshotSlice();
    return s.tasks[0]?.runs.some((run) => run.state === "skipped") === true;
  });

  gate.resolve();
  await waitForCondition(async () => {
    const s = await engine.getSnapshotSlice();
    return s.tasks[0]?.runs.length === 2;
  });
  assert.equal(mockCtx.sentMessages.length, 1);

  const dryTask = await engine.upsert(
    makeScriptInput(dir, "process.exit(0)", { title: "安全试跑任务", plan: "paused" }),
  );
  const dryRes = await engine.runNow(dryTask.id, { suppressEscalation: true });
  assert.equal(dryRes.run.health, "warning");
  assert.equal(dryRes.meta.escalationKind, undefined);
  assert.equal(mockCtx.sentMessages.length, 1);
});

test("I2 + B5: exposes scriptError independently on live feed, auto-recovers after repair, and prevents slow readSchedules regression", async (t) => {
  const rootDir = await createTempDir(t);
  const schedulesDir = join(rootDir, "paseo-schedules");
  const scriptStorePath = join(rootDir, "script-schedules.json");
  await mkdir(schedulesDir);
  await writeFile(scriptStorePath, "{ corrupted");

  const paseoFile = join(schedulesDir, "a1b2c3d4.json");
  const originalPaseoJson = JSON.stringify({
    id: "a1b2c3d4",
    name: "只读 Paseo 计划",
    status: "active",
    cadence: { type: "cron", expression: "*/5 * * * *", timezone: "Asia/Singapore" },
    target: { type: "new-agent" },
    nextRunAt: "2026-12-29T10:05:00Z",
    runs: [],
  });
  await writeFile(paseoFile, originalPaseoJson);

  let clock = Date.parse("2026-12-29T10:00:00Z");
  const mockCtx = createMockBotContext();
  const mockServer = createMockServer(mockCtx.paseo, mockCtx.notifications);

  const slowReadGate = createDeferred<void>();
  let slowReadOnce = false;

  const cleanup = registerSchedules(mockServer.server, {
    schedulesDir,
    scriptStorePath,
    bots: mockCtx.bots,
    notifications: mockCtx.notifications,
    now: () => {
      clock += 1000;
      return clock;
    },
    enableWatch: false,
    pollIntervalMs: 60_000,
    collector: {
      async readNow() {
        if (slowReadOnce) {
          slowReadOnce = false;
          await slowReadGate.promise;
        }
        return ScheduleFeedPayloadSchema.parse({
          seq: 1,
          datasetKind: "live",
          asOf: new Date(clock).toISOString().replace(".000Z", "Z"),
          lastTrustedAsOf: new Date(clock).toISOString().replace(".000Z", "Z"),
          sourceDirLabel: "~/.paseo/schedules",
          tasks: [],
        });
      },
      subscribe() {
        return () => {};
      },
      async close() {},
    } as unknown as Parameters<typeof registerSchedules>[1] extends { collector?: infer C } ? C : never,
  });
  t.after(() => cleanup());

  const corruptFeed = await mockServer.call<ScheduleFeedPayload>(readSchedules.name, {});
  assert.equal(corruptFeed.datasetKind, "live");
  assert.equal(corruptFeed.error, undefined);
  assert.match(corruptFeed.scriptError ?? "", /格式损坏/);
  assert.equal(await readFile(scriptStorePath, "utf8"), "{ corrupted");

  await rm(scriptStorePath);
  const repairedFeed = await mockServer.call<ScheduleFeedPayload>(readSchedules.name, {});
  assert.equal(repairedFeed.scriptError, undefined);

  slowReadOnce = true;
  const slowReadPromise = mockServer.call<ScheduleFeedPayload>(readSchedules.name, {});
  await delay(20);

  const upserted = await mockServer.call<{
    ok: true;
    config: ScriptScheduleConfig;
    feed: ScheduleFeedPayload;
  }>(
    upsertScriptSchedule.name,
    makeScriptInput(rootDir, "process.exit(0)", { title: "并发新增任务" }),
  );
  assert.equal(upserted.feed.tasks.length, 1);

  slowReadGate.resolve();
  const slowFinished = await slowReadPromise;
  assert.ok(slowFinished.seq > upserted.feed.seq);
  assert.equal(slowFinished.tasks.length, 1);
  assert.equal(slowFinished.tasks[0]?.id, upserted.config.id);
  assert.equal(slowFinished.tasks[0]?.source, SCRIPT_SCHEDULE_SOURCE);

  const toggled = await mockServer.call<{ ok: true; config: ScriptScheduleConfig; feed: ScheduleFeedPayload }>(
    toggleScriptSchedule.name,
    { id: upserted.config.id, plan: "active" },
  );
  assert.equal(toggled.config.plan, "active");

  const deleted = await mockServer.call<{ ok: true; deletedId: string; feed: ScheduleFeedPayload }>(
    deleteScriptSchedule.name,
    { id: upserted.config.id },
  );
  assert.equal(deleted.deletedId, upserted.config.id);
  assert.equal(deleted.feed.scriptTasks, undefined);

  const persistedStat = await stat(scriptStorePath);
  assert.equal(persistedStat.mode & 0o777, 0o600);
  assert.deepEqual(await readdir(schedulesDir), ["a1b2c3d4.json"]);
  assert.equal(await readFile(paseoFile, "utf8"), originalPaseoJson);
});

test("B4 + B8: lease invalidation during refresh/resolveBotById and timeout+close produce 0 late Bot sends", async (t) => {
  const dir = await createTempDir(t);
  const storePath1 = join(dir, "b4-refresh.json");
  const refreshGate = createDeferred<void>();
  let refreshEntered = false;
  const mockCtx = createMockBotContext();

  const gatedPaseo = {
    workspaces: mockCtx.paseo.workspaces,
    agents: {
      ref(id: string) {
        const inner = mockCtx.paseo.agents.ref(id);
        return {
          async refresh() {
            refreshEntered = true;
            await refreshGate.promise;
            return inner.refresh();
          },
          send: inner.send,
        };
      },
    },
  } as unknown as PluginHandlerContext["paseo"];

  const engine1 = createScriptEngine({
    storeFilePath: storePath1,
    bots: mockCtx.bots,
    paseo: gatedPaseo,
  });
  t.after(() => engine1.close());

  await engine1.upsert(
    makeScriptInput(dir, "console.log(JSON.stringify({ health: 'critical', code: 'DB_DOWN' }))", {
      id: "script.refresh-race",
      escalation: { kind: "bot", botId: "bot-ops", notifyDesktop: false },
    }),
  );

  const run1 = engine1.runNow("script.refresh-race").catch(() => null);
  await waitForCondition(() => refreshEntered);

  await engine1.delete("script.refresh-race");
  await engine1.upsert(
    makeScriptInput(dir, "process.exit(0)", {
      id: "script.refresh-race",
      title: "重建后的新任务",
    }),
  );
  refreshGate.resolve();
  await run1;
  assert.equal(mockCtx.sentMessages.length, 0);

  const storePath2 = join(dir, "b8-timeout.json");
  const slowResolveBotGate = createDeferred<void>();
  let resolveBotEntered = false;
  const mockCtx2 = createMockBotContext();
  const slowBots = {
    ...mockCtx2.bots,
    async resolveBotById(id: string) {
      resolveBotEntered = true;
      await slowResolveBotGate.promise;
      return mockCtx2.bots.resolveBotById(id);
    },
  };

  const engine2 = createScriptEngine({
    storeFilePath: storePath2,
    bots: slowBots,
    paseo: mockCtx2.paseo,
    dispatchTimeoutMs: 60,
  });
  await engine2.upsert(
    makeScriptInput(dir, "console.log(JSON.stringify({ health: 'critical', code: 'TIMEOUT_TEST' }))", {
      id: "script.slow-resolve",
      escalation: { kind: "bot", botId: "bot-ops", notifyDesktop: false },
    }),
  );

  const res = await engine2.runNow("script.slow-resolve");
  assert.equal(resolveBotEntered, true);
  assert.equal(res.meta.escalationStatus, "failed");
  await engine2.close();

  slowResolveBotGate.resolve();
  await delay(50);
  assert.equal(mockCtx2.sentMessages.length, 0);
});

test("B7 + I3 + R2-P2-1: pendingDelivery binds original failed runKey across suppressEscalation dry-run and readSchedules never re-notifies", async (t) => {
  const dir = await createTempDir(t);
  const storePath = join(dir, "b7-runkey.json");
  const modeFile = join(dir, "mode.txt");
  const scriptCode = `
    const fs = require("node:fs");
    const mode = fs.readFileSync(${JSON.stringify(modeFile)}, "utf8").trim();
    if (mode === "fail") { console.log(JSON.stringify({ health: "critical", code: "DISK_FULL", summary: "disk full orig" })); process.exit(0); }
    console.log(JSON.stringify({ health: "ok", summary: "dry run ok" }));
  `;

  let clock = Date.parse("2026-12-29T08:00:00Z");
  const mockCtx = createMockBotContext();
  const engine = createScriptEngine({
    storeFilePath: storePath,
    bots: mockCtx.bots,
    notifications: mockCtx.notifications,
    now: () => clock,
  });
  t.after(() => engine.close());

  const cfg = await engine.upsert(
    makeScriptInput(dir, scriptCode, {
      plan: "active",
      escalation: { kind: "bot", botId: "bot-ops", notifyDesktop: true },
    }),
  );

  await writeFile(modeFile, "fail");
  const failedRun = await engine.runNow(cfg.id);
  const failedKey = `${failedRun.run.id}#${failedRun.run.attempt}`;
  assert.equal(mockCtx.sentMessages.length, 0);
  assert.equal(mockCtx.sentNotifications.length, 1);

  await writeFile(modeFile, "ok");
  clock += 30_000;
  const dryRun = await engine.runNow(cfg.id, { suppressEscalation: true });
  assert.equal(dryRun.meta.suppressEscalation, true);
  assert.equal(mockCtx.sentMessages.length, 0);
  assert.equal(mockCtx.sentNotifications.length, 1);

  const beforeFlush = await engine.getSnapshotSlice();
  const savedPending = beforeFlush.scriptTasks[cfg.id]?.escalationState.pendingDelivery;
  assert.equal(savedPending?.runKey, failedKey);
  assert.equal(savedPending?.desktopNotified, true);
  const stableMsgId = savedPending?.messageId;
  assert.ok(stableMsgId);

  clock += 30_000;
  engine.observePaseo(mockCtx.paseo);
  await waitForCondition(async () => {
    if (mockCtx.sentMessages.length !== 1) return false;
    const s = await engine.getSnapshotSlice();
    return s.scriptTasks[cfg.id]?.escalationState.pendingDelivery === null;
  });

  assert.equal(mockCtx.sentMessages[0]?.messageId, stableMsgId);
  assert.match(mockCtx.sentMessages[0]!.prompt, /DISK_FULL/);
  assert.equal(mockCtx.sentNotifications.length, 1);

  const dir2 = await createTempDir(t, "r2-p2-1-");
  const schedulesDir = join(dir2, "paseo");
  await mkdir(schedulesDir);
  const storePath2 = join(dir2, "script-schedules.json");
  const noAgentCtx = createMockBotContext({ agentId: null });
  const mockServer = createMockServer(noAgentCtx.paseo, noAgentCtx.notifications);
  const cleanup = registerSchedules(mockServer.server, {
    schedulesDir,
    scriptStorePath: storePath2,
    bots: noAgentCtx.bots,
    notifications: noAgentCtx.notifications,
    paseo: noAgentCtx.paseo,
    enableWatch: false,
  });
  t.after(() => cleanup());

  const upserted = await mockServer.call<{ ok: true; config: ScriptScheduleConfig }>(
    upsertScriptSchedule.name,
    makeScriptInput(dir2, "console.log(JSON.stringify({ health: 'critical', code: 'NO_AGENT_ERR' }))", {
      plan: "active",
      escalation: { kind: "bot", botId: "bot-ops", notifyDesktop: true },
    }),
  );
  await mockServer.call(runScriptScheduleNow.name, { id: upserted.config.id });
  assert.equal(noAgentCtx.sentNotifications.length, 1);
  const rawAfterRun = await readFile(storePath2, "utf8");

  await mockServer.call(readSchedules.name, {});
  await mockServer.call(readSchedules.name, {});
  const thirdRead = await mockServer.call<ScheduleFeedPayload>(readSchedules.name, {});

  assert.equal(noAgentCtx.sentNotifications.length, 1);
  assert.equal(
    thirdRead.scriptTasks?.[upserted.config.id]?.escalationState.pendingDelivery?.failedAttempts,
    1,
  );
  assert.equal(await readFile(storePath2, "utf8"), rawAfterRun);
});

test("I2 + N1 + I6: corrupt startup arms backoff recovery timer, timer write failure has 0 unhandledRejection, and misfire: latest computes 10:15 slot", async (t) => {
  const dir = await createTempDir(t);
  const storePath = join(dir, "corrupt-recover.json");
  await writeFile(storePath, "{ invalid");

  const fake = createFakeTimers();
  const engine = createScriptEngine({
    storeFilePath: storePath,
    timers: fake.timers,
  });
  t.after(() => engine.close());

  await engine.start();
  assert.equal(fake.getCount(), 1);
  assert.match((await engine.getSnapshotSlice()).error ?? "", /格式损坏/);

  await rm(storePath);
  await fake.fireNext();
  assert.equal((await engine.getSnapshotSlice()).error, null);

  let unhandledCount = 0;
  const onUnhandled = () => {
    unhandledCount += 1;
  };
  process.on("unhandledRejection", onUnhandled);
  t.after(() => process.off("unhandledRejection", onUnhandled));

  const dir2 = await createTempDir(t, "i6-latest-");
  const storePath2 = join(dir2, "script-schedules.json");
  let clock = Date.parse("2026-12-29T09:55:00Z");
  const fakeInit = createFakeTimers();
  const seenScheduledAts: string[] = [];

  const eInit = createScriptEngine({
    storeFilePath: storePath2,
    now: () => clock,
    timers: fakeInit.timers,
  });
  await eInit.upsert(
    makeScriptInput(dir2, "process.exit(0)", {
      plan: "active",
      trigger: { type: "interval", value: "PT5M", tz: "Asia/Singapore" },
      policy: { ...DEFAULT_POLICY, misfire: "latest", grace_s: 30 },
    }),
  );
  await eInit.close();

  clock = Date.parse("2026-12-29T10:17:00Z");
  const fakeRestart = createFakeTimers();
  const eRestart = createScriptEngine({
    storeFilePath: storePath2,
    now: () => clock,
    timers: fakeRestart.timers,
    runner: async (input) => {
      seenScheduledAts.push(input.scheduledAt);
      return {
        stdout: "",
        stderr: "",
        stdoutTruncated: false,
        lastLineTruncated: false,
        stderrTruncated: false,
        exitCode: 0,
        signal: null,
        timedOut: false,
        aborted: false,
        spawnErrorCode: null,
        durationMs: 5,
      };
    },
  });
  t.after(() => eRestart.close());

  await eRestart.start();
  await waitForCondition(async () => {
    if (seenScheduledAts.length !== 1) return false;
    const s = await eRestart.getSnapshotSlice();
    return s.tasks[0]?.runs.length === 1;
  });
  assert.equal(seenScheduledAts[0], "2026-12-29T10:15:00Z");

  await writeFile(storePath2, "{ broken during tick");
  clock = Date.parse("2026-12-29T10:25:00Z");
  await fakeRestart.fireNext();
  await delay(30);
  assert.equal(unhandledCount, 0);
  assert.match(eRestart.getCommittedSnapshotSlice().error ?? "", /格式损坏/);
});

test("B5: reverse collector interleaving in publishFromEngine never regresses newer collector payload", async (t) => {
  const dir = await createTempDir(t);
  const storePath = join(dir, "b5-reverse.json");
  const firstCollectorGate = createDeferred<void>();
  let collectorReadCount = 0;

  const mockCtx = createMockBotContext();
  const mockServer = createMockServer(mockCtx.paseo, mockCtx.notifications);
  const cleanup = registerSchedules(mockServer.server, {
    scriptStorePath: storePath,
    bots: mockCtx.bots,
    paseo: mockCtx.paseo,
    collector: {
      async readNow() {
        collectorReadCount += 1;
        if (collectorReadCount === 1) {
          await firstCollectorGate.promise;
          return ScheduleFeedPayloadSchema.parse({
            seq: 1,
            datasetKind: "live",
            asOf: "2026-12-29T10:00:00Z",
            lastTrustedAsOf: "2026-12-29T10:00:00Z",
            sourceDirLabel: "~/.paseo/schedules",
            tasks: [],
          });
        }
        return ScheduleFeedPayloadSchema.parse({
          seq: 2,
          datasetKind: "live",
          asOf: "2026-12-29T10:05:00Z",
          lastTrustedAsOf: "2026-12-29T10:05:00Z",
          sourceDirLabel: "~/.paseo/schedules",
          tasks: [
            {
              id: "paseo.schedule.a1b2c3d4",
              title: "较新 Paseo 任务",
              mode: "observed",
              owner: null,
              source: "paseo.schedule",
              native_id: "a1b2c3d4",
              plan: "active",
              trigger: { type: "cron", value: "*/5 * * * *", tz: "Asia/Singapore" },
              next_at: "2026-12-29T10:10:00Z",
              runs: [],
            },
          ],
        });
      },
      subscribe() {
        return () => {};
      },
      async close() {},
    } as unknown as Parameters<typeof registerSchedules>[1] extends { collector?: infer C } ? C : never,
  });
  t.after(() => cleanup());

  const upsertPromise = mockServer.call<{
    ok: true;
    config: ScriptScheduleConfig;
    feed: ScheduleFeedPayload;
  }>(
    upsertScriptSchedule.name,
    makeScriptInput(dir, "process.exit(0)", { title: "并发脚本" }),
  );
  await waitForCondition(() => collectorReadCount === 1);

  const newerRead = await mockServer.call<ScheduleFeedPayload>(readSchedules.name, {});
  assert.equal(newerRead.tasks.some((item) => item.id === "paseo.schedule.a1b2c3d4"), true);

  firstCollectorGate.resolve();
  const upsertRes = await upsertPromise;
  assert.equal(upsertRes.feed.tasks.some((item) => item.id === "paseo.schedule.a1b2c3d4"), true);
  assert.equal(upsertRes.feed.tasks.some((item) => item.id === upsertRes.config.id), true);
});

test("B7: multi-task pending flush re-claims from latest state so recovered task B sends 0 stale alerts", async (t) => {
  const dir = await createTempDir(t);
  const storePath = join(dir, "b7-two-tasks.json");
  const modeB = join(dir, "mode-b.txt");
  const taskAGate = createDeferred<void>();
  let enableBlock = false;
  let taskABlocked = false;

  const mockCtx = createMockBotContext();
  const bots = {
    ...mockCtx.bots,
    async resolveTargetAgentForRun(id: string) {
      if (enableBlock && !taskABlocked) {
        taskABlocked = true;
        await taskAGate.promise;
      }
      return mockCtx.bots.resolveTargetAgentForRun(id);
    },
  };

  let clock = Date.parse("2026-12-29T08:00:00Z");
  const engine = createScriptEngine({
    storeFilePath: storePath,
    bots,
    now: () => clock,
  });
  t.after(() => engine.close());

  const taskA = await engine.upsert(
    makeScriptInput(dir, "console.log(JSON.stringify({ health: 'critical', code: 'A_ERR' }))", {
      id: "script.task-a",
      plan: "active",
      escalation: { kind: "bot", botId: "bot-ops", notifyDesktop: false },
    }),
  );
  const taskB = await engine.upsert(
    makeScriptInput(
      dir,
      `const fs=require('node:fs'); const m=fs.readFileSync(${JSON.stringify(modeB)},'utf8').trim(); console.log(JSON.stringify(m==='fail'?{health:'warning',code:'B_OLD_ERR'}:{health:'ok'}));`,
      {
        id: "script.task-b",
        plan: "active",
        recoveryThreshold: 1,
        escalation: { kind: "bot", botId: "bot-ops", notifyDesktop: false },
      },
    ),
  );

  await writeFile(modeB, "fail");
  await engine.runNow(taskA.id);
  await engine.runNow(taskB.id);
  assert.equal(mockCtx.sentMessages.length, 0);

  enableBlock = true;
  engine.observePaseo(mockCtx.paseo);
  await waitForCondition(() => taskABlocked);

  await writeFile(modeB, "ok");
  clock += 30_000;
  await engine.runNow(taskB.id);
  assert.equal(mockCtx.sentMessages.length, 1);
  assert.match(mockCtx.sentMessages[0]!.prompt, /已确认恢复/);

  taskAGate.resolve();
  await waitForCondition(() => mockCtx.sentMessages.length === 2);
  await delay(40);
  assert.equal(mockCtx.sentMessages.length, 2);
  assert.equal(
    mockCtx.sentMessages.filter((msg) => msg.prompt.includes("script.task-b")).length,
    1,
  );
  assert.match(mockCtx.sentMessages[0]!.prompt, /已确认恢复/);
  assert.equal(
    mockCtx.sentMessages.some((msg) => msg.prompt.includes("script.task-a") && msg.prompt.includes("A_ERR")),
    true,
  );
});

test("B8: hanging send() after onBeforeSend persists sent settlement on close() so restart sends 0 duplicates", async (t) => {
  const dir = await createTempDir(t);
  const storePath = join(dir, "b8-hanging-send.json");
  const mockCtx = createMockBotContext();
  const hangSend = createDeferred<void>();
  let totalSendEntered = 0;

  const hangingPaseo = {
    workspaces: mockCtx.paseo.workspaces,
    agents: {
      ref(id: string) {
        const inner = mockCtx.paseo.agents.ref(id);
        return {
          refresh: inner.refresh,
          async send() {
            totalSendEntered += 1;
            await hangSend.promise;
          },
        };
      },
    },
  } as unknown as PluginHandlerContext["paseo"];

  const engine1 = createScriptEngine({
    storeFilePath: storePath,
    bots: mockCtx.bots,
    paseo: hangingPaseo,
    dispatchTimeoutMs: 5_000,
  });
  const cfg = await engine1.upsert(
    makeScriptInput(dir, "console.log(JSON.stringify({ health: 'critical', code: 'HANG_SEND' }))", {
      plan: "active",
      escalation: { kind: "bot", botId: "bot-ops", notifyDesktop: false },
    }),
  );

  const runPromise = engine1.runNow(cfg.id);
  await waitForCondition(() => totalSendEntered === 1);

  await engine1.close();
  await runPromise;

  const mockCtx2 = createMockBotContext();
  const engine2 = createScriptEngine({
    storeFilePath: storePath,
    bots: mockCtx2.bots,
    paseo: mockCtx2.paseo,
  });
  t.after(() => engine2.close());

  const slice = await engine2.getSnapshotSlice();
  assert.equal(slice.scriptTasks[cfg.id]?.escalationState.pendingDelivery, null);
  assert.ok(slice.scriptTasks[cfg.id]?.escalationState.lastAlertAt);
  const latestRun = slice.tasks[0]!.runs[0]!;
  assert.equal(
    slice.scriptTasks[cfg.id]?.runMetaByKey[`${latestRun.id}#${latestRun.attempt}`]?.escalationStatus,
    "sent",
  );
  await delay(50);
  assert.equal(mockCtx2.sentMessages.length, 0);
  assert.equal(totalSendEntered, 1);
});

test("N2 + I2 + I6: releaseTaskLock drains FIFO queued slots, corrupt auto-recovery emits change, and annual Cron latest computes 2026-01-01", async (t) => {
  const annualSlot = computeLatestDueSlotAt(
    { type: "cron", value: "0 0 1 1 *", tz: "UTC" },
    Date.parse("2025-01-01T00:00:00Z"),
    Date.parse("2026-03-01T12:00:00Z"),
  );
  assert.equal(annualSlot, "2026-01-01T00:00:00Z");

  const dir1 = await createTempDir(t, "i2-emit-");
  const corruptPath = join(dir1, "script-schedules.json");
  await writeFile(corruptPath, "{ broken");
  const fake1 = createFakeTimers();
  const engine1 = createScriptEngine({ storeFilePath: corruptPath, timers: fake1.timers });
  t.after(() => engine1.close());

  let changeCount = 0;
  engine1.subscribe(() => {
    changeCount += 1;
  });
  await engine1.start();
  const changesBeforeRecover = changeCount;
  await rm(corruptPath);
  await fake1.fireNext();
  await waitForCondition(() => changeCount > changesBeforeRecover);
  assert.equal((await engine1.getSnapshotSlice()).error, null);

  const dir2 = await createTempDir(t, "n2-fifo-");
  const storePath2 = join(dir2, "script-schedules.json");
  const flushGate = createDeferred<void>();
  let enableFlushBlock = false;
  let flushBlocked = false;
  const executedSlots: string[] = [];
  const mockCtx = createMockBotContext();

  const bots = {
    ...mockCtx.bots,
    async resolveTargetAgentForRun(id: string) {
      if (enableFlushBlock && !flushBlocked) {
        flushBlocked = true;
        await flushGate.promise;
      }
      return mockCtx.bots.resolveTargetAgentForRun(id);
    },
  };

  let clock = Date.parse("2026-12-29T10:00:00Z");
  const fake2 = createFakeTimers();
  const engine2 = createScriptEngine({
    storeFilePath: storePath2,
    bots,
    now: () => clock,
    timers: fake2.timers,
    runner: async (input) => {
      if (input.origin === "scheduled") {
        executedSlots.push(input.scheduledAt);
      }
      return {
        stdout: JSON.stringify(
          input.origin === "manual"
            ? { health: "warning", code: "INIT_WARN" }
            : { health: "ok" },
        ),
        stderr: "",
        stdoutTruncated: false,
        lastLineTruncated: false,
        stderrTruncated: false,
        exitCode: 0,
        signal: null,
        timedOut: false,
        aborted: false,
        spawnErrorCode: null,
        durationMs: 10,
      };
    },
  });
  t.after(() => engine2.close());

  const cfg = await engine2.upsert(
    makeScriptInput(dir2, "process.exit(0)", {
      plan: "active",
      trigger: { type: "interval", value: "PT1M", tz: "Asia/Singapore" },
      policy: { ...DEFAULT_POLICY, overlap: "queue", grace_s: 300 },
      escalation: { kind: "bot", botId: "bot-ops", notifyDesktop: false },
    }),
  );

  await engine2.runNow(cfg.id);
  enableFlushBlock = true;
  engine2.observePaseo(mockCtx.paseo);
  await waitForCondition(() => flushBlocked);

  clock = Date.parse("2026-12-29T10:01:00Z");
  await waitForCondition(() => fake2.getCount() > 0);
  await fake2.fireNext();
  clock = Date.parse("2026-12-29T10:02:00Z");
  await waitForCondition(() => fake2.getCount() > 0);
  await fake2.fireNext();
  assert.deepEqual(executedSlots, []);

  flushGate.resolve();
  await waitForCondition(() => executedSlots.length === 2);
  assert.deepEqual(executedSlots, [
    "2026-12-29T10:01:00Z",
    "2026-12-29T10:02:00Z",
  ]);

  const dir3 = await createTempDir(t, "n2-review-");
  const storePath3 = join(dir3, "script-schedules.json");
  const reviewRunGate = createDeferred<void>();
  let reviewRunBlocked = false;
  const mockCtx3 = createMockBotContext();
  let clock3 = Date.parse("2026-12-29T10:00:00Z");
  const fake3 = createFakeTimers();
  const engine3 = createScriptEngine({
    storeFilePath: storePath3,
    bots: mockCtx3.bots,
    paseo: mockCtx3.paseo,
    now: () => clock3,
    timers: fake3.timers,
    runner: async () => {
      reviewRunBlocked = true;
      await reviewRunGate.promise;
      return {
        stdout: JSON.stringify({ health: "ok" }),
        stderr: "",
        stdoutTruncated: false,
        lastLineTruncated: false,
        stderrTruncated: false,
        exitCode: 0,
        signal: null,
        timedOut: false,
        aborted: false,
        spawnErrorCode: null,
        durationMs: 10,
      };
    },
  });
  t.after(() => engine3.close());

  const reviewCfg = await engine3.upsert(
    makeScriptInput(dir3, "process.exit(0)", {
      plan: "active",
      trigger: { type: "interval", value: "PT5M", tz: "Asia/Singapore" },
      policy: {
        ...DEFAULT_POLICY,
        access: "write",
        misfire: "review",
        dedupe_by: "business_key",
        grace_s: 30,
      },
      escalation: { kind: "bot", botId: "bot-ops", notifyDesktop: false },
    }),
  );

  const inFlightManual = engine3.runNow(reviewCfg.id, { suppressEscalation: true });
  await waitForCondition(() => reviewRunBlocked);

  clock3 = Date.parse("2026-12-29T10:20:00Z");
  await fake3.fireNext();
  await delay(25);
  assert.equal(mockCtx3.sentMessages.length, 0);

  reviewRunGate.resolve();
  await inFlightManual;
  await waitForCondition(() => mockCtx3.sentMessages.length === 1);
  assert.match(mockCtx3.sentMessages[0]!.prompt, /MISFIRE_REVIEW_REQUIRED/);
});

test("N2: unified chronological queue executes 06:14 overdue review before 06:15 healthy run and finishes recovered", async (t) => {
  const dir = await createTempDir(t, "n2-mixed-order-");
  const storePath = join(dir, "script-schedules.json");
  const holdLockGate = createDeferred<void>();
  let lockHeld = false;
  const mockCtx = createMockBotContext();
  const executedSlots: string[] = [];

  let clock = Date.parse("2026-12-29T06:13:00Z");
  const fake = createFakeTimers();
  const engine = createScriptEngine({
    storeFilePath: storePath,
    bots: mockCtx.bots,
    paseo: mockCtx.paseo,
    now: () => clock,
    timers: fake.timers,
    runner: async (input) => {
      if (input.origin === "manual") {
        lockHeld = true;
        await holdLockGate.promise;
      } else {
        executedSlots.push(input.scheduledAt);
      }
      return {
        stdout: JSON.stringify({ health: "ok", summary: "healthy check" }),
        stderr: "",
        stdoutTruncated: false,
        lastLineTruncated: false,
        stderrTruncated: false,
        exitCode: 0,
        signal: null,
        timedOut: false,
        aborted: false,
        spawnErrorCode: null,
        durationMs: 10,
      };
    },
  });
  t.after(() => engine.close());

  const cfg = await engine.upsert(
    makeScriptInput(dir, "process.exit(0)", {
      plan: "active",
      trigger: { type: "interval", value: "PT1M", tz: "Asia/Singapore" },
      recoveryThreshold: 1,
      policy: {
        ...DEFAULT_POLICY,
        access: "write",
        overlap: "queue",
        misfire: "review",
        dedupe_by: "business_key",
        grace_s: 5,
      },
      escalation: { kind: "bot", botId: "bot-ops", notifyDesktop: false },
    }),
  );

  const lockHolder = engine.runNow(cfg.id, { suppressEscalation: true });
  await waitForCondition(() => lockHeld);

  clock = Date.parse("2026-12-29T06:14:20Z");
  await waitForCondition(() => fake.getCount() > 0);
  await fake.fireNext();

  clock = Date.parse("2026-12-29T06:15:02Z");
  await waitForCondition(() => fake.getCount() > 0);
  await fake.fireNext();

  assert.equal(mockCtx.sentMessages.length, 0);
  assert.deepEqual(executedSlots, []);

  holdLockGate.resolve();
  await lockHolder;

  await waitForCondition(() => mockCtx.sentMessages.length === 2);
  await waitForCondition(() => executedSlots.length === 1);
  await waitForCondition(
    () => engine.getCommittedSnapshotSlice().scriptTasks[cfg.id]?.escalationState.activeIncidentCode === null,
  );

  assert.deepEqual(executedSlots, ["2026-12-29T06:15:00Z"]);
  assert.match(mockCtx.sentMessages[0]!.prompt, /新发现异常/);
  assert.match(mockCtx.sentMessages[0]!.prompt, /MISFIRE_REVIEW_REQUIRED/);
  assert.match(mockCtx.sentMessages[1]!.prompt, /已确认恢复/);

  const finalSlice = await engine.getSnapshotSlice();
  assert.equal(finalSlice.scriptTasks[cfg.id]?.escalationState.activeIncidentCode, null);
  assert.equal(finalSlice.scriptTasks[cfg.id]?.escalationState.activeSeverity, null);
});


