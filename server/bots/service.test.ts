import { createHash } from "node:crypto";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rename, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test, type TestContext } from "node:test";
import { registerLocalTs } from "../../test-support/local-ts.mjs";

const loader = registerLocalTs();
after(() => loader.deregister());
const { BotService, registerBots } = await import("./service");
const { BotStore } = await import("./store");
const { BOT_ID_METADATA_KEY, botDraftSchema, botsSettings } = await import("../../shared/bots");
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
    id: string; projectId: string; archivingAt?: string; metadata?: Record<string, unknown>; source?: { path: string; projectId?: string };
  }>([
    ["project-workspace", { id: "project-workspace", projectId: "allowed" }],
    ["original", { id: "original", projectId: "allowed" }],
  ]);
  const projects = [{ projectId: "allowed", projectRootPath: "/allowed" }];
  const agents = new Map<string, {
    id: string; workspaceId: string; status: string; archivedAt?: string; activeTurn?: object;
    metadata: Record<string, unknown>; labels?: Record<string, string>; timeline: string[];
  }>();
  const calls = { metadata: 0, reload: 0, create: 0, workspaces: 0, config: "" };
  const idempotencyKeys = new Map<string, string>();
  let afterCreate: (() => Promise<void>) | undefined;
  let metadataError: Error | undefined;
  let readProvidersSnapshot: (() => Promise<{
    entries: Array<{ provider: string; status: "ready" | "loading" | "error" | "unavailable"; enabled?: boolean }>;
    notModified?: boolean;
    compactSnapshot?: object;
  }>) | undefined = async () => ({ entries: [{ provider: "codex", status: "ready", enabled: true }] });
  const api = {
    hosts: { list: async () => ({ self: { serverId: "test-host" } }) },
    get providers() {
      return readProvidersSnapshot ? { snapshot: () => readProvidersSnapshot!() } : undefined;
    },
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
    projects: { list: async () => ({ projects }) },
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
      create: async (input: { workspaceId: string; idempotencyKey?: string; title?: string; metadata: Record<string, unknown>; source: { path: string; projectId?: string } }) => {
        if (input.idempotencyKey) {
          const fingerprint = JSON.stringify({ title: input.title, source: input.source });
          const previous = idempotencyKeys.get(input.idempotencyKey);
          if (previous && previous !== fingerprint) throw new Error("Request failed: workspace_request_key_conflict");
          idempotencyKeys.set(input.idempotencyKey, fingerprint);
        }
        calls.workspaces++;
        let projectId = input.source.projectId;
        if (!projectId) {
          projectId = `directory-project-${projects.length}`;
          projects.push({ projectId, projectRootPath: input.source.path });
        }
        const workspace = { id: input.workspaceId, projectId, metadata: input.metadata, source: input.source };
        workspaces.set(workspace.id, workspace);
        return workspace;
      },
    },
  };
  return {
    paseo: api as unknown as Paseo, agents, workspaces, projects, calls, idempotencyKeys,
    failMetadata: (error: Error) => { metadataError = error; },
    onAgentCreate: (callback?: () => Promise<void>) => { afterCreate = callback; },
    setProvidersSnapshot: (callback: typeof readProvidersSnapshot) => { readProvidersSnapshot = callback; },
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
  assert.equal(workspaces.get(first.workspaceId)?.source?.path, join(root, "bot-workspaces"));
  agents.delete(first.agentId);
  const next = await service.ensure(bot.id, paseo);
  assert.equal(next.workspaceId, first.workspaceId);
  assert.notEqual(next.agentId, first.agentId);
  assert.equal(calls.workspaces, 1);
});

const homeDraft = { ...draft, scope: { mode: "home_only", projectIds: [] } } as const;

test("concurrent first opens create one shared project and use Bot subdirectories thereafter", async (t) => {
  const { service, paseo, workspaces, projects, root } = await fixture(t);
  const first = await service.create(botDraftSchema.parse(homeDraft));
  const second = await service.create(botDraftSchema.parse(homeDraft));
  const [a, b] = await Promise.all([service.ensure(first.id, paseo), service.ensure(second.id, paseo)]);
  const firstWorkspace = workspaces.get(a.workspaceId)!;
  const secondWorkspace = workspaces.get(b.workspaceId)!;
  assert.notEqual(a.workspaceId, b.workspaceId);
  assert.equal(projects.length, 2);
  assert.deepEqual(firstWorkspace.source, { kind: "directory", path: join(root, "bot-workspaces") });
  assert.deepEqual(secondWorkspace.source, {
    kind: "directory", path: join(root, "bot-workspaces", second.id), projectId: firstWorkspace.projectId,
  });
  assert.equal(firstWorkspace.projectId, secondWorkspace.projectId);
});

