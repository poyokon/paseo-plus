import type { PluginClientContext } from "@getpaseo/plugin/client";
import { useSyncExternalStore } from "react";
import {
  watchLiveSpeedSubscription,
  watchLiveSpeedSummary,
  type LiveSpeedSnapshot,
  type LiveSpeedSummary,
  type LiveSpeedWindow,
} from "../../shared/live-speed";

export type LiveSpeedSummaryStatus = "connecting" | "live" | "error" | "closed";

export type LiveSpeedHostEntry = {
  readonly hostId: string;
  readonly label?: string;
  readonly rpc: PluginClientContext["rpc"];
  readonly subscribe: PluginClientContext["subscribe"];
  readonly summary: LiveSpeedSummary | null;
  readonly summaryStatus: LiveSpeedSummaryStatus;
  readonly summaryError: string | null;
};

type RegisteredHost = {
  hostId: string;
  entry: LiveSpeedHostEntry;
};

export type LiveSpeedHostRegistry = ReturnType<typeof createLiveSpeedHostRegistry>;

export function createLiveSpeedHostRegistry() {
  const sources = new Map<symbol, RegisteredHost | null>();
  const listeners = new Set<() => void>();
  let snapshot: ReadonlyMap<string, LiveSpeedHostEntry> = new Map();

  function publish() {
    const next = new Map<string, LiveSpeedHostEntry>();
    for (const source of sources.values()) {
      if (source) next.set(source.hostId, source.entry);
    }
    if (
      next.size === snapshot.size &&
      [...next].every(([id, entry]) => snapshot.get(id) === entry)
    ) {
      return;
    }
    snapshot = next;
    for (const listener of listeners) listener();
  }

  return {
    read: () => snapshot,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    register() {
      const token = Symbol("live-speed-host");
      sources.set(token, null);
      return {
        update(value: RegisteredHost | null) {
          if (!sources.has(token)) return;
          sources.set(token, value);
          publish();
        },
        dispose() {
          if (sources.delete(token)) publish();
        },
      };
    },
  };
}

export const LIVE_SPEED_HOSTS_SYMBOL = Symbol.for("paseo-plus.live-speed-hosts.v1");

const runtime = globalThis as typeof globalThis & {
  [LIVE_SPEED_HOSTS_SYMBOL]?: LiveSpeedHostRegistry;
};

export const liveSpeedHosts: LiveSpeedHostRegistry = (runtime[LIVE_SPEED_HOSTS_SYMBOL] ??=
  createLiveSpeedHostRegistry());

export type LiveSpeedHostClient = Pick<PluginClientContext, "rpc" | "subscribe"> & {
  paseo?: {
    hosts?: {
      list(): Promise<{ self: { serverId: string; label?: string } }>;
    };
  };
};

export type ConnectLiveSpeedHostOptions = {
  hostId?: string;
  label?: string;
  registry?: LiveSpeedHostRegistry;
  retryBaseMs?: number;
  retryMaxMs?: number;
};

function toErrorMessage(error: unknown, fallback: string): string {
  if (error instanceof Error && error.message.trim()) return error.message;
  if (typeof error === "string" && error.trim()) return error;
  return fallback;
}

