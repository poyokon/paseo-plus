import type { Outgoing } from "./launch";
import { messageIds, redactHandoff } from "../../shared/bot-messages";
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
  queuedIds?: readonly string[];
  queuedTexts?: readonly string[];
  queue?: { held: boolean; count: number; first: string };
  error?: string;
  onLoadOlder?: () => void;
};

export function reconcileOutgoing(state: ChatState, outgoing: Outgoing[]) {
  const pending: Outgoing[] = [];
  const visible: Outgoing[] = [];
  const consumed = new Set<string>();
  if (!outgoing.length) return { pending, visible, consumed };
  const known = new Set(state.queuedIds);
  const receipts = new Set(outgoing.map(item => item.messageId).filter(Boolean));
  const candidates = new Set<number>();
  const positions = new Map<string, number>();
  state.messages.forEach((row, index) => {
    positions.set(row.id, index);
    if (row.role !== "user") return;
    const ids = messageIds(row);
    for (const id of ids) known.add(id);
    if (ids.some(id => receipts.has(id))) consumed.add(row.id);
    else candidates.add(index);
  });
  for (const item of outgoing) {
    if (item.messageId && known.has(item.messageId)) continue;
    const after = item.afterRow ? positions.get(item.afterRow) : -1;
    const match = after === undefined ? undefined : [...candidates].find(index => {
      const row = state.messages[index];
      return index > after && !item.previousIds?.has(row.id) && (!item.messageId || !row.clientMessageId) &&
        !messageIds(row).some(id => item.previousIds?.has(id)) &&
        row.text === item.text && (row.imageCount ?? 0) === (item.imageCount ?? 0);
    });
    if (match !== undefined) {
      candidates.delete(match);
      if (item.delivery === "等待同步") {
        consumed.add(state.messages[match].id);
        continue;
      }
    }
    pending.push(item);
    const earlyQueue = !item.messageId && state.queuedIds?.some((id, index) =>
      !item.previousIds?.has(id) && !receipts.has(id) && state.queuedTexts?.[index] === item.text);
    if (match === undefined && !earlyQueue) visible.push(item);
  }
  return { pending, visible, consumed };
}

function projectEntry(item: Entry["item"], id: string, pending: boolean): Message | undefined {
  switch (item.type) {
    case "user_message": return { id, role: "user", text: item.text,
      ...(item.messageId ? { messageId: item.messageId } : {}),
      ...("clientMessageId" in item && typeof item.clientMessageId === "string" ? { clientMessageId: item.clientMessageId } : {}),
      ...(item.images?.length ? { imageCount: item.images.length } : {}) };
    case "assistant_message": return { id, role: "assistant", text: item.text, messageId: item.messageId, pending };
    case "tool_call": {
      const detail = item.detail;
      return toolMessage(id, item.name, item.status, detail?.type, detail?.type === "shell" ? detail.exitCode : undefined);
    }
    case "error":
    case "notification": return { id, role: "system", text: item.message };
  }
}

function project(entries: Entry[], epoch: string, running: boolean, previous: Message[] = [], previousEntries?: Entry[]) {
  const rows: Message[] = [];
  const byId = new Map(previous.map(row => [row.id, row]));
  for (const [index, { item, seqStart }] of entries.entries()) {
    const id = epoch + ":" + seqStart;
    const old = byId.get(id);
    const pending = running && index === entries.length - 1;
    if (old && entries[index] === previousEntries?.[index] && (old.role !== "assistant" || old.pending === pending)) {
      rows.push(old);
      continue;
    }
    const next = projectEntry(item, id, pending);
    if (!next) continue;
    rows.push(old && old.role === next.role && old.text === next.text && old.pending === next.pending &&
      old.imageCount === next.imageCount && old.messageId === next.messageId && old.clientMessageId === next.clientMessageId &&
      old.tool?.name === next.tool?.name && old.tool?.label === next.tool?.label && old.tool?.status === next.tool?.status
      ? old : next);
  }
  return previous.length === rows.length && rows.every((row, index) => row === previous[index]) ? previous : rows;
}

export type ForkContext = { quote: string; count: number; shortened: boolean };

export function canFork(message: Message) {
  return !message.pending && (message.role === "assistant" || message.role === "user") &&
    (!!message.text.trim() || !!message.imageCount) &&
    !(message.role === "user" && /^\[paseo-plus:(?!bot-fork\])/.test(message.text));
}

