import assert from "node:assert/strict";
import { mkdir, mkdtemp, rename, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test, type TestContext } from "node:test";
import { registerLocalTs } from "../../test-support/local-ts.mjs";

const loader = registerLocalTs();
after(() => loader.deregister());
const { BotService, registerBots } = await import("./service");
const { BotStore } = await import("./store");
const { BOT_ID_METADATA_KEY, botDraftSchema } = await import("../../shared/bots");
type Paseo = Parameters<InstanceType<typeof BotService>["ensure"]>[1];

const draft = botDraftSchema.parse({
  name: "Assistant", roleTitle: "Reviewer",
  avatar: { kind: "icon", value: "Bot", accent: "#112233" },
  persona: { systemPrompt: "Review", tone: "Direct" },
  runtime: { provider: "codex", model: "gpt-5", thinkingOptionId: "high", modeId: "default" },
  scope: { mode: "selected_projects", projectIds: ["allowed"], defaultWorkspaceId: "project-workspace" },
});

function mockHost() {
  const workspaces = new Map<string, {
    id: string; projectId: string; archivingAt?: string; metadata?: Record<string, unknown>; source?: { path: string };
  }>([["project-workspace", { id: "project-workspace", projectId: "allowed" }]]);
  const agents = new Map<string, {
    id: string; workspaceId: string; status: string; archivedAt?: string; activeTurn?: object;
    metadata: Record<string, unknown>; labels?: Record<string, string>; timeline: string[];
  }>();
  const calls = { metadata: 0, reload: 0, create: 0, workspaces: 0, config: "" };
  let afterCreate: (() => Promise<void>) | undefined;
  let metadataError: Error | undefined;
  const api = {
    hosts: { list: async () => ({ self: { serverId: "test-host" } }) },
    agents: {
      ref: (id: string) => ({
        refresh: async () => agents.has(id) ? { agent: agents.get(id) } : null,
        setMetadata: async (patch: Record<string, unknown>) => {
          calls.metadata++;
          if (metadataError) throw metadataError;
          const target = agents.get(id);
          assert.ok(target);
          for (const [key, value] of Object.entries(patch)) {
            if (value === null) delete target.metadata[key];
            else target.metadata[key] = value;
          }
        },
        reload: async () => { calls.reload++; return { agent: agents.get(id) }; },
      }),
    },
    workspaces: {
      ref: (id: string) => ({
        refresh: async () => workspaces.get(id) ?? null,
        agents: {
          create: async (input: { agentId: string; metadata: Record<string, unknown>; config: { provider: string; thinkingOptionId: string; modeId: string } }) => {
            calls.create++;
            calls.config = JSON.stringify(input.config);
            agents.set(input.agentId, { id: input.agentId, workspaceId: id, status: "idle", metadata: input.metadata, timeline: [] });
            await afterCreate?.();
            return { id: input.agentId };
          },
        },
      }),
      create: async (input: { workspaceId: string; metadata: Record<string, unknown>; source: { path: string } }) => {
        calls.workspaces++;
        const workspace = { id: input.workspaceId, projectId: "home", metadata: input.metadata, source: input.source };
        workspaces.set(workspace.id, workspace);
        return workspace;
      },
    },
  };
  return {
    paseo: api as unknown as Paseo, agents, workspaces, calls,
    failMetadata: (error: Error) => { metadataError = error; },
    onAgentCreate: (callback?: () => Promise<void>) => { afterCreate = callback; },
  };
}

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "bot-service-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = join(root, "bots.json");
  const store = new BotStore(file, root);
  return { service: new BotService(store), store, root, file, ...mockHost() };
}

test("concurrent opens reuse one active session and replace an archived thread", async (t) => {
  const { service, paseo, agents, calls, store } = await fixture(t);
  const bot = await service.create(draft);
  const opened = await Promise.all(Array.from({ length: 8 }, () => service.ensure(bot.id, paseo)));
  assert.ok(opened.every((item) => item.agentId === opened[0].agentId));
  assert.equal(opened[0].workspaceId, "project-workspace");
  assert.equal(calls.create, 1);
  assert.deepEqual(JSON.parse(calls.config), { provider: "codex/gpt-5", thinkingOptionId: "high", modeId: "default" });
  const original = agents.get(opened[0].agentId)!;
  original.status = "closed";
  assert.equal((await service.ensure(bot.id, paseo)).agentId, original.id);
  original.archivedAt = new Date().toISOString();
  const replacement = await service.ensure(bot.id, paseo);
  assert.notEqual(replacement.agentId, opened[0].agentId);
  assert.equal((await store.read())[0].threads.length, 2);
});

