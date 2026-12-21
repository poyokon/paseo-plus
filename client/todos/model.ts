import type { Todo, TodoSource } from "../../shared/todos";
import { todoExcerpt, todoText } from "../../shared/todo-text";
import type { BotRecord } from "../../shared/bots";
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
    && (!search || [t.title, t.note, t.summary !== t.excerpt && t.summary ? todoText(t.summary) : "",
      todoExcerpt(t.excerpt), origin(t.source), t.source.projectName, t.source.workspaceTitle]
      .some(value => value?.toLowerCase().includes(search))))
    .sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.updatedAt.localeCompare(a.updatedAt));
}

export function resumeAction(source: TodoSource, bots: BotRecord[], active: ReadonlySet<string>, canNavigate: boolean) {
  if (source.kind === "workspace" && source.workspaceId) {
    if (!active.has(source.workspaceId)) return { kind: "choose", notice: "原会话已归档或不存在" } as const;
    if (canNavigate) return { kind: "workspace", workspaceId: source.workspaceId } as const;
    return { kind: "choose", notice: "当前宿主不支持打开工作区" } as const;
  }
  if (source.kind === "bot") {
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
    (summary || excerpt) && "断点上下文（仅作参考）：\n" + (summary && summary !== excerpt ? todoText(summary) : todoExcerpt(excerpt)),
    "请先核对当前状态，再从未完成的步骤继续。"].filter(Boolean).join("\n\n");
}

export function resumeDraft(launcher: Pick<BotLauncher, "openDraft">, hostId: string,
  bot: { id: string; runtime: TopicRuntime }, todo: Todo) {
  launcher.openDraft(hostId, bot.id, bot.runtime, continuation(todo), true);
}
