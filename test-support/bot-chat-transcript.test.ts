import assert from "node:assert/strict";
import { test } from "node:test";
import type { PluginTheme } from "@getpaseo/plugin";
import { registerLocalTs } from "./local-ts.mjs";
import type { VNode } from "./tsx-renderer";
import type { ChatTranscriptMessage, ChatTranscriptProps } from "../client/bots/chat-transcript";

const loader = registerLocalTs();
const { compileTsx, createRenderer, collectText, findAll, findPressables } = await import("./tsx-renderer");
const tokens = await import("../client/ui/tokens");
const primitivesMod = compileTsx(new URL("../client/ui/primitives.tsx", import.meta.url));
const bubbleMod = compileTsx(new URL("../client/bots/UserBubble.tsx", import.meta.url));
const transcriptMod = compileTsx(new URL("../client/bots/chat-transcript.tsx", import.meta.url));
loader.deregister();

const lightTheme: PluginTheme = {
  colors: {
    surface0: "#FFFFFF",
    surface1: "#F8FAFC",
    surface2: "#E2E8F0",
    border: "#CBD5E1",
    foreground: "#172033",
    foregroundMuted: "#475569",
    accent: "#166534",
    accentForeground: "#FFFFFF",
    statusWarning: "#92400E",
    statusSuccess: "#166534",
    statusDanger: "#991B1B",
  },
};

const darkTheme: PluginTheme = {
  colors: {
    surface0: "#0D0E11",
    surface1: "#14161B",
    surface2: "#1C1F28",
    border: "#23262E",
    foreground: "#F3F4F6",
    foregroundMuted: "#9BA1AE",
    accent: "#5E6AD2",
    accentForeground: "#FFFFFF",
    statusWarning: "#F59E0B",
    statusSuccess: "#10B981",
    statusDanger: "#EF4444",
  },
};

type ScrollCall =
  | { kind: "scrollToEnd"; animated?: boolean }
  | { kind: "scrollToOffset"; offset: number; animated?: boolean };

function createScrollEvent(offsetY: number, contentHeight: number, viewportHeight: number) {
  return {
    nativeEvent: {
      contentOffset: { x: 0, y: offsetY },
      contentSize: { width: 390, height: contentHeight },
      layoutMeasurement: { width: 390, height: viewportHeight },
    },
  };
}

function createLayoutEvent(width: number, height: number) {
  return {
    nativeEvent: {
      layout: { x: 0, y: 0, width, height },
    },
  };
}

