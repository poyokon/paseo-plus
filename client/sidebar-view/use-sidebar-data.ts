import { isInsightsProject } from "../../shared/insights";
import { activityGroup, mergeActivity, mergeUpstreamConversations, upstreamGroup, upstreamSections, type ActivityRow } from "./upstream";
import { useTaskOwner } from "../bots/use-task-owner";
import type { PluginProjectSnapshot, PluginWorkspaceSnapshot, WorkspaceIndicator } from "@getpaseo/plugin";
import {
  useAgents,
  useHosts,
  useProjects,
  useSettings,
  useWorkspaces,
  type Group,
  type GroupKey,
  type PluginHostSummary,
  type ProjectRef,
  type WorkspaceRef,
} from "@getpaseo/plugin/client";
import { useMemo } from "react";
import { BOT_ID_METADATA_KEY, UPSTREAM_BOT_LABEL, isUpstreamHelper, botsSettings, boundBotId } from "../../shared/bots";
import { showSupervisorInRecent, supervisorSettings } from "../../shared/supervisor-workspaces";
import type { SidebarDecision, SidebarPendingSignal } from "../../shared/sidebar-pending";
import type { SidebarGroupingMode } from "../../shared/sidebar-view";
import {
  botOnlyWorkspaceKeys,
  buildBotHostIndexes, type BotHostSource,
  buildBotProjectDisplayNameIndex,
  buildBotWorkspaceLookup,
  isDedicatedBotProject,
  resolveBotProjectDisplayName,
  resolveWorkspaceBot,
} from "../bots/model";
import { useBotHosts, useBotList } from "../bots/store";
import { useFactoryFeed, useFactoryHosts } from "../factory/store";
import {
  SECRET_INPUT_LABEL,
  botWorkspaceSearchMeta,
  botWorkspaceThreadGroup,
  buildFactoryActivity,
  buildSidebarProjection,
  classifySidebarEmptyState,
  collectFolderKeys,
  comparePinnedWorkspaces,
  compareProjectsForMode,
  compareRecentWorkspaces,
  compareRunningWorkspaces,
  compareUnreadWorkspaces,
  compareWorkspacesByActivity,
  countHiddenUnreadWorkspaces,
  isAgentUnread,
  isEffectivelyPinned,
  isFactoryAgentRunningForSidebar,
  isFactoryOnlyWorkspace,
  isOpenFactoryRunAgent,
  isOpenOrdinaryTopLevelAgent,
  isOrdinaryAgentRunningForSidebar,
  isUpstreamShell,
  isUpstreamProject,
  isWorkspaceFactoryTask,
  isWorkspaceIndicator,
  isWorkspacePendingCandidate,
  isWorkspaceRunning,
  isWorkspaceUnread,
  matchesProjectQuery,
  matchesWorkspaceQuery,
  parseProjectGroup,
  isFactoryRunningWorkspace,
  resolveEffectivePinnedAt,
  resolveEffectiveWorkspaceIndicator,
  shouldHideBotWorkspace,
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
  readonly ignorePending: (decision: SidebarDecision) => Promise<void>;
  readonly hosts: readonly PluginHostSummary[];
  readonly hostLabelsById: ReadonlyMap<string, string>;
  readonly showHostPicker: boolean;
  readonly showHostBadges: boolean;
  readonly isSearching: boolean;
  readonly hiddenUnreadCount: number;
  readonly unreadWorkspaces: readonly ActivityRow[];
  readonly pendingWorkspaces: readonly ActivityRow[];
  readonly standardRunningWorkspaces: readonly ActivityRow[];
  readonly factoryTaskWorkspaces: readonly ActivityRow[];
  readonly factoryRunningWorkspaces: readonly WorkspaceRef[];
  readonly recentWorkspaces: readonly ActivityRow[];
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

const defaultProjects = buildBotProjectDisplayNameIndex([]);
const emptyLookup = buildBotWorkspaceLookup([], null);
const emptyAgents = new Set<string>();

export function useSidebarData(options: UseSidebarDataOptions): SidebarDataResult {
  const {
    groupingMode,
    collapsedGroups,
    collapsedProjects,
    hideEmptyProjects,
    emptySectionExpanded,
    hideBotThreads,
    query,
    selectedHostId,
    activeWorkspaceKey,
    optimistic,
  } = options;

  const { snapshot: botSnapshot } = useBotList();
  const bots = botSnapshot ?? { bots: [], hostId: null };
  const factoryHosts = useFactoryHosts();
  const localFactory = useFactoryFeed();
  const botSettings = useSettings(botsSettings);
  const supervisor = useSettings(supervisorSettings);
  const showSupervisor = supervisor.status !== "ready" || supervisor.values.showInRecent;
  const hosts = useHosts();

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
  const { decisions, secrets, ignore } = useSidebarPending(hosts, hostFilter);
  const showHostBadges = showHostPicker && !hostFilter;

  const searchTerms = useMemo(() => tokenizeSearchQuery(query), [query]);
  const isSearching = searchTerms.length > 0;

  const { pinOverrides, pendingArchives } = optimistic;
  const needsOptimisticReconcile = pinOverrides.size > 0 || pendingArchives.size > 0;

  const registered = useBotHosts();
  const localDirectory = botSettings.status === "ready" ? botSettings.values : undefined;
  const botIndexes = useMemo(() => {
    const sources = new Map<string, BotHostSource>(registered);
    if (botSnapshot?.hostId) sources.set(botSnapshot.hostId, {
      bots: botSnapshot.bots, directory: localDirectory ?? registered.get(botSnapshot.hostId)?.directory,
    });
    return buildBotHostIndexes(sources);
  }, [registered, botSnapshot, localDirectory]);
  const projectIndex = (id: string) => botIndexes.get(id)?.projects ?? defaultProjects;

  const sidebarAgentGroups = useAgents({
    groupBy: (agent) => {
      const keys: string[] = [];
      const wsKey = agent.workspace.key;
      const matchesHost = !hostFilter || hostFilter.includes(agent.hostId);
      if (isUpstreamHelper(agent) || ("archivedAt" in agent && agent.archivedAt)) return [];
      if (agent.labels[UPSTREAM_BOT_LABEL]) return upstreamGroup(agent);
      if (isAgentUnread(agent)) {
        if (matchesHost) {
          keys.push(`unread:${wsKey}`);
        } else {
          keys.push(`other-unread:${wsKey}`);
        }
      }
      if (isOpenFactoryRunAgent(agent)) {
        keys.push(matchesHost ? `factory:${wsKey}` : `other-factory:${wsKey}`);
      }
      if (matchesHost) {
        if (hideBotThreads) {
          const ids = botIndexes.get(agent.hostId)?.agents;
          const group = botWorkspaceThreadGroup(agent, ids ?? (boundBotId(agent) ? new Set([agent.id]) : emptyAgents), agent.hostId);
          if (group) keys.push(`${group}:${wsKey}`);
        }
        if (isOrdinaryAgentRunningForSidebar(agent)) {
          keys.push(`ordinary-running:${wsKey}`);
        }
        if (isFactoryAgentRunningForSidebar(agent)) {
          keys.push(`factory-running:${wsKey}`);
        }
      }
      if (isOpenOrdinaryTopLevelAgent(agent)) keys.push(`ordinary:${wsKey}`);
      return keys;
    },
  });

  const {
    botThreadKeys,
    nonBotWorkspaceKeys,
    unreadAgentWorkspaceKeys,
    otherHostUnreadAgentWorkspaceKeys,
    ordinaryRunningAgentWorkspaceKeys,
    factoryRunningAgentGroupKeys,
    factoryAgentGroupKeys,
    otherHostFactoryAgentGroupKeys,
    ordinaryAgentWorkspaceKeys,
    ordinaryAgentKeys,
    secretWorkspaceKeys,
  } = useMemo(() => {
    const botThreads: string[] = [];
    const nonBotKeys = new Set<string>();
    const unreadKeys = new Set<string>();
    const otherUnreadKeys = new Set<string>();
    const ordinaryRunningKeys = new Set<string>();
    const factoryRunningKeys: string[] = [];
    const factoryKeys: string[] = [];
    const otherFactoryKeys = new Set<string>();
    const ordinaryWorkspaceKeys = new Set<string>();
    const ordinaryKeys = new Set<string>();
    const secretWorkspaceKeys = new Set<string>();

    for (const group of sidebarAgentGroups) {
      const { key } = group;
      if (key.startsWith("bot-thread:")) {
        botThreads.push(key.slice("bot-thread:".length));
      } else if (key.startsWith("non-bot-thread:")) {
        nonBotKeys.add(key.slice("non-bot-thread:".length));
      } else if (key.startsWith("unread:")) {
        unreadKeys.add(key.slice("unread:".length));
      } else if (key.startsWith("other-unread:")) {
        otherUnreadKeys.add(key.slice("other-unread:".length));
      } else if (key.startsWith("ordinary-running:")) {
        ordinaryRunningKeys.add(key.slice("ordinary-running:".length));
      } else if (key.startsWith("factory-running:")) {
        factoryRunningKeys.push(key.slice("factory-running:".length));
      } else if (key.startsWith("factory:")) {
        factoryKeys.push(key.slice("factory:".length));
      } else if (key.startsWith("other-factory:")) {
        otherFactoryKeys.add(key.slice("other-factory:".length));
      } else if (key.startsWith("ordinary:")) {
        const workspaceKey = key.slice("ordinary:".length);
        ordinaryWorkspaceKeys.add(workspaceKey);
        for (const ref of group.items) {
          ordinaryKeys.add(ref.key);
          if (secrets.get(ref.hostId)?.has(ref.id)) {
            if (hostFilter && !hostFilter.includes(ref.hostId)) {
              otherUnreadKeys.add(workspaceKey);
            } else {
              secretWorkspaceKeys.add(workspaceKey);
              unreadKeys.add(workspaceKey);
            }
          }
        }
      }
    }

    return {
      botThreadKeys: botThreads,
      nonBotWorkspaceKeys: nonBotKeys,
      unreadAgentWorkspaceKeys: unreadKeys,
      otherHostUnreadAgentWorkspaceKeys: otherUnreadKeys,
      ordinaryRunningAgentWorkspaceKeys: ordinaryRunningKeys,
      factoryRunningAgentGroupKeys: factoryRunningKeys,
      factoryAgentGroupKeys: factoryKeys,
      otherHostFactoryAgentGroupKeys: otherFactoryKeys,
      ordinaryAgentWorkspaceKeys: ordinaryWorkspaceKeys,
      ordinaryAgentKeys: ordinaryKeys,
      secretWorkspaceKeys,
    };
  }, [sidebarAgentGroups, secrets, hostFilter]);

  const withSecret = (ws: PluginWorkspaceSnapshot): PluginWorkspaceSnapshot =>
    secretWorkspaceKeys.has(ws.ref.key) ? { ...ws, indicator: "needs_input", indicatorLabel: SECRET_INPUT_LABEL } : ws;
  const withBotWorkspaceSearchMeta = (ws: PluginWorkspaceSnapshot) =>
    botWorkspaceSearchMeta(withSecret(ws), botIndexes.get(ws.hostId)?.lookup ?? emptyLookup, projectIndex(ws.hostId), ws.hostId);

  const taskOwner = useTaskOwner(bots.bots, bots.hostId, botIndexes);
  const managedTask = (ws: PluginWorkspaceSnapshot) => !ws.pinnedAt && !!taskOwner(ws);
  const hiddenBotWorkspaces = useMemo(
    () => botOnlyWorkspaceKeys(botThreadKeys, Array.from(nonBotWorkspaceKeys)),
    [botThreadKeys, nonBotWorkspaceKeys],
  );
  const { conversations, hiddenChats } = useMemo(() => {
    const online = hosts.filter(host => host.status === "online").map(host => host.serverId);
    const conversations = mergeUpstreamConversations(sidebarAgentGroups, registered, online, secrets);
    let hiddenChats = 0;
    if (hostFilter) {
      for (const { ref, chat } of conversations.values()) {
        if (!hostFilter.includes(ref.hostId) && chat.unread) hiddenChats++;
      }
    }
    return { conversations, hiddenChats };
  }, [sidebarAgentGroups, registered, hosts, hostFilter, secrets]);
  const factory = useMemo(
    () => buildFactoryActivity(factoryHosts, hosts, hostFilter, localFactory, conversations),
    [factoryHosts, hosts, hostFilter, localFactory, conversations],
  );
  const { taskKeys: factoryTaskWorkspaceKeys, runningKeys: factoryStoreRunningKeys } = factory;
  const isShell = (ws: PluginWorkspaceSnapshot) => isUpstreamShell(ws, ordinaryAgentWorkspaceKeys);
  const isActivityShell = (ws: PluginWorkspaceSnapshot) => isShell(ws) ||
    (factory.upstreamWorkspaces.has(ws.ref.key) && !ordinaryAgentWorkspaceKeys.has(ws.ref.key) &&
      !factoryTaskWorkspaceKeys.has(ws.ref.key));
  const shellGroups = useWorkspaces({
    hosts: hostFilter,
    where: ws => hideBotThreads && isShell(ws),
    groupBy: ws => ws.project?.key ?? ws.ref.key,
  });
  const shellProjects = useMemo(() => new Set(shellGroups.map(group => group.key)), [shellGroups]);
  const isHiddenBotWorkspace = (ws: PluginWorkspaceSnapshot) =>
    hideBotThreads && (isShell(ws) || shouldHideBotWorkspace(ws, ws.hostId, hiddenBotWorkspaces, nonBotWorkspaceKeys));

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

  const chats = useMemo(() => upstreamSections(conversations, null, decisions, registered, searchTerms, hostFilter, factory),
    [conversations, decisions, registered, searchTerms, hostFilter, factory]);

  const unreadWorkspaceGroups = useWorkspaces({
    where: (ws) => {
      if (isActivityShell(ws) || managedTask(ws) || pendingArchives.has(ws.ref.key)) return false;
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
    orderBy: (left, right) => compareUnreadWorkspaces(withSecret(left), withSecret(right)),
    groupBy: (ws) => {
      const matchesHost = !hostFilter || hostFilter.includes(ws.hostId);
      return matchesHost ? activityGroup("unread", chats.unread, withSecret(ws)) : "other-host";
    },
  });

  const { unreadWorkspaces, unreadWorkspaceKeys, otherHostUnreadWorkspaceKeys } = useMemo(() => {
    const visible = mergeActivity("unread", chats.unread, unreadWorkspaceGroups);
    const otherHostKeys = new Set<string>();
    for (const group of unreadWorkspaceGroups) {
      if (group.key === "other-host") {
        for (const ref of group.items) {
          otherHostKeys.add(ref.key);
        }
      }
    }
    return {
      unreadWorkspaces: visible,
      unreadWorkspaceKeys: new Set(visible.flatMap(ref => ref.kind === "workspace" ? [ref.key] : [])),
      otherHostUnreadWorkspaceKeys: otherHostKeys,
    };
  }, [unreadWorkspaceGroups, chats]);

  const runningGroups = useWorkspaces({
    hosts: hostFilter,
    where: (ws) =>
      !isActivityShell(ws) && !managedTask(ws) &&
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
    groupBy: ws => isFactoryRunningWorkspace(ws.ref.key, factoryRunningAgentWorkspaceKeys, ordinaryRunningAgentWorkspaceKeys)
      ? "factory" : activityGroup("running", chats.running, ws),
  });

  const runningWorkspaceKeys = useMemo(
    () => new Set(runningGroups.flatMap(group => group.items.map(ref => ref.key))),
    [runningGroups],
  );
  const factoryRunningCandidates = runningGroups.find(group => group.key === "factory")?.items ?? [];
  const standardRunningWorkspaces = useMemo(
    () => mergeActivity("running", chats.running, runningGroups), [chats, runningGroups],
  );
  const standardRunningWorkspaceKeys = useMemo(
    () => new Set(standardRunningWorkspaces.flatMap(ref => ref.kind === "workspace" ? [ref.key] : [])),
    [standardRunningWorkspaces],
  );

  const pendingSignals = useMemo(() => {
    const signals = new Map<string, SidebarPendingSignal>(factory.pending);
    for (const decision of decisions) {
      if (!ordinaryAgentKeys.has(JSON.stringify([decision.hostId, decision.agentId]))) continue;
      const key = JSON.stringify([decision.hostId, decision.workspaceId]);
      if (signals.get(key)?.kind !== "decision") signals.set(key, decision);
    }
    return signals;
  }, [ordinaryAgentKeys, decisions, factory]);

  const recentOrderedGroups = useWorkspaces({
    hosts: hostFilter,
    where: (ws) => !ws.background && !secretWorkspaceKeys.has(ws.ref.key) &&
      !isActivityShell(ws) && !managedTask(ws) && !pendingArchives.has(ws.ref.key),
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
          buckets.push(activityGroup("pending", chats.pending, ws));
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
        buckets.push(activityGroup("factoryTask", chats.factoryTask, ws));
      }
      if (
        !isPending &&
        !isFactoryTask &&
        (isSearching || ws.hostId !== (bots.hostId ?? localFactory.snapshot?.hostId) || showSupervisorInRecent(ws, showSupervisor)) &&
        !unreadWorkspaceKeys.has(ws.ref.key) &&
        !runningWorkspaceKeys.has(ws.ref.key) &&
        !isFactoryOnlyWorkspace(ws, factoryAgentWorkspaceKeys, ordinaryAgentWorkspaceKeys) &&
        !isEffectivelyPinned(ws.ref.key, ws.pinnedAt, pinOverrides) &&
        (!isSearching || matchesWorkspaceQuery(withBotWorkspaceSearchMeta(ws), searchTerms))
      ) {
        buckets.push(activityGroup("recent", chats.recent, ws));
      }
      return buckets;
    },
  });

  const { pendingWorkspaces, pendingKeys, factoryTaskWorkspaces, recentWorkspaces } = useMemo(() => {
    const pendingAllKeys = new Set<string>();
    for (const group of recentOrderedGroups) {
      if (group.key === "pending-all") {
        for (const ref of group.items) {
          pendingAllKeys.add(ref.key);
        }
      }
    }
    return {
      pendingWorkspaces: mergeActivity("pending", chats.pending, recentOrderedGroups),
      pendingKeys: pendingAllKeys,
      factoryTaskWorkspaces: mergeActivity("factoryTask", chats.factoryTask, recentOrderedGroups),
      recentWorkspaces: mergeActivity("recent", chats.recent, recentOrderedGroups),
    };
  }, [recentOrderedGroups, chats]);

  const hiddenUnreadCount = useMemo(() => {
    if (otherHostUnreadWorkspaceKeys.size === 0) {
      return hiddenChats;
    }
    const allUnreadWorkspaceKeys = new Set([
      ...unreadWorkspaceKeys,
      ...otherHostUnreadWorkspaceKeys,
    ]);
    return hiddenChats + countHiddenUnreadWorkspaces({
      allUnreadWorkspaceKeys,
      visibleUnreadWorkspaceKeys: unreadWorkspaceKeys,
      surfacedPendingWorkspaceKeys: pendingKeys,
    });
  }, [
    unreadWorkspaceKeys,
    otherHostUnreadWorkspaceKeys,
    hiddenChats,
    pendingKeys,
  ]);

  const visibleFactoryTaskWorkspaceKeys = useMemo(
    () => new Set(factoryTaskWorkspaces.flatMap(ref => ref.kind === "workspace" ? [ref.key] : [])),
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
            withSecret(left).indicator,
            runningAgentWorkspaceKeys.has(left.ref.key),
          ),
          pinnedAt: resolveEffectivePinnedAt(left.ref.key, left.pinnedAt, pinOverrides),
        },
        {
          ...right,
          indicator: resolveEffectiveWorkspaceIndicator(
            withSecret(right).indicator,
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
        if (!managedTask(ws) && !isHiddenBotWorkspace(ws)) {
          keys.push(`proj:${ws.project?.key ?? ws.ref.key}`);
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
      !managedTask(ws) && !isHiddenBotWorkspace(ws) &&
      !pendingArchives.has(ws.ref.key) &&
      !isEffectivelyPinned(ws.ref.key, ws.pinnedAt, pinOverrides),
    orderBy: (left, right) =>
      compareWorkspacesByActivity(
        {
          ...left,
          indicator: resolveEffectiveWorkspaceIndicator(
            withSecret(left).indicator,
            runningAgentWorkspaceKeys.has(left.ref.key),
          ),
        },
        {
          ...right,
          indicator: resolveEffectiveWorkspaceIndicator(
            withSecret(right).indicator,
            runningAgentWorkspaceKeys.has(right.ref.key),
          ),
        },
      ),
    groupBy: (ws) => {
      const hasRunning = runningAgentWorkspaceKeys.has(ws.ref.key);
      const effectiveIndicator = resolveEffectiveWorkspaceIndicator(withSecret(ws).indicator, hasRunning);
      const allKey: GroupKey = {
        key: `all:${ws.project?.key ?? ws.ref.key}`,
        title: effectiveIndicator !== "done" ? effectiveIndicator : undefined,
      };
      if (isSearching && matchesWorkspaceQuery(withBotWorkspaceSearchMeta(ws), searchTerms, hasRunning)) {
        return [allKey, `match:${ws.project?.key ?? ws.ref.key}`];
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

  const withBotProjectDisplayName = (
    project: Pick<PluginProjectSnapshot, "ref" | "hostId" | "displayName" | "rootPath">,
  ) => {
    const displayName = resolveBotProjectDisplayName(
      { id: project.ref.id, hostId: project.hostId, displayName: project.displayName, rootPath: project.rootPath },
      projectIndex(project.hostId),
      project.hostId,
    );
    return displayName === project.displayName ? project : { ...project, displayName };
  };
  const isHiddenBotProject = (
    project: Pick<PluginProjectSnapshot, "ref" | "hostId" | "displayName" | "rootPath">,
  ) =>
    hideBotThreads &&
    (isUpstreamProject(project, shellProjects) || isDedicatedBotProject(
      { id: project.ref.id, hostId: project.hostId, displayName: project.displayName, rootPath: project.rootPath },
      projectIndex(project.hostId),
      project.hostId,
    )) &&
    !projectsWithVisibleWorkspaces.has(project.ref.key);

  const consolidatedProjectGroups = useProjects({
    where: (project) => {
      if (isInsightsProject(project, registered)) return false;
      const matchesHost = !hostFilter || hostFilter.includes(project.hostId);
      if (matchesHost && !isHiddenBotProject(project)) {
        return true;
      }
      return withBotProjectDisplayName(project).displayName !== project.displayName;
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
      if (resolved.displayName !== project.displayName) {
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
      resolveBot: (ws) => {
        const index = botIndexes.get(ws.hostId);
        if (index) return resolveWorkspaceBot(ws, index.lookup, ws.hostId);
        const owner = ws.metadata?.[BOT_ID_METADATA_KEY];
        return typeof owner === "string" && owner.trim()
          ? { name: "Bot", avatar: { kind: "icon", value: "Bot", accent: "#64748B" } } : null;
      },
      projectDisplayNameByKey,
      secretWorkspaceKeys,
    }),
    [botIndexes, projectDisplayNameByKey, secretWorkspaceKeys],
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
