import assert from "node:assert/strict";
import { mkdtemp, readdir, rename, mkdir, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test, type TestContext } from "node:test";
import { registerLocalTs } from "../../test-support/local-ts.mjs";

const loader = registerLocalTs();
after(() => loader.deregister());
const { BotService } = await import("./service");
const { BotStore } = await import("./store");
const { appendBotPrompt } = await import("./prompt");
const { BOT_HANDOFF_METADATA_KEY, BOT_HANDOFF_MARKER, BOT_ID_METADATA_KEY } = await import("../../shared/bots");

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "bot-handoff-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = join(root, "bots.json");
  const store = new BotStore(file, root);
  const service = new BotService(store, {
    summarize: async () => { throw new Error("unavailable"); },
    factorySummary: async () => "- run-1 · Preview",
  });
  const bot = await service.create({
    name: "Bot", roleTitle: "", avatar: { kind: "icon", value: "Bot", accent: "#aabbcc" },
    persona: { systemPrompt: "", tone: "" }, scope: { mode: "home_only", projectIds: [] },
    runtime: { provider: "codex", model: "old" },
  });
  const old = {
    id: "old", workspaceId: "old-workspace", provider: "codex", model: "old", status: "idle",
    metadata: { [BOT_ID_METADATA_KEY]: bot.id }, lastUsage: { contextWindowUsedTokens: 85, contextWindowMaxTokens: 100 },
  };
  const agents = new Map<string, typeof old>([[old.id, old]]);
  const archived: string[] = [];
  const created: Array<{ agentId: string; title?: string; metadata: Record<string, string>; config: { provider: string } }> = [];
  let onCreate = async () => {};
  let providersSnapshot: (() => Promise<{
    entries: Array<{ provider: string; status: "ready" | "loading" | "error" | "unavailable"; enabled?: boolean }>;
  }>) | undefined;
  const paseo = {
    get providers() {
      return providersSnapshot ? { snapshot: () => providersSnapshot!() } : undefined;
    },
    agents: { ref: (id: string) => ({
      refresh: async () => agents.has(id) ? { agent: agents.get(id)! } : null,
      timeline: { refetch: async () => ({ entries: [{ item: { type: "user_message", text: "Keep context. Bearer synthetic-secret" } }] }) },
      archive: async () => { archived.push(id); },
    }) },
    projects: { list: async () => ({ projects: [] }) },
    workspaces: {
      create: async (input: { workspaceId: string; metadata: Record<string, string> }) => ({ id: input.workspaceId, metadata: input.metadata }),
      ref: () => ({ refresh: async () => null, agents: { create: async (input: typeof created[number]) => {
        created.push(input);
        await onCreate();
        return { id: input.agentId };
      } } }),
    },
  } as unknown as Parameters<typeof service.handoff>[1];
  await store.transaction(([record]) => { record.activeAgentId = old.id; record.activeWorkspaceId = old.workspaceId; });
  return {
    root, bot, old, agents, store, service, paseo, archived, created, file,
    setOnCreate: (callback: typeof onCreate) => { onCreate = callback; },
    setProvidersSnapshot: (callback: typeof providersSnapshot) => { providersSnapshot = callback; },
  };
}

test("handoff falls back to redacted Markdown, switches runtime, injects once, and leaves old thread open", async (t) => {
  const f = await fixture(t);
  const result = await f.service.handoff({ id: f.bot.id, runtime: { provider: "claude", model: "new" },
    note: "api_key=example-private" }, f.paseo);
  const [old, next] = result.bot.threads;
  assert.ok(old.endedAt);
  assert.equal(old.agentId, "old");
  assert.equal(next.handoffFile, result.handoffFile);
  assert.equal(next.model, "new");
  assert.equal(f.created[0].config.provider, "claude/new");
  assert.equal((await f.store.read())[0].activeAgentId, next.agentId);
  assert.deepEqual(f.archived, []);
  const content = await f.store.readHandoff(f.bot.id, result.handoffFile);
  assert.match(content, /run-1/);
  assert.match(content, /Keep context/);
  assert.doesNotMatch(content, /synthetic-secret|example-private/);
  const request = { metadata: f.created[0].metadata } as Parameters<typeof appendBotPrompt>[0];
  const read = () => f.store.read();
  const inject = (id: string, file: string) => f.store.readHandoff(id, file);
  const injected = await appendBotPrompt(request, read, inject);
  assert.ok(injected?.appendSystemPrompt?.some((chunk) => chunk.includes(BOT_HANDOFF_MARKER)));
  assert.equal(await appendBotPrompt(injected!, read, inject), undefined);
  assert.equal(f.created[0].metadata[BOT_HANDOFF_METADATA_KEY], result.handoffFile);
  await assert.rejects(f.store.readHandoff(f.bot.id, "../bots.json"));
  const dir = await f.store.handoffsDir(f.bot.id);
  const link = result.handoffFile.replace(/^2/, "3");
  await symlink(f.file, join(dir, link));
  await assert.rejects(f.store.readHandoff(f.bot.id, link));
});

