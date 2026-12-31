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

test("sessionMode new_thread_per_incident creates isolated threads per incident, reuses across retries/escalations/recovery, and handles archived recovery cleanly", async (t) => {
  const dir = await createTempDir(t, "session-mode-incident-");
  const storePath = join(dir, "script-schedules.json");
  const workspaceId = "ws-ops-1";
  const activeFullAccessId = "agent-active-full-access";
  const createdThreads: Array<{ agentId: string; title: string }> = [];
  const agents = new Map<
    string,
    { id: string; workspaceId: string; currentModeId: string; archivedAt: string | null }
  >([
    [
      activeFullAccessId,
      { id: activeFullAccessId, workspaceId, currentModeId: "full-access", archivedAt: null },
    ],
  ]);
  const botRecord = {
    id: "bot-ops",
    name: "值班 Bot",
    runtime: { provider: "antigravity", model: "gemini", modeId: "auto" },
    scope: { mode: "all_projects", projectIds: [], defaultWorkspaceId: workspaceId },
    chatWorkspace: "visible",
    activeAgentId: activeFullAccessId,
    activeWorkspaceId: workspaceId,
    threads: [{ agentId: activeFullAccessId, workspaceId, createdAt: "2026-12-29T00:00:00Z", endedAt: null }],
  } as unknown as BotRecord;
  let failSendOnce = false;
  const sent: Array<{ agentId: string; prompt: string; messageId?: string }> = [];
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
            const ag = agents.get(id);
            if (!ag) return null;
            return {
              agent: {
                id: ag.id,
                workspaceId: ag.workspaceId,
                provider: "antigravity",
                currentModeId: ag.currentModeId,
                availableModes: [
                  { id: "auto", isUnattended: false },
                  { id: "full-access", isUnattended: true },
                ],
                status: "idle",
                internal: false,
                archivedAt: ag.archivedAt,
                metadata: { [BOT_ID_METADATA_KEY]: "bot-ops" },
              },
            };
          },
          async send(prompt: string, opts?: { messageId?: string }) {
            if (failSendOnce) {
              failSendOnce = false;
              throw new Error("transient send failure");
            }
            sent.push({ agentId: id, prompt, messageId: opts?.messageId });
          },
        };
      },
    },
  } as unknown as PluginHandlerContext["paseo"];

  const bots = {
    autonomy,
    async resolveBotById(id: string) {
      return id === "bot-ops" ? structuredClone(botRecord) : undefined;
    },
    async resolveActiveAgentForBot(id: string) {
      return id === "bot-ops" ? structuredClone(botRecord) : undefined;
    },
    async resolveTargetAgentForRun(id: string) {
      return id === "bot-ops"
        ? { bot: structuredClone(botRecord), agentId: botRecord.activeAgentId! }
        : undefined;
    },
    async createScheduledThread(id: string, title: string) {
      if (id !== "bot-ops") return undefined;
      const agentId = `sched-thread-${createdThreads.length + 1}`;
      createdThreads.push({ agentId, title });
      agents.set(agentId, { id: agentId, workspaceId, currentModeId: "auto", archivedAt: null });
      botRecord.threads.push({
        agentId,
        workspaceId,
        createdAt: "2026-12-29T08:00:00Z",
        endedAt: null,
      });
      return { bot: structuredClone(botRecord), agentId, workspaceId };
    },
  };

  let nextPayload: Record<string, unknown> = { health: "warning", code: "HTTP_530" };
  let clock = Date.parse("2026-12-29T08:00:00Z");
  const fake = createFakeTimers();
  const engine = createScriptEngine({
    storeFilePath: storePath,
    bots,
    paseo,
    now: () => clock,
    timers: fake.timers,
    runner: async () => ({
      stdout: JSON.stringify(nextPayload),
      stderr: "",
      stdoutTruncated: false,
      lastLineTruncated: false,
      stderrTruncated: false,
      exitCode: 0,
      signal: null,
      timedOut: false,
      aborted: false,
      spawnErrorCode: null,
      durationMs: 12,
    }),
  });
  t.after(() => engine.close());

  const cfg = await engine.upsert(
    makeScriptInput(dir, "process.exit(0)", {
      id: "script.incident-threads",
      title: "抢购节点巡检",
      plan: "active",
      recoveryThreshold: 1,
      escalation: {
        kind: "bot",
        botId: "bot-ops",
        sessionMode: "new_thread_per_incident",
        notifyDesktop: false,
      },
    }),
  );

  failSendOnce = true;
  const r1 = await engine.runNow(cfg.id);
  assert.equal(r1.meta.escalationStatus, "failed");
  assert.equal(createdThreads.length, 1);
  assert.equal(botRecord.activeAgentId, activeFullAccessId, "Must not overwrite user active thread");
  assert.equal(
    (await engine.getSnapshotSlice()).scriptTasks[cfg.id]?.escalationState.incidentAgentId,
    "sched-thread-1",
  );

  clock += 60_000;
  const r2 = await engine.runNow(cfg.id);
  assert.equal(r2.meta.escalationStatus, "queued");
  assert.equal(r2.meta.escalatedAgentId, "sched-thread-1");
  assert.equal(createdThreads.length, 1, "Retry of failed opened must reuse sched-thread-1 without duplicating");
  assert.equal(sent.length, 1);
  assert.equal(sent[0]!.agentId, "sched-thread-1");

  clock += 60_000;
  nextPayload = { health: "critical", code: "SERVICE_DOWN" };
  const r3 = await engine.runNow(cfg.id);
  assert.equal(r3.meta.escalationStatus, "queued");
  assert.equal(r3.meta.escalatedAgentId, "sched-thread-1");
  assert.equal(createdThreads.length, 1, "Escalation within same incident must reuse sched-thread-1");
  assert.equal(sent.length, 2);
  assert.equal(sent[1]!.agentId, "sched-thread-1");

  clock += 60_000;
  nextPayload = { health: "ok" };
  const r4 = await engine.runNow(cfg.id);
  assert.equal(r4.meta.escalationStatus, "queued");
  assert.equal(r4.meta.escalatedAgentId, "sched-thread-1");
  assert.equal(sent.length, 3);
  assert.equal(sent[2]!.agentId, "sched-thread-1");
  assert.match(sent[2]!.prompt, /已确认恢复/);
  assert.equal(
    (await engine.getSnapshotSlice()).scriptTasks[cfg.id]?.escalationState.incidentAgentId,
    undefined,
    "Recovered incident must clear incidentAgentId",
  );

  clock += 60_000;
  nextPayload = { health: "warning", code: "HTTP_530" };
  const r5 = await engine.runNow(cfg.id);
  assert.equal(r5.meta.escalationStatus, "queued");
  assert.equal(r5.meta.escalatedAgentId, "sched-thread-2");
  assert.equal(createdThreads.length, 2, "Second independent incident must create sched-thread-2");
  assert.equal(sent.length, 4);
  assert.equal(sent[3]!.agentId, "sched-thread-2");

  agents.get("sched-thread-2")!.archivedAt = "2026-12-29T08:05:00Z";
  clock += 60_000;
  nextPayload = { health: "ok" };
  const r6 = await engine.runNow(cfg.id);
  assert.equal(r6.meta.escalationStatus, "skipped_no_agent");
  assert.equal(createdThreads.length, 2, "Must NOT create a new empty thread just for recovery");
  assert.equal(sent.length, 4);
  const afterArchivedRecover = (await engine.getSnapshotSlice()).scriptTasks[cfg.id]?.escalationState;
  assert.equal(afterArchivedRecover?.pendingDelivery, null, "Archived incident recovery must not loop forever");
  assert.equal(afterArchivedRecover?.incidentAgentId, undefined);

  clock += 60_000;
  await engine.runNow(cfg.id);
  assert.equal(sent.length, 4, "Subsequent ok runs stay silent");
});

