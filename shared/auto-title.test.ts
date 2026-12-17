import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { after, test } from "node:test";

const sourceDir = new URL("../", import.meta.url).href;
const loader = registerHooks({
  resolve(specifier, context, next) {
    if (
      context.parentURL?.startsWith(sourceDir) &&
      !context.parentURL.includes("/node_modules/") &&
      specifier.startsWith(".") &&
      !specifier.endsWith(".ts")
    ) {
      return next(specifier + ".ts", context);
    }
    return next(specifier, context);
  },
});
after(() => {
  loader.deregister();
});

const {
  AUTO_TITLE_SETTINGS_ID,
  DEFAULT_AUTO_TITLE_SETTINGS,
  autoTitleSettings,
  autoTitleSettingsSchema,
  formatAutoAgentTitle,
  isAlreadyFormattedAgentTitle,
  isDefaultDerivedAgentTitle,
  parseAutoTitleCategories,
  renameAgentTitleRpc,
} = await import("./auto-title");

test("autoTitleSettings defines host-scoped defaults and rename RPC contract", () => {
  assert.equal(autoTitleSettings.id, AUTO_TITLE_SETTINGS_ID);
  assert.equal(autoTitleSettings.scope, "host");
  assert.equal(autoTitleSettings.version, 1);
  assert.equal(renameAgentTitleRpc.name, "autotitle.rename");

  const defaults = autoTitleSettingsSchema.parse({});
  assert.deepEqual(defaults, DEFAULT_AUTO_TITLE_SETTINGS);
  assert.equal(defaults.enabled, true);
  assert.equal(defaults.formatTemplate, "{type}｜{topic}");
  assert.equal(defaults.maxLength, 24);
});

test("parseAutoTitleCategories splits, deduplicates, and falls back when empty", () => {
  assert.deepEqual(
    parseAutoTitleCategories("开发, 修复、排查｜开发；  评审 "),
    ["开发", "修复", "排查", "评审"],
  );
  assert.equal(parseAutoTitleCategories("   ").length, 8);
});

test("formatAutoAgentTitle formats category, topic, date token, and enforces maxLength", () => {
  const fixedNow = new Date(2026, 11, 17, 17, 15, 0);
  assert.equal(
    formatAutoAgentTitle({ type: "开发", topic: "「工作区自动标签」。" }, DEFAULT_AUTO_TITLE_SETTINGS, fixedNow),
    "开发｜工作区自动标签",
  );
  assert.equal(
    formatAutoAgentTitle(
      { type: "排查", topic: "运行状态异常" },
      { ...DEFAULT_AUTO_TITLE_SETTINGS, formatTemplate: "{date}｜{type}·{topic}" },
      fixedNow,
    ),
    "12-17｜排查·运行状态异常",
  );
  assert.equal(
    formatAutoAgentTitle(
      { type: "未知长类型名称超出限制", topic: "测试主题" },
      DEFAULT_AUTO_TITLE_SETTINGS,
      fixedNow,
    ),
    "开发｜测试主题",
  );
  assert.equal(
    formatAutoAgentTitle(
      { type: "开发", topic: "一个非常非常长的任务主题描述需要被优雅截断" },
      { ...DEFAULT_AUTO_TITLE_SETTINGS, maxLength: 14 },
      fixedNow,
    ),
    "开发｜一个非常非常长的任务主",
  );
  assert.equal(formatAutoAgentTitle({ type: "开发", topic: "   " }, DEFAULT_AUTO_TITLE_SETTINGS, fixedNow), null);
});

test("isAlreadyFormattedAgentTitle and isDefaultDerivedAgentTitle distinguish default prompt truncation from manual names", () => {
  assert.equal(isAlreadyFormattedAgentTitle("开发｜工作区自动标签"), true);
  assert.equal(isAlreadyFormattedAgentTitle("工厂｜编码·修复登录"), true);
  assert.equal(isAlreadyFormattedAgentTitle("[排查] 运行状态异常"), true);
  assert.equal(isAlreadyFormattedAgentTitle("12-17｜工作区讨论"), true);
  assert.equal(isAlreadyFormattedAgentTitle("为什么这个不在运行中"), false);

  assert.equal(isDefaultDerivedAgentTitle(null, "为什么这个不在运行中"), true);
  assert.equal(isDefaultDerivedAgentTitle("", "为什么这个不在运行中"), true);
  assert.equal(
    isDefaultDerivedAgentTitle(
      "软件工厂创建的workspace命名是不是应该固定一下格式...",
      "软件工厂创建的workspace命名是不是应该固定一下格式 ，不然和正常的混在一起了",
    ),
    true,
  );
  assert.equal(isDefaultDerivedAgentTitle("我的自定义会话标题", "为什么这个不在运行中"), false);
  assert.equal(isDefaultDerivedAgentTitle("开发｜工作区标签", "开发｜工作区标签"), false);
});
