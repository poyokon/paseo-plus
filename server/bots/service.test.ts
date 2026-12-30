import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath, rename, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test, type TestContext } from "node:test";
import { registerLocalTs } from "../../test-support/local-ts.mjs";

const loader = registerLocalTs();
after(() => loader.deregister());
const { BotService, registerBots } = await import("./service");
const { mockBotHost } = await import("../../test-support/bot-host");
const { BotStore } = await import("./store");
const {
  BOT_ID_METADATA_KEY, BOT_MAX_OPEN_THREADS, BOT_TOPIC_WORKSPACE_METADATA_KEY,
  botDraftSchema, botsSettings, getOpenBotThreads,
} = await import("../../shared/bots");
type Paseo = Parameters<InstanceType<typeof BotService>["ensure"]>[1];

const draft = botDraftSchema.parse({
  name: "Assistant", roleTitle: "Reviewer",
  avatar: { kind: "icon", value: "Bot", accent: "#112233" },
  persona: { systemPrompt: "Review", tone: "Direct" },
  runtime: { provider: "codex", model: "gpt-5", thinkingOptionId: "high", modeId: "default" },
  scope: { mode: "selected_projects", projectIds: ["allowed"], defaultWorkspaceId: "project-workspace" },
});

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "bot-service-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = join(root, "bots.json");
  const store = new BotStore(file, root);
  return { service: new BotService(store), store, root, file, ...mockBotHost() };
}

test("a Bot draft registers its selected model and ownership before exactly one text send", async (t) => {
  const { service, store, root, file, paseo, agents, calls, onSend, sent } = await fixture(t);
  const bot = await service.create(draft);
  assert.equal(await service.ensure(bot.id, paseo, true), null);
  assert.equal(calls.create + calls.workspaces, 0);
  const input = {
    id: bot.id, hostId: "test-host", provider: bot.runtime.provider, draftId: "draft-concurrent-request", model: "gpt-5-mini", thinkingOptionId: "low",
    submission: { kind: "text", text: "  first message  " } as const,
  };
  onSend(async (agentId) => {
    const [registered] = await new BotStore(file, root).read();
    assert.equal(registered.activeAgentId, agentId);
    assert.equal(registered.threads[0]?.model, input.model);
    assert.equal(agents.get(agentId)?.metadata[BOT_ID_METADATA_KEY], bot.id);
    assert.equal(registered.runtime.model, bot.runtime.model);
  });
  const updates: string[] = [];
  const unsubscribe = store.subscribe(bots => {
    updates.push(JSON.stringify(bots));
    bots[0].name = "subscriber-local";
  });
  const names: string[] = [];
  const stop = store.subscribe(bots => names.push(bots[0].name));
  const results = await Promise.all(Array.from({ length: 5 }, () => service.commitDraft(input, paseo)));
  unsubscribe();
  stop();
  assert.equal(updates.length, 1);
  assert.deepEqual(names, [bot.name]);
  assert.doesNotMatch(updates[0], /draftReceipts/);
  assert.ok(results.every(item => item.status === "sent" && item.agentId === results[0].agentId));
  assert.equal(calls.create, 1);
  assert.equal(JSON.parse(calls.config).provider, "codex/gpt-5-mini");
  assert.equal(JSON.parse(calls.config).thinkingOptionId, "low");
  assert.equal(sent.length, 1);
  assert.equal(sent[0].text, input.submission.text);
  assert.equal((await store.read())[0].threads.length, 1);
  await assert.rejects(service.commitDraft({ ...input, model: "other" }, paseo), /已提交/);
  await assert.rejects(service.commitDraft({ ...input, hostId: "other" }, paseo), /已提交/);
  assert.equal("draftReceipts" in (await service.list()).bots[0], false);
});

test("closed first sends and archived attachments cannot be recreated or resent after compaction and restart", async t => {
  const { service, store, paseo, file, root, calls, sent, agents } = await fixture(t);
  const { archiveHook } = registerArchiveHook(t, store);
  const { id, runtime } = await service.create(draft);
  const base = { id, hostId: "test-host", provider: runtime.provider, model: runtime.model };
  const first = { ...base, draftId: "draft-retired-first", submission: { kind: "text", text: "once" } as const };
  const native = { ...base, draftId: "draft-retired-native", submission: { kind: "attachment" } as const };
  const live = { ...base, draftId: "draft-retained-live", submission: { kind: "text", text: "active" } as const };
  const a = await service.commitDraft(first, paseo);
  const b = await service.commitDraft(native, paseo);
  const c = await service.commitDraft(live, paseo);
  assert.equal((await service.closeThread({ id, agentId: a.agentId }, paseo)).closed, true);
  await archiveHook({ agent: agents.get(b.agentId)! }, { paseo });
  agents.delete(a.agentId);
  agents.delete(b.agentId);
  const fresh = new BotStore(file, root);
  const [saved] = await fresh.read();
  assert.deepEqual(Object.keys(saved.draftReceipts!), [live.draftId]);
  const restarted = new BotService(fresh);
  assert.doesNotMatch(JSON.stringify(await restarted.list()), /closedDraftId|draftReceipts/);
  for (const input of [first, native]) {
    await Promise.all([input, { ...input, checkOnly: true }, { ...input, hostId: "different" },
      { ...input, submission: { kind: "text" as const, text: "changed" } }].map(replay =>
        assert.rejects(restarted.commitDraft(replay, paseo), /已提交/)));
  }
  assert.deepEqual(await restarted.commitDraft({ ...live, checkOnly: true }, paseo), c);
  assert.deepEqual(await restarted.commitDraft(live, paseo), c);
  assert.equal((await fresh.read())[0].activeAgentId, c.agentId);
  assert.equal(calls.create, 3);
  assert.deepEqual(sent.map(entry => entry.text), ["once", "active"]);
});

test("an archive racing send preserves the sending receipt until confirmation and then blocks replay", async t => {
  const { service, store, paseo, file, root, calls, sent, agents, onSend } = await fixture(t);
  const { archiveHook } = registerArchiveHook(t, store);
  const { id, runtime } = await service.create(draft);
  const input = { id, hostId: "test-host", provider: runtime.provider, model: runtime.model,
    draftId: "draft-archive-racing", submission: { kind: "text", text: "once" } as const };
  onSend(async agentId => {
    await archiveHook({ agent: agents.get(agentId)! }, { paseo });
    assert.equal((await new BotStore(file, root).read())[0].draftReceipts?.[input.draftId]?.state, "sending");
  });
  assert.equal((await service.commitDraft(input, paseo)).status, "sent");
  const fresh = new BotStore(file, root);
  assert.equal((await fresh.read())[0].draftReceipts, undefined);
  await assert.rejects(new BotService(fresh).commitDraft(input, paseo), /已提交/);
  assert.equal(calls.create, 1);
  assert.equal(sent.length, 1);
});

test("a missing legacy receipt cannot reissue a first message to an existing deterministic agent", async t => {
  const { service, store, paseo, file, root, calls, sent } = await fixture(t);
  const { id, runtime } = await service.create(draft);
  const input = { id, hostId: "test-host", provider: runtime.provider, model: runtime.model,
    draftId: "draft-existing-agent", submission: { kind: "text", text: "once" } as const };
  await service.commitDraft(input, paseo);
  await store.transaction(([bot]) => { delete bot.draftReceipts; });
  const restarted = new BotService(new BotStore(file, root));
  await assert.rejects(restarted.commitDraft(input, paseo), /已提交/);
  await assert.rejects(restarted.commitDraft({ ...input, checkOnly: true }, paseo), /已提交/);
  assert.equal(calls.create, 1);
  assert.equal(sent.length, 1);
});

test("Bot draft recovers a lost creation reply and confirms a late send after service restart", async (t) => {
  const { service, store, root, file, paseo, calls, onAgentCreate, onSend, sent } = await fixture(t);
  const bot = await service.create(draft);
  const input = {
    id: bot.id, hostId: "test-host", provider: bot.runtime.provider, draftId: "draft-lost-create-reply", model: bot.runtime.model,
    submission: { kind: "text", text: "first" } as const,
  };
  assert.equal((await service.commitDraft({ ...input, checkOnly: true }, paseo)).status, "pending");
  assert.equal(calls.create, 0);
  assert.equal(sent.length, 0);
  onAgentCreate(async () => { throw new Error("create response lost"); });
  await assert.rejects(service.commitDraft(input, paseo), /create response lost/);
  assert.equal((await store.read())[0].threads.length, 0);
  let attempts = 0;
  let acknowledgeLate!: () => void;
  onSend(async (agentId, text, messageId) => {
    attempts++;
    acknowledgeLate = () => sent.push({ agentId, text, messageId });
    throw new Error("send response lost");
  });
  await service.update({ id: bot.id, patch: { runtime: { provider: "opencode", model: "new-default" } } });
  const restarted = new BotService(new BotStore(file, root));
  await assert.rejects(restarted.commitDraft(input, paseo), /服务商/);
  assert.equal(attempts, 0);
  await restarted.update({ id: bot.id, patch: { runtime: bot.runtime } });
  const check = await restarted.commitDraft({ ...input, checkOnly: true }, paseo);
  assert.equal(check.status, "ready");
  assert.equal(attempts, 0);
  const uncertain = await restarted.commitDraft(input, paseo);
  assert.equal(uncertain.status, "uncertain");
  assert.equal((await restarted.commitDraft({ ...input, checkOnly: true }, paseo)).status, "uncertain");
  acknowledgeLate();
  const result = await new BotService(new BotStore(file, root)).commitDraft(input, paseo);
  assert.deepEqual(result, { agentId: uncertain.agentId, status: "sent" });
  assert.equal(calls.create, 1);
  assert.equal(attempts, 1);
});

test("Bot draft restart confirms a lost send reply only for its own queued message id", async (t) => {
  const { service, store, file, root, paseo, calls, onSend, queues } = await fixture(t);
  const bot = await service.create(draft);
  const input = {
    id: bot.id, hostId: "test-host", provider: bot.runtime.provider, draftId: "draft-lost-queue-reply", model: bot.runtime.model,
    submission: { kind: "text", text: "same text is not a receipt" } as const,
  };
  let attempts = 0;
  let messageId = "";
  onSend(async (_agentId, text, id) => {
    attempts++;
    assert.equal(text, input.submission.text);
    messageId = id;
    throw new Error("queue acknowledgement lost");
  });
  const { agentId, status } = await service.commitDraft(input, paseo);
  assert.equal(status, "uncertain");
  assert.ok(messageId);
  assert.equal((await store.read())[0].draftReceipts?.[input.draftId]?.state, "sending");

  const item = {
    id: messageId, seq: 1, enqueuedAt: new Date().toISOString(), text: input.submission.text,
    sender: { kind: "user" }, held: false, state: "queued",
  } as const;
  queues.set(agentId, { held: false, items: [{ ...item, id: "unrelated-message" }] });
  queues.set("unrelated-agent", { held: false, items: [item] });
  const handle = paseo.agents.ref(agentId);
  assert.deepEqual((await handle.timeline.refetch()).entries, []);
  const restarted = new BotService(new BotStore(file, root));
  const checkInput = { ...input, checkOnly: true };
  assert.deepEqual(await restarted.commitDraft(checkInput, paseo), { agentId, status: "uncertain" });
  assert.deepEqual(await restarted.commitDraft(input, paseo), { agentId, status: "uncertain" });

  queues.set(agentId, { held: false, items: [item] });
  assert.deepEqual((await handle.timeline.refetch()).entries, []);
  assert.deepEqual(await restarted.commitDraft(checkInput, paseo), { agentId, status: "sent" });
  assert.equal((await store.read())[0].draftReceipts?.[input.draftId]?.state, "sent");
  queues.delete(agentId);
  assert.deepEqual(await new BotService(new BotStore(file, root)).commitDraft(checkInput, paseo), { agentId, status: "sent" });
  assert.equal(calls.create, 1);
  assert.equal(attempts, 1);
});

test("attachment draft leaves an empty registered native topic and preserves Bot capacity across devices", async (t) => {
  const { service, paseo, calls, sent, onAgentCreate } = await fixture(t);
  const bot = await service.create(draft);
  for (let index = 1; index < BOT_MAX_OPEN_THREADS; index++) await service.createThread({ id: bot.id }, paseo);
  const input = {
    id: bot.id, hostId: "test-host", provider: bot.runtime.provider, draftId: "draft-attachments-device-a", model: bot.runtime.model,
    submission: { kind: "attachment" } as const,
  };
  onAgentCreate(async () => { throw new Error("create response lost"); });
  await assert.rejects(service.commitDraft(input, paseo), /create response lost/);
  await assert.rejects(service.commitDraft({ ...input, draftId: "draft-attachments-device-b" }, paseo), /上限/);
  const result = await service.commitDraft(input, paseo);
  assert.equal(result.status, "ready");
  assert.deepEqual(await service.commitDraft(input, paseo), result);
  assert.equal(sent.length, 0);
  assert.equal(calls.create, BOT_MAX_OPEN_THREADS);
  assert.equal((await service.ensure(bot.id, paseo, true))?.agentId, result.agentId);
});

test("provider preflight leaves the draft free to use updated Bot settings", async (t) => {
  const { service, store, paseo, setProvidersSnapshot, calls } = await fixture(t);
  const bot = await service.create(draft);
  const input = {
    id: bot.id, hostId: "test-host", provider: bot.runtime.provider, draftId: "draft-unconfigured-provider", model: bot.runtime.model,
    submission: { kind: "attachment" } as const,
  };
  setProvidersSnapshot(async () => ({ entries: [] }));
  await assert.rejects(service.commitDraft(input, paseo), /尚未配置/);
  assert.equal((await store.read())[0].draftReceipts?.[input.draftId], undefined);
  setProvidersSnapshot(async () => ({ entries: [{ provider: "opencode", status: "ready" }] }));
  await service.update({ id: bot.id, patch: { runtime: { provider: "opencode", model: input.model } } });
  await assert.rejects(service.commitDraft(input, paseo), /尚未配置/);
  assert.equal(calls.create, 0);
  assert.equal((await store.read())[0].draftReceipts?.[input.draftId], undefined);
  assert.equal((await service.commitDraft({ ...input, provider: "opencode/new-model", model: "new-model" }, paseo)).status, "ready");
  assert.equal(JSON.parse(calls.config).provider, "opencode/new-model");
});

test("provider changes during asynchronous preflight cannot reserve the old draft", async (t) => {
  const { service, store, paseo, calls, setProvidersSnapshot } = await fixture(t);
  const bot = await service.create(draft);
  const input = {
    id: bot.id, hostId: "test-host", provider: bot.runtime.provider, draftId: "draft-provider-race",
    model: bot.runtime.model, submission: { kind: "text", text: "retained" } as const,
  };
  setProvidersSnapshot(async () => {
    await service.update({ id: bot.id, patch: { runtime: { provider: "opencode", model: "new-default" } } });
    return { entries: [{ provider: bot.runtime.provider, status: "ready" }] };
  });
  await assert.rejects(service.commitDraft(input, paseo), /模型服务商已更改/);
  assert.equal(calls.create + calls.workspaces, 0);
  assert.equal((await store.read())[0].draftReceipts?.[input.draftId], undefined);
});

test("an absent Agent after creation failure frees a slot across service restart and reconciles a late Agent only within capacity", async (t) => {
  const { service, store, file, root, paseo, agents, onBeforeAgentCreate, sent } = await fixture(t);
  const bot = await service.create(draft);
  const threads = [];
  for (let index = 1; index < BOT_MAX_OPEN_THREADS; index++) threads.push(await service.createThread({ id: bot.id }, paseo));
  const input = {
    id: bot.id, hostId: "test-host", provider: bot.runtime.provider, draftId: "draft-absent-agent-restart", model: bot.runtime.model,
    submission: { kind: "text", text: "pending" } as const,
  };
  onBeforeAgentCreate(async () => { throw new Error("Agent creation failed"); });
  await assert.rejects(service.commitDraft(input, paseo), /Agent creation failed/);
  const pending = (await store.read())[0].draftReceipts![input.draftId];
  onBeforeAgentCreate();
  const restarted = new BotService(new BotStore(file, root));
  await restarted.commitDraft({ ...input, draftId: "draft-second-device", submission: { kind: "attachment" } }, paseo);
  agents.set(pending.agentId, {
    id: pending.agentId, workspaceId: pending.workspaceId!, status: "idle", provider: "codex", currentModeId: "default",
    metadata: { [BOT_ID_METADATA_KEY]: bot.id }, timeline: [],
  });
  await assert.rejects(restarted.commitDraft(input, paseo), /上限/);
  assert.equal(getOpenBotThreads((await store.read())[0]).length, BOT_MAX_OPEN_THREADS);
  await restarted.closeThread({ id: bot.id, agentId: threads[0].agentId }, paseo);
  await restarted.ensure(bot.id, paseo, true);
  const [current] = await store.read();
  assert.equal(getOpenBotThreads(current).length, BOT_MAX_OPEN_THREADS);
  assert.equal(current.draftReceipts![input.draftId].state, "ready");
  assert.equal(sent.length, 0);
  assert.equal((await restarted.commitDraft(input, paseo)).status, "sent");
  assert.equal(sent.length, 1);
});

