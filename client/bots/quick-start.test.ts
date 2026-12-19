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
      Icon: "Icon", Action: "Action", ScrollView: "ScrollView", TextInput: "TextInput", Modal: { Content: "Content" }, useToast: () => ({ show: (text: string) => calls.push(text) }),
    },
    "../ui/primitives": { Button: "Button" },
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
    const button = [...nodes("Button"), ...nodes("Action"), ...nodes("Pressable")].find(n => (n.props.label ?? n.props.title ?? n.props.accessibilityLabel) === label);
    assert.ok(button && !button.props.disabled);
    (button.props.onPress as () => void)();
    renderer.rerender();
  }
  function input(type: string, value: string) {
    (nodes(type)[0].props.onChangeText as (text: string) => void)(value);
    renderer.rerender();
  }
  return { nodes, press, input, calls, draft, transport, renderer, store, launcher, unmount: () => cleanup?.(), text: () => collectText(renderer.getTree()) };
}

test("desktop workspace uses a single bot trigger and a searchable recipient list", () => {
  const ui = renderBotPicker(false);
  assert.equal(ui.text().trim(), "Bot 会话");
  ui.press("Bot 会话");
  assert.equal(ui.nodes("Avatar").length, 2);
  ui.input("SearchField", " ENGINEER ");
  assert.match(ui.text(), /Blair/);
  assert.doesNotMatch(ui.text(), /Avery/);
  ui.input("SearchField", "nothing");
  assert.match(ui.text(), /未找到/);
  const composer = renderBotPicker(false, true);
  composer.press("发给 Bot");
  assert.equal(composer.nodes("TextInput")[0].props.value, "Desktop draft");
  composer.input("TextInput", "");
  assert.equal(composer.draft.prompt, "");
  composer.input("TextInput", "New text");
  assert.equal(composer.draft.prompt, "New text");
});

test("compact workspace offers independent bot text without a composer contribution", () => {
  const ui = renderBotPicker(true);
  const send = () => ui.nodes("Button").filter(n => n.props.label === "发送");
  assert.match(ui.text(), /Bot 会话/);
  ui.press("写给 Bot");
  assert.equal(send().length, 2);
  ui.input("TextInput", "   ");
  assert.ok(send().every(n => n.props.disabled));
  ui.input("TextInput", "Mobile draft");
  ui.input("SearchField", "avery");
  assert.equal(send().length, 1);
  assert.equal(send()[0].props.disabled, false);
  assert.equal(ui.nodes("TextInput")[0].props.value, "Mobile draft");
});

const settle = () => new Promise<void>(resolve => setImmediate(resolve));

test("opens the selected conversation without sending and prevents double submission", async () => {
  const ui = renderBotPicker(false);
  ui.press("Bot 会话");
  ui.input("SearchField", "engineering");
  const click = ui.nodes("Button").find(node => node.props.label === "打开")!.props.onPress as () => void;
  click();
  click();
  await settle();
  assert.deepEqual(ui.calls, ["ensure:b", "open:b"]);
});

test("sending compact text keeps the workspace draft and clears only the delivered message", async () => {
  const ui = renderBotPicker(true);
  ui.press("写给 Bot");
  ui.input("TextInput", "Mobile");
  ui.press("发送");
  await settle();
  assert.deepEqual(ui.calls, ["ensure:a", "Mobile", "open:a", "文字已发送给 Avery"]);
  assert.equal(ui.draft.prompt, "Desktop draft");
  ui.renderer.rerender();
  ui.press("写给 Bot");
  assert.equal(ui.nodes("TextInput")[0].props.value, "");
});

test("desktop delivery rejects stale text, retains failed drafts and unlocks for retry", async () => {
  const ui = renderBotPicker(false, true);
  ui.press("发给 Bot");
  ui.press("发送");
  ui.draft.prompt = "Edited";
  ui.renderer.rerender();
  await settle();
  assert.match(ui.calls.at(-1)!, /草稿已修改/);
  const send = ui.transport.send;
  ui.transport.send = async () => { throw new Error("offline"); };
  ui.renderer.rerender();
  ui.press("发送");
  await settle();
  assert.match(ui.calls.at(-1)!, /offline/);
  assert.equal(ui.draft.prompt, "Edited");
  ui.transport.send = send;
  ui.renderer.rerender();
  ui.press("发送");
  await settle();
  assert.deepEqual(ui.calls.slice(-3), ["Edited", "open:a", "文字已发送给 Avery"]);
  assert.equal(ui.draft.prompt, "");
});

