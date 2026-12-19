import assert from "node:assert/strict";
import { test } from "node:test";
import { registerLocalTs } from "../../test-support/local-ts.mjs";

const loader = registerLocalTs();
const { compileTsx, createTestRenderer, findAll, collectText } = await import("../../test-support/component-renderer");
const uiTokens = await import("../ui/tokens");
const launch = await import("./launch");
const model = await import("./model");
loader.deregister();

const baseTheme = { colors: { surface0: "#000000", surface1: "#222222" } };
const loadBotPicker = compileTsx("./quick-start.tsx", import.meta.url);

function renderBotPicker(compact: boolean, composer = false) {
  const renderer = createTestRenderer();
  const entry: Record<string, unknown> = {};
  const calls: string[] = [];
  const draft = { context: "new-workspace", prompt: "Desktop draft", setPrompt: (text: string) => { draft.prompt = text; } };
  const transport = { async send(text: string) { calls.push(text); } };
  const launcher = { open(id: string) { calls.push("open:" + id); } };
  const store = { error: "", async ensure({ id }: { id: string }) { calls.push("ensure:" + id); return { agentId: id }; }, hostId: "host", bots: [
    { id: "a", name: "Avery", roleTitle: "Design" },
    { id: "b", name: "Blair", roleTitle: "Engineering" },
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
  };
  loadBotPicker(entry, id => modules[id]);
  renderer.render({ type: composer ? entry.BotComposer : entry.BotShortcuts, key: null,
    props: { launcher, host: { id: "host" }, layout: { compact }, theme: baseTheme } });
  const nodes = (type: string) => findAll(renderer.getTree(), node => {
    if (node.type === "TextInput") return type === (node.props.multiline ? "TextInput" : "SearchField");
    return node.type === type;
  });
  function press(label: string) {
    const button = [...nodes("Button"), ...nodes("Pressable")].find(n => (n.props.label ?? n.props.title ?? n.props.accessibilityLabel) === label);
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
  return { nodes, press, input, search, select, send, calls, draft, transport, renderer, store, launcher, unmount: () => cleanup?.(), text: () => collectText(renderer.getTree()) };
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
    for (const composer of [false, true]) {
      const ui = renderBotPicker(false, composer);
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