export function connectLiveSpeedHost(
  client: LiveSpeedHostClient,
  options: ConnectLiveSpeedHostOptions = {},
): () => void {
  const registry = options.registry ?? liveSpeedHosts;
  const retryBaseMs = options.retryBaseMs ?? 500;
  const retryMaxMs = options.retryMaxMs ?? 15_000;
  const source = registry.register();

  let disposed = false;
  let hostId: string | null = options.hostId?.trim() || null;
  let label: string | undefined = options.label?.trim() || undefined;
  let summary: LiveSpeedSummary | null = null;
  let summaryStatus: LiveSpeedSummaryStatus = "connecting";
  let summaryError: string | null = null;

  let identityGen = 0;
  let identityFailures = 0;
  let identityTimer: ReturnType<typeof setTimeout> | undefined;

  let summaryGen = 0;
  let summaryFailures = 0;
  let summaryTimer: ReturnType<typeof setTimeout> | undefined;
  let summaryHandle: ReturnType<PluginClientContext["subscribe"]> | undefined;

  function publish() {
    if (disposed || !hostId) {
      source.update(null);
      return;
    }
    source.update({
      hostId,
      entry: {
        hostId,
        label,
        rpc: client.rpc,
        subscribe: client.subscribe,
        summary,
        summaryStatus,
        summaryError,
      },
    });
  }

  function releaseSummaryHandle() {
    const previous = summaryHandle;
    summaryHandle = undefined;
    void previous?.release().catch(() => {});
  }

  function scheduleSummaryRetry(status: "error" | "closed", error: unknown) {
    if (disposed) return;
    releaseSummaryHandle();
    summary = null;
    summaryStatus = status;
    summaryError = toErrorMessage(error, status === "error" ? "实时速率订阅异常" : "实时速率连接已关闭");
    publish();
    const delay = Math.min(retryMaxMs, retryBaseMs * 2 ** summaryFailures);
    summaryFailures = Math.min(summaryFailures + 1, 6);
    clearTimeout(summaryTimer);
    summaryTimer = setTimeout(connectSummary, delay);
  }

  function connectSummary() {
    if (disposed) return;
    clearTimeout(summaryTimer);
    summaryTimer = undefined;
    releaseSummaryHandle();
    const token = ++summaryGen;
    try {
      const handle = client.subscribe(
        watchLiveSpeedSummary,
        {},
        (event) => {
          if (disposed || token !== summaryGen) return;
          summaryFailures = 0;
          summary = event;
          summaryStatus = "live";
          summaryError = null;
          publish();
        },
        {
          onClosed({ error }) {
            if (disposed || token !== summaryGen) return;
            scheduleSummaryRetry(error ? "error" : "closed", error);
          },
        },
      );
      if (disposed || token !== summaryGen) {
        void handle.release().catch(() => {});
        return;
      }
      summaryHandle = handle;
      void handle.ready.catch((error) => {
        if (disposed || token !== summaryGen) return;
        scheduleSummaryRetry("error", error);
      });
    } catch (error) {
      if (disposed || token !== summaryGen) return;
      scheduleSummaryRetry("error", error);
    }
  }

  async function resolveIdentity() {
    if (disposed || hostId) return;
    const token = ++identityGen;
    const listHosts = client.paseo?.hosts?.list;
    if (typeof listHosts !== "function") return;
    try {
      const directory = await listHosts();
      if (disposed || token !== identityGen) return;
      const nextId = directory?.self?.serverId?.trim();
      if (!nextId) throw new Error("无法获取当前主机 ID");
      hostId = nextId;
      label = directory.self.label?.trim() || label;
      identityFailures = 0;
      publish();
    } catch {
      if (disposed || token !== identityGen) return;
      const delay = Math.min(retryMaxMs, retryBaseMs * 2 ** identityFailures);
      identityFailures = Math.min(identityFailures + 1, 6);
      clearTimeout(identityTimer);
      identityTimer = setTimeout(() => void resolveIdentity(), delay);
    }
  }

  publish();
  if (!hostId) void resolveIdentity();
  connectSummary();

  return () => {
    if (disposed) return;
    disposed = true;
    identityGen++;
    summaryGen++;
    clearTimeout(identityTimer);
    clearTimeout(summaryTimer);
    identityTimer = undefined;
    summaryTimer = undefined;
    releaseSummaryHandle();
    source.dispose();
  };
}

export function useLiveSpeedHosts(): ReadonlyMap<string, LiveSpeedHostEntry> {
  return useSyncExternalStore(liveSpeedHosts.subscribe, liveSpeedHosts.read, liveSpeedHosts.read);
}

export function useLiveSpeedHost(hostId: string | null | undefined): LiveSpeedHostEntry | undefined {
  const hosts = useLiveSpeedHosts();
  return hostId ? hosts.get(hostId) : undefined;
}

export type LiveSpeedFeedTarget = {
  readonly hostId: string;
  readonly subscribe: PluginClientContext["subscribe"];
};

export type LiveSpeedFeedState = {
  readonly snapshots: ReadonlyMap<string, LiveSpeedSnapshot>;
  readonly errors: ReadonlyMap<string, string>;
};

const EMPTY_LIVE_FEED_STATE: LiveSpeedFeedState = {
  snapshots: new Map(),
  errors: new Map(),
};

export function createMultiHostLiveSpeedFeed(
  targets: readonly LiveSpeedFeedTarget[],
  windowMinutes: LiveSpeedWindow,
) {
  const listeners = new Set<() => void>();
  let state: LiveSpeedFeedState = EMPTY_LIVE_FEED_STATE;
  let handles: Array<{ release(): Promise<void> }> = [];
  let generation = 0;

  function stop() {
    generation++;
    const current = handles;
    handles = [];
    for (const handle of current) {
      void handle.release().catch(() => {});
    }
  }

  function start() {
    stop();
    if (targets.length === 0) {
      state = EMPTY_LIVE_FEED_STATE;
      return;
    }
    const token = generation;
    const snapshots = new Map<string, LiveSpeedSnapshot>();
    const errors = new Map<string, string>();
    const publish = () => {
      if (token !== generation) return;
      state = { snapshots: new Map(snapshots), errors: new Map(errors) };
      for (const listener of listeners) listener();
    };
    for (const target of targets) {
      try {
        const handle = target.subscribe(
          watchLiveSpeedSubscription,
          { windowMinutes },
          (snapshot) => {
            if (token !== generation) return;
            snapshots.set(target.hostId, snapshot);
            errors.delete(target.hostId);
            publish();
          },
          {
            onClosed({ error }) {
              if (token !== generation) return;
              snapshots.delete(target.hostId);
              errors.set(target.hostId, toErrorMessage(error, "实时订阅已关闭"));
              publish();
            },
          },
        );
        handles.push(handle);
        void handle.ready.catch((error) => {
          if (token !== generation) return;
          snapshots.delete(target.hostId);
          errors.set(target.hostId, toErrorMessage(error, "实时订阅连接失败"));
          publish();
        });
      } catch (error) {
        errors.set(target.hostId, toErrorMessage(error, "实时订阅初始化失败"));
      }
    }
    if (errors.size > 0) publish();
  }

  return {
    read: () => state,
    subscribe(listener: () => void) {
      listeners.add(listener);
      if (listeners.size === 1) start();
      return () => {
        if (!listeners.delete(listener) || listeners.size > 0) return;
        stop();
        state = EMPTY_LIVE_FEED_STATE;
      };
    },
  };
}
