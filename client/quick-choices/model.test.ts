import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";
import type { NormalizedChoicesSpec } from "../../shared/quick-choices";
import type { QuickChoicesInteractionState, QuickChoicesStorageLike } from "./model";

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

const { formatMultiQuestionHeading, parseChoicesBlock } = await import("../../shared/quick-choices");
const {
  buildFormSubmission,
  buildImmediateOptionSubmission,
  buildImmediateOtherSubmission,
  buildQuickChoicesStorageKey,
  canSubmitImmediateOther,
  canSubmitQuickChoices,
  completeQuickChoicesSubmission,
  countAnsweredQuestions,
  createQuickChoicesPersistence,
  createQuickChoicesState,
  failQuickChoicesSubmission,
  formatRawChoicesFallbackMarkdown,
  isImmediateSingleSelectSpec,
  readSubmittedChoice,
  resetDefaultQuickChoicesMemory,
  runQuickChoicesSubmission,
  setChoiceOtherOpen,
  setChoiceOtherText,
  toggleChoiceOption,
  writeSubmittedChoice,
} = await import("./model");
loader.deregister();

function mustParse(raw: Record<string, unknown>): NormalizedChoicesSpec {
  const result = parseChoicesBlock(JSON.stringify(raw));
  if (!result.ok) {
    assert.fail(result.reason);
  }
  return result.spec;
}

test("buildQuickChoicesStorageKey uses messageId when present and falls back to timestamp", () => {
  assert.equal(
    buildQuickChoicesStorageKey("agent-1", "msg-42", new Date(1700000000000), 0),
    "paseo-plus:quick-choices:agent-1:msg-42:0",
  );
  assert.equal(
    buildQuickChoicesStorageKey("agent-1", undefined, new Date(1700000000000), 2),
    "paseo-plus:quick-choices:agent-1:1700000000000:2",
  );
  assert.equal(
    buildQuickChoicesStorageKey("agent-2", undefined, 1700000001234, 1),
    "paseo-plus:quick-choices:agent-2:1700000001234:1",
  );
});

test("persistence reads/writes storage, falls back to memory when storage is absent or throws", () => {
  const backing = new Map<string, string>();
  const mockStorage: QuickChoicesStorageLike = {
    getItem(key) {
      return backing.get(key) ?? null;
    },
    setItem(key, value) {
      backing.set(key, value);
    },
  };

  const withStorage = createQuickChoicesPersistence(mockStorage);
  assert.equal(withStorage.read("k1"), null);
  withStorage.write("k1", "选择 A：方案一");
  assert.equal(backing.get("k1"), "选择 A：方案一");
  assert.equal(withStorage.read("k1"), "选择 A：方案一");

  const freshWithPrepopulated = createQuickChoicesPersistence(mockStorage);
  assert.equal(freshWithPrepopulated.read("k1"), "选择 A：方案一");

  const memoryOnly = createQuickChoicesPersistence(null);
  assert.equal(memoryOnly.read("k2"), null);
  memoryOnly.write("k2", "其他：自定义");
  assert.equal(memoryOnly.read("k2"), "其他：自定义");

  const throwingStorage: QuickChoicesStorageLike = {
    getItem() {
      throw new Error("SecurityError");
    },
    setItem() {
      throw new Error("QuotaExceededError");
    },
  };
  const resilient = createQuickChoicesPersistence(throwingStorage);
  assert.equal(resilient.read("k3"), null);
  assert.doesNotThrow(() => resilient.write("k3", "选择 B：方案二"));
  assert.equal(resilient.read("k3"), "选择 B：方案二");

  resetDefaultQuickChoicesMemory();
  assert.equal(readSubmittedChoice("default-key"), null);
  writeSubmittedChoice("default-key", "选择 C：方案三");
  assert.equal(readSubmittedChoice("default-key"), "选择 C：方案三");
  resetDefaultQuickChoicesMemory();
});

