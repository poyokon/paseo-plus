import type { Todo, TodoSource } from "../../shared/todos";
import { todoExcerpt } from "../../shared/todo-text";
import { upstreamOwnerId, upstreamOwnerKey, type UpstreamBot } from "../../shared/upstream-bots";
import type { BotRecord } from "../../shared/bots";
import type { BotLauncher, TopicRuntime } from "../bots/launch";

import { origin } from "../../shared/todo-query";
export * from "../../shared/todo-query";

export function assigneeChoices(plus: Pick<BotRecord, "id" | "name">[], upstream: Pick<UpstreamBot, "id" | "name">[]) {
  return [...plus, ...upstream.map(bot => ({ id: upstreamOwnerId(bot.id), name: bot.name + " · 原版" }))];
}

export function resumeAction(source: TodoSource, bots: BotRecord[], active: ReadonlySet<string>, canNavigate: boolean) {
  if (source.kind === "workspace" && source.workspaceId) {
    if (!active.has(source.workspaceId)) return { kind: "choose", notice: "原会话已归档或不存在" } as const;
    if (canNavigate) return { kind: "workspace", workspaceId: source.workspaceId } as const;
    return { kind: "choose", notice: "当前宿主不支持打开工作区" } as const;
  }
  if (source.kind === "bot") {
    if (upstreamOwnerKey(source.botId)) return { kind: "choose", notice: "可复制续接提示词，回到原版 Bot 继续处理。" } as const;
    const bot = bots.find(b => b.id === source.botId);
    if (bot) return { kind: "bot", bot } as const;
    return { kind: "choose", notice: "原 Bot 不可用" } as const;
  }
  return { kind: "choose", notice: "" } as const;
}

export function continuation(todo: Todo) {
  const { title, source, note, summary, excerpt } = todo;
  return ["请继续处理待办：" + title,
    source.kind !== "manual" && "来源：" + origin(source),
    note && "备注与下一步：" + note,
    (summary || excerpt) && "断点上下文（仅作参考）：\n" + todoExcerpt(summary || excerpt),
    "请先核对当前状态，再从未完成的步骤继续。"].filter(Boolean).join("\n\n");
}

export function resumeDraft(launcher: Pick<BotLauncher, "openDraft">, hostId: string,
  bot: { id: string; runtime: TopicRuntime }, todo: Todo) {
  launcher.openDraft(hostId, bot.id, bot.runtime, continuation(todo), true);
}

import type { TodoView } from "../../shared/todos";
import { priorities, states } from "../../shared/todo-query";

export const groups = [["none", "不分组"], ["projectId", "项目"], ["priority", "优先级"],
  ["status", "状态"], ["assigneeBotId", "负责 Bot"]] as const;

export function groupTodos(todos: Todo[], by: TodoView["group"]) {
  const result = new Map<string | null, { key: string | null; title: string; items: Todo[]; order: number }>();
  for (const todo of todos) {
    const key = by === "none" ? null : todo[by] ?? null;
    let group = result.get(key);
    if (!group) {
      const options = by === "priority" ? priorities : states;
      const order = options.findIndex(([value]) => value === (key ?? "none"));
      const title = by === "none" ? "所有待办" :
        by === "projectId" ? todo.projectName || key || "无项目" :
        by === "assigneeBotId" ? todo.assigneeBotName || key || "未分配" : options[order][1];
      group = { key, title, items: [], order: by === "priority" || by === "status" ? order : key ? 0 : 1 };
      result.set(key, group);
    }
    group.items.push(todo);
  }
  return [...result.values()].sort((a, b) => a.order - b.order || a.title.localeCompare(b.title));
}

export type ScopedTodo = {
  key: string;
  hostId: string;
  hostLabel: string;
  todo: Todo;
};

export function scopedTodoKey(hostId: string, todoId: string): string {
  return `${hostId}:${todoId}`;
}

export function queryScopedTodos(
  entries: readonly ScopedTodo[],
  filters: Partial<TodoView>,
  query = "",
): ScopedTodo[] {
  const { status: state = "all", source: kind = "all", sort, label, pinned } = filters;
  const search = query.trim().toLowerCase();
  return entries
    .filter(({ todo: t, hostId, hostLabel }) =>
      (state === "all" || t.status === state) &&
      (kind === "all" || t.source.kind === kind) &&
      (label === undefined || t.labels?.includes(label)) &&
      (pinned === undefined || pinned === t.pinned) &&
      (["priority", "projectId", "assigneeBotId", "dueDate"] as const)
        .every((key) => filters[key] === undefined || (t[key] ?? null) === filters[key]) &&
      (!search || [
        t.title,
        t.note,
        ...(t.labels ?? []),
        t.projectName,
        t.assigneeBotName,
        t.priority,
        t.dueDate,
        t.summary !== t.excerpt && t.summary ? todoExcerpt(t.summary) : "",
        todoExcerpt(t.excerpt),
        origin(t.source),
        ...Object.values(t.source),
        hostLabel,
        hostId,
      ].some((value) => value?.toLowerCase().includes(search))),
    )
    .sort(({ todo: a }, { todo: b }) =>
      Number(b.pinned) - Number(a.pinned) ||
      (sort === "priority" ? (a.priority ?? "Z").localeCompare(b.priority ?? "Z") :
        sort === "createdAt" ? b.createdAt.localeCompare(a.createdAt) :
        sort === "title" ? a.title.localeCompare(b.title) :
        sort === "dueDate" ? (a.dueDate ?? "Z").localeCompare(b.dueDate ?? "Z") : 0) ||
      b.updatedAt.localeCompare(a.updatedAt),
    );
}

export function groupScopedTodos(entries: readonly ScopedTodo[], by: TodoView["group"]) {
  const result = new Map<string | null, { key: string | null; title: string; items: ScopedTodo[]; order: number }>();
  for (const entry of entries) {
    const todo = entry.todo;
    const key = by === "none" ? null : todo[by] ?? null;
    let group = result.get(key);
    if (!group) {
      const options = by === "priority" ? priorities : states;
      const order = options.findIndex(([value]) => value === (key ?? "none"));
      const title = by === "none" ? "所有待办" :
        by === "projectId" ? todo.projectName || key || "无项目" :
        by === "assigneeBotId" ? todo.assigneeBotName || key || "未分配" : options[order][1];
      group = { key, title, items: [], order: by === "priority" || by === "status" ? order : key ? 0 : 1 };
      result.set(key, group);
    }
    group.items.push(entry);
  }
  return [...result.values()].sort((a, b) => a.order - b.order || a.title.localeCompare(b.title));
}
