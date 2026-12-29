import { settingsRpc } from "@getpaseo/plugin";
import {
  type PluginButton,
  type PluginButtonContentProps,
  type PluginButtonRegistration,
  type PluginClientContext,
  useAgent,
} from "@getpaseo/plugin/client";
import { ScrollView } from "@getpaseo/plugin/client/ui";
import { type ComponentType, useSyncExternalStore } from "react";
import {
  FINGERPRINT_PILL_ID,
  FINGERPRINT_SETTINGS_ID,
  fingerprintSettingsSchema,
  matchFingerprintTarget,
  type FingerprintSettingsValues,
  type FingerprintTargetSummary,
} from "../../shared/fingerprint";
import {
  type ComposerPillItemProps,
  type ComposerPillPopoverProps,
  type DeclarativeComposerPillProps,
  getDeclarativeComposerPillApi,
} from "../ui/composer-pill-compat";
import { FingerprintTargetCard, fingerprintStatusLabels } from "./overview-tab";
import {
  fingerprintRetryDelay,
  getFingerprintClientStore,
  type FingerprintClientStore,
} from "./store";

type PillMode = FingerprintSettingsValues["pillMode"];

type Agent = {
  id: string;
  provider: string;
  workspaceId?: string | null;
  model?: string | null;
  thinkingOptionId?: string | null;
  archivedAt?: string | number | null;
  status?: string;
};

type LegacyPillEntry = {
  workspaceId: string;
  registration: PluginButtonRegistration;
  Content: ComponentType<PluginButtonContentProps>;
};

const ACTIVE_AGENT_PAGE_LIMIT = 200;

function visiblePillState(item: FingerprintTargetSummary | undefined, mode: PillMode | null) {
  if (!item || !mode || mode === "off") return null;
  const latestStatus = item.status === "running" ? item.history[0]?.status : item.status;
  if (mode === "drift" && latestStatus !== "drift") return null;
  return { item, latestStatus };
}

function FingerprintAgentPopoverBody({
  agentId,
  theme,
  store,
}: {
  agentId: string;
  theme: PluginButtonContentProps["theme"];
  store: FingerprintClientStore;
}) {
  const agent = useAgent(agentId);
  const overview = useSyncExternalStore(store.subscribe, store.read, store.read);
  const current = agent && overview ? matchFingerprintTarget(overview.items, agent) : undefined;
  return current ? (
    <ScrollView style={{ width: 350, maxWidth: "100%", maxHeight: 420 }}>
      <FingerprintTargetCard theme={theme} item={current} executor={store.run} />
    </ScrollView>
  ) : null;
}

function FingerprintAgentPillItem({
  agentId,
  openPopover,
  ComposerPill,
  PopoverContent,
  store,
  subscribeMode,
  getMode,
}: {
  agentId: string;
  openPopover: ComposerPillItemProps["openPopover"];
  ComposerPill: ComponentType<DeclarativeComposerPillProps>;
  PopoverContent: ComponentType<ComposerPillPopoverProps>;
  store: FingerprintClientStore;
  subscribeMode: (listener: () => void) => () => void;
  getMode: () => PillMode | null;
}) {
  const mode = useSyncExternalStore(subscribeMode, getMode, getMode);
  const agent = useAgent(agentId);
  const overview = useSyncExternalStore(store.subscribe, store.read, store.read);
  const item = agent && overview ? matchFingerprintTarget(overview.items, agent) : undefined;
  const visible = visiblePillState(item, mode);
  if (!visible) return null;
  const label = fingerprintStatusLabels[visible.item.status];
  return (
    <ComposerPill
      icon={visible.latestStatus === "drift" ? "TriangleAlert" : "Fingerprint"}
      label={label}
      title={`会话指纹 · ${label}`}
      onPress={() => openPopover(PopoverContent)}
    />
  );
}