function quoteHistory(rows: Message[], incomplete: boolean): ForkContext {
  const lines: string[] = [];
  let remaining = 90_000;
  for (let i = rows.length - 1; i >= 0; i--) {
    const row = rows[i];
    if (!canFork(row)) continue;
    const prefix = row.role === "user" ? "用户 > " : "助手 > ";
    const text = redactHandoff(row.text).replace(/\r\n?|\n|\u2028|\u2029/g, "\n> ") +
      (row.imageCount ? " [省略图片 " + row.imageCount + " 张]" : "");
    const line = prefix + text;
    if (line.length + 1 > remaining) {
      incomplete = true;
      if (!lines.length) lines.push(prefix + text.slice(0, 7000) + "…[已截断]");
      break;
    }
    lines.push(line);
    remaining -= line.length + 1;
  }
  if (!lines.length) throw new Error("没有可引用的对话");
  return { count: lines.length, quote: lines.reverse().join("\n"), shortened: incomplete };
}

export function observeChat(handle: BotHandle, chat: Bots["chat"], hostId: string, bot: BotRecord, agentId: string,
  publish: (state: ChatState) => void) {
  let closed = false;
  let stopAgent: (() => void) | undefined;
  let stopQueue: (() => void) | undefined;
  let queue: ChatState["queue"];
  let queuedIds: string[] = [];
  let queuedTexts: string[] = [];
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
  let lastEntries: Entry[] | undefined;
  let lastRunning = false;
  let messages: Message[] = [];
  const emit = () => {
    if (closed || !ready) return;
    const running = agent?.status === "running";
    if (lastEntries !== entries || lastRunning !== running) {
      messages = project(entries, end?.epoch ?? "", running, messages, lastEntries);
      lastEntries = entries;
      lastRunning = running;
    }
    publish({ messages,
      agent, readOnlyReason: readOnlyReason(), queue, queuedIds: queue ? queuedIds : [], queuedTexts: queue ? queuedTexts : [], loading: false, loadingOlder, onLoadOlder: older && start ? loadOlder : undefined });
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
        queuedIds = items.map(item => item.id);
        queuedTexts = items.map(item => item.text);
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
  async function fork(boundary: Message): Promise<ForkContext> {
    const run = generation;
    const epoch = end?.epoch ?? "";
    const changed = () => new Error("原话题内容已变化，请重新选择分叉点");
    const resynced = () => new Error("历史记录已重新同步，请加载原消息后重新选择分叉点");
    const ensureCurrent = () => {
      if (closed || readOnlyReason()) throw changed();
      if (!ready || run !== generation || (end?.epoch ?? "") !== epoch) throw resynced();
    };
    const selected = () => {
      ensureCurrent();
      const rows = project(entries, epoch, agent?.status === "running");
      const index = rows.findIndex(row => row.id === boundary.id);
      const row = rows[index];
      if (!row) throw resynced();
      if (!canFork(row) || row.clientMessageId !== boundary.clientMessageId || row.text !== boundary.text || row.role !== boundary.role ||
          row.imageCount !== boundary.imageCount || row.messageId !== boundary.messageId) throw changed();
      return rows.slice(0, index + 1);
    };
    let rows = selected();
    let cursor = start;
    let more = older;
    const access = await chat({ id: bot.id, hostId, agentId });
    ensureCurrent();
    if (access.status !== "ready" || access.agentId !== agentId ||
        access.workspaceId !== workspaceId) throw changed();
    for (let pages = 0; more && pages < 32; pages++) {
      if (!cursor || rows.reduce((n, row) => n + (canFork(row) ? row.text.length : 0), 0) >= 90_000) break;
      const page = await handle.timeline.refetch({ direction: "before", cursor, limit: 60, projection: "projected" });
      ensureCurrent();
      if (page.agentId !== agentId || page.error || (page.agent && !check(page.agent))) throw changed();
      if (page.reset || page.gap || page.staleCursor || page.retirements?.length || page.epoch !== epoch) throw resynced();
      if (page.hasOlder && (!page.startCursor || page.startCursor.seq >= cursor.seq)) throw changed();
      const before = cursor.seq;
      const previous = page.entries.filter(item => item.seqStart < before);
      rows = [...project(previous, epoch, false), ...rows];
      cursor = page.startCursor;
      more = page.hasOlder;
    }
    selected();
    return quoteHistory(rows, more);
  }
  void startListening().catch(fail);
  return {
    dispose, fork, refresh: schedule,
    canSend: (checkOnly = false) => !closed && ready && !!agent && !readOnlyReason() &&
      (checkOnly || (!agent.pendingPermissions?.length && agent.attentionReason !== "permission")),
  };
}
