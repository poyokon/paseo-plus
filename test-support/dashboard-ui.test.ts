import assert from "node:assert/strict";
import test from "node:test";
import type { PluginHostProps } from "@getpaseo/plugin/client";
import { registerLocalTs } from "./local-ts.mjs";

const loader = registerLocalTs();
const { compileTsx, createRenderer, collectText, findAll, findPressables } = await import("./tsx-renderer");
const layout = await import("../client/live-speed/layout");
const insights = await import("../shared/insights");
const preview = await import("../client/insights/preview");
const stats = await import("../shared/observatory-stats");
const view = await import("../shared/stats-view");
const text = await import("../shared/stats-text");
const { buildStatsSnapshot } = await import("../server/observatory-stats/stats-snapshot");
const token = await import("../shared/token-stats");
const speed = await import("../shared/live-speed");
const quota = await import("../shared/quota");
const ui = await import("../client/ui/tokens");
const format = await import("../client/live-speed/format");
const palette = await import("../client/live-speed/palette");
const time = await import("../client/observatory/local-time");
const fingerprint = await import("../shared/fingerprint");
const uptime = await import("../client/fingerprint/uptime");
const examples = await import("../client/observatory/preview");
const { sampleFingerprint } = examples;
const deviceQueue = await import("../client/sidebar-view/device-queue");
const todoModel = await import("../client/todos/model");
const todoHostRegistry = await import("../client/todos/host-registry");
const todoContracts = await import("../shared/todos");
const todoText = await import("../shared/todo-text");
const bots = await import("../shared/bots");
loader.deregister();

const light: PluginHostProps["theme"] = { colors: {
  surface0: "#FFFFFF", surface1: "#F8FAFC", surface2: "#E2E8F0", border: "#CBD5E1",
  foreground: "#172033", foregroundMuted: "#475569", accent: "#166534", accentForeground: "#FFFFFF",
  statusWarning: "#92400E", statusSuccess: "#166534", statusDanger: "#991B1B",
} };
const dark: PluginHostProps["theme"] = { colors: {
  surface0: "#0D0E11", surface1: "#14161B", surface2: "#1C1F28", border: "#23262E",
  foreground: "#F3F4F6", foregroundMuted: "#9BA1AE", accent: "#5E6AD2", accentForeground: "#FFFFFF",
  statusWarning: "#F59E0B", statusSuccess: "#10B981", statusDanger: "#EF4444",
} };

test("navigation keeps the legacy entry and fingerprint deep link", () => {
  assert.equal(layout.dashboardTab("insights"), "insights");
  assert.equal(layout.dashboardTab(undefined, "?tab=insights"), "insights");
  assert.equal(layout.dashboardTab("fingerprint", "?tab=insights"), "fingerprint");
  assert.equal(layout.dashboardTab(undefined, "?tab=unknown"), "tokens");
  assert.equal(layout.dashboardTab(undefined), "tokens");
  assert.equal(layout.dashboardTab("fingerprint"), "fingerprint");
  assert.deepEqual(layout.dashboardTabs.map(tab => tab.label), ["看板", "Token", "明细", "横评", "智能分析", "会话指纹"]);
});

function dashboardRenderer(compact: boolean) {
  const renderer = createRenderer();
  const modules: Record<string, unknown> = {
    react: { ...renderer.react, memo: (component: unknown) => component, useEffect: () => {} },
    "react/jsx-runtime": renderer.reactRuntime,
    "react-native": { Platform: { OS: compact ? "ios" : "web" }, StyleSheet: { create: Object, hairlineWidth: 1 },
      View: "View", Text: "Text", Pressable: "Pressable" },
    "@getpaseo/plugin/client/ui": { Icon: "Icon", ScrollView: "ScrollView", Modal: Object.assign(() => null, { Content: "Content" }) },
    "../../shared/observatory-stats": stats, "../../shared/stats-view": view, "../../shared/stats-text": text,
    "../../shared/token-stats": token, "../../shared/live-speed": speed, "../../shared/quota": quota,
    "../live-speed/live-rate": { Ping: "Ping" }, "./live-rate": { Ping: "Ping" },
    "./local-time": time, "../observatory/local-time": time, "../../shared/fingerprint": fingerprint,
    "./uptime": uptime, "./store": { useFingerprintOverview: () => null },
    "../ui/tokens": ui, "./tokens": ui, "./format": format, "./palette": palette,
  };
  function load(path: string) {
    const exports: Record<string, unknown> = {};
    compileTsx(new URL("../client/" + path + ".tsx", import.meta.url))(exports, name => {
      assert.ok(modules[name], name);
      return modules[name];
    });
    return exports;
  }
  for (const name of ["kit", "ui", "charts", "stats-common"]) {
    modules["../observatory/" + name] = modules["./" + name] = load("observatory/" + name);
  }
  modules["../../shared/insights"] = insights;
  modules["./preview"] = preview;
  modules["@getpaseo/plugin/client"] = {useRpc: () => () => assert.fail("preview called live RPC")};
  modules["@tanstack/react-query"] = {useQuery: () => ({})};
  Object.assign(modules["@getpaseo/plugin/client/ui"]!, {
    useToast: () => ({show() {}, error:assert.fail}), TextInput:"TextInput",
    Modal:Object.assign(({open,children}:{open:boolean;children:unknown}) => open ? children : null,{Content:"Content"}),
  });
  return { renderer, modules, load };
}

