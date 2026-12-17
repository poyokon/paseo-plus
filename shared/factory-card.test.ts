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

const { parseFactoryCard } = await import("./factory-card");

const SAMPLE_UUID = "f47ac10b-58cc-4372-a567-0e02b2c3d479";

test("parseFactoryCard extracts unique top-level factory block with UUID and preserves before/after text", () => {
  const message = [
    "已为你启动软件工厂流水线：",
    "",
    "```factory",
    `{"runId":"${SAMPLE_UUID}"}`,
    "```",
    "",
    "卡片会自动刷新阶段进度。",
  ].join("\n");

  assert.deepEqual(parseFactoryCard(message), {
    runId: SAMPLE_UUID,
    before: "已为你启动软件工厂流水线：",
    after: "卡片会自动刷新阶段进度。",
  });
});

test("parseFactoryCard supports uppercase UUID, regular safe IDs, and length boundaries", () => {
  const validIds = [
    "550E8400-E29B-41D4-A716-446655440000",
    "run-1",
    "run_checks_1",
    "Run2026-12-17_alpha",
    "a",
    "0",
    "r".repeat(128),
  ];

  for (const id of validIds) {
    const message = ["```factory", JSON.stringify({ runId: id }), "```"].join("\n");
    assert.deepEqual(parseFactoryCard(message), {
      runId: id,
      before: "",
      after: "",
    });
  }
});

test("parseFactoryCard handles before-only, after-only, CRLF, pretty JSON, indentation, and surrounding markdown", () => {
  const beforeOnly = ["任务已提交：", "", "```factory", `{"runId":"run-before-1"}`, "```", "   "].join("\r\n");
  assert.deepEqual(parseFactoryCard(beforeOnly), {
    runId: "run-before-1",
    before: "任务已提交：",
    after: "",
  });

  const afterOnly = ["", "```factory", `{"runId":"run-after-1"}`, "```", "", "后续会在本会话同步结果。"].join("\r");
  assert.deepEqual(parseFactoryCard(afterOnly), {
    runId: "run-after-1",
    before: "",
    after: "后续会在本会话同步结果。",
  });

  const richMessage = [
    "执行前检查：",
    "- 基线已核对",
    "- 范围已锁定",
    "",
    "```ts",
    "export const ok = true;",
    "```",
    "",
    "  ```factory   ",
    "  {",
    `    "runId": "${SAMPLE_UUID}"`,
    "  }",
    "  ````  ",
    "",
    "  - 观察运行状态",
    "  - 完成后验收",
  ].join("\n");

  assert.deepEqual(parseFactoryCard(richMessage), {
    runId: SAMPLE_UUID,
    before: ["执行前检查：", "- 基线已核对", "- 范围已锁定", "", "```ts", "export const ok = true;", "```"].join("\n"),
    after: ["  - 观察运行状态", "  - 完成后验收"].join("\n"),
  });

  const afterListAtColumnZero = ["- 已确认改动范围", "```factory", `{"runId":"run-list-exit"}`, "```"].join("\n");
  assert.deepEqual(parseFactoryCard(afterListAtColumnZero), {
    runId: "run-list-exit",
    before: "- 已确认改动范围",
    after: "",
  });

  const withDocumentedExample = [
    "格式示例：",
    "````markdown",
    "```factory",
    '{"runId":"example-id"}',
    "```",
    "````",
    "",
    "```factory",
    `{"runId":"${SAMPLE_UUID}"}`,
    "```",
  ].join("\n");

  assert.deepEqual(parseFactoryCard(withDocumentedExample), {
    runId: SAMPLE_UUID,
    before: ["格式示例：", "````markdown", "```factory", '{"runId":"example-id"}', "```", "````"].join("\n"),
    after: "",
  });
});

