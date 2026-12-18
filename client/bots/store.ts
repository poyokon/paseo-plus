import { usePaseo, useRpc, useSubscription } from "@getpaseo/plugin/client";
import { useMemo, useState, useSyncExternalStore } from "react";
import {
  adoptBotAgentRpc, closeBotThreadRpc, createBotRpc, createBotThreadRpc, deleteBotRpc, ensureBotAgentRpc,
  handoffBotThreadRpc, markBotReadRpc, readBotHandoffRpc, renameBotThreadRpc, selectBotThreadRpc, updateBotRpc,
  watchBotsSubscription, type BotRecord,
} from "../../shared/bots";

import { applyTimelineEvent, applyTimelinePage, emptyTimeline, type BotHandle, type TimelineState } from "./timeline";

const noBots: BotRecord[] = [];

export function useBots() {
  const [snapshot, setSnapshot] = useState<{ bots: BotRecord[]; error: string | null; hostId: string | null } | null>(null);
  const subscription = useSubscription(watchBotsSubscription, {}, setSnapshot);
  const error = subscription.status === "error" ? "无法订阅 Bot 列表"
    : subscription.status === "closed" ? "Bot 列表连接已关闭" : snapshot?.error ?? null;
  return {
    bots: snapshot?.bots ?? noBots,
    hostId: snapshot?.hostId ?? null,
    loading: !snapshot && !error,
    error,
    create: useRpc(createBotRpc),
    update: useRpc(updateBotRpc),
    remove: useRpc(deleteBotRpc),
    adopt: useRpc(adoptBotAgentRpc),
    handoff: useRpc(handoffBotThreadRpc),
    readHandoff: useRpc(readBotHandoffRpc),
    markRead: useRpc(markBotReadRpc),
    ensure: useRpc(ensureBotAgentRpc),
    createThread: useRpc(createBotThreadRpc),
    selectThread: useRpc(selectBotThreadRpc),
    closeThread: useRpc(closeBotThreadRpc),
    renameThread: useRpc(renameBotThreadRpc),
  };
}
export type Bots = ReturnType<typeof useBots>;

type ThreadSnapshot = {
  timeline: TimelineState;
  agent: ReturnType<BotHandle["current"]>;
  queue: Awaited<ReturnType<BotHandle["queue"]["list"]>> | null;
  queueError: string | null;
  loading: boolean;
  error: string | null;
};

function errorText(error: unknown) {
  return error instanceof Error ? error.message : "会话请求失败";
}

type ThreadHandle = Pick<BotHandle, "subscribe"> & {
  timeline: Pick<BotHandle["timeline"], "subscribe" | "refetch">;
  queue: Pick<BotHandle["queue"], "subscribe">;
};

