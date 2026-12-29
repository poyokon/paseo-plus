import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";
import type {
  AgentSuggestionState,
  NextPromptEvent,
  PromptSuggestion,
} from "../../shared/next-prompt";
import type { StoreSubscriptionClient } from "./store";

const sourceDir = new URL("../../", import.meta.url).href;
const loader = registerHooks({
  resolve(specifier, context, next) {
    if (
      context.parentURL?.startsWith(sourceDir) &&
      !context.parentURL.includes("/node_modules/") &&
      specifier.startsWith(".") &&
      !specifier.endsWith(".ts")
    ) {
      return next(specifier + ".ts", context);
    }
    return next(specifier, context);
  },
});

const [prefillModule, storeModule, sharedModule, { createComposerInputs }] = await Promise.all([
  import("./prefill"),
  import("./store"),
  import("../../shared/next-prompt"),
  import("../web"),
]).finally(() => loader.deregister());
const { createPrefillController } = prefillModule;

const {
  connectNextPromptStore,
  createEligiblePredictionController,
  getAgentState,
  getAllStates,
  getNextPromptStore,
  subscribeEligible,
  subscribeEligibleInvalidation,
  subscribeStore,
} = storeModule;
const { refreshNextPromptRpc } = sharedModule;

type AgentId = string;
type WorkspaceId = string;
type LayoutListener = () => void;

interface MockComposer {
  prompt: string;
  setPromptCalls: string[];
  setPrompt(text: string): void;
}

function createMockComposer(initialPrompt = ""): MockComposer {
  const composer: MockComposer = {
    prompt: initialPrompt,
    setPromptCalls: [],
    setPrompt(text: string) {
      composer.prompt = text;
      composer.setPromptCalls.push(text);
    },
  };
  return composer;
}

function makeSuggestion(id: string, label: string, prompt: string): PromptSuggestion {
  return { id, label, prompt };
}

function makeState(
  overrides: Partial<AgentSuggestionState> & Pick<AgentSuggestionState, "status">,
): AgentSuggestionState {
  return {
    agentId: "agent-1",
    workspaceId: "ws-1",
    suggestions: [],
    updatedAt: "2026-12-03T15:00:00.000Z",
    error: null,
    ...overrides,
  };
}

test("unmodified prefill is cleared when remove, loading, idle, or error arrives", () => {
  const composer = createMockComposer("");
  const controller = createPrefillController(() => composer);

  // Round 1 ready -> auto-prefills suggestion 1
  controller.handleState(
    makeState({
      status: "ready",
      updatedAt: "2026-12-03T15:00:01.000Z",
      suggestions: [makeSuggestion("s1", "旧建议", "继续运行旧测试")],
    }),
    true,
  );
  assert.equal(composer.prompt, "继续运行旧测试");
  assert.equal(controller.get("agent-1")?.lastFilledPrompt, "继续运行旧测试");

  // Subagent notification triggers turn N+1 -> server sends remove -> pruned from activeIds
  controller.pruneRemoved(new Set<AgentId>());
  assert.equal(composer.prompt, "");
  assert.equal(controller.get("agent-1"), undefined);

  // Round 2 ready -> composer is now empty so new suggestion auto-prefills cleanly
  controller.handleState(
    makeState({
      status: "ready",
      updatedAt: "2026-12-03T15:00:02.000Z",
      suggestions: [makeSuggestion("s2", "新建议", "检查最新构建结果")],
    }),
    true,
  );
  assert.equal(composer.prompt, "检查最新构建结果");

  // Transition to loading clears unmodified prefill
  controller.handleState(
    makeState({
      status: "loading",
      updatedAt: "2026-12-03T15:00:03.000Z",
    }),
    true,
  );
  assert.equal(composer.prompt, "");
  assert.equal(controller.get("agent-1")?.lastFilledPrompt, null);
  assert.equal(controller.get("agent-1")?.activeIndex, 0);

  // Round 3 ready -> idle/error also clears unmodified prefill
  controller.handleState(
    makeState({
      status: "ready",
      updatedAt: "2026-12-03T15:00:04.000Z",
      suggestions: [makeSuggestion("s3", "第三轮", "提交变更并补充说明")],
    }),
    true,
  );
  assert.equal(composer.prompt, "提交变更并补充说明");

  controller.handleState(
    makeState({
      status: "error",
      updatedAt: "2026-12-03T15:00:05.000Z",
      error: "timeout",
    }),
    true,
  );
  assert.equal(composer.prompt, "");
  assert.equal(controller.get("agent-1")?.lastFilledPrompt, null);
});

test("user-edited composer text is never cleared on remove/loading or overwritten on new ready", () => {
  const composer = createMockComposer("");
  const controller = createPrefillController(() => composer);

  controller.handleState(
    makeState({
      status: "ready",
      updatedAt: "2026-12-03T15:01:01.000Z",
      suggestions: [makeSuggestion("s1", "旧建议", "继续检查接口")],
    }),
    true,
  );
  assert.equal(composer.prompt, "继续检查接口");

  // User edits even a single character
  composer.prompt = "继续检查接口并补测试";

  // remove arrives -> must NOT clear user's edited prompt
  controller.pruneRemoved(new Set<AgentId>());
  assert.equal(composer.prompt, "继续检查接口并补测试");
  assert.equal(controller.get("agent-1"), undefined);

  // New ready arrives -> must NOT overwrite user's edited prompt
  controller.handleState(
    makeState({
      status: "ready",
      updatedAt: "2026-12-03T15:01:02.000Z",
      suggestions: [makeSuggestion("s2", "新建议", "全新的建议内容")],
    }),
    true,
  );
  assert.equal(composer.prompt, "继续检查接口并补测试");
  assert.equal(controller.get("agent-1")?.lastFilledPrompt, null);

  // Even when a ready prefill was edited and another ready arrives without remove, never overwrite
  composer.prompt = "";
  controller.handleState(
    makeState({
      status: "ready",
      updatedAt: "2026-12-03T15:01:03.000Z",
      suggestions: [makeSuggestion("s3", "第三轮", "运行类型检查")],
    }),
    true,
  );
  assert.equal(composer.prompt, "运行类型检查");
  composer.prompt = "运行类型检查！";

  controller.handleState(
    makeState({
      status: "ready",
      updatedAt: "2026-12-03T15:01:04.000Z",
      suggestions: [makeSuggestion("s4", "第四轮", "部署到预发环境")],
    }),
    true,
  );
  assert.equal(composer.prompt, "运行类型检查！");
  assert.equal(controller.get("agent-1")?.lastFilledPrompt, null);
});

test("missed remove before new ready safely replaces unmodified old prefill with new suggestion", () => {
  const composer = createMockComposer("");
  const controller = createPrefillController(() => composer);

  controller.handleState(
    makeState({
      status: "ready",
      updatedAt: "2026-12-03T15:02:01.000Z",
      suggestions: [
        makeSuggestion("s1", "旧建议1", "旧建议第一条"),
        makeSuggestion("s2", "旧建议2", "旧建议第二条"),
      ],
    }),
    true,
  );
  assert.equal(composer.prompt, "旧建议第一条");

  // User cycles to suggestion 2 (still tracked as unmodified prefill)
  const cycled = controller.cycle("agent-1", [
    makeSuggestion("s1", "旧建议1", "旧建议第一条"),
    makeSuggestion("s2", "旧建议2", "旧建议第二条"),
  ]);
  assert.equal(cycled, "cycled");
  assert.equal(composer.prompt, "旧建议第二条");
  assert.equal(controller.get("agent-1")?.lastFilledPrompt, "旧建议第二条");

  // Reconnect / coalesced event skips remove and directly delivers a new ready batch
  controller.handleState(
    makeState({
      status: "ready",
      updatedAt: "2026-12-03T15:02:02.000Z",
      suggestions: [makeSuggestion("s3", "新建议1", "新一轮预测结果")],
    }),
    true,
  );
  assert.equal(composer.prompt, "新一轮预测结果");
  assert.equal(controller.get("agent-1")?.lastFilledPrompt, "新一轮预测结果");
  assert.equal(controller.get("agent-1")?.activeIndex, 0);
  assert.equal(controller.get("agent-1")?.appliedUpdatedAt, "2026-12-03T15:02:02.000Z");

  // Re-syncing the same updatedAt must not overwrite again
  composer.prompt = "用户刚改的文本";
  controller.handleState(
    makeState({
      status: "ready",
      updatedAt: "2026-12-03T15:02:02.000Z",
      suggestions: [makeSuggestion("s3", "新建议1", "新一轮预测结果")],
    }),
    true,
  );
  assert.equal(composer.prompt, "用户刚改的文本");
});

