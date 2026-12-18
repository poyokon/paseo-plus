import assert from "node:assert/strict";
import { lstat, mkdir, mkdtemp, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test, type TestContext } from "node:test";
import type { AgentToolContext } from "@getpaseo/plugin/server";
import { registerLocalTs } from "../../test-support/local-ts.mjs";

const loader = registerLocalTs();
after(() => loader.deregister());
const { BotMemory, createBotMemoryTools } = await import("./memory");
const { BotStore } = await import("./store");
const { BotService } = await import("./service");
const { BOT_ID_METADATA_KEY, BOT_MEMORY_LIMIT } = await import("../../shared/bots");

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "bot-memory-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = join(root, "bots.json");
  const store = new BotStore(file, root);
  const service = new BotService(store);
  const draft = {
    name: "Bot", roleTitle: "", avatar: { kind: "icon", value: "Bot", accent: "#112233" },
    persona: { systemPrompt: "", tone: "" }, runtime: { provider: "codex", model: "test" },
    scope: { mode: "home_only", projectIds: [] },
  } as const;
  const a = await service.create({ ...draft, scope: { ...draft.scope, projectIds: [] } });
  const b = await service.create({ ...draft, scope: { ...draft.scope, projectIds: [] } });
  await store.transaction((bots) => { bots[0].activeAgentId = "a"; bots[1].activeAgentId = "b"; });
  return { root, file, store, a, b, memory: new BotMemory(store) };
}

const note = { content: "Review the migration summary", category: "Project" };

test("memory CRUD persists independent private files and serializes concurrent writes", async (t) => {
  const { root, file, a, b, memory } = await fixture(t);
  const [first, second] = await Promise.all([memory.upsert(a.id, note, "user"), memory.upsert(a.id, note, "bot")]);
  const next = await memory.upsert(a.id, { ...note, id: first.id, pinned: true }, "bot");
  assert.equal(next.source, "user");
  assert.equal(next.createdAt, first.createdAt);
  const reloaded = new BotMemory(new BotStore(file, root));
  assert.deepEqual((await reloaded.list(a.id)).items, [next, second]);
  assert.deepEqual((await reloaded.list(b.id)).items, []);
  const dir = join(root, "bots", a.id);
  assert.deepEqual(await readdir(dir), ["memory-items.json"]);
  assert.equal((await lstat(dir)).mode & 0o777, 0o700);
  assert.equal((await lstat(join(dir, "memory-items.json"))).mode & 0o777, 0o600);
  assert.deepEqual(await memory.delete(a.id, second.id), { deleted: true });
  assert.deepEqual((await reloaded.list(a.id)).items, [next]);
});

test("agent tools require a current, non-excluded session with matching metadata", async (t) => {
  const { a, b, memory } = await fixture(t);
  const [list, upsert, remove] = createBotMemoryTools(memory);
  const meta = { [BOT_ID_METADATA_KEY]: a.id };
  const agent = { id: "a", metadata: meta as Record<string, string>, parentAgentId: null, background: false, status: "idle" };
  const context = (hook = agent, current = agent) => ({
    agent: hook, signal: new AbortController().signal,
    paseo: { agents: { ref: () => ({ refresh: async () => ({ agent: current }) }) } },
  }) as unknown as AgentToolContext;
  assert.equal((await upsert.execute(note, context())).isError, undefined);
  const { items } = await memory.list(a.id);
  assert.equal(items[0].source, "bot");
  assert.equal((await upsert.execute({ ...note, botId: b.id }, context())).isError, true);
  assert.equal((await list.execute({ botId: b.id }, context())).isError, true);
  assert.equal((await list.execute({}, context({ ...agent, metadata: {} }))).isError, true);
  assert.equal((await list.execute({}, context({ ...agent, background: true }))).isError, true);
  for (const key of ["paseo-plus.factory-run", "paseo.schedule-id"]) {
    const current = { ...agent, labels: { [key]: "child" } };
    assert.equal((await list.execute({}, context(agent, current))).isError, true);
  }
  const wrong = { ...agent, metadata: { [BOT_ID_METADATA_KEY]: b.id } };
  assert.equal((await list.execute({}, context(wrong, wrong))).isError, true);
  assert.equal((await list.execute({}, context(agent, { ...agent, status: "closed" }))).isError, true);
  assert.equal((await remove.execute({ itemId: items[0].id }, context())).isError, undefined);
  assert.deepEqual((await memory.list(b.id)).items, []);
});