test("sessionMode dedicated_thread reuses one thread across incidents, recreates after archival, and clears on botId change", async (t) => {
  const dir = await createTempDir(t, "session-mode-dedicated-");
  const storePath = join(dir, "script-schedules.json");
  const workspaceId = "ws-ops-1";
  const createdThreads: string[] = [];
  const agents = new Map<string, { id: string; workspaceId: string; archivedAt: string | null }>();
  const botRecord = {
    id: "bot-ops",
    name: "值班 Bot",
    runtime: { provider: "antigravity", model: "gemini", modeId: "auto" },
    scope: { mode: "all_projects", projectIds: [], defaultWorkspaceId: workspaceId },
    chatWorkspace: "visible",
    activeAgentId: null,
    activeWorkspaceId: workspaceId,
    threads: [],
  } as unknown as BotRecord;
  const sent: Array<{ agentId: string; prompt: string }> = [];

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
            const ag = agents.get(id);
            if (!ag) return null;
            return {
              agent: {
                id: ag.id,
                workspaceId: ag.workspaceId,
                provider: "antigravity",
                currentModeId: "auto",
                availableModes: [{ id: "auto", isUnattended: false }],
                status: "idle",
                internal: false,
                archivedAt: ag.archivedAt,
                metadata: { [BOT_ID_METADATA_KEY]: "bot-ops" },
              },
            };
          },
          async send(prompt: string) {
            sent.push({ agentId: id, prompt });
          },
        };
      },
    },
  } as unknown as PluginHandlerContext["paseo"];

  const bots = {
    autonomy: createBotAutonomy(),
    async resolveBotById(id: string) {
      return id === "bot-ops" ? structuredClone(botRecord) : undefined;
    },
    async resolveActiveAgentForBot(id: string) {
      return id === "bot-ops" ? structuredClone(botRecord) : undefined;
    },
    async resolveTargetAgentForRun() {
      return undefined;
    },
    async createScheduledThread(id: string) {
      if (id !== "bot-ops") return undefined;
      const agentId = `dedicated-${createdThreads.length + 1}`;
      createdThreads.push(agentId);
      agents.set(agentId, { id: agentId, workspaceId, archivedAt: null });
      botRecord.threads.push({
        agentId,
        workspaceId,
        createdAt: "2026-12-29T08:00:00Z",
        endedAt: null,
      });
      return { bot: structuredClone(botRecord), agentId, workspaceId };
    },
  };

  let nextPayload: Record<string, unknown> = { health: "warning", code: "ERR_1" };
  let clock = Date.parse("2026-12-29T08:00:00Z");
  const fake = createFakeTimers();
  const engine = createScriptEngine({
    storeFilePath: storePath,
    bots,
    paseo,
    now: () => clock,
    timers: fake.timers,
    runner: async () => ({
      stdout: JSON.stringify(nextPayload),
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
    }),
  });
  t.after(() => engine.close());

  const cfg = await engine.upsert(
    makeScriptInput(dir, "process.exit(0)", {
      id: "script.dedicated-thread",
      plan: "active",
      recoveryThreshold: 1,
      escalation: {
        kind: "bot",
        botId: "bot-ops",
        sessionMode: "dedicated_thread",
        notifyDesktop: false,
      },
    }),
  );

  await engine.runNow(cfg.id);
  clock += 60_000;
  nextPayload = { health: "ok" };
  await engine.runNow(cfg.id);
  clock += 60_000;
  nextPayload = { health: "critical", code: "ERR_2" };
  await engine.runNow(cfg.id);

  assert.deepEqual(createdThreads, ["dedicated-1"], "Dedicated thread must be reused across incidents");
  assert.deepEqual(
    sent.map((item) => item.agentId),
    ["dedicated-1", "dedicated-1", "dedicated-1"],
  );

  agents.get("dedicated-1")!.archivedAt = "2026-12-29T08:03:00Z";
  clock += 60_000;
  nextPayload = { health: "ok" };
  await engine.runNow(cfg.id);
  assert.deepEqual(createdThreads, ["dedicated-1", "dedicated-2"], "Archived dedicated thread must recreate cleanly");
  assert.equal(sent[3]!.agentId, "dedicated-2");
  assert.equal(
    (await engine.getSnapshotSlice()).scriptTasks[cfg.id]?.escalationState.dedicatedAgentId,
    "dedicated-2",
  );

  await engine.upsert(
    makeScriptInput(dir, "process.exit(0)", {
      id: cfg.id,
      plan: "active",
      recoveryThreshold: 1,
      escalation: {
        kind: "bot",
        botId: "bot-other",
        sessionMode: "dedicated_thread",
        notifyDesktop: false,
      },
    }),
  );
  const afterBotSwitch = (await engine.getSnapshotSlice()).scriptTasks[cfg.id]?.escalationState;
  assert.equal(afterBotSwitch?.dedicatedAgentId, undefined, "Switching botId must clear old dedicatedAgentId");
  assert.equal(afterBotSwitch?.incidentAgentId, undefined, "Switching botId must clear old incidentAgentId");
  assert.equal(afterBotSwitch?.pendingDelivery, null, "Switching botId must clear old pendingDelivery");
});

