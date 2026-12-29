import assert from "node:assert/strict";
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
loader.deregister();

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

test("radar coalesces manual requests, tolerates failure and never writes the rule library", async t => {
  const { store, target } = await isolated(t);
  let requests = 0;
  const radar = new Radar(store, async url => {
    requests++;
    if (url.includes("apple")) throw new Error("network unavailable");
    if (url.includes("fluent")) return "keyboard navigation";
    if (url.includes("google")) return "key actions";
    if (url.includes("linear")) return "visual noise";
    return "color scales";
  });
  t.after(() => radar.close());
  const [first, second] = await Promise.all([radar.scan(), radar.scan()]);
  assert.equal(requests, 5);
  assert.equal(first.added, 4);
  assert.deepEqual(first, second);
  assert.equal((await radar.scan()).added, 0);
  const state = await new InboxStore().list();
  assert.match(state.radar.error!, /Apple/);
  assert.ok(state.items.every(item => item.status === "pending" && item.source.kind === "external-radar"));
  await assert.rejects(readFile(target), { code: "ENOENT" });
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
  const actions = proposalActions(store);
  const run = { id: "run", title: "UI" } as Parameters<typeof learn>[0];
  await store.collect(learn(run, ["按钮重叠", "颜色对比度不足"], []));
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
  const actions = proposalActions(store);
  const entries = learn({ id: "run", title: "UI" } as Parameters<typeof learn>[0], ["长文本溢出"], []);
  await store.collect(entries);
  const [item] = (await store.list()).items;
  const edit = { id: item.id, revision: 0, feedback: "将列表标题改为导航标题" };
  const updated = await actions.refine(edit);
  assert.match(updated.draft.do, /导航标题/);
  assert.deepEqual(updated.previousDraft, item.draft);
  await assert.rejects(actions.refine(edit), /变更/);
  const restored = await actions.refine({ id: item.id, revision: 1, restore: true });
  assert.deepEqual(restored.draft, item.draft);
  assert.equal(restored.previousDraft, undefined);
  const discarded = await actions.discard({ id: item.id, revision: 2 });
  assert.equal(discarded.status, "discarded");
  const persisted = JSON.parse(await readFile(file, "utf8"));
  assert.deepEqual(persisted.suppressed, [item.fingerprint]);
  await writeFile(file, JSON.stringify({ ...persisted, items: [] }));
  assert.equal((await new InboxStore().collect(entries)).added, 0);
});
