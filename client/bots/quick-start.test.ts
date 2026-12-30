import assert from "node:assert/strict";
import { test } from "node:test";
import { registerLocalTs } from "../../test-support/local-ts.mjs";

const loader = registerLocalTs();
const { compileTsx, createTestRenderer, findAll, collectText } = await import("../../test-support/component-renderer");
const uiTokens = await import("../ui/tokens");
const insights = await import("../../shared/insights");
const shared = await import("../../shared/bots");
const launch = await import("./launch");
const model = await import("./model");
const web = await import("../web");
loader.deregister();

const baseTheme = { colors: { surface0: "#000000", surface1: "#222222", statusSuccess: "#33cc88" } };
const loadBotPicker = compileTsx("./quick-start.tsx", import.meta.url);
const loadTopicPicker = compileTsx("./topic-picker.tsx", import.meta.url);

function renderBotPicker(compact: boolean, composer = false, layer?: unknown) {
  const renderer = createTestRenderer();
  const layout = { compact };
  const settings = { status: "ready", values: { hideSidebarEntry: false } };
  const hosts = [{ serverId: "host" }];
  const entry: Record<string, unknown> = {};
  const calls: string[] = [];
  const draft = { context: "new-workspace", prompt: "Desktop draft", setPrompt: (text: string) => { draft.prompt = text; } };
  const transport = { async send(text: string) { calls.push(text); } };
  const launcher = {
    ...launch.createBotLauncher(({ params }) => { calls.push(params?.action ?? "draft:" + params?.botId); }),
    open(id: string) { calls.push("open:" + id); },
  };
  const runtime = { provider: "codex", model: "fast" };
  type Input = { id: string; hostId: string; agentId: string; submission?: { text: string; requestId: string; checkOnly?: boolean } };
  const requests: Input[] = [];
  const store = { error: "", async chat(input: Input): Promise<{ agentId: string; status: string; error?: string }> {
    requests.push(input);
    const { agentId, submission } = input;
    if (!submission) { calls.push("ensure:" + agentId); return { agentId, status: "ready" }; }
    await transport.send(submission.text);
    return { agentId, status: "sent" };
  }, hostId: "host", bots: [
    { id: "a", name: "Avery", roleTitle: "Design", activeAgentId: "a", runtime, threads: [{ agentId: "a" }] },
    { id: "b", name: "Blair", roleTitle: "Engineering", activeAgentId: null, runtime, threads: [{ agentId: "b" }] },
  ] };
  const modules: Record<string, unknown> = {
    react: { ...renderer.react, useSyncExternalStore: (_: unknown, snapshot: () => number) => snapshot() },
    "react/jsx-runtime": renderer.reactRuntime,
    "react-native": { Text: "Text", View: "View", Pressable: "Pressable", Platform: { OS: "web" } },
    "@getpaseo/plugin/client": {
      useSettings: () => settings, useHosts: () => hosts, useComposer: () => draft,
      useNewWorkspace: () => ({ host: { id: "host" } }), usePaseo: () => ({ agents: { ref: () => transport } }),
    },
    "@getpaseo/plugin/client/ui": {
      Icon: "Icon", Combobox: "Combobox", ScrollView: "ScrollView", TextInput: "TextInput", useToast: () => ({ show: (text: string) => calls.push(text) }),
    },
    "../ui/primitives": { Button: "Button", SearchField: "SearchField" },
    "../ui/tokens": uiTokens,
    "./identity": { BotAvatar: "Avatar" },
    "./model": model,
    "./store": { useBots: () => store },
    "./launch": launch,
    "../../shared/bots": shared,
    "../web": {
      dockTopicPicker: (platform: string, _: unknown, update: Parameters<typeof web.dockTopicPicker>[2]) =>
        web.dockTopicPicker(platform, layer, update),
      bindTopicPicker: (platform: string, _: unknown, close: Parameters<typeof web.bindTopicPicker>[2], choose: Parameters<typeof web.bindTopicPicker>[3]) =>
        web.bindTopicPicker(platform, layer, close, choose),
    },
  };
  const topic = {};
  loadTopicPicker(topic, id => modules[id]);
  modules["./topic-picker"] = topic;
  loadBotPicker(entry, id => modules[id]);
  renderer.render({ type: composer ? entry.BotComposer : entry.BotShortcuts, key: null,
    props: { launcher, host: { id: "host" }, layout, theme: baseTheme } });
  const nodes = (type: string) => findAll(renderer.getTree(), node => {
    if (node.type === "TextInput") return type === (node.props.multiline ? "TextInput" : "SearchField");
    return node.type === type;
  });
  function press(label: string) {
    const button = [...nodes("Button"), ...nodes("Pressable")].find(n => (n.props.label || n.props.title || n.props.accessibilityLabel) === label);
    assert.ok(button && !button.props.disabled);
    (button.props.onPress as () => void)();
    renderer.rerender();
  }
  function input(type: string, value: string) {
    (nodes(type)[0].props.onChangeText as (text: string) => void)(value);
    renderer.rerender();
  }
  const picker = () => nodes("Combobox")[0].props;
  const search = (query: string) => (picker().search as (input: { query: string }) => Promise<{ id: string; label: string }[]>)({ query });
  const select = (id = "a", label = "Avery") =>
    (picker().onSelect as (input: { item: { id: string; label: string } }) => void | Promise<void>)({ item: { id, label } });
  const send = () => nodes("Pressable").find(n => n.props.accessibilityLabel === "仅发送文字给 Avery")!;
  const unmount = () => renderer.render({ type: "View", props: {}, key: null });
  return { settings, hosts, layout, nodes, press, input, search, select, send, requests, calls, draft, transport, renderer, store, launcher, unmount, text: () => collectText(renderer.getTree()) };
}