test("B1-B5 regressions: unauthorized drift does not recreate, B3 recovery never bleeds across incidents, B4 bot switch invalidates pending, B5 concurrent edit settles sendCommitted, and legacy/misfire/cold-start work", async (t) => {
  const dir = await createTempDir(t, "b1-b5-regressions-");
  const storePath = join(dir, "script-schedules.json");
  const workspaceId = "ws-ops-1";

  const agents = new Map<
    string,
    { id: string; botId: string; modeId: string; unattended: boolean; archivedAt: string | null }
  >();
  const botsById = new Map<string, BotRecord>();
  const makeBot = (id: string, modeId = "auto"): BotRecord =>
    ({
      id,
      name: id,
      runtime: { provider: "antigravity", model: "gemini", modeId },
      scope: { mode: "all_projects", projectIds: [], defaultWorkspaceId: workspaceId },
      chatWorkspace: "visible",
      activeAgentId: null,
      activeWorkspaceId: workspaceId,
      threads: [],
    }) as unknown as BotRecord;
  botsById.set("bot-a", makeBot("bot-a", "auto"));
  botsById.set("bot-b", makeBot("bot-b", "auto"));

  const sent: Array<{ agentId: string; botId: string; prompt: string; messageId?: string }> = [];
  let createCalls = 0;
  let blockCreate = false;
  let createFail = false;
  let createEntered = createDeferred<void>();
  let createRelease = createDeferred<void>();
  let blockSend = false;
  let sendEntered = createDeferred<void>();
  let sendRelease = createDeferred<void>();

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
              metadata: { [BOT_ID_METADATA_KEY]: "bot-a" },
            };
          },
        };
      },
    },
    agents: {
      ref(id: string) {
        return {
          async refresh() {
            const ag = agents.get(id);
            if (!ag) return null;
            return {
              agent: {
                id: ag.id,
                workspaceId,
                provider: "antigravity",
                currentModeId: ag.modeId,
                availableModes: [{ id: ag.modeId, isUnattended: ag.unattended }],
                status: "idle",
                internal: false,
                archivedAt: ag.archivedAt,
                metadata: { [BOT_ID_METADATA_KEY]: ag.botId },
              },
            };
          },
          async send(prompt: string, opts?: { messageId?: string }) {
            const ag = agents.get(id)!;
            if (blockSend) {
              blockSend = false;
              sendEntered.resolve();
              await sendRelease.promise;
            }
            sent.push({ agentId: id, botId: ag.botId, prompt, messageId: opts?.messageId });
          },
        };
      },
    },
  } as unknown as PluginHandlerContext["paseo"];

  const bots = {
    autonomy: createBotAutonomy(),
    async resolveBotById(id: string) {
      const b = botsById.get(id);
      return b ? structuredClone(b) : undefined;
    },
    async resolveActiveAgentForBot(id: string) {
      const b = botsById.get(id);
      return b ? structuredClone(b) : undefined;
    },
    async resolveTargetAgentForRun(id: string) {
      const b = botsById.get(id);
      return b?.activeAgentId ? { bot: structuredClone(b), agentId: b.activeAgentId } : undefined;
    },
    async createScheduledThread(
      id: string,
      _title: string,
      _paseo: PluginHandlerContext["paseo"],
      options?: { agentId?: string; signal?: AbortSignal; verifyLease?: () => boolean },
    ) {
      createCalls += 1;
      if (blockCreate) {
        blockCreate = false;
        createEntered.resolve();
        await createRelease.promise;
      }
      if (options?.signal?.aborted || (options?.verifyLease && !options.verifyLease())) {
        return undefined;
      }
      if (createFail) {
        throw new Error("thread creation unavailable");
      }
      const b = botsById.get(id);
      if (!b || b.runtime.modeId === "full-access") return undefined;
      const agentId = options?.agentId ?? `th-${createCalls}`;
      agents.set(agentId, {
        id: agentId,
        botId: id,
        modeId: b.runtime.modeId ?? "auto",
        unattended: false,
        archivedAt: null,
      });
      b.threads.push({ agentId, workspaceId, createdAt: "2026-12-29T08:00:00Z", endedAt: null });
      return { bot: structuredClone(b), agentId, workspaceId };
    },
  };

  let nextPayload: Record<string, unknown> = { health: "warning", code: "INC_ONE" };
  let clock = Date.parse("2026-12-29T09:00:00Z");
  const fake = createFakeTimers();
  const engine = createScriptEngine({
    storeFilePath: storePath,
    bots,
    paseo,
    now: () => clock,
    timers: fake.timers,
    dispatchTimeoutMs: 120,
    runner: async () => ({
      stdout: JSON.stringify(nextPayload),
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
    }),
  });
  t.after(() => engine.close());

  const b3Task = await engine.upsert(
    makeScriptInput(dir, "process.exit(0)", {
      id: "script.b3-isolate",
      plan: "active",
      recoveryThreshold: 1,
      escalation: {
        kind: "bot",
        botId: "bot-a",
        sessionMode: "new_thread_per_incident",
        notifyDesktop: false,
      },
    }),
  );

  await engine.runNow(b3Task.id);
  const firstThreadId = sent[0]!.agentId;
  clock += 60_000;
  nextPayload = { health: "ok" };
  await engine.runNow(b3Task.id);
  assert.equal(sent.length, 2);

  createFail = true;
  clock += 60_000;
  nextPayload = { health: "critical", code: "INC_TWO" };
  const inc2Fail = await engine.runNow(b3Task.id);
  assert.equal(inc2Fail.meta.escalationStatus, "failed");
  createFail = false;

  clock += 60_000;
  nextPayload = { health: "ok" };
  const inc2Recover = await engine.runNow(b3Task.id);
  assert.equal(inc2Recover.meta.escalationStatus, "skipped_no_agent");
  assert.equal(
    sent.filter((m) => m.agentId === firstThreadId).length,
    2,
    "B3: Incident #2 recovery must NEVER bleed into Incident #1 thread",
  );

  const b5Task = await engine.upsert(
    makeScriptInput(dir, "process.exit(0)", {
      id: "script.b5-settle",
      plan: "active",
      recoveryThreshold: 1,
      escalation: {
        kind: "bot",
        botId: "bot-a",
        sessionMode: "dedicated_thread",
        triagePrompt: "旧提示词",
        notifyDesktop: false,
      },
    }),
  );
  blockSend = true;
  nextPayload = { health: "warning", code: "B5_ERR" };
  const b5RunPromise = engine.runNow(b5Task.id);
  await sendEntered.promise;

  await engine.upsert(
    makeScriptInput(dir, "process.exit(0)", {
      id: b5Task.id,
      plan: "active",
      recoveryThreshold: 1,
      escalation: {
        kind: "bot",
        botId: "bot-a",
        sessionMode: "dedicated_thread",
        triagePrompt: "新提示词",
        notifyDesktop: false,
      },
    }),
  );
  sendRelease.resolve();
  await b5RunPromise;

  const b5State = (await engine.getSnapshotSlice()).scriptTasks[b5Task.id]!.escalationState;
  assert.ok(b5State.dedicatedAgentId, "B5: dedicatedAgentId must persist after sendCommitted despite concurrent prompt edit");
  assert.equal(b5State.activeSeverity, "warning", "B5: activeSeverity must settle");
  assert.equal(b5State.pendingDelivery, null);
  const callsBeforeRepeat = createCalls;
  const sentBeforeRepeat = sent.length;
  clock += 30_000;
  await engine.runNow(b5Task.id);
  assert.equal(createCalls, callsBeforeRepeat, "B5: repeated same incident must not create duplicate thread");
  assert.equal(sent.length, sentBeforeRepeat, "B5: repeated same incident must respect cooldown");

  const botA = botsById.get("bot-a")!;
  botA.runtime.modeId = "full-access";
  agents.get(b5State.dedicatedAgentId)!.modeId = "full-access";
  agents.get(b5State.dedicatedAgentId)!.unattended = true;
  clock += 60_000;
  nextPayload = { health: "ok" };
  const driftRecover = await engine.runNow(b5Task.id);
  assert.equal(driftRecover.meta.escalationStatus, "skipped_no_agent");
  assert.equal(sent.length, sentBeforeRepeat, "B1: full-access drifted thread must not receive recovery");
  assert.equal(createCalls, callsBeforeRepeat, "B1: unauthorized skip must NOT recreate threads");

  botA.runtime.modeId = "auto";
  const b4Task = await engine.upsert(
    makeScriptInput(dir, "process.exit(0)", {
      id: "script.b4-switch",
      plan: "active",
      recoveryThreshold: 1,
      escalation: {
        kind: "bot",
        botId: "bot-a",
        sessionMode: "dedicated_thread",
        notifyDesktop: false,
      },
    }),
  );
  createFail = true;
  nextPayload = { health: "critical", code: "ONLY_FOR_A" };
  await engine.runNow(b4Task.id);
  createFail = false;
  assert.equal(
    (await engine.getSnapshotSlice()).scriptTasks[b4Task.id]?.escalationState.pendingDelivery?.targetBotId,
    "bot-a",
  );
  await engine.upsert(
    makeScriptInput(dir, "process.exit(0)", {
      id: b4Task.id,
      plan: "active",
      recoveryThreshold: 1,
      escalation: {
        kind: "bot",
        botId: "bot-b",
        sessionMode: "dedicated_thread",
        notifyDesktop: false,
      },
    }),
  );
  assert.equal(
    (await engine.getSnapshotSlice()).scriptTasks[b4Task.id]?.escalationState.pendingDelivery,
    null,
    "B4: switching botId must invalidate pendingDelivery",
  );

  const engineRestart = createScriptEngine({
    storeFilePath: storePath,
    bots,
    paseo,
    now: () => clock,
  });
  t.after(() => engineRestart.close());
  await engineRestart.start();
  await delay(30);
  assert.equal(
    sent.some((m) => m.botId === "bot-b" && m.prompt.includes("ONLY_FOR_A")),
    false,
    "B4: Bot B must never receive Bot A's old alert after restart",
  );

  const b2Task = await engine.upsert(
    makeScriptInput(dir, "process.exit(0)", {
      id: "script.b2-timeout",
      plan: "active",
      recoveryThreshold: 1,
      escalation: {
        kind: "bot",
        botId: "bot-a",
        sessionMode: "new_thread_per_incident",
        notifyDesktop: false,
      },
    }),
  );
  const threadsBeforeTimeout = botA.threads.length;
  blockCreate = true;
  createEntered = createDeferred<void>();
  createRelease = createDeferred<void>();
  nextPayload = { health: "warning", code: "B2_TIMEOUT" };
  const timeoutRun = engine.runNow(b2Task.id);
  await createEntered.promise;
  await timeoutRun;
  createRelease.resolve();
  await waitForCondition(() => botA.threads.length === threadsBeforeTimeout);
  assert.equal(botA.threads.length, threadsBeforeTimeout, "B2: timed-out createScheduledThread must leak 0 open threads");
});

