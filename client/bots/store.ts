import { usePaseo, useRpc, useSubscription } from "@getpaseo/plugin/client";
import { useMemo, useState } from "react";
import {
  adoptBotAgentRpc, closeBotThreadRpc, createBotRpc, createBotThreadRpc, deleteBotRpc, ensureBotAgentRpc,
  handoffBotThreadRpc, readBotHandoffRpc, renameBotThreadRpc, selectBotThreadRpc, updateBotRpc,
  watchBotsSubscription, type BotRecord,
} from "../../shared/bots";

export type BotHandle = ReturnType<ReturnType<typeof usePaseo>["agents"]["ref"]>;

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
    handoff: useRpc(handoffBotThreadRpc),
    readHandoff: useRpc(readBotHandoffRpc),
    ensure: useRpc(ensureBotAgentRpc),
    createThread: useRpc(createBotThreadRpc),
    selectThread: useRpc(selectBotThreadRpc),
    closeThread: useRpc(closeBotThreadRpc),
    renameThread: useRpc(renameBotThreadRpc),
  };
}
export type Bots = ReturnType<typeof useBots>;

export function useBotHandle(agentId: string | null, hostId: string | null): BotHandle | null {
  const paseo = usePaseo();
  return useMemo(() => agentId && hostId ? paseo.agents.ref({ kind: "agent", id: agentId, hostId, key: JSON.stringify([hostId, agentId]) }) : null,
    [paseo, agentId, hostId]);
}
