import type { PluginProjectSnapshot, PluginWorkspaceSnapshot, WorkspaceIndicator } from "@getpaseo/plugin";
import {
  useAgents,
  useHosts,
  useProjects,
  useSettings,
  useWorkspaces,
  type AgentRef,
  type Group,
  type GroupKey,
  type PluginHostSummary,
  type ProjectRef,
  type WorkspaceRef,
} from "@getpaseo/plugin/client";
import { useMemo } from "react";
import { BOT_ID_METADATA_KEY, botsSettings } from "../../shared/bots";
import { showSupervisorInRecent, supervisorSettings } from "../../shared/supervisor-workspaces";
import type { SidebarDecision, SidebarPendingSignal } from "../../shared/sidebar-pending";
import type { SidebarGroupingMode } from "../../shared/sidebar-view";
import {
  botOnlyWorkspaceKeys,
  botOwnerIds,
  buildBotProjectDisplayNameIndex,
  buildBotWorkspaceLookup,
  isDedicatedBotProject,
  resolveBotProjectDisplayName,
  resolveWorkspaceBot,
} from "../bots/model";
import { useBots, type Bots } from "../bots/store";
import { useFactoryFeed } from "../factory/store";
import {
  DEFAULT_RECENT_WORKSPACE_LIMIT,
  buildFactoryTaskWorkspaceKeys,
  buildSidebarProjection,
  classifySidebarEmptyState,
  collectFolderKeys,
  collectSurfacedBotTargets,
  comparePinnedWorkspaces,
  compareProjectsForMode,
  compareRecentWorkspaces,
  compareRunningWorkspaces,
  compareUnreadWorkspaces,
  compareWorkspacesByActivity,
  countHiddenUnreadWorkspaces,
  countsForBotWorkspaceVisibility,
  factoryPendingByWorkspace,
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
  isWorkspacePendingCandidate,
  isWorkspaceRunning,
  isWorkspaceUnread,
  matchesProjectQuery,
  matchesWorkspaceQuery,
  parseProjectGroup,
  partitionRunningWorkspaces,
  resolveEffectivePinnedAt,
  resolveEffectiveWorkspaceIndicator,
  tokenizeSearchQuery,
  type SidebarEmptyStateKind,
  type SidebarViewProjection,
} from "./model";
import type { OptimisticWorkspaceState, PendingArchiveEntry } from "./optimistic";
import type { WorkspaceRowBotContext } from "./rows";
import { useSidebarPending } from "./use-pending";

export interface UseSidebarDataOptions {
  readonly groupingMode: SidebarGroupingMode;
  readonly collapsedGroups: readonly string[];
  readonly collapsedProjects: readonly string[];
  readonly hideEmptyProjects: boolean;
  readonly emptySectionExpanded: boolean;
  readonly botsSectionCollapsed: boolean;
  readonly hideBotThreads: boolean;
  readonly query: string;
  readonly selectedHostId: string | null;
  readonly activeWorkspaceKey: string | null;
  readonly optimistic: OptimisticWorkspaceState<WorkspaceRef>;
}

export interface SidebarSectionDividers {
  readonly belowUnread: boolean;
  readonly belowPending: boolean;
  readonly belowRunning: boolean;
  readonly belowFactoryTask: boolean;
  readonly belowFactoryRunning: boolean;
  readonly belowRecent: boolean;
}

