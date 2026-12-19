import { BOT_ID_METADATA_KEY, botsSettings } from "../../shared/bots";
import {
  botOnlyWorkspaceKeys,
  botOwnerIds,
  buildBotProjectDisplayNameIndex,
  buildBotWorkspaceLookup,
  isDedicatedBotProject,
  resolveBotProjectDisplayName,
  resolveWorkspaceBot,
} from "../bots/model";
import { BotsSection } from "../bots/sidebar-section";
import { useBots } from "../bots/store";
import { useBotsPreviewHost } from "../bots/layout-preview";
import { useFactoryFeed } from "../factory/store";
import { useSidebarPending } from "./use-pending";
import type { SidebarPendingSignal } from "../../shared/sidebar-pending";
import { Button, SearchField, SegmentedControl } from "../ui/primitives";
import { font, radius, space } from "../ui/tokens";
import type { PluginProjectSnapshot, PluginWorkspaceSnapshot, WorkspaceIndicator } from "@getpaseo/plugin";
import {
  useAgents,
  useHosts,
  usePaseo,
  useProjects,
  useSettings,
  useWorkspaces,
  type AgentRef,
  type Group,
  type GroupKey,
  type PluginClientContext,
  type PluginSidebarViewProps,
  type ProjectRef,
  type WorkspaceRef,
} from "@getpaseo/plugin/client";
import { Icon, ScrollView, useToast } from "@getpaseo/plugin/client/ui";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ActivityIndicator, Pressable, Text, View } from "react-native";
import type { SidebarGroupingMode } from "../../shared/sidebar-view";
import { SectionErrorBoundary } from "./error-boundary";
import {
  DEFAULT_RECENT_WORKSPACE_LIMIT,
  buildFactoryTaskWorkspaceKeys,
  buildSidebarProjection,
  classifySidebarEmptyState,
  collectFolderKeys,
  collectSurfacedBotTargets,
  countHiddenUnreadWorkspaces,
  countsForBotWorkspaceVisibility,
  comparePinnedWorkspaces,
  compareProjectsForMode,
  compareRecentWorkspaces,
  compareRunningWorkspaces,
  compareUnreadWorkspaces,
  compareWorkspacesByActivity,
  factoryStoreRunningWorkspaceKeys,
  isAgentUnread,
  isEffectivelyPinned,
  isFactoryAgentRunningForSidebar,
  isFactoryOnlyWorkspace,
  isOpenFactoryRunAgent,
  isOpenOrdinaryTopLevelAgent,
  isOrdinaryAgentRunningForSidebar,
  isWorkspaceFactoryTask,
  isWorkspaceIndicator,
  factoryPendingByWorkspace,
  isWorkspacePendingCandidate,
  isWorkspaceRunning,
  isWorkspaceUnread,
  matchesProjectQuery,
  matchesWorkspaceQuery,
  parseProjectGroup,
  partitionRunningWorkspaces,
  resolveEffectivePinnedAt,
  resolveEffectiveWorkspaceIndicator,
  setAllGroupsCollapsed,
  toggleCollapsedKey,
  tokenizeSearchQuery,
  type SidebarGroupEntry,
} from "./model";
import {
  DEFAULT_COYOTE_TIME_MS,
  createOptimisticWorkspaceController,
  type OptimisticWorkspaceState,
  type PendingArchiveEntry,
} from "./optimistic";
import {
  GroupHeaderRow,
  ProjectHeaderRow,
  WorkspaceItemRow,
  getProjectWorkspaceRailLeft,
  indicatorColor,
  type WorkspaceRowBotContext,
} from "./rows";
import { useSidebarDeviceState } from "./use-device-state";

function ArchiveUndoBanner({
  entries,
  theme,
  compact,
  onUndo,
  onCommitNow,
}: {
  entries: readonly PendingArchiveEntry<WorkspaceRef>[];
  theme: PluginSidebarViewProps["theme"];
  compact: boolean;
  onUndo: (key: string) => void;
  onCommitNow: (key: string) => void;
}) {
  const { colors } = theme;
  const graceEntries = entries.filter((entry) => entry.phase === "grace");
  const committingEntries = entries.filter((entry) => entry.phase === "committing");
  const [tickNow, setTickNow] = useState(() => Date.now());

  useEffect(() => {
    if (graceEntries.length === 0) {
      return;
    }
    setTickNow(Date.now());
    const timer = setInterval(() => {
      setTickNow(Date.now());
    }, 80);
    return () => {
      clearInterval(timer);
    };
  }, [graceEntries.length]);

  if (entries.length === 0) {
    return null;
  }

  return (
    <View style={{ paddingHorizontal: 8, paddingTop: 6, gap: 4 }}>
      {graceEntries.map((entry) => {
        const total = Math.max(1, entry.commitAtMs - entry.queuedAtMs);
        const remainingMs = Math.max(0, entry.commitAtMs - tickNow);
        const progressPct = Math.min(100, Math.max(0, (remainingMs / total) * 100));
        const remainingSec = Math.max(1, Math.ceil(remainingMs / 1000));

        return (
          <View
            key={entry.ref.key}
            style={{
              borderRadius: radius.medium,
              borderWidth: 1,
              borderColor: colors.border,
              backgroundColor: colors.surface1,
              overflow: "hidden",
            }}
          >
            <View
              style={{
                flexDirection: "row",
                alignItems: "center",
                paddingHorizontal: 9,
                paddingVertical: compact ? 8 : 6,
                gap: space.sm,
              }}
            >
              <Icon name="Archive" size={13} color={colors.foregroundMuted} />
              <Text
                numberOfLines={1}
                style={{
                  flex: 1,
                  minWidth: 0,
                  color: colors.foreground,
                  fontSize: font.small,
                  lineHeight: 16,
                }}
              >
                已归档「{entry.title}」
              </Text>
              <Text
                style={{
                  color: colors.foregroundMuted,
                  fontSize: font.small,
                  fontVariant: ["tabular-nums"],
                }}
              >
                {remainingSec}s
              </Text>
              <Button theme={theme} label="撤销" variant="primary" size="sm"
                accessibilityLabel={`撤销归档 ${entry.title}`} onPress={() => onUndo(entry.ref.key)} />
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={`立即归档 ${entry.title}`}
                onPress={() => onCommitNow(entry.ref.key)}
                hitSlop={4}
                style={({ pressed }) => ({
                  width: 32,
                  height: 32,
                  borderRadius: radius.medium,
                  alignItems: "center",
                  justifyContent: "center",
                  backgroundColor: pressed ? colors.surface2 : "transparent",
                })}
              >
                <Icon name="X" size={12} color={colors.foregroundMuted} />
              </Pressable>
            </View>
            <View
              style={{
                height: 2,
                backgroundColor: colors.surface2,
                width: "100%",
              }}
            >
              <View
                style={{
                  height: 2,
                  backgroundColor: colors.accent,
                  width: `${progressPct}%`,
                }}
              />
            </View>
          </View>
        );
      })}

      {committingEntries.map((entry) => (
        <View
          key={`committing:${entry.ref.key}`}
          style={{
            flexDirection: "row",
            alignItems: "center",
            paddingHorizontal: 9,
            paddingVertical: 6,
            gap: 8,
            borderRadius: radius.medium,
            borderWidth: 1,
            borderColor: colors.border,
            backgroundColor: colors.surface1,
          }}
        >
          <ActivityIndicator size="small" color={colors.accent} />
          <Text
            numberOfLines={1}
            style={{ flex: 1, color: colors.foregroundMuted, fontSize: font.small }}
          >
            正在归档「{entry.title}」…
          </Text>
        </View>
      ))}
    </View>
  );
}

