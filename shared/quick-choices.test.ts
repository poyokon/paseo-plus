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
  autoChoiceKey,
  DEFAULT_QUICK_CHOICES_SETTINGS,
  formatChoicesSubmissionReply,
  formatMultiQuestionHeading,
  formatSingleChoiceReply,
  parseChoicesBlock,
  QUICK_CHOICES_BLOCK_KIND,
  QUICK_CHOICES_PROMPT_MARKER,
  QUICK_CHOICES_SETTINGS_ID,
  QUICK_CHOICES_SYSTEM_PROMPT,
  QUICK_CHOICES_TEXT_KIND,
  QUICK_CHOICES_TIMELINE_VERSION,
  quickChoicesBlockDataSchema,
  quickChoicesSettings,
  quickChoicesTextDataSchema,
  splitQuickChoicesTimelineMessage,
} = await import("./quick-choices");

test("quickChoicesSettings uses host scope and defaults autoInstructions to true", () => {
  assert.equal(quickChoicesSettings.id, QUICK_CHOICES_SETTINGS_ID);
  assert.equal(quickChoicesSettings.scope, "host");
  assert.equal(quickChoicesSettings.version, 1);
  assert.deepEqual(quickChoicesSettings.schema.parse({}), DEFAULT_QUICK_CHOICES_SETTINGS);
  assert.deepEqual(quickChoicesSettings.schema.parse({ autoInstructions: false }), { autoInstructions: false });
});

