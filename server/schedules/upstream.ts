import { isDeepStrictEqual } from "node:util";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, resolve } from "node:path";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { BOT_ID_METADATA_KEY, UPSTREAM_BOT_LABEL, botProviderModel, boundBotId,
  isExcludedBotSession, isUpstreamRoutine, normalizeProviderId, upstreamBotId } from "../../shared/bots";
import type { UpstreamBots } from "../bots/upstream";
import type { CreateScheduledThreadOptions } from "../bots/autonomy";
import { ensureProviderConfigured, isSafeScheduledAgentMode, isSafeScheduledRuntime } from "../bots/provider";

type Paseo = PluginHandlerContext["paseo"];
type Bot = NonNullable<Awaited<ReturnType<UpstreamBots["scheduledBot"]>>>;
type Workspace = Awaited<ReturnType<Paseo["workspaces"]["list"]>>["entries"][number];
type Agent = Awaited<ReturnType<Paseo["agents"]["list"]>>["entries"][number]["agent"];

function matchesWorkspace(bot: Bot, ws: Workspace) {
  if (ws.archivingAt || ws.internal || !!ws.background !== (bot.chatWorkspace === "background") ||
      ws.metadata?.[BOT_ID_METADATA_KEY] != null) return false;
  const path = ws.workspaceDirectory ?? ws.projectRootPath;
  if (!path || !isAbsolute(path)) return false;
  const owner = ws.metadata?.[UPSTREAM_BOT_LABEL];
  if (owner != null && owner !== bot.id) return false;
  if (bot.cwd) return isAbsolute(bot.cwd) && resolve(path) === resolve(bot.cwd) && owner === bot.id;
  const parent = dirname(resolve(path));
  const data = resolve(process.env.PASEO_HOME?.trim() || resolve(homedir(), ".paseo"), "plugin-data", "paseo-bots");
  const managed = parent === resolve(data, "shared", "Bots") || parent === resolve(data, "home");
  return basename(path) === bot.id && (owner === bot.id || managed) &&
    (!ws.projectRootPath || resolve(ws.projectRootPath) === parent || resolve(ws.projectRootPath) === resolve(path));
}

function matchesAgent(bot: Bot, agent: Agent) {
  return !agent.archivedAt && agent.status !== "closed" && !agent.internal &&
    !isExcludedBotSession(agent) && !isUpstreamRoutine(agent) && !boundBotId(agent) &&
    upstreamBotId(agent) === bot.id;
}

async function pages<T>(load: (cursor?: string) => Promise<{
  entries: T[]; pageInfo: { hasMore: boolean; nextCursor?: string | null };
}>, signal?: AbortSignal) {
  const entries: T[] = [];
  const seen = new Set<string>();
  let cursor: string | undefined;
  do {
    signal?.throwIfAborted();
    const page = await load(cursor);
    entries.push(...page.entries);
    if (!page.pageInfo?.hasMore) return entries;
    const next = page.pageInfo.nextCursor;
    if (!next || seen.has(next)) throw new Error("原版 Bot 列表分页异常");
    seen.add(next);
    cursor = next;
  } while (true);
}

export class UpstreamDelivery {
  private created?: { agentId: string; workspaceId: string; bot: Bot };
  private readonly directory: UpstreamBots;
  private readonly ownerId: string;
  private readonly paseo: Paseo;

  constructor(directory: UpstreamBots, ownerId: string, paseo: Paseo) {
    this.directory = directory;
    this.ownerId = ownerId;
    this.paseo = paseo;
  }

  private async target() {
    const bot = await this.directory.scheduledBot(this.ownerId);
    if (!bot || (bot.hostId && bot.hostId !== (await this.paseo.hosts.list()).self.serverId)) return;
    return bot;
  }

  async activeAgent(signal: AbortSignal) {
    const bot = await this.target();
    if (!bot) return;
    const rows = await pages(cursor => this.paseo.agents.list({
      filter: { labels: { [UPSTREAM_BOT_LABEL]: bot.id }, includeBackground: true },
      page: { limit: 100, cursor },
    }), signal);
    const runtime = { provider: bot.provider, model: bot.model ?? "", modeId: bot.modeId ?? undefined };
    const check = await isSafeScheduledRuntime(this.paseo, runtime);
    if (!check.safe) return;
    const candidates = rows.map(row => row.agent).filter(agent => matchesAgent(bot, agent) &&
      agent.provider && normalizeProviderId(agent.provider) === bot.provider &&
      isSafeScheduledAgentMode({ runtime, threads: [] }, agent, check.modes))
      .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
    for (const agent of candidates) {
      signal.throwIfAborted();
      if (!agent.workspaceId) continue;
      const workspace = await this.paseo.workspaces.ref(agent.workspaceId).refresh();
      if (workspace && matchesWorkspace(bot, workspace)) return agent.id;
    }
  }

