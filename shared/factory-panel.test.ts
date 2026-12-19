import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { registerLocalTs } from "../test-support/local-ts.mjs";

const loader = registerLocalTs();
const {
  FACTORY_PANEL_MAX_RUN_IDS,
  FACTORY_PANEL_VIEWS,
  parseFactoryPanel,
} = await import("./factory-panel");
loader.deregister();

describe("parseFactoryPanel", () => {
  test("extracts top-level view and runIds panels while preserving before/after markdown", () => {
    for (const view of FACTORY_PANEL_VIEWS) {
      const text = [
        "以下是当前工厂待处理任务：",
        "",
        "```factory-panel",
        JSON.stringify({ view, title: "工厂待处理" }),
        "```",
        "",
        "你可以直接点击验收或清理。",
      ].join("\n");

      assert.deepEqual(parseFactoryPanel(text), {
        spec: { view, title: "工厂待处理" },
        before: "以下是当前工厂待处理任务：",
        after: "你可以直接点击验收或清理。",
      });
    }

    const withRunIds = [
      "```factory-panel",
      '{"runIds":["run-1","run-2","run-1"],"title":"  待验收清单  "}',
      "```",
    ].join("\n");
    assert.deepEqual(parseFactoryPanel(withRunIds), {
      spec: { runIds: ["run-1", "run-2"], title: "待验收清单" },
      before: "",
      after: "",
    });
  });

  test("rejects empty payloads, both view and runIds, extra keys, unsafe ids, and over-limit lists", () => {
    const invalidPayloads = [
      "{}",
      '{"view":"unknown"}',
      '{"view":"waiting","runIds":["run-1"]}',
      '{"runIds":[]}',
      '{"runIds":["../bad"]}',
      '{"runIds":["run-1"],"extra":true}',
      '{"view":"waiting","title":"   "}',
      '{"view":"waiting","title":"bad\\u0000title"}',
      JSON.stringify({ runIds: Array.from({ length: FACTORY_PANEL_MAX_RUN_IDS + 1 }, (_, i) => `run-${i}`) }),
    ];

    for (const payload of invalidPayloads) {
      const text = ["```factory-panel", payload, "```"].join("\n");
      assert.equal(parseFactoryPanel(text), null, `expected invalid payload to fail: ${payload}`);
    }
  });

  test("rejects unclosed, nested, multiple, or conflicting choices/factory blocks", () => {
    assert.equal(parseFactoryPanel('```factory-panel\n{"view":"waiting"}'), null);
    assert.equal(parseFactoryPanel('~~~factory-panel\n{"view":"waiting"}\n~~~'), null);
    assert.equal(parseFactoryPanel('> ```factory-panel\n> {"view":"waiting"}\n> ```'), null);
    assert.equal(
      parseFactoryPanel([
        "- item",
        "  ```factory-panel",
        '  {"view":"waiting"}',
        "  ```",
      ].join("\n")),
      null,
    );
    assert.equal(
      parseFactoryPanel([
        "```factory-panel",
        '{"view":"waiting"}',
        "```",
        "",
        "```factory-panel",
        '{"view":"terminal"}',
        "```",
      ].join("\n")),
      null,
    );
    assert.equal(
      parseFactoryPanel([
        "```factory-panel",
        '{"view":"waiting"}',
        "```",
        "",
        "```choices",
        '{"options":[{"label":"A"}]}',
        "```",
      ].join("\n")),
      null,
    );
    assert.equal(
      parseFactoryPanel([
        "```factory",
        '{"runId":"run-1"}',
        "```",
        "",
        "```factory-panel",
        '{"view":"waiting"}',
        "```",
      ].join("\n")),
      null,
    );
  });

  test("preserves reply blocks alongside factory-panel", () => {
    const text = [
      "```reply",
      '{"title":"盘点结果","sections":[{"title":"摘要","body":"共 2 项"}]}',
      "```",
      "",
      "```factory-panel",
      '{"view":"review"}',
      "```",
    ].join("\n");

    const parsed = parseFactoryPanel(text);
    assert.ok(parsed);
    assert.deepEqual(parsed.spec, { view: "review" });
    assert.match(parsed.before, /```reply/);
    assert.equal(parsed.after, "");
  });
});
