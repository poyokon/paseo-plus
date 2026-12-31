import { createHash, randomUUID } from "node:crypto";
import { isAbsolute, resolve } from "node:path";
import type { PluginHandlerContext } from "@getpaseo/plugin/server";
import { BOT_BACKGROUND_METADATA_KEY, botBindingIssue, boundBotId, isExcludedBotSession, BOT_ID_METADATA_KEY, BOT_TOPIC_WORKSPACE_METADATA_KEY,
  allowsBotProject, type BotRecord, type BotsSettingsValues } from "../../shared/bots";
import type { BotStore, StoredBot } from "./store";

type Paseo = PluginHandlerContext["paseo"];
type Workspace = {
  id?: string;
  projectId?: string | null;
  projectRootPath?: string | null;
  workspaceDirectory?: string | null;
  background?: boolean;
  archivingAt?: string | null;
  metadata?: Readonly<Record<string, unknown>>;
};
type Home = NonNullable<StoredBot["backgroundHomes"]>[string];
const invalid = () => new Error("无法确认 Bot 后台工作区可用，请检查目录和项目，或切回可见模式新建话题");
function directory(path?: string | null) {
  if (!path || !isAbsolute(path)) throw invalid();
  return resolve(path);
}

function matches(bot: StoredBot, workspace: Workspace, home: Home) {
  return workspace.background && !workspace.archivingAt && !!workspace.projectId &&
    (!home.projectId || workspace.projectId === home.projectId) &&
    workspace.metadata?.[BOT_ID_METADATA_KEY] === bot.id &&
    workspace.metadata[BOT_BACKGROUND_METADATA_KEY] === home.token &&
    workspace.metadata[BOT_TOPIC_WORKSPACE_METADATA_KEY] == null &&
    directory(workspace.projectRootPath) === home.root &&
    directory(workspace.workspaceDirectory) === home.directory &&
    (!home.sourceId || allowsBotProject(bot.scope, workspace.projectId));
}

function scopeKey(bot: StoredBot) {
  return JSON.stringify([bot.scope.mode, [...bot.scope.projectIds].sort(), bot.scope.defaultWorkspaceId]);
}

export function canRegisterHome(bot: StoredBot, workspaceId: string) {
  const home = bot.backgroundHomes?.[workspaceId];
  return !home || (home.confirmed && bot.chatWorkspace === "background" && home.scopeKey === scopeKey(bot));
}

export function assertNewHome(bot: StoredBot, workspaceId: string) {
  if (!canRegisterHome(bot, workspaceId)) throw new Error("Bot 后台工作区设置或作用域已更改，请核对原话题");
}

export function isWorkspacePermitted(bot: BotRecord, workspace: Workspace | null): boolean {
  if (!workspace || workspace.archivingAt) return false;
  const owner = workspace.metadata?.[BOT_ID_METADATA_KEY];
  if (owner != null) return owner === bot.id;
  return !!workspace.projectId && allowsBotProject(bot.scope, workspace.projectId);
}

export function assertHome(bot: StoredBot, workspace: Workspace | null) {
  if (!workspace?.id) throw new Error("无法确认该会话所属工作区，请稍后重试。");
  const home = bot.backgroundHomes?.[workspace.id];
  const owner = workspace.metadata?.[BOT_ID_METADATA_KEY];
  if (home || workspace.background || workspace.metadata?.[BOT_BACKGROUND_METADATA_KEY] != null) {
    if (!home?.confirmed || !matches(bot, workspace, home)) throw invalid();
  } else if ((owner != null && owner !== bot.id) ||
      (workspace.metadata?.[BOT_TOPIC_WORKSPACE_METADATA_KEY] != null && owner !== bot.id)) {
    throw new Error("工作区归属不匹配");
  }
}

export async function verifyHomeAgent(bot: StoredBot, agentId: string, workspaceId: string, paseo: Paseo) {
  const agent = (await paseo.agents.ref(agentId).refresh())?.agent;
  if (!agent || agent.id !== agentId || agent.workspaceId !== workspaceId || agent.archivedAt || agent.internal ||
      agent.status === "closed" || isExcludedBotSession(agent) || boundBotId(agent) !== bot.id) throw invalid();
  return agent;
}

export function boundWorkspaceId(bot: BotRecord, agentId: string) {
  const thread = bot.threads.find(t => t.agentId === agentId);
  if (thread) return thread.endedAt ? null : thread.workspaceId;
  return bot.activeAgentId === agentId ? bot.activeWorkspaceId : null;
}

export async function verifyBoundHome(store: BotStore, bot: StoredBot, agentId: string, workspaceId: string, paseo: Paseo) {
  if (!workspaceId || boundWorkspaceId(bot, agentId) !== workspaceId) throw invalid();
  const workspace = await readWorkspace(bot, workspaceId, paseo);
  const agent = await verifyHomeAgent(bot, agentId, workspaceId, paseo);
  return store.transaction(bots => {
    const latest = bots.find(entry => entry.id === bot.id);
    if (!latest || boundWorkspaceId(latest, agentId) !== workspaceId) throw invalid();
    assertHome(latest, workspace);
    const home = latest.backgroundHomes?.[workspaceId];
    if (!isWorkspacePermitted(latest, workspace) || home?.hostId !== bot.backgroundHomes?.[workspaceId]?.hostId) throw invalid();
    const issue = botBindingIssue(latest, agent);
    if (issue) throw new Error(issue);
    return { latest, home };
  });
}

