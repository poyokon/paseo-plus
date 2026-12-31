import type { PluginClientContext, PluginHostSummary } from "@getpaseo/plugin/client";
import { useMemo, useSyncExternalStore } from "react";
import { ignoreSidebarDecision, watchSidebarPending, type SidebarDecision } from "../../shared/sidebar-pending";
import { collectSecrets, connectSidebarSecrets, secretHosts } from "./secret-hosts";
import { createHostRegistry } from "../host-registry";

type HostedDecision = SidebarDecision & { hostId: string };
type PendingHost = {
  decisions: readonly HostedDecision[];
  ignore(decision: SidebarDecision): Promise<void>;
};

const key = Symbol.for("paseo-plus.sidebar-pending-hosts.v1");
const runtime = globalThis as typeof globalThis & { [key]?: ReturnType<typeof createHostRegistry<PendingHost>> };
export const pendingHosts = runtime[key] ??= createHostRegistry<PendingHost>();
const turnKey = ({ agentId, turnId }: SidebarDecision) => JSON.stringify([agentId, turnId]);

export function connectSidebarPending(client: Pick<PluginClientContext, "subscribe" | "rpc" | "paseo">) {
  const stopSecrets = connectSidebarSecrets(client);
  const source = pendingHosts.register();
  let generation = 0;
  let failures = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let handle: ReturnType<typeof client.subscribe> | undefined;

  function disconnect() {
    generation++;
    clearTimeout(timer);
    const old = handle;
    handle = undefined;
    void old?.release().catch(() => {});
  }

  function connect() {
    const token = ++generation;
    let hostId = "";
    let decisions: HostedDecision[] = [];
    const hidden = new Set<string>();
    function publish() {
      if (generation !== token) return;
      source.update(hostId ? {
        hostId, value: { decisions: decisions.filter(d => !hidden.has(turnKey(d))), ignore },
      } : null);
    }
    async function ignore(decision: SidebarDecision) {
      const turn = turnKey(decision);
      if (generation !== token || hidden.has(turn) || !decisions.some(d =>
        d.workspaceId === decision.workspaceId && turnKey(d) === turn)) return;
      hidden.add(turn);
      publish();
      try {
        await client.rpc(ignoreSidebarDecision, { agentId: decision.agentId, turnId: decision.turnId });
      } catch (error) {
        hidden.delete(turn);
        publish();
        throw error;
      }
    }
    function retry() {
      if (generation !== token) return;
      disconnect();
      timer = setTimeout(connect, Math.min(30_000, 500 * 2 ** Math.min(failures++, 6)));
      source.update(null);
    }
    timer = setTimeout(retry, 15_000);
    try {
      const sub = client.subscribe(watchSidebarPending, {}, snapshot => {
        if (generation !== token) return;
        if (!snapshot.hostId) return retry();
        clearTimeout(timer);
        failures = 0;
        if (hostId !== snapshot.hostId) hidden.clear();
        hostId = snapshot.hostId;
        decisions = snapshot.decisions.map(d => ({ ...d, hostId }));
        const active = new Set(decisions.map(turnKey));
        for (const turn of hidden) if (!active.has(turn)) hidden.delete(turn);
        publish();
      }, { onClosed: retry });
      void sub.ready.catch(retry);
      if (generation === token) handle = sub;
      else void sub.release().catch(() => {});
    } catch {
      retry();
    }
  }
  connect();
  return () => { stopSecrets(); disconnect(); source.dispose(); };
}

export function collectDecisions(feeds: ReadonlyMap<string, PendingHost>,
  hosts: readonly Pick<PluginHostSummary, "serverId" | "status">[], hostFilter?: readonly string[]) {
  return hosts.flatMap(({ serverId, status }) =>
    status === "online" && (!hostFilter || hostFilter.includes(serverId))
      ? feeds.get(serverId)?.decisions ?? [] : []);
}

export async function ignorePending(decision: SidebarDecision & { hostId?: string }) {
  const host = decision.hostId && pendingHosts.read().get(decision.hostId);
  if (!host) throw new Error("待决策所属主机已断开");
  await host.ignore(decision);
}

export function useSidebarPending(hosts: readonly PluginHostSummary[], hostFilter?: readonly string[]) {
  const feeds = useSyncExternalStore(pendingHosts.subscribe, pendingHosts.read);
  const decisions = useMemo(() => collectDecisions(feeds, hosts, hostFilter), [feeds, hosts, hostFilter]);
  const secretFeeds = useSyncExternalStore(secretHosts.subscribe, secretHosts.read);
  const secrets = useMemo(() => collectSecrets(secretFeeds, hosts), [secretFeeds, hosts]);
  return { decisions, secrets, ignore: ignorePending };
}