function todoDevice() {
  const settings = todoContracts.todoViewSettings;
  return {
    status: "ready", values: settings.schema.parse({}), revision: "1", writes: 0, reloads: 0, conflict: false,
    async save(values: unknown, revision: string) {
      assert.equal(revision, this.revision);
      if (this.conflict) {
        this.conflict = false;
        return false;
      }
      this.values = settings.schema.parse(JSON.parse(JSON.stringify(values)));
      this.revision = String(Number(this.revision) + 1);
      this.writes++;
      return true;
    },
    async reload() { this.reloads++; },
  };
}

function renderTodos(compact: boolean, night: boolean, device = todoDevice()) {
  const { renderer, modules, load } = dashboardRenderer(compact);
  const host = { id: "host" };
  const theme = night ? dark : light;
  const stamp = "2026-12-21T18:03:00Z";
  const source = { kind: "workspace", workspaceId: "w", projectName: "项目" };
  const excerpt = '用户：请检查\n```reply\n样例\n```\n助手：```reply\n{"title":"历史记录","sections":[{"body":"两行\\n内容"}]}\n```';
  const todo = todoContracts.todoSchema.parse({ id: "t", title: "回归", source, status: "open", pinned: true,
    summary: "当前进展：通过\n下一步：复查", note: "重点检查", excerpt, createdAt: stamp, updatedAt: stamp });
  const jumps: unknown[] = [], copies: string[] = [], drafts: unknown[][] = [], captures: unknown[] = [];
  const decisions: unknown[] = [];
  const edits: unknown[] = [];
  const todos = [todo];
  let publishDeletion: (event: unknown) => void;
  const deletions = {
    status: "live",
    push(requests: unknown[]) {
      publishDeletion(todoContracts.watchTodoDeletions.event.parse({ requests }));
    },
  };
  let active = true;
  const composer = { context: "agent" };
  Object.assign(modules["@getpaseo/plugin/client"]!, {
    useSettings: (settings: unknown) => {
      assert.equal(settings, todoContracts.todoViewSettings);
      return device;
    },
    useAgent: () => null, useAgents: () => [], useHosts: () => [], useProjects: () => [{ key: "p", id: "p" }, { key: "q", id: "q" }],
    useProject: ({ id }: { id: string }) => ({ displayName: id === "p" ? "项目甲" : "项目乙" }), useComposer: () => composer,
    useWorkspaces: () => active ? [{ id: "w" }] : [],
    useSubscription: (contract: unknown, _: unknown, set: (value: unknown) => void) => {
      if (contract === todoContracts.watchTodos) {
        set(todoContracts.watchTodos.event.parse({ todos }));
        return { status: "live" };
      }
      assert.equal(contract, todoContracts.watchTodoDeletions);
      publishDeletion = set;
      return { status: deletions.status };
    },
    useRpc: (contract: unknown) => async (input: unknown) => {
      if (contract === todoContracts.decideTodoDeletion) {
        const decision = todoContracts.decideTodoDeletion.input.parse(input);
        decisions.push(decision);
        return { deleted: decision.approve };
      }
      if (contract === todoContracts.updateTodo) {
        const patch = todoContracts.updateTodo.input.parse(input);
        edits.push(patch);
        Object.assign(todo, patch.changes);
        const { projectId, assigneeBotId } = patch.changes;
        if (projectId !== undefined) todo.projectName = projectId && (projectId === "p" ? "项目甲" : "项目乙");
        if (assigneeBotId !== undefined) todo.assigneeBotName = assigneeBotId && (assigneeBotId === "b" ? "助手甲" : assigneeBotId === "paseo-bots:b" ? "原版助手甲" : "助手乙");
        return todo;
      }
      if (contract === todoContracts.createTodo) return {};
      assert.equal(contract, todoContracts.captureTodo);
      captures.push(input);
      return { archived: true };
    },
  });
  Object.assign(modules["@getpaseo/plugin/client/ui"]!, { copyText: async (value: string) => {
    if (!active && host.id === examples.PREVIEW_SERVER_ID) throw new Error("clipboard unavailable");
    copies.push(value);
  } });
  Object.assign(modules["react-native"]!, { Switch: "Switch" });
  Object.assign(modules, {
    "../../shared/bots": bots, "../../shared/todos": todoContracts, "../../shared/todo-text": todoText,
    "../observatory/preview": examples, "../ui/primitives": load("ui/primitives"), "./model": todoModel,
    "../bots/use-upstream": { useUpstreamBots: () => ({ data: { bots: [{ id: "b", name: "助手甲" }] } }) },
    "../bots/store": {
      useBotList: () => ({ snapshot: { hostId: host.id, bots: [{ id: "b", name: "助手甲", runtime: {} }, { id: "c", name: "助手乙", runtime: {} }] } }),
      useBotHosts: () => new Map(),
    },
    "./host-registry": { ...todoHostRegistry, useTodoHosts: () => new Map(), getTodoHost: () => undefined },
  });
  modules["../insights/projects"] = { useVisibleProjects: (modules["@getpaseo/plugin/client"] as { useProjects: unknown }).useProjects };
  const dialogs = load("todos/dialogs");
  modules["./dialogs"] = dialogs;
  modules["../sidebar-view/device-queue"] = deviceQueue;
  modules["./view"] = load("todos/view");
  modules["./overview"] = load("todos/overview");
  const { TodosScreen } = load("todos/screen");
  renderer.render(renderer.reactRuntime.jsx(TodosScreen, {
    theme, host, params: {}, layout: { compact }, launcher: { openDraft: (...args: unknown[]) => drafts.push(args) },
    navigation: { openWorkspace: (target: unknown) => jumps.push(target) },
  }));
  return { renderer, theme, host, stamp, todo, todos, edits, decisions, deletions, jumps, copies, drafts, captures,
    composer, dialogs, TodosScreen, archiveWorkspace: () => { active = false; } };
}

