import { clearTimeout, setTimeout } from "node:timers";
import type { Candidate, InboxStore } from "./store";

const sources = [
  {
    name: "Apple HIG", url: "https://developer.apple.com/design/human-interface-guidelines/accessibility.md",
    match: /dynamic type|larger text|text size/i, component: "text", category: "a11y",
    title: "放大字号后保留完整操作入口", dont: "不要用固定行高裁掉放大后的文字。",
    do: "允许内容随字号增高，放大系统字体后检查标签和操作仍可见。",
  },
  {
    name: "Fluent 2", url: "https://fluent2.microsoft.design/accessibility",
    match: /keyboard navigation|focus order/i, component: "navigation", category: "a11y",
    title: "让键盘焦点跟随阅读顺序", dont: "不要只用鼠标验证页面导航。",
    do: "逐个检查键盘焦点的顺序和可见性，关闭浮层后将焦点交还触发控件。",
  },
  {
    name: "Material 3 Expressive", url: "https://design.google/library/expressive-material-design-google-research",
    match: /key actions|grouping like elements/i, component: "button", category: "hierarchy",
    title: "用分组突出关键动作", dont: "不要对所有操作使用相同的强强调。",
    do: "按任务关系分组，用形状和层级突出当前最重要的动作，次要动作降低强调。",
  },
  {
    name: "Linear", url: "https://linear.app/now/how-we-redesigned-the-linear-ui",
    match: /visual noise|hierarchy|contrast/i, component: "sidebar", category: "hierarchy",
    title: "降低导航区的视觉干扰", dont: "不要让常驻导航与工作内容争夺视觉重心。",
    do: "弱化非活动导航的背景和装饰，保留清晰的选中态，再核对正文层级。",
  },
  {
    name: "Geist", url: "https://vercel.com/geist/colors",
    match: /backgrounds|color scales/i, component: "theme", category: "color",
    title: "区分背景与交互色阶", dont: "不要让背景、悬停和选中共用一个色阶。",
    do: "为背景与交互状态分别绑定语义令牌，在两套主题中核对每次状态变化。",
  },
] as const;

type Fetcher = (url: string, signal: AbortSignal) => Promise<string>;

async function fetchText(url: string, signal: AbortSignal) {
  const response = await fetch(url, { redirect: "error", signal: signal as NonNullable<RequestInit["signal"]> });
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    throw new Error("信源不可用");
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let size = 0;
  let text = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > 2_000_000) throw new Error("信源响应过大");
      text += decoder.decode(value, { stream: true });
    }
    return text + decoder.decode();
  } finally { await reader.cancel(); }
}

function analyze(source: typeof sources[number], raw: string): Candidate[] {
  const text = raw.replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, " ").replace(/<[^>]*>/g, " ").replace(/\s+/g, " ");
  const proposals: Candidate[] = [];
  for (const topic of sources) {
    const hit = topic.match.exec(text);
    if (!hit || (topic !== source && hit[0].split(" ").length < 2)) continue;
    const context = text.slice(Math.max(0, hit.index - 55), hit.index + hit[0].length + 80).trim();
    proposals.push({
      key: source.url + ":" + topic.component,
      source: { kind: "external-radar", name: source.name, sourceUrl: source.url },
      diffSummary: `${source.name} · …${context}…\n建议补充检查：${topic.dont}`,
      draft: { title: topic.title, category: topic.category, severity: "P1", platforms: ["all"],
        components: [topic.component], dont: topic.dont, do: topic.do, enforcement: "gate3_visual",
        graduation_hint: "在代表性页面验证变化前后的可用性" },
    });
  }
  if (!proposals.length) throw new Error("未找到对应设计依据");
  return proposals;
}

function detached(timer: number | NodeJS.Timeout) {
  if (typeof timer !== "number") timer.unref();
  return timer;
}

export class Radar {
  private store: InboxStore;
  private fetcher: Fetcher;
  private timer?: number | NodeJS.Timeout;
  private running?: Promise<{ added: number }>;
  private generation = 0;
  private stop = new AbortController();

  constructor(store: InboxStore, fetcher: Fetcher = fetchText) {
    this.store = store;
    this.fetcher = fetcher;
  }

  reschedule() {
    const generation = ++this.generation;
    clearTimeout(this.timer);
    if (this.stop.signal.aborted) return;
    void this.store.list().then(({ settings, radar }) => {
      if (this.generation !== generation || !settings.enabled) return;
      const due = radar.lastScan ? Date.parse(radar.lastScan) + settings.intervalHours * 3600000 : Date.now();
      const delay = Math.min(2147483647, Math.max(0, due - Date.now()));
      this.timer = detached(setTimeout(() => {
        if (due > Date.now()) this.reschedule();
        else void this.scan().catch(() => {});
      }, delay));
    }).catch(() => {});
  }

  scan() {
    if (this.running) return this.running;
    this.running = this.run().then(value => {
      this.reschedule();
      return value;
    }, error => {
      if (!this.stop.signal.aborted) {
        clearTimeout(this.timer);
        this.timer = detached(setTimeout(() => this.reschedule(), 60000));
      }
      throw error;
    }).finally(() => { this.running = undefined; });
    return this.running;
  }

  private async run() {
    this.stop.signal.throwIfAborted();
    const signal = AbortSignal.any([this.stop.signal, AbortSignal.timeout(12000)]);
    const results = await Promise.allSettled(sources.map(async source =>
      analyze(source, await this.fetcher(source.url, signal))));
    this.stop.signal.throwIfAborted();
    const failed = sources.filter((_, index) => results[index].status === "rejected");
    return this.store.collect(results.flatMap(result => result.status === "fulfilled" ? result.value : []), {
      lastScan: new Date().toISOString(),
      ...(failed.length && { error: "未能核验以下信源，请稍后重新扫描：" + failed.map(source => source.name).join("、") }),
    });
  }

  async close() {
    this.generation++;
    this.stop.abort();
    clearTimeout(this.timer);
    await this.running?.catch(() => {});
  }
}