export interface SidebarDataResult {
  readonly bots: Bots;
  readonly botHostAgents: readonly AgentRef[];
  readonly ignorePending: (decision: SidebarDecision) => Promise<void>;
  readonly hosts: readonly PluginHostSummary[];
  readonly hostLabelsById: ReadonlyMap<string, string>;
  readonly showHostPicker: boolean;
  readonly showHostBadges: boolean;
  readonly isSearching: boolean;
  readonly hiddenUnreadCount: number;
  readonly unreadWorkspaces: readonly WorkspaceRef[];
  readonly pendingWorkspaces: readonly WorkspaceRef[];
  readonly standardRunningWorkspaces: readonly WorkspaceRef[];
  readonly factoryTaskWorkspaces: readonly WorkspaceRef[];
  readonly factoryRunningWorkspaces: readonly WorkspaceRef[];
  readonly recentWorkspaces: readonly WorkspaceRef[];
  readonly pinnedWorkspaces: readonly WorkspaceRef[];
  readonly pinnedAndLiveWorkspaceGroups: readonly Group<WorkspaceRef>[];
  readonly runningAgentWorkspaceKeys: ReadonlySet<string>;
  readonly effectivePinnedKeys: ReadonlySet<string>;
  readonly pendingSignals: ReadonlyMap<string, SidebarPendingSignal>;
  readonly projectDisplayNameByKey: ReadonlyMap<string, string>;
  readonly botRowContext: WorkspaceRowBotContext;
  readonly projection: SidebarViewProjection<ProjectRef, WorkspaceRef>;
  readonly collapsedGroupSet: ReadonlySet<string>;
  readonly collapsedProjectSet: ReadonlySet<string>;
  readonly visibleGroupKeys: readonly string[];
  readonly allVisibleGroupsCollapsed: boolean;
  readonly emptyStateKind: SidebarEmptyStateKind;
  readonly sectionDividers: SidebarSectionDividers;
  readonly pendingArchiveList: readonly PendingArchiveEntry<WorkspaceRef>[];
}

export function useSidebarData(options: UseSidebarDataOptions): SidebarDataResult {
  const {
    groupingMode,
    collapsedGroups,
    collapsedProjects,
    hideEmptyProjects,
    emptySectionExpanded,
    botsSectionCollapsed,
    hideBotThreads,
    query,
    selectedHostId,
    activeWorkspaceKey,
    optimistic,
  } = options;

  const bots = useBots();
  const {
    runs,
    snapshot: factorySnapshot,
    connectionState: factoryConnectionState,
    error: factoryError,
  } = useFactoryFeed();
  const { hostId: pendingHostId, decisions, ignore } = useSidebarPending();
  const botSettings = useSettings(botsSettings);
  const supervisor = useSettings(supervisorSettings);
  const showSupervisor = supervisor.status !== "ready" || supervisor.values.showInRecent;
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

  const { pinOverrides, pendingArchives } = optimistic;
  const needsOptimisticReconcile = pinOverrides.size > 0 || pendingArchives.size > 0;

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
        matchesWorkspaceQuery(
          withBotWorkspaceSearchMeta(ws),
          searchTerms,
          runningAgentWorkspaceKeys.has(ws.ref.key),
        )),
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
        (isSearching || ws.hostId !== (pendingHostId ?? bots.hostId) || showSupervisorInRecent(ws, showSupervisor)) &&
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
        activeWorkspaceKey,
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
      activeWorkspaceKey,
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

  const belowRecent =
    pinnedWorkspaces.length > 0 ||
    projection.mainGroups.length > 0 ||
    projection.emptyProjectCount > 0;
  const belowFactoryRunning = recentWorkspaces.length > 0 || belowRecent;
  const belowFactoryTask = factoryRunningWorkspaces.length > 0 || belowFactoryRunning;
  const belowRunning = factoryTaskWorkspaces.length > 0 || belowFactoryTask;
  const belowPending = standardRunningWorkspaces.length > 0 || belowRunning;
  const belowUnread = pendingWorkspaces.length > 0 || belowPending;

  const pendingArchiveList = useMemo(
    () => Array.from(pendingArchives.values()),
    [pendingArchives],
  );

  return {
    bots,
    botHostAgents,
    ignorePending: ignore,
    hosts,
    hostLabelsById,
    showHostPicker,
    showHostBadges,
    isSearching,
    hiddenUnreadCount,
    unreadWorkspaces,
    pendingWorkspaces,
    standardRunningWorkspaces,
    factoryTaskWorkspaces,
    factoryRunningWorkspaces,
    recentWorkspaces,
    pinnedWorkspaces,
    pinnedAndLiveWorkspaceGroups,
    runningAgentWorkspaceKeys,
    effectivePinnedKeys,
    pendingSignals,
    projectDisplayNameByKey,
    botRowContext,
    projection,
    collapsedGroupSet,
    collapsedProjectSet,
    visibleGroupKeys,
    allVisibleGroupsCollapsed,
    emptyStateKind,
    sectionDividers: {
      belowUnread,
      belowPending,
      belowRunning,
      belowFactoryTask,
      belowFactoryRunning,
      belowRecent,
    },
    pendingArchiveList,
  };
}
