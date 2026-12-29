import { backgroundPaseo } from "../background-paseo";
import { spawn } from "node:child_process";
import { constants } from "node:fs";
import { access, lstat } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import type { PluginHookContext, PluginServerContext } from "@getpaseo/plugin/server";
import { extractSessionId } from "../paseo-session";

export type UnreadThreadReceipt = {
  threadId: string;
  revision: string;
};

export type MarkThreadsReadResult = {
  marked: number;
  skipped: number;
  failed: number;
};

export type MarkThreadsReadOptions = {
  binary?: string;
  codexHome: string;
  timeoutMs?: number;
  signal?: AbortSignal;
};

export type CodexReadSyncOptions = {
  codexHome?: string;
  binary?: string;
  debounceMs?: number;
  timeoutMs?: number;
  maxCachedAgents?: number;
  readUnreadReceipts?: (dbPath: string, threadIds: readonly string[]) => Promise<UnreadThreadReceipt[]>;
  markThreadsRead?: (
    receipts: readonly UnreadThreadReceipt[],
    options: Required<Pick<MarkThreadsReadOptions, "codexHome" | "timeoutMs" | "signal">> & { binary?: string },
  ) => Promise<MarkThreadsReadResult>;
};

const CODEX_STATE_DB_NAME = "state_5.sqlite";
const CODEX_CLI_ORIGINATOR = "codex_cli_rs";
const HOMEBREW_CODEX_BINARY = "/opt/homebrew/bin/codex";
const DEFAULT_DEBOUNCE_MS = 1_500;
const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_CACHED_AGENTS = 2_000;
const SQLITE_IN_CHUNK_SIZE = 200;
const ENV_ALLOWLIST = ["HOME", "PATH", "TMPDIR", "LANG", "SystemRoot", "USERPROFILE"] as const;

type JsonRecord = Record<string, unknown>;

type RpcResponse = {
  id?: unknown;
  result?: unknown;
  error?: unknown;
};

type AgentSnapshotLike = {
  runtimeInfo?: { sessionId?: unknown } | null;
  persistence?: { sessionId?: unknown } | null;
};

function isRecord(value: unknown): value is JsonRecord {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function unrefTimer(timer: ReturnType<typeof setTimeout>): void {
  (timer as unknown as { unref?: () => void }).unref?.();
}

export function isCodexProvider(provider: string): boolean {
  return provider === "codex" || provider.startsWith("codex/");
}

export function resolveCodexHome(env: NodeJS.ProcessEnv = process.env): string {
  const configured = env.CODEX_HOME?.trim();
  return configured && configured.length > 0 ? configured : join(homedir(), ".codex");
}

function buildCodexEnv(codexHome: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { CODEX_HOME: codexHome };
  for (const key of ENV_ALLOWLIST) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  return env;
}

function sessionIdFromSnapshot(snapshot: AgentSnapshotLike | null | undefined): string | null {
  if (!snapshot) return null;
  return extractSessionId(snapshot.runtimeInfo?.sessionId ?? snapshot.persistence?.sessionId);
}

async function resolveCodexBinary(binary?: string): Promise<string> {
  if (binary) return binary;
  try {
    await access(HOMEBREW_CODEX_BINARY, constants.X_OK);
    return HOMEBREW_CODEX_BINARY;
  } catch {
    return "codex";
  }
}

export async function readUnreadCodexReceipts(
  dbPath: string,
  threadIds: readonly string[],
): Promise<UnreadThreadReceipt[]> {
  const uniqueIds = [...new Set(threadIds.map((id) => id.trim()).filter((id) => id.length > 0))];
  if (uniqueIds.length === 0 || typeof DatabaseSync !== "function") return [];

  try {
    const stats = await lstat(dbPath);
    if (!stats.isFile() || stats.isSymbolicLink()) return [];
  } catch {
    return [];
  }

  const receipts: UnreadThreadReceipt[] = [];
  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    for (let index = 0; index < uniqueIds.length; index += SQLITE_IN_CHUNK_SIZE) {
      const chunk = uniqueIds.slice(index, index + SQLITE_IN_CHUNK_SIZE);
      const placeholders = chunk.map(() => "?").join(", ");
      const statement = db.prepare(
        `SELECT r.thread_id AS threadId, r.revision AS revision
         FROM thread_read_receipts r
         INNER JOIN threads t ON t.id = r.thread_id
         WHERE r.thread_id IN (${placeholders})
           AND r.first_unread_turn IS NOT NULL
           AND t.originator = ?`,
      );
      const rows = statement.all(...chunk, CODEX_CLI_ORIGINATOR);
      for (const row of rows) {
        if (!isRecord(row)) continue;
        const threadId = row.threadId;
        const revision = row.revision;
        if (typeof threadId === "string" && threadId.length > 0 && typeof revision === "string" && revision.length > 0) {
          receipts.push({ threadId, revision });
        }
      }
    }
    return receipts;
  } catch {
    return [];
  } finally {
    try {
      db?.close();
    } catch {
      return receipts;
    }
  }
}