  async create(title: string, options: CreateScheduledThreadOptions & { agentId: string }) {
    const { paseo } = this;
    const { agentId, signal, verifyLease } = options;
    const bot = await this.target();
    if (!bot) return;
    const entry = await ensureProviderConfigured(paseo, bot.provider, true);
    const models = entry?.models?.filter(item => item.isSelectable !== false);
    const model = bot.model ?? models?.find(item => item.isDefault)?.id ?? models?.[0]?.id;
    if (!model) return;
    const runtime = { provider: bot.provider, model, modeId: bot.modeId ?? undefined };
    if (!(await isSafeScheduledRuntime(paseo, runtime)).safe) return;
    const workspaces = await pages(cursor => paseo.workspaces.list({
      filter: { includeBackground: true }, page: { limit: 100, cursor },
    }), signal);
    const candidates = workspaces.filter(ws => matchesWorkspace(bot, ws));
    const tagged = candidates.filter(ws => ws.metadata?.[UPSTREAM_BOT_LABEL] === bot.id);
    const homes = tagged.length ? tagged : candidates;
    if (homes.length !== 1) return;
    const workspaceId = homes[0].id;
    const handle = paseo.workspaces.ref(workspaceId);
    const current = await handle.refresh();
    if (!current || current.id !== workspaceId || !matchesWorkspace(bot, current) ||
        !isDeepStrictEqual(bot, await this.target()) || signal?.aborted || verifyLease?.() === false) return;

    this.created = { agentId, workspaceId, bot };
    try {
      const agent = await handle.agents.create({
        agentId, idempotencyKey: "bot-thread:" + agentId, title,
        labels: { [UPSTREAM_BOT_LABEL]: bot.id },
        config: {
          provider: botProviderModel(runtime), modeId: runtime.modeId,
          thinkingOptionId: bot.thinkingOptionId ?? undefined, options: bot.options,
          systemPrompt: bot.soul,
        },
      });
      if (agent.id !== agentId) throw new Error("原版 Bot 会话标识不匹配");
      return { agentId };
    } catch (error) {
      await this.rollback(agentId);
      throw error;
    }
  }

  async rollback(agentId: string) {
    const receipt = this.created;
    if (!receipt || receipt.agentId !== agentId) return;
    this.created = undefined;
    const handle = this.paseo.agents.ref(agentId);
    const agent = (await handle.refresh())?.agent;
    if (agent?.id === agentId && !agent.archivedAt && agent.workspaceId === receipt.workspaceId &&
        upstreamBotId(agent) === receipt.bot.id) await handle.archive();
  }

  async authorize(agentId: string): Promise<"thread_gone" | "unauthorized" | undefined> {
    const { paseo, created } = this;
    const bot = await this.target();
    if (!bot || (created && !isDeepStrictEqual(created.bot, bot))) return "unauthorized";
    const runtime = { provider: bot.provider, model: bot.model ?? "", modeId: bot.modeId ?? undefined };
    await ensureProviderConfigured(paseo, bot.provider, true);
    const check = await isSafeScheduledRuntime(paseo, runtime);
    if (!check.safe) return "unauthorized";
    const handle = paseo.agents.ref(agentId);
    const workspaceId = created?.workspaceId ?? (await handle.refresh())?.agent?.workspaceId;
    if (!workspaceId) return "thread_gone";
    const workspace = await paseo.workspaces.ref(workspaceId).refresh();
    const agent = (await handle.refresh())?.agent;
    if (!agent || agent.archivedAt || agent.status === "closed") return "thread_gone";
    if (agent.id !== agentId || agent.workspaceId !== workspaceId || !matchesAgent(bot, agent) ||
        !workspace || workspace.id !== workspaceId || !matchesWorkspace(bot, workspace) ||
        !agent.provider || normalizeProviderId(agent.provider) !== bot.provider ||
        !isSafeScheduledAgentMode({ runtime, threads: [] }, agent, check.modes) ||
        !isDeepStrictEqual(bot, await this.target())) return "unauthorized";
  }
}
