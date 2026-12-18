import assert from "node:assert/strict";
import { after, test } from "node:test";
import { registerLocalTs } from "../../test-support/local-ts.mjs";

const loader = registerLocalTs();
after(() => loader.deregister());
const { botOnlyWorkspaceKeys, botOwnerIds, botStatus, idleAdoptionBots, isAdoptable, isVisibleUnarchivedAgent, newBotDraft, sortBots } = await import("./model");
const { BOT_ID_METADATA_KEY, botRecordSchema } = await import("../../shared/bots");

const date = new Date().toISOString();
const bot = botRecordSchema.parse({
  ...newBotDraft(), name: "Z", id: "bot", runtime: { provider: "codex", model: "gpt-5" },
  activeAgentId: "active", threads: [{ agentId: "old", workspaceId: "workspace", createdAt: date }],
  createdAt: date, updatedAt: date, pinned: true,
});

test("pinned Bots sort first and thread ownership includes prior threads", () => {
  assert.deepEqual(sortBots([{ ...bot, id: "other", name: "A", pinned: false }, bot]).map(({ id }) => id), ["bot", "other"]);
  assert.deepEqual([...botOwnerIds([bot])], ["old", "active"]);
  assert.deepEqual([...botOnlyWorkspaceKeys(["only", "mixed", "only"], ["mixed", "ordinary"])], ["only"]);
});

test("adoption list searches titles and IDs, excludes protected and already bound sessions", () => {
  const owned = botOwnerIds([bot]);
  const current = { id: "client-123", title: "Useful Session", status: "running" };
  assert.equal(isAdoptable(current, [bot], owned, " session "), true);
  assert.equal(isAdoptable(current, [bot], owned, "123"), true);
  assert.equal(isAdoptable(current, [bot], owned, "missing"), false);
  for (const change of [
    { id: "old" }, { id: "active" }, { status: "closed" }, { archivedAt: date },
    { labels: { "paseo-plus.factory-run": "run" } }, { parentAgentId: "parent" },
    { metadata: { [BOT_ID_METADATA_KEY]: "bot" } },
  ]) assert.equal(isAdoptable({ ...current, ...change }, [bot], owned, ""), false);
  assert.equal(isAdoptable({ ...current, metadata: { [BOT_ID_METADATA_KEY]: "deleted" } }, [bot], owned, ""), true);
  assert.equal(botStatus("running").label, "运行中");
  assert.equal(botStatus("idle").label, "空闲");
  assert.equal(botStatus("error").label, "在线，有错误");
  assert.equal(botStatus("closed").label, "待命");
  assert.equal(botStatus(null).label, "待命");
});

test("adoption targets include missing and archived active threads but exclude visible closed threads", () => {
  const targets = [
    bot,
    { ...bot, id: "no-thread", activeAgentId: null },
    { ...bot, id: "missing", activeAgentId: "missing-thread" },
    { ...bot, id: "archived", activeAgentId: "archived-thread" },
  ];
  const visible = [
    { id: "active", status: "closed", archivedAt: null },
    { id: "archived-thread", status: "closed", archivedAt: date },
  ].filter(isVisibleUnarchivedAgent);
  assert.deepEqual(idleAdoptionBots(targets, visible).map(({ id }) => id), ["no-thread", "missing", "archived"]);
});
