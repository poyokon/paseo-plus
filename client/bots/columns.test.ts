import assert from "node:assert/strict";
import { test } from "node:test";
import { registerLocalTs } from "../../test-support/local-ts.mjs";
const loader = registerLocalTs();
const { botColumns, isTouchLayout } = await import("./columns");
const { appendDraftText, applyCommand, commandQuery, commandsAt, contextUsage, filterCommands,
  meterTone, quoteMessage, resolveEnterKey } = await import("./logic");
loader.deregister();

test("column constraints for every surface width, both switches and extreme drags", () => {
  for (let width = 0; width <= 2560; width++) {
    for (const compact of [false, true]) for (const open of [false, true]) {
      for (const left of [100, 320, 900]) for (const right of [100, 320, 900]) {
        const result = botColumns(width, compact, open, left, right);
        assert.equal(result.stacked, compact || width < 600);
        assert.equal(result.drawer, !compact && open && width >= 600 && width < 840);
        if (result.stacked) {
          assert.equal(result.list, width);
          assert.equal(result.panel, null);
        } else {
          assert.ok(result.list >= 200 && result.list <= 600);
          assert.equal(result.panel !== null, open && width >= 840);
          if (result.panel !== null) assert.ok(result.panel >= 240);
          assert.ok(width - result.list - (result.panel ?? 0) >= 400);
        }
      }
    }
  }
  assert.equal(isTouchLayout({ compact: false, platform: "web" }, true), true);
  assert.equal(isTouchLayout({ compact: false, platform: "web" }, false), false);
  assert.equal(isTouchLayout({ compact: false, platform: "ios" }, false), true);
});

test("ported composer preserves quotes, filters skills, respects IME and reads usage", () => {
  const key = { key: "Enter" };
  const desktop = { submitOnEnter: true, running: true, canQueue: true };
  assert.equal(resolveEnterKey(key, desktop), "default");
  for (const extra of [{ shiftKey: true }, { isComposing: true }, { keyCode: 229 }]) {
    assert.equal(resolveEnterKey({ ...key, ...extra }, desktop), null);
  }
  const skill = { name: "review", kind: "skill" as const, description: "", argumentHint: "" };
  const range = commandQuery("ask /rev first", 8)!;
  assert.deepEqual(filterCommands(commandsAt(range.position, [], [skill, { ...skill, kind: "command" }]), range.query), [skill]);
  assert.equal(applyCommand("ask /rev first", range, skill).text, "ask /review first");
  assert.equal(appendDraftText("keep", quoteMessage("one\ntwo", "assistant")), "keep\n\n> Bot 回复:\n> one\n> two\n\n");
  assert.equal(contextUsage({ contextWindowMaxTokens: 0 }), null);
  assert.equal(meterTone(contextUsage({ contextWindowMaxTokens: 100, contextWindowUsedTokens: 95 })!.percent), "danger");
});