test("a configured project takes precedence over the root project", async (t) => {
  const { store, paseo, root, projects, workspaces } = await fixture(t);
  const workspaceRoot = join(await realpath(root), "custom", "bots");
  projects.push({ projectId: "automatic", projectRootPath: workspaceRoot });
  const service = new BotService(store, { readSettings: async () => botsSettings.schema.parse({ workspaceRoot, projectId: "allowed" }) });
  const bot = await service.create(botDraftSchema.parse(homeDraft));
  const opened = await service.ensure(bot.id, paseo);
  assert.deepEqual(workspaces.get(opened.workspaceId)?.source, {
    kind: "directory", path: join(workspaceRoot, bot.id), projectId: "allowed",
  });
  assert.equal(projects.length, 2);
});

test("a custom root rejects relative paths and symlink ancestors before workspace creation", async (t) => {
  const { store, paseo, root, calls } = await fixture(t);
  const canonical = await realpath(root);
  const link = join(canonical, "link");
  await symlink(canonical, link);
  for (const [workspaceRoot, message] of [["relative/bots", /绝对路径/], [join(link, "bots"), /普通目录/]] as const) {
    const service = new BotService(store, { readSettings: async () => botsSettings.schema.parse({ workspaceRoot }) });
    const bot = await service.create(botDraftSchema.parse(homeDraft));
    await assert.rejects(service.ensure(bot.id, paseo), message);
  }
  assert.equal(calls.workspaces, 0);
});

test("a legacy home workspace is reused before reading new placement settings", async (t) => {
  const { store, paseo, workspaces, calls, root } = await fixture(t);
  const service = new BotService(store, { readSettings: async () => { throw new Error("unexpected settings read"); } });
  const bot = await service.create(botDraftSchema.parse(homeDraft));
  const hash = createHash("sha256").update(JSON.stringify(["bot-home", bot.id])).digest("hex");
  const workspaceId = `wks_${hash.slice(0, 16)}`;
  workspaces.set(workspaceId, {
    id: workspaceId, projectId: "legacy", source: { path: join(root, "bots", bot.id, "home") },
    metadata: { [BOT_ID_METADATA_KEY]: bot.id },
  });
  assert.equal((await service.ensure(bot.id, paseo)).workspaceId, workspaceId);
  assert.equal(calls.workspaces, 0);
});