test("cold-start observePaseo reuses persisted incidentAgentId and legacy v1 JSON without sessionMode loads as reuse_active", async (t) => {
  const dir = await createTempDir(t, "cold-start-legacy-");
  const storePath = join(dir, "script-schedules.json");
  const mockCtx = createMockBotContext();

  const legacyFile = {
    version: 1,
    items: [
      {
        instanceToken: "legacy-tok-1",
        config: {
          id: "script.legacy-v1",
          title: "旧版脚本",
          owner: "值班组",
          revision: 1,
          plan: "active",
          trigger: { type: "interval", value: "PT5M", tz: "Asia/Singapore" },
          command: process.execPath,
          args: ["-e", "console.log(JSON.stringify({health:'warning',code:'LEGACY_ERR'}))"],
          cwd: dir,
          outputMode: "json",
          policy: DEFAULT_POLICY,
          recoveryThreshold: 2,
          escalation: { kind: "bot", botId: "bot-ops", notifyDesktop: false },
          createdAt: "2026-12-29T08:00:00Z",
          updatedAt: "2026-12-29T08:00:00Z",
        },
        runs: [],
        runMetaByKey: {},
        escalationState: {
          activeIncidentCode: null,
          activeSeverity: null,
          consecutiveOkCount: 0,
          lastAlertAt: null,
          lastEscalatedAgentId: null,
          lastEscalatedBotId: null,
          pendingDelivery: null,
        },
        nextAt: "2026-12-29T09:05:00Z",
      },
    ],
  };
  await writeFile(storePath, JSON.stringify(legacyFile, null, 2));

  const engine = createScriptEngine({
    storeFilePath: storePath,
    bots: mockCtx.bots,
    now: () => Date.parse("2026-12-29T09:00:00Z"),
  });
  t.after(() => engine.close());

  const run1 = await engine.runNow("script.legacy-v1");
  assert.equal(run1.meta.escalationStatus, "skipped_no_agent");
  assert.equal(mockCtx.sentMessages.length, 0);

  engine.observePaseo(mockCtx.paseo);
  await waitForCondition(() => mockCtx.sentMessages.length === 1);
  assert.equal(mockCtx.sentMessages[0]!.agentId, "agent-ops-1");
  assert.match(mockCtx.sentMessages[0]!.prompt, /LEGACY_ERR/);
});

