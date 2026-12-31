import assert from "node:assert/strict";
import { after, test } from "node:test";
import { registerLocalTs } from "../../test-support/local-ts.mjs";

const loader = registerLocalTs();
after(() => loader.deregister());
const {
  BOT_ACTION_LABELS, BOT_AUTONOMY_LABELS, aggregateBotSignals, botAgentIndicator, botOnlyWorkspaceKeys, botOwnerIds,
  botProjectDisplayName, botStatus, buildBotProjectDisplayNameIndex, buildBotWorkspaceLookup, chunkBotGridRows,
  formatBotRpcError, formatUtcOffsetLabel, idleAdoptionBots, isAdoptable, isBotAgentUnread,
  isBotWorkspaceProjectPath, isDedicatedBotProject, isVisibleUnarchivedAgent, localClockToUtc, newBotDraft,
  normalizeProviderId, resolveBotProjectDisplayName, resolveWorkspaceBot, sidebarBotTopics, sortBots,
  threadDisplayTitle, transitionBotRuntime, utcClockToLocal,
} = await import("./model");
const { BOT_DEFAULT_ACTIONS, BOT_ID_METADATA_KEY, botRecordSchema } = await import("../../shared/bots");

const date = new Date().toISOString();
const bot = botRecordSchema.parse({
  ...newBotDraft(), name: "Z", id: "bot", runtime: { provider: "codex", model: "gpt-5" },
  activeAgentId: "active", threads: [{ agentId: "old", workspaceId: "workspace", createdAt: date }],
  createdAt: date, updatedAt: date, pinned: true,
});

