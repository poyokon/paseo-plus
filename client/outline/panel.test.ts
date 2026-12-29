import assert from "node:assert/strict";
import { test } from "node:test";
import { registerLocalTs } from "../../test-support/local-ts.mjs";

const loader = registerLocalTs();
const { compileTsx, createRenderer, findAll, collectText } = await import("../../test-support/tsx-renderer");
const shared = await import("../../shared/outline");
const todos = await import("../../shared/todos");
const bots = await import("../../shared/bots");
const factory = await import("../../shared/factory");
const model = await import("../factory/model");
const tokens = await import("../ui/tokens");
loader.deregister();

function fixture() {
  const renderer = createRenderer();
  const values = shared.outlinePreferences.parse({});
  const calls: unknown[] = [];
  const view = { agentId: "a", note: "便签", noteReady: true, local: true, pending: 2, clues: ["Run run-a"],
    approvals: ["读取文件"], turns: [{ seq: 1, question: "第一问", answer: "第一答" }, { seq: 2, question: "第二问", answer: "第二答" }] };
  const agent = { labels: {}, metadata: {}, title: "会话", workspaceId: "ws" };
  const feed = {
    runs: [{ id: "run-a", originAgentId: "a", title: "工厂任务", phase: "build", status: "running", permissionWaitingAgentIds: ["builder"] }],
    openPermission: (id: string) => calls.push(id),
    openOverview: (id: string) => calls.push("overview:" + id),
  };
  let publish: (data: typeof view) => void;
  const subscriptions: string[] = [];
  let focused = "a";
  const modules: Record<string, unknown> = {
    react: renderer.react, "react/jsx-runtime": renderer.reactRuntime,
    "react-native": { View: "View", Text: "Text", Pressable: "Pressable" },
    "@getpaseo/plugin/client": {
      useSettings: () => ({ status: "ready", values, revision: "1", save: async (next: typeof values) => Object.assign(values, next) }),
      useWorkspaceLayout: (_: string, select: (state: unknown) => unknown) => select({ focusedTabId: "chat",
        tabs: [{ id: "chat", panelId: "paseo/agent", params: { agentId: focused } }], panes: [] }),
      useAgent: () => agent,
      useRpc: ({ name }: { name: string }) => async (input: unknown) => { calls.push({ name, input }); return true; },
      useSubscription: (_: unknown, input: { agentId: string }, set: typeof publish) => {
        subscriptions.push(input.agentId);
        publish = set;
        return { status: "live" };
      },
    },
    "@getpaseo/plugin/client/ui": {
      useToast: () => ({ show() {}, error() {} }), Icon: "Icon", TextInput: "TextInput",
      SettingsSwitch: "Switch", SettingsSelect: "Select", SettingsCard: "Card", SettingsRow: "Row", SettingsSection: "Section",
      copyText: async (text: string) => calls.push(text),
      FlatList: ({ data, renderItem, ListHeaderComponent }: {
        data: unknown[]; renderItem(input: { item: unknown }): unknown; ListHeaderComponent: unknown;
      }) => [ListHeaderComponent, ...data.map(item => renderItem({ item }))],
    },
    "../../shared/outline": shared, "../../shared/bots": bots, "../../shared/todos": todos, "../../shared/factory": factory,
    "../ui/primitives": { Card: "Card", Badge: "Badge", Button: "Button" }, "../ui/tokens": tokens,
    "../ui/settings-page": { SettingsPage: "Page" },
    "../factory/model": model, "../factory/store": { useFactoryFeed: () => feed },
    "../todos/host-registry": { getTodoHost: () => undefined },
    "../bots/identity": { useBotAgent: () => agent }, "../bots/store": { useBotList: () => ({}) },
  };
  function build(name: string) {
    const entry: Record<string, unknown> = {};
    compileTsx(new URL(name + ".tsx", import.meta.url))(entry, id => modules[id]);
    modules[name] = entry;
    return entry;
  }
  build("./activity");
  build("./directory");
  const panel = build("./panel");
  const settings = build("./settings");
  const theme = { colors: { surface0: "#fff", surface1: "#eee" } };
  const props = { theme, host: { id: "host" }, workspaceId: "ws", tab: { id: "outline" }, params: { agentId: "a" },
    navigation: { openAgent(input: unknown) { calls.push(input); } } };
  let tree: unknown;
  function render(type: unknown) { tree = renderer.render({ type, props, key: null }); }
  function redraw() { tree = renderer.rerender(); }
  function action(type: string, label: string, event = "onPress", value?: unknown) {
    const node = findAll(tree, n => n.type === type && collectText(n).includes(label))[0];
    assert.ok(node && !node.props.disabled, type + label);
    (node.props[event] as (v: unknown) => void)(value);
    redraw();
  }
  return { calls, values, subscriptions, action, redraw, feed, text: () => collectText(tree),
    settings() { render(settings.OutlineSettings); },
    open() { render(panel.OutlineAgentPanel); publish(view); redraw(); },
    switchAgent() { focused = "b"; redraw(); },
  };
}

