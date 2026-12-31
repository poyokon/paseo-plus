import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { InboxEvent } from "../../shared/design-inbox";
import { registerLocalTs } from "../../test-support/local-ts.mjs";

const loader = registerLocalTs();
const { InboxStore } = await import("./store");
const { proposalActions } = await import("./actions");
const { registerDesignInbox } = await import("./service");
const { Radar } = await import("./radar");
const { learn } = await import("./learning");
const { DEFAULT_NEXT_PROMPT_SETTINGS } = await import("../../shared/next-prompt");
const { publicAddress, selectSourceAddress } = await import("./source");
const { designSource, defaultSources, scanInbox, inboxFile, inboxSnapshot } = await import("../../shared/design-inbox");
loader.deregister();

const readNextPromptSettings = async () => DEFAULT_NEXT_PROMPT_SETTINGS;

async function isolated(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), "design-inbox-"));
  const target = join(dir, "anti-patterns.jsonl");
  const keys = ["PASEO_PLUS_DATA_DIR", "PASEO_PLUS_ANTI_PATTERNS_PATH"];
  const saved = keys.map(key => process.env[key]);
  t.after(async () => {
    keys.forEach((key, i) => {
      if (saved[i] === undefined) delete process.env[key];
      else process.env[key] = saved[i];
    });
    await rm(dir, { recursive: true, force: true });
  });
  process.env.PASEO_PLUS_DATA_DIR = dir;
  process.env.PASEO_PLUS_ANTI_PATTERNS_PATH = target;
  return { target, file: join(dir, "design-inbox.json"), store: new InboxStore() };
}

test("settings writes serialize, subscribers stop and corrupt data is preserved", async t => {
  const { store, file, target } = await isolated(t);
  const events: InboxEvent[] = [];
  const controller = new AbortController();
  await new Promise<void>(resolve => {
    const result = store.subscribe(async value => {
      events.push(value);
      resolve();
    }, controller.signal);
    assert.equal(result, undefined);
  });
  const { settings } = await store.list();
  assert.equal(settings.target, target);
  await store.collect(learn("review", ["按钮溢出"]));
  await Promise.all([1, 2].map(intervalHours => store.update({ ...settings, intervalHours })));
  controller.abort();
  await store.update({ ...settings, intervalHours: 3 });
  assert.deepEqual(events.map(value => "error" in value ? value.error : [value.items.length, value.settings.intervalHours]),
    [[0, 24], [1, 24], [1, 1], [1, 2]]);
  assert.equal((await new InboxStore().list()).settings.intervalHours, 3);
  await writeFile(file, "invalid");
  const retry = new AbortController();
  const failure = await new Promise<InboxEvent>(resolve => store.subscribe(async event => resolve(event), retry.signal));
  retry.abort();
  assert.ok("error" in failure && failure.error.includes("保留原文件"));
  await assert.rejects(store.update(settings), /保留原文件/);
  assert.equal(await readFile(file, "utf8"), "invalid");
});

test("legacy settings hydrate six sources, preserve history and reject unsafe or duplicate sources", async t => {
  const { file, target, store } = await isolated(t);
  await store.collect(learn("review", ["按钮重叠"]));
  const legacy = JSON.parse(await readFile(file, "utf8"));
  legacy.settings = { target, enabled: false, intervalHours: 72 };
  await writeFile(file, JSON.stringify(legacy));
  const { settings, items } = await new InboxStore().list();
  assert.deepEqual(items, legacy.items);
  assert.equal(settings.sources.length, 6);
  assert.deepEqual(settings.sourceStates, {});
  const source = { id: "custom", name: "指南", url: "https://design.example.org", enabled: true };
  for (const url of ["http://example.org", "https://localhost", "https://x.local", "https://user@example.org",
    "https://[::1]", "https://127.1", "https://0xa000001", "https://192.168.1.2"]) {
    assert.equal(designSource.safeParse({ ...source, url }).success, false);
  }
  for (const ip of ["::1", "fc00::1", "fe80::1", "::ffff:192.168.1.2", "100.64.1.1", "169.254.169.254", "172.31.1.1"]) {
    assert.equal(publicAddress(ip), false);
  }
  assert.ok(publicAddress("1.1.1.1"));
  await assert.rejects(store.update({ ...settings, sources: [source, { ...source, id: "second" }] }));
  await store.update({ ...settings, sources: [source] });
  await store.update(legacy.settings);
  assert.deepEqual((await new InboxStore().list()).settings.sources, [source]);
  await store.update({ ...settings, sources: [] });
  assert.deepEqual((await new InboxStore().list()).settings.sources, []);
});