test("single-question single-select supports immediate option click and explicit allowOther submit", () => {
  const spec = mustParse({
    title: "选择实现方案",
    options: [
      { label: "方案一", description: "轻量" },
      { label: "方案二", value: "使用方案二并保留兼容层" },
    ],
  });
  assert.equal(isImmediateSingleSelectSpec(spec), true);

  const qId = spec.questions[0].id;
  const initial = createQuickChoicesState();

  const clickA = buildImmediateOptionSubmission(spec, initial, "A");
  assert.equal(clickA.ok, true);
  if (clickA.ok) {
    assert.equal(clickA.reply, "选择 A：方案一");
    assert.equal(clickA.nextState.submitting, true);
    assert.equal(clickA.nextState.pendingOptionKey, "A");
    assert.deepEqual(clickA.nextState.answers[qId]?.selectedKeys, ["A"]);

    const duplicateWhileSubmitting = buildImmediateOptionSubmission(spec, clickA.nextState, "B");
    assert.equal(duplicateWhileSubmitting.ok, false);
  }

  const clickB = buildImmediateOptionSubmission(spec, initial, "B");
  assert.equal(clickB.ok, true);
  if (clickB.ok) {
    assert.equal(clickB.reply, "使用方案二并保留兼容层");
  }

  const invalidKey = buildImmediateOptionSubmission(spec, initial, "Z");
  assert.equal(invalidKey.ok, false);

  let otherState = setChoiceOtherOpen(spec, initial, qId, true);
  assert.equal(otherState.otherOpen[qId], true);
  assert.equal(canSubmitImmediateOther(spec, otherState), false);

  otherState = setChoiceOtherText(spec, otherState, qId, "   ");
  assert.equal(canSubmitImmediateOther(spec, otherState), false);
  assert.equal(buildImmediateOtherSubmission(spec, otherState).ok, false);

  otherState = setChoiceOtherText(spec, otherState, qId, "  折中方案 C  ");
  assert.equal(canSubmitImmediateOther(spec, otherState), true);
  const submitOther = buildImmediateOtherSubmission(spec, otherState);
  assert.equal(submitOther.ok, true);
  if (submitOther.ok) {
    assert.equal(submitOther.reply, "其他：折中方案 C");
    assert.equal(submitOther.nextState.submitting, true);
  }

  const doneState = completeQuickChoicesSubmission(initial, "选择 A：方案一");
  assert.equal(buildImmediateOptionSubmission(spec, doneState, "B").ok, false);
  assert.equal(canSubmitImmediateOther(spec, doneState), false);
});

test("single-question single-select with allowOther=false rejects custom input", () => {
  const spec = mustParse({
    title: "确认执行",
    allowOther: false,
    options: [{ label: "继续" }, { label: "取消" }],
  });
  const qId = spec.questions[0].id;
  const initial = createQuickChoicesState();
  assert.equal(setChoiceOtherOpen(spec, initial, qId, true), initial);
  assert.equal(setChoiceOtherText(spec, initial, qId, "自定义"), initial);
  assert.equal(canSubmitImmediateOther(spec, initial), false);
  assert.equal(buildImmediateOtherSubmission(spec, initial).ok, false);
});

test("multi-select mode toggles selections in option order and submits one combined reply", () => {
  const spec = mustParse({
    title: "选择要启用的能力",
    mode: "multi",
    submitLabel: "应用勾选",
    options: [
      { label: "自动格式化" },
      { label: "静态检查" },
      { label: "单元测试" },
    ],
  });
  assert.equal(isImmediateSingleSelectSpec(spec), false);
  assert.equal(spec.submitLabel, "应用勾选");

  const qId = spec.questions[0].id;
  let state = createQuickChoicesState();
  assert.equal(canSubmitQuickChoices(spec, state), false);
  assert.equal(buildImmediateOptionSubmission(spec, state, "A").ok, false);

  state = toggleChoiceOption(spec, state, qId, "C");
  state = toggleChoiceOption(spec, state, qId, "A");
  assert.deepEqual(state.answers[qId]?.selectedKeys, ["A", "C"]);
  assert.equal(canSubmitQuickChoices(spec, state), true);

  state = setChoiceOtherText(spec, state, qId, "集成测试");
  const built = buildFormSubmission(spec, state);
  assert.equal(built.ok, true);
  if (built.ok) {
    assert.equal(built.reply, "已选择：\n- A：自动格式化\n- C：单元测试\n- 其他：集成测试");
  }

  state = toggleChoiceOption(spec, state, qId, "A");
  state = toggleChoiceOption(spec, state, qId, "C");
  assert.deepEqual(state.answers[qId]?.selectedKeys, []);
  assert.equal(canSubmitQuickChoices(spec, state), true);

  state = setChoiceOtherText(spec, state, qId, "  ");
  assert.equal(canSubmitQuickChoices(spec, state), false);
});

