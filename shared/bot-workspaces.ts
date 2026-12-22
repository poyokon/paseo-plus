import type { PluginWorkspaceSnapshot } from "@getpaseo/plugin";
import { BOT_ID_METADATA_KEY, BOT_TOPIC_WORKSPACE_METADATA_KEY, type BotRecord } from "./bots";
import { FACTORY_WORKSPACE_OWNER_KEY } from "./factory";

export const TASK_BOT = "paseo-plus.taskBotId";
type Task = Pick<PluginWorkspaceSnapshot, "hostId" | "parentAgent" | "parentWorkspace" | "metadata" | "background">;

export function taskCandidate(metadata: Readonly<Record<string, unknown>> = {}) {
  return ![BOT_ID_METADATA_KEY, BOT_TOPIC_WORKSPACE_METADATA_KEY, FACTORY_WORKSPACE_OWNER_KEY,
    "paseo-plus.factory.runId"].some(key => Object.hasOwn(metadata, key));
}

export function taskOwnerLookup(bots: readonly BotRecord[], hostId: string | null, homes = new Map<string, string>()) {
  const owners = new Map<string, { bot: BotRecord; topic: BotRecord["threads"][number] } | null>();
  const topics = new Map<string, string | null>();
  for (const bot of bots) for (const topic of bot.threads) {
    topics.set(topic.workspaceId, topics.has(topic.workspaceId) ? null : topic.agentId);
    owners.set(topic.agentId, owners.has(topic.agentId) ? null : { bot, topic });
  }
  return (ws: Task) => {
    if (!hostId || ws.hostId !== hostId || ws.background || !ws.parentWorkspace ||
        (ws.parentAgent && ws.parentAgent.hostId !== hostId) || ws.parentWorkspace.hostId !== hostId || !taskCandidate(ws.metadata)) return null;
    const parent = ws.parentWorkspace.id;
    const marker = ws.metadata["paseo-plus.workspaceSource"] ?? ws.metadata['"paseo-plus.workspaceSource"'];
    const actor = ws.metadata["paseo-plus.supervisorAgentId"];
    if (ws.parentAgent && typeof actor === "string" && actor !== ws.parentAgent.id) return null;
    const id = ws.parentAgent?.id ?? (typeof actor === "string" && ws.metadata[TASK_BOT] ? actor :
      marker === "supervisor" && homes.has(parent) ? topics.get(parent) : null);
    if (!id) return null;
    const owner = owners.get(id);
    if (homes.has(parent) && homes.get(parent) !== owner?.bot.id) return null;
    if (!owner || owner.topic.workspaceId !== ws.parentWorkspace.id ||
        (ws.metadata[TASK_BOT] != null && ws.metadata[TASK_BOT] !== owner.bot.id)) return null;
    return owner;
  };
}