const batch = makeState({
  status: "ready",
  suggestions: [makeSuggestion("1", "第一条", "继续检查"), makeSuggestion("2", "第二条", "补充测试")],
});

function snapshotFixture() {
  const draft = { text: "", ignoreWrites: false, available: true };
  const read = () => draft.available ? Object.freeze({
    prompt: draft.text,
    setPrompt(text: string) {
      if (!draft.ignoreWrites) draft.text = text;
    },
  }) : undefined;
  const controller = createPrefillController(read);
  return { draft, controller };
}

test("a silent write failure is not a prefill and the same ready batch can recover", () => {
  const { draft, controller } = snapshotFixture();
  draft.ignoreWrites = true;
  controller.handleState(batch, true);
  assert.equal(controller.get(batch.agentId)?.lastFilledPrompt, null);
  assert.equal(controller.get(batch.agentId)?.appliedUpdatedAt, null);
  draft.ignoreWrites = false;
  controller.handleState(batch, true);
  assert.equal(draft.text, "继续检查");
  assert.equal(controller.get(batch.agentId)?.lastFilledPrompt, draft.text);
});

test("a failed cycle keeps the confirmed index until a fresh snapshot contains the next prompt", () => {
  const { draft, controller } = snapshotFixture();
  controller.handleState(batch, true);
  draft.ignoreWrites = true;
  assert.equal(controller.cycle(batch.agentId, batch.suggestions), "failed");
  assert.equal(controller.get(batch.agentId)?.activeIndex, 0);
  assert.equal(controller.get(batch.agentId)?.lastFilledPrompt, draft.text);
  draft.ignoreWrites = false;
  assert.equal(controller.cycle(batch.agentId, batch.suggestions), "cycled");
  assert.equal(draft.text, "补充测试");
  assert.equal(controller.get(batch.agentId)?.activeIndex, 1);
});

test("clear retains ownership on silent failure or missing composer and can be retried", () => {
  const { draft, controller } = snapshotFixture();
  controller.handleState(batch, true);
  controller.cycle(batch.agentId, batch.suggestions);
  draft.ignoreWrites = true;
  assert.equal(controller.clearAndReset(batch.agentId), false);
  draft.available = false;
  assert.equal(controller.clearAndReset(batch.agentId), false);
  assert.equal(controller.get(batch.agentId)?.activeIndex, 1);
  assert.equal(controller.get(batch.agentId)?.lastFilledPrompt, "补充测试");
  draft.available = true;
  draft.ignoreWrites = false;
  assert.equal(controller.clearAndReset(batch.agentId), true);
  assert.equal(draft.text, "");
  assert.equal(controller.get(batch.agentId)?.lastFilledPrompt, null);
});

test("an unavailable composer can mount later without losing the ready batch", () => {
  const { draft, controller } = snapshotFixture();
  draft.available = false;
  controller.handleState(batch, true);
  draft.available = true;
  controller.handleState(batch, true);
  assert.equal(draft.text, "继续检查");
});

test("whitespace and edits detach the prefill without replacing or clearing the draft", () => {
  for (const edit of ["  \n", "继续检查！"]) {
    const { draft, controller } = snapshotFixture();
    controller.handleState(batch, true);
    draft.text = edit;
    assert.equal(controller.cycle(batch.agentId, batch.suggestions), "detached");
    assert.equal(controller.clearAndReset(batch.agentId), false);
    controller.handleState({ ...batch, updatedAt: "next" }, true);
    assert.equal(draft.text, edit);
  }
});

function desktopFixture() {
  const inputs = createComposerInputs({ OS: "web" })!;
  const composer = createMockComposer();
  const events: string[] = [];
  const field = {
    value: "",
    isConnected: true,
    readOnly: false,
    disabled: false,
    getClientRects: () => [{}],
    ownerDocument: { defaultView: { Event } },
    setRangeText(text: string, start: number, end: number, mode: string) {
      assert.deepEqual([start, end, mode], [0, field.value.length, "end"]);
      field.value = text;
    },
    dispatchEvent(event: Event) {
      assert.ok(event.bubbles);
      events.push(event.type);
    },
    focus: () => events.push("focus"),
  };
  const fields = [field];
  type Listener = (event: { target: typeof field }) => void;
  const listeners = new Map<string, Listener>();
  const release = inputs.bind(batch.agentId, {
    closest: (selector: string) => selector === '[data-testid="message-input-root"]' ? {
      querySelectorAll: (selector: string) => selector === "textarea[data-composer-input]" ? fields : [],
      addEventListener: (name: string, fn: Listener) => listeners.set(name, fn),
      removeEventListener: (name: string) => listeners.delete(name),
    } : null,
  })!;
  const controller = createPrefillController(() => composer, inputs.get);
  return { inputs, controller, composer, field, fields, events, release, listeners };
}

test("desktop binds by agent even when runtime composer snapshots differ from UI and change on every read", () => {
  const { inputs, composer, field } = desktopFixture();
  const controller = createPrefillController(() => ({
    prompt: composer.prompt,
    setPrompt: (text) => composer.setPrompt(text),
  }), inputs.get);
  controller.handleState({ ...batch, agentId: "another-agent" }, true);
  assert.equal(field.value, "");
  assert.equal(controller.select("another-agent", "拒绝跨会话"), false);
  controller.handleState(batch, true);
  assert.equal(field.value, "继续检查");
  assert.equal(controller.cycle(batch.agentId, batch.suggestions), "cycled");
  assert.equal(field.value, "补充测试");
  assert.equal(controller.clearAndReset(batch.agentId), true);
  assert.equal(controller.select(batch.agentId, "手动选择"), true);
  assert.equal(field.value, "手动选择");
});

test("desktop synchronizes a stale visible field after SDK-only prefill, cycle and clear", () => {
  const { controller, composer, field, events } = desktopFixture();
  controller.handleState(batch, true);
  assert.equal(field.value, "继续检查");
  assert.deepEqual(events, ["input"]);
  assert.equal(controller.cycle(batch.agentId, batch.suggestions), "cycled");
  assert.equal(field.value, "补充测试");
  assert.equal(controller.clearAndReset(batch.agentId), true);
  assert.equal(field.value, "");
  assert.deepEqual(composer.setPromptCalls, ["继续检查", "补充测试", ""]);
  assert.deepEqual(events, ["input", "input", "focus", "input"]);
});