function todoInteractions(compact: boolean, night: boolean, device = todoDevice()) {
  const fixture = renderTodos(compact, night, device);
  const tree = () => fixture.renderer.rerender();
  function button(label: string) {
    const matches = findAll(tree(), n => n.type === "Pressable" &&
      (n.props.accessibilityLabel ?? collectText(n).trim()) === label);
    assert.equal(matches.length, 1, label);
    return matches[0];
  }
  async function press(label: string) {
    const target = button(label);
    assert.ok(!target.props.disabled, label);
    await (target.props.onPress as () => unknown)();
    await new Promise<void>(resolve => setImmediate(resolve));
    tree();
  }
  function type(label: string, text: string) {
    const input = findAll(tree(), n => n.type === "TextInput" && n.props.accessibilityLabel === label)[0];
    assert.ok(input, label);
    (input.props.onChangeText as (value: string) => void)(text);
  }
  async function choose(cell: string, option: string, changes: object) {
    const count = fixture.edits.length;
    await press(cell);
    await press(option);
    assert.equal(fixture.edits.length, count + 1);
    assert.deepEqual(fixture.edits.at(-1), { id: fixture.todo.id, changes });
  }
  return { ...fixture, tree, button, press, type, choose };
}

test("inline priority and five states update independently of pinning and reopen", async () => {
  const { choose, todo, button } = todoInteractions(false, false);
  for (const [value, title] of todoModel.priorities) {
    await choose("优先级 · " + (todo.priority ?? "未指定"), title, { priority: value === "none" ? null : value });
  }
  let current = "待处理";
  for (const [status, title] of [...todoModel.states.slice(1), todoModel.states[0]]) {
    await choose("状态 · " + current, title, { status });
    current = title;
  }
  assert.equal(todo.status, "open");
  assert.equal(todo.pinned, true);
  button("取消置顶");
});

test("compact inline editor rejects invalid dates, saves calendar strings and clears dates and labels", async () => {
  const { press, type, button, edits, choose } = todoInteractions(true, true);
  await press("截止日期 · 无日期");
  type("截止日期", "2027-02-29");
  assert.equal(button("应用").props.disabled, true);
  type("截止日期", "2028-02-29");
  await press("应用");
  assert.deepEqual(edits.at(-1), { id: "t", changes: { dueDate: "2028-02-29" } });
  await choose("截止日期 · 2028-02-29", "清空", { dueDate: null });
  await press("标签 · 标签");
  type("标签", " UI，QA, UI ");
  await press("应用");
  assert.deepEqual(edits.at(-1), { id: "t", changes: { labels: ["UI", "QA"] } });
  await choose("标签 · UI · QA", "清空", { labels: [] });
  button("截止日期 · 无日期");
  button("标签 · 标签");
});

test("inline project and Bot choices replace and clear independently, preserving the original workspace", async () => {
  const { choose, button, todo, drafts, jumps } = todoInteractions(false, true);
  await choose("项目 · 无项目", "项目甲", { projectId: "p" });
  await choose("负责 Bot · 未分配", "助手甲", { assigneeBotId: "b" });
  await choose("项目 · 项目甲", "项目乙", { projectId: "q" });
  await choose("负责 Bot · 助手甲", "助手乙", { assigneeBotId: "c" });
  await choose("项目 · 项目乙", "无项目", { projectId: null });
  await choose("负责 Bot · 助手乙", "助手甲 · 原版", { assigneeBotId: "paseo-bots:b" });
  await choose("负责 Bot · 原版助手甲", "未分配", { assigneeBotId: null });
  button("项目 · 无项目");
  button("负责 Bot · 未分配");
  assert.equal(todo.source.workspaceId, "w");
  assert.deepEqual([drafts, jumps], [[], []]);
});

test("wide filter and sort panels take an entire row below the search toolbar", async () => {
  const { tree, press } = todoInteractions(false, false);
  for (const [toggle, option] of [["筛选", "优先级 · 全部"], ["分组与排序", "排序 · 最近更新"]]) {
    await press(toggle);
    const panel = findAll(tree(), n => n.type === "View" &&
      findPressables(n, option).length === 1 && !findPressables(n, "重置").length).at(0);
    assert.ok(panel);
    assert.equal((panel.props.style as { width: string }).width, "100%", toggle);
  }
});

