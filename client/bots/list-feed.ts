import type { PluginClientContext } from "@getpaseo/plugin/client";
import type { z } from "zod";
import { watchBotsSubscription, type botListSchema } from "../../shared/bots";

type Snapshot = z.output<typeof botListSchema>;
type State = { snapshot: Snapshot | null; error: string | null };
const initial: State = { snapshot: null, error: null };

export function createBotListFeed(client: Pick<PluginClientContext, "subscribe">) {
  const listeners = new Set<() => void>();
  let state = initial;
  let generation = 0;
  let handle: ReturnType<typeof client.subscribe> | undefined;
  let timeout: ReturnType<typeof setTimeout> | undefined;
  let release: ReturnType<typeof setTimeout> | undefined;
  let disposed = false;

  function notify(next: State) {
    state = next;
    for (const listener of listeners) listener();
  }

  function stop() {
    generation++;
    clearTimeout(timeout);
    clearTimeout(release);
    const previous = handle;
    handle = undefined;
    void previous?.release().catch(() => {});
  }

  function connect() {
    if (disposed || !listeners.size) return;
    stop();
    const token = generation;
    const fail = (error: string) => {
      if (generation !== token) return;
      stop();
      notify({ snapshot: null, error });
    };
    if (state !== initial) notify(initial);
    timeout = setTimeout(() => fail("加载 Bot 列表超时"), 10000);
    try {
      const sub = client.subscribe(watchBotsSubscription, {}, snapshot => {
        if (token !== generation) return;
        clearTimeout(timeout);
        if (snapshot.error) return fail(snapshot.error);
        if (!snapshot.hostId && !snapshot.layoutPreview) return fail("无法确认 Bot 列表所属宿主");
        notify({ snapshot, error: null });
      }, { onClosed: ({ error }) => fail(error ? "无法订阅 Bot 列表" : "Bot 列表连接已关闭") });
      void sub.ready.catch(() => fail("无法订阅 Bot 列表"));
      if (token === generation) handle = sub;
      else void sub.release().catch(() => {});
    } catch {
      fail("无法订阅 Bot 列表");
    }
  }

  function subscribe(listener: () => void) {
    if (disposed) return () => {};
    clearTimeout(release);
    listeners.add(listener);
    if (listeners.size === 1 && !handle) connect();
    return () => {
      if (!listeners.delete(listener) || listeners.size) return;
      release = setTimeout(() => {
        stop();
        state = initial;
      }, 300);
    };
  }

  function dispose() {
    disposed = true;
    stop();
    listeners.clear();
    state = initial;
  }

  return { read: () => state, subscribe, retry: connect, dispose };
}