test("R2 B1/B2/B4/B5: mode-fetch TOCTOU blocks send, post-register abort rolls back thread, legacy cross-bot pending clears, and explicit send failure during concurrent edit preserves pending without advancing lastAlertAt", async (t) => {
  const dir = await createTempDir(t, "r2-b1-b5-");
  const storePath = join(dir, "script-schedules.json");
  const workspaceId = "ws-ops-1";
  const agents = new Map<
    string,
    { id: string; botId: string; modeId: string; archivedAt: string | null }
  >();
  const botA = {
    id: "bot-a",
    name: "Bot A",
    runtime: { provider: "antigravity", model: "gemini", modeId: "ask" },
    scope: { mode: "selected_projects", projectIds: ["proj-ops"], defaultWorkspaceId: workspaceId },
    chatWorkspace: "visible",
    activeAgentId: null,
    activeWorkspaceId: workspaceId,
    threads: [] as Array<{ agentId: string; workspaceId: string; createdAt: string; endedAt: string | null }>,
  } as unknown as BotRecord;
  const botB = {
    id: "bot-b",
    name: "Bot B",
    runtime: { provider: "antigravity", model: "gemini", modeId: "ask" },
    scope: { mode: "selected_projects", projectIds: ["proj-ops"], defaultWorkspaceId: workspaceId },
    chatWorkspace: "visible",
    activeAgentId: null,
    activeWorkspaceId: workspaceId,
    threads: [] as Array<{ agentId: string; workspaceId: string; createdAt: string; endedAt: string | null }>,
  } as unknown as BotRecord;
  const botsById = new Map<string, BotRecord>([
    ["bot-a", botA],
    ["bot-b", botB],
  ]);

  let modeQueryHook: (() => Promise<void>) | undefined;
  let sendShouldReject = false;
  let blockSend = false;
  let sendEntered = createDeferred<void>();
  let sendRelease = createDeferred<void>();
  let blockPostRegister = false;
  let postRegEntered = createDeferred<void>();
  let postRegRelease = createDeferred<void>();
  const sent: Array<{ agentId: string; botId: string; prompt: string }> = [];

  const paseo = {
    providers: {
      async snapshot() {
        await modeQueryHook?.();
        return {
          entries: [
            {
              provider: "antigravity",
              status: "ready",
              modes: [
                { id: "ask", isUnattended: false },
                { id: "full-access", isUnattended: true },
              ],
            },
          ],
        };
      },
    },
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
              metadata: { [BOT_ID_METADATA_KEY]: "bot-a" },
            };
          },
        };
      },
    },
    agents: {
      ref(id: string) {
        return {
          async refresh() {
            const ag = agents.get(id);
            if (!ag) return null;
            return {
              agent: {
                id: ag.id,
                workspaceId,
                provider: "antigravity",
                currentModeId: ag.modeId,
                status: "idle",
                internal: false,
                archivedAt: ag.archivedAt,
                metadata: { [BOT_ID_METADATA_KEY]: ag.botId },
              },
            };
          },
          async send(prompt: string) {
            if (blockSend) {
              blockSend = false;
              sendEntered.resolve();
              await sendRelease.promise;
            }
            if (sendShouldReject) {
              sendShouldReject = false;
              throw new Error("explicit send rejection");
            }
            const ag = agents.get(id)!;
            sent.push({ agentId: id, botId: ag.botId, prompt });
          },
        };
      },
    },
  } as unknown as PluginHandlerContext["paseo"];

  let seqId = 0;
  const bots = {
    autonomy: createBotAutonomy(),
    async resolveBotById(id: string) {
      const b = botsById.get(id);
      return b ? structuredClone(b) : undefined;
    },
    async resolveActiveAgentForBot(id: string) {
      const b = botsById.get(id);
      return b ? structuredClone(b) : undefined;
    },
    async resolveTargetAgentForRun() {
      return undefined;
    },
    async createScheduledThread(
      id: string,
      _title: string,
      _paseo: PluginHandlerContext["paseo"],
      options?: { agentId?: string },
    ) {
      const b = botsById.get(id)!;
      const agentId = options?.agentId ?? `r2-th-${++seqId}`;
      agents.set(agentId, { id: agentId, botId: id, modeId: "ask", archivedAt: null });
      b.threads.push({ agentId, workspaceId, createdAt: "2026-12-29T09:00:00Z", endedAt: null });
      if (blockPostRegister) {
        blockPostRegister = false;
        postRegEntered.resolve();
        await postRegRelease.promise;
      }
      return { bot: structuredClone(b), agentId, workspaceId };
    },
    async rollbackScheduledThread(id: string, agentId: string) {
      const b = botsById.get(id);
      if (b) {
        const idx = b.threads.findIndex((th) => th.agentId === agentId);
        if (idx >= 0) b.threads.splice(idx, 1);
      }
      const ag = agents.get(agentId);
      if (ag) ag.archivedAt = "2026-12-29T09:01:00Z";
    },
  };

  let clock = Date.parse("2026-12-29T09:00:00Z");
  const fake = createFakeTimers();
  let nextPayload: Record<string, unknown> = { health: "warning", code: "B5_FAIL_EDIT" };
  const engine = createScriptEngine({
    storeFilePath: storePath,
    bots,
    paseo,
    now: () => clock,
    timers: fake.timers,
    dispatchTimeoutMs: 120,
    runner: async () => ({
      stdout: JSON.stringify(nextPayload),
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
    }),
  });
  t.after(() => engine.close());

  const b5Task = await engine.upsert(
    makeScriptInput(dir, "process.exit(0)", {
      id: "script.r2-b5-fail",
      plan: "active",
      recoveryThreshold: 1,
      escalation: {
        kind: "bot",
        botId: "bot-a",
        sessionMode: "dedicated_thread",
        triagePrompt: "旧提示",
        notifyDesktop: false,
      },
    }),
  );
  blockSend = true;
  sendShouldReject = true;
  const b5Run = engine.runNow(b5Task.id);
  await sendEntered.promise;
  await engine.upsert(
    makeScriptInput(dir, "process.exit(0)", {
      id: b5Task.id,
      plan: "active",
      recoveryThreshold: 1,
      escalation: {
        kind: "bot",
        botId: "bot-a",
        sessionMode: "dedicated_thread",
        triagePrompt: "新提示",
        notifyDesktop: false,
      },
    }),
  );
  sendRelease.resolve();
  const b5Res = await b5Run;
  assert.equal(b5Res.meta.escalationStatus, "failed");
  const b5State = (await engine.getSnapshotSlice()).scriptTasks[b5Task.id]!.escalationState;
  assert.ok(b5State.dedicatedAgentId, "B5: failed send must keep dedicatedAgentId");
  assert.ok(b5State.pendingDelivery, "B5: explicit send failure must preserve pendingDelivery for retry");
  assert.equal(b5State.lastAlertAt, null, "B5: explicit send failure must NOT advance lastAlertAt");

  clock += 30_000;
  const b5Retry = await engine.runNow(b5Task.id);
  assert.equal(b5Retry.meta.escalationStatus, "queued", "B5: next run must retry and succeed instead of suppressing");
  assert.equal(sent.length, 1);

  modeQueryHook = async () => {
    agents.get(b5State.dedicatedAgentId!)!.modeId = "full-access";
  };
  clock += 60_000;
  nextPayload = { health: "critical", code: "B1_TOCTOU" };
  const b1Res = await engine.runNow(b5Task.id);
  modeQueryHook = undefined;
  assert.equal(b1Res.meta.escalationStatus, "skipped_no_agent", "B1: mode drift during provider lookup must block send");
  assert.equal(sent.length, 1);

  const b2Task = await engine.upsert(
    makeScriptInput(dir, "process.exit(0)", {
      id: "script.r2-b2-postreg",
      plan: "active",
      recoveryThreshold: 1,
      escalation: {
        kind: "bot",
        botId: "bot-a",
        sessionMode: "new_thread_per_incident",
        notifyDesktop: false,
      },
    }),
  );
  const openBeforeB2 = botA.threads.length;
  blockPostRegister = true;
  nextPayload = { health: "warning", code: "B2_POSTREG" };
  const b2Run = engine.runNow(b2Task.id);
  await postRegEntered.promise;
  await b2Run;
  postRegRelease.resolve();
  await waitForCondition(() => botA.threads.length === openBeforeB2);
  assert.equal(
    botA.threads.length,
    openBeforeB2,
    "B2: post-register timeout must invoke rollbackScheduledThread leaving 0 leaked open threads",
  );

  const legacyStorePath = join(dir, "legacy-b4.json");
  await writeFile(
    legacyStorePath,
    JSON.stringify({
      version: 1,
      items: [
        {
          instanceToken: "leg-b4-tok",
          config: {
            id: "script.legacy-b4",
            title: "旧版切Bot遗留",
            owner: "值班组",
            revision: 2,
            plan: "active",
            trigger: { type: "interval", value: "PT5M", tz: "Asia/Singapore" },
            command: process.execPath,
            args: ["-e", "process.exit(0)"],
            cwd: dir,
            outputMode: "json",
            policy: DEFAULT_POLICY,
            recoveryThreshold: 1,
            escalation: { kind: "bot", botId: "bot-b", notifyDesktop: false },
            createdAt: "2026-12-29T08:00:00Z",
            updatedAt: "2026-12-29T08:05:00Z",
          },
          runs: [
            {
              id: "leg-r1",
              attempt: 1,
              origin: "scheduled",
              scheduled_at: "2026-12-29T08:01:00Z",
              started_at: "2026-12-29T08:01:00Z",
              ended_at: "2026-12-29T08:01:01Z",
              state: "succeeded",
              health: "critical",
              code: "ONLY_FOR_A",
            },
          ],
          runMetaByKey: {
            "leg-r1#1": {
              exitCode: 0,
              durationMs: 10,
              summary: "ONLY_FOR_A",
              escalationKind: "opened",
              escalatedBotId: "bot-a",
              escalationStatus: "failed",
            },
          },
          escalationState: {
            activeIncidentCode: "ONLY_FOR_A",
            activeSeverity: "critical",
            consecutiveOkCount: 0,
            lastAlertAt: null,
            lastEscalatedAgentId: null,
            lastEscalatedBotId: null,
            pendingDelivery: {
              eventKind: "opened",
              severity: "critical",
              anomalyCode: "ONLY_FOR_A",
              failedAttempts: 1,
              lastAttemptAt: "2026-12-29T08:01:01Z",
              runKey: "leg-r1#1",
              messageId: "leg-msg-1",
            },
          },
          nextAt: "2026-12-29T09:10:00Z",
        },
      ],
    }),
  );
  const legacyEngine = createScriptEngine({
    storeFilePath: legacyStorePath,
    bots,
    paseo,
    now: () => clock,
    timers: createFakeTimers().timers,
  });
  t.after(() => legacyEngine.close());
  await legacyEngine.start();
  await waitForCondition(
    () =>
      legacyEngine.getCommittedSnapshotSlice().scriptTasks["script.legacy-b4"]?.escalationState
        .pendingDelivery === null,
  );
  assert.equal(
    sent.some((m) => m.botId === "bot-b"),
    false,
    "B4: legacy pendingDelivery with runMeta.escalatedBotId=bot-a must never flush to bot-b",
  );
  const legacyB4State = (await legacyEngine.getSnapshotSlice()).scriptTasks["script.legacy-b4"]?.escalationState;
  assert.equal(legacyB4State?.pendingDelivery, null);
  assert.equal(
    legacyB4State?.activeIncidentCode,
    null,
    "B4: legacy cross-bot mismatch must also reset stale activeIncidentCode so Bot B never receives recovery for Bot A",
  );
  assert.equal(legacyB4State?.activeSeverity, null);
});



