import type { PluginHandlerContext, PluginServerContext } from "@getpaseo/plugin/server";
import type { NextPromptSettingsValues } from "../../shared/next-prompt";
import { outlineSettings, refreshOutline, saveOutlineNote, watchOutline, watchOutlineChapter, watchOutlineFooter, type Outline } from "../../shared/outline";
import { chapterTurns, footerSnapshot, questionText } from "./chapters";
import { withAbort } from "../next-prompt/predictor";
import { History, previewTurns, type Handle, type Timeline } from "./history";
import { Notes } from "./notes";
import { summarize } from "./relay";

type Listener = (snapshot: Outline) => Promise<void>;
type Settings = () => Promise<NextPromptSettingsValues>;
type Mode = "open" | "increment" | "full" | "live" | "footer";

export class Session {
  readonly listeners = new Set<Listener>();
  readonly state: Outline;
  private history = new History();
  private indexOnly = true;
  private through = -1;
  private stopAgent?: () => void;
  private stop?: ReturnType<Timeline["subscribe"]>;
  private timer?: ReturnType<typeof setTimeout>;
  private reading?: Promise<boolean>;
  private model?: AbortController;
  private approvalVersion = 0;
  private lifetime = new AbortController();
  private backend: Settings;
  private relay: typeof summarize;

  constructor(agentId: string, backend: Settings, relay = summarize) {
    this.backend = backend;
    this.relay = relay;
    this.state = { agentId, approvals: [], note: "", noteReady: false, card: null, turns: [], clues: [], pending: 0, local: true, refreshing: false, error: "" };
  }

  private noteLoad?: Promise<void>;

  loadNote(notes: Notes) {
    this.noteLoad ??= notes.read(this.state.agentId).then(note => {
      this.state.note = note;
      this.state.noteReady = true;
    }).catch(() => { this.noteLoad = undefined; });
    return this.noteLoad;
  }

  publish() {
    for (const send of this.listeners) void send({ ...this.state }).catch(() => {});
  }

  stopWatching() {
    clearTimeout(this.timer);
    this.timer = undefined;
    this.stopAgent?.();
    this.stopAgent = undefined;
    this.stop?.();
    this.stop = undefined;
    this.lifetime.abort();
    this.reading = undefined;
    this.model?.abort();
  }

  close() {
    this.listeners.clear();
    this.stopWatching();
  }

  private reset() {
    this.history = new History();
    this.through = -1;
    this.model?.abort();
    Object.assign(this.state, { card: null, pending: 0, turns: [], clues: [] });
  }

  watch(handle: Handle) {
    const { timeline } = handle;
    if (this.stop) return;
    this.lifetime = new AbortController();
    const { signal } = this.lifetime;
    const schedule = () => {
      if (!this.timer) this.timer = setTimeout(async () => {
        this.timer = undefined;
        await this.reading?.catch(() => {});
        if (!signal.aborted) void this.sync(timeline, "live");
      }, 300);
    };
    this.stopAgent = handle.subscribe(update => {
      if (signal.aborted) return;
      if (update.kind === "remove") {
        this.stopWatching();
        this.reset();
        this.state.error = "会话已移除";
        this.publish();
        return;
      }
      if (!this.indexOnly && this.history.active !== update.agent.activeTurn?.turnId) schedule();
      this.approvalVersion++;
      const approvals = update.agent.pendingPermissions?.map(item => item.title || item.name) ?? [];
      if (JSON.stringify(approvals) !== JSON.stringify(this.state.approvals)) {
        this.state.approvals = approvals;
        this.publish();
      }
    });
    this.stop = timeline.subscribe(({ event }) => {
      if (signal.aborted) return;
      if (event.type === "error") {
        this.state.error = "实时连接中断，请重新打开大纲";
        this.stopWatching();
        this.publish();
        return;
      }
      if (event.type === "replacement" || event.type === "rewind") {
        this.reset();
        this.publish();
      }
      if (this.indexOnly && event.type === "timeline" && event.item?.type !== "user_message") return;
      schedule();
    });
    void this.stop.ready.catch(() => {
      if (!signal.aborted) {
        this.stopWatching();
        this.state.error = "实时连接失败，请重新打开大纲";
        this.publish();
      }
    });
  }

  private async load(timeline: Timeline, signal: AbortSignal) {
    if (this.stop) await withAbort(this.stop.ready, signal);
    const history = this.history;
    if (this.indexOnly) {
      const preview = await previewTurns(timeline, signal);
      signal.throwIfAborted();
      if (history !== this.history) throw new Error("会话历史已更换");
      if (this.indexOnly && preview) {
        this.state.turns = preview;
        this.state.error = "";
        return true;
      }
      this.indexOnly = false;
    }
    const version = this.approvalVersion;
    const valid = await history.read(timeline, this.state.agentId, signal);
    signal.throwIfAborted();
    if (history !== this.history) throw new Error("会话历史已更换");
    if (!valid) {
      this.reset();
      throw new Error("游标失效");
    }
    const changed = history.turns() !== this.state.turns || history.clues() !== this.state.clues || !!this.state.error;
    this.state.turns = history.turns();
    this.state.workspaceId = history.workspaceId;
    if (version === this.approvalVersion) this.state.approvals = history.approvals;
    this.state.clues = history.clues();
    this.state.pending = this.pending().length;
    this.state.error = "";
    return changed;
  }

