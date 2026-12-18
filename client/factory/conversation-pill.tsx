import type {
  PluginButtonContentProps,
  PluginButtonRegistration,
  PluginClientContext,
  PluginHostProps,
} from "@getpaseo/plugin/client";
import { ScrollView } from "@getpaseo/plugin/client/ui";
import { useMemo, type ComponentType } from "react";
import { View } from "react-native";
import type { FactoryRun } from "../../shared/factory";
import {
  getDeclarativeComposerPillApi,
  type ComposerPillItemProps,
  type ComposerPillPopoverProps,
} from "../ui/composer-pill-compat";
import { Badge, Button, Notice, SectionHeader } from "../ui/primitives";
import { popoverSize, space, statusInfoColor } from "../ui/tokens";
import { indexConversationRuns, readOriginAgentId } from "./conversation-model";
import { installationStore, useFactoryFeed, withFactoryStore, type FactoryFeed } from "./store";

export const FACTORY_CONVERSATION_PILL_ID = "software-factory-conversation";

const BASE_RETRY_DELAY_MS = 500;
const MAX_RETRY_DELAY_MS = 30_000;

export type ConversationPillCardProps = {
  agentId: string;
  runId: string;
  theme: PluginHostProps["theme"];
};

export type ConversationPillModel = {
  conversationRuns: (runs: readonly FactoryRun[], agentId: string) => FactoryRun[];
  conversationSummary: (runs: readonly FactoryRun[]) => string;
};

type ConversationPillState = {
  runs: FactoryRun[];
  summary: string;
};

type ImperativePillEntry = {
  workspaceId: string;
  summary: string;
  registration: PluginButtonRegistration;
};

type AgentEntryLike = {
  agent?: {
    id?: string | null;
    workspaceId?: string | null;
  } | null;
};

function normalizeId(value: string | null | undefined): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function isLiveFactoryFeed(
  feed: Pick<FactoryFeed, "connectionState" | "snapshot" | "error">,
): boolean {
  return feed.connectionState === "connected" && feed.snapshot !== null && !feed.error;
}

function isActiveConversationRun(run: Pick<FactoryRun, "phase" | "status">): boolean {
  return (
    run.phase !== "done" &&
    run.phase !== "canceled" &&
    run.status !== "done" &&
    run.status !== "canceled"
  );
}

function resolveConversationState(
  runs: readonly FactoryRun[],
  agentId: string,
  model: ConversationPillModel,
): ConversationPillState | null {
  const matched = model.conversationRuns(runs, agentId);
  if (!Array.isArray(matched) || matched.length === 0) {
    return null;
  }
  const rawSummary = model.conversationSummary(matched);
  const summary = typeof rawSummary === "string" ? rawSummary.trim() : "";
  if (summary.length === 0) {
    return null;
  }
  const activeRuns = matched.filter(isActiveConversationRun);
  return {
    runs: activeRuns.length > 0 ? activeRuns : matched,
    summary,
  };
}

function buildPillTitle(summary: string): string {
  return `软件工厂：${summary}`;
}

function resolveFallbackTargets(
  client: PluginClientContext,
  runs: readonly FactoryRun[],
): Map<string, string> {
  const targets = new Map<string, string>();
  const agentRef = client.paseo?.agents?.ref;
  for (const run of runs) {
    const agentId = readOriginAgentId(run);
    if (!agentId || targets.has(agentId)) continue;
    let workspaceId = normalizeId(run.originWorkspaceId);
    if (!workspaceId && typeof agentRef === "function") {
      try {
        workspaceId = normalizeId(agentRef.call(client.paseo.agents, agentId)?.workspaceId);
      } catch {
        workspaceId = null;
      }
    }
    if (workspaceId) {
      targets.set(agentId, workspaceId);
    }
  }
  return targets;
}