test("Fake-IP requires an exact built-in HTTPS page and a consistent DNS answer", () => {
  const choose = (url: string, ...ips: string[]) =>
    selectSourceAddress(new URL(url), ips.map(address => ({ address })));
  const fake = "198.18.1.20";
  assert.equal(publicAddress(fake), false);
  for (const { url } of defaultSources) {
    assert.equal(choose(url, fake, "198.19.0.1"), fake);
    for (const other of [url + "/more", url + "?other", url.replace("https:", "http:"),
      url.replace(/^(https:..[^/]+)/, "$1:444"), url.replace("https://", "https://user@")]) {
      assert.throws(() => choose(other, fake), /Fake-IP/);
    }
    assert.throws(() => choose(url), /拦截/);
    for (const ip of ["127.0.0.1", "169.254.169.254", "10.0.0.1", "::1", "::ffff:198.18.1.20", "192.0.2.1"]) {
      assert.throws(() => choose(url, ip), /拦截/);
      assert.throws(() => choose(url, fake, ip), /拦截/);
      assert.throws(() => choose(url, "1.1.1.1", ip), /拦截/);
    }
    assert.throws(() => choose(url, fake, "1.1.1.1"), /拦截/);
  }
  assert.throws(() => choose("https://developer.apple.com.example.org/", fake), /Fake-IP/);
  assert.equal(choose("https://example.org/", "1.1.1.1", "8.8.8.8"), "1.1.1.1");
});

test("scheduled learning recovers after failed scans and persists candidates without auto-applying", async t => {
  const { store, file, target } = await isolated(t);
  const { settings } = await store.list();
  const stale = "2025-01-01T00:00:00.000Z";
  const sourceStates = Object.fromEntries(settings.sources.map(({ id }) =>
    [id, { lastCheckedAt: stale, addedCount: 0, status: "error", error: "解析失败" }]));
  await writeFile(file, JSON.stringify({ version: 1, items: [], suppressed: [],
    settings: { ...settings, sourceStates }, radar: { lastScan: stale } }));
  const entry = learn("review", ["工具栏按钮重叠"])[0];
  let calls = 0;
  const radar = new Radar(store, { readNextPromptSettings, fetcher: async () => "设计规范", complete: async () => {
    calls++;
    return [JSON.stringify({ proposals: [{ ...entry.draft, diffSummary: "工具栏按钮需要换行。" }] })];
  } });
  const stop = new AbortController();
  t.after(() => { stop.abort(); return radar.close(); });
  await new Promise<void>((resolve, reject) => {
    const limit = setTimeout(() => reject(new Error("scheduled scan timed out")), 5000);
    store.subscribe(async event => {
      if ("radar" in event && event.radar.lastScan !== stale) {
        clearTimeout(limit);
        resolve();
      }
    }, stop.signal);
    radar.reschedule();
  });
  const state = await new InboxStore().list();
  assert.equal(calls, settings.sources.length);
  assert.equal(state.radar.error, undefined);
  assert.ok(state.radar.nextScanAt && state.radar.lastScan && state.radar.nextScanAt > state.radar.lastScan);
  assert.equal(state.items.length, 1);
  assert.equal(state.items[0].status, "pending");
  assert.equal(state.items[0].source.kind, "external-radar");
  await assert.rejects(readFile(target), { code: "ENOENT" });
  await radar.scan();
  assert.equal(calls, settings.sources.length);
  assert.ok(Object.values((await store.list()).settings.sourceStates).every(s => s.status === "unchanged"));
});

test("scan-now acknowledges before a blocked fetch, coalesces with scheduled scans and handles no sources", { timeout: 3000 }, async t => {
  const { store } = await isolated(t);
  const { settings } = await store.list();
  await store.update({ ...settings, sources: settings.sources.slice(0, 1) });
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let calls = 0;
  const radar = new Radar(store, { readNextPromptSettings, fetcher: async () => {
    calls++;
    await gate;
    return "设计规范";
  }, complete: async () => ['{"proposals":[]}'] });
  t.after(() => { release(); return radar.close(); });
  let trigger!: () => Promise<unknown>;
  registerDesignInbox({ handle(rpc: unknown, handler: (input: {}) => Promise<unknown>) {
    if (rpc === scanInbox) trigger = () => handler({});
  } } as Parameters<typeof registerDesignInbox>[0], store, {
    ...proposalActions(store, { readNextPromptSettings }), startScan: force => radar.start(force), reschedule: () => radar.reschedule(),
  });
  assert.deepEqual(await Promise.all([trigger(), trigger()]), [{ started: true }, { started: false }]);
  const pending = radar.scan();
  assert.equal(pending, radar.scan(true));
  release();
  assert.deepEqual(await pending, { added: 0 });
  assert.equal(calls, 1);
  await store.update({ ...settings, sources: [] });
  const empty = radar.scan();
  assert.deepEqual(await trigger(), { started: false });
  assert.deepEqual(await empty, { added: 0 });
  assert.equal(calls, 1);
});

