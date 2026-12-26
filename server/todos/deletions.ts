import { randomUUID } from "node:crypto";
import type { AgentToolContext, PluginServerContext } from "@getpaseo/plugin/server";
import { decideTodoDeletion, watchTodoDeletions, type Todo, type TodoDeletion } from "../../shared/todos";
import type { TodoStore } from "./store";

type Pending = {
  request: TodoDeletion;
  todo: Todo;
  expires: number;
  timer: ReturnType<typeof setTimeout>;
};

export function registerDeletions(server: PluginServerContext, store: TodoStore) {
  const pending = new Map<string, Pending>();
  const listeners = new Set<() => void>();
  let disposed = false;

  function discard(id: string) {
    const entry = pending.get(id);
    if (!entry) return;
    clearTimeout(entry.timer);
    pending.delete(id);
    for (const notify of listeners) notify();
  }

  server.handle(watchTodoDeletions, (_, { push, signal }) => {
    if (disposed || signal.aborted) return;
    let tail = Promise.resolve();
    const stop = () => {
      listeners.delete(send);
      signal.removeEventListener("abort", stop);
    };
    const send = () => {
      const requests = Array.from(pending.values(), entry => entry.request);
      tail = tail.then(() => listeners.has(send) ? push({ requests }) : undefined).catch(stop);
    };
    listeners.add(send);
    signal.addEventListener("abort", stop, { once: true });
    send();
  });

  server.handle(decideTodoDeletion, async ({ id, requestId, approve }) => {
    const entry = pending.get(id);
    if (!entry || entry.request.requestId !== requestId) throw new Error("删除请求无效或已处理。");
    discard(id);
    if (approve !== true) return { deleted: false };
    if (Date.now() >= entry.expires) throw new Error("删除请求已过期。");
    return store.remove(id, entry.todo);
  });

  return {
    async request({ id }: { id: string }, { agent, signal }: AgentToolContext) {
      const todo = await store.get(id);
      if (disposed || signal.aborted) throw new Error("会话已结束。");
      const previous = pending.get(id);
      if (previous && previous.expires > Date.now() && JSON.stringify(previous.todo) === JSON.stringify(todo)) {
        throw new Error("此待办已有删除请求，请用户在待办页处理。");
      }
      discard(id);
      const request = { id, title: todo.title, source: todo.source, agentId: agent.id, requestId: randomUUID() };
      const ttl = 5 * 60_000;
      const timer = setTimeout(() => discard(id), ttl);
      (timer as unknown as { unref?: () => void }).unref?.();
      pending.set(id, { request, todo, expires: Date.now() + ttl, timer });
      for (const notify of listeners) notify();
      return { id, deleted: false, pending: true, message: "尚未删除。请用户在五分钟内打开待办页核对并确认。" };
    },
    dispose() {
      disposed = true;
      listeners.clear();
      for (const entry of pending.values()) clearTimeout(entry.timer);
      pending.clear();
    },
  };
}
