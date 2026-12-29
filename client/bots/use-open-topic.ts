import { useLayoutEffect, useRef, useState } from "react";
import type { BotRecord } from "../../shared/bots";
import { trackDraftRoute, type BotLauncher } from "./launch";
import { formatBotRpcError } from "./model";
import type { Bots } from "./store";

export function useOpenTopic(store: Bots, launcher: BotLauncher | undefined, screenKey: string,
  navigate: ((id: string, botId: string) => void) | undefined, report: (error: string) => void) {
  const pending = useRef<ReturnType<typeof trackDraftRoute> | null>(null);
  const [opening, setOpening] = useState(false);
  const valid = !!store.hostId && !store.error;
  useLayoutEffect(() => {
    setOpening(false);
    return () => {
      pending.current?.dispose();
      pending.current = null;
    };
  }, [store.hostId, valid, screenKey]);

  async function openTopic(bot: BotRecord, agentId: string, inspectOnFailure = false) {
    if (!valid || !navigate) return;
    pending.current?.dispose();
    launcher?.leave();
    const revision = launcher?.revision();
    const route = trackDraftRoute();
    pending.current = route;
    const current = () => pending.current === route && revision === launcher?.revision() && route.current();
    setOpening(true);
    try {
      const result = bot.threads.some(thread => thread.agentId === agentId && !thread.endedAt)
        ? await store.selectThread({ id: bot.id, agentId })
        : await store.chat({ id: bot.id, agentId, hostId: store.hostId! });
      if (!current()) return;
      if ("status" in result && (result.status === "ended" || result.status === "unstarted")) throw new Error("话题已失效");
      if (result?.agentId !== agentId) return report("话题归属已变化，请刷新后重试");
      navigate(agentId, bot.id);
    } catch (error) {
      if (!current()) return;
      if (inspectOnFailure) navigate(agentId, bot.id);
      else report(formatBotRpcError(error, "无法打开话题"));
    } finally {
      if (pending.current === route) {
        route.dispose();
        pending.current = null;
        setOpening(false);
      }
    }
  }
  return { opening, openTopic };
}
