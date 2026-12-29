import { backgroundPaseo } from "../background-paseo";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { getStats } from "../../shared/observatory-stats";
import { withAbort } from "../next-prompt/predictor";
import { statsAgentMetadata } from "./stats-directory";
import { StatsStore } from "./stats-store";

export function registerObservatoryStats(server: PluginServerContext) {
  const store = new StatsStore();
  const lifetime = new AbortController();
  const pending = new Set<Promise<void>>();
  const remove = [
    server.handle(getStats, (input, { paseo }) => store.read(input, paseo)),
    server.addHook("agent.turn.before", async ({ agent, turnId }) => {
      store.record({ type: "turn_started", agentId: agent.id, turnId, metadata: statsAgentMetadata(agent) });
    }),
    server.addHook("agent.turn.after", async ({ agent, turnId, outcome }, context) => {
      const at = Date.now();
      const agentId = agent.id;
      const accepted = store.record({ type: "turn_ended", agentId, turnId, outcome: outcome.kind, metadata: statsAgentMetadata(agent) }, at);
      if (!turnId || pending.size >= 64) return;
      const paseo = backgroundPaseo(server, context);
      const task = Promise.resolve(accepted).then(async recorded => {
        if (!recorded || lifetime.signal.aborted) return;
        const page = await withAbort(paseo.agents.ref(agentId).timeline.refetch({
          direction: "tail", limit: 2, wholeTurns: true,
        }), AbortSignal.any([lifetime.signal, AbortSignal.timeout(10_000)]));
        if (page.error || lifetime.signal.aborted) return;
        store.recordContent(agentId, at, page.entries.filter(entry => entry.turnId === turnId).map(entry => entry.item),
          page.agent ? statsAgentMetadata(page.agent) : undefined, recorded);
      }).catch(() => {}).finally(() => pending.delete(task));
      pending.add(task);
    }),
    server.addHook("agent.permission.before", async ({ agent, request }) => {
      store.record({ type: "permission_requested", agentId: agent.id, requestId: request.id, metadata: statsAgentMetadata(agent) });
    }),
    server.addHook("agent.permission.after", async ({ agent, requestId }) => {
      store.record({ type: "permission_resolved", agentId: agent.id, requestId, metadata: statsAgentMetadata(agent) });
    }),
  ];
  return async () => {
    for (const dispose of remove) dispose?.();
    lifetime.abort();
    await Promise.allSettled(pending);
    await store.close();
  };
}
