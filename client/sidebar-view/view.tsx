import {
  usePaseo,
  type PluginClientContext,
  type PluginSidebarViewProps,
  type WorkspaceRef,
} from "@getpaseo/plugin/client";
import { Icon, ScrollView, useToast } from "@getpaseo/plugin/client/ui";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ActivityIndicator, Pressable, Text, View } from "react-native";
import type { SidebarDecision } from "../../shared/sidebar-pending";
import type { SidebarGroupingMode, SidebarViewSettings } from "../../shared/sidebar-view";
import { useBotsPreviewHost } from "../bots/layout-preview";
import { BotsSection } from "../bots/sidebar-section";
import { Button } from "../ui/primitives";
import { SectionErrorBoundary } from "./error-boundary";
import { SidebarFilterPanel } from "./filter-panel";
import { setAllGroupsCollapsed, toggleCollapsedKey } from "./model";
import {
  DEFAULT_COYOTE_TIME_MS,
  createOptimisticWorkspaceController,
  type OptimisticWorkspaceState,
  type PendingArchiveEntry,
} from "./optimistic";
import {
  EmptyProjectsSection,
  PinnedWorkspacesSection,
  ProjectGroupsSection,
  SidebarEmptyState,
  SidebarIdleProjectsHint,
  SidebarWorkspaceSections,
  type ProjectTreeContext,
  type SidebarRowSharedProps,
} from "./sections";
import { sidebarStyles } from "./styles";
import { useSidebarDeviceState } from "./use-device-state";
import { useSidebarData } from "./use-sidebar-data";