test("filter buttons keep distinct sibling keys for all, null and concrete values", () => {
  const { renderer, modules, load } = dashboardRenderer(false);
  Object.assign(modules, {
    "../../shared/todos": todoContracts, "../sidebar-view/device-queue": deviceQueue,
    "./model": todoModel, "../ui/primitives": { Button: "Pressable" },
  });
  const { ViewControls } = load("todos/view");
  const initial = renderer.render(renderer.reactRuntime.jsx(ViewControls, {
    theme: light, view: todoContracts.defaultView, todos: [{ projectId: "null", assigneeBotId: "undefined", dueDate: "2028-02-29" }],
  }));
  (findPressables(initial, "筛选")[0].props.onPress as () => void)();
  const tree = renderer.rerender();
  for (const field of ["优先级", "项目", "负责 Bot", "截止日期"]) {
    const keys = findPressables(tree, field + " · ").map(node => node.key);
    assert.ok(keys.length >= 3, field);
    assert.ok(!keys.includes(null));
    assert.equal(new Set(keys).size, keys.length, field);
  }
});

test("filter choices distinguish unassigned from all and persist null on the device", async () => {
  const device = todoDevice();
  const { press, tree, todo, todos } = todoInteractions(false, false, device);
  todos.push({ ...todo, id: "linked", title: "已关联", projectId: "p", assigneeBotId: "b",
    priority: "P1", dueDate: "2028-02-29" });
  await press("筛选");
  for (const [name, option, key] of [["优先级", "未指定", "priority"], ["项目", "无项目", "projectId"],
    ["负责 Bot", "未分配", "assigneeBotId"], ["截止日期", "无日期", "dueDate"]] as const) {
    await press("筛选" + name + " · " + option);
    assert.equal(device.values[key], null);
    assert.equal(findPressables(tree(), "详情 · 已关联").length, 0);
    await press("筛选" + name + " · 全部");
    assert.equal(device.values[key], undefined);
    assert.equal(findPressables(tree(), "详情 · 已关联").length, 1);
  }
  assert.equal(device.writes, 8);
});

test("the device restores combined filters, grouping and sort after remount and saves reset", async () => {
  const device = todoDevice();
  const first = todoInteractions(false, true, device);
  first.todos.push({ ...first.todo, id: "done", title: "完成项", status: "done" });
  await first.press("筛选");
  device.conflict = true;
  await first.press("筛选状态 · 待处理");
  assert.equal(device.reloads, 1);
  await first.press("筛选项目 · 无项目");
  assert.equal(findPressables(first.tree(), "详情 · 完成项").length, 0);
  await first.press("分组与排序");
  await first.press("分组 · 优先级");
  await first.press("排序 · 截止日期");
  assert.deepEqual(device.values, { status: "open", projectId: null, group: "priority", sort: "dueDate" });
  first.renderer.render(first.renderer.reactRuntime.jsx("View", {}));
  const second = todoInteractions(true, false, device);
  second.todos.push({ ...second.todo, id: "late", title: "较晚", priority: "P1", dueDate: "2028-03-01" },
    { ...second.todo, id: "early", title: "较早", priority: "P1", dueDate: "2028-02-29" },
    { ...second.todo, id: "done", title: "完成项", status: "done" });
  second.tree();
  const body = collectText(second.tree());
  assert.match(body, /筛选 · 2.*优先级 · 截止日期.*P1 高 2.*较早.*较晚.*未指定 1.*回归/s);
  assert.doesNotMatch(body, /完成项/);
  await second.press("重置");
  assert.deepEqual(device.values, todoContracts.defaultView);
  assert.match(collectText(second.tree()), /所有待办 4.*完成项/s);
  const third = todoInteractions(false, false, device);
  assert.match(collectText(third.tree()), /不分组 · 最近更新.*所有待办 1/s);
});

for (const approve of [true, false])
test("todo deletion bar sends a target-bound " + (approve ? "confirmation" : "cancellation"), () => {
  const { renderer, todo, deletions, decisions } = renderTodos(false, false);
  const requestId = "b28d84b2-f13e-4a89-9184-8d4e4b622f03";
  const { id, title, source } = todo;
  deletions.push([{ requestId, id, title, source, agentId: "agent-a" }]);
  const tree = renderer.rerender();
  assert.match(collectText(tree), /会话请求删除待办及断点记录\n回归\n项目\n待办 ID t\n发起会话 agent-a/);
  assert.deepEqual(decisions, []);
  const buttons = findPressables(tree, approve ? "确认删除" : /^\s*取消\s*$/);
  assert.equal(buttons.length, 1);
  (buttons[0].props.onPress as () => void)();
  assert.deepEqual(decisions, [{ id, requestId, approve }]);
  deletions.push([]);
  assert.equal(findPressables(renderer.rerender(), "确认删除").length, 0);
});

for (const status of ["closed", "error"])
test("todo deletion bar hides stale actions when subscription is " + status, () => {
  const { renderer, todo, deletions, decisions } = renderTodos(true, true);
  const { id, title, source } = todo;
  deletions.push([{ requestId: "3d6aea67-ffcb-4a60-81ae-b25ba9cf7963", id, title, source, agentId: "agent-b" }]);
  assert.equal(findPressables(renderer.rerender(), "确认删除").length, 1);
  deletions.status = status;
  const tree = renderer.rerender();
  assert.match(collectText(tree), /删除请求连接中断，请重新打开待办。/);
  assert.equal(findPressables(tree, /确认删除|^\s*取消\s*$/).length, 0);
  assert.deepEqual(decisions, []);
});

