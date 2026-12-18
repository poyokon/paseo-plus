import assert from "node:assert/strict";
import { after, test } from "node:test";
import { registerLocalTs } from "../../test-support/local-ts.mjs";

const loader = registerLocalTs();
after(() => loader.deregister());
const {
  BOT_ACTION_LABELS, BOT_AUTONOMY_LABELS, botOnlyWorkspaceKeys, botOwnerIds, botStatus, formatBotRpcError,
  formatUtcOffsetLabel, idleAdoptionBots, isAdoptable, isVisibleUnarchivedAgent, localClockToUtc, newBotDraft,
  normalizeProviderId, sortBots, threadDisplayTitle, transitionBotRuntime, utcClockToLocal,
} = await import("./model");
const { BOT_DEFAULT_ACTIONS, BOT_ID_METADATA_KEY, botRecordSchema } = await import("../../shared/bots");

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

test("formatBotRpcError strips Paseo RPC wrappers and falls back when empty", () => {
  assert.equal(
    formatBotRpcError(new Error("Request failed: Provider openai is not configured requestType=plugin.rpc.invoke.request code=handler_error")),
    "Provider openai is not configured",
  );
  assert.equal(
    formatBotRpcError(new Error("Request failed: 记忆疑似包含凭据或敏感信息，请移除后重试。 requestType=plugin.rpc.invoke.request code=handler_error")),
    "记忆疑似包含凭据或敏感信息，请移除后重试。",
  );
  assert.equal(formatBotRpcError("Error: Request failed: 连接超时 requestId=req-1 code=timeout"), "连接超时");
  assert.equal(formatBotRpcError({ message: "Invalid code=123 in payload" }), "Invalid code=123 in payload");
  assert.equal(formatBotRpcError("普通错误"), "普通错误");
  assert.equal(formatBotRpcError("Request failed:   requestType=plugin.rpc.invoke.request code=handler_error"), "操作失败，请稍后重试。");
  assert.equal(formatBotRpcError("", "自定义兜底"), "自定义兜底");
  assert.equal(formatBotRpcError(null, "自定义兜底"), "自定义兜底");
  assert.equal(formatBotRpcError(undefined), "操作失败，请稍后重试。");
  assert.equal(formatBotRpcError({}), "操作失败，请稍后重试。");
});

test("BOT_AUTONOMY_LABELS covers all four autonomy modes with distinct Chinese labels", () => {
  const keys = Object.keys(BOT_AUTONOMY_LABELS).sort();
  assert.deepEqual(keys, ["confirm_each_action", "custom", "internal_autonomous", "report_only"]);
  const values = Object.values(BOT_AUTONOMY_LABELS);
  assert.equal(new Set(values).size, 4);
  for (const label of values) assert.ok(label.trim().length > 0);
});

test("BOT_ACTION_LABELS covers all allowed actions with distinct non-empty labels", () => {
  const keys = Object.keys(BOT_ACTION_LABELS).sort();
  assert.deepEqual(keys, [...BOT_DEFAULT_ACTIONS].sort());
  const values = Object.values(BOT_ACTION_LABELS);
  assert.equal(new Set(values).size, BOT_DEFAULT_ACTIONS.length);
  for (const label of values) assert.ok(label.trim().length > 0);
});