function mountTranscript(initialProps: ChatTranscriptProps, platform: "web" | "ios" | "android" = "web") {
  const scrollCalls: ScrollCall[] = [];
  const listHandle = {
    scrollToEnd(opts?: { animated?: boolean }) {
      scrollCalls.push({ kind: "scrollToEnd", animated: opts?.animated });
    },
    scrollToOffset(opts: { offset: number; animated?: boolean }) {
      scrollCalls.push({ kind: "scrollToOffset", offset: opts.offset, animated: opts.animated });
    },
  };

  let tree: unknown = null;
  const renderer = createRenderer((nextTree) => {
    tree = nextTree;
  });

  const react = {
    ...renderer.react,
    memo<T>(component: T): T {
      return component;
    },
  };

  const rn = {
    ActivityIndicator: "ActivityIndicator",
    Platform: { OS: platform },
    Pressable: "Pressable",
    StyleSheet: { hairlineWidth: 1 },
    Text: "Text",
    View: "View",
  };

  const ui = {
    FlatList(props: Record<string, unknown>) {
      const ref = props.ref as { current: unknown } | undefined;
      if (ref) {
        ref.current = listHandle;
      }
      const data = Array.isArray(props.data) ? props.data : [];
      const slotChildren = [
        props.ListHeaderComponent,
        data.length === 0 ? props.ListEmptyComponent : null,
        props.ListFooterComponent,
      ].filter((part) => part != null);
      return { type: "FlatList", props: { ...props, children: slotChildren }, key: null } as VNode;
    },
    Icon: "Icon",
    Markdown(props: { children?: unknown }) {
      return { type: "Markdown", props, key: null } as VNode;
    },
    TextInput: "TextInput",
  };

  const primitivesExports: Record<string, unknown> = {};
  const bubbleExports = {};
  const transcriptExports: Record<string, unknown> = {};

  const baseRequire = (id: string): unknown => {
    if (id === "./native") return { CONTENT_MAX_WIDTH: 820 };
    if (id === "./UserBubble") return bubbleExports;
    if (id === "react") return react;
    if (id === "react/jsx-runtime") return renderer.reactRuntime;
    if (id === "react-native") return rn;
    if (id === "@getpaseo/plugin/client/ui") return ui;
    if (id === "../ui/tokens" || id === "./tokens") return tokens;
    if (id === "../ui/primitives") return primitivesExports;
    throw new Error(`Unexpected import in transcript fixture: ${id}`);
  };

  primitivesMod(primitivesExports, baseRequire);
  bubbleMod(bubbleExports, baseRequire);
  transcriptMod(transcriptExports, baseRequire);

  const ChatTranscript = transcriptExports.ChatTranscript as (props: ChatTranscriptProps) => VNode;
  let props = initialProps;

  const render = (nextProps?: ChatTranscriptProps) => {
    if (nextProps) props = nextProps;
    renderer.render({ type: ChatTranscript, props: props as unknown as Record<string, unknown>, key: null });
    return tree;
  };

  const rerender = () => render(props);

  const getFlatList = (): VNode => {
    const lists = findAll(tree, (node) => node.type === "FlatList");
    assert.equal(lists.length, 1, "Expected exactly one FlatList");
    return lists[0]!;
  };

  const renderRows = () => {
    const list = getFlatList();
    const data = (list.props.data as unknown[]) ?? [];
    const renderItem = list.props.renderItem as (info: { item: unknown; index: number }) => VNode;
    return data.map((item, index) => {
      const el = renderItem({ item, index });
      return renderer.render(el);
    });
  };

  render(initialProps);

  return {
    getTree: () => tree,
    getFlatList,
    scrollCalls,
    clearCalls: () => {
      scrollCalls.length = 0;
    },
    render,
    rerender,
    renderRows,
    emitLayout(width: number, height: number) {
      const onLayout = getFlatList().props.onLayout as (event: unknown) => void;
      onLayout(createLayoutEvent(width, height));
      rerender();
    },
    emitScroll(offsetY: number, contentHeight: number, viewportHeight: number) {
      const onScroll = getFlatList().props.onScroll as (event: unknown) => void;
      onScroll(createScrollEvent(offsetY, contentHeight, viewportHeight));
      rerender();
    },
    emitContentSize(width: number, height: number) {
      const onContentSizeChange = getFlatList().props.onContentSizeChange as (w: number, h: number) => void;
      onContentSizeChange(width, height);
      rerender();
    },
    emitBeginDrag() {
      const onScrollBeginDrag = getFlatList().props.onScrollBeginDrag as () => void;
      onScrollBeginDrag();
      rerender();
    },
    pressTopButton(match: string | RegExp) {
      const list = getFlatList();
      const buttons = findPressables(list.props.children, match);
      assert.equal(buttons.length, 1, `Expected one pagination button matching ${String(match)}`);
      (buttons[0]!.props.onPress as () => void)();
      rerender();
    },
    pressTreeButton(match: string | RegExp) {
      const buttons = findPressables(tree, match);
      assert.equal(buttons.length, 1, `Expected one button matching ${String(match)}`);
      (buttons[0]!.props.onPress as () => void)();
      rerender();
    },
    hasJumpToBottomButton() {
      return findPressables(tree, "回到底部").length > 0;
    },
  };
}

function makeMessages(ids: string[], role: ChatTranscriptMessage["role"] = "assistant"): ChatTranscriptMessage[] {
  return ids.map((id) => ({ id, role, text: `message ${id}` }));
}

