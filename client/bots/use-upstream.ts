import { useRpc } from "@getpaseo/plugin/client";
import { useQuery } from "@tanstack/react-query";
import { listUpstreamBotsRpc } from "../../shared/upstream-bots";

export function useUpstreamBots(hostId: string, enabled = true) {
  const list = useRpc(listUpstreamBotsRpc);
  return useQuery({ queryKey: ["bots", "upstream", hostId], queryFn: () => list({}), enabled, retry: false });
}
