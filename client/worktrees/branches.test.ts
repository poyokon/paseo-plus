import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import { registerLocalTs } from "../../test-support/local-ts.mjs";

const loader = registerLocalTs();
const shared = await import("../../shared/worktrees");
const tokens = await import("../ui/tokens");
const { compileTsx, createTestRenderer, collectText, findAll } = await import("../../test-support/component-renderer");
loader.deregister();

test("local branch cleanup previews on demand, excludes blocked items and submits one confirmed selection", async () => {
  const renderer = createTestRenderer();
  const previews: unknown[] = [];
  const submissions: unknown[] = [];
  const results: unknown[] = [];
  const items = ["fix/first", "review/second", "backup/keep"].map((branch, index) => ({
    id: String(index), branch, head: "a".repeat(40), reason: index === 2 ? "保留备份" : null,
  }));
  const modules: Record<string, unknown> = {
    react: renderer.react, "react/jsx-runtime": renderer.reactRuntime,
    "react-native": { View: "View", Text: "Text" },
    "@getpaseo/plugin/client": {
      useRpc: (contract: unknown) => contract === shared.previewBranches
        ? async (input: unknown) => { previews.push(input); return { token: "once", items, hasMore: false }; }
        : async (input: unknown) => { submissions.push(input); return { results: ["success"] }; },
    },
    "@getpaseo/plugin/client/ui": { Modal: Object.assign("Modal", { Content: "Content" }) },
    "../../shared/worktrees": shared, "../ui/tokens": tokens,
    "../ui/primitives": { Button: "Button", Notice: "Notice", Card: "Card" },
  };
  const entry: Record<string, unknown> = {};
  compileTsx("./branches.tsx", import.meta.url)(entry, (id) => modules[id]);
  let tree = renderer.render({ type: entry.BranchCleanup, key: null, props: {
    theme: { colors: { surface0: "#111", surface1: "#222", accent: "#345", foreground: "#eee" } },
    target: { id: "main", projectId: "project", repository: "repo" }, onResults: (value: unknown) => results.push(value),
  } });
  function button(label: string) {
    const found = findAll(tree, ({ type, props }) => type === "Button" && props.label === label)[0];
    assert.ok(found, label);
    assert.ok(!found.props.disabled);
    return found.props.onPress as () => void;
  }
  async function refresh() { await tick(); tree = renderer.rerender(); }
  assert.equal(previews.length, 0);
  button("预览未检出分支")();
  await refresh();
  assert.deepEqual(previews, [{ repositoryId: "main", projectId: "project", page: 0 }]);
  assert.match(collectText(tree), /保留备份/);
  button("取消")();
  await refresh();
  assert.deepEqual(submissions, []);
  button("预览未检出分支")();
  await refresh();
  button("已选")();
  await refresh();
  const confirm = button("确认删除本页选中分支（1）");
  confirm();
  confirm();
  await refresh();
  assert.deepEqual(submissions, [{ token: "once", ids: ["1"] }]);
  assert.deepEqual(results, [["success"]]);
});
