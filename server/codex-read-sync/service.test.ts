import assert from "node:assert/strict";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, test } from "node:test";
import type { PluginHookContext, PluginServerContext } from "@getpaseo/plugin/server";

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
after(() => {
  loader.deregister();
});

const {
  isCodexProvider,
  markCodexThreadsRead,
  readUnreadCodexReceipts,
  registerCodexReadSync,
} = await import("./service");

function createStateDb(dbPath: string, rows: Array<{
  threadId: string;
  originator: string;
  archived?: number;
  firstUnreadTurn: string | null;
  revision: string;
}>) {
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE threads (
      id TEXT PRIMARY KEY NOT NULL,
      originator TEXT NOT NULL,
      archived INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE thread_read_receipts (
      thread_id TEXT PRIMARY KEY NOT NULL,
      first_unread_turn TEXT,
      revision TEXT NOT NULL,
      last_published_turn TEXT
    );
  `);
  const insertThread = db.prepare("INSERT INTO threads (id, originator, archived) VALUES (?, ?, ?)");
  const insertReceipt = db.prepare(
    "INSERT INTO thread_read_receipts (thread_id, first_unread_turn, revision) VALUES (?, ?, ?)",
  );
  for (const row of rows) {
    insertThread.run(row.threadId, row.originator, row.archived ?? 0);
    insertReceipt.run(row.threadId, row.firstUnreadTurn, row.revision);
  }
  db.close();
}

function createFakeServer() {
  const hooks = new Map<string, Array<(payload: unknown, ctx: PluginHookContext) => Promise<void>>>();
  const removed: string[] = [];
  const server = {
    addHook(name: string, handler: (payload: unknown, ctx: PluginHookContext) => Promise<void>) {
      const list = hooks.get(name) ?? [];
      list.push(handler);
      hooks.set(name, list);
      return () => {
        removed.push(name);
      };
    },
  } as unknown as PluginServerContext;

  const emit = async (name: string, payload: unknown, ctx: PluginHookContext) => {
    const list = hooks.get(name) ?? [];
    for (const handler of list) {
      await handler(payload, ctx);
    }
  };

  return { server, emit, removed };
}

function createFakeContext(agents: Record<string, {
  current?: { runtimeInfo?: { sessionId?: string }; persistence?: { sessionId?: string } } | null;
  refresh?: { agent: { runtimeInfo?: { sessionId?: string }; persistence?: { sessionId?: string } } } | null;
  refreshError?: Error;
}>): PluginHookContext {
  return {
    paseo: {
      agents: {
        ref(agentId: string) {
          const entry = agents[agentId];
          return {
            current() {
              return entry?.current ?? null;
            },
            async refresh() {
              if (entry?.refreshError) throw entry.refreshError;
              return entry?.refresh ?? null;
            },
          };
        },
      },
    },
  } as unknown as PluginHookContext;
}

async function waitFor(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) {
      throw new Error("Timed out waiting for condition");
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

async function createFakeCodexBinary(dir: string, scriptBody: string): Promise<string> {
  const scriptPath = join(dir, "fake-codex.mjs");
  const content = `#!/usr/bin/env node\n${scriptBody}\n`;
  await writeFile(scriptPath, content, "utf8");
  await chmod(scriptPath, 0o755);
  return scriptPath;
}

test("isCodexProvider matches codex and codex/* only", () => {
  assert.equal(isCodexProvider("codex"), true);
  assert.equal(isCodexProvider("codex/gpt-5.4"), true);
  assert.equal(isCodexProvider("antigravity"), false);
  assert.equal(isCodexProvider("codexbar"), false);
  assert.equal(isCodexProvider(""), false);
});

test("readUnreadCodexReceipts filters to unread codex_cli_rs rows and skips Desktop/read/missing", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "codex-read-sync-db-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  assert.deepEqual(await readUnreadCodexReceipts(join(dir, "missing.sqlite"), ["t1"]), []);

  const dbPath = join(dir, "state_5.sqlite");
  createStateDb(dbPath, [
    { threadId: "t-cli-unread", originator: "codex_cli_rs", firstUnreadTurn: "turn-1", revision: "rev-1" },
    { threadId: "t-cli-archived-unread", originator: "codex_cli_rs", archived: 1, firstUnreadTurn: "turn-2", revision: "rev-2" },
    { threadId: "t-cli-read", originator: "codex_cli_rs", firstUnreadTurn: null, revision: "rev-3" },
    { threadId: "t-desktop-unread", originator: "Codex Desktop", firstUnreadTurn: "turn-4", revision: "rev-4" },
  ]);

  const receipts = await readUnreadCodexReceipts(dbPath, [
    "t-cli-unread",
    "t-cli-unread",
    "t-cli-archived-unread",
    "t-cli-read",
    "t-desktop-unread",
    "t-unknown",
  ]);
  receipts.sort((a, b) => a.threadId.localeCompare(b.threadId));

  assert.deepEqual(receipts, [
    { threadId: "t-cli-archived-unread", revision: "rev-2" },
    { threadId: "t-cli-unread", revision: "rev-1" },
  ]);
});