test("watch streams each source, preserves concurrent edits and commits only the final result", { timeout: 3000 }, async t => {
  const { store, file } = await isolated(t);
  const { settings } = await store.list();
  const sources = settings.sources.slice(0, 3);
  await store.update({ ...settings, sources });
  const before = await readFile(file, "utf8");
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const radar = new Radar(store, { readNextPromptSettings, fetcher: async url => {
    if (url === sources[0].url) await gate;
    return "设计规范";
  }, complete: async () => ['{"proposals":[]}'] });
  const stop = new AbortController();
  t.after(() => { stop.abort(); return radar.close(); });
  const events: InboxEvent[] = [];
  const midway = new Promise<void>(resolve => store.subscribe(async event => {
    events.push(event);
    if ("radar" in event && event.radar.progress?.completed === 2) resolve();
  }, stop.signal));
  const pending = radar.scan();
  await midway;
  assert.equal(await readFile(file, "utf8"), before);
  const resumed = await new Promise<InboxEvent>(resolve => store.subscribe(async event => resolve(event), stop.signal));
  const progress = inboxSnapshot.parse(resumed).radar.progress!;
  assert.deepEqual(progress.activeSources, [sources[0].name]);
  assert.equal(progress.completed, 2);
  assert.equal(progress.total, 3);
  assert.equal(inboxFile.safeParse({ ...JSON.parse(before), radar: { progress } }).success, false);
  await store.update({ ...settings, sources, intervalHours: 12 });
  assert.deepEqual((await store.list()).radar.progress, progress);
  assert.deepEqual(JSON.parse(await readFile(file, "utf8")).radar, {});
  release();
  await pending;
  const updates = events.flatMap(event => "radar" in event && event.radar.progress ? [event.radar.progress] : []);
  assert.deepEqual(updates.map(p => [p.completed, p.activeSources.length]),
    [[0, 1], [0, 2], [1, 1], [1, 2], [2, 1], [2, 1], [3, 0]]);
  const final = inboxSnapshot.parse(events.at(-1));
  assert.equal(final.radar.progress, undefined);
  assert.equal(final.settings.intervalHours, 12);
  assert.deepEqual(final.radar.result, { total: 3, added: 0, failed: 0 });
  const restarted = await new InboxStore().list();
  assert.ok(restarted.radar.lastScan);
  assert.equal(restarted.radar.progress, undefined);
  assert.equal(restarted.radar.result, undefined);
  assert.equal(Object.keys(restarted.settings.sourceStates).length, 3);
});

test("close cancels blocked workers and clears progress without writing a partial scan", { timeout: 3000 }, async t => {
  const { store, file } = await isolated(t);
  const signals: AbortSignal[] = [];
  const radar = new Radar(store, { readNextPromptSettings, fetcher: async (_, signal) => {
    signals.push(signal);
    return new Promise<string>(() => {});
  } });
  const stop = new AbortController();
  t.after(() => stop.abort());
  const events: InboxEvent[] = [];
  const started = new Promise<void>(resolve => store.subscribe(async event => {
    events.push(event);
    if ("radar" in event && event.radar.progress?.activeSources.length === 2) resolve();
  }, stop.signal));
  radar.start();
  await started;
  await radar.close();
  await radar.close();
  assert.equal(signals.length, 2);
  assert.ok(signals.every(signal => signal.aborted));
  assert.deepEqual(inboxSnapshot.parse(events.at(-1)).radar, {});
  assert.deepEqual((await store.list()).radar, {});
  await assert.rejects(readFile(file), { code: "ENOENT" });
});

test("radar cleans, deduplicates, coalesces, skips unchanged bodies and isolates failures", async t => {
  const { store, target } = await isolated(t);
  const { settings } = await store.list();
  await store.update({ ...settings, sources: settings.sources.map(s => ({ ...s, enabled: s.id !== "wai" })) });
  let calls = 0;
  let requests = 0;
  let body = "正文";
  const entry = learn("review", ["长文本溢出"])[0];
  await writeFile(target, JSON.stringify({ ...entry.draft, id: "ap-known" }));
  const inputs: string[] = [];
  const radar = new Radar(store, { readNextPromptSettings, fetcher: async url => {
    requests++;
    if (url.includes("apple")) throw new Error("private detail");
    return "<nav>跳过</nav><script>跳过</script><svg>跳过</svg><style>跳过</style> " + body;
  }, complete: async (_, payload, schema) => {
    calls++;
    inputs.push(payload);
    assert.equal(schema.additionalProperties, false);
    const { source } = JSON.parse(payload);
    if (source.includes("Fluent")) throw new Error("private detail");
    const title = source.includes("Linear") ? "<b>乱码</b>" : "缩放后保留操作入口";
    return [JSON.stringify({ proposals: [entry.draft, { ...entry.draft, title }].map(draft =>
      ({ ...draft, diffSummary: "按钮会被截断，应保留操作入口。" })) })];
  } });
  t.after(() => radar.close());
  const [first, second] = await Promise.all([radar.scan(), radar.scan()]);
  assert.equal(requests, 5);
  assert.equal(first.added, 1);
  assert.deepEqual(first, second);
  assert.equal(calls, 4);
  assert.ok(inputs.every(input => input.includes("ap-known") && !input.includes("跳过")));
  assert.equal((await radar.scan()).added, 0);
  assert.equal(calls, 6);
  const state = await new InboxStore().list();
  assert.ok(state.radar.nextScanAt && state.radar.lastScan);
  assert.equal(state.settings.sourceStates.geist.status, "unchanged");
  assert.equal(state.settings.sourceStates.linear.status, "error");
  assert.match(state.settings.sourceStates.fluent.error!, /AI/);
  assert.doesNotMatch(JSON.stringify(state), /private detail|乱码/);
  assert.equal(state.items[0].draft.title, "缩放后保留操作入口");
  body = "变化";
  await radar.scan();
  assert.equal(calls, 10);
  await radar.scan(true);
  assert.equal(calls, 14);
  assert.equal(JSON.parse(await readFile(target, "utf8")).id, "ap-known");
});