function ConversationPopoverBody({
  agentId,
  theme,
  layout,
  close,
  Card,
  model,
}: {
  agentId: string | null;
  theme: PluginHostProps["theme"];
  layout: PluginHostProps["layout"];
  close: () => void;
  Card: ComponentType<ConversationPillCardProps>;
  model: ConversationPillModel;
}) {
  const feed = useFactoryFeed();

  const styles = useMemo(
    () => ({
      root: {
        backgroundColor: theme.colors.surface0,
        padding: space.md,
        gap: space.md,
        ...popoverSize(layout.compact),
        maxHeight: layout.compact ? undefined : 460,
        flexShrink: 1,
        minHeight: 0,
      },
      scroll: {
        flexShrink: 1,
        minHeight: 0,
        maxHeight: layout.compact ? 320 : undefined,
      },
      list: {
        gap: space.sm,
      },
    }),
    [theme, layout.compact],
  );

  if (!agentId) {
    return (
      <View style={styles.root}>
        <Notice theme={theme} message="请在具体会话中查看软件工厂任务。">
          <Button theme={theme} size="sm" variant="ghost" label="关闭" onPress={close} />
        </Notice>
      </View>
    );
  }

  if (!isLiveFactoryFeed(feed)) {
    const isInitialConnecting = feed.connectionState === "connecting" && !feed.error;
    return (
      <View style={styles.root}>
        <Notice
          theme={theme}
          tone={isInitialConnecting ? "muted" : "warning"}
          message={
            isInitialConnecting
              ? "正在同步软件工厂状态…"
              : feed.error
                ? `连接异常：${feed.error}`
                : "正在重新连接软件工厂…"
          }
        >
          {!isInitialConnecting ? (
            <Button
              theme={theme}
              size="sm"
              icon="RefreshCw"
              label="刷新"
              onPress={() => {
                void feed.refresh();
              }}
            />
          ) : null}
          <Button theme={theme} size="sm" variant="ghost" label="关闭" onPress={close} />
        </Notice>
      </View>
    );
  }

  const state = resolveConversationState(feed.runs, agentId, model);
  if (!state) {
    return (
      <View style={styles.root}>
        <Notice theme={theme} message="当前会话暂无活跃软件工厂任务。">
          <Button theme={theme} size="sm" variant="ghost" label="关闭" onPress={close} />
        </Notice>
      </View>
    );
  }

  return (
    <View style={styles.root}>
      <SectionHeader theme={theme} title="软件工厂">
        <Badge
          theme={theme}
          label={state.summary}
          tone="info"
          color={statusInfoColor(theme.colors.surface0)}
        />
      </SectionHeader>
      <ScrollView
        keyboardShouldPersistTaps="handled"
        style={styles.scroll}
        contentContainerStyle={styles.list}
      >
        {state.runs.map((run) => (
          <Card key={run.id} agentId={agentId} runId={run.id} theme={theme} />
        ))}
      </ScrollView>
    </View>
  );
}

