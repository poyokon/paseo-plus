import type { PluginClientContext } from "@getpaseo/plugin/client";
import {
  createContext,
  createElement,
  useContext,
  useSyncExternalStore,
  type ComponentType,
  type ReactElement,
  type ReactNode,
} from "react";
import {
  nextPromptSubscription,
  PENDING_ELIGIBLE_TTL_MS,
  refreshNextPromptRpc,
  type AgentSuggestionState,
  type NextPromptEvent,
} from "../../shared/next-prompt";

export type EligibleNextPromptEvent = Extract<NextPromptEvent, { kind: "eligible" }>;
export type EligibleNextPromptListener = (event: EligibleNextPromptEvent) => void;
export type EligibleInvalidationListener = (agentId: string) => void;

export type StoreSubscriptionClient = Pick<PluginClientContext, "subscribe">;

export interface ConnectNextPromptStoreOptions {
  onEligible?: EligibleNextPromptListener;
}

export interface NextPromptStore {
  getAgentState(agentId: string): AgentSuggestionState | undefined;
  getAllStates(): readonly AgentSuggestionState[];
  subscribeStore(listener: () => void): () => void;
  subscribeEligible(listener: EligibleNextPromptListener): () => void;
  subscribeEligibleInvalidation(listener: EligibleInvalidationListener): () => void;
  applyEvent(event: NextPromptEvent): void;
  clear(): void;
}

interface InternalNextPromptStore extends NextPromptStore {
  beginConnection(): number;
  isCurrentConnection(token: number): boolean;
}

type AgentId = string;
type WorkspaceId = string;
type DedupeKey = string;
type RpcResult = unknown;
type UnsubscribeFn = () => void;

export interface EligiblePredictionClient {
  composers(selector: { agentId: string } | { focused: true }): readonly unknown[];
  rpc(
    contract: typeof refreshNextPromptRpc,
    input: {
      agentId: string;
      workspaceId: string | null;
      auto?: boolean;
      enqueue?: boolean;
      turnId?: string | null;
    },
  ): Promise<RpcResult>;
  workspaceLayout?(workspaceId: string): {
    subscribe(listener: () => void): () => void;
  };
}

export interface EligiblePredictionControllerOptions {
  now?: () => number;
  pollIntervalMs?: number;
  focusDelayMs?: number;
  maxPollAttempts?: number;
  enabled?: boolean;
}

interface PendingEligibleEntry {
  event: EligibleNextPromptEvent;
  expiresAt: number;
}

const MAX_TRIGGERED_TURN_KEYS = 200;
const MAX_PENDING_ELIGIBLE = 50;
const DEFAULT_POLL_BASE_MS = 2_000;
const MAX_POLL_INTERVAL_MS = 30_000;
const DEFAULT_MAX_POLL_ATTEMPTS = 6;
const MAX_ERROR_MESSAGE_LENGTH = 200;

export function shortAgentId(agentId: string | null | undefined): string | null {
  if (!agentId) {
    return null;
  }
  return agentId.slice(0, 8);
}

function formatErrorMessage(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  return raw.slice(0, MAX_ERROR_MESSAGE_LENGTH);
}

export function logNextPromptClient(payload: Record<string, unknown>): void {
  try {
    console.info("[next-prompt]", JSON.stringify(payload));
  } catch {
  }
}

export function createNextPromptStore(): NextPromptStore {
  return createInternalNextPromptStore();
}

