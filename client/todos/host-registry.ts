import type { RpcInput, RpcOutput } from "@getpaseo/plugin";
import type { PluginClientContext, PluginHostSummary } from "@getpaseo/plugin/client";
import { useSyncExternalStore } from "react";
import type { BotLauncher } from "../bots/launch";
import {
  captureTodo,
  createTodo,
  decideTodoDeletion,
  deleteTodo,
  updateTodo,
  watchTodoDeletions,
  watchTodos,
  type Todo,
  type TodoDeletion,
} from "../../shared/todos";

export type TodoHostActions = {
  createTodo(input: RpcInput<typeof createTodo>): Promise<RpcOutput<typeof createTodo>>;
  updateTodo(input: RpcInput<typeof updateTodo>): Promise<RpcOutput<typeof updateTodo>>;
  deleteTodo(input: RpcInput<typeof deleteTodo>): Promise<RpcOutput<typeof deleteTodo>>;
  decideTodoDeletion(input: RpcInput<typeof decideTodoDeletion>): Promise<RpcOutput<typeof decideTodoDeletion>>;
  captureTodo(input: RpcInput<typeof captureTodo>): Promise<RpcOutput<typeof captureTodo>>;
};

export type TodoHost = TodoHostActions & {
  hostId: string;
  todos: readonly Todo[];
  loading: boolean;
  error: string | null;
  deletionRequests: readonly TodoDeletion[];
  deletionError: string | null;
  openDraft?: BotLauncher["openDraft"];
};

export type TodoHostSource = {
  hostId: string;
  value: TodoHost;
};

export type TodoHostRegistry = {
  read(): ReadonlyMap<string, TodoHost>;
  subscribe(listener: () => void): () => void;
  register(): {
    update(source: TodoHostSource | null): void;
    dispose(): void;
  };
};

export function createTodoHostRegistry(): TodoHostRegistry {
  const sources = new Map<symbol, TodoHostSource | null>();
  const listeners = new Set<() => void>();
  let snapshot: ReadonlyMap<string, TodoHost> = new Map();

  function publish() {
    const next = new Map<string, TodoHost>();
    for (const source of sources.values()) {
      if (source) next.set(source.hostId, source.value);
    }
    if (next.size === snapshot.size && [...next].every(([id, value]) => snapshot.get(id) === value)) {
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
      const token = Symbol();
      sources.set(token, null);
      return {
        update(source: TodoHostSource | null) {
          if (!sources.has(token)) return;
          sources.set(token, source);
          publish();
        },
        dispose() {
          if (sources.delete(token)) publish();
        },
      };
    },
  };
}

const TODO_HOSTS_KEY = Symbol.for("paseo-plus.todo-hosts.v1");
const runtime = globalThis as typeof globalThis & {
  [TODO_HOSTS_KEY]?: TodoHostRegistry;
};

export const todoHosts: TodoHostRegistry =
  runtime[TODO_HOSTS_KEY] ??= createTodoHostRegistry();

export function useTodoHosts(): ReadonlyMap<string, TodoHost> {
  return useSyncExternalStore(todoHosts.subscribe, todoHosts.read, todoHosts.read);
}

export function getTodoHost(hostId: string): TodoHost | undefined {
  return todoHosts.read().get(hostId);
}

export type TodoHostClient = Pick<PluginClientContext, "rpc" | "subscribe"> & {
  paseo?: {
    hosts?: {
      list(): Promise<{ self: { serverId: string } }>;
    };
  };
};

export type ConnectTodoHostOptions = {
  registry?: TodoHostRegistry;
  hostId?: string;
  openDraft?: BotLauncher["openDraft"];
  baseRetryDelayMs?: number;
  maxRetryDelayMs?: number;
};

