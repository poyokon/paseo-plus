import { createHash, randomUUID } from "node:crypto";
import type { PluginHandlerContext, PluginServerContext } from "@getpaseo/plugin/server";
import type { RpcInput } from "@getpaseo/plugin";
import {
  DEFAULT_BOTS_SETTINGS, type BotsSettingsValues, BOT_ID_METADATA_KEY, adoptBotAgentRpc, allowsBotProject, botProviderModel, botRecordSchema,
  boundBotId, createBotRpc, deleteBotRpc, ensureBotAgentRpc, isExcludedBotSession, listBotsRpc, markBotReadRpc,
  handoffBotThreadRpc, readBotHandoffRpc, updateBotRpc, watchBotsSubscription, type BotDraft, type BotRecord,
} from "../../shared/bots";
import { createBotAutonomy, type FactoryBotsBridge } from "./autonomy";
import { handoffBotThread, isBusyBotThread, type HandoffInput, type HandoffOptions } from "./handoff";
import { registerBotPrompt } from "./prompt";
import { BotStore } from "./store";

type Paseo = PluginHandlerContext["paseo"];
const MAX_THREAD_ATTEMPTS = 32;
const now = () => new Date().toISOString();

function newBot(draft: BotDraft): BotRecord {
  const time = now();
  return botRecordSchema.parse({ ...draft, id: randomUUID(), createdAt: time, updatedAt: time });
}

function findBot(bots: BotRecord[], id: string): BotRecord {
  const bot = bots.find((entry) => entry.id === id);
  if (!bot) throw new Error("Bot 已不存在");
  return bot;
}

function recordThread(bot: BotRecord, agentId: string, workspaceId: string) {
  bot.activeAgentId = agentId;
  bot.activeWorkspaceId = workspaceId;
  bot.updatedAt = now();
  if (!bot.threads.some((thread) => thread.agentId === agentId)) {
    bot.threads.push({ agentId, workspaceId, createdAt: bot.updatedAt });
  }
  return { agentId, workspaceId };
}

