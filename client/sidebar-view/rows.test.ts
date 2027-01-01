import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { compileFunction } from "node:vm";
import ts from "typescript";
import type { PluginWorkspaceSnapshot } from "@getpaseo/plugin";
import { registerLocalTs } from "../../test-support/local-ts.mjs";
import type { WorkspaceItemRow } from "./rows";

const loader = registerLocalTs();
const model = await import("./model");
const { compileTsx, createRenderer, collectText, findAll } = await import("../../test-support/tsx-renderer");
const tokens = await import("../ui/tokens");
loader.deregister();

const { outputText } = ts.transpileModule(readFileSync(new URL("./rows.tsx", import.meta.url), "utf8"), {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
});
const loadRows = compileFunction(outputText, ["exports", "require"]);

type VNode = {
  type: unknown;
  props: {
    children?: unknown;
    style?: Record<string, unknown>;
    accessibilityLabel?: string;
    numberOfLines?: number;
    onHoverIn?: () => void;
    onPress?: () => void;
  };
};

function children(node: VNode): VNode[] {
  const items = [node.props.children].flat(Infinity);
  return items.filter((item): item is VNode => Boolean(item && typeof item === "object" && "props" in item));
}

const title = "工厂｜多 Bot 长期助理 Phase 1：实体底座、多项目作用域与会话状态";
const colors = {
  surface0: "#101010", surface1: "#202020", surface2: "#303030",
  foregroundMuted: "#8e8e93",
  statusDanger: "#ff8888", statusWarning: "#ffcc55",
};

function createRow({
  active = false,
  nested = true,
  indicator = "done",
  labels = ["软件工厂", "前端"],
  pendingStatus,
  onIgnorePending,
  onCapture,
  showProjectName = false,
  projectDisplayName = "poyokon/paseo-plus",
  projectKey = "proj-1",
  branch = null,
  botContext = null,
}: {
  active?: boolean;
  nested?: boolean;
  indicator?: PluginWorkspaceSnapshot["indicator"];
  labels?: string[];
  pendingStatus?: Parameters<typeof WorkspaceItemRow>[0]["pendingStatus"];
  onIgnorePending?: () => void;
  onCapture?: Parameters<typeof WorkspaceItemRow>[0]["onCapture"];
  showProjectName?: boolean;
  projectDisplayName?: string;
  projectKey?: string;
  branch?: string | null;
  botContext?: Parameters<typeof WorkspaceItemRow>[0]["botContext"];
} = {}) {
  const workspace = {
    ref: { key: JSON.stringify(["host-a", "ws-1"]) },
    hostId: "host-a",
    project: { key: projectKey },
    projectDisplayName,
    branch,
    title,
    labels,
    indicator,
    indicatorLabel: null,
  };
  let hovered = false;
  const jsx = (type: unknown, props: VNode["props"]): VNode => ({ type, props });
  const modules: Record<string, unknown> = {
    "../bots/generated-avatar": { GeneratedAvatar: "GeneratedAvatar" },
    "@getpaseo/plugin/client": { useWorkspace: () => workspace },
    "@getpaseo/plugin/client/ui": { Icon: "Icon" },
    "react": {
      memo: (component: unknown) => component,
      useCallback: (callback: unknown) => callback,
      useState: () => [hovered, (value: boolean) => { hovered = value; }],
    },
    "react/jsx-runtime": { jsx, jsxs: jsx },
    "react-native": { View: "View", Text: "Text", Pressable: "Pressable" },
    "../ui/tokens": tokens,
    "./model": model,
  };
  const exports: Record<string, unknown> = {};
  loadRows(exports, (id: string) => {
    assert.ok(id in modules, `Unexpected rows require: ${id}`);
    return modules[id];
  });
  const row = exports.WorkspaceItemRow as (props: Parameters<typeof WorkspaceItemRow>[0]) => VNode;
  const render = () => {
    const root = row({
      active,
      nested,
      reference: { kind: "workspace", id: "ws-1", hostId: "host-a", key: workspace.ref.key },
      navigation: {} as Parameters<typeof row>[0]["navigation"],
      theme: { colors } as Parameters<typeof row>[0]["theme"],
      compact: true,
      effectivePinned: false,
      hitstopActive: false,
      showProjectName,
      showDiffStat: false,
      hostLabel: null,
      pendingStatus,
      onIgnorePending,
      onCapture,
      botContext,
      onTogglePin() {},
      onRequestArchive() {},
    });
    const open = children(root).find((node) => node.type === "Pressable");
    assert.ok(open);
    const openChildren = children(open);
    const dot = openChildren[0];
    const botAvatar = openChildren.length === 3 ? openChildren[1] : undefined;
    const content = openChildren.at(-1)!;
    const [heading, metaRow] = children(content);
    const [titleNode, group, urgent] = children(heading);
    const [pill, overflow] = group ? children(group) : [];
    return { root, open, dot, botAvatar, titleNode, group, urgent, pill, overflow, metaRow };
  };
  return render;
}

