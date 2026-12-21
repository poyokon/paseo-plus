import { useRpc } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { Image } from "react-native";
import { readAvatarRpc } from "../../shared/bots";

export function GeneratedAvatar({ id, size, accent }: { id: string; size: number; accent: string }) {
  const read = useRpc(readAvatarRpc);
  const [failed, setFailed] = useState("");
  const { data } = useQuery({
    queryKey: ["bot-avatar", id], queryFn: () => read({ id }), staleTime: Infinity, gcTime: 60_000, retry: 1,
  });
  return data && failed !== id
    ? <Image source={{ uri: "data:image/webp;base64," + data.image }} style={{ width: size, height: size }}
        onError={() => setFailed(id)} />
    : <Icon name="Bot" size={size * 0.65} color={accent} />;
}