function stableId(...parts: string[]): string {
  const hash = createHash("sha256").update(JSON.stringify(parts)).digest("hex");
  return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-4${hash.slice(13, 16)}-8${hash.slice(17, 20)}-${hash.slice(20, 32)}`;
}

function stableWorkspaceId(...parts: string[]): string {
  const hash = createHash("sha256").update(JSON.stringify(parts)).digest("hex");
  return `wks_${hash.slice(0, 16)}`;
}

function usable(agent: { archivedAt?: string | null; status: string } | undefined | null) {
  return Boolean(agent && !agent.archivedAt && agent.status !== "closed");
}

interface BotServiceOptions extends HandoffOptions {
  readSettings?(): Promise<BotsSettingsValues>;
  claimFactoryRuns?(agentId: string, botId: string): Promise<void>;
}

export class BotService {
  private readonly handoffs = new Set<string>();
  private readonly automaticAttempts = new Map<string, string>();

  private readonly store: BotStore;
  private readonly options: BotServiceOptions;

  constructor(store: BotStore, options: BotServiceOptions = {}) {
    this.store = store;
    this.options = options;
  }

  async list() {
    try {
      return { bots: await this.store.read(), error: null };
    } catch (error) {
      return { bots: [], error: error instanceof Error ? error.message : "无法读取 Bot 数据" };
    }
  }

  create(draft: BotDraft) {
    return this.store.transaction((bots) => {
      const bot = newBot(draft);
      bots.push(bot);
      return bot;
    });
  }

  update({ id, patch }: RpcInput<typeof updateBotRpc>) {
    return this.store.transaction((bots) => {
      const bot = findBot(bots, id);
      Object.assign(bot, patch, { updatedAt: now() });
      return bot;
    });
  }

  markRead({ id, readAt = now() }: RpcInput<typeof markBotReadRpc>) {
    return this.store.transaction((bots) => {
      const bot = findBot(bots, id);
      if (!bot.lastReadAt || Date.parse(readAt) > Date.parse(bot.lastReadAt)) {
        bot.lastReadAt = readAt;
      }
      return { lastReadAt: bot.lastReadAt };
    });
  }

  delete(id: string) {
    return this.store.transaction((bots) => {
      const index = bots.findIndex((bot) => bot.id === id);
      if (index < 0) return { deleted: false };
      bots.splice(index, 1);
      return { deleted: true };
    });
  }

  async adopt(input: Omit<RpcInput<typeof adoptBotAgentRpc>, "claimFactoryRuns"> & { claimFactoryRuns?: boolean }, paseo: Paseo) {
    const handle = paseo.agents.ref(input.agentId);
    let rollback: (() => Promise<void>) | undefined;
    const bot = await this.store.transaction(async (bots) => {
      const agent = (await handle.refresh())?.agent;
      if (!agent || !usable(agent) || !agent.workspaceId || isExcludedBotSession(agent)) {
        throw new Error("此会话不可收编");
      }
      const existing = input.id ? findBot(bots, input.id) : null;
      if (existing?.activeAgentId && existing.activeAgentId !== agent.id) {
        const active = (await paseo.agents.ref(existing.activeAgentId).refresh())?.agent;
        if (active && !active.archivedAt && boundBotId(active) === existing.id) {
          throw new Error("此 Bot 已有活跃会话");
        }
      }
      const metadataId = boundBotId(agent);
      const owner = bots.find((entry) => entry.id === metadataId || entry.activeAgentId === agent.id ||
        entry.threads.some((thread) => thread.agentId === agent.id));
      if (owner && owner.id !== existing?.id) throw new Error("此会话已归属其他 Bot");

      const target = existing ?? newBot(input.draft!);
      if (!existing) bots.push(target);
      recordThread(target, agent.id, agent.workspaceId);
      const previousBotId = agent.metadata?.[BOT_ID_METADATA_KEY] ?? null;
      if (previousBotId !== target.id) {
        await handle.setMetadata({ [BOT_ID_METADATA_KEY]: target.id });
        rollback = () => handle.setMetadata({ [BOT_ID_METADATA_KEY]: previousBotId });
      }
      return target;
    }, async () => { await rollback?.(); });

    if (input.claimFactoryRuns !== false) {
      try {
        await this.options.claimFactoryRuns?.(input.agentId, bot.id);
      } catch (error) {
        throw new Error("会话已收编，但未完成的工厂任务认领失败", { cause: error });
      }
    }

    let reload: "omitted" | "done" | "busy" | "failed" = "omitted";
    if (input.reloadNow) {
      try {
        const agent = (await handle.refresh())?.agent;
        if (!agent || !usable(agent) || boundBotId(agent) !== bot.id) reload = "failed";
        else if (agent.status === "running" || agent.status === "initializing" ||
            agent.activeTurn || agent.pendingPermissions?.length) reload = "busy";
        else reload = await handle.reload() ? "done" : "failed";
      } catch {
        reload = "failed";
      }
    }
    return { bot, reload };
  }

  async handoff(input: HandoffInput, paseo: Paseo, expectedAgentId?: string) {
    if (this.handoffs.has(input.id)) throw new Error("此 Bot 正在续命，请稍候");
    this.handoffs.add(input.id);
    try {
      return await handoffBotThread(this.store, input, paseo, (bot) => this.resolveWorkspace(bot, paseo),
        this.options, expectedAgentId);
    } finally {
      this.handoffs.delete(input.id);
    }
  }

  async autoHandoff(agentId: string, paseo: Paseo) {
    const bot = (await this.store.read()).find((entry) => entry.activeAgentId === agentId);
    if (!bot || bot.autonomy.autoHandoffMode !== "auto_when_idle" || this.handoffs.has(bot.id) ||
        this.automaticAttempts.get(bot.id) === agentId) return;
    const agent = (await paseo.agents.ref(agentId).refresh())?.agent;
    const used = agent?.lastUsage?.contextWindowUsedTokens;
    const max = agent?.lastUsage?.contextWindowMaxTokens;
    if (!agent || agent.status !== "idle" || isBusyBotThread(agent) || used == null || !max ||
        used / max < bot.autonomy.autoHandoffOnContextRatio ||
        this.handoffs.has(bot.id) || this.automaticAttempts.get(bot.id) === agentId) return;
    this.automaticAttempts.set(bot.id, agentId);
    await this.handoff({ id: bot.id }, paseo, agentId);
  }

  private async resolveWorkspace(bot: BotRecord, paseo: Paseo): Promise<string> {
    if (bot.scope.defaultWorkspaceId && bot.scope.mode !== "home_only") {
      const workspace = await paseo.workspaces.ref(bot.scope.defaultWorkspaceId).refresh();
      if (workspace && !workspace.archivingAt && !workspace.background &&
          allowsBotProject(bot.scope, workspace.projectId ?? null)) return workspace.id;
    }

    const homeId = stableWorkspaceId("bot-home", bot.id);
    const existing = await paseo.workspaces.ref(homeId).refresh();
    if (existing) {
      if (existing.archivingAt) throw new Error("Bot 专属工作区正在归档");
      if (existing.metadata?.[BOT_ID_METADATA_KEY] !== bot.id) throw new Error("无法确认 Bot 专属工作区");
      return existing.id;
    }

    const settings = await this.options.readSettings?.() ?? DEFAULT_BOTS_SETTINGS;
    const { root, botDir } = await this.store.workspaceDir(bot.id, settings.workspaceRoot);
    const { projects } = await paseo.projects.list();
    const target = projects.find(({ projectId }) => projectId === settings.projectId)
      ?? projects.find(({ projectRootPath }) => projectRootPath === root);
    const workspace = await paseo.workspaces.create({
      workspaceId: homeId,
      idempotencyKey: `bot-home:${bot.id}`,
      title: bot.name,
      source: target ? { kind: "directory", path: botDir, projectId: target.projectId } : { kind: "directory", path: root },
      metadata: { [BOT_ID_METADATA_KEY]: bot.id },
    });
    if (workspace.id !== homeId || workspace.metadata?.[BOT_ID_METADATA_KEY] !== bot.id) {
      throw new Error("无法确认 Bot 专属工作区");
    }
    return workspace.id;
  }

  ensure(id: string, paseo: Paseo) {
    return this.store.transaction(async (bots) => {
      const bot = findBot(bots, id);
      if (bot.activeAgentId) {
        const agent = (await paseo.agents.ref(bot.activeAgentId).refresh())?.agent;
        if (agent && !agent.archivedAt && agent.workspaceId && !isExcludedBotSession(agent) &&
            boundBotId(agent) === bot.id) {
          return { agentId: agent.id, workspaceId: agent.workspaceId };
        }
      }

      const workspaceId = await this.resolveWorkspace(bot, paseo);

      const threadSeed = ["bot-thread", bot.id, bot.activeAgentId ?? "", workspaceId];
      const { model: _model, ...runtime } = bot.runtime;
      for (let attempt = 0; attempt < MAX_THREAD_ATTEMPTS; attempt++) {
        const agentId = attempt === 0 ? stableId(...threadSeed) : stableId(...threadSeed, String(attempt));
        const snapshot = (await paseo.agents.ref(agentId).refresh())?.agent;
        if (snapshot) {
          if (boundBotId(snapshot) !== bot.id || snapshot.workspaceId !== workspaceId || isExcludedBotSession(snapshot)) {
            throw new Error("无法恢复 Bot 会话");
          }
          if (snapshot.archivedAt) continue;
          return recordThread(bot, agentId, workspaceId);
        }
        const created = await paseo.workspaces.ref(workspaceId).agents.create({
          agentId,
          idempotencyKey: `bot-thread:${agentId}`,
          title: bot.name,
          metadata: { [BOT_ID_METADATA_KEY]: bot.id },
          config: { ...runtime, provider: botProviderModel(bot.runtime) },
        });
        return recordThread(bot, created.id, workspaceId);
      }
      throw new Error("Bot 会话恢复已达到尝试上限");
    });
  }
}

export function registerBots(server: PluginServerContext, store = new BotStore(), options: BotServiceOptions = {}) {
  const service = new BotService(store, options);
  const removePrompt = registerBotPrompt(server, () => store.read(), (id, file) => store.readHandoff(id, file));
  const bridge: FactoryBotsBridge = {
    resolveBotForAgent: async (agentId) => (await store.read()).find((bot) => bot.activeAgentId === agentId),
    resolveActiveAgentForBot: async (botId) => (await store.read()).find((bot) => bot.id === botId && bot.activeAgentId),
    autonomy: createBotAutonomy(),
  };
  async function turnMessageId(agentId: string, turnId: string, paseo: Paseo) {
    const page = await paseo.agents.ref(agentId).timeline.refetch({ direction: "tail", limit: 1, wholeTurns: true });
    const user = page.entries.find(({ turnId: id, item }) => id === turnId && item.type === "user_message")?.item;
    return user?.type === "user_message" ? user.messageId ?? undefined : undefined;
  }
  const removeBefore = server.addHook("agent.turn.before", async ({ agent, turnId }, { paseo }) => {
    bridge.autonomy.beginTurn(agent.id, turnId);
    if (!turnId || !bridge.autonomy.getAutomatedTurn(agent.id)) return;
    const messageId = await turnMessageId(agent.id, turnId, paseo).catch(() => undefined);
    if (messageId) bridge.autonomy.identifyTurn(agent.id, turnId, messageId);
  });
  const removeAfter = server.addHook("agent.turn.after", async ({ agent, turnId }, { paseo }) => {
    if (turnId && bridge.autonomy.getAutomatedTurn(agent.id)) {
      void turnMessageId(agent.id, turnId, paseo).catch(() => undefined).then((messageId) => {
        bridge.autonomy.finishTurn(agent.id, turnId, messageId);
      });
    } else if (turnId) bridge.autonomy.finishTurn(agent.id, turnId);
    if (!boundBotId(agent) || isExcludedBotSession(agent)) return;
    void service.autoHandoff(agent.id, paseo).catch(() => console.warn("[bots] 自动续命失败"));
  });
  const subscriptions = new Set<() => void>();

  const hostIdFor = (paseo: Paseo) => paseo.hosts.list().then(({ self }) => self.serverId, () => null);
  server.handle(listBotsRpc, async (_input, { paseo }) => ({
    ...await service.list(), hostId: await hostIdFor(paseo),
  }));
  server.handle(createBotRpc, (draft) => service.create(draft));
  server.handle(updateBotRpc, (input) => service.update(input));
  server.handle(markBotReadRpc, (input) => service.markRead(input));
  server.handle(deleteBotRpc, ({ id }) => service.delete(id));
  server.handle(adoptBotAgentRpc, (input, { paseo }) => service.adopt(input, paseo));
  server.handle(ensureBotAgentRpc, ({ id }, { paseo }) => service.ensure(id, paseo));
  server.handle(handoffBotThreadRpc, (input, { paseo }) => service.handoff(input, paseo));
  server.handle(readBotHandoffRpc, async ({ id, file }) => ({ content: await store.readHandoff(id, file) }));
  server.handle(watchBotsSubscription, (_input, { paseo, push, signal }) => {
    if (signal.aborted) return;
    let changed = false;
    let host: ReturnType<typeof hostIdFor> | undefined;
    const getHost = () => host ??= hostIdFor(paseo).then((hostId) => {
      if (!hostId) host = undefined;
      return hostId;
    });
    const initialHost = getHost();
    const unsubscribe = store.subscribe((bots) => {
      changed = true;
      void getHost().then((hostId) => {
        if (subscriptions.has(stop)) return push({ bots, hostId, error: hostId ? null : "无法获取 Bot 所属主机" });
      }).catch(stop);
    });
    const stop = () => {
      unsubscribe();
      signal.removeEventListener("abort", stop);
      subscriptions.delete(stop);
    };
    subscriptions.add(stop);
    signal.addEventListener("abort", stop, { once: true });
    void Promise.all([service.list(), initialHost]).then(([snapshot, hostId]) => {
      if (subscriptions.has(stop) && !changed) {
        return push({ ...snapshot, hostId, error: snapshot.error ?? (hostId ? null : "无法获取 Bot 所属主机") });
      }
    }).catch(stop);
  });

  const cleanup = async () => {
    removePrompt();
    removeBefore();
    removeAfter();
    for (const stop of subscriptions) stop();
    await store.close();
  };
  return Object.assign(cleanup, { bridge, subscribe: store.subscribe.bind(store) });
}
