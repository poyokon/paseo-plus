import { botBindingIssue, boundBotId, isExcludedBotSession, type BotRecord } from "../../shared/bots";
import { formatBotRpcError } from "./model";
import { toolMessage, type ChatMessage as Message } from "./chat-display";
import type { BotHandle, Bots } from "./store";

type Page = Awaited<ReturnType<BotHandle["timeline"]["refetch"]>>;
type Entry = Page["entries"][number];
type Agent = NonNullable<ReturnType<BotHandle["current"]>>;
export type ChatState = {
  messages: Message[];
  readOnlyReason?: string;
  agent?: Agent;
  loading: boolean;
  loadingOlder?: boolean;
  queue?: { held: boolean; count: number; first: string };
  error?: string;
  onLoadOlder?: () => void;
};

function project(entries: Entry[], epoch: string, running: boolean) {
  return entries.flatMap<Message>(({ item, seqStart }, index) => {
    const id = epoch + ":" + seqStart;
    switch (item.type) {
      case "user_message": return [{ id, role: "user", text: item.text,
        ...(item.images?.length ? { imageCount: item.images.length } : {}) }];
      case "assistant_message": return [{ id, role: "assistant", text: item.text, messageId: item.messageId, pending: running && index === entries.length - 1 }];
      case "tool_call": {
        const detail = item.detail;
        return [toolMessage(id, item.name, item.status, detail?.type, detail?.type === "shell" ? detail.exitCode : undefined)];
      }
      case "error":
      case "notification": return [{ id, role: "system", text: item.message }];
      default: return [];
    }
  });
}

