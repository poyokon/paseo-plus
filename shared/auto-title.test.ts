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
  DEFAULT_AUTO_TITLE_CATEGORIES,
  DEFAULT_AUTO_TITLE_SETTINGS,
  DEFAULT_AUTO_TITLE_TEMPLATE,
  autoTitleSettings,
  autoTitleSettingsSchema,
  formatAutoAgentTitle,
  formatFreeAutoAgentTitle,
  isAlreadyFormattedAgentTitle,
  isDefaultDerivedAgentTitle,
  parseAutoTitleCategories,
  readPaseoTitlePromptRpc,
  renameAgentTitleRpc,
} = await import("./auto-title");

test("autoTitleSettings defines host-scoped defaults, v1->v2 migration, and RPC contracts", () => {
  assert.equal(autoTitleSettings.id, AUTO_TITLE_SETTINGS_ID);
  assert.equal(autoTitleSettings.scope, "host");
  assert.equal(autoTitleSettings.version, 2);
  assert.equal(renameAgentTitleRpc.name, "autotitle.rename");
  assert.equal(readPaseoTitlePromptRpc.name, "autotitle.paseo-prompt");

  const defaults = autoTitleSettingsSchema.parse({});
  assert.deepEqual(defaults, DEFAULT_AUTO_TITLE_SETTINGS);
  assert.equal(defaults.enabled, true);
  assert.equal(defaults.namingMode, "paseo");
  assert.equal(defaults.formatTemplate, "{type}｜{topic}");
  assert.equal(defaults.maxLength, 24);

  const migratedDefault = autoTitleSettingsSchema.parse(
    autoTitleSettings.migrate?.(
      {
        enabled: true,
        categories: DEFAULT_AUTO_TITLE_CATEGORIES,
        formatTemplate: DEFAULT_AUTO_TITLE_TEMPLATE,
        maxLength: 24,
        customInstruction: "",
      },
      1,
    ),
  );
  assert.equal(migratedDefault.namingMode, "paseo");

  const migratedCustomTemplate = autoTitleSettingsSchema.parse(
    autoTitleSettings.migrate?.(
      {
        enabled: true,
        categories: DEFAULT_AUTO_TITLE_CATEGORIES,
        formatTemplate: "{date}｜{type}·{topic}",
        maxLength: 24,
        customInstruction: "",
      },
      1,
    ),
  );
  assert.equal(migratedCustomTemplate.namingMode, "template");

  const migratedCustomInstruction = autoTitleSettingsSchema.parse(
    autoTitleSettings.migrate?.(
      {
        enabled: true,
        categories: DEFAULT_AUTO_TITLE_CATEGORIES,
        formatTemplate: DEFAULT_AUTO_TITLE_TEMPLATE,
        maxLength: 24,
        customInstruction: "保留英文缩写",
      },
      1,
    ),
  );
  assert.equal(migratedCustomInstruction.namingMode, "template");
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

test("formatFreeAutoAgentTitle preserves date/bracket prefixes while stripping outer quotes and clipping", () => {
  assert.equal(formatFreeAutoAgentTitle("12-19 优化回答格式去重与默认展开", 24), "12-19 优化回答格式去重与默认展开");
  assert.equal(formatFreeAutoAgentTitle("[12-19] 修复登录问题。", 24), "[12-19] 修复登录问题");
  assert.equal(formatFreeAutoAgentTitle("「12-19 检查命名规则！」", 24), "12-19 检查命名规则");
  assert.equal(
    formatFreeAutoAgentTitle("12-19 一个非常非常长的自由格式标题需要被截断", 14),
    "12-19 一个非常非常长的",
  );
  assert.equal(formatFreeAutoAgentTitle("  「。」 ", 24), null);
});

test("isAlreadyFormattedAgentTitle and isDefaultDerivedAgentTitle distinguish default prompt truncation from manual names", () => {
  assert.equal(isAlreadyFormattedAgentTitle("开发｜工作区自动标签"), true);
  assert.equal(isAlreadyFormattedAgentTitle("工厂｜编码·修复登录"), true);
  assert.equal(isAlreadyFormattedAgentTitle("[排查] 运行状态异常"), true);
  assert.equal(isAlreadyFormattedAgentTitle("12-17｜工作区讨论"), true);
  assert.equal(isAlreadyFormattedAgentTitle("12-19 优化回答格式去重与默认展开"), true);
  assert.equal(isAlreadyFormattedAgentTitle("2026-12-19 优化回答格式"), true);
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