test("parseFactoryCard rejects invalid JSON payloads, extra fields, and unsafe runIds", () => {
  const invalidPayloads = [
    "",
    "   \n\t ",
    "{invalid",
    `{"runId":"${SAMPLE_UUID}",}`,
    `{'runId':'${SAMPLE_UUID}'}`,
    `{runId:"${SAMPLE_UUID}"}`,
    `// comment\n{"runId":"${SAMPLE_UUID}"}`,
    `{"runId":"run-1"}{"runId":"run-2"}`,
    "null",
    "[]",
    `"${SAMPLE_UUID}"`,
    "42",
    "true",
    "{}",
    JSON.stringify({ id: SAMPLE_UUID }),
    JSON.stringify({ run_id: SAMPLE_UUID }),
    JSON.stringify({ runid: SAMPLE_UUID }),
    JSON.stringify({ runId: SAMPLE_UUID, extra: true }),
    JSON.stringify({ runId: SAMPLE_UUID, extra: null }),
    `{"__proto__":{"polluted":true},"runId":"${SAMPLE_UUID}"}`,
    JSON.stringify({ runId: 12345 }),
    JSON.stringify({ runId: null }),
    JSON.stringify({ runId: true }),
    JSON.stringify({ runId: [] }),
    JSON.stringify({ runId: {} }),
    JSON.stringify({ runId: "" }),
    JSON.stringify({ runId: "   " }),
    JSON.stringify({ runId: ` ${SAMPLE_UUID}` }),
    JSON.stringify({ runId: `${SAMPLE_UUID} ` }),
    JSON.stringify({ runId: "run 1" }),
    JSON.stringify({ runId: "run\n1" }),
    JSON.stringify({ runId: "run\t1" }),
    JSON.stringify({ runId: "run\u00001" }),
    JSON.stringify({ runId: "-run-1" }),
    JSON.stringify({ runId: "_run-1" }),
    JSON.stringify({ runId: "." }),
    JSON.stringify({ runId: ".." }),
    JSON.stringify({ runId: "../secret" }),
    JSON.stringify({ runId: "run.1" }),
    JSON.stringify({ runId: "run/1" }),
    JSON.stringify({ runId: "run\\1" }),
    JSON.stringify({ runId: "run:1" }),
    JSON.stringify({ runId: "run?x=1" }),
    JSON.stringify({ runId: "run#1" }),
    JSON.stringify({ runId: "run;rm" }),
    JSON.stringify({ runId: "<script>" }),
    JSON.stringify({ runId: "任务-1" }),
    JSON.stringify({ runId: "run\u200b1" }),
    JSON.stringify({ runId: "r".repeat(129) }),
  ];

  for (const payload of invalidPayloads) {
    const message = ["```factory", payload, "```"].join("\n");
    assert.equal(parseFactoryCard(message), null, `Expected null for payload: ${payload}`);
  }
});

test("parseFactoryCard returns null for plain messages, wrong fence syntax, and unclosed blocks", () => {
  const cases = [
    "",
    "普通回复，没有 factory 块。",
    "```json\n{\"runId\":\"run-1\"}\n```",
    "```\n{\"runId\":\"run-1\"}\n```",
    "~~~factory\n{\"runId\":\"run-1\"}\n~~~",
    "````factory\n{\"runId\":\"run-1\"}\n````",
    "```factory-extra\n{\"runId\":\"run-1\"}\n```",
    "```factory json\n{\"runId\":\"run-1\"}\n```",
    "```FACTORY\n{\"runId\":\"run-1\"}\n```",
    "```factory`\n{\"runId\":\"run-1\"}\n```",
    "行内示例 ```factory {\"runId\":\"run-1\"}``` 不应解析",
    "启动中：\n```factory\n{\"runId\":\"run-1\"}",
    "```factory\n{\"runId\":\"run-1\"}\n~~~",
    "```factory\n{\"runId\":\"run-1\"}\n``` trailing",
    "```ts\nconst x = 1;\n```factory\n{\"runId\":\"run-1\"}\n```",
  ];

  for (const text of cases) {
    assert.equal(parseFactoryCard(text), null, `Expected null for: ${text}`);
  }
});