export function GroupedSidebarView(view: PluginSidebarViewProps & Pick<
  PluginClientContext, "openScreen"
>) {
  const { theme, layout, active, navigation } = view;
  const { colors } = theme;
  const compact = layout.compact;

  const paseo = usePaseo();
  const toast = useToast();
  const device = useSidebarDeviceState();
  const bots = useBots();
  const botsPreviewHost = useBotsPreviewHost();
  const {
    runs,
    snapshot: factorySnapshot,
    connectionState: factoryConnectionState,
    error: factoryError,
  } = useFactoryFeed();
  const { hostId: pendingHostId, decisions, ignore } = useSidebarPending();
  const botSettings = useSettings(botsSettings);
  const {
    groupingMode,
    collapsedGroups,
    collapsedProjects,
    hideEmptyProjects,
    emptySectionExpanded,
    unreadSectionCollapsed,
    pendingSectionCollapsed,
    botsSectionCollapsed,
    runningSectionCollapsed,
    factoryTaskSectionCollapsed,
    factoryRunningSectionCollapsed,
    recentSectionCollapsed,
    showDiffStat,
  } = device.values;

  const [query, setQuery] = useState("");
  const [selectedHostId, setSelectedHostId] = useState<string | null>(null);
  const [optionsExpanded, setOptionsExpanded] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [optimistic, setOptimistic] = useState<OptimisticWorkspaceState<WorkspaceRef>>(() => ({
    pinOverrides: new Map(),
    pendingArchives: new Map(),
    hitstopKeys: new Set(),
  }));

  const paseoRef = useRef(paseo);
  paseoRef.current = paseo;
  const toastRef = useRef(toast);
  toastRef.current = toast;

  const optimisticControllerRef = useRef<ReturnType<
    typeof createOptimisticWorkspaceController<WorkspaceRef>
  > | null>(null);
  if (!optimisticControllerRef.current) {
    optimisticControllerRef.current = createOptimisticWorkspaceController<WorkspaceRef>({
      coyoteTimeMs: DEFAULT_COYOTE_TIME_MS,
      commitPin: async (ref, pinned) => {
        await paseoRef.current.workspaces.ref(ref).setPinned(pinned);
      },
      commitArchive: async (ref) => {
        try {
          const result = await paseoRef.current.workspaces.ref(ref).archive();
          if (result?.error) {
            console.error("[sidebar-view] archive returned error", {
              workspaceId: ref.id,
              hostId: ref.hostId,
              error: result.error,
            });
            return { error: result.error };
          }
          if (result && "canceled" in result && result.canceled) {
            console.warn("[sidebar-view] archive canceled", {
              workspaceId: ref.id,
              hostId: ref.hostId,
            });
            return { error: "归档已取消" };
          }
          if (result && "archivedAt" in result && !result.archivedAt) {
            console.warn("[sidebar-view] archive returned without archivedAt", {
              workspaceId: ref.id,
              hostId: ref.hostId,
            });
            return { error: "服务端未确认归档完成" };
          }
          setActionError(null);
          return { error: null };
        } catch (error) {
          console.error("[sidebar-view] archive threw", {
            workspaceId: ref.id,
            hostId: ref.hostId,
            error: error instanceof Error ? error.message : String(error),
          });
          throw error;
        }
      },
      onChange: (nextState) => {
        setOptimistic(nextState);
      },
      onNotice: (message, variant) => {
        if (variant === "error") {
          setActionError(message);
          try {
            toastRef.current.error(message);
          } catch {}
        } else {
          try {
            toastRef.current.show(message, { variant: "info" });
          } catch {}
        }
      },
    });
  }

  useEffect(() => {
    const controller = optimisticControllerRef.current;
    controller?.revive();
    return () => {
      controller?.dispose();
    };
  }, []);

  const handleTogglePin = useCallback((ref: WorkspaceRef, currentPinned: boolean) => {
    optimisticControllerRef.current?.togglePin(ref, currentPinned);
  }, []);

  const handleRequestArchive = useCallback((ref: WorkspaceRef, title: string) => {
    optimisticControllerRef.current?.queueArchive(ref, title);
  }, []);

  const handleUndoArchive = useCallback((key: string) => {
    optimisticControllerRef.current?.undoArchive(key);
  }, []);

  const handleCommitArchiveNow = useCallback((key: string) => {
    optimisticControllerRef.current?.commitArchiveNow(key);
  }, []);

  const hosts = useHosts();
  const factoryTaskWorkspaceKeys = useMemo(
    () => buildFactoryTaskWorkspaceKeys(factorySnapshot, factoryConnectionState, factoryError, hosts),
    [factorySnapshot, factoryConnectionState, factoryError, hosts],
  );
  const hostLabelsById = useMemo(() => {
    const map = new Map<string, string>();
    for (const host of hosts) {
      map.set(host.serverId, host.label);
    }
    return map;
  }, [hosts]);

  const showHostPicker = hosts.length > 1;
  const hostFilter = useMemo(
    () =>
      selectedHostId && hosts.some((host) => host.serverId === selectedHostId)
        ? [selectedHostId]
        : undefined,
    [selectedHostId, hosts],
  );
  const showHostBadges = showHostPicker && !hostFilter;

  const searchTerms = useMemo(() => tokenizeSearchQuery(query), [query]);
  const isSearching = searchTerms.length > 0;

  const { pinOverrides, pendingArchives, hitstopKeys } = optimistic;
  const needsOptimisticReconcile = pinOverrides.size > 0 || pendingArchives.size > 0;

  const hideBotThreads = device.values.hideBotThreads;
  const botAgentIds = useMemo(() => botOwnerIds(bots.bots), [bots.bots]);
  const botLookup = useMemo(
    () => buildBotWorkspaceLookup(bots.bots, bots.hostId),
    [bots.bots, bots.hostId],
  );
  const surfacedBotTargets = useMemo(
    () =>
      collectSurfacedBotTargets({
        bots: bots.bots,
        hostId: bots.hostId,
        collapsed: botsSectionCollapsed,
        hasError: Boolean(bots.error),
      }),
    [bots.bots, bots.hostId, botsSectionCollapsed, bots.error],
  );
  const ownedByBot = (agent: { id: string; hostId: string }) =>
    hideBotThreads && agent.hostId === bots.hostId && botAgentIds.has(agent.id);
  const withBotWorkspaceSearchMeta = <
    T extends Pick<PluginWorkspaceSnapshot, "ref" | "hostId" | "metadata" | "projectDisplayName">,
  >(ws: T): T => {
    const bot = resolveWorkspaceBot(ws, botLookup, bots.hostId);
    if (!bot) return ws;
    return {
      ...ws,
      projectDisplayName: `${bot.name} ${ws.projectDisplayName}`,
    };
  };

  const sidebarAgentGroups = useAgents({
    groupBy: (agent) => {
      const keys: string[] = [];
      const wsKey = agent.workspace.key;
      const matchesHost = !hostFilter || hostFilter.includes(agent.hostId);
      if (bots.hostId && agent.hostId === bots.hostId) {
        keys.push("bot-host");
      }
      if (isAgentUnread(agent)) {
        if (matchesHost) {
          keys.push(`unread:${wsKey}`);
        } else {
          keys.push(`other-unread:${wsKey}`);
          if (!(bots.hostId && agent.hostId === bots.hostId && surfacedBotTargets.agentIds.has(agent.id))) {
            keys.push(`other-unread-non-bot:${wsKey}`);
          }
        }
      }
      if (isOpenFactoryRunAgent(agent)) {
        keys.push(matchesHost ? `factory:${wsKey}` : `other-factory:${wsKey}`);
      }
      if (matchesHost) {
        if (hideBotThreads && countsForBotWorkspaceVisibility(agent)) {
          keys.push(ownedByBot(agent) ? `bot-thread:${wsKey}` : `non-bot-thread:${wsKey}`);
        }
        if (isOrdinaryAgentRunningForSidebar(agent)) {
          keys.push(`ordinary-running:${wsKey}`);
        }
        if (isFactoryAgentRunningForSidebar(agent)) {
          keys.push(`factory-running:${wsKey}`);
        }
        if (isOpenOrdinaryTopLevelAgent(agent)) {
          keys.push(`ordinary:${wsKey}`);
        }
      }
      return keys;
    },
  });

  const {
    botHostAgents,
    botThreadKeys,
    nonBotWorkspaceKeys,
    unreadAgentWorkspaceKeys,
    otherHostUnreadAgentWorkspaceKeys,
    otherHostUnreadNonBotAgentWorkspaceKeys,
    ordinaryRunningAgentWorkspaceKeys,
    factoryRunningAgentGroupKeys,
    factoryAgentGroupKeys,
    otherHostFactoryAgentGroupKeys,
    ordinaryAgentWorkspaceKeys,
    ordinaryAgentKeys,
  } = useMemo(() => {
    let resolvedBotHostAgents: readonly AgentRef[] = [];
    const botThreads: string[] = [];
    const nonBotKeys = new Set<string>();
    const unreadKeys = new Set<string>();
    const otherUnreadKeys = new Set<string>();
    const otherUnreadNonBotKeys = new Set<string>();
    const ordinaryRunningKeys = new Set<string>();
    const factoryRunningKeys: string[] = [];
    const factoryKeys: string[] = [];
    const otherFactoryKeys = new Set<string>();
    const ordinaryWorkspaceKeys = new Set<string>();
    const ordinaryKeys = new Set<string>();

    for (const group of sidebarAgentGroups) {
      const { key } = group;
      if (key === "bot-host") {
        resolvedBotHostAgents = group.items;
      } else if (key.startsWith("bot-thread:")) {
        botThreads.push(key.slice("bot-thread:".length));
      } else if (key.startsWith("non-bot-thread:")) {
        nonBotKeys.add(key.slice("non-bot-thread:".length));
      } else if (key.startsWith("unread:")) {
        unreadKeys.add(key.slice("unread:".length));
      } else if (key.startsWith("other-unread:")) {
        otherUnreadKeys.add(key.slice("other-unread:".length));
      } else if (key.startsWith("other-unread-non-bot:")) {
        otherUnreadNonBotKeys.add(key.slice("other-unread-non-bot:".length));
      } else if (key.startsWith("ordinary-running:")) {
        ordinaryRunningKeys.add(key.slice("ordinary-running:".length));
      } else if (key.startsWith("factory-running:")) {
        factoryRunningKeys.push(key.slice("factory-running:".length));
      } else if (key.startsWith("factory:")) {
        factoryKeys.push(key.slice("factory:".length));
      } else if (key.startsWith("other-factory:")) {
        otherFactoryKeys.add(key.slice("other-factory:".length));
      } else if (key.startsWith("ordinary:")) {
        ordinaryWorkspaceKeys.add(key.slice("ordinary:".length));
        for (const ref of group.items) {
          ordinaryKeys.add(ref.key);
        }
      }
    }

    return {
      botHostAgents: resolvedBotHostAgents,
      botThreadKeys: botThreads,
      nonBotWorkspaceKeys: nonBotKeys,
      unreadAgentWorkspaceKeys: unreadKeys,
      otherHostUnreadAgentWorkspaceKeys: otherUnreadKeys,
      otherHostUnreadNonBotAgentWorkspaceKeys: otherUnreadNonBotKeys,
      ordinaryRunningAgentWorkspaceKeys: ordinaryRunningKeys,
      factoryRunningAgentGroupKeys: factoryRunningKeys,
      factoryAgentGroupKeys: factoryKeys,
      otherHostFactoryAgentGroupKeys: otherFactoryKeys,
      ordinaryAgentWorkspaceKeys: ordinaryWorkspaceKeys,
      ordinaryAgentKeys: ordinaryKeys,
    };
  }, [sidebarAgentGroups]);

  const hiddenBotWorkspaces = useMemo(
    () => botOnlyWorkspaceKeys(botThreadKeys, Array.from(nonBotWorkspaceKeys)),
    [botThreadKeys, nonBotWorkspaceKeys],
  );
  const isHiddenBotWorkspace = (ws: {
    ref: { key: string };
    hostId: string;
    metadata?: Readonly<Record<string, unknown>> | null;
  }) => {
    if (!hideBotThreads || ws.hostId !== bots.hostId) return false;
    if (hiddenBotWorkspaces.has(ws.ref.key)) return true;
    const owner = ws.metadata && Object.hasOwn(ws.metadata, BOT_ID_METADATA_KEY)
      ? ws.metadata[BOT_ID_METADATA_KEY]
      : null;
    return typeof owner === "string" && owner.trim().length > 0 && !nonBotWorkspaceKeys.has(ws.ref.key);
  };

  const factoryStoreRunningKeys = useMemo(
    () => factoryStoreRunningWorkspaceKeys(factorySnapshot, factoryConnectionState === "connected"),
    [factorySnapshot, factoryConnectionState],
  );
  const factoryRunningAgentWorkspaceKeys = useMemo(
    () => new Set([...factoryStoreRunningKeys, ...factoryRunningAgentGroupKeys]),
    [factoryStoreRunningKeys, factoryRunningAgentGroupKeys],
  );

  const runningAgentWorkspaceKeys = useMemo(
    () => new Set([...ordinaryRunningAgentWorkspaceKeys, ...factoryRunningAgentWorkspaceKeys]),
    [ordinaryRunningAgentWorkspaceKeys, factoryRunningAgentWorkspaceKeys],
  );

  const factoryAgentWorkspaceKeys = useMemo(
    () => new Set([...factoryStoreRunningKeys, ...factoryAgentGroupKeys]),
    [factoryStoreRunningKeys, factoryAgentGroupKeys],
  );
  const otherHostFactoryAgentWorkspaceKeys = useMemo(
    () => new Set([...factoryStoreRunningKeys, ...otherHostFactoryAgentGroupKeys]),
    [factoryStoreRunningKeys, otherHostFactoryAgentGroupKeys],
  );

  const unreadWorkspaceGroups = useWorkspaces({
    where: (ws) => {
      if (pendingArchives.has(ws.ref.key)) return false;
      const matchesHost = !hostFilter || hostFilter.includes(ws.hostId);
      if (matchesHost) {
        return (
          isWorkspaceUnread(ws, unreadAgentWorkspaceKeys, factoryAgentWorkspaceKeys) &&
          (!isSearching ||
            matchesWorkspaceQuery(
              withBotWorkspaceSearchMeta(ws),
              searchTerms,
              runningAgentWorkspaceKeys.has(ws.ref.key),
            ))
        );
      }
      return isWorkspaceUnread(
        ws,
        otherHostUnreadAgentWorkspaceKeys,
        otherHostFactoryAgentWorkspaceKeys,
      );
    },
    orderBy: compareUnreadWorkspaces,
    groupBy: (ws) => {
      const matchesHost = !hostFilter || hostFilter.includes(ws.hostId);
      return matchesHost ? "visible" : "other-host";
    },
  });

  const { unreadWorkspaces, unreadWorkspaceKeys, otherHostUnreadWorkspaceKeys } = useMemo(() => {
    let visible: readonly WorkspaceRef[] = [];
    const otherHostKeys = new Set<string>();
    for (const group of unreadWorkspaceGroups) {
      if (group.key === "visible") {
        visible = group.items;
      } else if (group.key === "other-host") {
        for (const ref of group.items) {
          otherHostKeys.add(ref.key);
        }
      }
    }
    return {
      unreadWorkspaces: visible,
      unreadWorkspaceKeys: new Set(visible.map((ref) => ref.key)),
      otherHostUnreadWorkspaceKeys: otherHostKeys,
    };
  }, [unreadWorkspaceGroups]);

  const runningWorkspaces = useWorkspaces({
    hosts: hostFilter,
    where: (ws) =>
      !pendingArchives.has(ws.ref.key) &&
      !isWorkspaceUnread(ws, unreadAgentWorkspaceKeys, factoryAgentWorkspaceKeys) &&
      isWorkspaceRunning(
        ws,
        runningAgentWorkspaceKeys,
        unreadWorkspaceKeys,
        factoryAgentWorkspaceKeys,
      ) &&
      (!isSearching ||
        matchesWorkspaceQuery(withBotWorkspaceSearchMeta(ws), searchTerms, runningAgentWorkspaceKeys.has(ws.ref.key))),
    orderBy: compareRunningWorkspaces,
  });

  const runningWorkspaceKeys = useMemo(
    () => new Set(runningWorkspaces.map((ref) => ref.key)),
    [runningWorkspaces],
  );

  const { standard: standardRunningWorkspaces, factory: factoryRunningCandidates } = useMemo(
    () =>
      partitionRunningWorkspaces(
        runningWorkspaces,
        factoryRunningAgentWorkspaceKeys,
        ordinaryRunningAgentWorkspaceKeys,
      ),
    [runningWorkspaces, factoryRunningAgentWorkspaceKeys, ordinaryRunningAgentWorkspaceKeys],
  );

  const standardRunningWorkspaceKeys = useMemo(
    () => new Set(standardRunningWorkspaces.map((ref) => ref.key)),
    [standardRunningWorkspaces],
  );

  const factoryPending = useMemo(() => factoryPendingByWorkspace(runs), [runs]);
  const pendingSignals = useMemo(() => {
    const signals = new Map<string, SidebarPendingSignal>();
    for (const decision of decisions) {
      if (!pendingHostId || !ordinaryAgentKeys.has(JSON.stringify([pendingHostId, decision.agentId]))) continue;
      const key = JSON.stringify([pendingHostId, decision.workspaceId]);
      if (!signals.has(key)) signals.set(key, decision);
    }
    const factoryHostId =
      factorySnapshot?.hostId ??
      pendingHostId ??
      bots.hostId ??
      (hosts.length === 1 ? hosts[0]?.serverId ?? null : null);
    if (factoryHostId) {
      for (const [workspaceId, signal] of factoryPending) {
        signals.set(JSON.stringify([factoryHostId, workspaceId]), signal);
      }
    }
    return signals;
  }, [ordinaryAgentKeys, decisions, pendingHostId, factoryPending, factorySnapshot?.hostId, bots.hostId, hosts]);

  const recentOrderedGroups = useWorkspaces({
    hosts: hostFilter,
    where: (ws) => !ws.background && !pendingArchives.has(ws.ref.key),
    orderBy: compareRecentWorkspaces,
    groupBy: (ws) => {
      const buckets: string[] = [];
      const isPending =
        pendingSignals.has(ws.ref.key) &&
        !ws.archivingAt &&
        isWorkspacePendingCandidate(
          ws,
          unreadAgentWorkspaceKeys,
          runningAgentWorkspaceKeys,
          factoryAgentWorkspaceKeys,
          ordinaryAgentWorkspaceKeys,
        );
      if (isPending) {
        buckets.push("pending-all");
        if (
          !isSearching ||
          matchesWorkspaceQuery(
            withBotWorkspaceSearchMeta(ws),
            searchTerms,
            false,
            pendingSignals.get(ws.ref.key),
          )
        ) {
          buckets.push("pending");
        }
      }
      const isFactoryTask =
        !isPending &&
        isWorkspaceFactoryTask(
          ws,
          factoryTaskWorkspaceKeys,
          unreadWorkspaceKeys,
          standardRunningWorkspaceKeys,
        ) &&
        (!isSearching ||
          matchesWorkspaceQuery(
            withBotWorkspaceSearchMeta(ws),
            searchTerms,
            runningAgentWorkspaceKeys.has(ws.ref.key),
          ));
      if (isFactoryTask) {
        buckets.push("factory-task");
      }
      if (
        !isPending &&
        !isFactoryTask &&
        !unreadWorkspaceKeys.has(ws.ref.key) &&
        !runningWorkspaceKeys.has(ws.ref.key) &&
        !isFactoryOnlyWorkspace(ws, factoryAgentWorkspaceKeys, ordinaryAgentWorkspaceKeys) &&
        !isEffectivelyPinned(ws.ref.key, ws.pinnedAt, pinOverrides) &&
        (!isSearching || matchesWorkspaceQuery(withBotWorkspaceSearchMeta(ws), searchTerms))
      ) {
        buckets.push("recent");
      }
      return buckets;
    },
  });

  const { pendingWorkspaces, pendingKeys, factoryTaskWorkspaces, recentWorkspaces } = useMemo(() => {
    let pending: readonly WorkspaceRef[] = [];
    const pendingAllKeys = new Set<string>();
    let factoryTasks: readonly WorkspaceRef[] = [];
    let recentCandidates: readonly WorkspaceRef[] = [];
    for (const group of recentOrderedGroups) {
      if (group.key === "pending") {
        pending = group.items;
      } else if (group.key === "pending-all") {
        for (const ref of group.items) {
          pendingAllKeys.add(ref.key);
        }
      } else if (group.key === "factory-task") {
        factoryTasks = group.items;
      } else if (group.key === "recent") {
        recentCandidates = group.items;
      }
    }
    return {
      pendingWorkspaces: pending,
      pendingKeys: pendingAllKeys,
      factoryTaskWorkspaces: factoryTasks,
      recentWorkspaces: recentCandidates.slice(0, DEFAULT_RECENT_WORKSPACE_LIMIT),
    };
  }, [recentOrderedGroups]);

  const hiddenUnreadCount = useMemo(() => {
    if (otherHostUnreadWorkspaceKeys.size === 0) {
      return 0;
    }
    const allUnreadWorkspaceKeys = new Set([
      ...unreadWorkspaceKeys,
      ...otherHostUnreadWorkspaceKeys,
    ]);
    return countHiddenUnreadWorkspaces({
      allUnreadWorkspaceKeys,
      visibleUnreadWorkspaceKeys: unreadWorkspaceKeys,
      surfacedPendingWorkspaceKeys: pendingKeys,
      surfacedBotWorkspaceKeys: surfacedBotTargets.workspaceKeys,
      unreadNonBotAgentWorkspaceKeys: otherHostUnreadNonBotAgentWorkspaceKeys,
    });
  }, [
    unreadWorkspaceKeys,
    otherHostUnreadWorkspaceKeys,
    pendingKeys,
    surfacedBotTargets.workspaceKeys,
    otherHostUnreadNonBotAgentWorkspaceKeys,
  ]);

  const visibleFactoryTaskWorkspaceKeys = useMemo(
    () => new Set(factoryTaskWorkspaces.map((ref) => ref.key)),
    [factoryTaskWorkspaces],
  );
  const factoryRunningWorkspaces = useMemo(
    () => factoryRunningCandidates.filter((ref) => !visibleFactoryTaskWorkspaceKeys.has(ref.key)),
    [factoryRunningCandidates, visibleFactoryTaskWorkspaceKeys],
  );

  const pinnedAndLiveWorkspaceGroups = useWorkspaces({
    where: (ws) => {
      if (ws.background) return false;
      if (needsOptimisticReconcile) return true;
      const matchesHost = !hostFilter || hostFilter.includes(ws.hostId);
      return (
        matchesHost &&
        !pendingArchives.has(ws.ref.key) &&
        isEffectivelyPinned(ws.ref.key, ws.pinnedAt, pinOverrides)
      );
    },
    orderBy: (left, right) =>
      comparePinnedWorkspaces(
        {
          ...left,
          indicator: resolveEffectiveWorkspaceIndicator(
            left.indicator,
            runningAgentWorkspaceKeys.has(left.ref.key),
          ),
          pinnedAt: resolveEffectivePinnedAt(left.ref.key, left.pinnedAt, pinOverrides),
        },
        {
          ...right,
          indicator: resolveEffectiveWorkspaceIndicator(
            right.indicator,
            runningAgentWorkspaceKeys.has(right.ref.key),
          ),
          pinnedAt: resolveEffectivePinnedAt(right.ref.key, right.pinnedAt, pinOverrides),
        },
      ),
    groupBy: (ws) => {
      const keys: GroupKey[] = [];
      if (needsOptimisticReconcile) {
        keys.push({ key: `live:${ws.ref.key}`, title: ws.pinnedAt ?? "" });
      }
      const matchesHost = !hostFilter || hostFilter.includes(ws.hostId);
      if (
        matchesHost &&
        !pendingArchives.has(ws.ref.key) &&
        isEffectivelyPinned(ws.ref.key, ws.pinnedAt, pinOverrides)
      ) {
        if (!isHiddenBotWorkspace(ws)) {
          keys.push(`proj:${ws.project.key}`);
        }
        if (
          !isFactoryOnlyWorkspace(ws, factoryAgentWorkspaceKeys, ordinaryAgentWorkspaceKeys) &&
          (!isSearching ||
            matchesWorkspaceQuery(
              withBotWorkspaceSearchMeta(ws),
              searchTerms,
              runningAgentWorkspaceKeys.has(ws.ref.key),
            ))
        ) {
          keys.push("pinned");
        }
      }
      return keys;
    },
  });

  useEffect(() => {
    if (pinOverrides.size === 0 && pendingArchives.size === 0) {
      return;
    }
    const liveMap = new Map<string, { readonly pinnedAt: string | null }>();
    for (const group of pinnedAndLiveWorkspaceGroups) {
      if (group.key.startsWith("live:")) {
        liveMap.set(group.key.slice("live:".length), { pinnedAt: group.title || null });
      }
    }
    optimisticControllerRef.current?.reconcile(liveMap);
  }, [pinnedAndLiveWorkspaceGroups, pinOverrides.size, pendingArchives.size]);

  const { pinnedWorkspaces, pinnedCountByProject, effectivePinnedKeys } = useMemo(() => {
    let pinnedList: readonly WorkspaceRef[] = [];
    const counts = new Map<string, number>();
    const pinnedSet = new Set<string>();
    for (const group of pinnedAndLiveWorkspaceGroups) {
      if (group.key === "pinned") {
        pinnedList = group.items;
        for (const ref of group.items) {
          pinnedSet.add(ref.key);
        }
      } else if (group.key.startsWith("proj:")) {
        counts.set(group.key.slice("proj:".length), group.items.length);
        for (const ref of group.items) {
          pinnedSet.add(ref.key);
        }
      }
    }
    return {
      pinnedWorkspaces: pinnedList,
      pinnedCountByProject: counts,
      effectivePinnedKeys: pinnedSet,
    };
  }, [pinnedAndLiveWorkspaceGroups]);

  const unpinnedProjectWorkspaceGroups = useWorkspaces({
    hosts: hostFilter,
    where: (ws) =>
      !ws.background &&
      !isHiddenBotWorkspace(ws) &&
      !pendingArchives.has(ws.ref.key) &&
      !isEffectivelyPinned(ws.ref.key, ws.pinnedAt, pinOverrides),
    orderBy: (left, right) =>
      compareWorkspacesByActivity(
        {
          ...left,
          indicator: resolveEffectiveWorkspaceIndicator(
            left.indicator,
            runningAgentWorkspaceKeys.has(left.ref.key),
          ),
        },
        {
          ...right,
          indicator: resolveEffectiveWorkspaceIndicator(
            right.indicator,
            runningAgentWorkspaceKeys.has(right.ref.key),
          ),
        },
      ),
    groupBy: (ws) => {
      const hasRunning = runningAgentWorkspaceKeys.has(ws.ref.key);
      const effectiveIndicator = resolveEffectiveWorkspaceIndicator(ws.indicator, hasRunning);
      const allKey: GroupKey = {
        key: `all:${ws.project.key}`,
        title: effectiveIndicator !== "done" ? effectiveIndicator : undefined,
      };
      if (isSearching && matchesWorkspaceQuery(ws, searchTerms, hasRunning)) {
        return [allKey, `match:${ws.project.key}`];
      }
      return allKey;
    },
  });

  const { allUnpinnedByProject, matchedUnpinnedByProject, indicatorByProject } = useMemo(() => {
    const allMap = new Map<string, readonly WorkspaceRef[]>();
    const matchMap = new Map<string, readonly WorkspaceRef[]>();
    const indicatorMap = new Map<string, WorkspaceIndicator>();
    for (const group of unpinnedProjectWorkspaceGroups) {
      if (group.key.startsWith("all:")) {
        const projectKey = group.key.slice("all:".length);
        allMap.set(projectKey, group.items);
        if (isWorkspaceIndicator(group.title)) {
          indicatorMap.set(projectKey, group.title);
        }
      } else if (group.key.startsWith("match:")) {
        matchMap.set(group.key.slice("match:".length), group.items);
      }
    }
    return {
      allUnpinnedByProject: allMap,
      matchedUnpinnedByProject: matchMap,
      indicatorByProject: indicatorMap,
    };
  }, [unpinnedProjectWorkspaceGroups]);

  const projectsWithVisibleWorkspaces = useMemo(() => {
    const set = new Set<string>();
    for (const [projectKey, items] of allUnpinnedByProject) {
      if (items.length > 0) {
        set.add(projectKey);
      }
    }
    for (const [projectKey, count] of pinnedCountByProject) {
      if (count > 0) {
        set.add(projectKey);
      }
    }
    return set;
  }, [allUnpinnedByProject, pinnedCountByProject]);

  const botWorkspaceRoot = botSettings.status === "ready" ? botSettings.values.workspaceRoot : null;
  const botProjectIndex = useMemo(
    () => buildBotProjectDisplayNameIndex(bots.bots, botWorkspaceRoot),
    [bots.bots, botWorkspaceRoot],
  );
  const withBotProjectDisplayName = (
    project: Pick<PluginProjectSnapshot, "hostId" | "displayName" | "rootPath">,
  ) => {
    const displayName = resolveBotProjectDisplayName(project, botProjectIndex, bots.hostId);
    return displayName === project.displayName ? project : { ...project, displayName };
  };
  const isHiddenBotProject = (
    project: Pick<PluginProjectSnapshot, "ref" | "hostId" | "displayName" | "rootPath">,
  ) =>
    hideBotThreads &&
    isDedicatedBotProject(project, botProjectIndex, bots.hostId) &&
    !projectsWithVisibleWorkspaces.has(project.ref.key);

  const hasBotProjectLabels = Boolean(bots.hostId && botProjectIndex.labelsById.size > 0);
  const consolidatedProjectGroups = useProjects({
    where: (project) => {
      const matchesHost = !hostFilter || hostFilter.includes(project.hostId);
      if (matchesHost && !isHiddenBotProject(project)) {
        return true;
      }
      return (
        hasBotProjectLabels &&
        project.hostId === bots.hostId &&
        resolveBotProjectDisplayName(project, botProjectIndex, bots.hostId) !== project.displayName
      );
    },
    orderBy: (left, right) =>
      compareProjectsForMode(
        withBotProjectDisplayName(left),
        withBotProjectDisplayName(right),
        groupingMode,
      ),
    groupBy: (project) => {
      const resolved = withBotProjectDisplayName(project);
      const keys: GroupKey[] = [];
      const matchesHost = !hostFilter || hostFilter.includes(project.hostId);
      if (matchesHost && !isHiddenBotProject(project)) {
        const info = parseProjectGroup(resolved, groupingMode);
        keys.push({ key: info.groupKey, title: info.groupTitle });
        if (isSearching && matchesProjectQuery(resolved, groupingMode, searchTerms)) {
          keys.push("__matched__");
        }
      }
      if (
        hasBotProjectLabels &&
        project.hostId === bots.hostId &&
        resolved.displayName !== project.displayName
      ) {
        keys.push({ key: `__botname__:${project.ref.key}`, title: resolved.displayName });
      }
      return keys;
    },
  });

  const { projectGroups, matchedProjectKeys, projectDisplayNameByKey } = useMemo(() => {
    const groups: Group<ProjectRef>[] = [];
    const matched = new Set<string>();
    const displayNames = new Map<string, string>();
    for (const group of consolidatedProjectGroups) {
      if (group.key === "__matched__") {
        for (const ref of group.items) {
          matched.add(ref.key);
        }
      } else if (group.key.startsWith("__botname__:")) {
        if (group.title) {
          displayNames.set(group.key.slice("__botname__:".length), group.title);
        }
      } else {
        groups.push(group);
      }
    }
    return {
      projectGroups: groups,
      matchedProjectKeys: matched,
      projectDisplayNameByKey: displayNames,
    };
  }, [consolidatedProjectGroups]);

  const botRowContext = useMemo<WorkspaceRowBotContext>(
    () => ({
      resolveBot: (ws) => resolveWorkspaceBot(ws, botLookup, bots.hostId),
      projectDisplayNameByKey,
    }),
    [botLookup, bots.hostId, projectDisplayNameByKey],
  );

  const projection = useMemo(
    () =>
      buildSidebarProjection({
        groupingMode,
        projectGroups,
        allUnpinnedByProject,
        matchedUnpinnedByProject,
        pinnedCountByProject,
        indicatorByProject,
        matchedProjectKeys,
        activeWorkspaceKey: active.workspace?.key ?? null,
        isSearching,
        hideEmptyProjects,
      }),
    [
      groupingMode,
      projectGroups,
      allUnpinnedByProject,
      matchedUnpinnedByProject,
      pinnedCountByProject,
      indicatorByProject,
      matchedProjectKeys,
      active.workspace?.key,
      isSearching,
      hideEmptyProjects,
    ],
  );

  const collapsedGroupSet = useMemo(() => new Set(collapsedGroups), [collapsedGroups]);
  const collapsedProjectSet = useMemo(() => new Set(collapsedProjects), [collapsedProjects]);

  const visibleGroupKeys = useMemo(() => {
    const mainKeys = collectFolderKeys(projection.mainGroups);
    if (!isSearching && hideEmptyProjects && emptySectionExpanded && projection.emptyGroups.length > 0) {
      return [
        ...mainKeys,
        ...collectFolderKeys(projection.emptyGroups).map((key) => `empty:${key}`),
      ];
    }
    return mainKeys;
  }, [projection.mainGroups, projection.emptyGroups, isSearching, hideEmptyProjects, emptySectionExpanded]);
  const allVisibleGroupsCollapsed =
    visibleGroupKeys.length > 0 && visibleGroupKeys.every((key) => collapsedGroupSet.has(key));

  const hasNonDefaultOptions =
    groupingMode !== "prefix" || !hideEmptyProjects || !showDiffStat || !hideBotThreads || pendingSectionCollapsed || selectedHostId !== null;

  const setGroupingMode = useCallback(
    (nextMode: SidebarGroupingMode) => {
      if (nextMode === groupingMode) {
        return;
      }
      device.update((current) => ({ ...current, groupingMode: nextMode }));
    },
    [device, groupingMode],
  );

  const toggleHideEmptyProjects = useCallback(() => {
    device.update((current) => ({
      ...current,
      hideEmptyProjects: !current.hideEmptyProjects,
    }));
  }, [device]);

  const toggleShowDiffStat = useCallback(() => {
    device.update((current) => ({
      ...current,
      showDiffStat: !current.showDiffStat,
    }));
  }, [device]);

  const toggleHideBotThreads = useCallback(() => {
    device.update((current) => ({
      ...current,
      hideBotThreads: !current.hideBotThreads,
    }));
  }, [device]);

  const toggleEmptySection = useCallback(() => {
    device.update((current) => ({
      ...current,
      emptySectionExpanded: !current.emptySectionExpanded,
    }));
  }, [device]);

  const toggleUnreadSection = useCallback(() => {
    device.update((current) => ({
      ...current,
      unreadSectionCollapsed: !current.unreadSectionCollapsed,
    }));
  }, [device]);

  const togglePendingSection = useCallback(() => {
    void device.update((current) => ({
      ...current,
      pendingSectionCollapsed: !current.pendingSectionCollapsed,
    }));
  }, [device]);

  const ignorePendingDecision = useCallback(async (decision: Parameters<typeof ignore>[0]) => {
    try {
      await ignore(decision);
    } catch {
      toastRef.current.error("无法忽略待决策，请重试");
    }
  }, [ignore]);

  const toggleBotsSection = useCallback(() => {
    device.update((current) => ({
      ...current,
      botsSectionCollapsed: !current.botsSectionCollapsed,
    }));
  }, [device]);
  const toggleRunningSection = useCallback(() => {
    device.update((current) => ({
      ...current,
      runningSectionCollapsed: !current.runningSectionCollapsed,
    }));
  }, [device]);

  const toggleFactoryTaskSection = useCallback(() => {
    device.update((current) => ({
      ...current,
      factoryTaskSectionCollapsed: !current.factoryTaskSectionCollapsed,
    }));
  }, [device]);

  const toggleFactoryRunningSection = useCallback(() => {
    device.update((current) => ({
      ...current,
      factoryRunningSectionCollapsed: !current.factoryRunningSectionCollapsed,
    }));
  }, [device]);

  const toggleRecentSection = useCallback(() => {
    device.update((current) => ({
      ...current,
      recentSectionCollapsed: !current.recentSectionCollapsed,
    }));
  }, [device]);

  const toggleGroup = useCallback(
    (groupKey: string) => {
      device.update((current) => ({
        ...current,
        collapsedGroups: toggleCollapsedKey(current.collapsedGroups, groupKey),
      }));
    },
    [device],
  );

  const toggleProject = useCallback(
    (projectKey: string) => {
      device.update((current) => ({
        ...current,
        collapsedProjects: toggleCollapsedKey(current.collapsedProjects, projectKey),
      }));
    },
    [device],
  );

  const toggleAllGroups = useCallback(() => {
    if (visibleGroupKeys.length === 0) {
      return;
    }
    const nextCollapse = !allVisibleGroupsCollapsed;
    device.update((current) => setAllGroupsCollapsed(current, visibleGroupKeys, nextCollapse));
  }, [device, visibleGroupKeys, allVisibleGroupsCollapsed]);

  const clearQuery = useCallback(() => {
    setQuery("");
  }, []);

  const emptyStateKind = classifySidebarEmptyState({
    hosts,
    unreadCount: unreadWorkspaces.length,
    pendingCount: pendingWorkspaces.length,
    runningCount: standardRunningWorkspaces.length + factoryRunningWorkspaces.length,
    factoryTaskCount: factoryTaskWorkspaces.length,
    recentCount: recentWorkspaces.length,
    pinnedCount: pinnedWorkspaces.length,
    mainGroupCount: projection.mainGroups.length,
    emptyProjectCount: projection.emptyProjectCount,
    isSearching,
  });

  const hasSectionsBelowRecent =
    pinnedWorkspaces.length > 0 ||
    projection.mainGroups.length > 0 ||
    projection.emptyProjectCount > 0;
  const hasSectionsBelowFactoryRunning = recentWorkspaces.length > 0 || hasSectionsBelowRecent;
  const hasSectionsBelowFactoryTask = factoryRunningWorkspaces.length > 0 || hasSectionsBelowFactoryRunning;
  const hasSectionsBelowRunning = factoryTaskWorkspaces.length > 0 || hasSectionsBelowFactoryTask;
  const hasSectionsBelowPending = standardRunningWorkspaces.length > 0 || hasSectionsBelowRunning;
  const hasSectionsBelowUnread = pendingWorkspaces.length > 0 || hasSectionsBelowPending;

  const pendingArchiveList = useMemo(
    () => Array.from(pendingArchives.values()),
    [pendingArchives],
  );

  const renderFolderNode = (group: SidebarGroupEntry<ProjectRef, WorkspaceRef>, emptyMode = false) => {
    const collapseKey = emptyMode ? `empty:${group.key}` : group.key;
    const isGroupCollapsed = !isSearching && collapsedGroupSet.has(collapseKey);
    const childDepth = group.depth + 1;
    return (
      <View key={collapseKey}>
        <GroupHeaderRow
          title={group.title}
          subtitle={group.subtitle}
          depth={group.depth}
          workspaceCount={emptyMode ? 0 : group.workspaceCount}
          projectCount={group.projectCount}
          collapsed={isGroupCollapsed}
          indicator={emptyMode ? null : group.indicator}
          containsActive={emptyMode ? false : group.containsActive}
          groupingMode={groupingMode}
          theme={theme}
          compact={compact}
          onToggle={() => toggleGroup(collapseKey)}
        />

        {!isGroupCollapsed ? (
          <>
            {group.subfolders.map((sub) => renderFolderNode(sub, emptyMode))}
            {group.projects.map((projectEntry) => {
              const isProjectCollapsed =
                !emptyMode && !isSearching && collapsedProjectSet.has(projectEntry.ref.key);
              const showWorkspaces =
                !emptyMode && !isProjectCollapsed && projectEntry.workspaces.length > 0;
              return (
                <View
                  key={projectEntry.ref.key}
                  style={{
                    marginTop: 2,
                    marginBottom: showWorkspaces ? 6 : 0,
                  }}
                >
                  <ProjectHeaderRow
                    reference={projectEntry.ref}
                    displayNameOverride={projectDisplayNameByKey.get(projectEntry.ref.key)}
                    groupingMode={groupingMode}
                    workspaceCount={emptyMode ? 0 : projectEntry.workspaces.length}
                    pinnedCount={projectEntry.pinnedCount}
                    isEmpty={emptyMode ? true : projectEntry.isEmpty}
                    collapsed={isProjectCollapsed}
                    indicator={emptyMode ? null : projectEntry.indicator}
                    containsActive={emptyMode ? false : projectEntry.containsActive}
                    hostLabel={
                      showHostBadges
                        ? (hostLabelsById.get(projectEntry.ref.hostId) ?? null)
                        : null
                    }
                    depth={childDepth}
                    navigation={navigation}
                    theme={theme}
                    compact={compact}
                    onToggle={
                      emptyMode
                        ? () => navigation.openProject(projectEntry.ref)
                        : () => toggleProject(projectEntry.ref.key)
                    }
                  />

                  {showWorkspaces ? (
                    <View
                      style={{
                        marginLeft: getProjectWorkspaceRailLeft(childDepth),
                        paddingLeft: 7,
                        marginTop: 3,
                        borderLeftWidth: projectEntry.containsActive ? 1.5 : 1,
                        borderLeftColor: projectEntry.containsActive
                          ? colors.accent
                          : colors.border,
                      }}
                    >
                      {projectEntry.workspaces.map((workspaceRef) => (
                        <WorkspaceItemRow
                          key={workspaceRef.key}
                          reference={workspaceRef}
                          active={active.workspace?.key === workspaceRef.key}
                          effectivePinned={false}
                          hasRunningAgent={runningAgentWorkspaceKeys.has(workspaceRef.key)}
                          hitstopActive={hitstopKeys.has(workspaceRef.key)}
                          showProjectName={false}
                          showDiffStat={showDiffStat}
                          nested
                          hostLabel={null}
                          navigation={navigation}
                          theme={theme}
                          compact={compact}
                          onTogglePin={handleTogglePin}
                          onRequestArchive={handleRequestArchive}
                        />
                      ))}
                    </View>
                  ) : null}
                </View>
              );
            })}
          </>
        ) : null}
      </View>
    );
  };

  const renderCollapsibleSection = (config: {
    readonly keyPrefix: string;
    readonly boundaryLabel: string;
    readonly title: string;
    readonly iconName: "BellDot" | "Activity" | "Factory" | "Clock";
    readonly iconColor: string;
    readonly badgeBg: string;
    readonly badgeColor: string;
    readonly badgeWeight: "600" | "700";
    readonly collapsed: boolean;
    readonly onToggle: () => void;
    readonly workspaces: readonly WorkspaceRef[];
    readonly showDivider: boolean;
    readonly showPendingStatus?: boolean;
  }) => {
    if (config.workspaces.length === 0) return null;
    const isCollapsed = config.collapsed && !isSearching;
    return (
      <SectionErrorBoundary label={config.boundaryLabel} theme={theme}>
        <View style={{ paddingBottom: 4 }}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={`${isCollapsed ? "展开" : "折叠"}${config.title}工作区，共 ${config.workspaces.length} 个`}
            onPress={config.onToggle}
            style={({ pressed }) => ({
              flexDirection: "row",
              alignItems: "center",
              minHeight: compact ? 34 : 28,
              paddingHorizontal: 10,
              paddingVertical: 4,
              marginHorizontal: 4,
              borderRadius: radius.medium,
              gap: space.sm,
              backgroundColor: pressed ? colors.surface2 : "transparent",
            })}
          >
            <Icon
              name={isCollapsed ? "ChevronRight" : "ChevronDown"}
              size={13}
              color={colors.foregroundMuted}
            />
            <Icon name={config.iconName} size={13} color={config.iconColor} />
            <Text
              accessibilityRole="header"
              style={{
                color: colors.foreground,
                fontSize: font.small,
                fontWeight: "600",
                lineHeight: 16,
                flex: 1,
              }}
            >
              {config.title}
            </Text>
            <View
              style={{
                minWidth: 20,
                paddingHorizontal: 6,
                height: 18,
                borderRadius: radius.medium,
                backgroundColor: config.badgeBg,
                alignItems: "center",
                justifyContent: "center",
              }}
            >
              <Text
                style={{
                  color: config.badgeColor,
                  fontSize: font.small,
                  fontWeight: config.badgeWeight,
                  fontVariant: ["tabular-nums"],
                }}
              >
                {config.workspaces.length}
              </Text>
            </View>
          </Pressable>

          {!isCollapsed
            ? config.workspaces.map((workspaceRef) => {
                const signal = config.showPendingStatus ? pendingSignals.get(workspaceRef.key) : undefined;
                return (
                  <WorkspaceItemRow
                    key={`${config.keyPrefix}:${workspaceRef.key}`}
                    reference={workspaceRef}
                    active={active.workspace?.key === workspaceRef.key}
                    effectivePinned={effectivePinnedKeys.has(workspaceRef.key)}
                    hasRunningAgent={runningAgentWorkspaceKeys.has(workspaceRef.key)}
                    hitstopActive={hitstopKeys.has(workspaceRef.key)}
                    showProjectName
                    showDiffStat={showDiffStat}
                    hostLabel={
                      showHostBadges ? (hostLabelsById.get(workspaceRef.hostId) ?? null) : null
                    }
                    botContext={botRowContext}
                    navigation={navigation}
                    theme={theme}
                    compact={compact}
                    pendingStatus={signal}
                    onIgnorePending={signal?.kind === "decision" ? () => void ignorePendingDecision(signal) : undefined}
                    onTogglePin={handleTogglePin}
                    onRequestArchive={handleRequestArchive}
                  />
                );
              })
            : null}

          {config.showDivider ? (
            <View
              style={{
                height: 1,
                backgroundColor: colors.border,
                marginHorizontal: 10,
                marginTop: 6,
              }}
            />
          ) : null}
        </View>
      </SectionErrorBoundary>
    );
  };

  return (
    <View style={{ flex: 1, minHeight: 0, backgroundColor: colors.surface0 }}>
      <View
        style={{
          paddingHorizontal: 8,
          paddingTop: 6,
          paddingBottom: 8,
          borderBottomWidth: 1,
          borderBottomColor: colors.border,
          gap: space.sm,
        }}
      >
        <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
          <View style={{ flex: 1, minWidth: 0 }}>
            <SearchField theme={theme} value={query} onChangeText={setQuery}
              placeholder="搜索工作区、项目、分支" accessibilityLabel="搜索工作区、项目或分支" />
          </View>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={
              hiddenUnreadCount > 0
                ? `${optionsExpanded ? "收起视图选项" : "展开视图选项"}，另有 ${hiddenUnreadCount} 个被筛选隐藏的未读工作区`
                : optionsExpanded
                  ? "收起视图选项"
                  : "展开视图选项"
            }
            onPress={() => setOptionsExpanded((open) => !open)}
            style={({ pressed }) => ({
              width: 44,
              height: 44,
              borderRadius: radius.medium,
              borderWidth: 1,
              borderColor:
                hiddenUnreadCount > 0 && !optionsExpanded
                  ? colors.statusWarning
                  : optionsExpanded || hasNonDefaultOptions
                    ? colors.accent
                    : colors.border,
              backgroundColor: pressed || optionsExpanded ? colors.surface2 : colors.surface1,
              alignItems: "center",
              justifyContent: "center",
              position: "relative",
            })}
          >
            <Icon
              name="SlidersHorizontal"
              size={15}
              color={
                hiddenUnreadCount > 0 && !optionsExpanded
                  ? colors.statusWarning
                  : optionsExpanded || hasNonDefaultOptions
                    ? colors.accent
                    : colors.foregroundMuted
              }
            />
            {hiddenUnreadCount > 0 && !optionsExpanded ? (
              <View
                style={{
                  position: "absolute",
                  top: 2,
                  right: 2,
                  minWidth: 16,
                  height: 16,
                  paddingHorizontal: 3,
                  borderRadius: 8,
                  backgroundColor: colors.surface2,
                  borderWidth: 1,
                  borderColor: colors.statusWarning,
                  alignItems: "center",
                  justifyContent: "center",
                }}
              >
                <Text
                  style={{
                    color: colors.statusWarning,
                    fontSize: 10,
                    fontWeight: "700",
                    lineHeight: 12,
                    fontVariant: ["tabular-nums"],
                  }}
                >
                  {hiddenUnreadCount > 99 ? "99+" : String(hiddenUnreadCount)}
                </Text>
              </View>
            ) : hasNonDefaultOptions && !optionsExpanded ? (
              <View
                style={{
                  position: "absolute",
                  top: 5,
                  right: 5,
                  width: 6,
                  height: 6,
                  borderRadius: 3,
                  backgroundColor: colors.accent,
                }}
              />
            ) : null}
          </Pressable>
        </View>

        {optionsExpanded ? (
          <View style={{ gap: space.sm, paddingTop: 2 }}>
            {hiddenUnreadCount > 0 ? (
              <View
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  gap: space.sm,
                  paddingHorizontal: 8,
                  paddingVertical: 5,
                  borderRadius: radius.medium,
                  borderWidth: 1,
                  borderColor: colors.statusWarning,
                  backgroundColor: colors.surface1,
                }}
              >
                <Icon name="BellDot" size={12} color={colors.statusWarning} />
                <Text
                  style={{
                    flex: 1,
                    minWidth: 0,
                    color: colors.statusWarning,
                    fontSize: font.small,
                    lineHeight: 16,
                  }}
                >
                  当前筛选隐藏了 {hiddenUnreadCount} 个未读工作区
                </Text>
                {selectedHostId !== null ? (
                  <Button
                    theme={theme}
                    size="sm"
                    variant="ghost"
                    label="全部主机"
                    onPress={() => setSelectedHostId(null)}
                  />
                ) : null}
              </View>
            ) : null}
            <SegmentedControl theme={theme} value={groupingMode} onChange={setGroupingMode}
              options={[["prefix", "按名称前缀"], ["path", "按目录路径"]]} />
            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.sm }}>
              <Button theme={theme} label="空闲项目" size="sm" selected={!hideEmptyProjects}
                icon={hideEmptyProjects ? "EyeOff" : "Eye"} onPress={toggleHideEmptyProjects}
                accessibilityLabel={hideEmptyProjects ? "显示全部空闲项目" : "折叠隐藏空闲项目"} />
              <Button theme={theme} label="待处理" size="sm" selected={!pendingSectionCollapsed}
                icon={pendingSectionCollapsed ? "ChevronRight" : "ChevronDown"} onPress={togglePendingSection}
                accessibilityLabel={pendingSectionCollapsed ? "展开待处理" : "折叠待处理"} />
              <Button theme={theme} label="变更行数" size="sm" selected={showDiffStat}
                icon="Diff" onPress={toggleShowDiffStat}
                accessibilityLabel={showDiffStat ? "隐藏 Git 变更行数" : "显示 Git 变更行数"} />
              <Button theme={theme} label="隐藏 Bot 项目树" size="sm" selected={hideBotThreads}
                icon={hideBotThreads ? "EyeOff" : "Bot"} onPress={toggleHideBotThreads}
                accessibilityLabel={hideBotThreads ? "在项目树中显示 Bot 项目" : "在项目树中隐藏 Bot 项目"} />
              {visibleGroupKeys.length > 0 && !isSearching && (
                <Button theme={theme} variant="ghost" size="sm" onPress={toggleAllGroups}
                  label={allVisibleGroupsCollapsed ? "全部展开" : "全部折叠"} />
              )}
            </View>
            {showHostPicker ? (
              <View style={{ flexDirection: "row", flexWrap: "wrap", gap: space.xs }}>
                <Button theme={theme} size="sm" variant="ghost" label="全部主机"
                  selected={selectedHostId === null} onPress={() => setSelectedHostId(null)} />
                {hosts.map((host) => {
                  const selected = selectedHostId === host.serverId;
                  const statusDotColor =
                    host.status === "online"
                      ? colors.statusSuccess
                      : host.status === "connecting"
                        ? colors.statusWarning
                        : colors.statusDanger;
                  return (
                    <Pressable
                      key={host.serverId}
                      accessibilityRole="button"
                      accessibilityState={{ selected }}
                      accessibilityLabel={`仅看主机 ${host.label}`}
                      onPress={() => setSelectedHostId(selected ? null : host.serverId)}
                      style={{
                        flexDirection: "row",
                        alignItems: "center",
                        gap: 5,
                        paddingHorizontal: 8,
                        minHeight: 36, maxWidth: "100%",
                        borderRadius: radius.medium,
                        backgroundColor: selected ? colors.surface2 : colors.surface1,
                        borderWidth: selected ? 1 : 0,
                        borderColor: selected ? colors.accent : colors.border,
                      }}
                    >
                      <View
                        style={{
                          width: 6,
                          height: 6,
                          borderRadius: 3,
                          backgroundColor: statusDotColor,
                        }}
                      />
                      <Text
                        numberOfLines={1}
                        style={{
                          fontSize: font.small,
                          maxWidth: 100,
                          color: selected ? colors.foreground : colors.foregroundMuted,
                          fontWeight: selected ? "600" : "400",
                        }}
                      >
                        {host.label}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>
            ) : null}
          </View>
        ) : null}
      </View>

      <ArchiveUndoBanner
        entries={pendingArchiveList}
        theme={theme}
        compact={compact}
        onUndo={handleUndoArchive}
        onCommitNow={handleCommitArchiveNow}
      />

      {actionError ? (
        <View
          style={{
            marginHorizontal: 8,
            marginTop: 6,
            paddingHorizontal: 9,
            paddingVertical: 6,
            borderRadius: radius.medium,
            borderWidth: 1,
            borderColor: colors.statusDanger,
            backgroundColor: colors.surface1,
            flexDirection: "row",
            alignItems: "center",
            gap: space.sm,
          }}
        >
          <Icon name="AlertTriangle" size={13} color={colors.statusDanger} />
          <Text
            style={{
              flex: 1,
              minWidth: 0,
              color: colors.statusDanger,
              fontSize: font.small,
              lineHeight: 16,
            }}
          >
            {actionError}
          </Text>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="关闭归档错误提示"
            onPress={() => setActionError(null)}
            hitSlop={4}
            style={{ padding: 2 }}
          >
            <Icon name="X" size={12} color={colors.foregroundMuted} />
          </Pressable>
        </View>
      ) : null}

      <ScrollView
        style={{ flex: 1 }}
        contentContainerStyle={{ paddingTop: 4, paddingBottom: 20 }}
        keyboardShouldPersistTaps="handled"
      >
        <SectionErrorBoundary label="Bots" theme={theme}>
          {hosts.length > 0 && !botsPreviewHost && !bots.layoutPreview && <BotsSection theme={theme} store={bots} compact={compact} searchQuery={query}
            collapsed={botsSectionCollapsed}
            onToggleCollapsed={toggleBotsSection}
            activeAgentId={active.agent && active.agent.hostId === bots.hostId ? active.agent.id : null}
            showDivider={unreadWorkspaces.length > 0 || hasSectionsBelowUnread}
            openScreen={view.openScreen}
            open={(id, hostId) => navigation.openAgent(
              botHostAgents.find((agent) => agent.id === id) ?? { kind: "agent", id, hostId, key: JSON.stringify([hostId, id]) },
            )} />}
        </SectionErrorBoundary>
        {renderCollapsibleSection({
          keyPrefix: "unread",
          boundaryLabel: "未读区",
          title: "未读",
          iconName: "BellDot",
          iconColor: colors.statusWarning,
          badgeBg: colors.surface2,
          badgeColor: colors.statusWarning,
          badgeWeight: "700",
          collapsed: unreadSectionCollapsed,
          onToggle: toggleUnreadSection,
          workspaces: unreadWorkspaces,
          showDivider: hasSectionsBelowUnread,
        })}
        {renderCollapsibleSection({
          keyPrefix: "pending",
          boundaryLabel: "待处理区",
          title: "待处理",
          iconName: "Clock",
          iconColor: colors.statusWarning,
          badgeBg: colors.surface2,
          badgeColor: colors.statusWarning,
          badgeWeight: "700",
          collapsed: pendingSectionCollapsed,
          onToggle: togglePendingSection,
          workspaces: pendingWorkspaces,
          showDivider: hasSectionsBelowPending,
          showPendingStatus: true,
        })}
        {renderCollapsibleSection({
          keyPrefix: "running",
          boundaryLabel: "运行中区",
          title: "运行中",
          iconName: "Activity",
          iconColor: indicatorColor("running", colors),
          badgeBg: colors.surface2,
          badgeColor: indicatorColor("running", colors),
          badgeWeight: "700",
          collapsed: runningSectionCollapsed,
          onToggle: toggleRunningSection,
          workspaces: standardRunningWorkspaces,
          showDivider: hasSectionsBelowRunning,
        })}
        {renderCollapsibleSection({
          keyPrefix: "factory-task",
          boundaryLabel: "工厂任务区",
          title: "工厂任务",
          iconName: "Factory",
          iconColor: colors.foregroundMuted,
          badgeBg: colors.surface1,
          badgeColor: colors.foregroundMuted,
          badgeWeight: "600",
          collapsed: factoryTaskSectionCollapsed,
          onToggle: toggleFactoryTaskSection,
          workspaces: factoryTaskWorkspaces,
          showDivider: hasSectionsBelowFactoryTask,
        })}
        {renderCollapsibleSection({
          keyPrefix: "factory-running",
          boundaryLabel: "工厂执行中区",
          title: "工厂执行中",
          iconName: "Factory",
          iconColor: indicatorColor("running", colors),
          badgeBg: colors.surface2,
          badgeColor: indicatorColor("running", colors),
          badgeWeight: "700",
          collapsed: factoryRunningSectionCollapsed,
          onToggle: toggleFactoryRunningSection,
          workspaces: factoryRunningWorkspaces,
          showDivider: hasSectionsBelowFactoryRunning,
        })}
        {renderCollapsibleSection({
          keyPrefix: "recent",
          boundaryLabel: "最近区",
          title: "最近",
          iconName: "Clock",
          iconColor: colors.foregroundMuted,
          badgeBg: colors.surface1,
          badgeColor: colors.foregroundMuted,
          badgeWeight: "600",
          collapsed: recentSectionCollapsed,
          onToggle: toggleRecentSection,
          workspaces: recentWorkspaces,
          showDivider: hasSectionsBelowRecent,
        })}

        {pinnedWorkspaces.length > 0 ? (
          <SectionErrorBoundary label="置顶区" theme={theme}>
            <View style={{ paddingBottom: 6 }}>
              <View
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  paddingHorizontal: 12,
                  paddingTop: 6,
                  paddingBottom: 4,
                  gap: space.sm,
                }}
              >
                <Icon name="Pin" size={13} color={colors.accent} />
                <Text
                  accessibilityRole="header"
                  style={{
                    color: colors.foregroundMuted,
                    fontSize: font.small,
                    fontWeight: "600",
                    lineHeight: 16,
                    flex: 1,
                  }}
                >
                  置顶
                </Text>
                <Text
                  style={{
                    color: colors.foregroundMuted,
                    fontSize: font.small,
                    fontVariant: ["tabular-nums"],
                  }}
                >
                  {pinnedWorkspaces.length}
                </Text>
              </View>

              {pinnedWorkspaces.map((workspaceRef) => (
                <WorkspaceItemRow
                  key={workspaceRef.key}
                  reference={workspaceRef}
                  active={active.workspace?.key === workspaceRef.key}
                  effectivePinned
                  hasRunningAgent={runningAgentWorkspaceKeys.has(workspaceRef.key)}
                  hitstopActive={hitstopKeys.has(workspaceRef.key)}
                  showProjectName
                  showDiffStat={showDiffStat}
                  hostLabel={
                    showHostBadges ? (hostLabelsById.get(workspaceRef.hostId) ?? null) : null
                  }
                  botContext={botRowContext}
                  navigation={navigation}
                  theme={theme}
                  compact={compact}
                  onTogglePin={handleTogglePin}
                  onRequestArchive={handleRequestArchive}
                />
              ))}

              {projection.mainGroups.length > 0 || projection.emptyProjectCount > 0 ? (
                <View
                  style={{
                    height: 1,
                    backgroundColor: colors.border,
                    marginHorizontal: 10,
                    marginTop: 6,
                  }}
                />
              ) : null}
            </View>
          </SectionErrorBoundary>
        ) : null}

        {projection.mainGroups.length > 0 ? (
          <SectionErrorBoundary label="项目分组" theme={theme}>
            <View>{projection.mainGroups.map((group) => renderFolderNode(group))}</View>
          </SectionErrorBoundary>
        ) : null}

        {emptyStateKind === "all-projects-idle" ? (
          <View style={{ paddingHorizontal: 14, paddingTop: 14, paddingBottom: 6 }}>
            <Text style={{ color: colors.foregroundMuted, fontSize: font.small, lineHeight: 18 }}>
              当前没有活跃工作区，展开下方空闲项目可快速新建。
            </Text>
          </View>
        ) : null}

        {!isSearching && hideEmptyProjects && projection.emptyProjectCount > 0 ? (
          <SectionErrorBoundary label="空闲项目" theme={theme}>
            <View style={{ marginTop: 8 }}>
              <View
                style={{
                  height: 1,
                  backgroundColor: colors.border,
                  marginHorizontal: 10,
                  marginBottom: 4,
                }}
              />
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={`${emptySectionExpanded ? "收起" : "展开"} ${projection.emptyProjectCount} 个空闲项目`}
                onPress={toggleEmptySection}
                style={({ pressed }) => ({
                  flexDirection: "row",
                  alignItems: "center",
                  minHeight: compact ? 36 : 30,
                  paddingLeft: 8,
                  paddingRight: 10,
                  paddingVertical: compact ? 6 : 4,
                  marginHorizontal: 4,
                  borderRadius: radius.medium,
                  gap: space.sm,
                  backgroundColor: pressed ? colors.surface2 : "transparent",
                })}
              >
                <Icon
                  name={emptySectionExpanded ? "ChevronDown" : "ChevronRight"}
                  size={14}
                  color={colors.foregroundMuted}
                />
                <Icon name="FolderClock" size={13} color={colors.foregroundMuted} />
                <Text
                  style={{
                    flex: 1,
                    color: colors.foregroundMuted,
                    fontSize: font.small,
                    fontWeight: "600",
                    lineHeight: 16,
                  }}
                >
                  空闲项目
                </Text>
                <View
                  style={{
                    minWidth: 20,
                    paddingHorizontal: 6,
                    height: 18,
                    borderRadius: radius.medium,
                    backgroundColor: colors.surface1,
                    alignItems: "center",
                    justifyContent: "center",
                  }}
                >
                  <Text
                    style={{
                      color: colors.foregroundMuted,
                      fontSize: font.small,
                      fontWeight: "600",
                      fontVariant: ["tabular-nums"],
                    }}
                  >
                    {projection.emptyProjectCount}
                  </Text>
                </View>
              </Pressable>

              {emptySectionExpanded
                ? projection.emptyGroups.map((group) => renderFolderNode(group, true))
                : null}
            </View>
          </SectionErrorBoundary>
        ) : null}

        {emptyStateKind === "connecting" ||
        emptyStateKind === "offline" ||
        emptyStateKind === "no-search-matches" ||
        emptyStateKind === "no-projects" ? (
          <View
            style={{
              paddingHorizontal: 16,
              paddingVertical: 28,
              alignItems: "center",
              gap: emptyStateKind === "connecting" ? 10 : 8,
            }}
          >
            {emptyStateKind === "connecting" ? (
              <ActivityIndicator size="small" color={colors.accent} />
            ) : (
              <Icon
                name={
                  emptyStateKind === "offline"
                    ? "WifiOff"
                    : emptyStateKind === "no-search-matches"
                      ? "SearchX"
                      : "FolderOpen"
                }
                size={22}
                color={emptyStateKind === "offline" ? colors.statusDanger : colors.foregroundMuted}
              />
            )}
            <Text style={{ color: colors.foregroundMuted, fontSize: font.body, textAlign: "center" }}>
              {emptyStateKind === "connecting"
                ? "正在连接主机…"
                : emptyStateKind === "offline"
                  ? "当前主机未连接"
                  : emptyStateKind === "no-search-matches"
                    ? `未找到匹配「${query.trim()}」的工作区或项目`
                    : "尚未添加项目"}
            </Text>
            {emptyStateKind === "no-search-matches" ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="清除搜索条件"
                onPress={clearQuery}
                style={({ pressed }) => ({
                  paddingHorizontal: 12,
                  paddingVertical: 6,
                  borderRadius: radius.medium,
                  borderWidth: 1,
                  borderColor: colors.border,
                  backgroundColor: pressed ? colors.surface2 : colors.surface1,
                })}
              >
                <Text style={{ color: colors.foreground, fontSize: font.small, fontWeight: "500" }}>
                  清除搜索
                </Text>
              </Pressable>
            ) : null}
          </View>
        ) : null}

        {device.degraded || device.saveError ? (
          <Text
            style={{
              color: colors.statusWarning,
              fontSize: font.small,
              paddingHorizontal: 12,
              paddingTop: 8,
            }}
          >
            {device.saveError ?? "本机偏好存储暂不可用，当前仅在本次会话生效"}
          </Text>
        ) : null}
      </ScrollView>
    </View>
  );
}