test("handoff rejects busy threads and preserves the previous binding on failed commit", async (t) => {
  const f = await fixture(t);
  f.old.status = "running";
  await assert.rejects(f.service.handoff({ id: f.bot.id }, f.paseo), /正在处理/);
  assert.equal(f.created.length, 0);
  f.old.status = "idle";
  const backup = f.file + ".backup";
  f.setOnCreate(async () => {
    await rename(f.file, backup);
    await mkdir(f.file);
  });
  await assert.rejects(f.service.handoff({ id: f.bot.id, archivePrevious: true }, f.paseo));
  await rm(f.file, { recursive: true });
  await rename(backup, f.file);
  assert.equal((await f.store.read())[0].activeAgentId, "old");
  assert.deepEqual(f.archived, [f.created[0].agentId]);
});

test("idle automatic handoff triggers once at the configured threshold", async (t) => {
  const f = await fixture(t);
  await f.store.transaction(([bot]) => { bot.autonomy.autoHandoffMode = "auto_when_idle"; });
  f.old.lastUsage.contextWindowUsedTokens = 84;
  await f.service.autoHandoff("old", f.paseo);
  assert.equal(f.created.length, 0);
  f.old.lastUsage.contextWindowUsedTokens = 85;
  await Promise.all([f.service.autoHandoff("old", f.paseo), f.service.autoHandoff("old", f.paseo)]);
  assert.equal(f.created.length, 1);
  assert.notEqual((await f.store.read())[0].activeAgentId, "old");
});

test("handoff rejects unconfigured target provider before writing handoff file or creating thread", async (t) => {
  const f = await fixture(t);
  f.setProvidersSnapshot(async () => ({ entries: [{ provider: "codex", status: "ready", enabled: true }] }));
  await assert.rejects(
    f.service.handoff({ id: f.bot.id, runtime: { provider: "openai", model: "gpt-4o" } }, f.paseo),
    { message: "模型服务商「openai」尚未配置，请先在设置中配置或在编辑 Bot 时更换模型。" },
  );
  assert.equal(f.created.length, 0);
  assert.equal((await f.store.read())[0].activeAgentId, "old");
  const handoffs = await readdir(join(f.root, "bots", f.bot.id, "handoffs")).catch(() => []);
  assert.deepEqual(handoffs, []);

  f.setProvidersSnapshot(async () => ({ entries: [{ provider: "codex", status: "unavailable", enabled: true }] }));
  await assert.rejects(
    f.service.handoff({ id: f.bot.id }, f.paseo),
    { message: "模型服务商「codex」尚未配置，请先在设置中配置或在编辑 Bot 时更换模型。" },
  );
  assert.equal(f.created.length, 0);
  const handoffsAfter = await readdir(join(f.root, "bots", f.bot.id, "handoffs")).catch(() => []);
  assert.deepEqual(handoffsAfter, []);
});

test("handoff cleans up the stray handoff file when agent creation fails", async (t) => {
  const f = await fixture(t);
  f.setOnCreate(async () => {
    throw new Error("create agent failed");
  });
  await assert.rejects(f.service.handoff({ id: f.bot.id }, f.paseo), { message: "create agent failed" });
  assert.equal((await f.store.read())[0].activeAgentId, "old");
  const handoffs = await readdir(join(f.root, "bots", f.bot.id, "handoffs")).catch(() => []);
  assert.deepEqual(handoffs, []);
});

test("handoff of a specific open topic leaves other open topics open and copies its title", async (t) => {
  const f = await fixture(t);
  const now = new Date().toISOString();
  f.agents.set("topic-a", { ...f.old, id: "topic-a" });
  f.agents.set("topic-b", { ...f.old, id: "topic-b" });
  await f.store.transaction(([record]) => {
    record.activeAgentId = "topic-b";
    record.activeWorkspaceId = f.old.workspaceId;
    record.threads = [
      { agentId: "topic-a", workspaceId: f.old.workspaceId, title: "架构评审", createdAt: now, endedAt: null },
      { agentId: "topic-b", workspaceId: f.old.workspaceId, title: "上线检查", createdAt: now, endedAt: null },
    ];
  });

  const result = await f.service.handoff({ id: f.bot.id, agentId: "topic-a" }, f.paseo);
  const topicA = result.bot.threads.find((item) => item.agentId === "topic-a");
  const topicB = result.bot.threads.find((item) => item.agentId === "topic-b");
  const replacement = result.bot.threads.find((item) => item.agentId === result.agentId);

  assert.ok(topicA?.endedAt);
  assert.equal(topicB?.endedAt, null);
  assert.equal(topicB?.title, "上线检查");
  assert.equal(replacement?.title, "架构评审");
  assert.equal(replacement?.handoffFile, result.handoffFile);
  assert.equal(result.bot.activeAgentId, result.agentId);
  assert.equal(f.created[0].title, "Bot · 架构评审");

  await assert.rejects(
    f.service.handoff({ id: f.bot.id, agentId: "topic-a" }, f.paseo),
    { message: "话题不存在或已结束" },
  );
});