const settle = () => new Promise<void>(resolve => setImmediate(resolve));

function renderDock() {
  const listeners = new Map<string, (event: object) => void>();
  const input = {};
  let height = 820;
  let width = 860;
  let present = true;
  let resize: (() => void) | undefined;
  const viewport = {
    get innerHeight() { return height; },
    ResizeObserver: class {
      constructor(fn: () => void) { resize = fn; }
      observe() {}
      disconnect() { resize = undefined; }
    },
    addEventListener(name: string, fn: () => void) { listeners.set(name, fn); },
    removeEventListener(name: string) { listeners.delete(name); },
  };
  const button = { getBoundingClientRect: () => ({ top: 372, bottom: 404, right: 220, height: 32 }) };
  const form = {
    querySelector: (selector: string) => present && selector.includes("import-session") ? button : null,
    querySelectorAll: () => [button],
    contains: () => present,
    getBoundingClientRect: () => ({ top: 80, bottom: 404, left: 80, right: width }),
    appendChild: (child: { parentElement: unknown }) => { child.parentElement = form; },
  };
  const row = { parentElement: form, getBoundingClientRect: () => ({ bottom: 180 }) };
  const origin = {
    closest: () => row,
    appendChild: (child: { parentElement: unknown }) => { child.parentElement = origin; },
  };
  const layer = {
    parentElement: origin as unknown,
    ownerDocument: { ...viewport, defaultView: viewport },
    contains: (target: unknown) => target === input,
    querySelector: () => input,
  };
  const ui = renderBotPicker(false, false, layer);
  ui.renderer.rerender();
  function event(type: string, props: object) {
    let consumed = false;
    listeners.get(type)?.({ target: input, preventDefault() { consumed = true; }, stopPropagation() {}, ...props });
    ui.renderer.rerender();
    return consumed;
  }
  return {
    ...ui, layer, origin, form, listeners,
    key: (key: string, props?: object) => event("keydown", { key, ...props }),
    outside: () => event("pointerdown", { target: {} }),
    resize(w: number, h: number, hasButton = true) {
      width = w;
      height = h;
      present = hasButton;
      resize?.();
      ui.renderer.rerender();
    },
    observing: () => !!resize,
  };
}

test("desktop places the picker beside import, flips it when short and cleans up on leave", () => {
  const ui = renderDock();
  const panel = () => ui.nodes("View").map(node => node.props.style as Record<string, number>)
    .find(style => style?.width === 320)!;
  assert.equal(ui.layer.parentElement, ui.form);
  assert.equal(ui.nodes("Combobox").length, 0);
  assert.ok(ui.nodes("View").some(node => {
    const style = node.props.style as { left?: number; bottom?: number };
    return style?.left === 150 && style.bottom === 0;
  }));
  ui.press("新建 Bot 话题");
  assert.equal(panel().top, 40);
  assert.equal(ui.nodes("Avatar").length, 2);
  assert.match(ui.text(), /Engineering/);
  ui.resize(500, 476);
  assert.equal(panel().bottom, 40);
  assert.equal(panel().left, -62);
  ui.outside();
  assert.equal(ui.nodes("SearchField").length, 0);
  ui.press("新建 Bot 话题");
  assert.equal(ui.key("Escape"), true);
  assert.equal(ui.nodes("SearchField").length, 0);
  ui.resize(320, 480);
  assert.equal(ui.nodes("Combobox").length, 1);
  ui.resize(860, 820, false);
  assert.equal(ui.nodes("Combobox").length, 1);
  ui.resize(860, 820);
  ui.press("新建 Bot 话题");
  ui.unmount();
  assert.equal(ui.layer.parentElement, ui.origin);
  assert.equal(ui.listeners.size, 0);
  assert.equal(ui.observing(), false);
  assert.deepEqual(ui.calls, []);
});

