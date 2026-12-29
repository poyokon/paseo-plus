import assert from "node:assert/strict";
import { lstat, mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { after, test } from "node:test";
import { registerLocalTs } from "../../test-support/local-ts.mjs";

const loader = registerLocalTs();
after(() => loader.deregister());
const { BotStore } = await import("./store");
const { botRecordSchema } = await import("../../shared/bots");

test("serializes concurrent writes and recovers the queue after rejection", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "bot-store-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = join(root, "bots.json");
  const store = new BotStore(file, root);
  await assert.rejects(store.transaction(() => { throw new Error("failed"); }), /failed/);
  const date = new Date().toISOString();
  await Promise.all(Array.from({ length: 16 }, (_, index) => store.transaction(async (bots) => {
    await Promise.resolve();
    bots.push(botRecordSchema.parse({
      id: `bot-${index}`, name: `Bot ${index}`, roleTitle: "",
      avatar: { kind: "emoji", value: "🤖", accent: "#112233" },
      persona: { systemPrompt: "", tone: "" },
      runtime: { provider: "codex", model: "gpt-5" },
      scope: { mode: "home_only", projectIds: [] },
      createdAt: date, updatedAt: date,
    }));
  })));
  assert.equal((await new BotStore(file, root).read()).length, 16);
  assert.equal(JSON.parse(await readFile(file, "utf8")).version, 1);
  const ws = await store.workspaceDir("bot-123");
  assert.equal(ws.root, join(root, "bot-workspaces"));
  assert.equal(ws.botDir, join(root, "bot-workspaces", "bot-123"));
  assert.equal((await lstat(ws.botDir)).mode & 0o777, 0o700);
  await store.writeMemory("bot-123", []);
  const handoffs = await store.handoffsDir("bot-123");
  const memoryPath = join(root, "bots", "bot-123", "memory-items.json");
  assert.equal(handoffs, join(root, "bots", "bot-123", "handoffs"));
  assert.ok((await lstat(memoryPath)).isFile());
  for (const base of [ws.root, ws.botDir]) {
    assert.ok(relative(base, memoryPath).startsWith(".."));
    assert.ok(relative(base, handoffs).startsWith(".."));
  }
  await assert.rejects(store.workspaceDir("../escape"));
  await symlink(root, join(root, "bot-workspaces", "symlink"));
  await assert.rejects(store.workspaceDir("symlink"), /普通目录/);
});

