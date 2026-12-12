import type { WorkspaceIndicator } from "@getpaseo/plugin";
import {
  useAgents,
  useHosts,
  usePaseo,
  useProjects,
  useWorkspaces,
  type PluginSidebarViewProps,
  type ProjectRef,
  type WorkspaceRef,
} from "@getpaseo/plugin/client";
import { Icon, ScrollView, TextInput, useToast } from "@getpaseo/plugin/client/ui";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ActivityIndicator, Pressable, Text, View } from "react-native";
import type { SidebarGroupingMode } from "../../shared/sidebar-view";
import { SectionErrorBoundary } from "./error-boundary";
import {
  DEFAULT_RECENT_WORKSPACE_LIMIT,
  buildSidebarProjection,
  classifySidebarEmptyState,
  collectFolderKeys,
  compareByIndicatorSeverity,
  comparePinnedWorkspaces,
  compareProjectsForMode,
  compareRecentWorkspaces,
  compareRunningWorkspaces,
  compareUnreadWorkspaces,
  compareWorkspacesByActivity,
  isAgentUnread,
  isEffectivelyPinned,
  isWorkspaceIndicator,
  isWorkspaceRecentCandidate,
  isWorkspaceRunning,
  isWorkspaceUnread,
  matchesProjectQuery,
  matchesWorkspaceQuery,
  parseProjectGroup,
  resolveEffectivePinnedAt,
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
              borderRadius: 7,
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
                gap: 6,
              }}
            >
              <Icon name="Archive" size={13} color={colors.foregroundMuted} />
              <Text
                numberOfLines={1}
                style={{
                  flex: 1,
                  minWidth: 0,
                  color: colors.foreground,
                  fontSize: 12,
                  lineHeight: 16,
                }}
              >
                已归档「{entry.title}」
              </Text>
              <Text
                style={{
                  color: colors.foregroundMuted,
                  fontSize: 11,
                  fontVariant: ["tabular-nums"],
                }}
              >
                {remainingSec}s
              </Text>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={`撤销归档 ${entry.title}`}
                onPress={() => onUndo(entry.ref.key)}
                style={({ pressed }) => ({
                  paddingHorizontal: 8,
                  paddingVertical: compact ? 4 : 2,
                  borderRadius: 5,
                  backgroundColor: pressed ? colors.surface2 : colors.accent,
                })}
              >
                <Text
                  style={{
                    color: colors.accentForeground,
                    fontSize: 12,
                    fontWeight: "600",
                  }}
                >
                  撤销
                </Text>
              </Pressable>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={`立即归档 ${entry.title}`}
                onPress={() => onCommitNow(entry.ref.key)}
                hitSlop={4}
                style={({ pressed }) => ({
                  width: 22,
                  height: 22,
                  borderRadius: 5,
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
            borderRadius: 7,
            borderWidth: 1,
            borderColor: colors.border,
            backgroundColor: colors.surface1,
          }}
        >
          <ActivityIndicator size="small" color={colors.accent} />
          <Text
            numberOfLines={1}
            style={{ flex: 1, color: colors.foregroundMuted, fontSize: 12 }}
          >
            正在归档「{entry.title}」…
          </Text>
        </View>
      ))}
    </View>
  );
}