test("topic menu supports arrow keys and ignores IME, empty results and repeated Enter", () => {
  const ui = renderDock();
  ui.press("新建 Bot 话题");
  ui.input("SearchField", " ENGINEER ");
  assert.equal(ui.nodes("Avatar").length, 1);
  assert.match(ui.text(), /Blair/);
  ui.input("SearchField", "missing");
  assert.match(ui.text(), /未找到/);
  assert.equal(ui.key("Enter"), true);
  ui.input("SearchField", "");
  assert.equal(ui.key("ArrowUp"), true);
  assert.equal(ui.key("ArrowDown"), true);
  assert.equal(ui.key("Enter", { isComposing: true }), false);
  assert.equal(ui.key("Enter", { keyCode: 229 }), false);
  assert.equal(ui.key("Enter", { repeat: true }), true);
  assert.deepEqual(ui.calls, []);
  assert.equal(ui.key("ArrowDown"), true);
  assert.equal(ui.key("Enter"), true);
  assert.deepEqual(ui.calls, ["draft:b"]);
  assert.equal(ui.launcher.getActive("host", "b")?.text, "");
  assert.equal(ui.draft.prompt, "Desktop draft");
  ui.unmount();
});

test("the empty list still offers Bot creation without creating an agent or losing text", async () => {
  const ui = renderDock();
  ui.store.bots = [];
  ui.renderer.rerender();
  ui.press("新建 Bot 话题");
  assert.match(ui.text(), /暂无 Bot/);
  ui.press("创建新 Bot");
  assert.deepEqual(ui.calls, ["create"]);
  assert.equal(ui.draft.prompt, "Desktop draft");
  ui.unmount();
  const fallback = renderBotPicker(false);
  fallback.store.bots = [];
  fallback.renderer.rerender();
  const [create] = await fallback.search("");
  await fallback.select(create.id, create.label);
  assert.deepEqual(fallback.calls, ["create"]);
  const compact = renderBotPicker(true);
  compact.store.bots = [];
  compact.renderer.rerender();
  compact.press("创建新 Bot");
  assert.deepEqual(compact.calls, ["create"]);
});

test("new workspace searches by role or name and starts a new topic even with an open thread", async () => {
  const ui = renderBotPicker(false);
  assert.equal(ui.text().trim(), "Bot");
  assert.deepEqual(await ui.search(" ENGINEER "), [{ id: "b", label: "Blair", description: "新话题 · Engineering" }]);
  assert.deepEqual((await ui.search("avery")).map(b => b.id), ["a"]);
  assert.deepEqual(await ui.search("no match"), []);
  await ui.select("b", "Blair");
  assert.deepEqual(ui.calls, ["draft:b"]);
  assert.equal(ui.launcher.getActive("host", "b")?.text, "");
  assert.equal(ui.draft.prompt, "Desktop draft");
});

test("rapid selection creates just one blank topic and keeps the previous draft recoverable", async () => {
  const ui = renderBotPicker(false);
  ui.launcher.openDraft("host", "a", ui.store.bots[0].runtime, "Keep me");
  const previous = ui.launcher.getActive("host", "a")!;
  ui.calls.length = 0;
  await Promise.all([ui.select(), ui.select()]);
  assert.deepEqual(ui.calls, ["draft:a"]);
  const fresh = ui.launcher.getActive("host", "a")!;
  assert.notEqual(fresh.id, previous.id);
  assert.equal(fresh.text, "");
  assert.equal(fresh.model, "fast");
  assert.equal(previous.text, "Keep me");
  assert.deepEqual(ui.launcher.recoveries("host"), [previous]);
});

function withRecipient() {
  const ui = renderBotPicker(false, true);
  ui.select();
  ui.renderer.rerender();
  return ui;
}