test("a live desktop field needs no duplicate input event and is scoped to its own composer", () => {
  const { inputs, controller, composer, field, events, release } = desktopFixture();
  assert.equal(createComposerInputs({ OS: "ios" }), undefined);
  assert.equal(inputs.get("another-agent"), undefined);
  composer.setPrompt = (text) => { composer.prompt = field.value = text; };
  controller.handleState(batch, true);
  assert.equal(controller.cycle(batch.agentId, batch.suggestions), "cycled");
  assert.deepEqual(events, ["focus"]);
  release();
  assert.equal(inputs.get(batch.agentId), undefined);
  assert.equal(controller.clearAndReset(batch.agentId), false);
  assert.equal(field.value, "补充测试");
});

test("an ignored desktop SDK write can recover through an input event only after both values agree", () => {
  const { controller, composer, field } = desktopFixture();
  composer.setPrompt = () => {};
  field.dispatchEvent = () => { composer.prompt = field.value; };
  controller.handleState(batch, true);
  assert.equal(composer.prompt, "继续检查");
  assert.equal(controller.cycle(batch.agentId, batch.suggestions), "cycled");
  assert.equal(field.value, "补充测试");
  assert.equal(controller.clearAndReset(batch.agentId), true);
  assert.equal(composer.prompt, "");
  field.dispatchEvent = () => {};
  controller.handleState({ ...batch, updatedAt: "new" }, true);
  assert.equal(controller.get(batch.agentId)?.lastFilledPrompt, null);
});

test("IME composition blocks prefill and cleanup releases the field listeners", () => {
  const { controller, composer, field, listeners, release } = desktopFixture();
  listeners.get("compositionstart")!({ target: field });
  controller.handleState(batch, true);
  assert.deepEqual(composer.setPromptCalls, []);
  listeners.get("compositionend")!({ target: field });
  controller.handleState(batch, true);
  assert.equal(field.value, "继续检查");
  release();
  assert.equal(listeners.size, 0);
});

test("desktop rejects ambiguous, read-only, disconnected and diverging drafts before mutation", () => {
  const { controller, composer, field, fields } = desktopFixture();
  fields.push({ ...field });
  controller.handleState(batch, true);
  fields.pop();
  field.readOnly = true;
  controller.handleState(batch, true);
  field.readOnly = false;
  field.isConnected = false;
  controller.handleState(batch, true);
  field.isConnected = true;
  field.value = "用户草稿";
  controller.handleState(batch, true);
  assert.equal(controller.select(batch.agentId, "手动选取"), false);
  assert.equal(field.value, "用户草稿");
  assert.deepEqual(composer.setPromptCalls, []);
  assert.equal(controller.get(batch.agentId)?.lastFilledPrompt, null);
});

test("a concurrent desktop edit or rejected synchronization never advances the badge", () => {
  for (const newValue of ["用户刚输入", "继续检查"]) {
    const { controller, composer, field, events } = desktopFixture();
    controller.handleState(batch, true);
    composer.setPrompt = (text) => { composer.prompt = text; field.value = newValue; };
    field.setRangeText = () => {};
    assert.equal(controller.cycle(batch.agentId, batch.suggestions), "failed");
    assert.equal(controller.get(batch.agentId)?.activeIndex, 0);
    assert.equal(field.value, newValue);
    assert.ok(!events.includes("focus"));
    assert.equal(controller.clearAndReset(batch.agentId), false);
    assert.equal(field.value, newValue);
  }
});

interface MockPromptNode {
  nodeType: number;
  nodeValue?: string;
  textContent?: string;
  childNodes?: MockPromptNode[];
  attrs?: Record<string, string>;
  getAttribute?: (name: string) => string | null;
}

function makeParagraphs(text: string): MockPromptNode[] {
  if (text === "") {
    return [{ nodeType: 1, childNodes: [{ nodeType: 1 }] }];
  }
  return text.split(/\r\n?|\n/).map((line) => ({
    nodeType: 1,
    childNodes: line === "" ? [{ nodeType: 1 }] : [{ nodeType: 3, nodeValue: line }],
  }));
}

function promptEditorFixture(initial = "") {
  const inputs = createComposerInputs({ OS: "web" })!;
  const focusCalls: Array<{ selection: { start: number; end: number } } | undefined> = [];
  const attrs = new Map<string, string>([["contenteditable", "true"]]);
  if (initial === "") attrs.set("data-empty", "");
  const editor = {
    isConnected: true,
    isContentEditable: true,
    children: makeParagraphs(initial),
    getClientRects: () => [{}],
    hasAttribute: (name: string) => attrs.has(name),
    getAttribute: (name: string) => attrs.get(name) ?? null,
    setText(text: string) {
      if (text === "") attrs.set("data-empty", "");
      else attrs.delete("data-empty");
      editor.children = makeParagraphs(text);
    },
    closest: (selector: string) => selector === "[data-prompt-editor]" ? editor : null,
  };
  const editors = [editor];
  const baseComposer = createMockComposer(initial);
  const composer: MockComposer & {
    insertText(text: string): void;
    focus(options?: { selection: { start: number; end: number } }): Promise<void>;
  } = {
    prompt: baseComposer.prompt,
    setPromptCalls: baseComposer.setPromptCalls,
    setPrompt(text: string) {
      composer.prompt = text;
      composer.setPromptCalls.push(text);
      editor.setText(text);
    },
    insertText(text: string) {
      composer.prompt += text;
      editor.setText(composer.prompt);
    },
    async focus(options?: { selection: { start: number; end: number } }) {
      focusCalls.push(options);
    },
  };
  type Listener = (event: { target: unknown }) => void;
  const listeners = new Map<string, Listener>();
  const release = inputs.bind(batch.agentId, {
    closest: (selector: string) => selector === '[data-testid="message-input-root"]' ? {
      querySelectorAll: (query: string) => query === "[data-prompt-editor]" ? editors : [],
      addEventListener: (name: string, fn: Listener) => listeners.set(name, fn),
      removeEventListener: (name: string) => listeners.delete(name),
    } : null,
  })!;
  const controller = createPrefillController(() => composer, inputs.get);
  return { inputs, controller, composer, editor, editors, attrs, focusCalls, release, listeners };
}

test("desktop prompt editor supports auto prefill, cycle, clear, select and multiline selection focus", () => {
  const { controller, composer, editor, focusCalls, release } = promptEditorFixture("");
  const multiBatch = makeState({
    agentId: batch.agentId,
    status: "ready",
    updatedAt: "t-prosemirror",
    suggestions: [
      makeSuggestion("s1", "第一条", "第一行\n\n第三行"),
      makeSuggestion("s2", "第二条", "补充回归测试"),
    ],
  });
  controller.handleState(multiBatch, true);
  assert.equal(composer.prompt, "第一行\n\n第三行");
  assert.equal(editor.hasAttribute("data-empty"), false);
  assert.equal(controller.get(batch.agentId)?.lastFilledPrompt, "第一行\n\n第三行");
  assert.equal(focusCalls.length, 0);

  assert.equal(controller.cycle(batch.agentId, multiBatch.suggestions), "cycled");
  assert.equal(composer.prompt, "补充回归测试");
  assert.deepEqual(focusCalls, [{ selection: { start: 6, end: 6 } }]);

  assert.equal(controller.clearAndReset(batch.agentId), true);
  assert.equal(composer.prompt, "");
  assert.equal(editor.hasAttribute("data-empty"), true);

  assert.equal(controller.select(batch.agentId, "手动填入"), true);
  assert.equal(composer.prompt, "手动填入");
  assert.deepEqual(focusCalls, [
    { selection: { start: 6, end: 6 } },
    { selection: { start: 4, end: 4 } },
  ]);
  release();
});

