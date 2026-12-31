import assert from "node:assert/strict";
import { appendFile, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { brotliCompressSync } from "node:zlib";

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

const { createTokenStatsService } = await import("./service");
const { TokenLogIngester } = await import("./parsers");
const { TokenStatsStore } = await import("./store");
test.after(() => loader.deregister());

type PaseoApi = Parameters<ReturnType<typeof createTokenStatsService>["read"]>[1];
type AgentPage = Pick<Awaited<ReturnType<PaseoApi["agents"]["list"]>>, "entries">;
type ScanOptions = Parameters<InstanceType<typeof TokenLogIngester>["scanStep"]>[0];
const turn = () => new Promise<void>((resolve) => setImmediate(resolve));
const query = { range: "7d", utcOffsetMinutes: 0 } as const;

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

function host(list: () => Promise<AgentPage> = async () => ({ entries: [] })): PaseoApi {
  return { projects: { list: async () => ({ projects: [] }) }, agents: { list } } as unknown as PaseoApi;
}

function logRow(stepIndex: number, output: number): string {
  return JSON.stringify({
    type: "PLANNER_RESPONSE",
    status: "DONE",
    created_at: new Date().toISOString(),
    step_index: stepIndex,
    model: "gemini",
    output_tokens: output,
  }) + "\n";
}

async function fixture(t: TestContext, incompleteBackfill = false) {
  const root = await mkdtemp(join(await realpath(tmpdir()), "paseo-token-service-"));
  const filePath = join(root, "token-stats.json");
  const brain = join(root, "brain");
  const transcript = join(brain, "session-1", ".system_generated", "logs", "transcript.jsonl");
  await mkdir(dirname(transcript), { recursive: true });
  await writeFile(transcript, logRow(0, 12));
  const store = new TokenStatsStore();
  const ingester = new TokenLogIngester({ roots: [{ source: "antigravity", path: brain, archived: false }] });
  const scanStep = ingester.scanStep.bind(ingester);
  const scan = t.mock.method(ingester, "scanStep", async (options: ScanOptions) => {
    const result = await scanStep(options);
    if (incompleteBackfill) result.backfill.status = "scanning";
    return result;
  });
  const service = createTokenStatsService({ filePath, store, ingester });
  t.after(async () => {
    await service.close();
    await rm(root, { recursive: true, force: true });
  });
  const paseo = host();
  assert.equal((await service.read(query, paseo)).totals.output, 12);
  return { root, filePath, transcript, store, scan, scanStep, service, paseo };
}

test("directory refresh releases the RPC at two seconds and publishes its result in the background", async (t) => {
  const { service, scan } = await fixture(t);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const listing = deferred<AgentPage>();
  const started = deferred<void>();
  const list = t.mock.fn(() => {
    started.resolve();
    return listing.promise;
  });
  const paseo = host(list);
  let returned = false;
  const read = service.read({ ...query, forceRefresh: true }, paseo).then((snapshot) => {
    returned = true;
    return snapshot;
  });
  await started.promise;
  t.mock.timers.tick(1_999);
  await turn();
  assert.equal(returned, false);
  t.mock.timers.tick(1);
  assert.equal((await read).sessions[0]?.agentId, null);
  assert.equal(scan.mock.callCount(), 2);

  listing.resolve({
    entries: [{
      agent: {
        id: "agent-1", provider: "antigravity", cwd: "/checkout/Example",
        runtimeInfo: { sessionId: "session-1" },
      },
    }] as AgentPage["entries"],
  });
  await turn();
  const refreshed = await service.read(query, paseo);
  assert.equal(refreshed.sessions[0]?.agentId, "agent-1");
  assert.equal(refreshed.sessions[0]?.project, "Example");
  assert.equal(list.mock.callCount(), 1);
});

test("slow incremental scans release concurrent RPCs at 2.5 seconds and persist their result", async (t) => {
  const { filePath, transcript, store, scan, scanStep, service, paseo } = await fixture(t);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const save = t.mock.method(store, "saveToFile");
  const started = deferred<void>();
  const gate = deferred<void>();
  scan.mock.mockImplementationOnce(async (options: ScanOptions) => {
    started.resolve();
    await gate.promise;
    return scanStep(options);
  });
  await appendFile(transcript, logRow(1, 17));

  try {
    let returned = 0;
    const reads = [1, 2].map(() => service.read({ ...query, forceRefresh: true }, paseo).then((snapshot) => {
      returned++;
      return snapshot;
    }));
    await started.promise;
    await turn();
    t.mock.timers.tick(2_499);
    await turn();
    assert.equal(returned, 0);
    t.mock.timers.tick(1);
    const snapshots = await Promise.all(reads);
    assert.deepEqual(snapshots.map((snapshot) => snapshot.totals.output), [12, 12]);
    assert.equal(scan.mock.callCount(), 2);
  } finally {
    gate.resolve();
  }

  await scan.mock.calls[1]?.result;
  await turn();
  assert.equal((await service.read(query, paseo)).totals.output, 29);
  t.mock.timers.tick(89_999);
  assert.equal(save.mock.callCount(), 0);
  t.mock.timers.tick(1);
  assert.equal(save.mock.callCount(), 1);
  await save.mock.calls[0]?.result;
  const restored = new TokenStatsStore();
  assert.ok(await restored.loadFromFile(filePath));
  assert.equal(restored.buildSnapshot(query).totals.output, 29);
});

test("notifyActivity coalesces a burst and adds new transcript calls without an RPC scan", async (t) => {
  const { transcript, store, scan, service, paseo } = await fixture(t);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  await appendFile(transcript, logRow(1, 31));
  service.notifyActivity();
  service.notifyActivity();
  t.mock.timers.tick(3_999);
  await turn();
  assert.equal(scan.mock.callCount(), 1);
  assert.equal(store.buildSnapshot(query).totals.output, 12);
  t.mock.timers.tick(1);
  await turn();

  assert.equal(scan.mock.callCount(), 2);
  const activityScan = scan.mock.calls[1]!;
  assert.deepEqual(activityScan.arguments[0], { maxFilesPerBatch: 16, maxBytesPerBatch: 4 * 1024 * 1024, hotOnly: true });
  await activityScan.result;
  await turn();
  assert.equal(store.buildSnapshot(query).totals.output, 43);
  assert.equal((await service.read(query, paseo)).totals.output, 43);
  assert.equal(scan.mock.callCount(), 2);
});

test("close clears pending timers, releases a waiting RPC and atomically saves ledger plus cursor", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const setTimer = t.mock.method(globalThis, "setTimeout");
  const clearTimer = t.mock.method(globalThis, "clearTimeout");
  const { root, filePath, transcript, scan, service } = await fixture(t, true);
  service.notifyActivity();
  const listing = deferred<AgentPage>();
  const started = deferred<void>();
  const read = service.read({ ...query, forceRefresh: true }, host(() => {
    started.resolve();
    return listing.promise;
  }));
  await started.promise;

  const close = service.close();
  assert.equal(service.close(), close);
  await close;
  assert.equal((await read).totals.output, 12);
  listing.resolve({ entries: [] });
  for (const delay of [250, 4_000, 2_000, 90_000]) {
    const pending = setTimer.mock.calls.findLast((call) => call.arguments[1] === delay);
    assert.ok(pending, `expected a timer for ${delay}ms`);
    assert.ok(clearTimer.mock.calls.some((call) => call.arguments[0] === pending.result),
      `expected close to clear the ${delay}ms timer`);
  }
  t.mock.timers.tick(50_000);
  await turn();
  assert.equal(scan.mock.callCount(), 1);
  assert.deepEqual((await readdir(root)).sort(), ["brain", "token-stats.json"]);

  const restored = new TokenStatsStore();
  const cursor = await restored.loadFromFile(filePath);
  assert.ok(cursor);
  assert.equal(restored.buildSnapshot(query).totals.output, 12);
  const ingester = new TokenLogIngester({ roots: [{ source: "antigravity", path: join(root, "brain"), archived: false }] });
  ingester.importState(cursor);
  await appendFile(transcript, logRow(1, 22));
  assert.deepEqual((await ingester.scanStep()).calls.map((call) => call.output), [22]);
});