type TestChat = {
  id: string; workspaceId: string; labels: Record<string, string>; provider: string; updatedAt: string;
  currentModeId: string; archivedAt?: string; status?: string; internal?: boolean; parentAgentId?: string;
};

async function upstreamFixture(t: TestContext, timeout?: number) {
  const { UpstreamBots } = await import("../bots/upstream");
  const dir = await createTempDir(t);
  const source = join(dir, "bots.json");
  const upstream = new UpstreamBots(source, join(dir, "bindings.json"));
  const bot = { id: "ops", name: "Ops", provider: "codex", model: "m", modeId: "ask",
    thinkingOptionId: "high", options: { service_tier: "fast" }, soul: "Ops persona" };
  const save = (patch = {}) => writeFile(source, JSON.stringify({ bots: [{ ...bot, ...patch }] }));
  await save();
  await upstream.update(bot.id, { botId: bot.id, enabled: true, agentMemorySpace: null,
    scope: { mode: "home_only", projectIds: [] }, autonomy: { mode: "internal_autonomous", allowedActions: ["factory_launch_preview"] } });
  const labels = { "paseo-bots.bot": "ops" };
  const ws = { id: "home", background: true, workspaceDirectory: join(dir, "Bots", "ops"), metadata: { ...labels } };
  const autonomy = createBotAutonomy();
  const chats = new Map<string, TestChat>();
  const chat = (id: string): TestChat => ({ id, workspaceId: ws.id, labels: { ...labels },
    provider: "codex", updatedAt: "2026-12-01T00:00:00Z", currentModeId: "ask" });
  const archived: string[] = [];
  const created: { agentId: string; config: unknown; labels: Record<string, string> }[] = [];
  const sent: { id: string; prompt: string; messageId: string }[] = [];
  const hooks = { onCreate: async (_agent: TestChat) => {}, onSend: async () => {}, failSend: false };
  const paseo = {
    providers: { snapshot: async () => ({ entries: [{ provider: "codex", models: [{ id: "default", isDefault: true }],
      modes: [{ id: "ask", isUnattended: false }, { id: "unsafe", isUnattended: true }] }] }) },
    workspaces: {
      list: async () => ({ entries: [ws] }),
      ref: (id: string) => ({
        refresh: async () => id === ws.id ? ws : null,
        archive: async () => { archived.push("WORKSPACE"); },
        agents: { create: async (input: typeof created[number]) => {
          created.push(input);
          const agent = { ...chat(input.agentId), labels: input.labels };
          chats.set(agent.id, agent);
          await hooks.onCreate(agent);
          return agent;
        } },
      }),
    },
    agents: {
      list: async () => ({ entries: [...chats.values()].map(agent => ({ agent })) }),
      ref: (id: string) => ({
        refresh: async () => ({ agent: chats.get(id) }),
        archive: async () => { archived.push(id); },
        send: async (prompt: string, { messageId }: { messageId: string }) => {
          sent.push({ id, prompt, messageId });
          await hooks.onSend();
          if (hooks.failSend) throw new Error("failed");
        },
      }),
    },
  } as unknown as PluginHandlerContext["paseo"];
  const engine = createScriptEngine({
    upstream, paseo, bots: { autonomy, resolveActiveAgentForBot: async () => assert.fail("legacy lookup") },
    storeFilePath: join(dir, "schedules.json"), timers: createFakeTimers().timers, dispatchTimeoutMs: timeout,
    runner: async () => ({
      stdout: '{"health":"warning","code":"HTTP_530"}', stderr: "", stdoutTruncated: false,
      lastLineTruncated: false, stderrTruncated: false, exitCode: 0, signal: null, timedOut: false,
      aborted: false, spawnErrorCode: null, durationMs: 12,
    }),
  });
  t.after(() => engine.close());
  const run = async (sessionMode: ScriptScheduleConfig["escalation"]["sessionMode"] = "new_thread_per_incident") => {
    const cfg = await engine.upsert(makeScriptInput(dir, "", { id: "script.upstream",
      escalation: { kind: "bot", botId: "paseo-bots:ops", sessionMode, notifyDesktop: false } }));
    return engine.runNow(cfg.id);
  };
  return { run, save, ws, hooks, chats, chat, sent, archived, created, upstream, autonomy, engine };
}

