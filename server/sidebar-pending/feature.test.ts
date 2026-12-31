import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import type { PendingSnapshot } from "../../shared/sidebar-pending";
import { registerLocalTs } from "../../test-support/local-ts.mjs";

const loader = registerLocalTs();
const { latestChoicesTurn, registerSidebarPending } = await import("./feature");
loader.deregister();

const choices = '```choices\n{"options":[{"label":"A"}]}\n```';
const user = (turnId?: string) => ({ turnId, item: { type: "user_message", text: "Pick" } });
const assistant = (turnId: string, text = choices) => ({ turnId, item: { type: "assistant_message", text } });
const entries = (...items: ReturnType<typeof user>[]) => items as Parameters<typeof latestChoicesTurn>[0];

test("only a valid choices card in the latest unanswered turn qualifies", () => {
  assert.equal(latestChoicesTurn(entries(user("one"), assistant("one"))), "one");
  assert.equal(latestChoicesTurn(entries(user("one"), assistant("one"), user())), undefined);
  assert.equal(latestChoicesTurn(entries(user("one"), assistant("one"), user("two"), assistant("two", "No card"))), undefined);
  assert.equal(latestChoicesTurn(entries(user("one"), assistant("one", "```choices\n{}\n```"))), undefined);
  assert.equal(latestChoicesTurn(entries(user("one"), assistant("one")), "two"), undefined);
});

test("merges adjacent assistant fragments within the latest turn only", () => {
  const first = choices.slice(0, 5);
  const rest = choices.slice(5);
  assert.equal(latestChoicesTurn(entries(user("one"), assistant("one", first),
    assistant("one", rest.slice(0, 18)), assistant("one", rest.slice(18)))), "one");

  const toolCall = { turnId: "one", item: { type: "tool_call", name: "read" } } as
    Parameters<typeof latestChoicesTurn>[0][number];
  assert.equal(latestChoicesTurn([
    ...entries(user("one"), assistant("one", first)), toolCall, ...entries(assistant("one", rest)),
  ]), undefined);
  assert.equal(latestChoicesTurn(entries(user("one"), assistant("one", first),
    assistant("two", rest))), undefined);
});

type Agent = { id: string; workspaceId: string; status: string; background: boolean; labels: Record<string, string>; metadata: Record<string, string>; parentAgentId: string | null; internal?: boolean };
function harness(file: string, options: { backfill?: boolean; hold?: Promise<void>; chats?: Partial<Agent>[] } = {}) {
  const agent: Agent = { id: "agent-1", workspaceId: "workspace-1", status: "idle",
    background: false, labels: {}, metadata: {}, parentAgentId: null };
  const chats = options.chats?.map(chat => ({ ...agent, ...chat }));
  const hooks = new Map<string, (input: unknown, context: unknown) => Promise<void>>();
  const handlers = new Map<string, (input: unknown, context: unknown) => unknown>();
  let timelineReads = 0;
  let projection: string | undefined;
  let latest = "one";
  let snapshot: PendingSnapshot | undefined;
  const paseo = {
    hosts: { list: async () => ({ self: { serverId: "host" } }) },
    agents: {
      list: async ({ includeBackground, filter }: {
        includeBackground?: boolean; filter: { includeBackground?: boolean; includeArchived?: boolean };
      }) => ({
        entries: chats && includeBackground && filter.includeBackground && filter.includeArchived === false
          ? chats.map(agent => ({ agent })) : options.backfill ? [{ agent }] : [], pageInfo: {},
      }),
      ref: (id: string) => ({
        timeline: { refetch: async (request: { projection?: string }) => {
          projection = request.projection;
          timelineReads += 1;
          await options.hold;
          return { agent: chats?.find(chat => chat.id === id) ?? agent, entries: [user(latest), assistant(latest)] };
        } },
      }),
    },
  };
  const server = {
    handle: ({ name }: { name: string }, fn: (input: unknown, context: unknown) => unknown) => handlers.set(name, fn),
    addHook: (name: string, fn: (input: unknown, context: unknown) => Promise<void>) => {
      hooks.set(name, fn);
      return () => { hooks.delete(name); };
    },
  };
  const stop = registerSidebarPending(server as unknown as PluginServerContext, () => false, file);
  const watch = new AbortController();
  handlers.get("sidebar.pending.watch")!({}, { paseo, signal: watch.signal, push: async (frame: PendingSnapshot) => {
    snapshot = frame;
  } });
  return {
    agent,
    readCount: () => timelineReads,
    projection: () => projection,
    async hook(name: string, turnId = latest) {
      await hooks.get(name)!({ agent, turnId, outcome: { kind: "completed" } }, { paseo });
    },
    setTurn: (turnId: string) => { latest = turnId; },
    read: () => handlers.get("sidebar.pending.read")!({}, { paseo }) as Promise<PendingSnapshot>,
    frame: () => snapshot,
    ignore: (turnId: string) => handlers.get("sidebar.pending.ignore")!({ agentId: agent.id, turnId }, { paseo }),
    async stop() { watch.abort(); await stop(); },
  };
}

