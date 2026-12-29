import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { setImmediate, setTimeout as delay } from "node:timers/promises";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { registerLocalTs } from "../test-support/local-ts.mjs";

const loader = registerLocalTs();
const { registerCodexReadSync } = await import("./codex-read-sync/service");
const { registerInsights } = await import("./insights/service");
const { registerLiveSpeed } = await import("./live-speed/collector");
const { registerObservatoryStats } = await import("./observatory-stats/service");
const { registerQuota } = await import("./quota/service");
const { registerSidebarPending } = await import("./sidebar-pending/feature");
const { registerTokenStats } = await import("./token-stats/service");
const { registerSupervisorWorkspaces } = await import("./worktrees/supervisor");
const { supervisorSchema } = await import("../shared/supervisor-workspaces");
loader.deregister();

const paths = ["HOME", "PASEO_PLUS_DATA_DIR", "PASEO_HOME", "CODEX_HOME", "ANTIGRAVITY_HOME",
  "PI_CODING_AGENT_SESSION_DIR", "CLAUDE_CONFIG_DIR", "OPENCODE_DATA_DIR"];
const original = new Map(paths.map(key => [key, process.env[key]]));
let root: string;
before(async () => {
  root = await mkdtemp(join(tmpdir(), "background-paseo-"));
  for (const key of paths) process.env[key] = root;
});
after(async () => {
  for (const [key, value] of original) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  if (root) await rm(root, { recursive: true, force: true });
});

type Handler = (input: unknown, context: unknown) => unknown;
function harness(paseo: object) {
  const handlers = new Map<string, Handler>();
  const server = {
    paseo,
    addHook(name: string, fn: Handler) {
      handlers.set(name, fn);
      return () => handlers.delete(name);
    },
    handle(contract: { name: string }, fn: Handler) { handlers.set(contract.name, fn); },
    registerSettings: () => ({
      read: async () => ({ status: "ready", values: supervisorSchema.parse({}), revision: "1" }),
      subscribe: () => () => {},
    }),
  } as unknown as PluginServerContext;
  function call(name: string, input: object, caller: object = {}) {
    const { proxy, revoke } = Proxy.revocable(caller, {});
    const result = handlers.get(name)!(input, {
      paseo: proxy, signal: new AbortController().signal, push: async () => {},
    });
    if (result instanceof Promise) return result.finally(revoke);
    revoke();
    return result;
  }
  return { server, call };
}

async function until(done: () => boolean) {
  const deadline = performance.now() + 2000;
  while (!done() && performance.now() < deadline) await delay(5);
  assert.ok(done());
}

const agent = { id: "agent", provider: "codex", workspaceId: "workspace", cwd: "/example", status: "idle" };
const turn = { agent, turnId: "turn", outcome: { kind: "completed" } };

test("Codex lookup can finish after the hook and enqueue the server's thread", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const batches: string[][] = [];
  const { server, call } = harness({ agents: { ref: () => ({ refresh: async () => {
    await setImmediate();
    return { agent: { runtimeInfo: { sessionId: "thread" } } };
  } }) } });
  t.after(registerCodexReadSync(server, {
    debounceMs: 1,
    readUnreadReceipts: async (_, ids) => { batches.push([...ids]); return []; },
  }));
  await call("agent.turn.after", turn);
  await setImmediate();
  t.mock.timers.tick(1);
  assert.deepEqual(batches, [["thread"]]);
});

test("quota samples use the caller for immediate reads and the server after return", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
  const samples: string[] = [];
  const api = (source: string) => ({ providers: { listUsage: async () => {
    samples.push(source);
    return { providers: [] };
  } } });
  const { server, call } = harness(api("server"));
  t.after(registerQuota(server));
  await call("livespeed.quota.get", {}, api("caller"));
  t.mock.timers.tick(600_000);
  assert.deepEqual(samples, ["caller", "server"]);
});

test("sidebar backfill continues after the caller-specific host lookup", async t => {
  let reads = 0;
  let resume!: () => void;
  const gate = new Promise<void>(resolve => { resume = resolve; });
  const { server, call } = harness({ agents: {
    list: async () => { await gate; return { entries: [{ agent }], pageInfo: {} }; },
    ref: () => ({ timeline: { refetch: async () => { reads++; return { entries: [] }; } } }),
  } });
  t.after(registerSidebarPending(server, () => false));
  const snapshot = await call("sidebar.pending.read", {}, { hosts: { list: async () => ({ self: { serverId: "caller" } }) } });
  assert.deepEqual(snapshot, { hostId: "caller", decisions: [] });
  resume();
  await setImmediate();
  assert.equal(reads, 1);
});

test("live speed attaches a persistent feed and releases it once", async () => {
  const calls: string[] = [];
  const { server, call } = harness({ agents: {
    list: async () => ({ entries: [], subscription: { release: async () => calls.push("release") } }),
    subscribe: () => { calls.push("subscribe"); return () => calls.push("stop"); },
  } });
  const close = registerLiveSpeed(server);
  try {
    call("livespeed.summary", {});
    await setImmediate();
  } finally { await close(); }
  assert.deepEqual(calls, ["subscribe", "stop", "release"]);
});

test("worktree watch survives hook disposal and releases the subscription", async () => {
  let watching = false;
  let releases = 0;
  const { server, call } = harness({ workspaces: { list: async () => ({
    entries: [], pageInfo: {}, subscription: {
      subscribe: () => { watching = true; return () => { watching = false; }; },
      release: async () => { releases++; },
    },
  }) } });
  const close = registerSupervisorWorkspaces(server, async () => false);
  try {
    await call("agent.turn.after", turn);
    await until(() => watching);
  } finally { await close(); }
  assert.equal(watching, false);
  assert.equal(releases, 1);
});

test("observatory collects turn content after the recording promise resolves", async t => {
  const reads: string[] = [];
  const { server, call } = harness({ agents: { ref: (id: string) => ({
    timeline: { refetch: async () => { reads.push(id); return { entries: [] }; } },
  }) } });
  t.after(registerObservatoryStats(server));
  await call("agent.turn.before", turn);
  await call("agent.turn.after", turn);
  await until(() => reads.length > 0);
  assert.deepEqual(reads, [agent.id]);
});

test("queued insights read their source on the server after the start RPC", async t => {
  const reads: string[] = [];
  const { server, call } = harness({ agents: { ref: (id: string) => ({
    refresh: async () => { reads.push(id); return null; },
  }) } });
  t.after(registerInsights(server));
  assert.deepEqual(await call("insights.change", { op: "start", source: agent.id, engine: { kind: "auto" } }), {});
  await until(() => reads.length > 0);
  assert.deepEqual(reads, [agent.id]);
});

test("token directory sync continues paging beyond the RPC time budget", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let resume!: () => void;
  const gate = new Promise<void>(resolve => { resume = resolve; });
  let pages = 0;
  const { server, call } = harness({ agents: { list: async () => {
    if (++pages === 1) {
      await gate;
      return { entries: [], pageInfo: { hasMore: true, nextCursor: "next" } };
    }
    return { entries: [] };
  } } });
  const service = registerTokenStats(server);
  t.after(() => service.close());
  const read = call("livespeed.tokens.get", { range: "7d", utcOffsetMinutes: 0 });
  await until(() => pages === 1);
  t.mock.timers.tick(2000);
  await read;
  resume();
  await setImmediate();
  assert.equal(pages, 2);
});