test("choosing or canceling a recipient never sends or changes the workspace draft", () => {
  const ui = withRecipient();
  assert.equal(ui.send().props.disabled, false);
  ui.press("取消选择 Bot");
  assert.equal(ui.nodes("Combobox").length, 1);
  assert.equal(ui.draft.prompt, "Desktop draft");
  assert.deepEqual(ui.calls, []);
});

test("blank drafts disable the explicit send button", () => {
  const ui = withRecipient();
  ui.draft.prompt = "  ";
  ui.renderer.rerender();
  assert.equal(ui.send().props.disabled, true);
});

test("desktop sends the current text once despite repeat presses", async () => {
  const ui = withRecipient();
  const click = ui.send().props.onPress as () => void;
  click();
  click();
  await settle();
  assert.deepEqual(ui.calls, ["ensure:a", "Desktop draft", "open:a", "文字已发送给 Avery"]);
  assert.equal(ui.draft.prompt, "");
});

test("mobile list expands inline, filters, and starts a topic in one tap", async () => {
  const ui = renderBotPicker(true);
  ui.press("新话题");
  ui.input("SearchField", "engineering");
  assert.equal(ui.nodes("Avatar").length, 1);
  ui.press("为 Blair 新建话题");
  await settle();
  assert.deepEqual(ui.calls, ["draft:b"]);
});

test("mobile text is independent, survives reselection and clears on success", async () => {
  const ui = renderBotPicker(true);
  ui.press("写给 Bot");
  ui.press("选择 Blair");
  ui.input("TextInput", "Hello");
  ui.press("重选");
  ui.press("选择 Avery");
  assert.equal(ui.nodes("TextInput")[0].props.value, "Hello");
  assert.deepEqual(ui.calls, []);
  ui.press("仅发送文字给 Avery");
  await settle();
  assert.deepEqual(ui.calls, ["ensure:a", "Hello", "open:a", "文字已发送给 Avery"]);
  assert.equal(ui.draft.prompt, "Desktop draft");
  ui.renderer.rerender();
  ui.press("写给 Bot");
  ui.press("选择 Avery");
  assert.equal(ui.nodes("TextInput")[0].props.value, "");
});

test("mobile search empty state and collapse", () => {
  const ui = renderBotPicker(true);
  ui.press("新话题");
  ui.input("SearchField", "missing");
  assert.match(ui.text(), /未找到/);
  ui.press("新话题");
  assert.equal(ui.nodes("SearchField").length, 0);
  assert.equal(renderBotPicker(true, true).text(), "");
});

test("multi-host composer follows the selected workspace and drops previous recipients", () => {
  const ui = renderBotPicker(false, true);
  ui.hosts.push({ serverId: "other" });
  const count = () => {
    ui.renderer.rerender();
    return ui.nodes("Combobox").filter(node => node.props.title === "发给 Bot").length;
  };
  assert.equal(count(), 0);
  const first = ui.launcher.mountWorkspace("host");
  assert.equal(count(), 1);
  ui.select();
  ui.renderer.rerender();
  assert.ok(ui.send());
  const next = ui.launcher.mountWorkspace("other");
  first();
  assert.equal(count(), 0);
  assert.equal(ui.send(), undefined);
  const last = ui.launcher.mountWorkspace("host");
  next();
  assert.equal(count(), 1);
  assert.equal(ui.send(), undefined);
  last();
  assert.equal(count(), 0);
});

test("unavailable stores hide both entries", () => {
  for (const state of ["offline", "other"]) {
    for (const [compact, composer] of [[false, false], [false, true], [true, false]]) {
      const ui = renderBotPicker(compact, composer);
      if (state === "offline") ui.store.error = "offline";
      if (state === "other") ui.store.hostId = "other";
      assert.equal(ui.renderer.rerender(), null);
    }
  }
});

test("stale selection cannot open a missing bot", async () => {
  const ui = renderBotPicker(false);
  await ui.select("gone");
  assert.deepEqual(ui.calls, []);
});

test("leaving the new workspace invalidates a pending picker selection", async () => {
  const ui = renderBotPicker(false);
  const choose = ui.nodes("Combobox")[0].props.onSelect as (event: { item: { id: string } }) => void;
  ui.unmount();
  choose({ item: { id: "a" } });
  assert.deepEqual(ui.calls, []);
});