test("capture action forwards the row host, workspace and editable title", () => {
  const requests: string[][] = [];
  const { root } = createRow({ onCapture: (ref, text) => requests.push([ref.hostId, ref.id, text]) })();
  const button = children(root).flatMap(children).find(node => node.props.accessibilityLabel === "转入待办 " + title);
  button?.props.onPress?.();
  assert.deepEqual(requests, [["host-a", "ws-1", title]]);
});

test("workspace title yields space to the right-aligned label group and fixed overflow pill", () => {
  const { titleNode, group, pill, overflow, urgent, open } = createRow()();
  assert.equal(titleNode.props.style?.flex, 1);
  assert.equal(titleNode.props.style?.minWidth, 0);
  assert.equal(titleNode.props.numberOfLines, 1);
  assert.equal(titleNode.props.children, title);
  assert.equal(group.props.style?.maxWidth, "40%");
  assert.equal(group.props.style?.flexShrink, 0);
  assert.equal(group.props.style?.minWidth, 0);
  assert.equal(group.props.style?.overflow, "hidden");
  assert.equal(pill.props.style?.maxWidth, 108);
  assert.equal(pill.props.style?.minWidth, 0);
  assert.equal(pill.props.style?.flexShrink, 1);
  assert.equal(children(pill)[0].props.children, "软件工厂");
  assert.equal(children(pill)[0].props.numberOfLines, 1);
  assert.equal(overflow.props.style?.flexShrink, 0);
  assert.equal(children(overflow)[0].props.children, "+1");
  assert.deepEqual(children(overflow)[0].props.style?.fontVariant, ["tabular-nums"]);
  assert.equal(urgent, undefined);
  assert.equal(open.props.accessibilityLabel, `打开工作区 ${title}，标签 软件工厂，另有 1 个标签`);
});

test("label and overflow pills use the same borderless surface across row states", () => {
  const render = createRow();
  const idle = render();
  idle.open.props.onHoverIn?.();
  const hovered = render();
  const active = createRow({ active: true })();
  for (const [row, background] of [[idle, colors.surface1], [hovered, colors.surface0], [active, colors.surface0]] as const) {
    assert.notEqual(row.root.props.style?.backgroundColor, background);
    for (const badge of [row.pill, row.overflow]) {
      assert.equal(badge.props.style?.backgroundColor, background);
      assert.equal(badge.props.style?.borderWidth, tokens.stroke.none);
      assert.equal(badge.props.style?.paddingHorizontal, tokens.space.xs);
    }
  }
});