test("directory sync maps custom project names and paginated workspace entries via current SDK shape", async (t) => {
  const { service } = await fixture(t);
  const wsCalls: unknown[] = [];
  const paseo = {
    projects: {
      list: async () => ({
        projects: [
          {
            projectId: "proj-1",
            projectDisplayName: "Fallback Repo",
            projectCustomName: "Custom Display",
            projectRootPath: "/repos/example",
            projectKind: "git",
          },
        ],
      }),
    },
    workspaces: {
      list: async (opts: unknown) => {
        wsCalls.push(opts);
        if (wsCalls.length === 1) {
          return {
            entries: [
              {
                id: "ws-other",
                projectId: "proj-other",
                projectDisplayName: "Other",
                projectRootPath: "/repos/other",
                workspaceDirectory: "/repos/other",
                name: "other",
              },
            ],
            pageInfo: { hasMore: true, nextCursor: "page-2" },
          };
        }
        return {
          entries: [
            {
              id: "ws-1",
              projectId: "proj-1",
              projectDisplayName: "Fallback Repo",
              projectCustomName: "Custom Display",
              projectRootPath: "/repos/example",
              workspaceDirectory: "/worktrees/ws-1",
              name: "ws-1",
            },
          ],
          pageInfo: { hasMore: false, nextCursor: null },
        };
      },
    },
    agents: {
      list: async () => ({
        entries: [
          {
            agent: {
              id: "agent-ws",
              provider: "antigravity",
              workspaceId: "ws-1",
              cwd: "/worktrees/ws-1",
              runtimeInfo: { sessionId: "session-1" },
            },
          },
        ],
        pageInfo: { hasMore: false, nextCursor: null },
      }),
    },
  } as unknown as PaseoApi;

  const refreshed = await service.read({ ...query, forceRefresh: true }, paseo);
  assert.equal(wsCalls.length, 2);
  assert.equal(refreshed.sessions[0]?.agentId, "agent-ws");
  assert.equal(refreshed.sessions[0]?.project, "Custom Display");
});