export async function checkFactoryHome(store: BotStore, bot: StoredBot, agentId: string, workspaceId: string, paseo: Paseo) {
  const { latest, home } = await verifyBoundHome(store, bot, agentId, workspaceId, paseo);
  if (scopeKey(bot) !== scopeKey(latest) || (home && home.scopeKey !== scopeKey(latest))) throw invalid();
}

export async function readWorkspace(bot: StoredBot, id: string, paseo: Paseo) {
  const workspace = await paseo.workspaces.ref(id).refresh();
  const home = bot.backgroundHomes?.[id];
  if (!workspace && !home) return null;
  if (!workspace || workspace.id !== id) throw invalid();
  assertHome(bot, workspace);
  if (home && home.hostId !== (await paseo.hosts.list()).self.serverId) throw invalid();
  return workspace;
}

export async function backgroundWorkspace(store: BotStore, bot: StoredBot, settings: BotsSettingsValues,
  paseo: Paseo, expectedHost?: string) {
  const hostId = (await paseo.hosts.list()).self.serverId;
  if (!hostId || (expectedHost && hostId !== expectedHost)) throw invalid();
  const sourceId = bot.scope.mode === "home_only" ? undefined : bot.scope.defaultWorkspaceId;
  let path: string, projectRoot: string, projectId: string | undefined;
  if (sourceId) {
    const source = await paseo.workspaces.ref(sourceId).refresh();
    if (!source || source.id !== sourceId || source.archivingAt || source.background || !source.projectId ||
        source.metadata?.[BOT_ID_METADATA_KEY] != null || source.metadata?.[BOT_BACKGROUND_METADATA_KEY] != null ||
        !allowsBotProject(bot.scope, source.projectId)) throw invalid();
    path = directory(source.workspaceDirectory);
    projectRoot = directory(source.projectRootPath);
    projectId = source.projectId;
  } else {
    const { root, botDir } = await store.workspaceDir(bot.id, settings.workspaceRoot);
    path = botDir;
    const { projects } = await paseo.projects.list();
    const shared = settings.projectMode === "shared";
    const explicit = shared && settings.projectId;
    const candidates = projects.filter(p => explicit ? p.projectId === explicit :
      p.projectRootPath && resolve(p.projectRootPath) === (shared ? root : path));
    if (candidates.length > 1 || (explicit && !candidates.length)) throw invalid();
    const target = candidates[0];
    projectId = target?.projectId;
    projectRoot = target ? directory(target.projectRootPath) : path;
  }
  const key = createHash("sha256").update(JSON.stringify([hostId, bot.id, scopeKey(bot), settings.projectMode,
    settings.projectId, path, projectRoot, sourceId])).digest("hex");
  function owner(bots: StoredBot[]) {
    const current = bots.find(b => b.id === bot.id);
    if (current?.chatWorkspace !== "background" || scopeKey(current) !== scopeKey(bot)) throw invalid();
    return current;
  }
  const [id, home] = await store.transaction((bots): [string, Home] => {
    const homes = owner(bots).backgroundHomes ??= {};
    const prior = Object.entries(homes).find(([, h]) => h.key === key &&
      (!h.projectId || !projectId || h.projectId === projectId));
    if (prior) return prior;
    const id = "wks_" + randomUUID().replaceAll("-", "").slice(0, 16);
    const home = { hostId, key, scopeKey: scopeKey(bot), token: randomUUID(), directory: path, root: projectRoot, sourceId, projectId, confirmed: false };
    homes[id] = home;
    return [id, home];
  });
  let workspace = await paseo.workspaces.ref(id).refresh();
  if (!workspace && !home.confirmed) {
    const created = await paseo.workspaces.create({
      workspaceId: id, idempotencyKey: "bot-background:" + id, title: bot.name, background: true,
      source: { kind: "directory", path, ...(home.projectId ? { projectId: home.projectId } : {}) },
      metadata: { [BOT_ID_METADATA_KEY]: bot.id, [BOT_BACKGROUND_METADATA_KEY]: home.token },
    }).catch(error => {
      if (error instanceof Error && /update the host to use background workspaces/i.test(error.message)) {
        throw new Error("当前主机不支持后台工作区，请切回可见模式后重试。");
      }
      throw error;
    });
    if (created.id !== id) throw invalid();
    workspace = await paseo.workspaces.ref(id).refresh();
  }
  if (!workspace || workspace.id !== id || !matches(bot, workspace, home) ||
      (projectId && workspace.projectId !== projectId)) throw invalid();
  if ((await paseo.hosts.list()).self.serverId !== hostId) throw invalid();
  const verified = workspace;
  await store.transaction(bots => {
    const saved = owner(bots).backgroundHomes?.[id];
    if (!saved || saved.token !== home.token || !matches(bot, verified, saved)) throw invalid();
    saved.projectId = verified.projectId ?? undefined;
    saved.confirmed = true;
  });
  return verified;
}