test("a bot with no threads takes workspace text only through the explicit send action", async () => {
  for (const send of [false, true]) {
    const ui = renderBotPicker(false, send);
    ui.store.bots[1].threads = [];
    await ui.select("b", "Blair");
    ui.renderer.rerender();
    if (send) ui.press("仅发送文字给 Blair");
    assert.deepEqual(ui.calls, ["draft:b"]);
    assert.equal(ui.launcher.getActive("host", "b")?.text, send ? "Desktop draft" : "");
    assert.equal(ui.draft.prompt, send ? "" : "Desktop draft");
  }
});

test("unmount and host switch cancel delivery during ensure", async () => {
  for (const leave of ["unmount", "switch"]) {
    const ui = withRecipient();
    ui.press("仅发送文字给 Avery");
    if (leave === "unmount") ui.unmount();
    else {
      ui.store.hostId = "other";
      ui.renderer.rerender();
    }
    await settle();
    assert.deepEqual(ui.calls, ["ensure:a"]);
    assert.equal(ui.draft.prompt, "Desktop draft");
  }
});

test("late completion after unmount cannot clear or navigate", async () => {
  const ui = withRecipient();
  ui.transport.send = async text => { ui.calls.push(text); ui.unmount(); };
  ui.press("仅发送文字给 Avery");
  await settle();
  assert.equal(ui.draft.prompt, "Desktop draft");
  assert.ok(!ui.calls.includes("open:a"));
});

test("stale drafts stop delivery and failed retries preserve text", async () => {
  const ui = withRecipient();
  ui.press("仅发送文字给 Avery");
  ui.draft.prompt = "Edited";
  ui.renderer.rerender();
  await settle();
  assert.match(ui.calls.at(-1)!, /草稿已修改/);
  ui.transport.send = async () => { throw new Error("offline"); };
  ui.renderer.rerender();
  ui.press("仅发送文字给 Avery");
  await settle();
  assert.match(ui.calls.at(-1)!, /offline/);
  assert.equal(ui.draft.prompt, "Edited");
  ui.renderer.rerender();
  assert.equal(ui.send(), undefined);
  assert.ok(ui.nodes("Button").some(node => node.props.label === "核对发送回执"));
});

test("failed navigation after success produces one receipt and clears selection", async () => {
  const ui = withRecipient();
  ui.launcher.open = () => { throw new Error("navigation failed"); };
  ui.press("仅发送文字给 Avery");
  await settle();
  ui.renderer.rerender();
  assert.deepEqual(ui.calls, ["ensure:a", "Desktop draft", "文字已发送，请从侧栏打开 Bot 会话"]);
  assert.equal(ui.nodes("Combobox").length, 1);
});

test("switching from a compact draft to the desktop shortcut starts a blank topic without sending", async () => {
  const ui = renderBotPicker(true);
  ui.press("写给 Bot");
  ui.press("选择 Avery");
  ui.input("TextInput", "Private draft");
  ui.layout.compact = false;
  ui.renderer.rerender();
  await ui.select("b", "Blair");
  assert.deepEqual(ui.calls, ["draft:b"]);
  assert.equal(ui.launcher.getActive("host", "b")?.text, "");
});

test("compact search and expandable text clear independently", () => {
  const ui = renderBotPicker(true);
  ui.press("写给 Bot");
  ui.input("SearchField", "engineering");
  ui.press("清空搜索");
  assert.equal(ui.nodes("Avatar").length, 2);
  ui.press("选择 Avery");
  const height = () => (ui.nodes("TextInput")[0].props.style as { height: number }).height;
  const initial = height();
  ui.input("TextInput", "long draft\nsecond line\nthird line");
  ui.press("展开");
  assert.ok(height() > initial);
  ui.input("TextInput", "short");
  ui.input("TextInput", "first\nsecond");
  assert.equal(height(), initial);
  ui.press("清空 Bot 消息");
  assert.equal(ui.send().props.disabled, true);
  assert.equal(ui.draft.prompt, "Desktop draft");
});

test("switching actions clears selection and filter but keeps independently written text", () => {
  const ui = renderBotPicker(true);
  ui.press("写给 Bot");
  ui.input("SearchField", "engineering");
  ui.press("选择 Blair");
  ui.input("TextInput", "   ");
  assert.equal(ui.nodes("Pressable").find(n => n.props.accessibilityLabel === "仅发送文字给 Blair")!.props.disabled, true);
  ui.input("TextInput", "Keep me");
  ui.press("新话题");
  assert.equal(ui.nodes("Avatar").length, 2);
  assert.equal(ui.nodes("SearchField")[0].props.value, "");
  assert.match(ui.text(), /新建/);
  ui.press("写给 Bot");
  assert.match(ui.text(), /选择/);
  ui.press("选择 Avery");
  assert.equal(ui.nodes("TextInput")[0].props.value, "Keep me");
  assert.deepEqual(ui.calls, []);
});

