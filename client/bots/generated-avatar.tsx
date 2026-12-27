import { useBotHosts, useBotList } from "./store";
import { useRpc } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { Image } from "react-native";
import { readAvatarRpc } from "../../shared/bots";

export function GeneratedAvatar({ hostId, id, size, accent }: { hostId?: string; id: string; size: number; accent: string }) {
  const read = useRpc(readAvatarRpc);
  const local = useBotList().snapshot?.hostId;
  const owner = hostId ?? local;
  const remote = useBotHosts().get(owner ?? "")?.readAvatar;
  const enabled = !!remote || !hostId || hostId === local;
  const key = JSON.stringify([owner, id]);
  const [failed, setFailed] = useState("");
  const { data } = useQuery({
    queryKey: ["bot-avatar", owner, id], enabled,
    queryFn: () => remote ? remote(id) : read({ id }), staleTime: Infinity, gcTime: 60_000, retry: 1,
  });
  return enabled && data && failed !== key
    ? <Image source={{ uri: "data:image/webp;base64," + data.image }} style={{ width: size, height: size }}
        onError={() => setFailed(key)} />
    : <Icon name="Bot" size={size * 0.65} color={accent} />;
}
