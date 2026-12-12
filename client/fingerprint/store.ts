import type { PluginClientContext } from "@getpaseo/plugin/client";
import { useSyncExternalStore } from "react";
import {
  watchFingerprintSubscription,
  type FingerprintEvent,
  type SessionFingerprintSummary,
} from "../../shared/fingerprint";

const summaries = new Map<string, SessionFingerprintSummary>();
const listeners = new Set<() => void>();
let allSnapshot: readonly SessionFingerprintSummary[] = [];
let byAgentSnapshot: ReadonlyMap<string, SessionFingerprintSummary> = new Map();

function notify(): void {
  allSnapshot = Array.from(summaries.values()).sort((a, b) => b.updatedAt - a.updatedAt);
  byAgentSnapshot = new Map(summaries);
  for (const listener of listeners) {
    listener();
  }
}

function applyEvent(event: FingerprintEvent): void {
  switch (event.kind) {
    case "snapshot": {
      summaries.clear();
      for (const item of event.items) {
        summaries.set(item.agentId, item);
      }
      notify();
      return;
    }
    case "upsert": {
      summaries.set(event.item.agentId, event.item);
      notify();
      return;
    }
    case "remove": {
      if (summaries.delete(event.agentId)) {
        notify();
      }
      return;
    }
  }
}

export function connectFingerprintStore(client: Pick<PluginClientContext, "subscribe">): () => void {
  const handle = client.subscribe(watchFingerprintSubscription, {}, applyEvent, {
    onClosed: ({ error }) => {
      if (error) console.warn("[session-fingerprint] subscription closed:", error);
    },
  });

  return () => {
    void handle.release();
    summaries.clear();
    notify();
  };
}

export function subscribeFingerprintStore(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getAllFingerprintSummaries(): readonly SessionFingerprintSummary[] {
  return allSnapshot;
}

export function getFingerprintMap(): ReadonlyMap<string, SessionFingerprintSummary> {
  return byAgentSnapshot;
}

export function useFingerprintSummary(agentId: string | null | undefined): SessionFingerprintSummary | undefined {
  return useSyncExternalStore(
    subscribeFingerprintStore,
    () => (agentId ? summaries.get(agentId) : undefined),
    () => (agentId ? summaries.get(agentId) : undefined),
  );
}

export function useFingerprintMap(): ReadonlyMap<string, SessionFingerprintSummary> {
  return useSyncExternalStore(subscribeFingerprintStore, getFingerprintMap, getFingerprintMap);
}

export function useAllFingerprintSummaries(): readonly SessionFingerprintSummary[] {
  return useSyncExternalStore(
    subscribeFingerprintStore,
    getAllFingerprintSummaries,
    getAllFingerprintSummaries,
  );
}