test("a 45s AI timeout isolates one uncooperative model and persists the remaining sources", { timeout: 3000 }, async t => {
  const { store, target } = await isolated(t);
  const { settings } = await store.list();
  const sources = settings.sources.slice(0, 3);
  await store.update({ ...settings, sources });
  const timeouts: AbortController[] = [];
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  t.mock.method(AbortSignal, "timeout", (ms: number) => {
    if (ms !== 45_000) return timeout(ms);
    const controller = new AbortController();
    timeouts.push(controller);
    return controller.signal;
  });
  const draft = learn("review", ["工具栏按钮重叠"])[0].draft;
  const signals: AbortSignal[] = [];
  const radar = new Radar(store, { readNextPromptSettings, fetcher: async () => "设计规范",
    complete: async (_, payload, _schema, _settings, signal) => {
      signals.push(signal);
      if (JSON.parse(payload).source === sources[0].name) {
        timeouts[0].abort();
        return new Promise<string[]>(() => {});
      }
      return [JSON.stringify({ proposals: [{ ...draft, diffSummary: "工具栏按钮需要换行。" }] })];
    } });
  t.after(() => radar.close());
  assert.deepEqual(await radar.scan(), { added: 1 });
  assert.equal(timeouts.length, 3);
  assert.deepEqual(signals.map(signal => signal.aborted), [true, false, false]);
  const saved = await new InboxStore().list();
  assert.deepEqual(sources.map(s => saved.settings.sourceStates[s.id].status), ["error", "ok", "ok"]);
  assert.match(saved.settings.sourceStates[sources[0].id].error!, /AI 提炼超时/);
  assert.deepEqual((await store.list()).radar.result, { added: 1, total: 3, failed: 1 });
  assert.equal(saved.items[0].status, "pending");
  await assert.rejects(readFile(target), { code: "ENOENT" });
});

test("close aborts an active AI request without recording a source failure", { timeout: 3000 }, async t => {
  const { store } = await isolated(t);
  let ready!: (signal: AbortSignal) => void;
  const started = new Promise<AbortSignal>(resolve => { ready = resolve; });
  const radar = new Radar(store, { readNextPromptSettings, fetcher: async () => "设计规范",
    complete: async (_, _payload, _schema, _settings, signal) => {
      ready(signal);
      return new Promise<string[]>(() => {});
    } });
  radar.start();
  const signal = await started;
  await radar.close();
  assert.ok(signal.aborted);
  const snapshot = await store.list();
  assert.deepEqual(snapshot.radar, {});
  assert.deepEqual(snapshot.settings.sourceStates, {});
});

test("unconfigured model reports actionable errors without fabricated proposals", async t => {
  const { store } = await isolated(t);
  const radar = new Radar(store, { fetcher: async () => "设计规范",
    readNextPromptSettings: async () => ({ ...DEFAULT_NEXT_PROMPT_SETTINGS, model: "" }) });
  t.after(() => radar.close());
  assert.equal((await radar.scan()).added, 0);
  const state = await store.list();
  assert.match(state.radar.error!, /Next Prompt/);
  assert.equal(Object.values(state.settings.sourceStates).filter(s => s.status === "error").length, 6);
});

test("factory filters server-only feedback, masks credentials and deduplicates across runs", async t => {
  const { store } = await isolated(t);
  const issue = ["Fix token=hidden"];
  assert.deepEqual(learn("request", issue), []);
  assert.deepEqual(learn("review", issue), []);
  const mixed = [...issue, "工具栏按钮重叠，次要操作应换行"];
  await Promise.all([store.collect(learn("request", mixed)), store.collect(learn("review", mixed))]);
  const { items } = await store.list();
  assert.equal(items.length, 1);
  assert.doesNotMatch(JSON.stringify(items), /hidden/);
});

test("apply validates each line, preserves unrelated rules and converges after replay", async t => {
  const { store, target } = await isolated(t);
  const actions = proposalActions(store, { readNextPromptSettings });
  await store.collect(learn("review", ["按钮重叠", "颜色对比度不足"]).map(item => ({
    ...item, source: { kind: "external-radar" as const, name: "指南", sourceUrl: "https://example.com" },
  })));
  const [first, second] = (await store.list()).items;
  const input = { id: first.id, revision: first.revision, target };
  await writeFile(target, '{"id":"ap-invalid"}\n');
  await assert.rejects(actions.apply(input), /第 1 行/);
  assert.equal(await readFile(target, "utf8"), '{"id":"ap-invalid"}\n');
  assert.equal((await store.list()).items[0].status, "pending");
  await assert.rejects(actions.apply({ ...input, target: "~/.old/anti-patterns.jsonl" }), /路径/);
  const original = { ...first.draft, id: "ap-existing" };
  await writeFile(target, [original, { ...first.draft, title: "old" }].map(rule => JSON.stringify(rule)).join("\n"));
  await Promise.all([actions.apply(input), actions.apply(input), actions.apply({ ...input, id: second.id })]);
  const rules = (await readFile(target, "utf8")).trim().split("\n").map(line => JSON.parse(line));
  assert.deepEqual(rules, [original, first.draft, second.draft]);
  const items = (await new InboxStore().list()).items;
  assert.ok(items.every(item => item.status === "applied" && item.appliedAt && item.appliedPath === target));
  await assert.rejects(actions.discard(input), /变更/);
});

