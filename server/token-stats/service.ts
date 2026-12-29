import { backgroundPaseo } from "../background-paseo";
import { readdir, readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import type { RpcInput } from "@getpaseo/plugin";
import type { PluginHandlerContext, PluginServerContext } from "@getpaseo/plugin/server";
import { readTokenStatsRpc } from "../../shared/token-stats";
import { pluginDataFile } from "../data-dir";
import { extractSessionId } from "../paseo-session";
import { discoverTokenLogRoots, TokenLogIngester } from "./parsers";
import {
  TokenStatsStore,
  type DirectoryAgentEntry,
  type DirectoryPreviousSession,
  type LiveTimingEntry,
} from "./store";

type PaseoApi = PluginHandlerContext["paseo"];

const STATE_FILE = "token-stats.json";
const BACKFILL_STEP_DELAY_MS = 250;
const DIRECTORY_CACHE_MS = 30_000;
const PERSIST_DEBOUNCE_MS = 90_000;
const ACTIVE_SCAN_MIN_INTERVAL_MS = 3_000;
const WARM_READ_BUDGET_MS = 200;
const DIRECTORY_TIMEOUT_MS = 2_000;
const INCREMENTAL_SCAN_TIMEOUT_MS = 2_500;
const ACTIVITY_DEBOUNCE_MS = 4_000;
const FULL_SCAN_INTERVAL_MS = 20 * 60_000;

function projectNameFromPath(path: string | null | undefined): string | null {
  if (!path) return null;
  const cleaned = path.replace(/\\/g, "/").replace(/\/+$/, "");
  const name = basename(cleaned);
  return name || null;
}

function extractPreviousSessions(raw: unknown, fallbackProvider: string): DirectoryPreviousSession[] {
  if (!Array.isArray(raw)) return [];
  const out: DirectoryPreviousSession[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const rec = item as {
      provider?: unknown;
      sessionId?: unknown;
      metadata?: { model?: unknown };
    };
    const sid = extractSessionId(rec.sessionId);
    if (!sid) continue;
    const provider = typeof rec.provider === "string" && rec.provider.trim() ? rec.provider.trim() : fallbackProvider;
    const key = `${provider}:${sid}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const model = typeof rec.metadata?.model === "string" && rec.metadata.model.trim() ? rec.metadata.model.trim() : null;
    out.push({ provider, sessionId: sid, model });
  }
  return out;
}

interface DiskAgentRecord {
  mtimeMs: number;
  size: number;
  agentId: string;
  sessionId: string | null;
  provider: string;
  model: string | null;
  title: string | null;
  workspaceId: string | null;
  cwd: string | null;
  previousSessions: DirectoryPreviousSession[];
}

async function readLocalPaseoAgents(
  paseoHomeDir: string,
  cache: Map<string, DiskAgentRecord>,
): Promise<DiskAgentRecord[]> {
  const agentsDir = join(paseoHomeDir, "agents");
  let slugs;
  try {
    slugs = await readdir(agentsDir, { withFileTypes: true });
  } catch {
    return [];
  }
  const seenPaths = new Set<string>();
  const records: DiskAgentRecord[] = [];
  for (const slug of slugs) {
    if (!slug.isDirectory() || slug.isSymbolicLink()) continue;
    const dirPath = join(agentsDir, slug.name);
    let files;
    try {
      files = await readdir(dirPath, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const file of files) {
      if (!file.isFile() || file.isSymbolicLink() || !file.name.endsWith(".json")) continue;
      const fullPath = join(dirPath, file.name);
      seenPaths.add(fullPath);
      try {
        const info = await stat(fullPath);
        const cached = cache.get(fullPath);
        if (cached && cached.mtimeMs === info.mtimeMs && cached.size === info.size) {
          records.push(cached);
          continue;
        }
        const raw = JSON.parse(await readFile(fullPath, "utf8")) as {
          id?: unknown;
          provider?: unknown;
          model?: unknown;
          title?: unknown;
          workspaceId?: unknown;
          cwd?: unknown;
          config?: { model?: unknown };
          runtimeInfo?: { sessionId?: unknown; model?: unknown };
          persistence?: { sessionId?: unknown };
          previousSessions?: unknown;
        };
        const agentId = typeof raw.id === "string" && raw.id.trim() ? raw.id.trim() : null;
        if (!agentId) continue;
        const provider = typeof raw.provider === "string" && raw.provider.trim() ? raw.provider.trim() : "unknown";
        const modelRaw = raw.runtimeInfo?.model ?? raw.config?.model ?? raw.model;
        const record: DiskAgentRecord = {
          mtimeMs: info.mtimeMs,
          size: info.size,
          agentId,
          sessionId: extractSessionId(raw.runtimeInfo?.sessionId ?? raw.persistence?.sessionId),
          provider,
          model: typeof modelRaw === "string" && modelRaw.trim() ? modelRaw.trim() : null,
          title: typeof raw.title === "string" && raw.title.trim() ? raw.title.trim() : null,
          workspaceId: typeof raw.workspaceId === "string" && raw.workspaceId.trim() ? raw.workspaceId.trim() : null,
          cwd: typeof raw.cwd === "string" && raw.cwd.trim() ? raw.cwd.trim() : null,
          previousSessions: extractPreviousSessions(raw.previousSessions, provider),
        };
        cache.set(fullPath, record);
        records.push(record);
      } catch {
        // Ignore unreadable or partially-written agent files.
      }
    }
  }
  for (const path of cache.keys()) {
    if (!seenPaths.has(path)) cache.delete(path);
  }
  return records;
}

export interface TokenStatsController {
  recordLiveTiming(entry: LiveTimingEntry): void;
  notifyActivity(): void;
  close(): Promise<void>;
}

interface TokenStatsServiceDeps {
  filePath: string;
  store: TokenStatsStore;
  ingester: Pick<TokenLogIngester, "scanStep" | "importState" | "exportState">;
  paseoHomeDir?: string | null;
}

export function createTokenStatsService({
  filePath,
  store,
  ingester,
  paseoHomeDir = null,
}: TokenStatsServiceDeps) {
  let disposed = false;
  let dirty = false;
  let persistTimer: ReturnType<typeof setTimeout> | null = null;
  let persistInFlight: Promise<void> | null = null;
  let backfillTimer: ReturnType<typeof setTimeout> | null = null;
  let backfillRunning = false;
  let activityTimer: ReturnType<typeof setTimeout> | null = null;
  let activityPending = false;
  let fullScanInFlight = false;
  let fullScanTimer: ReturnType<typeof setInterval> | null = null;
  let scanInFlight: Promise<boolean> | null = null;
  let lastScanAt: number | null = null;
  let lastDirSyncAt = 0;
  let dirSyncInFlight: Promise<void> | null = null;
  let closePromise: Promise<void> | null = null;
  const cancelRpcWaits = new Set<() => void>();
  const diskAgentCache = new Map<string, DiskAgentRecord>();

  const loadReady = (async () => {
    try {
      const cursor = await store.loadFromFile(filePath);
      if (cursor !== undefined) {
        ingester.importState(cursor);
      } else if (store.consumePendingRebuild()) {
        dirty = true;
      }
    } catch (error) {
      console.warn("[token-stats] failed to load persisted ledger; starting fresh:", error);
    }
  })();

  function schedulePersist(): void {
    dirty = true;
    if (disposed || persistTimer !== null) return;
    persistTimer = setTimeout(() => {
      persistTimer = null;
      void flushPersist();
    }, PERSIST_DEBOUNCE_MS);
    (persistTimer as unknown as { unref?: () => void }).unref?.();
  }

  async function flushPersist(): Promise<void> {
    while (scanInFlight || persistInFlight) {
      await (scanInFlight ?? persistInFlight)?.catch(() => {});
    }
    if (persistTimer !== null) {
      clearTimeout(persistTimer);
      persistTimer = null;
    }
    if (dirty) {
      const cursor = ingester.exportState();
      dirty = false;
      persistInFlight = store.saveToFile(filePath, cursor).catch((error) => {
        dirty = true;
        console.warn("[token-stats] failed to persist ledger:", error);
      }).finally(() => {
        persistInFlight = null;
      });
    }
    await persistInFlight;
  }

  function runOneScan(maxFilesPerBatch: number, maxBytesPerBatch: number, full: boolean): Promise<boolean> {
    if (disposed) return Promise.resolve(true);
    if (scanInFlight) {
      if (!full || fullScanInFlight) return scanInFlight;
      return scanInFlight.catch(() => {}).then(() => runOneScan(maxFilesPerBatch, maxBytesPerBatch, true));
    }
    fullScanInFlight = full;
    scanInFlight = loadReady.then(async () => {
      const result = await ingester.scanStep({ maxFilesPerBatch, maxBytesPerBatch, hotOnly: !full });
      lastScanAt = Date.now();
      const callsToIngest =
        result.replacedKeys.length > 0
          ? [...result.calls, ...result.replacedKeys.map((item) => item.next)]
          : result.calls;
      const mutated = callsToIngest.length > 0 && store.ingestCalls(callsToIngest, lastScanAt);
      if (result.parentLinks) {
        store.updateParentLinks(result.parentLinks);
      }
      store.setCoverage({ roots: result.roots, backfill: result.backfill });
      if (mutated || result.changed) schedulePersist();
      return result.backfill.status !== "scanning";
    }).finally(() => {
      scanInFlight = null;
      fullScanInFlight = false;
    });
    return scanInFlight;
  }

  function kickBackfill(full = true, startup = false): void {
    if (disposed || backfillRunning || backfillTimer !== null) return;
    backfillRunning = true;
    void (async () => {
      try {
        const done = await runOneScan(80, 32 * 1024 * 1024, full);
        if (disposed) return;
        if (done) {
          if (startup) await flushPersist();
        } else {
          backfillTimer = setTimeout(() => {
            backfillTimer = null;
            kickBackfill(full, startup);
          }, BACKFILL_STEP_DELAY_MS);
          (backfillTimer as unknown as { unref?: () => void }).unref?.();
        }
      } catch (error) {
        console.warn("[token-stats] background backfill error:", error);
      } finally {
        backfillRunning = false;
      }
    })();
  }

  async function syncDirectory(paseo: PaseoApi, force = false): Promise<void> {
    if (disposed) return;
    const now = Date.now();
    if (!force && now - lastDirSyncAt < DIRECTORY_CACHE_MS) return;
    if (dirSyncInFlight) return dirSyncInFlight;

    dirSyncInFlight = (async () => {
      try {
        const projectMap = new Map<string, { name: string | null; path: string | null }>();
        const workspaceMap = new Map<string, { projectName: string | null; projectPath: string | null }>();

        try {
          const { projects } = await paseo.projects.list();
          for (const project of projects ?? []) {
            if (!project.projectId) continue;
            projectMap.set(project.projectId, {
              name:
                project.projectCustomName?.trim() ||
                project.projectDisplayName?.trim() ||
                projectNameFromPath(project.projectRootPath),
              path: project.projectRootPath ?? null,
            });
          }
        } catch {
          // Optional project listing.
        }

        try {
          let wsCursor: string | undefined;
          for (let page = 0; page < 50; page++) {
            const res = await paseo.workspaces.list({
              includeBackground: true,
              page: wsCursor ? { limit: 200, cursor: wsCursor } : { limit: 200 },
            });
            for (const ws of res.entries ?? []) {
              if (!ws.id) continue;
              const proj = ws.projectId ? projectMap.get(ws.projectId) : undefined;
              const wsPath = ws.workspaceDirectory ?? ws.projectRootPath ?? proj?.path ?? null;
              workspaceMap.set(ws.id, {
                projectName:
                  ws.projectCustomName?.trim() ||
                  ws.projectDisplayName?.trim() ||
                  proj?.name ||
                  projectNameFromPath(wsPath) ||
                  ws.name ||
                  null,
                projectPath: proj?.path ?? ws.projectRootPath ?? wsPath,
              });
            }
            if (!res.pageInfo?.hasMore || !res.pageInfo.nextCursor) break;
            wsCursor = res.pageInfo.nextCursor;
          }
        } catch {
          // Optional workspace listing.
        }

        const byAgent = new Map<string, DirectoryAgentEntry>();
        let cursor: string | undefined;
        for (let page = 0; page < 50; page++) {
          const res = await paseo.agents
            .list({
              includeBackground: true,
              filter: { includeArchived: true, includeBackground: true },
              sort: [{ key: "created_at", direction: "desc" }],
              page: cursor ? { limit: 200, cursor } : { limit: 200 },
            })
            .catch(() => null);
          if (!res) break;
          for (const entry of res.entries ?? []) {
            const agent = entry?.agent;
            if (!agent?.id || byAgent.has(agent.id)) continue;
            const raw = agent as unknown as {
              id: string;
              provider?: string;
              model?: string | null;
              title?: string | null;
              workspaceId?: string | null;
              cwd?: string | null;
              runtimeInfo?: { sessionId?: string | null };
              persistence?: { sessionId?: string | null };
              previousSessions?: unknown;
            };
            const provider = raw.provider ?? "unknown";
            const wsInfo = raw.workspaceId ? workspaceMap.get(raw.workspaceId) : undefined;
            const projectPath = wsInfo?.projectPath ?? raw.cwd ?? null;
            const projectName = wsInfo?.projectName ?? projectNameFromPath(projectPath);
            const previousSessions = extractPreviousSessions(raw.previousSessions, provider);
            byAgent.set(raw.id, {
              agentId: raw.id,
              sessionId: extractSessionId(raw.runtimeInfo?.sessionId ?? raw.persistence?.sessionId),
              provider,
              model: raw.model ?? null,
              title: raw.title ?? null,
              workspaceId: raw.workspaceId ?? null,
              projectName,
              projectPath,
              ...(previousSessions.length > 0 ? { previousSessions } : {}),
            });
          }
          if (!res.pageInfo?.hasMore || !res.pageInfo.nextCursor) break;
          cursor = res.pageInfo.nextCursor;
        }

        if (paseoHomeDir) {
          const diskRecords = await readLocalPaseoAgents(paseoHomeDir, diskAgentCache);
          for (const rec of diskRecords) {
            const existing = byAgent.get(rec.agentId);
            if (existing) {
              if (rec.previousSessions.length > 0) {
                const merged = [...(existing.previousSessions ?? [])];
                const seen = new Set(merged.map((p) => `${p.provider}:${p.sessionId}`));
                for (const ps of rec.previousSessions) {
                  const key = `${ps.provider}:${ps.sessionId}`;
                  if (!seen.has(key)) {
                    seen.add(key);
                    merged.push(ps);
                  }
                }
                existing.previousSessions = merged;
              }
              if (!existing.sessionId && rec.sessionId) existing.sessionId = rec.sessionId;
              continue;
            }
            const wsInfo = rec.workspaceId ? workspaceMap.get(rec.workspaceId) : undefined;
            const projectPath = wsInfo?.projectPath ?? rec.cwd ?? null;
            const projectName = wsInfo?.projectName ?? projectNameFromPath(projectPath);
            byAgent.set(rec.agentId, {
              agentId: rec.agentId,
              sessionId: rec.sessionId,
              provider: rec.provider,
              model: rec.model,
              title: rec.title,
              workspaceId: rec.workspaceId,
              projectName,
              projectPath,
              ...(rec.previousSessions.length > 0 ? { previousSessions: rec.previousSessions } : {}),
            });
          }
        }

        if (disposed) return;
        const entries = [...byAgent.values()];
        if (entries.length > 0) store.updateDirectory(entries);
        lastDirSyncAt = Date.now();
      } catch (error) {
        console.warn("[token-stats] directory sync failed:", error);
      }
    })().finally(() => {
      dirSyncInFlight = null;
    });

    return dirSyncInFlight;
  }

  async function waitForRpcWork(work: Promise<unknown>, timeoutMs: number): Promise<boolean> {
    const completed = work.then(() => true);
    let cancel!: () => void;
    const timeout = new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => resolve(false), timeoutMs);
      cancel = () => {
        clearTimeout(timer);
        resolve(false);
      };
    });
    cancelRpcWaits.add(cancel);
    try {
      return await Promise.race([completed, timeout]);
    } finally {
      cancel();
      cancelRpcWaits.delete(cancel);
    }
  }

  async function scanAndContinue(maxFilesPerBatch: number, maxBytesPerBatch: number, full = false): Promise<void> {
    try {
      if (!(await runOneScan(maxFilesPerBatch, maxBytesPerBatch, full))) kickBackfill(full);
    } catch (error) {
      console.warn("[token-stats] incremental scan failed:", error);
    }
  }

  async function scanAfterActivity(): Promise<void> {
    await scanInFlight?.catch(() => {});
    activityPending = false;
    if (!disposed) await scanAndContinue(16, 4 * 1024 * 1024);
  }

  async function read(
    { range, utcOffsetMinutes, timeZone, forceRefresh }: RpcInput<typeof readTokenStatsRpc>,
    paseo: PaseoApi,
  ) {
    await loadReady;
    if (!disposed) {
      const warm = lastScanAt !== null && lastDirSyncAt > 0 && !forceRefresh;
      const deadline = Date.now() + WARM_READ_BUDGET_MS;
      const directoryReady = await waitForRpcWork(syncDirectory(paseo, forceRefresh === true),
        warm ? WARM_READ_BUDGET_MS : DIRECTORY_TIMEOUT_MS);
      const scanAt = lastScanAt;
      const cold = scanAt === null;
      const shouldScan = forceRefresh === true || cold || Date.now() - scanAt >= ACTIVE_SCAN_MIN_INTERVAL_MS;
      if (!disposed && shouldScan) {
        const scan = scanAndContinue(forceRefresh ? 60 : 30, 8 * 1024 * 1024, forceRefresh === true);
        if (directoryReady) {
          if (cold) await scan;
          else await waitForRpcWork(scan, warm ? Math.max(0, deadline - Date.now()) : INCREMENTAL_SCAN_TIMEOUT_MS);
        }
      }
    }

    return store.buildSnapshot({
      range,
      utcOffsetMinutes,
      timeZone: timeZone ?? null,
      now: Date.now(),
    });
  }

  void loadReady.then(() => {
    if (disposed) return;
    kickBackfill(true, true);
    fullScanTimer = setInterval(() => void scanAndContinue(80, 32 * 1024 * 1024, true), FULL_SCAN_INTERVAL_MS);
    (fullScanTimer as unknown as { unref?: () => void }).unref?.();
  });
  return {
    read,
    recordLiveTiming(entry: LiveTimingEntry) {
      if (disposed) return;
      void loadReady.then(() => {
        if (store.recordLiveTiming(entry)) schedulePersist();
      });
    },
    notifyActivity() {
      if (disposed || activityPending) return;
      activityPending = true;
      activityTimer = setTimeout(() => {
        activityTimer = null;
        void scanAfterActivity();
      }, ACTIVITY_DEBOUNCE_MS);
      (activityTimer as unknown as { unref?: () => void }).unref?.();
    },
    close() {
      if (closePromise) return closePromise;
      disposed = true;
      if (fullScanTimer !== null) clearInterval(fullScanTimer);
      if (backfillTimer !== null) clearTimeout(backfillTimer);
      if (persistTimer !== null) clearTimeout(persistTimer);
      if (activityTimer !== null) clearTimeout(activityTimer);
      backfillTimer = persistTimer = activityTimer = null;
      for (const cancel of cancelRpcWaits) cancel();
      closePromise = loadReady.then(flushPersist);
      return closePromise;
    },
  };
}

export function registerTokenStats(
  server: PluginServerContext,
): TokenStatsController {
  const service = createTokenStatsService({
    filePath: pluginDataFile(STATE_FILE),
    store: new TokenStatsStore(),
    ingester: new TokenLogIngester({ roots: discoverTokenLogRoots() }),
    paseoHomeDir: process.env.PASEO_HOME?.trim() || join(homedir(), ".paseo"),
  });
  server.handle(readTokenStatsRpc, (input, context) => service.read(input, backgroundPaseo(server, context)));
  return service;
}
