import { usePaseo, useRpc, type PluginClientContext } from "@getpaseo/plugin/client";
import { createContext, createElement, useContext, useMemo, useSyncExternalStore, type ReactNode } from "react";
import { createBotListFeed } from "./list-feed";
import {
  adoptBotAgentRpc, botChatRpc, syncBotModeRpc, closeBotThreadRpc, commitBotDraftRpc, createBotRpc, deleteBotRpc, findBotAgentRpc,
  handoffBotThreadRpc, readBotHandoffRpc, pinBotThreadRpc, renameBotThreadRpc, selectBotThreadRpc, updateBotRpc,
  type BotRecord,
} from "../../shared/bots";

export type BotHandle = ReturnType<ReturnType<typeof usePaseo>["agents"]["ref"]>;

const noBots: BotRecord[] = [];

const ListContext = createContext<ReturnType<typeof createBotListFeed> | null>(null);

export function createBotListScope(client: PluginClientContext) {
  const feed = createBotListFeed(client);
  function Provider({ children }: { children: ReactNode }) {
    return createElement(ListContext.Provider, { value: feed }, children);
  }
  return { Provider, dispose: feed.dispose };
}

export function useBotList() {
  const feed = useContext(ListContext);
  if (!feed) throw new Error("缺少 Bot 列表订阅");
  const state = useSyncExternalStore(feed.subscribe, feed.read);
  return { ...state, retry: feed.retry };
}

export function useBots() {
  const { snapshot, error, retry } = useBotList();
  return {
    bots: snapshot?.bots ?? noBots,
    hostId: snapshot?.hostId ?? null,
    loading: !snapshot && !error,
    error, retry,
    create: useRpc(createBotRpc),
    update: useRpc(updateBotRpc),
    remove: useRpc(deleteBotRpc),
    adopt: useRpc(adoptBotAgentRpc),
    handoff: useRpc(handoffBotThreadRpc),
    readHandoff: useRpc(readBotHandoffRpc),
    findAgent: useRpc(findBotAgentRpc),
    chat: useRpc(botChatRpc),
    syncMode: useRpc(syncBotModeRpc),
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