type BooleanSidebarSettingKey = {
  [K in keyof SidebarViewSettings]: SidebarViewSettings[K] extends boolean ? K : never;
}[keyof SidebarViewSettings];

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
    <View style={sidebarStyles.bannerStack}>
      {graceEntries.map((entry) => {
        const total = Math.max(1, entry.commitAtMs - entry.queuedAtMs);
        const remainingMs = Math.max(0, entry.commitAtMs - tickNow);
        const progressPct = Math.min(100, Math.max(0, (remainingMs / total) * 100));
        const remainingSec = Math.max(1, Math.ceil(remainingMs / 1000));

        return (
          <View
            key={entry.ref.key}
            style={[
              sidebarStyles.bannerCard,
              {
                borderColor: colors.border,
                backgroundColor: colors.surface1,
              },
            ]}
          >
            <View
              style={[
                sidebarStyles.bannerRow,
                compact ? sidebarStyles.bannerRowCompact : null,
              ]}
            >
              <Icon name="Archive" size={13} color={colors.foregroundMuted} />
              <Text
                numberOfLines={1}
                style={[sidebarStyles.bannerTitle, { color: colors.foreground }]}
              >
                已归档「{entry.title}」
              </Text>
              <Text
                style={[sidebarStyles.tabularSmallText, { color: colors.foregroundMuted }]}
              >
                {remainingSec}s
              </Text>
              <Button
                theme={theme}
                label="撤销"
                variant="primary"
                size="sm"
                accessibilityLabel={`撤销归档 ${entry.title}`}
                onPress={() => onUndo(entry.ref.key)}
              />
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={`立即归档 ${entry.title}`}
                onPress={() => onCommitNow(entry.ref.key)}
                hitSlop={4}
                style={({ pressed }) => [
                  sidebarStyles.bannerCloseButton,
                  { backgroundColor: pressed ? colors.surface2 : "transparent" },
                ]}
              >
                <Icon name="X" size={12} color={colors.foregroundMuted} />
              </Pressable>
            </View>
            <View style={[sidebarStyles.progressTrack, { backgroundColor: colors.surface2 }]}>
              <View
                style={[
                  sidebarStyles.progressFill,
                  {
                    backgroundColor: colors.accent,
                    width: `${progressPct}%`,
                  },
                ]}
              />
            </View>
          </View>
        );
      })}

      {committingEntries.map((entry) => (
        <View
          key={`committing:${entry.ref.key}`}
          style={[
            sidebarStyles.committingCard,
            {
              borderColor: colors.border,
              backgroundColor: colors.surface1,
            },
          ]}
        >
          <ActivityIndicator size="small" color={colors.accent} />
          <Text
            numberOfLines={1}
            style={[sidebarStyles.committingText, { color: colors.foregroundMuted }]}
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
> & { openBotDraft: import("../bots/launch").BotLauncher["openDraft"] }) {
  const { theme, layout, active, navigation } = view;
  const { colors } = theme;
  const compact = layout.compact;

  const paseo = usePaseo();
  const toast = useToast();
  const device = useSidebarDeviceState();
  const updateDevice = device.update;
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
    hideBotThreads,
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

  const botsPreviewHost = useBotsPreviewHost();
  const data = useSidebarData({
    groupingMode,
    collapsedGroups,
    collapsedProjects,
    hideEmptyProjects,
    emptySectionExpanded,
    botsSectionCollapsed,
    hideBotThreads,
    query,
    selectedHostId,
    activeWorkspaceKey: active.workspace?.key ?? null,
    optimistic,
  });

  const { pinOverrides, pendingArchives, hitstopKeys } = optimistic;

  useEffect(() => {
    if (pinOverrides.size === 0 && pendingArchives.size === 0) {
      return;
    }
    const liveMap = new Map<string, { readonly pinnedAt: string | null }>();
    for (const group of data.pinnedAndLiveWorkspaceGroups) {
      if (group.key.startsWith("live:")) {
        liveMap.set(group.key.slice("live:".length), { pinnedAt: group.title || null });
      }
    }
    optimisticControllerRef.current?.reconcile(liveMap);
  }, [data.pinnedAndLiveWorkspaceGroups, pinOverrides.size, pendingArchives.size]);

  const hasNonDefaultOptions =
    groupingMode !== "prefix" ||
    !hideEmptyProjects ||
    !showDiffStat ||
    !hideBotThreads ||
    pendingSectionCollapsed ||
    selectedHostId !== null;

  const setGroupingMode = useCallback(
    (nextMode: SidebarGroupingMode) => {
      if (nextMode === groupingMode) {
        return;
      }
      updateDevice((current) => ({ ...current, groupingMode: nextMode }));
    },
    [updateDevice, groupingMode],
  );

  const toggles = useMemo(() => {
    const makeToggle = (key: BooleanSidebarSettingKey) => () => {
      updateDevice((current) => ({ ...current, [key]: !current[key] }));
    };
    return {
      hideEmptyProjects: makeToggle("hideEmptyProjects"),
      showDiffStat: makeToggle("showDiffStat"),
      hideBotThreads: makeToggle("hideBotThreads"),
      emptySection: makeToggle("emptySectionExpanded"),
      unreadSection: makeToggle("unreadSectionCollapsed"),
      pendingSection: makeToggle("pendingSectionCollapsed"),
      botsSection: makeToggle("botsSectionCollapsed"),
      runningSection: makeToggle("runningSectionCollapsed"),
      factoryTaskSection: makeToggle("factoryTaskSectionCollapsed"),
      factoryRunningSection: makeToggle("factoryRunningSectionCollapsed"),
      recentSection: makeToggle("recentSectionCollapsed"),
    };
  }, [updateDevice]);

  const ignorePendingDecision = useCallback(
    (decision: SidebarDecision) => {
      void data.ignorePending(decision).catch(() => {
        toastRef.current.error("无法忽略待决策，请重试");
      });
    },
    [data.ignorePending],
  );

  const toggleGroup = useCallback(
    (groupKey: string) => {
      updateDevice((current) => ({
        ...current,
        collapsedGroups: toggleCollapsedKey(current.collapsedGroups, groupKey),
      }));
    },
    [updateDevice],
  );

  const toggleProject = useCallback(
    (projectKey: string) => {
      updateDevice((current) => ({
        ...current,
        collapsedProjects: toggleCollapsedKey(current.collapsedProjects, projectKey),
      }));
    },
    [updateDevice],
  );

  const toggleAllGroups = useCallback(() => {
    if (data.visibleGroupKeys.length === 0) {
      return;
    }
    const nextCollapse = !data.allVisibleGroupsCollapsed;
    updateDevice((current) => setAllGroupsCollapsed(current, data.visibleGroupKeys, nextCollapse));
  }, [updateDevice, data.visibleGroupKeys, data.allVisibleGroupsCollapsed]);

  const clearQuery = useCallback(() => {
    setQuery("");
  }, []);

  const toggleOptionsExpanded = useCallback(() => {
    setOptionsExpanded((open) => !open);
  }, []);

  const sharedRowProps: SidebarRowSharedProps = {
    activeWorkspaceKey: active.workspace?.key ?? null,
    effectivePinnedKeys: data.effectivePinnedKeys,
    runningAgentWorkspaceKeys: data.runningAgentWorkspaceKeys,
    hitstopKeys,
    showDiffStat,
    showHostBadges: data.showHostBadges,
    hostLabelsById: data.hostLabelsById,
    botRowContext: data.botRowContext,
    pendingSignals: data.pendingSignals,
    onIgnorePendingDecision: ignorePendingDecision,
    onTogglePin: handleTogglePin,
    onRequestArchive: handleRequestArchive,
    navigation,
    theme,
    compact,
  };

  const projectTreeContext: ProjectTreeContext = {
    groupingMode,
    isSearching: data.isSearching,
    collapsedGroupSet: data.collapsedGroupSet,
    collapsedProjectSet: data.collapsedProjectSet,
    projectDisplayNameByKey: data.projectDisplayNameByKey,
    onToggleGroup: toggleGroup,
    onToggleProject: toggleProject,
    shared: sharedRowProps,
  };

  return (
    <View style={[sidebarStyles.root, { backgroundColor: colors.surface0 }]}>
      <SidebarFilterPanel
        theme={theme}
        query={query}
        onChangeQuery={setQuery}
        optionsExpanded={optionsExpanded}
        onToggleOptions={toggleOptionsExpanded}
        hiddenUnreadCount={data.hiddenUnreadCount}
        hasNonDefaultOptions={hasNonDefaultOptions}
        groupingMode={groupingMode}
        onChangeGroupingMode={setGroupingMode}
        hideEmptyProjects={hideEmptyProjects}
        onToggleHideEmptyProjects={toggles.hideEmptyProjects}
        pendingSectionCollapsed={pendingSectionCollapsed}
        onTogglePendingSection={toggles.pendingSection}
        showDiffStat={showDiffStat}
        onToggleShowDiffStat={toggles.showDiffStat}
        hideBotThreads={hideBotThreads}
        onToggleHideBotThreads={toggles.hideBotThreads}
        showCollapseAllGroups={data.visibleGroupKeys.length > 0 && !data.isSearching}
        allVisibleGroupsCollapsed={data.allVisibleGroupsCollapsed}
        onToggleAllGroups={toggleAllGroups}
        showHostPicker={data.showHostPicker}
        hosts={data.hosts}
        selectedHostId={selectedHostId}
        onSelectHostId={setSelectedHostId}
      />

      <ArchiveUndoBanner
        entries={data.pendingArchiveList}
        theme={theme}
        compact={compact}
        onUndo={handleUndoArchive}
        onCommitNow={handleCommitArchiveNow}
      />

      {actionError ? (
        <View
          style={[
            sidebarStyles.actionErrorBanner,
            {
              borderColor: colors.statusDanger,
              backgroundColor: colors.surface1,
            },
          ]}
        >
          <Icon name="AlertTriangle" size={13} color={colors.statusDanger} />
          <Text style={[sidebarStyles.actionErrorText, { color: colors.statusDanger }]}>
            {actionError}
          </Text>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="关闭归档错误提示"
            onPress={() => setActionError(null)}
            hitSlop={4}
            style={sidebarStyles.actionErrorCloseButton}
          >
            <Icon name="X" size={12} color={colors.foregroundMuted} />
          </Pressable>
        </View>
      ) : null}

      <ScrollView
        style={sidebarStyles.scroll}
        contentContainerStyle={sidebarStyles.scrollContent}
        keyboardShouldPersistTaps="handled"
      >
        <SectionErrorBoundary label="Bots" theme={theme}>
          {data.hosts.length > 0 && !botsPreviewHost && !data.bots.layoutPreview && <BotsSection
            theme={theme}
            store={data.bots}
            openDraft={view.openBotDraft}
            compact={compact}
            searchQuery={query}
            collapsed={botsSectionCollapsed}
            onToggleCollapsed={toggles.botsSection}
            activeAgentId={
              active.agent && active.agent.hostId === data.bots.hostId ? active.agent.id : null
            }
            showDivider={data.unreadWorkspaces.length > 0 || data.sectionDividers.belowUnread}
            openScreen={view.openScreen}
            open={(id, hostId) =>
              navigation.openAgent(
                data.botHostAgents.find((agent) => agent.id === id) ?? {
                  kind: "agent",
                  id,
                  hostId,
                  key: JSON.stringify([hostId, id]),
                },
              )
            }
          />}
        </SectionErrorBoundary>

        <SidebarWorkspaceSections
          isSearching={data.isSearching}
          unreadWorkspaces={data.unreadWorkspaces}
          pendingWorkspaces={data.pendingWorkspaces}
          standardRunningWorkspaces={data.standardRunningWorkspaces}
          factoryTaskWorkspaces={data.factoryTaskWorkspaces}
          factoryRunningWorkspaces={data.factoryRunningWorkspaces}
          recentWorkspaces={data.recentWorkspaces}
          unreadSectionCollapsed={unreadSectionCollapsed}
          pendingSectionCollapsed={pendingSectionCollapsed}
          runningSectionCollapsed={runningSectionCollapsed}
          factoryTaskSectionCollapsed={factoryTaskSectionCollapsed}
          factoryRunningSectionCollapsed={factoryRunningSectionCollapsed}
          recentSectionCollapsed={recentSectionCollapsed}
          onToggleUnread={toggles.unreadSection}
          onTogglePending={toggles.pendingSection}
          onToggleRunning={toggles.runningSection}
          onToggleFactoryTask={toggles.factoryTaskSection}
          onToggleFactoryRunning={toggles.factoryRunningSection}
          onToggleRecent={toggles.recentSection}
          dividers={data.sectionDividers}
          shared={sharedRowProps}
        />

        <PinnedWorkspacesSection
          workspaces={data.pinnedWorkspaces}
          showDivider={
            data.projection.mainGroups.length > 0 || data.projection.emptyProjectCount > 0
          }
          shared={sharedRowProps}
        />

        <ProjectGroupsSection groups={data.projection.mainGroups} tree={projectTreeContext} />

        <SidebarIdleProjectsHint emptyStateKind={data.emptyStateKind} theme={theme} />

        <EmptyProjectsSection
          isSearching={data.isSearching}
          hideEmptyProjects={hideEmptyProjects}
          emptyProjectCount={data.projection.emptyProjectCount}
          emptySectionExpanded={emptySectionExpanded}
          emptyGroups={data.projection.emptyGroups}
          onToggleEmptySection={toggles.emptySection}
          tree={projectTreeContext}
        />

        <SidebarEmptyState
          emptyStateKind={data.emptyStateKind}
          query={query}
          onClearQuery={clearQuery}
          theme={theme}
        />

        {device.degraded || device.saveError ? (
          <Text style={[sidebarStyles.degradedNotice, { color: colors.statusWarning }]}>
            {device.saveError ?? "本机偏好存储暂不可用，当前仅在本次会话生效"}
          </Text>
        ) : null}
      </ScrollView>
    </View>
  );
}
