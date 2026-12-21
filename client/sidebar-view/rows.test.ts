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
    const [leading, content] = children(open);
    const [heading, metaRow] = children(content);
    const [titleNode, group, urgent] = children(heading);
    const [pill, overflow] = group ? children(group) : [];
    return { root, open, leading, titleNode, group, urgent, pill, overflow, metaRow };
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

test("status rows render 34px leading Bot avatar with corner indicator and align ordinary rows when Bots are visible", () => {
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
      hasBots: true,
    },
  })();
  assert.equal(dedicated.open.props.accessibilityLabel, `打开工作区 ${title}，Bot 阿明`);
  assert.equal(typeof dedicated.leading.type, "function");
  const leadNode = (dedicated.leading.type as (props: unknown) => VNode)(dedicated.leading.props);
  assert.equal(leadNode.props.style?.width, 34);
  assert.equal(leadNode.props.style?.height, 34);
  const [avatarNode, statusOverlay] = children(leadNode);
  assert.equal(avatarNode.type, "GeneratedAvatar");
  assert.equal((avatarNode.props as { size?: number }).size, 34);
  assert.equal(statusOverlay.props.style?.position, "absolute");
  assert.equal(statusOverlay.props.style?.backgroundColor, colors.surface0);
  assert.ok(dedicated.metaRow);
  const dedicatedMetaChildren = children(dedicated.metaRow);
  assert.equal(dedicatedMetaChildren.length, 2);
  assert.equal(dedicatedMetaChildren[0].type, "Text");
  assert.equal(dedicatedMetaChildren[0].props.children, "阿明");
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
      hasBots: true,
    },
  })();
  const adoptedLead = (adopted.leading.type as (props: unknown) => VNode)(adopted.leading.props);
  const [iconBox, adoptedOverlay] = children(adoptedLead);
  assert.equal(iconBox.props.style?.width, 30);
  assert.equal(iconBox.props.style?.height, 30);
  assert.equal(adoptedOverlay.props.style?.backgroundColor, colors.surface2);
  assert.ok(adopted.metaRow);
  const adoptedMetaChildren = children(adopted.metaRow);
  assert.equal(adoptedMetaChildren.length, 2);
  assert.equal(adoptedMetaChildren[0].props.children, "阿明");
  assert.equal(adoptedMetaChildren[1].props.children, "· poyokon/paseo-plus · main");

  const ordinaryWithBots = createRow({
    nested: false,
    labels: [],
    showProjectName: true,
    botContext: {
      resolveBot: () => null,
      projectDisplayNameByKey: new Map(),
      hasBots: true,
    },
  })();
  assert.equal(ordinaryWithBots.leading.type, "View");
  assert.equal(ordinaryWithBots.leading.props.style?.width, 34);
  assert.equal(ordinaryWithBots.leading.props.style?.height, 34);

  const ordinaryWithoutBots = createRow({
    nested: false,
    labels: [],
    showProjectName: true,
    botContext: {
      resolveBot: () => null,
      projectDisplayNameByKey: new Map(),
      hasBots: false,
    },
  })();
  assert.equal(typeof ordinaryWithoutBots.leading.type, "function");
});
