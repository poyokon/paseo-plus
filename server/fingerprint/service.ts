import { readFile } from "node:fs/promises";
import type { PluginHandlerContext, PluginServerContext } from "@getpaseo/plugin/server";
import {
  fingerprintSettings,
  readFingerprintDetailRpc,
  readFingerprintOverviewRpc,
  resetFingerprintBaselineRpc,
  watchFingerprintSubscription,
  type FingerprintEvent,
  type SessionFingerprintSummary,
} from "../../shared/fingerprint";
import type { ParsedTokenCall } from "../../shared/token-stats";
import { pluginDataFile, writeJsonAtomic } from "../data-dir";
import { extractSessionId } from "../paseo-session";
import {
  FingerprintEngine,
  type FingerprintAgentSnapshotInput,
  type FingerprintLiveStepInput,
  type PersistedFingerprint,
} from "./engine";

const STATE_FILE_NAME = "session-fingerprint.json";
const PERSIST_DEBOUNCE_MS = 4_000;
const REFRESH_AFTER_TURN_DELAY_MS = 900;

type PaseoApi = PluginHandlerContext["paseo"];
type AgentHandle = ReturnType<PaseoApi["agents"]["ref"]>;
type AgentUpdate = Parameters<Parameters<AgentHandle["subscribe"]>[0]>[0];
type AgentSnapshot = Extract<AgentUpdate, { kind: "upsert" }>["agent"];

interface Subscriber {
  push: (event: FingerprintEvent) => void;
  stop: () => void;
}

export interface FingerprintController {
  ingestRawLogCalls(calls: readonly ParsedTokenCall[]): void;
  ingestLiveStep(input: FingerprintLiveStepInput): void;
  close(): Promise<void>;
}

export interface RegisterFingerprintOptions {
  onTurnActivity?: () => void;
}

export function extractAgentSnapshotInput(agent: AgentSnapshot, at = Date.now()): FingerprintAgentSnapshotInput {
  const raw = agent as unknown as {
    id: string;
    provider?: string;
    model?: string | null;
    thinkingOptionId?: string | null;
    title?: string | null;
    workspaceId?: string | null;
    runtimeInfo?: { sessionId?: string | null; model?: string | null };
    persistence?: { sessionId?: string | null };
  };
  return {
    agentId: raw.id,
    sessionId: extractSessionId(raw.runtimeInfo?.sessionId ?? raw.persistence?.sessionId),
    workspaceId: raw.workspaceId ?? null,
    provider: raw.provider ?? "unknown",
    model: typeof raw.model === "string" && raw.model.trim() ? raw.model.trim() : null,
    runtimeModel:
      typeof raw.runtimeInfo?.model === "string" && raw.runtimeInfo.model.trim()
        ? raw.runtimeInfo.model.trim()
        : null,
    thinkingOptionId:
      typeof raw.thinkingOptionId === "string" && raw.thinkingOptionId.trim()
        ? raw.thinkingOptionId.trim()
        : null,
    title: typeof raw.title === "string" && raw.title.trim() ? raw.title.trim() : null,
    at,
  };
}

async function readPersistedBaseline(filePath: string): Promise<PersistedFingerprint | null> {
  try {
    const raw = await readFile(filePath, "utf8");
    const parsed = JSON.parse(raw) as PersistedFingerprint;
    return parsed && parsed.version === 1 ? parsed : null;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    console.warn("[session-fingerprint] failed to read persisted baseline:", error);
    return null;
  }
}