test("new Bot forms request confirmation without changing legacy record defaults", () => {
  assert.equal(newBotDraft().autonomy?.mode, "confirm_each_action");
  assert.equal(botRecordSchema.parse({ ...bot, autonomy: undefined }).autonomy.mode, "internal_autonomous");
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
    },
  );

  assert.deepEqual(
    transitionBotRuntime(current, { model: "gpt-5-mini", allowedThinkingOptionIds: ["low", "high"] }),
    {
      provider: "codex/gpt-5",
      model: "gpt-5-mini",
      thinkingOptionId: "high",
      modeId: "auto",
    },
  );

  assert.deepEqual(
    transitionBotRuntime(current, { model: "gpt-5-mini", allowedThinkingOptionIds: ["low", "medium"] }),
    {
      provider: "codex/gpt-5",
      model: "gpt-5-mini",
      modeId: "auto",
    },
  );

  assert.deepEqual(
    transitionBotRuntime(current, { model: "gpt-5-mini", thinkingOptionId: "medium", allowedThinkingOptionIds: ["low", "medium", "high"] }),
    {
      provider: "codex/gpt-5",
      model: "gpt-5-mini",
      thinkingOptionId: "high",
      modeId: "auto",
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

test("shared Bot roots get a grouped label without renaming custom paths or selected business projects", () => {
  const hostId = "local";
  const root = { hostId, displayName: "bots", rootPath: "/srv/custom/" };
  const index = buildBotProjectDisplayNameIndex([], "/srv/custom", "business");
  assert.equal(resolveBotProjectDisplayName(root, index, hostId), "bots/共享");
  assert.equal(botProjectDisplayName({ ...root, rootPath: "C:\\data\\bot-workspaces\\" }, [], hostId), "bots/共享");
  assert.equal(resolveBotProjectDisplayName({ ...root, displayName: "团队/助手" }, index, hostId), "团队/助手");
  assert.equal(resolveBotProjectDisplayName(root, index, "remote"), "bots");
  assert.equal(resolveBotProjectDisplayName(root, index, null), "bots");
  const business = { id: "business", hostId, displayName: "CRM", rootPath: "/srv/crm" };
  assert.equal(isDedicatedBotProject(business, index, hostId), true);
  assert.equal(resolveBotProjectDisplayName(business, index, hostId), "CRM");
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
  assert.equal(
    isDedicatedBotProject(
      { hostId, displayName: "bot-workspaces", rootPath: "/srv/data/bot-workspaces" },
      buildBotProjectDisplayNameIndex([]),
      hostId,
    ),
    true,
  );
  assert.equal(
    isDedicatedBotProject(
      { hostId, displayName: "custom-bots", rootPath: "/srv/custom-bots/" },
      customIndex,
      hostId,
    ),
    true,
  );
  assert.equal(
    isDedicatedBotProject(
      { id: "prj_shared", hostId, displayName: "Shared", rootPath: "/srv/other/path" },
      buildBotProjectDisplayNameIndex(bots, null, "prj_shared"),
      hostId,
    ),
    true,
  );
  assert.equal(
    resolveBotProjectDisplayName(
      { hostId, displayName: "bot-workspaces", rootPath: "/srv/data/bot-workspaces" },
      defaultIndex,
      hostId,
    ),
    "bots/共享",
  );
  assert.equal(
    isBotWorkspaceProjectPath("/srv/data/bot-workspaces"),
    true,
  );
  assert.equal(
    isBotWorkspaceProjectPath("/srv/data/bot-workspaces/bot-aming-poyokon/"),
    true,
  );
  assert.equal(
    isBotWorkspaceProjectPath("/srv/custom-bots/bot-aming", "/srv/custom-bots/"),
    true,
  );
  assert.equal(
    isBotWorkspaceProjectPath("/srv/repos/petauron/dev/telegram-bot"),
    false,
  );
  assert.equal(
    isBotWorkspaceProjectPath("/srv/repos/zhenyuan/dev/ai-review-bot"),
    false,
  );
  assert.equal(
    isBotWorkspaceProjectPath("/srv/data/my-bot-workspaces/bot-aming-poyokon"),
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

const { createBotLauncher, focusTopicComposer, isDraftSendShortcut, launchBot, trackDraftRoute, waitForTopicComposer } = await import("./launch");

test("Bot shortcuts target a host-scoped inline chat without putting message data in URLs", async () => {
  const screens: unknown[] = [];
  const launcher = createBotLauncher(screen => screens.push(screen));
  await launchBot({
    id: "bot", hostId: "h", botHostId: "h", current: () => true,
    ensure: async ({ id }) => { assert.equal(id, "bot"); return { agentId: "active" }; },
    open: launcher.open,
  });
  assert.deepEqual(screens, [{ screenId: "bots", params: { hostId: "h", botId: "bot", chatId: "active" } }]);
  launcher.reply("h", "bot", "active").text = "private";
  assert.equal(launcher.reply("other", "bot", "active").text, "");
  assert.equal(launcher.reply("h", "bot", "next").text, "");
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


test("lightweight topic drafts are scoped to host, Bot and draft, and can be discarded locally", async () => {
  let params: Record<string, string> = {};
  const routed = createBotLauncher(screen => { params = screen.params ?? {}; });
  routed.openDraft("h", "a", { provider: "codex", model: "model" }, "text");
  const draftId = params.draftId;
  const draft = routed.getDraft("h", "a", draftId)!;
  assert.equal(draft.text, "text");
  assert.equal(routed.getDraft("other", "a", draftId), undefined);
  assert.equal(routed.getDraft("h", "b", draftId), undefined);
  routed.openDraft("h", "a", { provider: "codex", model: "different" }, "new");
  assert.equal(params.draftId, draftId);
  routed.discard(draft);
  assert.equal(routed.getDraft("h", "a", draftId), undefined);
  routed.openDraft("h", "a", { provider: "codex", model: "model" });
  assert.notEqual(params.draftId, draftId);
});

test("two mounted draft views share updates and back navigation preserves the latest edit", async () => {
  let id = "";
  const launcher = createBotLauncher(screen => { id = screen.params?.draftId ?? ""; });
  launcher.openDraft("host", "bot", { provider: "codex", model: "model" });
  const draft = launcher.getDraft("host", "bot", id)!;
  const sidebar = Symbol();
  const management = Symbol();
  const sidebarValues: string[] = [];
  const managementValues: string[] = [];
  const leaveSidebar = launcher.mount(draft, sidebar);
  const unsubscribeSidebar = launcher.subscribe(() => sidebarValues.push(draft.text));
  const initialRevision = launcher.revision();
  draft.text = "A";
  launcher.publish();
  launcher.openDraft("host", "bot", { provider: "codex", model: "model" });
  assert.equal(launcher.getDraft("host", "bot", id), draft);
  assert.notEqual(launcher.revision(), initialRevision);
  const leaveManagement = launcher.mount(draft, management);
  const unsubscribeManagement = launcher.subscribe(() => managementValues.push(draft.text));
  assert.equal(launcher.owns(draft, sidebar), false);
  draft.text = "B";
  launcher.publish();
  assert.equal(sidebarValues.at(-1), "B");
  assert.equal(managementValues.at(-1), "B");
  leaveManagement();
  leaveSidebar();
  await Promise.resolve();
  launcher.openDraft("host", "bot", { provider: "codex", model: "model" });
  assert.equal(launcher.getDraft("host", "bot", id)?.text, "B");
  unsubscribeSidebar();
  unsubscribeManagement();
});

test("old recovery and late sends stay isolated when a new draft opens", () => {
  let id = "";
  const launcher = createBotLauncher(screen => { id = screen.params?.draftId ?? ""; });
  launcher.openDraft("host", "bot", { provider: "codex", model: "model" }, "original");
  const original = launcher.getDraft("host", "bot", id)!;
  original.operation = "text";
  original.error = "response lost";
  launcher.openDraft("host", "bot", { provider: "codex", model: "model" });
  const replacement = launcher.getDraft("host", "bot", id)!;
  assert.notEqual(replacement, original);
  assert.deepEqual(launcher.recoveries("host"), [original]);
  assert.deepEqual(launcher.recoveries("foreign"), []);
  launcher.complete(original);
  assert.equal(launcher.getActive("host", "bot"), replacement);
  assert.equal(launcher.getDraft("host", "bot", original.id), undefined);
  assert.equal(original.text, "");
});

test("leaving a mounted draft invalidates late navigation even after returning to its URL", async () => {
  const draftUrl = "https://preview.example/bots?draftId=draft-test";
  let href = draftUrl;
  const events = new EventTarget();
  const route = trackDraftRoute(() => href, listener => {
    events.addEventListener("route", listener);
    return () => events.removeEventListener("route", listener);
  });
  let resumed = false;
  const lateResult = Promise.resolve().then(() => { resumed = route.current(); });
  assert.equal(route.current(), true);
  href = "https://preview.example/software-factory-hub";
  events.dispatchEvent(new Event("route"));
  href = draftUrl;
  events.dispatchEvent(new Event("route"));
  await lateResult;
  assert.equal(resumed, false);
  route.dispose();
});

test("a new topic during submission can be edited without giving either old page control", () => {
  let id = "";
  const launcher = createBotLauncher(screen => { id = screen.params?.draftId ?? ""; });
  launcher.openDraft("host", "bot", { provider: "codex", model: "model" }, "first");
  const first = launcher.getDraft("host", "bot", id)!;
  const firstView = Symbol();
  launcher.mount(first, firstView);
  first.busy = "submit";
  first.operation = "text";
  launcher.openDraft("host", "bot", { provider: "codex", model: "model" });
  const second = launcher.getDraft("host", "bot", id)!;
  assert.notEqual(second, first);
  assert.equal(second.text, "");
  const secondView = Symbol();
  const unmount = launcher.mount(second, secondView);
  assert.equal(launcher.owns(first, firstView), false);
  assert.equal(launcher.owns(second, secondView), true);
  unmount();
  assert.equal(launcher.owns(first, firstView), true);
  launcher.complete(first);
  assert.equal(launcher.getActive("host", "bot"), second);
});

test("native handoff waits for focus, restores a rebuilt input, and preserves native edits", async () => {
  const events: string[] = [];
  const text = " draft ";
  const composer = {
    prompt: "native draft",
    setPrompt(text: string) { this.prompt = text; events.push(text); },
    async focus() { events.push("focus"); if (events.length === 1) throw new Error("blurred"); },
  };
  await assert.rejects(focusTopicComposer(text, composer), /已有文字/);
  assert.deepEqual(events, []);
  composer.prompt = "";
  await assert.rejects(focusTopicComposer(text, composer, undefined, undefined, async () => {}), /blurred/);
  assert.deepEqual(events, ["focus"]);
  const rebuilt = { ...composer };
  await focusTopicComposer(text, composer, () => rebuilt);
  assert.deepEqual(events, ["focus", "focus", text, "focus"]);
  assert.equal(rebuilt.prompt, text);
  rebuilt.prompt = "edited natively";
  await assert.rejects(focusTopicComposer(text, composer, () => rebuilt), /已有文字/);
  await focusTopicComposer("   ", composer, () => rebuilt);
  assert.equal(rebuilt.prompt, "edited natively");
  rebuilt.prompt = "";
  await assert.rejects(focusTopicComposer(text, composer, () => rebuilt, async () => false), /尚未确认/);
});

test("attachment handoff restores one rebuilt input and puts the cursor at the end", async () => {
  const text = "unsent draft";
  const selections: unknown[] = [];
  let writes = 0;
  const first = {
    prompt: "",
    setPrompt(value: string) { this.prompt = value; writes++; },
    async focus(options?: { selection?: { start: number; end: number } }) { selections.push(options?.selection); },
  };
  const second = { ...first };
  let active = first;
  await focusTopicComposer(text, first, () => active, undefined, async () => { active = second; });
  assert.equal(writes, 2);
  assert.deepEqual(selections, [undefined, { start: text.length, end: text.length }, { start: text.length, end: text.length }]);
  assert.equal(second.prompt, text);
  await focusTopicComposer(text, second, () => second, undefined, async () => {});
  assert.equal(writes, 2);
  assert.equal(selections.at(-1), undefined);
});

test("attachment handoff can recover from a focus failure when a new empty composer mounts", async () => {
  let focused = 0;
  const rebuilt = {
    prompt: "",
    setPrompt(value: string) { this.prompt = value; },
    async focus() { focused++; },
  };
  const original = { ...rebuilt, async focus() { throw new Error("input unmounted"); } };
  let active: typeof rebuilt = original;
  await focusTopicComposer("preserved", original, () => active, undefined, async () => { active = rebuilt; });
  assert.equal(original.prompt, "");
  assert.equal(rebuilt.prompt, "preserved");
  assert.equal(focused, 2);
});

test("attachment handoff waits for host verification and its matching native composer", async () => {
  let refreshed = false;
  let updates = 0;
  type ComposerSource = Parameters<typeof waitForTopicComposer>[0]["composers"];
  const composer = {
    context: "agent", agent: { metadata: { [BOT_ID_METADATA_KEY]: "bot" } },
  } as unknown as ReturnType<ComposerSource>[number];
  const foreign = {
    ...composer, agent: { ...composer.agent, metadata: { [BOT_ID_METADATA_KEY]: "other" } },
  };
  const deps = {
    agentId: "created-agent", botId: "bot",
    current: () => true,
    composers(selector: Parameters<ComposerSource>[0]) {
      assert.deepEqual(selector, { agentId: "created-agent" });
      return !refreshed ? [] : updates < 18 ? [foreign] : [foreign, composer];
    },
    async verifyAgent() { return refreshed = updates >= 4; },
  };
  assert.equal(await waitForTopicComposer(deps, async () => { updates++; }), composer);
  assert.equal(updates, 18);
  updates = 0;
  refreshed = false;
  assert.equal(await waitForTopicComposer({ ...deps, current: () => updates === 0 }, async () => { updates++; }), undefined);
  assert.equal(updates, 1);
});

test("draft send shortcut supports Ctrl and Command while preserving IME and plain Enter", () => {
  assert.equal(isDraftSendShortcut({ key: "Enter", ctrlKey: true }), true);
  assert.equal(isDraftSendShortcut({ key: "Enter", metaKey: true }), true);
  assert.equal(isDraftSendShortcut({ key: "Enter" }), false);
  assert.equal(isDraftSendShortcut({ key: "Enter", ctrlKey: true, isComposing: true }), false);
  assert.equal(isDraftSendShortcut({ key: "Enter", ctrlKey: true, keyCode: 229 }), false);
  assert.equal(isDraftSendShortcut({ key: "Enter", ctrlKey: true, repeat: true }), false);
});

test("pending Bot titles yield to manual topic and agent names", () => {
  const meta = { "paseo-plus.auto-title.pending": { original: "question", generated: "suggested" } };
  assert.equal(threadDisplayTitle({ agentId: "a" }, 0, "question", "Bot", meta), "suggested");
  assert.equal(threadDisplayTitle({ agentId: "a" }, 0, "edited", "Bot", meta), "edited");
  assert.equal(threadDisplayTitle({ agentId: "a", title: "chosen" }, 0, "question", "Bot", meta), "chosen");
});

test("reply cleanup only evicts unused empty entries and runs again after late completion", async () => {
  const launcher = createBotLauncher(() => {});
  const read = () => launcher.reply("host", "bot", "topic");
  const empty = read();
  const unsubscribe = empty.subscribe(() => {});
  const second = empty.subscribe(() => {});
  unsubscribe();
  await Promise.resolve();
  assert.equal(read(), empty);
  second();
  await Promise.resolve();
  const draft = read();
  assert.notEqual(draft, empty);
  draft.text = "unsent";
  draft.subscribe(() => {})();
  await Promise.resolve();
  assert.equal(read(), draft);
  draft.text = "";
  draft.uncertain = "receipt";
  draft.publish();
  assert.equal(read(), draft);
  draft.uncertain = undefined;
  draft.busy = true;
  draft.publish();
  assert.equal(read(), draft);
  draft.busy = false;
  draft.publish();
  assert.notEqual(read(), draft);
});

test("cross-provider transitions select only safe target modes", () => {
  const current = { provider: "codex", model: "gpt", modeId: "full-access", options: { old: true } };
  const next = { provider: "antigravity", model: "gemini", thinkingOptionId: "medium" };
  assert.deepEqual(transitionBotRuntime(current, { ...next, modes: [{ id: "full-access" }] }), next);
  assert.deepEqual(transitionBotRuntime(current, { ...next, modes: [{ id: "default", isUnattended: true }, { id: "ask" }] }),
    { ...next, modeId: "ask" });
});

test("same-provider model changes discard old options and preserve compatible thinking and mode", () => {
  const current = { provider: "codex", model: "old", thinkingOptionId: "high", modeId: "full-access", options: { fast: false } };
  const next = { model: "new", thinkingOptionId: "low" };
  for (const allowed of [["low"], ["low", "high"]]) {
    assert.deepEqual(transitionBotRuntime(current, { ...next, allowedThinkingOptionIds: allowed }),
      { provider: current.provider, modeId: current.modeId, model: "new", thinkingOptionId: allowed.includes("high") ? "high" : "low" });
  }
});
