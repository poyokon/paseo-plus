import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import { registerLocalTs } from "../test-support/local-ts.mjs";

const loader = registerLocalTs();
const shared = await import("../shared/supervisor-workspaces");
const tokens = await import("./ui/tokens");
const { compileTsx, createTestRenderer, collectText, findAll } = await import("../test-support/component-renderer");
loader.deregister();

test("workspace management previews draft edits, rejects stale saves and preserves explicit opt-in", async () => {
  const renderer = createTestRenderer();
  const values = shared.supervisorSchema.parse({});
  const saves: unknown[] = [];
  const settings = {
    status: "ready", revision: "one", values,
    save: async (next: unknown, revision: string) => { saves.push({ next, revision }); return true; },
  };
  const modules: Record<string, unknown> = {
    react: renderer.react, "react/jsx-runtime": renderer.reactRuntime,
    "react-native": { View: "View", Text: "Text" },
    "@getpaseo/plugin/client": { useSettings: () => settings },
    "@getpaseo/plugin/client/ui": {
      SettingsCard: "Card", SettingsSection: "Section", SettingsRow: "Row", SettingsSwitch: "Switch",
      TextInput: "Input", useToast: () => ({ show() {}, error: assert.fail }),
    },
    "../shared/supervisor-workspaces": shared, "./ui/tokens": tokens,
    "./ui/primitives": { Button: "Button", Notice: "Notice" },
    "./ui/settings-page": { SettingsPage: "Page" },
  };
  const entry: Record<string, unknown> = {};
  compileTsx("./supervisor-settings.tsx", import.meta.url)(entry, (id) => modules[id]);
  let tree = renderer.render({ type: entry.SupervisorSettingsScreen, key: null,
    props: { layout: { compact: true }, theme: { colors: { surface0: "#fff", surface1: "#eee", accent: "#345", foreground: "#111" } } } });
  function control(name: string) {
    const match = findAll(tree, ({ type, props }) =>
      type !== "Row" && (props.accessibilityLabel ?? props.label) === name)[0];
    assert.ok(match, name);
    return match.props;
  }
  function change(name: string, value: string | boolean) {
    const props = control(name);
    const handler = props.onChangeText ?? props.onValueChange;
    assert.ok(typeof handler === "function");
    handler(value);
    tree = renderer.rerender();
  }
  assert.equal(control("自动归档并移除工作树").value, false);
  change("标题前缀", " ");
  assert.equal(control("保存设置").disabled, true);
  change("标题前缀", "任务｜");
  change("自动绑定标签", "");
  change("在「最近」中显示", false);
  assert.match(collectText(tree), /任务｜修复搜索结果排序/);
  assert.equal(saves.length, 0);
  (control("保存设置").onPress as () => void)();
  await tick();
  assert.deepEqual(saves, [{ next: { ...values, prefix: "任务｜", label: "", showInRecent: false }, revision: "one" }]);
  tree = renderer.rerender();
  change("自动归档并移除工作树", true);
  assert.match(collectText(tree), /保存即授权/);
  assert.equal(control("收尾已关闭的开发与评审任务").value, false);
  assert.equal(control("同时删除已合并的新建分支").value, false);
  change("同时删除已合并的新建分支", true);
  assert.equal(control("同时删除已合并的新建分支").value, true);
  settings.revision = "two";
  tree = renderer.rerender();
  assert.equal(control("保存设置").disabled, true);
  (control("保存设置").onPress as () => void)();
  await tick();
  assert.equal(saves.length, 1);
});
