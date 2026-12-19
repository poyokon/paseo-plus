import type { PluginClientContext } from "@getpaseo/plugin/client";
import { useSyncExternalStore } from "react";
import { watchFingerprintSubscription, type FingerprintOverview } from "../../shared/fingerprint";

const listeners = new Set<() => void>();
let snapshot: FingerprintOverview | null = null;

function publish(value: FingerprintOverview | null) {
  snapshot = value;
  for (const listener of listeners) listener();
}

export function fingerprintRetryDelay(failures: number): number {
  return Math.min(30_000, 500 * 2 ** Math.min(failures, 6));
}

export function connectFingerprintStore(client: Pick<PluginClientContext, "subscribe">): () => void {
  let disposed = false;
  let generation = 0;
  let failures = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let release: (() => void) | undefined;

  const connect = () => {
    const current = ++generation;
    const reconnect = () => {
      if (disposed || current !== generation) return;
      generation++;
      release?.();
      release = undefined;
      timer = setTimeout(connect, fingerprintRetryDelay(failures++));
    };
    try {
      const handle = client.subscribe(watchFingerprintSubscription, {}, (event) => {
        if (!disposed && current === generation) {
          failures = 0;
          publish(event);
        }
      }, { onClosed: reconnect });
      const stop = () => { void handle.release().catch(() => {}); };
      if (current !== generation || disposed) stop();
      else release = stop;
      void handle.ready.catch(reconnect);
    } catch {
      reconnect();
    }
  };

  connect();
  return () => {
    disposed = true;
    clearTimeout(timer);
    release?.();
    publish(null);
  };
}

export function subscribeFingerprintStore(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function getFingerprintOverview() {
  return snapshot;
}

export function useFingerprintOverview() {
  return useSyncExternalStore(subscribeFingerprintStore, getFingerprintOverview, getFingerprintOverview);
}
