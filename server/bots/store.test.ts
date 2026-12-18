import assert from "node:assert/strict";
import { lstat, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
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