export function GroupedSidebarView(view: PluginSidebarViewProps) {
  const { theme, layout, active, navigation } = view;
  const { colors } = theme;
  const compact = layout.compact;

  const paseo = usePaseo();
  const toast = useToast();
  const device = useSidebarDeviceState();
  const {
    groupingMode,
    collapsedGroups,
    collapsedProjects,
    hideEmptyProjects,
    emptySectionExpanded,
    unreadSectionCollapsed,
    runningSectionCollapsed,
    recentSectionCollapsed,
  } = device.values;

  const [query, setQuery] = useState("");
  const [selectedHostId, setSelectedHostId] = useState<string | null>(null);
  const [optionsExpanded, setOptionsExpanded] = useState(false);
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
        const result = await paseoRef.current.workspaces.ref(ref).archive();
        return { error: result?.error ?? null };
      },
      onChange: (nextState) => {
        setOptimistic(nextState);
      },
      onNotice: (message, variant) => {
        if (variant === "error") {
          toastRef.current.error(message);
        } else {
          toastRef.current.show(message, { variant: "info" });
        }
      },
    });
  }

  useEffect(() => {
    const controller = optimisticControllerRef.current;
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

  const liveWorkspacePinGroups = useWorkspaces({
    where: (ws) => !ws.background,
    groupBy: (ws) => ({ key: ws.ref.key, title: ws.pinnedAt ?? "" }),
  });

  useEffect(() => {
    if (pinOverrides.size === 0 && pendingArchives.size === 0) {
      return;
    }
    const liveMap = new Map<string, { readonly pinnedAt: string | null }>();
    for (const group of liveWorkspacePinGroups) {
      liveMap.set(group.key, { pinnedAt: group.title || null });
    }
    optimisticControllerRef.current?.reconcile(liveMap);
  }, [liveWorkspacePinGroups, pinOverrides.size, pendingArchives.size]);

  const unreadAgentGroups = useAgents({
    hosts: hostFilter,
    where: isAgentUnread,
    groupBy: (agent) => agent.workspace.key,
  });

  const unreadAgentWorkspaceKeys = useMemo(
    () => new Set(unreadAgentGroups.map((group) => group.key)),
    [unreadAgentGroups],
  );

  const unreadWorkspaces = useWorkspaces({
    hosts: hostFilter,
    where: (ws) =>
      !pendingArchives.has(ws.ref.key) &&
      isWorkspaceUnread(ws, unreadAgentWorkspaceKeys) &&
      (!isSearching || matchesWorkspaceQuery(ws, searchTerms)),
    orderBy: compareUnreadWorkspaces,
  });

  const unreadWorkspaceKeys = useMemo(
    () => new Set(unreadWorkspaces.map((ref) => ref.key)),
    [unreadWorkspaces],
  );

  const runningAgentGroups = useAgents({
    hosts: hostFilter,
    where: (agent) =>
      !agent.background &&
      (agent.status === "running" || agent.status === "initializing") &&
      agent.attentionReason !== "permission",
    groupBy: (agent) => agent.workspace.key,
  });

  const runningAgentWorkspaceKeys = useMemo(
    () => new Set(runningAgentGroups.map((group) => group.key)),
    [runningAgentGroups],
  );

  const runningWorkspaces = useWorkspaces({
    hosts: hostFilter,
    where: (ws) =>
      !pendingArchives.has(ws.ref.key) &&
      isWorkspaceRunning(ws, runningAgentWorkspaceKeys, unreadWorkspaceKeys) &&
      (!isSearching || matchesWorkspaceQuery(ws, searchTerms)),
    orderBy: compareRunningWorkspaces,
  });

  const recentExcludedKeys = useMemo(() => {
    const set = new Set<string>(unreadWorkspaceKeys);
    for (const ref of runningWorkspaces) {
      set.add(ref.key);
    }
    return set;
  }, [unreadWorkspaceKeys, runningWorkspaces]);

  const recentCandidateWorkspaces = useWorkspaces({
    hosts: hostFilter,
    where: (ws) =>
      !pendingArchives.has(ws.ref.key) &&
      !isEffectivelyPinned(ws.ref.key, ws.pinnedAt, pinOverrides) &&
      isWorkspaceRecentCandidate(ws, recentExcludedKeys) &&
      (!isSearching || matchesWorkspaceQuery(ws, searchTerms)),
    orderBy: compareRecentWorkspaces,
  });

  const recentWorkspaces = useMemo(
    () => recentCandidateWorkspaces.slice(0, DEFAULT_RECENT_WORKSPACE_LIMIT),
    [recentCandidateWorkspaces],
  );

  const projectGroups = useProjects({
    hosts: hostFilter,
    orderBy: (left, right) => compareProjectsForMode(left, right, groupingMode),
    groupBy: (project) => {
      const info = parseProjectGroup(project, groupingMode);
      return { key: info.groupKey, title: info.groupTitle };
    },
  });

  const matchedProjectRefs = useProjects({
    hosts: hostFilter,
    where: (project) =>
      isSearching && matchesProjectQuery(project, groupingMode, searchTerms),
  });

  const pinnedWorkspaces = useWorkspaces({
    hosts: hostFilter,
    where: (ws) =>
      !ws.background &&
      !pendingArchives.has(ws.ref.key) &&
      isEffectivelyPinned(ws.ref.key, ws.pinnedAt, pinOverrides) &&
      (!isSearching || matchesWorkspaceQuery(ws, searchTerms)),
    orderBy: (left, right) =>
      comparePinnedWorkspaces(
        { ...left, pinnedAt: resolveEffectivePinnedAt(left.ref.key, left.pinnedAt, pinOverrides) },
        { ...right, pinnedAt: resolveEffectivePinnedAt(right.ref.key, right.pinnedAt, pinOverrides) },
      ),
  });

  const pinnedByProjectGroups = useWorkspaces({
    hosts: hostFilter,
    where: (ws) =>
      !ws.background &&
      !pendingArchives.has(ws.ref.key) &&
      isEffectivelyPinned(ws.ref.key, ws.pinnedAt, pinOverrides),
    groupBy: (ws) => ws.project.key,
  });

  const unpinnedByProjectGroups = useWorkspaces({
    hosts: hostFilter,
    where: (ws) =>
      !ws.background &&
      !pendingArchives.has(ws.ref.key) &&
      !isEffectivelyPinned(ws.ref.key, ws.pinnedAt, pinOverrides),
    orderBy: compareWorkspacesByActivity,
    groupBy: (ws) => ws.project.key,
  });

  const matchedUnpinnedByProjectGroups = useWorkspaces({
    hosts: hostFilter,
    where: (ws) =>
      isSearching &&
      !ws.background &&
      !pendingArchives.has(ws.ref.key) &&
      !isEffectivelyPinned(ws.ref.key, ws.pinnedAt, pinOverrides) &&
      matchesWorkspaceQuery(ws, searchTerms),
    orderBy: compareWorkspacesByActivity,
    groupBy: (ws) => ws.project.key,
  });

  const indicatorByProjectGroups = useWorkspaces({
    hosts: hostFilter,
    where: (ws) =>
      !ws.background &&
      !pendingArchives.has(ws.ref.key) &&
      !isEffectivelyPinned(ws.ref.key, ws.pinnedAt, pinOverrides) &&
      ws.indicator !== "done",
    orderBy: compareByIndicatorSeverity,
    groupBy: (ws) => ({ key: ws.project.key, title: ws.indicator }),
  });

  const allUnpinnedByProject = useMemo(() => {
    const map = new Map<string, readonly WorkspaceRef[]>();
    for (const group of unpinnedByProjectGroups) {
      map.set(group.key, group.items);
    }
    return map;
  }, [unpinnedByProjectGroups]);

  const matchedUnpinnedByProject = useMemo(() => {
    const map = new Map<string, readonly WorkspaceRef[]>();
    for (const group of matchedUnpinnedByProjectGroups) {
      map.set(group.key, group.items);
    }
    return map;
  }, [matchedUnpinnedByProjectGroups]);

  const pinnedCountByProject = useMemo(() => {
    const map = new Map<string, number>();
    for (const group of pinnedByProjectGroups) {
      map.set(group.key, group.items.length);
    }
    return map;
  }, [pinnedByProjectGroups]);

  const indicatorByProject = useMemo(() => {
    const map = new Map<string, WorkspaceIndicator>();
    for (const group of indicatorByProjectGroups) {
      if (isWorkspaceIndicator(group.title)) {
        map.set(group.key, group.title);
      }
    }
    return map;
  }, [indicatorByProjectGroups]);

  const matchedProjectKeys = useMemo(
    () => new Set(matchedProjectRefs.map((ref) => ref.key)),
    [matchedProjectRefs],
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

  const effectivePinnedKeys = useMemo(() => {
    const set = new Set<string>();
    for (const group of pinnedByProjectGroups) {
      for (const ref of group.items) {
        set.add(ref.key);
      }
    }
    return set;
  }, [pinnedByProjectGroups]);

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
    groupingMode !== "prefix" || !hideEmptyProjects || selectedHostId !== null;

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

  const toggleRunningSection = useCallback(() => {
    device.update((current) => ({
      ...current,
      runningSectionCollapsed: !current.runningSectionCollapsed,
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
    runningCount: runningWorkspaces.length,
    recentCount: recentWorkspaces.length,
    pinnedCount: pinnedWorkspaces.length,
    mainGroupCount: projection.mainGroups.length,
    emptyProjectCount: projection.emptyProjectCount,
    isSearching,
  });

  const hasSectionsBelowUnread =
    runningWorkspaces.length > 0 ||
    recentWorkspaces.length > 0 ||
    pinnedWorkspaces.length > 0 ||
    projection.mainGroups.length > 0 ||
    projection.emptyProjectCount > 0;

  const hasSectionsBelowRunning =
    recentWorkspaces.length > 0 ||
    pinnedWorkspaces.length > 0 ||
    projection.mainGroups.length > 0 ||
    projection.emptyProjectCount > 0;

  const hasSectionsBelowRecent =
    pinnedWorkspaces.length > 0 ||
    projection.mainGroups.length > 0 ||
    projection.emptyProjectCount > 0;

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
                          hitstopActive={hitstopKeys.has(workspaceRef.key)}
                          showProjectName={false}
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
    readonly iconName: "BellDot" | "Activity" | "Clock";
    readonly iconColor: string;
    readonly badgeBg: string;
    readonly badgeColor: string;
    readonly badgeWeight: "600" | "700";
    readonly collapsed: boolean;
    readonly onToggle: () => void;
    readonly workspaces: readonly WorkspaceRef[];
    readonly showDivider: boolean;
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
              borderRadius: 6,
              gap: 6,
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
                fontSize: 12,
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
                borderRadius: 999,
                backgroundColor: config.badgeBg,
                alignItems: "center",
                justifyContent: "center",
              }}
            >
              <Text
                style={{
                  color: config.badgeColor,
                  fontSize: 11,
                  fontWeight: config.badgeWeight,
                  fontVariant: ["tabular-nums"],
                }}
              >
                {config.workspaces.length}
              </Text>
            </View>
          </Pressable>

          {!isCollapsed
            ? config.workspaces.map((workspaceRef) => (
                <WorkspaceItemRow
                  key={`${config.keyPrefix}:${workspaceRef.key}`}
                  reference={workspaceRef}
                  active={active.workspace?.key === workspaceRef.key}
                  effectivePinned={effectivePinnedKeys.has(workspaceRef.key)}
                  hitstopActive={hitstopKeys.has(workspaceRef.key)}
                  showProjectName
                  hostLabel={
                    showHostBadges ? (hostLabelsById.get(workspaceRef.hostId) ?? null) : null
                  }
                  navigation={navigation}
                  theme={theme}
                  compact={compact}
                  onTogglePin={handleTogglePin}
                  onRequestArchive={handleRequestArchive}
                />
              ))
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
          gap: 6,
        }}
      >
        <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
          <View
            style={{
              flex: 1,
              minWidth: 0,
              flexDirection: "row",
              alignItems: "center",
              minHeight: compact ? 38 : 34,
              paddingHorizontal: 9,
              gap: 6,
              borderRadius: 7,
              borderWidth: 1,
              borderColor: isSearching ? colors.accent : colors.border,
              backgroundColor: colors.surface1,
            }}
          >
            <Icon
              name="Search"
              size={14}
              color={isSearching ? colors.accent : colors.foregroundMuted}
            />
            <TextInput
              value={query}
              onChangeText={setQuery}
              placeholder="搜索工作区、项目、分支…"
              placeholderTextColor={colors.foregroundMuted}
              autoCapitalize="none"
              autoCorrect={false}
              returnKeyType="search"
              accessibilityLabel="搜索工作区、项目或分支"
              style={{
                flex: 1,
                minWidth: 0,
                color: colors.foreground,
                fontSize: 13,
                paddingVertical: compact ? 6 : 4,
              }}
            />
            {query.length > 0 ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="清除搜索"
                onPress={clearQuery}
                hitSlop={6}
                style={({ pressed }) => ({
                  width: 22,
                  height: 22,
                  borderRadius: 11,
                  alignItems: "center",
                  justifyContent: "center",
                  backgroundColor: pressed ? colors.surface2 : "transparent",
                })}
              >
                <Icon name="X" size={14} color={colors.foregroundMuted} />
              </Pressable>
            ) : null}
          </View>

          <Pressable
            accessibilityRole="button"
            accessibilityLabel={optionsExpanded ? "收起视图选项" : "展开视图选项"}
            onPress={() => setOptionsExpanded((open) => !open)}
            style={({ pressed }) => ({
              width: compact ? 38 : 34,
              height: compact ? 38 : 34,
              borderRadius: 7,
              borderWidth: 1,
              borderColor: optionsExpanded || hasNonDefaultOptions ? colors.accent : colors.border,
              backgroundColor: pressed || optionsExpanded ? colors.surface2 : colors.surface1,
              alignItems: "center",
              justifyContent: "center",
              position: "relative",
            })}
          >
            <Icon
              name="SlidersHorizontal"
              size={15}
              color={optionsExpanded || hasNonDefaultOptions ? colors.accent : colors.foregroundMuted}
            />
            {hasNonDefaultOptions && !optionsExpanded ? (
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
          <View style={{ gap: 6, paddingTop: 2 }}>
            <View
              style={{
                flexDirection: "row",
                alignItems: "center",
                justifyContent: "space-between",
                gap: 6,
              }}
            >
              <View
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  backgroundColor: colors.surface1,
                  borderRadius: 6,
                  padding: 2,
                  borderWidth: 1,
                  borderColor: colors.border,
                }}
              >
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="按名称前缀分组"
                  onPress={() => setGroupingMode("prefix")}
                  style={{
                    paddingHorizontal: 7,
                    paddingVertical: compact ? 4 : 3,
                    borderRadius: 4,
                    backgroundColor: groupingMode === "prefix" ? colors.surface2 : "transparent",
                  }}
                >
                  <Text
                    numberOfLines={1}
                    style={{
                      fontSize: 12,
                      fontWeight: groupingMode === "prefix" ? "600" : "400",
                      color: groupingMode === "prefix" ? colors.foreground : colors.foregroundMuted,
                    }}
                  >
                    前缀
                  </Text>
                </Pressable>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="按目录路径分组"
                  onPress={() => setGroupingMode("path")}
                  style={{
                    paddingHorizontal: 7,
                    paddingVertical: compact ? 4 : 3,
                    borderRadius: 4,
                    backgroundColor: groupingMode === "path" ? colors.surface2 : "transparent",
                  }}
                >
                  <Text
                    numberOfLines={1}
                    style={{
                      fontSize: 12,
                      fontWeight: groupingMode === "path" ? "600" : "400",
                      color: groupingMode === "path" ? colors.foreground : colors.foregroundMuted,
                    }}
                  >
                    路径
                  </Text>
                </Pressable>
              </View>

              <View
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 6,
                  flexShrink: 1,
                }}
              >
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={hideEmptyProjects ? "显示全部空闲项目" : "折叠隐藏空闲项目"}
                  onPress={toggleHideEmptyProjects}
                  style={({ pressed }) => ({
                    flexDirection: "row",
                    alignItems: "center",
                    gap: 4,
                    paddingHorizontal: 7,
                    paddingVertical: compact ? 5 : 4,
                    borderRadius: 6,
                    borderWidth: 1,
                    borderColor: hideEmptyProjects ? colors.border : colors.accent,
                    backgroundColor: pressed
                      ? colors.surface2
                      : hideEmptyProjects
                        ? colors.surface1
                        : colors.surface2,
                  })}
                >
                  <Icon
                    name={hideEmptyProjects ? "EyeOff" : "Eye"}
                    size={13}
                    color={hideEmptyProjects ? colors.foregroundMuted : colors.accent}
                  />
                  <Text
                    numberOfLines={1}
                    style={{
                      fontSize: 12,
                      color: hideEmptyProjects ? colors.foregroundMuted : colors.foreground,
                    }}
                  >
                    空闲项目
                  </Text>
                </Pressable>

                {visibleGroupKeys.length > 0 && !isSearching ? (
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={allVisibleGroupsCollapsed ? "展开全部分组" : "折叠全部分组"}
                    onPress={toggleAllGroups}
                    style={({ pressed }) => ({
                      flexDirection: "row",
                      alignItems: "center",
                      gap: 4,
                      paddingHorizontal: 7,
                      paddingVertical: compact ? 5 : 4,
                      borderRadius: 6,
                      borderWidth: 1,
                      borderColor: colors.border,
                      backgroundColor: pressed ? colors.surface2 : colors.surface1,
                    })}
                  >
                    <Icon
                      name={allVisibleGroupsCollapsed ? "ChevronsUpDown" : "ChevronsDownUp"}
                      size={13}
                      color={colors.foregroundMuted}
                    />
                    <Text numberOfLines={1} style={{ fontSize: 12, color: colors.foregroundMuted }}>
                      {allVisibleGroupsCollapsed ? "展开" : "折叠"}
                    </Text>
                  </Pressable>
                ) : null}
              </View>
            </View>

            {showHostPicker ? (
              <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 4 }}>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel="显示全部主机"
                  onPress={() => setSelectedHostId(null)}
                  style={{
                    paddingHorizontal: 8,
                    paddingVertical: 3,
                    borderRadius: 999,
                    backgroundColor: selectedHostId === null ? colors.surface2 : colors.surface1,
                    borderWidth: 1,
                    borderColor: selectedHostId === null ? colors.accent : colors.border,
                  }}
                >
                  <Text
                    style={{
                      fontSize: 11,
                      color: selectedHostId === null ? colors.foreground : colors.foregroundMuted,
                      fontWeight: selectedHostId === null ? "600" : "400",
                    }}
                  >
                    全部主机
                  </Text>
                </Pressable>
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
                      accessibilityLabel={`仅看主机 ${host.label}`}
                      onPress={() => setSelectedHostId(selected ? null : host.serverId)}
                      style={{
                        flexDirection: "row",
                        alignItems: "center",
                        gap: 5,
                        paddingHorizontal: 8,
                        paddingVertical: 3,
                        borderRadius: 999,
                        backgroundColor: selected ? colors.surface2 : colors.surface1,
                        borderWidth: 1,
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
                          fontSize: 11,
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

      <ScrollView
        style={{ flex: 1 }}
        contentContainerStyle={{ paddingTop: 4, paddingBottom: 20 }}
        keyboardShouldPersistTaps="handled"
      >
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
          workspaces: runningWorkspaces,
          showDivider: hasSectionsBelowRunning,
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
                  gap: 6,
                }}
              >
                <Icon name="Pin" size={13} color={colors.accent} />
                <Text
                  accessibilityRole="header"
                  style={{
                    color: colors.foregroundMuted,
                    fontSize: 12,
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
                    fontSize: 11,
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
                  hitstopActive={hitstopKeys.has(workspaceRef.key)}
                  showProjectName
                  hostLabel={
                    showHostBadges ? (hostLabelsById.get(workspaceRef.hostId) ?? null) : null
                  }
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
            <Text style={{ color: colors.foregroundMuted, fontSize: 12, lineHeight: 18 }}>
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
                  borderRadius: 6,
                  gap: 6,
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
                    fontSize: 12,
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
                    borderRadius: 999,
                    backgroundColor: colors.surface1,
                    alignItems: "center",
                    justifyContent: "center",
                  }}
                >
                  <Text
                    style={{
                      color: colors.foregroundMuted,
                      fontSize: 11,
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
            <Text style={{ color: colors.foregroundMuted, fontSize: 13, textAlign: "center" }}>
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
                  borderRadius: 6,
                  borderWidth: 1,
                  borderColor: colors.border,
                  backgroundColor: pressed ? colors.surface2 : colors.surface1,
                })}
              >
                <Text style={{ color: colors.foreground, fontSize: 12, fontWeight: "500" }}>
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
              fontSize: 11,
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
