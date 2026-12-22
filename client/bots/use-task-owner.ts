import { useWorkspaces } from "@getpaseo/plugin/client";
import { useMemo } from "react";
import { BOT_ID_METADATA_KEY, type BotRecord } from "../../shared/bots";
import { taskOwnerLookup } from "../../shared/bot-workspaces";

export function useTaskOwner(bots: readonly BotRecord[], hostId: string | null) {
  const homes = useWorkspaces({
    where: ws => ws.hostId === hostId && typeof ws.metadata[BOT_ID_METADATA_KEY] === "string",
    groupBy: ws => [String(ws.metadata[BOT_ID_METADATA_KEY])],
  });
  return useMemo(() => {
    const parents = new Map<string, string>();
    for (const group of homes) for (const ref of group.items) parents.set(ref.id, group.key);
    return taskOwnerLookup(bots, hostId, parents);
  }, [bots, hostId, homes]);
}