test("desktop prompt editor reads token pills by data-token-source and preserves user draft", () => {
  const { controller, composer, editor, attrs } = promptEditorFixture("");
  composer.prompt = "检查 @src/app.ts 报错";
  attrs.delete("data-empty");
  editor.children = [{
    nodeType: 1,
    childNodes: [
      { nodeType: 3, nodeValue: "检查 " },
      {
        nodeType: 1,
        getAttribute: (name: string) => name === "data-token-source" ? "@src/app.ts" : null,
        childNodes: [{ nodeType: 3, nodeValue: "app.ts" }],
      },
      { nodeType: 3, nodeValue: " 报错" },
    ],
  }];
  controller.handleState(batch, true);
  assert.equal(composer.prompt, "检查 @src/app.ts 报错");
  assert.equal(controller.get(batch.agentId)?.lastFilledPrompt, null);
  assert.equal(controller.select(batch.agentId, " 补充测试"), true);
  assert.equal(composer.prompt, "检查 @src/app.ts 报错 补充测试");
});

test("desktop prompt editor blocks IME composition from descendant nodes and guards read-only or stale writes", () => {
  const { controller, composer, editor, attrs, listeners } = promptEditorFixture("");
  const descendantTextNode = {
    parentElement: {
      closest: (selector: string) => selector === "[data-prompt-editor]" ? editor : null,
    },
  };
  listeners.get("compositionstart")!({ target: descendantTextNode });
  controller.handleState(batch, true);
  assert.equal(composer.prompt, "");
  listeners.get("compositionend")!({ target: descendantTextNode });

  attrs.set("aria-readonly", "true");
  controller.handleState(batch, true);
  assert.equal(composer.prompt, "");
  attrs.delete("aria-readonly");

  editor.isContentEditable = false;
  controller.handleState(batch, true);
  assert.equal(composer.prompt, "");
  editor.isContentEditable = true;

  // If SDK setPrompt fails to update the visible ProseMirror DOM, prefill must fail without advancing state
  composer.setPrompt = (text: string) => { composer.prompt = text; };
  controller.handleState(batch, true);
  assert.equal(controller.get(batch.agentId)?.lastFilledPrompt, null);
  assert.equal(controller.get(batch.agentId)?.appliedUpdatedAt, null);
});

test("manual insertion verifies a changed snapshot before closing and never retries on focus failure", async () => {
  let draft = "已有草稿";
  let ignore = true;
  let closed = 0;
  const calls: string[] = [];
  const controller = createPrefillController(() => ({
    prompt: draft,
    setPrompt() { assert.fail("must not replace a draft"); },
    insertText(text) {
      calls.push(text);
      if (!ignore) draft += text;
    },
    async focus() {
      calls.push("focus");
      throw new Error("The composer input could not take focus.");
    },
  }));
  const select = () => controller.select(batch.agentId, "草稿", () => { closed++; });
  assert.equal(select(), false);
  assert.equal(closed, 0);
  ignore = false;
  assert.equal(select(), true);
  await Promise.resolve();
  assert.equal(closed, 1);
  assert.equal(draft, "已有草稿草稿");
  assert.deepEqual(calls, ["草稿", "草稿", "focus"]);
});

test("exceptions while writing leave manual selection, cycle and clear retryable", () => {
  const composer = createMockComposer();
  const controller = createPrefillController(() => composer);
  controller.handleState(batch, true);
  const write = composer.setPrompt;
  composer.setPrompt = () => { throw new Error("input unavailable"); };
  assert.equal(controller.select(batch.agentId, "手动选取"), false);
  assert.equal(controller.cycle(batch.agentId, batch.suggestions), "failed");
  assert.equal(controller.clearAndReset(batch.agentId), false);
  assert.equal(controller.get(batch.agentId)?.lastFilledPrompt, "继续检查");
  composer.setPrompt = write;
  assert.equal(controller.select(batch.agentId, "手动选取"), true);
  controller.pruneRemoved(new Set());
  assert.equal(composer.prompt, "手动选取");
});

type Unit = void;

function createMockSubscriptionClient() {
  let listener: ((event: NextPromptEvent) => void) | null = null;
  let closedHandler: ((closed: { error?: Error }) => void) | null = null;
  let unsubscribed = false;

  const client: StoreSubscriptionClient = {
    subscribe(_contract, _input, onEvent, options) {
      listener = onEvent as (event: NextPromptEvent) => void;
      closedHandler = options?.onClosed ?? null;
      const handle = Object.assign(
        () => {
          unsubscribed = true;
          listener = null;
          closedHandler = null;
        },
        {
          ready: Promise.resolve() as Promise<Unit>,
          release: async (): Promise<Unit> => {
            unsubscribed = true;
            listener = null;
            closedHandler = null;
          },
        },
      );
      return handle;
    },
  };

  return {
    client,
    emit(event: NextPromptEvent) {
      assert.ok(listener !== null, "subscription listener should be registered");
      listener(event);
    },
    close(error?: Error) {
      closedHandler?.({ error });
    },
    isUnsubscribed: () => unsubscribed,
  };
}

interface RecordedRefreshCall {
  contract: unknown;
  input: {
    agentId: string;
    workspaceId: string | null;
    auto?: boolean;
    turnId?: string | null;
  };
}

function createMockWorkspaceLayouts() {
  const listenersByWorkspace = new Map<WorkspaceId, Set<LayoutListener>>();

  return {
    workspaceLayout(workspaceId: WorkspaceId) {
      return {
        subscribe(listener: LayoutListener) {
          let set = listenersByWorkspace.get(workspaceId);
          if (!set) {
            set = new Set<LayoutListener>();
            listenersByWorkspace.set(workspaceId, set);
          }
          set.add(listener);
          return () => {
            const current = listenersByWorkspace.get(workspaceId);
            if (!current) {
              return;
            }
            current.delete(listener);
            if (current.size === 0) {
              listenersByWorkspace.delete(workspaceId);
            }
          };
        },
      };
    },
    emit(workspaceId: WorkspaceId) {
      const set = listenersByWorkspace.get(workspaceId);
      if (!set) {
        return;
      }
      for (const listener of Array.from(set)) {
        listener();
      }
    },
    activeCount(workspaceId?: WorkspaceId): number {
      if (workspaceId !== undefined) {
        return listenersByWorkspace.get(workspaceId)?.size ?? 0;
      }
      let total = 0;
      for (const set of listenersByWorkspace.values()) {
        total += set.size;
      }
      return total;
    },
  };
}

