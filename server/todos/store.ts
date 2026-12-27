import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { todoFile, todoSchema, type Todo, type TodoSnapshot } from "../../shared/todos";
import { pluginDataFile, writeJsonAtomic } from "../data-dir";

type Changes = Partial<Omit<Todo, "source" | "excerpt" | "id" | "createdAt" | "updatedAt">>;

function withProject(todo: Todo) {
  if (todo.projectId === undefined && todo.source.projectId) {
    return todoSchema.parse({ ...todo, projectId: todo.source.projectId, projectName: todo.source.projectName ?? todo.source.projectId });
  }
  return todo;
}

export class TodoStore {
  private readonly path: string;
  private tail = Promise.resolve();
  private listeners = new Set<(snapshot: TodoSnapshot) => void>();

  constructor(path = pluginDataFile("todos.json")) {
    this.path = path;
  }

  async list(): Promise<TodoSnapshot> {
    let raw: string;
    try {
      raw = await readFile(this.path, "utf8");
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === "ENOENT") return { todos: [] };
      throw new Error("无法读取 todos.json，请检查文件权限。");
    }
    try {
      return { todos: todoFile.parse(JSON.parse(raw)).todos.map(withProject) };
    } catch {
      throw new Error("todos.json 格式损坏，已保留原文件。");
    }
  }

  async get(id: string) {
    const todo = (await this.list()).todos.find(t => t.id === id);
    if (!todo) throw new Error("待办不存在或已删除。");
    return todo;
  }

  subscribe(push: (event: TodoSnapshot) => Promise<void>, signal: AbortSignal) {
    if (signal.aborted) return;
    let changed = false;
    let pending = Promise.resolve();
    const stop = () => {
      this.listeners.delete(send);
      signal.removeEventListener("abort", stop);
    };
    const send = (snapshot: TodoSnapshot) => {
      changed = true;
      pending = pending.then(() => this.listeners.has(send) ? push(snapshot) : undefined).catch(stop);
    };
    this.listeners.add(send);
    signal.addEventListener("abort", stop, { once: true });
    void this.list().then(snapshot => {
      if (!changed) send(snapshot);
    }, error => {
      if (!changed) send({ todos: [], error: error.message });
    });
  }

  private write<T>(change: (todos: Todo[]) => T | Promise<T>) {
    const run = this.tail.then(async () => {
      const { todos } = await this.list();
      const result = await change(todos);
      await writeJsonAtomic(this.path, todoFile.parse({ version: 1, todos }));
      for (const listener of this.listeners) listener({ todos });
      return result;
    });
    this.tail = run.then(() => {}, () => {});
    return run;
  }

  add(input: Pick<Todo, "title" | "note" | "summary" | "excerpt" | "source"> & Changes) {
    return this.write(todos => {
      const now = new Date().toISOString();
      const todo = withProject(todoSchema.parse({ ...input, id: randomUUID(), createdAt: now, updatedAt: now, status: input.status ?? "open", pinned: input.pinned ?? false }));
      todos.unshift(todo);
      return todo;
    });
  }

  update({ id, changes }: { id: string; changes: Changes | (() => Promise<Changes>) }) {
    return this.write(async todos => {
      const index = todos.findIndex(t => t.id === id);
      if (index < 0) throw new Error("待办不存在或已删除。");
      const patch = typeof changes === "function" ? await changes() : changes;
      const todo = todoSchema.parse({ ...todos[index], ...patch, updatedAt: new Date().toISOString() });
      todos[index] = todo;
      return todo;
    });
  }

  remove(id: string, expected?: Todo) {
    return this.write(todos => {
      const index = todos.findIndex(t => t.id === id);
      if (expected && JSON.stringify(todos[index]) !== JSON.stringify(expected)) {
        throw new Error("待办已变化或已删除，请重新核对。");
      }
      if (index >= 0) todos.splice(index, 1);
      return { deleted: index >= 0 };
    });
  }
}