test("credential approval overrides running and competing badges, then restores the row", () => {
  const keys = new Set([JSON.stringify(["host-a", "ws-1"])]);
  const render = createRow({ indicator: "running",
    botContext: { resolveBot: () => null, projectDisplayNameByKey: new Map(), secretWorkspaceKeys: keys },
    pendingStatus: { kind: "decision", agentId: "a", workspaceId: "ws-1", turnId: "t" } });
  const waiting = render();
  assert.equal(children(waiting.urgent)[0].props.children, "凭据待确认");
  assert.match(waiting.open.props.accessibilityLabel!, /状态 凭据待确认/);
  assert.equal(waiting.metaRow, undefined);
  keys.clear();
  assert.equal(children(render().urgent)[0].props.children, "待决策");
});

test("urgent rows reserve title space and announce each urgent state with full title and labels", () => {
  for (const [indicator, status, color] of [
    ["failed", "出错", colors.statusDanger],
    ["needs_input", "待确认", colors.statusWarning],
  ] as const) {
    const { root, open, group, urgent, pill, overflow } = createRow({ active: true, indicator })();
    assert.equal(group.props.style?.maxWidth, "30%");
    assert.equal(group.props.style?.flexShrink, 0);
    assert.equal(overflow.props.style?.flexShrink, 0);
    assert.equal(children(pill)[0].props.children, "软件工厂");
    assert.equal(urgent.props.style?.flexShrink, 0);
    assert.equal(urgent.props.style?.borderWidth, tokens.stroke.thin);
    assert.equal(urgent.props.style?.borderColor, color);
    assert.notEqual(urgent.props.style?.backgroundColor, root.props.style?.backgroundColor);
    assert.equal(children(urgent)[0].props.style?.fontWeight, "700");
    assert.equal(children(urgent)[0].props.children, status);
    assert.equal(open.props.accessibilityLabel, `打开工作区 ${title}，标签 软件工厂，另有 1 个标签，状态 ${status}`);
  }
});

test("long labels keep their full accessible text and empty rows announce only the title", () => {
  const longLabel = "这是一个非常长的自定义工作区标签示例";
  const { pill, open } = createRow({ labels: [longLabel] })();
  assert.equal(children(pill)[0].props.children, longLabel);
  assert.equal(children(pill)[0].props.numberOfLines, 1);
  assert.equal(open.props.accessibilityLabel, `打开工作区 ${title}，标签 ${longLabel}`);
  assert.equal(createRow({ labels: [] })().open.props.accessibilityLabel, `打开工作区 ${title}`);
});

test("pending rows announce their badge and offer an independent ignore action only for choices", () => {
  let clicks = 0;
  const decision = { kind: "decision", agentId: "a", workspaceId: "w", turnId: "t" } as const;
  const row = createRow({ pendingStatus: decision, onIgnorePending: () => { clicks += 1; } })();
  assert.equal(children(row.urgent)[0].props.children, "待决策");
  assert.match(row.open.props.accessibilityLabel ?? "", /待决策/);
  const actions = children(children(row.root).at(-1)!);
  const ignore = actions.find(({ props }) => props.accessibilityLabel?.startsWith("忽略本轮待决策"));
  assert.ok(ignore);
  ignore.props.onPress?.();
  assert.equal(clicks, 1);

  for (const label of ["待确认", "待验收", "待介入"] as const) {
    const factory = createRow({ pendingStatus: { kind: "factory", label }, onIgnorePending: () => {} })();
    assert.equal(children(factory.urgent)[0].props.children, label);
    assert.equal(children(children(factory.root).at(-1)!).length, 2);
  }
});

