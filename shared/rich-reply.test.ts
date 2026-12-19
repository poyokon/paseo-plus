import assert from "node:assert/strict";
import { after, test } from "node:test";
import { registerLocalTs } from "../test-support/local-ts.mjs";

const loader = registerLocalTs();
after(() => {
  loader.deregister();
});

const {
  DEFAULT_RICH_REPLY_SETTINGS,
  RICH_REPLY_BLOCK_KIND,
  RICH_REPLY_PROMPT_MARKER,
  RICH_REPLY_SETTINGS_ID,
  RICH_REPLY_SYSTEM_PROMPT,
  RICH_REPLY_TIMELINE_VERSION,
  parseRichReplyBlock,
  parseStreamingRichReplyBlock,
  richReplyBlockDataSchema,
  richReplySettings,
  segmentRichReplyMessage,
  splitRichReplyAndChoicesTimelineMessage,
} = await import("./rich-reply");

const { QUICK_CHOICES_BLOCK_KIND, QUICK_CHOICES_TEXT_KIND } = await import("./quick-choices");

test("richReplySettings uses host scope and defaults autoInstructions to true", () => {
  assert.equal(richReplySettings.id, RICH_REPLY_SETTINGS_ID);
  assert.equal(richReplySettings.scope, "host");
  assert.equal(richReplySettings.version, 1);
  assert.deepEqual(richReplySettings.schema.parse({}), DEFAULT_RICH_REPLY_SETTINGS);
  assert.deepEqual(richReplySettings.schema.parse({ autoInstructions: false }), { autoInstructions: false });
});

test("RICH_REPLY_SYSTEM_PROMPT is concise and includes marker and schema guidance", () => {
  assert.ok(RICH_REPLY_SYSTEM_PROMPT.includes(RICH_REPLY_PROMPT_MARKER));
  assert.ok(RICH_REPLY_SYSTEM_PROMPT.includes("```reply"));
  assert.ok(RICH_REPLY_SYSTEM_PROMPT.includes("```choices"));
  assert.match(RICH_REPLY_SYSTEM_PROMPT, /ordinary prose plus ```choices without a ```reply card/);
  assert.match(RICH_REPLY_SYSTEM_PROMPT, /selectable options only in the final ```choices block/);
  assert.match(RICH_REPLY_SYSTEM_PROMPT, /Omit any footer that prompts the user to choose/);
  assert.match(RICH_REPLY_SYSTEM_PROMPT, /All sections are expanded by default.*collapsed: true only for a very long secondary appendix/);
  assert.ok(RICH_REPLY_SYSTEM_PROMPT.length < 1500, `Prompt too long: ${RICH_REPLY_SYSTEM_PROMPT.length}`);
});

test("parseRichReplyBlock normalizes full structured reply and strips leading BOM", () => {
  const payload = JSON.stringify({
    title: "  PR #99 会审结论  ",
    status: "已完成",
    tone: "warning",
    summary: "精确 SHA 校验不是 bug，但存在恢复闭环死锁。",
    metrics: [
      { label: "参与评审", value: 3, tone: "info" },
      { label: "阻断项", value: "2 处", tone: "danger" },
    ],
    callouts: [
      { tone: "warning", title: "实时预警", body: "v3 推送预计再次触发对账失败。" },
      { body: "默认信息提示" },
    ],
    sections: [
      {
        id: "dup",
        title: "三方共识",
        badge: "关键",
        tone: "info",
        body: "核心结论如下：",
        items: ["校验本身正确", "存在概念混用"],
      },
      {
        id: "dup",
        title: "细节补充",
        collapsed: true,
        items: ["补充条目"],
      },
    ],
    footer: "未修改任何文件。",
  });

  const result = parseRichReplyBlock(`\uFEFF\n${payload}\n`);
  assert.equal(result.ok, true);
  if (!result.ok) return;

  assert.equal(result.spec.title, "PR #99 会审结论");
  assert.equal(result.spec.status, "已完成");
  assert.equal(result.spec.tone, "warning");
  assert.equal(result.spec.summary, "精确 SHA 校验不是 bug，但存在恢复闭环死锁。");
  assert.deepEqual(result.spec.metrics, [
    { label: "参与评审", value: "3", tone: "info" },
    { label: "阻断项", value: "2 处", tone: "danger" },
  ]);
  assert.deepEqual(result.spec.callouts, [
    { tone: "warning", title: "实时预警", body: "v3 推送预计再次触发对账失败。" },
    { tone: "info", body: "默认信息提示" },
  ]);
  assert.deepEqual(result.spec.sections, [
    {
      id: "dup",
      title: "三方共识",
      badge: "关键",
      tone: "info",
      collapsed: false,
      body: "核心结论如下：",
      items: ["校验本身正确", "存在概念混用"],
    },
    {
      id: "s2",
      title: "细节补充",
      tone: "neutral",
      collapsed: true,
      items: ["补充条目"],
    },
  ]);
  assert.equal(result.spec.footer, "未修改任何文件。");
});

test("parseRichReplyBlock rejects empty, malformed, or contentless payloads", () => {
  const invalidCases = [
    "",
    "   ",
    "{not-json}",
    "[]",
    '"hello"',
    "{}",
    JSON.stringify({ title: "仅标题没有内容" }),
    JSON.stringify({ summary: "ok", tone: "purple" }),
    JSON.stringify({ summary: "ok", metrics: [{ label: "x", value: Number.NaN }] }),
    JSON.stringify({ summary: "ok", callouts: [{ tone: "neutral", body: "nope" }] }),
    JSON.stringify({ summary: "ok", sections: [{ title: "空分区" }] }),
    JSON.stringify({ summary: "ok", sections: [{ title: "空条目", items: [""] }] }),
    JSON.stringify({ summary: "ok", sections: [{ title: "错误折叠", collapsed: "yes", body: "x" }] }),
  ];

  for (const raw of invalidCases) {
    assert.equal(parseRichReplyBlock(raw).ok, false, `Expected failure for: ${raw}`);
  }
});

test("splitRichReplyAndChoicesTimelineMessage splits reply, choices, and prose while ignoring nested fences", () => {
  assert.equal(splitRichReplyAndChoicesTimelineMessage("普通短回复。", "complete"), undefined);

  const nestedOnly = [
    "> ```reply",
    '> {"summary":"quoted"}',
    "> ```",
    "",
    "````markdown",
    "```reply",
    '{"summary":"documented"}',
    "```",
    "````",
  ].join("\n");
  assert.equal(splitRichReplyAndChoicesTimelineMessage(nestedOnly, "complete"), undefined);

  const mixed = [
    "先看结论：",
    "",
    "```REPLY json",
    '{"summary":"一切正常"}',
    "```",
    "",
    "请选择下一步：",
    "",
    "~~~choices",
    '{"options":[{"label":"继续"},{"label":"暂停"}]}',
    "~~~",
  ].join("\r\n");

  const result = splitRichReplyAndChoicesTimelineMessage(mixed, "complete", "msg-9");
  assert.ok(result);
  assert.deepEqual(
    result.items.map((item) => item.kind),
    [
      QUICK_CHOICES_TEXT_KIND,
      RICH_REPLY_BLOCK_KIND,
      QUICK_CHOICES_TEXT_KIND,
      QUICK_CHOICES_BLOCK_KIND,
    ],
  );
  assert.equal(result.items[1]?.version, RICH_REPLY_TIMELINE_VERSION);
  assert.deepEqual(richReplyBlockDataSchema.parse(result.items[1]?.data), {
    code: '{"summary":"一切正常"}',
    complete: true,
    fenceIndex: 0,
    messageId: "msg-9",
  });
});

