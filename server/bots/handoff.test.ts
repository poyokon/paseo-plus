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
const {
  BOT_HANDOFF_METADATA_KEY, BOT_HANDOFF_MARKER, BOT_ID_METADATA_KEY, BOT_TOPIC_WORKSPACE_METADATA_KEY,
  botsSettings,
} = await import("../../shared/bots");

async function fixture(t: TestContext, options: { projectMode?: "per_bot" | "shared" } = {}) {
  const root = await mkdtemp(join(tmpdir(), "bot-handoff-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = join(root, "bots.json");
  const store = new BotStore(file, root);
  const service = new BotService(store, {
    ...(options.projectMode
      ? { readSettings: async () => botsSettings.schema.parse({ projectMode: options.projectMode }) }
      : {}),
    summarize: async () => { throw new Error("unavailable"); },
    factorySummary: async () => "- run-1 · Preview",
  });
  const bot = await service.create({
    name: "Bot", roleTitle: "", avatar: { kind: "icon", value: "Bot", accent: "#aabbcc" },
    persona: { systemPrompt: "", tone: "" }, scope: { mode: "home_only", projectIds: [] },
    runtime: { provider: "codex", model: "old" },
  });
  const old: {
    id: string; workspaceId: string; provider: string; model: string; currentModeId?: string; status: string; archivedAt?: string;
    metadata: Record<string, string>; lastUsage: { contextWindowUsedTokens: number; contextWindowMaxTokens: number };
  } = {
    id: "old", workspaceId: "old-workspace", provider: "codex", model: "old", status: "idle",
    metadata: { [BOT_ID_METADATA_KEY]: bot.id }, lastUsage: { contextWindowUsedTokens: 85, contextWindowMaxTokens: 100 },
  };
  const agents = new Map<string, typeof old>([[old.id, old]]);
  const workspaces = new Map<string, {
    id: string; projectId: string; projectRootPath?: string; workspaceDirectory?: string;
    archivingAt?: string; metadata?: Record<string, unknown>; title?: string;
  }>();
  workspaces.set(old.workspaceId, { id: old.workspaceId, projectId: "old-project", metadata: old.metadata });
  const projects: Array<{ projectId: string; projectRootPath: string }> = [];
  const archived: string[] = [];
  const archivedWorkspaces: string[] = [];
  const created: Array<{ agentId: string; workspaceId: string; title?: string; metadata: Record<string, string>; config: { provider: string; modeId?: string } }> = [];
  const createdWorkspaces: Array<{ workspaceId: string; metadata: Record<string, string>; source: { path: string; projectId?: string } }> = [];
  let onCreate = async () => {};
  let onWorkspaceArchive: ((workspaceId: string) => Promise<void>) | undefined;
  let providersSnapshot: (() => Promise<{
    entries: Array<{ provider: string; status: "ready" | "loading" | "error" | "unavailable"; enabled?: boolean }>;
  }>) | undefined;
  const paseo = {
    get providers() {
      return providersSnapshot ? { snapshot: () => providersSnapshot!() } : undefined;
    },
    agents: {
      list: async (query?: { filter?: { includeArchived?: boolean } }) => {
        const includeArchived = Boolean(query?.filter?.includeArchived);
        return {
          entries: [...agents.values()]
            .filter((agent) => includeArchived || !agent.archivedAt)
            .map((agent) => ({ agent })),
          pageInfo: { hasMore: false, nextCursor: null },
        };
      },
      ref: (id: string) => ({
        refresh: async () => agents.has(id) ? { agent: agents.get(id)! } : null,
        timeline: { refetch: async () => ({ entries: [{ item: { type: "user_message", text: "Keep context. Bearer synthetic-secret" } }] }) },
        archive: async () => {
          archived.push(id);
          const target = agents.get(id);
          if (target) target.archivedAt = new Date().toISOString();
        },
      }),
    },
    projects: { list: async () => ({ projects }) },
    workspaces: {
      archive: async (id: string) => {
        archivedWorkspaces.push(id);
        await onWorkspaceArchive?.(id);
        const target = workspaces.get(id);
        if (target) target.archivingAt = new Date().toISOString();
      },
      create: async (input: { workspaceId: string; title?: string; metadata: Record<string, string>; source: { path: string; projectId?: string } }) => {
        createdWorkspaces.push(input);
        let projectId = input.source.projectId;
        if (!projectId) {
          projectId = `proj-${projects.length + 1}`;
          projects.push({ projectId, projectRootPath: input.source.path });
        }
        const projectRootPath = projects.find((entry) => entry.projectId === projectId)?.projectRootPath ?? input.source.path;
        const workspace = {
          id: input.workspaceId, projectId, projectRootPath, workspaceDirectory: input.source.path,
          title: input.title, metadata: input.metadata,
        };
        workspaces.set(workspace.id, workspace);
        return workspace;
      },
      ref: (workspaceId: string) => ({
        refresh: async () => workspaces.get(workspaceId) ?? null,
        agents: { create: async (input: Omit<typeof created[number], "workspaceId">) => {
          created.push({ ...input, workspaceId });
          agents.set(input.agentId, {
            ...old, id: input.agentId, workspaceId, metadata: input.metadata, currentModeId: input.config.modeId, provider: input.config.provider.split("/")[0],
          });
          try {
            await onCreate();
          } catch (error) {
            agents.delete(input.agentId);
            throw error;
          }
          return { id: input.agentId };
        } },
      }),
    },
  } as unknown as Parameters<typeof service.handoff>[1];
  await store.transaction(([record]) => { record.activeAgentId = old.id; record.activeWorkspaceId = old.workspaceId; });
  return {
    root, bot, old, agents, workspaces, projects, store, service, paseo, archived, archivedWorkspaces, created, createdWorkspaces, file,
    setOnCreate: (callback: typeof onCreate) => { onCreate = callback; },
    setOnWorkspaceArchive: (callback?: typeof onWorkspaceArchive) => { onWorkspaceArchive = callback; },
    setProvidersSnapshot: (callback: typeof providersSnapshot) => { providersSnapshot = callback; },
  };
}

test("handoff falls back to redacted Markdown, switches runtime, injects once, and leaves old thread open", async (t) => {
  const f = await fixture(t);
  f.setProvidersSnapshot(async () => ({ entries: [{ provider: "claude", status: "ready", modes: [{ id: "ask" }] }] }));
  const result = await f.service.handoff({ id: f.bot.id, runtime: { provider: "claude", model: "new" },
    note: "api_key=example-private" }, f.paseo);
  const [old, next] = result.bot.threads;
  assert.ok(old.endedAt);
  assert.equal(old.agentId, "old");
  assert.equal(next.handoffFile, result.handoffFile);
  assert.equal(next.model, "new");
  assert.equal(next.modeId, "ask");
  assert.equal(next.provider, "claude");
  assert.equal(result.bot.runtime.provider, "codex");
  assert.equal((await f.service.chat({ hostId: "test-host", id: f.bot.id, agentId: result.agentId }, f.paseo)).status, "ready");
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

test("automatic handoffs retry failed agents and serialize different background topics", async (t) => {
  const f = await fixture(t);
  const ids = ["background-a", "background-b"];
  await f.store.transaction(([bot]) => {
    bot.autonomy.autoHandoffMode = "auto_when_idle";
    for (const id of ids) {
      f.agents.set(id, { ...f.old, id });
      bot.threads.push({ agentId: id, workspaceId: f.old.workspaceId, createdAt: bot.createdAt });
    }
  });
  f.setOnCreate(async () => { throw new Error("transient failure"); });
  await assert.rejects(f.service.autoHandoff(ids[0], f.paseo), /transient failure/);
  f.setOnCreate(async () => {});
  await Promise.all([...ids, ...ids].map(id => f.service.autoHandoff(id, f.paseo)));
  const [saved] = await f.store.read();
  assert.equal(f.created.length, 3);
  assert.equal(saved.activeAgentId, f.old.id);
  assert.equal(saved.activeWorkspaceId, f.old.workspaceId);
  assert.equal(saved.threads.filter(thread => !thread.endedAt).length, 2);
  for (const id of ids) {
    const previous = saved.threads.find(thread => thread.agentId === id);
    assert.ok(previous?.endedAt);
    assert.ok(f.created.slice(1).some(agent => agent.agentId === previous.successorAgentId));
  }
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

  const expiredAt = Date.now() + 60_001;
  t.mock.method(Date, "now", () => expiredAt);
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

test("handoff of a non-active topic keeps its own workspace instead of falling into the active topic workspace", async (t) => {
  const f = await fixture(t, { projectMode: "per_bot" });
  const now = new Date().toISOString();
  const botDir = join(f.root, "bot-workspaces", f.bot.id);
  f.projects.push({ projectId: "bot-proj", projectRootPath: botDir });
  f.workspaces.set("ws-a", {
    id: "ws-a", projectId: "bot-proj", projectRootPath: botDir, workspaceDirectory: botDir,
    metadata: { [BOT_ID_METADATA_KEY]: f.bot.id, [BOT_TOPIC_WORKSPACE_METADATA_KEY]: "tok-a" },
  });
  f.workspaces.set("ws-b", {
    id: "ws-b", projectId: "bot-proj", projectRootPath: botDir, workspaceDirectory: botDir,
    metadata: { [BOT_ID_METADATA_KEY]: f.bot.id, [BOT_TOPIC_WORKSPACE_METADATA_KEY]: "tok-b" },
  });
  f.agents.set("topic-a", { ...f.old, id: "topic-a", workspaceId: "ws-a" });
  f.agents.set("topic-b", { ...f.old, id: "topic-b", workspaceId: "ws-b" });
  await f.store.transaction(([record]) => {
    record.activeAgentId = "topic-b";
    record.activeWorkspaceId = "ws-b";
    record.threads = [
      { agentId: "topic-a", workspaceId: "ws-a", title: "话题 A", createdAt: now, endedAt: null },
      { agentId: "topic-b", workspaceId: "ws-b", title: "话题 B", createdAt: now, endedAt: null },
    ];
  });

  const result = await f.service.handoff({ id: f.bot.id, agentId: "topic-a" }, f.paseo);
  assert.equal(result.workspaceId, "ws-a");
  assert.equal(f.created[0].workspaceId, "ws-a");
  assert.equal(f.createdWorkspaces.length, 0);
});

test("per_bot handoff creates a fresh topic workspace when the source workspace is unavailable and rolls back outside store.transaction", async (t) => {
  const f = await fixture(t, { projectMode: "per_bot" });
  const now = new Date().toISOString();
  const botDir = join(f.root, "bot-workspaces", f.bot.id);
  f.projects.push({ projectId: "bot-proj", projectRootPath: botDir });
  f.workspaces.set("ws-a", {
    id: "ws-a", projectId: "bot-proj", projectRootPath: botDir, workspaceDirectory: botDir,
    archivingAt: now, metadata: { [BOT_ID_METADATA_KEY]: f.bot.id },
  });
  f.workspaces.set("ws-b", {
    id: "ws-b", projectId: "bot-proj", projectRootPath: botDir, workspaceDirectory: botDir,
    metadata: { [BOT_ID_METADATA_KEY]: f.bot.id },
  });
  f.agents.set("topic-a", { ...f.old, id: "topic-a", workspaceId: "ws-a" });
  f.agents.set("topic-b", { ...f.old, id: "topic-b", workspaceId: "ws-b" });
  await f.store.transaction(([record]) => {
    record.activeAgentId = "topic-b";
    record.activeWorkspaceId = "ws-b";
    record.threads = [
      { agentId: "topic-a", workspaceId: "ws-a", title: "话题 A", createdAt: now, endedAt: null },
      { agentId: "topic-b", workspaceId: "ws-b", title: "话题 B", createdAt: now, endedAt: null },
    ];
  });

  const result = await f.service.handoff({ id: f.bot.id, agentId: "topic-a" }, f.paseo);
  assert.notEqual(result.workspaceId, "ws-a");
  assert.notEqual(result.workspaceId, "ws-b");
  const createdWs = f.workspaces.get(result.workspaceId);
  assert.equal(createdWs?.projectId, "bot-proj");
  assert.equal(typeof createdWs?.metadata?.[BOT_TOPIC_WORKSPACE_METADATA_KEY], "string");

  f.workspaces.get(result.workspaceId)!.archivingAt = now;
  let inTransaction = 0;
  let archiveInTx: boolean | undefined;
  const origTx = f.store.transaction.bind(f.store);
  f.store.transaction = (async (...args: Parameters<typeof f.store.transaction>) => {
    inTransaction++;
    try {
      return await origTx(...args);
    } finally {
      inTransaction--;
    }
  }) as typeof f.store.transaction;
  f.setOnWorkspaceArchive(async () => {
    archiveInTx = inTransaction > 0;
    const nested = await f.store.transaction(() => "no-deadlock");
    assert.equal(nested, "no-deadlock");
  });
  f.setOnCreate(async () => {
    throw new Error("agent boom");
  });
  await assert.rejects(f.service.handoff({ id: f.bot.id, agentId: result.agentId }, f.paseo), { message: "agent boom" });
  assert.equal(f.archivedWorkspaces.length, 1);
  assert.equal(archiveInTx, false);
});

test("shared handoff creates a fresh topic workspace under the shared Bot project when the source workspace is unavailable", async (t) => {
  const f = await fixture(t, { projectMode: "shared" });
  const now = new Date().toISOString();
  const sharedRoot = join(f.root, "bot-workspaces");
  const botDir = join(sharedRoot, f.bot.id);
  f.projects.push({ projectId: "shared-bot-proj", projectRootPath: sharedRoot });
  f.workspaces.set("ws-a", {
    id: "ws-a", projectId: "shared-bot-proj", projectRootPath: sharedRoot, workspaceDirectory: botDir,
    archivingAt: now, metadata: { [BOT_ID_METADATA_KEY]: f.bot.id },
  });
  f.workspaces.set("ws-b", {
    id: "ws-b", projectId: "shared-bot-proj", projectRootPath: sharedRoot, workspaceDirectory: botDir,
    metadata: { [BOT_ID_METADATA_KEY]: f.bot.id },
  });
  f.agents.set("topic-a", { ...f.old, id: "topic-a", workspaceId: "ws-a" });
  f.agents.set("topic-b", { ...f.old, id: "topic-b", workspaceId: "ws-b" });
  await f.store.transaction(([record]) => {
    record.activeAgentId = "topic-b";
    record.activeWorkspaceId = "ws-b";
    record.threads = [
      { agentId: "topic-a", workspaceId: "ws-a", title: "话题 A", createdAt: now, endedAt: null },
      { agentId: "topic-b", workspaceId: "ws-b", title: "话题 B", createdAt: now, endedAt: null },
    ];
  });

  const result = await f.service.handoff({ id: f.bot.id, agentId: "topic-a" }, f.paseo);
  assert.notEqual(result.workspaceId, "ws-a");
  assert.notEqual(result.workspaceId, "ws-b");
  const createdWs = f.workspaces.get(result.workspaceId);
  assert.equal(createdWs?.projectId, "shared-bot-proj");
  assert.equal(createdWs?.workspaceDirectory, botDir);
  assert.equal(typeof createdWs?.metadata?.[BOT_TOPIC_WORKSPACE_METADATA_KEY], "string");
});

test("handoff rolls back when the workspace becomes unavailable or unauthorized during creation", async (t) => {
  for (const change of ["missing", "archiving", "background", "scope"]) {
    const f = await fixture(t);
    const workspace = { id: f.old.workspaceId, projectId: "allowed" };
    f.workspaces.set(workspace.id, workspace);
    await f.store.transaction(([bot]) => {
      bot.scope = { mode: "selected_projects", projectIds: ["allowed"] };
    });
    f.setOnCreate(async () => {
      if (change === "missing") f.workspaces.delete(workspace.id);
      if (change === "archiving") Object.assign(workspace, { archivingAt: new Date().toISOString() });
      if (change === "background") Object.assign(workspace, { background: true });
      if (change === "scope") workspace.projectId = "outside";
    });
    await assert.rejects(f.service.handoff({ id: f.bot.id }, f.paseo),
      change === "scope" ? /允许范围/ : /工作区可用/);
    assert.equal((await f.store.read())[0].activeAgentId, f.old.id);
    assert.deepEqual(f.archived, [f.created[0].agentId]);
    assert.deepEqual(f.archivedWorkspaces, []);
    assert.deepEqual(await readdir(await f.store.handoffsDir(f.bot.id)), []);
  }
});

test("handoff releases the store during timeline reads and cleans up after a concurrent edit", { timeout: 5000 }, async (t) => {
  const f = await fixture(t, { projectMode: "per_bot" });
  const other = await f.service.create(f.bot);
  let enter!: () => void;
  let release!: () => void;
  const entered = new Promise<void>((resolve) => { enter = resolve; });
  const released = new Promise<void>((resolve) => { release = resolve; });
  const ref = f.paseo.agents.ref.bind(f.paseo.agents);
  f.paseo.agents.ref = (id) => {
    const handle = ref(id);
    const refetch = handle.timeline.refetch.bind(handle.timeline);
    handle.timeline.refetch = async (input) => {
      enter();
      await released;
      return refetch(input);
    };
    return handle;
  };
  const handoff = f.service.handoff({ id: f.bot.id }, f.paseo);
  const rejected = assert.rejects(handoff, /Bot 状态已变更/);
  await entered;
  try {
    const thread = await f.service.createThread({ id: other.id }, f.paseo);
    await f.service.selectThread({ id: other.id, agentId: thread.agentId }, f.paseo);
    assert.equal((await f.service.list()).bots.length, 2);
    f.setProvidersSnapshot(async () => {
      f.workspaces.get(f.old.workspaceId)!.archivingAt = new Date().toISOString();
      return { entries: [{ provider: "codex", status: "ready" }] };
    });
    await f.service.update({ id: f.bot.id, patch: { name: "Changed" } });
  } finally {
    release();
  }
  await rejected;
  const record = (await f.store.read()).find(({ id }) => id === f.bot.id);
  assert.equal(record?.activeAgentId, f.old.id);
  assert.equal(record?.name, "Changed");
  const orphan = f.created.find(({ metadata }) => metadata[BOT_HANDOFF_METADATA_KEY]);
  assert.ok(orphan);
  assert.deepEqual(f.archived, [orphan.agentId]);
  assert.deepEqual(f.archivedWorkspaces, [orphan.workspaceId]);
  assert.deepEqual(await readdir(await f.store.handoffsDir(f.bot.id)), []);
});

test("legacy handoff pins activeWorkspaceId before reading any history", async t => {
  const f = await fixture(t);
  let reads = 0;
  const ref = f.paseo.agents.ref.bind(f.paseo.agents);
  f.paseo.agents.ref = id => {
    const handle = ref(id);
    const refetch = handle.timeline.refetch.bind(handle.timeline);
    handle.timeline.refetch = (...args) => { reads++; return refetch(...args); };
    return handle;
  };
  for (const workspace of ["other", null, f.old.workspaceId]) {
    await f.store.transaction(([bot]) => { bot.activeWorkspaceId = workspace; });
    if (workspace === f.old.workspaceId) f.workspaces.delete(workspace);
    await assert.rejects(f.service.handoff({ id: f.bot.id }, f.paseo), /归属|工作区/);
  }
  assert.equal(reads, 0);
  assert.deepEqual(f.created, []);
});

test("handoff revalidates the original visible workspace after registration before archiving", async t => {
  const f = await fixture(t);
  const ref = f.paseo.workspaces.ref.bind(f.paseo.workspaces);
  let changed = false;
  f.paseo.workspaces.ref = id => {
    const handle = ref(id);
    const refresh = handle.refresh.bind(handle);
    handle.refresh = async () => {
      if (id === f.old.workspaceId && f.created.length && (await f.store.read())[0].activeAgentId !== f.old.id) {
        changed = true;
        Object.assign(f.workspaces.get(id)!, { background: true });
      }
      return refresh();
    };
    return handle;
  };
  const result = await f.service.handoff({ id: f.bot.id, archivePrevious: true }, f.paseo);
  assert.equal(changed, true);
  assert.equal((await f.store.read())[0].activeAgentId, result.agentId);
  assert.deepEqual(f.archived, []);
});

test("handoff rejects elevation, pending approval and a successor with unexpected permissions", async t => {
  const f = await fixture(t);
  const runtime = { provider: "antigravity", model: "gemini" };
  const input = { id: f.bot.id, agentId: f.old.id, runtime };
  await assert.rejects(f.service.handoff(input, f.paseo), /无法确认目标/);
  f.setProvidersSnapshot(async () => ({ entries: [{ provider: runtime.provider, status: "ready" }] }));
  await assert.rejects(f.service.handoff({ ...input, runtime: { ...runtime, modeId: "full-access" } }, f.paseo), /权限/);
  Object.assign(f.old, { pendingPermissions: [{}] });
  await assert.rejects(f.service.handoff(input, f.paseo), /审批/);
  assert.equal(f.created.length, 0);
  Object.assign(f.old, { pendingPermissions: [] });
  f.setOnCreate(async () => { f.agents.get(f.created[0].agentId)!.currentModeId = "full-access"; });
  await assert.rejects(f.service.handoff(input, f.paseo), /权限/);
  assert.equal((await f.store.read())[0].activeAgentId, f.old.id);
  assert.deepEqual(f.archived, [f.created[0].agentId]);
  assert.deepEqual(await readdir(await f.store.handoffsDir(f.bot.id)), []);
});

test("implicit handoff never adopts an unbound native unattended mode", async t => {
  for (const currentModeId of ["full-access", "auto-approve"]) {
    for (const fallback of ["ask", undefined]) {
      const f = await fixture(t);
      Object.assign(f.old, { currentModeId, availableModes: [
        { id: currentModeId, isUnattended: currentModeId !== "full-access" },
        ...(fallback ? [{ id: fallback }] : []),
      ] });
      const next = await f.service.handoff({ id: f.bot.id }, f.paseo);
      assert.equal(f.created[0].config.modeId, fallback);
      const thread = (await f.store.read())[0].threads.find(item => item.agentId === next.agentId);
      assert.equal(thread?.modeId, fallback ?? null);
    }
  }
});

test("implicit handoff uses native runtime and downgrades unattended overrides despite stale thread settings", async t => {
  for (const currentModeId of ["full-access", "auto-approve", "plan"]) {
    const f = await fixture(t);
    await f.store.transaction(([bot]) => {
      bot.runtime.modeId = "default";
      bot.threads.push({ agentId: f.old.id, workspaceId: f.old.workspaceId, createdAt: bot.createdAt,
        provider: "codex", model: "old", modeId: "full-access" });
    });
    Object.assign(f.old, { provider: "other", model: "live", currentModeId, thinkingOptionId: "medium",
      options: { fast: true }, availableModes: [{ id: "ask" }, { id: currentModeId, isUnattended: currentModeId === "auto-approve" }] });
    const next = await f.service.handoff({ id: f.bot.id }, f.paseo);
    assert.deepEqual(f.created[0].config, { provider: "other/live", modeId: currentModeId === "plan" ? "plan" : "ask",
      thinkingOptionId: "medium", options: { fast: true } });
    assert.equal(next.bot.threads[0].provider, "other");
    assert.equal(next.bot.runtime.modeId, "default");
  }
});

test("handoff discards a successor if source settings change or requested safe mode was ignored", async t => {
  for (const source of [true, false]) {
    const f = await fixture(t);
    f.old.currentModeId = "ask";
    f.setOnCreate(async () => {
      (source ? f.old : f.agents.get(f.created[0].agentId)!).currentModeId = "full-access";
    });
    await assert.rejects(f.service.handoff({ id: f.bot.id }, f.paseo), /已变更|权限/);
    assert.deepEqual(f.archived, [f.created[0].agentId]);
    assert.equal((await f.store.read())[0].activeAgentId, f.old.id);
  }
});

test("implicit handoff rejects a provider that defaults the successor to unattended access", async t => {
  const f = await fixture(t);
  Object.assign(f.old, { currentModeId: "auto", availableModes: [{ id: "auto", isUnattended: true }] });
  f.setOnCreate(async () => { f.agents.get(f.created[0].agentId)!.currentModeId = "auto"; });
  await assert.rejects(f.service.handoff({ id: f.bot.id }, f.paseo), /无人值守/);
  assert.deepEqual(f.archived, [f.created[0].agentId]);
  assert.equal((await f.store.read())[0].activeAgentId, f.old.id);
});

test("implicit handoff ignores malformed native options instead of failing", async t => {
  const f = await fixture(t);
  Object.assign(f.old, { options: { invalid: () => {} } });
  const next = await f.service.handoff({ id: f.bot.id }, f.paseo);
  assert.equal(f.created[0].agentId, next.agentId);
  assert.equal("options" in f.created[0].config, false);
});

test("cross-provider handoff keeps explicit unattended modes and target controls, defaulting only omitted modes", async t => {
  for (const modeId of ["full-access", undefined]) {
    const f = await fixture(t);
    f.setProvidersSnapshot(async () => ({ entries: [{ provider: "target", status: "ready",
      modes: [{ id: "full-access", isUnattended: true }, { id: "ask" }] }] }));
    const runtime = { provider: "target", model: "next", modeId, thinkingOptionId: "high", options: { fast: false, size: "large" } };
    const next = await f.service.handoff({ id: f.bot.id, agentId: f.old.id, runtime }, f.paseo);
    const { model, ...rest } = runtime;
    assert.deepEqual(f.created[0].config, { ...rest, provider: "target/" + model, modeId: modeId ?? "ask" });
    assert.equal((await f.store.read())[0].threads.find(thread => thread.agentId === next.agentId)?.modeId, modeId ?? "ask");
  }
});

test("handoff rejects missing source provider and fails closed on unverified modes without availableModes", async t => {
  const missingProvider = await fixture(t);
  Object.assign(missingProvider.old, { provider: "" });
  await assert.rejects(missingProvider.service.handoff({ id: missingProvider.bot.id }, missingProvider.paseo), /服务商/);
  assert.equal(missingProvider.created.length, 0);

  const catalogDowngrade = await fixture(t);
  catalogDowngrade.setProvidersSnapshot(async () => ({ entries: [{ provider: "codex", status: "ready",
    modes: [{ id: "auto-approve", isUnattended: true }, { id: "ask" }] }] }));
  Object.assign(catalogDowngrade.old, { currentModeId: "auto-approve", availableModes: [] });
  await catalogDowngrade.service.handoff({ id: catalogDowngrade.bot.id }, catalogDowngrade.paseo);
  assert.equal(catalogDowngrade.created[0].config.modeId, "ask");

  const emptyCatalog = await fixture(t);
  Object.assign(emptyCatalog.old, { currentModeId: "auto-approve", availableModes: [] });
  emptyCatalog.setOnCreate(async () => {
    const created = emptyCatalog.agents.get(emptyCatalog.created[0].agentId)!;
    Object.assign(created, { currentModeId: "auto-approve", availableModes: [{ id: "auto-approve", isUnattended: true }] });
  });
  await assert.rejects(emptyCatalog.service.handoff({ id: emptyCatalog.bot.id }, emptyCatalog.paseo), /无人值守/);
  assert.deepEqual(emptyCatalog.archived, [emptyCatalog.created[0].agentId]);

  const escalatedSuccessor = await fixture(t);
  Object.assign(escalatedSuccessor.old, { currentModeId: "custom-safe", availableModes: [{ id: "custom-safe", isUnattended: false }] });
  escalatedSuccessor.setOnCreate(async () => {
    const created = escalatedSuccessor.agents.get(escalatedSuccessor.created[0].agentId)!;
    Object.assign(created, { currentModeId: "custom-safe", availableModes: [{ id: "custom-safe", isUnattended: true }] });
  });
  await assert.rejects(escalatedSuccessor.service.handoff({ id: escalatedSuccessor.bot.id }, escalatedSuccessor.paseo), /无人值守/);
  assert.deepEqual(escalatedSuccessor.archived, [escalatedSuccessor.created[0].agentId]);
});
