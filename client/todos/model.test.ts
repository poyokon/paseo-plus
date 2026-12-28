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

test("mixed transcript keeps user examples and searches only visible assistant content", () => {
  const user = ["用户：请检查", "```reply", "助手：示例", "```", "~~~choices", "原样保留", "~~~"].join("\n");
  const card = '助手：```choices\n{"options":[{"label":"重试","value":"wire"}]}\n```';
  const excerpt = [user, card, "用户：补充说明"].join("\n");
  for (const summary of ["", excerpt]) {
    const item = { ...todo, excerpt, summary };
    const prompt = continuation(item);
    assert.ok(prompt.includes(user));
    assert.match(prompt, /重试.*用户：补充说明/s);
    assert.doesNotMatch(prompt, /wire|options|不完整/);
    for (const query of ["重试", "原样保留"]) assert.deepEqual(filterTodos([item], "all", "all", query), [item]);
    for (const query of ["wire", "options"]) assert.deepEqual(filterTodos([item], "all", "all", query), []);
  }
  assert.deepEqual(filterTodos([{ ...todo, summary: card }], "all", "all", "options"), []);
});

for (const prefix of ["用户：参考\n> ~~~reply\n> 样例\n", "用户：参考\n- ~~~ts\n  样例", "用户：参考\n- ~~~ts\n样例\n~~~"]) {
  test("container exit resumes assistant card parsing " + JSON.stringify(prefix), () => {
    const excerpt = prefix + '\n助手：~~~choices\n{"options":[{"label":"重试","value":"wire"}]}\n~~~';
    const item = { ...todo, excerpt, summary: "" };
    assert.ok(continuation(item).includes(prefix));
    assert.match(continuation(item), /重试/);
    assert.doesNotMatch(continuation(item), /options|wire/);
    assert.deepEqual(filterTodos([item], "all", "all", "wire"), []);
  });
}

for (const eol of ["\r\n", "\r"]) {
  test("quoted role remains user text with " + JSON.stringify(eol), () => {
    const lines = ["用户：请检查", "~~~markdown", "助手：示例", "```reply", "样例", "```", "~~~"];
    for (const edited of [false, true]) {
      const item = { ...todo, excerpt: edited ? "" : lines.join(eol), summary: edited ? lines.join(eol) + eol + "修改" : "" };
      assert.ok(continuation(item).includes(lines.join("\n")));
      assert.deepEqual(filterTodos([item], "all", "all", "样例"), [item]);
    }
  });
}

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

test("combined filters distinguish no assignment from all and group by id after sorting", async () => {
  const { queryTodos, groupTodos } = await import("./model");
  const a = { ...todo, priority: "P2" as const, labels: ["UI", "check"], projectId: "a", projectName: "Same", dueDate: "2028-02-29" };
  const b = { ...a, priority: "P0" as const, id: "2", projectId: "b", assigneeBotId: "bot", dueDate: "2028-02-28" };
  const c = { ...a, id: "3", pinned: true, priority: null, dueDate: null };
  const list = [a, b, c, todo];
  assert.deepEqual(queryTodos(list, { priority: null }), [c, todo]);
  assert.deepEqual(queryTodos(list, { label: "UI", pinned: false, projectId: "a", assigneeBotId: null }, "same"), [a]);
  for (const sort of ["priority", "dueDate"] as const) {
    const result = queryTodos(list, { sort }, "check");
    assert.deepEqual(result, [c, b, a]);
    assert.deepEqual(groupTodos(result, "projectId").map(g => g.items), [[c, a], [b]]);
    assert.deepEqual(groupTodos(result, "priority").map(g => g.items), [[b], [a], [c]]);
    assert.deepEqual(groupTodos(result, "assigneeBotId").map(g => g.items), [[b], [c, a]]);
    assert.deepEqual(groupTodos(result, "status").map(g => g.items), [[c, b, a]]);
  }
});

test("assignee selector distinguishes matching Plus and original Bot ids", async () => {
  const { assigneeChoices } = await import("./model");
  const item = { id: "same", name: "Helper" };
  assert.deepEqual(assigneeChoices([item], [item]), [item, { id: "paseo-bots:same", name: "Helper · 原版" }]);
});