test("local panel orders, expands, copies, captures, and navigates approvals while tracking focus", async () => {
  const ui = fixture();
  ui.open();
  assert.match(ui.text(), /仅本地模式.*工厂任务.*第二问.*第一问/);
  ui.action("Pressable", "第一问");
  assert.match(ui.text(), /第一答/);
  ui.action("Button", "复制");
  ui.action("Button", "转待办");
  ui.action("Pressable", "工厂任务");
  ui.action("Button", "待审批");
  assert.deepEqual(ui.calls, ["用户：第一问\n助手：第一答", { name: "todos.capture", input: {
    agentId: "a", hostId: "host", workspaceId: "ws", title: "第一问", outlineExcerpt: "用户：第一问\n助手：第一答",
  } }, "run-a", { agentId: "a", serverId: "host" }]);
  ui.values.newestFirst = false;
  ui.feed.runs[0].permissionWaitingAgentIds = [];
  ui.feed.runs[0].status = "failed";
  ui.redraw();
  assert.match(ui.text(), /失败.*第一问.*第二问/);
  ui.switchAgent();
  assert.equal(ui.subscriptions.at(-1), "b");
  assert.doesNotMatch(ui.text(), /第一问|工厂任务/);
  const count = ui.subscriptions.length;
  ui.values.enabled = false;
  ui.redraw();
  assert.equal(ui.subscriptions.length, count);
  assert.match(ui.text(), /已关闭/);
});

test("settings defaults and all three changes use the shared preferences", () => {
  const ui = fixture();
  assert.deepEqual(ui.values, { threshold: 2, newestFirst: true, enabled: true });
  ui.settings();
  ui.action("TextInput", "", "onChangeText", "4");
  ui.action("Button", "保存");
  ui.action("Select", "提问目录", "onValueChange", "asc");
  ui.action("Switch", "启用", "onValueChange", false);
  assert.deepEqual(ui.values, { threshold: 4, newestFirst: false, enabled: false });
});

