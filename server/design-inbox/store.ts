import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import {
  designSettings, inboxFile, type InboxEvent, type InboxFile, type InboxSnapshot, type Proposal, type Rule,
} from "../../shared/design-inbox";
import { pluginDataFile, writeJsonAtomic } from "../data-dir";

export type Candidate = Pick<Proposal, "source" | "diffSummary"> & {
  key: string; draft: Omit<Rule, "id">;
};
type Listener = (event: InboxEvent) => void;
const defaultTarget = "~/.agents/skills/frontend-design/references/anti-patterns.jsonl";

function snapshot({ items, radar, settings }: InboxFile): InboxSnapshot {
  return { items, radar, settings };
}

export class InboxStore {
  private readonly path: string;
  private readonly override = process.env.PASEO_PLUS_ANTI_PATTERNS_PATH?.trim();
  private tail = Promise.resolve();
  private listeners = new Set<Listener>();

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
      return state;
    } catch { throw new Error("设计收件箱或目标路径无效，已保留原文件"); }
  }

  async list() {
    return snapshot(await this.read());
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

  private write<T>(change: (state: InboxFile) => T | Promise<T>) {
    const run = this.tail.then(async () => {
      const state = await this.read();
      const before = JSON.stringify(state);
      const result = await change(state);
      if (before !== JSON.stringify(state)) {
        const validated = inboxFile.parse(state);
        await writeJsonAtomic(this.path, validated);
        for (const notify of this.listeners) notify(snapshot(validated));
      }
      return result;
    });
    this.tail = run.then(() => {}, () => {});
    return run;
  }

  update(settings: InboxSnapshot["settings"]) {
    return this.write(state => {
      if (this.override && settings.target !== this.override) throw new Error("目标路径已由环境变量锁定");
      state.settings = designSettings.parse(settings);
      return state.settings;
    });
  }

  collect(candidates: Candidate[], radar?: InboxSnapshot["radar"]) {
    return this.write(state => {
      const known = new Set([...state.suppressed, ...state.items.map(item => item.fingerprint)]);
      let added = 0;
      for (const { key, source, draft, diffSummary } of candidates) {
        const fingerprint = createHash("sha256").update(key.normalize("NFKC").toLowerCase().replace(/\s+/g, " ").trim()).digest("hex");
        if (known.has(fingerprint)) continue;
        known.add(fingerprint);
        const id = "ap-inbox-" + fingerprint;
        state.items.unshift({ id, fingerprint, source, diffSummary, draft: { ...draft, id },
          createdAt: new Date().toISOString(), revision: 0, status: "pending" });
        added++;
      }
      if (radar) state.radar = radar;
      return { added };
    });
  }

  edit(input: Pick<Proposal, "id" | "revision">, action: Proposal["status"],
    change: (item: Proposal, state: InboxFile) => Promise<void> | void) {
    return this.write(async state => {
      const item = state.items.find(entry => entry.id === input.id);
      if (!item) throw new Error("未找到提案");
      if (item.status === action && action !== "pending") return item;
      if (item.status !== "pending" || item.revision !== input.revision) throw new Error("提案已变更，请重新核对");
      await change(item, state);
      item.status = action;
      item.revision++;
      return item;
    });
  }
}