  private pending(full = false) {
    const turns = this.state.turns;
    const start = full ? 0 : turns.findLastIndex(turn => turn.seq <= this.through) + 1;
    return turns.slice(start).filter(turn => turn.answer && questionText(turn.question));
  }

  async sync(timeline: Timeline, mode: Mode, threshold = 2) {
    if (mode !== "footer" && mode !== "live") this.indexOnly = false;
    const { signal } = this.lifetime;
    const running = this.model;
    try {
      this.reading ??= this.load(timeline, AbortSignal.any([signal, AbortSignal.timeout(30000)]))
        .finally(() => { if (!signal.aborted) this.reading = undefined; });
      const changed = await this.reading;
      if (signal.aborted) return;
      if (changed || mode !== "live") this.publish();
      if (mode === "live" || mode === "footer" || running || this.model) return;
      const controller = this.model = new AbortController();
      try {
        const backend = await withAbort(this.backend(), AbortSignal.any([controller.signal, AbortSignal.timeout(2000)]));
        controller.signal.throwIfAborted();
        this.state.local = !backend.enabled || !backend.model.trim() ||
          (backend.backend === "openai-compatible" && !backend.apiBaseUrl.trim());
        const full = mode === "full";
        const turns = this.pending(full);
        if (this.state.local || turns.length < (mode === "open" ? threshold : 1)) return;
        this.state.refreshing = true;
        this.publish();
        const card = await this.relay(full ? null : this.state.card, turns, backend,
          AbortSignal.any([controller.signal, AbortSignal.timeout(35000)]));
        controller.signal.throwIfAborted();
        this.state.card = card;
        this.through = turns[turns.length - 1].seq;
        this.state.pending = this.pending().length;
      } catch {
        if (!controller.signal.aborted) this.state.local = true;
      } finally {
        this.model = undefined;
        this.state.refreshing = false;
        this.publish();
      }
    } catch {
      if (!signal.aborted) {
        this.state.error = "时间线读取失败，请重试";
        this.publish();
      }
    }
  }
}

export function registerOutline(server: PluginServerContext, backend: Settings, notes = new Notes(), relay = summarize) {
  const preferences = server.registerSettings(outlineSettings);
  const sessions = new Map<string, Session>();
  function attach(agentId: string, signal: AbortSignal, paseo: PluginHandlerContext["paseo"],
    push: Listener, view: "panel" | "directory" | "footer" | "chapter") {
    const session = sessions.get(agentId) ?? new Session(agentId, backend, relay);
    sessions.delete(agentId);
    sessions.set(agentId, session);
    session.listeners.add(push);
    signal.addEventListener("abort", () => {
      session.listeners.delete(push);
      if (!session.listeners.size) session.stopWatching();
      for (const [id, other] of sessions) {
        if (sessions.size <= 16) break;
        if (!other.listeners.size && !other.state.refreshing) {
          other.close();
          sessions.delete(id);
        }
      }
    }, { once: true });
    void preferences.read().then(async settings => {
      if (signal.aborted || settings.status !== "ready" || !settings.values.enabled) return;
      if (view === "chapter") return push(session.state).catch(() => {});
      if (view === "panel") await session.loadNote(notes);
      if (signal.aborted || !session.listeners.has(push)) return;
      const handle = paseo.agents.ref(agentId);
      session.watch(handle);
      return session.sync(handle.timeline, view === "footer" ? "footer" : "open", settings.values.threshold);
    }).catch(() => {
      if (signal.aborted || !session.listeners.has(push)) return;
      session.stopWatching();
      session.state.error = "无法连接会话";
      session.publish();
    });
  }
  server.handle(watchOutline, ({ agentId }, { signal, push, paseo }) =>
    attach(agentId, signal, paseo, push, "panel"));
  server.handle(watchOutlineFooter, ({ agentId, expanded }, { signal, push, paseo }) => {
    attach(agentId, signal, paseo, data => push(footerSnapshot(data, expanded)), expanded ? "directory" : "footer");
  });
  server.handle(watchOutlineChapter, ({ agentId, seq }, { signal, push, paseo }) => {
    attach(agentId, signal, paseo, data => push(chapterTurns(data, seq)), "chapter");
  });
  server.handle(saveOutlineNote, async ({ agentId, note, expected }) => {
    const session = sessions.get(agentId);
    if (!session?.state.noteReady || !session.listeners.size) return false;
    const settings = await preferences.read();
    if (settings.status !== "ready" || !settings.values.enabled) return false;
    const saved = await notes.save(agentId, expected, note);
    const active = sessions.get(agentId);
    if (active) {
      active.state.note = saved;
      active.publish();
    }
    return saved === note;
  });
  server.handle(refreshOutline, async ({ agentId, full }, { paseo }) => {
    const session = sessions.get(agentId);
    const settings = await preferences.read();
    if (!session?.listeners.size || settings.status !== "ready" || !settings.values.enabled) return false;
    await session.sync(paseo.agents.ref(agentId).timeline, full ? "full" : "increment");
    return true;
  });
  return () => {
    for (const session of sessions.values()) session.close();
    sessions.clear();
  };
}