test("status rows align status dots on the left rail and render a 30px frameless Bot avatar beside the dot", () => {
  const mingGenerated = {
    name: "阿明",
    avatar: { kind: "generated" as const, value: "be1cb49462984fa49b244fc529410ef3", accent: "#D96854" },
  };
  const dedicated = createRow({
    nested: false,
    labels: [],
    showProjectName: true,
    indicator: "running",
    projectKey: "proj-bot-ming",
    projectDisplayName: "bot_uuid_1234",
    botContext: {
      resolveBot: () => mingGenerated,
      projectDisplayNameByKey: new Map([["proj-bot-ming", "bots/阿明"]]),
    },
  })();
  assert.equal(dedicated.open.props.accessibilityLabel, `打开工作区 ${title}，Bot 阿明`);
  assert.equal(typeof dedicated.dot.type, "function");
  assert.ok(dedicated.botAvatar);
  assert.equal(typeof dedicated.botAvatar.type, "function");
  const avatarWrap = (dedicated.botAvatar.type as (props: unknown) => VNode)(dedicated.botAvatar.props);
  assert.equal(avatarWrap.props.style?.width, 30);
  assert.equal(avatarWrap.props.style?.height, 30);
  const avatarChildren = children(avatarWrap);
  assert.equal(avatarChildren.length, 1);
  assert.equal(avatarChildren[0].type, "GeneratedAvatar");
  assert.equal((avatarChildren[0].props as { hostId?: string }).hostId, "host-a");
  assert.equal((avatarChildren[0].props as { size?: number }).size, 30);
  assert.ok(dedicated.metaRow);
  const dedicatedMetaChildren = children(dedicated.metaRow);
  assert.equal(dedicatedMetaChildren.length, 2);
  assert.equal(dedicatedMetaChildren[0].type, "Text");
  assert.equal(dedicatedMetaChildren[0].props.children, "阿明");
  assert.equal(dedicatedMetaChildren[0].props.style?.color, colors.foregroundMuted);
  assert.equal(dedicatedMetaChildren[1].props.children, "· 运行中");

  const mingIcon = {
    name: "阿明",
    avatar: { kind: "icon" as const, value: "Bot", accent: "#6366F1" },
  };
  const adopted = createRow({
    nested: false,
    active: true,
    labels: [],
    showProjectName: true,
    projectKey: "proj-repo",
    projectDisplayName: "poyokon/paseo-plus",
    branch: "main",
    botContext: {
      resolveBot: () => mingIcon,
      projectDisplayNameByKey: new Map(),
    },
  })();
  assert.ok(adopted.botAvatar);
  const adoptedWrap = (adopted.botAvatar.type as (props: unknown) => VNode)(adopted.botAvatar.props);
  const [iconBox] = children(adoptedWrap);
  assert.equal(iconBox.props.style?.width, 26);
  assert.equal(iconBox.props.style?.height, 26);
  assert.ok(adopted.metaRow);
  const adoptedMetaChildren = children(adopted.metaRow);
  assert.equal(adoptedMetaChildren.length, 2);
  assert.equal(adoptedMetaChildren[0].props.children, "阿明");
  assert.equal(adoptedMetaChildren[1].props.children, "· poyokon/paseo-plus · main");

  const ordinary = createRow({
    nested: false,
    labels: [],
    showProjectName: true,
    botContext: {
      resolveBot: () => null,
      projectDisplayNameByKey: new Map(),
    },
  })();
  assert.equal(typeof ordinary.dot.type, "function");
  assert.equal(ordinary.botAvatar, undefined);
});