test("selected scope rejects an out-of-scope default and reuses home for replacement threads", async (t) => {
  const { service, paseo, workspaces, agents, calls, root } = await fixture(t);
  workspaces.get("project-workspace")!.projectId = "outside";
  const bot = await service.create(draft);
  const first = await service.ensure(bot.id, paseo);
  assert.match(first.workspaceId, /^wks_[a-f0-9]{16}$/);
  assert.match(first.agentId, /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-8[a-f0-9]{3}-[a-f0-9]{12}$/);
  assert.equal(workspaces.get(first.workspaceId)?.source?.path, join(root, "bots", bot.id, "home"));
  agents.delete(first.agentId);
  const next = await service.ensure(bot.id, paseo);
  assert.equal(next.workspaceId, first.workspaceId);
  assert.notEqual(next.agentId, first.agentId);
  assert.equal(calls.workspaces, 1);
});

test("home-only ignores a project default and all-projects accepts one", async (t) => {
  const { service, paseo } = await fixture(t);
  const home = await service.create({ ...draft, scope: { ...draft.scope, mode: "home_only" } });
  const all = await service.create({ ...draft, scope: { ...draft.scope, mode: "all_projects", projectIds: [] } });
  assert.notEqual((await service.ensure(home.id, paseo)).workspaceId, "project-workspace");
  assert.equal((await service.ensure(all.id, paseo)).workspaceId, "project-workspace");
});

test("adoption preserves history and workspace, skips busy reload and rejects duplicate or excluded threads", async (t) => {
  const { service, paseo, agents, calls } = await fixture(t);
  const history = ["existing turn"];
  const agent = { id: "existing", workspaceId: "original", status: "running", metadata: {}, timeline: history };
  agents.set(agent.id, agent);
  const target = await service.create({ ...draft, pinned: true });
  const first = await service.adopt({ id: target.id, agentId: agent.id, reloadNow: true }, paseo);
  assert.equal(first.reload, "busy");
  assert.equal(calls.reload, 0);
  assert.equal(first.bot.activeWorkspaceId, "original");
  assert.deepEqual(first.bot.threads.map((thread) => thread.agentId), [agent.id]);
  assert.equal(agents.get(agent.id)?.metadata[BOT_ID_METADATA_KEY], target.id);
  assert.equal(agents.get(agent.id)?.timeline, history);
  assert.equal((await service.ensure(target.id, paseo)).agentId, agent.id);
  await assert.rejects(service.adopt({ draft, agentId: agent.id, reloadNow: false }, paseo), /其他 Bot/);
  for (const key of ["paseo-plus.factory-slot", "paseo.parent-agent-id"]) {
    const labels = { [key]: "excluded" };
    agents.set("excluded", { ...agent, id: "excluded", metadata: {}, labels });
    await assert.rejects(service.adopt({ draft, agentId: "excluded", reloadNow: false }, paseo), /不可收编/);
  }
  agent.status = "idle";
  assert.equal((await service.adopt({ id: target.id, agentId: agent.id, reloadNow: true }, paseo)).reload, "done");
  assert.equal(calls.reload, 1);
  const updated = await service.update({ id: target.id, patch: { roleTitle: "Updated" } });
  assert.equal(updated.pinned, true);
  assert.equal(updated.activeAgentId, agent.id);
  assert.deepEqual(await service.delete(target.id), { deleted: true });
  assert.equal(agents.get(agent.id)?.timeline, history);
  const readopted = await service.adopt({ draft, agentId: agent.id, reloadNow: false }, paseo);
  assert.notEqual(readopted.bot.id, target.id);
  assert.equal(calls.reload, 1);
});

for (const state of ["idle", "closed", "archived"]) {
  test(`retries after a storage failure with an orphaned ${state} session`, async (t) => {
    const { service, paseo, agents, calls, file, onAgentCreate } = await fixture(t);
    const bot = await service.create(draft);
    const backup = file + ".backup";
    onAgentCreate(async () => {
      await rename(file, backup);
      await mkdir(file);
    });
    await assert.rejects(service.ensure(bot.id, paseo));
    await rm(file, { recursive: true });
    await rename(backup, file);
    onAgentCreate();
    const [orphan] = agents.values();
    orphan.status = state === "idle" ? "idle" : "closed";
    if (state === "archived") orphan.archivedAt = new Date().toISOString();
    const result = await service.ensure(bot.id, paseo);
    assert.equal(calls.create, state === "archived" ? 2 : 1);
    assert.equal(result.agentId === orphan.id, state !== "archived");
    assert.equal((await service.list()).bots[0].activeAgentId, result.agentId);
    assert.deepEqual(await service.ensure(bot.id, paseo), result);
  });
}

test("does not create a thread in an archiving home workspace", async (t) => {
  const { service, paseo, workspaces, agents, calls } = await fixture(t);
  const bot = await service.create({ ...draft, scope: { mode: "home_only", projectIds: [] } });
  const first = await service.ensure(bot.id, paseo);
  agents.delete(first.agentId);
  workspaces.get(first.workspaceId)!.archivingAt = new Date().toISOString();
  await assert.rejects(service.ensure(bot.id, paseo), /正在归档/);
  assert.equal(calls.create, 1);
});