async function until(fact: () => boolean) {
  const deadline = Date.now() + 2_000;
  while (!fact() && Date.now() < deadline) await setImmediate();
  assert.ok(fact(), "expected subscription frame");
}

test("tracks, pushes and atomically reloads choices and turn-specific ignores", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "sidebar-pending-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, "pending.json");
  let service = harness(file);
  t.after(() => service.stop());
  await service.hook("agent.turn.after");
  await until(() => service.frame()?.decisions[0]?.turnId === "one");
  assert.equal(service.projection(), undefined);
  await service.stop();

  service = harness(file);
  assert.equal((await service.read()).decisions[0]?.turnId, "one");
  assert.deepEqual(await service.ignore("stale"), { ok: false });
  assert.deepEqual(await service.ignore("one"), { ok: true });
  await until(() => service.frame()?.decisions.length === 0);
  const persisted = JSON.parse(await readFile(file, "utf8"));
  assert.equal(persisted[0].ignored, true);
  await service.stop();

  service = harness(file, { backfill: true });
  await until(() => service.readCount() === 1);
  assert.deepEqual((await service.read()).decisions, []);
  service.setTurn("two");
  await service.hook("agent.turn.before");
  await service.hook("agent.turn.after");
  await until(() => service.frame()?.decisions[0]?.turnId === "two");
  await service.hook("agent.archive.after");
  assert.deepEqual((await service.read()).decisions, []);
  service.setTurn("three");
  await service.hook("agent.turn.after");
  await until(() => service.frame()?.decisions[0]?.turnId === "three");
  await service.hook("agent.close.after");
  assert.deepEqual((await service.read()).decisions, []);
});

test("new turns invalidate an in-flight timeline read and background or delegated agents are skipped", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "sidebar-pending-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  let release = () => {};
  const hold = new Promise<void>((resolve) => { release = resolve; });
  const service = harness(join(dir, "pending.json"), { hold });
  t.after(() => service.stop());
  await service.hook("agent.turn.after");
  await service.hook("agent.turn.before", "two");
  release();
  await setImmediate();
  assert.deepEqual((await service.read()).decisions, []);
  service.setTurn("two");
  service.agent.background = true;
  await service.hook("agent.turn.after");
  service.agent.background = false;
  service.agent.parentAgentId = "parent";
  await service.hook("agent.turn.after");
  assert.equal(service.readCount(), 1);
  service.agent.parentAgentId = null;
  service.agent.metadata = { "paseo-plus.bot-id": "bot-ming" };
  await service.hook("agent.turn.after");
  await until(() => service.frame()?.decisions[0]?.turnId === "two");
  assert.equal(service.readCount(), 2);
});

test("background workspace backfill isolates two upstream decisions and excludes helpers, children and factory agents", async t => {
  const dir = await mkdtemp(join(tmpdir(), "sidebar-pending-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const labels = { "paseo-bots.bot": "demo" };
  const archived = { id: "archived", labels, archivedAt: "2026-01-01T00:00:00Z" };
  const service = harness(join(dir, "pending.json"), { chats: [
    { id: "agent-1", labels }, { id: "agent-2", labels: { ...labels, "paseo-bots.routine": "r" } },
    { id: "closed", labels, status: "closed" }, archived,
    { id: "background", labels, background: true }, { id: "internal", labels, internal: true },
    { id: "child", labels, parentAgentId: "parent" },
    ...["paseo-bots.helper", "paseo.parent-agent-id", "paseo-team-manager.role", "paseo-plus.factory-run", "paseo-plus.factory-v2-slot"]
      .map(key => ({ id: key, labels: { ...labels, [key]: "hidden" } })),
  ] });
  t.after(() => service.stop());
  await until(() => service.frame()?.decisions.length === 2);
  assert.equal(service.readCount(), 2);
  assert.deepEqual(service.frame()?.decisions.map(d => d.agentId).sort(), ["agent-1", "agent-2"]);
  assert.deepEqual(await service.ignore("one"), { ok: true });
  await until(() => service.frame()?.decisions.length === 1);
  assert.equal(service.frame()?.decisions[0].agentId, "agent-2");
  service.agent.labels = labels;
  service.setTurn("two");
  await service.hook("agent.turn.before");
  await service.hook("agent.turn.after");
  await until(() => service.frame()?.decisions.some(d => d.agentId === "agent-1" && d.turnId === "two") ?? false);
  assert.equal(service.frame()?.decisions.length, 2);
});