export function threadStore(handle: ThreadHandle | null) {
  let snapshot: ThreadSnapshot = {
    timeline: emptyTimeline, agent: null, queue: null, queueError: null, loading: !!handle, error: null,
  };
  let listener: (() => void) | undefined;
  let disconnect: (() => void) | undefined;
  let syncRequest = 0;
  let pageRequest = 0;
  let agentVersion = 0;

  function publish(patch: Partial<ThreadSnapshot>) {
    snapshot = { ...snapshot, ...patch };
    listener?.();
  }

  async function sync(fromTail = false) {
    if (!handle || !listener) return;
    const request = ++syncRequest;
    ++pageRequest;
    publish({ loading: true, error: null });
    const isCurrent = () => listener && request === syncRequest;
    let cursor = fromTail ? null : snapshot.timeline.end;
    try {
      for (;;) {
        const { generation } = snapshot.timeline;
        const version = agentVersion;
        const direction = cursor ? "after" : "tail";
        const page = await handle.timeline.refetch({ direction, cursor: cursor ?? undefined, limit: 60, projection: "canonical" });
        if (!isCurrent()) return;
        if (page.error) throw new Error(page.error);
        const timeline = applyTimelinePage(snapshot.timeline, page, direction, generation);
        publish({ timeline, agent: version === agentVersion ? page.agent ?? snapshot.agent : snapshot.agent });
        if (timeline.needsRefetch) {
          cursor = null;
          continue;
        }
        if (!page.hasNewer || !page.endCursor || page.endCursor.seq === cursor?.seq) break;
        cursor = page.endCursor;
      }
    } catch (error) {
      if (isCurrent()) publish({ error: errorText(error) });
    } finally {
      if (isCurrent()) publish({ loading: false });
    }
  }

  async function older() {
    const { start, generation, hasOlder } = snapshot.timeline;
    if (!handle || !listener || !start || !hasOlder || snapshot.loading) return;
    const request = ++pageRequest;
    publish({ loading: true, error: null });
    try {
      const page = await handle.timeline.refetch({ direction: "before", cursor: start, limit: 60, projection: "canonical" });
      if (!listener || request !== pageRequest) return;
      if (page.error) throw new Error(page.error);
      const timeline = applyTimelinePage(snapshot.timeline, page, "before", generation);
      publish({ timeline });
      if (timeline.needsRefetch) void sync(true);
    } catch (error) {
      if (request === pageRequest) publish({ error: errorText(error) });
    } finally {
      if (request === pageRequest) publish({ loading: false });
    }
  }

  function stopTimeline() {
    const stop = disconnect;
    disconnect = undefined;
    ++syncRequest;
    ++pageRequest;
    stop?.();
  }

  function timelineFailed(error: string) {
    stopTimeline();
    publish({ loading: false, error });
  }

  function connect() {
    if (!handle || !listener || disconnect) return;
    publish({ loading: true, error: null });
    const stop = handle.timeline.subscribe((event) => {
      if (event.event.type === "error") {
        timelineFailed(event.event.error);
        return;
      }
      const timeline = applyTimelineEvent(snapshot.timeline, event);
      publish({ timeline });
      if (event.event.type === "replacement" || event.event.type === "subscription_restored") {
        void sync(event.event.type === "replacement");
      }
    });
    disconnect = stop;
    void stop.ready.then(
      () => { if (disconnect === stop) void sync(); },
      (error) => {
        if (disconnect === stop) timelineFailed(errorText(error));
      },
    );
  }

  return {
    read: () => snapshot,
    subscribe(notify: () => void) {
      listener = notify;
      if (!handle) return () => { listener = undefined; };
      connect();
      const stopAgent = handle.subscribe((update) => {
        ++agentVersion;
        publish({ agent: update.kind === "upsert" ? update.agent : null });
      });
      const stopQueue = handle.queue.subscribe(
        (queue) => publish({ queue, queueError: null }),
        { onError: (error) => publish({ queueError: errorText(error) }) },
      );
      return () => {
        listener = undefined;
        stopTimeline();
        stopAgent();
        stopQueue();
      };
    },
    older,
    refresh: () => disconnect ? sync() : connect(),
  };
}

export function useBotHandle(agentId: string | null, hostId: string | null): BotHandle | null {
  const paseo = usePaseo();
  return useMemo(() => agentId && hostId ? paseo.agents.ref({ kind: "agent", id: agentId, hostId, key: JSON.stringify([hostId, agentId]) }) : null,
    [paseo, agentId, hostId]);
}

export function useBotThread(handle: BotHandle | null) {
  const store = useMemo(() => threadStore(handle), [handle]);
  return { ...useSyncExternalStore(store.subscribe, store.read, store.read), older: store.older, refresh: store.refresh };
}

export function useTailPreview(handle: BotHandle | null, activity: string | null) {
  const store = useMemo(() => {
    let preview: { text: string; activity: string } | null = null;
    return {
      read: () => preview,
      subscribe(notify: () => void) {
        let active = true;
        if (activity) void handle?.timeline.refetch({ direction: "tail", limit: 8 }).then((page) => {
          if (!active || page.error) return;
          const last = page.entries.findLast(({ item }) => item.type === "assistant_message" || item.type === "user_message");
          if (last && (last.item.type === "assistant_message" || last.item.type === "user_message")) {
            preview = { text: last.item.text, activity };
            notify();
          }
        }).catch(() => {});
        return () => { active = false; };
      },
    };
  }, [handle, activity]);
  return useSyncExternalStore(store.subscribe, store.read, store.read);
}
