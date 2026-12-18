import { useRpc, useSubscription } from "@getpaseo/plugin/client";
import { useState } from "react";
import {
  adoptBotAgentRpc, createBotRpc, deleteBotRpc, ensureBotAgentRpc, updateBotRpc,
  watchBotsSubscription, type BotRecord,
} from "../../shared/bots";

const noBots: BotRecord[] = [];

export function useBots() {
  const [snapshot, setSnapshot] = useState<{ bots: BotRecord[]; error: string | null; hostId: string | null } | null>(null);
  const subscription = useSubscription(watchBotsSubscription, {}, setSnapshot);
  const error = subscription.status === "error" ? "无法订阅 Bot 列表"
    : subscription.status === "closed" ? "Bot 列表连接已关闭" : snapshot?.error ?? null;
  return {
    bots: snapshot?.bots ?? noBots,
    hostId: snapshot?.hostId ?? null,
    loading: !snapshot && !error,
    error,
    create: useRpc(createBotRpc),
    update: useRpc(updateBotRpc),
    remove: useRpc(deleteBotRpc),
    adopt: useRpc(adoptBotAgentRpc),
    ensure: useRpc(ensureBotAgentRpc),
  };
}
export type Bots = ReturnType<typeof useBots>;