test("task workspace opens and safely archives unread children while sidebar omits hidden unread section", async () => {
  const renderer = createRenderer();
  const workspace = { key: "host/ws", id: "ws" };
  const ref = { key: "host/a", id: "a", hostId: "host" };
  const agent = { ref, workspace, ...ref, title: "排查", parentAgentId: "parent", requiresAttention: true,
    background: false, status: "idle", backgroundWork: { count: 0 } };
  const ws = { ref: workspace, title: "任务一" };
  const opened: unknown[] = [];
  let attempts = 0;
  const client = {
    useAgent: () => agent, useWorkspace: () => ws,
    useWorkspaces: ({ where }: { where(w: unknown): boolean }) => where(ws) ? [workspace] : [],
    useAgents: ({ where }: { where(a: unknown): boolean }) => where(agent) ? [{ key: workspace.key, items: [ref] }] : [],
    usePaseo: () => ({ agents: { ref: (target: unknown) => {
      assert.equal(target, ref);
      return { archive: async () => { if (++attempts === 1) throw Error("offline"); } };
    } } }),
  };
  const primitives = { Button: "Button", Card: "Card", Notice: "Notice" };
  const modules: Record<string, unknown> = {
    react: renderer.react, "react/jsx-runtime": renderer.reactRuntime,
    "react-native": { View: "View", Pressable: "Pressable", Text: "Text" },
    "@getpaseo/plugin/client": client, "@getpaseo/plugin/client/ui": { Icon: "Icon" },
    "./sidebar-view/model": model, "../sidebar-view/model": model,
    "./ui/primitives": primitives, "../ui/primitives": primitives,
    "./rows": { indicatorColor: () => "" }, "./styles": { sidebarStyles: {} },
    "./error-boundary": { SectionErrorBoundary: "Boundary" },
    "./store": { useBotList: () => ({ snapshot: { bots: [] } }) },
    "./use-task-owner": { useTaskOwner: () => () => ({ bot: { id: "b", name: "Bot" }, topic: {} }) },
    "./task-cleanup": { TaskCleanup: "Cleanup" },
  };
  function load(file: string) {
    const exports: Record<string, unknown> = {};
    compileTsx(new URL(file, import.meta.url))(exports, id => modules[id]);
    return exports;
  }
  modules["../unread-agent-row"] = load("../unread-agent-row.tsx");
  const theme = { colors };

  const sidebarTree = renderer.render(renderer.reactRuntime.jsx(load("./sections.tsx").SidebarWorkspaceSections, {
    shared: { theme, navigation: { openAgent: (target: unknown) => opened.push(target) } },
    dividers: {}, unreadWorkspaces: [], pendingWorkspaces: [],
    standardRunningWorkspaces: [], factoryTaskWorkspaces: [], factoryRunningWorkspaces: [], recentWorkspaces: [],
  }));
  assert.doesNotMatch(collectText(sidebarTree), /隐藏子会话未读/);

  const tasks = load("../bots/task-workspaces.tsx");
  const tree = renderer.render(renderer.reactRuntime.jsx(tasks.TaskWorkspaces, {
    theme, botId: "b", openAgent: (...args: unknown[]) => opened.push(args),
  }));
  assert.match(collectText(tree), /未读子会话 ·\s*1/);
  assert.match(collectText(renderer.rerender()), /排查/);
  const button = (label: string) => findAll(renderer.rerender(), n => n.props.label === label)[0]!.props;
  (button("打开会话").onPress as () => void)();
  assert.deepEqual(opened, [["a", "host"]]);
  const archive = () => button("归档子会话");
  agent.status = "running";
  assert.equal(archive().disabled, true);
  await (archive().onPress as () => Promise<void>)();
  assert.equal(attempts, 0);
  agent.status = "idle";
  const press = archive().onPress as () => Promise<void>;
  const request = press();
  assert.equal(archive().disabled, true);
  await Promise.all([request, press()]);
  assert.equal(attempts, 1);
  assert.match(collectText(renderer.rerender()), /归档子会话失败/);
  await (archive().onPress as () => Promise<void>)();
  assert.equal(attempts, 2);
  assert.doesNotMatch(collectText(renderer.rerender()), /归档子会话失败/);
});