test("renders loading, empty, empty-error retry, and inline error banner states", () => {
  let retries = 0;
  const h = mountTranscript({
    theme: lightTheme,
    messages: [],
    loading: true,
    botName: "HelperBot",
  });
  assert.match(collectText(h.getFlatList().props.ListEmptyComponent), /HelperBot/);

  h.render({ theme: lightTheme, messages: [], loading: false, botName: "HelperBot" });
  assert.match(collectText(h.getFlatList().props.ListEmptyComponent), /还没有消息/);
  assert.match(collectText(h.getFlatList().props.ListEmptyComponent), /HelperBot/);

  h.render({
    theme: darkTheme,
    messages: [],
    loading: false,
    error: "网络超时",
    onRetry: () => {
      retries += 1;
    },
    botName: "HelperBot",
  });
  const emptyErrorButtons = findPressables(h.getFlatList().props.children, "重试");
  assert.equal(emptyErrorButtons.length, 1);
  assert.match(collectText(h.getFlatList().props.children), /网络超时/);
  (emptyErrorButtons[0]!.props.onPress as () => void)();
  assert.equal(retries, 1);

  h.render({
    theme: darkTheme,
    messages: makeMessages(["m1"]),
    loading: false,
    error: "同步失败",
    onRetry: () => {
      retries += 1;
    },
    botName: "HelperBot",
  });
  assert.match(collectText(h.getTree()), /同步失败/);
  h.pressTreeButton("重试");
  assert.equal(retries, 2);
});

test("web bounds the initial batch and retains the row renderer during streaming", () => {
  const messages = Array.from({ length: 200 }, (_, i) => ({ id: String(i), role: "assistant" as const, text: "reply" }));
  const props = { theme: lightTheme, messages, loading: false, botName: "Bot" };
  const h = mountTranscript(props);
  const list = h.getFlatList();
  assert.equal(list.props.initialNumToRender, 24);
  h.render({ ...props, messages: [...messages, { id: "next", role: "assistant", text: "more" }] });
  assert.equal(h.getFlatList().props.renderItem, list.props.renderItem);
});

test("renders user, assistant, tool, and system messages with expected alignment and tool expand", () => {
  const messages: ChatTranscriptMessage[] = [
    { id: "u1", role: "user", text: "你好", pending: true },
    { id: "a1", role: "assistant", text: "**bold** reply" },
    { id: "a2", role: "assistant", text: "", pending: true },
    { id: "t1", role: "tool", text: "read file\nline 2 details\nline 3" },
    { id: "s1", role: "system", text: "已连接宿主" },
  ];
  const h = mountTranscript({ theme: lightTheme, messages, loading: false, botName: "Atlas" });
  const rows = h.renderRows();
  assert.equal(rows.length, 5);
  assert.equal((rows[0] as VNode).props.style && ((rows[0] as VNode).props.style as { alignItems?: string }).alignItems, "flex-end");
  assert.match(collectText(rows[0]), /发送中/);
  assert.equal(findAll(rows[1], (n) => n.type === "Markdown").length, 1);
  assert.match(collectText(rows[2]), /正在生成/);
  assert.equal(findAll(rows[3], (n) => n.type === "Pressable").length, 1);
  assert.match(collectText(rows[4]), /已连接宿主/);
});

test("short content load-older does not leave stale anchor that jumps on later streaming", () => {
  let loadOlderCalls = 0;
  const initial = makeMessages(["m1", "m2"]);
  const h = mountTranscript({
    theme: lightTheme,
    messages: initial,
    loading: false,
    loadingOlder: false,
    onLoadOlder: () => {
      loadOlderCalls += 1;
    },
    botName: "Atlas",
  });

  h.emitLayout(400, 600);
  h.emitContentSize(400, 240);
  h.emitScroll(0, 240, 600);
  h.clearCalls();

  h.pressTopButton("加载更早消息");
  assert.equal(loadOlderCalls, 1);

  h.render({
    theme: lightTheme,
    messages: initial,
    loading: false,
    loadingOlder: true,
    onLoadOlder: () => {
      loadOlderCalls += 1;
    },
    botName: "Atlas",
  });
  h.render({
    theme: lightTheme,
    messages: initial,
    loading: false,
    loadingOlder: false,
    onLoadOlder: () => {
      loadOlderCalls += 1;
    },
    botName: "Atlas",
  });

  h.emitContentSize(400, 1200);
  h.emitBeginDrag();
  h.emitScroll(300, 1200, 600);
  assert.equal(h.hasJumpToBottomButton(), true);
  h.clearCalls();

  h.emitContentSize(400, 1340);
  assert.deepEqual(h.scrollCalls, []);
});