test("eligible event triggers refreshNextPromptRpc with auto=true and turnId for focused agent and deduplicates by agentId + turnId", () => {
  const focusedComposer = createMockComposer("");
  const backgroundComposer = createMockComposer("");

  let currentFocused: MockComposer | null = focusedComposer;
  const composersByAgent = new Map<AgentId, MockComposer>([
    ["agent-focused", focusedComposer],
    ["agent-background", backgroundComposer],
  ]);

  const rpcCalls: RecordedRefreshCall[] = [];
  let storeNotifications = 0;

  const sub = createMockSubscriptionClient();
  const unsubscribeStore = subscribeStore(() => {
    storeNotifications += 1;
  }, sub.client);

  const eligibleController = createEligiblePredictionController(
    {
      composers(selector) {
        if ("focused" in selector) {
          return currentFocused ? [currentFocused] : [];
        }
        const target = composersByAgent.get(selector.agentId);
        return target ? [target] : [];
      },
      async rpc(contract, input) {
        rpcCalls.push({ contract, input });
        return { ok: true, error: null };
      },
    },
    { pollIntervalMs: 60_000 },
  );

  const unsubscribeEligible = subscribeEligible(eligibleController.handleEligible, sub.client);
  const unsubscribeInvalidation = subscribeEligibleInvalidation(eligibleController.clearPending, sub.client);
  const stopStore = connectNextPromptStore(sub.client);

  try {
    // 1. Focused agent receives eligible -> triggers refreshNextPromptRpc once with auto: true & turnId
    sub.emit({
      kind: "eligible",
      agentId: "agent-focused",
      workspaceId: "ws-1",
      turnId: "turn-1",
    });
    assert.equal(rpcCalls.length, 1);
    assert.equal(rpcCalls[0].contract, refreshNextPromptRpc);
    assert.deepEqual(rpcCalls[0].input, {
      agentId: "agent-focused",
      workspaceId: "ws-1",
      auto: true,
      enqueue: true,
      turnId: "turn-1",
    });
    // eligible must NOT write into suggestion state Map or notify store subscribers
    assert.equal(getAllStates(sub.client).length, 0);
    assert.equal(storeNotifications, 0);

    // 2. Duplicate eligible for same agentId + turnId -> deduplicated (no extra RPC)
    sub.emit({
      kind: "eligible",
      agentId: "agent-focused",
      workspaceId: "ws-1",
      turnId: "turn-1",
    });
    assert.equal(rpcCalls.length, 1);

    // 3. Non-focused background agent receives eligible -> does NOT trigger immediately
    sub.emit({
      kind: "eligible",
      agentId: "agent-background",
      workspaceId: "ws-2",
      turnId: "turn-1",
    });
    assert.equal(rpcCalls.length, 1);

    // 4. No focused composer at all -> does NOT trigger immediately
    currentFocused = null;
    sub.emit({
      kind: "eligible",
      agentId: "agent-focused",
      workspaceId: "ws-1",
      turnId: "turn-2",
    });
    assert.equal(rpcCalls.length, 1);

    // 5. Refocusing focused agent on turn-2 -> triggers with auto: true & turnId
    currentFocused = focusedComposer;
    sub.emit({
      kind: "eligible",
      agentId: "agent-focused",
      workspaceId: "ws-1",
      turnId: "turn-2",
    });
    assert.equal(rpcCalls.length, 2);
    assert.deepEqual(rpcCalls[1].input, {
      agentId: "agent-focused",
      workspaceId: "ws-1",
      auto: true,
      enqueue: true,
      turnId: "turn-2",
    });

    // 6. Unknown agentId even when a composer is focused -> does NOT trigger immediately
    sub.emit({
      kind: "eligible",
      agentId: "agent-missing",
      workspaceId: null,
      turnId: "turn-1",
    });
    assert.equal(rpcCalls.length, 2);

    // 7. Switching focus to background agent -> receiving eligible triggers refresh with auto: true
    currentFocused = backgroundComposer;
    sub.emit({
      kind: "eligible",
      agentId: "agent-background",
      workspaceId: "ws-2",
      turnId: "turn-1",
    });
    assert.equal(rpcCalls.length, 3);
    assert.deepEqual(rpcCalls[2].input, {
      agentId: "agent-background",
      workspaceId: "ws-2",
      auto: true,
      enqueue: true,
      turnId: "turn-1",
    });
  } finally {
    unsubscribeEligible();
    unsubscribeInvalidation();
    eligibleController.dispose();
    stopStore();
    unsubscribeStore();
  }
  assert.equal(sub.isUnsubscribed(), true);
});

test("pending eligible triggers on workspaceLayout change and cross-workspace focus switch, then cleans up watchers", async () => {
  const composerA = createMockComposer("");
  const composerB = createMockComposer("");
  const composerOtherWs = createMockComposer("");

  let currentFocused: MockComposer | null = composerA;
  const composersByAgent = new Map<AgentId, MockComposer>([
    ["agent-a", composerA],
    ["agent-b", composerB],
    ["agent-other-ws", composerOtherWs],
  ]);

  const layouts = createMockWorkspaceLayouts();
  const rpcCalls: RecordedRefreshCall[] = [];

  const eligibleController = createEligiblePredictionController(
    {
      composers(selector) {
        if ("focused" in selector) {
          return currentFocused ? [currentFocused] : [];
        }
        const target = composersByAgent.get(selector.agentId);
        return target ? [target] : [];
      },
      async rpc(contract, input) {
        rpcCalls.push({ contract, input });
        return { ok: true, error: null };
      },
      workspaceLayout: layouts.workspaceLayout,
    },
    { pollIntervalMs: 15 },
  );

  const sub = createMockSubscriptionClient();
  const unsubscribeEligible = subscribeEligible(eligibleController.handleEligible, sub.client);
  const unsubscribeInvalidation = subscribeEligibleInvalidation(eligibleController.clearPending, sub.client);
  const stopStore = connectNextPromptStore(sub.client);

  try {
    // Part 1: Same-workspace tab switch triggers immediately via workspaceLayout.subscribe
    sub.emit({
      kind: "eligible",
      agentId: "agent-b",
      workspaceId: "ws-1",
      turnId: "turn-b-1",
    });
    assert.equal(rpcCalls.length, 0);
    assert.equal(layouts.activeCount("ws-1"), 1);

    // Layout event while still unfocused does not trigger
    layouts.emit("ws-1");
    assert.equal(rpcCalls.length, 0);
    assert.equal(layouts.activeCount("ws-1"), 1);

    // User switches tab to agent-b in ws-1 -> layout event flushes immediately
    currentFocused = composerB;
    layouts.emit("ws-1");
    assert.equal(rpcCalls.length, 1);
    assert.deepEqual(rpcCalls[0].input, {
      agentId: "agent-b",
      workspaceId: "ws-1",
      auto: true,
      enqueue: true,
      turnId: "turn-b-1",
    });
    // Queue is now empty -> workspaceLayout subscription is released automatically
    assert.equal(layouts.activeCount(), 0);

    // Part 2: Cross-workspace focus switch (no workspaceLayout event fired) triggers via lightweight poll
    sub.emit({
      kind: "eligible",
      agentId: "agent-other-ws",
      workspaceId: "ws-2",
      turnId: "turn-ws2-1",
    });
    assert.equal(rpcCalls.length, 1);
    assert.equal(layouts.activeCount("ws-2"), 1);

    currentFocused = composerOtherWs;
    await new Promise<Unit>((resolve) => {
      setTimeout(resolve, 60);
    });

    assert.equal(rpcCalls.length, 2);
    assert.deepEqual(rpcCalls[1].input, {
      agentId: "agent-other-ws",
      workspaceId: "ws-2",
      auto: true,
      enqueue: true,
      turnId: "turn-ws2-1",
    });
    assert.equal(layouts.activeCount(), 0);
  } finally {
    unsubscribeEligible();
    unsubscribeInvalidation();
    eligibleController.dispose();
    stopStore();
  }
});