test("refine rejects stale writes, restores previous draft, discard suppresses even after history removal", async t => {
  const { store, file } = await isolated(t);
  const prompts: string[] = [];
  const actions = proposalActions(store, { readNextPromptSettings, complete: async (_, payload) => {
    prompts.push(payload);
    const { draft } = JSON.parse(payload);
    return [JSON.stringify({ ...draft, title: "导航标题自适应", do: "导航标题允许折行", dont: "不要截断导航标题",
      severity: "P0", platforms: ["mobile"], enforcement: "gate2_static", graduation_hint: "检查导航标题行数" })];
  } });
  const entries = learn("review", ["长文本溢出"]);
  await store.collect(entries);
  const [item] = (await store.list()).items;
  const edit = { id: item.id, revision: 0, feedback: "将列表标题改为导航标题 token=private" };
  await assert.rejects(actions.apply({ id: item.id, revision: 0, target: (await store.list()).settings.target }), /提炼/);
  const updated = await actions.refine(edit);
  assert.match(updated.draft.do, /导航标题/);
  assert.doesNotMatch(prompts[0], /private/);
  assert.equal(updated.draft.severity, "P0");
  assert.deepEqual(updated.draft.platforms, ["mobile"]);
  assert.equal(updated.draft.id, item.id);
  assert.deepEqual((await new InboxStore().list()).items[0], updated);
  assert.deepEqual(updated.previousDraft, item.draft);
  await assert.rejects(actions.refine(edit), /变更/);
  const restored = await actions.refine({ id: item.id, revision: 1, restore: true });
  assert.deepEqual(restored.draft, item.draft);
  assert.equal(restored.previousDraft, undefined);
  await assert.rejects(actions.apply({ id: item.id, revision: 2, target: (await store.list()).settings.target }), /提炼/);
  const discarded = await actions.discard({ id: item.id, revision: 2 });
  assert.equal(discarded.status, "discarded");
  const persisted = JSON.parse(await readFile(file, "utf8"));
  assert.deepEqual(persisted.suppressed, [item.fingerprint]);
  await writeFile(file, JSON.stringify({ ...persisted, items: [] }));
  assert.equal((await new InboxStore().collect(entries)).added, 0);
});

test("invalid, unchanged and late model results cannot overwrite a proposal", async t => {
  const { store, file } = await isolated(t);
  await store.collect(learn("review", ["按钮误触"]));
  const [item] = (await store.list()).items;
  const edit = { id: item.id, revision: 0, feedback: "优先处理按钮误触" };
  const before = await readFile(file, "utf8");
  for (const result of [{}, { ...item.draft, id: "ap-another" }, { ...item.draft, severity: "P5" }]) {
    const actions = proposalActions(store, { readNextPromptSettings, complete: async () => [JSON.stringify(result)] });
    await assert.rejects(actions.refine(edit), /不合格|未产生变化/);
    assert.equal(await readFile(file, "utf8"), before);
  }
  const actions = proposalActions(store, { readNextPromptSettings, complete: async () => {
    await proposalActions(store, { readNextPromptSettings }).discard(edit);
    return [JSON.stringify({ ...item.draft, title: "防止按钮误触" })];
  } });
  await assert.rejects(actions.refine(edit), /已变更/);
  assert.equal((await new InboxStore().list()).items[0].status, "discarded");
});

test("refine preserves comparisons and multiline rules while rejecting markup and control bytes", async t => {
  const { store, file } = await isolated(t);
  const [entry] = learn("review", ["热区过小"]);
  entry.draft.dont = "宽度 < 600px 时不要隐藏操作，误差 > 1px 时重新布局。";
  entry.draft.graduation_hint = "检查 scrollWidth <= clientWidth\n\t并验证两种主题。";
  await store.collect([entry]);
  const [item] = (await store.list()).items;
  const edit = { id: item.id, revision: 0, feedback: "对比度 >= 4.5:1，热区 >= 44px" };
  const revise = (value: string) => proposalActions(store, { readNextPromptSettings, complete: async () =>
    [JSON.stringify({ ...item.draft, do: value })] }).refine(edit);
  const before = await readFile(file, "utf8");
  for (const bad of ["<b>乱码</b>", "中文<br/>", "<!--注释-->", "中文\u0007", "中文\uFFFD", "网页&amp;片段"]) {
    await assert.rejects(revise(bad), /不符合中文规范/);
    assert.equal(await readFile(file, "utf8"), before);
  }
  const value = "对比度 >= 4.5:1\r\n热区 >= 44px";
  await revise(value);
  const [saved] = (await new InboxStore().list()).items;
  assert.deepEqual(saved.draft, { ...item.draft, do: value });
  assert.deepEqual(saved.previousDraft, item.draft);
});

