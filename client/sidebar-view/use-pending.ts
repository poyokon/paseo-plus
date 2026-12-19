import { useRpc, useSubscription } from "@getpaseo/plugin/client";
import { useCallback, useMemo, useState } from "react";
import {
  ignoreSidebarDecision, watchSidebarPending, type PendingSnapshot, type SidebarDecision,
} from "../../shared/sidebar-pending";

const noDecisions: readonly SidebarDecision[] = [];
const turnKey = ({ agentId, turnId }: SidebarDecision) => JSON.stringify([agentId, turnId]);

export function useSidebarPending() {
  const [snapshot, setSnapshot] = useState<PendingSnapshot | null>(null);
  const [hidden, setHidden] = useState<ReadonlySet<string>>(() => new Set());
  useSubscription(watchSidebarPending, {}, (next) => {
    setSnapshot(next);
    setHidden((current) => {
      if (current.size === 0) return current;
      return new Set(next.decisions.map(turnKey).filter((key) => current.has(key)));
    });
  });
  const ignoreRpc = useRpc(ignoreSidebarDecision);
  const ignore = useCallback(async (decision: SidebarDecision) => {
    const key = turnKey(decision);
    setHidden((current) => new Set(current).add(key));
    try {
      await ignoreRpc({ agentId: decision.agentId, turnId: decision.turnId });
    } catch (error) {
      setHidden((current) => {
        const next = new Set(current);
        next.delete(key);
        return next;
      });
      throw error;
    }
  }, [ignoreRpc]);

  const decisions = useMemo(() => snapshot?.decisions.filter((decision) => !hidden.has(turnKey(decision))) ??
    noDecisions, [snapshot, hidden]);
  return { hostId: snapshot?.hostId ?? null, decisions, ignore };
}