test("pending eligible is cleared on remove, upsert, or snapshot before focus returns", () => {
  const composerActive = createMockComposer("");
  const composerRemoved = createMockComposer("");
  const composerUpserted = createMockComposer("");
  const composerSnapshotted = createMockComposer("");

  let currentFocused: MockComposer | null = composerActive;
  const composersByAgent = new Map<AgentId, MockComposer>([
    ["agent-active", composerActive],
    ["agent-removed", composerRemoved],
    ["agent-upserted", composerUpserted],
    ["agent-snapshotted", composerSnapshotted],
  ]);

  const layouts = createMockWorkspaceLayouts();
  const rpcCalls: RecordedRefreshCall[] = [];

  const eligibleController = createEligiblePredictionController(
    {
      composers(selector) {
        if ("focused" in selector) {
          return currentFocused ? [currentFocused] : [];
        }
        const target = composersByAgent.get(selector.agentId);
        return target ? [target] : [];
      },
      async rpc(contract, input) {
        rpcCalls.push({ contract, input });
        return { ok: true, error: null };
      },
      workspaceLayout: layouts.workspaceLayout,
    },
    { pollIntervalMs: 60_000 },
  );

  const sub = createMockSubscriptionClient();
  const unsubscribeEligible = subscribeEligible(eligibleController.handleEligible, sub.client);
  const unsubscribeInvalidation = subscribeEligibleInvalidation(eligibleController.clearPending, sub.client);
  const stopStore = connectNextPromptStore(sub.client);

  try {
    // 1. Background agent receives eligible then remove (e.g. new turn starts / dismiss / close)
    sub.emit({
      kind: "eligible",
      agentId: "agent-removed",
      workspaceId: "ws-rm",
      turnId: "turn-old-1",
    });
    assert.equal(layouts.activeCount("ws-rm"), 1);

    sub.emit({ kind: "remove", agentId: "agent-removed" });
    assert.equal(layouts.activeCount("ws-rm"), 0);

    currentFocused = composerRemoved;
    eligibleController.flushFocused();
    assert.equal(rpcCalls.length, 0);

    // 2. Background agent receives eligible then upsert (e.g. manual /next started loading or ready)
    currentFocused = composerActive;
    sub.emit({
      kind: "eligible",
      agentId: "agent-upserted",
      workspaceId: "ws-up",
      turnId: "turn-old-2",
    });
    assert.equal(layouts.activeCount("ws-up"), 1);

    sub.emit({
      kind: "upsert",
      item: makeState({
        agentId: "agent-upserted",
        workspaceId: "ws-up",
        status: "loading",
      }),
    });
    assert.equal(layouts.activeCount("ws-up"), 0);

    currentFocused = composerUpserted;
    eligibleController.flushFocused();
    assert.equal(rpcCalls.length, 0);

    // 3. Background agent receives eligible then snapshot containing that agentId
    currentFocused = composerActive;
    sub.emit({
      kind: "eligible",
      agentId: "agent-snapshotted",
      workspaceId: "ws-snap",
      turnId: "turn-old-3",
    });
    assert.equal(layouts.activeCount("ws-snap"), 1);

    sub.emit({
      kind: "snapshot",
      items: [
        makeState({
          agentId: "agent-snapshotted",
          workspaceId: "ws-snap",
          status: "ready",
          suggestions: [makeSuggestion("s1", "继续", "继续验证结果")],
        }),
      ],
    });
    assert.equal(layouts.activeCount("ws-snap"), 0);

    currentFocused = composerSnapshotted;
    eligibleController.flushFocused();
    assert.equal(rpcCalls.length, 0);
  } finally {
    unsubscribeEligible();
    unsubscribeInvalidation();
    eligibleController.dispose();
    stopStore();
  }
});

test("expired pending eligible entry is dropped without triggering RPC on focus", () => {
  const composerActive = createMockComposer("");
  const composerExpired = createMockComposer("");

  let currentFocused: MockComposer | null = composerActive;
  let currentNow = 1_000_000;
  const composersByAgent = new Map<AgentId, MockComposer>([
    ["agent-active", composerActive],
    ["agent-expired", composerExpired],
  ]);

  const layouts = createMockWorkspaceLayouts();
  const rpcCalls: RecordedRefreshCall[] = [];

  const eligibleController = createEligiblePredictionController(
    {
      composers(selector) {
        if ("focused" in selector) {
          return currentFocused ? [currentFocused] : [];
        }
        const target = composersByAgent.get(selector.agentId);
        return target ? [target] : [];
      },
      async rpc(contract, input) {
        rpcCalls.push({ contract, input });
        return { ok: true, error: null };
      },
      workspaceLayout: layouts.workspaceLayout,
    },
    {
      now: () => currentNow,
      pollIntervalMs: 60_000,
    },
  );

  const sub = createMockSubscriptionClient();
  const unsubscribeEligible = subscribeEligible(eligibleController.handleEligible, sub.client);
  const unsubscribeInvalidation = subscribeEligibleInvalidation(eligibleController.clearPending, sub.client);
  const stopStore = connectNextPromptStore(sub.client);

  try {
    sub.emit({
      kind: "eligible",
      agentId: "agent-expired",
      workspaceId: "ws-exp",
      turnId: "turn-exp-1",
    });
    assert.equal(layouts.activeCount("ws-exp"), 1);
    assert.equal(rpcCalls.length, 0);

    // Advance past 15-minute TTL
    currentNow += 15 * 60_000 + 1;
    currentFocused = composerExpired;
    layouts.emit("ws-exp");

    assert.equal(rpcCalls.length, 0);
    assert.equal(layouts.activeCount(), 0);
  } finally {
    unsubscribeEligible();
    unsubscribeInvalidation();
    eligibleController.dispose();
    stopStore();
  }
});

test("connectNextPromptStore onEligible option forwards eligible events directly", () => {
  const received: Array<{ agentId: string; workspaceId: string | null; turnId: string | null }> = [];
  const sub = createMockSubscriptionClient();

  const stopStore = connectNextPromptStore(sub.client, {
    onEligible(event) {
      received.push({
        agentId: event.agentId,
        workspaceId: event.workspaceId,
        turnId: event.turnId,
      });
    },
  });

  try {
    sub.emit({
      kind: "eligible",
      agentId: "agent-x",
      workspaceId: null,
      turnId: "turn-9",
    });
    assert.deepEqual(received, [
      { agentId: "agent-x", workspaceId: null, turnId: "turn-9" },
    ]);
    assert.equal(getAllStates(sub.client).length, 0);
  } finally {
    stopStore();
  }
});

test("client diagnostic trace logs stay sanitized and record subscription, eligible, and rpc lifecycle", async () => {
  const originalInfo = console.info;
  const captured: Array<{ prefix: unknown; payload: Record<string, unknown>; raw: string }> = [];
  console.info = (...args: unknown[]) => {
    if (args[0] === "[next-prompt]" && typeof args[1] === "string") {
      captured.push({
        prefix: args[0],
        payload: JSON.parse(args[1]) as Record<string, unknown>,
        raw: args[1],
      });
    }
  };

  const composerFocused = createMockComposer("");
  const composerPending = createMockComposer("");
  let currentFocused: MockComposer | null = composerFocused;
  const composersByAgent = new Map<AgentId, MockComposer>([
    ["agent-1234567890", composerFocused],
    ["agent-abcdefghij", composerPending],
  ]);
  const layouts = createMockWorkspaceLayouts();

  const eligibleController = createEligiblePredictionController(
    {
      composers(selector) {
        if ("focused" in selector) {
          return currentFocused ? [currentFocused] : [];
        }
        const target = composersByAgent.get(selector.agentId);
        return target ? [target] : [];
      },
      async rpc() {
        return { ok: true, error: null };
      },
      workspaceLayout: layouts.workspaceLayout,
    },
    { pollIntervalMs: 60_000 },
  );

  const sub = createMockSubscriptionClient();
  const unsubscribeEligible = subscribeEligible(eligibleController.handleEligible, sub.client);
  const unsubscribeInvalidation = subscribeEligibleInvalidation(eligibleController.clearPending, sub.client);
  const stopStore = connectNextPromptStore(sub.client);

  try {
    sub.emit({
      kind: "eligible",
      agentId: "agent-1234567890",
      workspaceId: "ws-log",
      turnId: "turn-log-1",
    });
    sub.emit({
      kind: "eligible",
      agentId: "agent-abcdefghij",
      workspaceId: "ws-log",
      turnId: "turn-log-2",
    });
    currentFocused = composerPending;
    layouts.emit("ws-log");
    sub.emit({
      kind: "upsert",
      item: makeState({
        agentId: "agent-1234567890",
        workspaceId: "ws-log",
        status: "ready",
        suggestions: [makeSuggestion("s1", "秘密胶囊标题", "绝不能出现在日志中的提示词正文")],
      }),
    });
    sub.close(new Error("validation failed"));

    await new Promise<Unit>((resolve) => {
      setTimeout(resolve, 10);
    });

    const events = captured.map((entry) => entry.payload.event);
    assert.ok(events.includes("subscribe.ready"));
    assert.ok(events.includes("subscribe.closed"));
    assert.ok(events.includes("sub.event"));
    assert.ok(events.includes("eligible"));
    assert.ok(events.includes("rpc.done"));

    const flushLog = captured.find(
      (entry) => entry.payload.event === "eligible" && entry.payload.action === "flush-trigger",
    );
    assert.ok(flushLog !== undefined);
    assert.equal(flushLog.payload.via, "layout");
    assert.equal(flushLog.payload.agent, "agent-ab");

    for (const entry of captured) {
      assert.equal(entry.raw.includes("绝不能出现在日志中的提示词正文"), false);
      assert.equal(entry.raw.includes("秘密胶囊标题"), false);
      assert.equal(entry.raw.includes("agent-1234567890"), false);
    }
  } finally {
    console.info = originalInfo;
    unsubscribeEligible();
    unsubscribeInvalidation();
    eligibleController.dispose();
    stopStore();
  }
});