test("adoption protects a closed active thread and allows replacing it after archival", async (t) => {
  const { service, paseo, agents } = await fixture(t);
  const bot = await service.create(draft);
  const first = await service.ensure(bot.id, paseo);
  const active = agents.get(first.agentId)!;
  active.status = "closed";
  agents.set("candidate", { id: "candidate", workspaceId: first.workspaceId, status: "idle", metadata: {}, timeline: [] });
  const input = { id: bot.id, agentId: "candidate", reloadNow: false };
  await assert.rejects(service.adopt(input, paseo), /已有活跃会话/);
  active.archivedAt = new Date().toISOString();
  const { bot: adopted } = await service.adopt(input, paseo);
  assert.equal(adopted.activeAgentId, input.agentId);
  assert.deepEqual(adopted.threads.map(({ agentId }) => agentId), [first.agentId, input.agentId]);
});

test("a failed metadata update does not trigger rollback", async (t) => {
  const { service, paseo, agents, calls, failMetadata } = await fixture(t);
  agents.set("candidate", { id: "candidate", workspaceId: "original", status: "idle", metadata: {}, timeline: [] });
  const failure = new Error("metadata update failed");
  failMetadata(failure);
  await assert.rejects(service.adopt({ draft, agentId: "candidate", reloadNow: false }, paseo), (error) => error === failure);
  assert.equal(calls.metadata, 1);
  assert.deepEqual((await service.list()).bots, []);
});

test("registration serves an initial snapshot and releases subscribers on abort and unload", async (t) => {
  const { store, service, paseo } = await fixture(t);
  type Server = Parameters<typeof registerBots>[0];
  type Watch = (input: object, context: {
    paseo: Paseo; signal: AbortSignal; push: (event: { bots: unknown[]; hostId: string }) => Promise<void>;
  }) => void;
  let watch: Watch | undefined;
  let removed = false;
  const server = {
    addHook: () => () => { removed = true; },
    handle: (contract: { name: string }, callback: Watch) => { if (contract.name === "bots.watch") watch = callback; },
  } as unknown as Server;
  const cleanup = registerBots(server, store);
  t.after(cleanup);
  const signal = new AbortController();
  const events: number[] = [];
  let initial!: () => void;
  const ready = new Promise<void>((resolve) => { initial = resolve; });
  watch?.({}, { paseo, signal: signal.signal, push: async (event) => {
    assert.equal(event.hostId, "test-host");
    events.push(event.bots.length);
    initial();
  } });
  await ready;
  await service.create(draft);
  assert.deepEqual(events, [0, 1]);
  signal.abort();
  await service.create(draft);
  assert.deepEqual(events, [0, 1]);
  await cleanup();
  assert.equal(removed, true);
});

test("subscription retries a failed host lookup and caches the recovered ID", async (t) => {
  const { store, service, paseo } = await fixture(t);
  type Server = Parameters<typeof registerBots>[0];
  type Watch = (input: object, context: {
    paseo: Paseo; signal: AbortSignal; push: (event: { hostId: string | null; error: string | null }) => void;
  }) => void;
  let watch!: Watch;
  const server = {
    addHook: () => () => {},
    handle: (contract: { name: string }, callback: Watch) => { if (contract.name === "bots.watch") watch = callback; },
  } as unknown as Server;
  t.after(registerBots(server, store));
  let lookups = 0;
  const hostList = paseo.hosts.list;
  paseo.hosts.list = async () => {
    if (++lookups === 1) throw new Error("host disconnected");
    return hostList();
  };
  const events: { hostId: string | null; error: string | null }[] = [];
  const ready = new Promise<void>((resolve) => {
    watch({}, { paseo, signal: new AbortController().signal, push: (event) => {
      events.push({ hostId: event.hostId, error: event.error });
      resolve();
    } });
  });
  await ready;
  await service.create(draft);
  await service.create(draft);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.deepEqual(events, [
    { hostId: null, error: "无法获取 Bot 所属主机" },
    { hostId: "test-host", error: null },
    { hostId: "test-host", error: null },
  ]);
  assert.equal(lookups, 2);
});

test("markRead persists monotonically through concurrent updates", async (t) => {
  const { service, store } = await fixture(t);
  const bot = await service.create(draft);
  const first = "2026-01-01T00:00:00Z";
  const later = "2026-01-01T00:00:01.001Z";
  assert.equal(bot.lastReadAt, null);
  assert.deepEqual(await service.markRead({ id: bot.id, readAt: first }), { lastReadAt: first });
  await Promise.all([
    service.markRead({ id: bot.id, readAt: later }),
    service.update({ id: bot.id, patch: { name: "Updated" } }),
    service.markRead({ id: bot.id, readAt: "2026-01-01T00:00:01Z" }),
  ]);
  const [saved] = await store.read();
  assert.equal(saved.lastReadAt, later);
  assert.equal(saved.name, "Updated");
  const result = await service.markRead({ id: bot.id });
  assert.ok(Date.parse(result.lastReadAt) >= Date.parse(later));
  await assert.rejects(service.markRead({ id: "missing" }), /Bot 已不存在/);
});
