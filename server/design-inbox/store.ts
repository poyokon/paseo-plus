import { publicProposal, safeFactoryRule } from "./learning";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import {
  designSettings, inboxFile, type DesignSource, type SourceState, type InboxEvent, type InboxFile, type InboxSnapshot, type Proposal, type Rule,
} from "../../shared/design-inbox";
import { pluginDataFile, writeJsonAtomic } from "../data-dir";

export type Candidate = Pick<Proposal, "source" | "diffSummary"> & {
  key: string; draft: Omit<Rule, "id">;
};
type Listener = (event: InboxEvent) => void;
const defaultTarget = "~/.agents/skills/frontend-design/references/anti-patterns.jsonl";

type Settings = InboxSnapshot["settings"];
export type ScanResult = { source: DesignSource; state: SourceState; candidates: Candidate[] };

function schedule({ radar, settings }: InboxFile) {
  delete radar.nextScanAt;
  if (settings.enabled && settings.sources.some(source => source.enabled) && radar.lastScan) {
    radar.nextScanAt = new Date(Date.parse(radar.lastScan) + settings.intervalHours * 3600000).toISOString();
  }
  const failures = settings.sources.filter(source => source.enabled && settings.sourceStates[source.id]?.error);
  if (failures.length) radar.error = failures[0].name + " · " + settings.sourceStates[failures[0].id].error +
    (failures.length > 1 ? "（共 " + failures.length + " 个信源异常）" : "");
  else if (Object.keys(settings.sourceStates).length) delete radar.error;
}

function snapshot({ items, radar, settings }: InboxFile): InboxSnapshot {
  return { items: items.flatMap(item => publicProposal(item) ?? []), radar, settings };
}

function visible(item?: Proposal) {
  const view = item && publicProposal(item);
  if (!view) throw new Error("未找到可用提案");
  return view;
}

export class InboxStore {
  private readonly path: string;
  private readonly override = process.env.PASEO_PLUS_ANTI_PATTERNS_PATH?.trim();
  private tail = Promise.resolve();
  private listeners = new Set<Listener>();
  private scanBase?: InboxSnapshot;
  private runtime: Pick<InboxSnapshot["radar"], "progress" | "result"> = {};

  constructor(path = pluginDataFile("design-inbox.json")) {
    this.path = path;
  }

  private async read(): Promise<InboxFile> {
    let data: string;
    try { data = await readFile(this.path, "utf8"); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw new Error("无法读取设计收件箱，请检查文件权限");
      return { version: 1, items: [], suppressed: [], radar: {},
        settings: designSettings.parse({ enabled: true, intervalHours: 24, target: this.override || defaultTarget }) };
    }
    try {
      const state = inboxFile.parse(JSON.parse(data));
      if (this.override) state.settings.target = designSettings.shape.target.parse(this.override);
      schedule(state);
      return state;
    } catch { throw new Error("设计收件箱或目标路径无效，已保留原文件"); }
  }

  private overlay(base: InboxSnapshot): InboxSnapshot {
    return { ...base, radar: { ...base.radar, ...this.runtime } };
  }

  private publish(base: InboxSnapshot) {
    if (this.scanBase) this.scanBase = base;
    const event = this.overlay(base);
    for (const notify of this.listeners) notify(event);
  }

  async list() {
    return this.enqueue(async () => this.overlay(snapshot(await this.read())));
  }

  beginScan(signal: AbortSignal) {
    return this.enqueue(async () => {
      const base = snapshot(await this.read());
      signal.throwIfAborted();
      this.scanBase = base;
      return base;
    });
  }

  progress(progress: NonNullable<InboxSnapshot["radar"]["progress"]>) {
    if (!this.scanBase) return;
    this.runtime = { progress };
    this.publish(this.scanBase);
  }

  cancelScan(aborted: boolean) {
    const base = this.scanBase;
    this.scanBase = undefined;
    this.runtime = {};
    if (aborted && base) this.publish(base);
    if (!aborted) {
      for (const notify of this.listeners) notify({ error: "扫描未完成，请检查设计收件箱和文件权限后重试" });
    }
  }

  subscribe(push: (event: InboxEvent) => Promise<void>, signal: AbortSignal): void {
    if (signal.aborted) return;
    let changed = false;
    let queue = Promise.resolve();
    const stop = () => {
      this.listeners.delete(send);
      signal.removeEventListener("abort", stop);
    };
    const send: Listener = value => {
      changed = true;
      queue = queue.then(() => this.listeners.has(send) ? push(value) : undefined).catch(stop);
    };
    this.listeners.add(send);
    signal.addEventListener("abort", stop, { once: true });
    void this.list().then(initial => {
      if (!changed) send(initial);
    }, error => {
      if (!changed) send({ error: error instanceof Error && error.name === "Error" ? error.message : "无法读取设计收件箱，请检查目标路径" });
    });
  }