test("failed or empty older-history load clears anchor so later streaming does not jump", () => {
  const messages = makeMessages(["m10", "m11", "m12"]);
  const onLoadOlder = () => {};
  const h = mountTranscript({
    theme: lightTheme,
    messages,
    loading: false,
    loadingOlder: false,
    onLoadOlder,
    botName: "Atlas",
  });

  h.emitLayout(400, 500);
  h.emitContentSize(400, 1500);
  h.emitBeginDrag();
  h.emitScroll(200, 1500, 500);
  h.clearCalls();

  h.pressTopButton("加载更早消息");
  h.render({ theme: lightTheme, messages, loading: false, loadingOlder: true, onLoadOlder, botName: "Atlas" });
  h.emitContentSize(400, 1544);
  assert.deepEqual(h.scrollCalls, []);

  h.render({
    theme: lightTheme,
    messages,
    loading: false,
    loadingOlder: false,
    error: "无更多历史或请求失败",
    onLoadOlder,
    botName: "Atlas",
  });

  h.emitContentSize(400, 1660);
  assert.deepEqual(h.scrollCalls, []);
});

test("older-history prepend while scrolled up compensates offset once and ignores subsequent streaming", () => {
  const initial = makeMessages(["m10", "m11", "m12"]);
  const prepended = makeMessages(["m1", "m2", "m10", "m11", "m12"]);
  const onLoadOlder = () => {};
  const h = mountTranscript({
    theme: lightTheme,
    messages: initial,
    loading: false,
    loadingOlder: false,
    onLoadOlder,
    botName: "Atlas",
  });

  h.emitLayout(400, 500);
  h.emitContentSize(400, 1500);
  h.emitBeginDrag();
  h.emitScroll(250, 1500, 500);
  h.clearCalls();

  h.pressTopButton("加载更早消息");
  h.render({ theme: lightTheme, messages: initial, loading: false, loadingOlder: true, onLoadOlder, botName: "Atlas" });
  h.emitContentSize(400, 1544);
  assert.deepEqual(h.scrollCalls, []);

  h.render({ theme: lightTheme, messages: prepended, loading: false, loadingOlder: false, onLoadOlder, botName: "Atlas" });
  h.emitContentSize(400, 2100);
  assert.deepEqual(h.scrollCalls, [{ kind: "scrollToOffset", offset: 850, animated: false }]);

  h.clearCalls();
  h.emitContentSize(400, 2280);
  assert.deepEqual(h.scrollCalls, []);
});

test("streaming append during in-flight older load does not misclassify as top insertion", () => {
  const initial = makeMessages(["m10", "m11"]);
  const onLoadOlder = () => {};
  const h = mountTranscript({
    theme: lightTheme,
    messages: initial,
    loading: false,
    loadingOlder: false,
    onLoadOlder,
    botName: "Atlas",
  });

  h.emitLayout(400, 500);
  h.emitContentSize(400, 1500);
  h.emitBeginDrag();
  h.emitScroll(200, 1500, 500);
  h.clearCalls();

  h.pressTopButton("加载更早消息");
  h.render({ theme: lightTheme, messages: initial, loading: false, loadingOlder: true, onLoadOlder, botName: "Atlas" });
  h.emitContentSize(400, 1620);
  assert.deepEqual(h.scrollCalls, []);

  h.render({ theme: lightTheme, messages: initial, loading: false, loadingOlder: false, onLoadOlder, botName: "Atlas" });
  h.emitContentSize(400, 1700);
  assert.deepEqual(h.scrollCalls, []);
});

test("appending a user message from another window does not pull a reader away from history", () => {
  const initial = makeMessages(["m1", "m2", "m3"]);
  const withRemoteUser: ChatTranscriptMessage[] = [
    ...initial,
    { id: "u-remote", role: "user", text: "sent from another window" },
  ];
  const h = mountTranscript({
    theme: lightTheme,
    messages: initial,
    loading: false,
    botName: "Atlas",
  });

  h.emitLayout(400, 500);
  h.emitContentSize(400, 1500);
  h.emitBeginDrag();
  h.emitScroll(180, 1500, 500);
  assert.equal(h.hasJumpToBottomButton(), true);
  h.clearCalls();

  h.render({
    theme: lightTheme,
    messages: withRemoteUser,
    loading: false,
    botName: "Atlas",
  });
  h.emitContentSize(400, 1590);
  assert.deepEqual(h.scrollCalls, []);
  assert.equal(h.hasJumpToBottomButton(), true);

  h.pressTreeButton("回到底部");
  assert.deepEqual(h.scrollCalls, [{ kind: "scrollToEnd", animated: true }]);
  h.emitScroll(1090, 1590, 500);
  assert.equal(h.hasJumpToBottomButton(), false);

  h.clearCalls();
  h.emitContentSize(400, 1680);
  assert.deepEqual(h.scrollCalls, [{ kind: "scrollToEnd", animated: false }]);
});