test("native footer registers optionally, opens one chapter at a time and follows the visible chat only", () => {
  const renderer = createRenderer();
  const values = shared.outlinePreferences.parse({});
  let focused = "a";
  let panelId = "paseo/agent";
  let send!: (value: import("../../shared/outline").OutlineFooter) => void;
  let sendTurns!: (value: import("../../shared/outline").Turn[]) => void;
  const opened: number[] = [];
  const requests: { agentId: string; expanded: boolean }[] = [];
  let online = true;
  const modules: Record<string, unknown> = {
    react: renderer.react, "react/jsx-runtime": renderer.reactRuntime,
    "react-native": { View: "View", Text: "Text", Pressable: "Pressable" },
    "@getpaseo/plugin/client": {
      useSettings: () => ({ status: "ready", values }),
      useWorkspaceLayout: (_: string, select: (state: unknown) => boolean) => select({
        focusedTabId: "other", panes: [{ activeTabId: "chat" }], tabs: [{ id: "chat", params: { agentId: focused }, panelId }],
      }),
      useSubscription: (contract: unknown, input: typeof requests[number] & { seq: number }, publish: typeof send & typeof sendTurns) => {
        if (contract === shared.watchOutlineChapter) {
          assert.equal(input.agentId, "a");
          opened.push(input.seq);
          sendTurns = publish;
          return { status: "live" };
        }
        assert.equal(contract, shared.watchOutlineFooter);
        requests.push(input);
        send = publish;
        return { status: online ? "live" : "error" };
      },
    },
    "@getpaseo/plugin/client/ui": { Icon: "Icon" },
    "../../shared/outline": shared, "../ui/primitives": { Button: "Button" }, "../ui/tokens": tokens,
  };
  const footer: Record<string, unknown> = {};
  compileTsx(new URL("./footer.tsx", import.meta.url))(footer, id => modules[id]);
  type Entry = { id: string; Component: unknown };
  const register = footer.registerOutlineFooter as (client: { addChatFooterItem?(item: Entry): () => void }) => () => void;
  register({})();
  let entry!: Entry;
  let removed = false;
  const dispose = register({ addChatFooterItem(item) { entry = item; return () => { removed = true; }; } });
  assert.equal(entry.id, "session-outline");
  const theme = { colors: { surface0: "#181818", surface1: "#222", surface2: "#333", statusSuccess: "#8bd8ac" } };
  const render = () => renderer.render({ type: entry.Component, key: null,
    props: { workspaceId: "ws", agentId: focused, theme, host: { id: "host" } } });
  let tree = render();
  const text = () => collectText(tree);
  function click(label: string) {
    const node = findAll(tree, n => n.type === "Pressable" && collectText(n).includes(label) ||
      n.type === "Button" && n.props.label === label)[0];
    assert.ok(node, label);
    (node.props.onPress as () => void)();
    tree = render();
  }
  assert.equal(text(), "");
  assert.deepEqual(requests.at(-1), { agentId: "a", expanded: false });
  const state = { agentId: "a", count: 9, title: "原生工作区接入", error: "", chapters: [] };
  send(state);
  tree = render();
  assert.match(text(), /原生工作区接入.*9.*全部章节/);
  click("全部章节");
  assert.equal(requests.at(-1)?.expanded, true);
  const chapters = Array.from({ length: 9 }, (_, i) => ({ seq: i, title: "话题" + i, summary: "结论" + i }));
  function read(i: number) {
    assert.equal(opened.at(-1), i);
    sendTurns([{ seq: i, question: "问题" + i, answer: "回答" + i + "字".repeat(620) + "末尾" }]);
    tree = render();
  }
  send({ ...state, chapters });
  tree = render();
  assert.match(text(), /话题1.*结论1.*话题8.*结论8/);
  assert.doesNotMatch(text(), /话题0|问题/);
  click("显示更早的 1 章");
  assert.deepEqual(opened, []);
  click("话题0");
  read(0);
  assert.match(text(), /问题0.*回答0/);
  assert.doesNotMatch(text(), /末尾/);
  click("查看完整问答");
  assert.match(text(), /末尾/);
  click("话题8");
  assert.doesNotMatch(text(), /问题0|末尾/);
  read(8);
  assert.match(text(), /问题8/);
  click("收起目录");
  assert.doesNotMatch(text(), /结论8|问题8/);
  assert.equal(requests.at(-1)?.expanded, false);
  focused = "b";
  tree = render();
  send(state);
  tree = render();
  assert.equal(text(), "");
  online = false;
  tree = render();
  online = true;
  click("重新加载会话大纲");
  assert.equal(text(), "");
  const count = requests.length;
  panelId = "paseo-plus/bot-profile";
  tree = render();
  panelId = "paseo/agent";
  values.enabled = false;
  tree = render();
  assert.equal(requests.length, count);
  dispose();
  assert.ok(removed);
});