export function connectTodoHost(
  client: TodoHostClient,
  options: ConnectTodoHostOptions = {},
): () => void {
  const registry = options.registry ?? todoHosts;
  const openDraft = options.openDraft;
  const baseRetryDelayMs = options.baseRetryDelayMs ?? 500;
  const maxRetryDelayMs = options.maxRetryDelayMs ?? 30_000;
  const source = registry.register();

  const actions: TodoHostActions = {
    createTodo: (input) => client.rpc(createTodo, input),
    updateTodo: (input) => client.rpc(updateTodo, input),
    deleteTodo: (input) => client.rpc(deleteTodo, input),
    decideTodoDeletion: (input) => client.rpc(decideTodoDeletion, input),
    captureTodo: (input) => client.rpc(captureTodo, input),
  };

  let disposed = false;
  let hostId: string | null = options.hostId?.trim() || null;
  let todos: readonly Todo[] = [];
  let loading = true;
  let error: string | null = null;
  let deletionRequests: readonly TodoDeletion[] = [];
  let deletionError: string | null = null;

  let hostTimer: ReturnType<typeof setTimeout> | undefined;
  let hostFailures = 0;

  let todosSub: ReturnType<PluginClientContext["subscribe"]> | undefined;
  let todosTimer: ReturnType<typeof setTimeout> | undefined;
  let todosGen = 0;
  let todosFailures = 0;

  let deletionsSub: ReturnType<PluginClientContext["subscribe"]> | undefined;
  let deletionsTimer: ReturnType<typeof setTimeout> | undefined;
  let deletionsGen = 0;
  let deletionsFailures = 0;

  function publish() {
    if (disposed || !hostId) return;
    source.update({
      hostId,
      value: {
        ...actions,
        hostId,
        todos,
        loading,
        error,
        deletionRequests,
        deletionError,
        ...(openDraft ? { openDraft } : {}),
      },
    });
  }

  function resolveHostId() {
    if (disposed || hostId) return;
    const listHosts = client.paseo?.hosts?.list;
    if (typeof listHosts !== "function") return;
    void listHosts().then(
      (result) => {
        if (disposed) return;
        const id = result?.self?.serverId?.trim();
        if (id) {
          hostId = id;
          hostFailures = 0;
          publish();
          return;
        }
        const delay = Math.min(maxRetryDelayMs, baseRetryDelayMs * 2 ** hostFailures);
        hostFailures = Math.min(hostFailures + 1, 6);
        hostTimer = setTimeout(resolveHostId, delay);
      },
      () => {
        if (disposed) return;
        const delay = Math.min(maxRetryDelayMs, baseRetryDelayMs * 2 ** hostFailures);
        hostFailures = Math.min(hostFailures + 1, 6);
        hostTimer = setTimeout(resolveHostId, delay);
      },
    );
  }

  function disconnectTodos() {
    todosGen += 1;
    clearTimeout(todosTimer);
    todosTimer = undefined;
    const old = todosSub;
    todosSub = undefined;
    void old?.release().catch(() => {});
  }

  function subscribeTodos() {
    if (disposed) return;
    disconnectTodos();
    const token = todosGen;
    function retry() {
      if (disposed || token !== todosGen) return;
      disconnectTodos();
      todos = [];
      loading = false;
      error = "待办连接已中断，请重新打开。";
      publish();
      const delay = Math.min(maxRetryDelayMs, baseRetryDelayMs * 2 ** todosFailures);
      todosFailures = Math.min(todosFailures + 1, 6);
      todosTimer = setTimeout(subscribeTodos, delay);
    }
    try {
      const sub = client.subscribe(
        watchTodos,
        {},
        (snapshot) => {
          if (disposed || token !== todosGen) return;
          todosFailures = 0;
          todos = snapshot.todos;
          loading = false;
          error = snapshot.error ?? null;
          publish();
        },
        { onClosed: () => retry() },
      );
      void sub.ready.catch(() => retry());
      if (!disposed && token === todosGen) {
        todosSub = sub;
      } else {
        void sub.release().catch(() => {});
      }
    } catch {
      retry();
    }
  }

  function disconnectDeletions() {
    deletionsGen += 1;
    clearTimeout(deletionsTimer);
    deletionsTimer = undefined;
    const old = deletionsSub;
    deletionsSub = undefined;
    void old?.release().catch(() => {});
  }

  function subscribeDeletions() {
    if (disposed) return;
    disconnectDeletions();
    const token = deletionsGen;
    function retry() {
      if (disposed || token !== deletionsGen) return;
      disconnectDeletions();
      deletionRequests = [];
      deletionError = "删除请求连接中断，请重新打开待办。";
      publish();
      const delay = Math.min(maxRetryDelayMs, baseRetryDelayMs * 2 ** deletionsFailures);
      deletionsFailures = Math.min(deletionsFailures + 1, 6);
      deletionsTimer = setTimeout(subscribeDeletions, delay);
    }
    try {
      const sub = client.subscribe(
        watchTodoDeletions,
        {},
        (event) => {
          if (disposed || token !== deletionsGen) return;
          deletionsFailures = 0;
          deletionRequests = event.requests;
          deletionError = null;
          publish();
        },
        { onClosed: () => retry() },
      );
      void sub.ready.catch(() => retry());
      if (!disposed && token === deletionsGen) {
        deletionsSub = sub;
      } else {
        void sub.release().catch(() => {});
      }
    } catch {
      retry();
    }
  }

  if (hostId) publish();
  else resolveHostId();
  subscribeTodos();
  subscribeDeletions();

  return () => {
    if (disposed) return;
    disposed = true;
    clearTimeout(hostTimer);
    hostTimer = undefined;
    disconnectTodos();
    disconnectDeletions();
    source.dispose();
  };
}

