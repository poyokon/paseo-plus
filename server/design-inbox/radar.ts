import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { clearTimeout, setTimeout } from "node:timers";
import { z } from "zod";
import { ruleSchema, type DesignSource, type InboxSnapshot } from "../../shared/design-inbox";
import { DesignError, generate, readable, type DesignAI } from "./completion";
import { withAbort } from "../next-prompt/predictor";
import { cleanBody, fetchText } from "./source";
import type { InboxStore, ScanResult } from "./store";

const output = z.strictObject({
  proposals: z.array(ruleSchema.omit({ id: true }).extend({
    title: z.string().trim().min(1).max(64), diffSummary: z.string().trim().min(1).max(180),
    components: z.array(z.string().trim().min(1).max(60)).min(1).max(12),
  }).refine(rule => [rule.title, rule.diffSummary, rule.dont, rule.do, rule.graduation_hint].every(readable)
    && rule.components.every(component => !/[<>\uFFFD]/.test(component)))).max(3),
});

async function library(target: string) {
  const path = target.startsWith("~/") ? join(homedir(), target.slice(2)) : target;
  try {
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const stat = await file.stat();
      if (!stat.isFile() || stat.size > 8_000_000) throw new Error();
      const rules: string[] = [];
      for (const line of (await file.readFile("utf8")).split("\n")) {
        if (!line.trim()) continue;
        const { id, title } = ruleSchema.pick({ id: true, title: true }).strip().parse(JSON.parse(line));
        rules.push(id + " " + title);
      }
      return rules;
    } finally { await file.close(); }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw new DesignError("无法读取规范库，请检查路径、权限和 JSONL 格式");
  }
}

const normalize = (value: string) => value.normalize("NFKC").toLowerCase().replace(/[\p{P}\s]/gu, "");
type Options = DesignAI & { fetcher?: typeof fetchText };

function detached(timer: number | NodeJS.Timeout) {
  if (typeof timer !== "number") timer.unref();
  return timer;
}

export class Radar {
  private store: InboxStore;
  private options: Options;
  private timer?: number | NodeJS.Timeout;
  private running?: Promise<{ added: number }>;
  private generation = 0;
  private stop = new AbortController();

  constructor(store: InboxStore, options: Options) {
    this.store = store;
    this.options = options;
  }

  reschedule() {
    const generation = ++this.generation;
    clearTimeout(this.timer);
    if (this.stop.signal.aborted) return;
    void this.store.list().then(({ settings, radar }) => {
      if (this.generation !== generation || !settings.enabled || !settings.sources.some(source => source.enabled)) return;
      const due = radar.nextScanAt ? Date.parse(radar.nextScanAt) : Date.now();
      const delay = Math.min(2147483647, Math.max(0, due - Date.now()));
      this.timer = detached(setTimeout(() => {
        if (due > Date.now()) this.reschedule();
        else void this.scan().catch(() => {});
      }, delay));
    }).catch(() => {});
  }

  start(force = false) {
    this.stop.signal.throwIfAborted();
    if (this.running) return { started: false };
    void this.scan(force).catch(() => {});
    return { started: true };
  }

  scan(force = false) {
    if (this.running) return this.running;
    this.running = this.run(force).then(value => {
      this.reschedule();
      return value;
    }, error => {
      this.store.cancelScan(this.stop.signal.aborted);
      if (!this.stop.signal.aborted) {
        clearTimeout(this.timer);
        this.timer = detached(setTimeout(() => this.reschedule(), 60000));
      }
      throw error;
    }).finally(() => { this.running = undefined; });
    return this.running;
  }

  private async run(force: boolean) {
    const { signal } = this.stop;
    signal.throwIfAborted();
    const { settings, items } = await this.store.beginScan(signal);
    const existing = items.map(item => item.id + " " + item.draft.title);
    const results: ScanResult[] = [];
    const enabled = settings.sources.filter(source => source.enabled);
    const startedAt = new Date().toISOString();
    const active = new Map<string, string>();
    const report = () => this.store.progress({
      startedAt, total: enabled.length, completed: results.length, activeSources: [...active.values()],
    });
    let summary: Promise<string[]> | undefined;
    const getRules = () => summary ??= library(settings.target).then(rules => [...rules, ...existing]);
    const queue = [...enabled];
    const worker = async () => {
      for (let source = queue.shift(); source; source = queue.shift()) {
        signal.throwIfAborted();
        active.set(source.id, source.name);
        report();
        const result = await this.check(source, settings, force, getRules);
        signal.throwIfAborted();
        results.push(result);
        active.delete(source.id);
        report();
      }
    };
    await Promise.all([worker(), worker()]);
    signal.throwIfAborted();
    return this.store.collect([], { results, target: settings.target, signal });
  }

  private async check(source: DesignSource, settings: InboxSnapshot["settings"], force: boolean,
    getRules: () => Promise<string[]>): Promise<ScanResult> {
    const previous = settings.sourceStates[source.id];
    const { signal } = this.stop;
    let aiTimeout: AbortSignal | undefined;
    const checked = () => ({ lastCheckedAt: new Date().toISOString(), addedCount: 0 });
    try {
      const deadline = AbortSignal.any([signal, AbortSignal.timeout(12000)]);
      const body = cleanBody(await withAbort((this.options.fetcher ?? fetchText)(source.url, deadline), deadline));
      if (!body) throw new DesignError("信源没有可读正文，请检查链接");
      const contentHash = createHash("sha256").update(body).digest("hex");
      if (!force && previous?.status !== "error" && contentHash === previous?.contentHash) {
        return { source, candidates: [], state: { ...checked(), contentHash, status: "unchanged" } };
      }
      const rules = await withAbort(getRules(), signal);
      aiTimeout = AbortSignal.timeout(45_000);
      const { proposals } = await generate(this.options,
        "你是设计规范评审员。根据正文提炼零至三条高价值、具体可验证的新增规则，跳过已有规范与同义重复项。证据不足返回空数组。标题简明，diffSummary 用两句话解释问题影响和改进依据，正反例可直接执行，适用端遵守信源限制。",
        { source: source.name, platforms: source.platforms, existing: rules.join("\n").slice(0, 8000), body }, output, AbortSignal.any([signal, aiTimeout]));
      const titles = new Set(rules.map(rule => normalize(rule.slice(rule.indexOf(" ") + 1))));
      const candidates = proposals.flatMap(({ diffSummary, ...draft }) => {
        const key = normalize(draft.title);
        if (titles.has(key)) return [];
        titles.add(key);
        rules.push("pending " + draft.title);
        return [{ key: "radar:" + key, diffSummary, draft,
          source: { kind: "external-radar" as const, sourceUrl: source.url, name: source.name } }];
      });
      return { source, candidates, state: { ...checked(), contentHash, status: "ok" } };
    } catch (cause) {
      signal.throwIfAborted();
      const error = aiTimeout?.aborted ? "AI 提炼超时（45 秒），请稍后重试" :
        cause instanceof DesignError ? cause.message : "无法抓取正文，请检查公网地址、访问权限或网络";
      return { source, candidates: [], state: { ...checked(), status: "error", error, contentHash: previous?.contentHash } };
    }
  }

  async close() {
    this.generation++;
    this.stop.abort();
    clearTimeout(this.timer);
    await this.running?.catch(() => {});
  }
}