test("a lost dedicated workspace response reuses the same workspace on retry", async (t) => {
  const { store, paseo, calls, onWorkspaceCreate, workspaces } = await fixture(t);
  const service = new BotService(store, { readSettings: async () => botsSettings.schema.parse({ projectMode: "per_bot" }) });
  const bot = await service.create({ ...draft, scope: { mode: "home_only", projectIds: [] } });
  const input = {
    id: bot.id, hostId: "test-host", provider: bot.runtime.provider, draftId: "draft-lost-workspace-reply", model: bot.runtime.model,
    submission: { kind: "attachment" } as const,
  };
  onWorkspaceCreate(async (_input, create) => {
    await create();
    throw new Error("workspace response lost");
  });
  await assert.rejects(service.commitDraft(input, paseo), /workspace response lost/);
  const result = await service.commitDraft(input, paseo);
  const [thread] = (await store.read())[0].threads;
  assert.equal(thread.agentId, result.agentId);
  assert.equal(workspaces.get(thread.workspaceId)?.metadata?.[BOT_ID_METADATA_KEY], bot.id);
  assert.equal(calls.workspaces, 1);
  assert.equal(calls.create, 1);
});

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
  const { store, paseo, workspaces, agents, calls, root } = await fixture(t);
  const service = new BotService(store, { readSettings: async () => botsSettings.schema.parse({ projectMode: "shared" }) });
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
  const { store, paseo, workspaces, projects, root } = await fixture(t);
  const service = new BotService(store, { readSettings: async () => botsSettings.schema.parse({ projectMode: "shared" }) });
  const first = await service.create(botDraftSchema.parse(homeDraft));
  const second = await service.create(botDraftSchema.parse(homeDraft));
  const [a, b] = await Promise.all([service.ensure(first.id, paseo), service.ensure(second.id, paseo)]);
  const entries = [
    { bot: first, workspace: workspaces.get(a.workspaceId)! },
    { bot: second, workspace: workspaces.get(b.workspaceId)! },
  ];
  assert.notEqual(a.workspaceId, b.workspaceId);
  assert.equal(projects.length, 2);
  const rootEntry = entries.find((entry) => !entry.workspace.source?.projectId);
  const childEntry = entries.find((entry) => Boolean(entry.workspace.source?.projectId));
  assert.ok(rootEntry && childEntry);
  assert.deepEqual(rootEntry.workspace.source, { kind: "directory", path: join(root, "bot-workspaces") });
  assert.deepEqual(childEntry.workspace.source, {
    kind: "directory", path: join(root, "bot-workspaces", childEntry.bot.id), projectId: rootEntry.workspace.projectId,
  });
  assert.equal(rootEntry.workspace.projectId, childEntry.workspace.projectId);
});

test("a configured project takes precedence over the root project", async (t) => {
  const { store, paseo, root, projects, workspaces } = await fixture(t);
  const workspaceRoot = join(await realpath(root), "custom", "bots");
  projects.push({ projectId: "automatic", projectRootPath: workspaceRoot });
  const service = new BotService(store, {
    readSettings: async () => botsSettings.schema.parse({ projectMode: "shared", workspaceRoot, projectId: "allowed" }),
  });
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
  const agent = { id: "existing", workspaceId: "original", provider: "other", currentModeId: "full-access", status: "running", metadata: {}, timeline: history };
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
  assert.equal((await service.chat({ id: target.id, hostId: "test-host", agentId: agent.id }, paseo)).status, "ready");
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
  assert.ok(watch);
  const result = watch({}, { paseo, signal: signal.signal, push: async (event) => {
    assert.equal(event.hostId, "test-host");
    events.push(event.bots.length);
    initial();
  } });
  assert.equal(result, undefined);
  await ready;
  await service.create(draft);
  assert.deepEqual(events, [0, 1]);
  signal.abort();
  await service.create(draft);
  assert.deepEqual(events, [0, 1]);
  await cleanup();
  assert.equal(removed, true);
});

test("Preview seeds valid Bots only on first startup and preserves subsequent edits", async t => {
  const { root, file, store, service } = await fixture(t);
  const script = await readFile(new URL("../../docker/preview-entrypoint.sh", import.meta.url), "utf8");
  // Run the entrypoint's data initialization without starting the daemon.
  const init = script.match(/node <<'EOF'\n([\s\S]*?)\nEOF\n/)?.[1];
  assert.ok(init);
  const run = (mode: string) => execFileSync(process.execPath, ["-"], {
    input: init, env: { PASEO_DIR: root, SETTINGS_DIR: root, DATA_DIR: root, PREVIEW_MODE: mode },
  });
  run("false");
  await assert.rejects(readFile(file), { code: "ENOENT" });
  run("true");
  const bots = await store.read();
  assert.equal(bots.length, 4);
  assert.equal(new Set(bots.map(bot => bot.pinned)).size, 2);
  assert.equal(new Set(bots.map(bot => bot.avatar.kind)).size, 3);
  await service.create(draft);
  const edited = await readFile(file, "utf8");
  run("true");
  assert.equal(await readFile(file, "utf8"), edited);
  await store.close();
});