for (const compact of [false,true]) for (const night of [false,true])
test("renders todos in " + (compact ? "compact" : "wide") + (night ? " dark" : " light"), async () => {
  const { renderer, theme, host, stamp, jumps, copies, drafts, captures, composer, dialogs, TodosScreen,
    archiveWorkspace } = renderTodos(compact, night);
  let tree = renderer.rerender();
  const press = (label: string) => {
    const button = findPressables(tree, label)[0];
    assert.ok(button, label);
    const result = (button.props.onPress as () => unknown)();
    tree = renderer.rerender();
    return result;
  };
  const body = collectText(tree);
  assert.match(body, /待办事项.*今日新增.*新建待办.*未指定.*待处理.*回归.*无项目.*未分配.*无日期/s);
  assert.doesNotMatch(body, /当前进展|重点检查|脱敏原文/);
  press("详情");
  assert.match(collectText(tree), /当前进展：通过.*下一步：复查.*备注.*重点检查/s);
  assert.ok(collectText(tree).includes(time.localTime(stamp)));
  assert.doesNotMatch(collectText(tree), /2026-|T18:|历史记录|原会话已归档/);
  assert.equal(findPressables(tree, "新建待办").length, compact ? 0 : 1);
  press("继续处理");
  assert.deepEqual(jumps, [{ workspaceId: "w", serverId: "host" }]);
  archiveWorkspace();
  tree = renderer.rerender();
  assert.match(collectText(tree), /原会话已归档/);
  assert.equal(findPressables(tree, "继续处理").length, 0);
  assert.match(collectText(tree), /断点摘要.*脱敏原文摘录/s);
  assert.doesNotMatch(collectText(tree), /历史记录/);
  press("脱敏原文摘录");
  assert.match(collectText(tree), /历史记录.*两行\n内容/s);
  assert.match(collectText(tree), /```reply\n样例\n```/);
  assert.doesNotMatch(collectText(tree), /不完整|sections/);
  press("收起");
  press("详情");
  assert.doesNotMatch(collectText(tree), /历史记录/);
  press("选 Bot 续接");
  press("助手甲");
  assert.equal(copies.length, 0);
  press("复制续接提示词");
  assert.equal(drafts[0][3], copies[0]);
  assert.match(copies[0], /复查/);
  host.id = examples.PREVIEW_SERVER_ID;
  tree = renderer.rerender();
  if (!night) press("深色示例");
  press("详情");
  const foreground = ui.readableSurfaceTheme(theme).colors.foreground;
  press("复制续接提示词");
  await Promise.resolve();
  tree = renderer.rerender();
  const fallback = findAll(tree, n => n.props.selectable === true && collectText(n).includes("请继续处理待办"))[0];
  assert.equal((fallback.props.style as { color: string }).color, foreground);
  press("编辑");
  const field = (label: string) => findAll(tree, n => n.props.accessibilityLabel === label)[0];
  assert.equal((field("待办标题").props.style as { color: string }).color, foreground);
  const update = press("保存");
  assert.equal(field("断点摘要").props.editable, false);
  await update;
  tree = renderer.rerender();
  press("收起");
  press("新建待办");
  (field("待办标题").props.onChangeText as (s: string) => void)("关联");
  tree = renderer.rerender();
  press("关联 Bot");
  press("助手甲");
  const creating = press("保存");
  for (const label of ["关联项目", "助手甲"]) {
    assert.ok(findPressables(tree, label).some(button => button.props.disabled === true), label);
  }
  await creating;
  renderer.render(renderer.reactRuntime.jsx("View", {}));
  tree = renderer.render(renderer.reactRuntime.jsx(TodosScreen, {
    theme, host, layout: { compact }, params: { agentId: "a", workspaceId: "w" },
  }));
  if (!night) press("深色示例");
  assert.equal((field("待办标题").props.style as { color: string }).color, foreground);
  const openers = new Map();
  renderer.render(renderer.reactRuntime.jsx(dialogs.CaptureAnchor, { theme, openers }));
  const target = { title: "会话标题", note: "初始备注", agentId: "a", workspaceId: "w", hostId: host.id };
  openers.get(composer)({ ...target, note: "长".repeat(4001), title: "旧标题" });
  tree = renderer.rerender();
  assert.match(collectText(tree), /缩短至 4000/);
  assert.equal(findPressables(tree, "存入待办")[0].props.disabled, true);
  openers.get(composer)(target);
  tree = renderer.rerender();
  const fields = findAll(tree, n => n.type === "TextInput");
  assert.deepEqual(fields.map(n => n.props.value), ["会话标题", "初始备注"]);
  (fields[0].props.onChangeText as (v: string) => void)("改名");
  (findAll(tree, n => n.type === "Switch")[0].props.onValueChange as (v: boolean) => void)(true);
  tree = renderer.rerender();
  assert.deepEqual(captures, []);
  const saving = press("存入待办");
  assert.match(collectText(tree), /正在提炼断点/);
  openers.get(composer)({ ...target, title: "第二次捕获" });
  tree = renderer.rerender();
  await saving;
  tree = renderer.rerender();
  assert.equal(field("待办标题").props.value, "第二次捕获");
  press("取消");
  assert.deepEqual(captures, [{ ...target, title: "改名", archiveSource: true }]);
  assert.equal(collectText(renderer.rerender()), "");
  renderer.render(renderer.reactRuntime.jsx("View", {}));
  assert.equal(openers.size, 0);
});