test("reopening after archiving a legacy or conflicting workspace avoids key conflicts and reuses the replacement", async (t) => {
  const { service, store, paseo, workspaces, agents, calls, idempotencyKeys, root } = await fixture(t);
  const bot = await service.create(botDraftSchema.parse(homeDraft));
  idempotencyKeys.set(`bot-home:${bot.id}`, JSON.stringify({ title: bot.name, source: { kind: "directory", path: join(root, "bots", bot.id, "home") } }));
  const first = await service.ensure(bot.id, paseo);
  const legacyHash = createHash("sha256").update(JSON.stringify(["bot-home", bot.id])).digest("hex");
  assert.notEqual(first.workspaceId, `wks_${legacyHash.slice(0, 16)}`);
  assert.equal(calls.workspaces, 1);

  workspaces.delete(first.workspaceId);
  agents.delete(first.agentId);
  await service.update({ id: bot.id, patch: { ...botDraftSchema.parse(homeDraft), name: "Renamed" } });
  await store.transaction((bots) => {
    bots[0].activeAgentId = null;
    bots[0].activeWorkspaceId = null;
  });
  const second = await service.ensure(bot.id, paseo);
  assert.notEqual(second.workspaceId, first.workspaceId);
  assert.equal(calls.workspaces, 2);

  agents.delete(second.agentId);
  const reused = await service.ensure(bot.id, paseo);
  assert.equal(reused.workspaceId, second.workspaceId);
  assert.equal(calls.workspaces, 2);

  workspaces.delete(second.workspaceId);
  agents.delete(reused.agentId);
  await service.update({ id: bot.id, patch: { ...botDraftSchema.parse(homeDraft), name: "Renamed Again" } });
  await store.transaction((bots) => {
    bots[0].activeAgentId = null;
    bots[0].activeWorkspaceId = null;
  });
  const third = await service.ensure(bot.id, paseo);
  assert.notEqual(third.workspaceId, second.workspaceId);
  assert.equal(calls.workspaces, 3);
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

async function turnFixture(t: TestContext) {
  const { store, service } = await fixture(t);
  const bot = await service.create(draft);
  let readTimeline = (): Promise<object> => Promise.resolve({ entries: [] });
  const paseo = {
    agents: { ref: () => ({
      refresh: async () => null,
      timeline: { refetch: () => readTimeline() },
    }) },
  } as unknown as Paseo;
  type Server = Parameters<typeof registerBots>[0];
  type TurnHook = (payload: {
    agent: typeof agent; turnId: string; outcome: { kind: "completed" };
  }, context: { paseo: Paseo }) => Promise<void>;
  const hooks = new Map<string, TurnHook>();
  const server = {
    addHook: (name: string, hook: TurnHook) => { hooks.set(name, hook); return () => hooks.delete(name); },
    handle: () => {},
  } as unknown as Server;
  const agent = { id: "agent", metadata: { [BOT_ID_METADATA_KEY]: bot.id } };
  const start = () => {
    const registration = registerBots(server, store);
    t.after(registration);
    return registration;
  };
  return { bot, store, start, setTimeline: (read: () => Promise<object>) => { readTimeline = read; }, fire: (name: "before" | "after", turnId: string) => {
    const hook = hooks.get(`agent.turn.${name}`);
    assert.ok(hook);
    return hook({ agent, turnId, outcome: { kind: "completed" } }, { paseo });
  } };
}

function turnPage(turnId: string, messageId: string, text = "[paseo-plus:bot-schedule]\nInspect") {
  return { entries: [{ turnId, item: { type: "user_message", messageId, text } }] };
}

test("a delayed turn-before lookup cannot restore a completed inspection or replace a newer turn", async (t) => {
  const { setTimeline, start, fire } = await turnFixture(t);
  const registration = start();
  let release!: (page: object) => void;
  let lookupStarted!: () => void;
  const delayed = new Promise<object>((resolve) => { release = resolve; });
  const lookup = new Promise<void>((resolve) => { lookupStarted = resolve; });
  setTimeline(() => {
    lookupStarted();
    return delayed;
  });
  const before = fire("before", "old");
  await lookup;
  await fire("after", "old");
  setTimeline(async () => turnPage("new", "manual", "user input"));
  await fire("before", "new");
  release(turnPage("old", "completed"));
  await before;
  assert.equal(registration.isInspection("agent"), false);
  registration.bridge.autonomy.markAutomatedTurn("agent", { botId: "bot", messageId: "queued", kind: "schedule" });
  assert.equal(registration.isInspection("agent"), false);
  await fire("after", "new");
});

test("ensure rejects unconfigured providers before creating a workspace", async (t) => {
  const { service, paseo, calls, setProvidersSnapshot } = await fixture(t);
  for (const entries of [
    [{ provider: "codex", status: "ready" as const, enabled: true }],
    [],
    [{ provider: "openai", status: "ready" as const, enabled: false }],
    [{ provider: "openai", status: "unavailable" as const, enabled: true }],
  ]) {
    setProvidersSnapshot(async () => ({ entries }));
    const bot = await service.create(botDraftSchema.parse({
      ...homeDraft,
      runtime: { provider: "openai", model: "gpt-4o" },
    }));
    await assert.rejects(
      service.ensure(bot.id, paseo),
      { message: "模型服务商「openai」尚未配置，请先在设置中配置或在编辑 Bot 时更换模型。" },
    );
  }
  assert.equal(calls.workspaces, 0);
  assert.equal(calls.create, 0);

  setProvidersSnapshot(async () => ({ entries: [{ provider: "codex", status: "ready", enabled: true }] }));
  const configured = await service.create(botDraftSchema.parse({
    ...homeDraft,
    runtime: { provider: "codex/gpt-5", model: "gpt-5" },
  }));
  const opened = await service.ensure(configured.id, paseo);
  assert.equal(calls.workspaces, 1);
  assert.equal(calls.create, 1);

  setProvidersSnapshot(async () => ({ entries: [] }));
  assert.deepEqual(await service.ensure(configured.id, paseo), opened);

  for (const callback of [
    async () => ({ entries: [{ provider: "claude", status: "loading" as const, enabled: true }] }),
    async () => ({ entries: [{ provider: "claude", status: "error" as const, enabled: true }] }),
    async () => { throw new Error("transient probe failure"); },
    undefined,
  ]) {
    setProvidersSnapshot(callback);
    const bot = await service.create(botDraftSchema.parse({
      ...homeDraft,
      runtime: { provider: "claude", model: "sonnet" },
    }));
    await service.ensure(bot.id, paseo);
  }
  assert.equal(calls.workspaces, 5);
  assert.equal(calls.create, 5);
});

test("a first turn-after event after reload completes a persisted inspection", async (t) => {
  const { bot, store, setTimeline, start, fire } = await turnFixture(t);
  const date = new Date().toISOString();
  await store.transaction((bots) => {
    bots[0].activeAgentId = "agent";
    bots[0].schedules.push({
      id: "schedule", name: "Check", enabled: true, kind: "interval", intervalMs: 60_000,
      prompt: "Inspect", skipIfBusy: true, missedPolicy: "skip", notifyOnResult: false,
      lastRunAt: date, nextRunAt: new Date(Date.now() + 60_000).toISOString(), lastStatus: "queued",
      lastError: null, updatedAt: date, pendingRun: { agentId: "agent", messageId: "inspection" },
    });
  });
  const registration = start();
  setTimeline(async () => ({ entries: [
    ...turnPage("turn", "inspection").entries,
    ...turnPage("newer", "manual", "user input").entries,
  ] }));
  await fire("after", "turn");
  const schedule = (await store.read()).find(({ id }) => id === bot.id)?.schedules[0];
  assert.equal(schedule?.lastStatus, "completed");
  assert.equal(schedule?.pendingRun, undefined);
  assert.equal(registration.isInspection("agent"), false);
});

test("adopt rejects out-of-scope workspaces and allows bot-owned or in-scope ones", async (t) => {
  const { service, paseo, agents, workspaces, calls } = await fixture(t);
  workspaces.set("outside-ws", { id: "outside-ws", projectId: "outside" });
  agents.set("outside-agent", { id: "outside-agent", workspaceId: "outside-ws", status: "idle", metadata: {}, timeline: [] });
  await assert.rejects(
    service.adopt({ draft, agentId: "outside-agent", reloadNow: false }, paseo),
    { message: "该会话所在项目不在当前 Bot 的允许范围内。" },
  );
  await assert.rejects(
    service.adopt({ draft: botDraftSchema.parse(homeDraft), agentId: "outside-agent", reloadNow: false }, paseo),
    { message: "该会话所在项目不在当前 Bot 的允许范围内。" },
  );
  assert.equal(calls.metadata, 0);
  assert.deepEqual((await service.list()).bots, []);

  const homeBot = await service.create(botDraftSchema.parse(homeDraft));
  workspaces.set("owned-ws", { id: "owned-ws", projectId: "outside", metadata: { [BOT_ID_METADATA_KEY]: homeBot.id } });
  agents.set("owned-agent", { id: "owned-agent", workspaceId: "owned-ws", status: "idle", metadata: {}, timeline: [] });
  const adopted = await service.adopt({ id: homeBot.id, agentId: "owned-agent", reloadNow: false }, paseo);
  assert.equal(adopted.bot.activeAgentId, "owned-agent");

  agents.set("missing-ws-agent", { id: "missing-ws-agent", workspaceId: "missing-ws", status: "idle", metadata: {}, timeline: [] });
  await assert.rejects(
    service.adopt({ draft, agentId: "missing-ws-agent", reloadNow: false }, paseo),
    { message: "无法确认该会话所属工作区，请稍后重试。" },
  );
  await assert.rejects(
    service.adopt({ draft: botDraftSchema.parse(homeDraft), agentId: "missing-ws-agent", reloadNow: false }, paseo),
    { message: "无法确认该会话所属工作区，请稍后重试。" },
  );
  const allProjects = await service.adopt({
    draft: botDraftSchema.parse({ ...draft, scope: { mode: "all_projects", projectIds: [] } }),
    agentId: "missing-ws-agent",
    reloadNow: false,
  }, paseo);
  assert.equal(allProjects.bot.activeAgentId, "missing-ws-agent");
});

test("ensure stops reusing an active thread when bot scope is narrowed outside its workspace", async (t) => {
  const { service, paseo, agents, workspaces, calls } = await fixture(t);
  const bot = await service.create(draft);
  const first = await service.ensure(bot.id, paseo);
  assert.equal(first.workspaceId, "project-workspace");
  assert.equal(calls.create, 1);

  await service.update({ id: bot.id, patch: { scope: { mode: "selected_projects", projectIds: ["other"] } } });
  agents.get(first.agentId)!.status = "running";
  await assert.rejects(
    service.ensure(bot.id, paseo),
    { message: "当前会话正在运行或等待审批，请完成后再切换工作区。" },
  );
  assert.equal(calls.create, 1);

  agents.get(first.agentId)!.status = "idle";
  const next = await service.ensure(bot.id, paseo);
  assert.notEqual(next.workspaceId, "project-workspace");
  assert.notEqual(next.agentId, first.agentId);
  assert.equal(workspaces.get(next.workspaceId)?.metadata?.[BOT_ID_METADATA_KEY], bot.id);
  assert.equal(calls.create, 2);

  workspaces.delete(next.workspaceId);
  agents.get(next.agentId)!.activeTurn = {};
  await assert.rejects(
    service.ensure(bot.id, paseo),
    { message: "当前会话正在运行或等待审批，请完成后再切换工作区。" },
  );
  assert.equal(calls.create, 2);
});
