import assert from "node:assert/strict";
import { after, test } from "node:test";
import { registerLocalTs } from "../../test-support/local-ts.mjs";

const loader = registerLocalTs();
after(() => loader.deregister());
const {
  BOT_ACTION_LABELS, BOT_AUTONOMY_LABELS, aggregateBotSignals, botAgentIndicator, botOnlyWorkspaceKeys, botOwnerIds,
  botProjectDisplayName, botStatus, buildBotProjectDisplayNameIndex, buildBotWorkspaceLookup, chunkBotGridRows,
  findActiveBotId, formatBotRpcError, formatUtcOffsetLabel, idleAdoptionBots, isAdoptable, isBotAgentUnread,
  isBotTopicActive, isDedicatedBotProject, isVisibleUnarchivedAgent, localClockToUtc, newBotDraft,
  normalizeProviderId, resolveBotProjectDisplayName, resolveExpandedBotId, resolveWorkspaceBot, sidebarBotTopics, sortBots,
  threadDisplayTitle, toggleExpandedBotId, transitionBotRuntime, utcClockToLocal,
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

test("botProjectDisplayName maps dedicated Bot projects under bots/, disambiguates prefixes, escapes slashes, and preserves unrelated projects", () => {
  const bots = [
    { id: "bot_aming123", name: "阿明" },
    { id: "bot_dup111aa", name: "助手" },
    { id: "bot_dup222bb", name: "助手" },
  ];
  const hostId = "host-1";

  assert.equal(
    botProjectDisplayName({ hostId, displayName: "custom-dir", rootPath: "/srv/data/bot-workspaces/bot_aming123" }, bots, hostId),
    "bots/阿明",
  );
  assert.equal(
    botProjectDisplayName({ hostId, displayName: "custom-dir", rootPath: "/srv/data/bot-workspaces/bot_aming123///" }, bots, hostId),
    "bots/阿明",
  );
  assert.equal(
    botProjectDisplayName({ hostId, displayName: "custom-dir", rootPath: "C:\\data\\bot-workspaces\\bot_aming123\\" }, bots, hostId),
    "bots/阿明",
  );
  assert.equal(
    botProjectDisplayName({ hostId, displayName: "bot_aming123", rootPath: "/srv/other/path" }, bots, hostId),
    "bot_aming123",
  );
  assert.equal(
    botProjectDisplayName({ hostId, displayName: "bot_aming123", rootPath: "/srv/data/my-bot-workspaces/bot_aming123" }, bots, hostId),
    "bot_aming123",
  );
  assert.equal(
    botProjectDisplayName({ hostId, displayName: "bot_aming123", rootPath: "/srv/custom/bot_aming123/" }, bots, hostId, "/srv/custom/"),
    "bots/阿明",
  );
  assert.equal(
    botProjectDisplayName({ hostId, displayName: "bot_aming123", rootPath: "/srv/custom/nested/bot_aming123" }, bots, hostId, "/srv/custom"),
    "bot_aming123",
  );
  assert.equal(
    botProjectDisplayName({ hostId, displayName: "bot_aming123", rootPath: "/srv/data/bot-workspaces/bot_aming123" }, bots, hostId, "/srv/custom"),
    "bots/阿明",
  );
  assert.equal(
    botProjectDisplayName({ hostId, displayName: "bot_aming123", rootPath: "" }, bots, hostId),
    "bots/阿明",
  );
  assert.equal(
    botProjectDisplayName({ hostId, displayName: "bot_aming123", rootPath: "   " }, bots, hostId),
    "bots/阿明",
  );
  assert.equal(
    botProjectDisplayName({ hostId, displayName: "bot_aming123", rootPath: null }, bots, hostId),
    "bots/阿明",
  );
  assert.equal(
    botProjectDisplayName({ hostId, displayName: "bot_aming123", rootPath: "/" }, bots, hostId),
    "bot_aming123",
  );
  assert.equal(
    botProjectDisplayName({ hostId, displayName: "poyokon/阿明", rootPath: "/srv/data/bot-workspaces/bot_aming123" }, bots, hostId),
    "poyokon/阿明",
  );
  assert.equal(
    botProjectDisplayName({ hostId, displayName: "bots/workspaces", rootPath: "/srv/data/bot-workspaces/bot_aming123" }, bots, hostId),
    "bots/workspaces",
  );

  const dupA = botProjectDisplayName({ hostId, displayName: "bot_dup111aa", rootPath: "/srv/data/bot-workspaces/bot_dup111aa" }, bots, hostId);
  const dupB = botProjectDisplayName({ hostId, displayName: "bot_dup222bb", rootPath: "/srv/data/bot-workspaces/bot_dup222bb" }, bots, hostId);
  assert.notEqual(dupA, dupB);
  assert.equal(dupA, "bots/助手 (bot_dup1)");
  assert.equal(dupB, "bots/助手 (bot_dup2)");

  const prefixBots = [{ id: "abc123", name: "助手" }, { id: "abc123456", name: "助手" }];
  assert.equal(
    botProjectDisplayName({ hostId, displayName: "abc123", rootPath: "/srv/bot-workspaces/abc123" }, prefixBots, hostId),
    "bots/助手 (abc123)",
  );
  assert.equal(
    botProjectDisplayName({ hostId, displayName: "abc123456", rootPath: "/srv/bot-workspaces/abc123456" }, prefixBots, hostId),
    "bots/助手 (abc1234)",
  );

  const slashBot = { id: "slash_1111", name: "研发/助手" };
  const slashOnlyBot = { id: "slash_only", name: "/" };
  const blankBot = { id: "blank_1111", name: "   " };
  assert.equal(
    botProjectDisplayName({ hostId, displayName: "slash_1111", rootPath: "/srv/bot-workspaces/slash_1111" }, [slashBot], hostId),
    "bots/研发／助手",
  );
  assert.equal(slashBot.name, "研发/助手");
  assert.equal(
    botProjectDisplayName({ hostId, displayName: "slash_only", rootPath: "/srv/bot-workspaces/slash_only" }, [slashOnlyBot], hostId),
    "bots/／",
  );
  assert.equal(
    botProjectDisplayName({ hostId, displayName: "blank_1111", rootPath: "/srv/bot-workspaces/blank_1111" }, [blankBot], hostId),
    "bots/blank_1111",
  );

  const slashCollideBots = [
    { id: "dev_aaa111", name: "研发/助手" },
    { id: "dev_bbb222", name: "研发／助手" },
  ];
  const slashA = botProjectDisplayName({ hostId, displayName: "dev_aaa111", rootPath: "/srv/bot-workspaces/dev_aaa111" }, slashCollideBots, hostId);
  const slashB = botProjectDisplayName({ hostId, displayName: "dev_bbb222", rootPath: "/srv/bot-workspaces/dev_bbb222" }, slashCollideBots, hostId);
  assert.notEqual(slashA, slashB);
  assert.equal(slashA, "bots/研发／助手 (dev_aa)");
  assert.equal(slashB, "bots/研发／助手 (dev_bb)");

  const duplicatedIdBots = [
    { id: "same_id", name: "一" },
    { id: "same_id", name: "二" },
  ];
  assert.equal(
    botProjectDisplayName({ hostId, displayName: "same_id", rootPath: "" }, duplicatedIdBots, hostId),
    "same_id",
  );
  assert.equal(
    botProjectDisplayName({ hostId, displayName: "same_id", rootPath: "/srv/bot-workspaces/same_id" }, duplicatedIdBots, hostId),
    "same_id",
  );

  const reversedIndex = buildBotProjectDisplayNameIndex([...bots].reverse());
  assert.equal(
    resolveBotProjectDisplayName({ hostId, displayName: "bot_dup111aa", rootPath: "/srv/data/bot-workspaces/bot_dup111aa" }, reversedIndex, hostId),
    dupA,
  );
  assert.equal(
    botProjectDisplayName({ hostId: "host-2", displayName: "bot_aming123", rootPath: "/srv/data/bot-workspaces/bot_aming123" }, bots, hostId),
    "bot_aming123",
  );
  assert.equal(
    botProjectDisplayName({ hostId, displayName: "bot_aming123", rootPath: "/srv/data/bot-workspaces/bot_aming123" }, bots, null),
    "bot_aming123",
  );
  assert.equal(
    botProjectDisplayName({ hostId, displayName: "my-bot_aming123", rootPath: "/srv/data/my-bot_aming123" }, bots, hostId),
    "my-bot_aming123",
  );
  assert.equal(
    botProjectDisplayName({ hostId, displayName: "paseo-plus", rootPath: "/srv/repos/paseo-plus" }, bots, hostId),
    "paseo-plus",
  );
});

test("isDedicatedBotProject matches Bot workspaces even when displayName contains slashes and rejects unrelated paths or hosts", () => {
  const bots = [
    { id: "bot-aming-poyokon", name: "阿明" },
    { id: "bot_dup111aa", name: "助手" },
    { id: "bot_dup222bb", name: "助手" },
  ];
  const hostId = "host-1";
  const defaultIndex = buildBotProjectDisplayNameIndex(bots);
  const customIndex = buildBotProjectDisplayNameIndex(bots, "/srv/custom-bots/");

  assert.equal(
    isDedicatedBotProject(
      { hostId, displayName: "bots/阿明", rootPath: "/srv/data/bot-workspaces/bot-aming-poyokon" },
      defaultIndex,
      hostId,
    ),
    true,
  );
  assert.equal(
    isDedicatedBotProject(
      { hostId, displayName: "poyokon/阿明", rootPath: "/srv/data/bot-workspaces/bot-aming-poyokon///" },
      defaultIndex,
      hostId,
    ),
    true,
  );
  assert.equal(
    isDedicatedBotProject(
      { hostId, displayName: "bot-aming-poyokon", rootPath: "C:\\data\\bot-workspaces\\bot-aming-poyokon\\" },
      defaultIndex,
      hostId,
    ),
    true,
  );
  assert.equal(
    isDedicatedBotProject(
      { hostId, displayName: "bots/阿明", rootPath: "/srv/custom-bots/bot-aming-poyokon/" },
      customIndex,
      hostId,
    ),
    true,
  );
  assert.equal(
    isDedicatedBotProject(
      { hostId, displayName: "bots/阿明", rootPath: "/srv/data/bot-workspaces/bot-aming-poyokon" },
      customIndex,
      hostId,
    ),
    true,
  );
  assert.equal(
    isDedicatedBotProject(
      { hostId, displayName: "bot-aming-poyokon", rootPath: "" },
      defaultIndex,
      hostId,
    ),
    true,
  );
  assert.equal(
    isDedicatedBotProject(
      { hostId, displayName: "bots/阿明", rootPath: "   " },
      defaultIndex,
      hostId,
    ),
    true,
  );
  assert.equal(
    isDedicatedBotProject(
      { hostId, displayName: "bots/助手 (bot_dup1)", rootPath: null },
      defaultIndex,
      hostId,
    ),
    true,
  );

  assert.equal(
    isDedicatedBotProject(
      { hostId, displayName: "bots/阿明", rootPath: "/srv/other/path" },
      defaultIndex,
      hostId,
    ),
    false,
  );
  assert.equal(
    isDedicatedBotProject(
      { hostId, displayName: "bot-aming-poyokon", rootPath: "/srv/other/path" },
      defaultIndex,
      hostId,
    ),
    false,
  );
  assert.equal(
    isDedicatedBotProject(
      { hostId, displayName: "bots/阿明", rootPath: "/srv/data/my-bot-workspaces/bot-aming-poyokon" },
      defaultIndex,
      hostId,
    ),
    false,
  );
  assert.equal(
    isDedicatedBotProject(
      { hostId, displayName: "bots/阿明", rootPath: "/srv/custom-bots/nested/bot-aming-poyokon" },
      customIndex,
      hostId,
    ),
    false,
  );
  assert.equal(
    isDedicatedBotProject(
      { hostId, displayName: "bots/阿明", rootPath: "/srv/data/bot-workspaces/unknown-bot" },
      defaultIndex,
      hostId,
    ),
    false,
  );
  assert.equal(
    isDedicatedBotProject(
      { hostId, displayName: "bots/阿明", rootPath: "/" },
      defaultIndex,
      hostId,
    ),
    false,
  );
  assert.equal(
    isDedicatedBotProject(
      { hostId: "host-2", displayName: "bots/阿明", rootPath: "/srv/data/bot-workspaces/bot-aming-poyokon" },
      defaultIndex,
      hostId,
    ),
    false,
  );
  assert.equal(
    isDedicatedBotProject(
      { hostId, displayName: "bots/阿明", rootPath: "/srv/data/bot-workspaces/bot-aming-poyokon" },
      defaultIndex,
      null,
    ),
    false,
  );
  assert.equal(
    isDedicatedBotProject(
      { hostId, displayName: "paseo-plus", rootPath: "" },
      defaultIndex,
      hostId,
    ),
    false,
  );
  assert.equal(
    isDedicatedBotProject(
      { hostId, displayName: "bots/阿明", rootPath: "/srv/data/bot-workspaces/bot-aming-poyokon" },
      buildBotProjectDisplayNameIndex([]),
      hostId,
    ),
    false,
  );
});

test("botAgentIndicator and aggregateBotSignals prioritize permission > error > running > idle > muted and count unread threads", () => {
  assert.deepEqual(botAgentIndicator({ status: "running", attentionReason: "permission" }), { label: "待审批", tone: "warning" });
  assert.deepEqual(botAgentIndicator({ status: "error", attentionReason: null }), { label: "在线，有错误", tone: "danger" });
  assert.deepEqual(botAgentIndicator({ status: "running" }), { label: "运行中", tone: "info" });
  assert.deepEqual(botAgentIndicator({ status: "initializing" }), { label: "运行中", tone: "info" });
  assert.deepEqual(botAgentIndicator({ status: "idle" }), { label: "空闲", tone: "success" });
  assert.deepEqual(botAgentIndicator({ status: "closed" }), { label: "待命", tone: "muted" });
  assert.deepEqual(botAgentIndicator(null), { label: "待命", tone: "muted" });

  assert.deepEqual(aggregateBotSignals([]), { label: "待命", tone: "muted", unreadCount: 0 });
  assert.deepEqual(
    aggregateBotSignals([{ tone: "muted", unread: false }, { tone: "success", unread: true }]),
    { label: "空闲", tone: "success", unreadCount: 1 },
  );
  assert.deepEqual(
    aggregateBotSignals([{ tone: "success", unread: true }, { tone: "info", unread: true }]),
    { label: "运行中", tone: "info", unreadCount: 2 },
  );
  assert.deepEqual(
    aggregateBotSignals([{ tone: "info", unread: false }, { tone: "danger", unread: true }]),
    { label: "在线，有错误", tone: "danger", unreadCount: 1 },
  );
  assert.deepEqual(
    aggregateBotSignals([{ tone: "danger", unread: false }, { tone: "warning", unread: true }]),
    { label: "待审批", tone: "warning", unreadCount: 1 },
  );
});

test("isBotAgentUnread relies on live Paseo requiresAttention and excludes closed or background agents", () => {
  assert.equal(isBotAgentUnread({ status: "idle", requiresAttention: true, background: false }), true);
  assert.equal(isBotAgentUnread({ status: "running", requiresAttention: true, background: false }), true);
  assert.equal(isBotAgentUnread({ status: "error", requiresAttention: true, background: false }), true);
  assert.equal(isBotAgentUnread({ status: "idle", requiresAttention: false, background: false }), false);
  assert.equal(isBotAgentUnread({ status: "closed", requiresAttention: true, background: false }), false);
  assert.equal(isBotAgentUnread({ status: "idle", requiresAttention: true, background: true }), false);
  assert.equal(isBotAgentUnread(null), false);
  assert.equal(isBotAgentUnread(undefined), false);
});

test("chunkBotGridRows splits bots into fixed-width grid rows safely", () => {
  assert.deepEqual(chunkBotGridRows([]), []);
  assert.deepEqual(chunkBotGridRows(["a"]), [["a"]]);
  assert.deepEqual(chunkBotGridRows(["a", "b", "c", "d", "e"]), [["a", "b"], ["c", "d"], ["e"]]);
  assert.deepEqual(chunkBotGridRows(["a", "b", "c", "d", "e", "f"]), [["a", "b"], ["c", "d"], ["e", "f"]]);
  assert.deepEqual(chunkBotGridRows(["a", "b", "c"], 0), [["a"], ["b"], ["c"]]);
});

test("sidebar topics preserve an existing legacy active conversation and exclude ended threads", () => {
  assert.deepEqual(sidebarBotTopics(bot).map(({ agentId }) => agentId), ["active", "old"]);
  const endedActive = { ...bot.threads[0], agentId: "active", endedAt: date };
  assert.deepEqual(sidebarBotTopics({ ...bot, threads: [...bot.threads, endedActive] })
    .map(({ agentId }) => agentId), ["old"]);
  assert.deepEqual(sidebarBotTopics({ ...bot, activeAgentId: "old" }).map(({ agentId }) => agentId), ["old"]);
});

test("toggleExpandedBotId and resolveExpandedBotId maintain single-bot accordion invariants", () => {
  assert.equal(toggleExpandedBotId(null, "bot-1"), "bot-1");
  assert.equal(toggleExpandedBotId("bot-1", "bot-2"), "bot-2");
  assert.equal(toggleExpandedBotId("bot-2", "bot-2"), null);

  const visible = [{ id: "bot-1" }, { id: "bot-2" }];
  assert.equal(resolveExpandedBotId(null, visible), null);
  assert.equal(resolveExpandedBotId("bot-2", visible), "bot-2");
  assert.equal(resolveExpandedBotId("bot-3", visible), null);
  assert.equal(resolveExpandedBotId("bot-2", [{ id: "bot-1" }]), null);
});

test("findActiveBotId and isBotTopicActive resolve live focused bot and topic", () => {
  const bots = [
    { id: "bot-a", activeAgentId: "agent-a1", threads: [{ agentId: "agent-a1" }, { agentId: "agent-a2" }] },
    { id: "bot-b", activeAgentId: "agent-b1", threads: [] },
  ];
  assert.equal(findActiveBotId(bots, null), null);
  assert.equal(findActiveBotId(bots, "   "), null);
  assert.equal(findActiveBotId(bots, "agent-a2"), "bot-a");
  assert.equal(findActiveBotId(bots, "agent-b1"), "bot-b");
  assert.equal(findActiveBotId(bots, "other-agent"), null);

  // Open A, expand B without navigating, then expand A again.
  const focused = "agent-a2";
  assert.equal(isBotTopicActive("agent-a2", focused), true);
  assert.equal(isBotTopicActive("agent-b1", focused), false);
  assert.equal(isBotTopicActive("agent-a2", focused), true);
  assert.equal(isBotTopicActive("agent-a1", focused), false);
  assert.equal(isBotTopicActive("agent-a1", null), false);
});

test("buildBotWorkspaceLookup and resolveWorkspaceBot match by metadata or thread workspace scoped to host", () => {
  const ming = {
    id: "bot-ming",
    name: "阿明",
    avatar: { kind: "icon" as const, value: "Bot", accent: "#6366F1" },
    threads: [{ workspaceId: "ws-thread-1" }],
  };
  const an = {
    id: "bot-an",
    name: "小安",
    avatar: { kind: "emoji" as const, value: "🛡️", accent: "#F59E0B" },
    threads: [],
  };
  const lookup = buildBotWorkspaceLookup([ming, an], "host-a");

  assert.equal(
    resolveWorkspaceBot(
      { ref: { key: JSON.stringify(["host-a", "ws-meta-only"]) }, hostId: "host-a", metadata: { [BOT_ID_METADATA_KEY]: "bot-an" } },
      lookup,
      "host-a",
    )?.name,
    "小安",
  );
  assert.equal(
    resolveWorkspaceBot(
      { ref: { key: JSON.stringify(["host-a", "ws-thread-1"]) }, hostId: "host-a", metadata: null },
      lookup,
      "host-a",
    )?.name,
    "阿明",
  );
  assert.equal(
    resolveWorkspaceBot(
      { ref: { key: JSON.stringify(["host-b", "ws-thread-1"]) }, hostId: "host-b", metadata: { [BOT_ID_METADATA_KEY]: "bot-ming" } },
      lookup,
      "host-a",
    ),
    null,
  );
  assert.equal(
    resolveWorkspaceBot(
      { ref: { key: JSON.stringify(["host-a", "ws-ordinary"]) }, hostId: "host-a", metadata: { [BOT_ID_METADATA_KEY]: "deleted-bot" } },
      lookup,
      "host-a",
    ),
    null,
  );
});

const { createBotLauncher, launchBot } = await import("./launch");

test("Bot shortcuts navigate once on the correct host without putting message data in URLs", async () => {
  const screens: unknown[] = [];
  const launcher = createBotLauncher(screen => screens.push(screen));
  await launchBot({
    id: "bot", hostId: "h", botHostId: "h", current: () => true,
    ensure: async ({ id }) => { assert.equal(id, "bot"); return { agentId: "active" }; },
    open: launcher.open,
  });
  assert.deepEqual(screens, [{ screenId: "bots", params: { launch: "1" } }]);
  assert.equal(launcher.take("1", "other"), undefined);
  assert.deepEqual(launcher.take("1", "h"), { agentId: "active", serverId: "h" });
  assert.equal(launcher.take("1", "h"), undefined);
});

function botLaunchFixture() {
  const events: string[] = [];
  const input = {
    id: "bot", hostId: "h", botHostId: "h", current: () => true,
    ensure: async () => { events.push("ensure"); return { agentId: "active" }; },
    open: (id: string, host: string) => { events.push(`open ${id} ${host}`); },
    message: {
      text: " hello ", draft: () => " hello ",
      send: async (id: string, text: string) => { events.push(`send ${id} ${text}`); },
      clear: () => { events.push("clear"); },
    },
  };
  return { events, input };
}

test("Bot composer sends original text to ensured agent before clearing and opening", async () => {
  const { events, input } = botLaunchFixture();
  await launchBot(input);
  assert.deepEqual(events, ["ensure", "send active  hello ", "clear", "open active h"]);
});

test("Bot composer rejects empty drafts and foreign hosts before creating a session", async () => {
  const { events, input } = botLaunchFixture();
  await launchBot({ ...input, botHostId: "other" });
  input.message.text = "   ";
  await launchBot(input);
  assert.deepEqual(events, []);
});

test("Bot composer stops when the host or draft changes during ensure", async () => {
  const { events, input } = botLaunchFixture();
  input.current = () => !events.length;
  await launchBot(input);
  input.current = () => true;
  input.message.draft = () => "edited";
  await assert.rejects(launchBot(input), /草稿已修改/);
  assert.deepEqual(events, ["ensure", "ensure"]);
});

test("Bot composer preserves drafts on failure or edits during delivery", async () => {
  const { events, input } = botLaunchFixture();
  input.message.send = async () => { throw new Error("offline"); };
  await assert.rejects(launchBot(input), /offline/);
  input.message.send = async () => { input.message.draft = () => "next"; };
  await launchBot(input);
  assert.deepEqual(events, ["ensure", "ensure"]);
});
