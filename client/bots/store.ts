import { usePaseo, useRpc, useSubscription } from "@getpaseo/plugin/client";
import { useMemo, useState } from "react";
import type { z } from "zod";
import {
  adoptBotAgentRpc, botChatRpc, closeBotThreadRpc, commitBotDraftRpc, createBotRpc, deleteBotRpc, findBotAgentRpc,
  handoffBotThreadRpc, readBotHandoffRpc, pinBotThreadRpc, renameBotThreadRpc, selectBotThreadRpc, updateBotRpc,
  watchBotsSubscription, type botListSchema, type BotRecord,
} from "../../shared/bots";

export type BotHandle = ReturnType<ReturnType<typeof usePaseo>["agents"]["ref"]>;

const noBots: BotRecord[] = [];

export function useBotList() {
  const [snapshot, setSnapshot] = useState<z.output<typeof botListSchema> | null>(null);
  const subscription = useSubscription(watchBotsSubscription, {}, setSnapshot);
  const error = subscription.status === "error" ? "无法订阅 Bot 列表"
    : subscription.status === "closed" ? "Bot 列表连接已关闭" : snapshot?.error ?? null;
  return { snapshot, error };
}

export function useBots() {
  const { snapshot, error } = useBotList();
  return {
    bots: snapshot?.bots ?? noBots,
    hostId: snapshot?.hostId ?? null,
    layoutPreview: snapshot?.layoutPreview === true,
    loading: !snapshot && !error,
    error,
    create: useRpc(createBotRpc),
    update: useRpc(updateBotRpc),
    remove: useRpc(deleteBotRpc),
    adopt: useRpc(adoptBotAgentRpc),
    handoff: useRpc(handoffBotThreadRpc),
    readHandoff: useRpc(readBotHandoffRpc),
    findAgent: useRpc(findBotAgentRpc),
    chat: useRpc(botChatRpc),
    commitDraft: useRpc(commitBotDraftRpc),
    selectThread: useRpc(selectBotThreadRpc),
    closeThread: useRpc(closeBotThreadRpc),
    pinThread: useRpc(pinBotThreadRpc),
    renameThread: useRpc(renameBotThreadRpc),
  };
}
export type Bots = ReturnType<typeof useBots>;

export function useBotHandle(agentId: string | null, hostId: string | null): BotHandle | null {
  const paseo = usePaseo();
  return useMemo(() => agentId && hostId ? paseo.agents.ref({ kind: "agent", id: agentId, hostId, key: JSON.stringify([hostId, agentId]) }) : null,
    [paseo, agentId, hostId]);
}