test("service rolls up /swarm worker tokens into the coordinator session and project across persisted restarts", async (t) => {
  const root = await mkdtemp(join(await realpath(tmpdir()), "paseo-token-swarm-service-"));
  const filePath = join(root, "token-stats.json");
  const brain = join(root, "brain");
  const coordId = "4aeab8fd-872a-4ef7-9cc4-9830baf6a415";
  const workerId = "b9b36d7e-4c97-4929-849b-be7ac880c3d0";

  const coordLog = join(brain, coordId, ".system_generated", "logs", "transcript.jsonl");
  const workerLog = join(brain, workerId, ".system_generated", "logs", "transcript.jsonl");
  await mkdir(dirname(coordLog), { recursive: true });
  await mkdir(dirname(workerLog), { recursive: true });
  await writeFile(coordLog, [
    JSON.stringify({ step_index: 0, type: "USER_INPUT", status: "DONE", created_at: new Date().toISOString(), content: "/swarm go" }),
    logRow(1, 100).trim(),
  ].join("\n") + "\n");
  await writeFile(workerLog, [
    JSON.stringify({ step_index: 0, type: "SYSTEM_MESSAGE", status: "DONE", created_at: new Date().toISOString(), content: "sender=system [swarm] #1" }),
    JSON.stringify({ step_index: 1, type: "SYSTEM_MESSAGE", status: "DONE", created_at: new Date().toISOString(), content: `sender=${coordId} assignment` }),
    logRow(2, 400).trim(),
  ].join("\n") + "\n");

  const paseo = host(async () => ({
    entries: [{
      agent: {
        id: "agent-coord",
        provider: "antigravity",
        title: "Swarm Main",
        cwd: "/repos/paseo-plus",
        runtimeInfo: { sessionId: coordId },
      },
    }] as AgentPage["entries"],
  }));

  const service1 = createTokenStatsService({
    filePath,
    store: new TokenStatsStore(),
    ingester: new TokenLogIngester({ roots: [{ source: "antigravity", path: brain, archived: false }] }),
  });
  let service2: ReturnType<typeof createTokenStatsService> | null = null;
  t.after(async () => {
    await service1.close();
    if (service2) await service2.close();
    await rm(root, { recursive: true, force: true });
  });

  const snap1 = await service1.read({ ...query, forceRefresh: true }, paseo);
  assert.equal(snap1.paseoShare, 1);
  assert.equal(snap1.sessions.length, 1);
  assert.equal(snap1.sessions[0]?.sessionId, coordId);
  assert.equal(snap1.sessions[0]?.output, 500);
  assert.equal(snap1.sessions[0]?.subagentCalls, 1);
  assert.equal(snap1.projects.length, 1);
  assert.equal(snap1.projects[0]?.label, "paseo-plus");
  await service1.close();

  // Reload in a fresh service instance to verify persistence + parentLinks round-trip.
  service2 = createTokenStatsService({
    filePath,
    store: new TokenStatsStore(),
    ingester: new TokenLogIngester({ roots: [{ source: "antigravity", path: brain, archived: false }] }),
  });
  const snap2 = await service2.read({ ...query, forceRefresh: true }, paseo);
  assert.equal(snap2.paseoShare, 1);
  assert.equal(snap2.sessions.length, 1);
  assert.equal(snap2.sessions[0]?.output, 500);
  assert.equal(snap2.sessions[0]?.subagentCalls, 1);
  await service2.close();
  service2 = null;
});

