import type { PluginClientContext, PluginHostSummary } from "@getpaseo/plugin/client";
import { watchActiveSecretsSub } from "../../shared/secret-input";
import { createHostRegistry } from "../host-registry";

type PendingIds = ReadonlySet<string>;
const key = Symbol.for("paseo-plus.sidebar-secret-hosts.v1");
const runtime = globalThis as typeof globalThis & { [key]?: ReturnType<typeof createHostRegistry<PendingIds>> };
export const secretHosts = runtime[key] ??= createHostRegistry<PendingIds>();

export function connectSidebarSecrets(client: Pick<PluginClientContext, "subscribe" | "paseo">) {
  const source = secretHosts.register();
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

  async function connect() {
    const token = ++generation;
    function retry() {
      if (generation !== token) return;
      disconnect();
      timer = setTimeout(connect, Math.min(30_000, 500 * 2 ** Math.min(failures++, 6)));
      source.update(null);
    }
    timer = setTimeout(retry, 15_000);
    try {
      const { self } = await client.paseo.hosts.list();
      if (generation !== token) return;
      if (!self.serverId) return retry();
      let previous: PendingIds | undefined;
      const sub = client.subscribe(watchActiveSecretsSub, {}, snapshot => {
        if (generation !== token) return;
        clearTimeout(timer);
        failures = 0;
        const ids = new Set(snapshot.agents.filter(a => a.hasPending).map(a => a.agentId));
        const last = previous;
        if (last?.size === ids.size && [...ids].every(id => last.has(id))) return;
        previous = ids;
        source.update({ hostId: self.serverId, value: ids });
      }, { onClosed: retry });
      void sub.ready.catch(retry);
      if (generation === token) handle = sub;
      else void sub.release().catch(() => {});
    } catch {
      retry();
    }
  }
  void connect();
  return () => { disconnect(); source.dispose(); };
}

export function collectSecrets(feeds: ReadonlyMap<string, PendingIds>,
  hosts: readonly Pick<PluginHostSummary, "serverId" | "status">[], hostFilter?: readonly string[]) {
  const active = new Map<string, PendingIds>();
  for (const { serverId, status } of hosts) {
    const ids = feeds.get(serverId);
    if (ids?.size && status === "online" && (!hostFilter || hostFilter.includes(serverId))) active.set(serverId, ids);
  }
  return active;
}