test("sensitive text fails without plaintext in errors or on disk", async (t) => {
  const { a, memory } = await fixture(t);
  const entry = await memory.upsert(a.id, note, "user");
  for (const content of ["Bearer fixture-secret", "password=a", "secret=fixture", "ghp_abcdefghijklmnop", ["-----BEGIN", "PRIVATE", "KEY-----"].join(" ")]) {
    assert.throws(() => memory.upsert(a.id, { ...note, id: entry.id, content }, "user"), (error: Error) => {
      assert.match(error.message, /敏感信息/);
      assert.ok(!error.message.includes(content));
      return true;
    });
    assert.throws(() => memory.upsert(a.id, { ...note, category: content }, "user"), /敏感信息/);
  }
  assert.deepEqual((await memory.list(a.id)).items, [entry]);
});

test("memory rejects directory and file symlinks and traversal before accessing data", async (t) => {
  const { root, store, a, memory } = await fixture(t);
  const target = join(root, "target");
  await writeFile(target, "preserve");
  await assert.rejects(store.readMemory("../target"), /无法读取/);
  await assert.rejects(store.writeMemory("../target", []));
  await symlink(root, join(root, "bots"), "dir");
  await assert.rejects(memory.upsert(a.id, note, "user"), /无法读取/);
  await rm(join(root, "bots"));
  const botDir = join(root, "bots", a.id);
  await mkdir(botDir, { recursive: true });
  await symlink(target, join(botDir, "memory-items.json"));
  await assert.rejects(memory.upsert(a.id, note, "user"), /无法读取/);
  await assert.rejects(store.writeMemory(a.id, []), /普通文件/);
  assert.equal((await lstat(target)).size, "preserve".length);
});

test("per-item and per-Bot limits apply equally to agent and user writes", async (t) => {
  const { store, a, memory } = await fixture(t);
  assert.throws(() => memory.upsert(a.id, { ...note, content: "x".repeat(2001) }, "bot"));
  const item = await memory.upsert(a.id, { ...note, content: "x".repeat(2000) }, "user");
  await store.writeMemory(a.id, Array.from({ length: BOT_MEMORY_LIMIT }, (_, i) => ({ ...item, id: String(i) })));
  await assert.rejects(memory.upsert(a.id, note, "user"), /上限/);
  assert.equal((await memory.upsert(a.id, { ...note, id: "0" }, "bot")).content, note.content);
  assert.equal((await memory.list(a.id)).items.length, BOT_MEMORY_LIMIT);
});

test("any open thread can read and write shared memory, while ended threads are rejected", async (t) => {
  const { store, a, memory } = await fixture(t);
  const date = "2026-12-18T10:00:00.000Z";
  await store.transaction((bots) => {
    bots[0].threads = [
      { agentId: "a", workspaceId: "ws-a", createdAt: date, endedAt: null },
      { agentId: "a-2", workspaceId: "ws-a", createdAt: date, endedAt: null },
      { agentId: "a-ended", workspaceId: "ws-a", createdAt: date, endedAt: date },
    ];
  });
  const first = await memory.upsert(a.id, note, "bot", "a");
  assert.deepEqual((await memory.list(a.id, "a-2")).items, [first]);
  const second = await memory.upsert(a.id, { content: "Note from second topic", category: "Topic" }, "bot", "a-2");
  assert.equal((await memory.list(a.id, "a")).items.length, 2);

  await assert.rejects(memory.list(a.id, "a-ended"), /无权访问/);
  await assert.rejects(memory.upsert(a.id, note, "bot", "a-ended"), /无权访问/);
  await assert.rejects(memory.delete(a.id, first.id, "a-ended"), /无权访问/);

  const [list, upsert, remove] = createBotMemoryTools(memory);
  const ctxFor = (id: string) => {
    const agent = { id, metadata: { [BOT_ID_METADATA_KEY]: a.id } as Record<string, string>, parentAgentId: null, background: false, status: "idle" };
    return {
      agent, signal: new AbortController().signal,
      paseo: { agents: { ref: () => ({ refresh: async () => ({ agent }) }) } },
    } as unknown as AgentToolContext;
  };
  assert.equal((await list.execute({}, ctxFor("a-2"))).isError, undefined);
  assert.equal((await upsert.execute({ content: "Tool write", category: "Topic" }, ctxFor("a-2"))).isError, undefined);
  assert.equal((await remove.execute({ itemId: second.id }, ctxFor("a-2"))).isError, undefined);
  assert.equal((await list.execute({}, ctxFor("a-ended"))).isError, true);
  assert.equal((await upsert.execute(note, ctxFor("a-ended"))).isError, true);
  assert.equal((await remove.execute({ itemId: first.id }, ctxFor("a-ended"))).isError, true);
});