export function registerConversationPill(
  client: PluginClientContext,
  Card: ComponentType<ConversationPillCardProps>,
  model: ConversationPillModel,
): () => void {
  let disposed = false;

  const declarative = getDeclarativeComposerPillApi(client);
  if (declarative) {
    const { ComposerPill } = declarative;

    const DeclarativePopover = withFactoryStore(
      client,
      function FactoryConversationDeclarativePopover(props: ComposerPillPopoverProps) {
        if (disposed) return null;
        const agentId = normalizeId(props.agentId);
        return (
          <ConversationPopoverBody
            key={agentId ?? "none"}
            agentId={agentId}
            theme={props.theme}
            layout={props.layout}
            close={props.close}
            Card={Card}
            model={model}
          />
        );
      },
    );

    const DeclarativePillItem = withFactoryStore(
      client,
      function FactoryConversationPillItem(props: ComposerPillItemProps) {
        const feed = useFactoryFeed();
        if (disposed) return null;
        const agentId = normalizeId(props.agentId);
        if (!agentId || !isLiveFactoryFeed(feed)) {
          return null;
        }
        const state = resolveConversationState(feed.runs, agentId, model);
        if (!state) {
          return null;
        }
        return (
          <ComposerPill
            icon="Factory"
            label={state.summary}
            title={buildPillTitle(state.summary)}
            onPress={() => {
              if (!disposed) {
                props.openPopover(DeclarativePopover);
              }
            }}
          />
        );
      },
    );

    const removePillItem = declarative.addComposerPillItem({
      id: FACTORY_CONVERSATION_PILL_ID,
      title: "软件工厂",
      Component: DeclarativePillItem,
    });

    return () => {
      if (disposed) return;
      disposed = true;
      removePillItem();
    };
  }

  const LegacyPopover = withFactoryStore(
    client,
    function FactoryConversationLegacyPopover(props: PluginButtonContentProps) {
      if (disposed) return null;
      const agentId = props.context === "agent" ? normalizeId(props.agentId) : null;
      return (
        <ConversationPopoverBody
          key={agentId ?? "none"}
          agentId={agentId}
          theme={props.theme}
          layout={props.layout}
          close={props.close}
          Card={Card}
          model={model}
        />
      );
    },
  );

  const store = installationStore(client);
  const entries = new Map<string, ImperativePillEntry>();
  const liveAgents = new Map<string, string>();
  const usesAgentList = typeof client.paseo?.agents?.list === "function";

  let agentsConnected = !usesAgentList;

  let agentGeneration = 0;
  let agentFailures = 0;
  let agentRetryTimer: ReturnType<typeof setTimeout> | undefined;
  let agentAbort: AbortController | undefined;
  let detachAgentsListener: (() => void) | undefined;
  let releaseAgentsSubscription: (() => void) | undefined;

  function removePill(agentId: string): void {
    const entry = entries.get(agentId);
    if (!entry) return;
    entries.delete(agentId);
    try {
      entry.registration.remove();
    } catch {
    }
  }

  function clearAllPills(): void {
    for (const agentId of [...entries.keys()]) {
      removePill(agentId);
    }
  }

  function syncAgent(agentId: string, workspaceId: string, runs: readonly FactoryRun[]): void {
    if (disposed) return;
    const state = resolveConversationState(runs, agentId, model);
    if (!state) {
      removePill(agentId);
      return;
    }
    const title = buildPillTitle(state.summary);
    const existing = entries.get(agentId);
    if (existing && existing.workspaceId === workspaceId) {
      if (existing.summary !== state.summary) {
        existing.summary = state.summary;
        try {
          existing.registration.update({
            label: state.summary,
            title,
          });
        } catch {
        }
      }
      return;
    }
    if (existing) {
      removePill(agentId);
    }
    try {
      const registration = client.addComposerPill({
        id: FACTORY_CONVERSATION_PILL_ID,
        workspaceId,
        agentId,
        button: {
          title,
          label: state.summary,
          icon: "Factory",
          behavior: {
            kind: "popover",
            Content: LegacyPopover,
          },
        },
      });
      if (disposed) {
        try {
          registration.remove();
        } catch {
        }
        return;
      }
      entries.set(agentId, {
        workspaceId,
        summary: state.summary,
        registration,
      });
    } catch {
    }
  }

  function syncAll(): void {
    const feed = store.read();
    if (disposed || !agentsConnected || !isLiveFactoryFeed(feed)) {
      clearAllPills();
      return;
    }
    const runsByAgent = indexConversationRuns(feed.runs);
    const targets = usesAgentList ? liveAgents : resolveFallbackTargets(client, feed.runs);
    for (const [agentId, entry] of [...entries.entries()]) {
      if (!runsByAgent.has(agentId) || targets.get(agentId) !== entry.workspaceId) {
        removePill(agentId);
      }
    }
    for (const agentId of (usesAgentList ? runsByAgent : targets).keys()) {
      const workspaceId = targets.get(agentId);
      const runs = runsByAgent.get(agentId);
      if (workspaceId && runs) {
        syncAgent(agentId, workspaceId, runs);
      }
    }
  }

  function releaseAgents(): void {
    agentGeneration += 1;
    agentAbort?.abort();
    agentAbort = undefined;
    const detach = detachAgentsListener;
    detachAgentsListener = undefined;
    detach?.();
    const release = releaseAgentsSubscription;
    releaseAgentsSubscription = undefined;
    release?.();
    if (agentRetryTimer !== undefined) {
      clearTimeout(agentRetryTimer);
      agentRetryTimer = undefined;
    }
  }

  async function connectAgents(): Promise<void> {
    if (disposed || !usesAgentList) return;
    const token = ++agentGeneration;
    const controller = new AbortController();
    agentAbort = controller;

    const scheduleRetry = (): void => {
      if (disposed || agentGeneration !== token) return;
      releaseAgents();
      agentsConnected = false;
      liveAgents.clear();
      clearAllPills();
      const delay = Math.min(MAX_RETRY_DELAY_MS, BASE_RETRY_DELAY_MS * 2 ** agentFailures);
      agentFailures = Math.min(agentFailures + 1, 6);
      agentRetryTimer = setTimeout(() => {
        agentRetryTimer = undefined;
        void connectAgents();
      }, delay);
    };

    const applyEntries = (agentEntries: readonly AgentEntryLike[]): void => {
      if (disposed || agentGeneration !== token) return;
      liveAgents.clear();
      for (const entry of agentEntries) {
        const id = normalizeId(entry.agent?.id);
        const wsId = normalizeId(entry.agent?.workspaceId);
        if (id && wsId) {
          liveAgents.set(id, wsId);
        }
      }
      agentsConnected = true;
      agentFailures = 0;
      syncAll();
    };

    try {
      const result = await client.paseo.agents.list({
        subscribe: {},
        signal: controller.signal,
      });
      const subscription = result.subscription;
      const stopSubscription = () => {
        void Promise.resolve(subscription.release?.()).catch(() => {});
      };
      if (disposed || agentGeneration !== token) {
        stopSubscription();
        return;
      }
      releaseAgentsSubscription = stopSubscription;
      void subscription.ready?.catch(() => {
        scheduleRetry();
      });

      const unsubscribe = subscription.subscribe({
        error: () => {
          scheduleRetry();
        },
        snapshot: ({ entries: agentEntries }) => {
          applyEntries(agentEntries);
        },
        update: (message) => {
          if (disposed || agentGeneration !== token) return;
          if (message.type !== "agent_update") return;
          const update = message.payload;
          if (update.kind === "remove") {
            const id = normalizeId(update.agentId);
            if (id) {
              liveAgents.delete(id);
              removePill(id);
            }
            return;
          }
          const id = normalizeId(update.agent?.id);
          if (!id) return;
          const wsId = normalizeId(update.agent?.workspaceId);
          if (!wsId) {
            liveAgents.delete(id);
            removePill(id);
            return;
          }
          liveAgents.set(id, wsId);
          const feed = store.read();
          if (agentsConnected && isLiveFactoryFeed(feed)) {
            syncAgent(id, wsId, feed.runs);
          }
        },
      });

      if (disposed || agentGeneration !== token) {
        unsubscribe();
        stopSubscription();
        return;
      }
      detachAgentsListener = unsubscribe;

      if (!agentsConnected && Array.isArray(result.entries)) {
        applyEntries(result.entries);
      }
    } catch {
      scheduleRetry();
    }
  }

  const unsubscribeStore = store.subscribe(() => {
    syncAll();
  });
  syncAll();
  if (usesAgentList) {
    void connectAgents();
  }

  return () => {
    if (disposed) return;
    disposed = true;
    agentsConnected = false;
    liveAgents.clear();
    unsubscribeStore();
    releaseAgents();
    clearAllPills();
  };
}