test("parseFactoryCard returns null for nested factory blocks", () => {
  const nestedCases = [
    ["````markdown", "```factory", `{"runId":"${SAMPLE_UUID}"}`, "```", "````"].join("\n"),
    ["~~~markdown", "```factory", `{"runId":"${SAMPLE_UUID}"}`, "```", "~~~"].join("\n"),
    ["````markdown", "```factory", `{"runId":"${SAMPLE_UUID}"}`, "```"].join("\n"),
    ["> ```factory", `> {"runId":"${SAMPLE_UUID}"}`, "> ```"].join("\n"),
    ["> > ```factory", `> > {"runId":"${SAMPLE_UUID}"}`, "> > ```"].join("\n"),
    ["- ```factory", `  {"runId":"${SAMPLE_UUID}"}`, "  ```"].join("\n"),
    ["* ```factory", `  {"runId":"${SAMPLE_UUID}"}`, "  ```"].join("\n"),
    ["1. ```factory", `   {"runId":"${SAMPLE_UUID}"}`, "   ```"].join("\n"),
    ["- 示例说明：", "  ```factory", `  {"runId":"${SAMPLE_UUID}"}`, "  ```"].join("\n"),
    ["- 示例说明：", "", "  ```factory", `  {"runId":"${SAMPLE_UUID}"}`, "  ```"].join("\n"),
    ["1. 示例说明：", "   ```factory", `   {"runId":"${SAMPLE_UUID}"}`, "   ```"].join("\n"),
    ["    ```factory", `    {"runId":"${SAMPLE_UUID}"}`, "    ```"].join("\n"),
    ["\t```factory", `\t{"runId":"${SAMPLE_UUID}"}`, "\t```"].join("\n"),
  ];

  for (const text of nestedCases) {
    assert.equal(parseFactoryCard(text), null, `Expected null for nested block:\n${text}`);
  }
});

test("parseFactoryCard returns null when multiple top-level factory blocks exist", () => {
  const twoValid = [
    "```factory",
    `{"runId":"${SAMPLE_UUID}"}`,
    "```",
    "",
    "```factory",
    '{"runId":"run-2"}',
    "```",
  ].join("\n");
  assert.equal(parseFactoryCard(twoValid), null);

  const validPlusInvalid = [
    "```factory",
    `{"runId":"${SAMPLE_UUID}"}`,
    "```",
    "",
    "```factory",
    "{invalid}",
    "```",
  ].join("\n");
  assert.equal(parseFactoryCard(validPlusInvalid), null);

  const validPlusUnclosed = [
    "```factory",
    `{"runId":"${SAMPLE_UUID}"}`,
    "```",
    "",
    "```factory",
    '{"runId":"run-2"}',
  ].join("\n");
  assert.equal(parseFactoryCard(validPlusUnclosed), null);
});

test("parseFactoryCard returns null when mixed with top-level choices blocks", () => {
  const choicesBefore = [
    "```choices",
    '{"options":[{"label":"方案 A"}]}',
    "```",
    "",
    "```factory",
    `{"runId":"${SAMPLE_UUID}"}`,
    "```",
  ].join("\n");
  assert.equal(parseFactoryCard(choicesBefore), null);

  const choicesAfter = [
    "```factory",
    `{"runId":"${SAMPLE_UUID}"}`,
    "```",
    "",
    "```choices",
    '{"options":[{"label":"方案 A"}]}',
    "```",
  ].join("\n");
  assert.equal(parseFactoryCard(choicesAfter), null);

  const tildeChoices = [
    "```factory",
    `{"runId":"${SAMPLE_UUID}"}`,
    "```",
    "",
    "~~~CHOICES json",
    '{"options":[{"label":"方案 A"}]}',
    "~~~",
  ].join("\n");
  assert.equal(parseFactoryCard(tildeChoices), null);

  const unclosedInvalidChoices = [
    "```factory",
    `{"runId":"${SAMPLE_UUID}"}`,
    "```",
    "",
    "```choices",
    "{invalid",
  ].join("\n");
  assert.equal(parseFactoryCard(unclosedInvalidChoices), null);
});