test("preview seeds only empty inboxes and preserves existing settings and decisions", async t => {
  const { file, store } = await isolated(t);
  const dir = process.env.PASEO_PLUS_DATA_DIR!;
  const script = await readFile(new URL("../../docker/preview-entrypoint.sh", import.meta.url), "utf8");
  const input = script.split("node <<'EOF'\n")[1].split("\nEOF\n")[0];
  const boot = (mode: string) => execFileSync(process.execPath, [], { input,
    env: { PASEO_DIR: dir, SETTINGS_DIR: dir, DATA_DIR: dir, PREVIEW_MODE: mode } });
  boot("false");
  await assert.rejects(readFile(file), { code: "ENOENT" });
  boot("true");
  const { items } = await store.list();
  assert.deepEqual(items.map(item => item.status), ["pending", "pending", "pending", "applied", "discarded"]);
  assert.ok(items[0].previousDraft);
  assert.equal(items[1].previousDraft?.do, "空间不足时缩短路径。");
  await proposalActions(store, { readNextPromptSettings }).refine({ id: items[0].id, revision: items[0].revision, restore: true });
  const restored = await readFile(file, "utf8");
  boot("true");
  assert.equal(await readFile(file, "utf8"), restored);
  const state = JSON.parse(restored);
  state.items = [];
  state.settings.intervalHours = 72;
  state.radar.lastScan = new Date().toISOString();
  await writeFile(file, JSON.stringify(state));
  boot("true");
  const filled = await store.list();
  assert.equal(filled.items.length, items.length);
  assert.equal(filled.settings.intervalHours, 72);
  assert.equal(filled.radar.lastScan, state.radar.lastScan);
  assert.deepEqual(JSON.parse(await readFile(file, "utf8")).suppressed, state.suppressed);
});

test("factory capture rejects instructions and separates multiple observed defects from mixed feedback", async t => {
  const { store, file } = await isolated(t);
  const controls = [
    "请补齐 M6 验证记录，禁止变更权限，运行 npm run check 和 git diff --check。",
    "仅在 client/example.tsx 工作，提交 Preview 截图，不要推送。", "检查按钮是否重叠，验证标题溢出。",
    "界面不够好看，请优化", "窄屏没有出现按钮重叠", "按钮溢出已修复", "执行命令 echo 按钮重叠",
    "修改任务权限后重试", "请确认测试结果，汇报所有流程", "在界面中添加导航和按钮",
  ];
  for (const source of ["request", "review"] as const) {
    assert.deepEqual(learn(source, controls), []);
    const mixed = controls.join("\n") + "\n工具栏按钮重叠，建议换行；补齐记录。暗色正文对比度不足；打开已有草稿后消失。";
    const candidates = learn(source, [mixed, "工具栏按钮重叠"]);
    assert.equal(candidates.length, 3);
    assert.match(JSON.stringify(candidates), /换到下一行/);
    assert.match(JSON.stringify(candidates), /4.5:1/);
    assert.match(JSON.stringify(candidates), /选中态/);
    assert.equal((await store.collect(candidates)).added, source === "request" ? 3 : 0);
  }
  assert.doesNotMatch(await readFile(file, "utf8"), /example|权限|npm|M6|git diff|补齐|流程/);
});

test("factory checks and passing observations are not evidence of defects", () => {
  const checks = [
    "补齐 M6 验证记录，核对 390px 下无按钮遮挡、无文字截断，禁止变更权限，运行 npm run check",
    "请补齐 M6 验证记录，确认底栏不遮挡内容，不要修改其他工作树",
    "已核对 390px 下底栏不遮挡内容，按钮无遮挡，文字无截断",
    "请核对以下项目，工具栏按钮重叠，底栏遮挡内容",
    "确认以下问题是否解决，卡片重复边框，列表错位",
    "无按钮遮挡，无文字截断，卡片无重复边框，列表无错位，键盘焦点无丢失",
    "底栏不遮挡内容，内容不被底栏遮挡，按钮不重叠，不出现按钮重叠，草稿未丢失",
    "卡片边框没有重复，列表标题不再重复，未发现文字对比度不足",
  ];
  for (const source of ["request", "review"] as const) {
    for (const line of checks) assert.deepEqual(learn(source, [line]), [], line);
  }
});

test("factory keeps only observed defects after a passing check and preserves negative problem wording", async t => {
  const { store } = await isolated(t);
  const mixed = [
    "390px 下底栏不遮挡内容，但顶部工具栏按钮重叠",
    "已确认文字无截断，底栏没有遮挡内容，不过顶部工具栏按钮重叠",
    "内容不被底栏遮挡但顶部工具栏按钮重叠",
    "已核对底栏不遮挡，实际发现顶部工具栏按钮重叠",
    "核对按钮重叠问题；确认按钮重叠",
  ];
  for (const line of mixed) {
    const candidates = learn("review", [line]);
    assert.deepEqual(candidates.map(c => c.draft.components), [["toolbar"]], line);
    await store.collect(candidates);
  }
  assert.equal((await store.list()).items.length, 1);
  const issues = learn("review", [
    "草稿不见了，列表未对齐，焦点未恢复，删除没有确认，按钮点不到，文字看不清，深色文字对比度不足",
  ]);
  assert.deepEqual(issues.map(c => c.draft.components), [
    ["sidebar"], ["list"], ["dialog"], ["button"], ["button"], ["label"],
  ]);
});