function parseReadState(result: unknown): { firstUnread: unknown; revision: string } | null {
  if (!isRecord(result) || !isRecord(result.readState)) return null;
  const revision = result.readState.revision;
  if (typeof revision !== "string" || revision.length === 0) return null;
  return {
    firstUnread: result.readState.firstUnread,
    revision,
  };
}

export async function markCodexThreadsRead(
  receipts: readonly UnreadThreadReceipt[],
  options: MarkThreadsReadOptions,
): Promise<MarkThreadsReadResult> {
  if (receipts.length === 0) return { marked: 0, skipped: 0, failed: 0 };
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const externalSignal = options.signal;
  if (externalSignal?.aborted) return { marked: 0, skipped: 0, failed: receipts.length };

  const executable = await resolveCodexBinary(options.binary);
  if (externalSignal?.aborted) return { marked: 0, skipped: 0, failed: receipts.length };

  const child = spawn(executable, ["app-server", "--listen", "stdio://"], {
    stdio: ["pipe", "pipe", "ignore"],
    env: buildCodexEnv(options.codexHome),
  });

  const pending = new Map<number, { resolve: (value: RpcResponse) => void; reject: (error: Error) => void }>();
  let nextId = 0;
  let closed = false;
  let closeError: Error | null = null;

  const failAll = (error: Error) => {
    if (closed) return;
    closed = true;
    closeError = error;
    for (const entry of pending.values()) entry.reject(error);
    pending.clear();
  };

  const terminateChild = () => {
    if (child.exitCode === null && child.signalCode === null && !child.killed) {
      child.kill("SIGKILL");
    }
  };

  const timeoutTimer = setTimeout(() => {
    failAll(new Error("Codex app-server read-state sync timed out"));
    terminateChild();
  }, timeoutMs);
  unrefTimer(timeoutTimer);

  const onAbort = () => {
    failAll(new Error("Codex app-server read-state sync aborted"));
    terminateChild();
  };
  externalSignal?.addEventListener("abort", onAbort, { once: true });

  const rl = createInterface({ input: child.stdout });
  rl.on("line", (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return;
    }
    if (!isRecord(parsed) || typeof parsed.id !== "number") return;
    const entry = pending.get(parsed.id);
    if (!entry) return;
    pending.delete(parsed.id);
    entry.resolve(parsed);
  });

  child.stdin.on("error", (error) => {
    failAll(error instanceof Error ? error : new Error("Codex app-server stdin error"));
  });
  child.once("error", (error) => {
    failAll(error);
  });
  child.once("close", (code, signal) => {
    failAll(new Error(`Codex app-server exited (${code ?? "null"}/${signal ?? "null"})`));
  });

  const request = (method: string, params: JsonRecord): Promise<RpcResponse> => {
    if (closed) return Promise.reject(closeError ?? new Error("Codex app-server closed"));
    nextId += 1;
    const id = nextId;
    return new Promise<RpcResponse>((resolve, reject) => {
      pending.set(id, { resolve, reject });
      child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });
  };

  const notify = (method: string, params: JsonRecord) => {
    if (closed) return;
    child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`);
  };

  let marked = 0;
  let skipped = 0;
  let failed = 0;
  let processed = 0;

  try {
    const initResponse = await request("initialize", {
      clientInfo: { name: "paseo-plus-read-sync", version: "0.1.0" },
      capabilities: { experimentalApi: true },
    });
    if (initResponse.error !== undefined) {
      return { marked: 0, skipped: 0, failed: receipts.length };
    }
    notify("initialized", {});

    for (const receipt of receipts) {
      processed += 1;
      const updateResponse = await request("thread/readState/update", {
        threadId: receipt.threadId,
        expectedRevision: receipt.revision,
        operation: { type: "read" },
      });
      if (updateResponse.error === undefined) {
        marked += 1;
        continue;
      }

      const readResponse = await request("thread/read", {
        threadId: receipt.threadId,
        includeTurns: false,
      });
      const readState = readResponse.error === undefined ? parseReadState(readResponse.result) : null;
      if (readState && readState.firstUnread === null) {
        skipped += 1;
        continue;
      }
      if (readState && readState.revision !== receipt.revision) {
        const retryResponse = await request("thread/readState/update", {
          threadId: receipt.threadId,
          expectedRevision: readState.revision,
          operation: { type: "read" },
        });
        if (retryResponse.error === undefined) {
          marked += 1;
        } else {
          failed += 1;
        }
      } else {
        failed += 1;
      }
    }

    return { marked, skipped, failed };
  } catch {
    const remaining = Math.max(0, receipts.length - (marked + skipped + failed));
    return {
      marked,
      skipped,
      failed: failed + remaining + (processed === 0 && remaining === 0 ? receipts.length : 0),
    };
  } finally {
    clearTimeout(timeoutTimer);
    externalSignal?.removeEventListener("abort", onAbort);
    rl.close();
    if (!child.stdin.destroyed) {
      child.stdin.end();
    }
    if (child.exitCode === null && child.signalCode === null) {
      const exitWait = new Promise<void>((resolve) => {
        const killTimer = setTimeout(() => {
          terminateChild();
          resolve();
        }, 1_000);
        unrefTimer(killTimer);
        child.once("exit", () => {
          clearTimeout(killTimer);
          resolve();
        });
      });
      await exitWait;
    }
  }
}

export function registerCodexReadSync(
  server: PluginServerContext,
  options: CodexReadSyncOptions = {},
): () => Promise<void> {
  const debounceMs = options.debounceMs ?? DEFAULT_DEBOUNCE_MS;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxCachedAgents = options.maxCachedAgents ?? DEFAULT_MAX_CACHED_AGENTS;
  const readUnread = options.readUnreadReceipts ?? readUnreadCodexReceipts;
  const markRead = options.markThreadsRead ?? markCodexThreadsRead;

  const agentThreads = new Map<string, string>();
  const pendingThreads = new Set<string>();
  const lookupTasks = new Set<Promise<void>>();
  let debounceTimer: ReturnType<typeof setTimeout> | null = null;
  let inflight: { controller: AbortController; promise: Promise<void> } | null = null;
  let disposed = false;

  const rememberThread = (agentId: string, threadId: string) => {
    if (disposed) return;
    agentThreads.delete(agentId);
    agentThreads.set(agentId, threadId);
    while (agentThreads.size > maxCachedAgents) {
      const oldestKey = agentThreads.keys().next().value;
      if (oldestKey === undefined) break;
      agentThreads.delete(oldestKey);
    }
  };

  const scheduleFlush = () => {
    if (disposed || inflight !== null || pendingThreads.size === 0) return;
    if (debounceTimer !== null) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      void runFlush();
    }, debounceMs);
    unrefTimer(debounceTimer);
  };

  const enqueueThread = (threadId: string) => {
    if (disposed || !threadId) return;
    pendingThreads.add(threadId);
    if (inflight === null) {
      scheduleFlush();
    }
  };

  const clearInflight = (controller: AbortController) => {
    if (inflight?.controller === controller) {
      inflight = null;
    }
  };

  const runFlush = async () => {
    if (disposed || inflight !== null || pendingThreads.size === 0) return;
    const batch = [...pendingThreads];
    pendingThreads.clear();
    const controller = new AbortController();
    const promise = (async () => {
      try {
        const codexHome = options.codexHome ?? resolveCodexHome();
        const dbPath = join(codexHome, CODEX_STATE_DB_NAME);
        const receipts = await readUnread(dbPath, batch);
        if (disposed || controller.signal.aborted || receipts.length === 0) return;
        await markRead(receipts, {
          binary: options.binary,
          codexHome,
          timeoutMs,
          signal: controller.signal,
        });
      } catch {
        return;
      } finally {
        clearInflight(controller);
        if (!disposed && pendingThreads.size > 0) {
          scheduleFlush();
        }
      }
    })();
    inflight = { controller, promise };
    await promise;
  };

  const resolveThreadId = async (
    agentId: string,
    paseo: PluginHookContext["paseo"],
    preferCache: boolean,
  ): Promise<string | null> => {
    if (preferCache) {
      const cached = agentThreads.get(agentId);
      if (cached) return cached;
    }

    try {
      const handle = paseo.agents.ref(agentId);
      const currentSnapshot = typeof handle.current === "function" ? handle.current() : null;
      const currentId = sessionIdFromSnapshot(currentSnapshot);
      if (currentId) {
        rememberThread(agentId, currentId);
        return currentId;
      }
      if (typeof handle.refresh === "function") {
        const refreshed = await handle.refresh();
        const refreshedId = sessionIdFromSnapshot(refreshed?.agent);
        if (refreshedId) {
          rememberThread(agentId, refreshedId);
          return refreshedId;
        }
      }
    } catch {
      return agentThreads.get(agentId) ?? null;
    }

    return agentThreads.get(agentId) ?? null;
  };

  const trackLookup = (task: Promise<void>) => {
    lookupTasks.add(task);
    void task.finally(() => {
      lookupTasks.delete(task);
    });
  };

  const handleLifecycle = (
    agentId: string,
    provider: string,
    context: PluginHookContext,
    mode: "cache-only" | "enqueue" | "enqueue-and-forget",
  ) => {
    if (disposed || !isCodexProvider(provider)) return;
    const task = (async () => {
      const threadId = await resolveThreadId(agentId, backgroundPaseo(server, context), mode === "enqueue-and-forget");
      if (threadId && mode !== "cache-only") {
        enqueueThread(threadId);
      }
      if (mode === "enqueue-and-forget") {
        agentThreads.delete(agentId);
      }
    })();
    trackLookup(task);
  };

  const removeHooks = [
    server.addHook("agent.create.after", async ({ agent }, context) => {
      handleLifecycle(agent.id, agent.provider, context, "cache-only");
    }),
    server.addHook("agent.turn.before", async ({ agent }, context) => {
      handleLifecycle(agent.id, agent.provider, context, "cache-only");
    }),
    server.addHook("agent.turn.after", async ({ agent }, context) => {
      handleLifecycle(agent.id, agent.provider, context, "enqueue");
    }),
    server.addHook("agent.archive.after", async ({ agent }, context) => {
      handleLifecycle(agent.id, agent.provider, context, "enqueue-and-forget");
    }),
    server.addHook("agent.close.after", async ({ agent }, context) => {
      handleLifecycle(agent.id, agent.provider, context, "enqueue-and-forget");
    }),
  ];

  return async () => {
    disposed = true;
    for (const removeHook of removeHooks) removeHook();
    if (debounceTimer !== null) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
    }
    pendingThreads.clear();
    agentThreads.clear();
    const active = inflight;
    if (active) {
      active.controller.abort();
      await Promise.allSettled([active.promise]);
    }
    if (lookupTasks.size > 0) {
      await Promise.allSettled([...lookupTasks]);
    }
  };
}