for (const compact of [false,true]) for (const night of [false,true])
test("renders execution and Token panels in " + (compact ? "compact" : "wide") + (night ? " dark" : " light"), () => {
  const { renderer, modules, load } = dashboardRenderer(compact);
  const { FingerprintOverviewTab, FingerprintTargetCard } = load("fingerprint/overview-tab");
  const sampleAt = Date.parse("2026-12-21T09:46:12Z");
  const demo = sampleFingerprint(sampleAt);
  const theme = night ? dark : light;
  const page = renderer.render(renderer.reactRuntime.jsx(FingerprintOverviewTab, { theme, preview: demo, twoColumns: !compact }));
  assert.match(collectText(page), /会话指纹监控.*1 个目标确认偏离.*监控目标.*偏离预警.*探测异常.*目标心跳.*未录基准/s);
  assert.ok(collectText(page).includes(time.localTime(sampleAt, "detail")));
  const all = findPressables(page, "全部探测")[0];
  assert.equal(all.props.disabled, true);
  (all.props.onPress as () => void)();
  const stripes = findAll(page, n => Array.isArray(n.props.style) && n.props.style[0]?.height === 3);
  assert.equal(stripes.length, 6);
  const stripe = (stripes[3].props.style as Record<string, string>[])[1];
  assert.match(stripe.backgroundImage ?? stripe.experimental_backgroundImage, /#94A3B8/);
  assert.deepEqual(all.props.style, { flexDirection: "row", alignItems: "center", justifyContent: "center",
    height: 38, borderRadius: 999, paddingHorizontal: 16, gap: 6, backgroundColor: "#FFFFFF", opacity: 1 });
  assert.equal(findPressables(page, "录制基准").length, 6);
  assert.equal(findAll(page, n => !!n.props.onHoverIn).length, 35 * 4 + 14);
  const popup = renderer.render(renderer.reactRuntime.jsx(FingerprintTargetCard, { theme, item: demo.items[0], style: { width: 350 } }));
  assert.equal(findPressables(popup, "录制基准").length, 0);
  assert.equal(findPressables(popup, "立即探测")[0].props.disabled, false);
  const bars = findAll(popup, n => !!n.props.onHoverIn);
  assert.equal(bars.length, 24);
  (bars[0].props.onHoverIn as () => void)();
  assert.ok(collectText(renderer.rerender()).includes(time.localTime(sampleAt - 23 * 3600000, "detail")));
  (bars[0].props.onHoverOut as () => void)();
  (bars[23].props.onPress as () => void)();
  assert.ok(collectText(renderer.rerender()).includes(time.localTime(sampleAt, "detail")));
  (findPressables(renderer.rerender(), "关闭探测详情")[0].props.onPress as () => void)();
  assert.ok(!collectText(renderer.rerender()).includes(time.localTime(sampleAt, "detail")));
  const inputs: unknown[] = [];
  const mocked = modules["@getpaseo/plugin/client"] as { useRpc: () => (input: unknown) => unknown };
  const original = mocked.useRpc;
  mocked.useRpc = () => input => { inputs.push(input); return { started: true }; };
  modules["./store"] = { useFingerprintOverview: () => demo };
  const live = renderer.render(renderer.reactRuntime.jsx(load("fingerprint/overview-tab").FingerprintOverviewTab, { theme }));
  for (const action of ["全部探测", "录制基准", "立即探测"]) {
    const button = findPressables(live, action)[0];
    assert.equal(button.props.disabled, false);
    (button.props.onPress as () => void)();
  }
  const key = fingerprint.targetKey(demo.items[0].target);
  assert.deepEqual(inputs, [{ action: "all" }, { action: "record", key }, { action: "probe", key }]);
  assert.equal(findPressables(live, "立即探测")[4].props.disabled, true);
  mocked.useRpc = original;
  modules["./views"] = load("insights/views");
  const panel = load("insights/panel").InsightsPanel;
  let insightsTree = renderer.render(renderer.reactRuntime.jsx(panel,{theme:night ? dark : light,wide:!compact,preview:true,host:"test",top() {}}));
  const press = (label:string|RegExp) => {
    const button = findPressables(insightsTree,label)[0];
    assert.ok(button,String(label));
    (button.props.onPress as () => void)();
    insightsTree=renderer.rerender();
  };
  const overview = collectText(insightsTree);
  assert.match(overview,/智能分析总览.*建议写于.*196\.8万.*4 个 Agent · 3 个项目.*待处理问题.*高优先级.*解决率 33%.*建议.*高收益.*小改动.*写进说明.*复制指令.*复制任务/s);
  assert.match(overview,/反复出现的问题.*做得好的.*需要盯住.*报告健康度.*问题类型.*红 高 · 琥珀 中 · 浅色 低.*待处理的问题.*需要关注的 Agent.*项目.*阻塞 1/s);
  const hero = findPressables(insightsTree,"更新建议 · 1 份新报告")[0];
  assert.equal(findAll(hero,n=>n.props.name==="Lightbulb" && n.props.color==="#0E7490").length,1);
  assert.deepEqual(hero.props.style,{flexDirection:"row",alignItems:"center",justifyContent:"center",gap:6,height:38,
    backgroundColor:"#ffffff",borderRadius:19,paddingHorizontal:14,opacity:1});
  assert.equal(findAll(insightsTree,n=>n.props.accessibilityRole==="progressbar").length,1);
  press("可以写进 AGENTS.md / CLAUDE.md");
  assert.match(collectText(insightsTree),/修改重试逻辑时/);
  press("异常分支缺少回归证据");
  assert.doesNotMatch(collectText(insightsTree),/复制任务/);
  press("异常分支缺少回归证据");
  press("采纳");
  assert.match(collectText(insightsTree),/已采纳/);
  press("已完成");
  assert.doesNotMatch(collectText(insightsTree),/异常分支缺少回归证据/);
  press("全部 3");
  press("异常分支缺少回归证据");
  press(/^\s*待处理\s*待处理$/);
  press("待处理 2");
  press("交给 Agent");
  assert.match(collectText(insightsTree),/Mercury.*主管.*开始/);
  assert.equal(findPressables(insightsTree,"开始")[0].props.disabled,true);
  press("Mercury · web");
  press("主管");
  assert.equal(findPressables(insightsTree,"开始")[0].props.disabled,false);
  press("开始");
  press("整份报告：支付");
  assert.match(collectText(insightsTree),/置信度.*执行轨迹.*发给这个 Agent/s);
  press("已解决");
  assert.match(collectText(insightsTree),/支付重试.*?1\s+项发现 ·\s+0\s+待处理/);
  press("定位原始证据");
  assert.match(collectText(insightsTree),/引用位置.*回到会话查看原始证据/);
  renderer.render(renderer.reactRuntime.jsx("View",{}));
  insightsTree = renderer.render(renderer.reactRuntime.jsx(panel,{theme:night ? dark : light,wide:!compact,preview:true,host:"test",top() {}}));
  press("整份报告：支付");
  press("发给这个 Agent");
  assert.match(collectText(insightsTree),/发送至/);
  renderer.render(renderer.reactRuntime.jsx("View",{}));
  insightsTree = renderer.render(renderer.reactRuntime.jsx(panel,{theme:night ? dark : light,wide:!compact,preview:true,host:"test",top() {}}));
  press("空态");
  assert.match(collectText(insightsTree),/还没有分析报告/);
  assert.equal(findPressables(insightsTree,"生成建议")[0].props.disabled,true);
  press("新建分析");
  assert.match(collectText(insightsTree),/支付重试.*你的 Profile.*Grok CLI.*开始分析/);
  press("支付重试");
  press("开始分析");
  assert.match(collectText(insightsTree),/排队.*取消/);
  press("取消");
  assert.match(collectText(insightsTree),/已取消/);
  press("分析设置");
  assert.match(collectText(insightsTree),/自动分析.*最少轮数.*最少工具调用次数.*冷却时间.*保存设置/);
  const turns = () => findAll(insightsTree,n=>n.props.accessibilityLabel==="最少轮数")[0].props;
  assert.equal(turns().value,"3");
  (turns().onChangeText as (s:string)=>void)("0");
  insightsTree=renderer.rerender();
  assert.equal(findPressables(insightsTree,"保存设置")[0].props.disabled,true);
  (turns().onChangeText as (s:string)=>void)("8");
  insightsTree=renderer.rerender();
  press("保存设置");
  press("分析设置");
  assert.equal(turns().value,"8");
  const now = Date.parse("2026-05-15T12:00Z");
  const stamp = new Date(now).toISOString();
  const metrics = { ...stats.emptyStatsMetrics(), turns: 2, completed: 2, toolCalls: 3, runMs: 1000, runSamples: 2 };
  const directory = ["model-a", "model-b", "model-c"].map((model, index) => ({
    id: model, createdAt: stamp, provider: ["codex", "claude", "gemini"][index], model, parentAgentId: null,
    projectKey: model, projectName: model, status: "idle", archivedAt: null, title: model, requiresAttention: false,
    attentionReason: null, pendingPermissions: 0, activeTurn: false, contextUsed: 100, contextMax: 1000, sessionId: null,
  }));
  const snapshot = buildStatsSnapshot({ now, range: "7d", utcOffsetMinutes: 0, directory, running: new Map(),
    hours: [{ ...metrics, hour: stamp }], attributions: directory.map(agent => ({ ...metrics, agentId: agent.id, hour: stamp, lastActiveAt: stamp })),
    toolHours: [{ hour: stamp, tools: [{ name: "shell", calls: 3, failures: 1, kind: "shell" }] }],
    records: [], directoryTruncated: false, observedSince: stamp, contentSince: stamp });
  let selected = "";
  const props = { theme: night ? dark : light, compact, range: "7d", stats: snapshot,
    onRange: (value: string) => { selected = value; }, loading: false };
  const render = (component: unknown, extra = {}) => renderer.render(renderer.reactRuntime.jsx(component, { ...props, ...extra }));
  const board = render(load("observatory/stats-board").StatsBoard);
  assert.match(collectText(board), /年度活跃.*成长档案.*高光时刻.*活跃时段.*模型阵容/);
  for (const days of [30, 90, 7]) {
    (findPressables(board, days + " 天")[0].props.onPress as () => void)();
    assert.equal(selected, days + "d");
  }
  const detail = load("observatory/stats-breakdown").StatsBreakdown;
  for (const dimension of ["models", "providers", "vendors", "projects", "tools"]) {
    const tree = render(detail, { dimension });
    assert.match(collectText(tree), /模型.*厂商.*Harness.*项目.*工具/);
    if (dimension === "tools") assert.match(collectText(tree), /shell/);
  }
  const acp = buildStatsSnapshot({ now, range: "7d", utcOffsetMinutes: 0, running: new Map(),
    directory: [{ ...directory[0], provider: "dsh", model: '["deepseek-official","deepseek-flash"]' }],
    hours: [], attributions: [], toolHours: [], records: [], directoryTruncated: false, observedSince: stamp, contentSince: stamp });
  const modelText = collectText(render(detail, { dimension: "models", stats: acp }));
  assert.match(modelText, /DeepSeek-V4\.1-Flash/);
  assert.doesNotMatch(modelText, /deepseek-official/);
  const duel = render(load("observatory/stats-compare").StatsCompare);
  assert.match(collectText(duel), /能力雷达.*产出.*效率.*质量.*投入/);
  (findPressables(duel, "交换左右")[0].props.onPress as () => void)();
  assert.match(collectText(renderer.rerender()), /model-b.*model-a/);
  modules["../ui/primitives"] = load("ui/primitives");
  modules["./charts"] = load("live-speed/charts");
  const sections = load("live-speed/token-sections");
  const totals = { ...token.emptyTokenCounts(), output: 120, reasoning: 30, calls: 3 };
  const tokenStats = { totals, previous: totals, speed: { p50: 30, p90: 60 }, range: "7d", to: "2026-05-15",
    daily: [{ ...totals, day: "2026-05-15" }], paseoShare: 0.5 };
  assert.match(collectText(render(sections.HeroSummaryCard, { tokenStats })), /今日消耗 Token.*120.*tok\/s/);
  assert.match(collectText(render(sections.KpiTileGrid, { tokenStats, width: compact ? 350 : 1100 })), /含思考 30.*P50.*P90/);
  const sample = { id: "five_hour", label: "速率窗", usedPct: 55, summary: true, readingAt: Date.now(), resetsAt: Date.now() + 60000,
    span: [Date.now() - 60000, Date.now() + 60000], history: [{ at: Date.now(), pct: 55 }], tone: "ok", pace: 0.5, projectedDepleteAt: null, projectedPct: 80 };
  const account = { key: "one", source: "test", status: "available", providerId: "codex", windows: [sample, { ...sample, id: "detail", label: "细分", summary: false }] };
  const card = render(load("live-speed/quota-card").QuotaCard, { snapshot: { accounts: [account] } });
  assert.match(collectText(card), /速率窗.*80%/);
  assert.equal(collectText(card).includes("细分"), !compact);
  const checkReading = (usedPct:number, expired:boolean) => {
    const readingAt = Date.now()-3600000;
    const q = {...sample, readingAt, usedPct, tone:quota.quotaTone(usedPct,false), alarm:true, ahead:true,
      resetsAt: expired ? Date.now()-1 : Date.now()+360000000, history:[{at:readingAt,pct:usedPct}]};
    return render(load("live-speed/quota-card").QuotaCard, { snapshot: {generatedAt:Date.now(), accounts:[{...account,windows:[q]}]} });
  };
  const kit = modules["./kit"] as typeof import("../client/observatory/kit");
  for(const [used,tone] of [[36,"green"],[76,"amber"],[95,"red"]] as const) {
    for(const expired of [false,true]){
      const tree = checkReading(used,expired);
      const color = expired?"gray":tone;
      const theme = night?dark:light;
      assert.equal(findAll(tree,n=>n.props.name==="History").length,1);
      assert.doesNotMatch(collectText(tree),/旧读数|可用/);
      assert.match(collectText(tree),expired?/已过重置时刻/:/读数 .*重置 · 还有 .*据 .*的读数/);
      assert.equal(findAll(tree,n=>n.type==="Ping" && n.props.active!==false).length,0);
      const styles = findAll(tree,n=>Array.isArray(n.props.style)).flatMap(n=>n.props.style as Record<string,string>[]);
      const bar = kit.gradient(theme, expired ? ["gray","gray"] : used===95 ? ["orange","red"] : used===76 ? ["amber","orange"] : ["teal","green"],{angle:90});
      assert.ok(styles.some(v=>JSON.stringify(v)===JSON.stringify(bar)));
      assert.ok(findAll(tree,n=>(n.props.style as {fontSize?:number})?.fontSize===22 &&
        (n.props.style as {color:string}).color===(expired?theme.colors.foregroundMuted:kit.hue(theme,color,"text"))).length);
      assert.ok(findAll(tree,n=>(n.props.style as {borderTopColor?:string})?.borderTopColor===kit.hue(theme,color)).length);
    }
  }
});