test("transitionBotRuntime handles cross-provider, same-provider, manual model, and prefixed providers", () => {
  assert.equal(normalizeProviderId(" codex/gpt-5 "), "codex");
  assert.equal(normalizeProviderId("claude"), "claude");
  assert.equal(normalizeProviderId(""), "");

  const current = {
    provider: "codex/gpt-5",
    model: "gpt-5",
    thinkingOptionId: "high",
    modeId: "auto",
    options: { reasoning: true, effort: 3 },
  };

  assert.deepEqual(
    transitionBotRuntime(current, { provider: "claude", model: "claude-sonnet-4-5" }),
    { provider: "claude", model: "claude-sonnet-4-5" },
  );
  assert.deepEqual(
    transitionBotRuntime(current, { provider: "claude/sonnet", model: "sonnet", thinkingOptionId: "medium" }),
    { provider: "claude/sonnet", model: "sonnet", thinkingOptionId: "medium" },
  );

  assert.deepEqual(
    transitionBotRuntime(current, { provider: "codex", model: "gpt-5", thinkingOptionId: "low" }),
    {
      provider: "codex",
      model: "gpt-5",
      thinkingOptionId: "high",
      modeId: "auto",
      options: { reasoning: true, effort: 3 },
    },
  );

  assert.deepEqual(
    transitionBotRuntime(current, { provider: "codex", model: "o3-pro" }),
    {
      provider: "codex",
      model: "o3-pro",
      thinkingOptionId: "high",
      modeId: "auto",
      options: { reasoning: true, effort: 3 },
    },
  );

  assert.deepEqual(
    transitionBotRuntime(current, { model: "gpt-5-mini", allowedThinkingOptionIds: ["low", "high"] }),
    {
      provider: "codex/gpt-5",
      model: "gpt-5-mini",
      thinkingOptionId: "high",
      modeId: "auto",
      options: { reasoning: true, effort: 3 },
    },
  );

  assert.deepEqual(
    transitionBotRuntime(current, { model: "gpt-5-mini", allowedThinkingOptionIds: ["low", "medium"] }),
    {
      provider: "codex/gpt-5",
      model: "gpt-5-mini",
      modeId: "auto",
      options: { reasoning: true, effort: 3 },
    },
  );

  assert.deepEqual(
    transitionBotRuntime(current, { model: "gpt-5-mini", thinkingOptionId: "medium", allowedThinkingOptionIds: ["low", "medium", "high"] }),
    {
      provider: "codex/gpt-5",
      model: "gpt-5-mini",
      thinkingOptionId: "medium",
      modeId: "auto",
      options: { reasoning: true, effort: 3 },
    },
  );

  assert.deepEqual(
    transitionBotRuntime(current, { provider: "anthropic" }),
    { provider: "anthropic", model: "gpt-5" },
  );
});

test("quiet-hours clock helpers convert cleanly between local time and UTC", () => {
  assert.equal(utcClockToLocal("23:00", -480), "07:00");
  assert.equal(utcClockToLocal("08:00", -480), "16:00");
  assert.equal(localClockToUtc("23:00", -480), "15:00");
  assert.equal(localClockToUtc("08:00", -480), "00:00");
  assert.equal(localClockToUtc("23:00", 300), "04:00");
  assert.equal(utcClockToLocal("04:00", 300), "23:00");
  assert.equal(localClockToUtc("10:00", -330), "04:30");
  assert.equal(utcClockToLocal("04:30", -330), "10:00");
  assert.equal(localClockToUtc("09:15", 0), "09:15");
  assert.equal(localClockToUtc("25:00", -480), null);
  assert.equal(utcClockToLocal("not-a-time", -480), null);
  assert.equal(formatUtcOffsetLabel(0), "UTC");
  assert.equal(formatUtcOffsetLabel(-480), "UTC+8");
  assert.equal(formatUtcOffsetLabel(300), "UTC-5");
  assert.equal(formatUtcOffsetLabel(-330), "UTC+5:30");
});

test("threadDisplayTitle prefers explicit title, strips redundant botName prefix, and falls back to indexed label", () => {
  assert.equal(threadDisplayTitle({ agentId: "a1", title: "  登录排查  " }, 0, "阿明 · 其他标题", "阿明"), "登录排查");
  assert.equal(threadDisplayTitle({ agentId: "a1", title: "   " }, 0, "阿明 · 发布计划", "阿明"), "发布计划");
  assert.equal(threadDisplayTitle({ agentId: "a1" }, 0, "阿明 ·   ", "阿明"), "话题 1");
  assert.equal(threadDisplayTitle({ agentId: "a1" }, 1, "阿明", "阿明"), "话题 2");
  assert.equal(threadDisplayTitle({ agentId: "a1" }, 2, "独立标题", "阿明"), "独立标题");
  assert.equal(threadDisplayTitle({ agentId: "a1" }, 2, "阿明 · 子任务"), "阿明 · 子任务");
  assert.equal(threadDisplayTitle({ agentId: "a1" }, 4, null, "阿明"), "话题 5");
  assert.equal(threadDisplayTitle({ agentId: "a1" }, 0, undefined), "话题 1");
});