test("v1 compaction retains only a private draft key on ended topics and never evicts unresolved work", async t => {
  const root = await mkdtemp(join(tmpdir(), "bot-store-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = join(root, "bots.json");
  const date = new Date().toISOString();
  const runtime = { provider: "codex", model: "gpt-5" };
  const history = Array.from({ length: 100 }, (_, i) => ({
    agentId: "agent-" + i, workspaceId: "workspace", createdAt: date, endedAt: date,
  }));
  const bot = botRecordSchema.parse({
    id: "original", name: "Bot", roleTitle: "", runtime, createdAt: date, updatedAt: date,
    avatar: { kind: "icon", value: "Bot", accent: "#112233" },
    persona: { systemPrompt: "", tone: "" }, scope: { mode: "home_only", projectIds: [] },
    threads: [...history, { ...history[0], agentId: "live", endedAt: null }],
  });
  const receipt = (agentId: string, state: string, submission = "digest") =>
    ({ agentId, state, submission, hostId: "host", workspaceId: "workspace", runtime });
  const unresolved = {
    creating: receipt("pending", "creating"), sending: receipt("in-flight", "sending"),
    ready: receipt("live", "ready"), orphan: receipt("unknown", "sent"),
  };
  const draftReceipts = { ...Object.fromEntries(history.map(({ agentId }, i) =>
    ["draft-" + i, i % 2 ? receipt(agentId, "sent") : receipt(agentId, "ready", "attachment")])), ...unresolved };
  const source = JSON.stringify({ version: 1, bots: [{ ...bot, draftReceipts }] }, null, 2);
  await writeFile(file, source);
  const store = new BotStore(file, root);
  const updates: unknown[] = [];
  store.subscribe(snapshot => updates.push(snapshot));
  await assert.rejects(store.transaction(() => { throw new Error("abort"); }), /abort/);
  assert.equal(await readFile(file, "utf8"), source);
  await store.transaction(() => {});
  const [saved] = await new BotStore(file, root).read();
  assert.deepEqual(saved.draftReceipts, unresolved);
  assert.deepEqual(saved.threads.slice(0, history.length).map(thread => thread.closedDraftId), history.map((_, i) => "draft-" + i));
  assert.deepEqual(botRecordSchema.parse(saved), bot);
  const compacted = await readFile(file, "utf8");
  assert.equal(JSON.parse(compacted).version, 1);
  assert.ok(compacted.length < source.length);
  await store.transaction(() => {});
  assert.equal(await readFile(file, "utf8"), compacted);
  assert.deepEqual(updates, []);
});

test("corrupt and unsupported files report an error and stay intact", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "bot-store-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = join(root, "bots.json");
  const store = new BotStore(file, root);
  for (const source of ["{", '{"version":2,"bots":[]}']) {
    await writeFile(file, source);
    await assert.rejects(store.read(), /损坏或版本/);
    await assert.rejects(store.transaction(() => assert.fail("must not write")), /损坏或版本/);
    assert.equal(await readFile(file, "utf8"), source);
  }
});

test("a rollback failure preserves the original atomic write error", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "bot-store-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = join(root, "bots.json");
  const store = new BotStore(file, root);
  let rolledBack = false;
  await assert.rejects(store.transaction(async (bots) => {
    await mkdir(file);
    const date = new Date().toISOString();
    bots.push(botRecordSchema.parse({
      id: "test-bot", name: "Assistant", roleTitle: "",
      avatar: { kind: "icon", value: "Bot", accent: "#112233" },
      persona: { systemPrompt: "", tone: "" },
      runtime: { provider: "codex", model: "gpt-5" },
      scope: { mode: "home_only", projectIds: [] },
      createdAt: date, updatedAt: date,
    }));
  }, async () => {
    rolledBack = true;
    throw new Error("rollback failed");
  }), { code: "EISDIR" });
  assert.equal(rolledBack, true);
});

test("read caches parsed records by file stamp with clone isolation and reflects external edits, renames, and deletes", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "bot-store-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = join(root, "bots.json");
  const store = new BotStore(file, root);
  const date = new Date().toISOString();
  const makeRecord = (name: string) => botRecordSchema.parse({
    id: "cached-bot", name, roleTitle: "",
    avatar: { kind: "icon", value: "Bot", accent: "#112233" },
    persona: { systemPrompt: "", tone: "" },
    runtime: { provider: "codex", model: "gpt-5" },
    scope: { mode: "home_only", projectIds: [] },
    createdAt: date, updatedAt: date,
  });

  await writeFile(file, JSON.stringify({ version: 1, bots: [makeRecord("Alpha")] }));

  const originalParse = JSON.parse;
  let parseCalls = 0;
  JSON.parse = ((...args: Parameters<typeof JSON.parse>) => {
    parseCalls += 1;
    return originalParse(...args);
  }) as typeof JSON.parse;
  t.after(() => { JSON.parse = originalParse; });

  const first = await store.read();
  assert.equal(first[0]?.name, "Alpha");
  assert.equal(parseCalls, 1);

  first[0].name = "Mutated In Caller";
  const second = await store.read();
  const third = await store.read();
  assert.equal(second[0]?.name, "Alpha");
  assert.equal(third[0]?.name, "Alpha");
  assert.equal(parseCalls, 1);

  await writeFile(file, JSON.stringify({ version: 1, bots: [makeRecord("Bravo-Edited")] }));
  const afterEdit = await store.read();
  assert.equal(afterEdit[0]?.name, "Bravo-Edited");
  assert.equal(parseCalls, 2);

  const replacement = join(root, "bots.replacement.json");
  await writeFile(replacement, JSON.stringify({ version: 1, bots: [makeRecord("Charl-Rename")] }));
  await rename(replacement, file);
  const afterRename = await store.read();
  assert.equal(afterRename[0]?.name, "Charl-Rename");
  assert.equal(parseCalls, 3);

  await rm(file);
  assert.deepEqual(await store.read(), []);
  assert.equal(parseCalls, 3);

  await writeFile(file, JSON.stringify({ version: 1, bots: [makeRecord("Delta")] }));
  const afterRecreate = await store.read();
  assert.equal(afterRecreate[0]?.name, "Delta");
  assert.equal(parseCalls, 4);
});