test("eligible controller skips polling and watchers when disabled and bounds backoff polls when idle", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const composerActive = createMockComposer("");
  const composerBg = createMockComposer("");
  let currentFocused: MockComposer | null = composerActive;
  let focusInspections = 0;
  const composersByAgent = new Map<AgentId, MockComposer>([
    ["agent-active", composerActive],
    ["agent-bg", composerBg],
  ]);
  const layouts = createMockWorkspaceLayouts();
  const rpcCalls: RecordedRefreshCall[] = [];

  const controller = createEligiblePredictionController(
    {
      composers(selector) {
        if ("focused" in selector) {
          focusInspections += 1;
          return currentFocused ? [currentFocused] : [];
        }
        const target = composersByAgent.get(selector.agentId);
        return target ? [target] : [];
      },
      async rpc(contract, input) {
        rpcCalls.push({ contract, input });
        return { ok: true, error: null };
      },
      workspaceLayout: layouts.workspaceLayout,
    },
    { enabled: false, pollIntervalMs: 1_000, maxPollAttempts: 3 },
  );

  try {
    assert.equal(
      controller.handleEligible({
        kind: "eligible",
        agentId: "agent-bg",
        workspaceId: "ws-bg",
        turnId: "turn-disabled",
      }),
      false,
    );
    assert.equal(controller.hasPending("agent-bg"), false);
    assert.equal(layouts.activeCount(), 0);
    assert.equal(focusInspections, 0);
    t.mock.timers.tick(60_000);
    assert.equal(focusInspections, 0);
    assert.equal(rpcCalls.length, 0);

    controller.setEnabled(true);
    controller.handleEligible({
      kind: "eligible",
      agentId: "agent-bg",
      workspaceId: "ws-bg",
      turnId: "turn-bounded",
    });
    assert.equal(controller.hasPending("agent-bg"), true);
    assert.equal(layouts.activeCount("ws-bg"), 1);
    const inspectionsAfterInitial = focusInspections;

    t.mock.timers.tick(1_000);
    assert.equal(focusInspections, inspectionsAfterInitial + 1);
    t.mock.timers.tick(2_000);
    assert.equal(focusInspections, inspectionsAfterInitial + 2);
    t.mock.timers.tick(4_000);
    assert.equal(focusInspections, inspectionsAfterInitial + 3);

    t.mock.timers.tick(600_000);
    assert.equal(focusInspections, inspectionsAfterInitial + 3);
    assert.equal(rpcCalls.length, 0);

    currentFocused = composerBg;
    controller.flushFocused("focus");
    assert.equal(rpcCalls.length, 1);
    assert.equal(controller.hasPending("agent-bg"), false);
    assert.equal(layouts.activeCount(), 0);

    currentFocused = composerActive;
    controller.handleEligible({
      kind: "eligible",
      agentId: "agent-bg",
      workspaceId: "ws-bg",
      turnId: "turn-turnoff",
    });
    assert.equal(layouts.activeCount("ws-bg"), 1);
    controller.setEnabled(false);
    assert.equal(layouts.activeCount(), 0);
    assert.equal(controller.hasPending("agent-bg"), false);
    const inspectionsAfterDisable = focusInspections;
    t.mock.timers.tick(60_000);
    assert.equal(focusInspections, inspectionsAfterDisable);
  } finally {
    controller.dispose();
  }
});

test("focused automatic predictions respect drafts, focus changes and invalidation during the delay", t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const composer = createMockComposer("draft");
  let focused = true;
  let calls = 0;
  const controller = createEligiblePredictionController({
    composers: selector => "focused" in selector && !focused ? [] : [composer],
    async rpc() { calls++; return { ok: true }; },
  }, { focusDelayMs: 1500 });
  t.after(controller.dispose);
  const request = (turnId: string) => controller.handleEligible({
    kind: "eligible", turnId, agentId: "a", workspaceId: "ws",
  });
  request("draft");
  composer.setPrompt("");
  t.mock.timers.tick(1500);
  request("typed");
  composer.setPrompt("user input");
  t.mock.timers.tick(1500);
  composer.setPrompt("");
  request("blur");
  focused = false;
  t.mock.timers.tick(1500);
  focused = true;
  request("invalidated");
  controller.clearPending("a");
  t.mock.timers.tick(1500);
  request("disabled");
  controller.setEnabled(false);
  controller.setEnabled(true);
  t.mock.timers.tick(1500);
  request("ready");
  t.mock.timers.tick(1499);
  assert.equal(calls, 0);
  t.mock.timers.tick(1);
  assert.equal(calls, 1);
});

test("multi-host next-prompt stores isolate snapshots, removes, eligible events, and disconnects per client", () => {
  const subA = createMockSubscriptionClient();
  const subB = createMockSubscriptionClient();
  const eligibleA: string[] = [];
  const eligibleB: string[] = [];
  let notificationsA = 0;
  let notificationsB = 0;

  const unsubStoreA = subscribeStore(() => { notificationsA++; }, subA.client);
  const unsubStoreB = subscribeStore(() => { notificationsB++; }, subB.client);
  const stopA = connectNextPromptStore(subA.client, {
    onEligible: (event) => eligibleA.push(`${event.agentId}:${event.turnId}`),
  });
  const stopB = connectNextPromptStore(subB.client, {
    onEligible: (event) => eligibleB.push(`${event.agentId}:${event.turnId}`),
  });

  try {
    const stateA = makeState({
      agentId: "shared-agent",
      workspaceId: "ws-a",
      status: "ready",
      updatedAt: "2026-12-29T00:00:01Z",
      suggestions: [makeSuggestion("a1", "主机A建议", "在主机 A 上执行检查")],
    });
    const stateB = makeState({
      agentId: "shared-agent",
      workspaceId: "ws-b",
      status: "ready",
      updatedAt: "2026-12-29T00:00:02Z",
      suggestions: [makeSuggestion("b1", "主机B建议", "在主机 B 上执行部署")],
    });

    // 1. Host A snapshot populates only Host A
    subA.emit({ kind: "snapshot", items: [stateA] });
    assert.equal(getAgentState("shared-agent", subA.client)?.suggestions[0]?.prompt, "在主机 A 上执行检查");
    assert.equal(getAgentState("shared-agent", subB.client), undefined);
    assert.equal(notificationsA, 1);
    assert.equal(notificationsB, 0);

    // 2. Host B snapshot clears only Host B, never Host A
    subB.emit({ kind: "snapshot", items: [stateB] });
    assert.equal(getAgentState("shared-agent", subA.client)?.suggestions[0]?.prompt, "在主机 A 上执行检查");
    assert.equal(getAgentState("shared-agent", subB.client)?.suggestions[0]?.prompt, "在主机 B 上执行部署");
    assert.equal(notificationsA, 1);
    assert.equal(notificationsB, 1);

    // 3. Host B empty snapshot must NOT wipe Host A
    subB.emit({ kind: "snapshot", items: [] });
    assert.equal(getAllStates(subA.client).length, 1);
    assert.equal(getAllStates(subB.client).length, 0);

    // 4. Re-populate Host B, then eligible events stay isolated per host
    subB.emit({ kind: "upsert", item: stateB });
    subA.emit({ kind: "eligible", agentId: "shared-agent", workspaceId: "ws-a", turnId: "t-a" });
    subB.emit({ kind: "eligible", agentId: "shared-agent", workspaceId: "ws-b", turnId: "t-b" });
    assert.deepEqual(eligibleA, ["shared-agent:t-a"]);
    assert.deepEqual(eligibleB, ["shared-agent:t-b"]);

    // 5. Host A remove and disconnect do not affect Host B
    subA.emit({ kind: "remove", agentId: "shared-agent" });
    assert.equal(getAgentState("shared-agent", subA.client), undefined);
    assert.equal(getAgentState("shared-agent", subB.client)?.suggestions[0]?.prompt, "在主机 B 上执行部署");

    subA.emit({ kind: "upsert", item: stateA });
    assert.equal(getAllStates(subA.client).length, 1);
    stopA();
    assert.equal(getAllStates(subA.client).length, 0);
    assert.equal(getAgentState("shared-agent", subB.client)?.suggestions[0]?.prompt, "在主机 B 上执行部署");
    assert.equal(getNextPromptStore(subB.client).getAllStates().length, 1);
  } finally {
    unsubStoreA();
    unsubStoreB();
    stopA();
    stopB();
  }
});

