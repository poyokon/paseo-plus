import { settingsRpc } from "@getpaseo/plugin";
import type { PluginClientContext, PluginWorkspaceLayout } from "@getpaseo/plugin/client";
import { createContext, createElement, useContext, useSyncExternalStore, type ComponentType } from "react";
import {
  FACTORY_PANEL_ID,
  FactorySettingsSchema,
  factorySettings,
  factoryWatchSubscription,
  type FactoryOverviewSnapshot,
  type FactoryRun,
} from "../../shared/factory";
import { pickWorkspaceRun } from "./model";

type FactoryFeed = { snapshot: FactoryOverviewSnapshot | null; error: string | null };
const emptyFeed: FactoryFeed = { snapshot: null, error: null };
const readEmpty = () => emptyFeed;
const subscribeEmpty = () => () => {};

function createStore() {
  const listeners = new Set<() => void>();
  let feed = emptyFeed;
  return {
    read: () => feed,
    publish(next: FactoryFeed) {
      feed = next;
      for (const listener of listeners) listener();
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  };
}

const installations = new WeakMap<PluginClientContext, ReturnType<typeof createStore>>();
const StoreContext = createContext<ReturnType<typeof createStore> | null>(null);
const factorySettingsRpc = settingsRpc(factorySettings.id);

function installationStore(client: PluginClientContext) {
  let store = installations.get(client);
  if (!store) {
    store = createStore();
    installations.set(client, store);
  }
  return store;
}

export function openFactoryPanel(layout: PluginWorkspaceLayout) {
  layout.open({ panelId: FACTORY_PANEL_ID }, { placement: { type: "beside" } });
}

export function withFactoryStore<Props extends object>(client: PluginClientContext, Component: ComponentType<Props>) {
  const store = installationStore(client);
  return function FactorySurface(props: Props) {
    return createElement(StoreContext.Provider, { value: store },
      createElement(Component, props));
  };
}

export function connectFactoryStore(client: PluginClientContext): () => void {
  const store = installationStore(client);
  const known = new Set<string>();
  const newRuns = new Set<string>();
  let initialized = false;
  let connected = true;

  async function maybeOpen(run: FactoryRun) {
    try {
      const result = await client.rpc(factorySettingsRpc.read, {});
      if (!connected || result.status !== "ready") return;
      const settings = FactorySettingsSchema.safeParse(result.values);
      const latest = store.read().snapshot?.runs.find(item => item.id === run.id);
      if (settings.success && settings.data.autoOpenPanel &&
        latest?.status === "running" && latest.providerAgentId) {
        openFactoryPanel(client.workspaceLayout(latest.workspaceId));
      }
    } catch {}
  }

  const handle = client.subscribe(factoryWatchSubscription, {}, snapshot => {
    if (!connected) return;
    store.publish({ snapshot, error: null });
    for (const run of snapshot.runs) {
      if (!known.has(run.id)) {
        known.add(run.id);
        if (initialized) newRuns.add(run.id);
      }
      if (run.status === "running" && run.providerAgentId && newRuns.delete(run.id)) {
        void maybeOpen(run);
      }
    }
    initialized = true;
  }, {
    onClosed: ({ error }) => {
      if (connected) store.publish({ snapshot: store.read().snapshot, error: error?.message ?? "实时订阅已关闭" });
    },
  });

  return () => {
    connected = false;
    void handle.release().catch(() => {});
    if (installations.get(client) === store) installations.delete(client);
    store.publish(emptyFeed);
  };
}

export function useFactoryFeed(): FactoryFeed {
  const store = useContext(StoreContext);
  return useSyncExternalStore(store?.subscribe ?? subscribeEmpty, store?.read ?? readEmpty, readEmpty);
}

export function useFactorySnapshot(): FactoryOverviewSnapshot | null {
  return useFactoryFeed().snapshot;
}

export function useWorkspaceFactoryRun(workspaceId: string): FactoryRun | null {
  const snapshot = useFactorySnapshot();
  return snapshot ? pickWorkspaceRun(snapshot.runs, workspaceId) : null;
}