test("old factory history is filtered before snapshots, subscriptions, replay, restore and direct actions", async t => {
  const { store, file, target } = await isolated(t);
  await store.collect(learn("review", ["工具栏按钮重叠", "文字对比度过低", "草稿消失", "删除和保存紧邻", "列表文字溢出", "底栏遮挡内容"]));
  const state = JSON.parse(await readFile(file, "utf8"));
  const [raw, good, applied, stale, legacy, passed] = state.items;
  passed.diffSummary = "已核对底栏不遮挡内容，文字无截断";
  passed.draft.title = passed.diffSummary;
  passed.draft.dont = "避免再次出现该评审问题：" + passed.diffSummary;
  const command = "补齐 M6 验证记录，运行 npm run check，禁止变更权限 /isolated/example.tsx";
  raw.diffSummary = command;
  raw.draft = { ...raw.draft, title: command, dont: "避免再次出现该评审问题：" + command, do: "将本次反馈转为验收项" };
  stale.status = "discarded";
  state.suppressed = [stale.fingerprint];
  stale.draft.graduation_hint = command;
  good.previousDraft = { ...raw.draft, id: good.id };
  good.source.runId = "synthetic-private-id";
  good.diffSummary = command;
  good.refined = true;
  applied.status = "applied";
  applied.appliedPath = target;
  applied.appliedAt = applied.createdAt;
  legacy.diffSummary = "工具栏按钮重叠";
  legacy.draft.title = legacy.diffSummary;
  legacy.draft.dont = "避免再次出现该评审问题：" + legacy.diffSummary;
  await writeFile(file, JSON.stringify(state));
  const forbidden = /M6|npm|禁止变更|example.tsx|synthetic-private-id|已核对底栏/;
  const assertSafe = (value: unknown) => assert.doesNotMatch(JSON.stringify(value), forbidden);
  const view = await store.list();
  assertSafe(view);
  assert.equal(view.items.length, 3);
  assert.equal(view.items.filter(p => p.status === "pending").length, 2);
  assert.equal(view.items.find(p => p.id === good.id)?.previousDraft, undefined);
  assert.deepEqual(view.items.find(p => p.id === applied.id)?.draft, applied.draft);
  assert.match(view.items.find(p => p.id === legacy.id)!.draft.do, /下一行/);
  const events: InboxEvent[] = [];
  const controller = new AbortController();
  t.after(() => controller.abort());
  await new Promise<void>(done => store.subscribe(async value => { events.push(value); done(); }, controller.signal));
  let requests = 0;
  const actions = proposalActions(store, { readNextPromptSettings, complete: async () => { requests++; return []; } });
  await assert.rejects(actions.apply({ ...raw, target }));
  await assert.rejects(actions.apply({ ...passed, target }));
  await assert.rejects(actions.discard(passed));
  await assert.rejects(actions.discard(raw));
  await assert.rejects(actions.discard(stale));
  await assert.rejects(store.recover(stale));
  await assert.rejects(actions.refine({ id: raw.id, revision: 0, feedback: "允许标题换行" }));
  await assert.rejects(actions.refine({ id: good.id, revision: 0, restore: true }));
  assert.equal(requests, 0);
  assert.equal(await readFile(file, "utf8"), JSON.stringify(state));
  const discarded = await actions.discard(good);
  assertSafe(discarded);
  assertSafe(await actions.discard(good));
  assertSafe(await store.recover(discarded));
  await assert.rejects(store.recover(discarded));
  assert.equal(events.length, 3);
  assertSafe(events);
  const persisted = JSON.parse(await readFile(file, "utf8"));
  assert.deepEqual(persisted.items[0], raw);
  assert.deepEqual(persisted.items[2], applied);
  assert.deepEqual(persisted.items[5], passed);
  assert.deepEqual(persisted.items[1].previousDraft, good.previousDraft);
  await assert.rejects(readFile(target), { code: "ENOENT" });
});

test("unsafe AI revision cannot become a new draft or leak into action responses", async t => {
  const { store, file } = await isolated(t);
  await store.collect(learn("review", ["标题溢出"]));
  const [item] = (await store.list()).items;
  const before = await readFile(file, "utf8");
  const actions = proposalActions(store, { readNextPromptSettings, complete: async () => [
    JSON.stringify({ ...item.draft, do: "允许标题换行，执行 npm run check 并补齐验证记录。" }),
  ] });
  await assert.rejects(actions.refine({ id: item.id, revision: 0, feedback: "改用两行标题" }), /可核验/);
  assert.equal(await readFile(file, "utf8"), before);
});

test("factory accepts visual terminology but rejects inbox maintenance, engineering instructions and internal references", () => {
  const controls = [
    "把旧污染提案里的按钮溢出彻底过滤掉", "清理历史里草稿消失的旧提案",
    "旧提案中关于文字对比度不足的记录未过滤", "收件箱待审列表仍显示底栏遮挡提案",
    "隐藏历史记录中的按钮重叠", "删掉旧污染里的草稿消失", "待审记录未过滤，按钮重叠仍在其中",
    "执行测试覆盖按钮重叠", "测试命令检查文字对比度不足", "回归测试：草稿消失", "单元测试失败：标题溢出",
    "运行 npm test -- 标题溢出", "worktree-abc 标题溢出", "task-94826 控件文字对比度不足",
    "按钮溢出需补齐 M6 验证记录", "runner_id=sample-22 按钮重叠",
  ];
  for (const source of ["request", "review"] as const) {
    for (const text of controls) assert.deepEqual(learn(source, [text]), [], text);
    const candidates = learn(source, [
      "深色/浅色主题下辅助文字对比度不足",
      "移动端 tab-bar 遮挡底部列表项",
      "清理历史草稿消失的旧提案；工具栏按钮重叠，次要操作需要换行。",
    ]);
    assert.deepEqual(candidates.map(c => c.draft.components), [["label"], ["navigation"], ["toolbar"]]);
    assert.doesNotMatch(JSON.stringify(candidates), /旧提案|草稿消失/);
  }
});