test("compact picker restores only its own text across mode switches and resets search", () => {
  const ui = renderBotPicker(true);
  const close = () => {
    const modal = findModal();
    (modal.props.onOpenChange as (open: boolean) => void)(false);
    ui.renderer.rerender();
  };
  function findModal() {
    return findAll(ui.renderer.getTree(), node => typeof node.props.onOpenChange === "function")[0];
  }
  ui.press("写给 Bot");
  ui.input("TextInput", "Keep me");
  ui.input("SearchField", "unknown");
  assert.match(ui.text(), /未找到/);
  close();
  ui.press("Bot 会话");
  assert.equal(ui.nodes("TextInput").length, 0);
  assert.equal(ui.nodes("Avatar").length, 2);
  close();
  ui.press("写给 Bot");
  assert.equal(ui.nodes("TextInput")[0].props.value, "Keep me");
  const clear = ui.nodes("Button").find(n => n.props.accessibilityLabel === "清空 Bot 消息")!;
  (clear.props.onPress as () => void)();
  ui.renderer.rerender();
  assert.equal(ui.nodes("TextInput")[0].props.value, "");
  assert.equal(ui.draft.prompt, "Desktop draft");
  assert.deepEqual(ui.calls, []);
});

test("compact composer does not duplicate the mobile actions", () => {
  const ui = renderBotPicker(true, true);
  assert.equal(ui.text().trim(), "");
  assert.equal(ui.nodes("Action").length, 0);
});

test("clear controls overlay their fields without changing text width", () => {
  const ui = renderBotPicker(true);
  ui.press("写给 Bot");
  const styles = () => ["SearchField", "TextInput"].map(type => ui.nodes(type)[0].props.style);
  const initial = styles();
  ui.input("TextInput", "message");
  assert.deepEqual(styles(), initial);
  ui.input("SearchField", "design");
  const overlays = findAll(ui.renderer.getTree(), node => node.type === "View" &&
    (node.props.style as { position?: string })?.position === "absolute" &&
    findAll(node, child => child.type === "Button" && child.props.icon === "X").length === 1);
  assert.equal(overlays.length, 2);
  const [messageClear, searchClear] = overlays.map(node => (node.props.style as { right: number }).right);
  assert.ok(messageClear >= 16);
  assert.equal(messageClear, searchClear);
  assert.deepEqual(styles(), initial);
  const clear = ui.nodes("Button").find(n => n.props.accessibilityLabel === "清空搜索")!;
  (clear.props.onPress as () => void)();
  ui.renderer.rerender();
  assert.equal(ui.nodes("Avatar").length, 2);
  assert.equal(ui.nodes("TextInput")[0].props.value, "message");
});

test("dialog has one scrolling list and leaves message correction enabled", () => {
  const ui = renderBotPicker(false, true);
  assert.equal(ui.nodes("Action")[0].props.icon, "Send");
  ui.press("发给 Bot");
  assert.equal(ui.nodes("Content")[0].props.scrollable, true);
  assert.equal(ui.nodes("ScrollView").length, 0);
  for (let i = 0; i < 10; i++) ui.store.bots.push({ id: String(i), name: "Extra " + i, roleTitle: "Sample" });
  ui.renderer.rerender();
  assert.equal(ui.nodes("Content")[0].props.scrollable, false);
  assert.equal(ui.nodes("ScrollView").length, 1);
  assert.equal(ui.nodes("SearchField")[0].props.autoCorrect, false);
  assert.notEqual(ui.nodes("TextInput")[0].props.autoCorrect, false);
  assert.ok(ui.nodes("Icon").some(n => n.props.name === "Search"));
});

