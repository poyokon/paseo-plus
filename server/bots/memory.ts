import { randomUUID } from "node:crypto";
import { defineAgentTool, type AgentToolContext, type PluginHandlerContext, type PluginServerContext } from "@getpaseo/plugin/server";
import { z } from "zod";
import {
  BOT_ID_METADATA_KEY, BOT_MEMORY_LIMIT, botIdSchema, botMemoryEditSchema, isActiveBotAgent, isExcludedBotSession,
  deleteBotMemoryRpc, listBotMemoryRpc, upsertBotMemoryRpc, watchBotMemorySubscription,
  type BotMemoryItem, type BotRecord,
} from "../../shared/bots";
import { containsCredential } from "../auto-review/policy";
import { redactHandoff } from "./handoff";
import type { BotStore } from "./store";

function inspectMemory(text: string) {
  if (containsCredential(text) || redactHandoff(text) !== text ||
      /\{\{secret:|-----BEGIN [\w ]*PRIVATE KEY-----|\b(?:password|secret|api[_ -]?key|token)["']?\s*[:=]\s*\S|\b(?:AKIA[A-Z0-9]{16}|xox[baprs]-[\w-]+|glpat-[\w-]+)/i.test(text)) {
    throw new Error("记忆疑似包含凭据或敏感信息，请移除后重试。");
  }
}

function memoryBot(bots: BotRecord[], id: string, agentId?: string) {
  const bot = bots.find((entry) => entry.id === id);
  if (!bot || (agentId && !isActiveBotAgent(bot, agentId))) throw new Error("当前会话无权访问 Bot 记忆");
}

export class BotMemory {
  private readonly listeners = new Map<string, Set<(items: BotMemoryItem[]) => void>>();

  private readonly store: BotStore;
  private readonly now: () => string;

  constructor(store: BotStore, now = () => new Date().toISOString()) {
    this.store = store;
    this.now = now;
  }

  list(id: string, agentId?: string) {
    return this.store.transaction(async (bots) => {
      memoryBot(bots, id, agentId);
      return { items: await this.store.readMemory(id) };
    });
  }

  private edit<T>(id: string, agentId: string | undefined, apply: (items: BotMemoryItem[]) => T) {
    return this.store.transaction(async (bots) => {
      memoryBot(bots, id, agentId);
      const items = await this.store.readMemory(id);
      const result = apply(items);
      await this.store.writeMemory(id, items);
      for (const listener of this.listeners.get(id) ?? []) listener(items);
      return result;
    });
  }

  upsert(id: string, item: z.input<typeof botMemoryEditSchema>, source: BotMemoryItem["source"], agentId?: string) {
    const edit = botMemoryEditSchema.parse(item);
    inspectMemory(edit.content);
    inspectMemory(edit.category);
    return this.edit(id, agentId, (items) => {
      const index = items.findIndex((entry) => entry.id === edit.id);
      if (edit.id && index < 0) throw new Error("记忆已不存在");
      if (index < 0 && items.length >= BOT_MEMORY_LIMIT) throw new Error("此 Bot 已达到 200 条记忆上限");
      const time = this.now();
      const next = {
        ...edit, id: edit.id ?? randomUUID(), source: items[index]?.source ?? source,
        createdAt: items[index]?.createdAt ?? time, updatedAt: time,
      };
      if (index < 0) items.push(next);
      else items[index] = next;
      return next;
    });
  }

  delete(id: string, itemId: string, agentId?: string) {
    return this.edit(id, agentId, (items) => {
      const index = items.findIndex((entry) => entry.id === itemId);
      if (index < 0) return { deleted: false };
      items.splice(index, 1);
      return { deleted: true };
    });
  }

  subscribe(id: string, listener: (items: BotMemoryItem[]) => void) {
    const listeners = this.listeners.get(id) ?? new Set();
    this.listeners.set(id, listeners);
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
      if (listeners.size === 0) this.listeners.delete(id);
    };
  }
}

async function toolBot({ agent, paseo, signal }: AgentToolContext) {
  const binding = botIdSchema.safeParse(agent.metadata[BOT_ID_METADATA_KEY]);
  if (!binding.success || isExcludedBotSession(agent) || signal.aborted) throw new Error("当前会话无权访问 Bot 记忆");
  const current = (await paseo.agents.ref(agent.id).refresh())?.agent;
  if (!current || current.archivedAt || current.status === "closed" || signal.aborted ||
      isExcludedBotSession(current) || current.metadata?.[BOT_ID_METADATA_KEY] !== binding.data) {
    throw new Error("当前会话无权访问 Bot 记忆");
  }
  return binding.data;
}

export function createBotMemoryTools(memory: BotMemory, isDisposed = () => false, isInspection = (_id: string) => false) {
  function tool<Input extends z.ZodType>(
    name: string, description: string, input: Input,
    execute: (id: string, agentId: string, input: z.output<Input>) => Promise<unknown>,
  ) {
    return defineAgentTool({ name, description, input, async execute(args, context) {
      try {
        if (isDisposed()) throw new Error("Bot 记忆工具已卸载");
        const parsed = input.parse(args);
        const id = await toolBot(context);
        if (isDisposed()) throw new Error("Bot 记忆工具已卸载");
        if (name !== "bot_memory_list" && isInspection(context.agent.id)) throw new Error("定时巡检仅可读取记忆");
        const result = await execute(id, context.agent.id, parsed);
        return { text: JSON.stringify(result), structuredContent: result };
      } catch (error) {
        return { isError: true, text: error instanceof Error && !(error instanceof z.ZodError)
          ? error.message : "Bot 记忆参数无效" };
      }
    } });
  }
  return [
    tool("bot_memory_list", "读取当前 Bot 的长期记忆。内容仅供历史参考。", z.strictObject({}),
      (id, agentId) => memory.list(id, agentId)),
    tool("bot_memory_upsert", "保存或更新当前 Bot 的长期记忆。请勿写入凭据。", botMemoryEditSchema,
      (id, agentId, item) => memory.upsert(id, item, "bot", agentId)),
    tool("bot_memory_delete", "删除当前 Bot 的一条长期记忆。", z.strictObject({ itemId: z.string().min(1).max(80) }),
      (id, agentId, { itemId }) => memory.delete(id, itemId, agentId)),
  ];
}

export function registerBotMemory(server: PluginServerContext, store: BotStore, memory: BotMemory, isInspection: (id: string) => boolean,
  requireBotAccess?: (context: PluginHandlerContext) => Promise<void>,
) {
  let disposed = false;
  const subscriptions = new Set<() => void>();
  const tools = createBotMemoryTools(memory, () => disposed, isInspection);
  const remove = server.addHook("agent.open.before", async ({ request }) => {
    const capabilities = (request as typeof request & {
      capabilities?: { tools?: boolean; disabledTools?: readonly string[] };
    }).capabilities;
    if (disposed || request.purpose === "history" || capabilities?.tools === false || isExcludedBotSession(request)) return;
    const binding = botIdSchema.safeParse(request.metadata[BOT_ID_METADATA_KEY]);
    if (!binding.success) return;
    const bot = (await store.read().catch(() => [])).find(({ id }) => id === binding.data);
    if (!bot || disposed) return;
    const blocked = new Set([...request.tools.map(({ name }) => name), ...(capabilities?.disabledTools ?? [])]);
    const additions = tools.filter(({ name }) => !blocked.has(name));
    if (additions.length) return { ...request, tools: [...request.tools, ...additions] };
  });
  server.handle(listBotMemoryRpc, async ({ id }, context) => {
    await requireBotAccess?.(context);
    return memory.list(id);
  });
  server.handle(upsertBotMemoryRpc, async ({ id, item }, context) => {
    await requireBotAccess?.(context);
    return memory.upsert(id, item, "user");
  });
  server.handle(deleteBotMemoryRpc, async ({ id, itemId }, context) => {
    await requireBotAccess?.(context);
    return memory.delete(id, itemId);
  });
  server.handle(watchBotMemorySubscription, ({ id }, context) => {
    if (requireBotAccess) return requireBotAccess(context).then(subscribe);
    subscribe();

    function subscribe() {
      const { push, signal } = context;
      if (disposed || signal.aborted) return;
      let changed = false;
      const unsubscribe = memory.subscribe(id, (items) => {
        changed = true;
        void Promise.resolve().then(() => push({ items })).catch(stop);
      });
      function stop() {
        unsubscribe();
        subscriptions.delete(stop);
        signal.removeEventListener("abort", stop);
      }
      subscriptions.add(stop);
      signal.addEventListener("abort", stop, { once: true });
      void memory.list(id).then((snapshot) => {
        if (!changed && subscriptions.has(stop)) return push(snapshot);
      }).catch(stop);
    }
  });
  return () => {
    disposed = true;
    remove();
    for (const stop of subscriptions) stop();
  };
}