test("QUICK_CHOICES_SYSTEM_PROMPT is concise and includes marker and schema guidance", () => {
  assert.ok(QUICK_CHOICES_SYSTEM_PROMPT.includes(QUICK_CHOICES_PROMPT_MARKER));
  assert.ok(QUICK_CHOICES_SYSTEM_PROMPT.includes("```choices"));
  assert.match(QUICK_CHOICES_SYSTEM_PROMPT, /ordinary prose plus ```choices without a ```reply card/);
  assert.match(QUICK_CHOICES_SYSTEM_PROMPT, /concise and unique in ```choices without restating the analysis/);
  assert.match(QUICK_CHOICES_SYSTEM_PROMPT, /omit any footer that prompts the user to choose/);
  assert.ok(QUICK_CHOICES_SYSTEM_PROMPT.length < 1500, `Prompt too long: ${QUICK_CHOICES_SYSTEM_PROMPT.length}`);
});

test("autoChoiceKey maps indices to A..Z, AA..AZ, BA..", () => {
  assert.equal(autoChoiceKey(0), "A");
  assert.equal(autoChoiceKey(1), "B");
  assert.equal(autoChoiceKey(25), "Z");
  assert.equal(autoChoiceKey(26), "AA");
  assert.equal(autoChoiceKey(27), "AB");
  assert.equal(autoChoiceKey(51), "AZ");
  assert.equal(autoChoiceKey(52), "BA");
});

test("parseChoicesBlock normalizes single-question shorthand with defaults and auto keys", () => {
  const result = parseChoicesBlock(
    JSON.stringify({
      title: "  选择方案  ",
      options: [
        { label: "方案一", description: "轻量实现", recommended: true },
        { label: "方案二", value: "采用方案二并补充迁移脚本" },
        { key: "C", label: "方案三" },
      ],
    }),
  );

  assert.equal(result.ok, true);
  if (!result.ok) return;

  assert.equal(result.spec.title, "选择方案");
  assert.equal(result.spec.submitLabel, "提交选择");
  assert.equal(result.spec.questions.length, 1);
  const [q] = result.spec.questions;
  assert.equal(q.id, "q1");
  assert.equal(q.title, undefined);
  assert.equal(q.mode, "single");
  assert.equal(q.allowOther, true);
  assert.deepEqual(q.options, [
    { key: "A", label: "方案一", description: "轻量实现", recommended: true },
    { key: "B", label: "方案二", recommended: false, value: "采用方案二并补充迁移脚本" },
    { key: "C", label: "方案三", recommended: false },
  ]);
});

test("parseChoicesBlock normalizes multi-question spec and disambiguates duplicate keys/ids", () => {
  const result = parseChoicesBlock(
    JSON.stringify({
      title: "发布前确认",
      submitLabel: "确认并继续",
      questions: [
        {
          id: "env",
          title: "目标环境",
          mode: "single",
          allowOther: false,
          options: [
            { key: "A", label: "Preview" },
            { key: "A", label: "Staging" },
          ],
        },
        {
          id: "env",
          title: "需要启用的功能",
          mode: "multi",
          options: [{ label: "日志" }, { label: "告警" }],
        },
      ],
    }),
  );

  assert.equal(result.ok, true);
  if (!result.ok) return;

  assert.equal(result.spec.title, "发布前确认");
  assert.equal(result.spec.submitLabel, "确认并继续");
  assert.equal(result.spec.questions.length, 2);
  assert.equal(result.spec.questions[0].id, "env");
  assert.equal(result.spec.questions[0].allowOther, false);
  assert.deepEqual(
    result.spec.questions[0].options.map((o) => o.key),
    ["A", "B"],
  );
  assert.notEqual(result.spec.questions[1].id, "env");
  assert.equal(result.spec.questions[1].mode, "multi");
  assert.equal(result.spec.questions[1].allowOther, true);
});

test("parseChoicesBlock handles more than 26 options without key collisions", () => {
  const options = Array.from({ length: 28 }, (_, i) => ({ label: `Item ${i + 1}` }));
  const result = parseChoicesBlock(JSON.stringify({ options }));
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.spec.questions[0].options[0].key, "A");
  assert.equal(result.spec.questions[0].options[25].key, "Z");
  assert.equal(result.spec.questions[0].options[26].key, "AA");
  assert.equal(result.spec.questions[0].options[27].key, "AB");
});

test("parseChoicesBlock rejects invalid JSON and malformed schemas without throwing", () => {
  const cases = [
    "",
    "   \n  ",
    "{invalid json",
    "null",
    "[]",
    "42",
    '"hello"',
    "{}",
    JSON.stringify({ options: [] }),
    JSON.stringify({ questions: [] }),
    JSON.stringify({ options: [{}] }),
    JSON.stringify({ options: [{ label: "   " }] }),
    JSON.stringify({ options: ["not-an-object"] }),
    JSON.stringify({ mode: "radio", options: [{ label: "A" }] }),
    JSON.stringify({ allowOther: "yes", options: [{ label: "A" }] }),
    JSON.stringify({ title: 123, options: [{ label: "A" }] }),
    JSON.stringify({ options: [{ label: "A", recommended: "true" }] }),
    JSON.stringify({ questions: [{ title: "Q1", options: [] }] }),
    JSON.stringify({ questions: ["not-an-object"] }),
  ];

  for (const input of cases) {
    const res = parseChoicesBlock(input);
    assert.equal(res.ok, false, `Expected failure for: ${input}`);
    if (!res.ok) {
      assert.ok(res.reason.length > 0);
    }
  }
});

test("splitQuickChoicesTimelineMessage returns undefined for normal messages and non-top-level fences", () => {
  const ordinary = [
    "普通回复，没有任何代码块。",
    "```ts\nconst x = 1;\n```",
    "```choices-extra\n{\"options\":[{\"label\":\"A\"}]}\n```",
    "    ```choices\n    {\"options\":[{\"label\":\"A\"}]}\n    ```",
    "> ```choices\n> {\"options\":[{\"label\":\"A\"}]}\n> ```",
    "- ```choices\n  {\"options\":[{\"label\":\"A\"}]}\n  ```",
    "````markdown\n```choices\n{\"options\":[{\"label\":\"A\"}]}\n```\n````",
  ];

  for (const text of ordinary) {
    assert.equal(splitQuickChoicesTimelineMessage(text, "complete", "m1"), undefined, `Should ignore: ${text}`);
  }
});

test("splitQuickChoicesTimelineMessage splits prose and top-level choices fences cleanly", () => {
  const message = [
    "请先选择执行方案：",
    "",
    "```CHOICES json",
    '{"options":[{"label":"方案 A"},{"label":"方案 B"}]}',
    "```",
    "",
    "选择后继续。",
  ].join("\r\n");

  const result = splitQuickChoicesTimelineMessage(message, "complete", "msg-1");
  assert.ok(result);
  assert.equal(result.items.length, 3);

  assert.equal(result.items[0].kind, QUICK_CHOICES_TEXT_KIND);
  assert.equal(result.items[0].version, QUICK_CHOICES_TIMELINE_VERSION);
  assert.deepEqual(quickChoicesTextDataSchema.parse(result.items[0].data), {
    text: "请先选择执行方案：",
    phase: "complete",
  });

  assert.equal(result.items[1].kind, QUICK_CHOICES_BLOCK_KIND);
  assert.equal(result.items[1].version, QUICK_CHOICES_TIMELINE_VERSION);
  assert.deepEqual(quickChoicesBlockDataSchema.parse(result.items[1].data), {
    code: '{"options":[{"label":"方案 A"},{"label":"方案 B"}]}',
    complete: true,
    fenceIndex: 0,
    messageId: "msg-1",
  });

  assert.equal(result.items[2].kind, QUICK_CHOICES_TEXT_KIND);
  assert.deepEqual(quickChoicesTextDataSchema.parse(result.items[2].data), {
    text: "选择后继续。",
    phase: "complete",
  });
});

test("parseChoicesBlock repairs unescaped quotes and trailing commas while preserving valid JSON", () => {
  const repairedRealBug = parseChoicesBlock(`{
    "title": "选择格式",
    "options": [
      {
        "label": "兼容 \`{"key","value"}\` 写法",
        "description": "支持 \`{"key":"value"}\` 与 "foo "bar" baz" 描述",
      },
      {
        "label": "仅严格模式",
      },
    ],
  }`);

  assert.equal(repairedRealBug.ok, true);
  if (repairedRealBug.ok) {
    assert.equal(repairedRealBug.spec.title, "选择格式");
    assert.equal(repairedRealBug.spec.questions[0]?.options[0]?.label, '兼容 `{"key","value"}` 写法');
    assert.equal(
      repairedRealBug.spec.questions[0]?.options[0]?.description,
      '支持 `{"key":"value"}` 与 "foo "bar" baz" 描述',
    );
    assert.equal(repairedRealBug.spec.questions[0]?.options[1]?.label, "仅严格模式");
  }

  const trailingOnly = parseChoicesBlock('{"options": [{"label": "A"}],}');
  assert.equal(trailingOnly.ok, true);
  if (trailingOnly.ok) {
    assert.equal(trailingOnly.spec.questions[0]?.options[0]?.label, "A");
  }

  const valid = parseChoicesBlock(JSON.stringify({ options: [{ label: 'Keep "A", [1,]' }] }));
  assert.equal(valid.ok, true);
  if (valid.ok) {
    assert.equal(valid.spec.questions[0]?.options[0]?.label, 'Keep "A", [1,]');
  }
});

test("splitQuickChoicesTimelineMessage handles tilde fences, indentation, multiple fences, and streaming", () => {
  const streamingUnclosed = '先看看：\n\n~~~choices\n{"options":[{"label":"A"';
  const unclosedResult = splitQuickChoicesTimelineMessage(streamingUnclosed, "streaming");
  assert.ok(unclosedResult);
  assert.equal(unclosedResult.items.length, 2);
  assert.deepEqual(quickChoicesTextDataSchema.parse(unclosedResult.items[0].data), {
    text: "先看看：",
    phase: "complete",
  });
  assert.deepEqual(quickChoicesBlockDataSchema.parse(unclosedResult.items[1].data), {
    code: '{"options":[{"label":"A"',
    complete: false,
    fenceIndex: 0,
  });

  const completedUnclosed = splitQuickChoicesTimelineMessage(streamingUnclosed, "complete");
  assert.ok(completedUnclosed);
  assert.equal(quickChoicesBlockDataSchema.parse(completedUnclosed.items[1].data).complete, true);

  const streamingTrailing = [
    "开头",
    "  ```choices",
    '  {"options":[{"label":"A"}]}',
    "  ```",
    "仍在输出",
  ].join("\n");
  const trailingResult = splitQuickChoicesTimelineMessage(streamingTrailing, "streaming");
  assert.ok(trailingResult);
  assert.equal(trailingResult.items.length, 3);
  assert.deepEqual(quickChoicesTextDataSchema.parse(trailingResult.items[2].data), {
    text: "仍在输出",
    phase: "streaming",
  });

  const multiple = [
    "```choices",
    '{"options":[{"label":"A"}]}',
    "```",
    "```choices",
    '{"options":[{"label":"B"}]}',
    "```",
  ].join("\n");
  const multiResult = splitQuickChoicesTimelineMessage(multiple, "complete");
  assert.ok(multiResult);
  assert.equal(multiResult.items.length, 2);
  assert.equal(quickChoicesBlockDataSchema.parse(multiResult.items[0].data).fenceIndex, 0);
  assert.equal(quickChoicesBlockDataSchema.parse(multiResult.items[1].data).fenceIndex, 1);
});

test("formatSingleChoiceReply uses value when present and falls back to key and label", () => {
  assert.equal(
    formatSingleChoiceReply({ key: "A", label: "使用 Worktree", recommended: true }),
    "选择 A：使用 Worktree",
  );
  assert.equal(
    formatSingleChoiceReply({ key: "B", label: "原地修改", value: "  直接在当前分支修改  ", recommended: false }),
    "直接在当前分支修改",
  );
});

test("formatChoicesSubmissionReply formats single, multi, custom other, and multi-question answers", () => {
  const singleParsed = parseChoicesBlock(
    JSON.stringify({
      mode: "single",
      options: [
        { key: "A", label: "方案一" },
        { key: "B", label: "方案二", value: "走方案二" },
      ],
    }),
  );
  assert.equal(singleParsed.ok, true);
  if (!singleParsed.ok) return;

  assert.equal(formatChoicesSubmissionReply(singleParsed.spec, {}), "");
  assert.equal(formatChoicesSubmissionReply(singleParsed.spec, { q1: { selectedKeys: ["Z"], otherText: "   " } }), "");
  assert.equal(
    formatChoicesSubmissionReply(singleParsed.spec, { q1: { selectedKeys: ["A", "B"] } }),
    "选择 A：方案一",
  );
  assert.equal(
    formatChoicesSubmissionReply(singleParsed.spec, { q1: { selectedKeys: ["B"] } }),
    "走方案二",
  );
  assert.equal(
    formatChoicesSubmissionReply(singleParsed.spec, { q1: { selectedKeys: [], otherText: " 改用方案三 " } }),
    "其他：改用方案三",
  );

  const multiParsed = parseChoicesBlock(
    JSON.stringify({
      mode: "multi",
      options: [
        { key: "A", label: "单测" },
        { key: "B", label: "类型检查" },
      ],
    }),
  );
  assert.equal(multiParsed.ok, true);
  if (!multiParsed.ok) return;

  assert.equal(
    formatChoicesSubmissionReply(multiParsed.spec, {
      q1: { selectedKeys: ["A", "B"], otherText: "顺便检查构建" },
    }),
    "已选择：\n- A：单测\n- B：类型检查\n- 其他：顺便检查构建",
  );

  const multiQuestion = parseChoicesBlock(
    JSON.stringify({
      questions: [
        {
          id: "deploy",
          title: "部署方式",
          mode: "single",
          allowOther: false,
          options: [{ label: "Docker" }, { label: "本地" }],
        },
        {
          id: "checks",
          mode: "multi",
          options: [{ label: "单测" }, { label: "端到端" }],
        },
      ],
    }),
  );
  assert.equal(multiQuestion.ok, true);
  if (!multiQuestion.ok) return;

  assert.equal(
    formatChoicesSubmissionReply(multiQuestion.spec, {
      deploy: { selectedKeys: [], otherText: "should be ignored" },
    }),
    "",
  );
  assert.equal(
    formatChoicesSubmissionReply(multiQuestion.spec, {
      deploy: { selectedKeys: ["A"], otherText: "ignored" },
      checks: { selectedKeys: ["A", "B"], otherText: "加上 lint" },
    }),
    "1. 部署方式：A：Docker\n2. 问题 2：A：单测；B：端到端；其他：加上 lint",
  );
});

test("formatChoicesSubmissionReply strips duplicate leading numeric list markers in multi-question titles", () => {
  assert.equal(formatMultiQuestionHeading("1. 当前卡片样式", 0), "当前卡片样式");
  assert.equal(formatMultiQuestionHeading("1.5 倍速播放", 0), "1.5 倍速播放");
  assert.equal(formatMultiQuestionHeading("1.", 0), "问题 1");
  assert.equal(formatMultiQuestionHeading(undefined, 1), "问题 2");

  const numbered = parseChoicesBlock(
    JSON.stringify({
      questions: [
        { id: "q1", title: "1. 当前卡片样式", options: [{ label: "紧凑" }] },
        { id: "q2", title: "2. 接下来优先级", options: [{ label: "性能" }] },
        { id: "q3", title: "1) 右括号格式", options: [{ label: "保留" }] },
        { id: "q4", title: "2、顿号格式", options: [{ label: "保留" }] },
        { id: "q5", title: "3．全角点格式", options: [{ label: "保留" }] },
        { id: "q6", title: "(1) 半角括号格式", options: [{ label: "保留" }] },
        { id: "q7", title: "（2）全角括号格式", options: [{ label: "保留" }] },
      ],
    }),
  );
  assert.equal(numbered.ok, true);
  if (!numbered.ok) return;

  assert.equal(
    formatChoicesSubmissionReply(numbered.spec, {
      q1: { selectedKeys: ["A"] },
      q2: { selectedKeys: ["A"] },
      q3: { selectedKeys: ["A"] },
      q4: { selectedKeys: ["A"] },
      q5: { selectedKeys: ["A"] },
      q6: { selectedKeys: ["A"] },
      q7: { selectedKeys: ["A"] },
    }),
    [
      "1. 当前卡片样式：A：紧凑",
      "2. 接下来优先级：A：性能",
      "3. 右括号格式：A：保留",
      "4. 顿号格式：A：保留",
      "5. 全角点格式：A：保留",
      "6. 半角括号格式：A：保留",
      "7. 全角括号格式：A：保留",
    ].join("\n"),
  );

  const preservedAndFallback = parseChoicesBlock(
    JSON.stringify({
      questions: [
        { id: "q1", title: "1.", options: [{ label: "默认回退" }] },
        { id: "q2", title: "1.5 倍速播放", options: [{ label: "开启" }] },
        { id: "q3", title: "2026 年规划", options: [{ label: "确认" }] },
        { id: "q4", title: "100% 覆盖", options: [{ label: "需要" }] },
        { id: "q5", title: "（5）", options: [{ label: "默认回退" }] },
      ],
    }),
  );
  assert.equal(preservedAndFallback.ok, true);
  if (!preservedAndFallback.ok) return;

  assert.equal(
    formatChoicesSubmissionReply(preservedAndFallback.spec, {
      q1: { selectedKeys: ["A"] },
      q2: { selectedKeys: ["A"] },
      q3: { selectedKeys: ["A"] },
      q4: { selectedKeys: ["A"] },
      q5: { selectedKeys: ["A"] },
    }),
    [
      "1. 问题 1：A：默认回退",
      "2. 1.5 倍速播放：A：开启",
      "3. 2026 年规划：A：确认",
      "4. 100% 覆盖：A：需要",
      "5. 问题 5：A：默认回退",
    ].join("\n"),
  );
});

test("parseChoicesBlock strips leading UTF-8 BOM", () => {
  const result = parseChoicesBlock('\uFEFF{"options":[{"label":"继续"}]}');
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.spec.questions[0]?.options[0]?.label, "继续");
});
