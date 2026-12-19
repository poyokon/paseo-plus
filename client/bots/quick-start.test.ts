import assert from "node:assert/strict";
import { test } from "node:test";
import { registerLocalTs } from "../../test-support/local-ts.mjs";

const loader = registerLocalTs();
const { compileTsx, createTestRenderer, findAll, collectText } = await import("../../test-support/component-renderer");
const uiTokens = await import("../ui/tokens");
const shared = await import("../../shared/bots");
const launch = await import("./launch");
const model = await import("./model");
loader.deregister();

const baseTheme = { colors: { surface0: "#000000", surface1: "#222222" } };
const loadBotPicker = compileTsx("./quick-start.tsx", import.meta.url);

function renderBotPicker(compact: boolean, composer = false) {
  const renderer = createTestRenderer();
  const layout = { compact };
  const entry: Record<string, unknown> = {};
  const calls: string[] = [];
  const draft = { context: "new-workspace", prompt: "Desktop draft", setPrompt: (text: string) => { draft.prompt = text; } };
  const transport = { async send(text: string) { calls.push(text); } };
  const launcher = { getActive: () => undefined, recoveries: () => [], open(id: string) { calls.push("open:" + id); } };
  const store = { error: "", async findAgent({ id }: { id: string }) { calls.push("ensure:" + id); return { agentId: id }; }, hostId: "host", bots: [
    { id: "a", name: "Avery", roleTitle: "Design", activeAgentId: "a" },
    { id: "b", name: "Blair", roleTitle: "Engineering", activeAgentId: "b" },
  ] };
  let cleanup: (() => void) | undefined;
  const modules: Record<string, unknown> = {
    react: { ...renderer.react, useLayoutEffect: (fn: () => () => void) => { cleanup?.(); cleanup = fn(); } },
    "react/jsx-runtime": renderer.reactRuntime,
    "react-native": { Text: "Text", View: "View", Pressable: "Pressable" },
    "@getpaseo/plugin/client": {
      useComposer: () => draft,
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
  };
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
  return { layout, nodes, press, input, search, select, send, calls, draft, transport, renderer, store, launcher, unmount: () => cleanup?.(), text: () => collectText(renderer.getTree()) };
}

const settle = () => new Promise<void>(resolve => setImmediate(resolve));

test("desktop selection opens directly and searches by role or name", async () => {
  const ui = renderBotPicker(false);
  assert.equal(ui.text().trim(), "Bot 会话");
  assert.deepEqual((await ui.search(" ENGINEER ")).map(b => b.id), ["b"]);
  assert.deepEqual((await ui.search("avery")).map(b => b.id), ["a"]);
  assert.deepEqual(await ui.search("no match"), []);
  await ui.select("b", "Blair");
  assert.deepEqual(ui.calls, ["ensure:b", "open:b"]);
});

test("rapid selection can only open once", async () => {
  const ui = renderBotPicker(false);
  await Promise.all([ui.select(), ui.select()]);
  assert.deepEqual(ui.calls, ["ensure:a", "open:a"]);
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

test("mobile list expands inline, filters, and opens a row in one tap", async () => {
  const ui = renderBotPicker(true);
  ui.press("Bot 会话");
  ui.input("SearchField", "engineering");
  assert.equal(ui.nodes("Avatar").length, 1);
  ui.press("打开 Blair");
  await settle();
  assert.deepEqual(ui.calls, ["ensure:b", "open:b"]);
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
  ui.press("Bot 会话");
  ui.input("SearchField", "missing");
  assert.match(ui.text(), /未找到/);
  ui.press("Bot 会话");
  assert.equal(ui.nodes("SearchField").length, 0);
  assert.equal(renderBotPicker(true, true).text(), "");
});

test("unavailable stores hide both entries", () => {
  for (const state of ["offline", "other", "empty"]) {
    for (const [compact, composer] of [[false, false], [false, true], [true, false]]) {
      const ui = renderBotPicker(compact, composer);
      if (state === "offline") ui.store.error = "offline";
      if (state === "other") ui.store.hostId = "other";
      if (state === "empty") ui.store.bots = [];
      assert.equal(ui.renderer.rerender(), null);
    }
  }
});

test("stale selection cannot open a missing bot", async () => {
  const ui = renderBotPicker(false);
  await ui.select("gone");
  assert.deepEqual(ui.calls, []);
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
  assert.equal(ui.send().props.disabled, false);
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

test("switching from a compact draft to the desktop shortcut can only open a conversation", async () => {
  const ui = renderBotPicker(true);
  ui.press("写给 Bot");
  ui.press("选择 Avery");
  ui.input("TextInput", "Private draft");
  ui.layout.compact = false;
  ui.renderer.rerender();
  await ui.select("b", "Blair");
  assert.deepEqual(ui.calls, ["ensure:b", "open:b"]);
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
  ui.press("Bot 会话");
  assert.equal(ui.nodes("Avatar").length, 2);
  assert.equal(ui.nodes("SearchField")[0].props.value, "");
  assert.match(ui.text(), /打开/);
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
    for (const label of compact ? ["重选", "写给 Bot", "Bot 会话"] : ["取消选择 Bot"]) {
      assert.equal(buttons.find(n => (n.props.label || n.props.accessibilityLabel) === label)?.props.disabled, true);
    }
    await settle();
  }
});