test("upstream incident creates an original labeled chat with private runtime and sends the inspection", async t => {
  const f = await upstreamFixture(t);
  const { meta } = await f.run();
  assert.equal(meta.escalationStatus, "queued");
  const [created] = f.created;
  assert.deepEqual(created.labels, { "paseo-bots.bot": "ops" });
  assert.deepEqual(created.config, { provider: "codex/m", modeId: "ask", thinkingOptionId: "high",
    options: { service_tier: "fast" }, systemPrompt: "Ops persona" });
  assert.equal(meta.escalatedAgentId, created.agentId);
  assert.equal(meta.escalatedBotId, "paseo-bots:ops");
  assert.match(f.sent[0].prompt, /只读安全护栏/);
  assert.equal(f.sent[0].id, created.agentId);
  assert.deepEqual(f.archived, []);
});

test("upstream rollback archives only the fresh agent on partial creation, revoked binding, unsafe live mode or failed send", async t => {
  for (const failure of ["create", "revoke", "unsafe", "send", "timeout"]) {
    const f = await upstreamFixture(t, failure === "timeout" ? 150 : undefined);
    f.chats.set("existing", f.chat("existing"));
    const pending = createDeferred();
    f.hooks.onCreate = async agent => {
      if (failure === "create") throw new Error("lost reply");
      if (failure === "revoke") await f.upstream.update("ops");
      if (failure === "unsafe") agent.currentModeId = "unsafe";
      if (failure === "timeout") await pending.promise;
    };
    f.hooks.failSend = failure === "send";
    const { meta } = await f.run();
    pending.resolve();
    assert.notEqual(meta.escalationStatus, "queued", failure);
    assert.equal(f.created.length, 1);
    await waitForCondition(() => f.archived.length > 0);
    assert.deepEqual(f.archived, [f.created[0].agentId]);
    assert.equal(f.autonomy.hasAutomatedTurn(f.created[0].agentId), false);
    assert.equal(f.sent.length, failure === "send" ? 1 : 0);
    assert.ok(!(await f.engine.getSnapshotSlice()).scriptTasks["script.upstream"].escalationState.incidentAgentId);
  }
});

