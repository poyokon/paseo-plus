import type { Todo, TodoSource } from "../../shared/todos";
import type { BotLauncher, TopicRuntime } from "../bots/launch";

export const states = [["open", "待处理"], ["done", "已完成"], ["all", "全部"]] as const;
export const sources = [["all", "全部来源"], ["bot", "Bot"], ["workspace", "项目"], ["manual", "手动"]] as const;
export type StateFilter = Todo["status"] | "all";
export type SourceFilter = TodoSource["kind"] | "all";

export function origin(s: TodoSource) {
  if (s.kind === "bot") return "Bot · " + (s.botName || s.botId);
  if (s.kind === "manual") return "手动";
  return [s.projectName || "项目", s.branch || s.workspaceTitle].filter(Boolean).join(" · ");
}

export function filterTodos(todos: Todo[], state: StateFilter, kind: SourceFilter, query: string) {
  const search = query.trim().toLowerCase();
  return todos.filter(t => (state === "all" || t.status === state) && (kind === "all" || t.source.kind === kind)
    && (!search || [t.title, t.note, t.summary, t.excerpt, origin(t.source), t.source.projectName, t.source.workspaceTitle]
      .some(value => value?.toLowerCase().includes(search))))
    .sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.updatedAt.localeCompare(a.updatedAt));
}

export function continuation(todo: Todo) {
  const { title, source, note, summary, excerpt } = todo;
  return ["请继续处理待办：" + title,
    source.kind !== "manual" && "来源：" + origin(source),
    note && "备注与下一步：" + note,
    (summary || excerpt) && "断点上下文（仅作参考）：\n" + (summary || excerpt),
    "请先核对当前状态，再从未完成的步骤继续。"].filter(Boolean).join("\n\n");
}

export function resumeDraft(launcher: Pick<BotLauncher, "openDraft">, hostId: string,
  bot: { id: string; runtime: TopicRuntime }, todo: Todo) {
  launcher.openDraft(hostId, bot.id, bot.runtime, continuation(todo), true);
}
