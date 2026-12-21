import assert from "node:assert/strict";
import { after, test } from "node:test";
import { registerLocalTs } from "../../test-support/local-ts.mjs";
import type { Todo } from "../../shared/todos";

const loader = registerLocalTs();
after(() => loader.deregister());
const { filterTodos, continuation, resumeDraft, resumeAction } = await import("./model");
const { todoText } = await import("../../shared/todo-text");
const { createBotLauncher } = await import("../bots/launch");
const todo: Todo = {
  id: "1", source: { kind: "bot", botId: "b", botName: "Helper" }, title: "修复", note: "检查分页",
  status: "open", pinned: false, summary: "已定位错误", excerpt: "raw", createdAt: "", updatedAt: "",
};

test("state and origin filters combine with search and non-mutating pinned ordering", () => {
  const manual: Todo = { ...todo, id: "2", pinned: true, source: { kind: "manual" } };
  const project: Todo = { ...todo, id: "3", status: "done", source: { kind: "workspace", projectName: "Test" } };
  const all = [todo, manual, project];
  assert.deepEqual(filterTodos(all, "open", "all", "分页"), [manual, todo]);
  assert.deepEqual(filterTodos(all, "done", "workspace", "test"), [project]);
  assert.deepEqual(filterTodos(all, "all", "bot", "HELPER"), [todo]);
  assert.deepEqual(filterTodos(all, "open", "manual", "错误"), [manual]);
  assert.deepEqual(filterTodos(all, "open", "workspace", ""), []);
  assert.equal(all[0], todo);
});

test("project-only and older-host actions do not claim a workspace is archived", () => {
  const project = { kind: "workspace", projectId: "p" } as const;
  assert.deepEqual(resumeAction(project, [], new Set(), true), { kind: "choose", notice: "" });
  assert.deepEqual(resumeAction({ ...project, workspaceId: "w" }, [], new Set(["w"]), false),
    { kind: "choose", notice: "当前宿主不支持打开工作区" });
  assert.equal(resumeAction(todo.source, [], new Set(), true).kind, "choose");
});

test("legacy context drops incomplete cards, preserves ordinary code and extracts choices without wire values", () => {
  const code = '```json\n{"title":"保留代码"}\n```';
  assert.equal(todoText(code), code);
  const excerpt = [code, "助手：```choices", '{"options":[{"label":"重试","value":"wire"}]}', "```",
    "```reply", '{"sections":[{"body":"截断'].join("\n");
  const prompt = continuation({ ...todo, summary: "", excerpt });
  assert.match(prompt, /保留代码.*重试.*不完整/s);
  assert.doesNotMatch(prompt, /choices|wire|reply|sections|截断/);
});

test("resume opens a separate populated draft, preserving the previous unsent draft", () => {
  const launcher = createBotLauncher(() => {});
  const bot = { id: "b", runtime: { provider: "codex", model: "m" } };
  launcher.openDraft("h", "b", bot.runtime, "unsent");
  const previous = launcher.getActive("h", "b");
  resumeDraft(launcher, "h", bot, todo);
  const current = launcher.getActive("h", "b");
  assert.notEqual(current?.id, previous?.id);
  assert.equal(previous?.text, "unsent");
  assert.match(current!.text, /修复[\s\S]+检查分页[\s\S]+已定位错误/);
  assert.doesNotMatch(current!.text, /raw/);
  assert.match(continuation({ ...todo, summary: "" }), /raw/);
});