test("upstream fails closed before creation on workspace conflict, disabled binding and unsafe config", async t => {
  for (const reason of ["owner", "untagged", "binding", "mode", "archived"]) {
    const f = await upstreamFixture(t);
    if (reason === "owner") f.ws.metadata["paseo-bots.bot"] = "different";
    if (reason === "untagged") Reflect.deleteProperty(f.ws.metadata, "paseo-bots.bot");
    if (reason === "binding") await f.upstream.update("ops");
    if (reason === "mode") await f.save({ modeId: "unsafe" });
    if (reason === "archived") await f.save({ archived: true });
    assert.equal((await f.run()).meta.escalationStatus, "skipped_no_agent");
    assert.deepEqual([f.created, f.sent, f.archived], [[], [], []]);
  }
});

test("upstream reuse selects only the latest eligible live chat, and both modes mark the exact scheduled message", async t => {
  for (const mode of ["reuse_active_thread", "reuse_active", "new_thread_per_incident"] as const) {
    const f = await upstreamFixture(t);
    const bad: Partial<TestChat>[] = [
      { status: "closed" }, { archivedAt: "2026-12-10" }, { internal: true }, { parentAgentId: "other" },
      { labels: { "paseo-bots.bot": "ops", "paseo-bots.routine": "" } },
      { labels: { "paseo-bots.bot": "ops", "paseo-bots.helper": "" } },
      { labels: { "paseo-bots.bot": "other" } }, { currentModeId: "unsafe" },
      { currentModeId: "full-access" }, { workspaceId: "other" },
    ];
    bad.forEach((patch, i) => f.chats.set(String(i), { ...f.chat(String(i)), updatedAt: "2026-12-24", ...patch }));
    f.chats.set("old", f.chat("old"));
    f.chats.set("current", { ...f.chat("current"), updatedAt: "2026-12-10" });
    assert.equal((await f.run(mode)).meta.escalationStatus, "queued");
    const [sent] = f.sent;
    assert.equal(sent.id, mode === "new_thread_per_incident" ? f.created[0].agentId : "current");
    assert.equal(f.created.length, mode === "new_thread_per_incident" ? 1 : 0);
    const mark = f.autonomy.getAutomatedTurn(sent.id);
    assert.equal(mark?.kind, "schedule");
    assert.equal(mark?.botId, "paseo-bots:ops");
    assert.equal(mark?.messageId, sent.messageId);
    assert.deepEqual(f.archived, []);
  }
});

test("upstream reuse refuses unsafe configured and live modes and never rolls back existing chats", async t => {
  for (const failure of ["configured", "live", "send", "missing"]) {
    const f = await upstreamFixture(t);
    if (failure !== "missing") f.chats.set("old", { ...f.chat("old"), currentModeId: failure === "live" ? "unsafe" : "ask" });
    if (failure === "configured") await f.save({ modeId: "unsafe" });
    f.hooks.failSend = failure === "send";
    assert.equal((await f.run("reuse_active_thread")).meta.escalationStatus, failure === "send" ? "failed" : "skipped_no_agent");
    assert.equal(f.sent.length, failure === "send" ? 1 : 0);
    assert.deepEqual([f.archived, f.created], [[], []]);
  }
});

test("upstream committed timeout preserves an uncertain send and archives only on a late rejection", async t => {
  const f = await upstreamFixture(t, 250);
  const pending = createDeferred();
  f.hooks.onSend = () => pending.promise;
  f.hooks.failSend = true;
  const { meta } = await f.run();
  assert.equal(meta.escalationStatus, "sent");
  assert.deepEqual(f.archived, []);
  pending.resolve();
  await waitForCondition(() => f.archived.length > 0);
  assert.deepEqual(f.archived, [f.created[0].agentId]);
  assert.equal(f.autonomy.hasAutomatedTurn(f.created[0].agentId), false);
});
