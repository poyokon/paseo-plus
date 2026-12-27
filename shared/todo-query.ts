import type { Todo, TodoSource, TodoView } from "./todos";
import { todoExcerpt } from "./todo-text";

export const states = [["open", "待处理"], ["in_progress", "进行中"], ["blocked", "已阻塞"], ["done", "已完成"], ["canceled", "已取消"]] as const;
export const priorities = [["P0", "P0 紧急"], ["P1", "P1 高"], ["P2", "P2 普通"], ["P3", "P3 低"], ["none", "未指定"]] as const;
export const sorts = [["updatedAt", "最近更新"], ["priority", "优先级"], ["dueDate", "截止日期"], ["createdAt", "新建时间"], ["title", "标题"]] as const;
export const sources = [["all", "全部来源"], ["bot", "Bot"], ["workspace", "项目"], ["manual", "手动"]] as const;
export type StateFilter = Todo["status"] | "all";
export type SourceFilter = TodoSource["kind"] | "all";

export function origin(s: TodoSource) {
  if (s.kind === "bot") return "Bot · " + (s.botName || s.botId);
  if (s.kind === "manual") return "手动";
  return [s.projectName || "项目", s.branch || s.workspaceTitle].filter(Boolean).join(" · ");
}

export function filterTodos(todos: Todo[], state: StateFilter, kind: SourceFilter, query: string) {
  return queryTodos(todos, { status: state, source: kind }, query);
}

export function queryTodos(todos: Todo[], filters: Partial<TodoView>, query = "") {
  const { status: state = "all", source: kind = "all", sort, label, pinned } = filters;
  const search = query.trim().toLowerCase();
  return todos.filter(t => (state === "all" || t.status === state) && (kind === "all" || t.source.kind === kind)
    && (label === undefined || t.labels?.includes(label))
    && (pinned === undefined || pinned === t.pinned)
    && (["priority", "projectId", "assigneeBotId", "dueDate"] as const)
      .every(key => filters[key] === undefined || (t[key] ?? null) === filters[key])
    && (!search || [t.title, t.note, ...(t.labels ?? []), t.projectName, t.assigneeBotName, t.priority, t.dueDate, t.summary !== t.excerpt && t.summary ? todoExcerpt(t.summary) : "",
      todoExcerpt(t.excerpt), origin(t.source), ...Object.values(t.source)]
      .some(value => value?.toLowerCase().includes(search))))
    .sort((a, b) => Number(b.pinned) - Number(a.pinned) ||
      (sort === "priority" ? (a.priority ?? "Z").localeCompare(b.priority ?? "Z") :
        sort === "createdAt" ? b.createdAt.localeCompare(a.createdAt) :
        sort === "title" ? a.title.localeCompare(b.title) :
        sort === "dueDate" ? (a.dueDate ?? "Z").localeCompare(b.dueDate ?? "Z") : 0) ||
      b.updatedAt.localeCompare(a.updatedAt));
}