test("multi-question card supports mixed single/multi modes, answered count, and partial submission", () => {
  const spec = mustParse({
    title: "发布配置",
    questions: [
      {
        id: "env",
        title: "目标环境",
        mode: "single",
        allowOther: false,
        options: [{ label: "Staging" }, { label: "Production" }],
      },
      {
        id: "checks",
        title: "发布前检查",
        mode: "multi",
        allowOther: true,
        options: [{ label: "类型检查" }, { label: "回归测试" }],
      },
    ],
  });
  assert.equal(isImmediateSingleSelectSpec(spec), false);

  let state = createQuickChoicesState();
  assert.deepEqual(countAnsweredQuestions(spec, state.answers), { answered: 0, total: 2 });
  assert.equal(canSubmitQuickChoices(spec, state), false);

  state = toggleChoiceOption(spec, state, "env", "A");
  assert.deepEqual(state.answers.env?.selectedKeys, ["A"]);
  assert.deepEqual(countAnsweredQuestions(spec, state.answers), { answered: 1, total: 2 });
  assert.equal(canSubmitQuickChoices(spec, state), true);

  state = toggleChoiceOption(spec, state, "env", "B");
  assert.deepEqual(state.answers.env?.selectedKeys, ["B"]);

  state = toggleChoiceOption(spec, state, "env", "B");
  assert.deepEqual(state.answers.env?.selectedKeys, []);
  assert.deepEqual(countAnsweredQuestions(spec, state.answers), { answered: 0, total: 2 });

  state = toggleChoiceOption(spec, state, "env", "A");
  state = toggleChoiceOption(spec, state, "checks", "B");
  state = setChoiceOtherText(spec, state, "checks", "灰度 10%");
  assert.deepEqual(countAnsweredQuestions(spec, state.answers), { answered: 2, total: 2 });

  const built = buildFormSubmission(spec, state);
  assert.equal(built.ok, true);
  if (built.ok) {
    assert.equal(built.reply, "1. 目标环境：A：Staging\n2. 发布前检查：B：回归测试；其他：灰度 10%");
  }
});