function createInternalNextPromptStore(): InternalNextPromptStore {
  const agentStates = new Map<string, AgentSuggestionState>();
  const listeners = new Set<() => void>();
  const eligibleListeners = new Set<EligibleNextPromptListener>();
  const eligibleInvalidationListeners = new Set<EligibleInvalidationListener>();
  let allStatesSnapshot: readonly AgentSuggestionState[] = [];
  let connectionSeq = 0;

  function notify(): void {
    allStatesSnapshot = Array.from(agentStates.values());
    for (const listener of listeners) {
      listener();
    }
  }

  function notifyEligible(event: EligibleNextPromptEvent): void {
    for (const listener of eligibleListeners) {
      listener(event);
    }
  }

  function notifyEligibleInvalidated(agentId: string): void {
    for (const listener of eligibleInvalidationListeners) {
      listener(agentId);
    }
  }

  function applyEvent(event: NextPromptEvent): void {
    switch (event.kind) {
      case "snapshot": {
        logNextPromptClient({
          event: "sub.event",
          kind: event.kind,
          agent: null,
          status: null,
          count: event.items.length,
        });
        agentStates.clear();
        for (const item of event.items) {
          agentStates.set(item.agentId, item);
        }
        for (const item of event.items) {
          notifyEligibleInvalidated(item.agentId);
        }
        notify();
        return;
      }
      case "upsert": {
        logNextPromptClient({
          event: "sub.event",
          kind: event.kind,
          agent: shortAgentId(event.item.agentId),
          status: event.item.status,
          count: event.item.suggestions.length,
        });
        agentStates.set(event.item.agentId, event.item);
        notifyEligibleInvalidated(event.item.agentId);
        notify();
        return;
      }
      case "remove": {
        logNextPromptClient({
          event: "sub.event",
          kind: event.kind,
          agent: shortAgentId(event.agentId),
          status: null,
          count: 0,
        });
        notifyEligibleInvalidated(event.agentId);
        if (agentStates.delete(event.agentId)) {
          notify();
        }
        return;
      }
      case "eligible": {
        logNextPromptClient({
          event: "sub.event",
          kind: event.kind,
          agent: shortAgentId(event.agentId),
          status: null,
          count: 0,
        });
        notifyEligible(event);
        return;
      }
    }
  }

  function clear(): void {
    if (agentStates.size > 0) {
      agentStates.clear();
      notify();
    }
  }

  return {
    getAgentState(agentId: string) {
      return agentStates.get(agentId);
    },
    getAllStates() {
      return allStatesSnapshot;
    },
    subscribeStore(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    subscribeEligible(listener: EligibleNextPromptListener) {
      eligibleListeners.add(listener);
      return () => {
        eligibleListeners.delete(listener);
      };
    },
    subscribeEligibleInvalidation(listener: EligibleInvalidationListener) {
      eligibleInvalidationListeners.add(listener);
      return () => {
        eligibleInvalidationListeners.delete(listener);
      };
    },
    applyEvent,
    clear,
    beginConnection() {
      connectionSeq += 1;
      return connectionSeq;
    },
    isCurrentConnection(token: number) {
      return connectionSeq === token;
    },
  };
}

const EMPTY_STATES: readonly AgentSuggestionState[] = [];
const noopUnsub = () => {};
const emptyStore: NextPromptStore = {
  getAgentState: () => undefined,
  getAllStates: () => EMPTY_STATES,
  subscribeStore: () => noopUnsub,
  subscribeEligible: () => noopUnsub,
  subscribeEligibleInvalidation: () => noopUnsub,
  applyEvent() {},
  clear() {},
};

const clientStores = new WeakMap<StoreSubscriptionClient, InternalNextPromptStore>();
const NextPromptStoreContext = createContext<NextPromptStore | null>(null);

function getInternalStore(client: StoreSubscriptionClient): InternalNextPromptStore {
  let store = clientStores.get(client);
  if (!store) {
    store = createInternalNextPromptStore();
    clientStores.set(client, store);
  }
  return store;
}

export function getNextPromptStore(client: StoreSubscriptionClient): NextPromptStore {
  return getInternalStore(client);
}

function isNextPromptStore(
  value: StoreSubscriptionClient | NextPromptStore,
): value is NextPromptStore {
  return typeof (value as NextPromptStore).applyEvent === "function";
}

function resolveStore(clientOrStore: StoreSubscriptionClient | NextPromptStore): NextPromptStore {
  return isNextPromptStore(clientOrStore) ? clientOrStore : getNextPromptStore(clientOrStore);
}

export function NextPromptStoreProvider({
  store,
  children,
}: {
  store: NextPromptStore;
  children: ReactNode;
}): ReactElement {
  return createElement(NextPromptStoreContext.Provider, { value: store }, children);
}

export function withNextPromptStore<Props extends object>(
  client: StoreSubscriptionClient,
  Component: ComponentType<Props>,
): ComponentType<Props> {
  const store = getNextPromptStore(client);
  return function NextPromptSurface(props: Props) {
    return createElement(
      NextPromptStoreContext.Provider,
      { value: store },
      createElement(Component, props),
    );
  };
}

export function subscribeStore(
  listener: () => void,
  clientOrStore: StoreSubscriptionClient | NextPromptStore,
): () => void {
  return resolveStore(clientOrStore).subscribeStore(listener);
}

export function subscribeEligible(
  listener: EligibleNextPromptListener,
  clientOrStore: StoreSubscriptionClient | NextPromptStore,
): () => void {
  return resolveStore(clientOrStore).subscribeEligible(listener);
}

export function subscribeEligibleInvalidation(
  listener: EligibleInvalidationListener,
  clientOrStore: StoreSubscriptionClient | NextPromptStore,
): () => void {
  return resolveStore(clientOrStore).subscribeEligibleInvalidation(listener);
}

interface AgentFocusInspection {
  focused: boolean;
  hasFocusedComposer: boolean;
  hasTargetComposer: boolean;
}

function inspectAgentFocus(
  client: Pick<EligiblePredictionClient, "composers">,
  agentId: string,
): AgentFocusInspection {
  const focusedComposer = client.composers({ focused: true })[0] ?? null;
  const targetComposer = client.composers({ agentId })[0] ?? null;
  const hasFocusedComposer = focusedComposer !== null;
  const hasTargetComposer = targetComposer !== null;
  const focused = hasFocusedComposer && hasTargetComposer && targetComposer === focusedComposer;
  return {
    focused,
    hasFocusedComposer,
    hasTargetComposer,
  };
}

export function createEligiblePredictionController(
  client: EligiblePredictionClient,
  options?: EligiblePredictionControllerOptions,
) {
  const now = options?.now ?? Date.now;
  const pollIntervalMs = options?.pollIntervalMs ?? DEFAULT_POLL_BASE_MS;
  const maxPollAttempts = Math.max(0, options?.maxPollAttempts ?? DEFAULT_MAX_POLL_ATTEMPTS);

  const triggeredTurnKeys = new Set<DedupeKey>();
  const inFlightNullTurnAgents = new Set<AgentId>();
  const pendingEligible = new Map<AgentId, PendingEligibleEntry>();
  const workspaceLayoutUnsubs = new Map<WorkspaceId, UnsubscribeFn>();
  let enabled = options?.enabled ?? true;
  let pollAttempts = 0;
  let stopPolling: UnsubscribeFn | null = null;
  let disposed = false;

  const rememberTurnKey = (key: string): void => {
    triggeredTurnKeys.add(key);
    if (triggeredTurnKeys.size > MAX_TRIGGERED_TURN_KEYS) {
      const oldest = triggeredTurnKeys.values().next().value;
      if (oldest !== undefined) {
        triggeredTurnKeys.delete(oldest);
      }
    }
  };

  const hasPendingWorkspace = (workspaceId: WorkspaceId): boolean => {
    for (const entry of pendingEligible.values()) {
      if (entry.event.workspaceId === workspaceId) {
        return true;
      }
    }
    return false;
  };

  const stopPollingTimer = (): void => {
    if (stopPolling !== null) {
      const stop = stopPolling;
      stopPolling = null;
      stop();
    }
  };

  const scheduleNextPoll = (): void => {
    if (disposed || !enabled || pendingEligible.size === 0 || pollAttempts >= maxPollAttempts) {
      stopPollingTimer();
      return;
    }
    if (stopPolling !== null) {
      return;
    }
    const delay = Math.min(MAX_POLL_INTERVAL_MS, pollIntervalMs * 2 ** pollAttempts);
    const timer = setTimeout(() => {
      stopPolling = null;
      pollAttempts += 1;
      flushFocused("poll");
      scheduleNextPoll();
    }, delay);
    stopPolling = () => {
      clearTimeout(timer);
    };
  };

  const syncWatchers = (): void => {
    const neededWorkspaces = new Set<WorkspaceId>();
    if (!disposed && enabled) {
      for (const entry of pendingEligible.values()) {
        if (typeof entry.event.workspaceId === "string" && entry.event.workspaceId.length > 0) {
          neededWorkspaces.add(entry.event.workspaceId);
        }
      }
    }

    for (const [workspaceId, unsub] of Array.from(workspaceLayoutUnsubs.entries())) {
      if (disposed || !enabled || !neededWorkspaces.has(workspaceId)) {
        workspaceLayoutUnsubs.delete(workspaceId);
        try {
          unsub();
        } catch {
        }
      }
    }

    if (!disposed && enabled && typeof client.workspaceLayout === "function") {
      for (const workspaceId of neededWorkspaces) {
        if (workspaceLayoutUnsubs.has(workspaceId)) {
          continue;
        }
        try {
          const unsub = client.workspaceLayout(workspaceId).subscribe(() => {
            flushFocused("layout");
          });
          if (disposed || !enabled || !hasPendingWorkspace(workspaceId)) {
            try {
              unsub();
            } catch {
            }
          } else {
            workspaceLayoutUnsubs.set(workspaceId, unsub);
          }
        } catch {
        }
      }
    }

    if (disposed || !enabled || pendingEligible.size === 0) {
      pollAttempts = 0;
      stopPollingTimer();
    } else {
      scheduleNextPoll();
    }
  };

  const logRpcDone = (agentId: AgentId, result: unknown): void => {
    const record =
      typeof result === "object" && result !== null
        ? (result as { ok?: unknown; error?: unknown })
        : null;
    logNextPromptClient({
      event: "rpc.done",
      agent: shortAgentId(agentId),
      ok: typeof record?.ok === "boolean" ? record.ok : true,
      error:
        typeof record?.error === "string" && record.error.length > 0
          ? record.error.slice(0, MAX_ERROR_MESSAGE_LENGTH)
          : null,
    });
  };

  const logRpcRejected = (agentId: AgentId, error: unknown): void => {
    logNextPromptClient({
      event: "rpc.done",
      agent: shortAgentId(agentId),
      ok: false,
      error: formatErrorMessage(error),
    });
  };

  const sendRefresh = (event: EligibleNextPromptEvent): boolean => {
    const normalizedTurnId =
      typeof event.turnId === "string" && event.turnId.length > 0 ? event.turnId : null;

    if (normalizedTurnId !== null) {
      const dedupeKey = `${event.agentId}\0${normalizedTurnId}`;
      if (triggeredTurnKeys.has(dedupeKey)) {
        return false;
      }
      rememberTurnKey(dedupeKey);
      void Promise.resolve(
        client.rpc(refreshNextPromptRpc, {
          agentId: event.agentId,
          workspaceId: event.workspaceId,
          auto: true,
          enqueue: true,
          turnId: event.turnId,
        }),
      ).then(
        (result) => {
          logRpcDone(event.agentId, result);
        },
        (error: unknown) => {
          logRpcRejected(event.agentId, error);
        },
      );
      return true;
    }

    if (inFlightNullTurnAgents.has(event.agentId)) {
      return false;
    }
    inFlightNullTurnAgents.add(event.agentId);
    void Promise.resolve(
      client.rpc(refreshNextPromptRpc, {
        agentId: event.agentId,
        workspaceId: event.workspaceId,
        auto: true,
        enqueue: true,
        turnId: event.turnId,
      }),
    )
      .then(
        (result) => {
          logRpcDone(event.agentId, result);
        },
        (error: unknown) => {
          logRpcRejected(event.agentId, error);
        },
      )
      .finally(() => {
        inFlightNullTurnAgents.delete(event.agentId);
      });
    return true;
  };

  const delayed = new Map<AgentId, ReturnType<typeof setTimeout>>();
  const cancelDelayed = (agentId: AgentId) => {
    const timer = delayed.get(agentId);
    if (timer !== undefined) clearTimeout(timer);
    return delayed.delete(agentId);
  };

  const draftPresent = (agentId: AgentId) => {
    const composer = client.composers({ agentId })[0] as { prompt?: unknown } | undefined;
    return typeof composer?.prompt === "string" && composer.prompt.trim().length > 0;
  };

  const triggerRefresh = (event: EligibleNextPromptEvent): boolean => {
    const { agentId } = event;
    cancelDelayed(agentId);
    if (draftPresent(agentId)) return false;
    if (!options?.focusDelayMs) return sendRefresh(event);
    delayed.set(agentId, setTimeout(() => {
      delayed.delete(agentId);
      if (disposed || !enabled || !inspectAgentFocus(client, agentId).focused || draftPresent(agentId)) return;
      sendRefresh(event);
    }, options.focusDelayMs));
    return true;
  };

  const rememberPending = (event: EligibleNextPromptEvent): void => {
    if (pendingEligible.has(event.agentId)) {
      pendingEligible.delete(event.agentId);
    }
    pendingEligible.set(event.agentId, {
      event,
      expiresAt: now() + PENDING_ELIGIBLE_TTL_MS,
    });
    while (pendingEligible.size > MAX_PENDING_ELIGIBLE) {
      const oldest = pendingEligible.keys().next().value;
      if (oldest === undefined) {
        break;
      }
      pendingEligible.delete(oldest);
    }
    pollAttempts = 0;
    syncWatchers();
  };

  const flushFocused = (via?: "layout" | "focus" | "poll"): void => {
    if (disposed || !enabled || pendingEligible.size === 0) {
      return;
    }

    const currentTime = now();
    let changed = false;

    for (const [agentId, entry] of Array.from(pendingEligible.entries())) {
      if (entry.expiresAt <= currentTime) {
        pendingEligible.delete(agentId);
        changed = true;
      }
    }

    const readyToTrigger: Array<{
      event: EligibleNextPromptEvent;
      focus: AgentFocusInspection;
    }> = [];
    for (const [agentId, entry] of Array.from(pendingEligible.entries())) {
      const focus = inspectAgentFocus(client, agentId);
      if (focus.focused) {
        pendingEligible.delete(agentId);
        changed = true;
        readyToTrigger.push({ event: entry.event, focus });
      }
    }

    if (changed) {
      syncWatchers();
    }

    for (const { event, focus } of readyToTrigger) {
      const triggered = triggerRefresh(event);
      logNextPromptClient({
        event: "eligible",
        agent: shortAgentId(event.agentId),
        focused: focus.focused,
        hasFocusedComposer: focus.hasFocusedComposer,
        hasTargetComposer: focus.hasTargetComposer,
        action: triggered ? "flush-trigger" : "deduped",
        ...(via ? { via } : {}),
      });
    }
  };

  const clearPending = (agentId: AgentId): boolean => {
    const canceled = cancelDelayed(agentId);
    if (!pendingEligible.delete(agentId)) {
      return canceled;
    }
    syncWatchers();
    return true;
  };

  const handleEligible = (event: EligibleNextPromptEvent): boolean => {
    if (disposed || !enabled) {
      return false;
    }

    const focus = inspectAgentFocus(client, event.agentId);
    if (focus.focused) {
      if (pendingEligible.delete(event.agentId)) {
        syncWatchers();
      }
      const triggered = triggerRefresh(event);
      logNextPromptClient({
        event: "eligible",
        agent: shortAgentId(event.agentId),
        focused: focus.focused,
        hasFocusedComposer: focus.hasFocusedComposer,
        hasTargetComposer: focus.hasTargetComposer,
        action: triggered ? "trigger" : "deduped",
      });
      return triggered;
    }

    const normalizedTurnId =
      typeof event.turnId === "string" && event.turnId.length > 0 ? event.turnId : null;
    if (normalizedTurnId !== null && triggeredTurnKeys.has(`${event.agentId}\0${normalizedTurnId}`)) {
      logNextPromptClient({
        event: "eligible",
        agent: shortAgentId(event.agentId),
        focused: focus.focused,
        hasFocusedComposer: focus.hasFocusedComposer,
        hasTargetComposer: focus.hasTargetComposer,
        action: "deduped",
      });
      return false;
    }

    cancelDelayed(event.agentId);
    rememberPending(event);
    logNextPromptClient({
      event: "eligible",
      agent: shortAgentId(event.agentId),
      focused: focus.focused,
      hasFocusedComposer: focus.hasFocusedComposer,
      hasTargetComposer: focus.hasTargetComposer,
      action: "pending",
    });
    return false;
  };

  const setEnabled = (nextEnabled: boolean): void => {
    if (disposed || enabled === nextEnabled) {
      return;
    }
    enabled = nextEnabled;
    if (!enabled) {
      for (const id of delayed.keys()) cancelDelayed(id);
      pendingEligible.clear();
      pollAttempts = 0;
      syncWatchers();
    }
  };

  const hasPending = (agentId: AgentId): boolean => {
    return !disposed && enabled && pendingEligible.has(agentId);
  };

  const dispose = (): void => {
    disposed = true;
    for (const id of delayed.keys()) cancelDelayed(id);
    pendingEligible.clear();
    pollAttempts = 0;
    syncWatchers();
    triggeredTurnKeys.clear();
    inFlightNullTurnAgents.clear();
  };

  return {
    handleEligible,
    clearPending,
    flushFocused,
    setEnabled,
    hasPending,
    dispose,
  };
}

export function getAgentState(
  agentId: string,
  clientOrStore: StoreSubscriptionClient | NextPromptStore,
): AgentSuggestionState | undefined {
  return resolveStore(clientOrStore).getAgentState(agentId);
}

export function getAllStates(
  clientOrStore: StoreSubscriptionClient | NextPromptStore,
): readonly AgentSuggestionState[] {
  return resolveStore(clientOrStore).getAllStates();
}

export function useAgentSuggestions(
  agentId: string,
  clientOrStore?: StoreSubscriptionClient | NextPromptStore,
): AgentSuggestionState | undefined {
  const contextStore = useContext(NextPromptStoreContext);
  const resolved = clientOrStore ? resolveStore(clientOrStore) : (contextStore ?? emptyStore);
  return useSyncExternalStore(
    resolved.subscribeStore,
    () => resolved.getAgentState(agentId),
    () => resolved.getAgentState(agentId),
  );
}

export function connectNextPromptStore(
  client: StoreSubscriptionClient,
  options?: ConnectNextPromptStoreOptions,
): () => void {
  const store = getInternalStore(client);
  const connectionToken = store.beginConnection();
  const unsubscribeEligible = options?.onEligible
    ? store.subscribeEligible(options.onEligible)
    : null;
  let stopped = false;

  const handle = client.subscribe(
    nextPromptSubscription,
    {},
    (event) => {
      if (stopped || !store.isCurrentConnection(connectionToken)) {
        return;
      }
      store.applyEvent(event);
    },
    {
      onClosed(closed) {
        logNextPromptClient({
          event: "subscribe.closed",
          error: closed.error ? formatErrorMessage(closed.error) : null,
        });
      },
    },
  );

  void handle.ready.then(
    () => {
      logNextPromptClient({ event: "subscribe.ready" });
    },
    (error: unknown) => {
      logNextPromptClient({
        event: "subscribe.error",
        error: formatErrorMessage(error),
      });
    },
  );

  return () => {
    if (stopped) {
      return;
    }
    stopped = true;
    unsubscribeEligible?.();
    handle();
    if (store.isCurrentConnection(connectionToken)) {
      store.clear();
    }
  };
}
