import type { RpcInput, RpcOutput } from "@getpaseo/plugin";
import type { PluginClientContext } from "@getpaseo/plugin/client";
import {
  createContext,
  createElement,
  useCallback,
  useContext,
  useSyncExternalStore,
  type ComponentType,
  type ReactElement,
  type ReactNode,
} from "react";
import {
  runFingerprintRpc,
  watchFingerprintSubscription,
  type FingerprintOverview,
} from "../../shared/fingerprint";

export type FingerprintRunInput = RpcInput<typeof runFingerprintRpc>;
export type FingerprintRunOutput = RpcOutput<typeof runFingerprintRpc>;

export type FingerprintHostEntry = {
  readonly hostId: string;
  readonly label: string;
  readonly overview: FingerprintOverview | null;
  run(input: FingerprintRunInput): Promise<FingerprintRunOutput>;
};

export type FingerprintStoreClient = Pick<PluginClientContext, "subscribe"> &
  Partial<Pick<PluginClientContext, "rpc" | "paseo">>;

export interface ConnectFingerprintStoreOptions {
  hostId?: string;
  label?: string;
}

export interface FingerprintClientStore {
  read(): FingerprintOverview | null;
  getHostId(): string | null;
  subscribe(listener: () => void): () => void;
  run(input: FingerprintRunInput): Promise<FingerprintRunOutput>;
}

interface InternalClientStore extends FingerprintClientStore {
  setOverview(value: FingerprintOverview | null): void;
  setHost(hostId: string | null, label?: string): void;
  beginConnection(): number;
  isCurrentConnection(token: number): boolean;
}

type RegistrySource = {
  hostId: string | null;
  label: string;
  overview: FingerprintOverview | null;
  run: (input: FingerprintRunInput) => Promise<FingerprintRunOutput>;
};

function createClientStore(client: FingerprintStoreClient): InternalClientStore {
  const listeners = new Set<() => void>();
  let overview: FingerprintOverview | null = null;
  let hostId: string | null = null;
  let connectionSeq = 0;

  const notify = () => {
    for (const listener of listeners) listener();
  };

  const run: FingerprintClientStore["run"] = (input) => {
    if (typeof client.rpc !== "function") {
      return Promise.reject(new Error("当前主机连接不支持指纹探测 RPC"));
    }
    return client.rpc(runFingerprintRpc, input);
  };

  return {
    read: () => overview,
    getHostId: () => hostId,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    run,
    setOverview(value: FingerprintOverview | null) {
      if (overview === value) return;
      overview = value;
      notify();
    },
    setHost(nextHostId: string | null) {
      if (hostId === nextHostId) return;
      hostId = nextHostId;
      notify();
    },
    beginConnection() {
      connectionSeq += 1;
      return connectionSeq;
    },
    isCurrentConnection(token: number) {
      return connectionSeq === token;
    },
  };
}

function createFingerprintHostRegistry() {
  const sources = new Map<symbol, RegistrySource>();
  const listeners = new Set<() => void>();
  const clientStores = new WeakMap<FingerprintStoreClient, InternalClientStore>();
  let snapshot: ReadonlyMap<string, FingerprintHostEntry> = new Map();
  let defaultOverview: FingerprintOverview | null = null;

  function publish() {
    const next = new Map<string, FingerprintHostEntry>();
    let fallback: FingerprintOverview | null = null;
    for (const source of sources.values()) {
      if (source.hostId) {
        next.set(source.hostId, {
          hostId: source.hostId,
          label: source.label || source.hostId,
          overview: source.overview,
          run: source.run,
        });
      }
      if (fallback === null && source.overview !== null) {
        fallback = source.overview;
      }
    }
    const hostsChanged =
      next.size !== snapshot.size ||
      [...next].some(([id, entry]) => {
        const prev = snapshot.get(id);
        return (
          !prev ||
          prev.overview !== entry.overview ||
          prev.label !== entry.label ||
          prev.run !== entry.run
        );
      });
    const fallbackChanged = fallback !== defaultOverview;
    if (!hostsChanged && !fallbackChanged) return;
    snapshot = next;
    defaultOverview = fallback;
    for (const listener of listeners) listener();
  }

  function getOrCreateClientStore(client: FingerprintStoreClient): InternalClientStore {
    let store = clientStores.get(client);
    if (!store) {
      store = createClientStore(client);
      clientStores.set(client, store);
    }
    return store;
  }

  return {
    read: () => snapshot,
    readDefaultOverview: () => defaultOverview,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    register(initial: RegistrySource) {
      const token = Symbol();
      sources.set(token, initial);
      publish();
      return {
        update(patch: Partial<RegistrySource>) {
          const current = sources.get(token);
          if (!current) return;
          sources.set(token, { ...current, ...patch });
          publish();
        },
        dispose() {
          if (sources.delete(token)) publish();
        },
      };
    },
    getClientStore: getOrCreateClientStore,
  };
}

const REGISTRY_KEY = Symbol.for("paseo-plus.fingerprint-hosts.v1");
const runtime = globalThis as typeof globalThis & {
  [REGISTRY_KEY]?: ReturnType<typeof createFingerprintHostRegistry>;
};
export const fingerprintHosts = (runtime[REGISTRY_KEY] ??= createFingerprintHostRegistry());

const FingerprintStoreContext = createContext<FingerprintClientStore | null>(null);

export function fingerprintRetryDelay(failures: number): number {
  return Math.min(30_000, 500 * 2 ** Math.min(failures, 6));
}

export function getFingerprintClientStore(client: FingerprintStoreClient): FingerprintClientStore {
  return fingerprintHosts.getClientStore(client);
}

export function FingerprintStoreProvider({
  store,
  children,
}: {
  store: FingerprintClientStore;
  children: ReactNode;
}): ReactElement {
  return createElement(FingerprintStoreContext.Provider, { value: store }, children);
}