test("white companion generation keeps previews separate and persists only selected images", async (t) => {
  const { AvatarGenerator } = await import("./avatar");
  const { generateAvatarRpc, botAvatarSchema, readAvatarRpc } = await import("../../shared/bots");
  const root = await mkdtemp(join(tmpdir(), "bot-avatar-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { AvatarKeyStore } = await import("./avatar");
  const { saveAvatarKeyRpc } = await import("../../shared/bots");
  const file = join(root, "avatar-api-key");
  const keys = new AvatarKeyStore(file);
  const before = await keys.status();
  assert.equal(saveAvatarKeyRpc.input.safeParse({ key: "bad key" }).success, false);
  assert.deepEqual(await keys.save("test-only"), { source: "saved" });
  assert.equal((await lstat(file)).mode & 0o777, 0o600);
  const key = await new AvatarKeyStore(file).resolve();
  assert.equal(key, "test-only");
  assert.deepEqual(await keys.save(null), before);
  await assert.rejects(lstat(file), { code: "ENOENT" });
  const image = "UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEADsD+JaQAA3AAAAAA";
  const input = generateAvatarRpc.input.parse({ role: "助理", detail: "黄围巾", accent: "#112233", systemPrompt: "private" });
  let body = "";
  const api = new AvatarGenerator(root, async (_url, options) => {
    body = String(options?.body);
    return Response.json({ data: [{ b64_json: image }] });
  });
  assert.throws(() => api.start(input, undefined), /API Key/);
  const { id } = api.start(input, key);
  assert.throws(() => api.start(input, key), /正在生成/);
  assert.equal(api.preview(id).state, "pending");
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(JSON.parse(body).model, "gpt-image-2.6-flare");
  assert.match(body, /white matte/);
  assert.match(body, /黄围巾/);
  assert.doesNotMatch(body, /private|test-only/);
  assert.deepEqual(api.preview(id), { state: "ready", image });
  await assert.rejects(api.read(id));
  await api.apply(id);
  assert.deepEqual(await new AvatarGenerator(root).read(id), { image });
  assert.equal(readAvatarRpc.input.safeParse({ id: "../secret" }).success, false);
  assert.equal(botAvatarSchema.safeParse({ kind: "generated", value: id, accent: input.accent }).success, true);
  assert.equal(botAvatarSchema.safeParse({ kind: "generated", value: "https://example.org", accent: input.accent }).success, false);
  const denied = new AvatarGenerator(root, async () => new Response("private", { status: 403 }));
  const failed = denied.start(input, key);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(denied.preview(failed.id).state, "error");
  assert.doesNotMatch(JSON.stringify(denied.preview(failed.id)), /private|test-only/);
  await assert.rejects(denied.apply(failed.id));
  for (const [code, expected] of [
    ["model_not_found", /模型/], ["billing_hard_limit_reached", /消费上限/],
    ["content_policy_violation", /描述/], ["invalid_request_error", /参数/],
  ] as const) {
    const rejected = new AvatarGenerator(root, async () =>
      Response.json({ error: { code, message: "private", param: "test-only" } }, { status: 400 }));
    const job = rejected.start(input, key);
    await new Promise<void>((resolve) => setImmediate(resolve));
    const result = rejected.preview(job.id);
    assert.equal(result.state, "error");
    assert.match(result.message, expected);
    assert.doesNotMatch(result.message, /private|test-only/);
  }
});
