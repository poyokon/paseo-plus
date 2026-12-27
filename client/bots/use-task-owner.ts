import { useWorkspaces } from "@getpaseo/plugin/client";
import { useMemo } from "react";
import { BOT_ID_METADATA_KEY, type BotRecord } from "../../shared/bots";
import { taskOwnerLookup } from "../../shared/bot-workspaces";

type HostBots = ReadonlyMap<string, { bots: readonly BotRecord[] }>;

export function useTaskOwner(bots: readonly BotRecord[], hostId: string | null, hosts?: HostBots) {
  const homes = useWorkspaces({
    where: ws => (hosts ? hosts.has(ws.hostId) : ws.hostId === hostId) && typeof ws.metadata[BOT_ID_METADATA_KEY] === "string",
    groupBy: ws => [String(ws.metadata[BOT_ID_METADATA_KEY])],
  });
  return useMemo(() => {
    const parents = new Map<string, Map<string, string>>();
    for (const group of homes) for (const ref of group.items) {
      let byId = parents.get(ref.hostId);
      if (!byId) parents.set(ref.hostId, byId = new Map());
      byId.set(ref.id, group.key);
    }
    if (!hosts) return taskOwnerLookup(bots, hostId, hostId ? parents.get(hostId) : undefined);
    const owners = new Map([...hosts].map(([id, host]) =>
      [id, taskOwnerLookup(host.bots, id, parents.get(id))] as const));
    return (ws: Parameters<ReturnType<typeof taskOwnerLookup>>[0]) => owners.get(ws.hostId)?.(ws) ?? null;
  }, [bots, hostId, hosts, homes]);
}