test("service rebuilds the prior ledger once and retains high speeds across restarts without inflating usage", async (t) => {
  const root = await mkdtemp(join(await realpath(tmpdir()), "paseo-token-schema-rebuild-"));
  const filePath = join(root, "token-stats.json");
  const brain = join(root, "brain");
  const transcript = join(brain, "session-1", ".system_generated", "logs", "transcript.jsonl");
  await mkdir(dirname(transcript), { recursive: true });
  await writeFile(transcript, logRow(0, 120));

  const now = Date.now();
  const priorPayload = {
    version: 1,
    dimensions: [{ source: "antigravity", sessionId: "session-1", parentSessionId: null, model: "gemini", project: "p", subagent: false }],
    calls: [
      ["agy:session-1:0", now - 1_000, 0, 2, 0, 0, 0, 240, 0, 0, 0],
    ],
    hourlyRollups: [],
    foldedKeys: [],
    timings: [
      { source: "antigravity", sessionId: "session-1", agentId: null, model: "gemini", at: now - 2_000, decodeMs: 1_000, output: 120 },
      { source: "antigravity", sessionId: "session-1", agentId: null, model: "gemini", at: now - 1_500, decodeMs: 1_635, output: 3_031 },
      { source: "antigravity", sessionId: "session-1", agentId: null, model: "gemini", at: now - 1_000, decodeMs: 99, output: 500 },
    ],
    archivedCalls: [],
    archive: { counts: { calls: 0, input: 0, cacheWrite: 0, cacheRead: 0, output: 0, reasoning: 0, genMs: 0, genOutput: 0 }, earliestAt: null, latestAt: null },
    coverage: { earliestAt: null, latestAt: null, backfill: { status: "complete", files: 1, filesDone: 1, bytes: 999, bytesDone: 999 }, roots: [] },
    ingesterState: { version: 1, files: [{ source: "antigravity", path: transcript, fileId: "stale", size: 999, mtimeMs: now, offset: 999, parserState: { source: "antigravity", sessionId: "session-1", parentSessionId: null, cwd: "", model: null, inputAt: null, lastTotal: null, pendingRecord: false, open: null, openInputAt: null }, partial: null }], claudeCalls: [] },
  };
  await writeFile(filePath, JSON.stringify({
    version: 1,
    encoding: "br+base64",
    data: brotliCompressSync(JSON.stringify(priorPayload)).toString("base64"),
  }));

  const service = createTokenStatsService({
    filePath,
    store: new TokenStatsStore(),
    ingester: new TokenLogIngester({ roots: [{ source: "antigravity", path: brain, archived: false }] }),
  });
  let service2: ReturnType<typeof createTokenStatsService> | null = null;
  t.after(async () => {
    await service.close();
    if (service2) await service2.close();
    await rm(root, { recursive: true, force: true });
  });

  const snap = await service.read({ ...query, forceRefresh: true }, host());
  assert.equal(snap.totals.calls, 1);
  assert.equal(snap.totals.output, 120);
  assert.equal(snap.records.fastest?.tps, 1_853.8);
  assert.equal(snap.speed.p50, 986.9);
  await service.close();

  const saved = JSON.parse(await readFile(filePath, "utf8")) as { version: number };
  assert.equal(saved.version, 2);

  // Second startup loads the upgraded ledger cleanly without rebuilding.
  const ingester2 = new TokenLogIngester({ roots: [{ source: "antigravity", path: brain, archived: false }] });
  const scan2 = t.mock.method(ingester2, "scanStep");
  service2 = createTokenStatsService({ filePath, store: new TokenStatsStore(), ingester: ingester2 });
  const snap2 = await service2.read({ ...query, forceRefresh: true }, host());
  assert.equal(snap2.totals.output, 120);
  assert.deepEqual(snap2.records.fastest, snap.records.fastest);
  assert.deepEqual(snap2.speed, snap.speed);
  assert.equal(scan2.mock.calls[0] !== undefined, true);
  await service2.close();
  service2 = null;
});

test("warm automatic reads return cached totals after 200ms and finish scanning in background", async t => {
  const { transcript, scan, scanStep, service, paseo } = await fixture(t);
  await appendFile(transcript, logRow(1, 17));
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
  t.mock.timers.tick(3100);
  const started = deferred<void>();
  const gate = deferred<void>();
  scan.mock.mockImplementationOnce(async (options: ScanOptions) => {
    started.resolve();
    await gate.promise;
    return scanStep(options);
  });
  try {
    const read = service.read(query, paseo);
    await started.promise;
    await turn();
    t.mock.timers.tick(200);
    assert.equal((await read).totals.output, 12);
  } finally {
    gate.resolve();
  }
  await scan.mock.calls[1]?.result;
  await turn();
  assert.equal((await service.read(query, paseo)).totals.output, 29);
});