test("markCodexThreadsRead handles success, revision conflict retry, already-read skip, and failure", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "codex-read-sync-rpc-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const binary = await createFakeCodexBinary(dir, `
    import { createInterface } from "node:readline";
    const rl = createInterface({ input: process.stdin });
    const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
    rl.on("line", (line) => {
      if (!line.trim()) return;
      const msg = JSON.parse(line);
      if (msg.method === "initialized") return;
      if (msg.method === "initialize") {
        if (!msg.params?.capabilities?.experimentalApi) {
          send({ jsonrpc: "2.0", id: msg.id, error: { code: -32600, message: "missing experimentalApi" } });
          return;
        }
        send({ jsonrpc: "2.0", id: msg.id, result: { userAgent: "fake" } });
        return;
      }
      if (msg.method === "thread/readState/update") {
        const { threadId, expectedRevision } = msg.params;
        send({ jsonrpc: "2.0", method: "thread/readState/changed", params: { threadId } });
        if (threadId === "ok" && expectedRevision === "r1") {
          send({ jsonrpc: "2.0", id: msg.id, result: { readState: { firstUnread: null, revision: "r2" } } });
        } else if (threadId === "retry-ok" && expectedRevision === "old") {
          send({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: "conflict" } });
        } else if (threadId === "retry-ok" && expectedRevision === "fresh") {
          send({ jsonrpc: "2.0", id: msg.id, result: { readState: { firstUnread: null, revision: "fresh2" } } });
        } else {
          send({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: "conflict" } });
        }
        return;
      }
      if (msg.method === "thread/read") {
        const { threadId } = msg.params;
        if (threadId === "retry-ok") {
          send({ jsonrpc: "2.0", id: msg.id, result: { readState: { firstUnread: { type: "turn", turnId: "t9" }, revision: "fresh" } } });
        } else if (threadId === "already-read") {
          send({ jsonrpc: "2.0", id: msg.id, result: { readState: { firstUnread: null, revision: "done" } } });
        } else {
          send({ jsonrpc: "2.0", id: msg.id, result: { readState: { firstUnread: { type: "turn", turnId: "t0" }, revision: "same" } } });
        }
      }
    });
  `);

  const result = await markCodexThreadsRead(
    [
      { threadId: "ok", revision: "r1" },
      { threadId: "retry-ok", revision: "old" },
      { threadId: "already-read", revision: "r0" },
      { threadId: "stuck", revision: "same" },
    ],
    { binary, codexHome: dir, timeoutMs: 5_000 },
  );

  assert.deepEqual(result, { marked: 2, skipped: 1, failed: 1 });
});

test("markCodexThreadsRead fails cleanly when binary is missing or times out", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "codex-read-sync-err-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const missing = await markCodexThreadsRead(
    [{ threadId: "t1", revision: "r1" }],
    { binary: join(dir, "does-not-exist"), codexHome: dir, timeoutMs: 1_000 },
  );
  assert.deepEqual(missing, { marked: 0, skipped: 0, failed: 1 });

  const slowBinary = await createFakeCodexBinary(dir, `setTimeout(() => {}, 60_000);`);
  const timedOut = await markCodexThreadsRead(
    [{ threadId: "t1", revision: "r1" }, { threadId: "t2", revision: "r2" }],
    { binary: slowBinary, codexHome: dir, timeoutMs: 80 },
  );
  assert.deepEqual(timedOut, { marked: 0, skipped: 0, failed: 2 });
});

test("registerCodexReadSync debounces, ignores non-codex, skips RPC when none unread, and uses cache on archive", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "codex-read-sync-svc-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const dbPath = join(dir, "state_5.sqlite");
  createStateDb(dbPath, [
    { threadId: "thread-a", originator: "codex_cli_rs", firstUnreadTurn: "u1", revision: "r1" },
    { threadId: "thread-b", originator: "codex_cli_rs", firstUnreadTurn: null, revision: "r2" },
    { threadId: "thread-desktop", originator: "Codex Desktop", firstUnreadTurn: "u3", revision: "r3" },
    { threadId: "thread-archived", originator: "codex_cli_rs", archived: 1, firstUnreadTurn: "u4", revision: "r4" },
  ]);

  const { server, emit, removed } = createFakeServer();
  const markCalls: Array<Array<{ threadId: string; revision: string }>> = [];
  const cleanup = registerCodexReadSync(server, {
    codexHome: dir,
    debounceMs: 25,
    markThreadsRead: async (receipts) => {
      markCalls.push(receipts.map((r) => ({ ...r })));
      return { marked: receipts.length, skipped: 0, failed: 0 };
    },
  });

  const ctx = createFakeContext({
    "agent-a": { current: { runtimeInfo: { sessionId: "thread-a" } } },
    "agent-b": { current: null, refresh: { agent: { persistence: { sessionId: "thread-b" } } } },
    "agent-desktop": { current: { runtimeInfo: { sessionId: "thread-desktop" } } },
    "agent-agy": { current: { runtimeInfo: { sessionId: "thread-a" } } },
    "agent-arch": { current: { runtimeInfo: { sessionId: "thread-archived" } } },
  });

  await emit("agent.turn.before", { agent: { id: "agent-arch", provider: "codex" }, turnId: null }, ctx);
  await emit("agent.turn.after", { agent: { id: "agent-agy", provider: "antigravity" }, turnId: "1", outcome: { kind: "completed" } }, ctx);
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(markCalls.length, 0);

  await emit("agent.turn.after", { agent: { id: "agent-b", provider: "codex" }, turnId: "1", outcome: { kind: "completed" } }, ctx);
  await emit("agent.turn.after", { agent: { id: "agent-desktop", provider: "codex" }, turnId: "1", outcome: { kind: "completed" } }, ctx);
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(markCalls.length, 0);

  await emit("agent.turn.after", { agent: { id: "agent-a", provider: "codex/gpt-5.4" }, turnId: "1", outcome: { kind: "completed" } }, ctx);
  await emit("agent.turn.after", { agent: { id: "agent-a", provider: "codex/gpt-5.4" }, turnId: "2", outcome: { kind: "completed" } }, ctx);
  await waitFor(() => markCalls.length === 1);
  assert.deepEqual(markCalls[0], [{ threadId: "thread-a", revision: "r1" }]);

  const ctxGone = createFakeContext({
    "agent-arch": { current: null, refreshError: new Error("agent archived") },
  });
  await emit("agent.archive.after", { agent: { id: "agent-arch", provider: "codex" }, archivedAt: "2026-12-18T00:00:00Z" }, ctxGone);
  await waitFor(() => markCalls.length === 2);
  assert.deepEqual(markCalls[1], [{ threadId: "thread-archived", revision: "r4" }]);

  await cleanup();
  assert.equal(removed.length, 5);
});

test("registerCodexReadSync aborts inflight sync on cleanup and skips pending timer", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "codex-read-sync-abort-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const { server, emit } = createFakeServer();
  let aborted = false;
  let started = false;
  const cleanup = registerCodexReadSync(server, {
    codexHome: dir,
    debounceMs: 10,
    readUnreadReceipts: async () => [{ threadId: "t1", revision: "r1" }],
    markThreadsRead: async (_receipts, opts) => {
      started = true;
      await new Promise<void>((resolve) => {
        if (opts.signal.aborted) {
          aborted = true;
          resolve();
          return;
        }
        opts.signal.addEventListener("abort", () => {
          aborted = true;
          resolve();
        }, { once: true });
      });
      return { marked: 0, skipped: 0, failed: 1 };
    },
  });

  const ctx = createFakeContext({
    "agent-1": { current: { runtimeInfo: { sessionId: "t1" } } },
  });
  await emit("agent.turn.after", { agent: { id: "agent-1", provider: "codex" }, turnId: "1", outcome: { kind: "completed" } }, ctx);
  await waitFor(() => started);

  await cleanup();
  assert.equal(aborted, true);
});