test("native inverted list keeps pagination at footer and never pulls scrolled-up reader on remote user message", () => {
  const initial = makeMessages(["m1", "m2"]);
  const h = mountTranscript(
    {
      theme: darkTheme,
      messages: initial,
      loading: false,
      onLoadOlder: () => {},
      botName: "Atlas",
    },
    "ios",
  );

  assert.equal(h.getFlatList().props.inverted, true);
  assert.equal(h.getFlatList().props.ListHeaderComponent, null);
  assert.ok(h.getFlatList().props.ListFooterComponent);

  h.emitLayout(390, 700);
  h.emitContentSize(390, 1800);
  h.emitScroll(240, 1800, 700);
  h.clearCalls();

  h.render({
    theme: darkTheme,
    messages: [...initial, { id: "u-remote", role: "user", text: "remote prompt" }],
    loading: false,
    onLoadOlder: () => {},
    botName: "Atlas",
  });
  h.emitContentSize(390, 1880);
  assert.deepEqual(h.scrollCalls, []);
  assert.equal(h.hasJumpToBottomButton(), true);
});

test("tool summaries toggle once with accessible expansion state, failures stay distinct", () => {
  let toggles = 0;
  const h = mountTranscript({ theme: lightTheme, loading: false, botName: "Test", messages: [
    { id: "group", role: "tool", text: "工具调用 · 8 次", group: { expanded: false, toggle: () => { toggles++; } } },
    { id: "bad", role: "tool", text: "执行命令 · 失败\nshell", tool: { name: "shell", label: "执行命令", status: "failed" } },
  ] });
  const [summary, failure] = h.renderRows();
  const button = findAll(summary, node => node.type === "Pressable")[0];
  assert.deepEqual(button.props.accessibilityState, { expanded: false });
  (button.props.onPress as () => void)();
  assert.equal(toggles, 1);
  assert.match(collectText(failure), /执行命令 · 失败/);
  assert.ok(findAll(failure, node => node.type === "Icon" && node.props.name === "TriangleAlert").length);
});

test("web bulk expansion from short or bottom-aligned lists preserves position and collapse clears jump button", () => {
  const props = { theme: lightTheme, loading: false, botName: "Test", messages: [{ id: "a", role: "tool" as const, text: "工具调用" }] };
  const h = mountTranscript({ ...props, foldState: new Set<string>() });
  h.emitLayout(700, 600);
  h.emitContentSize(700, 400);
  h.clearCalls();
  for (const height of [1500, 350, 1600]) {
    h.render({ ...props, foldState: new Set(height > 600 ? ["a"] : []) });
    h.emitContentSize(700, height);
    assert.equal(h.hasJumpToBottomButton(), height > 600);
    assert.deepEqual(h.scrollCalls, []);
  }
  h.emitScroll(1000, 1600, 600);
  h.render({ ...props, foldState: new Set(["a", "b"]) });
  h.emitContentSize(700, 2500);
  assert.deepEqual(h.scrollCalls, []);
});

test("image-only and mixed user bubbles show metadata placeholders separately from the original text", () => {
  const h = mountTranscript({ theme: lightTheme, botName: "Bot", loading: false,
    messages: [{ id: "one", role: "user", text: "", imageCount: 2 },
      { id: "two", role: "user", text: "caption", imageCount: 1 }] });
  const rows = h.renderRows();
  assert.match(collectText(rows[0]), /2 张图片.*不提供预览/);
  assert.match(collectText(rows[1]), /1 张图片/);
  assert.match(collectText(rows[1]), /caption/);
});