test("concurrent mountNextPromptPills instances isolate prefill, pills, and disconnect across two hosts", async () => {
  const { readFileSync } = await import("node:fs");
  const { compileFunction } = await import("node:vm");
  const ts = (await import("typescript")).default;
  const React = await import("react");
  const jsxRuntime = await import("react/jsx-runtime");
  const { settingsRpc } = await import("@getpaseo/plugin");

  const compile = (rel: string) => {
    const { outputText } = ts.transpileModule(readFileSync(new URL(rel, import.meta.url), "utf8"), {
      fileName: rel,
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
    });
    return compileFunction(outputText, ["exports", "require"]) as (
      exports: Record<string, unknown>,
      require: (id: string) => unknown,
    ) => unknown;
  };

  const compatExports: Record<string, unknown> = {};
  compile("../ui/composer-pill-compat.ts")(compatExports, (id) => {
    if (id === "@getpaseo/plugin/client/ui") return { copyText: async () => {} };
    throw new Error(`Unexpected compat import: ${id}`);
  });
  const pillsExports: Record<string, unknown> = {};
  compile("./pills.tsx")(pillsExports, (id) => {
    if (id === "react") return React;
    if (id === "react/jsx-runtime") return jsxRuntime;
    if (id === "react-native") return {
      ActivityIndicator: () => null,
      Platform: { OS: "ios" },
      Pressable: () => null,
      Text: () => null,
      View: () => null,
    };
    if (id === "@tanstack/react-query") return { useMutation: () => ({ mutate() {}, isPending: false }) };
    if (id === "@getpaseo/plugin") return { settingsRpc };
    if (id === "@getpaseo/plugin/client") return { useComposer: () => ({ context: "agent" }), useComposers: () => [] };
    if (id === "@getpaseo/plugin/client/ui") return { copyText: async () => {}, Icon: () => null, ScrollView: () => null, useToast: () => ({ show() {}, error() {} }) };
    if (id === "../../shared/next-prompt") return sharedModule;
    if (id === "../ui/composer-pill-compat") return compatExports;
    if (id === "../web") return { createComposerInputs: () => undefined };
    if (id === "../ui/primitives") return { Badge: () => null, Button: () => null, Notice: () => null, SectionHeader: () => null, row: {} };
    if (id === "../ui/tokens") return { font: {}, popoverSize: () => ({}), space: {} };
    if (id === "./prefill") return prefillModule;
    if (id === "./store") return storeModule;
    throw new Error(`Unexpected pills import: ${id}`);
  });

  const { mountNextPromptPills } = pillsExports as {
    mountNextPromptPills: (client: unknown) => () => void;
  };

  function makeHost(agentId: string) {
    const sub = createMockSubscriptionClient();
    const composer = createMockComposer("");
    const pills = new Map<string, { label?: string }>();
    const rpcCalls: unknown[] = [];
    const client = {
      subscribe: sub.client.subscribe,
      composers(selector: { agentId?: string; focused?: true }) {
        if ("focused" in selector) return [composer];
        return selector.agentId === agentId ? [composer] : [];
      },
      async rpc(contract: unknown, input: unknown) {
        if (contract === refreshNextPromptRpc) {
          rpcCalls.push(input);
          return { ok: true, error: null };
        }
        return {
          status: "ready",
          values: { ...sharedModule.DEFAULT_NEXT_PROMPT_SETTINGS, autoFillEmptyComposer: true },
        };
      },
      addComposerPill(spec: { id: string; button: { label?: string } }) {
        pills.set(spec.id, spec.button);
        return {
          update(patch: { label?: string }) { pills.set(spec.id, patch); },
          remove() { pills.delete(spec.id); },
        };
      },
      paseo: {
        observeEvents: () => ({
          ready: Promise.resolve(),
          subscribe: () => () => {},
          release: async () => {},
        }),
        agents: {
          ref: () => ({ workspaceId: "ws-1", refresh: async () => null }),
        },
      },
    };
    return { sub, composer, pills, rpcCalls, client };
  }

  const hostA = makeHost("agent-shared");
  const hostB = makeHost("agent-shared");
  const unmountA = mountNextPromptPills(hostA.client);
  const stopA = connectNextPromptStore(hostA.client);
  const unmountB = mountNextPromptPills(hostB.client);
  const stopB = connectNextPromptStore(hostB.client);

  try {
    await Promise.resolve();
    hostA.sub.emit({
      kind: "snapshot",
      items: [makeState({
        agentId: "agent-shared",
        workspaceId: "ws-a",
        status: "ready",
        updatedAt: "t-a-1",
        suggestions: [makeSuggestion("sa1", "A1", "来自主机 A 的预填")],
      })],
    });
    assert.equal(hostA.composer.prompt, "来自主机 A 的预填");
    assert.equal(hostB.composer.prompt, "");
    assert.equal(hostA.pills.size > 0, true);
    assert.equal(hostB.pills.size, 0);

    hostB.sub.emit({
      kind: "snapshot",
      items: [makeState({
        agentId: "agent-shared",
        workspaceId: "ws-b",
        status: "ready",
        updatedAt: "t-b-1",
        suggestions: [makeSuggestion("sb1", "B1", "来自主机 B 的预填")],
      })],
    });
    assert.equal(hostA.composer.prompt, "来自主机 A 的预填");
    assert.equal(hostB.composer.prompt, "来自主机 B 的预填");

    // Host A disconnecting clears Host A prefill & pills, while Host B stays untouched
    stopA();
    assert.equal(hostA.composer.prompt, "");
    assert.equal(hostA.pills.size, 0);
    assert.equal(hostB.composer.prompt, "来自主机 B 的预填");
    assert.equal(hostB.pills.size > 0, true);
  } finally {
    unmountA();
    stopA();
    unmountB();
    stopB();
  }
});
