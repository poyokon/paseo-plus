import { defineSettings, defineRpc, defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";

export const TODOS_SCREEN_ID = "todos";
const id = z.string().min(1);
const title = z.string().trim().min(1).max(240);
const note = z.string().max(4000);
const summary = z.string().max(6000);
const source = z.strictObject({
  kind: z.enum(["manual", "bot", "workspace"]),
  botId: id.optional(), botName: z.string().optional(),
  projectId: id.optional(), projectName: z.string().optional(),
  workspaceId: id.optional(), workspaceTitle: z.string().optional(),
  agentId: id.optional(), branch: z.string().optional(),
}).refine(s => s.kind === "bot" ? !!s.botId : !s.botId && (s.kind === "manual" || !!s.projectId || !!s.workspaceId));

export const todoAttributes = z.strictObject({
  projectId: id.nullable(), assigneeBotId: id.nullable(),
  priority: z.enum(["P0", "P1", "P2", "P3"]).nullable(),
  status: z.enum(["open", "in_progress", "blocked", "done", "canceled"]),
  pinned: z.boolean(),
  dueDate: z.iso.date().nullable(),
  labels: z.array(z.string().trim().min(1).max(40).regex(/^[^,，\r\n]+$/)).max(30)
    .refine(values => values.length === new Set(values).size),
});
const editable = todoAttributes.partial({ projectId: true, assigneeBotId: true, priority: true, dueDate: true, labels: true }).extend({ title, note, summary });
export const todoSchema = editable.extend({
  id, source, projectName: z.string().nullable().optional(), assigneeBotName: z.string().nullable().optional(),
  excerpt: z.string().max(6000),
  createdAt: z.iso.datetime(), updatedAt: z.iso.datetime(),
});
export type Todo = z.infer<typeof todoSchema>;
export type TodoSource = Todo["source"];
export const todoFile = z.strictObject({ version: z.literal(1), todos: z.array(todoSchema) })
  .refine(({ todos }) => new Set(todos.map(t => t.id)).size === todos.length);

const snapshot = z.object({ todos: z.array(todoSchema), error: z.string().optional() });
export type TodoSnapshot = z.infer<typeof snapshot>;
export const listTodos = defineRpc({ name: "todos.list", input: z.object({}), output: snapshot });
export const watchTodos = defineSubscription({ name: "todos.watch", input: z.object({}), event: snapshot });
export const createTodo = defineRpc({
  name: "todos.create", input: z.strictObject({
    ...todoAttributes.partial().shape, title, note, summary, botId: id.optional(),
  }).refine(input => !(input.botId && input.assigneeBotId !== undefined)), output: todoSchema,
});
export const updateTodo = defineRpc({
  name: "todos.update", input: z.object({ id, changes: editable.partial() }), output: todoSchema,
});
export const deleteTodo = defineRpc({
  name: "todos.delete", input: z.object({ id }), output: z.object({ deleted: z.boolean() }),
});
export const captureTodo = defineRpc({
  name: "todos.capture", input: z.strictObject({
    ...todoAttributes.partial().shape,
    agentId: id, workspaceId: id, hostId: id.optional(), title: title.optional(), note: note.optional(),
    archiveSource: z.boolean().optional(), outlineExcerpt: z.string().trim().min(1).max(6000).optional(),
  }).refine(input => !input.outlineExcerpt || !input.archiveSource),
  output: z.object({ todo: todoSchema, archived: z.boolean(), warning: z.string().optional() }),
});

const deletion = z.strictObject({
  requestId: z.uuid(), id, title, source, agentId: id,
});
export type TodoDeletion = z.infer<typeof deletion>;
export const watchTodoDeletions = defineSubscription({
  name: "todos.deletions", input: z.object({}), event: z.object({ requests: z.array(deletion) }),
});
export const decideTodoDeletion = defineRpc({
  name: "todos.decide-deletion", input: z.strictObject({ requestId: z.uuid(), id, approve: z.boolean() }),
  output: z.object({ deleted: z.boolean() }),
});

export const todoFilters = todoAttributes.omit({ labels: true }).extend({
  status: todoAttributes.shape.status.or(z.literal("all")),
  source: z.enum(["all", "manual", "bot", "workspace"]),
  label: z.string().trim().min(1).max(40),
  sort: z.enum(["updatedAt", "priority", "dueDate", "createdAt", "title"]),
}).partial();

const view = todoFilters.extend({
  group: z.enum(["none", "projectId", "priority", "status", "assigneeBotId"]).default("none"),
  sort: todoFilters.shape.sort.default("updatedAt"),
});
export type TodoView = z.infer<typeof view>;
export const defaultView = view.parse({});
export const todoViewSettings = defineSettings({ id: "todo-view", scope: "device", version: 1, schema: view });