export function buildTodoHostLabels(
  hosts: readonly PluginHostSummary[],
  fallback?: { id: string; label?: string },
): Map<string, string> {
  const raw = new Map<string, string>();
  for (const item of hosts) {
    raw.set(item.serverId, item.label.trim() || item.serverId);
  }
  if (fallback && !raw.has(fallback.id)) {
    raw.set(fallback.id, fallback.label?.trim() || fallback.id);
  }
  const counts = new Map<string, number>();
  for (const label of raw.values()) {
    counts.set(label, (counts.get(label) ?? 0) + 1);
  }
  const resolved = new Map<string, string>();
  for (const [id, label] of raw) {
    resolved.set(id, (counts.get(label) ?? 0) > 1 ? `${label} (${id})` : label);
  }
  return resolved;
}

export function isTodoHostOnline(
  hosts: readonly PluginHostSummary[],
  hostId: string,
): boolean {
  const summary = hosts.find((item) => item.serverId === hostId);
  return !summary || summary.status === "online";
}

export function countOpenTodos(todos: readonly Todo[]): number {
  let count = 0;
  for (const todo of todos) {
    if (todo.status !== "done" && todo.status !== "canceled") {
      count += 1;
    }
  }
  return count;
}

export type FleetTodosSidebarSummary = {
  openCount: number;
  hasError: boolean;
  errorHostIds: string[];
};

export function summarizeFleetTodos(
  registeredHosts: ReadonlyMap<string, TodoHost>,
  hosts: readonly PluginHostSummary[],
): FleetTodosSidebarSummary {
  let openCount = 0;
  const errorHostIds: string[] = [];
  const hostStatus = new Map(hosts.map((item) => [item.serverId, item.status]));

  for (const [hostId, entry] of registeredHosts) {
    const status = hostStatus.get(hostId);
    if (status === "offline") continue;
    if (status === "error" || entry.error) {
      errorHostIds.push(hostId);
      if (!entry.error || entry.todos.length > 0) {
        if (status !== "error") {
          openCount += countOpenTodos(entry.todos);
        }
      }
      continue;
    }
    openCount += countOpenTodos(entry.todos);
  }

  for (const summary of hosts) {
    if (summary.status === "error" && !registeredHosts.has(summary.serverId)) {
      errorHostIds.push(summary.serverId);
    }
  }

  return {
    openCount,
    hasError: errorHostIds.length > 0,
    errorHostIds,
  };
}