export function observeChat(handle: BotHandle, chat: Bots["chat"], hostId: string, bot: BotRecord, agentId: string,
  publish: (state: ChatState) => void) {
  let closed = false;
  let stopAgent: (() => void) | undefined;
  let stopQueue: (() => void) | undefined;
  let queue: ChatState["queue"];
  let stopTimeline: (() => void) | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let agent: Agent | undefined;
  let workspaceId: string | undefined;
  let serverReason: string | undefined;
  const readOnlyReason = () => serverReason ?? (agent && botBindingIssue(bot, agent)) ?? undefined;
  let entries: Entry[] = [];
  let start: Page["startCursor"] = null;
  let end: Page["endCursor"] = null;
  let older = false;
  let busy = false;
  let generation = 0;
  let queued: "tail" | "after" | undefined;
  const cancelScheduled = () => {
    clearTimeout(timer);
    timer = undefined;
  };
  const dispose = () => {
    if (closed) return;
    closed = true;
    cancelScheduled();
    stopQueue?.();
    stopTimeline?.();
    stopAgent?.();
  };
  const fail = (error: unknown) => {
    if (closed) return;
    dispose();
    publish({ messages: [], loading: false, error: formatBotRpcError(error, "无法读取会话") });
  };
  const check = (value: Agent | null | undefined) => {
    if (!value || value.archivedAt) {
      fail(value ? "会话已归档" : "会话不存在");
      return false;
    }
    if (value.id !== agentId || value.workspaceId !== workspaceId || value.internal ||
        boundBotId(value) !== bot.id || isExcludedBotSession(value)) {
      fail("会话归属或工作区不匹配");
      return false;
    }
    return true;
  };
  let ready = false;
  let listening = false;
  let updates = 0;
  let loadingOlder = false;
  const emit = () => {
    if (!closed && ready) publish({ messages: project(entries, end?.epoch ?? "", agent?.status === "running"),
      agent, readOnlyReason: readOnlyReason(), queue, loading: false, loadingOlder, onLoadOlder: older && start ? loadOlder : undefined });
  };
  function loadOlder() {
    if (!closed && !busy && older && start) void sync("before");
  }
  async function sync(direction: "tail" | "after" | "before") {
    if (closed || !listening) return;
    if (busy) {
      if (direction !== "before" && queued !== "tail") queued = direction;
      return;
    }
    busy = true;
    const run = generation;
    try {
      if (direction === "before") { loadingOlder = true; emit(); }
      if (direction === "after" && !end) direction = "tail";
      for (let count = 0; count < 32; count++) {
        const cursor = direction === "before" ? start : direction === "after" ? end : null;
        const beforeUpdates = updates;
        const page = await handle.timeline.refetch({ direction, cursor: cursor ?? undefined, limit: 60, projection: "projected" });
        if (closed || run !== generation) return;
        if (page.error || page.agentId !== agentId) throw new Error(page.error || "会话不匹配");
        if (page.agent && !check(page.agent)) return;
        if (page.agent && beforeUpdates === updates && direction !== "before") agent = page.agent;
        if (cursor && (page.reset || page.gap || page.staleCursor || page.epoch !== cursor.epoch || page.retirements?.length)) {
          direction = "tail";
          continue;
        }
        if (direction === "tail") entries = [];
        const merged = new Map(entries.map(entry => [entry.seqStart, entry]));
        for (const entry of page.entries) {
          const previous = merged.get(entry.seqStart);
          if (!previous || previous.seqEnd <= entry.seqEnd) merged.set(entry.seqStart, entry);
        }
        entries = [...merged.values()].sort((a, b) => a.seqStart - b.seqStart);
        if (direction !== "after") {
          start = page.startCursor;
          older = page.hasOlder && (!cursor || !!start && start.seq < cursor.seq);
        }
        if (direction !== "before") end = page.endCursor ?? (direction === "after" ? end : null);
        loadingOlder = false;
        ready = true;
        emit();
        if (direction === "before" || !page.hasNewer) return;
        if (!end || (cursor && end.seq <= cursor.seq)) throw new Error("时间线游标未前进");
        direction = "after";
      }
      throw new Error("历史变更过多，请重新加载");
    } catch (error) {
      if (run === generation) fail(error);
    } finally {
      busy = false;
      const next = queued;
      queued = undefined;
      if (next && !closed) void sync(next);
    }
  }
  function schedule() {
    if (closed || !listening || timer) return;
    timer = setTimeout(() => { timer = undefined; void sync("after"); }, 100);
  }
  async function authorize() {
    const access = await chat({ id: bot.id, hostId, agentId });
    if (closed) return;
    if (access.status === "ended") throw new Error("话题已结束、已归档或不存在");
    if (access.agentId !== agentId || (access.status !== "ready" && access.status !== "readonly") ||
        (workspaceId && workspaceId !== access.workspaceId)) {
      throw new Error("会话验证失败");
    }
    workspaceId = access.workspaceId;
    serverReason = access.status === "readonly" ? access.reason : undefined;
  }
  async function refreshAgent() {
    const beforeUpdates = updates;
    const snapshot = await handle.refresh();
    if (closed || !check(snapshot?.agent)) return;
    if (beforeUpdates === updates) agent = snapshot?.agent;
  }
  function watchQueue() {
    if (!handle.queue?.subscribe) return;
    const run = generation;
    const clear = () => {
      if (closed || run !== generation) return;
      queue = undefined;
      emit();
    };
    try {
      stopQueue = handle.queue.subscribe(({ items, held }) => {
        if (closed || run !== generation) return;
        queue = items.length ? { held, count: items.length, first: items[0].text } : undefined;
        emit();
      }, { onError: clear });
    } catch { clear(); }
  }
  async function restore(run: number) {
    await authorize();
    if (closed || run !== generation) return;
    await refreshAgent();
    if (closed || run !== generation) return;
    listening = true;
    watchQueue();
    void sync("tail");
  }
  async function startListening() {
    await authorize();
    if (closed) return;
    stopAgent = handle.subscribe(update => {
      if (closed) return;
      if (update.kind === "remove") return fail("会话已移除");
      if (!check(update.agent)) return;
      updates++;
      agent = update.agent;
      emit();
    });
    if (closed) return stopAgent();
    await refreshAgent();
    if (closed) return;
    const subscription = handle.timeline.subscribe(({ event }) => {
      if (closed) return;
      if (event.type === "error") return fail(event.error);
      if (event.type === "subscription_restored") {
        cancelScheduled();
        listening = ready = false;
        queued = undefined;
        publish({ messages: [], loading: true });
        const run = ++generation;
        stopQueue?.();
        stopQueue = undefined;
        queue = undefined;
        void restore(run).catch(error => { if (run === generation) fail(error); });
        return;
      }
      if (!listening) return;
      if (event.type === "replacement" || event.type === "rewind") {
        cancelScheduled();
        generation++;
        ready = false;
        stopQueue?.();
        queue = undefined;
        watchQueue();
        publish({ messages: [], loading: true });
        void sync("tail");
      } else schedule();
    });
    stopTimeline = subscription;
    if (closed) {
      void subscription.ready?.catch(() => {});
      return subscription();
    }
    await subscription.ready;
    if (!closed && !generation) { listening = true; watchQueue(); void sync("tail"); }
  }
  void startListening().catch(fail);
  return {
    dispose, refresh: schedule,
    canSend: (checkOnly = false) => !closed && ready && !!agent && !readOnlyReason() &&
      (checkOnly || (!agent.pendingPermissions?.length && agent.attentionReason !== "permission")),
  };
}