export function withFingerprintStore<Props extends object>(
  client: FingerprintStoreClient,
  Component: ComponentType<Props>,
): ComponentType<Props> {
  const store = getFingerprintClientStore(client);
  return function FingerprintSurface(props: Props) {
    return createElement(
      FingerprintStoreContext.Provider,
      { value: store },
      createElement(Component, props),
    );
  };
}

export function connectFingerprintStore(
  client: FingerprintStoreClient,
  options?: ConnectFingerprintStoreOptions,
): () => void {
  const clientStore = fingerprintHosts.getClientStore(client);
  const connectionToken = clientStore.beginConnection();
  const explicitHostId = options?.hostId?.trim() || null;
  const explicitLabel = options?.label?.trim() || "";
  if (explicitHostId) {
    clientStore.setHost(explicitHostId, explicitLabel);
  }
  const registration = fingerprintHosts.register({
    hostId: explicitHostId,
    label: explicitLabel || explicitHostId || "",
    overview: null,
    run: clientStore.run,
  });

  let disposed = false;
  let generation = 0;
  let failures = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let hostTimer: ReturnType<typeof setTimeout> | undefined;
  let hostGeneration = 0;
  let hostResolving = false;
  let resolvedHostId: string | null = explicitHostId;
  let release: (() => void) | undefined;

  async function resolveHost(currentHostGen = ++hostGeneration, hostFailures = 0) {
    if (disposed || explicitHostId) return;
    const listHosts = client.paseo?.hosts?.list;
    if (typeof listHosts !== "function") return;
    clearTimeout(hostTimer);
    hostTimer = undefined;
    hostResolving = true;
    try {
      const directory = await listHosts();
      if (disposed || currentHostGen !== hostGeneration) return;
      const nextHostId = directory?.self?.serverId?.trim() || null;
      const nextLabel = directory?.self?.label?.trim() || nextHostId || "";
      if (nextHostId) {
        resolvedHostId = nextHostId;
        hostResolving = false;
        clientStore.setHost(nextHostId, nextLabel);
        registration.update({ hostId: nextHostId, label: nextLabel });
        return;
      }
      throw new Error("empty hostId");
    } catch {
      if (currentHostGen === hostGeneration) {
        hostResolving = false;
      }
      if (!disposed && currentHostGen === hostGeneration) {
        hostTimer = setTimeout(
          () => void resolveHost(currentHostGen, hostFailures + 1),
          fingerprintRetryDelay(hostFailures),
        );
      }
    }
  }

  const connect = () => {
    const current = ++generation;
    const reconnect = () => {
      if (disposed || current !== generation) return;
      generation++;
      release?.();
      release = undefined;
      timer = setTimeout(connect, fingerprintRetryDelay(failures++));
    };
    try {
      const handle = client.subscribe(
        watchFingerprintSubscription,
        {},
        (event) => {
          if (!disposed && current === generation) {
            failures = 0;
            clientStore.setOverview(event);
            registration.update({ overview: event });
            if (!resolvedHostId && !hostResolving && !hostTimer) {
              void resolveHost();
            }
          }
        },
        { onClosed: reconnect },
      );
      const stop = () => {
        void handle.release().catch(() => {});
      };
      if (current !== generation || disposed) stop();
      else release = stop;
      void handle.ready.catch(reconnect);
    } catch {
      reconnect();
    }
  };

  void resolveHost();
  connect();

  return () => {
    if (disposed) return;
    disposed = true;
    clearTimeout(timer);
    clearTimeout(hostTimer);
    release?.();
    registration.dispose();
    if (clientStore.isCurrentConnection(connectionToken)) {
      clientStore.setOverview(null);
    }
  };
}

export function subscribeFingerprintStore(
  listener: () => void,
  clientOrHostId?: FingerprintStoreClient | string,
): () => void {
  if (clientOrHostId && typeof clientOrHostId !== "string") {
    return getFingerprintClientStore(clientOrHostId).subscribe(listener);
  }
  return fingerprintHosts.subscribe(listener);
}

export function getFingerprintOverview(
  clientOrHostId?: FingerprintStoreClient | string,
): FingerprintOverview | null {
  if (typeof clientOrHostId === "string") {
    return fingerprintHosts.read().get(clientOrHostId)?.overview ?? null;
  }
  if (clientOrHostId) {
    return getFingerprintClientStore(clientOrHostId).read();
  }
  return fingerprintHosts.readDefaultOverview();
}

export function useFingerprintHosts(): ReadonlyMap<string, FingerprintHostEntry> {
  return useSyncExternalStore(
    fingerprintHosts.subscribe,
    fingerprintHosts.read,
    fingerprintHosts.read,
  );
}

export function useFingerprintOverview(hostId?: string): FingerprintOverview | null {
  const clientStore = useContext(FingerprintStoreContext);
  const subscribe = useCallback(
    (listener: () => void) => {
      if (!clientStore) return fingerprintHosts.subscribe(listener);
      if (!hostId) return clientStore.subscribe(listener);
      const stopClient = clientStore.subscribe(listener);
      const stopRegistry = fingerprintHosts.subscribe(listener);
      return () => {
        stopClient();
        stopRegistry();
      };
    },
    [hostId, clientStore],
  );
  const getSnapshot = () => {
    if (hostId) {
      const registryEntry = fingerprintHosts.read().get(hostId);
      if (registryEntry !== undefined) return registryEntry.overview;
      if (clientStore && (clientStore.getHostId() === null || clientStore.getHostId() === hostId)) {
        return clientStore.read();
      }
      return null;
    }
    if (clientStore) {
      return clientStore.read();
    }
    return fingerprintHosts.readDefaultOverview();
  };
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}