test("frontend vocabulary survives AI revision, old draft restore, application and reopening without allowing paths or commands", async t => {
  const { store, file, target } = await isolated(t);
  await store.collect(learn("review", ["工具栏按钮重叠"]));
  const [item] = (await store.list()).items;
  const draft = { ...item.draft, title: "深色/浅色主题下的导航文字", components: ["tab-bar", "icon-button"],
    dont: "窄屏标签挤出按钮，aria-label 也缺少可读文本。",
    do: "缩短 tab-bar 的显示文字，设定 `min-width` 并保留完整的 aria-label。",
    graduation_hint: "在深色 / 浅色主题下测试键盘焦点和读屏标签。" };
  let result = draft;
  const actions = proposalActions(store, { readNextPromptSettings, complete: async () => [JSON.stringify(result)] });
  const edit = { id: item.id, revision: 0, feedback: "缩短导航文字" };
  const before = await readFile(file, "utf8");
  for (const extra of [" /synthetic/private", " client/app/view", " ./example.tsx", " C:\\test\\sample",
    " run-synthetic-9", " executionId=sample", " 补齐测试记录", " 执行单元测试", " 运行 pnpm test", " 清理收件箱旧提案"]) {
    result = { ...draft, graduation_hint: draft.graduation_hint + extra };
    await assert.rejects(actions.refine(edit), /可核验/, extra);
    assert.equal(await readFile(file, "utf8"), before);
  }
  result = draft;
  const changed = await actions.refine(edit);
  assert.deepEqual(changed.draft, draft);
  result = { ...draft, do: "缩短导航文字。" };
  const next = await actions.refine({ ...edit, revision: changed.revision });
  assert.deepEqual(next.previousDraft, draft);
  const restored = await actions.refine({ id: item.id, revision: next.revision, restore: true });
  assert.deepEqual(restored.draft, draft);
  const applied = await actions.apply({ id: item.id, revision: restored.revision, target });
  assert.equal(applied.status, "applied");
  assert.deepEqual((await new InboxStore().list()).items[0], applied);
  assert.deepEqual(JSON.parse(await readFile(target, "utf8")), draft);
});

for (const [kind, advice] of [
  ["custom advice", "缩短次要按钮标签并保留可读文本。"],
  ["placeholder", "将本次反馈转为验收项，修改后在相关视口复现并核对交互结果。"],
]) {
  test(`applying a refined legacy proposal with ${kind} persists the exact rule shown`, async t => {
    const { store, file, target } = await isolated(t);
    const issue = "工具栏按钮重叠";
    await store.collect(learn("review", [issue]));
    const state = JSON.parse(await readFile(file, "utf8"));
    const [item] = state.items;
    item.refined = true;
    item.diffSummary = issue;
    item.draft.title = issue;
    item.draft.dont = "避免再次出现该评审问题：" + issue;
    item.draft.do = advice;
    await writeFile(file, JSON.stringify(state));

    const [preview] = (await store.list()).items;
    assert.notEqual(preview.draft.do, advice);
    const actions = proposalActions(store, { readNextPromptSettings });
    const input = { id: preview.id, revision: preview.revision, target };
    const applied = await actions.apply(input);
    assert.equal(applied.status, "applied");
    assert.deepEqual(applied.draft, preview.draft);
    assert.deepEqual((await new InboxStore().list()).items, [applied]);
    assert.deepEqual(await actions.apply(input), applied);
    assert.deepEqual(JSON.parse(await readFile(target, "utf8")), preview.draft);
  });
}

test("safe adopted legacy advice remains visible without disclosing the old capture or editing history", async t => {
  const { store, file, target } = await isolated(t);
  await store.collect(learn("review", ["工具栏按钮重叠"]));
  const state = JSON.parse(await readFile(file, "utf8"));
  const [item] = state.items;
  const issue = "在窄屏标题溢出";
  item.status = "applied";
  item.appliedPath = target;
  item.appliedAt = item.createdAt;
  item.diffSummary = issue;
  item.draft.title = issue;
  item.draft.dont = "避免再次出现该评审问题：" + issue;
  item.draft.do = "缩短标题并设置 min-width 为零。";
  item.draft.graduation_hint = "测试深色/浅色主题下的标题换行。";
  const original = JSON.stringify(state);
  await writeFile(file, original);
  const view = (await store.list()).items[0];
  assert.equal(view.status, "applied");
  assert.equal(view.draft.do, item.draft.do);
  assert.doesNotMatch(JSON.stringify(view), /在窄屏标题溢出|评审问题/);
  assert.equal(await readFile(file, "utf8"), original);
});