test("Preview uses the real Bot store and enforces host checks", async (t) => {
  const { store, paseo } = await fixture(t);
  const originalMode = process.env.PREVIEW_MODE;
  t.after(() => {
    if (originalMode === undefined) delete process.env.PREVIEW_MODE;
    else process.env.PREVIEW_MODE = originalMode;
  });
  type Server = Parameters<typeof registerBots>[0];
  let watch!: (input: object, context: {
    paseo: Paseo; signal: AbortSignal; push(event: unknown): Promise<void>;
  }) => void;
  const rpcs = new Map<string, (input: unknown, context: { paseo: Paseo; signal: AbortSignal }) => Promise<unknown>>();
  const server = {
    addHook: () => () => {},
    handle: (contract: { name: string }, callback: typeof watch) => {
      if (contract.name === "bots.watch") watch = callback;
      else rpcs.set(contract.name, callback as unknown as NonNullable<ReturnType<typeof rpcs.get>>);
    },
  } as unknown as Server;
  let serverId = "preview-host";
  t.mock.method(paseo.hosts, "list", async () => {
    if (!serverId) throw new Error("Host lookup failed");
    return { self: { serverId } };
  });
  const snapshot = async () => {
    const controller = new AbortController();
    try {
      return await new Promise((resolve) => {
        assert.equal(watch({}, {
          paseo, signal: controller.signal, push: async (event) => { resolve(event); },
        }), undefined);
      });
    } finally {
      controller.abort();
    }
  };
  process.env.PREVIEW_MODE = "true";
  t.after(registerBots(server, store));
  const context = { paseo, signal: new AbortController().signal };
  assert.deepEqual(await snapshot(), { bots: [], hostId: serverId, error: null });
  const created = await rpcs.get("bots.create")!(draft, context);
  const expected = { bots: [created], hostId: serverId, error: null };
  assert.deepEqual(await snapshot(), expected);
  assert.deepEqual(await rpcs.get("bots.list")!({}, context), expected);
  await assert.rejects(rpcs.get("bots.thread.chat")!({ hostId: "wrong" }, context), /宿主/);
  serverId = "";
  assert.deepEqual(await snapshot(), { bots: [created], hostId: null, error: "无法获取 Bot 所属主机" });

  const controller = new AbortController();
  const events: unknown[] = [];
  watch({}, { paseo, signal: controller.signal, push: async (event) => { events.push(event); } });
  controller.abort();
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.deepEqual(events, []);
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
    paseo,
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
    const caller = Proxy.revocable(paseo, {});
    watch({}, { paseo: caller.proxy, signal: new AbortController().signal, push: (event) => {
      events.push({ hostId: event.hostId, error: event.error });
      resolve();
    } });
    caller.revoke();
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

async function turnFixture(t: TestContext, upstream = false) {
  const { store, service } = await fixture(t);
  const bot = await service.create(draft);
  let readTimeline = (): Promise<object> => Promise.resolve({ entries: [] });
  let onRefresh: (() => void) | undefined;
  let refreshCount = 0;
  let refetchCount = 0;
  const paseo = {
    agents: { ref: () => ({
      refresh: async () => {
        refreshCount += 1;
        onRefresh?.();
        return null;
      },
      timeline: { refetch: () => {
        refetchCount += 1;
        return readTimeline();
      } },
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
  const agent = upstream ? { id: "agent", labels: { "paseo-bots.bot": "demo" } }
    : { id: "agent", metadata: { [BOT_ID_METADATA_KEY]: bot.id } };
  const start = () => {
    const registration = registerBots(server, store);
    t.after(registration);
    return registration;
  };
  return {
    bot, store, start,
    counts: () => ({ refresh: refreshCount, refetch: refetchCount }),
    onRefresh: (cb: (() => void) | undefined) => { onRefresh = cb; },
    setTimeline: (read: () => Promise<object>) => { readTimeline = read; },
    fire: (name: "before" | "after", turnId: string) => {
      const hook = hooks.get(`agent.turn.${name}`);
      assert.ok(hook);
      return hook({ agent, turnId, outcome: { kind: "completed" } }, { paseo });
    },
  };
}

function turnPage(turnId: string, messageId: string, text = "[paseo-plus:bot-schedule]\nInspect") {
  return { entries: [{ turnId, item: { type: "user_message", messageId, text } }] };
}

test("a delayed turn-before lookup cannot restore a completed inspection or replace a newer turn", async (t) => {
  const { store, setTimeline, start, fire } = await turnFixture(t);
  const date = new Date().toISOString();
  await store.transaction((bots) => {
    bots[0].schedules.push({
      id: "schedule", name: "Check", enabled: true, kind: "interval", intervalMs: 60_000,
      prompt: "Inspect", skipIfBusy: true, missedPolicy: "skip", notifyOnResult: false,
      lastRunAt: null, nextRunAt: new Date(Date.now() + 60_000).toISOString(), lastStatus: null,
      lastError: null, updatedAt: date,
    });
  });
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

test("zero-schedule bots skip per-turn timeline refetch and agent refresh when auto-handoff is inactive", async (t) => {
  const { bot, store, start, fire, counts, onRefresh, setTimeline } = await turnFixture(t);
  const flushAsync = async () => {
    await store.read();
    await new Promise<void>((resolve) => setTimeout(resolve, 15));
  };
  await store.transaction((bots) => {
    bots[0].activeAgentId = "agent";
    bots[0].autonomy.autoHandoffMode = "prompt";
  });
  const registration = start();
  await fire("before", "manual-0");
  await fire("after", "manual-0");
  await flushAsync();
  assert.deepEqual(counts(), { refresh: 0, refetch: 0 });

  await fire("before", "manual-1");
  assert.equal(counts().refetch, 0);
  registration.bridge.autonomy.markAutomatedTurn("agent", { botId: bot.id, messageId: "mid-turn", kind: "schedule" });
  assert.equal(registration.isInspection("agent"), false);
  await fire("after", "manual-1");
  await flushAsync();
  assert.equal(counts().refresh, 0);
  registration.bridge.autonomy.clearAutomatedTurn("agent");

  const beforeDisabled = counts().refetch;
  const date = new Date().toISOString();
  await store.transaction((bots) => {
    bots[0].schedules.push({
      id: "disabled-schedule", name: "Disabled", enabled: false, kind: "interval", intervalMs: 60_000,
      prompt: "Inspect", skipIfBusy: true, missedPolicy: "skip", notifyOnResult: false,
      lastRunAt: null, nextRunAt: null, lastStatus: null, lastError: null, updatedAt: date,
    });
  });
  await fire("before", "manual-2");
  await fire("after", "manual-2");
  await flushAsync();
  assert.equal(counts().refetch, beforeDisabled);
  assert.equal(counts().refresh, 0);

  await store.transaction((bots) => {
    bots[0].autonomy.autoHandoffMode = "auto_when_idle";
  });
  const refreshed = new Promise<void>((resolve) => onRefresh(resolve));
  await fire("before", "manual-3");
  await fire("after", "manual-3");
  await refreshed;
  onRefresh(undefined);
  assert.equal(counts().refetch, beforeDisabled);
  assert.equal(counts().refresh, 1);

  setTimeline(async () => turnPage("sched-1", "sched-msg"));
  await store.transaction((bots) => {
    bots[0].schedules[0].enabled = true;
  });
  await fire("before", "sched-1");
  assert.equal(counts().refetch, beforeDisabled + 1);
  assert.equal(registration.isInspection("agent"), true);
  await fire("after", "sched-1");
  await flushAsync();
  assert.equal(counts().refresh, 1);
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
  const input = {
    draft: botDraftSchema.parse({ ...draft, scope: { mode: "all_projects", projectIds: [] } }),
    agentId: "missing-ws-agent", reloadNow: false,
  };
  await assert.rejects(service.adopt(input, paseo), /无法确认该会话所属工作区/);
  assert.deepEqual(agents.get(input.agentId)!.metadata, {});
  workspaces.set("missing-ws", { id: "missing-ws", projectId: "outside" });
  const allProjects = await service.adopt(input, paseo);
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

test("createThread creates multiple open threads and enforces BOT_MAX_OPEN_THREADS", async (t) => {
  const { service, paseo, agents, store } = await fixture(t);
  const bot = await service.create(draft);
  const first = await service.createThread({ id: bot.id, title: "需求 A" }, paseo);
  assert.equal(first.thread.title, "需求 A");
  assert.equal(first.thread.provider, "codex");
  assert.equal(first.thread.model, "gpt-5");
  assert.equal(first.thread.endedAt, null);
  assert.equal(agents.get(first.agentId)?.title, "Assistant · 需求 A");

  const ids = new Set([first.agentId]);
  for (let i = 1; i < BOT_MAX_OPEN_THREADS; i++) {
    const next = await service.createThread({ id: bot.id }, paseo);
    ids.add(next.agentId);
  }
  assert.equal(ids.size, BOT_MAX_OPEN_THREADS);
  const [saved] = await store.read();
  assert.equal(getOpenBotThreads(saved).length, BOT_MAX_OPEN_THREADS);

  await assert.rejects(
    service.createThread({ id: bot.id, title: "超限" }, paseo),
    { message: "此 Bot 已达到 12 个同时进行的话题上限，请先结束部分话题。" },
  );
});

test("ensure promotes sleeping fallback threads but adoption still requires a live agent", async t => {
  const h = await fixture(t);
  const { id } = await h.service.create(draft);
  const first = await h.service.createThread({ id }, h.paseo);
  const latest = await h.service.createThread({ id }, h.paseo);
  h.agents.get(first.agentId)!.status = "closed";
  h.agents.get(latest.agentId)!.archivedAt = new Date().toISOString();
  assert.equal((await h.service.ensure(id, h.paseo, true))?.agentId, first.agentId);
  await assert.rejects(h.service.adopt({ id, agentId: first.agentId, reloadNow: false }, h.paseo), /不可收编/);
});

test("selectThread resumes sleeping threads and rejects archived, ended, or out-of-scope threads", async (t) => {
  const { service, paseo, agents, workspaces, store } = await fixture(t);
  const bot = await service.create(draft);
  const a = await service.createThread({ id: bot.id, title: "A" }, paseo);
  const b = await service.createThread({ id: bot.id, title: "B" }, paseo);
  assert.equal((await store.read())[0].activeAgentId, b.agentId);

  agents.get(a.agentId)!.workspaceId = "different";
  await assert.rejects(service.selectThread({ id: bot.id, agentId: a.agentId }, paseo), /工作区已变化/);
  assert.equal((await store.read())[0].activeAgentId, b.agentId);
  agents.get(a.agentId)!.workspaceId = a.workspaceId;
  const selected = await service.selectThread({ id: bot.id, agentId: a.agentId }, paseo);
  assert.deepEqual(selected, { agentId: a.agentId, workspaceId: a.workspaceId });
  assert.equal((await store.read())[0].activeAgentId, a.agentId);
  agents.get(a.agentId)!.workspaceId = "different";
  await assert.rejects(service.ensure(bot.id, paseo, true), /工作区已变化/);
  agents.get(a.agentId)!.workspaceId = a.workspaceId;

  agents.get(b.agentId)!.archivedAt = new Date().toISOString();
  await assert.rejects(
    service.selectThread({ id: bot.id, agentId: b.agentId }, paseo),
    { message: "该话题已归档或不存在" },
  );
  const afterArchive = (await store.read())[0].threads.find((item) => item.agentId === b.agentId);
  assert.ok(afterArchive?.endedAt);

  await assert.rejects(
    service.selectThread({ id: bot.id, agentId: b.agentId }, paseo),
    { message: "话题不存在或已结束" },
  );

  agents.get(a.agentId)!.status = "closed";
  assert.deepEqual(await service.selectThread({ id: bot.id, agentId: a.agentId }, paseo), selected);
  assert.ok((await store.read())[0].threads.some(t => t.agentId === a.agentId && !t.endedAt));

  const c = await service.createThread({ id: bot.id, title: "C" }, paseo);
  workspaces.get("project-workspace")!.projectId = "outside";
  await assert.rejects(
    service.selectThread({ id: bot.id, agentId: c.agentId }, paseo),
    { message: "该会话所在项目不在当前 Bot 的允许范围内。" },
  );
});

test("closeThread rejects busy threads, promotes next open thread or null, and archives when requested", async (t) => {
  const { service, paseo, agents, store } = await fixture(t);
  const bot = await service.create(draft);
  const a = await service.createThread({ id: bot.id, title: "A" }, paseo);
  const b = await service.createThread({ id: bot.id, title: "B" }, paseo);

  agents.get(b.agentId)!.status = "running";
  await assert.rejects(
    service.closeThread({ id: bot.id, agentId: b.agentId }, paseo),
    { message: "当前话题正在运行或等待审批，请完成后再结束。" },
  );

  agents.get(b.agentId)!.status = "idle";
  const closedB = await service.closeThread({ id: bot.id, agentId: b.agentId, archive: true }, paseo);
  assert.deepEqual(closedB, { closed: true, activeAgentId: a.agentId, activeWorkspaceId: a.workspaceId });
  assert.ok(agents.get(b.agentId)?.archivedAt);
  assert.ok((await store.read())[0].threads.find((item) => item.agentId === b.agentId)?.endedAt);

  const closedBAgain = await service.closeThread({ id: bot.id, agentId: b.agentId }, paseo);
  assert.deepEqual(closedBAgain, { closed: false, activeAgentId: a.agentId, activeWorkspaceId: a.workspaceId });

  const closedA = await service.closeThread({ id: bot.id, agentId: a.agentId }, paseo);
  assert.deepEqual(closedA, { closed: true, activeAgentId: null, activeWorkspaceId: null });
  assert.equal(agents.get(a.agentId)?.archivedAt, undefined);
});

test("topic pins persist independently of bot pins and reject closed threads", async (t) => {
  const { service, paseo, store } = await fixture(t);
  const bot = await service.create(draft);
  const { agentId } = await service.createThread({ id: bot.id }, paseo);
  const input = { id: bot.id, agentId, pinned: true };
  await service.pinThread(input);
  const [saved] = await store.read();
  assert.equal(saved.threads[0].pinned, true);
  assert.equal(saved.pinned, bot.pinned);
  assert.equal((await service.pinThread({ ...input, pinned: false })).pinned, false);
  await service.closeThread({ id: bot.id, agentId }, paseo);
  await assert.rejects(service.pinThread(input), /已结束/);
});

test("renameThread updates and clears thread title", async (t) => {
  const { service, paseo } = await fixture(t);
  const bot = await service.create(draft);
  const thread = await service.createThread({ id: bot.id }, paseo);
  const renamed = await service.renameThread({ id: bot.id, agentId: thread.agentId, title: "  发布计划  " });
  assert.equal(renamed.title, "发布计划");
  const cleared = await service.renameThread({ id: bot.id, agentId: thread.agentId, title: "   " });
  assert.equal(cleared.title, undefined);
  await assert.rejects(
    service.renameThread({ id: bot.id, agentId: "missing", title: "X" }),
    { message: "话题不存在或已结束" },
  );
});

test("factory notifications follow successive automatic handoffs after reload without switching focus", async (t) => {
  const { service, store, file, root, agents, paseo } = await fixture(t);
  const bot = await service.create(draft);
  const origin = await service.createThread({ id: bot.id, title: "A" }, paseo);
  const focus = await service.createThread({ id: bot.id, title: "B" }, paseo);
  await store.transaction(([record]) => { record.autonomy.autoHandoffMode = "auto_when_idle"; });
  let target = origin.agentId;
  for (let i = 0; i < 2; i++) {
    Object.assign(agents.get(target)!, {
      lastUsage: { contextWindowUsedTokens: 90, contextWindowMaxTokens: 100 },
    });
    await service.autoHandoff(target, paseo);
    const [saved] = await store.read();
    assert.equal(saved.activeAgentId, focus.agentId);
    assert.equal(saved.activeWorkspaceId, focus.workspaceId);
    const next = getOpenBotThreads(saved).find(thread => thread.agentId !== focus.agentId);
    assert.ok(next);
    assert.notEqual(next.agentId, target);
    target = next.agentId;
  }
  const registration = registerBots({
    addHook: () => () => {}, handle: () => {},
  } as unknown as Parameters<typeof registerBots>[0], new BotStore(file, root));
  t.after(registration);
  const resolved = await registration.bridge.resolveTargetAgentForRun?.(bot.id, origin.agentId);
  assert.equal(resolved?.agentId, target);
});

function registerArchiveHook(t: TestContext, store: InstanceType<typeof BotStore>) {
  type Server = Parameters<typeof registerBots>[0];
  type ArchiveHook = (payload: { agent: { id: string; metadata: Record<string, unknown> } }, context: { paseo: Paseo }) => Promise<void>;
  const hooks = new Map<string, ArchiveHook>();
  const server = {
    addHook: (name: string, hook: ArchiveHook) => { hooks.set(name, hook); return () => hooks.delete(name); },
    handle: () => {},
  } as unknown as Server;
  const registration = registerBots(server, store);
  t.after(registration);
  const archiveHook = hooks.get("agent.archive.after");
  assert.ok(archiveHook);
  return { registration, archiveHook };
}

test("agent.archive.after marks matching thread ended and promotes next open thread", async (t) => {
  const { store, service, paseo } = await fixture(t);
  const { registration, archiveHook } = registerArchiveHook(t, store);
  const bot = await service.create(draft);
  assert.equal((await registration.bridge.resolveBotById?.(bot.id))?.id, bot.id);
  assert.equal(await registration.bridge.resolveBotById?.("missing-bot"), undefined);
  const a = await service.createThread({ id: bot.id, title: "A" }, paseo);
  const b = await service.createThread({ id: bot.id, title: "B" }, paseo);

  assert.equal((await registration.bridge.resolveBotForAgent(a.agentId))?.id, bot.id);
  assert.equal((await registration.bridge.resolveTargetAgentForRun?.(bot.id, a.agentId))?.agentId, a.agentId);

  await archiveHook({ agent: { id: b.agentId, metadata: { [BOT_ID_METADATA_KEY]: bot.id } } }, { paseo });

  const [saved] = await store.read();
  assert.ok(saved.threads.find((item) => item.agentId === b.agentId)?.endedAt);
  assert.equal(saved.activeAgentId, a.agentId);
  assert.equal((await registration.bridge.resolveTargetAgentForRun?.(bot.id, b.agentId))?.agentId, a.agentId);
});

test("agent.archive.after reclaims only unused dedicated workspaces outside the transaction", { timeout: 5000 }, async (t) => {
  const { store, service, paseo, agents, archivedWorkspaces, onWorkspaceArchive } = await fixture(t);
  const { archiveHook } = registerArchiveHook(t, store);
  const bot = await service.create(botDraftSchema.parse(homeDraft));
  const archive = async (id: string) => {
    await paseo.agents.ref(id).archive();
    await archiveHook({ agent: agents.get(id)! }, { paseo });
  };
  const last = await service.createThread({ id: bot.id }, paseo);
  let endedAtArchive = false;
  onWorkspaceArchive(async () => {
    endedAtArchive = await store.transaction(([saved]) => Boolean(saved.threads[0].endedAt));
  });
  await archive(last.agentId);
  assert.equal(endedAtArchive, true);
  assert.deepEqual(archivedWorkspaces, [last.workspaceId]);

  const shared = await service.createThread({ id: bot.id }, paseo);
  await store.transaction(([saved]) => {
    saved.threads.push({ agentId: "other-topic", workspaceId: shared.workspaceId, createdAt: saved.createdAt });
  });
  await archive(shared.agentId);
  const occupied = await service.createThread({ id: bot.id }, paseo);
  agents.set("ordinary", { id: "ordinary", workspaceId: occupied.workspaceId, status: "idle", metadata: {}, timeline: [] });
  await archive(occupied.agentId);
  assert.deepEqual(archivedWorkspaces, [last.workspaceId]);
});

test("ensure skips archived open threads and promotes a valid remaining thread before creating a new one", async (t) => {
  const { service, paseo, agents, store } = await fixture(t);
  const bot = await service.create(draft);
  const a = await service.createThread({ id: bot.id, title: "A" }, paseo);
  const b = await service.createThread({ id: bot.id, title: "B" }, paseo);

  agents.get(b.agentId)!.archivedAt = new Date().toISOString();
  const promoted = await service.ensure(bot.id, paseo);
  assert.equal(promoted.agentId, a.agentId);
  assert.ok((await store.read())[0].threads.find((item) => item.agentId === b.agentId)?.endedAt);

  agents.get(a.agentId)!.archivedAt = new Date().toISOString();
  await store.transaction((bots) => { bots[0].activeAgentId = null; });
  const fresh = await service.ensure(bot.id, paseo);
  assert.notEqual(fresh.agentId, a.agentId);
  assert.notEqual(fresh.agentId, b.agentId);
  assert.ok((await store.read())[0].threads.find((item) => item.agentId === a.agentId)?.endedAt);
});

test("per-Bot concurrency allows Bot B ensure and createThread while Bot A RPC is blocked", async (t) => {
  const { service, paseo, projects, root, onAgentCreate } = await fixture(t);
  projects.push({ projectId: "shared-bots", projectRootPath: join(root, "bot-workspaces") });
  const botA = await service.create(botDraftSchema.parse({ ...homeDraft, name: "Bot A" }));
  const botB = await service.create(botDraftSchema.parse({ ...homeDraft, name: "Bot B" }));

  let botAStarted!: () => void;
  let releaseBotA!: () => void;
  const started = new Promise<void>((resolve) => { botAStarted = resolve; });
  const blocker = new Promise<void>((resolve) => { releaseBotA = resolve; });
  onAgentCreate(async (input) => {
    if (input.metadata[BOT_ID_METADATA_KEY] === botA.id) {
      botAStarted();
      await blocker;
    }
  });

  const pendingA = service.ensure(botA.id, paseo);
  await started;

  let botADone = false;
  void pendingA.then(() => { botADone = true; });
  const ensuredB = await service.ensure(botB.id, paseo);
  const createdB = await service.createThread({ id: botB.id, title: "并行话题" }, paseo);
  assert.equal(botADone, false);
  assert.ok(ensuredB.agentId);
  assert.notEqual(createdB.agentId, ensuredB.agentId);

  releaseBotA();
  const ensuredA = await pendingA;
  assert.ok(ensuredA.agentId);
});

test("ensure does not resurrect a closed unarchived thread via deterministic ID", async (t) => {
  const { service, paseo, agents, store } = await fixture(t);
  const bot = await service.create(draft);
  const first = await service.ensure(bot.id, paseo);
  await service.closeThread({ id: bot.id, agentId: first.agentId }, paseo);
  assert.equal(agents.get(first.agentId)?.archivedAt, undefined);

  await assert.rejects(
    service.adopt({ id: bot.id, agentId: first.agentId, reloadNow: false }, paseo),
    { message: "该话题已结束，无法重新收编。" },
  );

  const second = await service.ensure(bot.id, paseo);
  assert.notEqual(second.agentId, first.agentId);
  const [saved] = await store.read();
  assert.ok(saved.threads.find((item) => item.agentId === first.agentId)?.endedAt);
  assert.equal(saved.activeAgentId, second.agentId);
});

test("BOT_MAX_OPEN_THREADS is enforced on adopt and ensure, while out-of-scope replacement stays within cap", async (t) => {
  const { service, paseo, agents, store } = await fixture(t);
  const bot = await service.create(draft);
  const created: Array<{ agentId: string }> = [];
  for (let i = 0; i < BOT_MAX_OPEN_THREADS; i++) {
    created.push(await service.createThread({ id: bot.id, title: `T${i}` }, paseo));
  }

  await store.transaction((bots) => { bots[0].activeAgentId = null; });
  agents.set("extra-adopt", { id: "extra-adopt", workspaceId: "project-workspace", status: "idle", metadata: {}, timeline: [] });
  await assert.rejects(
    service.adopt({ id: bot.id, agentId: "extra-adopt", reloadNow: false }, paseo),
    { message: "此 Bot 已达到 12 个同时进行的话题上限，请先结束部分话题。" },
  );

  await service.update({ id: bot.id, patch: { scope: { mode: "selected_projects", projectIds: ["other"] } } });
  await assert.rejects(
    service.ensure(bot.id, paseo),
    { message: "此 Bot 已达到 12 个同时进行的话题上限，请先结束部分话题。" },
  );

  await store.transaction((bots) => { bots[0].activeAgentId = created[0].agentId; });
  const replaced = await service.ensure(bot.id, paseo);
  assert.notEqual(replaced.agentId, created[0].agentId);
  const [saved] = await store.read();
  assert.ok(saved.threads.find((item) => item.agentId === created[0].agentId)?.endedAt);
  assert.equal(getOpenBotThreads(saved).length, BOT_MAX_OPEN_THREADS);
});

test("renameThread rejects ended threads", async (t) => {
  const { service, paseo } = await fixture(t);
  const bot = await service.create(draft);
  const thread = await service.createThread({ id: bot.id, title: "旧标题" }, paseo);
  await service.closeThread({ id: bot.id, agentId: thread.agentId }, paseo);
  await assert.rejects(
    service.renameThread({ id: bot.id, agentId: thread.agentId, title: "新标题" }),
    { message: "已结束的话题无法重命名" },
  );
});

test("rollback archive runs outside store.transaction without deadlocking", async (t) => {
  const { service, store, paseo, onAgentCreate, onAgentArchive } = await fixture(t);
  const bot = await service.create(draft);

  let inTransaction = 0;
  let archiveInTransaction: boolean | undefined;
  let nestedTxResult: string | undefined;
  let archivedId: string | undefined;
  const origTx = store.transaction.bind(store);
  store.transaction = (async (...args: Parameters<typeof store.transaction>) => {
    inTransaction++;
    try {
      return await origTx(...args);
    } finally {
      inTransaction--;
    }
  }) as typeof store.transaction;

  onAgentCreate(async () => {
    await service.delete(bot.id);
  });
  onAgentArchive(async (agentId) => {
    archivedId = agentId;
    archiveInTransaction = inTransaction > 0;
    nestedTxResult = await store.transaction(() => "no-deadlock");
  });

  await assert.rejects(
    service.createThread({ id: bot.id, title: "并发删除" }, paseo),
    { message: "Bot 已不存在" },
  );
  assert.ok(archivedId);
  assert.equal(archiveInTransaction, false);
  assert.equal(nestedTxResult, "no-deadlock");
});

test("per_bot mode creates separate projects at each Bot directory without occupying the root", async (t) => {
  const { store, paseo, workspaces, projects, root } = await fixture(t);
  const service = new BotService(store, {
    readSettings: async () => botsSettings.schema.parse({ projectMode: "per_bot" }),
  });
  const botA = await service.create(botDraftSchema.parse({ ...homeDraft, name: "Bot A" }));
  const botB = await service.create(botDraftSchema.parse({ ...homeDraft, name: "Bot B" }));
  const [a, b] = await Promise.all([service.ensure(botA.id, paseo), service.ensure(botB.id, paseo)]);
  const wsA = workspaces.get(a.workspaceId)!;
  const wsB = workspaces.get(b.workspaceId)!;
  assert.notEqual(wsA.projectId, wsB.projectId);
  assert.deepEqual(wsA.source, { kind: "directory", path: join(root, "bot-workspaces", botA.id) });
  assert.deepEqual(wsB.source, { kind: "directory", path: join(root, "bot-workspaces", botB.id) });
  assert.equal(projects.some((project) => project.projectRootPath === join(root, "bot-workspaces")), false);
  assert.equal(projects.length, 3);
});

test("shared mode createThread creates per-topic workspaces across Bots under a single shared project", async (t) => {
  const { service, paseo, workspaces, projects, root } = await fixture(t);
  const botA = await service.create(botDraftSchema.parse({ ...homeDraft, name: "Bot A" }));
  const botB = await service.create(botDraftSchema.parse({ ...homeDraft, name: "Bot B" }));

  const [tA1, tB1] = await Promise.all([
    service.createThread({ id: botA.id, title: "话题 A1" }, paseo),
    service.createThread({ id: botB.id, title: "话题 B1" }, paseo),
  ]);
  const tA2 = await service.createThread({ id: botA.id }, paseo);

  assert.equal(projects.length, 2);
  const sharedProject = projects.find((entry) => entry.projectRootPath === join(root, "bot-workspaces"));
  assert.ok(sharedProject);

  const wsA1 = workspaces.get(tA1.workspaceId)!;
  const wsB1 = workspaces.get(tB1.workspaceId)!;
  const wsA2 = workspaces.get(tA2.workspaceId)!;
  assert.notEqual(wsA1.id, wsB1.id);
  assert.notEqual(wsA1.id, wsA2.id);
  assert.equal(wsA1.projectId, sharedProject.projectId);
  assert.equal(wsB1.projectId, sharedProject.projectId);
  assert.equal(wsA2.projectId, sharedProject.projectId);
  assert.equal(wsA1.title, "话题 A1");
  assert.equal(wsB1.title, "话题 B1");
  assert.equal(wsA2.title, "话题 2");
  assert.equal(typeof wsA1.metadata?.[BOT_TOPIC_WORKSPACE_METADATA_KEY], "string");
  assert.equal(typeof wsB1.metadata?.[BOT_TOPIC_WORKSPACE_METADATA_KEY], "string");
  assert.equal(typeof wsA2.metadata?.[BOT_TOPIC_WORKSPACE_METADATA_KEY], "string");
  assert.deepEqual(wsA2.source, {
    kind: "directory",
    path: join(root, "bot-workspaces", botA.id),
    projectId: sharedProject.projectId,
  });
});

test("per_bot createThread creates separate topic workspaces under the Bot project and rolls back outside store.transaction", async (t) => {
  const {
    store, paseo, workspaces, projects, root, archivedWorkspaces,
    onBeforeAgentCreate, onAgentCreate, onAgentArchive, onWorkspaceArchive,
  } = await fixture(t);
  const service = new BotService(store, {
    readSettings: async () => botsSettings.schema.parse({ projectMode: "per_bot" }),
  });
  const bot = await service.create(botDraftSchema.parse(homeDraft));
  const botDir = join(root, "bot-workspaces", bot.id);

  const t1 = await service.createThread({ id: bot.id, title: "需求评审" }, paseo);
  const t2 = await service.createThread({ id: bot.id }, paseo);
  assert.notEqual(t1.workspaceId, t2.workspaceId);
  assert.match(t1.workspaceId, /^wks_[a-f0-9]{16}$/);
  assert.match(t2.workspaceId, /^wks_[a-f0-9]{16}$/);
  const ws1 = workspaces.get(t1.workspaceId)!;
  const ws2 = workspaces.get(t2.workspaceId)!;
  assert.equal(ws1.projectId, ws2.projectId);
  assert.equal(ws1.title, "需求评审");
  assert.equal(ws2.title, "话题 2");
  assert.equal(typeof ws1.metadata?.[BOT_TOPIC_WORKSPACE_METADATA_KEY], "string");
  assert.equal(typeof ws2.metadata?.[BOT_TOPIC_WORKSPACE_METADATA_KEY], "string");
  assert.notEqual(ws1.metadata?.[BOT_TOPIC_WORKSPACE_METADATA_KEY], ws2.metadata?.[BOT_TOPIC_WORKSPACE_METADATA_KEY]);
  assert.deepEqual(ws1.source, { kind: "directory", path: botDir });
  assert.deepEqual(ws2.source, { kind: "directory", path: botDir, projectId: ws1.projectId });

  projects.splice(1);
  const t3 = await service.createThread({ id: bot.id, title: "缓存未刷新" }, paseo);
  const ws3 = workspaces.get(t3.workspaceId)!;
  assert.equal(ws3.projectId, ws1.projectId);
  assert.deepEqual(ws3.source, { kind: "directory", path: botDir, projectId: ws1.projectId });

  let inTransaction = 0;
  const workspaceArchiveInTx: boolean[] = [];
  const origTx = store.transaction.bind(store);
  store.transaction = (async (...args: Parameters<typeof store.transaction>) => {
    inTransaction++;
    try {
      return await origTx(...args);
    } finally {
      inTransaction--;
    }
  }) as typeof store.transaction;
  onWorkspaceArchive(async () => {
    workspaceArchiveInTx.push(inTransaction > 0);
  });

  const beforeFailCount = workspaces.size;
  onBeforeAgentCreate(async () => {
    throw new Error("agent create failed");
  });
  await assert.rejects(
    service.createThread({ id: bot.id, title: "创建失败" }, paseo),
    { message: "agent create failed" },
  );
  onBeforeAgentCreate();
  assert.equal(workspaces.size, beforeFailCount + 1);
  assert.equal(archivedWorkspaces.length, 1);
  assert.deepEqual(workspaceArchiveInTx, [false]);

  let archivedAgentInTx: boolean | undefined;
  onAgentCreate(async () => {
    await service.delete(bot.id);
  });
  onAgentArchive(async () => {
    archivedAgentInTx = inTransaction > 0;
  });
  await assert.rejects(
    service.createThread({ id: bot.id, title: "提交失败" }, paseo),
    { message: "Bot 已不存在" },
  );
  assert.equal(archivedWorkspaces.length, 2);
  assert.equal(archivedAgentInTx, false);
  assert.deepEqual(workspaceArchiveInTx, [false, false]);
});

test("closeThread with archive archives a dedicated topic workspace outside store.transaction only when unshared", async (t) => {
  const { service, store, paseo, workspaces, agents, archivedWorkspaces, onWorkspaceArchive } = await fixture(t);
  const bot = await service.create(botDraftSchema.parse(homeDraft));
  const t1 = await service.createThread({ id: bot.id, title: "T1" }, paseo);
  const t2 = await service.createThread({ id: bot.id, title: "T2" }, paseo);

  await store.transaction((bots) => {
    bots[0].threads.push({
      agentId: "shared-open-agent",
      workspaceId: t2.workspaceId,
      createdAt: new Date().toISOString(),
      endedAt: null,
    });
  });

  let inTransaction = 0;
  let archiveInTx: boolean | undefined;
  const origTx = store.transaction.bind(store);
  store.transaction = (async (...args: Parameters<typeof store.transaction>) => {
    inTransaction++;
    try {
      return await origTx(...args);
    } finally {
      inTransaction--;
    }
  }) as typeof store.transaction;
  onWorkspaceArchive(async () => {
    archiveInTx = inTransaction > 0;
    const nested = await store.transaction(() => "ok");
    assert.equal(nested, "ok");
  });

  await service.closeThread({ id: bot.id, agentId: t2.agentId, archive: true }, paseo);
  assert.deepEqual(archivedWorkspaces, []);

  await service.closeThread({ id: bot.id, agentId: t1.agentId, archive: true }, paseo);
  assert.deepEqual(archivedWorkspaces, [t1.workspaceId]);
  assert.equal(archiveInTx, false);
  assert.equal(workspaces.get(t2.workspaceId)?.archivingAt, undefined);

  const legacyId = `wks_${createHash("sha256").update(JSON.stringify(["bot-home", bot.id])).digest("hex").slice(0, 16)}`;
  workspaces.set(legacyId, { id: legacyId, projectId: "legacy", metadata: { [BOT_ID_METADATA_KEY]: bot.id } });
  agents.set("legacy-agent", { id: "legacy-agent", workspaceId: legacyId, status: "idle", metadata: { [BOT_ID_METADATA_KEY]: bot.id }, timeline: [] });
  await store.transaction((bots) => {
    bots[0].threads.push({ agentId: "legacy-agent", workspaceId: legacyId, createdAt: new Date().toISOString(), endedAt: null });
  });
  await service.closeThread({ id: bot.id, agentId: "legacy-agent", archive: true }, paseo);
  assert.deepEqual(archivedWorkspaces, [t1.workspaceId]);
});

test("settings.projectId is ignored in per_bot mode and honored in shared mode", async (t) => {
  const { store, paseo, workspaces, root } = await fixture(t);
  const perBotService = new BotService(store, {
    readSettings: async () => botsSettings.schema.parse({ projectMode: "per_bot", projectId: "allowed" }),
  });
  const sharedService = new BotService(store, {
    readSettings: async () => botsSettings.schema.parse({ projectMode: "shared", projectId: "allowed" }),
  });
  const botPer = await perBotService.create(botDraftSchema.parse({ ...homeDraft, name: "Per" }));
  const botShared = await sharedService.create(botDraftSchema.parse({ ...homeDraft, name: "Shared" }));

  const openedPer = await perBotService.ensure(botPer.id, paseo);
  const openedShared = await sharedService.ensure(botShared.id, paseo);
  assert.deepEqual(workspaces.get(openedPer.workspaceId)?.source, {
    kind: "directory", path: join(root, "bot-workspaces", botPer.id),
  });
  assert.notEqual(workspaces.get(openedPer.workspaceId)?.projectId, "allowed");
  assert.deepEqual(workspaces.get(openedShared.workspaceId)?.source, {
    kind: "directory", path: join(root, "bot-workspaces", botShared.id), projectId: "allowed",
  });
});

test("existing activeWorkspaceId is reused before reading placement settings", async (t) => {
  const { store, paseo, workspaces, calls } = await fixture(t);
  const service = new BotService(store, { readSettings: async () => { throw new Error("unexpected settings read"); } });
  const bot = await service.create(botDraftSchema.parse(homeDraft));
  workspaces.set("existing-active-ws", {
    id: "existing-active-ws", projectId: "legacy", metadata: { [BOT_ID_METADATA_KEY]: bot.id },
  });
  await store.transaction((bots) => {
    bots[0].activeWorkspaceId = "existing-active-ws";
  });
  assert.equal((await service.ensure(bot.id, paseo)).workspaceId, "existing-active-ws");
  assert.equal(calls.workspaces, 0);
});

test("closeThread with archive preserves non-topic, cross-bot referenced, agent-occupied, and unverifiable workspaces", async (t) => {
  const { service, store, paseo, workspaces, agents, archivedWorkspaces, failAgentsList } = await fixture(t);
  const botA = await service.create(botDraftSchema.parse({ ...homeDraft, name: "Bot A" }));
  const botB = await service.create(botDraftSchema.parse({ ...homeDraft, name: "Bot B" }));

  const homeEnsured = await service.ensure(botA.id, paseo);
  assert.equal(workspaces.get(homeEnsured.workspaceId)?.metadata?.[BOT_TOPIC_WORKSPACE_METADATA_KEY], undefined);
  await service.closeThread({ id: botA.id, agentId: homeEnsured.agentId, archive: true }, paseo);
  assert.deepEqual(archivedWorkspaces, []);

  const sharedService = new BotService(store, {
    readSettings: async () => botsSettings.schema.parse({ projectMode: "shared" }),
  });
  const sharedBot = await sharedService.create(botDraftSchema.parse({ ...homeDraft, name: "Shared" }));
  const sharedThread = await sharedService.createThread({ id: sharedBot.id, title: "S1" }, paseo);
  assert.equal(typeof workspaces.get(sharedThread.workspaceId)?.metadata?.[BOT_TOPIC_WORKSPACE_METADATA_KEY], "string");
  await sharedService.closeThread({ id: sharedBot.id, agentId: sharedThread.agentId, archive: true }, paseo);
  assert.deepEqual(archivedWorkspaces, [sharedThread.workspaceId]);
  archivedWorkspaces.length = 0;

  const topicForDefault = await service.createThread({ id: botA.id, title: "Default Ref" }, paseo);
  await service.update({ id: botB.id, patch: { scope: { mode: "all_projects", projectIds: [], defaultWorkspaceId: topicForDefault.workspaceId } } });
  await service.closeThread({ id: botA.id, agentId: topicForDefault.agentId, archive: true }, paseo);
  assert.deepEqual(archivedWorkspaces, []);

  const topicForOtherBot = await service.createThread({ id: botA.id, title: "Other Bot Thread" }, paseo);
  await store.transaction((bots) => {
    const other = bots.find((entry) => entry.id === botB.id)!;
    other.threads.push({ agentId: "other-open", workspaceId: topicForOtherBot.workspaceId, createdAt: new Date().toISOString(), endedAt: null });
  });
  await service.closeThread({ id: botA.id, agentId: topicForOtherBot.agentId, archive: true }, paseo);
  assert.deepEqual(archivedWorkspaces, []);

  const topicWithOrdinaryAgent = await service.createThread({ id: botA.id, title: "Occupied" }, paseo);
  agents.set("ordinary-agent", {
    id: "ordinary-agent", workspaceId: topicWithOrdinaryAgent.workspaceId, status: "idle", metadata: {}, timeline: [],
  });
  await service.closeThread({ id: botA.id, agentId: topicWithOrdinaryAgent.agentId, archive: true }, paseo);
  assert.deepEqual(archivedWorkspaces, []);

  const topicWithListError = await service.createThread({ id: botA.id, title: "Unverifiable" }, paseo);
  failAgentsList(new Error("host list failed"));
  await service.closeThread({ id: botA.id, agentId: topicWithListError.agentId, archive: true }, paseo);
  failAgentsList();
  assert.deepEqual(archivedWorkspaces, []);
});

test("createThread cleans up orphan workspace on workspaces.create timeout or mismatch without touching foreign workspaces", async (t) => {
  const { service, store, paseo, workspaces, archivedWorkspaces, onWorkspaceCreate, onWorkspaceArchive } = await fixture(t);
  const bot = await service.create(botDraftSchema.parse(homeDraft));

  let inTransaction = 0;
  const archiveInTx: boolean[] = [];
  const origTx = store.transaction.bind(store);
  store.transaction = (async (...args: Parameters<typeof store.transaction>) => {
    inTransaction++;
    try {
      return await origTx(...args);
    } finally {
      inTransaction--;
    }
  }) as typeof store.transaction;
  onWorkspaceArchive(async () => {
    archiveInTx.push(inTransaction > 0);
  });

  let timedOutId = "";
  onWorkspaceCreate(async (input, defaultCreate) => {
    timedOutId = input.workspaceId;
    await defaultCreate();
    throw new Error("request timeout");
  });
  await assert.rejects(service.createThread({ id: bot.id, title: "Timeout" }, paseo), { message: "request timeout" });
  assert.deepEqual(archivedWorkspaces, [timedOutId]);
  assert.deepEqual(archiveInTx, [false]);

  onWorkspaceCreate(async (input) => {
    workspaces.set(input.workspaceId, {
      id: input.workspaceId,
      projectId: "foreign-project",
      metadata: { [BOT_ID_METADATA_KEY]: bot.id, [BOT_TOPIC_WORKSPACE_METADATA_KEY]: "older-token" },
    });
    throw new Error("workspace_request_key_conflict");
  });
  await assert.rejects(service.createThread({ id: bot.id, title: "Conflict" }, paseo), { message: "workspace_request_key_conflict" });
  assert.deepEqual(archivedWorkspaces, [timedOutId]);

  let mismatchedId = "";
  onWorkspaceCreate(async (input, defaultCreate) => {
    mismatchedId = input.workspaceId;
    await defaultCreate();
    return { id: "wks_different", metadata: input.metadata, projectId: "wrong-project" };
  });
  await assert.rejects(service.createThread({ id: bot.id, title: "Mismatch" }, paseo), { message: "无法确认 Bot 专属工作区" });
  assert.deepEqual(archivedWorkspaces, [timedOutId, mismatchedId]);
  assert.deepEqual(archiveInTx, [false, false]);
  onWorkspaceCreate();
});

test("project path matching normalizes trailing slashes, rejects mismatched activeWorkspace root, and supports per_bot/shared switching", async (t) => {
  const { store, paseo, workspaces, projects, root } = await fixture(t);
  let projectMode: "per_bot" | "shared" = "per_bot";
  const service = new BotService(store, {
    readSettings: async () => botsSettings.schema.parse({ projectMode }),
  });
  const bot = await service.create(botDraftSchema.parse(homeDraft));
  const botDir = join(root, "bot-workspaces", bot.id);

  projects.push({ projectId: "proj-with-slash", projectRootPath: `${botDir}/` });
  const t1 = await service.createThread({ id: bot.id, title: "Slash Match" }, paseo);
  assert.equal(workspaces.get(t1.workspaceId)?.projectId, "proj-with-slash");

  projectMode = "shared";
  const t2 = await service.createThread({ id: bot.id, title: "Shared Dedicated Topic" }, paseo);
  assert.notEqual(t2.workspaceId, t1.workspaceId);
  const sharedProjectId = workspaces.get(t2.workspaceId)!.projectId;
  assert.equal(projects.find((entry) => entry.projectId === sharedProjectId)?.projectRootPath, join(root, "bot-workspaces"));

  const bot2 = await service.create(botDraftSchema.parse({ ...homeDraft, name: "Switcher" }));
  const sharedFirst = await service.ensure(bot2.id, paseo);
  assert.equal(workspaces.get(sharedFirst.workspaceId)!.projectId, sharedProjectId);
  assert.equal(workspaces.get(sharedFirst.workspaceId)!.workspaceDirectory, join(root, "bot-workspaces", bot2.id));

  projectMode = "per_bot";
  const perBotTopic = await service.createThread({ id: bot2.id, title: "Dedicated After Shared" }, paseo);
  const perBotWs = workspaces.get(perBotTopic.workspaceId)!;
  assert.notEqual(perBotWs.id, sharedFirst.workspaceId);
  assert.notEqual(perBotWs.projectId, sharedProjectId);
  assert.equal(perBotWs.projectRootPath, join(root, "bot-workspaces", bot2.id));

  projectMode = "shared";
  const backToShared = await service.createThread({ id: bot2.id, title: "Back Shared" }, paseo);
  assert.notEqual(backToShared.workspaceId, perBotTopic.workspaceId);
  assert.equal(workspaces.get(backToShared.workspaceId)?.projectId, sharedProjectId);
  assert.equal(workspaces.get(backToShared.workspaceId)?.workspaceDirectory, join(root, "bot-workspaces", bot2.id));
});

test("rollback archive preserves workspace if another Bot claims defaultWorkspaceId during agents.list or store.read fails", async (t) => {
  const {
    service, store, paseo, archivedWorkspaces, onBeforeAgentCreate, onAgentsList,
  } = await fixture(t);
  const botA = await service.create(botDraftSchema.parse({ ...homeDraft, name: "Bot A" }));
  const botB = await service.create(botDraftSchema.parse({ ...homeDraft, name: "Bot B" }));

  let createdWsId = "";
  const origCreate = paseo.workspaces.create;
  paseo.workspaces.create = async (input) => {
    createdWsId = input.workspaceId ?? "";
    return origCreate(input);
  };

  onBeforeAgentCreate(async () => {
    throw new Error("create agent boom");
  });
  let claimed = false;
  onAgentsList(async () => {
    if (!claimed && createdWsId) {
      claimed = true;
      await service.update({
        id: botB.id,
        patch: { scope: { mode: "all_projects", projectIds: [], defaultWorkspaceId: createdWsId } },
      });
    }
  });
  await assert.rejects(
    service.createThread({ id: botA.id, title: "Claimed Mid-Rollback" }, paseo),
    { message: "create agent boom" },
  );
  assert.equal(claimed, true);
  assert.deepEqual(archivedWorkspaces, []);

  onAgentsList();
  const origRead = store.read.bind(store);
  onAgentsList(async () => {
    store.read = async () => { throw new Error("store read failed"); };
  });
  await assert.rejects(
    service.createThread({ id: botA.id, title: "Store Read Fails" }, paseo),
    { message: "create agent boom" },
  );
  store.read = origRead;
  assert.deepEqual(archivedWorkspaces, []);
});

test("createTopicWorkspace and per_bot ensureHomeInSource fail when refresh cannot confirm projectRootPath after retry", async (t) => {
  const { store, paseo, workspaces, projects, calls, archivedWorkspaces, onWorkspaceCreate } = await fixture(t);
  const service = new BotService(store, {
    readSettings: async () => botsSettings.schema.parse({ projectMode: "per_bot" }),
  });
  const bot = await service.create(botDraftSchema.parse(homeDraft));

  let vanishId = "";
  onWorkspaceCreate(async (input, defaultCreate) => {
    vanishId = input.workspaceId;
    const ws = await defaultCreate();
    workspaces.delete(input.workspaceId);
    return ws;
  });
  await assert.rejects(
    service.createThread({ id: bot.id, title: "Vanished" }, paseo),
    { message: "无法确认 Bot 专属项目" },
  );
  assert.ok(vanishId);
  assert.deepEqual(archivedWorkspaces, []);

  const bot2 = await service.create(botDraftSchema.parse({ ...homeDraft, name: "Home Mismatch" }));
  const projectCountBefore = projects.length;
  onWorkspaceCreate(async (input, defaultCreate) => {
    const ws = await defaultCreate();
    workspaces.get(input.workspaceId)!.projectRootPath = "/wrong/root";
    return ws;
  });
  await assert.rejects(
    service.ensure(bot2.id, paseo),
    { message: "无法确认 Bot 专属项目" },
  );
  onWorkspaceCreate();
  projects.splice(projectCountBefore);
  const workspaceCallsBeforeRetry = calls.workspaces;
  await assert.rejects(
    service.ensure(bot2.id, paseo),
    { message: "无法确认 Bot 专属项目" },
  );
  assert.equal(calls.workspaces, workspaceCallsBeforeRetry);
});

test("provider probes share positive cache and in-flight work, expire, and retry misses and errors", async (t) => {
  const { ensureProviderConfigured } = await import("./provider");
  const first = mockBotHost();
  const second = mockBotHost();
  let time = 1000;
  t.mock.method(Date, "now", () => time);
  let probes = 0;
  first.setProvidersSnapshot(async () => {
    probes++;
    if (probes === 3) throw new Error("offline");
    return { entries: [{ provider: "codex", status: "ready" }, ...(probes === 1 ? [] : [
      { provider: "claude", status: "ready" as const },
    ])] };
  });
  await Promise.all([
    ensureProviderConfigured(first.paseo, "codex/gpt-5"),
    ensureProviderConfigured(first.paseo, "codex"),
  ]);
  await ensureProviderConfigured(first.paseo, "codex");
  assert.equal(probes, 1);
  await assert.rejects(ensureProviderConfigured(second.paseo, "claude"), /尚未配置/);
  await ensureProviderConfigured(first.paseo, "claude");
  assert.equal(probes, 2);
  time += 60_001;
  await ensureProviderConfigured(first.paseo, "claude");
  await ensureProviderConfigured(first.paseo, "claude");
  assert.equal(probes, 4);
});

test("createThread refreshes default and dedicated workspaces once before and once after creation", async (t) => {
  const { service, paseo } = await fixture(t);
  const ref = paseo.workspaces.ref.bind(paseo.workspaces);
  const refreshes = new Map<string, number>();
  paseo.workspaces.ref = (id) => {
    const handle = ref(id);
    const refresh = handle.refresh.bind(handle);
    handle.refresh = async () => {
      const key = typeof id === "string" ? id : id.id;
      refreshes.set(key, (refreshes.get(key) ?? 0) + 1);
      return refresh();
    };
    return handle;
  };
  const defaultBot = await service.create(draft);
  const defaultThread = await service.createThread({ id: defaultBot.id }, paseo);
  assert.equal(refreshes.get(defaultThread.workspaceId), 2);
  const dedicatedBot = await service.create(botDraftSchema.parse(homeDraft));
  const dedicatedThread = await service.createThread({ id: dedicatedBot.id }, paseo);
  assert.equal(refreshes.get(dedicatedThread.workspaceId), 2);
});

test("adopt leaves other Bots free during metadata RPC and rolls back on conflict", { timeout: 5000 }, async (t) => {
  const { service, paseo, agents, store } = await fixture(t);
  const bot = await service.create(draft);
  const other = await service.create(draft);
  const agentId = "adopt-concurrent";
  agents.set(agentId, { id: agentId, workspaceId: "project-workspace", status: "idle", metadata: {}, timeline: [] });
  let enter!: () => void;
  let release!: () => void;
  const entered = new Promise<void>((resolve) => { enter = resolve; });
  const released = new Promise<void>((resolve) => { release = resolve; });
  const ref = paseo.agents.ref.bind(paseo.agents);
  paseo.agents.ref = (id) => {
    const handle = ref(id);
    const setMetadata = handle.setMetadata.bind(handle);
    handle.setMetadata = async (patch) => {
      await setMetadata(patch);
      if (id === agentId && patch[BOT_ID_METADATA_KEY] === bot.id) {
        enter();
        await released;
      }
    };
    return handle;
  };
  const adopted = service.adopt({ id: bot.id, agentId, reloadNow: false }, paseo);
  const rejected = assert.rejects(adopted, /Bot 状态已变更/);
  await entered;
  try {
    const thread = await service.createThread({ id: other.id }, paseo);
    await service.selectThread({ id: other.id, agentId: thread.agentId }, paseo);
    assert.equal((await service.list()).bots.length, 2);
    await service.update({ id: bot.id, patch: { name: "Changed" } });
  } finally {
    release();
  }
  await rejected;
  assert.equal(agents.get(agentId)?.metadata[BOT_ID_METADATA_KEY], undefined);
  assert.equal((await store.read()).find(({ id }) => id === bot.id)?.name, "Changed");
});

test("chat never follows a promoted thread, and rejects changed ownership, pending approvals and excluded sessions", async t => {
  const { service, paseo, agents, sent } = await fixture(t);
  const bot = await service.create(draft);
  const other = await service.createThread({ id: bot.id }, paseo);
  const target = await service.createThread({ id: bot.id }, paseo);
  const agent = agents.get(target.agentId)!;
  Object.assign(agent, { currentModeId: "default", provider: "codex" });
  const input = { hostId: "test-host", id: bot.id, agentId: target.agentId, submission: { requestId: "request-target-a", text: "A only" } };
  assert.equal((await service.chat({ ...input, submission: undefined }, paseo)).status, "ready");
  const original = { ...agent };
  for (const change of [
    { background: true }, { parentAgentId: "parent" },
    { metadata: { [BOT_ID_METADATA_KEY]: "different" } }, { workspaceId: "original" }, { pendingPermissions: [{}] },
  ]) {
    agents.set(agent.id, { ...original, ...change });
    const read = service.chat({ ...input, submission: undefined }, paseo);
    if (change.pendingPermissions) assert.equal((await read).status, "ready");
    else await assert.rejects(read);
    await assert.rejects(service.chat(input, paseo));
  }
  agents.set(agent.id, { ...original, archivedAt: new Date().toISOString() });
  assert.equal((await service.ensure(bot.id, paseo, true))?.agentId, other.agentId);
  await assert.rejects(service.chat(input, paseo), /已结束/);
  assert.deepEqual(sent, []);
});

test("chat rechecks current scope and deletion after async workspace lookup", async t => {
  for (const remove of [true, false]) {
    const { service, paseo, agents } = await fixture(t);
    const bot = await service.create(draft);
    const { agentId } = await service.createThread({ id: bot.id }, paseo);
    Object.assign(agents.get(agentId)!, { currentModeId: "default" });
    const original = paseo.workspaces.ref.bind(paseo.workspaces);
    const wrapped = { ...paseo, workspaces: { ...paseo.workspaces, ref: (id: string) => ({
      async refresh() {
        const workspace = await original(id).refresh();
        if (remove) await service.delete(bot.id);
        else await service.update({ id: bot.id, patch: { scope: { ...bot.scope, projectIds: ["denied"] } } });
        return { ...workspace, metadata: {} };
      },
    }) } } as unknown as Paseo;
    await assert.rejects(service.chat({ id: bot.id, hostId: "test-host", agentId,
      submission: { requestId: "request-race", text: "stop" } }, wrapped), remove ? /不存在/ : /允许范围/);
  }
});

test("chat serializes a double send, queues during a run and checks ambiguous receipts without repeating delivery", async t => {
  const { service, paseo, agents, sent, onSend } = await fixture(t);
  const bot = await service.create(draft);
  const { agentId } = await service.createThread({ id: bot.id }, paseo);
  Object.assign(agents.get(agentId)!, { currentModeId: "default", status: "running" });
  const input = { id: bot.id, hostId: "test-host", agentId, submission: { requestId: "request-repeat", text: "  original  " } };
  const handle = paseo.agents.ref(agentId);
  const send = t.mock.method(handle, "send");
  t.mock.method(paseo.agents, "ref", () => handle);
  const results = await Promise.all([service.chat(input, paseo), service.chat(input, paseo)]);
  assert.deepEqual(results.map(result => result.status), ["sent", "sent"]);
  assert.equal(send.mock.calls[0].arguments[1]?.activeTurnBehavior, "queue");
  assert.equal(sent.length, 1);
  assert.equal(sent[0].text, input.submission.text);
  await assert.rejects(service.chat({ ...input, submission: { ...input.submission, text: "different" } }, paseo), /已使用/);
  onSend(async () => { throw new Error("timeout"); });
  input.submission.requestId = "request-timeout";
  assert.equal((await service.chat(input, paseo)).status, "uncertain");
  assert.equal((await service.chat(input, paseo)).status, "uncertain");
  const messageId = send.mock.calls[1].arguments[1]?.messageId;
  assert.ok(messageId && messageId !== sent[0].messageId);
  sent.push({ agentId, text: input.submission.text, messageId });
  assert.equal((await service.chat({ ...input, submission: { ...input.submission, checkOnly: true } }, paseo)).status, "sent");
  assert.equal(send.mock.callCount(), 2);
  input.submission.requestId = "request-client-only";
  assert.equal((await service.chat(input, paseo)).status, "uncertain");
  const clientMessageId = send.mock.calls[2].arguments[1]?.messageId;
  assert.ok(clientMessageId);
  const lookup = t.mock.method(handle.timeline, "refetch", async () => ({
    entries: [{ item: { type: "user_message", messageId: "provider-id", clientMessageId } }],
  }));
  assert.equal((await service.chat({ ...input, submission: { ...input.submission, checkOnly: true } }, paseo)).status, "sent");
  assert.equal(lookup.mock.calls[0].arguments[0]?.projection, "canonical");
  assert.equal(send.mock.callCount(), 3);
});

const backgroundDraft = { ...draft, chatWorkspace: "background" as const,
  runtime: { provider: "codex", model: "demo" }, scope: { mode: "home_only" as const, projectIds: [] } };

test("background homes share only within one host, Bot and scope and survive restart, handoff and archive", async t => {
  const h = await fixture(t);
  const bot = await h.service.create(backgroundDraft);
  const id = bot.id;
  const [a, b] = await Promise.all([1, 2].map(() => h.service.createThread({ id }, h.paseo)));
  assert.equal(h.calls.workspaces, 1);
  assert.equal(a.workspaceId, b.workspaceId);
  assert.notEqual(a.agentId, b.agentId);
  const ws = h.workspaces.get(a.workspaceId)!;
  assert.equal(ws.background, true);
  assert.equal(ws.metadata?.[BOT_TOPIC_WORKSPACE_METADATA_KEY], undefined);
  assert.equal(ws.workspaceDirectory, join(h.root, "bot-workspaces", id));
  assert.equal("backgroundHomes" in (await h.service.list()).bots[0], false);
  const restarted = new BotService(new BotStore(h.file, h.root));
  const c = await restarted.createThread({ id }, h.paseo);
  assert.equal(c.workspaceId, a.workspaceId);
  const other = await restarted.create(backgroundDraft);
  assert.notEqual((await restarted.createThread({ id: other.id }, h.paseo)).workspaceId, a.workspaceId);
  const next = await restarted.handoff({ id, agentId: a.agentId, archivePrevious: true }, h.paseo);
  assert.equal(next.workspaceId, a.workspaceId);
  assert.ok(h.agents.get(a.agentId)?.archivedAt);
  await restarted.update({ id, patch: { chatWorkspace: "visible" } });
  const visible = await restarted.createThread({ id }, h.paseo);
  assert.notEqual(visible.workspaceId, a.workspaceId);
  assert.ok(!h.workspaces.get(visible.workspaceId)?.background);
  const input = { id, hostId: "test-host", agentId: next.agentId, submission: { requestId: "test-background-chat", text: "hello" } };
  assert.equal((await restarted.chat(input, h.paseo)).status, "sent");
  assert.deepEqual(h.sent.map(item => item.agentId), [next.agentId]);
  for (const { agentId } of [next, b, c]) await restarted.closeThread({ id, agentId, archive: true }, h.paseo);
  assert.deepEqual(h.archivedWorkspaces, []);
  assert.ok(!ws.archivingAt);
  await restarted.update({ id, patch: { chatWorkspace: "background", scope: { mode: "all_projects", projectIds: [] } } });
  assert.notEqual((await restarted.createThread({ id }, h.paseo)).workspaceId, a.workspaceId);
});

test("background draft resumes a lost workspace reply and rejects foreign host, folder, metadata and project", async t => {
  const h = await fixture(t);
  const { id } = await h.service.create(backgroundDraft);
  const input = { id, hostId: "test-host", provider: "codex", model: "demo", draftId: "draft-background-test",
    submission: { kind: "text" as const, text: "first" } };
  h.onWorkspaceCreate(async (_, create) => { await create(); throw new Error("lost response"); });
  await assert.rejects(h.service.commitDraft(input, h.paseo), /lost response/);
  assert.equal(h.calls.create, 0);
  h.onWorkspaceCreate();
  const service = new BotService(new BotStore(h.file, h.root));
  const [one, two] = await Promise.all([service.commitDraft(input, h.paseo), service.commitDraft(input, h.paseo)]);
  assert.deepEqual(one, two);
  assert.equal(h.calls.workspaces, 1);
  assert.equal(h.sent.length, 1);
  const ws = h.workspaces.get(h.agents.get(one.agentId)!.workspaceId)!;
  const topic = { id, hostId: input.hostId, agentId: one.agentId };
  const foreign = { ...h.paseo, hosts: { list: async () => ({ self: { serverId: "other" } }) } } as unknown as Paseo;
  await assert.rejects(service.chat(topic, foreign), /后台工作区/);
  const original = { ...ws };
  for (const patch of [{ workspaceDirectory: h.root }, { projectId: "other" }, { background: false },
    { metadata: { [BOT_ID_METADATA_KEY]: id } }, { archivingAt: "now" }]) {
    Object.assign(ws, patch);
    await assert.rejects(service.chat(topic, h.paseo), /后台工作区/);
    await assert.rejects(service.createThread({ id }, h.paseo), /后台工作区/);
    Object.assign(ws, original, { archivingAt: undefined });
  }
  assert.equal(h.calls.create, 1);
  assert.equal(h.sent.length, 1);
  assert.deepEqual(h.archivedWorkspaces, []);
});

test("default project is a placement source only and unverified creation cannot bind to a manual workspace", async t => {
  const h = await fixture(t);
  const { id } = await h.service.create({ ...backgroundDraft, scope: draft.scope });
  const source = h.workspaces.get("project-workspace")!;
  Object.assign(source, { workspaceDirectory: "/allowed/sub", projectRootPath: "/allowed" });
  const before = structuredClone(source);
  h.onWorkspaceCreate(async () => source);
  await assert.rejects(h.service.createThread({ id }, h.paseo), /后台工作区/);
  assert.equal(h.calls.create, 0);
  h.onWorkspaceCreate();
  const result = await h.service.createThread({ id }, h.paseo);
  const ws = h.workspaces.get(result.workspaceId)!;
  assert.notEqual(ws.id, source.id);
  assert.equal(ws.workspaceDirectory, source.workspaceDirectory);
  assert.equal(ws.projectId, source.projectId);
  await h.service.update({ id, patch: { scope: backgroundDraft.scope } });
  await assert.rejects(h.service.chat({ id, hostId: "test-host", agentId: result.agentId }, h.paseo), /后台工作区/);
  assert.deepEqual(source, before);
});

test("background approval and turn notifications use pinned screen params and never contain message content", async t => {
  const h = await fixture(t);
  const { id } = await h.service.create(backgroundDraft);
  const { agentId } = await h.service.createThread({ id }, h.paseo);
  const agent = h.agents.get(agentId)!;
  const hooks = new Map<string, (event: object, context: { paseo: Paseo }) => Promise<unknown>>();
  const notices: { key: string; body: string; open: object }[] = [];
  const registration = registerBots({
    handle() {}, addHook(name: string, hook: Parameters<typeof hooks.set>[1]) { hooks.set(name, hook); return () => hooks.delete(name); },
    notifications: { async send(value: typeof notices[number]) { notices.push(value); } },
  } as unknown as Parameters<typeof registerBots>[0], h.store);
  t.after(registration);
  const fire = (event: string) => hooks.get(event)!({ agent, request: { id: "approval" }, turnId: "turn",
    outcome: { kind: "completed" } }, { paseo: h.paseo });
  Object.assign(agent, { pendingPermissions: [{}] });
  assert.deepEqual(await fire("agent.permission.before"), { type: "passthrough" });
  await assert.rejects(h.service.chat({ id, hostId: "test-host", agentId, submission: {
    text: "private text", requestId: "approval-test-1" } }, h.paseo), /审批/);
  await assert.rejects(h.service.handoff({ id, agentId }, h.paseo), /审批/);
  Object.assign(agent, { pendingPermissions: [] });
  await fire("agent.turn.after");
  assert.equal(notices.length, 2);
  assert.deepEqual(notices[0].open, { type: "screen", screenId: "bots", params: { hostId: "test-host", botId: id, chatId: agentId } });
  assert.doesNotMatch(JSON.stringify(notices), /private text/);
  assert.notEqual(notices[0].key, notices[1].key);
  assert.deepEqual(notices.map(n => n.body), ["有待处理的审批", "有新回复"]);
  const saved = { ...agent };
  for (const drift of [{ internal: true },
      { status: "closed" }, { metadata: {} }, { workspaceId: "original" }]) {
    h.agents.set(agentId, { ...saved, ...drift });
    await fire("agent.turn.after");
    await fire("agent.permission.before");
    assert.equal(notices.length, 2);
  }
  h.agents.set(agentId, { ...saved, currentModeId: "full-access", provider: "claude" });
  await fire("agent.turn.after");
  assert.equal(notices.length, 3);
  agent.metadata = {};
  await fire("agent.turn.after");
  assert.equal(notices.length, 3);
  assert.equal(h.sent.length, 0);
});

test("0.23.0 inspection permission hook denies non-readonly directly and deferApprovalNotification coordinates with auto-review", async t => {
  const { registerAutoReview } = await import("../auto-review/feature");
  const { autoReviewSchema } = await import("../../shared/auto-review");
  const h = await fixture(t);
  const { id } = await h.service.create(backgroundDraft);
  const { agentId, workspaceId } = await h.service.createThread({ id }, h.paseo);
  const agent = h.agents.get(agentId)!;
  const ws = h.workspaces.get(workspaceId)!;
  const cwd = ws.workspaceDirectory!;
  Object.assign(agent, {
    provider: "antigravity",
    model: "gemini-4-neon",
    currentModeId: "auto",
    status: "running",
    cwd,
    activeTurn: { turnId: "t1" },
    labels: {},
    pendingPermissions: [],
  });
  let respondCalls = 0;
  const origAgentsRef = h.paseo.agents.ref;
  const baseRef = origAgentsRef.bind(h.paseo.agents);
  const userEntries = [{ turnId: "t1", item: { type: "user_message", text: "请检查工作区并执行插件列表命令", clientMessageId: "m1" } }];
  h.paseo.agents.ref = ((targetId: string) => {
    const inner = baseRef(targetId);
    return {
      ...inner,
      timeline: { refetch: async () => ({ entries: userEntries }) },
      respondToPermission: async () => { respondCalls++; },
    };
  }) as unknown as typeof h.paseo.agents.ref;

  const hookList = new Map<string, Array<(event: unknown, context: { paseo: Paseo; signal: AbortSignal }) => Promise<unknown>>>();
  const notices: { key: string; body: string }[] = [];
  const settingsState = { status: "ready", revision: "1", values: autoReviewSchema.parse({}) };
  const server = {
    handle() {},
    registerSettings: () => ({
      read: async () => settingsState,
      subscribe: () => () => {},
    }),
    addHook(name: string, hook: (event: unknown, context: { paseo: Paseo; signal: AbortSignal }) => Promise<unknown>) {
      const list = hookList.get(name) ?? [];
      list.push(hook);
      hookList.set(name, list);
      return () => {
        const current = hookList.get(name);
        if (!current) return;
        const idx = current.indexOf(hook);
        if (idx >= 0) current.splice(idx, 1);
      };
    },
    notifications: { async send(value: typeof notices[number]) { notices.push(value); } },
  } as unknown as Parameters<typeof registerBots>[0];

  const botsReg = registerBots(server, h.store, { deferApprovalNotification: true });
  t.after(botsReg);

  let nextReview: unknown = { decision: "allow", authorization: "explicit", risk: "low" };
  const reviewReg = registerAutoReview(
    server,
    async () => nextReview,
    3000,
    undefined,
    botsReg.isInspection,
    {
      onManualPermission: (ev, paseo) => botsReg.notifyApproval(ev.agent, ev.request.id, paseo),
    },
  );
  t.after(reviewReg);

  const runPermissionHooks = async (reqAgent: typeof agent, request: object) => {
    const hooks = hookList.get("agent.permission.before") ?? [];
    let finalDecision: unknown = { type: "passthrough" };
    for (const hook of hooks) {
      const decision = await hook({ agent: reqAgent, request }, { paseo: h.paseo, signal: new AbortController().signal });
      if (decision && typeof decision === "object" && "type" in decision) {
        if (decision.type === "deny") return decision;
        if (decision.type === "allow") finalDecision = decision;
      }
    }
    return finalDecision;
  };

  const makeReq = (reqId: string, cmd: string, outsideSandbox = false) => ({
    id: reqId,
    provider: "antigravity",
    name: "run_command",
    kind: "tool",
    input: { CommandLine: cmd, ...(outsideSandbox ? { BypassSandbox: true } : {}) },
    detail: { type: "shell", command: cmd },
    actions: [
      { id: "allow_once", label: "Allow", behavior: "allow" },
      { id: "deny", label: "Deny", behavior: "deny" },
    ],
  });

  assert.deepEqual(await runPermissionHooks(agent, makeReq("allow-1", "paseo plugin ls")), { type: "allow" });
  assert.equal(notices.length, 0);

  nextReview = { decision: "deny", authorization: "forbidden", risk: "low" };
  userEntries[0].item.text = "不要执行 paseo plugin ls";
  const denied = await runPermissionHooks(agent, makeReq("deny-1", "paseo plugin ls")) as { type: string; message?: string };
  assert.equal(denied.type, "deny");
  assert.equal(notices.length, 0);

  nextReview = { decision: "manual", authorization: "unclear", risk: "medium" };
  userEntries[0].item.text = "请帮我看下插件状态";
  assert.deepEqual(await runPermissionHooks(agent, makeReq("manual-1", "paseo plugin ls")), { type: "passthrough" });
  assert.equal(notices.length, 1);
  assert.equal(notices[0].body, "有待处理的审批");
  assert.equal(notices[0].key, `bots:${agentId}:approval:manual-1`);

  const codexAgent = { ...agent, provider: "codex" };
  h.agents.set(agentId, codexAgent);
  assert.deepEqual(await runPermissionHooks(codexAgent, makeReq("codex-1", "paseo plugin ls")), { type: "passthrough" });
  assert.equal(notices.length, 2);
  assert.equal(notices[1].key, `bots:${agentId}:approval:codex-1`);
  h.agents.set(agentId, agent);

  botsReg.bridge.autonomy.beginTurn(agentId, "t-sched");
  botsReg.bridge.autonomy.identifyTurn(agentId, "t-sched", "m-sched", { botId: id, kind: "schedule" });
  assert.equal(botsReg.isInspection(agentId), true);
  assert.deepEqual(await runPermissionHooks(agent, makeReq("insp-read", "pwd")), { type: "passthrough" });
  assert.equal(notices.length, 2);
  assert.deepEqual(
    await runPermissionHooks(agent, makeReq("insp-write", "rm -rf build")),
    { type: "deny", message: "定时巡检仅允许只读检查。" },
  );
  assert.deepEqual(
    await runPermissionHooks(agent, makeReq("insp-outside", "pwd", true)),
    { type: "deny", message: "定时巡检仅允许只读检查。" },
  );
  assert.equal(respondCalls, 0);
  assert.equal(notices.length, 2);
});

test("unsupported background hosts require explicit fallback, and an agent rebound during creation is never claimed or archived", async t => {
  const h = await fixture(t);
  const { id } = await h.service.create(backgroundDraft);
  h.onWorkspaceCreate(async () => { throw new Error("Update the host to use background workspaces."); });
  await assert.rejects(h.service.createThread({ id }, h.paseo), /切回可见模式/);
  assert.equal(h.calls.create, 0);
  h.onWorkspaceCreate();
  h.onAgentCreate(async ({ agentId }) => { h.agents.get(agentId)!.metadata = { [BOT_ID_METADATA_KEY]: "foreign" }; });
  await assert.rejects(h.service.createThread({ id }, h.paseo), /后台工作区/);
  assert.equal([...h.agents.values()][0].archivedAt, undefined);
  assert.equal((await h.service.list()).bots[0].threads.length, 0);
  h.onAgentCreate();
  await h.service.update({ id, patch: { chatWorkspace: "visible" } });
  const thread = await h.service.createThread({ id }, h.paseo);
  assert.ok(!h.workspaces.get(thread.workspaceId)!.background);
  assert.equal(h.sent.length, 0);
});

test("background inspections and handoffs verify the reservation before dispatch or reading history", async t => {
  const { BotScheduler } = await import("./scheduler");
  const { createBotAutonomy } = await import("./autonomy");
  const h = await fixture(t);
  const { id } = await h.service.create({ ...backgroundDraft, scope: { mode: "all_projects", projectIds: [] } });
  const { agentId, workspaceId } = await h.service.createThread({ id }, h.paseo);
  const notices: unknown[] = [];
  const scheduler = new BotScheduler(h.store, createBotAutonomy(), {
    async send(input) { notices.push(input.open); return { status: "sent", notificationId: "isolated" }; },
  });
  t.after(() => scheduler.close());
  const rule = await scheduler.upsert(id, { name: "isolated", kind: "interval", intervalMs: 60_000,
    prompt: "Read fixture", notifyOnResult: true });
  await scheduler.runNow(id, rule.id, h.paseo);
  assert.equal(h.sent.length, 1);
  await scheduler.finish(agentId, h.sent[0].messageId, { kind: "completed" });
  assert.deepEqual(notices, [{ type: "screen", screenId: "bots", params: { hostId: "test-host", botId: id, chatId: agentId } }]);
  h.workspaces.get(workspaceId)!.metadata = {};
  const denied = await scheduler.runNow(id, rule.id, h.paseo);
  assert.equal(denied.lastStatus, "failed");
  assert.equal(h.sent.length, 1);
  let summarized = false;
  const service = new BotService(h.store, { async summarize() { summarized = true; return "unexpected"; } });
  await assert.rejects(service.handoff({ id, agentId, archivePrevious: true }, h.paseo), /后台工作区/);
  assert.equal(summarized, false);
  assert.equal(h.agents.get(agentId)!.archivedAt, undefined);
  assert.equal(h.calls.create, 1);
});

test("a scope change during background creation cannot register an in-flight draft on reconciliation", async t => {
  const h = await fixture(t);
  const { id } = await h.service.create(backgroundDraft);
  const input = { id, hostId: "test-host", provider: "codex", model: "demo", draftId: "scope-change-draft",
    submission: { kind: "text" as const, text: "scoped" } };
  h.onAgentCreate(async () => {
    await h.service.update({ id, patch: { scope: { mode: "all_projects", projectIds: [] } } });
  });
  await assert.rejects(h.service.commitDraft(input, h.paseo), /作用域/);
  assert.equal((await h.service.commitDraft({ ...input, checkOnly: true }, h.paseo)).status, "pending");
  await assert.rejects(h.service.commitDraft(input, h.paseo), /作用域/);
  assert.equal((await h.service.list()).bots[0].threads.length, 0);
  assert.equal(h.sent.length, 0);
  h.onAgentCreate();
  await h.service.update({ id, patch: { scope: backgroundDraft.scope } });
  const restored = await h.service.commitDraft(input, h.paseo);
  assert.equal(restored.status, "sent");
  assert.equal(h.calls.create, 1);
  assert.deepEqual(h.sent.map(item => item.agentId), [restored.agentId]);
});

test("background handoff rejects stale homes before reads, during summary and before registration", async t => {
  for (const stage of ["mode", "scope", "summary", "create", "auto"]) {
    const h = await fixture(t);
    const { id } = await h.service.create(backgroundDraft);
    const { agentId, workspaceId } = await h.service.createThread({ id }, h.paseo);
    const disable = async () => { await h.service.update({ id, patch: { chatWorkspace: "visible" } }); };
    if (stage === "mode" || stage === "auto") await disable();
    if (stage === "scope") await h.service.update({ id, patch: { scope: { mode: "all_projects", projectIds: [] } } });
    if (stage === "create") h.onAgentCreate(disable);
    if (stage === "auto") {
      await h.store.transaction(([bot]) => { bot.autonomy.autoHandoffMode = "auto_when_idle"; });
      Object.assign(h.agents.get(agentId)!, { lastUsage: { contextWindowUsedTokens: 99, contextWindowMaxTokens: 100 } });
    }
    let summaries = 0;
    const service = new BotService(h.store, { async summarize() {
      summaries++;
      if (stage === "summary") await disable();
      return "fixture";
    } });
    await assert.rejects(stage === "auto" ? service.autoHandoff(agentId, h.paseo)
      : service.handoff({ id, agentId, archivePrevious: true }, h.paseo), /已变更|已更改/);
    assert.equal(summaries, stage === "summary" || stage === "create" ? 1 : 0);
    assert.equal(h.calls.create, stage === "create" ? 2 : 1);
    assert.equal(h.agents.get(agentId)?.archivedAt, undefined);
    assert.equal((await h.store.read())[0].activeAgentId, agentId);
    assert.equal((await h.store.read())[0].activeWorkspaceId, workspaceId);
    assert.equal((await h.store.read())[0].threads.length, 1);
    assert.deepEqual(h.archivedWorkspaces, []);
    if (stage === "create") assert.ok([...h.agents.values()].find(a => a.id !== agentId)?.archivedAt);
  }
});

test("a visible topic outside scope falls back only to the locked background placement and retains the reservation", async t => {
  const h = await fixture(t);
  const { id } = await h.service.create({ ...backgroundDraft, chatWorkspace: "visible", scope: draft.scope });
  const old = await h.service.createThread({ id }, h.paseo);
  await h.service.update({ id, patch: { scope: backgroundDraft.scope, chatWorkspace: "background" } });
  h.onWorkspaceCreate(async input => {
    assert.equal(input.background, true);
    throw new Error("Update the host to use background workspaces.");
  });
  await assert.rejects(h.service.handoff({ id }, h.paseo), /切回可见/);
  assert.equal(h.calls.create, 1);
  assert.equal((await h.store.read())[0].activeAgentId, old.agentId);
  h.onWorkspaceCreate();
  const fresh = await h.service.handoff({ id }, h.paseo);
  assert.notEqual(fresh.workspaceId, old.workspaceId);
  assert.equal(h.workspaces.get(fresh.workspaceId)?.background, true);
  assert.equal((await h.store.read())[0].backgroundHomes?.[fresh.workspaceId].confirmed, true);
  assert.equal((await h.service.createThread({ id }, h.paseo)).workspaceId, fresh.workspaceId);
  assert.equal(h.calls.workspaces, 1);
  assert.equal(h.sent.length, 0);
});

test("all-projects cannot bypass the host workspace check during lookup, handoff, scheduling or archive", async t => {
  const { BotScheduler } = await import("./scheduler");
  const { createBotAutonomy } = await import("./autonomy");
  const h = await fixture(t);
  const { id } = await h.service.create({ ...backgroundDraft, scope: { mode: "all_projects", projectIds: [] } });
  const { agentId, workspaceId } = await h.service.createThread({ id }, h.paseo);
  const original = h.workspaces.get(workspaceId)!;
  const scheduler = new BotScheduler(h.store, createBotAutonomy());
  t.after(() => scheduler.close());
  const rule = await scheduler.upsert(id, { name: "fixture", kind: "interval", intervalMs: 60_000, prompt: "fixture" });
  await h.store.transaction(([bot]) => { delete bot.backgroundHomes; });
  let reads = 0;
  const ref = h.paseo.agents.ref.bind(h.paseo.agents);
  h.paseo.agents.ref = value => {
    const handle = ref(value);
    const refetch = handle.timeline.refetch.bind(handle.timeline);
    handle.timeline.refetch = async options => { reads++; return refetch(options); };
    return handle;
  };
  for (const workspace of [original, { ...original, background: false }, { ...original, metadata: {} },
      { ...original, background: false, metadata: { [BOT_ID_METADATA_KEY]: "other" } },
      { ...original, background: false, id: "other", metadata: {} }, null]) {
    if (workspace) h.workspaces.set(workspaceId, workspace);
    else h.workspaces.delete(workspaceId);
    await assert.rejects(h.service.handoff({ id, agentId, archivePrevious: true }, h.paseo));
    await assert.rejects(h.service.ensure(id, h.paseo, true));
    await assert.rejects(h.service.ensure(id, h.paseo));
    await assert.rejects(h.service.closeThread({ id, agentId, archive: true }, h.paseo));
    assert.notEqual((await scheduler.runNow(id, rule.id, h.paseo)).lastStatus, "queued");
    assert.equal(h.agents.get(agentId)?.archivedAt, undefined);
    assert.equal((await h.store.read())[0].activeAgentId, agentId);
    assert.equal(h.sent.length, 0);
    assert.equal(reads, 0);
  }
  assert.equal(h.calls.create, 1);
});

test("ensure skips a corrupt candidate, never retargets a pinned request and can return no eligible topic", async t => {
  const h = await fixture(t);
  const { id } = await h.service.create({ ...backgroundDraft, chatWorkspace: "visible", scope: draft.scope });
  const healthy = await h.service.createThread({ id }, h.paseo);
  await h.service.update({ id, patch: { chatWorkspace: "background", scope: { mode: "all_projects", projectIds: [] } } });
  const broken = await h.service.createThread({ id }, h.paseo);
  h.workspaces.get(broken.workspaceId)!.metadata = {};
  await assert.rejects(h.service.ensure(id, h.paseo, true), /后台工作区/);
  await h.store.transaction(([bot]) => { bot.activeAgentId = bot.activeWorkspaceId = null; bot.chatWorkspace = "visible"; });
  assert.equal((await h.service.ensure(id, h.paseo, true))?.agentId, healthy.agentId);
  await assert.rejects(h.service.selectThread({ id, agentId: broken.agentId }, h.paseo));
  assert.equal((await h.store.read())[0].activeAgentId, healthy.agentId);
  h.agents.get(healthy.agentId)!.archivedAt = new Date().toISOString();
  assert.equal(await h.service.ensure(id, h.paseo, true), null);
  assert.equal(h.calls.create, 2);
  assert.equal(h.sent.length, 0);
});

test("sleeping drafts reject live permission drift, archived and internal agents and replay a delivered receipt only once", async t => {
  for (const kind of ["text", "attachment"] as const) {
    const h = await fixture(t);
    const { id } = await h.service.create({ ...backgroundDraft, runtime: draft.runtime });
    const input = { id, hostId: "test-host", draftId: "ready-drift-" + kind, provider: "codex", model: draft.runtime.model,
      submission: kind === "text" ? { kind, text: "once" } : { kind } };
    h.onAgentCreate(async () => { throw new Error("lost"); });
    await assert.rejects(h.service.commitDraft(input, h.paseo), /lost/);
    h.onAgentCreate();
    const check = { ...input, checkOnly: true };
    const { agentId } = await h.service.commitDraft(check, h.paseo);
    const original = h.agents.get(agentId)!;
    original.status = "closed";
    for (const drift of [{ archivedAt: new Date().toISOString() }, { internal: true }, { currentModeId: "full-access" },
      { provider: "other" }, { provider: undefined }, { metadata: {} }, { workspaceId: "original" }]) {
      h.agents.set(agentId, { ...original, ...drift });
      await assert.rejects(h.service.commitDraft(check, h.paseo));
      await assert.rejects(h.service.commitDraft(input, h.paseo));
    }
    h.agents.set(agentId, original);
    await h.service.update({ id, patch: { runtime: { ...draft.runtime, modeId: "readonly" } } });
    await assert.rejects(h.service.commitDraft(input, h.paseo), /权限/);
    assert.equal(h.sent.length, 0);
    await h.service.update({ id, patch: { runtime: draft.runtime } });
    const result = await h.service.commitDraft(input, h.paseo);
    assert.deepEqual(await h.service.commitDraft(input, h.paseo), result);
    assert.equal(h.calls.create, 1);
    assert.equal(h.sent.length, kind === "text" ? 1 : 0);
  }
});

test("visible setup rechecks the live workspace after agent creation or metadata adoption", async t => {
  for (const action of ["create", "adopt"]) {
    const h = await fixture(t);
    const { id } = await h.service.create({ ...draft, scope: { ...draft.scope, mode: "all_projects" } });
    const invalidate = () => { h.workspaces.get("project-workspace")!.background = true; };
    if (action === "create") {
      h.onAgentCreate(async () => invalidate());
      await assert.rejects(h.service.createThread({ id }, h.paseo), /后台工作区/);
    } else {
      const agentId = "adopt-drift";
      h.agents.set(agentId, { id: agentId, workspaceId: "project-workspace", status: "idle", metadata: {}, timeline: [] });
      const ref = h.paseo.agents.ref.bind(h.paseo.agents);
      h.paseo.agents.ref = target => {
        const handle = ref(target);
        const write = handle.setMetadata.bind(handle);
        handle.setMetadata = async patch => { const result = await write(patch); invalidate(); return result; };
        return handle;
      };
      await assert.rejects(h.service.adopt({ id, agentId, reloadNow: false }, h.paseo), /后台工作区/);
      assert.deepEqual(h.agents.get(agentId)?.metadata, {});
    }
    assert.deepEqual((await h.store.read())[0].threads, []);
    assert.equal(h.sent.length, 0);
    assert.deepEqual(h.archivedWorkspaces, []);
  }
});

test("a handoff losing the new agent's ownership cannot register or archive it", async t => {
  const h = await fixture(t);
  const { id } = await h.service.create(backgroundDraft);
  const source = await h.service.createThread({ id }, h.paseo);
  h.onAgentCreate(async ({ agentId }) => {
    h.agents.get(agentId)!.metadata = { [BOT_ID_METADATA_KEY]: "another" };
  });
  await assert.rejects(h.service.handoff({ id, archivePrevious: true }, h.paseo));
  assert.equal((await h.store.read())[0].activeAgentId, source.agentId);
  assert.equal(h.agents.size, 2);
  for (const agent of h.agents.values()) assert.equal(agent.archivedAt, undefined);
  assert.deepEqual(h.archivedWorkspaces, []);
});

test("cross-provider drafts verify configuration, strip provider options, and replay once", async t => {
  const h = await fixture(t);
  const bot = await h.service.create({ ...draft, runtime: { ...draft.runtime, modeId: "full-access", options: { legacy: true } } });
  const input = { id: bot.id, hostId: "test-host", provider: "antigravity", draftId: "draft-cross-provider",
    model: "gemini", submission: { kind: "text", text: "hello" } as const };
  await assert.rejects(h.service.commitDraft(input, h.paseo), /尚未配置/);
  h.setProvidersSnapshot(async () => ({ entries: [{ provider: input.provider, status: "ready", modes: [{ id: "full-access" }] }] }));
  await assert.rejects(h.service.commitDraft(input, h.paseo), /安全模式/);
  assert.equal(h.calls.create, 0);
  h.setProvidersSnapshot(async () => ({ entries: [{ provider: input.provider, status: "ready", modes: [{ id: "ask" }] }] }));
  const result = await h.service.commitDraft(input, h.paseo);
  assert.equal(result.status, "sent");
  assert.deepEqual(await h.service.commitDraft(input, h.paseo), result);
  assert.deepEqual(JSON.parse(h.calls.config), { provider: "antigravity/gemini", modeId: "ask" });
  assert.equal(h.sent.length, 1);
  assert.equal((await h.store.read())[0].threads[0].modeId, "ask");
});

test("a committed cross-provider topic remains writable and idempotent through native runtime changes", async t => {
  const h = await fixture(t);
  const { id } = await h.service.create(draft);
  h.setProvidersSnapshot(async () => ({ entries: [{ provider: "antigravity", status: "ready", modes: [{ id: "ask" }] }] }));
  const { agentId } = await h.service.commitDraft({ id, hostId: "test-host", draftId: "draft-topic-permissions",
    provider: "antigravity", model: "gemini", submission: { kind: "attachment" } }, h.paseo);
  const target = { hostId: "test-host", id, agentId };
  assert.equal((await h.service.chat(target, h.paseo)).status, "ready");
  const submission = { requestId: "request-topic-chat", text: "continue" };
  assert.equal((await h.service.chat({ ...target, submission }, h.paseo)).status, "sent");
  const original = h.agents.get(agentId)!;
  for (const drift of [{ provider: "codex" }, { provider: undefined }, { currentModeId: "full-access" }, { currentModeId: "default" }]) {
    h.agents.set(agentId, { ...original, ...drift });
    assert.equal((await h.service.chat(target, h.paseo)).status, "ready");
    assert.equal((await h.service.chat({ ...target, submission }, h.paseo)).status, "sent");
  }
  assert.equal(h.sent.length, 1);
});

test("legacy v1 draft receipts and topics without binding fields resume without migration", async t => {
  const h = await fixture(t);
  const { id } = await h.service.create(draft);
  const input = { id, hostId: "test-host", provider: "codex", draftId: "draft-legacy-topic", model: draft.runtime.model,
    submission: { kind: "attachment" } as const };
  const result = await h.service.commitDraft(input, h.paseo);
  await h.store.transaction(([bot]) => {
    const receipt = bot.draftReceipts![input.draftId];
    delete receipt.baseProvider;
    delete receipt.baseModeId;
    delete bot.threads[0].provider;
    delete bot.threads[0].modeId;
  });
  const before = await readFile(h.file, "utf8");
  const restarted = new BotService(new BotStore(h.file, h.root));
  assert.deepEqual(await restarted.commitDraft({ ...input, checkOnly: true }, h.paseo), result);
  assert.equal((await restarted.chat({ hostId: input.hostId, id, agentId: result.agentId }, h.paseo)).status, "ready");
  assert.equal(await readFile(h.file, "utf8"), before);
  assert.equal(h.calls.create, 1);
});

test("image sends forward ordered SDK payloads once and reject mismatched draft and chat receipts", async t => {
  const h = await fixture(t);
  const { service, paseo } = h;
  const bot = await service.create(draft);
  const image = { mimeType: "image/png" as const, data: "aW1hZ2UtYnl0ZXM=" };
  const images = [image, { ...image, data: "Ag==" }];
  const input = { id: bot.id, hostId: "test-host", draftId: "draft-image-request", provider: "codex", model: "gpt-5",
    submission: { kind: "text" as const, text: "", images } };
  const deliveries: unknown[] = [];
  h.onAgentCreate(async ({ agentId }) => {
    const handle = paseo.agents.ref(agentId);
    const send = handle.send.bind(handle);
    t.mock.method(handle, "send", (...args: Parameters<typeof send>) => {
      deliveries.push([args[0], args[1]?.images, args[1]?.activeTurnBehavior]);
      return send(...args);
    });
    t.mock.method(paseo.agents, "ref", () => handle);
  });
  await assert.rejects(service.commitDraft({ ...input, submission: { ...input.submission, images: [] } }, paseo));
  assert.equal(h.calls.create, 0);
  const result = await service.commitDraft(input, paseo);
  assert.equal(result.status, "sent");
  const restarted = new BotService(new BotStore(h.file, h.root));
  assert.deepEqual(await restarted.commitDraft(input, paseo), result);
  assert.ok(!(await readFile(h.file, "utf8")).includes(image.data));
  const chat = { id: bot.id, hostId: input.hostId, agentId: result.agentId,
    submission: { requestId: "image-request", text: "caption", images } };
  await assert.rejects(service.chat({ ...chat, submission: { ...chat.submission, images: [{ ...image, data: "!" }] } }, paseo));
  await Promise.all([service.chat(chat, paseo), service.chat(chat, paseo)]);
  for (const changed of [[], [...images].reverse(), [image, image], [image, { ...images[1], mimeType: "image/jpeg" as const }]]) {
    if (changed.length) await assert.rejects(restarted.commitDraft({ ...input, checkOnly: true,
      submission: { ...input.submission, images: changed } }, paseo), /已提交/);
    await assert.rejects(service.chat({ ...chat, submission: { ...chat.submission, checkOnly: true, images: changed } }, paseo), /已使用/);
  }
  assert.deepEqual(deliveries, [["", images, "queue"], ["caption", images, "queue"]]);
});

test("image-only drafts enforce selected runtime and both paths enforce approval", async t => {
  for (const change of [{ pendingPermissions: [{}] }, { currentModeId: "full-access" }, { provider: "other" }]) {
    const h = await fixture(t);
    const bot = await h.service.create(draft);
    const images = [{ mimeType: "image/png" as const, data: "AQ==" }];
    h.onAgentCreate(async ({ agentId }) => { Object.assign(h.agents.get(agentId)!, change); });
    const base = { hostId: "test-host", id: bot.id };
    await assert.rejects(h.service.commitDraft({ ...base, draftId: "draft-image-blocked", provider: "codex", model: "gpt-5",
      submission: { kind: "text", text: "", images } }, h.paseo), /审批|权限|服务商/);
    const [agentId] = h.agents.keys();
    const send = h.service.chat({ ...base, agentId, submission: { requestId: "image-request", text: "", images } }, h.paseo);
    if (change.pendingPermissions) {
      await assert.rejects(send, /审批/);
      assert.deepEqual(h.sent, []);
    } else {
      assert.equal((await send).status, "sent");
      assert.equal(h.sent.length, 1);
    }
  }
});

test("draft text and attachment commits preserve explicit mode and options across restart and reject changed retries", async t => {
  const h = await fixture(t);
  const bot = await h.service.create(draft);
  h.setProvidersSnapshot(async () => ({ entries: ["codex", "other"].map(provider =>
    ({ provider, status: "ready" as const, modes: [{ id: "full-access" }, { id: "ask" }] })) }));
  for (const provider of ["codex", "other"]) {
    const runtime = { provider, model: "wide", thinkingOptionId: "medium", modeId: "full-access",
      options: { fast: true, nested: { size: "large" } } };
    const input = { ...runtime, id: bot.id, draftId: "draft-runtime-" + provider, hostId: "test-host",
      submission: provider === "codex" ? { kind: "text" as const, text: "hello" } : { kind: "attachment" as const } };
    const first = await h.service.commitDraft(input, h.paseo);
    const { model, ...config } = runtime;
    assert.deepEqual(JSON.parse(h.calls.config), { ...config, provider: provider + "/" + model });
    const fresh = new BotStore(h.file, h.root);
    const [record] = await fresh.read();
    assert.deepEqual(record.draftReceipts?.[input.draftId].runtime, runtime);
    assert.equal(record.threads.find(thread => thread.agentId === first.agentId)?.modeId, "full-access");
    const service = new BotService(fresh);
    assert.deepEqual(await service.commitDraft({ ...input, options: { nested: { size: "large" }, fast: true } }, h.paseo), first);
    for (const patch of [{ modeId: "ask" }, { options: { fast: false } }, { options: undefined }, { modeId: undefined }]) {
      await assert.rejects(service.commitDraft({ ...input, ...patch }, h.paseo), /已提交/);
    }
  }
  assert.equal(h.calls.create, 2);
  assert.equal(h.sent.length, 1);
});

test("native changes survive service restart without rewriting defaults or thread settings", async t => {
  const h = await fixture(t);
  const { id } = await h.service.create(draft);
  const { agentId } = await h.service.createThread({ id }, h.paseo);
  Object.assign(h.agents.get(agentId)!, { provider: "other", currentModeId: "full-access" });
  const fresh = new BotService(new BotStore(h.file, h.root));
  assert.equal((await fresh.ensure(id, h.paseo)).agentId, agentId);
  const input = { id, hostId: "test-host", agentId, submission: { requestId: "native-message", text: "hello" } };
  assert.equal((await fresh.chat(input, h.paseo)).status, "sent");
  const [bot] = (await fresh.list()).bots;
  assert.equal(bot.runtime.modeId, "default");
  assert.equal(bot.threads[0].modeId, "default");
  assert.equal(bot.threads[0].provider, "codex");
});

test("draft commit blocks sessions that default to an unattended mode when no mode was explicitly selected", async t => {
  const h = await fixture(t);
  const bot = await h.service.create(draft);
  h.onAgentCreate(async ({ agentId }) => {
    Object.assign(h.agents.get(agentId)!, {
      currentModeId: "auto-approve",
      availableModes: [{ id: "auto-approve", isUnattended: true }],
    });
  });
  await assert.rejects(h.service.commitDraft({
    id: bot.id, hostId: "test-host", draftId: "draft-unattended-default",
    provider: "codex", model: "gpt-5", modeId: null,
    submission: { kind: "text", text: "should not send" },
  }, h.paseo), /无人值守/);
  assert.deepEqual(h.sent, []);
});

test("a fork saves its verified source across reload and rejects a foreign or changed source", async t => {
  const { service, file, root, paseo, sent } = await fixture(t);
  const bot = await service.create(draft);
  const foreign = await service.create({ ...draft, name: "Other" });
  const source = await service.createThread({ id: bot.id }, paseo);
  const wrong = await service.createThread({ id: foreign.id }, paseo);
  const input = {
    id: bot.id, hostId: "test-host", draftId: "draft-verified-fork", provider: bot.runtime.provider,
    model: bot.runtime.model, forkedFromAgentId: source.agentId, submission: { kind: "text", text: "fork" } as const,
  };
  await assert.rejects(service.commitDraft({ ...input, forkedFromAgentId: wrong.agentId }, paseo), /话题不存在或已结束/);
  assert.equal(sent.length, 0);
  const result = await service.commitDraft(input, paseo);
  const restarted = new BotService(new BotStore(file, root));
  const saved = (await restarted.list()).bots.find(item => item.id === bot.id)!;
  assert.equal(saved.threads.find(item => item.agentId === result.agentId)?.forkedFromAgentId, source.agentId);
  assert.equal(saved.threads.find(item => item.agentId === source.agentId)?.endedAt ?? null, null);
  await assert.rejects(restarted.commitDraft({ ...input, forkedFromAgentId: undefined }, paseo), /已提交/);
  assert.equal((await restarted.commitDraft(input, paseo)).agentId, result.agentId);
  await restarted.closeThread({ id: bot.id, agentId: source.agentId }, paseo);
  await assert.rejects(restarted.commitDraft({ ...input, draftId: "draft-after-close" }, paseo), /话题已结束/);
  assert.equal(sent.length, 1);
});

test("a same-provider fork never defaults to the Bot's unattended mode or options if the caller omits them", async t => {
  const h = await fixture(t);
  h.setProvidersSnapshot(async () => ({ entries: [{ provider: "codex", status: "ready",
    modes: [{ id: "full-access", isUnattended: true }, { id: "ask" }] }] }));
  const bot = await h.service.create({ ...draft, runtime: { ...draft.runtime, modeId: "full-access", options: { fast: true } } });
  const source = await h.service.createThread({ id: bot.id }, h.paseo);
  assert.equal(JSON.parse(h.calls.config).modeId, "full-access");
  const result = await h.service.commitDraft({
    id: bot.id, hostId: "test-host", draftId: "draft-fork-default", provider: "codex", model: "gpt-5",
    forkedFromAgentId: source.agentId, submission: { kind: "text", text: "ask first" },
  }, h.paseo);
  assert.equal(result.status, "sent");
  assert.deepEqual(JSON.parse(h.calls.config), { provider: "codex/gpt-5", modeId: "ask" });
  assert.equal((await h.service.list()).bots[0].runtime.modeId, "full-access");
});

test("createScheduledThread creates an open thread without overwriting activeAgentId and blocks full-access bots", async t => {
  const h = await fixture(t);
  const safeBot = await h.service.create(draft);
  const original = await h.service.createThread({ id: safeBot.id, title: "当前对话" }, h.paseo);
  const before = (await h.store.read()).find((b) => b.id === safeBot.id)!;
  assert.equal(before.activeAgentId, original.agentId);

  const created = await h.service.createScheduledThread(safeBot.id, "定时异常｜巡检", h.paseo);
  assert.ok(created);
  assert.notEqual(created.agentId, original.agentId);
  const after = (await h.store.read()).find((b) => b.id === safeBot.id)!;
  assert.equal(after.activeAgentId, original.agentId, "createScheduledThread must not hijack user activeAgentId");
  assert.equal(after.activeWorkspaceId, original.workspaceId);
  assert.equal(
    after.threads.some((th) => th.agentId === created.agentId && !th.endedAt),
    true,
    "New scheduled thread must be registered as an open thread",
  );

  const fullAccessBot = await h.service.create({
    ...draft,
    name: "FullAccessBot",
    runtime: { ...draft.runtime, modeId: "full-access" },
  });
  const callsBefore = h.calls.create;
  const rejected = await h.service.createScheduledThread(fullAccessBot.id, "定时异常｜不应创建", h.paseo);
  assert.equal(rejected, undefined, "createScheduledThread must fail closed for full-access bots");
  assert.equal(h.calls.create, callsBefore, "No agent should be created for full-access bot");

  const missing = await h.service.createScheduledThread("missing-bot", "不存在", h.paseo);
  assert.equal(missing, undefined);
});

test("createScheduledThread enforces B1 unattended/drift checks, B2 abort/error orphan cleanup, and I1 non-activating draft reconcile", async t => {
  const h = await fixture(t);
  h.setProvidersSnapshot(async () => ({
    entries: [
      {
        provider: "codex",
        status: "ready",
        defaultModeId: "full-access",
        modes: [
          { id: "auto", permissionTier: "moderate" },
          { id: "auto-approve", isUnattended: true },
          { id: "full-access", isUnattended: true },
        ],
      },
    ],
  }));

  const unattendedBot = await h.service.create({
    ...draft,
    name: "UnattendedBot",
    runtime: { provider: "codex", model: "gpt-5", modeId: "auto-approve" },
  });
  const omittedModeBot = await h.service.create({
    ...draft,
    name: "OmittedModeBot",
    runtime: { provider: "codex", model: "gpt-5" },
  });
  const moderateBot = await h.service.create({
    ...draft,
    name: "ModerateBot",
    runtime: { provider: "codex", model: "gpt-5", modeId: "auto" },
  });

  assert.equal(await h.service.createScheduledThread(unattendedBot.id, "B1-unattended", h.paseo), undefined);
  assert.equal(await h.service.createScheduledThread(omittedModeBot.id, "B1-omitted", h.paseo), undefined);
  assert.equal(h.calls.create, 0, "Unattended and unsafe-default bots must fail preflight before creating agents");

  const moderateCreated = await h.service.createScheduledThread(moderateBot.id, "B1-moderate", h.paseo);
  assert.ok(moderateCreated, "Confirmed moderate tier mode (auto) should be allowed");

  h.onAgentCreate(async () => {
    await h.service.update({
      id: moderateBot.id,
      patch: { runtime: { provider: "codex", model: "gpt-5", modeId: "full-access" } },
    });
  });
  const driftRes = await h.service.createScheduledThread(moderateBot.id, "B1-drift", h.paseo);
  assert.equal(driftRes, undefined, "Concurrent runtime drift to full-access must abort and roll back");
  assert.equal(
    (await h.store.read()).find((b) => b.id === moderateBot.id)?.threads.length,
    1,
    "Rolled-back drift thread must not be registered",
  );
  assert.equal(
    [...h.agents.values()].filter((a) => !a.archivedAt).length,
    1,
    "Rolled-back drift agent must be archived",
  );

  await h.service.update({
    id: moderateBot.id,
    patch: { runtime: { provider: "codex", model: "gpt-5", modeId: "auto" } },
  });
  const ac = new AbortController();
  h.onAgentCreate(async () => {
    ac.abort();
  });
  const abortedRes = await h.service.createScheduledThread(moderateBot.id, "B2-abort", h.paseo, {
    signal: ac.signal,
  });
  assert.equal(abortedRes, undefined, "Aborted scheduled thread creation must return undefined");
  assert.equal(
    [...h.agents.values()].filter((a) => !a.archivedAt).length,
    1,
    "Aborted scheduled agent must be archived with 0 leaks",
  );

  h.onAgentCreate(async () => {
    throw new Error("host response lost after create");
  });
  await assert.rejects(
    h.service.createScheduledThread(moderateBot.id, "B2-throw", h.paseo),
    /host response lost/,
  );
  assert.equal(
    [...h.agents.values()].filter((a) => !a.archivedAt).length,
    1,
    "Host error after agent creation must archive the orphaned agent",
  );
  h.onAgentCreate();

  const draftBot = await h.service.create({
    ...draft,
    name: "DraftReconcileBot",
    runtime: { provider: "codex", model: "gpt-5", modeId: "auto" },
  });
  const draftAgentId = "draft-agent-i1";
  h.agents.set(draftAgentId, {
    id: draftAgentId,
    workspaceId: "project-workspace",
    provider: "codex",
    currentModeId: "auto",
    status: "idle",
    metadata: { [BOT_ID_METADATA_KEY]: draftBot.id },
    timeline: [],
  });
  await h.store.transaction((bots) => {
    const b = bots.find((entry) => entry.id === draftBot.id)!;
    b.draftReceipts = {
      "d-i1": {
        agentId: draftAgentId,
        workspaceId: "project-workspace",
        hostId: "test-host",
        submission: "text:i1",
        state: "creating",
        runtime: { provider: "codex", model: "gpt-5", modeId: "auto" },
      },
    };
  });
  const schedWithDraft = await h.service.createScheduledThread(draftBot.id, "I1-draft", h.paseo);
  assert.ok(schedWithDraft);
  const draftBotAfter = (await h.store.read()).find((b) => b.id === draftBot.id)!;
  assert.equal(draftBotAfter.activeAgentId, null, "I1: createScheduledThread must not activate reconciled drafts when activeAgentId is null");
  assert.equal(draftBotAfter.activeWorkspaceId, null);

  await h.service.rollbackScheduledThread(draftBot.id, schedWithDraft.agentId, h.paseo);
  const afterRollback = (await h.store.read()).find((b) => b.id === draftBot.id)!;
  assert.equal(
    afterRollback.threads.some((th) => th.agentId === schedWithDraft.agentId),
    false,
    "B2: rollbackScheduledThread must remove unused thread from bot.threads",
  );
  assert.ok(h.agents.get(schedWithDraft.agentId)?.archivedAt, "B2: rollbackScheduledThread must archive unused agent");

  const guardThread = await h.service.createScheduledThread(draftBot.id, "B2-fail-closed", h.paseo);
  assert.ok(guardThread);
  const baseRef = h.paseo.agents.ref.bind(h.paseo.agents);
  h.paseo.agents.ref = (target) => {
    const inner = baseRef(target);
    if (target !== guardThread.agentId) return inner;
    return {
      ...inner,
      timeline: {
        ...inner.timeline,
        refetch: async () => {
          throw new Error("timeline unavailable");
        },
      },
    };
  };
  await h.service.rollbackScheduledThread(draftBot.id, guardThread.agentId, h.paseo);
  assert.equal(h.agents.get(guardThread.agentId)?.archivedAt, undefined, "B2: timeline error must NOT archive agent");
  assert.equal(
    (await h.store.read()).find((b) => b.id === draftBot.id)?.threads.some((th) => th.agentId === guardThread.agentId),
    true,
    "B2: timeline error must keep thread registered",
  );
  h.paseo.agents.ref = (target) => {
    const inner = baseRef(target);
    if (target !== guardThread.agentId) return inner;
    return {
      ...inner,
      archive: async () => {
        throw new Error("archive failed");
      },
    };
  };
  await h.service.rollbackScheduledThread(draftBot.id, guardThread.agentId, h.paseo);
  assert.equal(
    (await h.store.read()).find((b) => b.id === draftBot.id)?.threads.some((th) => th.agentId === guardThread.agentId),
    true,
    "B2: archive failure must keep thread registered for reconciliation",
  );
  h.paseo.agents.ref = baseRef;

  h.setProvidersSnapshot(async () => ({
    entries: [
      {
        provider: "codex",
        status: "ready",
        modes: [
          { id: "ask", isUnattended: false },
          { id: "ask", isUnattended: true },
        ],
      },
    ],
  }));
  const conflictBot = await h.service.create({
    ...draft,
    name: "ConflictModeBot",
    runtime: { provider: "codex", model: "gpt-5", modeId: "ask" },
  });
  assert.equal(
    await h.service.createScheduledThread(conflictBot.id, "B1-conflict", h.paseo),
    undefined,
    "B1: conflicting unattended entry for same mode ID must veto creation",
  );
});

test("upstream script turns restore the read-only mark from the prompt and release it before manual use", async t => {
  const { start, fire, setTimeline } = await turnFixture(t, true);
  const reg = start();
  setTimeline(async () => turnPage("inspection", "alert", "[paseo-plus:bot-schedule] 【定时脚本 · 新发现异常】test"));
  await fire("before", "inspection");
  assert.equal(reg.isInspection("agent"), true);
  assert.equal(reg.bridge.autonomy.getAutomatedTurn("agent")?.botId, "paseo-bots:demo");
  await fire("after", "inspection");
  setTimeline(async () => turnPage("manual", "next", "manual"));
  await fire("before", "manual");
  assert.equal(reg.isInspection("agent"), false);
  await fire("after", "manual");
});