test("sending locks cancellation, reselection and action switching", async () => {
  for (const compact of [true, false]) {
    const ui = compact ? renderBotPicker(true) : withRecipient();
    if (compact) {
      ui.press("写给 Bot");
      ui.press("选择 Avery");
      ui.input("TextInput", "Mobile");
    } else assert.match(ui.text(), /回车新建普通会话/);
    ui.press("仅发送文字给 Avery");
    const buttons = [...ui.nodes("Pressable"), ...ui.nodes("Button")];
    for (const label of compact ? ["重选", "写给 Bot", "新话题"] : ["取消选择 Bot"]) {
      assert.equal(buttons.find(n => (n.props.label || n.props.accessibilityLabel) === label)?.props.disabled, true);
    }
    await settle();
  }
});

test("hideNewWorkspaceBotProjects hides matched Bot projects by placement viewKey or rootPath, observes late popovers, and restores on cleanup", () => {
  type FakeNode = {
    childElementCount: number;
    textContent: string | null;
    style: { display: string };
    attrs: Map<string, string>;
    children: FakeNode[];
    getAttribute(name: string): string | null;
    setAttribute(name: string, value: string): void;
    removeAttribute(name: string): void;
    querySelectorAll(selector: string): FakeNode[];
  };
  const makeNode = (text: string | null, attrs: Record<string, string> = {}, children: FakeNode[] = [], display = "flex"): FakeNode => {
    const attrMap = new Map(Object.entries(attrs));
    const node: FakeNode = {
      get childElementCount() { return this.children.length; },
      textContent: text,
      style: { display },
      attrs: attrMap,
      children,
      getAttribute: (name) => attrMap.get(name) ?? null,
      setAttribute: (name, value) => { attrMap.set(name, value); },
      removeAttribute: (name) => { attrMap.delete(name); },
      querySelectorAll(selector: string) {
        const out: FakeNode[] = [];
        const walk = (list: FakeNode[]) => {
          for (const child of list) {
            if (selector === "*") out.push(child);
            else if (
              selector === '[data-testid^="new-workspace-project-picker-option-"]' &&
              (child.getAttribute("data-testid") ?? "").startsWith("new-workspace-project-picker-option-")
            ) {
              out.push(child);
            }
            walk(child.children);
          }
        };
        walk(this.children);
        return out;
      },
    };
    return node;
  };

  const makeOption = (viewKey: string, label: string, description: string, display = "flex") =>
    makeNode(null, { "data-testid": `new-workspace-project-picker-option-${viewKey}` }, [
      makeNode(label),
      makeNode(description),
    ], display);

  const botPlacement = makeOption(JSON.stringify(["host-1", "prj_bot_a"]), "bots/阿明", "/srv/data/bot-workspaces/bot-aming");
  const botPlacementIndexed = makeOption(JSON.stringify(["placement", "host-1", "prj_bot_b", 0]), "bots/小源", "/srv/data/bot-workspaces/bot-xiaoyuan");
  const botEquivalence = makeOption("non_git:shared-key", "bots", "/srv/data/bot-workspaces/");
  const foreignHostSameId = makeOption(JSON.stringify(["host-2", "prj_bot_a"]), "remote-proj", "/srv/remote/app");
  const normalTelegramBot = makeOption("git:telegram-bot", "petauron/dev/telegram-bot", "/srv/repos/petauron/dev/telegram-bot");
  const normalMyBotWorkspaces = makeOption("non_git:my-bot-ws", "my-bot-workspaces", "/srv/data/my-bot-workspaces/bot-aming");

  const body = makeNode(null, {}, [botPlacement, foreignHostSameId, normalTelegramBot, normalMyBotWorkspaces]);
  let notifyMutation: (() => void) | undefined;
  let disconnected = false;
  class FakeMutationObserver {
    constructor(callback: () => void) { notifyMutation = callback; }
    observe() {}
    disconnect() { disconnected = true; }
  }
  const anchor = { ownerDocument: { body, defaultView: { MutationObserver: FakeMutationObserver } } };
  const target = {
    hostId: "host-1",
    projectIds: new Set(["prj_bot_a", "prj_bot_b"]),
    rootPaths: new Set(["/srv/data/bot-workspaces", "/srv/data/bot-workspaces/bot-aming"]),
  };

  assert.equal(web.hideNewWorkspaceBotProjects("ios", anchor, target), undefined);
  assert.equal(botPlacement.style.display, "flex");

  const cleanup = web.hideNewWorkspaceBotProjects("web", anchor, target);
  assert.equal(typeof cleanup, "function");
  assert.equal(botPlacement.style.display, "none");
  assert.equal(botPlacement.getAttribute("data-paseo-plus-hidden-bot-project"), "1");
  assert.equal(foreignHostSameId.style.display, "flex");
  assert.equal(normalTelegramBot.style.display, "flex");
  assert.equal(normalMyBotWorkspaces.style.display, "flex");

  body.children.push(botPlacementIndexed, botEquivalence);
  notifyMutation?.();
  assert.equal(botPlacementIndexed.style.display, "none");
  assert.equal(botEquivalence.style.display, "none");

  cleanup?.();
  assert.equal(disconnected, true);
  assert.equal(botPlacement.style.display, "flex");
  assert.equal(botPlacement.getAttribute("data-paseo-plus-hidden-bot-project"), null);
  assert.equal(botPlacementIndexed.style.display, "flex");
  assert.equal(botEquivalence.style.display, "flex");
});

