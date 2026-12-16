import { settingsRpc } from "@getpaseo/plugin";
import type { PluginClientContext, PluginWorkspaceLayout } from "@getpaseo/plugin/client";
import { createContext, createElement, useContext, useSyncExternalStore, type ComponentType } from "react";
import {
  FACTORY_PANEL_ID,
  FACTORY_SCREEN_ID,
  FactorySettingsSchema,
  factorySettings,
  factorySnapshotRpc,
  factoryWatchSubscription,
  type FactoryOverviewSnapshot,
  type FactoryRun,
  type FactorySettings,
  type FactoryStartRunInput,
} from "../../shared/factory";
import { pickWorkspaceRun, showStartedFactory } from "./model";

export type FactoryConnectionState = "connecting" | "connected" | "reconnecting" | "error";
export type FactoryFeed = {
  snapshot: FactoryOverviewSnapshot | null;
  error: string | null;
  connectionState: FactoryConnectionState;
  lastSyncedAt: string | null;
  applyRun(run: FactoryRun): void;
  removeRuns(runIds: readonly string[]): void;
  refreshFactoryFeed(): Promise<void>;
  openOverview(runId?: string): boolean;
};
const emptyFeed: FactoryFeed = {
  snapshot: null, error: null, connectionState: "connecting", lastSyncedAt: null,
  applyRun() {}, removeRuns() {}, async refreshFactoryFeed() {}, openOverview: () => false,
};
const readEmpty = () => emptyFeed;
const subscribeEmpty = () => () => {};