test("runQuickChoicesSubmission guards concurrent clicks, persists on success, and keeps selections for retry on error", async () => {
  const spec = mustParse({
    title: "选择方向",
    mode: "multi",
    options: [{ label: "选项一" }, { label: "选项二" }],
  });
  const qId = spec.questions[0].id;
  let state: QuickChoicesInteractionState = toggleChoiceOption(spec, createQuickChoicesState(), qId, "A");
  state = setChoiceOtherText(spec, state, qId, "保留我");

  const inFlight = { current: false };
  const persistence = createQuickChoicesPersistence(null);
  const storageKey = buildQuickChoicesStorageKey("agent-9", "msg-1", 1000, 0);
  const sent: string[] = [];
  const errors: string[] = [];

  let rejectFirst: ((error: Error) => void) | null = null;
  const firstRun = runQuickChoicesSubmission({
    storageKey,
    submission: buildFormSubmission(spec, state),
    inFlight,
    applyState(updater) {
      state = updater(state);
    },
    send(reply) {
      sent.push(reply);
      return new Promise<void>((_resolve, reject) => {
        rejectFirst = reject;
      });
    },
    onError(message) {
      errors.push(message);
    },
    persistence,
  });

  assert.equal(state.submitting, true);
  assert.equal(inFlight.current, true);

  const duplicateRun = await runQuickChoicesSubmission({
    storageKey,
    submission: buildFormSubmission(spec, { ...state, submitting: false }),
    inFlight,
    applyState(updater) {
      state = updater(state);
    },
    async send(reply) {
      sent.push(reply);
    },
    onError(message) {
      errors.push(message);
    },
    persistence,
  });
  assert.equal(duplicateRun, false);
  assert.equal(sent.length, 1);

  rejectFirst!(new Error("network offline"));
  assert.equal(await firstRun, false);
  assert.equal(inFlight.current, false);
  assert.equal(state.submitting, false);
  assert.equal(state.submittedSummary, null);
  assert.deepEqual(state.answers[qId]?.selectedKeys, ["A"]);
  assert.equal(state.answers[qId]?.otherText, "保留我");
  assert.deepEqual(errors, ["network offline"]);
  assert.equal(persistence.read(storageKey), null);

  const retryRun = await runQuickChoicesSubmission({
    storageKey,
    submission: buildFormSubmission(spec, state),
    inFlight,
    applyState(updater) {
      state = updater(state);
    },
    async send(reply) {
      sent.push(reply);
    },
    onError(message) {
      errors.push(message);
    },
    persistence,
  });

  assert.equal(retryRun, true);
  assert.equal(sent.length, 2);
  assert.equal(state.submitting, false);
  assert.equal(state.submittedSummary, "已选择：\n- A：选项一\n- 其他：保留我");
  assert.equal(persistence.read(storageKey), state.submittedSummary);

  assert.equal(toggleChoiceOption(spec, state, qId, "B"), state);
  assert.equal(buildFormSubmission(spec, state).ok, false);
});

test("failQuickChoicesSubmission clears submitting without discarding answers", () => {
  const spec = mustParse({
    title: "测试",
    options: [{ label: "A项" }],
  });
  const built = buildImmediateOptionSubmission(spec, createQuickChoicesState(), "A");
  assert.equal(built.ok, true);
  if (!built.ok) return;
  const failed = failQuickChoicesSubmission(built.nextState);
  assert.equal(failed.submitting, false);
  assert.equal(failed.pendingOptionKey, null);
  assert.equal(failed.submittedSummary, null);
  assert.deepEqual(failed.answers[spec.questions[0].id]?.selectedKeys, ["A"]);
});

test("formatRawChoicesFallbackMarkdown wraps raw code and avoids backtick fence collisions", () => {
  assert.equal(formatRawChoicesFallbackMarkdown("{ invalid"), "```choices\n{ invalid\n```");
  assert.equal(
    formatRawChoicesFallbackMarkdown("nested ``` fence"),
    "````choices\nnested ``` fence\n````",
  );
});

test("multi-question heading helper deduplicates leading numbers consistently with form submission", () => {
  const spec = mustParse({
    questions: [
      { id: "q1", title: "1. 当前卡片样式", options: [{ label: "清晰" }] },
      { id: "q2", title: "2) 接下来优先级", options: [{ label: "继续优化" }] },
      { id: "q3", title: "1.5 倍速支持", options: [{ label: "开启" }] },
      { id: "q4", options: [{ label: "默认" }] },
    ],
  });

  const renderedHeadings = spec.questions.map(
    (question, index) => `${index + 1}. ${formatMultiQuestionHeading(question.title, index)}`,
  );
  assert.deepEqual(renderedHeadings, [
    "1. 当前卡片样式",
    "2. 接下来优先级",
    "3. 1.5 倍速支持",
    "4. 问题 4",
  ]);

  let state = createQuickChoicesState();
  state = toggleChoiceOption(spec, state, "q1", "A");
  state = toggleChoiceOption(spec, state, "q2", "A");
  const built = buildFormSubmission(spec, state);
  assert.equal(built.ok, true);
  if (built.ok) {
    assert.equal(built.reply, "1. 当前卡片样式：A：清晰\n2. 接下来优先级：A：继续优化");
  }
});
