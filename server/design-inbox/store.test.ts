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
const { Radar } = await import("./radar");
const { learn } = await import("./learning");
const { DEFAULT_NEXT_PROMPT_SETTINGS } = await import("../../shared/next-prompt");
const { publicAddress } = await import("./source");
const { designSource } = await import("../../shared/design-inbox");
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
  await store.collect(learn({ id: "run", title: "UI" } as Parameters<typeof learn>[0], ["按钮溢出"], []));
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
  await store.collect(learn({ id: "run", title: "UI" } as Parameters<typeof learn>[0], ["按钮重叠"], []));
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

test("radar cleans, deduplicates, coalesces, skips unchanged bodies and isolates failures", async t => {
  const { store, target } = await isolated(t);
  const { settings } = await store.list();
  await store.update({ ...settings, sources: settings.sources.map(s => ({ ...s, enabled: s.id !== "wai" })) });
  let calls = 0;
  let requests = 0;
  let body = "正文";
  const entry = learn({ id: "run", title: "UI" } as Parameters<typeof learn>[0], ["长文本溢出"], [])[0];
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
  const run = { id: "a", title: "server", requirement: "RPC" } as Parameters<typeof learn>[0];
  const issue = ["Fix token=hidden"];
  assert.deepEqual(learn(run, issue, ["server/api.ts"]), []);
  const entries = learn(run, issue, ["client/app.tsx"]);
  await Promise.all([store.collect(entries), store.collect(learn({ ...run, id: "b" }, issue, ["ui/app.tsx"]))]);
  const { items } = await store.list();
  assert.equal(items.length, 1);
  assert.doesNotMatch(JSON.stringify(items), /hidden/);
});

test("apply validates each line, preserves unrelated rules and converges after replay", async t => {
  const { store, target } = await isolated(t);
  const actions = proposalActions(store, { readNextPromptSettings });
  const run = { id: "run", title: "UI" } as Parameters<typeof learn>[0];
  await store.collect(learn(run, ["按钮重叠", "颜色对比度不足"], []).map(item => ({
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
  const entries = learn({ id: "run", title: "UI" } as Parameters<typeof learn>[0], ["长文本溢出"], []);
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
  await store.collect(learn({ id: "run", title: "UI" } as Parameters<typeof learn>[0], ["按钮误触"], []));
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
  const [entry] = learn({ id: "run", title: "UI" } as Parameters<typeof learn>[0], ["热区过小"], []);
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