export function registerFingerprint(
  server: PluginServerContext,
  options: RegisterFingerprintOptions = {},
): FingerprintController {
  const stateFile = pluginDataFile(STATE_FILE_NAME);
  const engine = new FingerprintEngine();
  const subscribers = new Set<Subscriber>();
  const pendingTimers = new Set<ReturnType<typeof setTimeout>>();

  let disposed = false;
  let persistTimer: ReturnType<typeof setTimeout> | null = null;
  let agentFeedRelease: (() => Promise<void>) | null = null;
  let agentFeedStarting: Promise<void> | null = null;
  let globalAgentUnsub: (() => void) | null = null;

  server.registerSettings(fingerprintSettings);

  const loadReady = readPersistedBaseline(stateFile)
    .then((persisted) => {
      if (!disposed && persisted) {
        engine.hydrateFromDisk(persisted, Date.now());
      }
    })
    .catch(() => {});

  function broadcast(event: FingerprintEvent): void {
    if (disposed || subscribers.size === 0) return;
    for (const sub of subscribers) {
      sub.push(event);
    }
  }

  function emitSummary(summary: SessionFingerprintSummary | null): void {
    if (!summary) return;
    broadcast({ kind: "upsert", item: summary });
  }

  function schedulePersist(): void {
    if (disposed || !engine.hasPendingBaselineSave() || persistTimer !== null) return;
    persistTimer = setTimeout(() => {
      persistTimer = null;
      void flushPersist();
    }, PERSIST_DEBOUNCE_MS);
    (persistTimer as unknown as { unref?: () => void }).unref?.();
  }

  async function flushPersist(): Promise<void> {
    if (!engine.hasPendingBaselineSave()) return;
    const payload = engine.exportBaseline(Date.now());
    try {
      await writeJsonAtomic(stateFile, payload);
    } catch (error) {
      console.warn("[session-fingerprint] failed to persist baseline:", error);
    }
  }

  function handleAgentSnapshot(agent: AgentSnapshot): void {
    if (disposed) return;
    if (agent.archivedAt || agent.status === "closed") {
      if (engine.removeAgent(agent.id)) {
        broadcast({ kind: "remove", agentId: agent.id });
      }
      return;
    }
    emitSummary(engine.ingestAgentSnapshot(extractAgentSnapshotInput(agent, Date.now())));
  }

  function ensureAgentFeed(paseo: PaseoApi): Promise<void> {
    if (disposed || agentFeedRelease !== null) return Promise.resolve();
    if (agentFeedStarting !== null) return agentFeedStarting;
    agentFeedStarting = (async () => {
      try {
        const list = await paseo.agents.list({
          scope: "active",
          subscribe: {},
          page: { limit: 200 },
        });
        if (disposed) {
          await list.subscription.release().catch(() => {});
          return;
        }
        agentFeedRelease = () => list.subscription.release().catch(() => {});
        globalAgentUnsub = paseo.agents.subscribe((update) => {
          if (disposed) return;
          if (update.kind === "upsert") {
            handleAgentSnapshot(update.agent);
          } else if (update.kind === "remove") {
            if (engine.removeAgent(update.agentId)) {
              broadcast({ kind: "remove", agentId: update.agentId });
            }
          }
        });
        for (const entry of list.entries ?? []) {
          if (entry.agent) handleAgentSnapshot(entry.agent);
        }
      } catch {
      } finally {
        agentFeedStarting = null;
      }
    })();
    return agentFeedStarting;
  }

  async function refreshAgent(paseo: PaseoApi, agentId: string): Promise<void> {
    if (disposed) return;
    try {
      const refreshed = await paseo.agents.ref(agentId).refresh();
      if (!disposed && refreshed?.agent) {
        handleAgentSnapshot(refreshed.agent);
      }
    } catch {
    }
  }

  function scheduleDelayedTask(delayMs: number, fn: () => void): void {
    if (disposed) return;
    const timer = setTimeout(() => {
      pendingTimers.delete(timer);
      if (!disposed) fn();
    }, delayMs);
    (timer as unknown as { unref?: () => void }).unref?.();
    pendingTimers.add(timer);
  }

  const removeHooks = [
    server.addHook("agent.create.after", async ({ agent }, context) => {
      if (disposed) return;
      void ensureAgentFeed(context.paseo);
      void refreshAgent(context.paseo, agent.id);
    }),
    server.addHook("agent.turn.before", async ({ agent, turnId }, context) => {
      if (disposed) return;
      void ensureAgentFeed(context.paseo);
      emitSummary(
        engine.recordTurnStart({
          agentId: agent.id,
          workspaceId: agent.workspaceId,
          provider: agent.provider,
          title: agent.title,
          turnId,
          at: Date.now(),
        }),
      );
      void refreshAgent(context.paseo, agent.id);
    }),
    server.addHook("agent.turn.after", async ({ agent, turnId }, context) => {
      if (disposed) return;
      const endedAt = Date.now();
      await refreshAgent(context.paseo, agent.id);
      if (disposed) return;
      emitSummary(engine.recordTurnFinished({ agentId: agent.id, turnId, at: endedAt }));
      options.onTurnActivity?.();
      scheduleDelayedTask(REFRESH_AFTER_TURN_DELAY_MS, () => {
        options.onTurnActivity?.();
      });
    }),
    server.addHook("agent.close.after", async ({ agent }) => {
      if (disposed) return;
      if (engine.removeAgent(agent.id)) {
        broadcast({ kind: "remove", agentId: agent.id });
      }
    }),
    server.addHook("agent.archive.after", async ({ agent }) => {
      if (disposed) return;
      if (engine.removeAgent(agent.id)) {
        broadcast({ kind: "remove", agentId: agent.id });
      }
    }),
  ];

  server.handle(readFingerprintDetailRpc, async ({ agentId }, { paseo }) => {
    await loadReady;
    await ensureAgentFeed(paseo);
    if (!engine.getSummary(agentId)) {
      await refreshAgent(paseo, agentId);
    }
    return engine.getDetail(agentId, Date.now());
  });

  server.handle(readFingerprintOverviewRpc, async (_input, { paseo }) => {
    await loadReady;
    await ensureAgentFeed(paseo);
    const now = Date.now();
    const baselineOverview = engine.listBaselineBuckets(now);
    return {
      generatedAt: now,
      baselineWindowDays: baselineOverview.windowDays,
      baselineSampleTotal: baselineOverview.totalSamples,
      sessions: engine.listSummaries(),
      baselines: baselineOverview.buckets,
    };
  });

  server.handle(resetFingerprintBaselineRpc, async () => {
    await loadReady;
    engine.resetBaseline();
    await flushPersist();
    return { ok: true };
  });

  server.handle(watchFingerprintSubscription, (_input, { paseo, push, signal }) => {
    if (disposed || signal.aborted) return;
    let stopped = false;
    let queue = Promise.resolve();
    const send = (event: FingerprintEvent) => {
      queue = queue
        .then(async () => {
          if (!stopped && !signal.aborted && !disposed) {
            await push(event);
          }
        })
        .catch(stop);
    };
    const sub: Subscriber = { push: send, stop };
    function stop() {
      if (stopped) return;
      stopped = true;
      subscribers.delete(sub);
      signal.removeEventListener("abort", stop);
    }
    subscribers.add(sub);
    signal.addEventListener("abort", stop, { once: true });

    void loadReady
      .then(() => ensureAgentFeed(paseo))
      .then(() => {
        if (stopped || signal.aborted || disposed) return;
        send({ kind: "snapshot", items: engine.listSummaries() });
      })
      .catch(() => {});
  });

  return {
    ingestRawLogCalls(calls) {
      if (disposed || calls.length === 0) return;
      const changed = engine.ingestRawLogCalls(calls, Date.now());
      for (const summary of changed) {
        emitSummary(summary);
      }
      schedulePersist();
    },
    ingestLiveStep(input) {
      if (disposed) return;
      emitSummary(engine.ingestLiveStep(input, Date.now()));
      schedulePersist();
    },
    async close() {
      disposed = true;
      for (const timer of pendingTimers) clearTimeout(timer);
      pendingTimers.clear();
      if (persistTimer !== null) {
        clearTimeout(persistTimer);
        persistTimer = null;
      }
      for (const remove of removeHooks) remove();
      for (const sub of [...subscribers]) sub.stop();
      subscribers.clear();
      if (globalAgentUnsub) {
        try {
          globalAgentUnsub();
        } catch {
        }
        globalAgentUnsub = null;
      }
      if (agentFeedRelease) {
        const release = agentFeedRelease;
        agentFeedRelease = null;
        await release();
      }
      await loadReady;
      await flushPersist();
    },
  };
}