for (const compact of [false, true]) {
  test(`quick send ${compact ? "mobile" : "desktop"} checks only the original request and requires a separate manual resend`, async () => {
    const ui = compact ? renderBotPicker(true) : withRecipient();
    if (compact) {
      ui.press("写给 Bot");
      ui.press("选择 Avery");
      ui.input("TextInput", "Desktop draft");
    }
    let sends = 0;
    const original = ui.store.chat;
    ui.store.chat = async input => {
      if (!input.submission) return original(input);
      ui.requests.push(input);
      if (input.submission.checkOnly) return { agentId: input.agentId, status: "uncertain" };
      sends++;
      if (sends === 1 && compact) throw new Error("offline");
      return { agentId: input.agentId, status: sends === 1 ? "uncertain" : "sent" };
    };
    const stale = ui.send().props.onPress as () => void;
    ui.press("仅发送文字给 Avery");
    stale();
    await settle();
    ui.renderer.rerender();
    assert.equal(sends, 1);
    assert.equal(ui.send(), undefined);
    const first = ui.requests[1];
    assert.equal(first.submission?.text, "Desktop draft");
    assert.ok(first.submission?.requestId);
    ui.press("核对发送回执");
    await settle();
    ui.renderer.rerender();
    assert.deepEqual(ui.requests[2], { ...first, submission: { ...first.submission, checkOnly: true } });
    assert.equal(sends, 1);
    ui.press("确认未送达，允许重发");
    await settle();
    assert.equal(sends, 1);
    assert.equal(compact ? ui.nodes("TextInput")[0].props.value : ui.draft.prompt, "Desktop draft");
    ui.press("仅发送文字给 Avery");
    await settle();
    assert.equal(sends, 2);
    assert.notEqual(ui.requests.at(-1)?.submission?.requestId, first.submission?.requestId);
    assert.equal(ui.requests.at(-1)?.submission?.text, first.submission?.text);
    assert.ok(!ui.requests.at(-1)?.submission?.checkOnly);
    assert.equal(ui.calls.filter(item => item === "open:a").length, 1);
  });
}

test("reselection and edits never redirect an ambiguous receipt or clear the new text", async () => {
  const ui = withRecipient();
  const original = ui.store.chat;
  let checks = 0;
  ui.store.chat = async input => {
    if (!input.submission) return original(input);
    ui.requests.push(input);
    if (!input.submission.checkOnly) throw new Error("unknown");
    if (++checks === 1) throw new Error("offline");
    return { agentId: input.agentId, status: "sent" };
  };
  ui.press("仅发送文字给 Avery");
  await settle();
  ui.renderer.rerender();
  const pending = ui.launcher.quickReceipt("host", "a");
  assert.ok(pending);
  assert.equal(ui.launcher.quickReceipt("other", "a"), undefined);
  ui.press("取消选择 Bot");
  await ui.select("b", "Blair");
  ui.renderer.rerender();
  assert.equal(ui.launcher.quickReceipt("host", "b"), undefined);
  ui.press("取消选择 Bot");
  ui.store.bots[0].activeAgentId = "changed";
  ui.draft.prompt = "a different message";
  await ui.select();
  ui.renderer.rerender();
  for (let i = 0; i < 2; i++) {
    ui.press("核对发送回执");
    await settle();
    ui.renderer.rerender();
    const check = ui.requests.at(-1)!;
    assert.deepEqual(check, { id: "a", hostId: "host", agentId: "a",
      submission: { text: "Desktop draft", requestId: pending.requestId, checkOnly: true } });
  }
  assert.equal(ui.draft.prompt, "a different message");
  assert.equal(ui.launcher.quickReceipt("host", "a"), undefined);
  assert.equal(ui.calls.some(call => call.startsWith("open:")), false);
});

