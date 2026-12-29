import type { PluginHostSummary } from "@getpaseo/plugin/client";
import { useSyncExternalStore } from "react";
import type { FactoryRun } from "../../shared/factory";
import { createHostRegistry } from "../host-registry";
import type { FactoryActions, FactoryFeed, FactoryStore } from "./store";

export type FactoryHostFeed = Pick<FactoryFeed, "snapshot" | "connectionState" | "error">;

export type FactoryHost = FactoryHostFeed & {
  hostId: string;
  store: FactoryStore;
  feed: FactoryFeed;
  actions: FactoryActions;
};

export type FactoryHostSource = {
  hostId: string;
  value: FactoryHost;
};

export type FactoryHostRegistry = ReturnType<typeof createHostRegistry<FactoryHost>>;

export function createFactoryHostRegistry(): FactoryHostRegistry {
  return createHostRegistry<FactoryHost>();
}

const FACTORY_HOSTS_KEY = Symbol.for("paseo-plus.factory-hosts.v1");
const runtime = globalThis as typeof globalThis & {
  [FACTORY_HOSTS_KEY]?: FactoryHostRegistry;
};

export const factoryHosts: FactoryHostRegistry =
  runtime[FACTORY_HOSTS_KEY] ??= createFactoryHostRegistry();

export function useFactoryHosts(): ReadonlyMap<string, FactoryHost> {
  return useSyncExternalStore(factoryHosts.subscribe, factoryHosts.read, factoryHosts.read);
}

export function buildFactoryHostLabels(
  hosts: readonly PluginHostSummary[],
  fallback?: { id: string; label?: string },
): Map<string, string> {
  const raw = new Map<string, string>();
  for (const item of hosts) {
    raw.set(item.serverId, item.label.trim() || item.serverId);
  }
  if (fallback && !raw.has(fallback.id)) {
    raw.set(fallback.id, fallback.label?.trim() || fallback.id);
  }
  const counts = new Map<string, number>();
  for (const label of raw.values()) {
    counts.set(label, (counts.get(label) ?? 0) + 1);
  }
  const resolved = new Map<string, string>();
  for (const [id, label] of raw) {
    resolved.set(id, (counts.get(label) ?? 0) > 1 ? `${label} (${id})` : label);
  }
  return resolved;
}

export function isHostSummaryOnline(
  hosts: readonly PluginHostSummary[],
  hostId: string,
): boolean {
  const match = hosts.find((item) => item.serverId === hostId);
  return !match || match.status === "online";
}

export function isFactoryHostConnected(entry: Pick<FactoryHost, "connectionState" | "error">): boolean {
  return entry.connectionState === "connected" && entry.error === null;
}

export function collectFleetFactoryRuns(
  registeredHosts: ReadonlyMap<string, FactoryHost>,
  hosts: readonly PluginHostSummary[],
  currentHostId: string | null,
  currentFeed: Pick<FactoryFeed, "runs" | "connectionState" | "error">,
): FactoryRun[] {
  if (registeredHosts.size > 0) {
    const runs: FactoryRun[] = [];
    for (const [hostId, entry] of registeredHosts) {
      if (!isFactoryHostConnected(entry) || !isHostSummaryOnline(hosts, hostId)) {
        continue;
      }
      runs.push(...(entry.snapshot?.runs ?? entry.feed.runs));
    }
    if (
      currentHostId &&
      !registeredHosts.has(currentHostId) &&
      isFactoryHostConnected(currentFeed) &&
      isHostSummaryOnline(hosts, currentHostId)
    ) {
      runs.push(...currentFeed.runs);
    }
    return runs;
  }
  if (hosts.length <= 1) {
    return [...currentFeed.runs];
  }
  if (
    currentHostId &&
    isFactoryHostConnected(currentFeed) &&
    isHostSummaryOnline(hosts, currentHostId)
  ) {
    return [...currentFeed.runs];
  }
  return [];
}