test("Button with showBusyIndicator omits empty icon slot when idle without icon and resets aria-busy", () => {
  const attrs = new Map<string, string>();
  const elements = new Set<string>();
  const renderer = createRenderer(tree => {
    elements.clear();
    for (const node of findAll(tree, item => typeof item.props.nativeID === "string")) {
      elements.add(node.props.nativeID as string);
    }
  });
  const modules: Record<string, unknown> = {
    react: renderer.react, "react/jsx-runtime": renderer.reactRuntime,
    "react-native": { ActivityIndicator: "ActivityIndicator", Platform: { OS: "web" }, Pressable: "Pressable", Text: "Text", View: "View" },
    "@getpaseo/plugin/client/ui": { Icon: "Icon", TextInput: "TextInput" },
    "./tokens": tokens,
  };
  const exports: Record<string, unknown> = {};
  compileTsx(new URL("../ui/primitives.tsx", import.meta.url))(exports, id => modules[id]);
  const Button = exports.Button as (props: Record<string, unknown>) => unknown;
  const fullTheme = {
    colors: {
      surface0: "#101010", surface1: "#202020", surface2: "#303030", border: "#404040",
      foreground: "#f3f4f6", foregroundMuted: "#8e8e93", accent: "#5e6ad2", accentForeground: "#ffffff",
      statusSuccess: "#10b981", statusWarning: "#f59e0b", statusDanger: "#ef4444",
    },
  };
  const globalDoc = globalThis as typeof globalThis & { document?: unknown };
  const prevDocument = globalDoc.document;
  globalDoc.document = {
    getElementById: (id: string) => elements.has(id)
      ? { closest: () => ({ setAttribute: (name: string, value: string) => attrs.set(name, value) }) }
      : null,
  };
  try {
    let busy = false;
    const Host = ({ icon }: { icon?: string }) => renderer.reactRuntime.jsx(Button, {
      theme: fullTheme, size: "sm", label: "归档子会话", icon, busy, showBusyIndicator: true, onPress: () => {},
    });
    const idleTree = renderer.render(renderer.reactRuntime.jsx(Host, {}));
    const hasSlot = (tree: ReturnType<typeof renderer.render>) =>
      findAll(tree, n => n.type === "View" && typeof n.props.style === "object" && (n.props.style as { width?: number }).width === 14).length;

    assert.equal(hasSlot(idleTree), 0);
    assert.equal(findAll(idleTree, n => n.type === "ActivityIndicator").length, 0);

    busy = true;
    const busyTree = renderer.rerender();
    assert.equal(hasSlot(busyTree), 1);
    assert.equal(findAll(busyTree, n => n.type === "ActivityIndicator").length, 1);
    assert.equal(attrs.get("aria-busy"), "true");

    busy = false;
    const settledTree = renderer.rerender();
    assert.equal(hasSlot(settledTree), 0);
    assert.equal(findAll(settledTree, n => n.type === "ActivityIndicator").length, 0);
    assert.equal(attrs.get("aria-busy"), "false");

    const iconIdleTree = renderer.render(renderer.reactRuntime.jsx(Host, { icon: "Archive" }));
    assert.equal(hasSlot(iconIdleTree), 1);
    assert.equal(findAll(iconIdleTree, n => n.type === "Icon").length, 1);
  } finally {
    if (prevDocument === undefined) delete globalDoc.document;
    else globalDoc.document = prevDocument;
  }
});