test("known refusal unlocks editing and ended targets copy to a draft without targeting another topic", async () => {
  const ui = withRecipient();
  ui.store.bots[0].threads.push({ agentId: "other" });
  ui.store.chat = async input => {
    ui.requests.push(input);
    return { agentId: input.agentId, status: input.submission ? "unstarted" : "ready", error: "approval" };
  };
  ui.press("仅发送文字给 Avery");
  await settle();
  ui.renderer.rerender();
  assert.equal(ui.send().props.disabled, false);
  assert.equal(ui.launcher.quickReceipt("host", "a"), undefined);
  ui.store.chat = async () => { throw new Error("wrong owner"); };
  ui.press("仅发送文字给 Avery");
  await settle();
  ui.renderer.rerender();
  assert.equal(ui.launcher.getActive("host", "a"), undefined);
  ui.store.chat = async input => {
    assert.equal(input.agentId, "a");
    assert.equal(input.submission, undefined);
    return { agentId: "a", status: "ended" };
  };
  ui.press("仅发送文字给 Avery");
  await settle();
  assert.equal(ui.launcher.getActive("host", "a")?.text, "Desktop draft");
  assert.equal(ui.draft.prompt, "Desktop draft");
  assert.equal(ui.calls.some(call => call.startsWith("open:")), false);
});

test("hideSidebarEntry hides and restores desktop shortcuts, composer and compact actions without touching the draft", () => {
  for (const [compact, composer] of [[false, false], [false, true], [true, false]]) {
    const ui = renderBotPicker(compact, composer);
    const actions = () => ui.nodes("Combobox").length + ui.nodes("Pressable").length;
    assert.ok(actions());
    ui.settings.values.hideSidebarEntry = true;
    ui.renderer.rerender();
    assert.equal(actions(), 0);
    assert.equal(ui.draft.prompt, "Desktop draft");
    assert.deepEqual(ui.calls, []);
    ui.settings.values.hideSidebarEntry = false;
    ui.renderer.rerender();
    assert.ok(actions());
    ui.unmount();
  }
});

test("project filter still hides Bot and Insights workspaces while shortcuts are hidden", () => {
  const renderer = createTestRenderer();
  const entry: Record<string, unknown> = {};
  const host = { id: "host" };
  const roots = ["bot-workspaces", "insights-workspace", "normal"];
  const projects = roots.map(id => ({ hostId: host.id, ref: { id }, rootPath: "/home/.paseo-plus/" + id, displayName: id }));
  type Project = typeof projects[number];
  let hidden: string[] = [];
  const modules: Record<string, unknown> = {
    react: renderer.react, "react/jsx-runtime": renderer.reactRuntime,
    "react-native": { Platform: { OS: "web" }, View: "View" },
    "../../shared/insights": insights, "../../shared/bots": shared, "./model": model,
    "./store": { useBotHosts: () => new Map(), useBotList: () => ({}) },
    "@getpaseo/plugin/client": {
      useNewWorkspace: () => ({ host }),
      useSettings: () => ({ status: "ready", values: { ...shared.DEFAULT_BOTS_SETTINGS, hideSidebarEntry: true } }),
      useProjects: ({ where, groupBy }: { where(p: Project): boolean; groupBy(p: Project): unknown }) =>
        projects.filter(where).map(groupBy),
    },
    "../web": { hideNewWorkspaceBotProjects: (_os: string, _node: unknown, target: { projectIds: Set<string> }) => {
      hidden = [...target.projectIds];
    } },
  };
  compileTsx("./project-picker-filter.tsx", import.meta.url)(entry, id => modules[id]);
  renderer.render({ type: entry.BotProjectPickerFilter, key: null, props: { host } });
  assert.deepEqual(hidden, roots.slice(0, 2));
});