function mergeRuns(previous: FactoryRun[], incoming: FactoryRun[]) {
  const runs = new Map(previous.map(run => [run.id, run]));
  for (const run of incoming) {
    const old = runs.get(run.id);
    if (!old || run.revision > old.revision ||
        (run.revision === old.revision && ((run.permissionVersion ?? 0) > (old.permissionVersion ?? 0) ||
          (run.permissionVersion === old.permissionVersion && run.updatedAt > old.updatedAt)))) runs.set(run.id, run);
  }
  return [...runs.values()].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

export function createFactoryStore(client: PluginClientContext) {
  const listeners = new Set<() => void>();
  const unconfirmed = new Set<string>();
  const known = new Set<string>();
  const newRuns = new Set<string>();
  const removed = new Map<string, string>();
  let initialized = false;
  let generation = 0;
  let refreshId = 0;
  let failures = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let handle: ReturnType<PluginClientContext["subscribe"]> | undefined;
  let feed: FactoryFeed = { ...emptyFeed, applyRun, removeRuns, refreshFactoryFeed, openOverview };

  function openOverview(runId?: string) {
    if (typeof client.openScreen !== "function") return false;
    try {
      client.openScreen(runId ? { screenId: FACTORY_SCREEN_ID, params: { runId } } : { screenId: FACTORY_SCREEN_ID });
      return true;
    } catch {
      return false;
    }
  }

  function publish(patch: Partial<FactoryFeed>) {
    feed = { ...feed, ...patch };
    for (const listener of listeners) listener();
  }

  function applyRun(run: FactoryRun) {
    removed.delete(run.id);
    const current = feed.snapshot ?? {
      profiles: [], unfinishedWorkers: [], storageWarning: null, updatedAt: "",
      roleBindings: { supervisor: null, architect: null, lead: null, developer: null, tester: null, reviewer: null, ops: null },
      runs: [],
    };
    if (!current.runs.some(item => item.id === run.id)) unconfirmed.add(run.id);
    const runs = mergeRuns(current.runs, [run]);
    publish({ snapshot: { ...current, runs }, lastSyncedAt: new Date().toISOString() });
  }

  function removeRuns(runIds: readonly string[]): void {
    const ids = new Set(runIds.filter(id => id.trim()));
    if (!ids.size) return;
    const removedAt = new Date().toISOString();
    for (const id of ids) {
      removed.set(id, removedAt);
      unconfirmed.delete(id);
      known.delete(id);
      newRuns.delete(id);
    }
    const snapshot = feed.snapshot;
    if (snapshot) {
      const runs = snapshot.runs.filter(run => !ids.has(run.id));
      publish({ snapshot: { ...snapshot, runs }, lastSyncedAt: removedAt });
    }
  }

  async function maybeOpen(run: FactoryRun, token: number) {
    try {
      const result = await client.rpc(factorySettingsRpc.read, {});
      if (token !== generation || result.status !== "ready") return;
      const settings = FactorySettingsSchema.safeParse(result.values);
      const latest = feed.snapshot?.runs.find(item => item.id === run.id);
      if (settings.success && settings.data.autoOpenPanel &&
        latest?.status === "running" && latest.providerAgentId) {
        showStartedFactory(client.workspaceLayout(latest.workspaceId), latest.providerAgentId);
      }
    } catch {}
  }

  function receive(snapshot: FactoryOverviewSnapshot, live: boolean) {
    const current = feed.snapshot;
    const older = current && snapshot.updatedAt < current.updatedAt;
    const ids = new Set(snapshot.runs.map(run => run.id));
    for (const [id, removedAt] of removed) {
      if (!ids.has(id) && snapshot.updatedAt > removedAt) removed.delete(id);
    }
    for (const id of ids) unconfirmed.delete(id);
    const previous = current?.runs.filter(run =>
      older || ids.has(run.id) || unconfirmed.has(run.id) || run.updatedAt >= snapshot.updatedAt) ?? [];
    const incoming = snapshot.runs.filter(run => {
      const removedAt = removed.get(run.id);
      return (removedAt === undefined || snapshot.updatedAt > removedAt) &&
        (!older || previous.some(item => item.id === run.id));
    });
    const runs = mergeRuns(previous, incoming);
    publish({
      snapshot: { ...(older ? current : snapshot), runs,
        appointments: (current?.appointments?.length ?? 0) > (snapshot.appointments?.length ?? 0)
          ? current?.appointments : snapshot.appointments,
      },
      lastSyncedAt: new Date().toISOString(), error: null,
      connectionState: live || (handle && !failures) ? "connected" : "reconnecting",
    });
    for (const run of runs) {
      if (!known.has(run.id)) {
        known.add(run.id);
        if (initialized) newRuns.add(run.id);
      }
      if (run.status === "running" && run.providerAgentId && newRuns.delete(run.id)) {
        void maybeOpen(run, generation);
      }
    }
    initialized = true;
  }

  async function refreshFactoryFeed() {
    const request = ++refreshId;
    const synced = feed.lastSyncedAt;
    try {
      const snapshot = await client.rpc(factorySnapshotRpc, {});
      if (request === refreshId) receive(snapshot, false);
    } catch (error) {
      if (request === refreshId && feed.lastSyncedAt === synced) publish({
        error: error instanceof Error ? error.message : "刷新失败", connectionState: "error",
      });
    }
  }

  function disconnect() {
    generation++;
    const old = handle;
    handle = undefined;
    void old?.release().catch(() => {});
    clearTimeout(timer);
    timer = undefined;
  }

  function connect() {
    if (!listeners.size) return;
    const token = ++generation;
    function retry(error?: Error) {
      if (generation !== token) return;
      disconnect();
      const delay = Math.min(30_000, 500 * 2 ** failures);
      failures = Math.min(failures + 1, 6);
      timer = setTimeout(connect, delay);
      publish({ connectionState: "reconnecting", error: error?.message ?? "实时订阅已关闭" });
    }
    timer = setTimeout(() => retry(new Error("主机未返回首帧数据，正在重新连接")), 15_000);
    try {
      const subscription = client.subscribe(factoryWatchSubscription, {}, snapshot => {
        if (generation !== token) return;
        clearTimeout(timer);
        timer = undefined;
        failures = 0;
        receive(snapshot, true);
      }, { onClosed: ({ error }) => retry(error) });
      void subscription.ready.catch(retry);
      if (generation === token) handle = subscription;
      else void subscription.release().catch(() => {});
    } catch (error) {
      retry(error instanceof Error ? error : undefined);
    }
  }

  function subscribe(listener: () => void) {
    const notify = () => listener();
    listeners.add(notify);
    if (listeners.size === 1) connect();
    return () => {
      if (!listeners.delete(notify) || listeners.size) return;
      disconnect();
      refreshId++;
      failures = 0;
      feed = { ...feed, connectionState: "connecting", error: null };
    };
  }

  return { read: () => feed, subscribe, applyRun, removeRuns, refreshFactoryFeed, openOverview };
}

const installations = new WeakMap<PluginClientContext, ReturnType<typeof createFactoryStore>>();
const StoreContext = createContext<ReturnType<typeof createFactoryStore> | null>(null);
export const factorySettingsRpc = settingsRpc(factorySettings.id);

function installationStore(client: PluginClientContext) {
  let store = installations.get(client);
  if (!store) {
    store = createFactoryStore(client);
    installations.set(client, store);
  }
  return store;
}

const panelTargets = new WeakMap<PluginWorkspaceLayout, { tabId: string; runId: string }>();

export function openFactoryPanel(layout: PluginWorkspaceLayout, runId?: string) {
  const { tabId } = layout.open({ panelId: FACTORY_PANEL_ID }, { placement: { type: "beside" } });
  if (runId) panelTargets.set(layout, { tabId, runId });
  else panelTargets.delete(layout);
}

export function factoryPanelRunId(layout: PluginWorkspaceLayout, tabId: string) {
  const target = panelTargets.get(layout);
  return target?.tabId === tabId ? target.runId : null;
}

export function withFactoryStore<Props extends object>(client: PluginClientContext, Component: ComponentType<Props>) {
  const store = installationStore(client);
  return function FactorySurface(props: Props) {
    return createElement(StoreContext.Provider, { value: store },
      createElement(Component, props));
  };
}

export function connectFactoryStore(client: PluginClientContext): () => void {
  return installationStore(client).subscribe(() => {});
}

export function useFactoryFeed(): FactoryFeed {
  const store = useContext(StoreContext);
  return useSyncExternalStore(store?.subscribe ?? subscribeEmpty, store?.read ?? readEmpty, readEmpty);
}

export function useFactoryFeedReader() {
  return useContext(StoreContext)?.read ?? readEmpty;
}

export function useFactorySnapshot(): FactoryOverviewSnapshot | null {
  return useFactoryFeed().snapshot;
}

export function useWorkspaceFactoryRun(workspaceId: string): FactoryRun | null {
  const snapshot = useFactorySnapshot();
  return snapshot ? pickWorkspaceRun(snapshot.runs, workspaceId) : null;
}

export type FactoryDraft = Pick<FactoryStartRunInput, "templateId" | "gatePolicy" | "createIssue" | "reviewLocalChecks" | "reviewStageActions" | "envTarget"> & {
  requirement: string;
  title: string;
  factoryName: string;
  issueNumberText: string;
};

const emptyDraft: FactoryDraft = { requirement: "", title: "", factoryName: "", issueNumberText: "" };

export function createFactoryDrafts() {
  const drafts = new Map<string, FactoryDraft>();
  const listeners = new Set<() => void>();
  const read = (id: string) => drafts.get(id) ?? emptyDraft;
  function publish() {
    for (const listener of listeners) listener();
  }
  return {
    read,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    update(id: string, patch: Partial<FactoryDraft>) {
      drafts.set(id, { ...read(id), ...patch });
      publish();
    },
    clear(id: string, submitted: FactoryDraft) {
      if (read(id) === submitted && drafts.delete(id)) publish();
    },
  };
}

const drafts = createFactoryDrafts();

export function useFactoryDraft(workspaceId: string) {
  const draft = useSyncExternalStore(drafts.subscribe, () => drafts.read(workspaceId));
  return {
    draft,
    update: (patch: Partial<FactoryDraft>) => drafts.update(workspaceId, patch),
    clear: () => drafts.clear(workspaceId, draft),
  };
}

export function createFactoryClock() {
  let now = Date.now();
  let timer: ReturnType<typeof setInterval> | undefined;
  const listeners = new Set<() => void>();
  return {
    read: () => now,
    subscribe(listener: () => void) {
      const notify = () => listener();
      listeners.add(notify);
      if (listeners.size === 1) {
        now = Date.now();
        timer = setInterval(() => {
          now = Date.now();
          for (const update of listeners) update();
        }, 1000);
      }
      return () => {
        if (!listeners.delete(notify) || listeners.size) return;
        clearInterval(timer);
        timer = undefined;
      };
    },
  };
}

const clock = createFactoryClock();
export function useFactoryClock(running: boolean) {
  return useSyncExternalStore(running ? clock.subscribe : subscribeEmpty, clock.read, clock.read);
}

export function patchFactorySettings(values: FactorySettings, patch: Partial<FactorySettings>): FactorySettings {
  return {
    ...values,
    ...patch,
    ...(patch.projectTestModes && { projectTestModes: { ...values.projectTestModes, ...patch.projectTestModes } }),
    roleProfileIds: { ...values.roleProfileIds, ...patch.roleProfileIds },
  };
}

export function createSettingsQueue(
  changed: (patches: Partial<FactorySettings>[]) => void,
  feedback: { success(message: string): void; error(message: string): void },
) {
  type Patch = Partial<FactorySettings>;
  type Save = (patch: Patch) => Promise<boolean>;
  const pending: { patch: Patch; save: Save }[] = [];
  const publish = () => changed(pending.map(item => item.patch));
  async function flush() {
    while (pending.length) {
      try {
        const { patch, save } = pending[0];
        if (!await save(patch)) throw new Error("设置保存失败，请检查连接或重新加载设置");
        feedback.success("设置已保存");
      } catch (error) {
        feedback.error(error instanceof Error ? error.message : "设置保存失败");
      } finally {
        pending.shift();
        publish();
      }
    }
  }
  return (patch: Patch, save: Save) => {
    pending.push({ patch, save });
    publish();
    if (pending.length === 1) return flush();
  };
}