export function mountFingerprintPills(client: PluginClientContext): () => void {
  const store = getFingerprintClientStore(client);
  const settingsContract = settingsRpc(FINGERPRINT_SETTINGS_ID);
  const modeListeners = new Set<() => void>();
  let pillMode: PillMode | null = null;
  let disposed = false;
  let settingsGeneration = 0;
  let settingsTimer: ReturnType<typeof setTimeout> | undefined;

  const subscribeMode = (listener: () => void) => {
    modeListeners.add(listener);
    return () => {
      modeListeners.delete(listener);
    };
  };
  const getMode = () => pillMode;
  const notifyMode = () => {
    for (const listener of modeListeners) listener();
  };

  async function refreshSettings(generation = ++settingsGeneration, failures = 0) {
    clearTimeout(settingsTimer);
    try {
      const result = await client.rpc(settingsContract.read, {});
      if (disposed || generation !== settingsGeneration) return;
      if (result.status !== "ready") throw new Error();
      const parsed = fingerprintSettingsSchema.safeParse(result.values);
      if (!parsed.success) throw new Error();
      if (pillMode !== parsed.data.pillMode) {
        pillMode = parsed.data.pillMode;
        notifyMode();
      }
    } catch {
      if (!disposed && generation === settingsGeneration) {
        settingsTimer = setTimeout(() => void refreshSettings(generation, failures + 1), fingerprintRetryDelay(failures));
      }
    }
  }

  const settingsEvents = client.paseo.observeEvents(["status.plugin_settings_changed"]);
  void settingsEvents.ready.catch(() => {});
  const stopSettings = settingsEvents.subscribe({
    snapshot: () => {
      void refreshSettings();
    },
    update: (message) => {
      if (
        message.type === "status" &&
        message.payload.status === "plugin_settings_changed" &&
        message.payload.settingsId === FINGERPRINT_SETTINGS_ID
      ) {
        void refreshSettings();
      }
    },
  });
  void refreshSettings();

  const disposeSettings = () => {
    clearTimeout(settingsTimer);
    stopSettings();
    void settingsEvents.release().catch(() => {});
    modeListeners.clear();
  };

  const declarative = getDeclarativeComposerPillApi(client);
  if (declarative) {
    const { ComposerPill } = declarative;
    function FingerprintDeclarativePopover({ agentId, theme }: ComposerPillPopoverProps) {
      if (!agentId) return null;
      return <FingerprintAgentPopoverBody agentId={agentId} theme={theme} store={store} />;
    }
    function FingerprintDeclarativePillItem({ agentId, openPopover }: ComposerPillItemProps) {
      if (!agentId) return null;
      return (
        <FingerprintAgentPillItem
          agentId={agentId}
          openPopover={openPopover}
          ComposerPill={ComposerPill}
          PopoverContent={FingerprintDeclarativePopover}
          store={store}
          subscribeMode={subscribeMode}
          getMode={getMode}
        />
      );
    }
    const removePillItem = declarative.addComposerPillItem({
      id: FINGERPRINT_PILL_ID,
      title: "会话指纹",
      Component: FingerprintDeclarativePillItem,
    });
    return () => {
      disposed = true;
      removePillItem();
      disposeSettings();
    };
  }

  const agents = new Map<string, Agent>();
  const entries = new Map<string, LegacyPillEntry>();
  let agentTimer: ReturnType<typeof setTimeout> | undefined;
  let stopAgentFeed: (() => void) | undefined;

  function remove(id: string) {
    entries.get(id)?.registration.remove();
    entries.delete(id);
  }

  function createLegacyPopover(id: string, fallback: Agent): ComponentType<PluginButtonContentProps> {
    return function FingerprintPopover({ theme }: PluginButtonContentProps) {
      const overview = useSyncExternalStore(store.subscribe, store.read, store.read);
      const current = matchFingerprintTarget(overview?.items ?? [], agents.get(id) ?? fallback);
      return current ? (
        <ScrollView style={{ width: 350, maxWidth: "100%", maxHeight: 420 }}>
          <FingerprintTargetCard theme={theme} item={current} executor={store.run} />
        </ScrollView>
      ) : null;
    };
  }

  function syncAll() {
    if (disposed) return;
    const items = store.read()?.items ?? [];
    for (const id of entries.keys()) if (!agents.has(id)) remove(id);
    for (const [id, agent] of agents) {
      const workspaceId = agent.workspaceId;
      const visible = visiblePillState(matchFingerprintTarget(items, agent), pillMode);
      if (!workspaceId || !visible) {
        remove(id);
        continue;
      }
      if (entries.get(id)?.workspaceId !== workspaceId) remove(id);
      const existing = entries.get(id);
      const Content = existing?.Content ?? createLegacyPopover(id, agent);
      const button: PluginButton = {
        title: `会话指纹 · ${fingerprintStatusLabels[visible.item.status]}`,
        label: fingerprintStatusLabels[visible.item.status],
        icon: visible.latestStatus === "drift" ? "TriangleAlert" : "Fingerprint",
        behavior: { kind: "popover", Content },
      };
      if (existing) existing.registration.update(button);
      else {
        entries.set(id, {
          workspaceId,
          Content,
          registration: client.addComposerPill({ id: FINGERPRINT_PILL_ID, workspaceId, agentId: id, button }),
        });
      }
    }
  }

  function acceptAgent(agent: Agent | null | undefined) {
    if (!agent) return;
    if (agent.archivedAt || agent.status === "closed") agents.delete(agent.id);
    else agents.set(agent.id, agent);
  }

  async function connectAgents(failures = 0) {
    const controller = new AbortController();
    const releases: (() => void)[] = [];
    const stop = () => {
      controller.abort();
      for (const release of releases) release();
    };
    stopAgentFeed = stop;
    const retry = () => {
      if (disposed || controller.signal.aborted) return;
      stop();
      agents.clear();
      syncAll();
      agentTimer = setTimeout(() => void connectAgents(failures + 1), fingerprintRetryDelay(failures));
    };
    try {
      const { entries: initial, subscription } = await client.paseo.agents.list({
        scope: "active",
        subscribe: {},
        page: { limit: ACTIVE_AGENT_PAGE_LIMIT },
        signal: controller.signal,
      });
      const release = () => {
        void subscription.release().catch(() => {});
      };
      if (disposed || controller.signal.aborted) {
        release();
        return;
      }
      releases.push(release);
      const snapshot = (data: typeof initial) => {
        if (controller.signal.aborted) return;
        agents.clear();
        for (const { agent } of data) acceptAgent(agent);
        failures = 0;
        syncAll();
      };
      snapshot(initial);
      const unsubscribe = subscription.subscribe({
        snapshot: ({ entries: next }) => snapshot(next),
        update: (message) => {
          if (controller.signal.aborted || message.type !== "agent_update") return;
          if (message.payload.kind === "remove") agents.delete(message.payload.agentId);
          else if (message.payload.kind === "upsert") acceptAgent(message.payload.agent);
          syncAll();
        },
        error: retry,
      });
      if (controller.signal.aborted) unsubscribe();
      else releases.push(unsubscribe);
      void subscription.ready.catch(retry);
    } catch {
      retry();
    }
  }

  const stopMode = subscribeMode(syncAll);
  const stopStore = store.subscribe(syncAll);
  void connectAgents();

  return () => {
    disposed = true;
    clearTimeout(agentTimer);
    stopAgentFeed?.();
    stopMode();
    stopStore();
    disposeSettings();
    for (const id of entries.keys()) remove(id);
  };
}