test("segmentRichReplyMessage tracks streaming unclosed and closed reply fences", () => {
  const streamingUnclosed = '分析中\n\n```reply\n{"summary":"partial';
  assert.deepEqual(segmentRichReplyMessage(streamingUnclosed, "streaming"), [
    { kind: "text", text: "分析中", phase: "complete" },
    { kind: "reply", code: '{"summary":"partial', complete: false, fenceIndex: 0 },
  ]);

  const completedUnclosed = segmentRichReplyMessage(streamingUnclosed, "complete");
  assert.equal(completedUnclosed[1]?.kind, "reply");
  if (completedUnclosed[1]?.kind === "reply") {
    assert.equal(completedUnclosed[1].complete, true);
  }
});

test("both rich reply parsers expand every section by default and respect explicit collapse", () => {
  const single = parseRichReplyBlock(JSON.stringify({ sections: [{ title: "唯一", body: "a" }] }));
  assert.equal(single.ok, true);
  if (single.ok) {
    assert.equal(single.spec.sections[0]?.collapsed, false);
  }

  const code = JSON.stringify({
    sections: [
      { title: "一", body: "a" },
      { title: "二", body: "b" },
      { title: "三", body: "c" },
      { title: "附录", body: "d", collapsed: true },
      { title: "五", body: "e", collapsed: false },
    ],
  });
  for (const result of [
    parseRichReplyBlock(code),
    parseStreamingRichReplyBlock(code.slice(0, -2)),
  ]) {
    assert.ok(result.ok);
    assert.deepEqual(
      result.spec.sections.map((s) => s.collapsed),
      [false, false, false, true, false],
    );
  }
});

test("parseStreamingRichReplyBlock incrementally parses partial JSON without throwing", () => {
  assert.equal(parseStreamingRichReplyBlock("").ok, false);
  assert.equal(parseStreamingRichReplyBlock("   [").ok, false);
  assert.equal(parseStreamingRichReplyBlock("{").ok, false);

  const partialTitle = parseStreamingRichReplyBlock('{"title":"PR #99 会审');
  assert.equal(partialTitle.ok, true);
  if (partialTitle.ok) {
    assert.equal(partialTitle.spec.title, "PR #99 会审");
  }

  const partialSummary = parseStreamingRichReplyBlock('{"title":"会审","summary":"精确 SHA 校验不是 bug\\');
  assert.equal(partialSummary.ok, true);
  if (partialSummary.ok) {
    assert.equal(partialSummary.spec.summary, "精确 SHA 校验不是 bug");
  }

  const midKey = parseStreamingRichReplyBlock('{"summary":"结论已出","metr');
  assert.equal(midKey.ok, true);
  if (midKey.ok) {
    assert.equal(midKey.spec.summary, "结论已出");
  }

  const partialSections = parseStreamingRichReplyBlock(
    '{"summary":"OK","sections":[{"title":"一","body":"已完成"},{"title":"二"',
  );
  assert.equal(partialSections.ok, true);
  if (partialSections.ok) {
    assert.equal(partialSections.spec.sections.length, 1);
    assert.equal(partialSections.spec.sections[0]?.title, "一");
  }
});