test("upstream section opens its active agent and falls back when the projected image fails", async () => {
  const renderer = createRenderer();
  const ref = { kind: "agent", hostId: "h", key: "h/a", id: "a" };
  const agent = { kind: "upstream", ref, workspaceId: "shared", botId: "b", title: "跟进",
    name: "助手", statusLabel: "运行中", indicator: "running", avatar: { imageId: "image" } };
  const opens: unknown[] = [];
  const archived: unknown[] = [];
  const captured: unknown[] = [];
  const errors: string[] = [];
  const redirected: unknown[] = [];
  let cached = true;
  let evicted = false;
  let disconnected = false;
  const modules: Record<string, unknown> = {
    react: { ...renderer.react, memo: (fn: unknown) => fn }, "react/jsx-runtime": renderer.reactRuntime,
    "react-native": { View: "View", Pressable: "Pressable", Text: "Text", Image: "Image" },
    "@getpaseo/plugin/client": { useAgent: () => cached, usePaseo: () => ({ agents: { ref: (target: unknown) => ({
      archive: async () => { archived.push(target); if (archived.length === 1) throw Error("offline"); },
    }) } }) },
    "../ui/primitives": { Button: "Button" },
    "@getpaseo/plugin/client/ui": { Icon: "Icon", Modal: Object.assign(({ children }: { children: unknown }) => children,
      { Content: "Content" }), useToast: () => ({ show() {}, error: (msg: string) => errors.push(msg) }) },
    "@tanstack/react-query": { useQuery: () => ({ data: "data:image/gif;base64,R0lGODlh" }) },
    "../bots/store": { useBotHosts: () => new Map() },
    "./error-boundary": { SectionErrorBoundary: "Boundary" }, "./styles": { sidebarStyles: {} },
    "./model": model, "../ui/tokens": tokens,
  };
  function load(file: string) {
    const exports: Record<string, unknown> = {};
    compileTsx(new URL(file + ".tsx", import.meta.url))(exports, id => modules[id]);
    modules[file] = exports;
    return exports;
  }
  load("./rows");
  load("./upstream-row");
  const { CollapsibleWorkspaceSection } = load("./sections");
  const tree = renderer.render(renderer.reactRuntime.jsx(CollapsibleWorkspaceSection, {
    workspaces: [agent], shared: { onCaptureAgent: (target: unknown) => captured.push(target), activeAgentKey: ref.key, theme: { colors },
      openUpstream: (target: unknown) => {
        if (disconnected) throw Error("offline");
        redirected.push(target);
      },
      navigation: { openAgent(target: unknown) {
        if (evicted) throw Error("agentUnavailable");
        opens.push(target);
      } } },
  }));
  assert.match(collectText(tree), /跟进.*助手.*· 运行中/);
  assert.doesNotMatch(collectText(tree), /Bots/);
  const press = findAll(tree, n => n.props.accessibilityLabel === "打开会话 跟进，Bot 助手")[0];
  (press.props.onPress as () => void)();
  assert.deepEqual(opens, [ref]);
  assert.ok(findAll(tree, n => (n.props.style as { backgroundColor?: string })?.backgroundColor === colors.surface2).length);
  const image = findAll(tree, n => n.type === "Image")[0];
  assert.equal((image.props.style as { width: number }).width, 30);
  (image.props.onError as () => void)();
  assert.equal(findAll(renderer.rerender(), n => n.props.name === "Bot").length, 1);
  function click(label: string) {
    const button = findAll(renderer.rerender(), n => (n.props.accessibilityLabel ?? n.props.label) === label)[0];
    return (button.props.onPress as () => Promise<void>)();
  }
  evicted = true;
  await click("打开会话 跟进，Bot 助手");
  evicted = false;
  cached = false;
  await click("打开会话 跟进，Bot 助手");
  assert.deepEqual(opens, [ref]);
  assert.deepEqual(redirected, [ref, ref]);
  disconnected = true;
  await click("打开会话 跟进，Bot 助手");
  assert.match(errors.pop()!, /无法打开会话/);
  await click("转入待办 跟进");
  assert.deepEqual(captured, [{ agentId: "a", workspaceId: "shared", hostId: "h", title: "跟进" }]);
  await click("归档会话 跟进");
  await click("取消");
  assert.equal(archived.length, 0);
  await click("归档会话 跟进");
  await Promise.all([click("确认归档"), click("确认归档")]);
  assert.deepEqual(archived, [ref]);
  assert.match(errors[0], /归档失败/);
  await click("确认归档");
  assert.deepEqual(archived, [ref, ref]);
  const pending = renderer.render(renderer.reactRuntime.jsx(CollapsibleWorkspaceSection, {
    workspaces: [{ ...agent, indicator: "done", statusLabel: "", pending: { kind: "factory", label: "待验收" } }],
    shared: { theme: { colors } },
  }));
  assert.match(collectText(pending), /待验收/);
  assert.doesNotMatch(collectText(pending), /忽略/);
});