test("unmounting or changing host during ensure stops delivery", async () => {
  for (const leave of ["unmount", "switch"]) {
    const ui = renderBotPicker(false, true);
    ui.press("发给 Bot");
    ui.press("发送");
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

test("late success after unmount never clears the draft or navigates", async () => {
  const ui = renderBotPicker(false, true);
  let finish!: () => void;
  const pending = new Promise<void>(resolve => { finish = resolve; });
  ui.transport.send = async text => { ui.calls.push(text); await pending; };
  ui.press("发给 Bot");
  ui.press("发送");
  await settle();
  ui.unmount();
  finish();
  await settle();
  assert.equal(ui.draft.prompt, "Desktop draft");
  assert.ok(ui.calls.includes("Desktop draft"));
  assert.ok(!ui.calls.some(call => call.startsWith("open:")));
});

test("long drafts can expand and collapse without changing the message or search", () => {
  for (const compact of [true, false]) {
    const ui = renderBotPicker(compact, !compact);
    ui.press(compact ? "写给 Bot" : "发给 Bot");
    const height = () => (ui.nodes("TextInput")[0].props.style as { height: number }).height;
    const initial = height();
    const text = compact ? "第一行\n第二行\n第三行" : "工作草稿".repeat(40);
    ui.input("TextInput", text);
    ui.input("SearchField", "design");
    ui.press("展开");
    assert.ok(height() > initial);
    ui.press("收起");
    assert.equal(height(), initial);
    assert.equal(ui.nodes("TextInput")[0].props.value, text);
    assert.equal(ui.nodes("SearchField")[0].props.value, "design");
    assert.equal(ui.nodes("Button").find(n => n.props.label === "展开")?.props.size, compact ? "default" : "sm");
    ui.press("展开");
    ui.input("TextInput", "短句");
    assert.equal(height(), initial);
    ui.input("TextInput", text);
    assert.equal(height(), initial);
    ui.press("展开");
    ui.input("TextInput", "");
    assert.equal(height(), initial);
    assert.deepEqual(ui.calls, []);
  }
});

test("unavailable stores expose no bot shortcuts or composer actions", () => {
  for (const [compact, composer] of [[true, false], [false, false], [false, true]]) {
    for (const state of ["offline", "other", "empty"]) {
      const ui = renderBotPicker(compact, composer);
      if (state === "offline") ui.store.error = "offline";
      if (state === "other") ui.store.hostId = "other";
      if (state === "empty") ui.store.bots = [];
      assert.equal(ui.renderer.rerender(), null);
    }
  }
});

test("clearing the desktop draft disables every recipient", () => {
  const ui = renderBotPicker(false, true);
  ui.press("发给 Bot");
  const clear = ui.nodes("Button").find(n => n.props.accessibilityLabel === "清空 Bot 消息")!;
  (clear.props.onPress as () => void)();
  ui.renderer.rerender();
  assert.equal(ui.draft.prompt, "");
  assert.deepEqual(ui.nodes("Button").filter(n => n.props.label === "发送").map(n => n.props.disabled), [true, true]);
});

test("successful delivery with failed navigation yields a single receipt and no retry dialog", async () => {
  const ui = renderBotPicker(false, true);
  ui.launcher.open = () => { throw new Error("navigation failed"); };
  ui.press("发给 Bot");
  ui.press("发送");
  await settle();
  ui.renderer.rerender();
  assert.deepEqual(ui.calls, ["ensure:a", "Desktop draft", "文字已发送，请从侧栏打开 Bot 会话"]);
  assert.equal(ui.draft.prompt, "");
  assert.equal(ui.nodes("Content").length, 0);
});

test("dismissal cannot close an in-flight delivery", async () => {
  const ui = renderBotPicker(false, true);
  ui.press("发给 Bot");
  ui.press("发送");
  const modal = findAll(ui.renderer.getTree(), n => typeof n.props.onOpenChange === "function")[0];
  (modal.props.onOpenChange as (open: boolean) => void)(false);
  ui.renderer.rerender();
  assert.equal(ui.nodes("Content").length, 1);
  await settle();
  ui.renderer.rerender();
  assert.equal(ui.nodes("Content").length, 0);
});
