import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate as tick } from "node:timers/promises";
import { registerLocalTs } from "../test-support/local-ts.mjs";

const loader = registerLocalTs();
const contracts = await import("../shared/bot-cleanup");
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
    "./bots/task-workspaces": { TaskWorkspaces: "Tasks" },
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

test("Bot task row opens on its host, pins for takeover and unpins for handback", async () => {
  const renderer = createTestRenderer();
  const reference = { id: "task", key: "host/task", hostId: "host" };
  const ws = { ...reference, pinnedAt: null as string | null, title: "任务一", indicatorLabel: "执行中" };
  const opened: string[][] = [];
  const pins: boolean[] = [];
  const modules: Record<string, unknown> = {
    react: renderer.react, "react/jsx-runtime": renderer.reactRuntime,
    "react-native": { View: "View", Text: "Text" },
    "./task-cleanup": { TaskCleanup: "TaskCleanup" },
    "./store": { useBotList: () => ({ snapshot: { hostId: "host", bots: [] } }) },
    "./use-task-owner": { useTaskOwner: () => () => ({ bot: { id: "one", name: "小星" }, topic: { title: "话题一" } }) },
    "@getpaseo/plugin/client": {
      useAgents: () => [],
      useWorkspace: () => ws,
      useWorkspaces: ({ where }: { where(w: unknown): boolean }) => where(ws) ? [reference] : [],
      usePaseo: () => ({ workspaces: { ref: (ref: unknown) => {
        assert.equal(ref, reference);
        return { setPinned: async (value: boolean) => { pins.push(value); ws.pinnedAt = value ? "now" : null; } };
      } } }),
    },
    "../ui/primitives": { Button: "Button", Notice: "Notice", row: {} },
  };
  const entry: Record<string, unknown> = {};
  compileTsx("./bots/task-workspaces.tsx", import.meta.url)(entry, id => modules[id]);
  const render = (botId: string) => renderer.render({ type: entry.TaskWorkspaces, key: null,
    props: { botId, open: (...args: string[]) => opened.push(args), theme: { colors: {} } } });
  assert.doesNotMatch(collectText(render("other")), /任务一/);
  let tree = render("one");
  assert.match(collectText(tree), /任务一/);
  async function press(label: string) {
    const button = findAll(tree, item => item.props.label === label)[0];
    assert.ok(button, label);
    await (button.props.onPress as () => Promise<void>)();
    tree = renderer.rerender();
  }
  await press("打开");
  await press("接管并置顶");
  await press("交还 Bot 并取消置顶");
  assert.deepEqual(pins, [true, false]);
  assert.deepEqual(opened, [["task", "host"]]);
});

test("Bot cleanup requires confirmation, scopes candidates and supports exclusions", async () => {
  const renderer = createTestRenderer();
  const calls: string[] = [];
  const tasks = ["first", "second", "pinned", "running", "other"].map(id => ({
    id, name: id, kind: "worktree", createdAt: "now", projectId: "project",
    status: id === "running" ? "running" : "done", pinnedAt: id === "pinned" ? "now" : null,
  }));
  const modules: Record<string, unknown> = {
    react: renderer.react, "react/jsx-runtime": renderer.reactRuntime,
    "react-native": { View: "View", Text: "Text" },
    "../../shared/bot-cleanup": contracts,
    "@getpaseo/plugin/client": {
      useWorkspaces: ({ groupBy }: { groupBy: (ws: unknown) => string[] }) => tasks.flatMap(groupBy).map(key => ({ key })),
      useRpc: (contract: unknown) => async ({ id }: { id: string }) => {
        assert.equal(contract, contracts.cleanupBotTask);
        calls.push(id);
        return { name: id, message: "分支保留", time: new Date().toISOString() };
      },
    },
    "../ui/primitives": { Button: "Button", ConfirmBar: "Confirm", Notice: "Notice", row: {} },
  };
  const entry: Record<string, unknown> = {};
  compileTsx("./bots/task-cleanup.tsx", import.meta.url)(entry, id => modules[id]);
  let tree = renderer.render({ type: entry.TaskCleanup, key: null, props: { theme: { colors: {} }, botId: "bot",
    lookup: ({ id }: { id: string }) => ({ bot: { id: id === "other" ? id : "bot", name: "Bot" } }) } });
  function click(label: string, action = "onPress") {
    const control = findAll(tree, item => item.props.label === label)[0];
    assert.ok(control, label);
    (control.props[action] as () => void)();
    tree = renderer.rerender();
  }
  click("清理已完成");
  assert.doesNotMatch(collectText(tree), /pinned|running|other/);
  click("排除");
  assert.deepEqual(calls, []);
  click("确认清理", "onConfirm");
  await tick();
  assert.deepEqual(calls, ["second"]);
  assert.match(collectText(renderer.rerender()), /分支保留/);
});