  private enqueue<T>(task: () => Promise<T>) {
    const run = this.tail.then(task);
    this.tail = run.then(() => {}, () => {});
    return run;
  }

  private write<T>(change: (state: InboxFile) => T | Promise<T>, committed?: (result: T) => void) {
    return this.enqueue(async () => {
      const state = await this.read();
      const before = JSON.stringify(state);
      const result = await change(state);
      const changed = before !== JSON.stringify(state);
      const validated = changed ? inboxFile.parse(state) : state;
      if (changed) await writeJsonAtomic(this.path, validated);
      committed?.(result);
      if (changed || committed) this.publish(snapshot(validated));
      return result;
    });
  }

  update(settings: Omit<Settings, "sources" | "sourceStates"> & Partial<Settings>) {
    return this.write(state => {
      if (this.override && settings.target !== this.override) throw new Error("目标路径已由环境变量锁定");
      const current = state.settings;
      const next = designSettings.parse({ ...settings, sources: settings.sources ?? current.sources, sourceStates: {} });
      for (const source of next.sources) {
        const old = current.sources.find(item => item.id === source.id);
        if (current.target === next.target && old?.url === source.url &&
          JSON.stringify(old.platforms) === JSON.stringify(source.platforms) && current.sourceStates[source.id]) {
          next.sourceStates[source.id] = current.sourceStates[source.id];
        }
      }
      state.settings = next;
      delete state.radar.error;
      schedule(state);
      return next;
    });
  }

  collect(candidates: Candidate[], scan?: { results: ScanResult[]; target: string; signal: AbortSignal }) {
    let total = 0;
    let failed = 0;
    return this.write(state => {
      scan?.signal.throwIfAborted();
      const known = new Set([...state.suppressed, ...state.items.map(item => item.fingerprint)]);
      const topics = new Set(snapshot(state).items.flatMap(item =>
        item.source.kind === "factory-rework" ? [item.draft.title] : []));
      let added = 0;
      const insert = ({ key, source, draft, diffSummary }: Candidate) => {
        const fingerprint = createHash("sha256").update(key.normalize("NFKC").toLowerCase().replace(/\s+/g, " ").trim()).digest("hex");
        if (known.has(fingerprint)) return;
        known.add(fingerprint);
        const id = "ap-inbox-" + fingerprint;
        const item = publicProposal({ id, fingerprint, source, diffSummary, draft: { ...draft, id },
          createdAt: new Date().toISOString(), revision: 0, status: "pending" });
        if (!item) return;
        if (item.source.kind === "factory-rework") {
          if (topics.has(item.draft.title)) return;
          topics.add(item.draft.title);
        }
        state.items.unshift(item);
        added++;
      };
      candidates.forEach(insert);
      if (scan && scan.target === state.settings.target) {
        for (const result of scan.results) {
          if (!state.settings.sources.some(source => JSON.stringify(source) === JSON.stringify(result.source))) continue;
          total++;
          if (result.state.status === "error") failed++;
          const before = added;
          result.candidates.forEach(insert);
          state.settings.sourceStates[result.source.id] = { ...result.state, addedCount: added - before };
        }
        if (total) {
          state.radar = { lastScan: new Date().toISOString() };
          schedule(state);
        }
      }
      return { added };
    }, scan ? ({ added }) => {
      this.scanBase = undefined;
      this.runtime = { result: { added, failed, total } };
    } : undefined);
  }

  recover(input: Pick<Proposal, "id" | "revision">) {
    return this.write(state => {
      const item = state.items.find(entry => entry.id === input.id);
      visible(item);
      if (!item || item.status !== "discarded" || item.revision !== input.revision) throw new Error("提案已变更，请重新核对");
      state.suppressed = state.suppressed.filter(value => value !== item.fingerprint);
      item.status = "pending";
      item.revision++;
      return visible(item);
    });
  }

  edit(input: Pick<Proposal, "id" | "revision">, action: Proposal["status"],
    change: (item: Proposal, state: InboxFile) => Promise<void> | void) {
    return this.write(async state => {
      const item = state.items.find(entry => entry.id === input.id);
      if (!item) throw new Error("未找到提案");
      const view = visible(item);
      if (item.status === action && action !== "pending") return view;
      if (item.status !== "pending" || item.revision !== input.revision) throw new Error("提案已变更，请重新核对");
      await change(view, state);
      if (view.source.kind === "factory-rework" && !safeFactoryRule(view.draft)) throw new Error("改写缺少安全、可核验的设计依据");
      if (action === "pending") {
        item.draft = view.draft;
        item.refined = view.refined;
        item.previousDraft = view.previousDraft;
        item.previousRefined = view.previousRefined;
      } else if (action === "applied") {
        item.draft = view.draft;
        item.appliedAt = view.appliedAt;
        item.appliedPath = view.appliedPath;
      }
      item.status = action;
      item.revision++;
      return visible(item);
    });
  }
}
