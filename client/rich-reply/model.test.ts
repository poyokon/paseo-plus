import assert from "node:assert/strict";
import { after, test } from "node:test";
import { registerLocalTs } from "../../test-support/local-ts.mjs";

const loader = registerLocalTs();
after(() => {
  loader.deregister();
});

const { parseRichReplyBlock } = await import("../../shared/rich-reply");
const {
  areAllRichReplySectionsExpanded,
  buildRichReplyStorageKey,
  createRichReplyExpandedState,
  formatRawReplyFallbackMarkdown,
  formatSectionMarkdown,
  mergeRichReplyExpandedState,
  setAllRichReplySectionsExpanded,
  toUiTone,
  toggleRichReplySection,
} = await import("./model");

test("rich-reply model initializes, toggles, and expands/collapses sections", () => {
  const parsed = parseRichReplyBlock(
    JSON.stringify({
      sections: [
        { id: "a", title: "一", body: "内容 A" },
        { id: "b", title: "二", body: "内容 B" },
        { id: "c", title: "附录", collapsed: true, body: "内容 C" },
      ],
    }),
  );
  assert.equal(parsed.ok, true);
  if (!parsed.ok) return;

  const initial = createRichReplyExpandedState(parsed.spec);
  assert.deepEqual(initial, { a: true, b: true, c: false });
  assert.equal(areAllRichReplySectionsExpanded(initial, parsed.spec), false);

  const toggledB = toggleRichReplySection(initial, parsed.spec, "b");
  assert.deepEqual(toggledB, { a: true, b: false, c: false });

  assert.equal(toggleRichReplySection(toggledB, parsed.spec, "missing"), toggledB);

  const collapsedAll = setAllRichReplySectionsExpanded(parsed.spec, false);
  assert.deepEqual(collapsedAll, { a: false, b: false, c: false });
  assert.equal(areAllRichReplySectionsExpanded(collapsedAll, parsed.spec), false);

  const expandedAll = setAllRichReplySectionsExpanded(parsed.spec, true);
  assert.deepEqual(expandedAll, { a: true, b: true, c: true });
  assert.equal(areAllRichReplySectionsExpanded(expandedAll, parsed.spec), true);
});

test("buildRichReplyStorageKey, toUiTone, and fallback fence escaping behave safely", () => {
  assert.equal(buildRichReplyStorageKey("ag-1", "m-1", 123, 0), "paseo-plus:rich-reply:ag-1:m-1:0");
  assert.equal(
    buildRichReplyStorageKey("ag-1", undefined, new Date(456), 2),
    "paseo-plus:rich-reply:ag-1:456:2",
  );

  assert.equal(toUiTone("neutral"), "muted");
  assert.equal(toUiTone("warning"), "warning");
  assert.equal(toUiTone("danger"), "danger");

  assert.equal(formatRawReplyFallbackMarkdown('{"a":1}'), '```reply\n{"a":1}\n```');
  assert.equal(
    formatRawReplyFallbackMarkdown('{"code":"```ts\\nx\\n```"}'),
    '````reply\n{"code":"```ts\\nx\\n```"}\n````',
  );
});

test("formatSectionMarkdown merges body and bullet items with proper multiline indentation", () => {
  assert.equal(formatSectionMarkdown(undefined, []), "");
  assert.equal(formatSectionMarkdown("仅正文", []), "仅正文");
  assert.equal(formatSectionMarkdown(undefined, ["第一条", "第二条\n续行"]), "- 第一条\n- 第二条\n  续行");
  assert.equal(formatSectionMarkdown("引言：", ["条目一"]), "引言：\n\n- 条目一");
});

test("mergeRichReplyExpandedState preserves user toggles while initializing newly streamed sections", () => {
  const parsed = parseRichReplyBlock(
    JSON.stringify({
      sections: [
        { id: "a", title: "一", body: "1" },
        { id: "b", title: "二", body: "2" },
        { id: "c", title: "三", body: "3", collapsed: true },
      ],
    }),
  );
  assert.equal(parsed.ok, true);
  if (!parsed.ok) return;

  const merged = mergeRichReplyExpandedState({ a: false }, parsed.spec);
  assert.deepEqual(merged, { a: false, b: true, c: false });
});
